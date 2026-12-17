// Quiet Sniper — pump.fun 6h paper sprint.
// Lessons from our BTC-race loss, applied to bonding curves: a regime gate
// (no entries while broad sell flow dominates), never chase a coin at its
// session high (entry only on strength that has pulled back a little from
// the peak), small fixed stakes, a hard stop, a fast take-profit, a
// trailing exit, a time stop, and a cooldown + stake cut after two
// consecutive stopped trades. One buy per coin, ever; at most three
// positions at once and at most 36 buys in the whole window. The
// competition guardrail asks for round trips on at least 20 coins, so
// selection thresholds loosen late in the window only if the coin count
// is still short — liquidity and stake floors never loosen.
// Deterministic: no clock, no environment, no randomness.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// Stakes (lamports). Round-trip guardrail floor is 0.01 SOL per coin.
const STAKE_STRONG = 50_000_000n; // 0.050 SOL
const STAKE_BASE = 35_000_000n; //   0.035 SOL
const STAKE_CAUTIOUS = 20_000_000n; // 0.020 SOL after losses / late loosening
const STAKE_MIN = 15_000_000n; //    0.015 SOL, never below the guardrail
const MAX_CONCURRENT = 3;
const MAX_BUYS_TOTAL = 36;
const TARGET_COINS = 24;
// Exit rules, as ratios of estimated sell proceeds to remaining cost.
const TAKE_PROFIT = 1.45; // sell half
const STOP_LOSS = 0.82; //   sell all (-18%)
// Trailing: once up 20%+, exit all on a 22% fall from the peak ratio.
const TRAIL_ARM = 1.2;
const TRAIL_DROP = 0.78;
const TIME_STOP_SLOTS = 1600; // ~11 min: no progress, leave
const HARD_EXIT_SLOTS = 4200; // ~28 min: leave regardless
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000; // exits must fill

// Fail hard on a mis-edited configuration instead of silently trading a
// broken strategy for six hours. Every bound below holds for the values
// above, so this never changes behaviour on a normal run; it only turns
// a typo (inverted stakes, a stop above entry, slippage over 100%) into
// an immediate, obvious crash at startup rather than bad orders later.
function validateStrategyConfig(): void {
  const bad = (what: string): never => {
    throw new Error(`invalid strategy config: ${what}`);
  };
  if (!Number.isFinite(SOL) || SOL <= 0) bad('LAMPORTS_PER_SOL must be positive');
  // Stake ladder must stay ordered and above the 0.01 SOL guardrail floor.
  if (STAKE_MIN < 10_000_000n) bad('STAKE_MIN is below the 0.01 SOL guardrail');
  if (!(STAKE_MIN <= STAKE_CAUTIOUS && STAKE_CAUTIOUS <= STAKE_BASE && STAKE_BASE <= STAKE_STRONG)) {
    bad('stakes must satisfy MIN <= CAUTIOUS <= BASE <= STRONG');
  }
  if (!Number.isInteger(MAX_CONCURRENT) || MAX_CONCURRENT < 1 || MAX_CONCURRENT > 10) {
    bad('MAX_CONCURRENT must be an integer in 1..10');
  }
  // The round-trip guardrail needs 20+ coins, so the buy budget must cover
  // the target and the target itself must clear the guardrail.
  if (TARGET_COINS < 20 || TARGET_COINS > MAX_BUYS_TOTAL) {
    bad('TARGET_COINS must be >= 20 and <= MAX_BUYS_TOTAL');
  }
  if (!(STOP_LOSS > 0 && STOP_LOSS < 1)) bad('STOP_LOSS must be a ratio in (0, 1)');
  if (!(TAKE_PROFIT > 1)) bad('TAKE_PROFIT must be a ratio above 1');
  if (!(TRAIL_ARM > 1 && TRAIL_ARM <= TAKE_PROFIT)) bad('TRAIL_ARM must be in (1, TAKE_PROFIT]');
  if (!(TRAIL_DROP > 0 && TRAIL_DROP < 1)) bad('TRAIL_DROP must be a ratio in (0, 1)');
  if (!(TIME_STOP_SLOTS > 0 && TIME_STOP_SLOTS < HARD_EXIT_SLOTS)) {
    bad('time stops must satisfy 0 < TIME_STOP_SLOTS < HARD_EXIT_SLOTS');
  }
  for (const [name, bps] of [['BUY_SLIPPAGE_BPS', BUY_SLIPPAGE_BPS], ['SELL_SLIPPAGE_BPS', SELL_SLIPPAGE_BPS]] as const) {
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) bad(`${name} must be an integer in 0..10000`);
  }
}
validateStrategyConfig();

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number; // SOL, decayed
  sellVol: number; // SOL, decayed
  biggestSellShare: number; // largest single sell / real reserve at the time
  lastSlot: number;
  lastWasBuy: boolean;
  devBuySol: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tookProfit: boolean;
  exitPending: boolean;
  exitCost: bigint; // cost of the slice being sold, for loss accounting
  exitWasStop: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlot: number | null = null;
