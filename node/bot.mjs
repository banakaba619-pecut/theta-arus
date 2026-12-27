// Theta Arus checkpoint bot — predicted-options-all-week-01.
// One invocation = one checkpoint (never a daemon). Long-only options on
// two venues: US listed OCC contracts in the NYSE regular session and
// Deribit BTC/ETH USDC options around the clock. Orders are written only
// when BOT_LIVE=1 and an API key is present; otherwise this is a dry run
// that probes public data and prints the plan without touching the venue.
import { readFileSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RACE, LIMITS, parseContract, trendScore, chooseContract, sizeOrder,
  exitDecision, splitThrottle, fillsPlan, usSessionOpen, nyParts,
  roundPrice, fmtQty, bsPrice,
} from './strategy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.BOT_STATE || resolve(HERE, '..', 'bot-state.json');
const LOCK_PATH = `${STATE_PATH}.lock`;
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const LIVE = process.env.BOT_LIVE === '1';
const FLATTEN = process.env.FLATTEN === '1';
const COMMIT8 = (process.env.RACE_COMMIT8 || 'preview0').slice(0, 6);
const US_UNIVERSE = ['SPY', 'QQQ', 'IWM', 'DIA', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL'];
const INDEX_IV_FLOOR = 0.13;
const SINGLE_IV_FLOOR = 0.24;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
let failures = 0;

// --- bounded retry for idempotent reads; a 429 stops that provider scope ---
async function fetchJson(url, { headers = {}, method = 'GET', body = null, retries = 3, timeoutMs = 15000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: { accept: 'application/json', ...headers },
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* keep raw */ }
      if (res.status === 429) {
        const err = new Error(`429 rate limited: ${url}`);
        err.rateLimited = true;
        throw err;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 220)}`);
      return data;
    } catch (err) {
      lastErr = err;
      if (err.rateLimited || method !== 'GET' || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 700 * 2 ** attempt));
    }
  }
  throw lastErr;
}

function apiKey() {
  return process.env.CT_API_KEY?.trim() || process.env.PREDICTED_API_KEY?.trim() || null;
}
const authHeaders = () => ({ authorization: `Bearer ${apiKey()}`, 'content-type': 'application/json' });

// --- durable state: atomic write, intent journal, monotonic order counter ---
function loadState() {
  const fresh = { seq: 0, fills: 0, usFills: 0, entries: {}, journal: [], split: {}, lastRun: null };
  if (!existsSync(STATE_PATH)) return fresh;
  try { return { ...fresh, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { log('state unreadable, starting fresh (journal lost)'); return fresh; }
}
function saveState(state) {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}
function acquireLock() {
  try {
    const fd = openSync(LOCK_PATH, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch { return false; }
}
function releaseLock() { try { unlinkSync(LOCK_PATH); } catch { /* already gone */ } }

// --- public market data (no keys): Yahoo daily closes, Deribit tickers ---
async function yahooCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=6mo&interval=1d`;
  const data = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' }, retries: 2 });
  const result = data?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const stamps = result?.timestamp ?? [];
  const todayNy = nyParts(Date.now()).date;
  const closed = [];
  for (let i = 0; i < closes.length; i++) {
    if (!Number.isFinite(closes[i])) continue;
    const day = new Date(stamps[i] * 1000).toISOString().slice(0, 10);
    // Drop the still-forming candle: trend uses closed days only.
    if (day >= todayNy && usSessionOpen(Date.now())) continue;
    closed.push(closes[i]);
  }
  const spot = Number(result?.meta?.regularMarketPrice) || closed[closed.length - 1];
  return { closes: closed, spot };
}

async function deribitCloses(coin) {
  const end = Date.now();
  const start = end - 120 * 86400000;
  const url = `${DERIBIT}/get_tradingview_chart_data?instrument_name=${coin}_USDC-PERPETUAL&start_timestamp=${start}&end_timestamp=${end}&resolution=1D`;
  const data = await fetchJson(url, { retries: 2 });
  const closes = (data?.result?.close ?? []).filter(Number.isFinite);
  return { closes: closes.slice(0, -1), spot: closes[closes.length - 1] }; // last bar still forming
}

async function deribitCandidates(coin) {
  const data = await fetchJson(`${DERIBIT}/get_instruments?currency=USDC&kind=option&expired=false`, { retries: 2 });
  return (data?.result ?? [])
    .filter((i) => i.base_currency === coin && i.is_active)
    .map((i) => ({ symbol: i.instrument_name }));
}

