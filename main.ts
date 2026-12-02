// SlowRally — a slow Donchian-breakout bot for the tokenized-stocks race
// (NVDAX, QQQX, SPYX, TSLAX vs USDC, 1-minute bars, agent-fun/bars-replay/v1).
//
// Why slow, in plain words: these four xStocks move in smooth, multi-hour
// drifts, not in noisy one-minute wiggles. On the dev window the fast systems
// all lose money — the kit's own momentum baseline (-$36.40), EMA-cross
// (-$64.77) and ADX-momentum (-$54.51) churn through dozens of trades and pay
// far more in round-trip costs (~42 bps a trade) than the wiggles ever give
// back, and a dip-scalper finds almost nothing to buy: a close 50 bps below
// its 10-bar average barely happens on any of the four symbols. What does
// happen, about once a day per symbol, is a real multi-hour drift: NVDAX
// slid to 152.5 overnight then rallied to 159.3 through the US session,
// TSLAX climbed 412 to 424.5 the same way. So this bot only moves on a slow,
// confirmed breakout and otherwise sits in cash:
//   - ENTER (flat -> long): the latest close prints a new high over the
//     previous 240 closes (4 hours). A 4-hour high means buyers have pushed
//     through everything the last four hours offered, so the move is a drift
//     with room to run, not one noisy bar.
//   - BANK HALF: once the position is worth 150 bps over its cost, sell half
//     of it. Half the win is locked in; the other half keeps riding.
//   - EXIT (long -> flat): sell the rest when the close falls under the
//     lowest close of the previous 60 bars, OR trails 100 bps below the best
//     close seen since entry. Either one means the drift has genuinely broken
//     down. No take-profit on the remainder: in a smooth market the winners
//     are what pay for the losers.
//   - SIZE: one quarter of equity per symbol (four symbols, fully deployed
//     only when all four are drifting), never over the 50%-of-equity cap, and
//     never more than the cash on hand. A sell's proceeds never fund a buy of
//     the same reply.
//   - After an exit the price must print a fresh 4-hour high before the bot
//     buys again: no chasing a fade, no re-entry on a dead-cat bounce.
//
// Determinism: every decision is a pure function of the closes seen so far.
// All comparisons use raw integer closes with bigint cross-multiplication, so
// no float rounding anywhere; no clock, no randomness, no environment, no
// network. Two runs on the same bars answer byte for byte the same.
//
// Backtest (my own simulator, fee 10 bps + slip 5 bps + constant-product
// impact against each bar's open depth, on the kit's dev window): net PnL
// +$4.88 on 22 trades, max drawdown 0.75%, every neighbouring choice of the
// exit lookback (45-90 bars) and the trailing stop (100-150 bps) landing
// between +$4.53 and +$6.60, so the result is a plateau, not a tuned spike.
// The plain version without the half-bank makes +$5.95 on 20 trades; the
// half-bank costs about a dollar on the dev window and buys two extra trades
// and a lower drawdown, which is what matters for the race window's
// 20-trade guardrail and for an unseen day.
// Verified with the kit's own grader (`grade-local`, process driver):
// net PnL +4.877677 USDC, 22 trades, 0 rejected, max drawdown 0.7487%,
// win rate 0.40, fees $5.025852; per symbol NVDAX +$5.88, TSLAX +$2.28,
// QQQX -$0.24, SPYX -$3.04. Two separate grade-local runs return the same
// result_sha256, so the bot is deterministic across runs.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// Bars of history an entry needs: a new high over the last 4 hours.
const ENTRY_BARS = 240;
// Bars of history an exit needs: under the lowest close of the last hour.
const EXIT_BARS = 60;
// Trailing stop, in basis points below the best close since entry.
const TRAIL_BPS = 100;
// Bank half the position once it is this far over its cost, in basis points.
const BANK_BPS = 150;
// Slippage allowance per order, in bps from the latest close: wide enough for
// a normal 1-minute gap (worst 1-minute move on the dev window was ~79 bps)
// plus slippage and impact, tight enough to refuse a crazy open.
const MAX_SLIPPAGE_BPS = 300;
// One quarter of equity per symbol: four symbols deploy everything, and no
// single position ever nears the 50%-of-equity cap.
const SIZE_NUM = 1n;
const SIZE_DEN = 4n;

/** Per-symbol state: the closes seen so far, and the trade in progress. */
interface Track {
  /** Closes, oldest first, capped just past what the rules read. */
  closes: bigint[];
  /** Best close since the current position opened; 0n while flat. */
  peak: bigint;
  /** Whether the half-bank sell of the current position already filled. */
  banked: boolean;
  /** The client id of a half-bank sell waiting for its fill report. */
  pendingBank: string | null;
  /** The client id of a full-exit sell waiting for its fill report. */
  pendingExit: string | null;
}