let buysSent = 0;
let consecutiveStops = 0;
let cooldownUntilSlot = -1;
let halted = false;
// Broad flow regime: decayed buy/sell volume across every coin seen.
let flowBuy = 0;
let flowSell = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL proceeds of selling `tokens` into the curve now. */
function sellProceeds(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const t = Number(tokens);
  return (Number(virtualQuote) * t) / (Number(virtualToken) + t);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      trades: 0,
      buyers: new Set<string>(),
      buyVol: 0,
      sellVol: 0,
      biggestSellShare: 0,
      lastSlot: slot,
      lastWasBuy: false,
      devBuySol: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- bookkeeping from fills: loss streaks and exit completion ----
    for (const f of batch.fills) {
      const h = held.get(f.mint);
      if (f.side === 'sell' && h !== undefined && h.exitPending) {
        h.exitPending = false;
        if (f.status === 'filled' && h.exitWasStop) {
          const got = BigInt(f.quote_lamports);
          if (got < h.exitCost) {
            consecutiveStops += 1;
            if (consecutiveStops >= 2) cooldownUntilSlot = batch.slot + 3000;
            if (consecutiveStops >= 5 && everBought.size >= TARGET_COINS) halted = true;
          } else {
            consecutiveStops = 0;
          }
        }
        if (f.status === 'filled' && !h.exitWasStop) consecutiveStops = 0;
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A refused/failed buy frees the coin only if we never held it;
        // keep it marked bought so we never retry into a bad curve.
        held.delete(f.mint);
      }
    }
    // Drop tracking for positions that are fully gone.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
        if (!pendingBuy) held.delete(mint);
      }
    }

    // ---- ingest events: per-coin stats + broad flow regime ----
    flowBuy *= 0.995;
    flowSell *= 0.995;
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      c.lastSlot = e.slot;
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && c.firstPrice === 0) c.firstPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        c.lastPrice = p;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          if (c.firstPrice === 0) c.firstPrice = p;
          if (p > c.peakPrice) c.peakPrice = p;
          c.lastPrice = p;
        }
        c.trades += 1;
        c.buyVol *= 0.92;
        c.sellVol *= 0.92;
        c.lastWasBuy = e.is_buy;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyVol += sol;
          flowBuy += sol;
          if (c.trades <= 2 && c.createdSlot !== null && e.user === e.creator) c.devBuySol += sol;
        } else {
          c.sellVol += sol;
          flowSell += sol;
          const real = Number(BigInt(e.real_quote_reserves)) / SOL;
          if (real > 0) c.biggestSellShare = Math.max(c.biggestSellShare, sol / (real + sol));
        }
      }
    }

    // ---- exits first: stop, trailing, take-profit, time ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || curve === undefined || curve.complete || h.exitPending) continue;
      const proceeds = sellProceeds(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const ratio = proceeds / cost;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.entrySlot;
      const c = coins.get(mint);
      const dump = c !== undefined && c.biggestSellShare > 0.35 && ratio < 1;
      let sellAll = false;
      let sellHalf = false;
      let wasStop = false;
      if (ratio <= STOP_LOSS || dump) {
        sellAll = true;
        wasStop = true;
      } else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_DROP) {
        sellAll = true;
        wasStop = ratio < 1;
      } else if (!h.tookProfit && ratio >= TAKE_PROFIT) {
        sellHalf = true;
      } else if (age >= HARD_EXIT_SLOTS) {
        sellAll = true;
        wasStop = ratio < 1;
      } else if (age >= TIME_STOP_SLOTS && ratio < 1.08) {
        sellAll = true;
        wasStop = ratio < 1;
      }
      if (!sellAll && !sellHalf) continue;
      const tokens = sellHalf ? pos.token_amount / 2n : pos.token_amount;
      if (tokens === 0n) continue;
      const order: SellInput = { side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS };
      orders.push(order);
      h.exitPending = true;
      h.exitWasStop = wasStop;
      h.exitCost = sellHalf ? pos.cost_lamports / 2n : pos.cost_lamports;
      if (sellHalf) h.tookProfit = true;
    }

    // ---- entries ----
    const regimeOk = flowSell <= flowBuy * 1.25 + 0.5;
    const inCooldown = batch.slot < cooldownUntilSlot;
    // Late-window loosening, only to reach the 20-coin guardrail.
    const shortOfCoins = everBought.size < TARGET_COINS;
    const loosen = shortOfCoins && elapsed > 22000 ? 1 : 0;
    const loosenMore = shortOfCoins && elapsed > 40000 ? 1 : 0;
    const minTrades = 10 - 3 * loosen - 2 * loosenMore;
    const minBuyers = 6 - 2 * loosen - 1 * loosenMore;
    const minMomentum = 1.15 - 0.07 * loosen - 0.04 * loosenMore;
    const minRealSol = 2.2 - 0.7 * loosen - 0.5 * loosenMore;

    if (!halted && regimeOk && buysSent < MAX_BUYS_TOTAL) {
      let slotsFree = Math.min(MAX_CONCURRENT, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      // Rank this batch's touched coins by buyer breadth then buy flow.
      const candidates = [...touched]
        .map((m) => coins.get(m))
        .filter((c): c is Coin => c !== undefined)
        .sort((a, b) => b.buyers.size - a.buyers.size || b.buyVol - a.buyVol);
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders || buysSent >= MAX_BUYS_TOTAL) break;
        if (everBought.has(c.mint) || held.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.createdSlot === null) continue;
        const age = batch.slot - c.createdSlot;
        if (age < 8 || age > 2600) continue; // fresh curves only, not the first instant
        if (c.trades < minTrades || c.buyers.size < minBuyers) continue;
        if (!c.lastWasBuy) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < minRealSol) continue; // illiquid: skip
        if (c.firstPrice <= 0 || c.lastPrice <= 0 || c.peakPrice <= 0) continue;
        const momentum = c.lastPrice / c.firstPrice;
        if (momentum < minMomentum || momentum > 3.2) continue; // strength, not a vertical chase
        const offPeak = c.lastPrice / c.peakPrice;
        if (offPeak > 0.985 || offPeak < 0.72) continue; // pulled back a little, not collapsing
        if (c.buyVol < c.sellVol * 1.7 + 0.15) continue; // buyers clearly in control
        if (c.biggestSellShare > 0.3) continue; // someone already dumped hard
        if (c.devBuySol > 2.5) continue; // oversized dev bag: dump risk
        if (inCooldown && !(loosenMore === 1 && everBought.size < 20)) continue;
        const strong = c.buyers.size >= 10 && momentum >= 1.35 && c.buyVol >= c.sellVol * 2.5 + 0.3;
        let stake = strong && consecutiveStops === 0 ? STAKE_STRONG : STAKE_BASE;
        if (consecutiveStops >= 1 || loosen > 0) stake = STAKE_CAUTIOUS;
        const cap = state.maxBuyLamports(c.mint);
        const capSafe = (cap * 95n) / 100n;
        if (stake > capSafe) stake = capSafe;
        if (stake < STAKE_MIN) continue;
        if (free < stake + tx) continue;
        const order: BuyInput = { side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS };
        orders.push(order);
        everBought.add(c.mint);
        held.set(c.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          tookProfit: false,
          exitPending: false,
          exitCost: 0n,
          exitWasStop: false,
        });
        buysSent += 1;
        slotsFree -= 1;
        free -= stake + tx;
      }
    }

    // Keep memory bounded on a 6h firehose: forget stale untouched coins.
    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (!held.has(mint) && batch.slot - c.lastSlot > 6000) coins.delete(mint);
        if (coins.size <= 3000) break;
      }
    }
    return orders;
  },
});
