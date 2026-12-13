// Selective momentum paper trader for the pump.fun replay harness.
//
// Design notes (all deterministic, driven only by harness batches):
// - Fees are roughly 1.25% per side plus a fixed tx fee, so a round trip
//   needs a move of a few percent just to break even. Churn is the enemy:
//   every mint is traded at most once, tickets stay small, and entries need
//   several independent signs of real demand before any SOL is committed.
// - The guardrails ask for round trips on at least 20 distinct coins, so
//   selectivity is relaxed in steps as the window ages if too few coins
//   have been traded; holding cash the whole run ranks below qualifiers.
// - Exits are mechanical: take profit, stop loss, a trailing give-back
//   rule once a trade is well in profit, and a time stop so a dead coin
//   never occupies one of the few position slots for long.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Ticket sizing: small and flat. A single bad coin can only cost a sliver
// of the 10 SOL stack, which keeps drawdown far from the 50% guardrail.
const TICKET_LAMPORTS = 200_000_000n; // 0.20 SOL, still capped by the reserve rule
const MIN_TICKET_LAMPORTS = 25_000_000n; // 0.025 SOL, above the 0.01 round-trip bar
const MAX_CONCURRENT = 4; // harness allows 5; keep one slot of headroom
const ENTRY_COOLDOWN_SLOTS = 25;
const MAX_ENTRIES = 90;

interface CoinMemory {
  firstSlot: number;
  createdSlot: number | null;
  // Price samples (virtual quote per virtual token, scaled by 1e12),
  // kept sparse so momentum lookbacks stay cheap over a long window.
  samples: { slot: number; price: number }[];
  lastSampleSlot: number;
  peakPrice: number;
  trades: number;
  // Rolling flow over the recent window, reset by slot distance.
  flowSlot: number;
  buyLamports: number;
  sellLamports: number;
  buyers: Set<string>;
  sellers: Set<string>;
  lastTradeSlot: number;
  largestBuySol: number;
}

interface OpenTrade {
  entrySlot: number;
  peakRatio: number;
}

const coins = new Map<string, CoinMemory>();
const traded = new Set<string>();
const openTrades = new Map<string, OpenTrade>();
let firstBatchSlot: number | null = null;
let lastEntrySlot = -1_000_000;
let entryCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  // Scale before dividing so small prices keep useful precision.
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken) / 1e12;
}

function memoryFor(mint: string, slot: number): CoinMemory {
  let mem = coins.get(mint);
  if (!mem) {
    mem = {
      firstSlot: slot,
      createdSlot: null,
      samples: [],
      lastSampleSlot: -1_000_000,
      peakPrice: 0,
      trades: 0,
      flowSlot: slot,
      buyLamports: 0,
      sellLamports: 0,
      buyers: new Set(),
      sellers: new Set(),
      lastTradeSlot: slot,
      largestBuySol: 0,
    };
    coins.set(mint, mem);
  }
  return mem;
}

