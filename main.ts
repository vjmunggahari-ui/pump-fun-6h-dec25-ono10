// First-crossing flow bot for the pump.fun replay harness (agent-fun/replay/v2).
//
// Idea, from studying the dev window and two earlier shelf/breakout attempts:
// a coin's first genuine climb through the mid-reserve band, while buy flow
// still dominates, is the only entry with a positive expectancy after the
// ~1.25%-per-side curve fees. Coins that grind slowly to the band, coins
// already extended in the last minute, and coins that fell back into the
// band after failing higher are distribution, not momentum, so each coin
// gets exactly one decision window and is never re-entered.
//
// Exits are mechanical and fast because these coins move in seconds:
// a hard stop, a trailing stop once a gain is banked, a lock-in near
// graduation, and time stops. A late, tiny probe sleeve only runs if the
// main sleeve has not already banked the 20-coin round-trip guardrail.
//
// Deterministic: no clock, no environment, no Math.random. Every tie is
// broken by mint address so two executions produce identical action logs.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry band (real SOL reserve) ----
const BAND_LO = 26; // first crossing of this reserve opens the decision window
const BAND_HI = 32; // above this the easy part of the move is gone
const SEEN_BELOW = 22; // must have been seen below here: a genuine climb
const DECIDE_SLOTS = 120; // decision window length after first crossing
const MAX_CROSS_RISE = 0.12; // never chase >12% above the crossing price
const MIN_AGE_SLOTS = 40; // instant bundle launches are rug bait
const MAX_AGE_SLOTS = 3000; // slow grinds to the band are distribution
const MAX_TOP1 = 0.35; // holder concentration caps (net tokens held)
const MAX_TOP5 = 0.85;
const MAX_CREATOR_SHARE = 0.35;
const MIN_HOLDERS = 10;
const MIN_SHARE_750 = 0.65; // buy share of flow, last ~750 slots
const MIN_SHARE_150 = 0.55; // buy share, last ~150 slots
const MIN_BUYERS_750 = 4;
const MAX_WHALE = 0.55; // largest single buy / total buy flow (750)
const MAX_VEL_150 = 0.35; // price gain over last ~150 slots; extended = skip
const TARGET_SOL = 0.35; // per-position target, capped by the 1% batch cap

// ---- exits (relative to fee-inclusive average cost) ----
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.12; // trailing stop arms after this gain
const TRAIL_GAP = 0.08; // ...and exits this far under the peak gain
const GRAD_LOCK_RESERVE = 80; // near graduation: bank a positive position
const GRAD_LOCK_GAIN = 0.03;
const SOFT_TIME_SLOTS = 6000; // held this long without +10%: leave
const HARD_TIME_SLOTS = 20000;

// ---- guardrail probes (only if the main sleeve falls short) ----
const PROBE_SOL = 0.011; // just over the 0.01 SOL round-trip minimum
const PROBE_AFTER_SLOTS = 180000; // start backfilling late in the window
const PROBE_HOLD_SLOTS = 150;
const GUARDRAIL_COINS = 21; // aim just past 20 to absorb a failed fill

const BUY_SLIPPAGE_BPS = 600; // momentum fills move; tighter = adverse selection
const SELL_SLIPPAGE_BPS = 2500; // exits must fill

