// free-solana-bars-sprint — a buy-the-dip rotation for the bars-replay/v1 harness.
//
// What the dev window taught (136 hourly bars, rolling 72-bar windows, next-open fills,
// 15bps/side): plain cross-sectional momentum rotation churned and lost to the house
// buy-and-hold in most windows — these seven Solana names mean-revert at the hourly
// scale more than they trend. Buying the trailing-24h laggards instead beat buy-and-hold
// in roughly three quarters of rolling windows, in both up and down windows, and the
// neighbourhood (lookback 18-36h, rebalance 8-18h, 3 names) was stable rather than a
// single spike. So this bot:
//
//   - hello/batch flow: on the first tradable batch it buys an equal slice of every
//     priced symbol, so it never sits out the opening move (the house baseline does
//     the same, and matching its start keeps the race about rotation, not timing).
//   - Every 12 bars it re-ranks the universe by trailing 24-bar return and targets
//     the 3 weakest names at the 25% weight cap each (75% invested, 25% cash buffer
//     that also funds the next rotation without forced selling).
//   - Broad-trend gate: if the median symbol is down more than 1% over the trailing
//     12 bars, target weights halve — clear broad downtrends are where dip-buying
//     bleeds, and the dev drawdown roughly halved with the gate on.
//   - Uptrend expansion: if the median symbol is up more than 2% over 12 bars, the
//     target widens to the 4 weakest names at the cap (100% invested), so a strong
//     rally is not met with a 25% cash drag; the laggards are the catch-up candidates.
//   - Orders: sells go first and the matching buys are staged to the next batch,
//     because a sell's proceeds only land at the next open and cannot fund a buy in
//     the same reply. A small no-trade band (0.2% of equity) skips dust adjustments.
//     max_slippage_bps is wide open: pool depths are deep enough that impact is a
//     few bps at this size, and a rejected order costs a full 12-bar cycle.
//
// Warm-up batches (hello.warmup_bars, if present) only build close history; no orders
// are sent while state.warmingUp. Everything is a pure function of the bars seen:
// no clock, no randomness, no network, no environment.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 24; // trailing return window for the dip ranking
const GATE_BARS = 12; // trailing window for the broad-trend median
const REBALANCE_EVERY = 12; // bars between rotations
const DIP_NAMES = 3; // laggards held in normal conditions
const DIP_NAMES_UPTREND = 4; // laggards held when the broad trend is strongly up
const GATE_DOWN_BPS = -100; // median 12-bar return below this halves target weights
const GATE_UP_BPS = 200; // median 12-bar return above this widens to 4 names
const BAND_BPS = 20n; // no-trade band: skip adjustments under 0.2% of equity
const MAX_SLIPPAGE_BPS = 10_000;

/** Close price (float, USDC) of every symbol per batch seq; null before its first bar. */
const closes = new Map<string, (number | null)[]>();
/** Target weights (bps of equity) whose buys are staged for this batch, after sells. */
let stagedBuys: Map<string, number> | null = null;
let started = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const series = closes.get(symbol) ?? [];
    series.push(raw === null ? null : Number(raw) / 10 ** price_scale);
    closes.set(symbol, series);
  }
}

/** Trailing return over `bars` batches ending at `seq`, in bps; null without both ends. */
function trailingBps(symbol: string, seq: number, bars: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined) return null;
  const now = series[seq];
  const then = series[Math.max(0, seq - bars)];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return (now / then - 1) * 10_000;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Target weight per symbol in bps of equity for a rotation decided on batch `seq`. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const ranked: { symbol: string; dipBps: number }[] = [];
  const gateReturns: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const dip = trailingBps(symbol, seq, LOOKBACK_BARS);
    if (dip !== null && state.close(symbol) !== null) ranked.push({ symbol, dipBps: dip });
    const gate = trailingBps(symbol, seq, GATE_BARS);
    if (gate !== null) gateReturns.push(gate);
  }
  // Weakest trailing return first; symbol name breaks ties so the choice is stable.
  ranked.sort((a, b) => a.dipBps - b.dipBps || (a.symbol < b.symbol ? -1 : 1));
  const broad = gateReturns.length > 0 ? median(gateReturns) : 0;
  const names = broad > GATE_UP_BPS ? DIP_NAMES_UPTREND : DIP_NAMES;
  const capBps = state.hello.caps.max_weight_bps;
  let eachBps = Math.min(capBps, Math.floor(10_000 / names));
  if (broad < GATE_DOWN_BPS) eachBps = Math.floor(eachBps / 2);
  const weights = new Map<string, number>();
  for (const { symbol } of ranked.slice(0, names)) weights.set(symbol, eachBps);
  return weights;
}

/** Current position value per symbol in quote units, at the latest bar close. */
function positionValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  return held === undefined ? 0n : state.value(symbol, held.qty);
}

function bandQuote(state: BarsState): bigint {
  return (state.equity * BAND_BPS) / BPS;
}

/** Sell orders trimming every position that sits above its target weight by over the band. */
function trimOrders(state: BarsState, weights: Map<string, number>): OrderInput[] {
  const band = bandQuote(state);
  const orders: OrderInput[] = [];
  for (const [symbol, held] of state.positions) {
    const current = positionValue(state, symbol);
    const target = (state.equity * BigInt(weights.get(symbol) ?? 0)) / BPS;
    if (current - target <= band || current === 0n) continue;
    // Sell the excess fraction of the position; a zero target sells the whole thing.
    const qty = target === 0n ? held.qty : (held.qty * (current - target)) / current;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders topping target positions up toward their weights, within cash and caps. */
function topUpOrders(state: BarsState, weights: Map<string, number>): OrderInput[] {
  const band = bandQuote(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const [symbol, weightBps] of weights) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * BigInt(weightBps)) / BPS;
    let deficit = target - positionValue(state, symbol);
    if (deficit <= band) continue;
    const room = state.weightRoom(symbol);
    if (deficit > room) deficit = room;
    if (deficit > cashLeft) deficit = cashLeft;
    if (deficit < minNotional || deficit <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: deficit, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= deficit;
  }
  return orders;
}

/** Opening orders: an equal slice of every priced symbol, like the house baseline. */
function openingOrders(state: BarsState): OrderInput[] {
  const { caps, fees } = state.hello;
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
  if (n === 0) return [];
  const even = state.cash / BigInt(n);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(fees.min_notional_quote_units) || slice <= 0n) return [];
  return priced
    .slice(0, n)
    .map((symbol): OrderInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const tradeBar = batch.seq - state.warmupBars;
    if (!started) {
      const orders = openingOrders(state);
      if (orders.length > 0) started = true;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    if (stagedBuys !== null) {
      const weights = stagedBuys;
      stagedBuys = null;
      return topUpOrders(state, weights).slice(0, state.hello.caps.max_orders_per_bar);
    }
    if (tradeBar <= 0 || tradeBar % REBALANCE_EVERY !== 0) return [];
    const weights = targetWeights(state, batch.seq);
    if (weights.size === 0) return [];
    const sells = trimOrders(state, weights);
    if (sells.length > 0) {
      stagedBuys = weights; // buys wait one batch for the sell proceeds to land
      return sells;
    }
    return topUpOrders(state, weights);
  },
});
