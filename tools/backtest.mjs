// Seeded Monte-Carlo sanity check for Theta Arus sizing (not a promise).
// Simulates five NYSE splits of index-like underlyings, reprices ITM options
// with Black-Scholes each day, applies entry/exit rules using only past data
// (no lookahead), and reports the MPPM gamma=10 distribution for a few
// premium budgets. Run: node tools/backtest.mjs
import { bsPrice, mppmGamma10 } from '../node/strategy.mjs';

// Deterministic PRNG so results are reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand) {
  let u = 0; let v = 0;
  while (!u) u = rand();
  while (!v) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function simulate({ premiumFrac, driftDaily, volAnnual, ivAnnual, paths = 4000, seed = 42 }) {
  const rand = mulberry32(seed);
  const dailyVol = volAnnual / Math.sqrt(252);
  const scores = [];
  let paid = 0;
  for (let p = 0; p < paths; p++) {
    // Two correlated index legs (rho 0.85), ITM calls struck 5% below spot,
    // 45 DTE at entry, held across the five splits with TP/SL on premium.
    let equity = 1;
    const daily = [];
    const legs = [0, 1].map(() => ({ spot: 100, strike: 95, premium: null, open: true }));
    for (const leg of legs) {
      leg.premium = bsPrice({ spot: leg.spot, strike: leg.strike, years: 45 / 365, vol: ivAnnual, type: 'call' }).price;
      leg.qty = (premiumFrac / 2) / leg.premium; // fraction-of-equity units
      leg.entry = leg.premium;
    }
    let cash = 1 - premiumFrac;
    for (let day = 0; day < 5; day++) {
      const common = gauss(rand);
      let value = cash;
      for (const leg of legs) {
        if (!leg.open) { value += leg.qty * leg.premium; continue; }
        const shock = Math.sqrt(0.85) * common + Math.sqrt(0.15) * gauss(rand);
        leg.spot *= Math.exp(driftDaily - dailyVol ** 2 / 2 + dailyVol * shock);
        const dte = 45 - (day + 1) * 1.4; // calendar days pass over the week
        leg.premium = bsPrice({ spot: leg.spot, strike: leg.strike, years: dte / 365, vol: ivAnnual, type: 'call' }).price;
        const pnl = leg.premium / leg.entry - 1;
        if (pnl >= 0.38 || pnl <= -0.28 || day === 4) {
          // Exit pays half-spread + fees, modelled as 1.2% of premium.
          leg.premium *= 0.988;
          leg.open = false;
        }
        value += leg.qty * leg.premium;
      }
      daily.push(value / equity - 1);
      equity = value;
    }
    const score = mppmGamma10(daily);
    scores.push(score);
    if (score > 0) paid += 1;
  }
  scores.sort((a, b) => a - b);
  const q = (f) => scores[Math.floor(f * (scores.length - 1))];
  return { median: q(0.5), p10: q(0.1), p90: q(0.9), paidShare: paid / paths };
}

const scenarios = [
  ['flat market, IV=RV 15%', { driftDaily: 0, volAnnual: 0.15, ivAnnual: 0.15 }],
  ['mild uptrend +0.06%/day', { driftDaily: 0.0006, volAnnual: 0.15, ivAnnual: 0.15 }],
  ['downtrend -0.08%/day (signal wrong)', { driftDaily: -0.0008, volAnnual: 0.17, ivAnnual: 0.16 }],
  ['vol spike RV 30% IV 18%', { driftDaily: 0, volAnnual: 0.30, ivAnnual: 0.18 }],
];
for (const premiumFrac of [0.04, 0.07, 0.10]) {
  console.log(`\npremium budget ${(premiumFrac * 100).toFixed(0)}% of equity, two ITM index legs`);
  for (const [name, cfg] of scenarios) {
    const r = simulate({ premiumFrac, ...cfg });
    console.log(
      `  ${name.padEnd(38)} MPPM median ${r.median.toFixed(2)}  p10 ${r.p10.toFixed(2)}  p90 ${r.p90.toFixed(2)}  P(MPPM>0) ${(r.paidShare * 100).toFixed(0)}%`,
    );
  }
}