async function deribitTicker(symbol) {
  const data = await fetchJson(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`, { retries: 2 });
  const r = data?.result ?? {};
  return {
    bid: Number(r.best_bid_price) || null,
    ask: Number(r.best_ask_price) || null,
    mark: Number(r.mark_price) || null,
    iv: Number(r.mark_iv) > 0 ? Number(r.mark_iv) / 100 : null,
    delta: r.greeks?.delta != null ? Number(r.greeks.delta) : null,
    spot: Number(r.index_price) || null,
  };
}

// --- predicted.gg reads (authenticated) ---
async function readAccountAndPositions() {
  const [accountR, positionsR] = await Promise.allSettled([
    fetchJson(`${API}/v1/account`, { headers: authHeaders() }),
    fetchJson(`${API}/v1/positions`, { headers: authHeaders() }),
  ]);
  if (accountR.status === 'rejected') throw accountR.reason;
  if (positionsR.status === 'rejected') throw positionsR.reason;
  const account = accountR.value?.account ?? accountR.value;
  const rawPositions = positionsR.value?.positions ?? positionsR.value ?? [];
  const positions = (Array.isArray(rawPositions) ? rawPositions : [])
    .map((p) => ({
      symbol: String(p.symbol ?? '').toUpperCase(),
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
      avgPrice: p.avg_price != null ? Number(p.avg_price) : (p.entry_price != null ? Number(p.entry_price) : null),
    }))
    .filter((p) => p.symbol && p.qty !== 0);
  return { equity: Number(account?.equity ?? account?.balance ?? 0), positions };
}

async function listedUsContracts(underlying) {
  const data = await fetchJson(
    `${API}/v1/instruments?underlying=${encodeURIComponent(underlying)}&asset_class=option`,
    { headers: authHeaders(), retries: 2 },
  );
  const rows = data?.instruments ?? data?.data ?? data?.result ?? data ?? [];
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({
      symbol: String(r.symbol ?? r.instrument_name ?? r.name ?? '').toUpperCase(),
      bid: Number(r.bid ?? r.best_bid_price) || null,
      ask: Number(r.ask ?? r.best_ask_price) || null,
      iv: Number(r.iv ?? r.implied_volatility) || null,
    }))
    .filter((r) => parseContract(r.symbol)?.venue === 'us');
}

// --- order writing with intent journal + timeout reconciliation ---
async function placeOrder(state, order, note) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { ...order, client_order_id: clientOrderId, asset_class: 'option', time_in_force: 'day' };
  state.journal.push({ at: new Date().toISOString(), clientOrderId, note, body, status: 'intent' });
  saveState(state);
  if (!LIVE) {
    log(`DRY-RUN would order ${body.side} ${body.qty} ${body.symbol} ${body.type}${body.limit_price ? ` @${body.limit_price}` : ''} (${note})`);
    return { dryRun: true, clientOrderId };
  }
  try {
    const res = await fetchJson(`${API}/v1/orders`, { headers: authHeaders(), method: 'POST', body, retries: 0 });
    const ord = res?.order ?? res;
    const filled = Number(ord?.filled_qty ?? 0) > 0 || ord?.status === 'filled';
    state.journal[state.journal.length - 1].status = ord?.status ?? 'accepted';
    if (filled) {
      state.fills += 1;
      if (parseContract(body.symbol)?.venue === 'us') state.usFills += 1;
    }
    saveState(state);
    log(`order ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId} status=${ord?.status ?? '?'} filled=${ord?.filled_qty ?? '?'}`);
    return { ord, filled, clientOrderId };
  } catch (err) {
    // A timed-out write is unknown, not failed: reconcile before any retry.
    failures += 1;
    log(`order write error ${clientOrderId}: ${err.message} — reconciling`);
    try {
      const { positions } = await readAccountAndPositions();
      const held = positions.find((p) => p.symbol === body.symbol);
      log(`reconcile ${body.symbol}: held qty=${held?.qty ?? 0} (no blind retry)`);
      state.journal[state.journal.length - 1].status = `unknown-reconciled held=${held?.qty ?? 0}`;
    } catch (e2) {
      log(`reconcile failed: ${e2.message}`);
      state.journal[state.journal.length - 1].status = 'unknown-unreconciled';
    }
    saveState(state);
    return { error: err, clientOrderId };
  }
}

async function main() {
  const now = Date.now();
  if (!acquireLock()) { log('another checkpoint holds the lock; exiting'); process.exit(2); }
  try {
    const state = loadState();
    const inRace = now >= RACE.opensAt && now < RACE.deadline;
    const flatten = FLATTEN || now >= RACE.flattenFrom;
    log(`checkpoint live=${LIVE} flatten=${flatten} usSession=${usSessionOpen(now)} fills=${state.fills} usFills=${state.usFills}`);
    if (now < RACE.opensAt) { log('pre-race guard: no orders before the window opens'); return; }
    if (!inRace && !flatten) { log('race over and not flattening: nothing to do'); return; }
    if (LIVE && !apiKey()) throw new Error('BOT_LIVE=1 but no CT_API_KEY in environment');

    // Account state is required live; in dry-run without a key use a paper
    // assumption so sizing math is still exercised end to end.
    let equity = 100000;
    let positions = [];
    if (apiKey()) {
      ({ equity, positions } = await readAccountAndPositions());
      if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
    } else {
      log('dry-run without key: assuming equity 100000, no positions (venue reads unverified)');
    }
    log(`equity=${equity.toFixed(2)} openPositions=${positions.length}`);

    // Split throttle bookkeeping (NYSE trading-day grid).
    const nyDate = nyParts(now).date;
    if (RACE.sessions.includes(nyDate) && state.split.date !== nyDate) {
      state.split = { date: nyDate, startEquity: equity };
    }
    const dayPnlFrac = state.split.startEquity > 0 ? equity / state.split.startEquity - 1 : null;
    const throttle = flatten ? 0 : splitThrottle(dayPnlFrac);
    log(`split=${nyDate} dayPnl=${dayPnlFrac == null ? 'n/a' : (dayPnlFrac * 100).toFixed(2) + '%'} throttle=${throttle}`);

    // Signals, isolated per underlying so one failure degrades, not aborts.
    const signals = new Map();
    const jobs = [
      ...US_UNIVERSE.map((s) => [s, () => yahooCloses(s)]),
      ['BTC', () => deribitCloses('BTC')],
      ['ETH', () => deribitCloses('ETH')],
    ];
    const settled = await Promise.allSettled(jobs.map(([, fn]) => fn()));
    settled.forEach((r, i) => {
      const name = jobs[i][0];
      if (r.status === 'rejected') { log(`signal ${name} unavailable: ${r.reason.message}`); return; }
      const t = trendScore(r.value.closes);
      if (t) signals.set(name, { ...t, spot: r.value.spot || t.spot });
    });
    for (const [name, s] of signals) log(`signal ${name} spot=${s.spot?.toFixed(2)} score=${s.score.toFixed(2)} vol=${(s.vol * 100).toFixed(0)}% rsi=${s.rsi.toFixed(0)}`);
    const stale = signals.size < 4;
    if (stale) log('thin/stale data: reduce-only this checkpoint');

    // --- exits first: flatten, take-profit, stop, time-stop, trend flip ---
    const heldSymbols = new Set();
    for (const pos of positions) {
      const contract = parseContract(pos.symbol);
      if (!contract) { log(`unknown position symbol ${pos.symbol}; leaving untouched`); continue; }
      heldSymbols.add(pos.symbol);
      if (pos.qty < 0) { log(`short position ${pos.symbol} unexpected (long-only bot); closing it`); }
      if (contract.venue === 'us' && !usSessionOpen(now) && !flatten) continue;
      const entry = state.entries[pos.symbol];
      let mark = pos.mark;
      if (contract.venue === 'deribit') {
        try { mark = (await deribitTicker(pos.symbol)).bid ?? mark; } catch { /* keep venue mark */ }
      }
      const sig = signals.get(contract.underlying);
      const reason = pos.qty < 0 ? 'unexpected-short' : exitDecision({
        entryPremium: entry?.premium ?? pos.avgPrice,
        markPremium: mark,
        openedAt: entry?.openedAt ?? now,
        now, score: sig?.score ?? null, direction: entry?.direction ?? 1,
        flatten: flatten || (contract.venue === 'us' && now >= RACE.usFlattenFrom),
      });
      if (!reason) continue;
      // Close the exact held quantity; market order so the exit cannot rest.
      const res = await placeOrder(state, {
        symbol: pos.symbol, side: pos.qty > 0 ? 'sell' : 'buy',
        type: 'market', qty: fmtQty(Math.abs(pos.qty), contract),
      }, `exit:${reason}`);
      if (res.filled || res.dryRun) delete state.entries[pos.symbol];
    }
    saveState(state);
    if (flatten || stale || throttle === 0) {
      log(flatten ? 'flatten checkpoint done' : 'reduce-only checkpoint done');
      state.lastRun = new Date().toISOString();
      saveState(state);
      return;
    }

    // Premium already at risk (entry premium of journalled positions).
    const openEntries = Object.entries(state.entries).filter(([s]) => heldSymbols.has(s) || !apiKey());
    const premiumOf = (venue) => openEntries
      .filter(([s]) => parseContract(s)?.venue === venue)
      .reduce((a, [, e]) => a + (e.premiumTotal ?? 0), 0);
    let usPremium = premiumOf('us');
    let deribitPremium = premiumOf('deribit');
    let deltaNotional = openEntries.reduce((a, [, e]) => a + (e.deltaNotional ?? 0), 0);
    const heldUnderlyings = new Set(openEntries.map(([s]) => parseContract(s)?.underlying));

    // --- US opens (regular session only; at least one US fill is a gate) ---
    if (usSessionOpen(now)) {
      const ranked = US_UNIVERSE
        .filter((s) => signals.has(s) && !heldUnderlyings.has(s))
        .sort((a, b) => Math.abs(signals.get(b).score) - Math.abs(signals.get(a).score));
      let usOpen = openEntries.filter(([s]) => parseContract(s)?.venue === 'us').length;
      for (const underlying of ranked) {
        if (usOpen >= LIMITS.maxUsPositions) break;
        const sig = signals.get(underlying);
        const entryBar = state.usFills === 0 && now >= Date.parse('2026-12-30T14:30:00Z') ? 0.15 : LIMITS.trendEntry;
        if (Math.abs(sig.score) < entryBar) continue;
        if (usPremium >= equity * LIMITS.premiumUsTotalFrac) break;
        if (deltaNotional >= equity * LIMITS.deltaNotionalFrac) break;
        let candidates = [];
        if (apiKey()) {
          try { candidates = await listedUsContracts(underlying); }
          catch (e) { log(`instruments ${underlying} failed: ${e.message}`); continue; }
        }
        if (!candidates.length) {
          if (apiKey()) { log(`no listed contracts returned for ${underlying}; skipping`); continue; }
          log(`dry-run: no venue contract list for ${underlying}; plan uses BS estimate only`);
          continue;
        }
        const isIndex = ['SPY', 'QQQ', 'IWM', 'DIA'].includes(underlying);
        const iv = Math.max(sig.vol * 1.15, isIndex ? INDEX_IV_FLOOR : SINGLE_IV_FLOOR);
        const pick = chooseContract(candidates, { spot: sig.spot, iv, direction: Math.sign(sig.score), now });
        if (!pick) { log(`no contract passes delta/extrinsic/spread filters for ${underlying}`); continue; }
        const sized = sizeOrder({
          equity, premiumPerUnit: pick.premium, contract: pick.contract,
          targetFrac: LIMITS.premiumPerNameFrac * throttle, hardFrac: LIMITS.premiumPerNameHardFrac,
        });
        if (!sized) { log(`one ${pick.contract.symbol} contract exceeds premium cap; skipping`); continue; }
        if (usPremium + sized.premium > equity * (LIMITS.premiumUsTotalFrac + 0.02)) continue;
        // Limit a little through the estimate; escalate to market late in
        // the race if the mandatory US fill has not happened yet.
        const escalate = state.usFills === 0 && now >= Date.parse('2026-12-30T14:30:00Z');
        const order = escalate
          ? { symbol: pick.contract.symbol, side: 'buy', type: 'market', qty: fmtQty(sized.qty, pick.contract) }
          : {
              symbol: pick.contract.symbol, side: 'buy', type: 'limit',
              qty: fmtQty(sized.qty, pick.contract),
              limit_price: String(roundPrice(pick.premium * 1.12, 0.01)),
            };
        const res = await placeOrder(state, order,
          `open-us ${underlying} score=${sig.score.toFixed(2)} delta=${pick.delta.toFixed(2)} dte=${pick.dte.toFixed(0)}`);
        if (res.filled || res.dryRun) {
          state.entries[pick.contract.symbol] = {
            premium: pick.premium, premiumTotal: sized.premium,
            deltaNotional: pick.delta * sig.spot * pick.contract.multiplier * sized.qty,
            openedAt: now, direction: Math.sign(sig.score),
          };
          usPremium += sized.premium;
          deltaNotional += state.entries[pick.contract.symbol].deltaNotional;
          usOpen += 1;
          heldUnderlyings.add(underlying);
        }
        saveState(state);
      }
    } else {
      log('US session closed: Deribit leg only this checkpoint');
    }

    // --- Deribit opens (24/7; also the fills-gate workhorse) ---
    const plan = fillsPlan({ fills: state.fills, openPositions: positions.length, now });
    log(`fills=${state.fills} projected=${plan.projected} escalate=${plan.escalate}`);
    let deribitOpen = openEntries.filter(([s]) => parseContract(s)?.venue === 'deribit').length;
    for (const coin of ['BTC', 'ETH']) {
      if (deribitOpen >= LIMITS.maxDeribitPositions && !plan.escalate) break;
      const sig = signals.get(coin);
      if (!sig || heldUnderlyings.has(coin)) continue;
      const direction = Math.abs(sig.score) >= LIMITS.trendEntry ? Math.sign(sig.score) : (plan.escalate ? (sig.score >= 0 ? 1 : -1) : 0);
      if (!direction) { log(`${coin} trend too weak and no fills escalation; standing aside`); continue; }
      if (deribitPremium >= equity * LIMITS.premiumDeribitTotalFrac && !plan.escalate) break;
      let candidates;
      try { candidates = await deribitCandidates(coin); }
      catch (e) { log(`deribit instruments ${coin} failed: ${e.message}`); continue; }
      // Pre-filter by strike/expiry locally, then quote only the shortlist.
      const rough = candidates
        .map((c) => ({ ...c, contract: parseContract(c.symbol) }))
        .filter((c) => c.contract && c.contract.type === (direction > 0 ? 'call' : 'put'))
        .filter((c) => {
          const dte = (c.contract.expiry - now) / 86400000;
          const moneyness = c.contract.strike / sig.spot;
          return dte >= LIMITS.dteMin && dte <= LIMITS.dteMax &&
            (direction > 0 ? moneyness > 0.78 && moneyness < 1.02 : moneyness < 1.22 && moneyness > 0.98);
        })
        .slice(0, 6);
      const quoted = [];
      for (const c of rough) {
        try {
          quoted.push({ ...c, ...(await deribitTicker(c.symbol)) });
          await new Promise((r) => setTimeout(r, 900)); // pace public ticker reads
        } catch (e) {
          if (e.rateLimited) { log('Deribit rate limited: stopping Deribit leg this checkpoint'); failures += 1; break; }
        }
      }
      const pick = chooseContract(quoted, { spot: sig.spot, iv: Math.max(sig.vol, 0.35), direction, now });
      if (!pick) { log(`no ${coin} contract passes filters (spread/delta/IV)`); continue; }
      const targetFrac = plan.escalate && Math.abs(sig.score) < LIMITS.trendEntry
        ? 0.002 // fills-escalation size: minimum-ish, cost-capped
        : 0.0125 * throttle;
      const sized = sizeOrder({
        equity, premiumPerUnit: pick.premium, contract: pick.contract,
        targetFrac, hardFrac: 0.02,
      });
      if (!sized) continue;
      const limit = roundPrice(pick.premium * 1.01, pick.contract.priceStep);
      const res = await placeOrder(state, {
        symbol: pick.contract.symbol, side: 'buy', type: 'limit',
        qty: fmtQty(sized.qty, pick.contract), limit_price: String(limit),
      }, `open-deribit ${coin} score=${sig.score.toFixed(2)} delta=${pick.delta.toFixed(2)} iv=${pick.iv ? (pick.iv * 100).toFixed(0) + '%' : 'est'}`);
      if (res.filled || res.dryRun) {
        state.entries[pick.contract.symbol] = {
          premium: pick.premium, premiumTotal: sized.premium,
          deltaNotional: pick.delta * sig.spot * sized.qty,
          openedAt: now, direction,
        };
        deribitPremium += sized.premium;
        deribitOpen += 1;
        heldUnderlyings.add(coin);
      }
      saveState(state);
    }

    state.lastRun = new Date().toISOString();
    saveState(state);
    log(`checkpoint done fills=${state.fills} usFills=${state.usFills} failures=${failures}`);
  } finally {
    releaseLock();
  }
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`checkpoint failed: ${err.message}`);
  process.exit(1);
});
