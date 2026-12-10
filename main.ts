// Dip-Buy / Mean-Reversion Sniper — pump.fun 6h paper sprint.
// Buys the dip on new mints, deliberately the opposite of buying strength:
// a coin is ARMED when its price first falls >= 20% below its running PEAK
// (with >= 3 trades), then BOUGHT on a later batch only while it still sits
// in the dip band (-35% .. -15% below the peak). Never catch a knife below
// -35%, never buy after it already recovered past -15%.
// Exits (whole position, whichever comes first): take-profit +30% over the
// entry fill, trailing exit (12% below the peak since entry once that peak
// is +20% over entry), stop-loss -15%, or a 6000-slot age exit so capital
// turns over.
//
// Why the peak, not the first-seen (create) price: on a pump.fun bonding
// curve the create price is the floor — a seller can only hand back SOL
// buyers put in, so the price essentially never falls below create (verified
// on the kit dev dataset: 0 of 1222 mints ever fell below their create
// price, while 572 fell >= 20% below their running peak with >= 3 trades).
// A dip measured from create could therefore never trigger. The dip is
// measured from the running peak instead; the idea is unchanged — buy while
// the coin is DOWN from its high, never buy strength — and no surge, hold
// or recovery is required before the buy.
//
// Fully deterministic: every decision is a pure function of replay state.
// All price comparisons are exact bigint cross-multiplications of
// virtual-reserve ratios — no floats anywhere in a threshold.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tuned parameters (bps-style integers; all comparisons exact bigint) ----
const ARM_DROP_BPS = 2000; // arm when price <= peak * (1 - 20%)
const MIN_TRADES_TO_ARM = 3;
const BAND_LOW_BPS = 3500; // never buy below peak * (1 - 35%)
const BAND_HIGH_BPS = 1500; // never buy above peak * (1 - 15%)
const BUY_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL per buy
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: round trips below this do not count toward the 20-coin bar
const MAX_OPEN = 4; // harness allows 5; keep one slot of headroom
const SLIPPAGE_BPS = 2000;
const TP_BPS = 3000; // take-profit +30% over entry fill
const TRAIL_ARM_BPS = 2000; // trailing arms once peak since entry >= entry + 20%
const TRAIL_GIVEBACK_BPS = 1200; // trailing exit 12% below the peak since entry
const SL_BPS = 1500; // stop-loss -15% under entry fill
const MAX_AGE_SLOTS = 6000; // slot-age exit

// A price is a (numerator, denominator) pair of bigints: SOL per token.
// priceA >= priceB * num/den  <=>  aNum * bDen * den >= bNum * aDen * num.
function priceAtLeast(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint, num: bigint, den: bigint): boolean {
  return aNum * bDen * den >= bNum * aDen * num;
}
function priceAtMost(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint, num: bigint, den: bigint): boolean {
  return aNum * bDen * den <= bNum * aDen * num;
}

interface Tracked {
  peakSol: bigint; // virtual SOL reserves at the highest price seen so far
  peakTok: bigint; // virtual token reserves at the highest price seen so far
  armedSeq: number | null; // batch seq where it armed, null until armed
  disqualified: boolean; // left the dip band after arming (knife or recovery)
  bought: boolean; // a buy filled for this mint (never buy twice)
  buyPending: boolean; // a buy is in flight for this mint
}

interface Open {
  entrySol: bigint; // SOL spent on the buy fill (quote_lamports)
  entryTok: bigint; // tokens received on the buy fill
  peakSol: bigint; // virtual SOL reserves at the highest price seen since entry
  peakTok: bigint; // virtual token reserves at the highest price seen since entry
  entrySlot: number; // slot the buy fill resolved at
  sellPending: boolean; // a sell is in flight for this mint
}

