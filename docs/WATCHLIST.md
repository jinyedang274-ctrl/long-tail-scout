# Long-Tail Scout — 观察清单与钱包检查

> staging 模块：`staging/watchlist/`。协调员集成进 `repo/server.ts` 后，
> 本目录的 `src/` 文件按“集成”一节搬过去（或直接 import）。
> 数据全部来自 CoinGecko API（network=solana），拿不到的字段写“无数据”，不编数字。
> 只读：不做交易、不连钱包、不签名。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `src/watchlist.ts` | 观察清单：JSON 持久化、快照、轮询器、提醒判定 |
| `src/wallet.ts` | 钱包检查 `checkWallet(address)` |
| `src/parse.ts` | CoinGecko 原始响应解析 + 评分输入组装（`assembleTokenData`） |
| `test-watchlist.ts` | 测试：合成判定 10 断言 + 真实两轮轮询 + 真实钱包检查 |
| `package.json` / `tsconfig.json` | 独立包：typescript@5.9.3（不要用 TS 7.0.2，有 node:fs 导入问题） |
| `data/` | 运行时数据：`watchlist.json`、`alerts.json`（gitignored，不进仓库） |

## 清单数据结构

`data/watchlist.json`：`WatchlistEntry[]`。

```jsonc
{
  "address": "So11111111111111111111111111111111111111112",
  "symbol": "SOL",
  "name": "Wrapped SOL",
  "addedAt": "2026-12-07T07:40:00.000Z",
  "lastSnapshot": { /* TokenSnapshot，见下 */ },
  "history": [ /* TokenSnapshot[]，按时间升序，最多保留 24 条 */ ]
}
```

`TokenSnapshot`（每轮拉一次）：

| 字段 | 来源端点 |
| --- | --- |
| `priceUsd` | `/onchain/networks/solana/tokens/{address}?include=top_pools`（`data.attributes.price_usd`） |
| `priceChange1hPct` | 同上，`included` 顶级池的 `price_change_percentage.h1` |
| `topPoolAddress` / `topPoolName` / `topPoolLiquidityUsd` | 同上，流动性最大的池，`reserve_in_usd` |
| `topPoolVolume1hUsd` / `topPoolBuys1h` / `topPoolSells1h` | 同上，顶级池 `volume_usd.h1`、`transactions.h1` |
| `top10HoldersSharePct` | `/onchain/networks/solana/tokens/{address}/top_holders`（前 10 名 `percentage` 之和；无数据时退化用 info 端点的 `holders.distribution_percentage.top_10`） |
| `checkedAt` | 本轮拉取时间 |

`data/alerts.json`：`Alert[]`，首次有提醒时才创建文件。

```jsonc
{
  "token": "SOL",
  "address": "So11111111111111111111111111111111111111112",
  "type": "price_spike",        // price_spike | price_drop | liquidity_drop | holder_concentration
  "message": "SOL 1 小时内上涨 +12.00%，现价 $68.80",
  "why": "价格动作：……。池子活动：……。",
  "timestamp": "2026-12-07T07:40:00.000Z"
}
```

## 提醒规则

| # | 规则 | 触发条件 | 判定依据 |
| --- | --- | --- | --- |
| 1 | 价格异动 | 1h 涨跌 ≥ +10% → `price_spike`；≤ −10% → `price_drop` | 优先用顶级池 API 自带的 h1 涨跌；没有时用“当前价 vs 约 1 小时前快照价”现算 |
| 2 | 流动性骤降 | 1h 内流动性下降 ≥ 30% → `liquidity_drop` | 当前顶级池 `reserve_in_usd` vs 约 1 小时前快照（历史里离 60 分钟最近、且至少 30 分钟前的那条）；没有符合条件的旧快照时**跳过**，不拿几分钟前的快照冒充 1 小时窗口 |
| 3 | 持有人集中度突变 | 前 10 名占比变化 ≥ 5 个百分点 → `holder_concentration` | 与上一轮快照对比 |

补充规则：

- 同一地址 + 同一类型 1 小时内只报一次（`ALERT_DEDUP_MS`），避免轮询刷屏。
- 任一字段无数据时该条规则跳过，不误报；`why` 只写真实拉到的数字，缺失写“无数据”。
- `why` 格式固定为“价格动作 + 池子活动”：价格（现价、1h 涨跌）+ 顶级池 1h 成交额、买卖笔数、流动性变化；集中度提醒另加占比变化方向与含义。

