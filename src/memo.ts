/**
 * Long-Tail Scout — 尽调备忘生成器
 *
 * buildMemo(address, data, scoreResult) 返回一份 Markdown 字符串。
 * 备忘文字全部由模板根据真实数据生成，不用 LLM，不编数字：
 * 拿不到的字段写 "无数据"。
 *
 * 每处数字都标注来源端点（来自 TokenData.sources 或默认端点）。
 * 分数与结论是我们自己算的，备忘里明确声明不是 CoinGecko 的字段。
 */

import { ENDPOINTS } from './scoring.js';
import type { ScoreResult, TokenData, Verdict } from './types.js';

const NO_DATA = '无数据';

function fmtUsd(n: number | null): string {
  if (n == null) return NO_DATA;
  if (n === 0) return '$0';
  if (n < 0.01) return '$' + n.toPrecision(2);
  if (n < 1) return '$' + n.toFixed(4);
  return '$' + Math.round(n).toLocaleString('en-US');
}

function fmtPrice(n: number | null): string {
  if (n == null) return NO_DATA;
  if (n < 0.0001) return '$' + n.toExponential(2);
  if (n < 0.01) return '$' + n.toPrecision(3);
  if (n < 1) return '$' + n.toFixed(4);
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPct(n: number | null): string {
  if (n == null) return NO_DATA;
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function fmtInt(n: number | null): string {
  if (n == null) return NO_DATA;
  return Math.round(n).toLocaleString('en-US');
}

function verdictZh(v: Verdict): string {
  switch (v) {
    case 'WATCH': return 'WATCH（可观察）';
    case 'CAUTION': return 'CAUTION（谨慎）';
    case 'AVOID': return 'AVOID（回避）';
  }
}

function verdictLine(v: Verdict): string {
  switch (v) {
    case 'WATCH':
      return '基本面与流动性未见明显危险信号，可放入观察清单继续盯盘。';
    case 'CAUTION':
      return '存在值得注意的风险点，仓位宜小，先观察再决定。';
    case 'AVOID':
      return '多项高风险信号叠加，建议回避，不要追高。';
  }
}

function authorityZh(a: 'renounced' | 'active' | 'unknown'): string {
  return a === 'renounced' ? '已放弃' : a === 'active' ? '未放弃' : NO_DATA;
}

/**
 * 生成一份尽调备忘（Markdown）。
 * @param address Solana 代币 mint 地址
 * @param data 组装好的代币数据（与 scoreToken 用的是同一份输入）
 * @param result scoreToken 的输出
 */
export function buildMemo(address: string, data: TokenData, result: ScoreResult): string {
  const src = data.sources ?? {};
  const info = data.tokenInfo;
  const name = info.name ?? NO_DATA;
  const symbol = info.symbol ? ` (${info.symbol})` : '';
  const priceSrc = src.price ?? ENDPOINTS.tokenPools;
  const poolsSrc = src.pools ?? ENDPOINTS.tokenPools;
  const infoSrc = src.tokenInfo ?? ENDPOINTS.tokenInfo;
  const holdersSrc = src.holders ?? ENDPOINTS.topHolders;
  const ohlcvSrc = src.ohlcv ?? ENDPOINTS.ohlcvDay;
  const change24hSrc = src.change24h ?? ohlcvSrc;
  const change7dSrc = src.change7d ?? ohlcvSrc;

  const topPool = [...data.topPools].sort(
    (a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1),
  )[0];
  const topPoolName = topPool?.name ?? NO_DATA;
  const topPoolLiq = fmtUsd(topPool?.liquidityUsd ?? null);
  const topPoolVol = fmtUsd(topPool?.volume24h ?? null);
  const topPoolAge =
    topPool?.poolAgeDays == null
      ? NO_DATA
      : topPool.poolAgeDays < 1
        ? '<1 天'
        : `约 ${Math.round(topPool.poolAgeDays)} 天`;

  const holdersTotal = fmtInt(info.holders);
  const top10 =
    data.topHolders == null
      ? NO_DATA
      : `${[...data.topHolders]
          .sort((a, b) => b.sharePct - a.sharePct)
          .slice(0, 10)
          .reduce((s, h) => s + h.sharePct, 0)
          .toFixed(1)}%`;

  const reasonsMd = result.reasons
    .map((r, i) => {
      const sign = r.points > 0 ? `+${r.points}` : `${r.points}`;
      return `${i + 1}. **${r.label}**：${r.value}（${sign} 分）——来源：\`${r.source}\``;
    })
    .join('\n');

  const lines: string[] = [
    `# 代币尽调备忘：${name}${symbol}`,
    '',
    `**地址：** \`${address}\``,
    '',
    `## 结论：${result.verdict} —— ${result.score}/100`,
    '',
    verdictLine(result.verdict),
    '',
    '> 评分说明：本分数与结论由 Long-Tail Scout 按公开确定性规则自算，**不是 CoinGecko 的字段**，不代表 CoinGecko 的观点。',
    '',
    '## 关键数字',
    '',
    '| 指标 | 数值 | 来源 |',
    '| --- | --- | --- |',
    `| 价格 | ${fmtPrice(data.priceUsd)} | \`${priceSrc}\` |`,
    `| 24h 涨跌 | ${fmtPct(data.ohlcv.change24h)} | \`${change24hSrc}\` |`,
    `| 7d 涨跌 | ${fmtPct(data.ohlcv.change7d)} | \`${change7dSrc}\` |`,
    `| 顶级池 | ${topPoolName} | \`${poolsSrc}\` |`,
    `| 顶级池流动性 | ${topPoolLiq} | \`${poolsSrc}\` |`,
    `| 顶级池 24h 交易量 | ${topPoolVol} | \`${poolsSrc}\` |`,
    `| 顶级池池龄 | ${topPoolAge} | \`${poolsSrc}\` |`,
    `| 持有人总数 | ${holdersTotal} | \`${infoSrc}\` |`,
    `| 前 10 名持有人占比 | ${top10} | \`${holdersSrc}\` |`,
    `| GT Score | ${info.gtScore == null ? NO_DATA : `${info.gtScore}/100`} | \`${infoSrc}\` |`,
    `| Mint 权限 | ${authorityZh(info.mintAuthority)} | \`${infoSrc}\` |`,
    `| Freeze 权限 | ${authorityZh(info.freezeAuthority)} | \`${infoSrc}\` |`,
    '',
    '## 评分理由（逐条）',
    '',
    reasonsMd,
    '',
    '## 免责声明',
    '',
    '- 本备忘所有数字来自 CoinGecko API；分数与结论为本产品按公开规则自算，不构成投资建议。',
    '- 标注“无数据”的字段为当前 API 未返回（部分端点需 Analyst key），不代表该项安全或危险。',
    '- 长尾代币波动极大、归零与 rug 风险高，请自行核对原始数据后再做任何决定。',
    '',
    '---',
    '',
    'Data by CoinGecko API',
    '',
  ];

  return lines.join('\n');
}