const tracked = new Map<string, Tracked>();
const open = new Map<string, Open>();
const buyClientToMint = new Map<string, string>();
const sellClientToMint = new Map<string, string>();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = MAX_OPEN - state.committedPositionCount();

    // --- 1. Fold this batch's fills into our books. ---
    for (const f of batch.fills) {
      if (f.side === 'buy' && buyClientToMint.has(f.client_id)) {
        const mint = buyClientToMint.get(f.client_id)!;
        buyClientToMint.delete(f.client_id);
        const t = tracked.get(mint);
        if (t !== undefined) t.buyPending = false;
        if (f.status === 'filled') {
          if (t !== undefined) t.bought = true;
          open.set(mint, {
            entrySol: BigInt(f.quote_lamports),
            entryTok: BigInt(f.token_amount),
            peakSol: BigInt(f.quote_lamports),
            peakTok: BigInt(f.token_amount),
            entrySlot: f.slot,
            sellPending: false,
          });
        }
        // Rejected / failed: the buy never opened a position, so the coin is
        // released and may be tried again on a later batch while still armed.
      } else if (f.side === 'sell' && sellClientToMint.has(f.client_id)) {
        const mint = sellClientToMint.get(f.client_id)!;
        sellClientToMint.delete(f.client_id);
        if (f.status === 'filled') {
          open.delete(mint);
          const t = tracked.get(mint);
          if (t !== undefined) t.bought = true; // round trip done: never buy again
        } else {
          const o = open.get(mint);
          if (o !== undefined) o.sellPending = false; // retry the exit next batch
        }
      } else if (f.client_id.startsWith('_') && f.side === 'sell' && f.status === 'filled') {
        // Harness close (_complete_ / _flatten_ / _writeoff_): position gone.
        open.delete(f.mint);
        const t = tracked.get(f.mint);
        if (t !== undefined) t.bought = true;
      }
    }

    // --- 2. Track new mints; refresh the running peak; arm / disqualify. ---
    for (const e of batch.events) {
      if (e.event !== 'CreateEvent' && e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      let t = tracked.get(mint);
      if (t === undefined) {
        t = {
          peakSol: BigInt(e.virtual_sol_reserves),
          peakTok: BigInt(e.virtual_token_reserves),
          armedSeq: null,
          disqualified: false,
          bought: false,
          buyPending: false,
        };
        tracked.set(mint, t);
      }
      if (t.bought || t.buyPending || t.disqualified) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const nowSol = curve.virtual_quote_reserves;
      const nowTok = curve.virtual_token_reserves;
      if (nowSol === 0n || nowTok === 0n || t.peakSol === 0n || t.peakTok === 0n) continue;
      // The running peak is the highest price seen so far for this mint.
      if (priceAtLeast(nowSol, nowTok, t.peakSol, t.peakTok, 1n, 1n)) {
        t.peakSol = nowSol;
        t.peakTok = nowTok;
      }
      if (t.armedSeq === null) {
        // Arm: price first <= peak * (1 - 20%) with >= 3 trades — but only
        // while still above the band floor: a first sighting already below
        // -35% of the peak is a knife, not a dip, so it never arms.
        if (
          curve.trades >= MIN_TRADES_TO_ARM &&
          priceAtMost(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(ARM_DROP_BPS), 10000n)
        ) {
          if (priceAtMost(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(BAND_LOW_BPS), 10000n)) {
            t.disqualified = true;
          } else {
            t.armedSeq = batch.seq;
          }
        }
      } else {
        // Armed: leaving the band either way disqualifies the coin for good.
        if (priceAtMost(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(BAND_LOW_BPS), 10000n)) {
          t.disqualified = true; // knife: fell below -35% of the peak
        } else if (priceAtLeast(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(BAND_HIGH_BPS), 10000n)) {
          t.disqualified = true; // recovered past -15% of the peak
        }
      }
    }

    // --- 3. Exits first: sell whole positions on TP / trailing / SL / age. ---
    for (const [mint, pos] of state.positions) {
      const o = open.get(mint);
      if (o === undefined || o.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const nowSol = curve.virtual_quote_reserves;
      const nowTok = curve.virtual_token_reserves;
      if (nowSol === 0n || nowTok === 0n || o.entrySol === 0n || o.entryTok === 0n) continue;
      // Update the peak since entry on every batch the coin is seen.
      if (priceAtLeast(nowSol, nowTok, o.peakSol, o.peakTok, 1n, 1n)) {
        o.peakSol = nowSol;
        o.peakTok = nowTok;
      }
      const takeProfit = priceAtLeast(nowSol, nowTok, o.entrySol, o.entryTok, 10000n + BigInt(TP_BPS), 10000n);
      const stopLoss = priceAtMost(nowSol, nowTok, o.entrySol, o.entryTok, 10000n - BigInt(SL_BPS), 10000n);
      const trailArmed = priceAtLeast(o.peakSol, o.peakTok, o.entrySol, o.entryTok, 10000n + BigInt(TRAIL_ARM_BPS), 10000n);
      const trailing =
        trailArmed && priceAtMost(nowSol, nowTok, o.peakSol, o.peakTok, 10000n - BigInt(TRAIL_GIVEBACK_BPS), 10000n);
      const aged = batch.slot - o.entrySlot >= MAX_AGE_SLOTS;
      if (takeProfit || stopLoss || trailing || aged) {
        const id = state.clientId();
        sellClientToMint.set(id, mint);
        o.sellPending = true;
        const sell: SellInput = {
          side: 'sell',
          client_id: id,
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        };
        orders.push(sell);
      }
    }

    // --- 4. Buys: armed on an earlier batch, still in the dip band vs peak. ---
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'CreateEvent' && e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      const t = tracked.get(mint);
      if (t === undefined || t.armedSeq === null || t.armedSeq >= batch.seq) continue;
      if (t.disqualified || t.bought || t.buyPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const nowSol = curve.virtual_quote_reserves;
      const nowTok = curve.virtual_token_reserves;
      if (nowSol === 0n || nowTok === 0n || t.peakSol === 0n || t.peakTok === 0n) continue;
      // Still inside the dip band: -35% .. -15% below the running peak.
      if (priceAtMost(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(BAND_LOW_BPS), 10000n)) continue;
      if (priceAtLeast(nowSol, nowTok, t.peakSol, t.peakTok, 10000n - BigInt(BAND_HIGH_BPS), 10000n)) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < BUY_LAMPORTS ? cap : BUY_LAMPORTS;
      if (free < amount + tx) continue;
      const id = state.clientId();
      buyClientToMint.set(id, mint);
      t.buyPending = true;
      const buy: BuyInput = { side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS };
      orders.push(buy);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
