// Long-Tail Scout dashboard — wires each panel to its /api/* endpoint.
// Every data area is labelled "Data by CoinGecko API" in index.html.
// Scores / risk flags are computed by this product, not by CoinGecko.

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) data._error = data.error || `HTTP ${res.status}`;
  return data;
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsd(n) {
  if (n == null) return "无数据";
  return "$" + Math.round(n).toLocaleString("en-US");
}

function fmtPct(n) {
  if (n == null) return "无数据";
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

function fmtTime(iso) {
  if (!iso) return "无数据";
  return new Date(iso).toLocaleString();
}

function shortAddr(addr) {
  return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "";
}

// --- Research memo ----------------------------------------------------------

document.getElementById("memo-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const address = document.getElementById("token-address").value.trim();
  const resultEl = document.getElementById("memo-result");
  if (!address) {
    resultEl.innerHTML = '<p class="empty">Paste a Solana token address first.</p>';
    return;
  }
  resultEl.innerHTML = '<p class="empty">Generating memo…</p>';
  const data = await fetchJson(`/api/memo?address=${encodeURIComponent(address)}`);
  if (data._error) {
    resultEl.innerHTML = `<p class="empty">${esc(data.message || data._error)}</p>`;
    return;
  }
  // buildMemo returns a Markdown string; render it as-is (escaped).
  resultEl.innerHTML = `
    <p>Score: <strong>${esc(data.score)}</strong> / 100 — <strong>${esc(data.verdict)}</strong>
      <span class="note">(self-computed score, not a CoinGecko field)</span></p>
    <pre>${esc(typeof data.memo === "string" ? data.memo : JSON.stringify(data.memo, null, 2))}</pre>
    <p class="note">Fetched ${esc(fmtTime(data.fetchedAt))}. Data by CoinGecko API</p>`;
});

// --- Watchlist ---------------------------------------------------------------

