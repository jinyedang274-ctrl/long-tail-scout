/**
 * Long-Tail Scout — 风险评分引擎（确定性规则，不依赖 LLM）
 *
 * 模型：从 50 分（中性）起步，逐条规则加 / 扣分，最后 clamp 到 0–100。
 * 无数据的字段不加分也不扣分，只在理由里写 "无数据"。
 *
 * 规则与权重（阈值与分数全部写死，见 SCORING.md 详细说明）：
 *   1. 顶级池流动性（topPools 中最大 liquidityUsd）
 *        >= $1M +20 | >= $100k +12 | >= $10k 0 | < $10k -20 | 无数据 0
 *   2. 持有人集中度（topHolders 前 10 名占比之和）
 *        <= 20% +10 | <= 35% +5 | <= 50% 0 | > 50% -15 | > 70% -25 | 无数据 0
 *   3. Mint 权限：已放弃 0 | 未放弃 -15 | 未知 0
 *   4. Freeze 权限：已放弃 0 | 未放弃 -15 | 未知 0
 *   5. 池龄（topPools 中最老的池）
 *        >= 180 天 +10 | >= 30 天 +5 | >= 7 天 0 | < 7 天 -5 | 无数据 0
 *   6. 波动率 24h（|change24h|）
 *        <= 10% +5 | <= 25% 0 | <= 50% -10 | > 50% -20 | 无数据 0
 *   7. 波动率 7d（|change7d| > 50% 时 -5，否则 0；无数据 0）
 *   8. GT Score：>= 70 +10 | >= 50 +5 | >= 30 0 | < 30 -10 | 无数据 0
 *
 * 结论阈值：score >= 70 → WATCH；40–69 → CAUTION；< 40 → AVOID。
 *
 * 分数是我们自己算的，不是 CoinGecko 的字段（备忘与界面会声明）。
 */

import type {
  ScoreReason,
  ScoreResult,
  TokenData,
  Verdict,
} from './types.js';

// ---------------------------------------------------------------------------
// 权重常量（集中在此，改规则只改这里 + SCORING.md）
// ---------------------------------------------------------------------------

/** 起步分（中性） */
export const BASE_SCORE = 50;
/** 结论阈值 */
export const WATCH_MIN = 70;
export const CAUTION_MIN = 40;

/** 流动性分档：[下限 USD, 分数]，按从高到低匹配 */
const LIQUIDITY_TIERS: Array<[number, number]> = [
  [1_000_000, 20],
  [100_000, 12],
  [10_000, 0],
];
const LIQUIDITY_BELOW_MIN = -20;

/** 持有人集中度分档：[上限 %, 分数]，按从低到高匹配 */
const CONCENTRATION_TIERS: Array<[number, number]> = [
  [20, 10],
  [35, 5],
  [50, 0],
];
const CONCENTRATION_ABOVE_50 = -15;
const CONCENTRATION_ABOVE_70 = -25;

/** 权限未放弃的扣分 */
const AUTHORITY_ACTIVE_PENALTY = -15;

/** 池龄分档：[下限天数, 分数] */
const POOL_AGE_TIERS: Array<[number, number]> = [
  [180, 10],
  [30, 5],
  [7, 0],
];
const POOL_AGE_BELOW_MIN = -5;

/** 24h 波动率分档：[上限 %, 分数] */
const VOLATILITY_24H_TIERS: Array<[number, number]> = [
  [10, 5],
  [25, 0],
  [50, -10],
];
const VOLATILITY_24H_ABOVE_MAX = -20;

/** 7d 波动率：|change7d| 超过该阈值时扣分 */
const VOLATILITY_7D_THRESHOLD = 50;
const VOLATILITY_7D_PENALTY = -5;

/** GT Score 分档：[下限, 分数] */
const GT_SCORE_TIERS: Array<[number, number]> = [
  [70, 10],
  [50, 5],
  [30, 0],
];
const GT_SCORE_BELOW_MIN = -10;

// ---------------------------------------------------------------------------
// 来源端点（默认标注；调用层可在 TokenData.sources 里覆盖实际端点）
// ---------------------------------------------------------------------------

export const ENDPOINTS = {
  tokenInfo: '/onchain/networks/solana/tokens/{address}/info',
  tokenPools: '/onchain/networks/solana/tokens/{address}?include=top_pools',
  topHolders: '/onchain/networks/solana/tokens/{address}/top_holders',
  ohlcvDay: '/onchain/networks/solana/pools/{pool}/ohlcv/day',
  coinMarketData: '/coins/{id}',
} as const;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function fmtUsd(n: number): string {
  return '$' + Math.round(n).toLocaleString('en-US');
}

