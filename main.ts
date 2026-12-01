// Trend-rider scalp bot for "BTC scalp race on 1-minute bars"
// (btc-race-4h-20261201-1000). Trades CBBTC (Coinbase Wrapped BTC) against
// USDC on 1-minute on-chain bars, starting from $1,000 of paper money.
//
// The 24h dev window (30 Nov 10:00 UTC - 1 Dec 10:00 UTC) is a U-shape:
// a slow grind down from ~$59.6k to ~$57.8k, then a rally to ~$60.9k.
// Two facts from backtesting that window drive the design:
//
//   * A full-size round trip pays ~26 bps in fees, slippage and impact,
//     so 1-minute wiggles cannot pay: short-horizon dip signals show
//     ~0 bps of edge over the next 5-10 bars. The money is in riding
//     the trend leg, and in dips bought inside an uptrend and held
//     ~10 bars, which average +22 bps gross over the next 30 bars.
//   * Dip-buying in a downtrend loses: the old tranche-grid bot's core
//     dip layer went negative on this window, and the old bot as a whole
//     grades -$6.31 on it. So this bot never buys a dip while the
//     market is falling; it waits for the trend to turn.
//
// Two layers, each paying its own way:
//
//   * MICRO tranches ($105 each): buy when the close sits at least
//     15 bps below the trailing 10-bar mean while the market is in an
//     uptrend — the close at or above the trailing 30-bar mean, or that
//     mean rising over the last 30 bars. Each tranche is sold at +40 bps,
//     at -60 bps, or after 12 bars, whichever comes first. Small size
//     keeps the price impact of each fill near 1-2 bps, so the round
//     trip costs ~15 bps against a ~+22 bps average move.
//   * CORE tranches (85% of equity, in $200 slices): buy a breakout —
//     the close at least 30 bps above the trailing 60-bar mean while
//     that mean is not falling over the last 60 bars. Half is sold at
//     +300 bps and the rest when the close falls back below the 60-bar
//     mean; a -300 bps stop and a 5% peak-equity brake bound the damage.
//
// Tranches are tracked individually from the harness's own fill reports
// (client ids tag each order with its tranche), so a sell always removes
// exactly the tranche it was decided for, and a rejected order leaves its
// tranche untouched. A tranche's age is counted from the bar its buy was
// decided on (the harness reports fill times as millisecond timestamps,
// which cannot be subtracted from the bar counter). All decisions use
// exact integer (bigint) arithmetic on the closes, the fills and the
// account the harness sends: no floats, no clock, no network, no
// randomness, so two runs on the same data produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
/** Micro mean length, in bars. */
const MICRO_BARS = 10;
/** Core mean length, in bars (60 minutes = 1 hour). */
const CORE_BARS = 60;
/** Trend mean length, in bars, for the micro uptrend filter. */
const TREND_BARS = 30;
/** Slope filter: a mean is compared this many bars back. */
const SLOPE_BARS = 60;
/** Slope filter for the trend mean, in bars. */
const TREND_SLOPE_BARS = 30;
/** Micro entry: close at least this far below the 10-bar mean, in bps. */
const MICRO_DIP_BPS = 15n;
/** Micro take-profit over the tranche's fill price, in bps. */
const MICRO_TP_BPS = 40n;
/** Micro stop-loss versus the tranche's fill price, in bps. */
const MICRO_STOP_BPS = 60n;
/** Micro tranche age limit, in bars. */
const MICRO_MAX_BARS = 12;
/** Micro tranche size, in quote units ($105). Sized just above the $100
 * minimum notional so a sell decided at the close still clears the
 * minimum when it fills at the next open, even after an adverse bar. */
const MICRO_SIZE = 105000000n;
/** Core breakout entry: close at least this far above the mean, in bps. */
const CORE_BREAK_BPS = 30n;
/** Core take-profit: sell half the tranche at this gain, in bps. */
const CORE_TP_BPS = 300n;
/** Core stop-loss versus the tranche's fill price, in bps. */
const CORE_STOP_BPS = 300n;
/** Share of equity a core entry may deploy (85%). */
const CORE_FRAC_NUM = 85n;
const CORE_FRAC_DEN = 100n;
/** Execution slice for core orders, in quote units ($200). */
const SLICE = 200000000n;
/** Drawdown brake: sell everything if equity falls this far below peak. */
const BRAKE_BPS = 500n;
/** Orders may fill at most this far from the close decided on, in bps. */
const MAX_SLIPPAGE_BPS = 150;

