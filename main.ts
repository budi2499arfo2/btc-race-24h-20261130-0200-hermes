// hermes-btc-momentum — trend-momentum bot for make.fun btc-race-24h-20261130-0200.
//
// Strategy (long-only, 1-minute cbBTC/USDC bars, $1,000 paper USDC):
//   Entry: the close breaks above the highest close of the previous 35 bars AND
//     the 35-bar momentum is positive by more than +40 bps, confirmed by the close
//     sitting above a rising 20-bar EMA. The first entry takes a 60% core slice.
//   Pyramid: while the trend continues, each fresh 35-bar-high breakout with
//     momentum still positive adds a 20% slice, at most twice, never past 95% of
//     equity, with at least 10 bars between adds.
//   Exit: take half the position off at +200 bps above average cost; sell everything
//     on a trailing stop 100 bps below the highest close since entry, or on a hard
//     stop 50 bps below average cost. A portfolio halt flattens everything if
//     equity falls 5% below its peak and sits out 240 bars.
//   Wind-down: no new positions from scored bar 1240; everything is flattened at
//     scored bar 1290 so no floating loss is carried into the end of the window.
//
// Only closed bars are used (no lookahead). Deterministic: no clock, no network,
// no randomness, no environment reads — every decision is a pure function of the
// bars and account the harness sent. Standard library only (node:readline).

import { createInterface } from "node:readline";

const SYMBOL = "CBBTC";

// --- tuned parameters (chosen on the published dev window, see README.md) ---
const LOOKBACK = 35; // breakout / momentum window, in bars
const MOM_MIN_BPS = 40; // 35-bar momentum must beat +40 bps
const CORE_BPS = 6000; // core entry: 60% of equity
const ADD_BPS = 2000; // pyramid slice: 20% of equity
const MAX_ADDS = 2; // at most two pyramid adds (60% + 20% + 20% = 100%)
const ADD_GAP = 10; // bars between pyramid adds
const MAX_POS_BPS = 9500; // never invest more than 95% of equity
const TP_BPS = 200; // take half off at +200 bps vs average cost
const TRAIL_BPS = 100; // trailing stop: 100 bps below peak close since entry
const STOP_BPS = 50; // hard stop: 50 bps below average cost
const DD_HALT_BPS = 500; // portfolio halt at -5% equity vs peak
const HALT_BARS = 240; // bars to sit out after a portfolio halt
const EXIT_COOLDOWN = 10; // bars to wait after a full exit before re-entering
const NO_NEW_AFTER = 1240; // stop opening new positions this many scored bars in
const FORCE_CLOSE = 1290; // flatten everything this many scored bars in
const MAX_SLIP_BPS = 150; // max slippage allowed on any order (bps vs latest close)
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in micro-USDC (quote units)

const BPS = 10_000n;

