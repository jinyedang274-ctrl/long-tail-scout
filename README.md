# Long-Tail Scout

Solana long-tail token research memos, watchlist monitoring and wallet checks.
Every number comes from the CoinGecko API.

## Run

```bash
npm install
npm run dev
```

Open http://localhost:3000

## Configuration

Copy `.env.example` to `.env`. No key is needed to develop: without a key the
free CoinGecko Demo API is used. With `COINGECKO_API_KEY` set, the Pro API
(`pro-api.coingecko.com/api/v3`, header `x-cg-pro-api-key`) is used instead.
Never commit a real key.

## How CoinGecko API is used

All token, pool and wallet numbers come from CoinGecko Onchain endpoints
(`network=solana`): token info, token with top pools, token prices, top
holders, pool OHLCV, trending/new pools, wallet balances and wallet PnL.
See `src/coingecko.ts` for the exact endpoints. Every place that shows data
is labelled “Data by CoinGecko API”.

## How Solana is used

All token, pool and wallet data is Solana on-chain data (`network=solana`).
The wallet check reads a Solana address's on-chain holdings and PnL. It is
read-only: no wallet connection, no signing, no transactions.

## Status

Skeleton (2026-12-07): project scaffold, CoinGecko call layer, placeholder
API routes and dashboard shell. Memo scoring, watchlist monitoring and wallet
check implementations are still to come.
