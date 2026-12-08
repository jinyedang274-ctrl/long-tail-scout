/**
 * Long-Tail Scout — 钱包检查（只读，不连钱包、不签名、不动钱）。
 *
 * 功能 3（plan.md）：粘贴一个 Solana 钱包地址 → 持仓 + 盈亏，
 * 标出集中度高、风险评分差的持仓。
 *
 * 数据来源（全部真实，拿不到写“无数据”）：
 * - 持仓：GET /onchain/wallets/{address}/balances?networks=solana
 *   （每条持仓自带 price_usd、value_usd、h24_price_change_percentage、
 *   total_reserve_in_usd 即该代币顶级池流动性）
 * - 盈亏：GET /onchain/wallets/{address}/pnl?networks=solana
 *
 * 已知限制（2026-12-07 实测）：
 * 1. getWalletPnl() 曾缺 networks 参数，服务端报 400；2026-12-07
 *    集成时已在 repo/src/coingecko.ts 修好（带 ?networks=solana），
 *    本文件直接调 getWalletPnl，不再需要本地 workaround。
 * 2. 实测两个大钱包（wSOL 前两名持有人）的 pnl 接口返回 200 但
 *    token_stats 为空、realized/unrealized 均为 0，即服务端没有
 *    该钱包的逐币盈亏数据。此时各持仓 pnlUsd 为 null（“无数据”），
 *    不把 0 当成“盈亏就是 0”。
 *
 * 风险标注：
 * - 持仓价值前 N（默认 5）名：用评分模块 scoreToken() 真打分
 *   （import 自 ./scoring.ts），verdict AVOID → HIGH、
 *   CAUTION → MEDIUM、WATCH → LOW，并返回 score / verdict。
 *   打分要多调 3 个端点，N 不宜太大；其余持仓用下面的简单规则。
 * - 简单规则（基于 balances 自带字段）：流动性 < $10k 或 |24h 涨跌| > 50%
 *   或占钱包 > 50% → HIGH；流动性 < $100k 或 |24h| > 25% 或占比 > 25%
 *   → MEDIUM；其余 LOW。简单规则与打分结论取更严的那个。
 */

import {
  getTokenInfo,
  getTokenWithPools,
  getTopHolders,
  getWalletBalances,
  getWalletPnl,
} from './coingecko.js';
import { scoreToken } from './scoring.js';
import type { TokenData, Verdict } from './types.js';
import { assembleTokenData, toNum } from './parse.js';

export type RiskFlag = 'HIGH' | 'MEDIUM' | 'LOW';

export interface WalletHolding {
  /** 代币地址 */
  token: string;
  symbol: string | null;
  name: string | null;
  /** 持仓数量（代币单位）；无数据为 null。 */
  balance: number | null;
  /** 持仓市值（USD）。 */
  valueUsd: number | null;
  /** 该币盈亏（USD，已实现 + 未实现）；无数据为 null。 */
  pnlUsd: number | null;
  /** 24h 涨跌（%）；无数据为 null。 */
  h24ChangePct: number | null;
  /** 该代币顶级池流动性（USD）；无数据为 null。 */
  liquidityUsd: number | null;
  /** 占钱包总市值的比例（%）。 */
  shareOfWalletPct: number | null;
  riskFlag: RiskFlag;
  /** 前 N 名持仓的评分（0–100）；未打分时为 null。 */
  score: number | null;
  /** 前 N 名持仓的结论；未打分时为 null。 */
  verdict: Verdict | null;
}

export interface WalletCheck {
  address: string;
  /** 按市值倒序，最多 maxHoldings 条。 */
  holdings: WalletHolding[];
  /** 钱包总市值（USD，API 的 total_value_usd）。 */
  totalValueUsd: number | null;
  /** 钱包持仓总条数（API 的 total_holdings，含未返回的长尾）。 */
  holdingsTotal: number | null;
  /** 钱包总盈亏（USD，已实现 + 未实现）；无逐币数据时为 null。 */
  totalPnlUsd: number | null;
  /** 实际用评分模块打过分的持仓数。 */
  scoredCount: number;
  checkedAt: string;
  sources: string[];
}

