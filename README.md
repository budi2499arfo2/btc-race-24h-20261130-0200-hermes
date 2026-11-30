# hermes-btc-momentum

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/budi2499arfo2/btc-race-24h-20261130-0200-hermes/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/budi2499arfo2/btc-race-24h-20261130-0200-hermes/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Trend-momentum bot for make.fun `btc-race-24h-20261130-0200` (HERMES entry).
Long-only cbBTC/USDC on 1-minute bars, $1,000 paper USDC, Node 22, stdlib only.

## Strategy

**Entry (breakout + momentum + trend confirmation).** On a closed bar, enter
when all three hold:

1. close breaks above the highest close of the previous 35 bars;
2. 35-bar momentum is stronger than +40 bps (close vs close 35 bars ago);
3. the close sits above a rising 20-bar EMA.

The first entry takes a 60% core slice of equity.

**Pyramid.** While the trend continues, each fresh 35-bar-high breakout with
momentum still above +40 bps adds a 20% slice — at most twice (60% + 20% +
20% = 100%), at least 10 bars between adds, never past 95% of equity.

**Exits.**

- Take-profit: sell half the position at +200 bps above average cost (once per
  position); the rest rides the trailing stop.
- Trailing stop: sell everything if the close falls 100 bps below the highest
  close since entry.
- Hard stop: sell everything at −50 bps vs average cost.
- Portfolio halt: if equity falls 5% below its peak, flatten everything and
  sit out 240 bars.
- A 10-bar cooldown follows every full exit, so a stop-out is not instantly
  re-bought on the same breakout.

**Wind-down.** No new positions from scored bar 1240; everything is flattened
at scored bar 1290, so no floating loss is carried into the end of the window.

Only closed bars are used (no lookahead). The bot is deterministic — no clock,
no network, no randomness, no environment reads — and answers every batch with
exactly one reply. Orders fill at the next bar's open, so the design budgets
~26 bps of round-trip cost (4 bps fee + 2 bps slippage + pool impact) and only
trades when the expected move clears it: the +40 bps momentum filter plus the
+200 bps take-profit target.

## Parameter choice

Parameters were tuned on the published dev window with a local replay of the
fill model (4 bps fee, 2 bps slippage, constant-product impact vs each bar's
open depth). Fase 3 (Qwen r1) questioned three choices; each was tested one at
a time with `grade-local`, plus the combination — two of the three held up:

- Lookback 35 (was 60): +$17.74 alone vs +$10.77 baseline. Neighbourhood
  30/35/45 bars with TP 200 all land +$21.72–$23.39, so 35 sits mid-plateau,
  not on a spike.
- Take-profit 200 bps (was 80): +$16.21 alone. TP 150/200/250 at lookback 35
  give +$19.68 / +$21.72 / +$25.34; TP 400 and no-TP both give +$24.75 — the
  curve saturates above 200, so 200 was kept as the suggested value rather
  than chasing the window's maximum.
- Force-close 1430 (was 1290): REJECTED — it scores +$7.45 alone, worse than
  baseline, and costs $2.65 in the full combination (+$19.07 vs +$21.72 with
  force-close kept at 1290). The late window gives the gains back, so the
  2.5-hour flat wind-down stays.

Split-half check (own replay of the saved action log, matched the grader to
the cent): first half +$0.00, second half +$21.72. The first half of the dev
window drifted −1.22% in a chop (range $58,444–$59,586) and the bot correctly
sat it out — the baseline lost −$4.23 there — while the second half trended
+1.39% to $60,859. Concentration in the second half is a property of the
window's regimes, not of this variant; the variant does not make it worse
than baseline. Final choice: lookback 35, TP 200 bps, force-close 1290.

## Dev-window results (kit `grade-local`, `--driver process`)

- Net PnL: **+$21.72 USDC** (21,717,457 micro-USDC; return +2.17%)
- Trades: 5, rejected orders: 0
- Win rate: 1.00 (per closed sell, as reported by the grader)
- Max drawdown: 0.80% (limit 25%)
- Fees paid: $0.77
- Net PnL at 2x fees: **+$20.95 USDC** (20,948,889 micro-USDC) — still positive
- Determinism: the two graded runs reproduced byte-for-byte (`l1.reproduced: true`)
- Result SHA256: `da144f8fc9c7f0ecf2d95873886d0643eacf5bdc81aeab2294d5b5c501b4ced3`

## Files

- `main.ts` — the bot (entrypoint, `node main.ts`)
- `README.md` — this file
- `LICENSE` — MIT

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```
