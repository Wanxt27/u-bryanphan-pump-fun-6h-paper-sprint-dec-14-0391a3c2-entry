// Arus Pagi — deterministic pump.fun paper-replay bot (Dec 14 sprint).
//
// Thesis: in a six-hour replay the coins worth riding are the ones that
// already carry real SOL depth and are being lifted right now by many
// different buyers, not one wallet painting the tape. So a mint only
// becomes a candidate when its real reserve is deep, the curve price has
// climbed hard across the trailing few hundred slots, recent flow is
// buy-dominated, the buyer set is broad, and the creator has not sold
// into the move. Tickets stay just under the per-reply size cap so the
// curve impact of our own order stays small, and every position leaves
// on mechanical rules: take-profit, stop-loss, a trailing stop once the
// trade is well ahead, or a time stop that frees the book slot.
//
// Everything here is a pure function of the hello/batch stream the
// harness sends: no clock, no randomness, no environment reads. The
// same tape always produces the same orders, byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- entry gate ---------------------------------------------------------
const DEPTH_FLOOR_SOL = 45; // real reserve a mint must hold to be considered
const CLIMB_SPAN = 300; // slots for the main trailing climb reading
const CLIMB_MIN = 1.32; // price now must be this multiple of the old price
const BURST_SPAN = 120; // shorter span for a sharper, fresher push
const BURST_MIN = 1.16;
const FLOW_SPAN = 300; // slots of trade flow kept per mint
const BUY_SHARE_MIN = 0.53; // buys must dominate recent SOL flow
const BUYERS_MIN = 11; // distinct buyers inside the flow span

// ---- ticket sizing ------------------------------------------------------
const CAP_USE = 0.95; // fraction of the 1%-of-reserve per-reply cap
const TICKET_MAX_SOL = 0.75;
const TICKET_MIN = 50_000_000n; // 0.05 SOL, safely over the round-trip bar
const CASH_SHARE_MAX = 0.3; // one ticket never takes more of the free cash

// ---- exits --------------------------------------------------------------
const TAKE_PROFIT = 0.28;
const STOP_LOSS = -0.11;
const TRAIL_ARM_AT = 0.28; // trailing stop wakes up at this gain
const TRAIL_GIVEBACK = 0.14; // and fires after surrendering this of peak
const HOLD_LIMIT_SLOTS = 900;
const COOLDOWN_SLOTS = 500; // rest a mint after we leave it
const ENTRIES_PER_MINT_MAX = 3;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface FlowPrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  trader: string;
  creatorSold: boolean;
}

interface MintMemory {
  marks: { slot: number; price: number }[]; // curve price snapshots
  prints: FlowPrint[]; // recent flow, oldest first
  buySol: number;
  sellSol: number;
  buyerHits: Map<string, number>;
  creatorSales: number;
  timesEntered: number;
  restUntilSlot: number;
}

interface PositionMemory {
  openedAtSlot: number;
  bestRatio: number; // best mark-to-cost ratio seen while held
}

const memories = new Map<string, MintMemory>();
const heldMemory = new Map<string, PositionMemory>();

function memoryOf(mint: string): MintMemory {
  let mem = memories.get(mint);
  if (!mem) {
    mem = {
      marks: [],
      prints: [],
      buySol: 0,
      sellSol: 0,
      buyerHits: new Map(),
      creatorSales: 0,
      timesEntered: 0,
      restUntilSlot: -1,
    };
    memories.set(mint, mem);
  }
  return mem;
}

function curvePrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Fold this batch's trades into the per-mint memories; hand back the
// mints that actually traded, since only those can newly qualify.
function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const already = new Set<string>();
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const mem = memoryOf(ev.mint);
    const vQuote = Number(BigInt(ev.virtual_quote_reserves));
    const vToken = Number(BigInt(ev.virtual_token_reserves));
    if (vToken > 0) {
      const price = vQuote / vToken;
      const tail = mem.marks[mem.marks.length - 1];
      if (!tail || tail.slot !== ev.slot) mem.marks.push({ slot: ev.slot, price });
      else tail.price = price;
    }
    const print: FlowPrint = {
      slot: ev.slot,
      isBuy: ev.is_buy,
      sol: Number(BigInt(ev.quote_amount)) / 1e9,
      trader: ev.user,
      creatorSold: !ev.is_buy && ev.user === ev.creator,
    };
    mem.prints.push(print);
    if (print.isBuy) {
      mem.buySol += print.sol;
      mem.buyerHits.set(print.trader, (mem.buyerHits.get(print.trader) ?? 0) + 1);
    } else {
      mem.sellSol += print.sol;
      if (print.creatorSold) mem.creatorSales += 1;
    }
    if (!already.has(ev.mint)) {
      already.add(ev.mint);
      touched.push(ev.mint);
    }
  }
  // Drop history that has aged out of both readings.
  const markFloor = batch.slot - CLIMB_SPAN - 60;
  const flowFloor = batch.slot - FLOW_SPAN;
  for (const mint of touched) {
    const mem = memoryOf(mint);
    while (mem.marks.length > 1 && mem.marks[0].slot < markFloor) mem.marks.shift();
    while (mem.prints.length > 0 && mem.prints[0].slot < flowFloor) {
      const old = mem.prints.shift() as FlowPrint;
      if (old.isBuy) {
        mem.buySol -= old.sol;
        const left = (mem.buyerHits.get(old.trader) ?? 1) - 1;
        if (left <= 0) mem.buyerHits.delete(old.trader);
        else mem.buyerHits.set(old.trader, left);
      } else {
        mem.sellSol -= old.sol;
        if (old.creatorSold) mem.creatorSales -= 1;
      }
    }
  }
  return touched;
}

