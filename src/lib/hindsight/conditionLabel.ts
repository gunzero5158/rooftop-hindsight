import { ConditionAtom } from "./types";

const PATTERN_CN_LABELS: Record<string, string> = {
  hammer: "锤头线",
  long_lower_shadow: "长下影线",
  long_upper_shadow: "长上影线",
  shooting_star: "射击之星",
  bullish_engulfing: "看涨吞没",
  bearish_engulfing: "看跌吞没",
  morning_star: "早晨之星",
  evening_star: "黄昏之星",
  doji: "十字星",
};

/**
 * Human-readable Chinese label for a ConditionAtom (shared by UI and server-side gap reports).
 */
export function conditionLabel(cond: ConditionAtom): string {
  const p = cond.params;
  switch (cond.type) {
    case "price_near_ma": {
      const minPct = Number(p.minPct ?? -2.5);
      const maxPct = Number(p.maxPct ?? 2.5);
      if (minPct > 0) {
        return `${p.maKey} 正乖离 +${minPct}%~+${maxPct}%`;
      }
      if (p.approachFrom === "below") {
        return `反抽 ${p.maKey} (${minPct}%~+${maxPct}%)`;
      }
      if (p.approachFrom === "above") {
        return `回踩 ${p.maKey} (${minPct}%~+${maxPct}%)`;
      }
      return `${p.maKey} ${minPct}%~+${maxPct}%`;
    }
    case "kdj_zone_or_cross":
      if (p.mode === "golden_cross") return "KDJ 金叉";
      if (p.mode === "death_cross") return "KDJ 死叉";
      return `KDJ: J ${p.mode === "j_above" ? ">" : "<"} ${p.threshold ?? 10}`;
    case "rsi_zone":
      return `RSI ${p.mode === "above" ? ">" : "<"} ${p.threshold ?? 35}`;
    case "macd_state":
      return (
        {
          golden_cross: "MACD 金叉",
          death_cross: "MACD 死叉",
          bottom_divergence: "MACD 底背离",
          top_divergence: "MACD 顶背离",
          hist_positive: "MACD 红柱",
        } as Record<string, string>
      )[String(p.mode)] ?? "MACD";
    case "volume_ratio":
      return `量比 ${p.mode === "above" ? ">" : "<"} ${p.threshold ?? 0.8}`;
    case "candlestick_pattern":
      return PATTERN_CN_LABELS[String(p.pattern)] ?? `${p.pattern} 形态`;
    case "fib_retracement_near":
      return `斐波那契 ${p.ratio} 附近`;
    case "vpvr_zone_near":
      if (p.target === "vah") return "筹码上沿 VAH 附近";
      if (p.target === "val") return "筹码下沿 VAL 附近";
      return "筹码峰 POC 附近";
    case "ma_consecutive_break":
      return `连续 ${p.days} 天跌破 ${p.maKey}`;
    case "ma_slope_direction":
      return `${p.maKey} 斜率${p.direction === "up" ? "向上" : p.direction === "down" ? "向下" : "走平"}`;
    default:
      return cond.type;
  }
}
