// Long-Tail Scout — 评分输入 / 输出类型定义
// 数据来源：CoinGecko API（onchain 端点 + /coins 端点）。
// 约定：拿不到的字段一律用 null（或 'unknown'），绝不编数字。

/** mint / freeze 权限状态（三态：已放弃 / 未放弃 / 未知） */
export type AuthorityState = 'renounced' | 'active' | 'unknown';

export interface TokenInfo {
  name: string | null;
  symbol: string | null;
  /** CoinGecko GT Score（0–100），null = 无数据 */
  gtScore: number | null;
  /** mint 权限：null 在 API 里表示已放弃；字段缺失则为 'unknown' */
  mintAuthority: AuthorityState;
  freezeAuthority: AuthorityState;
  /** 持有人总数，null = 无数据 */
  holders: number | null;
}

export interface PoolInfo {
  address: string;
  name: string | null;
  /** 池内储备价值（USD），即流动性；null = 无数据 */
  liquidityUsd: number | null;
  /** 24h 交易量（USD），null = 无数据 */
  volume24h: number | null;
  /** 池龄（天），由 pool_created_at 算出；null = 无数据 */
  poolAgeDays: number | null;
}

export interface HolderShare {
  address: string;
  /** 该地址持仓占总供应量的百分比（0–100） */
  sharePct: number;
}

/**
 * 评分输入：由调用层（assembler）把各 CoinGecko 端点的原始响应
 * 组装成这个对象。评分引擎只读这个对象，不直接调 API。
 */
export interface TokenData {
  tokenInfo: TokenInfo;
  /** 顶级池子（按流动性排序），一般取前 3 个 */
  topPools: PoolInfo[];
  /** 前 N 名持有人（按占比排序）；null = 端点无数据（需 Analyst key） */
  topHolders: HolderShare[] | null;
  /** 涨跌幅（百分比数字，如 5.5 表示 +5.5%）；null = 无数据 */
  ohlcv: {
    change24h: number | null;
    change7d: number | null;
  };
  /** 当前价格（USD），null = 无数据 */
  priceUsd: number | null;
  /**
   * 每个字段实际取数的端点（供备忘标注来源）。不填时备忘用默认端点。
   * 例：ohlcv: '/coins/wrapped-solana'（market_data 的 24h/7d 涨跌）
   */
  sources?: {
    price?: string;
    tokenInfo?: string;
    pools?: string;
    holders?: string;
    ohlcv?: string;
    /**
     * 24h / 7d 涨跌各自的实际来源（与 ohlcv 不同时才填）：
     * 24h 通常来自 token_price 端点的 h24_price_change_percentage，
     * 7d 来自基础池的日 K。备忘与评分理由按这两个字段标注。
     */
    change24h?: string;
    change7d?: string;
  };
}

export interface ScoreReason {
  /** 规则名，如 "顶级池流动性" */
  label: string;
  /** 人类可读的数值，如 "$1,972,784,381" 或 "无数据" */
  value: string;
  /** 来源端点 */
  source: string;
  /** 本条加 / 扣分（正数为加分，负数为扣分） */
  points: number;
}

export type Verdict = 'WATCH' | 'CAUTION' | 'AVOID';

export interface ScoreResult {
  /** 0–100 */
  score: number;
  verdict: Verdict;
  reasons: ScoreReason[];
}
