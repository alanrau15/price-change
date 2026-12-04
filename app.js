// Read-only, encrypted phone viewer for Portfolio Tracker.
// portfolio-state.enc.json is AES-256-GCM encrypted on the computer; it is decrypted here with the password.
const RAW_BASE = "https://raw.githubusercontent.com/alanrau15/price-change/gh-pages";
const STATE_URL = `${RAW_BASE}/portfolio-state.enc.json`;
const QUOTES_URL = `${RAW_BASE}/quotes.json`;
const REMEMBER_KEY = "portfolioViewerKey";
const SYNC_MS = 3 * 60 * 1000;
const EXPECTED_FORMAT = "portfolio-tracker-aesgcm-v1";

let state = null;
let quotesData = null;
let cryptoKey = null;
let keySalt = "";
let syncTimer = null;
let loading = false;

const dom = {};
const moneyFormatter = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const twdFormatter = new Intl.NumberFormat("zh-TW", { style: "currency", currency: "TWD", minimumFractionDigits: 0, maximumFractionDigits: 0 });
const numberFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });

document.addEventListener("DOMContentLoaded", init);

async function init() {
  document.querySelectorAll("[id]").forEach((el) => { dom[el.id] = el; });
  dom.passwordForm.addEventListener("submit", onUnlockSubmit);
  dom.refreshBtn.addEventListener("click", () => loadAll({ quiet: false }));
  dom.logoutBtn.addEventListener("click", lock);
  dom.copyBtn.addEventListener("click", copyHoldings);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && cryptoKey) loadAll({ quiet: true });
  });

  const remembered = readRemembered();
  if (remembered) {
    try {
      const encrypted = await fetchEncrypted();
      if (encrypted.salt !== remembered.salt) throw new Error("password changed");
      cryptoKey = await importRawKey(base64ToBytes(remembered.key));
      keySalt = remembered.salt;
      state = normalizeState(await decrypt(encrypted, cryptoKey));
      await showApp();
      return;
    } catch {
      forgetRemembered();
      cryptoKey = null;
    }
  }
  showLock();
}

// ---------- unlock / lock ----------

function showLock(message = "") {
  dom.appShell.hidden = true;
  dom.lockScreen.hidden = false;
  dom.passwordMessage.textContent = message;
  dom.passwordInput.value = "";
  setTimeout(() => dom.passwordInput.focus(), 50);
}

async function onUnlockSubmit(event) {
  event.preventDefault();
  const password = dom.passwordInput.value;
  if (!password) return;
  dom.unlockBtn.disabled = true;
  dom.unlockBtn.textContent = "解鎖中...";
  dom.passwordMessage.textContent = "";
  try {
    const encrypted = await fetchEncrypted();
    const rawKey = await deriveRawKey(password, encrypted.salt, encrypted.iterations);
    const key = await importRawKey(rawKey);
    let data;
    try {
      data = await decrypt(encrypted, key);
    } catch {
      dom.passwordMessage.textContent = "密碼錯誤。";
      dom.passwordInput.select();
      return;
    }
    cryptoKey = key;
    keySalt = encrypted.salt;
    state = normalizeState(data);
    if (dom.rememberInput.checked) writeRemembered({ salt: encrypted.salt, key: bytesToBase64(rawKey) });
    await showApp();
  } catch (error) {
    dom.passwordMessage.textContent = `讀取失敗：${error.message}`;
  } finally {
    dom.unlockBtn.disabled = false;
    dom.unlockBtn.textContent = "解鎖";
  }
}

async function showApp() {
  dom.lockScreen.hidden = true;
  dom.appShell.hidden = false;
  quotesData = await fetchJson(QUOTES_URL).catch(() => null);
  render();
  refreshLiveQuotes().then(render).catch(() => {});
  clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    if (!document.hidden) loadAll({ quiet: true });
  }, SYNC_MS);
}

function lock() {
  clearInterval(syncTimer);
  forgetRemembered();
  cryptoKey = null;
  state = null;
  quotesData = null;
  showLock("已鎖定。");
}

// ---------- crypto ----------

async function deriveRawKey(password, saltB64, iterations) {
  const material = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: base64ToBytes(saltB64), iterations: Number(iterations) },
    material, 256);
  return new Uint8Array(bits);
}

function importRawKey(rawKey) {
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
}

async function decrypt(encrypted, key) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(encrypted.iv) }, key, base64ToBytes(encrypted.ciphertext));
  return JSON.parse(new TextDecoder().decode(plain));
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return btoa(binary);
}