const BALANCES_ENDPOINT =
  '/onchain/wallets/{address}/balances?networks=solana';
const PNL_ENDPOINT = '/onchain/wallets/{address}/pnl?networks=solana';
const SCORE_TOP_N_DEFAULT = 5;
const MAX_HOLDINGS_DEFAULT = 50;

function severity(flag: RiskFlag): number {
  return flag === 'HIGH' ? 2 : flag === 'MEDIUM' ? 1 : 0;
}

function maxFlag(a: RiskFlag, b: RiskFlag): RiskFlag {
  return severity(a) >= severity(b) ? a : b;
}

/** 简单规则打 flag（只用 balances 自带字段）。 */
export function simpleRiskFlag(input: {
  liquidityUsd: number | null;
  h24ChangePct: number | null;
  shareOfWalletPct: number | null;
}): RiskFlag {
  const { liquidityUsd, h24ChangePct, shareOfWalletPct } = input;
  if (
    (liquidityUsd != null && liquidityUsd < 10_000) ||
    (h24ChangePct != null && Math.abs(h24ChangePct) > 50) ||
    (shareOfWalletPct != null && shareOfWalletPct > 50)
  ) {
    return 'HIGH';
  }
  if (
    (liquidityUsd != null && liquidityUsd < 100_000) ||
    (h24ChangePct != null && Math.abs(h24ChangePct) > 25) ||
    (shareOfWalletPct != null && shareOfWalletPct > 25)
  ) {
    return 'MEDIUM';
  }
  return 'LOW';
}

interface PnlParsed {
  totalPnlUsd: number | null;
  /** token address → pnlUsd */
  byToken: Map<string, number>;
}

