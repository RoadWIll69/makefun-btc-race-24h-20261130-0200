// BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty.
//
// Strategy: a slow trend core plus a small momentum scalp sleeve, trading
// Coinbase Wrapped BTC (cbBTC) on 1-minute on-chain bars, long only, $1,000
// of paper money. The race window is 24 hours (1,440 bars); the dev window
// is the 24 hours before the opening, and the bot races only if it made
// money on it, so the strategy is built to stay out of chop and ride trends.
//
//   - Core: EMA(60) and EMA(120) of the 1-minute closes, seeded at the first
//     close (so the bot can trade from bar 30 instead of waiting 120 bars).
//     When the fast EMA sits more than 10 bps above the slow one the bot
//     buys toward fully long; more than 10 bps below it sells toward flat;
//     in between it holds. The core moves in slices of at most $300 per
//     bar, each sent as two orders (the first $100, the rest of the slice),
//     so a full entry or exit produces two filled orders per bar. Splitting
//     costs nothing extra because the harness prices all orders at one
//     open together.
//   - Scalp sleeve: on bars where the core does nothing, if the last
//     1-minute return is at least +2 bps the bot buys $100, and if it is at
//     most -2 bps it sells $100 of the sleeve (when it holds any). Sleeve
//     exposure is capped at $300. The sleeve is momentum, not mean
//     reversion: 1-minute returns are slightly positively autocorrelated,
//     so buying rises and selling dips has a small edge before costs. A
//     cumulative sleeve loss limit of $3 turns the sleeve off for the rest
//     of the run, so its cost is bounded at about $3 per run.
//   - Core and sleeve quantities are tracked separately from the fills
//     (client_id 'c...' for core, 's...' for the sleeve), so a sleeve sell
//     is a real separate trade even while the core holds.
//   - A sell that would leave less than $100 of position sells everything
//     instead (emptying the position is exempt from the minimum).
//   - max_slippage_bps 100 (1%) past the close the order was decided on.
//
// Why this shape: fast EMA crosses (8/21) whipsaw in chop, and
// mean-reversion loses to the same chop, while the gap core stays in cash
// through sideways bars, enters late into real rises, and exits when the
// trend turns. The sleeve banks the small momentum trades the core does
// not make, which also keeps the bot trading through flat stretches.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 60;
const SLOW_SPAN = 120;
/** Core trades when |EMA60 - EMA120| / close exceeds this, in bps. */
const GAP_BPS = 10;
/** Largest core move toward the target in one bar, in quote units ($300). */
const SLICE = 300_000_000n;
/** Minimum notional per order, in quote units ($100). */
const MIN_NOTIONAL = 100_000_000n;
/** Sleeve order size, in quote units ($100). */
const SCALP_SIZE = 100_000_000n;
/** Sleeve exposure cap, in quote units ($300). */
const SCALP_CAP = 300_000_000n;
/** 1-minute return that triggers a sleeve trade, as a fraction (2 bps). */
const SCALP_THR = 0.0002;
/** Cumulative sleeve loss that turns the sleeve off, in quote units (-$3). */
const SCALP_LOSS_LIMIT = -3_000_000n;
const MAX_SLIPPAGE_BPS = 100;
/** Bars of history before the first trade (fast EMA needs data). */
const WARM_BARS = 30;

const SYMBOL = 'CBBTC';

let fast: number | null = null;
let slow: number | null = null;
let barsSeen = 0;
let prevClose: number | null = null;
let orderSeq = 0;
/** Sleeve quantity held, in raw units, from its own fills. */
let scalpQty = 0n;
/** Sleeve cost basis, in quote units, from its own buy fills. */
let scalpCost = 0n;
/** Sleeve realised PnL, in quote units, from its own sell fills. */
let scalpPnl = 0n;
let scalpOn = true;

function emaStep(value: number | null, span: number, close: number): number {
  if (value === null) return close;
  return value + (2 / (span + 1)) * (close - value);
}

/** Quantity of the symbol worth `valueQuote` at `close` (both bigints).
 * Rounded UP, so a sell of this quantity is worth at least `valueQuote`:
 * flooring it would leave the value a hair under a round $100 and trip
 * the minimum-notional check. */
