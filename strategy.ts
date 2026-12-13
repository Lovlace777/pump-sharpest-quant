import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface SharpestParams {
  qualMinLamports: bigint;
  alphaRqMin: bigint;
  alphaRqMax: bigint;
  maxS1Rq: bigint;
  capSafetyPct: bigint;
  targetQual: number;
}

export const SHARPEST_PARAMS: SharpestParams = {
  qualMinLamports: 10_000_000n,
  alphaRqMin: 52_500_000_000n,
  alphaRqMax: 74_000_000_000n,
  maxS1Rq: 26_000_000_000n,
  capSafetyPct: 97n,
  targetQual: 22,
};

interface FlowSample {
  slot: number;
  isBuy: boolean;
  quote: bigint;
}

interface MintState {
  creator: Pubkey;
  createSlot: number;
  rawVq: bigint;
  rawVt: bigint;
  rawRq: bigint;
  rawRt: bigint;
  offQ: bigint;
  offT: bigint;
  protBps: bigint;
  creaBps: bigint;
  complete: boolean;
  s1Rq: bigint;
  postBuyers: Set<Pubkey>;
  lastDevSellSlot: number;
  maxRq: bigint;
  win: FlowSample[];
  winHead: number;
  slotMark: number;
  slotBuy: bigint;
  slotSell: bigint;
}

interface PosMeta {
  mode: 'alpha' | 'probe';
  entrySlot: number;
  entryRq: bigint;
  peakMtm: bigint;
  tranches: number;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return (amount * bps + BPS - 1n) / BPS;
}

function effReserves(st: MintState): { vq: bigint; vt: bigint; rq: bigint; rt: bigint } {
  let num = 1n;
  let den = 1n;
  if (st.offT > st.rawRt) {
    num = st.rawRt;
    den = st.offT;
  }
  if (st.offQ < 0n && st.rawRq * den < num * -st.offQ) {
    num = st.rawRq;
    den = -st.offQ;
  }
  let q = st.offQ;
  let t = st.offT;
  if (num !== den) {
    q = st.offQ >= 0n ? (st.offQ * num) / den : -((-st.offQ * num) / den);
    t = st.offT >= 0n ? (st.offT * num) / den : -((-st.offT * num) / den);
  }
  return {
    vq: st.rawVq + q,
    vt: st.rawVt - t,
    rq: st.rawRq + q,
    rt: st.rawRt - t,
  };
}

