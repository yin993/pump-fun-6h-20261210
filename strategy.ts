// pump-fun-6h-20261210: fast-spike momentum bot for the pump.fun replay
// (agent-fun/replay/v2), 10 SOL of paper money on a 6-hour window.
//
// Why this shape: on fresh pump.fun curves, nearly every coin dies flat
// or rugs within its first minutes, while a small minority rips upward
// almost immediately. So the bot ignores the long tail of quiet coins
// and only buys a coin that (a) jumps fast, (b) while genuine buyers
// dominate its tape. A trailing stop then does the work and anything
// that stalls gets cut, so one bad coin costs at most ~15% of its
// 0.5 SOL stake while a runner can pay multiples of that.
//
// Buy test — decided once per mint, on the batch where it first passes:
//   * price (virtual SOL reserves / virtual token reserves) reaches
//     RISE x its price at its REF_TH trade, and does so within
//     FAST_TRADES trades of that trade. A slow grind to the same level
//     never buys: only a fast spike counts.
//   * over the last DOM_WINDOW trades, buy-side SOL volume beats
//     sell-side SOL volume by DOM_NUM / DOM_DEN, with at least
//     DOM_MIN_BUYS buys in the window. A spike driven by sellers skips.
//     (DOM_MIN_BUYS revised 6 -> 8 in-session: local sim mean
//     +1.069 -> +1.089 SOL, worst fail draw +1.041 -> +1.062, 2
//     marginal coins filtered out, 26 coins still above the 20 guardrail.)
//   * the harness size cap for the mint allows at least MIN_BUY_SOL.
//   * one entry per mint, STAKE_SOL per entry, at most MAX_POSITIONS open.
//
// Sell test — per open position, checked on every batch:
//   * trail: sell everything once price drops TRAIL_BPS below the
//     highest price seen since entry;
//   * floor: sell everything once price drops STOP_BPS below entry
//     (catches gap-downs the trail has not seen yet);
//   * stall: sell everything after STALL_TRADES trades held while the
//     price is still below STALL_NUM / STALL_DEN x entry;
//   * age: sell everything after MAX_HOLD_TRADES trades held.
// No take-profit tranche: the trailing stop is the exit.
//
// Determinism: every decision is a function of the events the harness
// delivers, compared with exact integer (bigint) arithmetic. No clock,
// no environment, no randomness, no network, no files at runtime.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry rise over the price at the reference trade (numerator). */
  riseNum: number;
  /** Entry rise over the price at the reference trade (denominator). */
  riseDen: number;
  /** Trades after the reference trade inside which the rise must happen. */
  fastTrades: number;
  /** Reference trade index (1-based) the rise is measured from. */
  refTrade: number;
  /** Dominance window: how many of the latest trades to look at. */
  domWindow: number;
  /** Minimum number of buys inside the dominance window. */
  domMinBuys: number;
  /** Buy SOL volume must beat sell SOL volume by this ratio (numerator). */
  domRatioNum: number;
  /** Buy SOL volume must beat sell SOL volume by this ratio (denominator). */
  domRatioDen: number;
  /** Minimum size cap (SOL) for a buy to be allowed. */
  minBuySol: number;
  /** SOL staked per entry. */
  stakeSol: number;
  /** Maximum open positions at once. */
  maxPositions: number;
  /** Trailing stop in basis points below the peak since entry. */
  trailBps: number;
  /** Hard stop in basis points below the entry price. */
  stopBps: number;
  /** Trades held while under STALL_NUM/STALL_DEN x entry before stall exit. */
  stallTrades: number;
  /** Stall ceiling over the entry price (numerator). */
  stallRiseNum: number;
  /** Stall ceiling over the entry price (denominator). */
  stallRiseDen: number;
  /** Maximum trades held, whatever the price. */
  maxHoldTrades: number;
  /** Slippage allowance on orders, in basis points. */
  slippageBps: number;
}

/** Starting cell: the Dec 8 sprint's tuned cell, re-verified on this kit. */
export const DEFAULT_PARAMS: Params = {
  riseNum: 19,
  riseDen: 10,
  fastTrades: 25,
  refTrade: 4,
  domWindow: 12,
  domMinBuys: 8,
  domRatioNum: 6,
  domRatioDen: 5,
  minBuySol: 0.05,
  stakeSol: 0.5,
  maxPositions: 5,
  trailBps: 1500,
  stopBps: 1500,
  stallTrades: 30,
  stallRiseNum: 103,
  stallRiseDen: 100,
  maxHoldTrades: 100,
  slippageBps: 10_000,
};

/** A price kept as an exact rational: virtual SOL / virtual tokens. */
type Price = { num: bigint; den: bigint };

/** Is price `a` at least `n/d` times price `b`? */
function atLeast(a: Price, b: Price, n: number, d: number): boolean {
  return a.num * b.den * BigInt(d) >= b.num * a.den * BigInt(n);
}

/** Is price `a` below `n/d` times price `b`? */
function below(a: Price, b: Price, n: number, d: number): boolean {
  return a.num * b.den * BigInt(d) < b.num * a.den * BigInt(n);
}

/** Has price `a` fallen at least `bps` below price `b`? */
function droppedBy(a: Price, b: Price, bps: number): boolean {
  return a.num * b.den * 10_000n <= b.num * a.den * BigInt(10_000 - bps);
}

interface Tape {
  /** TradeEvents seen for this mint. */
  count: number;
  /** Price at the reference trade; null until that trade arrives. */
  ref: Price | null;
  /** Latest DOM_WINDOW trades, oldest first: side + SOL volume. */
  window: Array<{ buy: boolean; sol: bigint }>;
  /** Entry decision already made (bought, or dropped for good). */
  closed: boolean;
}

