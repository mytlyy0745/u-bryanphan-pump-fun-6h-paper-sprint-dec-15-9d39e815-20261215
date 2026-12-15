// Pump.fun 6H paper sprint bot (agent-fun/replay/v2). Deterministic: no clock,
// no randomness, every candidate list sorted with a mint tie-break.
//
// Two sleeves share the 5-position cap:
//  - Probes: tiny 0.011 SOL round trips on liquid curves with fresh net buying,
//    sized just above the 0.01 SOL guardrail so fixed fees stay the main cost.
//    Losers are cut on the next batch; winners ride at most 12 slots behind a
//    10% trailing stop. Target 21 distinct coins (guardrail needs 20).
//  - Signals: mature curves that have fallen 50-75% from their recent high
//    without a whale buy propping them up get a 0.03 SOL mean-reversion bet
//    with +25% take-profit, -12% stop, 20% trailing stop, flow-fade exit and
//    a 1200-slot time stop.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const SLIPPAGE_BPS = 1000;

const PROBE_TARGET = 21;
const PROBE_LAMPORTS = 11_000_000n; // 0.011 SOL
const PROBE_MIN_REAL_SOL = 1.25; // v3 stricter 2.0 did not help; keep the wider, less-fit pool // order cap is 1% of real reserve: 0.011 needs >= 1.1
const PROBE_MIN_FLOW12 = 0.05; // SOL of net buying over the last 12 slots
const PROBE_MAX_HOLD = 12; // slots
const PROBE_TRAIL = 0.1;

const SIGNAL_LAMPORTS = 30_000_000n; // 0.03 SOL
const SIGNAL_MIN_AGE = 600; // slots since first seen / created
const SIGNAL_MIN_REAL_SOL = 3.2; // 0.03 within the 1% cap needs >= 3.0
const SIGNAL_MAX_REAL_SOL = 90;
const SIGNAL_MIN_DROP = 0.5; // vs recent high
const SIGNAL_MAX_DROP = 0.75;
const SIGNAL_MAX_WHALE48 = 1.5; // SOL, largest single buy in last 48 slots
const SIGNAL_TP = 1.25;
const SIGNAL_SL = 0.88;
const SIGNAL_TRAIL = 0.2;
const SIGNAL_MAX_HOLD = 1200;
const SIGNAL_MAX_TRADES = 3; // signals must stay rare: at cap 10 they filled the cap and lost -0.0132 SOL on dev; 3 keeps only the earliest, deepest setups
const SIGNAL_MIN_GAP = 30; // slots between signal entries
const SIGNAL_FADE_FLOW = -0.05; // only a decisive net-sell flow counts as a fade

interface FlowTick { slot: number; net: number; maxBuy: number }
interface PriceTick { slot: number; price: number }
interface Coin {
  firstSlot: number;
  flow: FlowTick[]; // per-slot aggregated, ascending
  prices: PriceTick[]; // sampled when the curve trades
  lastTradeSlot: number;
}
interface Held {
  kind: 'probe' | 'signal';
  sinceSlot: number;
  peakRatio: number;
  forceSell: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // mints we have ever bought (one shot each)
const probeDone = new Set<string>(); // mints whose probe round trip completed
const probeKind = new Map<string, 'probe' | 'signal'>(); // kind of pending/last buy
const blacklistUntil = new Map<string, number>();
let signalTrades = 0;
let lastSignalSlot = -1_000_000;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, flow: [], prices: [], lastTradeSlot: -1 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coin(e.mint, e.slot).firstSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const signed = e.is_buy ? sol : -sol;
      const last = c.flow[c.flow.length - 1];
      if (last && last.slot === e.slot) {
        last.net += signed;
        if (e.is_buy) last.maxBuy = Math.max(last.maxBuy, sol);
      } else {
        c.flow.push({ slot: e.slot, net: signed, maxBuy: e.is_buy ? sol : 0 });
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) c.prices.push({ slot: e.slot, price: p });
      c.lastTradeSlot = e.slot;
    }
  }
  // Prune history older than the widest lookback we use (600 slots for highs).
  const cutoff = batch.slot - 700;
  for (const c of coins.values()) {
    while (c.flow.length && c.flow[0].slot < cutoff) c.flow.shift();
    while (c.prices.length && c.prices[0].slot < cutoff) c.prices.shift();
  }
}

function flowWindow(c: Coin, slot: number, width: number): { net: number; maxBuy: number } {
  let net = 0;
  let maxBuy = 0;
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (t.slot <= slot - width) break;
    net += t.net;
    if (t.maxBuy > maxBuy) maxBuy = t.maxBuy;
  }
  return { net, maxBuy };
}

