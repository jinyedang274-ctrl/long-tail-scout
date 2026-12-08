# DEVLOG — Long-Tail Scout skeleton

## 2026-12-07 — Scaffold built

### What was done
- Project scaffold in `~/workspace/superteam/long-tail/repo/`:
  Node.js + TypeScript + Express + static frontend (`public/`).
- `package.json`: express, typescript, tsx (dev). Scripts: `dev`
  (`tsx watch src/server.ts`), `build` (`tsc`), `start`
  (`node dist/server.js`). `tsconfig.json` (strict off, compiles clean).
- `.gitignore`: node_modules, .env, dist. `.env.example`:
  `COINGECKO_API_KEY=` (empty), `COINGECKO_BASE_URL=` commented with
  Demo and Pro addresses, plus optional `COINGECKO_DEMO_API_KEY=`.
- `src/coingecko.ts`: CoinGecko call layer. Demo base by default;
  Pro base + `x-cg-pro-api-key` when `COINGECKO_API_KEY` is set;
  `COINGECKO_BASE_URL` overrides. All 9 required functions exported
  (`getTokenInfo`, `getTokenWithPools`, `getTokenPrice`,
  `getTopHolders`, `getPoolOhlcv`, `getTrendingPools`, `getNewPools`,
  `getWalletBalances`, `getWalletPnl`), endpoints per rules.md
  (`network=solana`). In-memory cache: prices 60s, info 5 min.
  Failures return null and log — never throw, never invent data.
- `src/server.ts`: Express, static `public/`, `GET /api/health`
  returns `{ok:true}`; `/api/memo`, `/api/watchlist` (GET+POST),
  `/api/alerts`, `/api/wallet` return working placeholder JSON
  `{status:"not_implemented_yet"}` (to be filled by later workers).
- `public/index.html` + `app.js` + `style.css`: dashboard shell —
  title, token address input + "Generate memo" button, memo area,
  watchlist area, alerts area, wallet check area. Every data area
  labelled "Data by CoinGecko API".
- `README.md`: run steps, `.env` notes, "How CoinGecko API is used"
  and "How Solana is used" sections.

### Verification (2026-12-07 ~15:30 CST)
- `npm install`: OK (85 packages).
- `npm run build`: OK, `dist/coingecko.js` + `dist/server.js` produced.
- `npm run dev` + curl:
  - `GET /api/health` → `{"ok":true}` ✅
  - `GET /api/memo?address=…` → `{"status":"not_implemented_yet"}` ✅
  - `GET /api/watchlist`, `GET /api/alerts`, `GET /api/wallet?address=…`
    → `{"status":"not_implemented_yet"}` ✅
  - `POST /api/watchlist` → `{"status":"not_implemented_yet"}` ✅
  - `GET /` serves the dashboard HTML ✅
- Real Demo API calls through `src/coingecko.ts` (no key):
  - `getTrendingPools()` → OK, 20 real pools ✅
    (first pool `solana_2SsqUyn6b56CVFYPuntD7Yjz9XMZVVjEq6CFySjof46c`,
    base price ≈ $0.0003729)
  - `getNewPools()` → OK, 20 real pools ✅
  - `getTokenPrice([wSOL])`, `getTokenInfo(wSOL)`, `getPoolOhlcv(…, day)`
    → HTTP 401, null returned, error logged ✅ (by design — see finding)
  - Sanity check via curl: `GET /simple/price?ids=solana` → SOL $61.98 ✅

### Important finding — Demo API without a key is not enough
CoinGecko's key-less Demo API allows `trending_pools`, `new_pools` and
`/simple/price`, but several core Onchain endpoints reject key-less
requests with 401: `"Requests without API key are not allowed for this
endpoint."` — confirmed for `token_price`, `tokens/{address}/info` and
`pools/{pool}/ohlcv/{timeframe}`. These are exactly the endpoints the
research memo needs. Fix: any key works — a free Demo key (header
`x-cg-demo-api-key`) or Jinye's Analyst key (Pro, `x-cg-pro-api-key`).
The call layer already supports both (`COINGECKO_DEMO_API_KEY` /
`COINGECKO_API_KEY` in `.env`); no code change needed once a key exists.
The first `getTrendingPools()` attempt also 401'd once, then worked on
retry — key-less Demo appears flaky/rate-limited; caching is already in
place to reduce calls.

