/**
 * Long-Tail Scout — CoinGecko 原始响应的解析器。
 *
 * 只做解析：把各端点返回的 JSON（字符串数字、嵌套 attributes）转成
 * 评分 / 观察清单 / 钱包检查共用的结构化数据。
 * 拿不到的字段一律返回 null，绝不编数字。
 *
 * 实测过的响应结构（2026-12-07，Analyst key，Pro 端点）：
 * - getTokenWithPools: data.attributes.{price_usd, name, symbol, ...}，
 *   included[] 里 type=pool 的条目带 reserve_in_usd、
 *   price_change_percentage.{h1,h24}、volume_usd.h1、transactions.h1、
 *   pool_created_at。
 * - getTokenInfo: data.attributes.{gt_score, mint_authority('no'|'yes'),
 *   freeze_authority, holders.count, holders.distribution_percentage.top_10}。
 * - getTopHolders: data.attributes.holders[] 为
 *   {rank, address, label, amount, percentage, value}。
 * - getWalletBalances: data.attributes.{total_value_usd, balances[]}，
 *   每条持仓带 price_usd、value_usd、h24_price_change_percentage、
 *   total_reserve_in_usd（该代币顶级池流动性）。
 * - getWalletPnl（需 ?networks=solana，见 wallet.ts）：
 *   data.attributes.{total_realized_pnl_usd, total_unrealized_pnl_usd,
 *   token_stats[]}。
 */

import type {
  AuthorityState,
  HolderShare,
  PoolInfo,
  TokenData,
  TokenInfo,
} from './types.js';

/** 字符串 / 数字 → number；解析失败返回 null。 */
export function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** 池创建时间 → 池龄（天）；解析失败返回 null。 */
export function poolAgeDays(createdAt: unknown): number | null {
  if (typeof createdAt !== 'string') return null;
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (Date.now() - t) / 86_400_000);
}

function authority(v: unknown): AuthorityState {
  // CoinGecko info 端点：mint_authority / freeze_authority 为 'no' | 'yes'。
  if (v === 'no') return 'renounced';
  if (v === 'yes') return 'active';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// getTokenWithPools
// ---------------------------------------------------------------------------

export interface ParsedTokenPools {
  name: string | null;
  symbol: string | null;
  priceUsd: number | null;
  /** 顶级池（按流动性排序，最多 3 个），供评分用。 */
  topPools: PoolInfo[];
  /** 流动性最大的池，观察清单快照用。 */
  topPool: PoolInfo | null;
  /** 顶级池的 1h 涨跌幅（%），观察清单价格规则用。 */
  priceChange1hPct: number | null;
  /** 顶级池的 1h 成交额（USD）。 */
  volume1hUsd: number | null;
  /** 顶级池的 1h 买入 / 卖出笔数。 */
  tx1h: { buys: number | null; sells: number | null };
}

export function parseTokenWithPools(raw: unknown): ParsedTokenPools {
  const empty: ParsedTokenPools = {
    name: null,
    symbol: null,
    priceUsd: null,
    topPools: [],
    topPool: null,
    priceChange1hPct: null,
    volume1hUsd: null,
    tx1h: { buys: null, sells: null },
  };
  if (typeof raw !== 'object' || raw === null) return empty;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return empty;
  const attr = (data as Record<string, unknown>).attributes;
  if (typeof attr !== 'object' || attr === null) return empty;
  const a = attr as Record<string, unknown>;

  const included = Array.isArray((raw as Record<string, unknown>).included)
    ? ((raw as Record<string, unknown>).included as unknown[])
    : [];
  const pools: PoolInfo[] = [];
  const raws: Array<Record<string, unknown>> = [];
  for (const item of included) {
    if (typeof item !== 'object' || item === null) continue;
    const it = item as Record<string, unknown>;
    if (it.type !== 'pool') continue;
    const pa = it.attributes;
    if (typeof pa !== 'object' || pa === null) continue;
    const p = pa as Record<string, unknown>;
    const pool: PoolInfo = {
      address: toStr(p.address) ?? toStr(it.id) ?? '',
      name: toStr(p.name),
      liquidityUsd: toNum(p.reserve_in_usd),
      volume24h: toNum(
        (p.volume_usd as Record<string, unknown> | undefined)?.h24,
      ),
      poolAgeDays: poolAgeDays(p.pool_created_at),
    };
    pools.push(pool);
    raws.push(p);
  }
  // 按流动性排序，取前 3 个；流动性最大的为顶级池，
  // 1h 涨跌 / 成交 / 笔数都取该池的原始字段。
  const order = pools
    .map((pool, i) => ({ pool, i }))
    .sort((a, b) => (b.pool.liquidityUsd ?? -1) - (a.pool.liquidityUsd ?? -1));
  const sortedPools = order.map((o) => o.pool);
  const top3 = sortedPools.slice(0, 3);
  const top = top3[0] ?? null;
  const topPoolRaw: Record<string, unknown> | null =
    order.length > 0 ? raws[order[0].i] : null;

  let priceChange1hPct: number | null = null;
  let volume1hUsd: number | null = null;
  let tx1h = { buys: null as number | null, sells: null as number | null };
  if (topPoolRaw !== null) {
    const pcp = topPoolRaw.price_change_percentage;
    if (typeof pcp === 'object' && pcp !== null) {
      priceChange1hPct = toNum((pcp as Record<string, unknown>).h1);
    }
    const vol = topPoolRaw.volume_usd;
    if (typeof vol === 'object' && vol !== null) {
      volume1hUsd = toNum((vol as Record<string, unknown>).h1);
    }
    const tx = topPoolRaw.transactions;
    if (typeof tx === 'object' && tx !== null) {
      const h1 = (tx as Record<string, unknown>).h1;
      if (typeof h1 === 'object' && h1 !== null) {
        const h = h1 as Record<string, unknown>;
        tx1h = { buys: toNum(h.buys), sells: toNum(h.sells) };
      }
    }
  }

  return {
    name: toStr(a.name),
    symbol: toStr(a.symbol),
    priceUsd: toNum(a.price_usd),
    topPools: top3,
    topPool: top,
    priceChange1hPct,
    volume1hUsd,
    tx1h,
  };
}

// ---------------------------------------------------------------------------
// getTokenInfo
// ---------------------------------------------------------------------------

export function parseTokenInfo(raw: unknown): TokenInfo {
  const empty: TokenInfo = {
    name: null,
    symbol: null,
    gtScore: null,
    mintAuthority: 'unknown',
    freezeAuthority: 'unknown',
    holders: null,
  };
  if (typeof raw !== 'object' || raw === null) return empty;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return empty;
  const attr = (data as Record<string, unknown>).attributes;
  if (typeof attr !== 'object' || attr === null) return empty;
  const a = attr as Record<string, unknown>;
  let holders: number | null = null;
  const h = a.holders;
  if (typeof h === 'object' && h !== null) {
    holders = toNum((h as Record<string, unknown>).count);
  }
  return {
    name: toStr(a.name),
    symbol: toStr(a.symbol),
    gtScore: toNum(a.gt_score),
    mintAuthority: authority(a.mint_authority),
    freezeAuthority: authority(a.freeze_authority),
    holders,
  };
}

/** info 端点里 holders.distribution_percentage.top_10（前 10 名占比 %）。 */
export function parseInfoTop10Share(raw: unknown): number | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return null;
  const attr = (data as Record<string, unknown>).attributes;
  if (typeof attr !== 'object' || attr === null) return null;
  const h = (attr as Record<string, unknown>).holders;
  if (typeof h !== 'object' || h === null) return null;
  const dist = (h as Record<string, unknown>).distribution_percentage;
  if (typeof dist !== 'object' || dist === null) return null;
  return toNum((dist as Record<string, unknown>).top_10);
}

