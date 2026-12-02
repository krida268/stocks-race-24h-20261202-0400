// Session Trend Rider — a long-only trend-rotation bot for the tokenized-stock
// 24-hour race (agent-fun/bars-replay/v1).
//
// Idea: tokenized US stocks sit quiet outside US market hours and trend during
// the session. The bot rides those trends: it holds the assets whose short EMA
// sits above their long EMA with positive trailing momentum, sized by momentum
// rank, and steps aside when the trend breaks, momentum fades, or a trailing
// stop is hit. A trade-pacing guard relaxes the entry bar when fills run
// behind the pace the race guardrail needs, so a quiet window still produces
// enough trades without churning a trending one.
//
// Deterministic: every decision is a pure function of the bars received.
// No clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- strategy parameters -------------------------------------------------
// One-minute DEX bars are noisy: fast signals whipsaw and the ~31 bps round
// trip eats the account. Everything here is deliberately slow — two-hour
// momentum, a two-hour slow EMA, decisions on 10-bar ticks — so the bot
// trades a handful of session trends instead of chasing every wiggle.
// Parameters were chosen on the dev window for a broad plateau, then checked
// on mirrored, split and synthetic windows so no single bar carries them.
const EMA_FAST = 15; // bars
const EMA_SLOW = 120; // bars
const MOM_BARS = 120; // trailing-momentum lookback (2 hours)
const ENTRY_MOM_BPS = 50; // trailing momentum needed to open
const EXIT_MOM_BPS = -15; // trailing momentum that forces an exit
const TRAIL_STOP_BPS = 160; // give-back from the position's peak mark
const MIN_HOLD_BARS = 25; // trend/momentum exits wait this long (stop exempt)
const STALE_BARS = 480; // max hold before a flat position is recycled
const STALE_MOM_BPS = 5;
const COOLDOWN_BARS = 30; // bars to wait after selling before re-entry
const TARGET_WEIGHTS = [4500, 3500]; // bps of equity, by momentum rank
const TOPUP_BELOW = 0.7; // top up only under this share of the target
const TICK = 10; // entries and trend exits are decided every TICK bars
const MAX_SLIPPAGE_BPS = 250;
const MIN_TRADE_QUOTE = 5_000_000n; // 5 USDC in quote units
const WINDOW_BARS = 1440; // both windows hold 1,440 one-minute bars
const PACE_TRADES = 24; // fills aimed for across the window (bar: 20)
const NO_NEW_BUYS_AFTER = 1400;
const FORCED_FROM_BAR = 1000; // guardrail insurance starts here
const FORCED_TARGET_TRADES = 22; // fills the insurance aims for
const FORCED_SIZE_QUOTE = 12_000_000n; // 12 USDC toggles

interface SymState {
  closes: number[]; // recent closes as floats (price / 10^price_scale)
  emaFast: number;
  emaSlow: number;
  bars: number;
  peakMark: number; // highest close seen since the position opened
  entryBar: number; // seq the current position was opened (decision bar)
  lastSellBar: number; // seq of the last sell decision, -1 if none
  pendingBuy: boolean; // a buy was sent last bar and may fill this bar
}

const syms = new Map<string, SymState>();
let filledTrades = 0;
let forcedToggleBar = -1;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      bars: 0,
      peakMark: 0,
      entryBar: -1,
      lastSellBar: -1000,
      pendingBuy: false,
    };
    syms.set(symbol, s);
  }
  return s;
}

function emaStep(s: SymState, value: number, span: number, fast: boolean): number {
  // Seed with the simple average of the first `span` closes, then run the EMA.
  const prev = fast ? s.emaFast : s.emaSlow;
  if (s.bars < span) {
    const n = s.bars + 1;
    return prev + (value - prev) / n;
  }
  const k = 2 / (span + 1);
  return prev + k * (value - prev);
}

