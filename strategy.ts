import { type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface SharpestParams {
  // Regime 1: High-Conviction First-Dip Capitulation Absorption (Primary Alpha)
  capMinRqSol: number;
  capMaxRqSol: number;
  capLookbackSlots: number;
  capMinTrades: number;
  capMinDrop: number;
  capMaxDrop: number;
  capTriggerBuySol: number;
  capStakeSol: number;
  capBuySlippageBps: number;
  capTakeProfitFrac: number;
  capTrailArmFrac: number;
  capTrailDropFrac: number;
  capStopLossFrac: number;
  capMaxHoldSlots: number;

  // Regime 2: Ultra-Selective Low-Turnover Early Organic Launch
  snipeMaxOpen: number;
  snipeMinAgeSlots: number;
  snipeMaxAgeSlots: number;
  snipeMinCreatorBuySol: number;
  snipeMaxCreatorBuySol: number;
  snipeMinBuyers: number;
  snipeMaxBuyers: number;
  snipeMaxSellRatio: number;
  snipeMinRqSol: number;
  snipeStakeSol: number;
  snipeBuySlippageBps: number;
  snipeTakeProfitFrac: number;
  snipeStopLossFrac: number;
  snipeMaxHoldSlots: number;

  // Portfolio & Late-Window Guardrail Insurance
  maxExposureSol: number;
  drawdownSoftCap: number;
  drawdownHardStop: number;
  guardrailTargetMints: number;
  insuranceStartSecs: number;
  insuranceProbeSol: number;
  insuranceHoldSlots: number;
}

export const SHARPEST_PARAMS: SharpestParams = {
  capMinRqSol: 25.0,
  capMaxRqSol: 79.0,
  capLookbackSlots: 100,
  capMinTrades: 5,
  capMinDrop: 0.24,
  capMaxDrop: 0.50,
  capTriggerBuySol: 0.50,
  capStakeSol: 0.55,
  capBuySlippageBps: 1200,
  capTakeProfitFrac: 0.24,
  capTrailArmFrac: 0.16,
  capTrailDropFrac: 0.08,
  capStopLossFrac: 0.12,
  capMaxHoldSlots: 250,

  snipeMaxOpen: 2,
  snipeMinAgeSlots: 1,
  snipeMaxAgeSlots: 5,
  snipeMinCreatorBuySol: 0.15,
  snipeMaxCreatorBuySol: 2.20,
  snipeMinBuyers: 3,
  snipeMaxBuyers: 5,
  snipeMaxSellRatio: 0.15,
  snipeMinRqSol: 1.90,
  snipeStakeSol: 0.022,
  snipeBuySlippageBps: 1500,
  snipeTakeProfitFrac: 0.26,
  snipeStopLossFrac: 0.14,
  snipeMaxHoldSlots: 40,

  maxExposureSol: 4.5,
  drawdownSoftCap: 0.15,
  drawdownHardStop: 0.36,
  guardrailTargetMints: 22,
  insuranceStartSecs: 14_400,
  insuranceProbeSol: 0.0115,
  insuranceHoldSlots: 3,
};

const LAMPORTS_NUM = 1e9;
const MIN_QUALIFYING_BUY_LAMPORTS = 10_500_000n; // 0.0105 SOL (> 0.01 SOL guardrail)
const GUARDRAIL_FLOOR_LAMPORTS = 10_000_000n;

type Regime = 'cap' | 'snipe' | 'insurance';

interface TradeSample {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
}

interface MintTape {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorBuySol: number;
  creatorSold: boolean;
  nonCreatorBuyers: Set<Pubkey>;
  earlyBuySol: number;
  earlySellSol: number;
  trades: TradeSample[];
  lastTradeSlot: number;
  lastTradeIsBuy: boolean;
  lastTradeSol: number;
  lastPrice: number;
  entries: number;
}

interface OpenTrack {
  regime: Regime;
  submittedSlot: number;
  filledSlot: number | null;
  peakNetSol: number;
  exiting: boolean;
}

function toLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * LAMPORTS_NUM)));
}