async function loadWatchlist() {
  const el = document.getElementById("watchlist");
  const data = await fetchJson("/api/watchlist");
  if (data._error) {
    el.innerHTML = `<p class="empty">${esc(data._error)}</p>`;
    return;
  }
  const entries = data.entries || [];
  if (entries.length === 0) {
    el.innerHTML = '<p class="empty">Watchlist is empty.</p>';
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Token</th><th>Price</th><th>1h change</th><th>Top pool liquidity</th><th>Top 10 holders</th><th>Last checked</th><th></th></tr></thead>
    <tbody>${entries.map((e) => {
      const s = e.lastSnapshot || {};
      return `<tr>
        <td>${esc(e.symbol || shortAddr(e.address))}<br><span class="note">${esc(shortAddr(e.address))}</span></td>
        <td>${esc(fmtUsd(s.priceUsd))}</td>
        <td>${esc(fmtPct(s.priceChange1hPct))}</td>
        <td>${esc(fmtUsd(s.topPoolLiquidityUsd))}</td>
        <td>${s.top10HoldersSharePct != null ? esc(s.top10HoldersSharePct.toFixed(1)) + "%" : "无数据"}</td>
        <td>${esc(fmtTime(s.checkedAt))}</td>
        <td><button data-remove="${esc(e.address)}">Remove</button></td>
      </tr>`;
    }).join("")}</tbody></table>
    <p class="note">Polled every 10 minutes. Data by CoinGecko API</p>`;
  el.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await fetchJson("/api/watchlist", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: btn.getAttribute("data-remove") }),
      });
      loadWatchlist();
      loadAlerts();
    });
  });
}

document.getElementById("watchlist-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.getElementById("watchlist-address");
  const address = input.value.trim();
  if (!address) return;
  const data = await fetchJson("/api/watchlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  if (data._error) {
    alert(data.message || data._error);
    return;
  }
  input.value = "";
  loadWatchlist();
});

document.getElementById("poll-now").addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  btn.textContent = "Polling…";
  const data = await fetchJson("/api/watchlist/poll", { method: "POST" });
  btn.disabled = false;
  btn.textContent = "Poll now";
  if (!data._error) {
    alert(`Poll done: checked=${data.checked}, failed=${(data.failed || []).length}, newAlerts=${(data.newAlerts || []).length}`);
  }
  loadWatchlist();
  loadAlerts();
});

// --- Alerts ------------------------------------------------------------------

const ALERT_COLORS = {
  price_spike: "green",
  price_drop: "red",
  liquidity_drop: "orange",
  holder_concentration: "purple",
};

async function loadAlerts() {
  const el = document.getElementById("alerts");
  const data = await fetchJson("/api/alerts");
  if (data._error) {
    el.innerHTML = `<p class="empty">${esc(data._error)}</p>`;
    return;
  }
  const alerts = data.alerts || [];
  if (alerts.length === 0) {
    el.innerHTML = '<p class="empty">No alerts yet.</p>';
    return;
  }
  el.innerHTML = `<ul class="alerts">${alerts.map((a) => `
    <li class="alert-${esc(ALERT_COLORS[a.type] || "gray")}">
      <strong>[${esc(a.type)}] ${esc(a.message)}</strong>
      <p>${esc(a.why)}</p>
      <p class="note">${esc(a.token)} · ${esc(fmtTime(a.timestamp))}</p>
    </li>`).join("")}</ul>
    <p class="note">Data by CoinGecko API</p>`;
}

// --- Wallet check ------------------------------------------------------------

document.getElementById("wallet-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const address = document.getElementById("wallet-address").value.trim();
  const resultEl = document.getElementById("wallet-result");
  if (!address) {
    resultEl.innerHTML = '<p class="empty">Paste a Solana wallet address first.</p>';
    return;
  }
  resultEl.innerHTML = '<p class="empty">Checking wallet…</p>';
  const data = await fetchJson(`/api/wallet?address=${encodeURIComponent(address)}`);
  if (data._error) {
    resultEl.innerHTML = `<p class="empty">${esc(data.message || data._error)}</p>`;
    return;
  }
  const rows = (data.holdings || []).map((h) => `<tr>
    <td>${esc(h.symbol || shortAddr(h.token))}<br><span class="note">${esc(shortAddr(h.token))}</span></td>
    <td>${esc(fmtUsd(h.valueUsd))}</td>
    <td>${h.shareOfWalletPct != null ? esc(h.shareOfWalletPct.toFixed(1)) + "%" : "无数据"}</td>
    <td>${esc(fmtPct(h.h24ChangePct))}</td>
    <td>${esc(fmtUsd(h.liquidityUsd))}</td>
    <td>${h.pnlUsd != null ? esc(fmtUsd(h.pnlUsd)) : "无数据"}</td>
    <td>${h.score != null ? esc(h.score) + " / " + esc(h.verdict) : "—"}</td>
    <td><span class="flag-${esc(h.riskFlag.toLowerCase())}">${esc(h.riskFlag)}</span></td>
  </tr>`).join("");
  resultEl.innerHTML = `
    <p>Total value: <strong>${esc(fmtUsd(data.totalValueUsd))}</strong> ·
       Holdings: <strong>${esc(data.holdingsTotal ?? "无数据")}</strong> (showing ${esc((data.holdings || []).length)}) ·
       Total PnL: <strong>${data.totalPnlUsd != null ? esc(fmtUsd(data.totalPnlUsd)) : "无数据"}</strong> ·
       Scored: ${esc(data.scoredCount)}</p>
    <table>
      <thead><tr><th>Token</th><th>Value</th><th>Share</th><th>24h</th><th>Liquidity</th><th>PnL</th><th>Score</th><th>Risk</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="note">Checked ${esc(fmtTime(data.checkedAt))}. Scores and risk flags are self-computed, not CoinGecko fields. Data by CoinGecko API</p>`;
});

loadWatchlist();
loadAlerts();