function readRemembered() {
  try {
    const value = JSON.parse(localStorage.getItem(REMEMBER_KEY) || "null");
    return value?.salt && value?.key ? value : null;
  } catch {
    return null;
  }
}

function writeRemembered(value) {
  try { localStorage.setItem(REMEMBER_KEY, JSON.stringify(value)); } catch {}
}

function forgetRemembered() {
  try { localStorage.removeItem(REMEMBER_KEY); } catch {}
}

// ---------- data ----------

async function fetchEncrypted() {
  const data = await fetchJson(STATE_URL);
  if (data?.format !== EXPECTED_FORMAT || !data.ciphertext) throw new Error("加密資料格式不符");
  return data;
}

async function fetchJson(url) {
  const response = await fetch(`${url}?t=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---------- live quotes (works even when the computer is off) ----------
// GitHub's 5-minute schedule is often delayed for hours, so the phone fetches prices itself.
const LIVE_PREFIX = "https://r.jina.ai/http://";

async function fetchLiveJson(url) {
  const response = await fetch(`${LIVE_PREFIX}${url}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`live HTTP ${response.status}`);
  const text = await response.text();
  const marker = text.indexOf("Markdown Content:");
  const source = marker >= 0 ? text.slice(marker + 17) : text;
  const first = source.indexOf("{");
  const last = source.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("live response missing JSON");
  return JSON.parse(source.slice(first, last + 1));
}

