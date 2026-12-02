import { Candle } from "../shared-types/interop";
import { checkAtomCondition } from "./univariatePreScan";
import { EvaluationResult, HindsightHypothesis, TimelineFeatures } from "./types";

export interface ForwardWindowCache {
  length: number;
  minSwingPct: number;
  horizonBars: number;
  startIndex: number;
  maxHigh: Float64Array;
  minLow: Float64Array;
  barsToHigh: Uint16Array;
  barsToLow: Uint16Array;
  bullishBaselineWinRate: number;
  bearishBaselineWinRate: number;
  baselineForwardGainPct: number;
}

export interface EvaluatorOptions {
  minSwingPct?: number; // default 0.10
  horizonBars?: number; // default 40
  cooldownBars?: number; // default 5
  minTriggers?: number; // default 8
  startIndex?: number; // first bar of analysis window (bars before are indicator warmup), default 0
  minOosTriggers?: number; // OOS triggers required before judging validated/degraded, default 4
  forwardCache?: ForwardWindowCache; // shared precomputed forward window lookup
}

/**
 * Precomputes forward maxHigh / minLow / barsToPeak and both baseline win rates in a single pass.
 * Eliminates ~60x repeated O(N * horizonBars) scans across pipeline evaluations.
 */
export function buildForwardWindowCache(
  candles: Candle[],
  minSwingPct: number,
  horizonBars: number,
  startIndex: number = 0
): ForwardWindowCache {
  const n = candles.length;
  const clampedStart = Math.max(0, Math.min(startIndex, Math.max(0, n - 1)));
  const maxHigh = new Float64Array(n);
  const minLow = new Float64Array(n);
  const barsToHigh = new Uint16Array(n);
  const barsToLow = new Uint16Array(n);

  let bullWins = 0;
  let bearWins = 0;
  let judgeableCount = 0;
  let gainSum = 0;
  const lastJudgeable = n - horizonBars;

  for (let i = 0; i < n; i++) {
    const startPrice = candles[i].close;
    const maxLookahead = Math.min(n - 1, i + horizonBars);
    let highest = startPrice;
    let lowest = startPrice;
    let highOff = 0;
    let lowOff = 0;

    for (let j = i + 1; j <= maxLookahead; j++) {
      const ch = candles[j].high;
      const cl = candles[j].low;
      if (ch > highest) {
        highest = ch;
        highOff = j - i;
      }
      if (cl < lowest) {
        lowest = cl;
        lowOff = j - i;
      }
    }

    maxHigh[i] = highest;
    minLow[i] = lowest;
    barsToHigh[i] = highOff;
    barsToLow[i] = lowOff;

    if (i >= clampedStart && i < lastJudgeable && startPrice > 0) {
      if (highest >= startPrice * (1 + minSwingPct)) bullWins++;
      if (lowest <= startPrice * (1 - minSwingPct)) bearWins++;
      gainSum += ((highest - startPrice) / startPrice) * 100;
      judgeableCount++;
    }
  }

  return {
    length: n,
    minSwingPct,
    horizonBars,
    startIndex: clampedStart,
    maxHigh,
    minLow,
    barsToHigh,
    barsToLow,
    bullishBaselineWinRate: judgeableCount > 0 ? Number((bullWins / judgeableCount).toFixed(3)) : 0.5,
    bearishBaselineWinRate: judgeableCount > 0 ? Number((bearWins / judgeableCount).toFixed(3)) : 0.5,
    baselineForwardGainPct: judgeableCount > 0 ? Number((gainSum / judgeableCount).toFixed(2)) : 0,
  };
}

/**
 * Wilson score interval lower bound (default 95%). Penalizes high win rates from tiny samples.
 */
export function wilsonLowerBound(wins: number, total: number, z: number = 1.96): number {
  if (total <= 0) return 0;
  const p = wins / total;
  const z2 = z * z;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return Number(Math.max(0, (center - margin) / (1 + z2 / total)).toFixed(3));
}

/**
 * One-sided exact binomial tail P(X >= k | n, p0): chance of k+ wins if the rule had only baseline edge.
 */
export function binomialUpperTail(k: number, n: number, p0: number): number {
  if (n <= 0 || k <= 0) return 1;
  if (k > n) return 0;
  const p = Math.min(1 - 1e-9, Math.max(1e-9, p0));
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  // log C(n, i) built incrementally
  let logC = 0;
  let tail = 0;
  for (let i = 0; i <= n; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    if (i >= k) tail += Math.exp(logC + i * logP + (n - i) * logQ);
  }
  return Number(Math.min(1, tail).toFixed(4));
}

