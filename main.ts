// Pump.fun paper bot — "Pump.fun Bot Sprint: Make Bot And Win"
// Harness pumpfun-replay/v2, protocol agent-fun/replay/v2.
// How the protocol works, in plain terms:
// - The harness opens with one hello message: it carries the seed, the 10 SOL
//   paper capital, the caps (5 open positions, 1% of real reserve per buy,
//   16 orders per batch), the 2-slot latency, the fees, and the universe
//   sample. The seed in that hello is the only randomness this bot may use.
// - Then one batch arrives per slot that holds universe events. Each batch
//   carries that slot's events, marks, fills, and the account. The bot must
//   answer every batch with exactly one reply, echoing the batch seq, before
//   the next batch arrives.
// - The reply carries orders: a buy spends quote_lamports of SOL (curve fee
//   included), a sell hands over token_amount of tokens, each with a
//   max_slippage_bps and a unique client_id. Orders decided on a batch at
//   slot s resolve at slot s + 2, against the reserves after the last trade
//   recorded for that mint in the fill slot. A buy that opens a sixth
//   position, or spends over 1% of the mint's real reserve, is rejected.
// - Fills come back in later batches: filled, rejected (nothing paid), or
//   failed (the 105,000-lamport tx fee is paid, nothing traded). A curve
//   that completes, or the end of the data, flattens what is left.
// - Fees on every fill are about 125 bps of curve fee (95 protocol + 30
//   creator, or the trade's own bps) plus the tx fee, so a round trip costs
//   roughly 2.5% before slippage.
//
// Strategy, from my own reasoning over the dev window and the kit pilots:
// - Most coins in this window decay: buying after a coin has already run
//   up, and holding it for a wide take-profit, loses to the round-trip fee
//   and to gap-downs between batches. The kit's sniper pilot, the only
//   baseline anywhere near break-even, does the opposite: it buys a coin
//   in its first few slots of life and is out within ten slots. This bot
//   follows that shape with its own filters and exits.
// - Enter only while a coin is at most 3 slots old, its real reserve is
//   between 2 and 30 SOL, no distinct non-creator wallet has bought it
//   yet, and its creator has not sold. A launch bought by many wallets,
//   or one the creator is already selling, is a dump waiting to happen;
//   the buyer-count filter is the sharpest one in the dev window —
//   allowing up to 3 buyers roughly doubles the loss, and up to 5 roughly
//   triples it — while a coin with almost no reserve yet cannot take a
//   meaningful buy under the 1% cap.
// - Size is 0.10 SOL per coin, capped at 1% of real reserve and never
//   under 0.01 SOL, so every round trip can count toward the 20-mint
//   guardrail. One buy per coin, never added to.
// - Exit fast: sell everything at +15% of cost, at -12% of cost, after
//   10 slots held, when the creator sells after entry, or when the net
//   flow over the last 10 slots turns below -0.5 SOL. No trailing stop,
//   no take-profit ladder: a ten-slot hold has no room for either.
// - At most 5 open positions, at most 5 buys per batch, exits first, and
//   a sell already in flight is never sent twice (the resend is rejected
//   as insufficient tokens). New buys pause while equity sits more than
//   45% under its peak.
// - Fully deterministic: no clock, no random numbers, no network. The only
//   ordering tie-break is the mint string itself. Two runs over the same
//   replay produce identical replies.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const STAKE = SOL / 10n; // 0.10 SOL per coin
const MIN_BUY = SOL / 100n; // 0.01 SOL — the guardrail round-trip floor
const MIN_REAL = SOL * 2n; // 2 SOL of real reserve before a buy is meaningful
const MAX_REAL = SOL * 30n; // 30 SOL
const MAX_AGE_SLOTS = 3;
const MAX_BUYERS = 0;
const SLIPPAGE_BPS = 10000; // wide open: an exit must never be refused for
// the price moving in the 2-slot latency; a rejected exit costs far more
// than slippage.
const TAKE_MULT = 1.15;
const STOP_MULT = 0.88;
const MAX_HOLD_SLOTS = 10;
const FLOW_WINDOW_SLOTS = 10;
const FLOW_EXIT_SOL = SOL / 2n; // exit when 10-slot net flow is below -0.5 SOL
const MAX_BUYS_PER_BATCH = 5;
const PAUSE_DRAWDOWN = 0.45;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface CoinStats {
  creator: string;
  createSlot: number;
  firstPrice: number;
  trades: number;
  buyers: Set<string>;
  devSold: boolean;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  recent: TradeRec[];
  lastTradeSlot: number;
  done: boolean;
  openedSlot: number | null;
  devSoldAtOpen: boolean;
  heldOnce: boolean;
}

