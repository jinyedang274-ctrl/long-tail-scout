/**
 * CoinGecko API call layer for Long-Tail Scout.
 *
 * Data source: CoinGecko API (Onchain endpoints, network=solana).
 * - No key  -> free Demo API: https://api.coingecko.com/api/v3
 *   (note: some Onchain endpoints, e.g. token info and token price,
 *   reject key-less requests with 401 — a free Demo key sent as
 *   `x-cg-demo-api-key` unlocks them; see COINGECKO_DEMO_API_KEY)
 * - COINGECKO_API_KEY set -> Pro API: https://pro-api.coingecko.com/api/v3
 *   with header `x-cg-pro-api-key`.
 * - COINGECKO_BASE_URL, if set, overrides the base URL.
 *
 * Every function returns the raw JSON response, or null on any failure.
 * Functions never throw and never invent data: a null means "no data".
 */

const DEMO_BASE_URL = "https://api.coingecko.com/api/v3";
const PRO_BASE_URL = "https://pro-api.coingecko.com/api/v3";

// TTLs (ms) to stay under the Demo API's low rate limit.
const PRICE_CACHE_TTL_MS = 60 * 1000; // price-like endpoints: 60s
const INFO_CACHE_TTL_MS = 5 * 60 * 1000; // info-like endpoints: 5 min

type CacheEntry = { expiresAt: number; data: unknown };
const cache = new Map<string, CacheEntry>();

function baseUrl(): string {
  if (process.env.COINGECKO_BASE_URL) return process.env.COINGECKO_BASE_URL;
  return process.env.COINGECKO_API_KEY ? PRO_BASE_URL : DEMO_BASE_URL;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json" };
  if (process.env.COINGECKO_API_KEY) {
    h["x-cg-pro-api-key"] = process.env.COINGECKO_API_KEY;
  } else if (process.env.COINGECKO_DEMO_API_KEY) {
    h["x-cg-demo-api-key"] = process.env.COINGECKO_DEMO_API_KEY;
  }
  return h;
}

async function get<T>(path: string, ttlMs: number): Promise<T | null> {
  const url = `${baseUrl()}${path}`;
  const cached = cache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data as T;
  }
  try {
    const res = await fetch(url, { headers: headers() });
    if (!res.ok) {
      console.error(`[coingecko] ${res.status} ${res.statusText} GET ${path}`);
      return null;
    }
    const data = (await res.json()) as T;
    cache.set(url, { expiresAt: Date.now() + ttlMs, data });
    return data;
  } catch (err) {
    console.error(`[coingecko] request failed GET ${path}:`, err);
    return null;
  }
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/** Token info: name, logo, GT Score, mint/freeze authorities, holders. */
export function getTokenInfo(address: string): Promise<unknown> {
  return get(`/onchain/networks/solana/tokens/${enc(address)}/info`, INFO_CACHE_TTL_MS);
}

/** Token with top pools: market data + top pools for the token. */
export function getTokenWithPools(address: string): Promise<unknown> {
  return get(
    `/onchain/networks/solana/tokens/${enc(address)}?include=top_pools`,
    PRICE_CACHE_TTL_MS,
  );
}

/** Prices (and 24h change, liquidity) for one or more token addresses.
 * opts adds CoinGecko's include_* params, e.g. h24 price change %,
 * h24 volume and market cap (returned under data.attributes). */
export function getTokenPrice(
  addresses: string[],
  opts?: {
    include24hPriceChange?: boolean;
    include24hVol?: boolean;
    includeMarketCap?: boolean;
  },
): Promise<unknown> {
  if (addresses.length === 0) return Promise.resolve(null);
  const joined = addresses.map(enc).join(",");
  const params = new URLSearchParams();
  if (opts?.include24hPriceChange) params.set("include_24hr_price_change", "true");
  if (opts?.include24hVol) params.set("include_24hr_vol", "true");
  if (opts?.includeMarketCap) params.set("include_market_cap", "true");
  const qs = params.toString();
  return get(
    `/onchain/simple/networks/solana/token_price/${joined}${qs ? `?${qs}` : ""}`,
    PRICE_CACHE_TTL_MS,
  );
}

/** Top holders of a token (holder concentration). */
export function getTopHolders(address: string): Promise<unknown> {
  return get(
    `/onchain/networks/solana/tokens/${enc(address)}/top_holders`,
    INFO_CACHE_TTL_MS,
  );
}

/** OHLCV candles for a pool. timeframe e.g. "day", "hour", "minute". */
export function getPoolOhlcv(poolAddress: string, timeframe: string): Promise<unknown> {
  return get(
    `/onchain/networks/solana/pools/${enc(poolAddress)}/ohlcv/${enc(timeframe)}`,
    PRICE_CACHE_TTL_MS,
  );
}

/** Trending pools on Solana. */
export function getTrendingPools(): Promise<unknown> {
  return get(`/onchain/networks/solana/trending_pools`, PRICE_CACHE_TTL_MS);
}

/** New pools on Solana. */
export function getNewPools(): Promise<unknown> {
  return get(`/onchain/networks/solana/new_pools`, PRICE_CACHE_TTL_MS);
}

/** Wallet token balances on Solana (read-only). */
export function getWalletBalances(address: string): Promise<unknown> {
  return get(
    `/onchain/wallets/${enc(address)}/balances?networks=solana`,
    PRICE_CACHE_TTL_MS,
  );
}

/** Wallet profit / loss on Solana (read-only).
 * 2026-12-07 修复：必须带 ?networks=solana，否则服务端报 400
 * "Missing required parameter: networks"。 */
export function getWalletPnl(address: string): Promise<unknown> {
  return get(`/onchain/wallets/${enc(address)}/pnl?networks=solana`, PRICE_CACHE_TTL_MS);
}
