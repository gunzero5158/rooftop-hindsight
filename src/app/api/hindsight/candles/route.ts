import { NextRequest, NextResponse } from "next/server";
import { fetchHistoricalCandles } from "@/lib/market/marketService";
import { detectMarket } from "@/lib/market/symbolConversion";
import { MarketCode, TimeframeCode } from "@/lib/shared-types/interop";

const MARKETS: MarketCode[] = ["CN", "HK", "US", "JP"];

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const symbol = (searchParams.get("symbol") || "").trim();
    if (!symbol) {
      return NextResponse.json({ error: "Missing symbol parameter" }, { status: 400 });
    }
    const rawMarket = searchParams.get("market") as MarketCode | null;
    const market: MarketCode = rawMarket && MARKETS.includes(rawMarket) ? rawMarket : detectMarket(symbol);
    const timeframe: TimeframeCode = searchParams.get("timeframe") === "weekly" ? "weekly" : "daily";
    const rawYears = parseFloat(searchParams.get("years") || "2");
    const years = Number.isFinite(rawYears) ? Math.min(20, Math.max(1, rawYears)) : 2;

    const { candles, isMock, symbol: normalizedSymbol } = await fetchHistoricalCandles(symbol, {
      years,
      timeframe,
      warmupBars: 20,
      allowMockFallback: false,
    });

    return NextResponse.json({
      success: true,
      symbol: normalizedSymbol,
      market,
      timeframe,
      isMock,
      candles,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch candles" },
      { status: 500 }
    );
  }
}