/** One open tranche: a filled buy order and what is left of it. */
let tranches = [];
/** Next tranche uid (deterministic counter, never the clock). */
let nextUid = 1;
/** client_id -> what the order was: { side, uid, kind, bar } for buys,
 * { side, uid } for sells. `bar` is the bar counter the buy was decided
 * on, so a tranche's age is state.seq minus that counter. */
let pending = new Map();
/** Last closes, oldest first (kept whole: at most the window's bars). */
let closes = [];
/** Rolling sum of the last MICRO_BARS closes. */
let sumMicro = 0n;
/** Rolling sum of the last CORE_BARS closes. */
let sumCore = 0n;
/** Rolling sum of the last TREND_BARS closes. */
let sumTrend = 0n;
/** One core mean per bar, once enough closes exist; for the slope filter. */
let coreHistory = [];
/** One trend mean per bar, once enough closes exist; for the slope filter. */
let trendHistory = [];
/** Peak equity seen, for the drawdown brake. */
let peakEquity = 0n;

/** The trailing mean of the last n closes, or null while warming up. */
function meanNow(n, sum) {
  if (closes.length < n) return null;
  return sum / BigInt(n);
}

/** Gain of a price over an entry price, in bps (bigint, truncates). */
function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry;
}

/** True when a close sits at least dipBps below a mean (cross-multiplied). */
function belowMean(close, mean, dipBps) {
  return (mean - close) * BPS >= dipBps * mean;
}

/** True when a close sits at least upBps above a mean (cross-multiplied). */
function aboveMean(close, mean, upBps) {
  return (close - mean) * BPS >= upBps * mean;
}

/** Split a USD value into SLICE-sized pieces, each at least $100. */
function splitUsd(value) {
  const out = [];
  let rest = value;
  while (rest >= SLICE) {
    out.push(SLICE);
    rest -= SLICE;
  }
  if (rest >= MICRO_SIZE) out.push(rest);
  else if (rest > 0n && out.length > 0) out[out.length - 1] += rest;
  else if (rest > 0n) out.push(rest);
  return out;
}