function fmtPct(n: number): string {
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function fmtDays(n: number): string {
  return n < 1 ? '<1 天' : `约 ${Math.round(n)} 天`;
}

/** 取 topPools 里的最大流动性；全部无数据时返回 null */
function maxLiquidity(topPools: TokenData['topPools']): number | null {
  let max: number | null = null;
  for (const p of topPools) {
    if (p.liquidityUsd != null && (max == null || p.liquidityUsd > max)) {
      max = p.liquidityUsd;
    }
  }
  return max;
}

/** 取 topPools 里最老的池龄；全部无数据时返回 null */
function oldestPoolAge(topPools: TokenData['topPools']): number | null {
  let max: number | null = null;
  for (const p of topPools) {
    if (p.poolAgeDays != null && (max == null || p.poolAgeDays > max)) {
      max = p.poolAgeDays;
    }
  }
  return max;
}

/** 前 10 名持有人占比之和；topHolders 为 null（无数据）时返回 null */
function top10Share(topHolders: TokenData['topHolders']): number | null {
  if (topHolders == null) return null;
  const sorted = [...topHolders].sort((a, b) => b.sharePct - a.sharePct);
  return sorted.slice(0, 10).reduce((sum, h) => sum + h.sharePct, 0);
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 对一个代币打分。纯函数：同样输入永远得到同样输出。
 * 输入字段缺失（null / 'unknown' / 空数组）时该条规则记 0 分并标注 "无数据"。
 */
export function scoreToken(input: TokenData): ScoreResult {
  const reasons: ScoreReason[] = [];
  const src = input.sources ?? {};
  let score = BASE_SCORE;

  const add = (reason: ScoreReason): void => {
    reasons.push(reason);
    score += reason.points;
  };

  // 1. 顶级池流动性
  const liq = maxLiquidity(input.topPools);
  if (liq == null) {
    add({ label: '顶级池流动性', value: '无数据', source: src.pools ?? ENDPOINTS.tokenPools, points: 0 });
  } else {
    let pts = LIQUIDITY_BELOW_MIN;
    for (const [min, p] of LIQUIDITY_TIERS) {
      if (liq >= min) { pts = p; break; }
    }
    add({ label: '顶级池流动性', value: fmtUsd(liq), source: src.pools ?? ENDPOINTS.tokenPools, points: pts });
  }

  // 2. 持有人集中度（前 10 名占比）
  const top10 = top10Share(input.topHolders);
  if (top10 == null) {
    add({ label: '持有人集中度（前 10 名占比）', value: '无数据', source: src.holders ?? ENDPOINTS.topHolders, points: 0 });
  } else {
    let pts = top10 > 70 ? CONCENTRATION_ABOVE_70 : top10 > 50 ? CONCENTRATION_ABOVE_50 : 0;
    if (top10 <= 50) {
      for (const [max, p] of CONCENTRATION_TIERS) {
        if (top10 <= max) { pts = p; break; }
      }
    }
    add({ label: '持有人集中度（前 10 名占比）', value: `${top10.toFixed(1)}%`, source: src.holders ?? ENDPOINTS.topHolders, points: pts });
  }

  // 3. Mint 权限
  const mint = input.tokenInfo.mintAuthority;
  add({
    label: 'Mint 权限',
    value: mint === 'renounced' ? '已放弃' : mint === 'active' ? '未放弃' : '无数据',
    source: src.tokenInfo ?? ENDPOINTS.tokenInfo,
    points: mint === 'active' ? AUTHORITY_ACTIVE_PENALTY : 0,
  });

  // 4. Freeze 权限
  const freeze = input.tokenInfo.freezeAuthority;
  add({
    label: 'Freeze 权限',
    value: freeze === 'renounced' ? '已放弃' : freeze === 'active' ? '未放弃' : '无数据',
    source: src.tokenInfo ?? ENDPOINTS.tokenInfo,
    points: freeze === 'active' ? AUTHORITY_ACTIVE_PENALTY : 0,
  });

  // 5. 池龄（最老的顶级池）
  const age = oldestPoolAge(input.topPools);
  if (age == null) {
    add({ label: '池龄（最老的顶级池）', value: '无数据', source: src.pools ?? ENDPOINTS.tokenPools, points: 0 });
  } else {
    let pts = POOL_AGE_BELOW_MIN;
    for (const [min, p] of POOL_AGE_TIERS) {
      if (age >= min) { pts = p; break; }
    }
    add({ label: '池龄（最老的顶级池）', value: fmtDays(age), source: src.pools ?? ENDPOINTS.tokenPools, points: pts });
  }

  // 6. 波动率 24h
  const c24 = input.ohlcv.change24h;
  if (c24 == null) {
    add({ label: '波动率（24h 涨跌）', value: '无数据', source: src.change24h ?? src.ohlcv ?? ENDPOINTS.ohlcvDay, points: 0 });
  } else {
    const abs = Math.abs(c24);
    let pts = VOLATILITY_24H_ABOVE_MAX;
    for (const [max, p] of VOLATILITY_24H_TIERS) {
      if (abs <= max) { pts = p; break; }
    }
    add({ label: '波动率（24h 涨跌）', value: fmtPct(c24), source: src.change24h ?? src.ohlcv ?? ENDPOINTS.ohlcvDay, points: pts });
  }

  // 7. 波动率 7d（附加项：7 日内巨幅波动再扣 5 分）
  const c7d = input.ohlcv.change7d;
  if (c7d == null) {
    add({ label: '波动率（7d 涨跌）', value: '无数据', source: src.change7d ?? src.ohlcv ?? ENDPOINTS.ohlcvDay, points: 0 });
  } else {
    const pts = Math.abs(c7d) > VOLATILITY_7D_THRESHOLD ? VOLATILITY_7D_PENALTY : 0;
    add({ label: '波动率（7d 涨跌）', value: fmtPct(c7d), source: src.change7d ?? src.ohlcv ?? ENDPOINTS.ohlcvDay, points: pts });
  }

  // 8. GT Score
  const gt = input.tokenInfo.gtScore;
  if (gt == null) {
    add({ label: 'GT Score', value: '无数据', source: src.tokenInfo ?? ENDPOINTS.tokenInfo, points: 0 });
  } else {
    let pts = GT_SCORE_BELOW_MIN;
    for (const [min, p] of GT_SCORE_TIERS) {
      if (gt >= min) { pts = p; break; }
    }
    add({ label: 'GT Score', value: `${gt}/100`, source: src.tokenInfo ?? ENDPOINTS.tokenInfo, points: pts });
  }

  const clamped = Math.max(0, Math.min(100, score));
  const verdict: Verdict =
    clamped >= WATCH_MIN ? 'WATCH' : clamped >= CAUTION_MIN ? 'CAUTION' : 'AVOID';

  return { score: clamped, verdict, reasons };
}
