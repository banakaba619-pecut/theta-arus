// Theta Arus — pure strategy math for predicted-options-all-week-01.
// Long-only defined-risk options: deep-ish ITM, far expiry, small premium
// budget. Gamma=10 punishes variance and theta, so this module prefers
// contracts whose premium is mostly intrinsic value (delta 0.60-0.85,
// extrinsic share capped) over cheap lottery tickets.

export const RACE = {
  slug: 'predicted-options-all-week-01',
  opensAt: Date.parse('2026-12-27T18:38:00Z'),
  deadline: Date.parse('2027-01-04T21:30:00Z'),
  // Flatten everything well before the deadline reading.
  flattenFrom: Date.parse('2027-01-04T20:15:00Z'),
  usFlattenFrom: Date.parse('2027-01-04T20:30:00Z'), // 15:30 New York
  sessions: ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'],
  nyseHolidays: new Set(['2027-01-01']),
};

export const LIMITS = {
  premiumPerNameFrac: 0.035, // target premium per underlying
  premiumPerNameHardFrac: 0.06, // one whole contract may exceed target up to here
  premiumUsTotalFrac: 0.08,
  premiumDeribitTotalFrac: 0.025,
  premiumGrandTotalFrac: 0.10,
  deltaNotionalFrac: 1.20, // sum |delta| * spot * qty, as equity fraction
  orderCapFrac: 0.20, // stay under the venue 25%-of-equity opening cap
  maxUsPositions: 3,
  maxDeribitPositions: 2,
  deltaMin: 0.58,
  deltaMax: 0.88,
  deltaTarget: 0.72,
  extrinsicShareMax: 0.50,
  dteMin: 16,
  dteMax: 70,
  dteTarget: 38,
  spreadFracMax: 0.045, // stricter than the venue 10% refusal / 5% surcharge
  ivMax: 1.10, // do not buy extreme implied vol
  takeProfitFrac: 0.38,
  stopLossFrac: -0.28,
  maxHoldDays: 4.5,
  trendEntry: 0.32, // |score| needed to open (tanh-compressed scale)
  trendExit: -0.15, // score against the position closes it
};