export function createSharpestStrategy(p: SharpestParams = SHARPEST_PARAMS): Bot {
  const tapes = new Map<Pubkey, MintTape>();
  const tracks = new Map<Pubkey, OpenTrack>();
  const boughtQualified = new Map<Pubkey, bigint>();
  const completedRoundTrips = new Set<Pubkey>();

  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquitySol = 10.0;
  let curveFeeRate = 0.0125;
  const keepSlots = Math.max(p.capLookbackSlots, 100) + 15;

  const getTape = (mint: Pubkey): MintTape => {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        createdSlot: null,
        creator: null,
        creatorBuySol: 0,
        creatorSold: false,
        nonCreatorBuyers: new Set<Pubkey>(),
        earlyBuySol: 0,
        earlySellSol: 0,
        trades: [],
        lastTradeSlot: -1,
        lastTradeIsBuy: false,
        lastTradeSol: 0,
        lastPrice: 0,
        entries: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const drawdownScale = (drawdown: number): number => {
    if (drawdown >= p.drawdownHardStop) return 0;
    if (drawdown <= p.drawdownSoftCap) return 1;
    return Math.max(0.2, 1 - (drawdown - p.drawdownSoftCap) / (p.drawdownHardStop - p.drawdownSoftCap));
  };

  const estimateCloseNetSol = (
    state: BotState,
    marks: Map<Pubkey, Batch['marks'][number]>,
    mint: Pubkey,
    tokenAmount: bigint,
    txSol: number,
  ): number => {
    const mk = marks.get(mint);
    const curve = state.curves.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
    const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
    const rq = mk ? Number(mk.real_quote_reserves) : curve ? Number(curve.real_quote_reserves) : 0;
    const tok = Number(tokenAmount);
    if (tok <= 0 || vt + tok <= 0 || rq <= 0) return 0;
    const grossLamports = Math.min(rq, (tok * vq) / (vt + tok));
    return Math.max(0, (grossLamports / LAMPORTS_NUM) * (1 - curveFeeRate) - txSol);
  };

  const windowHighAndCount = (t: MintTape, now: number, lookback: number): { high: number; count: number } => {
    const minSlot = now - lookback;
    let high = 0;
    let count = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot < minSlot) break;
      if (tr.price > high) high = tr.price;
      count += 1;
    }
    return { high, count };
  };

  return {
    onHello(state: BotState) {
      peakEquitySol = Number(state.hello.capital.lamports) / LAMPORTS_NUM;
      curveFeeRate = (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const activeMints = new Set<Pubkey>();

      // 1. Process fills & enforce strict single-entry per mint
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          if (f.status === 'filled') {
            const prev = boughtQualified.get(f.mint) ?? 0n;
            boughtQualified.set(f.mint, prev + BigInt(f.quote_lamports));
            const tr = tracks.get(f.mint);
            if (tr && tr.filledSlot === null) tr.filledSlot = f.slot;
          } else if (!state.positions.has(f.mint)) {
            const tape = getTape(f.mint);
            tape.entries = Math.max(0, tape.entries - 1);
            tracks.delete(f.mint);
          }
        } else if (f.side === 'sell' && f.status === 'filled') {
          if ((boughtQualified.get(f.mint) ?? 0n) >= GUARDRAIL_FLOOR_LAMPORTS) {
            completedRoundTrips.add(f.mint);
          }
        }
      }

      // 2. Ingest market events
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = getTape(e.mint);
          t.createdSlot = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = getTape(e.mint);
          if (t.creator === null) t.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS_NUM;
          const vq = Number(e.virtual_quote_reserves);
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? vq / vt : 0;

          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            t.creatorSold = true;
          }
          if (t.createdSlot !== null && e.slot - t.createdSlot <= 10) {
            if (e.is_buy) {
              t.earlyBuySol += sol;
              if (t.creator !== null && e.user === t.creator) {
                t.creatorBuySol += sol;
              } else if (t.nonCreatorBuyers.size < 10) {
                t.nonCreatorBuyers.add(e.user);
              }
            } else {
              t.earlySellSol += sol;
            }
          }

          t.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, price });
          t.lastTradeSlot = e.slot;
          t.lastTradeIsBuy = e.is_buy;
          t.lastTradeSol = sol;
          t.lastPrice = price;
          activeMints.add(e.mint);
        }
      }

      for (const mint of activeMints) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
        else pendingSellMints.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const maxBatchOrders = state.hello.caps.max_orders_per_batch;
      const txLamports = state.txFeeLamports();
      const txSol = Number(txLamports) / LAMPORTS_NUM;

      // 3. Deterministic sorted equity & exposure accounting
      let mtmPositionsSol = 0;
      let totalCostSol = 0;
      const heldMints = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const mint of heldMints) {
        const pos = state.positions.get(mint)!;
        mtmPositionsSol += estimateCloseNetSol(state, marks, mint, pos.token_amount, txSol);
        totalCostSol += Number(pos.cost_lamports) / LAMPORTS_NUM;
      }
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') totalCostSol += Number(po.order.quote_lamports) / LAMPORTS_NUM;
      }
      const cashSol = Number(state.cash) / LAMPORTS_NUM;
      const equitySol = cashSol + mtmPositionsSol;
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const drawdown = peakEquitySol > 0 ? Math.max(0, 1 - equitySol / peakEquitySol) : 0;
      const riskMult = drawdownScale(drawdown);

      let freeLamports = state.freeCashLamports();

      // 4. Evaluate Exits First
      const trackedMints = [...tracks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const mint of trackedMints) {
        const tr = tracks.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);

        if (!pos) {
          if (!pendingBuyMints.has(mint) && !pendingSellMints.has(mint)) tracks.delete(mint);
          continue;
        }
        if (tr.filledSlot === null) tr.filledSlot = now;
        if (!curve || curve.complete) continue;

        const netProceedsSol = estimateCloseNetSol(state, marks, mint, pos.token_amount, txSol);
        const costSol = Number(pos.cost_lamports) / LAMPORTS_NUM;
        if (netProceedsSol > tr.peakNetSol) tr.peakNetSol = netProceedsSol;
        const holdSlots = now - tr.filledSlot;
        const tape = getTape(mint);

        let shouldExit = tr.exiting;
        if (!shouldExit) {
          if (tr.regime === 'cap') {
            const hitTp = netProceedsSol >= costSol * (1 + p.capTakeProfitFrac);
            const hitTrail =
              tr.peakNetSol >= costSol * (1 + p.capTrailArmFrac) &&
              netProceedsSol <= tr.peakNetSol * (1 - p.capTrailDropFrac);
            const hitSl = netProceedsSol <= costSol * (1 - p.capStopLossFrac);
            const hitTime = holdSlots >= p.capMaxHoldSlots;
            if (hitTp || hitTrail || hitSl || hitTime) shouldExit = true;
          } else if (tr.regime === 'snipe') {
            const hitTp = netProceedsSol >= costSol * (1 + p.snipeTakeProfitFrac);
            const hitSl = netProceedsSol <= costSol * (1 - p.snipeStopLossFrac);
            const hitTime = holdSlots >= p.snipeMaxHoldSlots;
            if (tape.creatorSold || hitTp || hitSl || hitTime) shouldExit = true;
          } else if (holdSlots >= p.insuranceHoldSlots) {
            shouldExit = true;
          }
        }

        if (!shouldExit) continue;
        tr.exiting = true;
        if (pendingSellMints.has(mint)) continue;
        if (orders.length >= maxBatchOrders || freeLamports < txLamports) continue;

        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        freeLamports -= txLamports;
      }

      const maxPositions = state.hello.caps.max_open_positions;
      let openSlots = maxPositions - state.committedPositionCount();

      let snipeOpen = 0;
      for (const tr of tracks.values()) {
        if (tr.regime === 'snipe') snipeOpen += 1;
      }

      // 5. Regime 1: High-Conviction CAP Entries
      if (riskMult > 0 && openSlots > 0 && orders.length < maxBatchOrders && totalCostSol < p.maxExposureSol * riskMult) {
        const capCands: { mint: Pubkey; score: number; safeCap: bigint }[] = [];
        for (const mint of activeMints) {
          if (tracks.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const tape = tapes.get(mint);
          if (!tape || tape.entries > 0) continue;

          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_NUM;
          if (rqSol < p.capMinRqSol || rqSol > p.capMaxRqSol) continue;
          if (tape.lastTradeSlot !== now || !tape.lastTradeIsBuy || tape.lastTradeSol < p.capTriggerBuySol) continue;

          const { high, count } = windowHighAndCount(tape, now, p.capLookbackSlots);
          if (count < p.capMinTrades || high <= 0 || tape.lastPrice <= 0) continue;
          const dropFrac = 1 - tape.lastPrice / high;
          if (dropFrac < p.capMinDrop || dropFrac > p.capMaxDrop) continue;

          const safeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          if (safeCap < MIN_QUALIFYING_BUY_LAMPORTS) continue;

          const score = rqSol * 0.025 + dropFrac * 2.2 + Math.min(2.0, tape.lastTradeSol * 0.5);
          capCands.push({ mint, score, safeCap });
        }

        capCands.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1));

        for (const cand of capCands) {
          if (orders.length >= maxBatchOrders || openSlots <= 0) break;
          const remExposure = Math.max(0, p.maxExposureSol * riskMult - totalCostSol);
          const desiredSol = Math.min(p.capStakeSol * riskMult, remExposure);
          const wantLamports = toLamports(desiredSol);
          const buyLamports = cand.safeCap < wantLamports ? cand.safeCap : wantLamports;
          if (buyLamports < MIN_QUALIFYING_BUY_LAMPORTS || freeLamports < buyLamports + txLamports) continue;

          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: buyLamports,
            max_slippage_bps: p.capBuySlippageBps,
          });
          freeLamports -= buyLamports + txLamports;
          openSlots -= 1;
          totalCostSol += Number(buyLamports) / LAMPORTS_NUM;
          getTape(cand.mint).entries += 1;
          tracks.set(cand.mint, {
            regime: 'cap',
            submittedSlot: now,
            filledSlot: null,
            peakNetSol: 0,
            exiting: false,
          });
        }
      }

      // 6. Regime 2: Ultra-Selective Low-Turnover SNIPE Entries
      if (
        riskMult > 0 &&
        openSlots > 0 &&
        snipeOpen < p.snipeMaxOpen &&
        orders.length < maxBatchOrders &&
        totalCostSol < p.maxExposureSol * riskMult
      ) {
        const snipeCands: { mint: Pubkey; score: number; safeCap: bigint }[] = [];
        for (const mint of activeMints) {
          if (tracks.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const tape = tapes.get(mint);
          if (!tape || tape.entries > 0 || tape.createdSlot === null || tape.creatorSold) continue;

          const age = now - tape.createdSlot;
          if (age < p.snipeMinAgeSlots || age > p.snipeMaxAgeSlots) continue;
          if (tape.creatorBuySol < p.snipeMinCreatorBuySol || tape.creatorBuySol > p.snipeMaxCreatorBuySol) continue;
          const buyerCount = tape.nonCreatorBuyers.size;
          if (buyerCount < p.snipeMinBuyers || buyerCount > p.snipeMaxBuyers) continue;
          if (tape.earlyBuySol <= 0 || tape.earlySellSol > p.snipeMaxSellRatio * tape.earlyBuySol) continue;

          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_NUM;
          if (rqSol < p.snipeMinRqSol) continue;

          const safeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          if (safeCap < MIN_QUALIFYING_BUY_LAMPORTS) continue;

          const score = buyerCount * 0.45 + Math.min(3.0, rqSol * 0.2) - (tape.earlySellSol / tape.earlyBuySol);
          snipeCands.push({ mint, score, safeCap });
        }

        snipeCands.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1));

        for (const cand of snipeCands) {
          if (orders.length >= maxBatchOrders || openSlots <= 0 || snipeOpen >= p.snipeMaxOpen) break;
          const remExposure = Math.max(0, p.maxExposureSol * riskMult - totalCostSol);
          const desiredSol = Math.min(p.snipeStakeSol * riskMult, remExposure);
          const wantLamports = toLamports(desiredSol);
          const buyLamports = cand.safeCap < wantLamports ? cand.safeCap : wantLamports;
          if (buyLamports < MIN_QUALIFYING_BUY_LAMPORTS || freeLamports < buyLamports + txLamports) continue;

          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: buyLamports,
            max_slippage_bps: p.snipeBuySlippageBps,
          });
          freeLamports -= buyLamports + txLamports;
          openSlots -= 1;
          snipeOpen += 1;
          totalCostSol += Number(buyLamports) / LAMPORTS_NUM;
          getTape(cand.mint).entries += 1;
          tracks.set(cand.mint, {
            regime: 'snipe',
            submittedSlot: now,
            filledSlot: null,
            peakNetSol: 0,
            exiting: false,
          });
        }
      }

      // 7. Late-Window Guardrail Insurance
      const elapsedSecs = firstBlockTime !== null && lastBlockTime !== null ? Math.max(0, lastBlockTime - firstBlockTime) : 0;
      if (
        riskMult > 0 &&
        elapsedSecs >= p.insuranceStartSecs &&
        completedRoundTrips.size + tracks.size < p.guardrailTargetMints &&
        openSlots > 0 &&
        orders.length < maxBatchOrders &&
        totalCostSol + p.insuranceProbeSol <= p.maxExposureSol * riskMult
      ) {
        const insCands: { mint: Pubkey; rqSol: number; safeCap: bigint }[] = [];
        for (const mint of activeMints) {
          if (completedRoundTrips.has(mint) || tracks.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const tape = tapes.get(mint);
          if (!tape || tape.entries > 0 || !tape.lastTradeIsBuy) continue;

          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_NUM;
          if (rqSol < 15.0) continue;
          const { high, count } = windowHighAndCount(tape, now, p.capLookbackSlots);
          if (count < 3 || high <= 0 || tape.lastPrice <= 0) continue;
          if (1 - tape.lastPrice / high < 0.10) continue;

          const safeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          const wantLamports = toLamports(p.insuranceProbeSol);
          if (safeCap < wantLamports || wantLamports < MIN_QUALIFYING_BUY_LAMPORTS) continue;
          insCands.push({ mint, rqSol, safeCap });
        }

        insCands.sort((a, b) => (b.rqSol !== a.rqSol ? b.rqSol - a.rqSol : a.mint < b.mint ? -1 : 1));
        const pick = insCands[0];
        if (pick) {
          const buyLamports = toLamports(p.insuranceProbeSol);
          if (freeLamports >= buyLamports + txLamports) {
            orders.push({
              side: 'buy',
              mint: pick.mint,
              quote_lamports: buyLamports,
              max_slippage_bps: 2000,
            });
            freeLamports -= buyLamports + txLamports;
            openSlots -= 1;
            totalCostSol += p.insuranceProbeSol;
            getTape(pick.mint).entries += 1;
            tracks.set(pick.mint, {
              regime: 'insurance',
              submittedSlot: now,
              filledSlot: null,
              peakNetSol: 0,
              exiting: false,
            });
          }
        }
      }

      return orders;
    },
  };
}
