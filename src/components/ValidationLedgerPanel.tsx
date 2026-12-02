"use client";

import React, { useState } from "react";
import { CheckCircle2, Clock, RefreshCw, Trash2, XCircle } from "lucide-react";
import {
  ValidationRecord,
  evaluateValidationRecord,
  summarizeValidationLedger,
} from "@/lib/hindsight/validationLedger";

interface ValidationLedgerPanelProps {
  records: ValidationRecord[];
  currentSymbol: string;
  onUpdateRecords: (next: ValidationRecord[]) => void;
  onDeleteRecord: (id: string) => void;
}

export default function ValidationLedgerPanel({
  records,
  currentSymbol,
  onUpdateRecords,
  onDeleteRecord,
}: ValidationLedgerPanelProps) {
  const [filterScope, setFilterScope] = useState<"all" | "current">("all");
  const [verifying, setVerifying] = useState(false);
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);

  const visibleRecords =
    filterScope === "current" ? records.filter(r => r.symbol === currentSymbol) : records;
  const summary = summarizeValidationLedger(visibleRecords);

  const handleVerifyAll = async () => {
    if (records.length === 0) return;
    const pendingRecords = records.filter(r => r.status === "pending");
    if (pendingRecords.length === 0) {
      setVerifyMsg("所有记录均已结案，无需重复拉取行情核对");
      return;
    }

    setVerifying(true);
    setVerifyMsg(null);

    try {
      // Group ONLY pending fetches by symbol + market + timeframe to minimize upstream calls
      const groups = new Map<string, ValidationRecord[]>();
      for (const rec of pendingRecords) {
        const key = `${rec.symbol}|${rec.market}|${rec.timeframe}`;
        const list = groups.get(key) || [];
        list.push(rec);
        groups.set(key, list);
      }

      const candleCache = new Map<string, Awaited<ReturnType<typeof fetchCandlesForKey>>>();
      let failedCount = 0;

      async function fetchCandlesForKey(groupList: ValidationRecord[]) {
        const sample = groupList[0];
        let earliestMs = Date.now();
        for (const r of groupList) {
          const parsed = Date.parse(r.signalDate);
          if (Number.isFinite(parsed) && parsed < earliestMs) earliestMs = parsed;
        }
        const elapsedYears = (Date.now() - earliestMs) / (365.25 * 86400 * 1000);
        const years = Math.min(20, Math.max(1, Math.ceil(elapsedYears) + 1));

        const res = await fetch(
          `/api/hindsight/candles?symbol=${encodeURIComponent(sample.symbol)}&market=${sample.market}&timeframe=${sample.timeframe}&years=${years}`
        );
        const data = await res.json();
        if (!res.ok || !data.success || !Array.isArray(data.candles)) {
          throw new Error(data.error || "Fetch failed");
        }
        return data.candles;
      }

      for (const [key, list] of groups.entries()) {
        try {
          const candles = await fetchCandlesForKey(list);
          candleCache.set(key, candles);
        } catch {
          failedCount += list.length;
        }
      }

      const updated = records.map(rec => {
        if (rec.status !== "pending") return rec;
        const key = `${rec.symbol}|${rec.market}|${rec.timeframe}`;
        const candles = candleCache.get(key);
        return candles ? evaluateValidationRecord(rec, candles) : rec;
      });

      onUpdateRecords(updated);
      setVerifyMsg(
        failedCount > 0
          ? `已核对 ${pendingRecords.length - failedCount} 条观察中记录，${failedCount} 条行情暂不可用`
          : `已完成 ${pendingRecords.length} 条观察中记录的前向核对`
      );
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* KPI summary */}
      <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setFilterScope("all")}
              className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                filterScope === "all" ? "bg-indigo-600 text-white font-medium" : "bg-slate-900 text-slate-400"
              }`}
            >
              全部 ({records.length})
            </button>
            <button
              onClick={() => setFilterScope("current")}
              className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                filterScope === "current" ? "bg-indigo-600 text-white font-medium" : "bg-slate-900 text-slate-400"
              }`}
            >
              仅当前标的
            </button>
          </div>
          <button
            onClick={handleVerifyAll}
            disabled={verifying || records.length === 0}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
          >
            <RefreshCw className={`h-3 w-3 ${verifying ? "animate-spin" : ""}`} />
            <span>{verifying ? "核对中..." : "拉取最新行情核对"}</span>
          </button>
        </div>

        <div className="mt-3 grid grid-cols-4 gap-2 text-center">
          <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
            <div className="text-[10px] text-slate-400">观察中</div>
            <div className="mt-0.5 text-sm font-bold text-amber-400">{summary.pendingCount}</div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
            <div className="text-[10px] text-slate-400">已兑现</div>
            <div className="mt-0.5 text-sm font-bold text-emerald-400">{summary.hitCount}</div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
            <div className="text-[10px] text-slate-400">未达标</div>
            <div className="mt-0.5 text-sm font-bold text-rose-400">{summary.missedCount}</div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
            <div className="text-[10px] text-slate-400">前向兑现率</div>
            <div className="mt-0.5 text-sm font-bold text-sky-400">
              {summary.hitCount + summary.missedCount > 0
                ? `${(summary.realizedWinRate * 100).toFixed(0)}%`
                : "—"}
            </div>
          </div>
        </div>

        {verifyMsg && (
          <div className="mt-2 text-[11px] text-emerald-300">{verifyMsg}</div>
        )}
      </div>

      {/* Records list */}
      {visibleRecords.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950 p-6 text-center text-xs text-slate-400">
          暂无前向验证记录。点击上方信号诊断或规律卡片中的「记入验证」即可跟踪后续走势是否应验。
        </div>
      ) : (
        <div className="space-y-2.5 max-h-[540px] overflow-y-auto pr-1">
          {visibleRecords.map(rec => {
            const isBullish = rec.category === "bullish_entry" || rec.category === "support_hold";
            const progressPct = Math.min(100, Math.round((rec.barsElapsed / Math.max(1, rec.horizonBars)) * 100));

            return (
              <div
                key={rec.id}
                className="rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-white">{rec.symbol}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          isBullish
                            ? "bg-emerald-950 text-emerald-300 border border-emerald-800/50"
                            : "bg-rose-950 text-rose-300 border border-rose-800/50"
                        }`}
                      >
                        {isBullish ? "看涨买点" : "见顶风险"}
                      </span>
                      {rec.status === "hit" && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" /> 已兑现
                        </span>
                      )}
                      {rec.status === "missed" && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-rose-900/60 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">
                          <XCircle className="h-3 w-3" /> 未达标
                        </span>
                      )}
                      {rec.status === "pending" && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-amber-950 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                          <Clock className="h-3 w-3" /> 观察中
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-medium text-slate-200 truncate">{rec.ruleTitle}</div>
                  </div>
                  <button
                    onClick={() => onDeleteRecord(rec.id)}
                    title="删除记录"
                    className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="mt-2 grid grid-cols-3 gap-2 text-[11px] text-slate-400">
                  <div>记账日: <span className="text-slate-200">{rec.signalDate}</span></div>
                  <div>基准价: <span className="text-slate-200">{rec.entryPrice.toFixed(2)}</span></div>
                  <div>目标幅度: <span className="text-slate-200">{isBullish ? "+" : "-"}{(rec.minSwingPct * 100).toFixed(0)}%</span></div>
                </div>

                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full ${
                      rec.status === "hit"
                        ? "bg-emerald-400"
                        : rec.status === "missed"
                          ? "bg-rose-400"
                          : "bg-amber-400"
                    }`}
                    style={{ width: `${Math.max(4, progressPct)}%` }}
                  />
                </div>

                <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400">
                  <span>
                    已走 {rec.barsElapsed}/{rec.horizonBars} 根 · 历史胜率 {(rec.expectedWinRate * 100).toFixed(0)}%
                  </span>
                  <span>
                    有利 <strong className="text-emerald-400">+{rec.maxFavorablePct}%</strong> · 不利{" "}
                    <strong className="text-rose-400">{rec.maxAdversePct}%</strong>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