## 轮询器

- `pollOnce(dataDir)`：跑一轮（清单里每个地址拉快照 → 判定 → 写回 JSON），返回 `{ checked, failed, newAlerts }`。
- `startPolling(dataDir, intervalMs = 10 * 60 * 1000)`：立即跑一轮，之后每 `intervalMs` 跑一轮；返回 `{ stop }`。间隔可配，测试时可传短间隔（`test-watchlist.ts` 直接调两次 `pollOnce`，间隔 10 秒）。
- 快照历史每地址保留最近 24 条（10 分钟一轮 ≈ 覆盖 4 小时，够找“约 1 小时前”的快照）。
- 注意：CoinGecko 调用层对价格类端点有 60 秒缓存，短间隔测试时第二轮可能读到缓存快照——测试只断言结构与轮数，不以此判定价格变化。

## 钱包检查

`checkWallet(address, { scoreTopN = 5, maxHoldings = 50 })` →

```ts
{
  address,
  holdings: [{  // 按市值倒序，最多 50 条
    token, symbol, name, balance, valueUsd,
    pnlUsd,            // 无逐币数据时 null（“无数据”）
    h24ChangePct, liquidityUsd, shareOfWalletPct,
    riskFlag,          // HIGH | MEDIUM | LOW
    score, verdict,    // 仅前 N 名持仓有值（评分模块打分），其余 null
  }],
  totalValueUsd,       // API 的 total_value_usd
  holdingsTotal,       // API 的 total_holdings（含未返回的长尾条数）
  totalPnlUsd,         // 无逐币数据时 null
  scoredCount,
  checkedAt,
  sources: [/* balances 端点，pnl 端点 */],
}
```

风险标注（两层，取更严的）：

1. **前 N（默认 5）名持仓**：拉该代币的 token / info / top_holders，
   组装 `TokenData` 后用评分模块 `scoreToken()` 真打分（import 自
   `../../scoring/src/scoring.ts`），verdict AVOID → HIGH、CAUTION → MEDIUM、
   WATCH → LOW。7d 涨跌钱包接口不给，记 null（不编）。
2. **其余持仓**：简单规则，只用 balances 自带字段——流动性 < $10k 或
   |24h 涨跌| > 50% 或占钱包 > 50% → HIGH；流动性 < $100k 或 |24h| > 25%
   或占比 > 25% → MEDIUM；其余 LOW。

已知限制（实测，2026-12-07）：

- `repo/src/coingecko.ts` 的 `getWalletPnl()` 没带 `networks` 参数，
  服务端报 400 `"Missing required parameter: networks"`，返回 null。
  `wallet.ts` 先调它，拿不到时用本地 `fetchWalletPnlRaw()` 补调一次
  （带 `?networks=solana`）。**repo 那行修好后应删掉这个 workaround**。
  集成时建议直接把 `getWalletPnl` 改成
  `` `/onchain/wallets/${enc(address)}/pnl?networks=solana` ``。
- 实测的两个大钱包 pnl 接口返回 200 但 `token_stats` 为空、
  realized/unrealized 均为 0——服务端没有该钱包的逐币盈亏数据。
  此时 `pnlUsd` / `totalPnlUsd` 记 null，不把 0 当成“盈亏就是 0”
  （`parsePnl` 只在 `total_tokens > 0` 时才采信总盈亏）。
- 无价格的持仓（4 条，见 DEVLOG）`valueUsd` 为 null，按市值排在末尾。

## 如何集成进 server.ts

`repo/src/server.ts` 里已有占位路由（`GET /api/watchlist`、
`POST /api/watchlist`、`GET /api/alerts`、`GET /api/wallet`），
按下面替换。`server.ts` 是 CommonJS（`module: commonjs`），
而本 staging 包是 ESM（`type: module` + NodeNext）；集成时：

- 把 `src/watchlist.ts`、`src/wallet.ts`、`src/parse.ts` 三个文件
  原样拷进 `repo/src/`，把相对 import 改成 `./coingecko.js`（repo 内）
  和 `../../staging/scoring/src/scoring.js`（评分模块集成进 repo 后改成
  `./scoring.js`），其余逻辑不用动；`data/` 目录放 `repo/data/`
  （gitignore 里加 `data/*.json`）。

