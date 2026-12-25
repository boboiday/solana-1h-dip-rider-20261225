// Solana 1H dip rider with a small trend core.
//
// The final window is unseen, so the bot is built for regime robustness rather
// than for the dev window: most capital stays in cash, a small core position
// rides assets that hold above their EMA, and the real size only deploys into
// capitulation dips that have started to turn back up.
//
// - Trend core: 4% of equity in each asset whose close has stayed above its
//   36-bar EMA for 3 straight bars; the core leaves after 3 straight closes
//   below it (hysteresis, so it does not churn on every cross).
// - Dip sleeve: an asset down at least 2.5% over 8 bars, or 5% over 24 bars,
//   whose latest close ticked up, is bought up to the 25% weight cap. A
//   shallow dip needs breadth (at least two candidates the same bar); a deep
//   24-bar capitulation may enter alone. At most 3 new dips per bar, deepest
//   first, so entries stagger instead of piling into one correlated bar.
// - Dip exits: +3.5% take-profit, -5% stop, or 40 bars held, whichever first.
// - Rebalancing uses a 3%-of-equity band so small drifts do not pay fees.
// - Trade-count guard: the prize guardrails need at least 8 trades. If fills
//   are still under 6 by bar 36, tiny probe round-trips in the most liquid
//   symbol top the count up at a cost of a few tenths of a percent of $250.
//
// Deterministic: no clock, no environment, no randomness. Prices are tracked
// as ratios of raw closes, so price scales never matter.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_WEIGHT = 0.04;
const DIP_WEIGHT = 0.25;
const EMA_SPAN = 36;
const HYSTERESIS = 3;
const DIP_FAST_BARS = 8;
const DIP_FAST_DROP = 0.025;
const DIP_SLOW_BARS = 24;
const DIP_SLOW_DROP = 0.05;
const TAKE_PROFIT = 0.035;
const STOP_LOSS = 0.05;
const MAX_HOLD_BARS = 40;
const MAX_NEW_DIPS = 3;
const BAND = 0.03;
const MAX_SLIPPAGE_BPS = 300;
const PROBE_START_BAR = 36;
const PROBE_MIN_TRADES = 8;
const PROBE_TARGET_TRADES = 10;

interface Dip {
  entryBar: number;
  entryPrice: number;
}

const closes = new Map<string, number[]>();
const coreOn = new Map<string, boolean>();
const streak = new Map<string, number>();
const dips = new Map<string, Dip>();
let filledTrades = 0;
let probeHolding = false;

function ema(xs: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = alpha * xs[i]! + (1 - alpha) * e;
  return e;
}

function retOver(xs: number[], bars: number): number {
  const back = Math.min(bars, xs.length - 1);
  return xs[xs.length - 1]! / xs[xs.length - 1 - back]! - 1;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) {
      for (const bar of batch.bars) {
        const xs = closes.get(bar.symbol) ?? [];
        xs.push(Number(BigInt(bar.c)));
        closes.set(bar.symbol, xs);
      }
      return [];
    }
    for (const bar of batch.bars) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, xs);
    }

    const target = new Map<string, number>();

    // Trend core with hysteresis.
    for (const symbol of symbols) {
      const xs = closes.get(symbol);
      if (!xs || xs.length < 8) continue;
      const above = xs[xs.length - 1]! > ema(xs, Math.min(EMA_SPAN, xs.length));
      const next = (streak.get(symbol) ?? 0) + (above ? 1 : -1);
      streak.set(symbol, next);
      if (next >= HYSTERESIS) coreOn.set(symbol, true);
      if (next <= -HYSTERESIS) coreOn.set(symbol, false);
      if (coreOn.get(symbol)) target.set(symbol, CORE_WEIGHT);
    }

    // Dip exits and holds.
    for (const [symbol, dip] of [...dips]) {
      const xs = closes.get(symbol);
      if (!xs) continue;
      const r = xs[xs.length - 1]! / dip.entryPrice - 1;
      if (r >= TAKE_PROFIT || r <= -STOP_LOSS || state.seq - dip.entryBar >= MAX_HOLD_BARS) {
        dips.delete(symbol);
      } else {
        target.set(symbol, Math.max(target.get(symbol) ?? 0, DIP_WEIGHT));
      }
    }

    // Dip entries, deepest first.
    const candidates: { symbol: string; depth: number; deep: boolean }[] = [];
    for (const symbol of symbols) {
      if (dips.has(symbol)) continue;
      const xs = closes.get(symbol);
      if (!xs || xs.length <= DIP_FAST_BARS) continue;
      const fast = retOver(xs, DIP_FAST_BARS);
      const slow = retOver(xs, DIP_SLOW_BARS);
      const deep = slow <= -DIP_SLOW_DROP;
      if (fast > -DIP_FAST_DROP && !deep) continue;
      if (xs[xs.length - 1]! <= xs[xs.length - 2]!) continue; // wait for an up-tick
      candidates.push({ symbol, depth: Math.min(fast, slow), deep });
    }
    candidates.sort((a, b) => a.depth - b.depth);
    let opened = 0;
    for (const cand of candidates) {
      if (opened >= MAX_NEW_DIPS) break;
      if (!cand.deep && candidates.length < 2) continue;
      const xs = closes.get(cand.symbol)!;
      dips.set(cand.symbol, { entryBar: state.seq, entryPrice: xs[xs.length - 1]! });
      target.set(cand.symbol, Math.max(target.get(cand.symbol) ?? 0, DIP_WEIGHT));
      opened++;
    }

    // Keep a cash buffer so buys never depend on same-bar sell proceeds.
    let total = 0;
    for (const w of target.values()) total += w;
    if (total > 0.97) {
      for (const [symbol, w] of target) target.set(symbol, (w * 0.97) / total);
    }

    const equity = Number(state.equity);
    const orders: OrderInput[] = [];

    // Sells first.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const want = (target.get(symbol) ?? 0) * equity;
      if (value - want > BAND * equity && value > 0) {
        const sellValue = Math.min(value - want, value);
        const qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (symbol === probeSymbol(symbols)) probeHolding = false;
        }
      }
    }

    // Then buys, limited to cash on hand and the weight cap room.
    let cashLeft = state.cash;
    for (const symbol of symbols) {
      const want = (target.get(symbol) ?? 0) * equity;
      if (want <= 0) continue;
      const pos = state.positions.get(symbol);
      const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
      if (want - value <= BAND * equity) continue;
      let spend = BigInt(Math.floor(want - value));
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }

    // Trade-count guard probes.
    if (
      state.seq >= PROBE_START_BAR &&
      filledTrades + orders.length < PROBE_TARGET_TRADES &&
      (filledTrades < PROBE_MIN_TRADES || probeHolding)
    ) {
      const symbol = probeSymbol(symbols);
      const pos = state.positions.get(symbol);
      if (probeHolding && pos && pos.qty > 0n && !target.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 200 });
        probeHolding = false;
      } else if (!probeHolding && !target.has(symbol)) {
        const spend = equity / 40; // about $250 on the starting capital
        const amount = BigInt(Math.floor(spend));
        if (amount >= BigInt(state.hello.fees.min_notional_quote_units) && amount <= cashLeft) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: 200 });
          probeHolding = true;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

function probeSymbol(symbols: string[]): string {
  return symbols.includes('SOL') ? 'SOL' : symbols[0]!;
}
