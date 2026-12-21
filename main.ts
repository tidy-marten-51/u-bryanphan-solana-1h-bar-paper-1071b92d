// Solana 1H Bar Paper Sprint bot.
//
// The final window is 72 hourly bars of seven Solana-ecosystem assets that do
// not exist yet when entries close, so this bot is built for robustness rather
// than fitted to the dev window:
//
//   - Score: multi-horizon momentum. Each symbol's per-hour log drift over
//     6/12/24/48 bars (weights 0.20/0.30/0.35/0.15, renormalised over the
//     horizons available so far), minus a volatility penalty. Longer
//     horizons dominate: on the dev window a short-horizon version churned
//     51 trades and whipsawed, while 12-24 bar drift rotated far less.
//   - Selection: hold the top 3 symbols by score, each sized to 24.5% of
//     equity (just under the 25% weight cap). Concentration in the relative
//     winners is what can beat the equal-weight buy-and-hold baseline in an
//     uptrend; holding fewer than half the universe keeps rotation possible.
//   - Breadth throttle: with at least 4 of 7 symbols positive over 12 bars
//     hold the top 3; with 2-3 positive hold the top 2; with at most 1
//     positive hold only the single most defensive name (about three
//     quarters of the capital in cash). In a broad selloff the cash sleeve
//     is what beats buy-and-hold, while a relative-strength holding still
//     participates if the dip reverses. The bot never goes fully to cash:
//     that keeps it trading (the guardrail needs at least 8 trades) and
//     avoids missing a V-shaped recovery entirely.
//   - Cadence: first entry after 7 closes (enough for the 6-bar horizon;
//     waiting for 24 bars would waste a third of the final window), then a
//     rebalance every 12 bars, balancing reaction speed against the 15 bps
//     round-trip cost (10 fee + 5 slippage).
//   - Hysteresis: a held symbol is kept unless a challenger beats its score
//     by more than 0.1%/hour of drift, so borderline rank flips do not
//     churn fees.
//   - Crash cut: between rebalances, a held symbol whose 6-bar return drops
//     below -8% with a negative score is sold immediately instead of waiting
//     for the next rebalance; the freed slot is refilled at that rebalance.
//   - Sell proceeds land at the next open, so buys chosen on a rebalance bar
//     that also sold are sent on the following bar with the cash in hand.
//   - Trade-count pace: if fewer than 8 orders have been sent by bar 40, the
//     next rebalance forces one rotation so the minimum-trades guardrail is
//     met even in a perfectly quiet market.
//
// Everything is deterministic: scores come only from closes seen so far, ties
// break by universe order, and no randomness or wall clock is consulted.

import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const HORIZONS: readonly { bars: number; weight: number }[] = [
  { bars: 6, weight: 0.2 },
  { bars: 12, weight: 0.3 },
  { bars: 24, weight: 0.35 },
  { bars: 48, weight: 0.15 },
];
const FIRST_ENTRY_BARS = 7;
const REBALANCE_EVERY = 12;
const TOP_N = 3;
const DEFENSIVE_N = 2;
const TARGET_WEIGHT_BPS = 2450n;
const HYSTERESIS = 0.001;
const CRASH_RETURN_6 = -0.08;
const VOL_PENALTY = 0.3;
const MAX_SLIPPAGE_BPS = 500;
const PACE_BAR = 40;
const MIN_ORDERS = 8;

/** Latest close per symbol for every batch so far (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Symbols to buy on the next batch, chosen on a rebalance bar that sold. */
let pendingBuys: string[] | null = null;
/** Next scheduled rebalance seq; set once the warm-up length is known. */
let nextRebalance = FIRST_ENTRY_BARS;
/** Orders sent so far, for the minimum-trades pace check. */
let ordersSent = 0;

/** Log return of `symbol` over the last `bars` closes ending at `seq`, or null. */
function logReturn(symbol: string, seq: number, bars: number): number | null {
  const closes = history.get(symbol);
  if (!closes || seq - bars < 0) return null;
  const now = closes[seq];
  const then = closes[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Hourly return volatility over the last up-to-24 bars, 0 when unknown. */
function volatility(symbol: string, seq: number): number {
  const closes = history.get(symbol);
  if (!closes) return 0;
  const rets: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
      rets.push(Math.log(b / a));
    }
  }
  if (rets.length < 4) return 0;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** Multi-horizon momentum score (per-hour drift, vol-penalised), or null. */
function score(symbol: string, seq: number): number | null {
  let weighted = 0;
  let totalWeight = 0;
  for (const { bars, weight } of HORIZONS) {
    const r = logReturn(symbol, seq, bars);
    if (r === null) continue;
    weighted += weight * (r / bars);
    totalWeight += weight;
  }
  if (totalWeight === 0) return null;
  return weighted / totalWeight - VOL_PENALTY * volatility(symbol, seq);
}

/** Fraction of symbols with a positive return over the longest horizon <= 12 available. */
function breadth(state: BarsState, seq: number): number {
  let up = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, seq, 12) ?? logReturn(symbol, seq, 6) ?? logReturn(symbol, seq, 3);
    if (r === null) continue;
    counted++;
    if (r > 0) up++;
  }
  return counted === 0 ? 0.5 : up / counted;
}