interface FlowTick { slot: number; buy: number; sell: number; user: string }
interface Coin {
  created: number | null;
  creator: string;
  seenBelow: boolean;
  crossedAt: number | null; // slot reserve first reached BAND_LO
  crossedPrice: number;
  decided: boolean; // entered or window closed: never reconsider
  flow: FlowTick[]; // last ~800 slots of trades
  prices: { slot: number; price: number }[]; // last ~250 slots
  netTokens: Map<string, number>; // net tokens held per user (concentration)
  lastReserve: number;
  lastPrice: number;
  lastTradeSlot: number;
}
interface Held {
  entrySlot: number;
  peak: number; // peak gain vs cost
  probe: boolean;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedCoins = new Set<string>(); // filled buys >= 0.01 SOL (guardrail count)
const buyPurpose = new Map<string, { probe: boolean; lamports: number }>();
let firstSlot = -1;
let peakEquity = 10;
let orderSeq = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      created: null, creator: '', seenBelow: false, crossedAt: null, crossedPrice: 0,
      decided: false, flow: [], prices: [], netTokens: new Map(),
      lastReserve: 0, lastPrice: 0, lastTradeSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function flowStats(c: Coin, slot: number, window: number) {
  let buy = 0, sell = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const t of c.flow) {
    if (slot - t.slot > window) continue;
    buy += t.buy; sell += t.sell;
    if (t.buy > 0) { buyers.add(t.user); if (t.buy > biggest) biggest = t.buy; }
  }
  const total = buy + sell;
  return {
    buy, sell, net: buy - sell,
    share: total > 0 ? buy / total : 0,
    buyers: buyers.size,
    whale: buy > 0 ? biggest / buy : 1,
  };
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  let p = 0;
  for (const t of c.prices) {
    if (t.slot <= slot - ago) p = t.price;
    else break;
  }
  return p;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills: remember which coins banked a guardrail-sized buy, and
    // register positions the moment their buy lands.
    for (const f of batch.fills) {
      const purpose = buyPurpose.get(f.client_id);
      if (f.side === 'buy' && purpose) {
        buyPurpose.delete(f.client_id);
        if (f.status === 'filled') {
          if (purpose.lamports >= 0.01 * SOL) tradedCoins.add(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, { entrySlot: slot, peak: 0, probe: purpose.probe, selling: false });
          }
        } else {
          // A refused entry still burns the coin's one decision: retrying a
          // coin the market just moved away from is how shelf bots bleed.
          const c = coins.get(f.mint);
          if (c && !purpose.probe) c.decided = true;
        }
      }
      if (f.side === 'sell' && f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h) h.selling = false; // exit refused: try again next batch
      }
    }
    // Drop bookkeeping for positions that are gone (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        if (!pendingBuy) held.delete(mint);
      }
    }

    // Ingest events into per-coin flow/price history.
    const touched: string[] = [];
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.created = e.slot;
        c.creator = e.creator;
        c.seenBelow = true; // a fresh curve starts at zero reserve
        c.lastReserve = 0;
      } else if (e.event === 'TradeEvent') {
        const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? vq / vt : 0;
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        c.flow.push({ slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt, user: e.user });
        while (c.flow.length && e.slot - c.flow[0].slot > 800) c.flow.shift();
        if (price > 0) {
          c.prices.push({ slot: e.slot, price });
          while (c.prices.length && e.slot - c.prices[0].slot > 250) c.prices.shift();
          c.lastPrice = price;
        }
        const tok = Number(BigInt(e.token_amount));
        c.netTokens.set(e.user, (c.netTokens.get(e.user) ?? 0) + (e.is_buy ? tok : -tok));
        if (reserve < SEEN_BELOW) c.seenBelow = true;
        if (c.crossedAt === null && reserve >= BAND_LO && c.seenBelow) {
          c.crossedAt = e.slot;
          c.crossedPrice = price;
        }
        c.lastReserve = reserve;
        c.lastTradeSlot = e.slot;
        touched.push(e.mint);
      } else {
        c.decided = true; // CompleteEvent: tradable life over
      }
    }

    // Equity / drawdown brake (marks from latest curve reserves).
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve && curve.virtual_token_reserves > 0n) {
        const mark = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        equity += (Number(pos.token_amount) * mark) / SOL;
      } else {
        equity += Number(pos.cost_lamports) / SOL;
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.4 ? 0 : drawdown > 0.25 ? 0.5 : 1;

    // ---- exits first: they free position slots for entries ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pos.token_amount <= 0n) continue;
      let pendingSell = false;
      for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') pendingSell = true;
      if (pendingSell || (h && h.selling)) continue;
      const mark = curve.virtual_token_reserves > 0n
        ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
      const costPer = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = costPer > 0 && mark > 0 ? mark / costPer - 1 : 0;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const age = h ? slot - h.entrySlot : 0;
      if (h && gain > h.peak) h.peak = gain;
      const peak = h ? h.peak : gain;
      let exit = false;
      if (h?.probe) {
        exit = age >= PROBE_HOLD_SLOTS || gain <= -0.05 || gain >= 0.08;
      } else {
        if (gain <= STOP_LOSS) exit = true;
        else if (peak >= TRAIL_ARM && gain <= peak - Math.max(TRAIL_GAP, peak * 0.3)) exit = true;
        else if (reserve >= GRAD_LOCK_RESERVE && gain >= GRAD_LOCK_GAIN) exit = true;
        else if (age >= HARD_TIME_SLOTS) exit = true;
        else if (age >= SOFT_TIME_SLOTS && gain < 0.1) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: `x${++orderSeq}`,
        });
        if (h) h.selling = true;
      }
    }

    // ---- entries: first-crossing candidates touched by this batch ----
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let slotsLeft = freeSlots;
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    if (sizeScale > 0 && slotsLeft > 0) {
      const candidates: { mint: string; score: number; reserve: number }[] = [];
      for (const mint of new Set(touched)) {
        const c = coins.get(mint)!;
        if (c.decided || c.crossedAt === null || held.has(mint)) continue;
        if (slot - c.crossedAt > DECIDE_SLOTS) { c.decided = true; continue; }
        if (c.lastReserve < BAND_LO || c.lastReserve > BAND_HI) continue;
        if (c.created === null || slot - c.created > MAX_AGE_SLOTS) continue;
        if (slot - c.created < MIN_AGE_SLOTS) continue;
        if (c.crossedPrice > 0 && c.lastPrice > c.crossedPrice * (1 + MAX_CROSS_RISE)) continue;
        // Holder concentration: a coin one wallet can rug is not momentum.
        let totalPos = 0;
        const stakes: number[] = [];
        for (const v of c.netTokens.values()) if (v > 0) { stakes.push(v); totalPos += v; }
        if (totalPos <= 0 || stakes.length < MIN_HOLDERS) continue;
        stakes.sort((a, b) => b - a);
        if (stakes[0] / totalPos > MAX_TOP1) continue;
        if (stakes.slice(0, 5).reduce((s, v) => s + v, 0) / totalPos > MAX_TOP5) continue;
        const creatorStake = Math.max(0, c.netTokens.get(c.creator) ?? 0);
        if (creatorStake / totalPos > MAX_CREATOR_SHARE) continue;
        const f750 = flowStats(c, slot, 750);
        const f150 = flowStats(c, slot, 150);
        if (f750.share < MIN_SHARE_750 || f150.share < MIN_SHARE_150) continue;
        if (f750.net <= 0 || f750.buyers < MIN_BUYERS_750 || f750.whale > MAX_WHALE) continue;
        const old = priceAgo(c, slot, 150);
        const vel = old > 0 && c.lastPrice > 0 ? c.lastPrice / old - 1 : 0;
        if (vel > MAX_VEL_150) continue;
        // Rank by flow dominance, then reserve; mint breaks ties.
        candidates.push({ mint, score: f750.share * 100 + f150.share * 10 + c.lastReserve / 100, reserve: c.lastReserve });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (orders.length >= maxOrders || slotsLeft <= 0) break;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const size = Math.min(TARGET_SOL * sizeScale, cap * 0.98);
        if (size < 0.05 || freeCash < size + txSol) continue;
        const id = `b${++orderSeq}`;
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id,
        });
        buyPurpose.set(id, { probe: false, lamports: Math.floor(size * SOL) });
        coins.get(cand.mint)!.decided = true;
        slotsLeft -= 1;
        freeCash -= size + txSol;
      }
    }

    // ---- guardrail probes: late backfill only ----
    const elapsed = slot - firstSlot;
    if (elapsed > PROBE_AFTER_SLOTS && tradedCoins.size < GUARDRAIL_COINS && slotsLeft > 0) {
      const probes: { mint: string; reserve: number }[] = [];
      for (const mint of new Set(touched)) {
        const c = coins.get(mint)!;
        if (held.has(mint) || tradedCoins.has(mint)) continue;
        if (c.lastReserve < 15 || c.lastReserve > 75) continue;
        const f750 = flowStats(c, slot, 750);
        if (f750.share < 0.4 || f750.share > 0.85 || f750.buyers < 3) continue;
        const old = priceAgo(c, slot, 150);
        const vel = old > 0 && c.lastPrice > 0 ? Math.abs(c.lastPrice / old - 1) : 1;
        if (vel > 0.1) continue;
        probes.push({ mint, reserve: c.lastReserve });
      }
      probes.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
      for (const p of probes) {
        if (orders.length >= maxOrders || slotsLeft <= 0) break;
        if (tradedCoins.size + (GUARDRAIL_COINS - tradedCoins.size) <= 0) break;
        const cap = Number(state.maxBuyLamports(p.mint)) / SOL;
        if (cap < PROBE_SOL || freeCash < PROBE_SOL + txSol) continue;
        const id = `p${++orderSeq}`;
        orders.push({
          side: 'buy', mint: p.mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
          max_slippage_bps: 300, client_id: id,
        });
        buyPurpose.set(id, { probe: true, lamports: Math.floor(PROBE_SOL * SOL) });
        slotsLeft -= 1;
        freeCash -= PROBE_SOL + txSol;
        // One probe per batch keeps the backfill spread over time.
        break;
      }
    }

    return orders;
  },
});