### GitHub
- GitHub connector is connected as `jinyedang-spec` (id 348291940).
- `create_repository` failed: `403 Resource not accessible by integration`
  — the GitHub App installation does not grant repo-creation permission.
  Repo was **not** created on GitHub. Local git repo only, for now.
- Local git config: user.name `Jinye`, user.email
  `348291940+jinyedang-spec@users.noreply.github.com`. No push possible
  until the repo exists on GitHub (needs Jinye to create
  `long-tail-scout` on github.com, or grant the App repo-creation access,
  then `git remote add origin … && git push`).

### Still missing (not this worker's scope)
- Memo scoring logic + memo template (parallel worker).
- Watchlist monitoring loop, alerts, wallet-check implementations
  (placeholder routes only).
- Demo video (≤3 min), README screenshots.
- Analyst key (Jinye must fill the form by 2026-12-12 23:59 UTC) or a
  free Demo key — needed before the memo endpoints return real data.
- Public GitHub repo + push (blocked on the 403 above).

## 2026-12-07 — Scoring engine integrated, GET /api/memo live on real Analyst data

### What was done
- Copied scoring module from `staging/scoring/src/` into `src/`:
  `types.ts`, `scoring.ts`, `memo.ts` (unchanged logic); `SCORING.md`
  copied to `docs/SCORING.md`.
- New `src/assemble.ts`: CoinGecko raw responses → `TokenData`
  (fetch in parallel: `getTokenInfo`, `getTokenWithPools`,
  `getTokenPrice` with 24h-change include params, `getTopHolders`;
  then `getPoolOhlcv(day)` only for a pool where the token is the base
  token — otherwise the candles belong to another token).
  Missing fields stay `null` / `'unknown'`; never invented.
- `src/coingecko.ts`: `getTokenPrice` gained optional include params
  (`include_24hr_price_change` / `include_24hr_vol` /
  `include_market_cap`), backward compatible; no other change.
- `src/server.ts`: `GET /api/memo?address=` implemented —
  validates the address (Solana base58, 32–44 chars → 400),
  `assembleTokenData` → `scoreToken` → `buildMemo` →
  `{address, score, verdict, memo, fetchedAt}`.
  All endpoints returning nothing → 502 `coingecko_unavailable`
  (no fabricated memo). Key is loaded from repo `.env` via dotenv;
  never printed, logged, or included in any response.
- `dotenv` added as a dependency (`npm install dotenv`).

### TypeScript check
- Repo already on TypeScript 5.9.3 (`package.json` `^5.7.2`);
  the TS 7.0.2 / TS2591 problem from the scoring worker does not
  apply here — no version change needed.

### Two real-data bugs found and fixed during integration
1. **24h change source misattribution**: the memo originally labelled
   the 24h change with the OHLCV endpoint, but the value came from
   `token_price`'s `h24_price_change_percentage`. Fixed by splitting
   the source: `TokenData.sources` gained optional `change24h` /
   `change7d` fields (repo copies of `types.ts` / `scoring.ts` /
   `memo.ts` only — staging copies unchanged); each volatility row
   now cites the endpoint that actually supplied its number.
2. **Day candles are not a 24h window**: close-to-close change of the
   last two daily candles is a calendar-day figure, not rolling 24h.
   For a 1-day-old pool it is badly wrong — live check on Blip:
   rolling 24h +~858% vs candle close-to-close −17.30%.
   Fix: 24h always prefers `token_price` rolling h24; candles are
   used only for 7d (and as a fallback for 24h when token_price has
   no value).