function recentHigh(c: Coin, slot: number, width: number): number {
  let hi = 0;
  for (let i = c.prices.length - 1; i >= 0; i--) {
    const t = c.prices[i];
    if (t.slot <= slot - width) break;
    if (t.price > hi) hi = t.price;
  }
  return hi;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  ingest(batch);

  // Learn from fills: completed probes, failed buys (blacklist briefly), and
  // register newly held positions with the sleeve that bought them.
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy') blacklistUntil.set(f.mint, slot + 60);
      continue;
    }
    if (f.side === 'buy' && !held.has(f.mint)) {
      held.set(f.mint, {
        kind: probeKind.get(f.mint) ?? 'probe',
        sinceSlot: slot,
        peakRatio: 0,
        forceSell: false,
      });
    }
    if (f.side === 'sell') {
      const h = held.get(f.mint);
      if (h?.kind === 'probe') probeDone.add(f.mint);
      held.delete(f.mint);
    }
  }
  // Positions the harness closed itself (complete/flatten) vanish from account.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      if (held.get(mint)?.kind === 'probe') probeDone.add(mint);
      held.delete(mint);
    }
  }

  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
  }

  const orders: OrderInput[] = [];

  // --- Exits first, sorted by mint for determinism. ---
  for (const mint of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingSell.has(mint)) continue;
    const h = held.get(mint) ?? { kind: 'probe' as const, sinceSlot: slot, peakRatio: 0, forceSell: false };
    held.set(mint, h);
    const mark = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const ratio = pos.cost_lamports > 0n ? mark / Number(pos.cost_lamports) : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.sinceSlot;
    const c = coins.get(mint);
    let sell = h.forceSell;
    if (h.kind === 'probe') {
      if (ratio < 1 || age >= PROBE_MAX_HOLD) sell = true;
      if (h.peakRatio > 1 && ratio < h.peakRatio * (1 - PROBE_TRAIL)) sell = true;
    } else {
      if (ratio >= SIGNAL_TP || ratio <= SIGNAL_SL || age >= SIGNAL_MAX_HOLD) sell = true;
      if (h.peakRatio > 1 && ratio < h.peakRatio * (1 - SIGNAL_TRAIL)) sell = true;
      if (c && age >= 4 && flowWindow(c, slot, 12).net < SIGNAL_FADE_FLOW) sell = true; // flow fade
    }
    if (sell) {
      h.forceSell = true; // a failed sell retries next batch
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
    }
  }

  // --- Entries, while position slots and cash allow. ---
  let committed = state.committedPositionCount();
  const cap = state.hello.caps.max_open_positions;
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  const probesInFlight = [...held.values()].filter((h) => h.kind === 'probe').length +
    [...pendingBuy].filter((m) => probeKind.get(m) === 'probe').length;
  const probesNeeded = PROBE_TARGET - probeDone.size - probesInFlight;

  const busy = (mint: string) =>
    traded.has(mint) || held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint) ||
    (blacklistUntil.get(mint) ?? -1) > slot;

  // Signal candidates first (they are the PnL engine), probes fill the rest.
  if (committed < cap && signalTrades < SIGNAL_MAX_TRADES && slot - lastSignalSlot >= SIGNAL_MIN_GAP) {
    const signals: { mint: string; drop: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || busy(mint)) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const born = curve.created_slot ?? c.firstSlot;
      if (slot - born < SIGNAL_MIN_AGE) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < SIGNAL_MIN_REAL_SOL || realSol > SIGNAL_MAX_REAL_SOL) continue;
      if (slot - c.lastTradeSlot > 24) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const hi = recentHigh(c, slot, 600);
      if (price <= 0 || hi <= 0) continue;
      const drop = 1 - price / hi;
      if (drop < SIGNAL_MIN_DROP || drop > SIGNAL_MAX_DROP) continue;
      if (flowWindow(c, slot, 48).maxBuy > SIGNAL_MAX_WHALE48) continue;
      if (flowWindow(c, slot, 12).net < 0) continue; // still bleeding: wait for the knife to land
      if (slot - curve.reserves_slot > 2) continue; // stale reserves: cap/slippage rejections in v2
      if (state.maxBuyLamports(mint) * 4n < SIGNAL_LAMPORTS * 5n) continue; // 25% cap headroom for latency drift
      signals.push({ mint, drop });
    }
    signals.sort((a, b) => b.drop - a.drop || (a.mint < b.mint ? -1 : 1));
    for (const s of signals) {
      if (committed >= cap || freeCash < SIGNAL_LAMPORTS + txFee) break;
      // Keep at least one slot turning over for probes until the guardrail is safe.
      if (probesNeeded > 0 && committed >= cap - 1) break;
      orders.push({ side: 'buy', mint: s.mint, quote_lamports: SIGNAL_LAMPORTS, max_slippage_bps: SLIPPAGE_BPS });
      traded.add(s.mint);
      probeKind.set(s.mint, 'signal');
      signalTrades++;
      lastSignalSlot = slot;
      committed++;
      freeCash -= SIGNAL_LAMPORTS + txFee;
      break; // one signal entry per batch; the gap gate spaces the rest
    }
  }

  if (probesNeeded > 0 && committed < cap) {
    const probes: { mint: string; flow: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || busy(mint)) continue;
      const c = coins.get(mint);
      if (!c || slot - c.lastTradeSlot > 6) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < PROBE_MIN_REAL_SOL) continue;
      const flow = flowWindow(c, slot, 12).net;
      if (flow < PROBE_MIN_FLOW12) continue;
      if (slot - curve.reserves_slot > 2) continue;
      if (state.maxBuyLamports(mint) * 4n < PROBE_LAMPORTS * 5n) continue;
      probes.push({ mint, flow });
    }
    probes.sort((a, b) => b.flow - a.flow || (a.mint < b.mint ? -1 : 1));
    let sent = 0;
    for (const p of probes) {
      if (committed >= cap || sent >= probesNeeded || sent >= 2) break;
      if (freeCash < PROBE_LAMPORTS + txFee) break;
      orders.push({ side: 'buy', mint: p.mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: SLIPPAGE_BPS });
      traded.add(p.mint);
      probeKind.set(p.mint, 'probe');
      committed++;
      sent++;
      freeCash -= PROBE_LAMPORTS + txFee;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

// Direct-execution guard: importing this file must not start the wire loop.
const isMain = typeof process !== 'undefined' &&
  Array.isArray(process.argv) && /main\.ts$/.test(process.argv[1] ?? '');
if (isMain) {
  await runBot({ onBatch });
}