export function createSharpestStrategy(params: SharpestParams = SHARPEST_PARAMS) {
  let maxOpen = 5;
  let maxBps = 100n;
  let maxOrd = 16;
  let txFee = 105_000n;
  let protBps = 95n;
  let creaBps = 30n;

  let firstBt: number | null = null;
  let curBt: number | null = null;

  const mints = new Map<Pubkey, MintState>();
  const openBought = new Map<Pubkey, bigint>();
  const qualDone = new Set<Pubkey>();
  const posMeta = new Map<Pubkey, PosMeta>();
  const alphaTraded = new Set<Pubkey>();
  const probeCooldown = new Map<Pubkey, number>();
  let prevHeld = new Set<Pubkey>();

  const mtmNetSell = (st: MintState, tokens: bigint): bigint => {
    const r = effReserves(st);
    if (tokens <= 0n || r.vt + tokens <= 0n || r.rq <= 0n) return 0n;
    const rawQ = (tokens * r.vq) / (r.vt + tokens);
    const q = rawQ > r.rq ? r.rq : rawQ;
    return q - feeOf(q, st.protBps) - feeOf(q, st.creaBps) - txFee;
  };

  return {
    onHello(state: BotState) {
      maxOpen = state.hello.caps.max_open_positions;
      maxBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      maxOrd = state.hello.caps.max_orders_per_batch;
      txFee = state.txFeeLamports();
      protBps = BigInt(state.hello.fees.protocol_bps_fallback);
      creaBps = BigInt(state.hello.fees.creator_bps_fallback);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const seq = batch.seq;

      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const st = mints.get(f.mint);
        const ql = BigInt(f.quote_lamports);
        const fl = BigInt(f.fee_lamports);
        const tl = BigInt(f.token_amount);
        if (f.side === 'buy') {
          if (st) {
            st.offQ += ql - fl;
            st.offT += tl;
          }
          openBought.set(f.mint, (openBought.get(f.mint) ?? 0n) + ql);
        } else if (st && ql > 0n) {
          st.offQ -= ql + fl;
          st.offT -= tl;
        }
      }

      for (const m of prevHeld) {
        if (!state.positions.has(m)) {
          if ((openBought.get(m) ?? 0n) >= params.qualMinLamports) qualDone.add(m);
          openBought.set(m, 0n);
          posMeta.delete(m);
          probeCooldown.set(m, slot + 120);
        }
      }
      prevHeld = new Set(state.positions.keys());

      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBt === null || e.block_time < firstBt) firstBt = e.block_time;
          if (curBt === null || e.block_time > curBt) curBt = e.block_time;
        }
        const m = e.mint;
        touched.add(m);
        if (e.event === 'CreateEvent') {
          mints.set(m, {
            creator: e.creator,
            createSlot: slot,
            rawVq: BigInt(e.virtual_quote_reserves),
            rawVt: BigInt(e.virtual_token_reserves),
            rawRq: 0n,
            rawRt: BigInt(e.real_token_reserves),
            offQ: 0n,
            offT: 0n,
            protBps,
            creaBps,
            complete: false,
            s1Rq: 0n,
            postBuyers: new Set<Pubkey>(),
            lastDevSellSlot: -999_999,
            maxRq: 0n,
            win: [],
            winHead: 0,
            slotMark: -1,
            slotBuy: 0n,
            slotSell: 0n,
          });
        } else if (e.event === 'TradeEvent') {
          let st = mints.get(m);
          if (!st) {
            st = {
              creator: e.creator,
              createSlot: slot - 10,
              rawVq: 0n,
              rawVt: 0n,
              rawRq: 0n,
              rawRt: 0n,
              offQ: 0n,
              offT: 0n,
              protBps,
              creaBps,
              complete: false,
              s1Rq: 0n,
              postBuyers: new Set<Pubkey>(),
              lastDevSellSlot: -999_999,
              maxRq: 0n,
              win: [],
              winHead: 0,
              slotMark: -1,
              slotBuy: 0n,
              slotSell: 0n,
            };
            mints.set(m, st);
          }
          st.rawVq = BigInt(e.virtual_quote_reserves);
          st.rawVt = BigInt(e.virtual_token_reserves);
          st.rawRq = BigInt(e.real_quote_reserves);
          st.rawRt = BigInt(e.real_token_reserves);
          const fbp = BigInt(e.fee_basis_points);
          if (fbp > 0n) {
            st.protBps = fbp;
            st.creaBps = BigInt(e.creator_fee_basis_points);
          }
          if (st.rawRq > st.maxRq) st.maxRq = st.rawRq;

          const qa = BigInt(e.quote_amount);
          if (st.slotMark !== slot) {
            st.slotMark = slot;
            st.slotBuy = 0n;
            st.slotSell = 0n;
          }
          if (e.is_buy) {
            st.slotBuy += qa;
            if (slot > st.createSlot + 1 && e.user !== st.creator && st.postBuyers.size < 32) {
              st.postBuyers.add(e.user);
            }
          } else {
            st.slotSell += qa;
            if (e.user === st.creator && qa >= 150_000_000n) {
              st.lastDevSellSlot = slot;
            }
          }
          if (slot <= st.createSlot + 1 && st.rawRq > st.s1Rq) st.s1Rq = st.rawRq;

          st.win.push({ slot, isBuy: e.is_buy, quote: qa });
          while (st.winHead < st.win.length && st.win[st.winHead]!.slot < slot - 35) {
            st.winHead += 1;
          }
          if (st.winHead > 64) {
            st.win = st.win.slice(st.winHead);
            st.winHead = 0;
          }
        } else {
          const st = mints.get(m);
          if (st) st.complete = true;
        }
      }

      const pendingBuys = new Set<Pubkey>();
      const pendingSells = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuys.add(po.order.mint);
        else pendingSells.add(po.order.mint);
      }

      let freeCash = state.freeCashLamports();
      const committed = new Set<Pubkey>(state.positions.keys());
      for (const m of pendingBuys) committed.add(m);
      let openSlotsLeft = maxOpen - committed.size;
      const orders: OrderInput[] = [];

      const heldSorted = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const m of heldSorted) {
        if (orders.length >= maxOrd) break;
        const st = mints.get(m);
        if (!st || st.complete || pendingSells.has(m)) continue;
        const pos = state.positions.get(m)!;
        const mtm = mtmNetSell(st, pos.token_amount);
        let meta = posMeta.get(m);
        if (!meta) {
          meta = {
            mode: 'alpha',
            entrySlot: slot,
            entryRq: st.rawRq,
            peakMtm: mtm > pos.cost_lamports ? mtm : pos.cost_lamports,
            tranches: 1,
          };
          posMeta.set(m, meta);
        }
        if (mtm > meta.peakMtm) meta.peakMtm = mtm;

        let shouldExit = false;
        if (meta.mode === 'probe') {
          if (
            slot - meta.entrySlot >= 8 ||
            st.rawRq < (meta.entryRq * 96n) / 100n ||
            st.lastDevSellSlot >= meta.entrySlot
          ) {
            shouldExit = true;
          }
        } else {
          if (
            meta.tranches < 5 &&
            !pendingBuys.has(m) &&
            st.rawRq >= (meta.entryRq * 97n) / 100n &&
            st.rawRq <= 75n * LAMPORTS_PER_SOL &&
            slot - meta.entrySlot <= 35
          ) {
            const eff = effReserves(st);
            const cap = (eff.rq * maxBps * params.capSafetyPct) / (BPS * 100n);
            const avail = freeCash - txFee - 400_000_000n;
            const amt = cap < avail ? cap : avail;
            if (amt >= 12_000_000n && orders.length < maxOrd) {
              orders.push({ side: 'buy', mint: m, quote_lamports: amt, max_slippage_bps: 1800 });
              freeCash -= amt + txFee;
              pendingBuys.add(m);
              meta.tranches += 1;
              continue;
            }
          }

          const trailArmed = meta.peakMtm >= (pos.cost_lamports * 132n) / 100n;
          if (mtm <= (pos.cost_lamports * 68n) / 100n) shouldExit = true;
          else if (trailArmed && mtm <= (meta.peakMtm * 84n) / 100n) shouldExit = true;
          else if (slot - meta.entrySlot >= 900) shouldExit = true;
        }

        if (shouldExit && freeCash >= txFee) {
          orders.push({ side: 'sell', mint: m, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          freeCash -= txFee;
          pendingSells.add(m);
        }
      }

      const touchedSorted = [...touched].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const alphaCands: { net: bigint; mint: Pubkey; st: MintState }[] = [];
      for (const m of touchedSorted) {
        if (committed.has(m) || alphaTraded.has(m)) continue;
        const st = mints.get(m);
        if (!st || st.complete) continue;
        if (st.rawRq < params.alphaRqMin || st.rawRq > params.alphaRqMax) continue;
        if (slot - st.createSlot < 4 || st.s1Rq > params.maxS1Rq) continue;
        if (st.postBuyers.size < 15 || slot - st.lastDevSellSlot <= 5) continue;
        if (st.rawRq < (st.maxRq * 96n) / 100n) continue;
        if (st.slotMark === slot && st.slotBuy <= st.slotSell) continue;

        let wBuy = 0n;
        let wSell = 0n;
        for (let i = st.winHead; i < st.win.length; i++) {
          const s = st.win[i]!;
          if (s.isBuy) wBuy += s.quote;
          else wSell += s.quote;
        }
        if (wBuy <= wSell) continue;
        alphaCands.push({ net: wBuy - wSell, mint: m, st });
      }
      alphaCands.sort((a, b) => (b.net !== a.net ? (b.net > a.net ? 1 : -1) : a.mint < b.mint ? -1 : 1));

      if (alphaCands.length > 0 && openSlotsLeft <= 0) {
        for (const pm of heldSorted) {
          const pmMeta = posMeta.get(pm);
          if (pmMeta?.mode === 'probe' && !pendingSells.has(pm) && orders.length < maxOrd && freeCash >= txFee) {
            orders.push({
              side: 'sell',
              mint: pm,
              token_amount: state.positions.get(pm)!.token_amount,
              max_slippage_bps: 10_000,
            });
            freeCash -= txFee;
            pendingSells.add(pm);
            break;
          }
        }
      }

      for (const c of alphaCands) {
        if (openSlotsLeft <= 0 || orders.length >= maxOrd) break;
        const eff = effReserves(c.st);
        const cap = (eff.rq * maxBps * params.capSafetyPct) / (BPS * 100n);
        const avail = freeCash - txFee - 300_000_000n;
        const amt = cap < avail ? cap : avail;
        if (amt < 12_000_000n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 1800 });
        freeCash -= amt + txFee;
        openSlotsLeft -= 1;
        committed.add(c.mint);
        alphaTraded.add(c.mint);
        posMeta.set(c.mint, {
          mode: 'alpha',
          entrySlot: slot,
          entryRq: c.st.rawRq,
          peakMtm: amt,
          tranches: 1,
        });
      }

      if (qualDone.size < params.targetQual && openSlotsLeft >= 2 && orders.length < maxOrd) {
        const elapsed = curBt !== null && firstBt !== null ? Math.max(0, curBt - firstBt) : seq * 2;
        const wantedNow = Math.min(params.targetQual, 4 + Math.floor(elapsed / 400));
        let activeUnqual = 0;
        for (const pm of committed) if (!qualDone.has(pm)) activeUnqual += 1;

        if (qualDone.size + activeUnqual < wantedNow) {
          const probeCands: { net: bigint; mint: Pubkey; st: MintState }[] = [];
          for (const m of touchedSorted) {
            if (qualDone.has(m) || committed.has(m)) continue;
            if ((probeCooldown.get(m) ?? -1) > slot) continue;
            const st = mints.get(m);
            if (!st || st.complete) continue;
            if (st.rawRq < 2n * LAMPORTS_PER_SOL || st.rawRq > 30n * LAMPORTS_PER_SOL) continue;
            if (st.s1Rq > 22n * LAMPORTS_PER_SOL || slot - st.createSlot < 5) continue;
            if (st.postBuyers.size < 6 || slot - st.lastDevSellSlot <= 15) continue;
            if (
              st.slotMark === slot &&
              st.slotBuy > st.slotSell + 350_000_000n &&
              st.rawRq >= (st.maxRq * 94n) / 100n
            ) {
              probeCands.push({ net: st.slotBuy - st.slotSell, mint: m, st });
            }
          }
          probeCands.sort((a, b) => (b.net !== a.net ? (b.net > a.net ? 1 : -1) : a.mint < b.mint ? -1 : 1));
          for (const c of probeCands) {
            if (openSlotsLeft < 2 || orders.length >= maxOrd || qualDone.size + activeUnqual >= wantedNow) break;
            const eff = effReserves(c.st);
            const cap = (eff.rq * maxBps) / BPS;
            const amt = cap < 12_000_000n ? cap : 12_000_000n;
            if (amt < 11_500_000n || freeCash < amt + txFee + 2_500_000_000n) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 1200 });
            freeCash -= amt + txFee;
            openSlotsLeft -= 1;
            committed.add(c.mint);
            activeUnqual += 1;
            posMeta.set(c.mint, {
              mode: 'probe',
              entrySlot: slot,
              entryRq: c.st.rawRq,
              peakMtm: amt,
              tranches: 1,
            });
          }
        }
      }

      return orders;
    },
  };
}