/** Fold this batch's fills into the tranche list. */
function applyFills(batch) {
  for (const fill of batch.fills) {
    const tag = pending.get(fill.client_id);
    if (tag === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (tag.side === 'buy') {
      tranches.push({
        uid: tag.uid,
        qty: BigInt(fill.qty),
        usd: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: tag.kind,
        bar: tag.bar,
      });
    } else {
      const tranche = tranches.find((t) => t.uid === tag.uid);
      if (tranche === undefined) continue;
      const spent = BigInt(fill.notional_quote_units);
      tranche.usd = tranche.usd > spent ? tranche.usd - spent : 0n;
      tranche.qty = tranche.qty > BigInt(fill.qty) ? tranche.qty - BigInt(fill.qty) : 0n;
      if (tranche.qty === 0n || tranche.usd === 0n) {
        tranches = tranches.filter((t) => t.uid !== tag.uid);
      }
    }
  }
}

/** Emit sell orders for qty of one tranche, sliced to ~SLICE each. */
function sellTrancheOrders(tranche, qty, state) {
  const orders = [];
  if (qty <= 0n) return orders;
  const held = state.positions.get(SYMBOL);
  const totalQty = held === undefined ? 0n : held.qty;
  if (qty >= totalQty) {
    // Emptying the whole position: one order may be any size.
    const id = 's' + state.seq + 'x' + tranche.uid;
    pending.set(id, { side: 'sell', uid: tranche.uid });
    orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    return orders;
  }
  const value = state.value(SYMBOL, qty);
  const pieces = splitUsd(value);
  let left = qty;
  for (let i = 0; i < pieces.length; i++) {
    const isLast = i === pieces.length - 1;
    const pieceQty = isLast ? left : (qty * pieces[i]) / value;
    if (pieceQty <= 0n) continue;
    left -= pieceQty;
    const id = 's' + state.seq + 't' + tranche.uid + 'p' + i;
    pending.set(id, { side: 'sell', uid: tranche.uid });
    orders.push({ side: 'sell', symbol: SYMBOL, qty: pieceQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    applyFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const c = BigInt(bar.c);
      closes.push(c);
      sumMicro += c;
      sumCore += c;
      sumTrend += c;
      if (closes.length > MICRO_BARS) sumMicro -= closes[closes.length - 1 - MICRO_BARS];
      if (closes.length > CORE_BARS) sumCore -= closes[closes.length - 1 - CORE_BARS];
      if (closes.length > TREND_BARS) sumTrend -= closes[closes.length - 1 - TREND_BARS];
      const core = meanNow(CORE_BARS, sumCore);
      if (core !== null) coreHistory.push(core);
      const trend = meanNow(TREND_BARS, sumTrend);
      if (trend !== null) trendHistory.push(trend);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    const close = state.close(SYMBOL);
    const micro = meanNow(MICRO_BARS, sumMicro);
    const core = meanNow(CORE_BARS, sumCore);
    const trend = meanNow(TREND_BARS, sumTrend);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const positionValue = held === undefined ? 0n : state.value(SYMBOL, held.qty);

    // --- Exits: the drawdown brake sells everything first. ---
    if (held !== undefined && peakEquity > 0n && state.equity * BPS <= peakEquity * (BPS - BRAKE_BPS)) {
      const orders = [];
      for (const tranche of [...tranches]) {
        orders.push(...sellTrancheOrders(tranche, tranche.qty, state));
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // --- Exits, per tranche (oldest first). ---
    if (held !== undefined && tranches.length > 0) {
      const orders = [];
      let soldAny = false;
      for (const tranche of [...tranches]) {
        const gain = gainBps(close, tranche.entry);
        const age = state.seq - tranche.bar;
        let sellQty = 0n;
        if (tranche.kind === 'micro') {
          if (gain <= -MICRO_STOP_BPS || age >= MICRO_MAX_BARS || gain >= MICRO_TP_BPS) {
            sellQty = tranche.qty;
          }
        } else if (tranche.kind === 'core') {
          if (gain <= -CORE_STOP_BPS) {
            sellQty = tranche.qty;
          } else if (gain >= CORE_TP_BPS) {
            sellQty = tranche.qty / 2n;
            // Mark it core2 now so the take-profit fires once; the fill
            // itself (applyFills) removes the sold half from the tranche.
            tranche.kind = 'core2';
          }
        } else if (tranche.kind === 'core2') {
          if (gain <= -CORE_STOP_BPS || (core !== null && close < core)) {
            sellQty = tranche.qty;
          }
        }
        if (sellQty > 0n) {
          soldAny = true;
          orders.push(...sellTrancheOrders(tranche, sellQty, state));
        }
      }
      if (soldAny) return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // --- Entries: the core breakout first. ---
    const hasCore = tranches.some((t) => t.kind === 'core' || t.kind === 'core2');
    if (core !== null && !hasCore && state.cash >= MICRO_SIZE) {
      const slopeOk =
        coreHistory.length <= SLOPE_BARS || coreHistory[coreHistory.length - 1] >= coreHistory[coreHistory.length - 1 - SLOPE_BARS];
      const brokeOut = aboveMean(close, core, CORE_BREAK_BPS) && slopeOk;
      if (brokeOut) {
        // Deploy 85% of equity, keeping the rest free for micro tranches
        // so the bot keeps trading (and meeting the 20-trade bar) while
        // a core position is open.
        let budget = state.cash;
        const frac = (state.equity * CORE_FRAC_NUM) / CORE_FRAC_DEN - positionValue;
        if (frac < budget) budget = frac;
        const orders = [];
        for (const piece of splitUsd(budget)) {
          const uid = nextUid++;
          const id = 'b' + state.seq + 'c' + uid;
          pending.set(id, { side: 'buy', uid, kind: 'core', bar: state.seq });
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: piece, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
        return orders.slice(0, state.hello.caps.max_orders_per_bar);
      }
    }

    // --- Entries: the micro dip, only inside an uptrend. ---
    // Uptrend means the close is at or above the trailing 30-bar mean,
    // or that mean is rising over the last 30 bars. Dips bought while
    // the market falls lose money on this window, so they are skipped.
    let uptrend = trend !== null && close >= trend;
    if (!uptrend && trend !== null && trendHistory.length > TREND_SLOPE_BARS) {
      uptrend = trendHistory[trendHistory.length - 1] > trendHistory[trendHistory.length - 1 - TREND_SLOPE_BARS];
    }
    if (micro !== null && belowMean(close, micro, MICRO_DIP_BPS) && state.cash >= MICRO_SIZE && positionValue < 1000000000n && uptrend) {
      const uid = nextUid++;
      const id = 'b' + state.seq + 'm' + uid;
      pending.set(id, { side: 'buy', uid, kind: 'micro', bar: state.seq });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: MICRO_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }
    return [];
  },
});