建议的路由（替换占位）：

```ts
import { addToken, loadAlerts, loadWatchlist, pollOnce, removeToken, startPolling } from './watchlist.js';
import { checkWallet } from './wallet.js';

const DATA_DIR = path.join(__dirname, '..', 'data');
// 服务启动时起轮询（10 分钟一轮）；也可只在有清单时起。
startPolling(DATA_DIR);

// GET /api/watchlist → 清单 + 每项的 lastSnapshot
app.get('/api/watchlist', (_req, res) => {
  res.json({ entries: loadWatchlist(DATA_DIR) });
});

// POST /api/watchlist { address } → 加入清单（已存在返回原条目）
app.post('/api/watchlist', (req, res) => {
  const address = String(req.body?.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address required' });
  res.status(201).json({ entry: addToken(DATA_DIR, address) });
});

// DELETE /api/watchlist { address } → 移出清单（新增路由，建议补）
app.delete('/api/watchlist', (req, res) => {
  const address = String(req.body?.address ?? '').trim();
  res.json({ removed: removeToken(DATA_DIR, address) });
});

// GET /api/alerts → 提醒时间线（最新在前），可选 ?address= 过滤
app.get('/api/alerts', (req, res) => {
  const all = loadAlerts(DATA_DIR).slice().reverse();
  const address = typeof req.query.address === 'string' ? req.query.address : null;
  res.json({ alerts: address ? all.filter((a) => a.address === address) : all });
});

// GET /api/wallet?address=… → checkWallet 结果（只读）
app.get('/api/wallet', async (req, res) => {
  const address = String(req.query.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address query required' });
  res.json(await checkWallet(address));
});

// 可选：POST /api/watchlist/poll → 手动触发一轮（演示时用，不用等 10 分钟）
app.post('/api/watchlist/poll', async (_req, res) => {
  res.json(await pollOnce(DATA_DIR));
});
```

集成注意事项：

- `.env` 仍放 `repo/.env`（`COINGECKO_API_KEY`），`repo/.gitignore` 已覆盖；
  本 staging 包的测试用 dotenv 显式读 `../../repo/.env`。
- `npm install` 时 repo 侧需补 `dotenv`（仅当 server 侧要读 .env；目前
  `coingecko.ts` 直接读 `process.env`，启动方式不变即可）。
- 轮询是进程内 `setInterval`：单实例本地演示够用；多实例部署会重复跑，
  上线前需加锁或抽成独立进程（v2）。
- `data/*.json` 不进仓库；演示前先往清单里加 1–2 个真实代币跑一轮预热，
  让 `lastSnapshot` / `history` 有数据。

## 前端展示建议

- 仪表盘顶部：观察清单卡片——每币一行：symbol、现价、1h 涨跌（红/绿）、
  顶级池流动性、前 10 名占比、上次检查时间；点一行展开快照历史迷你折线
  （价格 + 流动性，取 `history`）。
- 提醒时间线：`GET /api/alerts` 倒序列表；按类型给颜色
  （price_spike 绿 / price_drop 红 / liquidity_drop 橙 / holder_concentration 紫）；
  每条展开显示 `why` 全文；`why` 里出现的数字即来源数字，不再二次加工。
- 钱包检查：输入框 + “检查”按钮；结果表按市值倒序：symbol、市值、占比、
  24h 涨跌、流动性、`score` + verdict（仅前 5 名有）、riskFlag 徽章
  （HIGH 红 / MEDIUM 黄 / LOW 灰）；`pnlUsd` 为 null 的格子写“无数据”，
  不要显示 $0。顶部汇总：总市值、持仓条数（`holdingsTotal`，含未列出的长尾）、
  总盈亏（无数据时写“无数据”）。
- 所有展示 CoinGecko 数据处署名 “Data by CoinGecko API”；分数与 riskFlag
  旁注明“本产品自算，非 CoinGecko 字段”。

## 本地运行

```bash
cd staging/watchlist
npm install
npm run typecheck   # npx tsc --noEmit
npm test            # npx tsx test-watchlist.ts（约 30 秒，含 10 秒轮询间隔）
```