interface Open {
  entry: Price;
  peak: Price;
  /** Trades seen on this mint since the buy filled. */
  held: number;
}

export function createStrategy(p: Params): Bot {
  const stake = BigInt(Math.round(p.stakeSol * Number(LAMPORTS_PER_SOL)));
  const minBuy = BigInt(Math.round(p.minBuySol * Number(LAMPORTS_PER_SOL)));
  const tapes = new Map<string, Tape>();
  const open = new Map<string, Open>();
  const buying = new Set<string>();
  const selling = new Set<string>();

  const priceOf = (mint: string, state: BotState): Price | null => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    return { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves };
  };

  return {
    onBatch(state: BotState, batch: Batch) {
      const orders: Array<BuyInput | SellInput> = [];
      const txFee = state.txFeeLamports();

      // --- 1. Fold in fills from the last batch first. ---
      for (const fill of batch.fills) {
        if (fill.side === 'buy' && fill.status === 'filled') {
          buying.delete(fill.mint);
          const price = priceOf(fill.mint, state);
          if (price !== null && !open.has(fill.mint)) {
            open.set(fill.mint, { entry: price, peak: price, held: 0 });
          }
        } else if (fill.side === 'buy') {
          // Rejected or failed: never retry this coin, but free the slot.
          buying.delete(fill.mint);
        } else if (fill.side === 'sell') {
          selling.delete(fill.mint);
          if (fill.status === 'filled') open.delete(fill.mint);
        }
      }
      // Curves the harness flattened (completed / done) drop out of
      // state.positions; drop their tracking as well.
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) open.delete(mint);
      }

      // --- 2. Fold in this batch's events: tapes + held-trade counts. ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!tapes.has(e.mint)) {
            tapes.set(e.mint, { count: 0, ref: null, window: [], closed: false });
          }
          continue;
        }
        if (e.event === 'TradeEvent') {
          let tape = tapes.get(e.mint);
          if (tape === undefined) {
            tape = { count: 0, ref: null, window: [], closed: false };
            tapes.set(e.mint, tape);
          }
          tape.count += 1;
          tape.window.push({ buy: e.is_buy, sol: BigInt(e.sol_amount) });
          if (tape.window.length > p.domWindow) tape.window.shift();
          if (tape.count === p.refTrade) {
            tape.ref = {
              num: BigInt(e.virtual_quote_reserves),
              den: BigInt(e.virtual_token_reserves),
            };
          }
          const held = open.get(e.mint);
          if (held !== undefined) held.held += 1;
          continue;
        }
        if (e.event === 'CompleteEvent') {
          tapes.delete(e.mint);
          open.delete(e.mint);
        }
      }

      // --- 3. Exits: trail, floor, stall, age. ---
      for (const [mint, holding] of state.positions) {
        if (selling.has(mint)) continue;
        const pos = open.get(mint);
        if (pos === undefined) continue; // fill not reported yet; wait
        const price = priceOf(mint, state);
        if (price === null) continue;
        if (price.num * pos.peak.den > pos.peak.num * price.den) pos.peak = price;
        const hitTrail = droppedBy(price, pos.peak, p.trailBps);
        const hitFloor = droppedBy(price, pos.entry, p.stopBps);
        const stalled =
          pos.held >= p.stallTrades &&
          below(price, pos.entry, p.stallRiseNum, p.stallRiseDen);
        const tooOld = pos.held >= p.maxHoldTrades;
        if (hitTrail || hitFloor || stalled || tooOld) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (state.freeCashLamports() < txFee) continue;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: p.slippageBps,
          });
          selling.add(mint);
        }
      }

      // --- 4. Entries: test undecided coins in batch order. ---
      let freeCash = state.freeCashLamports();
      let openSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent') continue;
        const tape = tapes.get(e.mint);
        if (tape === undefined || tape.closed || tape.ref === null) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) {
          tape.closed = true;
          continue;
        }
        // Fast window closed without a spike: drop the coin for good.
        if (tape.count > p.refTrade + p.fastTrades) {
          tape.closed = true;
          continue;
        }
        const price: Price = {
          num: BigInt(e.virtual_quote_reserves),
          den: BigInt(e.virtual_token_reserves),
        };
        if (!atLeast(price, tape.ref, p.riseNum, p.riseDen)) continue;
        // Rise achieved inside the fast window: decide now, for good.
        tape.closed = true;
        // Buyer dominance over the recent window.
        let buySol = 0n;
        let sellSol = 0n;
        let buys = 0;
        for (const t of tape.window) {
          if (t.buy) {
            buySol += t.sol;
            buys += 1;
          } else {
            sellSol += t.sol;
          }
        }
        if (buys < p.domMinBuys) continue;
        if (buySol * BigInt(p.domRatioDen) < sellSol * BigInt(p.domRatioNum)) continue;
        const cap = state.maxBuyLamports(e.mint);
        if (cap < minBuy) continue;
        if (openSlots <= 0 || freeCash < stake + txFee) continue;
        const amount = cap < stake ? cap : stake;
        if (amount < minBuy) continue;
        orders.push({
          side: 'buy',
          mint: e.mint,
          quote_lamports: amount,
          max_slippage_bps: p.slippageBps,
        });
        buying.add(e.mint);
        freeCash -= amount + txFee;
        openSlots -= 1;
      }

      return orders;
    },
  };
}