// The last snapshot at or before `slot - span`; null if we never saw one.
function priceBackThen(mem: MintMemory, slot: number, span: number): number | null {
  const target = slot - span;
  let answer: number | null = null;
  for (const mark of mem.marks) {
    if (mark.slot > target) break;
    answer = mark.price;
  }
  return answer;
}

// Mechanical exits for everything in the book.
function planExits(state: BotState, batch: Batch): { sells: OrderInput[]; leaving: Set<string> } {
  const sells: OrderInput[] = [];
  const leaving = new Set<string>();
  for (const [mint, pos] of state.positions) {
    const price = curvePrice(state, mint);
    if (price === null || pos.cost_lamports === 0n) continue;
    const ratio = (Number(pos.token_amount) * price) / Number(pos.cost_lamports);
    let mem = heldMemory.get(mint);
    if (!mem) {
      mem = { openedAtSlot: batch.slot, bestRatio: ratio };
      heldMemory.set(mint, mem);
    }
    if (ratio > mem.bestRatio) mem.bestRatio = ratio;
    const gain = ratio - 1;
    const curve = state.curves.get(mint);
    const graduated = curve !== undefined && curve.complete;
    const trailFired =
      mem.bestRatio - 1 >= TRAIL_ARM_AT && ratio <= mem.bestRatio * (1 - TRAIL_GIVEBACK);
    const stale = batch.slot - mem.openedAtSlot >= HOLD_LIMIT_SLOTS;
    if (graduated || gain >= TAKE_PROFIT || gain <= STOP_LOSS || trailFired || stale) {
      sells.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      leaving.add(mint);
      heldMemory.delete(mint);
      memoryOf(mint).restUntilSlot = batch.slot + COOLDOWN_SLOTS;
    }
  }
  for (const mint of [...heldMemory.keys()]) {
    if (!state.positions.has(mint)) heldMemory.delete(mint);
  }
  return { sells, leaving };
}

interface Candidate {
  mint: string;
  strength: number;
  ticket: bigint;
}

function scanCandidates(
  state: BotState,
  batch: Batch,
  touched: string[],
  leaving: Set<string>,
): Candidate[] {
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  const found: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingMints.has(mint) || leaving.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const depthSol = Number(curve.real_quote_reserves) / 1e9;
    if (depthSol < DEPTH_FLOOR_SOL) continue;
    const mem = memoryOf(mint);
    if (batch.slot < mem.restUntilSlot) continue;
    if (mem.timesEntered >= ENTRIES_PER_MINT_MAX) continue;
    if (mem.creatorSales > 0) continue;
    if (mem.buyerHits.size < BUYERS_MIN) continue;
    const flowTotal = mem.buySol + mem.sellSol;
    if (flowTotal <= 0 || mem.buySol / flowTotal < BUY_SHARE_MIN) continue;
    const price = curvePrice(state, mint);
    if (price === null) continue;
    const climbBase = priceBackThen(mem, batch.slot, CLIMB_SPAN);
    const burstBase = priceBackThen(mem, batch.slot, BURST_SPAN);
    const climb = climbBase !== null && climbBase > 0 ? price / climbBase : 0;
    const burst = burstBase !== null && burstBase > 0 ? price / burstBase : 0;
    if (climb < CLIMB_MIN && burst < BURST_MIN) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap === 0n) continue;
    let ticket = BigInt(Math.floor(Number(cap) * CAP_USE));
    const ceiling = BigInt(Math.floor(TICKET_MAX_SOL * 1e9));
    if (ticket > ceiling) ticket = ceiling;
    if (ticket < TICKET_MIN) continue;
    found.push({
      mint,
      strength: Math.max(climb, burst) * Math.min(depthSol, 150),
      ticket,
    });
  }
  found.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));
  return found;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(batch);
    const { sells, leaving } = planExits(state, batch);
    const orders: OrderInput[] = [...sells];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const bookCap = state.hello.caps.max_open_positions;
    let bookSize = state.committedPositionCount() - leaving.size;
    let cash = state.freeCashLamports();
    const fee = state.txFeeLamports();
    for (const cand of scanCandidates(state, batch, touched, leaving)) {
      if (orders.length >= orderCap || bookSize >= bookCap) break;
      const cashCeiling = BigInt(Math.floor(Number(cash > 0n ? cash : 0n) * CASH_SHARE_MAX));
      let ticket = cand.ticket;
      if (ticket > cashCeiling) ticket = cashCeiling;
      if (ticket < TICKET_MIN) continue;
      if (ticket + fee > cash) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: ticket,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      memoryOf(cand.mint).timesEntered += 1;
      bookSize += 1;
      cash -= ticket + fee;
    }
    return orders;
  },
});
