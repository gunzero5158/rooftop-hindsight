import { Candle, TimeframeCode } from "../shared-types/interop";
import { convertSymbolToEastMoneySecid, detectMarket, normalizeSymbol } from "./symbolConversion";
import { fetchEastMoneyKlines } from "./eastmoneyHttp";
import { fetchYahooChartCandles } from "./yahooChart";
import { sanitizeAndProtectCandles } from "./dataQuality";
import { generateSyntheticCandles } from "./mockMarketData";

export interface FetchOptions {
  years?: number; // 1..20
  timeframe?: TimeframeCode; // daily, weekly
  warmupBars?: number; // default 250
  allowMockFallback?: boolean;
}

interface CacheEntry {
  timestamp: number;
  candles: Candle[];
  coveredLimit: number;
}

const CACHE_TTL_MS = 60 * 1000; // 1 minute
const MAX_CACHE_ENTRIES = 40;

const memoryCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<{ candles: Candle[]; isMock: boolean }>>();

function putBoundedCache(key: string, entry: CacheEntry): void {
  const now = Date.now();
  // Re-insert so key moves to the newest position in Map iteration order
  memoryCache.delete(key);
  for (const [k, v] of memoryCache.entries()) {
    if (now - v.timestamp >= CACHE_TTL_MS) {
      memoryCache.delete(k);
    }
  }
  while (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
  memoryCache.set(key, entry);
}

export async function fetchHistoricalCandles(
  rawSymbol: string,
  options: FetchOptions = {}
): Promise<{ candles: Candle[]; isMock: boolean; symbol: string }> {
  const symbol = normalizeSymbol(rawSymbol);
  const years = options.years ?? 2;
  const timeframe = options.timeframe ?? "daily";
  const warmupBars = options.warmupBars ?? 250;

  // Approx bars: daily ~ 250 bars/yr, weekly ~ 52 bars/yr
  const baseBars = timeframe === "weekly" ? years * 52 : years * 250;
  const totalLimit = baseBars + warmupBars;

  // Series-level cache: a cached 15y series can directly satisfy a 2y or 5y slice in 0ms
  const seriesKey = `${symbol}_${timeframe}`;
  const cached = memoryCache.get(seriesKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS && cached.coveredLimit >= totalLimit) {
    // Refresh LRU order
    memoryCache.delete(seriesKey);
    memoryCache.set(seriesKey, cached);
    return {
      candles: cached.candles.length > totalLimit ? cached.candles.slice(-totalLimit) : cached.candles,
      isMock: false,
      symbol,
    };
  }

  // Deduplicate concurrent identical fetches
  const inflightKey = `${seriesKey}_${totalLimit}_${Boolean(options.allowMockFallback)}`;
  const existingInflight = inflightRequests.get(inflightKey);
  if (existingInflight) {
    const res = await existingInflight;
    return { ...res, symbol };
  }

  const fetchPromise = (async (): Promise<{ candles: Candle[]; isMock: boolean }> => {
    const market = detectMarket(symbol);
    let candles: Candle[] = [];

    // 1. Try EastMoney first for CN/HK
    const secid = convertSymbolToEastMoneySecid(symbol);
    if (secid && (market === "CN" || market === "HK")) {
      try {
        candles = await fetchEastMoneyKlines(secid, timeframe, totalLimit);
      } catch {
        // Fall through to Yahoo
      }
    }

    // 2. Try Yahoo Chart if EastMoney failed or for US/JP
    if (candles.length < 20) {
      try {
        const barsPerYear = timeframe === "weekly" ? 52 : 250;
        const rangeYears = (baseBars + warmupBars) / barsPerYear + 0.1;
        candles = await fetchYahooChartCandles(symbol, rangeYears, timeframe);
      } catch {
        // Fall through to mock if permitted
      }
    }

    // 3. Mock fallback if allowed or when testing
    let isMock = false;
    if (candles.length < 20) {
      if (options.allowMockFallback || process.env.NODE_ENV === "test") {
        candles = generateSyntheticCandles(totalLimit, 100);
        isMock = true;
      } else {
        throw new Error(`Unable to fetch market candles for ${symbol}`);
      }
    }

    // Deduplicate and slice to the target window BEFORE QFQ distortion check
    const sortedByDate = [...candles].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const sliced: Candle[] = [];
    for (const c of sortedByDate) {
      if (sliced.length === 0 || sliced[sliced.length - 1].date !== c.date) {
        sliced.push(c);
      } else {
        sliced[sliced.length - 1] = c;
      }
    }
    const sanitized = sanitizeAndProtectCandles(sliced.slice(-totalLimit));

    if (!isMock) {
      const prev = memoryCache.get(seriesKey);
      // Only overwrite if expired or new fetch covers at least as wide a window
      if (!prev || Date.now() - prev.timestamp >= CACHE_TTL_MS || totalLimit >= prev.coveredLimit) {
        putBoundedCache(seriesKey, {
          timestamp: Date.now(),
          candles: sanitized,
          coveredLimit: totalLimit,
        });
      }
    }

    return { candles: sanitized, isMock };
  })();

  inflightRequests.set(inflightKey, fetchPromise);
  try {
    const res = await fetchPromise;
    return { ...res, symbol };
  } finally {
    inflightRequests.delete(inflightKey);
  }
}