async function fetchLiveQuote(symbol) {
  const data = await fetchLiveJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1m&_=${Date.now()}`);
  const meta = data?.chart?.result?.[0]?.meta;
  const price = parseNumber(meta?.regularMarketPrice ?? meta?.postMarketPrice ?? meta?.previousClose, null);
  const previousClose = parseNumber(meta?.previousClose ?? meta?.chartPreviousClose, null);
  if (price == null || previousClose == null) throw new Error(`${symbol} live quote missing price`);
  const change = price - previousClose;
  return {
    symbol: meta.symbol || symbol,
    price,
    previousClose,
    change,
    changePercent: previousClose ? (change / previousClose) * 100 : 0,
    marketTime: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : new Date().toISOString(),
    source: "Yahoo live",
  };
}

async function refreshLiveQuotes() {
  if (!state) return 0;
  const symbols = [...new Set(state.holdings.map((h) => h.symbol))];
  const results = await Promise.allSettled([...symbols, "TWD=X"].map(fetchLiveQuote));
  const live = {};
  let fx = null;
  results.forEach((result, index) => {
    if (result.status !== "fulfilled") return;
    if (index === symbols.length) fx = { rate: result.value.price, updatedAt: result.value.marketTime };
    else live[symbols[index]] = result.value;
  });
  const count = Object.keys(live).length;
  if (count || fx) {
    quotesData = {
      ...(quotesData || {}),
      updatedAt: new Date().toISOString(),
      quotes: { ...(quotesData?.quotes || {}), ...live },
      fx: fx || quotesData?.fx,
    };
  }
  return count;
}

async function loadAll({ quiet }) {
  if (loading || !cryptoKey) return;
  loading = true;
  dom.refreshBtn.disabled = true;
  try {
    const [encrypted, quotes] = await Promise.all([fetchEncrypted(), fetchJson(QUOTES_URL).catch(() => null)]);
    if (encrypted.salt !== keySalt) {
      lock();
      showLock("密碼已在電腦上更換，請輸入新密碼。");
      return;
    }
    state = normalizeState(await decrypt(encrypted, cryptoKey));
    if (quotes) quotesData = quotes;
    render();
    await refreshLiveQuotes().catch(() => 0);
    render();
    if (!quiet) showToast("已更新");
  } catch (error) {
    if (!quiet) showToast(`更新失敗：${error.message}`);
  } finally {
    loading = false;
    dom.refreshBtn.disabled = false;
  }
}

function normalizeState(input = {}) {
  return {
    cash: parseNumber(input.cash, 0),
    usdTwdRate: input.usdTwdRate == null ? null : parseNumber(input.usdTwdRate, null),
    fxUpdatedAt: input.fxUpdatedAt || null,
    savedAt: input.savedAt || null,
    holdings: (Array.isArray(input.holdings) ? input.holdings : [])
      .map((h) => ({
        id: h.id || h.symbol,
        symbol: String(h.symbol || "").trim().toUpperCase(),
        label: String(h.label || h.symbol || "").trim(),
        shares: parseNumber(h.shares, 0),
        quote: h.quote || {},
      }))
      .filter((h) => h.symbol),
    assetHistory: (Array.isArray(input.assetHistory) ? input.assetHistory : [])
      .filter((row) => row?.date)
      .sort((a, b) => String(a.date).localeCompare(String(b.date))),
    changeLog: Array.isArray(input.changeLog) ? input.changeLog : [],
  };
}

// Use whichever quote is newer: the one saved with the state, or the GitHub Action's quotes.json.
function bestQuote(holding) {
  const saved = holding.quote || {};
  const fresh = quotesData?.quotes?.[holding.symbol];
  if (!fresh) return saved;
  return parseTimestamp(fresh.marketTime || quotesData.updatedAt) >= parseTimestamp(saved.marketTime) ? fresh : saved;
}

function currentFx() {
  const fx = quotesData?.fx;
  if (fx?.rate && parseTimestamp(fx.updatedAt) >= parseTimestamp(state.fxUpdatedAt)) return fx.rate;
  return state.usdTwdRate;
}

// ---------- render ----------

function render() {
  if (!state) return;
  const summary = getPortfolioSummary();
  const fx = currentFx();
  dom.totalUsd.textContent = formatMoney(summary.total);
  dom.totalTwd.textContent = fx ? twdFormatter.format(summary.total * fx) : "-";
  dom.fxRate.textContent = fx ? `USD/TWD ${formatPlainNumber(fx, 4)}` : "匯率尚未更新";
  dom.securitiesValue.textContent = formatMoney(summary.securities);
  dom.cashValue.textContent = formatMoney(state.cash);
  dom.dayChangeValue.textContent = formatSignedMoney(summary.dayChange);
  setTrendClass(dom.dayChangeValue, summary.dayChange);
  dom.largestHolding.textContent = summary.largest ? `${summary.largest.symbol} ${formatPercent(summary.largest.weight)}` : "-";
  dom.updatedAt.textContent = quotesData?.updatedAt ? `股價 ${formatDateTime(quotesData.updatedAt)}` : "股價時間未知";
  dom.savedAtHint.textContent = state.savedAt ? `電腦最後儲存：${formatDateTime(state.savedAt)}` : "";

  dom.holdingsBody.innerHTML = summary.rows.map((row) => `
    <tr>
      <td class="symbol">${escapeHtml(row.label || row.symbol)}</td>
      <td>${escapeHtml(formatPlainNumber(row.shares))}</td>
      <td>${formatMoney(row.price)}</td>
      <td class="${trendClass(row.change)}">${formatSignedMoney(row.change)} / ${formatSignedPercent(row.changePercent)}</td>
      <td class="${trendClass(row.marketValueChange)}">${formatSignedMoney(row.marketValueChange)}</td>
      <td>${formatMoney(row.marketValue)}</td>
      <td>${formatPercent(row.weight)}</td>
    </tr>`).join("") || `<tr><td colspan="7" class="empty-row">尚未有持股</td></tr>`;

  renderHistory();
  renderChangeLog();
}

function getPortfolioSummary() {
  const rows = state.holdings.map((holding) => {
    const quote = bestQuote(holding);
    const price = parseNumber(quote.price, 0);
    const previousClose = parseNumber(quote.previousClose, null);
    const change = parseNumber(quote.change, previousClose == null ? 0 : price - previousClose);
    const changePercent = parseNumber(quote.changePercent, previousClose ? (change / previousClose) * 100 : 0);
    return {
      ...holding, price, change, changePercent,
      marketValue: holding.shares * price,
      marketValueChange: holding.shares * change,
      weight: 0,
    };
  });
  const securities = rows.reduce((sum, row) => sum + row.marketValue, 0);
  const total = securities + state.cash;
  const dayChange = rows.reduce((sum, row) => sum + row.marketValueChange, 0);
  rows.forEach((row) => { row.weight = total ? (row.marketValue / total) * 100 : 0; });
  const grouped = new Map();
  rows.forEach((row) => grouped.set(row.symbol, (grouped.get(row.symbol) || 0) + row.weight));
  const largest = [...grouped.entries()].map(([symbol, weight]) => ({ symbol, weight }))
    .sort((a, b) => b.weight - a.weight)[0] || null;
  return { rows, securities, total, dayChange, largest };
}

function renderHistory() {
  const rows = state.assetHistory;
  dom.historyCount.textContent = `${rows.length} 筆`;
  const latest = rows.at(-1);
  const first = rows[0];
  dom.latestHistoryTotal.textContent = latest ? formatMoney(latest.total) : "-";
  const change = latest && first ? latest.total - first.total : 0;
  dom.historyChange.textContent = rows.length > 1
    ? `${formatSignedMoney(change)} / ${formatSignedPercent(first.total ? (change / first.total) * 100 : 0)}` : "-";
  setTrendClass(dom.historyChange, change);

  if (latest) {
    const peak = rows.reduce((best, row) => (Number(row.total) > Number(best.total) ? row : best), rows[0]);
    const drawdown = Number(latest.total) - Number(peak.total);
    dom.historyDrawdown.textContent = drawdown < 0
      ? `${formatSignedMoney(drawdown)} / ${formatSignedPercent((drawdown / peak.total) * 100)}` : "$0.00 / 0.00%";
    setTrendClass(dom.historyDrawdown, drawdown);
  } else {
    dom.historyDrawdown.textContent = "-";
  }
  renderPeriod(dom.historyChange7d, getPeriodChange(rows, 7));
  renderPeriod(dom.historyChange30d, getPeriodChange(rows, 30));
  renderPeriod(dom.historyChange90d, getPeriodChange(rows, 90));

  dom.historyChart.innerHTML = renderHistoryChart(rows);
  dom.historyBody.innerHTML = rows.map((row, index) => ({
    ...row, diff: index === 0 ? null : Number(row.total) - Number(rows[index - 1].total),
  })).reverse().map((row) => `
    <tr>
      <td>${escapeHtml(row.date)}</td>
      <td>${formatMoney(row.total)}</td>
      <td class="${trendClass(row.diff)}">${row.diff == null ? "-" : formatSignedMoney(row.diff)}</td>
      <td>${formatMoney(row.securities)}</td>
      <td>${formatMoney(row.cash)}</td>
      <td>${row.recordedAt ? formatDateTime(row.recordedAt) : "-"}</td>
    </tr>`).join("") || `<tr><td colspan="6" class="empty-row">尚未有紀錄</td></tr>`;
}

function renderPeriod(element, period) {
  element.textContent = period ? `${formatSignedMoney(period.change)} / ${formatSignedPercent(period.changePercent)}` : "-";
  setTrendClass(element, period ? period.change : 0);
}

function getPeriodChange(rows, days) {
  const latest = rows.at(-1);
  if (!latest) return null;
  const target = parseIsoDate(latest.date);
  target.setUTCDate(target.getUTCDate() - days);
  const base = rows.filter((row) => parseIsoDate(row.date) <= target).at(-1);
  if (!base) return null;
  const change = Number(latest.total) - Number(base.total);
  return { change, changePercent: base.total ? (change / Number(base.total)) * 100 : 0 };
}

function renderHistoryChart(rows) {
  if (!rows.length) return `<div class="chart-empty">尚未有總資產紀錄。</div>`;
  const width = 980;
  const height = 300;
  const pad = { top: 24, right: 34, bottom: 44, left: 116 };
  const totals = rows.map((row) => Number(row.total));
  let min = Math.min(...totals);
  let max = Math.max(...totals);
  if (min === max) { min -= 1; max += 1; }
  const extra = (max - min) * 0.08;
  min -= extra;
  max += extra;
  const x = (i) => (rows.length === 1 ? (pad.left + width - pad.right) / 2
    : pad.left + ((width - pad.left - pad.right) * i) / (rows.length - 1));
  const y = (v) => pad.top + ((max - v) / (max - min)) * (height - pad.top - pad.bottom);
  const points = rows.map((row, i) => `${x(i)},${y(row.total)}`).join(" ");
  const area = `${pad.left},${height - pad.bottom} ${points} ${width - pad.right},${height - pad.bottom}`;
  const ticks = Array.from({ length: 4 }, (_, i) => min + ((max - min) * i) / 3).reverse();
  const showLabel = (i) => rows.length <= 6 || i === 0 || i === rows.length - 1 || i % Math.ceil(rows.length / 5) === 0;
  return `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="總資產歷史圖表">
      <polygon points="${area}" fill="#dcecf7"></polygon>
      ${ticks.map((t) => `<line x1="${pad.left}" y1="${y(t)}" x2="${width - pad.right}" y2="${y(t)}" stroke="#dce6f2"></line>
        <text x="${pad.left - 12}" y="${y(t) + 5}" text-anchor="end" fill="#66758a" font-size="16">${moneyFormatter.format(t).replace(".00", "")}</text>`).join("")}
      <polyline points="${points}" fill="none" stroke="#126fb0" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"></polyline>
      ${rows.length <= 60 ? rows.map((row, i) => `<circle cx="${x(i)}" cy="${y(row.total)}" r="5" fill="white" stroke="#126fb0" stroke-width="3"></circle>`).join("") : ""}
      ${rows.map((row, i) => (showLabel(i) ? `<text x="${x(i)}" y="${height - 12}" text-anchor="middle" fill="#66758a" font-size="16">${escapeHtml(String(row.date).slice(5))}</text>` : "")).join("")}
    </svg>`;
}

function renderChangeLog() {
  const logs = state.changeLog.slice(-8).reverse();
  dom.changeLog.innerHTML = logs.map((item) => `
    <div class="change-item">${escapeHtml(describeLog(item))}<time>${formatDateTime(item.createdAt)}</time></div>`).join("")
    || `<div class="hint">還沒有變動紀錄。</div>`;
}

function describeLog(item) {
  if (item.label && !/[�]|\?{2,}/.test(item.label)) return item.label;
  const symbol = item.symbol ? `${item.symbol} ` : "";
  if (item.type === "shares_change") return `${symbol}股數：${formatPlainNumber(item.previousValue)} → ${formatPlainNumber(item.nextValue)}`;
  if (item.type === "cash_change") return `現金：${formatMoney(item.previousValue)} → ${formatMoney(item.nextValue)}`;
  if (item.type === "holding_add") return `新增 ${symbol.trim()}，股數 ${formatPlainNumber(item.nextValue)}`;
  if (item.type === "holding_remove") return `移除 ${symbol.trim()}，原股數 ${formatPlainNumber(item.previousValue)}`;
  if (item.type === "close_snapshot") return `記錄總資產 ${formatMoney(item.nextValue)}`;
  if (item.type === "historical_backfill") return `補回收盤後總資產紀錄，最新 ${formatMoney(item.nextValue)}`;
  return "資料已更新";
}

async function copyHoldings() {
  const summary = getPortfolioSummary();
  const fx = currentFx();
  const text = [
    `持股明細 ${new Date().toLocaleString("zh-TW")}`,
    `總資產 USD: ${formatMoney(summary.total)}`,
    fx ? `約當台幣: ${twdFormatter.format(summary.total * fx)} (USD/TWD ${formatPlainNumber(fx, 4)})` : "約當台幣: -",
    `現金: ${formatMoney(state.cash)}`,
    "",
    "代號\t股數\t最新價格\t日變動\t市值變化\t市值\t佔比",
    ...summary.rows.map((row) => [
      row.label || row.symbol, formatPlainNumber(row.shares), formatMoney(row.price),
      `${formatSignedMoney(row.change)} / ${formatSignedPercent(row.changePercent)}`,
      formatSignedMoney(row.marketValueChange), formatMoney(row.marketValue), formatPercent(row.weight),
    ].join("\t")),
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    showToast("持股明細已複製");
  } catch {
    showToast("無法複製");
  }
}

// ---------- helpers ----------

function parseTimestamp(value) {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? t : 0;
}

function parseNumber(value, fallback) {
  if (value === "" || value == null) return fallback;
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : fallback;
}

function roundNumber(value, digits = 2) {
  const scale = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
}

function formatMoney(value) {
  const n = parseNumber(value, null);
  return n == null ? "-" : moneyFormatter.format(n);
}

function formatSignedMoney(value) {
  const n = parseNumber(value, 0);
  return `${n > 0 ? "+" : ""}${moneyFormatter.format(n)}`;
}

function formatPercent(value) {
  const n = parseNumber(value, null);
  return n == null ? "-" : `${n.toFixed(2)}%`;
}

function formatSignedPercent(value) {
  const n = parseNumber(value, 0);
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function formatPlainNumber(value, digits = 4) {
  return numberFormatter.format(roundNumber(parseNumber(value, 0), digits));
}

function formatDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
}

function parseIsoDate(value) {
  const [y, m, d] = String(value).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function trendClass(value) {
  const n = parseNumber(value, 0);
  return n > 0 ? "positive" : n < 0 ? "negative" : "";
}

function setTrendClass(element, value) {
  element.classList.remove("positive", "negative");
  const cls = trendClass(value);
  if (cls) element.classList.add(cls);
}

function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function showToast(message) {
  dom.toast.textContent = message;
  dom.toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => dom.toast.classList.remove("show"), 2600);
}