/**
 * The target holdings at `seq`: top symbols by score, count set by breadth,
 * with hysteresis keeping held names against marginal challengers.
 */
function targetHoldings(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const value = score(symbol, seq);
    if (value !== null) scored.push({ symbol, value });
  }
  // Stable sort: score ties keep universe order, so runs agree byte for byte.
  scored.sort((a, b) => b.value - a.value);
  const b = breadth(state, seq);
  const want = b >= 4 / 7 ? TOP_N : b >= 2 / 7 ? DEFENSIVE_N : 1;
  const picked = scored.slice(0, want).map((x) => x.symbol);
  if (picked.length === 0) return picked;
  const cutoff = scored[Math.min(want, scored.length) - 1]!.value;
  const bySymbol = new Map(scored.map((x) => [x.symbol, x.value]));
  for (const held of state.positions.keys()) {
    if (picked.includes(held)) continue;
    const heldScore = bySymbol.get(held);
    if (heldScore === undefined) continue;
    if (heldScore >= cutoff - HYSTERESIS) {
      // Swap out the weakest non-held pick for the held name.
      for (let i = picked.length - 1; i >= 0; i--) {
        if (!state.positions.has(picked[i]!)) {
          picked[i] = held;
          break;
        }
      }
    }
  }
  return picked;
}

/** Buy orders topping each wanted symbol up toward the target weight. */
function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  const target = (state.equity * TARGET_WEIGHT_BPS) / 10_000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    // Only top up a position that is meaningfully below target; small
    // rebalances would pay fees to move noise.
    if (heldValue >= (target * 4n) / 5n) continue;
    let amount = target - heldValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= amount;
  }
  return orders;
}

/** Sell orders closing every held symbol outside `keep`. */
function sellsOutside(state: BarsState, keep: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (keep.includes(symbol)) continue;
    orders.push({
      side: 'sell',
      symbol,
      qty: position.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onHello(state) {
    nextRebalance = state.warmupBars + FIRST_ENTRY_BARS;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    // Buys deferred from a rebalance that sold: proceeds are in cash now.
    if (pendingBuys !== null) {
      const orders = buys(state, pendingBuys);
      pendingBuys = null;
      ordersSent += orders.length;
      return orders;
    }

    if (batch.seq < nextRebalance) {
      // Between rebalances only the crash cut may trade.
      const crashed: string[] = [];
      for (const symbol of state.positions.keys()) {
        const r6 = logReturn(symbol, batch.seq, 6);
        const value = score(symbol, batch.seq);
        if (r6 !== null && r6 < CRASH_RETURN_6 && value !== null && value < 0) {
          crashed.push(symbol);
        }
      }
      if (crashed.length === 0) return [];
      const keep = [...state.positions.keys()].filter((s) => !crashed.includes(s));
      const orders = sellsOutside(state, keep);
      ordersSent += orders.length;
      return orders;
    }

    nextRebalance = batch.seq + REBALANCE_EVERY;
    let want = targetHoldings(state, batch.seq);
    if (want.length === 0) return [];

    // Pace guard: force one rotation if trading has been too quiet to reach
    // the 8-trade guardrail, swapping the weakest holding for the best
    // symbol not currently targeted.
    if (batch.seq >= PACE_BAR && ordersSent < MIN_ORDERS && state.positions.size > 0) {
      const challengers = state.hello.symbols
        .map(({ symbol }) => symbol)
        .filter((s) => !want.includes(s) && score(s, batch.seq) !== null)
        .sort((a, b) => (score(b, batch.seq) ?? 0) - (score(a, batch.seq) ?? 0));
      if (challengers.length > 0) {
        want = [...want.slice(0, -1), challengers[0]!];
      }
    }

    const sells = sellsOutside(state, want);
    if (sells.length > 0) {
      pendingBuys = want;
      ordersSent += sells.length;
      return sells;
    }
    const orders = buys(state, want);
    ordersSent += orders.length;
    return orders;
  },
});
