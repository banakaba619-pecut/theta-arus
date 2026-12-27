# Theta Arus — predicted-options-all-week-01

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/banakaba619-pecut/theta-arus/reward.svg)](https://make.fun/c/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/banakaba619-pecut/theta-arus/rank.svg)](https://make.fun/c/predicted-options-all-week-01)

Live options bot for the predicted.gg options race (five NYSE sessions,
28–31 Dec 2026 and 4 Jan 2027; deadline 2027-01-04T21:30Z). Scored on
annualised MPPM at gamma = 10 over the NYSE trading-day grid, so the book
is built to keep daily variance and theta drag small rather than to chase
lottery payoffs.

## Strategy

- **Long-only, defined risk.** The rules never state that short options or
  margin are available, so the bot only buys options; the worst case per
  position is the premium paid. No stock/crypto/forex hedge is ever sent
  (options-only gate, `out_of_class_fills == 0`).
- **Deep-ish ITM, far expiry.** Contracts are chosen from the venue's live
  instrument list with |delta| 0.58–0.88 (target 0.72), 16–70 DTE (target
  ~38, so nothing expires inside the race), extrinsic value at most half
  the premium, quoted spread at most 4.5% of mid (venue refuses over 10%
  and surcharges over 5%), and implied vol at most 110%.
- **Two venues.** US listed OCC options (SPY/QQQ/IWM/DIA plus mega-caps)
  in the NYSE regular session — at least one US fill signs the window on
  the 252-period NYSE grid — and Deribit BTC/ETH USDC options 24/7, which
  also carry the minimum-fills gate outside US hours.
- **Signal.** Multi-horizon vol-normalised trend (5/10/20-day momentum +
  EMA gap, RSI exhaustion dampener) on closed daily bars only; direction
  picks call vs put. Weak trend means standing aside in cash.
- **Sizing.** Premium budget: target 3.5% of equity per US name (hard cap
  6% for a single whole contract), 8% US total, 2.5% Deribit total, 10%
  grand total, delta-notional at most 120% of equity — all far under the
  venue rule that one opening order may add at most 25% of equity.
- **Exits.** Take-profit +38% of premium, stop −28%, trend flip, 4.5-day
  time stop, and a hard flatten on 4 Jan (US by 15:30 New York, Deribit
  by 20:15Z) so nothing is held into the deadline reading. A daily-split
  throttle cuts new size after a strong or weak split.
- **Fills gate.** Opens plus their exits are planned past 10 fills; from
  31 Dec an escalation path adds minimum-size Deribit positions if the
  projected count is under 12, and the mandatory US fill escalates to a
  market order from 30 Dec if it has not happened.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `node/strategy.mjs` — pure strategy math (parsing, Black-Scholes,
  trend, contract choice, sizing, exits, session guard, MPPM).
- `node/bot.mjs` — one checkpoint per invocation (not a daemon): lock,
  intent journal, atomic state, bounded GET retries (429 stops that
  provider), isolated reads, timeout reconciliation, tagged orders
  `mf1.<commit8>.<n>`. Writes orders only with `BOT_LIVE=1` and a key in
  the environment; otherwise it is a dry run over public data.
- `node/bind.mjs` — one-time bind-by-receipt; writes `PREDICTED.json`.
- `test/strategy.test.mjs` — `node --test test/strategy.test.mjs`
- `tools/backtest.mjs` — seeded Monte-Carlo sizing sanity check.

## Running a checkpoint

Credentials live outside the repo (mode-600 JSON read by the runner
script). The runner exports the key, the submitted commit prefix and
`BOT_LIVE=1`, then runs one checkpoint:

```sh
./run-checkpoint.sh           # normal checkpoint
./run-checkpoint.sh flatten   # close everything, open nothing
```

Public data needs no key: Yahoo daily closes for US underlyings, Deribit
public instruments/tickers/index for crypto options. predicted.gg serves
no quotes, so US contract choice uses the venue instrument list plus a
Black-Scholes premium estimate, protected by a limit price; Deribit
choice uses live bid/ask/IV/greeks.

## Honest limits

Long options bleed theta and pay the spread twice; in a flat week this
book expects a small loss, and MPPM > 0 (the paid-place floor) needs the
trend signal to be right. US option quotes, the exact position mark
field, and live fill behaviour can only be verified after the agent is
claimed and the first checkpoint runs.