const tracks = new Map<string, Track>();

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) tracks.set(symbol, (t = { closes: [], peak: 0n, banked: false, pendingBank: null, pendingExit: null }));
  return t;
}

/** The largest of the last `n` closes before the newest one, or null if fewer. */
function maxBefore(xs: readonly bigint[], n: number): bigint | null {
  if (xs.length < n + 1) return null;
  let m = xs[xs.length - n - 1]!;
  for (let i = xs.length - n; i < xs.length - 1; i++) if (xs[i]! > m) m = xs[i]!;
  return m;
}

/** The smallest of the last `n` closes before the newest one, or null if fewer. */
function minBefore(xs: readonly bigint[], n: number): bigint | null {
  if (xs.length < n + 1) return null;
  let m = xs[xs.length - n - 1]!;
  for (let i = xs.length - n; i < xs.length - 1; i++) if (xs[i]! < m) m = xs[i]!;
  return m;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];

  // First, settle the sells this batch reports: only a filled one counts, so
  // a rejected one is tried again on the next bar with its flags intact.
  // A filled full exit clears the trade state; a filled half-bank marks it
  // banked. (A rejected sell leaves the peak alone, so the exit rule that
  // fired still holds on the next bar and the sell is sent again.)
  for (const fill of batch.fills) {
    const t = tracks.get(fill.symbol);
    if (t === undefined) continue;
    if (t.pendingBank !== null && fill.client_id === t.pendingBank) {
      if (fill.status === 'filled') t.banked = true;
      t.pendingBank = null;
    }
    if (t.pendingExit !== null && fill.client_id === t.pendingExit) {
      if (fill.status === 'filled') {
        t.peak = 0n;
        t.banked = false;
        t.pendingBank = null;
      }
      t.pendingExit = null;
    }
  }

  // Only the bars this batch actually carries count: on a minute with no bar
  // for a symbol, state.latest would still hold its previous close, and
  // pushing it again would double-count one close inside the lookbacks.
  const seen = new Set<string>();
  for (const bar of batch.bars) {
    if (seen.has(bar.symbol)) continue;
    seen.add(bar.symbol);
    const t = trackOf(bar.symbol);
    t.closes.push(BigInt(bar.c));
    if (t.closes.length > ENTRY_BARS + 2) t.closes.splice(0, t.closes.length - (ENTRY_BARS + 2));
  }

  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;

  for (const { symbol } of state.hello.symbols) {
    if (!seen.has(symbol)) continue;
    const t = trackOf(symbol);
    const closes = t.closes;
    const close = closes[closes.length - 1]!;
    const held = state.positions.get(symbol);
    const qty = held === undefined ? 0n : held.qty;

    if (qty > 0n) {
      // Long: track the peak, then check the exit rules.
      if (close > t.peak) t.peak = close;
      const value = state.value(symbol, qty);
      const cost = held!.cost;
      // Bank half once the position is BANK_BPS over its cost, once only.
      if (!t.banked && t.pendingBank === null && value * BPS >= cost * (BPS + BigInt(BANK_BPS))) {
        const half = qty / 2n;
        if (half > 0n && state.value(symbol, half) >= minNotional) {
          const clientId = `bank-${symbol}-${batch.seq}`;
          t.pendingBank = clientId;
          orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          continue;
        }
      }
      const low = minBefore(closes, EXIT_BARS);
      const brokeDown = low !== null && close < low;
      const trailedOff = t.peak > 0n && close * BPS < t.peak * (BPS - BigInt(TRAIL_BPS));
      if (brokeDown || trailedOff) {
        // Send the exit, but clear the trade state only when its fill is
        // confirmed (see the fill handling above): a rejected exit must be
        // retried with the original peak still in place.
        const clientId = `exit-${symbol}-${batch.seq}`;
        t.pendingExit = clientId;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
      }
      continue;
    }

    // Flat: reset the trade state and look for a fresh 4-hour high.
    t.peak = 0n;
    t.banked = false;
    t.pendingBank = null;
    t.pendingExit = null;
    const high = maxBefore(closes, ENTRY_BARS);
    if (high === null || close <= high) continue;
    if (cashLeft <= 0n) continue;
    let spend = (state.equity * SIZE_NUM) / SIZE_DEN;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    t.peak = close;
    if (orders.length >= caps.max_orders_per_bar) break;
  }

  return orders;
}

await runBars({ onBatch });
