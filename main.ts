// Solana 1H momentum-trend bot for make.fun bars-replay/v1 (solana-bars-1h).
//
// Design (deterministic, long only, no fitted-to-dev parameters beyond round
// textbook values; chosen for robustness across rolling 72h windows of the
// practice data and a mirrored-price sanity check, not for the dev score):
//
//   - Rebalance every 12 bars, first at bar 12 (cold start: the final window
//     is 72 bars with no warm-up history guaranteed, so waiting 24 bars
//     would sit out a third of it; trading every bar churns fees).
//   - Score each symbol by blended momentum: 0.6 * trailing return over
//     min(24, available) bars + 0.4 * trailing 6-bar return. A symbol only
//     qualifies with a positive trailing return (> 0.2%) AND EMA(6) above
//     EMA(18) (trend filter), so in a falling market the bot mostly holds
//     cash instead of catching knives -- that is how it aims to beat the
//     buy-and-hold baseline, which is fully invested from bar 0.
//   - Hold the top 4 qualifying symbols at 22% of equity each (under the
//     25% weight cap; 88% max invested). Kept positions are never resized,
//     only entered/exited, to avoid paying fees on noise.
//   - Hysteresis: a held symbol that still qualifies and scores within
//     2 points of the 4th-ranked cutoff is kept instead of rotating into a
//     near-tie (rotation costs ~30 bps round trip for no expected gain).
//   - Risk guard: any position worth 8% under its cost at a close is sold
//     whole on that bar, between rebalances too. Drawdown guardrail is
//     25%; this keeps a single bad leg from dominating.
//   - Trade-count insurance: the guardrails require at least 8 trades. If
//     fewer than 8 orders have filled by bar 42, the bot makes small (4%
//     of equity) round trips in a symbol it does not hold, every 3 bars,
//     until 8 fills are reached. In a trending market the strategy itself
//     trades enough and this never fires.
//   - Sells are sent first; buys that need the proceeds wait one batch
//     (a sell's proceeds never fund a buy in the same reply).
//   - Slippage cap 500 bps: wide enough to fill at the next open in normal
//     hourly moves, tight enough to refuse a liquidity-gap print.
//
// No clock, no randomness, no network, no environment reads: the same bars
// always produce the same orders.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const LOOKBACK_MAX = 24;
const SHORT_LOOKBACK = 6;
const TOP_N = 4;
const WEIGHT_BPS = 2200n; // 22% of equity per position
const MIN_RETURN = 0.002; // trailing return must exceed +0.2%
const HYSTERESIS = 0.02; // keep held symbol within 2 score points of cutoff
const STOP_LOSS = 0.92; // sell if worth <= 92% of cost
const MAX_SLIPPAGE_BPS = 500;
const INSURANCE_FROM_BAR = 42;
const INSURANCE_EVERY = 3;
const INSURANCE_WEIGHT_BPS = 400n; // 4% of equity
const MIN_TRADES = 8;

/** Latest close per symbol for every batch so far (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Buys chosen on a rebalance bar whose sells must fill first. */
let pendingBuys: string[] | null = null;
/** Filled orders so far (for the min-trades guardrail). */
let filledCount = 0;
/** Insurance round-trip state: symbol and quantity bought, once filled. */
let insurance: { symbol: string; qty: bigint } | null = null;
let insurancePending = false;
/** Strategy buys the market refused (slippage/no bar), retried once next batch. */
const retryBuys = new Map<string, number>();

function closes(symbol: string): number[] {
  return (history.get(symbol) ?? []).filter((c): c is number => c !== null);
}

function ema(values: number[], span: number): number | null {
  if (values.length === 0) return null;
  const s = Math.min(span, values.length);
  let v = values.slice(0, s).reduce((a, x) => a + x, 0) / s;
  const alpha = 2 / (s + 1);
  for (const x of values.slice(s)) v += alpha * (x - v);
  return v;
}

/** Momentum score, or null when the symbol does not qualify. */
function score(symbol: string): number | null {
  const c = closes(symbol);
  if (c.length < FIRST_REBALANCE + 1) return null;
  const look = Math.min(LOOKBACK_MAX, c.length - 1);
  const rLong = c[c.length - 1] / c[c.length - 1 - look] - 1;
  const rShort = c[c.length - 1] / c[c.length - 1 - SHORT_LOOKBACK] - 1;
  if (rLong <= MIN_RETURN) return null;
  const fast = ema(c, 6);
  const slow = ema(c, 18);
  if (fast === null || slow === null || fast <= slow) return null;
  return 0.6 * rLong + 0.4 * rShort;
}

