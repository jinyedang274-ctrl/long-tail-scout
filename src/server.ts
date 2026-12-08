import "dotenv/config";
import express from "express";
import path from "path";
import { assembleTokenData } from "./assemble.js";
import { buildMemo } from "./memo.js";
import { scoreToken } from "./scoring.js";
import {
  addToken,
  loadAlerts,
  loadWatchlist,
  pollOnce,
  removeToken,
  startPolling,
} from "./watchlist.js";
import { checkWallet } from "./wallet.js";

// NOTE: the CoinGecko API key is read from repo/.env via dotenv.
// It is never printed, logged, or included in any response.

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "..", "data");

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function badAddress(res: express.Response, what: string): void {
  res.status(400).json({
    error: "invalid_address",
    message: `${what} must be a Solana base58 address (32-44 chars)`,
  });
}

app.get("/api/memo", async (req, res) => {
  const address = typeof req.query.address === "string" ? req.query.address.trim() : "";
  if (!address || !SOLANA_ADDRESS_RE.test(address)) {
    res.status(400).json({ error: "invalid_address", message: "query param ?address= must be a Solana token mint address" });
    return;
  }
  try {
    const data = await assembleTokenData(address);
    if (data == null) {
      // No endpoint returned anything for this address (unknown token
      // or CoinGecko unreachable): do not fabricate a memo.
      res.status(502).json({
        error: "coingecko_unavailable",
        message: "CoinGecko returned no data for this address",
      });
      return;
    }
    const result = scoreToken(data);
    const memo = buildMemo(address, data, result);
    res.json({
      address,
      score: result.score,
      verdict: result.verdict,
      memo,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[memo] failed for", address, err);
    res.status(500).json({ error: "internal_error" });
  }
});

// --- Watchlist (data in repo/data/, gitignored) ---------------------------

app.get("/api/watchlist", (_req, res) => {
  res.json({ entries: loadWatchlist(DATA_DIR) });
});

app.post("/api/watchlist", (req, res) => {
  const address = String(req.body?.address ?? "").trim();
  if (!address || !SOLANA_ADDRESS_RE.test(address)) {
    badAddress(res, "body.address");
    return;
  }
  // Already-listed address returns the existing entry (no duplicate).
  res.status(201).json({ entry: addToken(DATA_DIR, address) });
});

app.delete("/api/watchlist", (req, res) => {
  const address = String(req.body?.address ?? "").trim();
  if (!address || !SOLANA_ADDRESS_RE.test(address)) {
    badAddress(res, "body.address");
    return;
  }
  res.json({ removed: removeToken(DATA_DIR, address) });
});

// Manual poll trigger (demo use — no need to wait 10 minutes).
app.post("/api/watchlist/poll", async (_req, res) => {
  try {
    res.json(await pollOnce(DATA_DIR));
  } catch (err) {
    console.error("[watchlist] manual poll failed:", err);
    res.status(500).json({ error: "internal_error" });
  }
});

// --- Alerts ----------------------------------------------------------------

app.get("/api/alerts", (req, res) => {
  const all = loadAlerts(DATA_DIR).slice().reverse(); // newest first
  const address = typeof req.query.address === "string" ? req.query.address : null;
  res.json({
    alerts: address ? all.filter((a) => a.address === address) : all,
  });
});

// --- Wallet check (read-only) ----------------------------------------------

app.get("/api/wallet", async (req, res) => {
  const address = typeof req.query.address === "string" ? req.query.address.trim() : "";
  if (!address || !SOLANA_ADDRESS_RE.test(address)) {
    badAddress(res, "query param ?address=");
    return;
  }
  try {
    res.json(await checkWallet(address));
  } catch (err) {
    console.error("[wallet] failed for", address, err);
    res.status(500).json({ error: "internal_error" });
  }
});

// Poll every 10 minutes, starting immediately on boot.
startPolling(DATA_DIR);

app.listen(PORT, () => {
  console.log(`Long-Tail Scout listening on http://localhost:${PORT}`);
});