/**
 * Calculates baseline win rate across all eligible bars in the period.
 * Only bars with a full forward horizon are counted (no right-censoring bias).
 */
export function calculateBaselineWinRate(
  candles: Candle[],
  minSwingPct: number,
  horizonBars: number,
  isBullish: boolean = true,
  startIndex: number = 0
): number {
  const n = candles.length;
  if (n <= horizonBars) return 0.5;

  let wins = 0;
  let total = 0;

  for (let i = startIndex; i < n - horizonBars; i++) {
    const startPrice = candles[i].close;
    const maxLookahead = Math.min(n - 1, i + horizonBars);
    let win = false;

    if (isBullish) {
      for (let j = i + 1; j <= maxLookahead; j++) {
        if (candles[j].high >= startPrice * (1 + minSwingPct)) {
          win = true;
          break;
        }
      }
    } else {
      for (let j = i + 1; j <= maxLookahead; j++) {
        if (candles[j].low <= startPrice * (1 - minSwingPct)) {
          win = true;
          break;
        }
      }
    }

    if (win) wins++;
    total++;
  }

  return total > 0 ? Number((wins / total).toFixed(3)) : 0.5;
}

/**
 * Scans a ConditionDSL hypothesis across the full history and calculates exact win rate and OOS stats.
 */