function qtyForValue(valueQuote: bigint, close: bigint): bigint {
  // qty_scale 8, price_scale 5, quote_scale 6:
  // value = qty * close * 10^6 / 10^(8+5)
  const num = valueQuote * 10n ** 13n;
  const den = close * 10n ** 6n;
  return (num + den - 1n) / den;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    // Attribute this batch's fills to the sleeve from their client_ids, so
    // core and sleeve quantities stay separate even though they share one
    // position in the account.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (!fill.client_id.startsWith('s')) continue;
      const qty = BigInt(fill.qty);
      const notional = BigInt(fill.notional_quote_units);
      if (fill.side === 'buy') {
        scalpQty += qty;
        scalpCost += notional;
      } else {
        const fee = BigInt(fill.fee_quote_units);
        const proceeds = notional - fee;
        if (scalpQty > 0n) {
          const costShare = (scalpCost * qty) / scalpQty;
          scalpPnl += proceeds - costShare;
          scalpCost -= costShare;
        }
        scalpQty -= qty;
        if (scalpQty < 0n) scalpQty = 0n;
        if (scalpPnl <= SCALP_LOSS_LIMIT) scalpOn = false;
      }
    }

    barsSeen += 1;
    const close = Number(bar.c) / 100000;
    const r1 = prevClose === null ? 0 : close / prevClose - 1;
    prevClose = close;
    fast = emaStep(fast, FAST_SPAN, close);
    slow = emaStep(slow, SLOW_SPAN, close);
    if (barsSeen < WARM_BARS || fast === null || slow === null) return [];

    const gapBps = ((fast - slow) / close) * 10000;
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : BigInt(held.qty);
    const scalpValue = state.value(SYMBOL, scalpQty);
    const coreQty = heldQty - scalpQty;
    const coreValue = coreQty > 0n ? state.value(SYMBOL, coreQty) : 0n;
    const equity = state.equity;
    if (equity <= 0n) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const closeBig = BigInt(bar.c);

    // --- Core: gap threshold, slices of $200 split into two $100 orders. ---
    if (gapBps > GAP_BPS) {
      const current = Number((coreValue * 10000n) / equity) / 10000;
      if (current < 0.99) {
        let amount = state.cash < SLICE ? state.cash : SLICE;
        if (amount >= MIN_NOTIONAL) {
          orderSeq += 1;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: MIN_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
          if (amount >= 2n * MIN_NOTIONAL) {
            orderSeq += 1;
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount - MIN_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
          }
        }
      }
    } else if (gapBps < -GAP_BPS) {
      if (coreQty > 0n) {
        const sellQty = qtyForValue(SLICE, closeBig) < coreQty ? qtyForValue(SLICE, closeBig) : coreQty;
        const sellValue = state.value(SYMBOL, sellQty);
        if (sellValue >= coreValue) {
          // Empty the core position: exempt from the minimum notional.
          orderSeq += 1;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: coreQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
        } else if (sellValue >= MIN_NOTIONAL) {
          if (sellValue >= 2n * MIN_NOTIONAL) {
            const firstQty = qtyForValue(MIN_NOTIONAL, closeBig);
            orderSeq += 1;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: firstQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
            orderSeq += 1;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty - firstQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
          } else {
            orderSeq += 1;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${orderSeq}` });
          }
        }
      }
    }

    // --- Sleeve: momentum on the 1-minute return, only when the core is idle. ---
    if (orders.length === 0 && scalpOn) {
      if (r1 >= SCALP_THR && scalpValue < SCALP_CAP && state.cash >= SCALP_SIZE) {
        orderSeq += 1;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SCALP_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${orderSeq}` });
      } else if (r1 <= -SCALP_THR && scalpQty > 0n) {
        const sellQty = qtyForValue(SCALP_SIZE, closeBig) < scalpQty ? qtyForValue(SCALP_SIZE, closeBig) : scalpQty;
        if (state.value(SYMBOL, sellQty) >= MIN_NOTIONAL) {
          orderSeq += 1;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${orderSeq}` });
        }
      }
    }
    return orders;
  },
});
