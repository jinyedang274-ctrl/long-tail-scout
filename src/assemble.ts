/**
 * Long-Tail Scout — CoinGecko 原始响应 → TokenData 组装器
 *
 * 调 coingecko.ts 的函数拉真实数据，按 src/types.ts 的 TokenData 组装，
 * 再交给 scoreToken / buildMemo。拿不到的字段一律 null / 'unknown'，
 * 绝不编数字；解析失败的字段也按无数据处理。
 *
 * 端点与字段映射（2026-12-07 用 Analyst key 实测的真实返回结构）：
 * - getTokenInfo: data.attributes.{name, symbol, gt_score,
 *   mint_authority, freeze_authority, holders.count}
 * - getTokenWithPools: data.attributes.{price_usd};
 *   included[] 中 type=pool 的 attributes.{address, name,
 *   reserve_in_usd, volume_usd.h24, pool_created_at}，
 *   relationships.base_token.data.id 标识该池的基础代币
 * - getTokenPrice(..., {include24hPriceChange}): data.attributes
 *   .{token_prices, h24_price_change_percentage}[address]
 * - getTopHolders: data.attributes.holders[] .{address, percentage}
 * - getPoolOhlcv(pool, 'day'): data.attributes.ohlcv_list:
 *   [timestamp, open, high, low, close, volume][]（基础代币的 USD 价）
 *   只对“本代币为基础代币”的池子算涨跌，否则 K 线是另一个币的。
 */

import {
  getPoolOhlcv,
  getTokenInfo,
  getTokenPrice,
  getTokenWithPools,
  getTopHolders,
} from './coingecko.js';
import type {
  AuthorityState,
  HolderShare,
  PoolInfo,
  TokenData,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** attributes 里的 data 层（CoinGecko onchain 响应统一包在 data.attributes） */
function attrs(v: unknown): JsonObj | null {
  if (!isObj(v)) return null;
  const d = v.data;
  if (!isObj(d)) return null;
  const a = d.attributes;
  return isObj(a) ? a : null;
}

/**
 * mint / freeze 权限：API 里 "no"（或 null）表示已放弃；
 * 字段缺失表示未知；其他非空字符串（通常是权限方地址）表示未放弃。
 */
function authority(attr: JsonObj | null, key: string): AuthorityState {
  if (attr == null || !(key in attr)) return 'unknown';
  const v = attr[key];
  if (v == null) return 'renounced';
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '' || s === 'no' || s === 'none' || s === 'renounced') return 'renounced';
    return 'active';
  }
  return 'unknown';
}

function poolAgeDays(createdAt: unknown): number | null {
  const s = str(createdAt);
  if (s == null) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return Math.max(0, (Date.now() - t) / DAY_MS);
}

/** 从 getTokenWithPools 的 included 里取顶级池（按流动性取前 3 个） */
function parseTopPools(withPools: unknown): { pools: PoolInfo[]; basePoolAddress: string | null } {
  const pools: PoolInfo[] = [];
  let basePoolAddress: string | null = null;
  if (!isObj(withPools) || !Array.isArray(withPools.included)) {
    return { pools, basePoolAddress };
  }
  const tokenId = (() => {
    const d = withPools.data;
    return isObj(d) && typeof d.id === 'string' ? d.id : null;
  })();
  for (const item of withPools.included as unknown[]) {
    if (!isObj(item) || item.type !== 'pool') continue;
    const a = item.attributes;
    if (!isObj(a)) continue;
    const address = str(a.address) ?? (typeof item.id === 'string' ? item.id.replace(/^solana_/, '') : null);
    if (address == null) continue;
    const rel = isObj(item.relationships) ? item.relationships : null;
    const base = rel != null && isObj(rel.base_token) && isObj(rel.base_token.data)
      ? rel.base_token.data.id
      : null;
    if (basePoolAddress == null && tokenId != null && base === tokenId) {
      basePoolAddress = address;
    }
    const vol = isObj(a.volume_usd) ? num(a.volume_usd.h24) : null;
    pools.push({
      address,
      name: str(a.name),
      liquidityUsd: num(a.reserve_in_usd),
      volume24h: vol,
      poolAgeDays: poolAgeDays(a.pool_created_at),
    });
  }
  pools.sort((x, y) => (y.liquidityUsd ?? -1) - (x.liquidityUsd ?? -1));
  return { pools: pools.slice(0, 3), basePoolAddress };
}

function parseTopHolders(holders: unknown): HolderShare[] | null {
  const a = attrs(holders);
  if (a == null || !Array.isArray(a.holders)) return null;
  const out: HolderShare[] = [];
  for (const h of a.holders as unknown[]) {
    if (!isObj(h)) continue;
    const address = str(h.address);
    const pct = num(h.percentage);
    if (address == null || pct == null) continue;
    out.push({ address, sharePct: pct });
  }
  out.sort((x, y) => y.sharePct - x.sharePct);
  return out.length > 0 ? out : null;
}