interface BarMsg {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
}
interface PosMsg {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface AcctMsg {
  cash_quote_units: string;
  positions: PosMsg[];
  equity_quote_units: string;
}
interface BatchMsg {
  type: "batch";
  seq: number;
  bars: BarMsg[];
  account: AcctMsg;
}
interface HelloMsg {
  type: "hello";
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number };
  warmup_bars?: number;
}
interface OrderMsg {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;

const closes: number[] = []; // closes in USDC per BTC (floats, for signals only)
let ema20 = 0;
let ema20Prev = 0;
let orderNo = 1;

let scoredBars = 0; // batches inside the scored window (after warm-up)
let peakClose = 0; // highest close seen while holding a position
let peakEquity = 0n; // highest equity seen (micro-USDC)
let lastAddScored = -10000;
let lastExitScored = -10000;
let haltUntilScored = -1;
let adds = 0;
let tpDone = false;

function nextId(): string {
  return `h${orderNo++}`;
}

function buyOrder(notional: bigint): OrderMsg {
  return {
    side: "buy",
    client_id: nextId(),
    symbol: SYMBOL,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIP_BPS,
  };
}

function sellOrder(qty: bigint): OrderMsg {
  return {
    side: "sell",
    client_id: nextId(),
    symbol: SYMBOL,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIP_BPS,
  };
}

/** Value of qty (raw units) at a raw price, in micro-USDC. */
function valueUnits(qtyRaw: bigint, priceRaw: bigint): bigint {
  return (
    (qtyRaw * priceRaw * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(qtyScale + priceScale)
  );
}

function onBatch(batch: BatchMsg): OrderMsg[] {
  const orders: OrderMsg[] = [];
  const isScored = batch.seq >= warmupBars;
  if (isScored) scoredBars++;

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
  const qty = pos ? BigInt(pos.qty) : 0n;

  if (equity > peakEquity) peakEquity = equity;

  // No bar for our symbol this minute: nothing to decide on.
  if (!bar) return orders;

  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw) / 10 ** priceScale;
  closes.push(close);
  ema20Prev = ema20;
  ema20 = closes.length === 1 ? close : ema20 + (2 / 21) * (close - ema20);
  if (qty > 0n && close > peakClose) peakClose = close;

  if (!isScored) return orders; // warm-up: build history, never trade
  if (scoredBars >= 1440) return orders; // last batch: orders would be after_end

  // Average cost per BTC in USDC (from the harness account: cost incl. fees).
  let avgCost = 0;
  if (qty > 0n && pos) {
    const costUnits = BigInt(pos.cost_quote_units); // micro-USDC
    const qtyBtc = Number(qty) / 10 ** qtyScale;
    if (qtyBtc > 0) avgCost = Number(costUnits) / 1e6 / qtyBtc;
  }

  // --- risk first: portfolio halt -----------------------------------------
  if (qty > 0n && peakEquity > 0n) {
    const ddBps = ((peakEquity - equity) * BPS) / peakEquity;
    if (ddBps >= BigInt(DD_HALT_BPS)) {
      orders.push(sellOrder(qty));
      haltUntilScored = scoredBars + HALT_BARS;
      lastExitScored = scoredBars;
      peakClose = 0;
      tpDone = false;
      adds = 0;
      return orders;
    }
  }

  // --- wind-down: flatten, never open --------------------------------------
  if (scoredBars >= FORCE_CLOSE) {
    if (qty > 0n) {
      orders.push(sellOrder(qty));
      lastExitScored = scoredBars;
      peakClose = 0;
      tpDone = false;
      adds = 0;
    }
    return orders;
  }

  if (closes.length <= LOOKBACK) return orders;

  // --- signals (closed bars only) ------------------------------------------
  let refHigh = 0;
  for (let j = closes.length - LOOKBACK - 1; j < closes.length - 1; j++) {
    if (closes[j] > refHigh) refHigh = closes[j];
  }
  const momBps = (close / closes[closes.length - LOOKBACK - 1] - 1) * 10000;
  const breakout = close > refHigh && momBps > MOM_MIN_BPS;
  const trendOk = close > ema20 && ema20 > ema20Prev;

  if (qty === 0n) {
    // --- flat: look for a fresh entry --------------------------------------
    if (scoredBars >= NO_NEW_AFTER) return orders;
    if (scoredBars < haltUntilScored) return orders;
    if (scoredBars - lastExitScored < EXIT_COOLDOWN) return orders;
    if (breakout && trendOk) {
      let notional = (equity * BigInt(CORE_BPS)) / BPS;
      if (notional > cash) notional = cash;
      if (notional >= MIN_NOTIONAL) {
        orders.push(buyOrder(notional));
        peakClose = close;
        lastAddScored = scoredBars;
        tpDone = false;
        adds = 0;
      }
    }
    return orders;
  }

  // --- holding: exits first, pyramid last ----------------------------------
  const gainBps = avgCost > 0 ? (close / avgCost - 1) * 10000 : 0;

  // Take half off at the profit target (once per position).
  if (!tpDone && gainBps >= TP_BPS) {
    const half = qty / 2n;
    if (half > 0n && valueUnits(half, closeRaw) >= MIN_NOTIONAL) {
      orders.push(sellOrder(half));
      tpDone = true;
      if (qty - half === 0n) {
        lastExitScored = scoredBars;
        peakClose = 0;
        adds = 0;
      }
      return orders;
    }
  }

  // Trailing stop: close fell TRAIL_BPS below the peak close since entry.
  if (peakClose > 0 && close <= peakClose * (1 - TRAIL_BPS / 10000)) {
    orders.push(sellOrder(qty));
    lastExitScored = scoredBars;
    peakClose = 0;
    tpDone = false;
    adds = 0;
    return orders;
  }

  // Hard stop: close fell STOP_BPS below average cost.
  if (gainBps <= -STOP_BPS) {
    orders.push(sellOrder(qty));
    lastExitScored = scoredBars;
    peakClose = 0;
    tpDone = false;
    adds = 0;
    return orders;
  }

  // Pyramid: fresh breakout while the trend is alive, capped at 95% of equity.
  if (
    adds < MAX_ADDS &&
    breakout &&
    trendOk &&
    scoredBars - lastAddScored >= ADD_GAP &&
    scoredBars < NO_NEW_AFTER
  ) {
    const posValue = valueUnits(qty, closeRaw);
    const room = (equity * BigInt(MAX_POS_BPS)) / BPS - posValue;
    let notional = (equity * BigInt(ADD_BPS)) / BPS;
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional >= MIN_NOTIONAL) {
      orders.push(buyOrder(notional));
      lastAddScored = scoredBars;
      adds++;
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: string; seq: number };
    if (msg.type === "hello") {
      const hello = msg as HelloMsg;
      const sym = hello.symbols.find((s) => s.symbol === SYMBOL);
      if (sym) {
        priceScale = sym.price_scale;
        qtyScale = sym.qty_scale;
      }
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
    } else if (msg.type === "batch") {
      const batch = msg as BatchMsg;
      const orders = onBatch(batch);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      break;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
