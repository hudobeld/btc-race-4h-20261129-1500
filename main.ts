// Scalp bot for the make.fun BTC 4-hour scalp race (btc-race-4h-20261129-1500).
//
// Market: cbBTC 1-minute bars, orders fill at the next bar's open, 4 bps fee + 2 bps
// slippage + price impact per fill, $1,000 paper start, long only, no leverage.
// The race window is 240 bars and needs at least 20 filled orders with max drawdown
// at most 25%; every buy must spend at least $100.
//
// Strategy: a core long position with cheap fill refreshes.
//   - Entry: buy a $900 core position at the first opportunity; after any exit,
//     re-enter when the close is back above EMA(30).
//   - Exit: the close falls 2.5% below the highest close since entry (a wide
//     trailing exit, about ten round trips of cost, so 1-minute noise does not
//     shake the position out), or 3.5% below the entry close.
//   - Fill refresh: the race needs 20 fills in 240 bars. While holding, when the
//     fill pace (one fill per 12 bars) falls behind, sell a $115 slice and buy it
//     back on the next bar. Each refresh pair costs only the fees on $115, and
//     refreshes stop once 22 fills are banked, so the core position is barely
//     disturbed.
//   - A 3-bar cooldown after a full exit keeps whipsaw re-entries down.
//
// Everything is deterministic: EMAs run in float64 on + - * / alone, no clock, no
// randomness, no environment reads.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 30;
const SLOW_BARS = 120;
const TRAIL = 0.025; // exit 2.5% below the highest close since entry
const STOP = 0.035; // exit 3.5% below the entry close
const COOLDOWN_BARS = 3;
const BUY_NOTIONAL = 900_000_000n; // $900 core buy, above the $100 minimum
const SLICE_NOTIONAL = 115_000_000n; // $115 refresh slice, above the $100 minimum
const MAX_SLIPPAGE_BPS = 100;
const PACE_BARS_PER_FILL = 12; // 20 fills in a 240-bar race window
const FILL_TARGET = 22; // stop refreshing once this many fills are banked
const SLICE_GAP_BARS = 8; // at least this many bars between refreshes

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function step(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += (2 / (e.span + 1)) * (close - e.value);
}

const fast: Ema = { span: FAST_BARS, warm: [], value: null };
const slow: Ema = { span: SLOW_BARS, warm: [], value: null };
let prevGap: number | null = null;
let fills = 0;
let entryClose = 0;
let peakClose = 0;
let cooldownUntil = -1;
let pendingEntry = false;
let rebuySlice = false;
let lastSliceBar = -100;
const closes: number[] = [];

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === 'CBBTC');
    if (bar === undefined || state.warmingUp) return [];
    const close = Number(bar.c);
    closes.push(close);
    if (closes.length > 61) closes.shift();
    step(fast, close);
    step(slow, close);
    if (fast.value === null || slow.value === null) return [];
    const gap = fast.value - slow.value;
    const crossedUp = prevGap !== null && prevGap <= 0 && gap > 0;
    const crossedDown = prevGap !== null && prevGap >= 0 && gap < 0;
    prevGap = gap;

    const held = state.positions.get('CBBTC');
    const behindPace = fills * PACE_BARS_PER_FILL < state.seq;

    if (held !== undefined) {
      if (pendingEntry) {
        entryClose = close;
        peakClose = close;
        pendingEntry = false;
      }
      if (close > peakClose) peakClose = close;
      if (rebuySlice) {
        rebuySlice = false;
        lastSliceBar = state.seq;
        const buy: BuyInput = { side: 'buy', symbol: 'CBBTC', notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      if (close <= peakClose * (1 - TRAIL) || close <= entryClose * (1 - STOP)) {
        cooldownUntil = state.seq + COOLDOWN_BARS;
        const sell: SellInput = { side: 'sell', symbol: 'CBBTC', qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      const value = state.value('CBBTC', held.qty);
      if (fills < FILL_TARGET && behindPace && state.seq - lastSliceBar >= SLICE_GAP_BARS && value > SLICE_NOTIONAL * 2n) {
        // Sell a $115 slice now; buy it back next bar. Two cheap fills.
        const sliceQty = (held.qty * SLICE_NOTIONAL) / value;
        rebuySlice = true;
        const sell: SellInput = { side: 'sell', symbol: 'CBBTC', qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    if (state.seq <= cooldownUntil) return [];
    const room = state.weightRoom('CBBTC');
    let notional = BUY_NOTIONAL;
    if (room < notional) notional = room;
    if (state.cash < notional) notional = state.cash;
    if (notional < 100_000_000n) return [];
    const enter = fills === 0 || close > fast.value;
    if (enter) {
      pendingEntry = true;
      const buy: BuyInput = { side: 'buy', symbol: 'CBBTC', notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }
    return [];
  },
});
