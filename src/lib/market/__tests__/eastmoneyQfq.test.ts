import { describe, it, expect } from "vitest";
import { Candle } from "@/lib/shared-types/interop";
import { buildRatioAdjustedQfq } from "../eastmoneyHttp";

describe("eastmoneyQfq", () => {
  it("rescales backward-adjusted history to latest QFQ close so ancient prices stay positive and daily returns match", () => {
    // fqt=1 has negative prices in early bars due to additive dividend subtraction
    const fqt1: Candle[] = [
      { date: "2005-01-04", open: -200, high: -195, low: -205, close: -198, volume: 1000 },
      { date: "2026-12-01", open: 1400, high: 1420, low: 1390, close: 1410, volume: 2000 },
      { date: "2026-12-02", open: 1410, high: 1450, low: 1405, close: 1440, volume: 2200 },
    ];

    // fqt=2 backward-adjusted series is strictly positive and preserves exact compounding returns
    const fqt2: Candle[] = [
      { date: "2005-01-04", open: 100, high: 105, low: 98, close: 102, volume: 1000 },
      { date: "2026-12-01", open: 14000, high: 14200, low: 13900, close: 14100, volume: 2000 },
      { date: "2026-12-02", open: 14100, high: 14500, low: 14050, close: 14400, volume: 2200 },
    ];

    const adjusted = buildRatioAdjustedQfq(fqt1, fqt2);
    expect(adjusted).not.toBeNull();
    expect(adjusted!.length).toBe(3);

    // Every price must stay strictly positive
    for (const c of adjusted!) {
      expect(c.low).toBeGreaterThan(0);
      expect(c.close).toBeGreaterThan(0);
    }

    // Latest close equals fqt=1 latest close (1440)
    expect(adjusted![2].close).toBe(1440);

    // Percentage return between day 0 and day 1 matches fqt=2 exactly
    const retAdj = (adjusted![1].close - adjusted![0].close) / adjusted![0].close;
    const retFqt2 = (fqt2[1].close - fqt2[0].close) / fqt2[0].close;
    expect(retAdj).toBeCloseTo(retFqt2, 6);
  });
});
