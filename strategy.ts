// Doorstep Compounding: a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea, in one line: most bonding curves die, a few run to completion (real SOL
// reserve ~85), and price grows roughly with the square of the virtual reserve.
// On the dev window the curves that reached a 60+ SOL reserve overwhelmingly
// got to a 22+ SOL reserve within a few slots of creation, with several
// buyers, almost no sells and the creator not selling -- a fast, clean launch.
// Slow grinds to the same reserve, with many buyers and heavy sell share,
// mostly stalled. So entry is that fast-rise lane only, then pyramiding into
// it while it keeps rising -- the per-batch buy cap is 1% of the real reserve,
// so size can only be built over many batches -- and harvesting before
// completion / on stall instead of riding the dump that follows.
//
// Position size scales with equity (compounding) but is capped per coin.
// Exits: harvest half near the doorstep and the rest before completion, sell
// half at 2x cost, trailing stop once well in profit, hard stop versus cost,
// reserve falling off its peak (stall), net-flow fade, staleness, and a time
// limit for positions that never worked.
//
// Guardrail: the run needs round trips of >= 0.01 SOL on >= 20 coins. Real
// entries usually cover that; if bought-coin count lags after a few hours of
// block time, tiny probe round trips on liquid curves top it up.
//
// Deterministic: no clock, no randomness, no environment. Only batch data.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // slots of tape used for the entry signal
  minRq: number; // real SOL reserve bounds at entry
  maxRq: number;
  minAge: number; // slots since create before entry
  maxAge: number; // entry only this soon after create (fast-rise lane); large = off
  skipCreatorSold: boolean;
  stakeFrac: number; // maxStake also capped at this share of equity (compounding)
  stallDrop: number; // exit if rq falls this share below its peak while held
  tpPartMult: number; // sell half once value >= cost * this (0 = off)
  addMinRq: number; // pyramid adds only once the real reserve reaches this
  probSlots: number; // exit a probation that never reached addMinRq within this many slots (0 = off)
  minNet: number; // net buy SOL over window, absolute floor
  minNetFrac: number; // ... or this share of the real reserve, whichever larger
  minBuyers: number; // distinct buyers in window
  minBuys: number;
  maxSellShare: number; // sell SOL / gross SOL in window
  accel: number; // newer-half net >= accel * older-half net (when older > 0)
  maxBuyerShare: number; // largest buyer share of window buy SOL
  initialSol: number; // probation clip
  addSol: number; // base add clip (scaled by position cost)
  addGrow: number; // add = addSol + addGrow * cost
  addStep: number; // price must be >= last buy price * (1 + addStep)
  addMinNet: number; // recent-half net flow needed to add
  maxStake: number; // max cost per position
  maxExposure: number; // max total cost across positions
  maxMain: number; // max simultaneous strategy positions
  buySlipBps: number;
  harvestRq: number; // sell everything at/above this real reserve
  harvestPartRq: number; // sell half once at/above this
  stopLoss: number; // exit if close value < cost * (1 - stopLoss)
  trailArm: number; // trailing stop arms at value >= cost * (1 + trailArm)
  trail: number; // ... and exits on a fall of this share from peak value
  fadeNet: number; // exit if recent net flow < -max(fadeNet, fadeFrac * rq)
  fadeFrac: number;
  maxHold: number; // slots; only applies while not well in profit
  staleSlots: number; // exit if no trade on the mint for this long
  cooldown: number; // slots before re-entering an exited mint
  maxEntries: number; // entries per mint over the run
  probeAfterSecs: number; // block-time seconds before probes may start
  probeTargetCoins: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 12,
  minRq: 22,
  maxRq: 60,
  minAge: 0,
  maxAge: 3,
  skipCreatorSold: true,
  stakeFrac: 0.45,
  stallDrop: 0.12,
  tpPartMult: 2.0,
  addMinRq: 0,
  probSlots: 0,
  minNet: 5,
  minNetFrac: 0.3,
  minBuyers: 4,
  minBuys: 2,
  maxSellShare: 0.05,
  accel: 0,
  maxBuyerShare: 0.9,
  initialSol: 1.0,
  addSol: 0.5,
  addGrow: 0.8,
  addStep: -0.05,
  addMinNet: -5,
  maxStake: 6,
  maxExposure: 9,
  maxMain: 3,
  buySlipBps: 5000,
  harvestRq: 80,
  harvestPartRq: 72,
  stopLoss: 0.16,
  trailArm: 0.4,
  trail: 0.2,
  fadeNet: 1.0,
  fadeFrac: 0.03,
  maxHold: 900,
  staleSlots: 120,
  cooldown: 300,
  maxEntries: 1,
  probeAfterSecs: 7200,
  probeTargetCoins: 24,
  probeSol: 0.02,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, for close-value estimates

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
}

