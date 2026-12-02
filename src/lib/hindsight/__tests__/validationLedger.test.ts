import { describe, it, expect } from "vitest";
import { Candle } from "@/lib/shared-types/interop";
import {
  ValidationRecord,
  evaluateValidationRecord,
  summarizeValidationLedger,
} from "../validationLedger";

function makeBaseRecord(overrides: Partial<ValidationRecord> = {}): ValidationRecord {
  return {
    id: "rec_1",
    symbol: "600519",
    market: "CN",
    timeframe: "daily",
    ruleId: "rule_1",
    ruleTitle: "EMA60 支撑",
    category: "bullish_entry",
    signalDate: "2026-10-01",
    entryPrice: 100,
    minSwingPct: 0.10,
    horizonBars: 5,
    expectedWinRate: 0.75,
    createdAt: "2026-10-01T00:00:00Z",
    status: "pending",
    barsElapsed: 0,
    maxFavorablePct: 0,
    maxAdversePct: 0,
    ...overrides,
  };
}

function makeCandles(rows: Array<{ date: string; high: number; low: number; close: number }>): Candle[] {
  return rows.map(r => ({
    date: r.date,
    open: r.close,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: 1000,
  }));
}

describe("validationLedger", () => {
  it("TC-VL-01: Marks bullish record hit once forward high reaches target gain", () => {
    const rec = makeBaseRecord();
    const candles = makeCandles([
      { date: "2026-10-01", high: 101, low: 99, close: 100 },
      { date: "2026-10-02", high: 103, low: 97, close: 102 },
      { date: "2026-10-03", high: 112, low: 101, close: 110 },
    ]);

    const evaluated = evaluateValidationRecord(rec, candles);
    expect(evaluated.status).toBe("hit");
    expect(evaluated.barsElapsed).toBe(2);
    expect(evaluated.maxFavorablePct).toBe(12);
    expect(evaluated.maxAdversePct).toBe(-3);
  });

  it("TC-VL-02: Keeps bullish record pending while horizonBars has not elapsed", () => {
    const rec = makeBaseRecord({ horizonBars: 10 });
    const candles = makeCandles([
      { date: "2026-10-01", high: 101, low: 99, close: 100 },
      { date: "2026-10-02", high: 104, low: 98, close: 103 },
      { date: "2026-10-03", high: 105, low: 99, close: 104 },
    ]);

    const evaluated = evaluateValidationRecord(rec, candles);
    expect(evaluated.status).toBe("pending");
    expect(evaluated.barsElapsed).toBe(2);
  });

  it("TC-VL-03: Marks bullish record missed after full horizon without reaching target", () => {
    const rec = makeBaseRecord({ horizonBars: 3 });
    const candles = makeCandles([
      { date: "2026-10-02", high: 103, low: 98, close: 101 },
      { date: "2026-10-03", high: 104, low: 97, close: 99 },
      { date: "2026-10-04", high: 105, low: 96, close: 98 },
      { date: "2026-10-05", high: 120, low: 98, close: 119 }, // Beyond 3-bar window
    ]);

    const evaluated = evaluateValidationRecord(rec, candles);
    expect(evaluated.status).toBe("missed");
    expect(evaluated.barsElapsed).toBe(3);
  });

  it("TC-VL-04: Evaluates bearish_peak record symmetrically on forward drawdown", () => {
    const rec = makeBaseRecord({ category: "bearish_peak", entryPrice: 100 });
    const candles = makeCandles([
      { date: "2026-10-02", high: 102, low: 95, close: 96 },
      { date: "2026-10-03", high: 96, low: 88, close: 89 }, // -12% drop reaches -10% target
    ]);

    const evaluated = evaluateValidationRecord(rec, candles);
    expect(evaluated.status).toBe("hit");
    expect(evaluated.maxFavorablePct).toBe(12);
    expect(evaluated.maxAdversePct).toBe(-2);
  });

  it("TC-VL-05: Summarizes realized win rate over settled records only", () => {
    const records: ValidationRecord[] = [
      makeBaseRecord({ id: "1", status: "hit" }),
      makeBaseRecord({ id: "2", status: "hit" }),
      makeBaseRecord({ id: "3", status: "missed" }),
      makeBaseRecord({ id: "4", status: "pending" }),
    ];

    const summary = summarizeValidationLedger(records);
    expect(summary.total).toBe(4);
    expect(summary.hitCount).toBe(2);
    expect(summary.missedCount).toBe(1);
    expect(summary.pendingCount).toBe(1);
    expect(summary.realizedWinRate).toBeCloseTo(2 / 3, 2);
  });
});