function observeBatch(batch: Batch): void {
  for (const event of batch.events) {
    const mem = memoryFor(event.mint, event.slot);
    if (event.event === 'CreateEvent') {
      mem.createdSlot = event.slot;
      const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (p > 0) {
        mem.samples.push({ slot: event.slot, price: p });
        mem.lastSampleSlot = event.slot;
        mem.peakPrice = Math.max(mem.peakPrice, p);
      }
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    mem.trades += 1;
    mem.lastTradeSlot = event.slot;
    const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    if (p > 0) {
      mem.peakPrice = Math.max(mem.peakPrice, p);
      if (event.slot - mem.lastSampleSlot >= 10) {
        mem.samples.push({ slot: event.slot, price: p });
        mem.lastSampleSlot = event.slot;
        // Keep roughly the last 6k slots of samples per coin.
        while (mem.samples.length > 0 && event.slot - mem.samples[0].slot > 6_000) {
          mem.samples.shift();
        }
      }
    }
    // Rolling flow window of about 400 slots (~3 minutes).
    if (event.slot - mem.flowSlot > 400) {
      mem.flowSlot = event.slot;
      mem.buyLamports = 0;
      mem.sellLamports = 0;
      mem.buyers.clear();
      mem.sellers.clear();
      mem.largestBuySol = 0;
    }
    const amount = Number(BigInt(event.quote_amount)) / 1e9;
    if (event.is_buy) {
      mem.buyLamports += amount;
      mem.buyers.add(event.user);
mem.largestBuySol = Math.max(mem.largestBuySol, amount);
    } else {
      mem.sellLamports += amount;
      mem.sellers.add(event.user);
    }
  }
}

function priceAgo(mem: CoinMemory, slot: number, back: number): number {
  const target = slot - back;
  let found = 0;
  for (const sample of mem.samples) {
    if (sample.slot > target) break;
    found = sample.price;
  }
  return found;
}

interface EntrySignal {
  mint: string;
  score: number;
  ticket: bigint;
}

// Selectivity tiers. Tier 0 is the normal bar; later tiers only unlock
// when the window is old and the distinct-coin count is still short.
function tierFor(elapsedSlots: number): number {
  if (traded.size >= 24) return 0;
  if (elapsedSlots > 42_000 && traded.size < 20) return 3;
  if (elapsedSlots > 30_000 && traded.size < 18) return 2;
  if (elapsedSlots > 18_000 && traded.size < 12) return 1;
  return 0;
}

function scanForEntry(state: BotState, batch: Batch, tier: number): EntrySignal | null {
  const minRealSol = [10, 6, 3.5, 1.5][tier];
  const minTrades = [25, 16, 10, 6][tier];
  const minBuyers = [12, 9, 6, 4][tier];
  const minBuyShare = [0.72, 0.66, 0.58, 0.52][tier];
  const minMomentum = [0.15, 0.08, 0.04, 0.0][tier];
  const maxMomentum = [0.6, 0.9, 1.3, 2.0][tier];
  let best: EntrySignal | null = null;

  for (const curve of state.curves.values()) {
    if (curve.complete || traded.has(curve.mint)) continue;
    if (state.positions.has(curve.mint)) continue;
    const mem = coins.get(curve.mint);
    if (!mem || mem.trades < minTrades) continue;
    const age = batch.slot - (mem.createdSlot ?? mem.firstSlot);
    if (age < 30 || age > 9_000) continue;
    if (batch.slot - mem.lastTradeSlot > 120) continue; // demand must be current
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < minRealSol) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || mem.peakPrice <= 0) continue;
    // Not buying a coin already far below its peak: that is a dead bounce
    // far more often than a second leg on this venue.
    if (price < mem.peakPrice * 0.72) continue;
    const past = priceAgo(mem, batch.slot, 250);
    if (past <= 0) continue;
    const momentum = price / past - 1;
    if (momentum < minMomentum || momentum > maxMomentum) continue;
    // Refuse the vertical part of a spike: fills land two slots later,
    // exactly where a blow-off top punishes late buyers.
    const recent = priceAgo(mem, batch.slot, 40);
    if (recent > 0 && price / recent - 1 > 0.35) continue;
    const flow = mem.buyLamports + mem.sellLamports;
    if (flow < 1.5) continue;
    const buyShare = mem.buyLamports / flow;
    if (buyShare < minBuyShare) continue;
    if (mem.buyers.size < minBuyers) continue;
    if (mem.buyLamports > 0 && mem.largestBuySol / mem.buyLamports > 0.55) continue; // one wallet is not demand
    const cap = state.maxBuyLamports(curve.mint);
    let ticket = TICKET_LAMPORTS;
    const capTicket = (cap * 90n) / 100n;
    if (capTicket < ticket) ticket = capTicket;
    if (ticket < MIN_TICKET_LAMPORTS) continue;
    const score =
      momentum * 2 + buyShare + Math.min(mem.buyers.size, 30) / 30 + Math.min(realSol, 40) / 80;
    if (!best || score > best.score) best = { mint: curve.mint, score, ticket };
  }
  return best;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  for (const [mint, holding] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const trade = openTrades.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1 };
    openTrades.set(mint, trade);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || holding.cost_lamports <= 0n) continue;
    // Mark-to-market value of the holding against what it cost, fees in.
    const valueSol = (price * Number(holding.token_amount)) / 1e9;
    const costSol = Number(holding.cost_lamports) / 1e9;
    const ratio = valueSol / costSol;
    trade.peakRatio = Math.max(trade.peakRatio, ratio);
    const heldSlots = batch.slot - trade.entrySlot;
    const mem = coins.get(mint);
    const flowFading =
      mem !== undefined &&
      mem.sellLamports > mem.buyLamports * 1.4 &&
      batch.slot - mem.lastTradeSlot < 200;

    let sell = false;
    if (ratio >= 1.3) sell = true; // bank a strong move; tops are rare air
    else if (ratio <= 0.86) sell = true; // stop: thesis broken
    else if (trade.peakRatio >= 1.15 && ratio <= trade.peakRatio * 0.92) sell = true;
    else if (heldSlots > 900 && ratio < 1.03) sell = true; // time stop
    else if (heldSlots > 2_500) sell = true; // hard time stop
    else if (flowFading && ratio > 1.02) sell = true; // leave into strength

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1_200,
      });
      openTrades.delete(mint);
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    observeBatch(batch);
    const orders = exitOrders(state, batch);

    // Reconcile open-trade bookkeeping with fills the harness reported.
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') {
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, { entrySlot: batch.slot, peakRatio: 1 });
        }
      }
      if (fill.status === 'filled' && fill.side === 'sell') {
        openTrades.delete(fill.mint);
      }
    }

    const elapsed = batch.slot - firstBatchSlot;
    const committed = state.committedPositionCount();
    const canEnter =
      committed < MAX_CONCURRENT &&
      entryCount < MAX_ENTRIES &&
      batch.slot - lastEntrySlot >= ENTRY_COOLDOWN_SLOTS &&
      state.freeCashLamports() > LAMPORTS; // always keep a SOL of dry powder
    if (canEnter) {
      const signal = scanForEntry(state, batch, tierFor(elapsed));
      if (signal && state.freeCashLamports() > signal.ticket + state.txFeeLamports() * 4n) {
        orders.push({
          side: 'buy',
          mint: signal.mint,
          quote_lamports: signal.ticket,
          max_slippage_bps: 600,
        });
        traded.add(signal.mint);
        entryCount += 1;
        lastEntrySlot = batch.slot;
        openTrades.set(signal.mint, { entrySlot: batch.slot, peakRatio: 1 });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