const coins = new Map<string, CoinStats>();
let peakEquity = 0;

function priceOf(mint: string, state: { curves: Map<string, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }> }): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Net SOL (lamports, as a float) a full sell of `tokens` would return,
 *  after the constant-product move and the curve fee, before the tx fee. */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * 125n + 9999n) / 10000n;
  return Number(q - fee);
}

function netFlow(c: CoinStats, slot: number): bigint {
  const from = slot - FLOW_WINDOW_SLOTS;
  let net = 0n;
  for (const t of c.recent) {
    if (t.slot <= from) continue;
    net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Fold this batch's events into per-coin stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            creator: e.creator,
            createSlot: e.slot,
            firstPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            trades: 0,
            buyers: new Set<string>(),
            devSold: false,
            bought: 0n,
            soldByOthers: 0n,
            bigSellBps: 0,
            recent: [],
            lastTradeSlot: e.slot,
            done: false,
            openedSlot: null,
            devSoldAtOpen: false,
            heldOnce: false,
          };
          coins.set(e.mint, c);
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            creator: e.creator,
            createSlot: e.slot,
            firstPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            trades: 0,
            buyers: new Set<string>(),
            devSold: false,
            bought: 0n,
            soldByOthers: 0n,
            bigSellBps: 0,
            recent: [],
            lastTradeSlot: e.slot,
            done: false,
            openedSlot: null,
            devSoldAtOpen: false,
            heldOnce: false,
          };
          coins.set(e.mint, c);
        }
        const sol = BigInt(e.sol_amount);
        const isDev = e.user === c.creator;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (c.recent.length > 40) c.recent.shift();
        if (e.is_buy) {
          c.bought += sol;
          if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = Number((sol * 10000n) / rqBefore);
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c) c.done = true;
      }
    }

    // Mark coins whose buys have actually filled.
    for (const mint of state.positions.keys()) {
      const c = coins.get(mint);
      if (c) {
        c.heldOnce = true;
        if (c.openedSlot === null) {
          c.openedSlot = state.slot;
          c.devSoldAtOpen = c.devSold;
        }
      }
    }

    // Equity and drawdown pause.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += sellValueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (equity > peakEquity) peakEquity = equity;
    const paused = peakEquity > 0 && equity < peakEquity * (1 - PAUSE_DRAWDOWN);

    // Exits first. A sell already in flight is not sent again.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      const value = sellValueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      if (cost <= 0 || value <= 0) continue;
      const mult = value / cost;
      let exit = false;
      if (mult >= TAKE_MULT) exit = true;
      else if (mult <= STOP_MULT) exit = true;
      else if (c && c.openedSlot !== null && state.slot - c.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      else if (c && c.devSold && !c.devSoldAtOpen) exit = true;
      else if (c && netFlow(c, state.slot) < -FLOW_EXIT_SOL) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        if (c) c.done = true;
      }
    }

    // Entries: newborn coins only, in creation order, mint as tie-break.
    if (!paused && slotsLeft > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      type Candidate = { mint: string; size: bigint; createSlot: number };
      const candidates: Candidate[] = [];
      for (const [mint, c] of coins) {
        if (c.done || c.heldOnce) continue;
        const age = state.slot - c.createSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) {
          if (age > MAX_AGE_SLOTS) c.done = true;
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (c.devSold) continue;
        if (c.buyers.size > MAX_BUYERS) continue;
        const rq = curve.real_quote_reserves;
        if (rq < MIN_REAL || rq > MAX_REAL) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        const size = cap < STAKE ? cap : STAKE;
        if (size < MIN_BUY) continue;
        candidates.push({ mint, size, createSlot: c.createSlot });
      }
      candidates.sort((a, b) => (a.createSlot - b.createSlot) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let buysSent = 0;
      for (const cand of candidates) {
        if (buysSent >= MAX_BUYS_PER_BATCH) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slotsLeft <= 0) break;
        if (free < cand.size + tx) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === cand.mint) { pendingBuy = true; break; }
        }
        if (pendingBuy) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.size, max_slippage_bps: SLIPPAGE_BPS });
        const c = coins.get(cand.mint);
        if (c) c.done = true; // one buy per coin, decided once
        free -= cand.size + tx;
        slotsLeft -= 1;
        buysSent += 1;
      }
    }

    return orders;
  },
});
