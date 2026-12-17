// Dip rotation for the hourly Solana bars replay (bars-replay/v1).
//
// Idea: on this universe the hourly cross-section mean-reverts more than it
// trends, so instead of chasing strength this bot holds the names that have
// fallen furthest over the last day and lets them catch up. It opens like
// the house baseline (an equal slice of everything priced) so the race is
// decided by the rotation, then rebalances on a fixed 12-bar cadence.
//
// Rotation rules, decided from the bars seen so far only:
//   * rank every symbol by its trailing 24-bar return, weakest first;
//   * hold the three weakest at the per-name weight cap (75% invested);
//   * if the median symbol fell more than 1% over 12 bars, halve every
//     target — broad slides are where dip-buying keeps bleeding;
//   * if the median rose more than 2% over 12 bars, hold four names at the
//     cap instead, so a strong rally meets no cash drag.
// Sells are sent in the decision batch and the buys one batch later, because
// sell proceeds only settle at the next open. Adjustments smaller than 0.2%
// of equity are skipped as dust. Slippage tolerance is wide: at this size
// pool impact is a few bps, while a rejected order loses a whole cycle.
//
// Deterministic and offline: no clock, randomness, network or environment.
// Warm-up batches only extend the price history; nothing trades during them.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_LOOKBACK = 24;
const TREND_LOOKBACK = 12;
const REBALANCE_BARS = 12;
const NAMES_NORMAL = 3;
const NAMES_RALLY = 4;
const SLIDE_BPS = -100;
const RALLY_BPS = 200;
const DUST_BPS = 20n;
const SLIPPAGE_BPS = 10_000;

// Close history per symbol, one slot per batch, null until first priced.
const history = new Map<string, (number | null)[]>();
let pendingTargets: Map<string, number> | null = null;
let opened = false;

function noteCloses(state: BarsState): void {
  for (const meta of state.hello.symbols) {
    const raw = state.close(meta.symbol);
    const row = history.get(meta.symbol) ?? [];
    row.push(raw === null ? null : Number(raw) / 10 ** meta.price_scale);
    history.set(meta.symbol, row);
  }
}

function returnBps(symbol: string, seq: number, span: number): number | null {
  const row = history.get(symbol);
  if (!row) return null;
  const end = row[seq];
  const start = row[Math.max(0, seq - span)];
  if (end == null || start == null || start <= 0) return null;
  return (end / start - 1) * 10_000;
}

function middle(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

// Desired weight (bps of equity) per symbol for a rotation at this batch.
function desiredWeights(state: BarsState, seq: number): Map<string, number> {
  const dips: { symbol: string; ret: number }[] = [];
  const trends: number[] = [];
  for (const meta of state.hello.symbols) {
    const dip = returnBps(meta.symbol, seq, DIP_LOOKBACK);
    if (dip !== null && state.close(meta.symbol) !== null) {
      dips.push({ symbol: meta.symbol, ret: dip });
    }
    const trend = returnBps(meta.symbol, seq, TREND_LOOKBACK);
    if (trend !== null) trends.push(trend);
  }
  // Weakest first; the symbol name breaks exact ties so reruns agree byte for byte.
  dips.sort((a, b) => a.ret - b.ret || a.symbol.localeCompare(b.symbol));
  if (dips.length === 0) return new Map();
  const broadTrend = trends.length ? middle(trends) : 0;
  const count = broadTrend > RALLY_BPS ? NAMES_RALLY : NAMES_NORMAL;
  let each = Math.min(state.hello.caps.max_weight_bps, Math.floor(10_000 / count));
  if (broadTrend < SLIDE_BPS) each = Math.floor(each / 2);
  const weights = new Map<string, number>();
  for (const pick of dips.slice(0, count)) weights.set(pick.symbol, each);
  return weights;
}

function heldValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

function dustLimit(state: BarsState): bigint {
  return (state.equity * DUST_BPS) / BPS;
}

// Trim every holding that sits above its desired weight by more than dust.
function sellOrders(state: BarsState, weights: Map<string, number>): OrderInput[] {
  const dust = dustLimit(state);
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const current = heldValue(state, symbol);
    const target = (state.equity * BigInt(weights.get(symbol) ?? 0)) / BPS;
    if (current === 0n || current - target <= dust) continue;
    const qty = target === 0n ? pos.qty : (pos.qty * (current - target)) / current;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

// Top desired holdings up toward their weights, bounded by cash and caps.
function buyOrders(state: BarsState, weights: Map<string, number>): OrderInput[] {
  const dust = dustLimit(state);
  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const [symbol, weight] of weights) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * BigInt(weight)) / BPS;
    let gap = target - heldValue(state, symbol);
    if (gap <= dust) continue;
    const room = state.weightRoom(symbol);
    if (gap > room) gap = room;
    if (gap > cash) gap = cash;
    if (gap < minimum || gap <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: gap, max_slippage_bps: SLIPPAGE_BPS });
    cash -= gap;
  }
  return orders;
}

// First tradable batch: equal slices of every priced symbol, cap permitting.
function openingOrders(state: BarsState): OrderInput[] {
  const { caps, fees } = state.hello;
  const priced = state.hello.symbols
    .map((meta) => meta.symbol)
    .filter((symbol) => state.close(symbol) !== null);
  const count = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
  if (count === 0) return [];
  const evenShare = state.cash / BigInt(count);
  const capShare = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = evenShare < capShare ? evenShare : capShare;
  if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return priced.slice(0, count).map(
    (symbol): OrderInput => ({
      side: 'buy',
      symbol,
      notional_quote_units: slice,
      max_slippage_bps: SLIPPAGE_BPS,
    }),
  );
}

await runBars({
  onBatch(state, batch) {
    noteCloses(state);
    if (state.warmingUp) return [];
    const cap = state.hello.caps.max_orders_per_bar;
    if (!opened) {
      const orders = openingOrders(state);
      if (orders.length > 0) opened = true;
      return orders.slice(0, cap);
    }
    if (pendingTargets !== null) {
      const weights = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, weights).slice(0, cap);
    }
    const tradeBar = batch.seq - state.warmupBars;
    if (tradeBar <= 0 || tradeBar % REBALANCE_BARS !== 0) return [];
    const weights = desiredWeights(state, batch.seq);
    if (weights.size === 0) return [];
    const sells = sellOrders(state, weights);
    if (sells.length > 0) {
      pendingTargets = weights;
      return sells.slice(0, cap);
    }
    return buyOrders(state, weights).slice(0, cap);
  },
});