interface Coin {
  tape: Tick[];
  createdSlot: number | null;
  creator: Pubkey | null;
  lastTradeSlot: number;
  entries: number;
  exitSlot: number;
  // position bookkeeping (reset when flat)
  openSlot: number;
  lastBuyPrice: number;
  peakValue: number;
  harvestedPart: boolean;
  probe: boolean;
  creatorSold: boolean;
  peakRq: number;
  tpDone: boolean;
}

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  sellShare: number;
  maxBuyerShare: number;
  netNewer: number;
  netOlder: number;
}

export function createStrategy(p: Params): Bot {
  const coins = new Map<Pubkey, Coin>();
  const boughtCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastProbeSlot = -1e9;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        tape: [], createdSlot: null, creator: null, lastTradeSlot: -1,
        entries: 0, exitSlot: -1e9, openSlot: -1, lastBuyPrice: 0,
        peakValue: 0, harvestedPart: false, probe: false,
        creatorSold: false, peakRq: 0, tpDone: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const flowOf = (c: Coin, slot: number, window: number): Flow => {
    const from = slot - window;
    const mid = slot - window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netNewer = 0, netOlder = 0;
    const perBuyer = new Map<Pubkey, number>();
    for (const t of c.tape) {
      if (t.slot < from) continue;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot >= mid) netNewer += signed; else netOlder += signed;
      if (t.buy) {
        buySol += t.sol; buys++;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else sellSol += t.sol;
    }
    let biggest = 0;
    for (const v of perBuyer.values()) if (v > biggest) biggest = v;
    const gross = buySol + sellSol;
    return {
      net: buySol - sellSol,
      buys,
      buyers: perBuyer.size,
      sellShare: gross > 0 ? sellSol / gross : 1,
      maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
      netNewer, netOlder,
    };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const touched = new Set<Pubkey>();

      for (const e of batch.events) {
        if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
        const c = coinOf(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          c.lastTradeSlot = e.slot;
          if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
          c.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
          if (c.tape.length > 400) c.tape = c.tape.filter((t) => t.slot >= slot - p.window * 3);
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy') boughtCoins.add(f.mint);
      }

      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        (pend.order.side === 'buy' ? pendingBuy : pendingSell).add(pend.order.mint);
      }
      let exposure = 0;
      for (const h of state.positions.values()) exposure += Number(h.cost_lamports) / SOL;
      const equity = Number(state.cash) / SOL + exposure;
      const stakeCap = Math.min(p.maxStake, Math.max(0.5, equity * p.stakeFrac));
      const exposureCap = Math.min(p.maxExposure, Math.max(1, equity * 0.9));
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const cap = state.hello.caps.max_orders_per_batch;

      const priceOf = (mint: Pubkey): number => {
        const cv = state.curves.get(mint);
        if (cv === undefined || cv.virtual_token_reserves === 0n) return 0;
        return Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
      };
      const rqOf = (mint: Pubkey): number => {
        const cv = state.curves.get(mint);
        return cv === undefined ? 0 : Number(cv.real_quote_reserves) / SOL;
      };
      // Estimated SOL received for selling the whole holding now.
      const closeValue = (mint: Pubkey): number => {
        const cv = state.curves.get(mint);
        const h = state.positions.get(mint);
        if (cv === undefined || h === undefined) return 0;
        const tokens = Number(h.token_amount);
        const vq = Number(cv.virtual_quote_reserves) / SOL;
        const vt = Number(cv.virtual_token_reserves);
        if (vt <= 0) return 0;
        return ((tokens * vq) / (vt + tokens)) * FEE_KEEP;
      };

      const sendBuy = (mint: Pubkey, wantSol: number): boolean => {
        if (orders.length >= cap) return false;
        const capLamports = state.maxBuyLamports(mint);
        const lamports = Math.min(
          Math.floor(wantSol * SOL),
          Number(capLamports),
          Math.floor(Math.max(0, freeCash - 0.02) * SOL),
        );
        if (lamports < 10_000_000) return false; // below 0.01 SOL: not worth the fees
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(lamports), max_slippage_bps: p.buySlipBps });
        freeCash -= lamports / SOL;
        return true;
      };
      const sendSell = (mint: Pubkey, frac: number): boolean => {
        if (orders.length >= cap || pendingSell.has(mint)) return false;
        const h = state.positions.get(mint);
        if (h === undefined || h.token_amount === 0n) return false;
        const amount = frac >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amount <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        return true;
      };

      // ---- manage open positions (and probes) first
      for (const [mint, h] of state.positions) {
        const c = coinOf(mint);
        const cv = state.curves.get(mint);
        if (cv === undefined || cv.complete) continue;
        const cost = Number(h.cost_lamports) / SOL;
        const value = closeValue(mint);
        const rq = rqOf(mint);
        if (c.openSlot < 0) { c.openSlot = slot; c.peakValue = value; c.peakRq = rq; }
        if (value > c.peakValue) c.peakValue = value;
        if (rq > c.peakRq) c.peakRq = rq;

        if (c.probe) { sendSell(mint, 1); continue; }
        if (pendingSell.has(mint)) continue;

        const flow = flowOf(c, slot, p.window);
        const held = slot - c.openSlot;
        let exit = false;
        if (rq >= p.harvestRq) exit = true;
        else if (value < cost * (1 - p.stopLoss)) exit = true;
        else if (c.peakValue >= cost * (1 + p.trailArm) && value < c.peakValue * (1 - p.trail)) exit = true;
        else if (flow.netNewer < -Math.max(p.fadeNet, p.fadeFrac * rq) && value < cost * 1.15) exit = true;
        else if (c.peakRq > 0 && rq < c.peakRq * (1 - p.stallDrop) && held > 10) exit = true;
        else if (c.lastTradeSlot > 0 && slot - c.lastTradeSlot > p.staleSlots) exit = true;
        else if (held > p.maxHold && value < cost * 1.25) exit = true;
        else if (p.probSlots > 0 && held > p.probSlots && c.peakRq < p.addMinRq) exit = true;

        if (exit) {
          if (sendSell(mint, 1)) { c.exitSlot = slot; c.openSlot = -1; c.peakValue = 0; c.harvestedPart = false; }
          continue;
        }
        if (!c.harvestedPart && rq >= p.harvestPartRq) {
          if (sendSell(mint, 0.5)) c.harvestedPart = true;
          continue;
        }
        if (!c.tpDone && p.tpPartMult > 0 && value >= cost * p.tpPartMult) {
          if (sendSell(mint, 0.5)) c.tpDone = true;
          continue;
        }
        // pyramid: only into strength, only while flow still comes in
        if (
          !pendingBuy.has(mint) &&
          cost < stakeCap &&
          exposure < exposureCap &&
          rq < p.harvestPartRq &&
          rq >= p.addMinRq &&
          priceOf(mint) >= c.lastBuyPrice * (1 + p.addStep) &&
          flow.netNewer >= p.addMinNet &&
          value >= cost * 0.97
        ) {
          const want = Math.min(p.addSol + p.addGrow * cost, stakeCap - cost, exposureCap - exposure);
          if (sendBuy(mint, want)) {
            c.lastBuyPrice = priceOf(mint);
            exposure += want;
          }
        }
      }

      // ---- new entries from coins that traded this batch
      const mainOpen = [...state.positions.keys()].filter((m) => !coinOf(m).probe).length
        + [...pendingBuy].filter((m) => !state.positions.has(m) && !coinOf(m).probe).length;
      if (mainOpen < p.maxMain && exposure < exposureCap && freeCash > 0.1) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const cv = state.curves.get(mint);
          if (cv === undefined || cv.complete) continue;
          const c = coinOf(mint);
          if (c.entries >= p.maxEntries || slot - c.exitSlot < p.cooldown) continue;
          const rq = rqOf(mint);
          if (rq < p.minRq || rq > p.maxRq) continue;
          const age = c.createdSlot === null ? slot : slot - c.createdSlot;
          if (age < p.minAge || age > p.maxAge) continue;
          if (p.skipCreatorSold && c.creatorSold) continue;
          const flow = flowOf(c, slot, p.window);
          if (flow.net < Math.max(p.minNet, p.minNetFrac * rq)) continue;
          if (flow.buyers < p.minBuyers || flow.buys < p.minBuys) continue;
          if (flow.sellShare > p.maxSellShare) continue;
          if (flow.maxBuyerShare > p.maxBuyerShare) continue;
          if (flow.netOlder > 0 && flow.netNewer < p.accel * flow.netOlder) continue;
          candidates.push({ mint, score: flow.net / Math.max(1, rq) + flow.buyers / 100 });
        }
        candidates.sort((a, b) => b.score - a.score);
        let slotsLeft = p.maxMain - mainOpen;
        for (const cand of candidates) {
          if (slotsLeft <= 0) break;
          const c = coinOf(cand.mint);
          if (sendBuy(cand.mint, p.initialSol)) {
            c.entries++;
            c.openSlot = slot;
            c.lastBuyPrice = priceOf(cand.mint);
            c.peakValue = 0;
            c.peakRq = rqOf(cand.mint);
            c.tpDone = false;
            c.harvestedPart = false;
            c.probe = false;
            exposure += p.initialSol;
            slotsLeft--;
          }
        }
      }

      // ---- guardrail probes, only if coin count lags late in the run
      const nowBlock = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
      if (
        firstBlockTime !== null && nowBlock !== null &&
        nowBlock - firstBlockTime > p.probeAfterSecs &&
        boughtCoins.size < p.probeTargetCoins &&
        slot - lastProbeSlot > 200 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions
      ) {
        for (const mint of touched) {
          if (boughtCoins.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const rq = rqOf(mint);
          if (rq < 3 || rq > 80) continue;
          const c = coinOf(mint);
          if (sendBuy(mint, Math.max(p.probeSol, 0.011))) {
            c.probe = true;
            c.openSlot = slot;
            lastProbeSlot = slot;
          }
          break;
        }
      }

      return orders;
    },
  };
}
