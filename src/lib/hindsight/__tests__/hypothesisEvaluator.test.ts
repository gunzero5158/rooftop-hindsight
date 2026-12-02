import { describe, it, expect } from "vitest";
import { Candle } from "@/lib/shared-types/interop";
import { buildFeatureTimeline } from "../featureTimeline";
import { buildForwardWindowCache, evaluateHypothesis, wilsonLowerBound, binomialUpperTail } from "../hypothesisEvaluator";
import { buildNearTriggers } from "../nearTrigger";
import { HindsightHypothesis } from "../types";

function createCandles(count: number, basePrice: number = 100): Candle[] {
  const candles: Candle[] = [];
  for (let i = 0; i < count; i++) {
    candles.push({
      date: `2024-01-01`,
      open: basePrice,
      high: basePrice + 0.1,
      low: basePrice - 0.1,
      close: basePrice,
      volume: 1000,
    });
  }
  return candles;
}

describe("hypothesisEvaluator", () => {
  it("TC-EV-01: Synthetic price sequence exact win rate test (10 triggers, 8 wins = 80%)", () => {
    // 10 cycles, each cycle 50 bars. Total 550 bars.
    const candles: Candle[] = [];
    let currentPrice = 100;

    for (let c = 0; c < 10; c++) {
      const isWin = c < 8; // 8 wins, 2 losses

      // 10 bars flat before drop
      for (let i = 0; i < 10; i++) {
        candles.push({
          date: `2024-01-01`,
          open: currentPrice,
          high: currentPrice + 0.1,
          low: currentPrice - 0.1,
          close: currentPrice,
          volume: 1000,
        });
      }

      // 2 bars drop to trigger J < 10
      // Bar 1: drop 4
      const p1 = currentPrice - 4;
      candles.push({
        date: `2024-01-01`,
        open: currentPrice,
        high: currentPrice,
        low: p1,
        close: p1,
        volume: 1000,
      });

      // Bar 2 (trigger bar): drop another 4
      const triggerPrice = currentPrice - 8;
      candles.push({
        date: `2024-01-01`,
        open: p1,
        high: p1,
        low: triggerPrice - 0.5,
        close: triggerPrice,
        volume: 1000,
      });

      if (isWin) {
        // Rally > 15% and stay flat
        const winPrice = Number((triggerPrice * 1.15).toFixed(2));
        for (let i = 0; i < 38; i++) {
          candles.push({
            date: `2024-01-01`,
            open: winPrice,
            high: winPrice + 0.1,
            low: winPrice - 0.1,
            close: winPrice,
            volume: 1000,
          });
        }
        currentPrice = winPrice;
      } else {
        // Loss: flat at triggerPrice + 1 (never reaches +10%)
        const lossPrice = triggerPrice + 1;
        for (let i = 0; i < 38; i++) {
          candles.push({
            date: `2024-01-01`,
            open: lossPrice,
            high: lossPrice + 0.1,
            low: lossPrice - 0.1,
            close: lossPrice,
            volume: 1000,
          });
        }
        currentPrice = lossPrice;
      }
    }

    const timeline = buildFeatureTimeline(candles);

    const hypothesis: HindsightHypothesis = {
      id: "test_tc_ev_01",
      category: "bullish_entry",
      title: "J < 10",
      conditions: [
        { type: "kdj_zone_or_cross", params: { mode: "j_below", threshold: 10 } },
      ],
      aiRationale: "Test hypothesis",
    };

    const res = evaluateHypothesis(candles, timeline, hypothesis, {
      minSwingPct: 0.10,
      horizonBars: 35,
      cooldownBars: 5,
    });

    expect(res.triggerCount).toBe(10);
    expect(res.winCount).toBe(8);
    expect(res.winRate).toBe(0.80);
  });

  it("TC-EV-02: Cluster cooldown deduplication (3 consecutive trigger days counted as 1 wave trigger)", () => {
    const candles = createCandles(200, 100);

    // Bars 65..69 at 104 so range is set
    for (let j = 65; j < 70; j++) {
      candles[j] = { ...candles[j], open: 103, high: 104.5, low: 103, close: 104 };
    }

    // Bars 70, 71, 72 all satisfy condition
    candles[70] = { ...candles[70], open: 98, high: 98.5, low: 96.0, close: 96.5 };
    candles[71] = { ...candles[71], open: 97, high: 97.5, low: 95.5, close: 96.0 };
    candles[72] = { ...candles[72], open: 96.5, high: 97.0, low: 95.0, close: 95.5 };

    // Then rallies to 115 (+15%) and stays up until the end of the test (no cliff-dive)
    for (let k = 73; k < 200; k++) {
      candles[k] = { ...candles[k], open: 114, high: 116, low: 113, close: 115 };
    }

    const timeline = buildFeatureTimeline(candles);

    const hypothesis: HindsightHypothesis = {
      id: "test_tc_ev_02",
      category: "bullish_entry",
      title: "J < 10",
      conditions: [
        { type: "kdj_zone_or_cross", params: { mode: "j_below", threshold: 10 } },
      ],
      aiRationale: "Cooldown test",
    };

    const res = evaluateHypothesis(candles, timeline, hypothesis, {
      minSwingPct: 0.10,
      horizonBars: 40,
      cooldownBars: 5,
    });

    // Merged into 1 trigger with 1 win
    expect(res.triggerCount).toBe(1);
    expect(res.winCount).toBe(1);
    expect(res.winRate).toBe(1.0);
  });

  it("TC-EV-03: 70/30 OOS zero-trigger vs degradation distinction", () => {
    const hypothesis: HindsightHypothesis = {
      id: "test_tc_ev_03",
      category: "bullish_entry",
      title: "J < 10",
      conditions: [{ type: "kdj_zone_or_cross", params: { mode: "j_below", threshold: 10 } }],
      aiRationale: "Scenario test",
    };

    function buildSequence(isLossInOos: boolean): Candle[] {
      const candles: Candle[] = [];
      let cur = 100;
      // 4 cycles in IS (each 50 bars)
      for (let c = 0; c < 4; c++) {
        for (let i = 0; i < 10; i++) {
          candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
        }
        const p1 = cur - 4;
        candles.push({ date: "2024-01-01", open: cur, high: cur, low: p1, close: p1, volume: 1000 });
        const triggerP = cur - 8;
        candles.push({ date: "2024-01-01", open: p1, high: p1, low: triggerP - 0.5, close: triggerP, volume: 1000 });
        const winP = Number((triggerP * 1.15).toFixed(2));
        for (let i = 0; i < 38; i++) {
          candles.push({ date: "2024-01-01", open: winP, high: winP + 0.1, low: winP - 0.1, close: winP, volume: 1000 });
        }
        cur = winP;
      }

      // Now we have 200 bars in IS. Next 100 bars (OOS >= 70%)
      if (!isLossInOos) {
        // Just flatline, no triggers
        for (let i = 0; i < 100; i++) {
          candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
        }
      } else {
        // 2 loss cycles in OOS (each 45 bars)
        for (let c = 0; c < 2; c++) {
          for (let i = 0; i < 10; i++) {
            candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
          }
          const p1 = cur - 4;
          candles.push({ date: "2024-01-01", open: cur, high: cur, low: p1, close: p1, volume: 1000 });
          const triggerP = cur - 8;
          candles.push({ date: "2024-01-01", open: p1, high: p1, low: triggerP - 0.5, close: triggerP, volume: 1000 });
          const lossP = triggerP + 1;
          for (let i = 0; i < 33; i++) {
            candles.push({ date: "2024-01-01", open: lossP, high: lossP + 0.1, low: lossP - 0.1, close: lossP, volume: 1000 });
          }
          cur = lossP;
        }
      }
      // Flat tail so every trigger has a full 40-bar forward horizon
      for (let i = 0; i < 10; i++) {
        candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
      }
      return candles;
    }

    // Scenario A: 0 triggers in OOS
    const candlesA = buildSequence(false);
    const timelineA = buildFeatureTimeline(candlesA);
    const resA = evaluateHypothesis(candlesA, timelineA, hypothesis, { minSwingPct: 0.10 });

    expect(resA.oosTriggerCount).toBe(0);
    expect(resA.oosStatus).toBe("oos_untested");

    // Scenario B: 2 triggers in OOS are flagged oos_untested under default minOosTriggers=4,
    // and oos_degraded when minOosTriggers=2 is explicitly requested
    const candlesB = buildSequence(true);
    const timelineB = buildFeatureTimeline(candlesB);
    const resBDefault = evaluateHypothesis(candlesB, timelineB, hypothesis, { minSwingPct: 0.10 });
    expect(resBDefault.oosTriggerCount).toBe(2);
    expect(resBDefault.oosStatus).toBe("oos_untested");

    const resB2 = evaluateHypothesis(candlesB, timelineB, hypothesis, { minSwingPct: 0.10, minOosTriggers: 2 });
    expect(resB2.oosTriggerCount).toBeGreaterThanOrEqual(2);
    expect(resB2.oosWinRate).toBe(0);
    expect(resB2.oosStatus).toBe("oos_degraded");
  });

  it("TC-EV-04: Insufficient sample threshold intercept (< 8 triggers flagged insufficient_sample)", () => {
    // 4 cycles, all win
    const candles: Candle[] = [];
    let cur = 100;
    for (let c = 0; c < 4; c++) {
      for (let i = 0; i < 10; i++) {
        candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
      }
      const p1 = cur - 4;
      candles.push({ date: "2024-01-01", open: cur, high: cur, low: p1, close: p1, volume: 1000 });
      const triggerP = cur - 8;
      candles.push({ date: "2024-01-01", open: p1, high: p1, low: triggerP - 0.5, close: triggerP, volume: 1000 });
      const winP = Number((triggerP * 1.15).toFixed(2));
      for (let i = 0; i < 38; i++) {
        candles.push({ date: "2024-01-01", open: winP, high: winP + 0.1, low: winP - 0.1, close: winP, volume: 1000 });
      }
      cur = winP;
    }
    // Flat tail so the last trigger has a full 40-bar forward horizon
    for (let i = 0; i < 10; i++) {
      candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
    }

    const timeline = buildFeatureTimeline(candles);
    const hypothesis: HindsightHypothesis = {
      id: "test_tc_ev_04",
      category: "bullish_entry",
      title: "J < 10",
      conditions: [{ type: "kdj_zone_or_cross", params: { mode: "j_below", threshold: 10 } }],
      aiRationale: "Sample gate test",
    };

    const res = evaluateHypothesis(candles, timeline, hypothesis, { minTriggers: 8 });

    expect(res.triggerCount).toBe(4);
    expect(res.winRate).toBe(1.0);
    expect(res.status).toBe("insufficient_sample");
  });

  it("TC-EV-05: Warmup bars and right-censored triggers are excluded from statistics", () => {
    const hypothesis: HindsightHypothesis = {
      id: "test_tc_ev_05",
      category: "bullish_entry",
      title: "J < 10",
      conditions: [{ type: "kdj_zone_or_cross", params: { mode: "j_below", threshold: 10 } }],
      aiRationale: "Censoring test",
    };

    // 3 winning cycles of 50 bars; the third trigger (bar 111) only has 38 forward bars
    const candles: Candle[] = [];
    let cur = 100;
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 10; i++) {
        candles.push({ date: "2024-01-01", open: cur, high: cur + 0.1, low: cur - 0.1, close: cur, volume: 1000 });
      }
      const p1 = cur - 4;
      candles.push({ date: "2024-01-01", open: cur, high: cur, low: p1, close: p1, volume: 1000 });
      const triggerP = cur - 8;
      candles.push({ date: "2024-01-01", open: p1, high: p1, low: triggerP - 0.5, close: triggerP, volume: 1000 });
      const winP = Number((triggerP * 1.15).toFixed(2));
      for (let i = 0; i < 38; i++) {
        candles.push({ date: "2024-01-01", open: winP, high: winP + 0.1, low: winP - 0.1, close: winP, volume: 1000 });
      }
      cur = winP;
    }
    const timeline = buildFeatureTimeline(candles);

    // Censored: last trigger (bar 111) cannot be judged with a 40-bar horizon
    const res = evaluateHypothesis(candles, timeline, hypothesis, { horizonBars: 40 });
    expect(res.triggeredIndices).toEqual([11, 61]);

    // Warmup: bars before startIndex are not scanned
    const resWarm = evaluateHypothesis(candles, timeline, hypothesis, { horizonBars: 40, startIndex: 50 });
    expect(resWarm.triggeredIndices).toEqual([61]);
  });

  it("TC-EV-06: Wilson lower bound, binomial p-value significance, and near-trigger proximity", () => {
    // 3/3 = 100% raw win rate has a much lower Wilson bound than 18/20 = 90%
    const lb3of3 = wilsonLowerBound(3, 3);
    const lb18of20 = wilsonLowerBound(18, 20);
    expect(lb18of20).toBeGreaterThan(lb3of3);

    // 9 wins out of 10 against 25% baseline is statistically significant (p < 0.05)
    const pSig = binomialUpperTail(9, 10, 0.25);
    expect(pSig).toBeLessThan(0.05);

    // 5 wins out of 10 against 45% baseline is not significant
    const pNonSig = binomialUpperTail(5, 10, 0.45);
    expect(pNonSig).toBeGreaterThan(0.05);

    // Near-trigger closeness calculation
    const candles = createCandles(80, 100);
    // Slight dip on the last bar so J is low (~20, near threshold 10)
    candles[79] = { ...candles[79], open: 99.8, high: 100, low: 99.6, close: 99.7 };
    const timeline = buildFeatureTimeline(candles);
    const latestFeature = timeline[timeline.length - 1];

    const fakeResult = evaluateHypothesis(
      candles,
      timeline,
      {
        id: "near_1",
        category: "bullish_entry",
        title: "EMA20 支撑 + RSI < 35",
        conditions: [
          { type: "price_near_ma", params: { maKey: "EMA20", minPct: -2.5, maxPct: 2.5 } },
          { type: "rsi_zone", params: { mode: "below", threshold: 35 } },
        ],
        aiRationale: "test",
      },
      { minTriggers: 1 }
    );
    // Force status to high_confidence to test near-trigger ranking
    fakeResult.status = "high_confidence";
    const near = buildNearTriggers([fakeResult], latestFeature, 5);
    expect(near.length).toBe(1);
    expect(near[0].conditions.length).toBe(2);
    expect(near[0].closeness).toBeGreaterThan(0.5);
  });

  it("TC-EV-07: ForwardWindowCache equivalence and approachFrom directional isolation", () => {
    const candles = createCandles(240, 100);
    // Uptrend bars 40..90 so price stays above EMA20, then pulls back into EMA20 at bar 91
    for (let i = 40; i <= 90; i++) {
      const p = 100 + (i - 40) * 0.4; // rises to 120
      candles[i] = { ...candles[i], open: p, high: p + 0.5, low: p - 0.5, close: p };
    }
    const preTl = buildFeatureTimeline(candles);
    const emaAt90 = preTl[90].mas["EMA20"];
    // Bar 91 pulls back from above into EMA20 band, followed by rally to +15%
    candles[91] = { ...candles[91], open: emaAt90 * 1.01, high: emaAt90 * 1.01, low: emaAt90 * 0.995, close: emaAt90 };
    for (let j = 92; j <= 135; j++) {
      const rally = emaAt90 * 1.16;
      candles[j] = { ...candles[j], open: rally, high: rally + 0.5, low: rally - 0.5, close: rally };
    }

    const timeline = buildFeatureTimeline(candles, 18);
    const cache = buildForwardWindowCache(candles, 0.10, 40, 20);

    const pullbackHypo: HindsightHypothesis = {
      id: "pullback_above",
      category: "support_hold",
      title: "回踩 EMA20",
      conditions: [{ type: "price_near_ma", params: { maKey: "EMA20", minPct: -2.5, maxPct: 2.5, approachFrom: "above" } }],
      aiRationale: "test",
    };
    const rejectHypo: HindsightHypothesis = {
      id: "reject_below",
      category: "bearish_peak",
      title: "反抽 EMA20",
      conditions: [{ type: "price_near_ma", params: { maKey: "EMA20", minPct: -2.5, maxPct: 2.5, approachFrom: "below" } }],
      aiRationale: "test",
    };

    const uncached = evaluateHypothesis(candles, timeline, pullbackHypo, { minSwingPct: 0.10, horizonBars: 40, startIndex: 20 });
    const cached = evaluateHypothesis(candles, timeline, pullbackHypo, {
      minSwingPct: 0.10,
      horizonBars: 40,
      startIndex: 20,
      forwardCache: cache,
    });

    // Cached evaluation must match uncached evaluation identically
    expect(cached).toEqual(uncached);
    // Bar 91 approached from above -> triggers pullback_above, NOT reject_below
    expect(cached.triggeredIndices).toContain(91);
    const rejectRes = evaluateHypothesis(candles, timeline, rejectHypo, {
      minSwingPct: 0.10,
      horizonBars: 40,
      startIndex: 20,
      forwardCache: cache,
    });
    expect(rejectRes.triggeredIndices).not.toContain(91);
  });
});
