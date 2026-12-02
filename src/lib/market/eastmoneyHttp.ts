import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Candle } from "../shared-types/interop";

const keepAliveAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16 });
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const EAST_MONEY_KLINE_HOSTS = [
  "push2his.eastmoney.com",
  "1.push2his.eastmoney.com",
  "2.push2his.eastmoney.com",
  "3.push2his.eastmoney.com",
  "4.push2his.eastmoney.com",
  "5.push2his.eastmoney.com",
];

export async function fetchEastMoneyJson<T>(url: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        agent: keepAliveAgent,
        timeout: timeoutMs,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Referer: "https://quote.eastmoney.com/",
          Accept: "application/json,*/*",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;

        res.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_RESPONSE_BYTES) {
            req.destroy(new Error(`EastMoney response exceeded limit`));
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`EastMoney request failed (${res.statusCode || "unknown"})`));
            return;
          }

          try {
            resolve(JSON.parse(text) as T);
          } catch (error: unknown) {
            reject(error);
          }
        });
      }
    );

    const deadline = setTimeout(() => {
      req.destroy(new Error("EastMoney deadline exceeded"));
    }, timeoutMs);

    req.on("close", () => clearTimeout(deadline));
    req.on("timeout", () => req.destroy(new Error("EastMoney timeout")));
    req.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    req.end();
  });
}

export function buildRatioAdjustedQfq(fqt1: Candle[], fqt2: Candle[]): Candle[] | null {
  if (fqt1.length === 0 || fqt2.length === 0) return null;
  const fqt1ByDate = new Map(fqt1.map((c) => [c.date, c]));
  let anchor1: Candle | undefined;
  let anchor2: Candle | undefined;

  for (let i = fqt2.length - 1; i >= 0; i--) {
    const match = fqt1ByDate.get(fqt2[i].date);
    if (match && match.close > 0 && fqt2[i].close > 0) {
      anchor1 = match;
      anchor2 = fqt2[i];
      break;
    }
  }

  if (!anchor1 || !anchor2) return null;
  const scale = anchor1.close / anchor2.close;
  if (!Number.isFinite(scale) || scale <= 0) return null;

  const adjusted: Candle[] = [];
  for (const c of fqt2) {
    const open = Number((c.open * scale).toFixed(4));
    const high = Number((c.high * scale).toFixed(4));
    const low = Number((c.low * scale).toFixed(4));
    const close = Number((c.close * scale).toFixed(4));
    if (open <= 0.01 || high <= 0.01 || low <= 0.01 || close <= 0.01) {
      return null;
    }
    adjusted.push({ ...c, open, high, low, close });
  }
  return adjusted;
}

function estimateSafeBegDate(klt: string, limit: number): string {
  // Conservative trading bars per year (leaves generous headroom for holidays & halts)
  const barsPerYear = klt === "102" ? 45 : 200;
  const neededYears = Math.ceil(limit / barsPerYear) + 1;
  if (neededYears >= 25) return "0";
  const startYear = new Date().getFullYear() - neededYears;
  return `${startYear}0101`;
}

async function fetchEastMoneyWithBeg(
  secid: string,
  klt: string,
  fqt: "1" | "2",
  limit: number,
  beg: string
): Promise<Candle[]> {
  for (const host of EAST_MONEY_KLINE_HOSTS) {
    try {
      const params = new URLSearchParams({
        secid,
        fields1: "f1,f2,f3,f4,f5,f6",
        fields2: "f51,f52,f53,f54,f55,f56",
        klt,
        fqt,
        beg,
        end: "20991231",
        lmt: String(limit),
        ut: "fa5fd190ac2ec2c49a057690f96c340f",
      });
      const url = `https://${host}/api/qt/stock/kline/get?${params.toString()}`;
      const data = await fetchEastMoneyJson<{ data?: { klines?: string[] } }>(url, 6000);
      const klines = data?.data?.klines;
      if (!klines || klines.length === 0) continue;

      // Slice raw strings BEFORE parsing to avoid allocating thousands of discarded Candle objects
      const tail = klines.length > limit ? klines.slice(-limit) : klines;
      return tail.map((item) => {
        const parts = item.split(",");
        return {
          date: parts[0],
          open: parseFloat(parts[1]),
          close: parseFloat(parts[2]),
          high: parseFloat(parts[3]),
          low: parseFloat(parts[4]),
          volume: parseInt(parts[5], 10) || 0,
        };
      });
    } catch {
      // Try next host
    }
  }

  throw new Error(`Failed to fetch EastMoney K-lines for ${secid}`);
}

async function fetchEastMoneyRaw(
  secid: string,
  klt: string,
  fqt: "1" | "2",
  limit: number
): Promise<Candle[]> {
  const beg = estimateSafeBegDate(klt, limit);
  const candles = await fetchEastMoneyWithBeg(secid, klt, fqt, limit, beg);
  // If a long trading halt caused bounded `beg` to return fewer bars than needed, retry with full history
  if (beg !== "0" && candles.length < Math.min(limit, 60)) {
    try {
      return await fetchEastMoneyWithBeg(secid, klt, fqt, limit, "0");
    } catch {
      return candles;
    }
  }
  return candles;
}

export async function fetchEastMoneyKlines(
  secid: string,
  timeframe: "daily" | "weekly",
  limit: number
): Promise<Candle[]> {
  const klt = timeframe === "weekly" ? "102" : "101";
  const fqt1 = await fetchEastMoneyRaw(secid, klt, "1", limit);
  const hasDistortion = fqt1.some(
    (c) => c.open <= 0.05 || c.high <= 0.05 || c.low <= 0.01 || c.close <= 0.05
  );

  if (!hasDistortion) {
    return fqt1;
  }

  // Fallback to backward-adjusted series rescaled to latest QFQ close so long histories stay positive
  try {
    const fqt2 = await fetchEastMoneyRaw(secid, klt, "2", limit);
    const ratioQfq = buildRatioAdjustedQfq(fqt1, fqt2);
    if (ratioQfq && ratioQfq.length > 0) {
      return ratioQfq;
    }
  } catch {
    // Preserve fqt1 so caller's dataQuality safeguard handles edge cases
  }

  return fqt1;
}