/** 日 K（按时间升序）算 24h / 7d 涨跌；K 线不足时返回 null */
function changesFromCandles(ohlcv: unknown): { change24h: number | null; change7d: number | null } {
  const none = { change24h: null, change7d: null };
  const a = attrs(ohlcv);
  if (a == null || !Array.isArray(a.ohlcv_list)) return none;
  const candles = (a.ohlcv_list as unknown[])
    .map((c) => (Array.isArray(c) ? c : null))
    .filter((c): c is unknown[] => c != null && c.length >= 5)
    .map((c) => ({ ts: num(c[0]), close: num(c[4]) }))
    .filter((c) => c.ts != null && c.close != null && c.close > 0)
    .sort((x, y) => (x.ts as number) - (y.ts as number));
  if (candles.length < 2) return none;
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const change24h = ((last.close as number) - (prev.close as number)) / (prev.close as number) * 100;
  // 7d：找最接近“最后一根 K 的 7 天前”的那根 K（容差 ±1.5 天）
  const target = (last.ts as number) - 7 * 86400;
  let best: { ts: number; close: number } | null = null;
  for (const c of candles) {
    if (best == null || Math.abs((c.ts as number) - target) < Math.abs(best.ts - target)) {
      best = { ts: c.ts as number, close: c.close as number };
    }
  }
  let change7d: number | null = null;
  if (best != null && Math.abs(best.ts - target) <= 1.5 * 86400 && best.close > 0) {
    change7d = (((last.close as number) - best.close) / best.close) * 100;
  }
  return { change24h, change7d };
}

/**
 * 拉取一个代币的全部数据并组装成 TokenData。
 * 任一端点失败只影响对应字段；全部端点都无数据时返回 null。
 */
export async function assembleTokenData(address: string): Promise<TokenData | null> {
  const [info, withPools, price, holders] = await Promise.all([
    getTokenInfo(address),
    getTokenWithPools(address),
    getTokenPrice([address], {
      include24hPriceChange: true,
      include24hVol: true,
      includeMarketCap: true,
    }),
    getTopHolders(address),
  ]);

  const infoAttr = attrs(info);
  const poolsAttr = attrs(withPools);
  const { pools, basePoolAddress } = parseTopPools(withPools);

  // 价格：优先 token_price 端点，退回 withPools 的 price_usd
  let priceUsd: number | null = null;
  const priceAttr = attrs(price);
  if (priceAttr != null && isObj(priceAttr.token_prices)) {
    priceUsd = num(priceAttr.token_prices[address]);
  }
  if (priceUsd == null) priceUsd = num(poolsAttr?.price_usd);

  // 涨跌：24h 用 token_price 端点的滚动 h24_price_change_percentage
  // （真正的 24 小时窗口）；7d 用“本代币为基础代币”的池子的日 K
  // （最后一根 K 的收盘价 vs 约 7 天前那根 K 的收盘价）。
  // 日 K 的收盘价之差是日历日口径，不能当 24h 用——新池只有两根 K 时
  // 会严重失真（实测 Blip：滚动 24h +860%，日历日收盘差却是 -17%）。
  let change24h: number | null = null;
  let change7d: number | null = null;
  let change24hSource: string | undefined;
  let change7dSource: string | undefined;
  if (priceAttr != null && isObj(priceAttr.h24_price_change_percentage)) {
    change24h = num(priceAttr.h24_price_change_percentage[address]);
    if (change24h != null) {
      change24hSource = '/onchain/simple/networks/solana/token_price/{addresses}';
    }
  }
  if (basePoolAddress != null) {
    const ohlcv = await getPoolOhlcv(basePoolAddress, 'day');
    const fromCandles = changesFromCandles(ohlcv);
    change7d = fromCandles.change7d;
    if (change7d != null) {
      change7dSource = '/onchain/networks/solana/pools/{pool}/ohlcv/day';
    }
    // 24h 的备用来源：token_price 无数据时才用日 K 的最后一根差值。
    if (change24h == null) {
      change24h = fromCandles.change24h;
      if (change24h != null) {
        change24hSource = '/onchain/networks/solana/pools/{pool}/ohlcv/day';
      }
    }
  }

  const topHolders = parseTopHolders(holders);

  const anyData =
    infoAttr != null || poolsAttr != null || priceUsd != null || pools.length > 0;
  if (!anyData) return null;

  const data: TokenData = {
    tokenInfo: {
      name: str(infoAttr?.name) ?? str(poolsAttr?.name),
      symbol: str(infoAttr?.symbol) ?? str(poolsAttr?.symbol),
      gtScore: num(infoAttr?.gt_score),
      mintAuthority: authority(infoAttr, 'mint_authority'),
      freezeAuthority: authority(infoAttr, 'freeze_authority'),
      holders:
        isObj(infoAttr?.holders) ? num(infoAttr.holders.count) : null,
    },
    topPools: pools,
    topHolders,
    ohlcv: { change24h, change7d },
    priceUsd,
    sources: {
      price: '/onchain/simple/networks/solana/token_price/{addresses}',
      tokenInfo: '/onchain/networks/solana/tokens/{address}/info',
      pools: '/onchain/networks/solana/tokens/{address}?include=top_pools',
      holders: '/onchain/networks/solana/tokens/{address}/top_holders',
      ohlcv: '/onchain/networks/solana/pools/{pool}/ohlcv/day',
      change24h: change24hSource,
      change7d: change7dSource,
    },
  };
  return data;
}
