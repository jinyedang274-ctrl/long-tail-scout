/**
 * Long-Tail Scout — 观察清单监控。
 *
 * 功能 2（plan.md）：用户把代币地址加进清单；轮询器每 10 分钟跑一次，
 * 对每个地址拉一次 CoinGecko 快照，与上次快照对比，触发阈值就写一条
 * 带“为什么”的提醒进 data/alerts.json。
 *
 * 提醒阈值（确定性规则）：
 *   1. 1h 价格 ±10%      → price_spike / price_drop
 *   2. 流动性 1h 内骤降 ≥30% → liquidity_drop
 *   3. 前 10 名持有人占比变化 ≥5 个百分点 → holder_concentration
 *
 * 数据来源（全部真实，拿不到写“无数据”）：
 * - 价格 / 顶级池流动性 / 1h 涨跌 / 1h 成交与买卖笔数：
 *   GET /onchain/networks/solana/tokens/{address}?include=top_pools
 * - 前 10 名持有人占比：
 *   GET /onchain/networks/solana/tokens/{address}/top_holders
 *   （无数据时退化用 info 端点的 distribution_percentage.top_10）
 *
 * 持久化：data/watchlist.json（清单 + 快照历史）、data/alerts.json。
 * 同一地址 + 同一类型 1 小时内只报一次（去重），避免轮询刷屏。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  getTokenInfo,
  getTokenWithPools,
  getTopHolders,
} from './coingecko.js';
import {
  parseInfoTop10Share,
  parseTokenWithPools,
  parseTopHolders,
} from './parse.js';

// ---------------------------------------------------------------------------
// 阈值（改规则只改这里 + WATCHLIST.md）
// ---------------------------------------------------------------------------

/** 1h 价格涨跌触发阈值（%） */
export const PRICE_CHANGE_1H_PCT = 10;
/** 流动性 1h 内骤降触发阈值（%） */
export const LIQUIDITY_DROP_PCT = 30;
/** 前 10 名持有人占比变化触发阈值（百分点） */
export const TOP10_CHANGE_PP = 5;
/** 同一地址 + 同一类型提醒的去重窗口（ms） */
export const ALERT_DEDUP_MS = 60 * 60 * 1000;
/** 每个地址保留的快照历史条数（10 分钟一轮 ≈ 覆盖 4 小时） */
export const SNAPSHOT_HISTORY_KEEP = 24;
/** 默认轮询间隔（ms） */
export const DEFAULT_POLL_INTERVAL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface TokenSnapshot {
  address: string;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  /** 顶级池 API 自带的 1h 涨跌（%）；无数据为 null。 */
  priceChange1hPct: number | null;
  topPoolAddress: string | null;
  topPoolName: string | null;
  /** 顶级池流动性（reserve_in_usd，USD）。 */
  topPoolLiquidityUsd: number | null;
  topPoolVolume1hUsd: number | null;
  topPoolBuys1h: number | null;
  topPoolSells1h: number | null;
  /** 前 10 名持有人占比之和（%）。 */
  top10HoldersSharePct: number | null;
  checkedAt: string; // ISO 时间戳
}

export interface WatchlistEntry {
  address: string;
  symbol: string | null;
  name: string | null;
  addedAt: string; // ISO 时间戳
  /** 最近一次快照；null = 还没跑过轮询。 */
  lastSnapshot: TokenSnapshot | null;
  /** 快照历史（按时间升序，最新在末尾）。 */
  history: TokenSnapshot[];
}

export type AlertType =
  | 'price_spike'
  | 'price_drop'
  | 'liquidity_drop'
  | 'holder_concentration';

export interface Alert {
  token: string; // symbol 或地址缩写
  address: string;
  type: AlertType;
  message: string;
  /** 为什么触发：价格动作 + 池子活动，全部用真实拉到的数据写。 */
  why: string;
  timestamp: string; // ISO 时间戳
}

// ---------------------------------------------------------------------------
// 持久化（JSON 文件，原子写：先写临时文件再 rename）
// ---------------------------------------------------------------------------