// ---------------------------------------------------------------------------
// getTopHolders
// ---------------------------------------------------------------------------

export interface ParsedTopHolders {
  /** 前 10 名占比之和（%）；无数据为 null。 */
  top10SharePct: number | null;
  holders: HolderShare[];
}

export function parseTopHolders(raw: unknown): ParsedTopHolders {
  if (typeof raw !== 'object' || raw === null) {
    return { top10SharePct: null, holders: [] };
  }
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) {
    return { top10SharePct: null, holders: [] };
  }
  const attr = (data as Record<string, unknown>).attributes;
  if (typeof attr !== 'object' || attr === null) {
    return { top10SharePct: null, holders: [] };
  }
  const list = (attr as Record<string, unknown>).holders;
  if (!Array.isArray(list)) return { top10SharePct: null, holders: [] };
  const holders: HolderShare[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const it = item as Record<string, unknown>;
    const share = toNum(it.percentage);
    const addr = toStr(it.address);
    if (share == null || addr == null) continue;
    holders.push({ address: addr, sharePct: share });
  }
  holders.sort((a, b) => b.sharePct - a.sharePct);
  const top10 = holders
    .slice(0, 10)
    .reduce((sum, h) => sum + h.sharePct, 0);
  return {
    top10SharePct: holders.length > 0 ? top10 : null,
    holders,
  };
}

// ---------------------------------------------------------------------------
// 组装评分输入（供 wallet.ts 的持仓打分复用；备忘组装器也可复用）
// ---------------------------------------------------------------------------

export interface TokenDataParts {
  poolsRaw: unknown;
  infoRaw: unknown;
  holdersRaw: unknown;
  /** 24h / 7d 涨跌（%），由调用方从 OHLCV 或 /coins 端点提供；无数据为 null。 */
  change24h: number | null;
  change7d: number | null;
}

/**
 * 把三个端点的原始响应组装成评分引擎的 TokenData。
 * top_holders 端点无数据时，用 info 里的 distribution_percentage.top_10
 * 退化为一条“前 10 名合计”记录（集中度规则只用合计值，足够）。
 */
export function assembleTokenData(parts: TokenDataParts): TokenData {
  const pools = parseTokenWithPools(parts.poolsRaw);
  const info = parseTokenInfo(parts.infoRaw);
  const holders = parseTopHolders(parts.holdersRaw);
  let topHolders: HolderShare[] | null =
    holders.holders.length > 0 ? holders.holders : null;
  if (topHolders === null) {
    const top10 = parseInfoTop10Share(parts.infoRaw);
    if (top10 != null) {
      topHolders = [{ address: '__top10_aggregate__', sharePct: top10 }];
    }
  }
  return {
    tokenInfo: {
      name: info.name ?? pools.name,
      symbol: info.symbol ?? pools.symbol,
      gtScore: info.gtScore,
      mintAuthority: info.mintAuthority,
      freezeAuthority: info.freezeAuthority,
      holders: info.holders,
    },
    topPools: pools.topPools,
    topHolders,
    ohlcv: { change24h: parts.change24h, change7d: parts.change7d },
    priceUsd: pools.priceUsd,
  };
}
