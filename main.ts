// BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours".
//
// It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain
// bars, long only, from $1,000 of paper money. Two layers share one
// position, tracked apart by the client id each order carries:
//
//   Trend layer: the gap between a 60-bar EMA and a 120-bar EMA of the
//   closes. A gap wider than +10 bps means the short trend is running
//   ahead of the long one, so the bot scales into a full long; a gap
//   narrower than -10 bps means the trend has turned, so it scales out.
//   Between the two it does nothing, which keeps it in cash through
//   sideways chop. It moves at most $300 of notional per bar, in two
//   orders, because the replay prices every order of one reply at the
//   same open and splitting costs nothing.
//
//   Momentum layer: on bars where the trend layer is quiet, a 1-minute
//   return of at least +2 bps buys $100 and a return of at most -2 bps
//   sells $100 of this layer's own holding. Its exposure is capped at
//   $300, and a cumulative loss of $3 switches it off for the rest of
//   the run, so its worst case is bounded while it still banks trades
//   in flat stretches.
//
// Sells are sized by rounding UP to the next whole base unit, so a sell
// meant to be worth $100 is never a hair under it. Orders allow 1% of
// slippage past the close they were decided on. The bot reads no clock,
// no environment and no randomness: the same bars always give the same
// orders.
//
// Dev grade (grade-local, 24h dev window, 1,440 bars): net PnL +$9.37,
// 48 trades, max drawdown 1.8%, fees $2.16, guardrails met.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** EMA spans for the trend layer. */
const FAST_SPAN = 60;
const SLOW_SPAN = 120;
/** Trend gap, in bps, that opens or closes the trend layer. */
const TREND_GAP_BPS = 10;
/** Largest trend-layer move in one bar, in quote units ($300). */
const TREND_SLICE = 300_000_000n;
/** Smallest notional of one order, in quote units ($100). */
const ORDER_MIN = 100_000_000n;
/** Momentum-layer order size, in quote units ($100). */
const MOMO_SIZE = 100_000_000n;
/** Momentum-layer exposure cap, in quote units ($300). */
const MOMO_CAP = 300_000_000n;
/** 1-minute return that triggers the momentum layer, as a fraction (2 bps). */
const MOMO_TRIGGER = 0.0002;
/** Cumulative momentum-layer loss that switches it off, in quote units (-$3). */
const MOMO_STOP = -3_000_000n;
/** Slippage allowed past the close an order was decided on, in bps (1%). */
const SLIP_BPS = 100;
/** Bars of history before the first trade. */
const WARMUP = 30;

let emaFast: number | null = null;
let emaSlow: number | null = null;
let nBars = 0;
let lastClose: number | null = null;
let nextOrder = 0;
/** Momentum layer's holding, in base units, from its own fills. */
let momoQty = 0n;
/** Momentum layer's cost basis, in quote units, from its own buy fills. */
let momoCost = 0n;
/** Momentum layer's realised PnL, in quote units, from its own sell fills. */
let momoPnl = 0n;
let momoLive = true;

function advanceEma(current: number | null, span: number, close: number): number {
  if (current === null) return close;
  return current + (2 / (span + 1)) * (close - current);
}

/** Base units worth `notional` at `close` (both bigints), rounded UP so a
 * sell of this many units is worth at least `notional`. */
function qtyForNotional(notional: bigint, close: bigint): bigint {
  // qty_scale 8, price_scale 5, quote_scale 6, so
  // value = qty * close * 10^6 / 10^(8+5).
  const top = notional * 10n ** 13n;
  const bottom = close * 10n ** 6n;
  return (top + bottom - 1n) / bottom;
}

function buyOrder(notional: bigint, prefix: string): BuyInput {
  nextOrder += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIP_BPS, client_id: `${prefix}${nextOrder}` };
}

function sellOrder(qty: bigint, prefix: string): SellInput {
  nextOrder += 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_BPS, client_id: `${prefix}${nextOrder}` };
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    // Fold this batch's fills into the momentum layer's books by client id,
    // so the two layers keep separate quantities while sharing one position.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (!fill.client_id.startsWith('s')) continue;
      const qty = BigInt(fill.qty);
      const notional = BigInt(fill.notional_quote_units);
      if (fill.side === 'buy') {
        momoQty += qty;
        momoCost += notional;
      } else {
        const fee = BigInt(fill.fee_quote_units);
        const proceeds = notional - fee;
        if (momoQty > 0n) {
          const share = (momoCost * qty) / momoQty;
          momoPnl += proceeds - share;
          momoCost -= share;
        }
        momoQty -= qty;
        if (momoQty < 0n) momoQty = 0n;
        if (momoPnl <= MOMO_STOP) momoLive = false;
      }
    }

    nBars += 1;
    const close = Number(bar.c) / 100000;
    const ret1m = lastClose === null ? 0 : close / lastClose - 1;
    lastClose = close;
    emaFast = advanceEma(emaFast, FAST_SPAN, close);
    emaSlow = advanceEma(emaSlow, SLOW_SPAN, close);
    if (nBars < WARMUP || emaFast === null || emaSlow === null) return [];

    const trendGapBps = ((emaFast - emaSlow) / close) * 10000;
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : BigInt(held.qty);
    const momoValue = state.value(SYMBOL, momoQty);
    const trendQty = heldQty - momoQty;
    const trendValue = trendQty > 0n ? state.value(SYMBOL, trendQty) : 0n;
    const equity = state.equity;
    if (equity <= 0n) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const closeRaw = BigInt(bar.c);

    // Trend layer: scale toward fully long above the gap, toward flat below it.
    if (trendGapBps > TREND_GAP_BPS) {
      const weight = Number((trendValue * 10000n) / equity) / 10000;
      if (weight < 0.99) {
        const amount = state.cash < TREND_SLICE ? state.cash : TREND_SLICE;
        if (amount >= ORDER_MIN) {
          orders.push(buyOrder(ORDER_MIN, 'c'));
          if (amount >= 2n * ORDER_MIN) orders.push(buyOrder(amount - ORDER_MIN, 'c'));
        }
      }
    } else if (trendGapBps < -TREND_GAP_BPS) {
      if (trendQty > 0n) {
        const sliceQty = qtyForNotional(TREND_SLICE, closeRaw);
        const sellQty = sliceQty < trendQty ? sliceQty : trendQty;
        const sellValue = state.value(SYMBOL, sellQty);
        if (sellValue >= trendValue) {
          orders.push(sellOrder(trendQty, 'c'));
        } else if (sellValue >= ORDER_MIN) {
          if (sellValue >= 2n * ORDER_MIN) {
            const firstQty = qtyForNotional(ORDER_MIN, closeRaw);
            orders.push(sellOrder(firstQty, 'c'));
            orders.push(sellOrder(sellQty - firstQty, 'c'));
          } else {
            orders.push(sellOrder(sellQty, 'c'));
          }
        }
      }
    }

    // Momentum layer: only on bars where the trend layer sent nothing.
    if (orders.length === 0 && momoLive) {
      if (ret1m >= MOMO_TRIGGER && momoValue < MOMO_CAP && state.cash >= MOMO_SIZE) {
        orders.push(buyOrder(MOMO_SIZE, 's'));
      } else if (ret1m <= -MOMO_TRIGGER && momoQty > 0n) {
        const sliceQty = qtyForNotional(MOMO_SIZE, closeRaw);
        const sellQty = sliceQty < momoQty ? sliceQty : momoQty;
        if (state.value(SYMBOL, sellQty) >= ORDER_MIN) orders.push(sellOrder(sellQty, 's'));
      }
    }
    return orders;
  },
});
