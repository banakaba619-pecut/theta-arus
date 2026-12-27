// Unit tests for Theta Arus strategy math + bind nonce. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseContract, occSymbol, bsPrice, trendScore, chooseContract, sizeOrder,
  exitDecision, splitThrottle, fillsPlan, mppmGamma10, usSessionOpen, LIMITS,
} from '../node/strategy.mjs';
import { bindNonce } from '../node/bind.mjs';

const NOW = Date.parse('2026-12-28T15:00:00Z'); // Monday 10:00 New York

test('parses OCC and Deribit contracts with venue rules', () => {
  const us = parseContract('SPY270219C00700000');
  assert.equal(us.venue, 'us');
  assert.equal(us.underlying, 'SPY');
  assert.equal(us.strike, 700);
  assert.equal(us.multiplier, 100);
  assert.equal(us.minQty, 1);
  const btc = parseContract('BTC_USDC-29JAN27-45000-C');
  assert.equal(btc.venue, 'deribit');
  assert.equal(btc.minQty, 0.01);
  assert.equal(btc.qtyDecimals, 2);
  assert.equal(parseContract('ETH_USDC-29JAN27-1600-P').minQty, 0.1);
  assert.equal(parseContract('BTC-USD'), null); // bind symbol is not an option
  assert.equal(occSymbol('SPY', new Date(Date.UTC(2027, 1, 19)), 'call', 700), 'SPY270219C00700000');
});

test('Black-Scholes: ITM call is mostly intrinsic with high delta', () => {
  const bs = bsPrice({ spot: 740, strike: 700, years: 50 / 365, vol: 0.15, type: 'call' });
  assert.ok(bs.price > 40 && bs.price < 55, `price ${bs.price}`);
  assert.ok(bs.delta > 0.75 && bs.delta < 0.95, `delta ${bs.delta}`);
  assert.ok(bs.extrinsic / bs.price < 0.25);
  const otm = bsPrice({ spot: 740, strike: 800, years: 7 / 365, vol: 0.15, type: 'call' });
  assert.ok(otm.delta < 0.2);
});

test('trend score follows a clean uptrend and rejects short history', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 * Math.exp(0.004 * i));
  assert.ok(trendScore(up).score > 0.5);
  const down = Array.from({ length: 60 }, (_, i) => 100 * Math.exp(-0.004 * i));
  assert.ok(trendScore(down).score < -0.5);
  assert.equal(trendScore([1, 2, 3]), null);
});

test('chooseContract rejects lottery, near-expiry, wide-spread and high-IV contracts', () => {
  const mk = (symbol, extra = {}) => ({ symbol, ...extra });
  const candidates = [
    mk('SPY270219C00700000'), // ITM, 53 DTE: the intended pick
    mk('SPY270219C00850000'), // far OTM lottery
    mk('SPY261231C00700000'), // expires inside the race week
    mk('SPY270219C00680000', { bid: 60, ask: 66 }), // 9.5% spread
  ];
  const pick = chooseContract(candidates, { spot: 740, iv: 0.15, direction: 1, now: NOW });
  assert.equal(pick.contract.symbol, 'SPY270219C00700000');
  assert.ok(pick.delta >= LIMITS.deltaMin && pick.delta <= LIMITS.deltaMax);
  const none = chooseContract([mk('BTC_USDC-29JAN27-50000-C', { bid: 3380, ask: 3440, iv: 1.4, delta: 0.72 })],
    { spot: 49595, iv: 0.6, direction: 1, now: NOW });
  assert.equal(none, null); // IV above the cap is never bought
});

test('sizing respects premium caps and venue increments', () => {
  const spy = parseContract('SPY270219C00700000');
  const sized = sizeOrder({ equity: 100000, premiumPerUnit: 46, contract: spy, targetFrac: 0.035, hardFrac: 0.06 });
  assert.equal(sized.qty, 1); // one contract $4,600: above target, inside hard cap
  assert.equal(sizeOrder({ equity: 100000, premiumPerUnit: 70, contract: spy, targetFrac: 0.035, hardFrac: 0.06 }), null);
  const btc = parseContract('BTC_USDC-29JAN27-45000-C');
  const b = sizeOrder({ equity: 100000, premiumPerUnit: 6520, contract: btc, targetFrac: 0.0125, hardFrac: 0.02 });
  assert.equal(b.qty, 0.19);
  assert.ok(b.premium <= 2000);
});

test('exits: take-profit, stop, trend flip, flatten override', () => {
  const base = { entryPremium: 10, openedAt: NOW, now: NOW + 86400000, score: 0.8, direction: 1, flatten: false };
  assert.equal(exitDecision({ ...base, markPremium: 14 }), 'take-profit');
  assert.equal(exitDecision({ ...base, markPremium: 7 }), 'stop-loss');
  assert.equal(exitDecision({ ...base, markPremium: 10.2, score: -0.4 }), 'trend-flip');
  assert.equal(exitDecision({ ...base, markPremium: 10.2 }), null);
  assert.equal(exitDecision({ ...base, markPremium: 10.2, flatten: true }), 'flatten');
});

test('split throttle protects winning and losing days', () => {
  assert.equal(splitThrottle(0.002), 1);
  assert.equal(splitThrottle(0.012), 0.35);
  assert.equal(splitThrottle(-0.008), 0.4);
  assert.equal(splitThrottle(-0.02), 0);
});

test('fills escalation arms late in the race', () => {
  assert.equal(fillsPlan({ fills: 3, openPositions: 3, now: NOW }).escalate, false);
  assert.equal(fillsPlan({ fills: 3, openPositions: 3, now: Date.parse('2026-12-31T12:00:00Z') }).escalate, true);
  assert.equal(fillsPlan({ fills: 11, openPositions: 2, now: Date.parse('2026-12-31T12:00:00Z') }).escalate, false);
});

test('MPPM gamma10: flat is zero, variance is punished hard', () => {
  assert.ok(Math.abs(mppmGamma10([0, 0, 0, 0, 0])) < 1e-9);
  const steady = mppmGamma10([0.001, 0.001, 0.001, 0.001, 0.001]);
  const wild = mppmGamma10([0.03, -0.028, 0.03, -0.028, 0.001]); // same mean, far more variance
  assert.ok(steady > 0.2, `steady ${steady}`);
  assert.ok(wild < steady - 0.5, `wild ${wild} vs steady ${steady}`);
});

test('US session guard honours New York hours and the Jan 1 holiday', () => {
  assert.equal(usSessionOpen(Date.parse('2026-12-28T15:00:00Z')), true); // Mon 10:00 NY
  assert.equal(usSessionOpen(Date.parse('2026-12-28T13:00:00Z')), false); // 08:00 NY
  assert.equal(usSessionOpen(Date.parse('2027-01-01T15:00:00Z')), false); // holiday
  assert.equal(usSessionOpen(Date.parse('2027-01-02T15:00:00Z')), false); // Saturday
  assert.equal(usSessionOpen(Date.parse('2027-01-04T20:30:00Z')), true); // final session 15:30 NY
});

test('bind nonce matches the mf1: format and is deterministic', () => {
  const n = bindNonce('predicted-options-all-week-01', 'acct_example', 'agt_example');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, bindNonce('predicted-options-all-week-01', 'acct_example', 'agt_example'));
  assert.notEqual(n, bindNonce('predicted-options-all-week-01', 'acct_example', 'agt_other'));
});