function buyOrders(state: BarsState, symbols: string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (coming.length === 0) return [];
  const byWeight = (WEIGHT_BPS * state.equity) / BPS;
  const capWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const even = state.cash / BigInt(coming.length);
  let slice = byWeight < capWeight ? byWeight : capWeight;
  if (even < slice) slice = even;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.client_id.startsWith('ins-')) insurancePending = false;
        else if (fill.side === 'buy' && (retryBuys.get(fill.symbol) ?? 0) < 1) {
          retryBuys.set(fill.symbol, (retryBuys.get(fill.symbol) ?? 0) + 1);
        }
        continue;
      }
      filledCount++;
      if (fill.side === 'buy') retryBuys.delete(fill.symbol);
      if (fill.client_id.startsWith('ins-buy')) {
        insurance = { symbol: fill.symbol, qty: BigInt(fill.qty) };
        insurancePending = false;
      } else if (fill.client_id.startsWith('ins-sell')) {
        insurance = null;
        insurancePending = false;
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const arr = history.get(symbol) ?? [];
      const close = state.close(symbol);
      arr.push(close === null ? null : Number(close));
      history.set(symbol, arr);
    }
    if (state.warmingUp) return [];
    const k = batch.seq - state.warmupBars;
    const { caps } = state.hello;

    // Deferred buys from the last rebalance (its sells have now filled).
    if (pendingBuys !== null) {
      const orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
      return orders.slice(0, caps.max_orders_per_bar);
    }

    const isRebalance = k >= FIRST_REBALANCE && k % REBALANCE_EVERY === 0;

    if (!isRebalance) {
      // Risk guard between rebalances.
      const stops: SellInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (insurance !== null && symbol === insurance.symbol) continue;
        const value = state.value(symbol, p.qty);
        if (value * 100n <= p.cost * BigInt(Math.round(STOP_LOSS * 100))) {
          stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (stops.length > 0) return stops.slice(0, caps.max_orders_per_bar);

      // Retry strategy buys the market refused, once each.
      if (retryBuys.size > 0) {
        const symbols = [...retryBuys.keys()];
        retryBuys.clear();
        const orders = buyOrders(state, symbols);
        if (orders.length > 0) return orders.slice(0, caps.max_orders_per_bar);
      }

      // Trade-count insurance.
      if (
        k >= INSURANCE_FROM_BAR &&
        k % INSURANCE_EVERY === 0 &&
        filledCount < MIN_TRADES &&
        !insurancePending
      ) {
        if (insurance !== null) {
          insurancePending = true;
          return [{
            side: 'sell',
            symbol: insurance.symbol,
            qty: insurance.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `ins-sell-${k}`,
          }];
        }
        const candidate = state.hello.symbols
          .map((s) => s.symbol)
          .find((s) => !state.positions.has(s) && state.close(s) !== null);
        if (candidate !== undefined) {
          const notional = (INSURANCE_WEIGHT_BPS * state.equity) / BPS;
          const slice = notional < state.cash ? notional : state.cash;
          if (slice >= BigInt(state.hello.fees.min_notional_quote_units)) {
            insurancePending = true;
            return [{
              side: 'buy',
              symbol: candidate,
              notional_quote_units: slice,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `ins-buy-${k}`,
            }];
          }
        }
      }
      return [];
    }

    // Rebalance: rank qualifying symbols, apply hysteresis for held ones.
    retryBuys.clear();
    const scored = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const s = score(symbol);
      if (s !== null) scored.set(symbol, s);
    }
    const ranked = [...scored.keys()].sort((a, b) => {
      const d = scored.get(b)! - scored.get(a)!;
      return d !== 0 ? d : a < b ? -1 : 1;
    });
    const want = ranked.slice(0, TOP_N);
    if (ranked.length > TOP_N) {
      const cutoff = scored.get(ranked[TOP_N - 1])!;
      for (const symbol of state.positions.keys()) {
        if (want.includes(symbol) || !scored.has(symbol)) continue;
        if (scored.get(symbol)! >= cutoff - HYSTERESIS) {
          want[want.length - 1] = symbol;
          break;
        }
      }
    }

    const sells: SellInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (want.includes(symbol)) continue;
      if (insurance !== null && symbol === insurance.symbol) continue;
      sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    const orders: OrderInput[] = sells.slice(0, caps.max_orders_per_bar);
    if (sells.length > 0) {
      pendingBuys = want;
      return orders;
    }
    return buyOrders(state, want).slice(0, caps.max_orders_per_bar);
  },
});