const OCC_RE = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
const DERIBIT_RE = /^(BTC|ETH)_USDC-(\d{2}[A-Z]{3}\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

export function parseContract(symbol) {
  const s = String(symbol).toUpperCase();
  let m = s.match(OCC_RE);
  if (m) {
    const yy = 2000 + Number(m[2].slice(0, 2));
    const expiry = Date.UTC(yy, Number(m[2].slice(2, 4)) - 1, Number(m[2].slice(4, 6)), 21, 0, 0);
    return {
      symbol: s, venue: 'us', underlying: m[1], expiry,
      type: m[3] === 'C' ? 'call' : 'put', strike: Number(m[4]) / 1000,
      multiplier: 100, minQty: 1, qtyStep: 1, qtyDecimals: 0, priceStep: 0.01,
    };
  }
  m = s.match(DERIBIT_RE);
  if (m) {
    const d = m[2];
    const expiry = Date.UTC(2000 + Number(d.slice(5, 7)), MONTHS[d.slice(2, 5)], Number(d.slice(0, 2)), 8, 0, 0);
    const isBtc = m[1] === 'BTC';
    return {
      symbol: s, venue: 'deribit', underlying: m[1], expiry,
      type: m[4] === 'C' ? 'call' : 'put', strike: Number(m[3]),
      multiplier: 1, minQty: isBtc ? 0.01 : 0.1, qtyStep: isBtc ? 0.01 : 0.1,
      qtyDecimals: isBtc ? 2 : 1, priceStep: isBtc ? 1 : 0.1,
    };
  }
  return null;
}

export function occSymbol(underlying, expiryDate, type, strike) {
  const y = String(expiryDate.getUTCFullYear()).slice(2);
  const mo = String(expiryDate.getUTCMonth() + 1).padStart(2, '0');
  const da = String(expiryDate.getUTCDate()).padStart(2, '0');
  const k = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${y}${mo}${da}${type === 'call' ? 'C' : 'P'}${k}`;
}

// --- Black-Scholes (European approximation; used for ranking/sizing only) ---
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}

export function bsPrice({ spot, strike, years, vol, type, rate = 0.04 }) {
  if (!(spot > 0) || !(strike > 0) || !(years > 0) || !(vol > 0)) return null;
  const sq = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (rate + vol * vol / 2) * years) / sq;
  const d2 = d1 - sq;
  const disc = Math.exp(-rate * years);
  const price = type === 'call'
    ? spot * normCdf(d1) - strike * disc * normCdf(d2)
    : strike * disc * normCdf(-d2) - spot * normCdf(-d1);
  const delta = type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  const intrinsic = type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  return { price: Math.max(price, intrinsic), delta, intrinsic, extrinsic: Math.max(0, price - intrinsic) };
}

// --- Underlying signal: multi-horizon vol-normalised trend on closed days ---
export function realizedVol(closes, lookback = 20) {
  const c = closes.filter((x) => Number.isFinite(x) && x > 0);
  if (c.length < 6) return null;
  const rets = [];
  for (let i = Math.max(1, c.length - lookback); i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(varr * 252);
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

export function trendScore(closes) {
  const c = closes.filter((x) => Number.isFinite(x) && x > 0);
  if (c.length < 25) return null;
  const vol = realizedVol(c) ?? 0.2;
  const dailyVol = Math.max(vol / Math.sqrt(252), 0.002);
  const mom = (n) => (c.length > n ? Math.log(c[c.length - 1] / c[c.length - 1 - n]) / (dailyVol * Math.sqrt(n)) : 0);
  const emaGap = Math.log(ema(c.slice(-40), 8) / ema(c.slice(-40), 21)) / (dailyVol * 4);
  // RSI(14) as a mild exhaustion dampener, never a primary signal.
  let gains = 0; let losses = 0;
  for (let i = c.length - 14; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  const damp = rsi > 78 || rsi < 22 ? 0.55 : 1;
  const raw = 0.34 * mom(5) + 0.33 * mom(10) + 0.33 * mom(20) + 0.45 * emaGap;
  return { score: Math.tanh(raw / 2.2) * damp, vol, rsi, spot: c[c.length - 1] };
}

// --- Contract choice among listed candidates for one underlying/direction ---
export function chooseContract(candidates, { spot, iv, direction, now }) {
  const type = direction > 0 ? 'call' : 'put';
  let best = null;
  for (const cand of candidates) {
    const c = cand.contract ?? parseContract(cand.symbol);
    if (!c || c.type !== type) continue;
    const dte = (c.expiry - now) / 86400000;
    if (dte < LIMITS.dteMin || dte > LIMITS.dteMax) continue;
    const useIv = cand.iv && cand.iv > 0 ? cand.iv : iv;
    if (!(useIv > 0) || useIv > LIMITS.ivMax) continue;
    const bs = bsPrice({ spot, strike: c.strike, years: dte / 365, vol: useIv, type });
    if (!bs) continue;
    const delta = Math.abs(cand.delta ?? bs.delta);
    if (delta < LIMITS.deltaMin || delta > LIMITS.deltaMax) continue;
    const premium = cand.ask > 0 ? cand.ask : bs.price;
    if (!(premium > 0)) continue;
    const extrinsicShare = bs.extrinsic / Math.max(bs.price, 1e-9);
    if (extrinsicShare > LIMITS.extrinsicShareMax) continue;
    let spreadFrac = null;
    if (cand.bid > 0 && cand.ask > 0) {
      spreadFrac = (cand.ask - cand.bid) / ((cand.ask + cand.bid) / 2);
      if (spreadFrac > LIMITS.spreadFracMax) continue;
    }
    const rank =
      Math.abs(delta - LIMITS.deltaTarget) * 3 +
      Math.abs(dte - LIMITS.dteTarget) / 90 +
      extrinsicShare * 0.8 +
      (spreadFrac ?? 0.03) * 4;
    if (!best || rank < best.rank) {
      best = { ...cand, contract: c, dte, delta, premium, bsPrice: bs.price, extrinsicShare, spreadFrac, rank };
    }
  }
  return best;
}

export function sizeOrder({ equity, premiumPerUnit, contract, targetFrac, hardFrac }) {
  if (!(equity > 0) || !(premiumPerUnit > 0)) return null;
  const unitCost = premiumPerUnit * contract.multiplier;
  const target = equity * targetFrac;
  const hard = equity * Math.min(hardFrac, LIMITS.orderCapFrac);
  let qty = Math.floor(target / unitCost / contract.qtyStep) * contract.qtyStep;
  if (qty < contract.minQty) {
    // One minimum unit is allowed only inside the hard premium cap.
    if (unitCost * contract.minQty > hard) return null;
    qty = contract.minQty;
  }
  qty = Math.round(qty / contract.qtyStep) * contract.qtyStep;
  const premium = qty * unitCost;
  if (premium > hard + 1e-9) return null;
  return { qty: Number(qty.toFixed(contract.qtyDecimals)), premium };
}

export function exitDecision({ entryPremium, markPremium, openedAt, now, score, direction, flatten }) {
  if (flatten) return 'flatten';
  if (!(entryPremium > 0) || !(markPremium > 0)) return null;
  const pnlFrac = markPremium / entryPremium - 1;
  if (pnlFrac >= LIMITS.takeProfitFrac) return 'take-profit';
  if (pnlFrac <= LIMITS.stopLossFrac) return 'stop-loss';
  if (now - openedAt > LIMITS.maxHoldDays * 86400000) return 'time-stop';
  if (score != null && direction * score < LIMITS.trendExit) return 'trend-flip';
  return null;
}

// Daily-split throttle: protect a winning split, cut a losing one early.
export function splitThrottle(dayPnlFrac) {
  if (dayPnlFrac == null || !Number.isFinite(dayPnlFrac)) return 1;
  if (dayPnlFrac <= -0.012) return 0; // stop opening; exits still run
  if (dayPnlFrac <= -0.007) return 0.4;
  if (dayPnlFrac >= 0.01) return 0.35; // lock the split, do not press
  if (dayPnlFrac >= 0.005) return 0.6;
  return 1;
}

// Minimum-fills escalation: projected fills if every open position closes once.
export function fillsPlan({ fills, openPositions, now }) {
  const projected = fills + openPositions;
  const late = now >= Date.parse('2026-12-31T00:00:00Z');
  const veryLate = now >= Date.parse('2027-01-04T00:00:00Z');
  return {
    projected,
    need: Math.max(0, 12 - projected),
    escalate: (late && projected < 12) || (veryLate && projected < 14),
  };
}

export function mppmGamma10(dailyReturns, periodsPerYear = 252) {
  const gamma = 10;
  if (!dailyReturns.length) return null;
  const mean = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

// New York session guard (regular session only, NYSE holidays closed).
export function nyParts(now) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: parts.weekday,
  };
}

export function usSessionOpen(now) {
  const p = nyParts(now);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  if (RACE.nyseHolidays.has(p.date)) return false;
  return p.minutes >= 9 * 60 + 30 && p.minutes < 16 * 60;
}

export function roundPrice(price, step) {
  return Number((Math.round(price / step) * step).toFixed(4));
}

export function fmtQty(qty, contract) {
  return Number(qty).toFixed(contract.qtyDecimals);
}