export function defaultDataDir(): string {
  // CommonJS 仓库：用 __dirname（repo/src → repo/data）。
  return join(__dirname, '..', 'data');
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  ensureDir(dirname(file));
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

export function loadWatchlist(dataDir: string): WatchlistEntry[] {
  return readJson<WatchlistEntry[]>(join(dataDir, 'watchlist.json'), []);
}

export function saveWatchlist(
  dataDir: string,
  entries: WatchlistEntry[],
): void {
  writeJson(join(dataDir, 'watchlist.json'), entries);
}

export function loadAlerts(dataDir: string): Alert[] {
  return readJson<Alert[]>(join(dataDir, 'alerts.json'), []);
}

export function saveAlerts(dataDir: string, alerts: Alert[]): void {
  writeJson(join(dataDir, 'alerts.json'), alerts);
}

// ---------------------------------------------------------------------------
// 清单操作
// ---------------------------------------------------------------------------

export function addToken(
  dataDir: string,
  address: string,
  symbol: string | null = null,
  name: string | null = null,
): WatchlistEntry {
  const entries = loadWatchlist(dataDir);
  const existing = entries.find((e) => e.address === address);
  if (existing) return existing;
  const entry: WatchlistEntry = {
    address,
    symbol,
    name,
    addedAt: new Date().toISOString(),
    lastSnapshot: null,
    history: [],
  };
  entries.push(entry);
  saveWatchlist(dataDir, entries);
  return entry;
}

export function removeToken(dataDir: string, address: string): boolean {
  const entries = loadWatchlist(dataDir);
  const next = entries.filter((e) => e.address !== address);
  if (next.length === entries.length) return false;
  saveWatchlist(dataDir, next);
  return true;
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

/** 拉一次快照：价格 + 顶级池 + 前 10 名持有人。任一端点失败对应字段为 null。 */
export async function fetchSnapshot(
  address: string,
): Promise<TokenSnapshot | null> {
  const [poolsRaw, holdersRaw, infoRaw] = await Promise.all([
    getTokenWithPools(address),
    getTopHolders(address),
    getTokenInfo(address),
  ]);
  if (poolsRaw == null && holdersRaw == null && infoRaw == null) {
    return null;
  }
  const pools = parseTokenWithPools(poolsRaw);
  const holders = parseTopHolders(holdersRaw);
  const top10 =
    holders.top10SharePct ?? parseInfoTop10Share(infoRaw);
  return {
    address,
    symbol: pools.symbol,
    name: pools.name,
    priceUsd: pools.priceUsd,
    priceChange1hPct: pools.priceChange1hPct,
    topPoolAddress: pools.topPool?.address ?? null,
    topPoolName: pools.topPool?.name ?? null,
    topPoolLiquidityUsd: pools.topPool?.liquidityUsd ?? null,
    topPoolVolume1hUsd: pools.volume1hUsd,
    topPoolBuys1h: pools.tx1h.buys,
    topPoolSells1h: pools.tx1h.sells,
    top10HoldersSharePct: top10,
    checkedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 提醒判定（纯函数，可单测；prev = 上一轮快照，oneHourAgo = 约 1 小时前的快照）
// ---------------------------------------------------------------------------

function fmtUsd(n: number | null): string {
  if (n == null) return '无数据';
  return '$' + Math.round(n).toLocaleString('en-US');
}

function fmtPct(n: number | null): string {
  if (n == null) return '无数据';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function fmtInt(n: number | null): string {
  return n == null ? '无数据' : String(n);
}

function tokenLabel(snap: TokenSnapshot): string {
  return snap.symbol ?? `${snap.address.slice(0, 6)}…${snap.address.slice(-4)}`;
}

/** 池子活动一句话（why 用）：1h 成交 + 买卖笔数 + 流动性。 */
function poolActivity(snap: TokenSnapshot): string {
  const vol = fmtUsd(snap.topPoolVolume1hUsd);
  const buys = fmtInt(snap.topPoolBuys1h);
  const sells = fmtInt(snap.topPoolSells1h);
  const liq = fmtUsd(snap.topPoolLiquidityUsd);
  const pool = snap.topPoolName ?? '顶级池';
  return `顶级池 ${pool} 过去 1 小时成交 ${vol}（买入 ${buys} 笔 / 卖出 ${sells} 笔），当前流动性 ${liq}`;
}

export interface EvaluateInput {
  prev: TokenSnapshot | null;
  curr: TokenSnapshot;
  /** 约 1 小时前的快照（历史里离 60 分钟最近、且至少 30 分钟前的那条）；没有则为 null。 */
  oneHourAgo: TokenSnapshot | null;
}

export function evaluateAlerts(input: EvaluateInput): Alert[] {
  const { prev, curr, oneHourAgo } = input;
  const alerts: Alert[] = [];
  const now = curr.checkedAt;
  const label = tokenLabel(curr);

  // 规则 1：1h 价格 ±10%。
  // 优先用顶级池 API 自带的 h1 涨跌；没有时用“当前价 vs 约 1 小时前快照价”现算。
  let change1h: number | null = curr.priceChange1hPct;
  let changeSource = '顶级池 1h 涨跌（CoinGecko）';
  if (change1h == null && oneHourAgo?.priceUsd != null && curr.priceUsd != null) {
    change1h =
      ((curr.priceUsd - oneHourAgo.priceUsd) / oneHourAgo.priceUsd) * 100;
    changeSource = '当前价 vs 约 1 小时前快照价';
  }
  if (change1h != null && Math.abs(change1h) >= PRICE_CHANGE_1H_PCT) {
    const up = change1h > 0;
    const price = fmtUsd(curr.priceUsd);
    alerts.push({
      token: label,
      address: curr.address,
      type: up ? 'price_spike' : 'price_drop',
      message: `${label} 1 小时内${up ? '上涨' : '下跌'} ${fmtPct(change1h)}，现价 ${price}`,
      why:
        `价格动作：1 小时${up ? '上涨' : '下跌'} ${fmtPct(change1h)}（${changeSource}），现价 ${price}。` +
        `池子活动：${poolActivity(curr)}。` +
        `结合 1 小时成交额与买卖笔数看本轮是买盘还是卖盘主导。`,
      timestamp: now,
    });
  }

  // 规则 2：流动性 1h 内骤降 ≥30%（当前流动性 vs 约 1 小时前快照）。
  // 没有 ≥30 分钟前的快照时跳过，不拿“几秒前的快照”冒充 1 小时窗口。
  if (
    oneHourAgo?.topPoolLiquidityUsd != null &&
    curr.topPoolLiquidityUsd != null &&
    oneHourAgo.topPoolLiquidityUsd > 0
  ) {
    const dropPct =
      ((oneHourAgo.topPoolLiquidityUsd - curr.topPoolLiquidityUsd) /
        oneHourAgo.topPoolLiquidityUsd) *
      100;
    if (dropPct >= LIQUIDITY_DROP_PCT) {
      alerts.push({
        token: label,
        address: curr.address,
        type: 'liquidity_drop',
        message:
          `${label} 顶级池流动性 1 小时内骤降 ${dropPct.toFixed(1)}%（${fmtUsd(oneHourAgo.topPoolLiquidityUsd)} → ${fmtUsd(curr.topPoolLiquidityUsd)}）`,
        why:
          `价格动作：现价 ${fmtUsd(curr.priceUsd)}，1h 涨跌 ${fmtPct(curr.priceChange1hPct)}。` +
          `池子活动：流动性从约 1 小时前的 ${fmtUsd(oneHourAgo.topPoolLiquidityUsd)} 降到 ${fmtUsd(curr.topPoolLiquidityUsd)}（-${dropPct.toFixed(1)}%），` +
          `过去 1 小时成交 ${fmtUsd(curr.topPoolVolume1hUsd)}（买入 ${fmtInt(curr.topPoolBuys1h)} 笔 / 卖出 ${fmtInt(curr.topPoolSells1h)} 笔）。` +
          `流动性骤降常意味着 LP 撤池或大额卖出砸盘，滑点会急剧变大，谨慎接盘。`,
        timestamp: now,
      });
    }
  }

  // 规则 3：前 10 名持有人占比变化 ≥5 个百分点（与上一轮快照比）。
  if (
    prev?.top10HoldersSharePct != null &&
    curr.top10HoldersSharePct != null
  ) {
    const delta = curr.top10HoldersSharePct - prev.top10HoldersSharePct;
    if (Math.abs(delta) >= TOP10_CHANGE_PP) {
      const dir = delta > 0 ? '上升' : '下降';
      alerts.push({
        token: label,
        address: curr.address,
        type: 'holder_concentration',
        message:
          `${label} 前 10 名持有人占比${dir} ${Math.abs(delta).toFixed(1)} 个百分点（${prev.top10HoldersSharePct.toFixed(1)}% → ${curr.top10HoldersSharePct.toFixed(1)}%）`,
        why:
          `持有人集中度${dir} ${Math.abs(delta).toFixed(1)} 个百分点：前 10 名占比从 ${prev.top10HoldersSharePct.toFixed(1)}% 变为 ${curr.top10HoldersSharePct.toFixed(1)}%。` +
          `价格动作：现价 ${fmtUsd(curr.priceUsd)}，1h 涨跌 ${fmtPct(curr.priceChange1hPct)}。` +
          `池子活动：${poolActivity(curr)}。` +
          (delta > 0
            ? '大户占比上升意味着筹码更集中，少数地址抛售就能砸盘。'
            : '大户占比下降意味着筹码分散到更多地址，集中抛售风险有所缓解。'),
        timestamp: now,
      });
    }
  }

  return alerts;
}

/** 从快照历史里找“约 1 小时前”的那条：离 60 分钟最近、且至少 30 分钟前。 */
export function snapshotAboutOneHourAgo(
  history: TokenSnapshot[],
  nowMs: number,
): TokenSnapshot | null {
  let best: TokenSnapshot | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const snap of history) {
    const ageMs = nowMs - Date.parse(snap.checkedAt);
    if (ageMs < 30 * 60 * 1000) continue;
    const diff = Math.abs(ageMs - 60 * 60 * 1000);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = snap;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// 轮询
// ---------------------------------------------------------------------------

export interface PollResult {
  checked: number;
  failed: string[];
  newAlerts: Alert[];
}

function isDuplicate(existing: Alert[], alert: Alert): boolean {
  const t = Date.parse(alert.timestamp);
  return existing.some(
    (a) =>
      a.address === alert.address &&
      a.type === alert.type &&
      t - Date.parse(a.timestamp) < ALERT_DEDUP_MS,
  );
}

/** 跑一轮：对清单里每个地址拉快照、判定提醒、写回 JSON。 */
export async function pollOnce(dataDir: string): Promise<PollResult> {
  const entries = loadWatchlist(dataDir);
  const storedAlerts = loadAlerts(dataDir);
  const newAlerts: Alert[] = [];
  const failed: string[] = [];
  let checked = 0;

  for (const entry of entries) {
    const snap = await fetchSnapshot(entry.address);
    if (snap == null) {
      failed.push(entry.address);
      continue;
    }
    checked += 1;
    if (entry.symbol == null) entry.symbol = snap.symbol;
    if (entry.name == null) entry.name = snap.name;
    const prev = entry.lastSnapshot;
    const oneHourAgo = snapshotAboutOneHourAgo(
      entry.history,
      Date.parse(snap.checkedAt),
    );
    const alerts = evaluateAlerts({ prev, curr: snap, oneHourAgo });
    for (const alert of alerts) {
      if (!isDuplicate(storedAlerts, alert) && !isDuplicate(newAlerts, alert)) {
        newAlerts.push(alert);
        storedAlerts.push(alert);
      }
    }
    entry.lastSnapshot = snap;
    entry.history.push(snap);
    if (entry.history.length > SNAPSHOT_HISTORY_KEEP) {
      entry.history = entry.history.slice(-SNAPSHOT_HISTORY_KEEP);
    }
  }

  saveWatchlist(dataDir, entries);
  if (newAlerts.length > 0) saveAlerts(dataDir, storedAlerts);
  return { checked, failed, newAlerts };
}

/**
 * 启动轮询：立即跑一轮，之后每 intervalMs 跑一轮。
 * 返回 stop() 停止。intervalMs 默认 10 分钟（测试时可传短间隔）。
 */
export function startPolling(
  dataDir: string,
  intervalMs: number = DEFAULT_POLL_INTERVAL_MS,
): { stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const run = async (): Promise<void> => {
    if (stopped) return;
    try {
      const result = await pollOnce(dataDir);
      console.log(
        `[watchlist] poll: checked=${result.checked} failed=${result.failed.length} newAlerts=${result.newAlerts.length}`,
      );
      for (const a of result.newAlerts) {
        console.log(`[watchlist] ALERT ${a.type} ${a.token}: ${a.message}`);
      }
    } catch (err) {
      console.error('[watchlist] poll failed:', err);
    }
  };

  void run();
  timer = setInterval(() => void run(), intervalMs);
  return {
    stop: () => {
      stopped = true;
      if (timer !== null) clearInterval(timer);
    },
  };
}