### Verification (2026-12-07 ~15:40 CST, Analyst key, Pro endpoints)
- `npm run build`: OK. `GET /api/health` → `{"ok":true}`.
- `GET /api/memo?address=So11111111111111111111111111111111111111112`
  (Wrapped SOL) → **65 / CAUTION** (near WATCH):
  50 + 流动性 $1.97B (+20) − 前 10 名持有人 59.7% (−15)
  − 池龄 <1 天 (−5) + 24h −0.77% (+5) + GT 89.6 (+10)；
  7d 涨跌无数据（0）。Mint / Freeze 权限均已放弃。
  注：WSOL 未到 WATCH 的主因是前 10 名持有人 59.7%——其中第 1 名
  是 LP 地址（30.4%），这是 WSOL 持有人结构的真实形态，不是
  数据错误；另顶级池全是 12 月 6 日新建的 MONERO/SOL 池
  （评分工人 fixture 里已记录的同款 quirk），池龄扣 5 分。
- `GET /api/memo?address=2V1VcRwbu9qpdfApnZ8iMwX8dTjZJK8eRy55jR5Upump`
  (Blip, trending pools #1) → **40 / CAUTION**，比 WSOL 低 25 分：
  50 + 流动性 $56k (0) + 前 10 名 19.2% (+10) − 池龄 <1 天 (−5)
  − 24h +857.57% (−20) + GT 65.7 (+5)；7d 涨跌无数据（0）。
  注：评分工人 fixture 里 Blip 是 25 / AVOID，那是 GT / 持有人
  字段拿不到（记 0 分）时的分数；Analyst key 到位后这两项有了
  真实值（+10、+5），同一套规则打出 40，仍明显低于 WSOL。
- Error cases: 无 `?address=` → 400 `invalid_address`；
  非法地址 → 400；未知代币地址 → 502 `coingecko_unavailable`。
- `public/` 未动；`.env`、`.gitignore` 未动；无 key 写入任何文件
  （除已有的 `.env`）；服务器日志无 key。

### Still missing (not this worker's scope)
- Watchlist monitoring loop, alerts, wallet-check endpoints
  (still placeholders); frontend wiring for the memo (other worker).
- Demo video (≤3 min), README screenshots.
- Public GitHub repo + push (still blocked: no remote yet).

## 2026-12-07 — Watchlist + wallet integrated, all endpoints live end to end

### What was done
- Copied `staging/watchlist/src/` into `src/`: `watchlist.ts`
  (watchlist persistence, snapshot polling, alert rules),
  `wallet.ts` (`checkWallet`), `parse.ts` (CoinGecko response
  parsers + `assembleTokenData`). `WATCHLIST.md` copied to
  `docs/WATCHLIST.md`. Imports adapted to repo style
  (`./coingecko.js`, `./scoring.js`, `./types.js`); the staging
  ESM `import.meta.url` bits were converted to CommonJS
  (`__dirname`-based `defaultDataDir`, debug main-block dropped) —
  repo is `module: commonjs`. No changes to `scoring.ts` / `memo.ts`
  / `assemble.ts` logic.
- **Bug fix (found by the watchlist worker):** `src/coingecko.ts`
  `getWalletPnl()` now calls
  `` `/onchain/wallets/${enc(address)}/pnl?networks=solana` `` —
  without `networks` the server returned 400
  `"Missing required parameter: networks"`. The local workaround
  `fetchWalletPnlRaw()` in `wallet.ts` was deleted; `checkWallet`
  now calls the fixed `getWalletPnl` directly.
- `src/server.ts`: placeholder routes replaced with real ones —
  `GET /api/watchlist`, `POST /api/watchlist` (body `{address}`,
  Solana base58 validated, duplicate add returns existing entry),
  `DELETE /api/watchlist` (new), `GET /api/alerts` (newest first,
  optional `?address=` filter), `POST /api/watchlist/poll`
  (manual poll for demo), `GET /api/wallet?address=`.
  Polling starts on boot, every 10 minutes (`startPolling`).
  Alert dedup: same address + same type once per hour
  (per `WATCHLIST.md`). Data in `repo/data/` (`watchlist.json`,
  `alerts.json`); `data/` added to `.gitignore`.
  PnL with no server data stays `null` — 0 is never treated as
  "PnL is 0" (`parsePnl` only trusts totals when
  `total_tokens > 0`).
- Frontend `public/app.js` wired to the real endpoints: memo form
  → `/api/memo` (renders the Markdown memo + score/verdict),
  watchlist panel → GET/POST/DELETE `/api/watchlist` + Poll-now
  button → `/api/watchlist/poll`, alerts panel → `/api/alerts`
  (color-coded by type, `why` shown), wallet form →
  `/api/wallet` (holdings table, PnL `null` shown as "无数据",
  score/verdict only for the scored top 5). `index.html`
  watchlist section gained an add-token form + Poll-now button.
  Every data area keeps the "Data by CoinGecko API" attribution
  (already in the HTML).

### Verification (2026-12-07 ~15:45 CST, Analyst key, Pro endpoints)
- `npm run build`: OK — `dist/` now includes `watchlist.js`,
  `wallet.js`, `parse.js`.
- Live server (port 3100), four checks:
  1. **Add wSOL to watchlist**: `POST /api/watchlist`
     `{address: So111…1112}` → 201, entry created ✅
     (invalid address → 400 `invalid_address` ✅).
  2. **Manual poll**: `POST /api/watchlist/poll` →
     `{checked: 1, failed: [], newAlerts: []}` ✅; snapshot
     recorded: SOL $61.21, 1h change 0%, top pool MONERO/SOL
     liquidity $1,959,474,944, top-10 holders 59.6606% —
     matches the staging worker's numbers.
  3. **Alerts**: `GET /api/alerts` → `{alerts: []}` ✅ —
     expected: no ±10% move in seconds, and the liquidity rule
     needs a ≥30-min-old snapshot (none yet); the rule itself
     was verified by the staging worker's 10 synthetic asserts.
  4. **Wallet**: `GET /api/wallet?address=AVzP2GeRmqGphJsMxWoqjpUifPpCret7LqWhD8NWQK49`
     (wSOL #2 holder, public CoinGecko top-holders data —
     **not** Jinye's wallet) → total $440,795,564,
     `holdingsTotal` 94, 50 holdings returned, `scoredCount` 5,
     `totalPnlUsd: null` (server has no PnL data for this wallet
     — correctly "no data", not $0) ✅. Top 5 match staging:
     JLP 30 AVOID→HIGH, USDC 50, SOL 65, WBTC 65, WETH 55
     (all CAUTION→MEDIUM except JLP).
  - Extra: `DELETE /api/watchlist` → `{removed: true}` ✅;
    duplicate add returns the existing entry ✅;
    `GET /api/memo?address=wSOL` still 65 / CAUTION ✅
    (scoring path untouched); dashboard `/` serves with 5×
    "Data by CoinGecko API" attributions, `app.js` 200 ✅.
- **No key leak**: server log has zero `[coingecko] 400/401`
  lines (the fixed pnl call now returns 200); `src/` + `dist/`
  contain only the header *name* `x-cg-pro-api-key` and the
  `process.env.COINGECKO_API_KEY` reference — no key value
  anywhere in source, logs, or responses. `.env` and `data/`
  are git-ignored (`git check-ignore` confirmed); key is read
  from `repo/.env` via dotenv only.

### Still missing (not this worker's scope)
- Demo video (≤3 min), README screenshots.
- Public GitHub repo + push (still blocked: no remote yet).
- Alert rules have only been exercised synthetically so far
  (staging worker's 10 asserts); no real alert has fired yet —
  needs a live ±10% / liquidity-drop event or a longer-running
  watchlist to see one end to end.