function parsePnl(raw: unknown): PnlParsed {
  const out: PnlParsed = { totalPnlUsd: null, byToken: new Map() };
  if (typeof raw !== 'object' || raw === null) return out;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return out;
  const attr = (data as Record<string, unknown>).attributes;
  if (typeof attr !== 'object' || attr === null) return out;
  const a = attr as Record<string, unknown>;
  const realized = toNum(a.total_realized_pnl_usd);
  const unrealized = toNum(a.total_unrealized_pnl_usd);
  const totalTokens = toNum(a.total_tokens);
  // 只有服务端确实跟踪了代币（total_tokens > 0）时，总盈亏才有意义；
  // 否则返回的 0 只是“无数据”，不能当成盈亏为 0。
  if (totalTokens != null && totalTokens > 0) {
    if (realized != null || unrealized != null) {
      out.totalPnlUsd = (realized ?? 0) + (unrealized ?? 0);
    }
  }
  const stats = a.token_stats;
  if (Array.isArray(stats)) {
    for (const item of stats) {
      if (typeof item !== 'object' || item === null) continue;
      const it = item as Record<string, unknown>;
      const addr =
        (typeof it.token_address === 'string' && it.token_address) ||
        (typeof it.address === 'string' && it.address) ||
        (typeof it.mint === 'string' && it.mint) ||
        null;
      if (addr == null) continue;
      const r = toNum(it.realized_pnl_usd);
      const u = toNum(it.unrealized_pnl_usd);
      const t = toNum(it.total_pnl_usd);
      const pnl = t ?? (r != null || u != null ? (r ?? 0) + (u ?? 0) : null);
      if (pnl != null) out.byToken.set(addr, pnl);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export interface CheckWalletOptions {
  /** 用评分模块打分的持仓数（按市值取前 N），默认 5。 */
  scoreTopN?: number;
  /** 返回的持仓条数上限（按市值取前 N），默认 50。 */
  maxHoldings?: number;
}

interface RawHolding {
  address: string;
  symbol: string | null;
  name: string | null;
  balance: number | null;
  valueUsd: number | null;
  h24ChangePct: number | null;
  liquidityUsd: number | null;
}

export async function checkWallet(
  address: string,
  opts: CheckWalletOptions = {},
): Promise<WalletCheck> {
  const scoreTopN = opts.scoreTopN ?? SCORE_TOP_N_DEFAULT;
  const maxHoldings = opts.maxHoldings ?? MAX_HOLDINGS_DEFAULT;

  const [balancesRaw, pnlRaw] = await Promise.all([
    getWalletBalances(address),
    getWalletPnl(address),
  ]);
  // getWalletPnl 已带 ?networks=solana（coingecko.ts 已修），直接用它。
  const pnlParsed = parsePnl(pnlRaw);

  const holdings: WalletHolding[] = [];
  let totalValueUsd: number | null = null;
  let holdingsTotal: number | null = null;

  if (typeof balancesRaw === 'object' && balancesRaw !== null) {
    const data = (balancesRaw as Record<string, unknown>).data;
    if (typeof data === 'object' && data !== null) {
      const attr = (data as Record<string, unknown>).attributes;
      if (typeof attr === 'object' && attr !== null) {
        const a = attr as Record<string, unknown>;
        totalValueUsd = toNum(a.total_value_usd);
        holdingsTotal = toNum(a.total_holdings);
        const list = a.balances;
        if (Array.isArray(list)) {
          const rawHoldings: RawHolding[] = [];
          for (const item of list) {
            if (typeof item !== 'object' || item === null) continue;
            const it = item as Record<string, unknown>;
            const addr =
              typeof it.address === 'string' ? it.address : null;
            if (addr == null) continue;
            rawHoldings.push({
              address: addr,
              symbol:
                typeof it.symbol === 'string' ? it.symbol : null,
              name: typeof it.name === 'string' ? it.name : null,
              balance: toNum(it.balance),
              valueUsd: toNum(it.value_usd),
              h24ChangePct: toNum(it.h24_price_change_percentage),
              liquidityUsd: toNum(it.total_reserve_in_usd),
            });
          }
          rawHoldings.sort(
            (x, y) => (y.valueUsd ?? 0) - (x.valueUsd ?? 0),
          );
          for (const h of rawHoldings.slice(0, maxHoldings)) {
            const share =
              totalValueUsd != null && totalValueUsd > 0 && h.valueUsd != null
                ? (h.valueUsd / totalValueUsd) * 100
                : null;
            holdings.push({
              token: h.address,
              symbol: h.symbol,
              name: h.name,
              balance: h.balance,
              valueUsd: h.valueUsd,
              pnlUsd: pnlParsed.byToken.get(h.address) ?? null,
              h24ChangePct: h.h24ChangePct,
              liquidityUsd: h.liquidityUsd,
              shareOfWalletPct: share,
              riskFlag: simpleRiskFlag({
                liquidityUsd: h.liquidityUsd,
                h24ChangePct: h.h24ChangePct,
                shareOfWalletPct: share,
              }),
              score: null,
              verdict: null,
            });
          }
        }
      }
    }
  }

  // 前 N 名持仓：拉代币数据，用评分模块真打分。
  let scoredCount = 0;
  for (const holding of holdings.slice(0, scoreTopN)) {
    try {
      const [poolsRaw, infoRaw, holdersRaw] = await Promise.all([
        getTokenWithPools(holding.token),
        getTokenInfo(holding.token),
        getTopHolders(holding.token),
      ]);
      if (poolsRaw == null && infoRaw == null && holdersRaw == null) continue;
      const tokenData: TokenData = assembleTokenData({
        poolsRaw,
        infoRaw,
        holdersRaw,
        change24h: holding.h24ChangePct,
        change7d: null, // 钱包接口不给 7d 涨跌；无数据，不编
      });
      const result = scoreToken(tokenData);
      holding.score = result.score;
      holding.verdict = result.verdict;
      const verdictFlag: RiskFlag =
        result.verdict === 'AVOID'
          ? 'HIGH'
          : result.verdict === 'CAUTION'
            ? 'MEDIUM'
            : 'LOW';
      holding.riskFlag = maxFlag(holding.riskFlag, verdictFlag);
      scoredCount += 1;
    } catch (err) {
      console.error(`[wallet] scoring failed for ${holding.token}:`, err);
    }
  }

  return {
    address,
    holdings,
    totalValueUsd,
    holdingsTotal,
    totalPnlUsd: pnlParsed.totalPnlUsd,
    scoredCount,
    checkedAt: new Date().toISOString(),
    sources: [BALANCES_ENDPOINT, PNL_ENDPOINT],
  };
}
