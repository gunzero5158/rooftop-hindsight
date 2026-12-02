import { Candle, MarketCode, TimeframeCode } from "../shared-types/interop";
import { HindsightHypothesis } from "./types";

export type ValidationOutcome = "pending" | "hit" | "missed";

export interface ValidationRecord {
  id: string;
  symbol: string;
  market: MarketCode;
  timeframe: TimeframeCode;
  ruleId: string;
  ruleTitle: string;
  category: HindsightHypothesis["category"];
  signalDate: string;
  entryPrice: number;
  minSwingPct: number;
  horizonBars: number;
  expectedWinRate: number;
  createdAt: string;
  // Updated as new bars arrive
  status: ValidationOutcome;
  checkedAt?: string;
  barsElapsed: number;
  maxFavorablePct: number;
  maxAdversePct: number;
  latestPrice?: number;
  latestDate?: string;
}

export interface ValidationLedgerSummary {
  total: number;
  hitCount: number;
  missedCount: number;
  pendingCount: number;
  realizedWinRate: number; // Hit / (Hit + Missed)
}

const STORAGE_KEY = "rooftop-hindsight:validation-ledger:v1";

/**
 * Re-evaluates a forward validation record against subsequent candles strictly after `signalDate`.
 */
export function evaluateValidationRecord(
  record: ValidationRecord,
  candles: Candle[]
): ValidationRecord {
  const futureBars = candles
    .filter(c => c.date > record.signalDate)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(0, record.horizonBars);

  if (futureBars.length === 0 || record.entryPrice <= 0) {
    return {
      ...record,
      checkedAt: new Date().toISOString(),
    };
  }

  const isBullish = record.category === "bullish_entry" || record.category === "support_hold";
  const targetPct = record.minSwingPct * 100;

  let maxFavorablePct = 0;
  let maxAdversePct = 0;
  let reachedTarget = false;

  for (const bar of futureBars) {
    if (isBullish) {
      const fav = ((bar.high - record.entryPrice) / record.entryPrice) * 100;
      const adv = ((bar.low - record.entryPrice) / record.entryPrice) * 100;
      if (fav > maxFavorablePct) maxFavorablePct = fav;
      if (adv < maxAdversePct) maxAdversePct = adv;
      if (fav >= targetPct) reachedTarget = true;
    } else {
      const fav = ((record.entryPrice - bar.low) / record.entryPrice) * 100;
      const adv = ((record.entryPrice - bar.high) / record.entryPrice) * 100;
      if (fav > maxFavorablePct) maxFavorablePct = fav;
      if (adv < maxAdversePct) maxAdversePct = adv;
      if (fav >= targetPct) reachedTarget = true;
    }
  }

  const lastBar = futureBars[futureBars.length - 1];
  let status: ValidationOutcome = "pending";
  if (reachedTarget) {
    status = "hit";
  } else if (futureBars.length >= record.horizonBars) {
    status = "missed";
  }

  return {
    ...record,
    status,
    checkedAt: new Date().toISOString(),
    barsElapsed: futureBars.length,
    maxFavorablePct: Number(maxFavorablePct.toFixed(2)),
    maxAdversePct: Number(maxAdversePct.toFixed(2)),
    latestPrice: lastBar.close,
    latestDate: lastBar.date,
  };
}

export function summarizeValidationLedger(records: ValidationRecord[]): ValidationLedgerSummary {
  const hitCount = records.filter(r => r.status === "hit").length;
  const missedCount = records.filter(r => r.status === "missed").length;
  const pendingCount = records.filter(r => r.status === "pending").length;
  const settled = hitCount + missedCount;
  return {
    total: records.length,
    hitCount,
    missedCount,
    pendingCount,
    realizedWinRate: settled > 0 ? Number((hitCount / settled).toFixed(3)) : 0,
  };
}

export function loadValidationLedger(): ValidationRecord[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveValidationLedger(records: ValidationRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function upsertValidationRecord(record: ValidationRecord): ValidationRecord[] {
  const existing = loadValidationLedger();
  const dedupKey = `${record.symbol}|${record.timeframe}|${record.signalDate}|${record.ruleTitle}`;
  const filtered = existing.filter(
    r => `${r.symbol}|${r.timeframe || "daily"}|${r.signalDate}|${r.ruleTitle}` !== dedupKey
  );
  const next = [record, ...filtered].slice(0, 100);
  saveValidationLedger(next);
  return next;
}

export function deleteValidationRecord(id: string): ValidationRecord[] {
  const next = loadValidationLedger().filter(r => r.id !== id);
  saveValidationLedger(next);
  return next;
}