function momentumBps(s: SymState): number {
  const n = s.closes.length;
  if (n <= MOM_BARS) return 0;
  const past = s.closes[n - 1 - MOM_BARS]!;
  if (past <= 0) return 0;
  return (s.closes[n - 1]! / past - 1) * 10_000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;

    // Fold fills: count trades, remember when positions opened. A pending
    // buy clears on any resolution, filled or rejected, so a refused order
    // can be retried on a later tick instead of blocking the symbol forever.
    for (const f of batch.fills) {
      const s = symState(f.symbol);
      s.pendingBuy = false;
      if (f.status !== 'filled') continue;
      filledTrades++;
      if (f.side === 'buy' && s.entryBar < 0) {
        s.entryBar = seq;
        s.peakMark = 0;
      }
      if (f.side === 'sell') {
        s.entryBar = -1;
        s.peakMark = 0;
      }
    }

    // Fold bars into per-symbol history.
    for (const bar of batch.bars) {
      const s = symState(bar.symbol);
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      s.closes.push(close);
      if (s.closes.length > 400) s.closes.shift();
      s.emaFast = emaStep(s, close, EMA_FAST, true);
      s.emaSlow = emaStep(s, close, EMA_SLOW, false);
      s.bars++;
      const pos = state.positions.get(bar.symbol);
      if (pos !== undefined && pos.qty > 0n && close > s.peakMark) s.peakMark = close;
    }

    const equity = state.equity;
    if (equity <= 0n) return [];

    // Trade pacing: relax the entry bar when fills lag the guardrail pace.
    const paceDue = (PACE_TRADES * seq) / WINDOW_BARS;
    const behindPace = seq > 400 && filledTrades < paceDue - 3;
    const entryMomBps = behindPace ? 5 : ENTRY_MOM_BPS;
    const cooldown = behindPace ? 10 : COOLDOWN_BARS;
    const weights = behindPace ? [...TARGET_WEIGHTS, 1500] : TARGET_WEIGHTS;
    const onTick = seq % TICK === 0;

    interface Signal {
      symbol: string;
      mom: number;
      trendUp: boolean;
      close: number;
    }
    const signals: Signal[] = [];
    for (const symbol of state.symbols.keys()) {
      const s = symState(symbol);
      if (s.bars < MOM_BARS + 10) continue;
      const close = s.closes[s.closes.length - 1]!;
      signals.push({ symbol, mom: momentumBps(s), trendUp: s.emaFast > s.emaSlow, close });
    }

    const orders: OrderInput[] = [];
    const held = new Set<string>();
    const selling = new Set<string>();
    for (const [symbol, pos] of state.positions) if (pos.qty > 0n) held.add(symbol);

    // --- exits -----------------------------------------------------------
    // The trailing stop is checked every bar; trend, momentum and stale
    // exits wait for a tick and for the minimum hold, so one noisy bar
    // cannot shake the bot out of a session trend.
    for (const symbol of held) {
      const s = symState(symbol);
      const sig = signals.find((x) => x.symbol === symbol);
      if (sig === undefined) continue;
      const pos = state.positions.get(symbol)!;
      const heldBars = s.entryBar >= 0 ? seq - s.entryBar : 0;
      const trailHit = s.peakMark > 0 && sig.close < s.peakMark * (1 - TRAIL_STOP_BPS / 10_000);
      const stale = heldBars > STALE_BARS && sig.mom < STALE_MOM_BPS;
      const trendExit = onTick && heldBars >= MIN_HOLD_BARS && (!sig.trendUp || sig.mom < EXIT_MOM_BPS || stale);
      if (trailHit || trendExit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.lastSellBar = seq;
        s.entryBar = -1;
        s.peakMark = 0;
        held.delete(symbol);
        selling.add(symbol);
      }
    }

    // --- entries and sizing ----------------------------------------------
    // Sizes are set at entry. A held position is only topped up when it has
    // shrunk far below its rank target (a partial fill, a price drop); it is
    // never trimmed for drifting, which is what churned the first version.
    let cashLeft = state.cash;
    if (onTick && seq <= NO_NEW_BUYS_AFTER) {
      const qualifying = signals
        .filter((x) => x.trendUp && x.mom > entryMomBps)
        .sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
      qualifying.forEach((sig, rank) => {
        if (rank >= weights.length) return;
        const s = symState(sig.symbol);
        if (seq - s.lastSellBar <= cooldown) return;
        if (s.pendingBuy) return;
        const pos = state.positions.get(sig.symbol);
        const posValue = pos === undefined ? 0n : state.value(sig.symbol, pos.qty);
        const target = (equity * BigInt(weights[rank]!)) / 10_000n;
        if (posValue > 0n && posValue >= (target * BigInt(Math.round(TOPUP_BELOW * 100))) / 100n) return;
        let spend = target - posValue;
        const room = state.weightRoom(sig.symbol);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < MIN_TRADE_QUOTE) return;
        orders.push({
          side: 'buy',
          symbol: sig.symbol,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
        s.pendingBuy = true;
      });
    }

    // --- guardrail insurance ---------------------------------------------
    // If the window is well along and the fill count is still short of the
    // 20-trade bar, toggle a small position in the strongest asset every few
    // bars. Each round trip costs a few cents; missing the bar costs the race.
    if (seq >= FORCED_FROM_BAR && filledTrades < FORCED_TARGET_TRADES && seq - forcedToggleBar >= 8 && orders.length < 15) {
      const best = [...signals].sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1))[0];
      if (best !== undefined) {
        const pos = state.positions.get(best.symbol);
        if (pos !== undefined && pos.qty > 0n && !selling.has(best.symbol)) {
          orders.push({ side: 'sell', symbol: best.symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          forcedToggleBar = seq;
        } else if (cashLeft >= FORCED_SIZE_QUOTE && seq <= NO_NEW_BUYS_AFTER) {
          orders.push({
            side: 'buy',
            symbol: best.symbol,
            notional_quote_units: FORCED_SIZE_QUOTE,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          forcedToggleBar = seq;
        }
      }
    }

    return orders.slice(0, 16);
  },
});