export function evaluateHypothesis(
  candles: Candle[],
  timeline: TimelineFeatures[],
  hypothesis: HindsightHypothesis,
  options: EvaluatorOptions = {}
): EvaluationResult {
  const minSwingPct = options.minSwingPct ?? 0.10;
  const horizonBars = options.horizonBars ?? 40;
  const cooldownBars = options.cooldownBars ?? 5;
  const n = candles.length;
  const startIndex = Math.max(0, Math.min(options.startIndex ?? 0, n - 1));
  // Triggers after this bar lack a full forward horizon and cannot be judged yet
  const lastJudgeableIndex = n - 1 - horizonBars;

  const isBullish = hypothesis.category === "bullish_entry" || hypothesis.category === "support_hold";
  const cacheValid =
    options.forwardCache &&
    options.forwardCache.length === n &&
    options.forwardCache.minSwingPct === minSwingPct &&
    options.forwardCache.horizonBars === horizonBars &&
    options.forwardCache.startIndex === startIndex;
  const cache = cacheValid ? options.forwardCache! : null;

  const baselineWinRate = cache
    ? isBullish
      ? cache.bullishBaselineWinRate
      : cache.bearishBaselineWinRate
    : calculateBaselineWinRate(candles, minSwingPct, horizonBars, isBullish, startIndex);

  // 1. Scan timeline for raw matches
  const rawHitIndices: number[] = [];
  for (let i = startIndex; i <= lastJudgeableIndex; i++) {
    const feat = timeline[i];
    const match = hypothesis.conditions.every(atom => checkAtomCondition(feat, atom));
    if (match) {
      rawHitIndices.push(i);
    }
  }

  // 2. Apply cluster cooldown deduplication (TC-EV-02)
  // Consecutive or clustered triggers within cooldownBars belong to the same wave cluster
  const triggeredIndices: number[] = [];
  let lastInCluster = -1;

  for (const idx of rawHitIndices) {
    if (lastInCluster === -1 || idx - lastInCluster > cooldownBars) {
      triggeredIndices.push(idx);
      lastInCluster = idx;
    } else {
      // Extend the current ongoing signal cluster
      lastInCluster = idx;
    }
  }

  // 3. Evaluate each trigger's forward outcome (O(1) lookup when forwardCache is provided)
  const winningIndices: number[] = [];
  const gains: number[] = [];
  const winGains: number[] = [];
  const barsToPeaks: number[] = [];

  for (const i of triggeredIndices) {
    const startPrice = candles[i].close;
    let isWin = false;
    let maxGain = 0;
    let peakOffset = 0;

    if (cache) {
      if (isBullish) {
        const highest = cache.maxHigh[i];
        peakOffset = cache.barsToHigh[i];
        maxGain = ((highest - startPrice) / startPrice) * 100;
        if (highest >= startPrice * (1 + minSwingPct)) isWin = true;
      } else {
        const lowest = cache.minLow[i];
        peakOffset = cache.barsToLow[i];
        maxGain = ((startPrice - lowest) / startPrice) * 100;
        if (lowest <= startPrice * (1 - minSwingPct)) isWin = true;
      }
    } else {
      const maxLookahead = Math.min(n - 1, i + horizonBars);
      if (isBullish) {
        let highest = startPrice;
        for (let j = i + 1; j <= maxLookahead; j++) {
          if (candles[j].high > highest) {
            highest = candles[j].high;
            peakOffset = j - i;
          }
        }
        maxGain = ((highest - startPrice) / startPrice) * 100;
        if (highest >= startPrice * (1 + minSwingPct)) isWin = true;
      } else {
        let lowest = startPrice;
        for (let j = i + 1; j <= maxLookahead; j++) {
          if (candles[j].low < lowest) {
            lowest = candles[j].low;
            peakOffset = j - i;
          }
        }
        maxGain = ((startPrice - lowest) / startPrice) * 100;
        if (lowest <= startPrice * (1 - minSwingPct)) isWin = true;
      }
    }

    gains.push(maxGain);
    barsToPeaks.push(peakOffset);
    if (isWin) {
      winningIndices.push(i);
      winGains.push(maxGain);
    }
  }

  const triggerCount = triggeredIndices.length;
  const winCount = winningIndices.length;
  const winRate = triggerCount > 0 ? Number((winCount / triggerCount).toFixed(3)) : 0;
  const excessWinRate = Number((winRate - baselineWinRate).toFixed(3));
  const avgGain = gains.length > 0 ? Number((gains.reduce((a, b) => a + b, 0) / gains.length).toFixed(2)) : 0;
  const sortedGains = [...gains].sort((a, b) => a - b);
  const medianGain = sortedGains.length > 0 ? Number(sortedGains[Math.floor(sortedGains.length / 2)].toFixed(2)) : 0;
  const maxGain = sortedGains.length > 0 ? Number(sortedGains[sortedGains.length - 1].toFixed(2)) : 0;
  const avgWinGain = winGains.length > 0 ? Number((winGains.reduce((a, b) => a + b, 0) / winGains.length).toFixed(2)) : 0;
  const avgMultiplier = Number((1 + avgGain / 100).toFixed(2));
  const maxMultiplier = Number((1 + maxGain / 100).toFixed(2));
  const avgBarsToPeak = barsToPeaks.length > 0 ? Math.round(barsToPeaks.reduce((a, b) => a + b, 0) / barsToPeaks.length) : 0;
  const pValue = binomialUpperTail(winCount, triggerCount, baselineWinRate);

  // 4. 70/30 In-Sample / Out-of-Sample split over the analysis window (TC-EV-03)
  const splitIndex = startIndex + Math.floor((n - startIndex) * 0.7);
  const winningSet = new Set(winningIndices);
  let oosTriggerCount = 0;
  let oosWinCount = 0;

  for (const idx of triggeredIndices) {
    if (idx >= splitIndex) {
      oosTriggerCount++;
      if (winningSet.has(idx)) {
        oosWinCount++;
      }
    }
  }

  const oosWinRate = oosTriggerCount > 0 ? Number((oosWinCount / oosTriggerCount).toFixed(3)) : 0;
  let oosStatus: "oos_validated" | "oos_untested" | "oos_degraded";

  if (oosTriggerCount < (options.minOosTriggers ?? 4)) {
    oosStatus = "oos_untested";
  } else if (oosWinRate >= baselineWinRate) {
    oosStatus = "oos_validated";
  } else {
    oosStatus = "oos_degraded";
  }

  // 5. Sample gate
  const minRequired = options.minTriggers ?? (n - startIndex < 200 ? 5 : 8);
  let status: "high_confidence" | "insufficient_sample" | "degraded";

  if (triggerCount < minRequired) {
    status = "insufficient_sample";
  } else if (oosStatus === "oos_degraded") {
    status = "degraded";
  } else {
    status = "high_confidence";
  }

  return {
    hypothesis,
    triggerCount,
    winCount,
    winRate,
    baselineWinRate,
    excessWinRate,
    oosStatus,
    oosTriggerCount,
    oosWinCount,
    oosWinRate,
    status,
    triggeredIndices,
    winningIndices,
    averageGainPct: avgGain,
    medianGainPct: medianGain,
    maxGainPct: maxGain,
    avgWinGainPct: avgWinGain,
    avgMultiplier,
    maxMultiplier,
    avgBarsToPeak,
    winRateLowerBound: wilsonLowerBound(winCount, triggerCount),
    pValue,
    significant: pValue < 0.05,
  };
}
