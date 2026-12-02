import { Candle } from "../shared-types/interop";
import {
  calculateEMA,
  calculateKDJ,
  calculateMACD,
  calculateRSI,
  calculateSMA,
  calculateVPVRWindow,
} from "../indicators/indicators";
import { detectCandlestickPatterns } from "../indicators/candlestickPatterns";
import { TimelineFeatures } from "./types";

const MA_PERIODS = [5, 10, 20, 30, 60, 120, 250];
const FIB_RATIOS = [0.236, 0.382, 0.5, 0.618, 0.786] as const;

// Precomputed popcount lookup for 5-bit masks (0..31)
const POPCOUNT_5BIT = new Uint8Array(32);
for (let m = 1; m < 32; m++) {
  POPCOUNT_5BIT[m] = POPCOUNT_5BIT[m >> 1] + (m & 1);
}

/**
 * Builds the complete zero-future-leak feature timeline for a candle series.
 * Strict guarantee: Every feature at index i is computed using ONLY candles[0..i].
 * `skipLocalWindowBeforeIndex` optionally skips local lookback scans (VPVR / Fib / MACD divergence)
 * during early indicator warmup bars while keeping all recursive state 100% intact.
 */
export function buildFeatureTimeline(
  candles: Candle[],
  skipLocalWindowBeforeIndex: number = 0
): TimelineFeatures[] {
  const n = candles.length;
  if (n === 0) return [];

  // 1. Moving Averages
  const emas: Record<string, number[]> = {};
  const smas: Record<string, number[]> = {};

  for (const p of MA_PERIODS) {
    emas[`EMA${p}`] = calculateEMA(candles, p);
    smas[`MA${p}`] = calculateSMA(candles, p);
  }

  // 2. Oscillators (no unused ATR/BOLL overhead)
  const kdj = calculateKDJ(candles);
  const rsi = calculateRSI(candles, 14);
  const macd = calculateMACD(candles);

  // 3. Patterns
  const patternsList = detectCandlestickPatterns(candles);

  // 4. Volume 20 SMA (in-place rolling sum, zero Candle shallow copies)
  const volSma20 = new Float64Array(n);
  let volSum = 0;
  for (let i = 0; i < n; i++) {
    volSum += candles[i].volume;
    if (i >= 20) volSum -= candles[i - 20].volume;
    volSma20[i] = i < 19 ? NaN : volSum / 20;
  }

  // Track consecutive bars below MAs and rolling 5-bar above-MA bitmask
  const consecutiveBarsBelowTracker: Record<string, number> = {};
  const aboveMask5Tracker: Record<string, number> = {};
  for (const p of MA_PERIODS) {
    consecutiveBarsBelowTracker[`EMA${p}`] = 0;
    consecutiveBarsBelowTracker[`MA${p}`] = 0;
    aboveMask5Tracker[`EMA${p}`] = 0;
    aboveMask5Tracker[`MA${p}`] = 0;
  }

  const vpvrScratch = new Float64Array(20);
  const timeline: TimelineFeatures[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const mas: Record<string, number> = {};
    const maDistancesPct: Record<string, number> = {};
    const maSlopes: Record<string, "up" | "down" | "flat"> = {};
    const consecutiveBarsBelow: Record<string, number> = {};
    const priorBarsAboveMa: Record<string, number> = {};

    for (const p of MA_PERIODS) {
      for (const [prefix, series] of [["EMA", emas[`EMA${p}`]], ["MA", smas[`MA${p}`]]] as const) {
        const key = `${prefix}${p}`;
        const val = series[i];
        mas[key] = val;

        // Read prior 5 bars count BEFORE shifting current bar into mask
        priorBarsAboveMa[key] = POPCOUNT_5BIT[aboveMask5Tracker[key]];

        if (Number.isFinite(val) && val > 0) {
          maDistancesPct[key] = Number((((c.close - val) / val) * 100).toFixed(2));

          // Slope over 3 bars
          if (i >= 3 && Number.isFinite(series[i - 3])) {
            const diff = (val - series[i - 3]) / series[i - 3];
            maSlopes[key] = diff > 0.001 ? "up" : diff < -0.001 ? "down" : "flat";
          } else {
            maSlopes[key] = "flat";
          }

          // Consecutive bars below & rolling 5-bar above mask
          if (c.close < val) {
            consecutiveBarsBelowTracker[key] = (consecutiveBarsBelowTracker[key] || 0) + 1;
            aboveMask5Tracker[key] = (aboveMask5Tracker[key] << 1) & 0b11111;
          } else {
            consecutiveBarsBelowTracker[key] = 0;
            aboveMask5Tracker[key] = ((aboveMask5Tracker[key] << 1) | (c.close > val ? 1 : 0)) & 0b11111;
          }
        } else {
          maDistancesPct[key] = NaN;
          maSlopes[key] = "flat";
          consecutiveBarsBelowTracker[key] = 0;
          aboveMask5Tracker[key] = (aboveMask5Tracker[key] << 1) & 0b11111;
        }

        consecutiveBarsBelow[key] = consecutiveBarsBelowTracker[key];
      }
    }

    // KDJ
    const currentK = kdj.k[i] ?? 50;
    const currentD = kdj.d[i] ?? 50;
    const currentJ = kdj.j[i] ?? 50;
    let kdjCross: "golden" | "death" | "none" = "none";
    if (i >= 1) {
      const prevJ = kdj.j[i - 1] ?? 50;
      const prevK = kdj.k[i - 1] ?? 50;
      if (prevJ <= prevK && currentJ > currentK) kdjCross = "golden";
      else if (prevJ >= prevK && currentJ < currentK) kdjCross = "death";
    }

    // MACD
    const curDif = macd.dif[i] ?? 0;
    const curDea = macd.dea[i] ?? 0;
    const curHist = macd.hist[i] ?? 0;
    let macdCross: "golden" | "death" | "none" = "none";
    if (i >= 1) {
      const prevDif = macd.dif[i - 1] ?? 0;
      const prevDea = macd.dea[i - 1] ?? 0;
      if (prevDif <= prevDea && curDif > curDea) macdCross = "golden";
      else if (prevDif >= prevDea && curDif < curDea) macdCross = "death";
    }

    let macdDivergence: "bottom" | "top" | "none" = "none";
    let fibLevels: Array<{ ratio: number; price: number; distancePct: number }> = [];
    let vpvr: TimelineFeatures["vpvr"] = null;

    if (i >= skipLocalWindowBeforeIndex) {
      // MACD Divergence strictly looking back up to 40 bars in [0..i]
      if (i >= 15) {
        let priorLowPrice = Infinity;
        let priorLowDif = Infinity;
        let priorHighPrice = -Infinity;
        let priorHighDif = -Infinity;
        const divStart = Math.max(0, i - 40);
        for (let j = divStart; j <= i - 5; j++) {
          if (candles[j].low < priorLowPrice) {
            priorLowPrice = candles[j].low;
            priorLowDif = macd.dif[j] ?? 0;
          }
          if (candles[j].high > priorHighPrice) {
            priorHighPrice = candles[j].high;
            priorHighDif = macd.dif[j] ?? 0;
          }
        }
        const prevHist = macd.hist[i - 1] ?? 0;
        if (c.low < priorLowPrice && curDif > priorLowDif && curHist > prevHist) {
          macdDivergence = "bottom";
        } else if (c.high > priorHighPrice && curDif < priorHighDif && curHist < prevHist) {
          macdDivergence = "top";
        }
      }

      // Fibonacci Retracement & VPVR within prior 60 bars in [0..i] (zero slice allocation)
      const fibLookback = Math.max(0, i - 60);
      let swingHigh = -Infinity;
      let swingLow = Infinity;
      for (let j = fibLookback; j <= i; j++) {
        if (candles[j].high > swingHigh) swingHigh = candles[j].high;
        if (candles[j].low < swingLow) swingLow = candles[j].low;
      }
      const range = swingHigh - swingLow;
      if (range > 0) {
        fibLevels = FIB_RATIOS.map(r => {
          const price = Number((swingHigh - r * range).toFixed(4));
          return {
            ratio: r,
            price,
            distancePct: Number((((c.close - price) / price) * 100).toFixed(2)),
          };
        });
      }

      const vpvrRaw = calculateVPVRWindow(candles, fibLookback, i, 20, vpvrScratch);
      if (vpvrRaw) {
        vpvr = {
          poc: vpvrRaw.poc,
          val: vpvrRaw.val,
          vah: vpvrRaw.vah,
          distPocPct: Number((((c.close - vpvrRaw.poc) / vpvrRaw.poc) * 100).toFixed(2)),
        };
      }
    }

    // Volume ratio
    const avgVol = volSma20[i];
    const volumeRatio20 = Number.isFinite(avgVol) && avgVol > 0 ? Number((c.volume / avgVol).toFixed(2)) : 1.0;

    timeline[i] = {
      date: c.date,
      close: c.close,
      high: c.high,
      low: c.low,
      volume: c.volume,
      mas,
      maDistancesPct,
      maSlopes,
      consecutiveBarsBelow,
      priorBarsAboveMa,
      kdj: { k: currentK, d: currentD, j: currentJ },
      kdjCross,
      rsi: rsi[i] ?? 50,
      macd: { dif: curDif, dea: curDea, hist: curHist },
      macdCross,
      macdDivergence,
      candlestickPatterns: patternsList[i] ?? new Set(),
      fibLevels,
      vpvr,
      volumeRatio20,
    };
  }

  return timeline;
}
