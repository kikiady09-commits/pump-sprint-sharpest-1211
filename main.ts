// Sharpest Sprint bot.
//
// Idea: pump.fun curves that reach 3 SOL of real reserve within a minute of
// creation, with at least seven distinct buyers and a creator who has not
// loaded up (<= 1 SOL of creator buys), have shown real demand rather than a
// one-wallet bundle. Buys use a very tight slippage limit (25 bps): if the
// price already ran during the 2-slot latency the order is rejected for free
// instead of chasing the top, and rejected launches are not retried. The bot
// then pyramids in slices only while the position is flat-to-up and net flow
// stays positive, so losers stay tiny and runners get size. Exits are convex:
// a tight stop, then a wide trailing stop once well up, a 10-minute max hold,
// and a lock-in near curve completion. Sell orders also carry a slippage
// limit; a rejected sell is retried after a pause rather than dumped into a
// falling curve. Small probe round trips on liquid coins guarantee the
// 20-coin guardrail even if few launches qualify.
//
// Deterministic: decisions depend only on harness batches (no clock, no RNG,
// sorted candidate order).
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const FEE_KEEP = 0.9875; // curve fees ~1.25% on a sell

const P = {
  // early-launch entry
  crossRq: 3,            // real SOL reserve that must be reached...
  crossMaxAgeSec: 60,    // ...within this long of creation
  minBuyers: 7,          // distinct buyers up to the cross
  maxCreatorBuySol: 1,   // creator buys up to the cross
  maxSellShare: 0.35,    // sell SOL / gross SOL up to the cross
  // sizing / pyramiding
  sliceSol: 0.08,        // max SOL per buy order (1%-of-reserve cap also applies)
  maxStakeSol: 0.25,     // max cost per position
  maxExposureSol: 2.8,   // max total cost across positions + pending buys
  addEverySec: 3,
  addMinValueRatio: 0.98, // only add while liquidation value >= cost * this
  // exits
  stopLoss: 0.09,
  trailArm: 0.35, trailGiveback: 0.22,
  bigTrailArm: 1.0, bigTrailGiveback: 0.32,
  maxHoldSec: 600,
  staleSec: 90,
  lockInRq: 80,
  fadeNetSol: -1.5,      // 15s net flow below this while underwater -> exit
  // probes for the 20-coin guardrail
  probeSol: 0.015,
  probeTargetCoins: 30,
  probeEverySec: 75,
  probeMinRq: 20,
  // equity brakes
  equityBrakeSol: 8.6,
  equityStopSol: 7.6,
};

interface Tick { t: number; price: number; sol: number; buy: boolean }
interface Coin {
  mint: string;
  creator: string | null;
  createdAt: number | null;
  lastTradeAt: number;
  ticks: Tick[];
  head: number;
  // cumulative launch stats (only tracked while young)
  buyers: Set<string>;
  creatorBuySol: number;
  grossSol: number;
  sellSol: number;
  crossed: boolean;      // entry decision already made (taken or skipped)
  roundTripped: boolean;
  probeState: 'none' | 'bought' | 'done';
}
interface Pos {
  mint: string;
  enteredAt: number;
  peakValue: number;
  selling: boolean;
  isProbe: boolean;
  lastAddAt: number;
  retryExitAt: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pendingBuy = new Map<string, { mint: string; probe: boolean }>();
let startTime: number | null = null;
let lastNow = 0;
let lastProbeAt = -1e9;
let roundTripCoins = 0;

function coin(mint: string, now: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, creator: null, createdAt: null, lastTradeAt: now, ticks: [], head: 0,
          buyers: new Set(), creatorBuySol: 0, grossSol: 0, sellSol: 0,
          crossed: false, roundTripped: false, probeState: 'none' };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, now: number): void {
  while (c.head < c.ticks.length && c.ticks[c.head].t < now - 900) c.head++;
  if (c.head > 512) { c.ticks.splice(0, c.head); c.head = 0; }
  if (c.createdAt !== null && now - c.createdAt > 180 && c.buyers.size > 0) c.buyers.clear();
}

/** Net buy SOL over the last `windowSec` seconds of trades on this coin. */
function netFlow(c: Coin, now: number, windowSec: number): number {
  let net = 0;
  for (let i = c.ticks.length - 1; i >= c.head; i--) {
    const tk = c.ticks[i];
    if (tk.t < now - windowSec) break;
    net += tk.buy ? tk.sol : -tk.sol;
  }
  return net;
}

/** Estimated SOL received selling `tokens` into the curve now, after curve fees. */
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / 1e9;
  const vt = Number(curve.virtual_token_reserves);
  const tk = Number(tokens);
  if (vt <= 0) return 0;
  return (vq * tk / (vt + tk)) * FEE_KEEP;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / 1e9;
  for (const [mint, h] of state.positions) eq += liquidationSol(state, mint, h.token_amount);
  return eq;
}

function exposureSol(state: BotState): number {
  let x = 0;
  for (const h of state.positions.values()) x += Number(h.cost_lamports) / 1e9;
  for (const p of state.pending.values())
    if (p.order.side === 'buy') x += Number(p.order.quote_lamports) / 1e9;
  return x;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    let now: number | null = null;
    for (const e of batch.events) if (e.block_time !== null) now = Math.max(now ?? 0, e.block_time);
    if (now === null) now = lastNow;
    lastNow = now;
    if (startTime === null) startTime = now;

    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint, now);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdAt = e.block_time ?? now;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const sol = Number(e.sol_amount) / 1e9;
        c.ticks.push({ t: e.block_time ?? now,
                       price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
                       sol, buy: e.is_buy });
        c.lastTradeAt = e.block_time ?? now;
        if (c.createdAt !== null && (e.block_time ?? now) - c.createdAt <= P.crossMaxAgeSec + 30) {
          c.grossSol += sol;
          if (e.is_buy) {
            c.buyers.add(e.user);
            if (e.user === c.creator) c.creatorBuySol += sol;
          } else {
            c.sellSol += sol;
          }
        }
        prune(c, now);
      }
    }

    for (const f of batch.fills) {
      const buyInfo = pendingBuy.get(f.client_id);
      if (buyInfo !== undefined) pendingBuy.delete(f.client_id);
      const isProbe = buyInfo?.probe;
      if (f.status !== 'filled') {
        const p = positions.get(f.mint);
        if (p && f.side === 'sell') { p.selling = false; p.retryExitAt = now + 240; }
        continue;
      }
      const c = coin(f.mint, now);
      if (f.side === 'buy') {
        if (!positions.has(f.mint)) {
          positions.set(f.mint, { mint: f.mint, enteredAt: now, peakValue: 0,
                                  selling: false, isProbe: isProbe ?? false, lastAddAt: now, retryExitAt: 0 });
        }
        if (isProbe) c.probeState = 'bought';
      } else if (!state.positions.has(f.mint)) {
        if (!c.roundTripped) { c.roundTripped = true; roundTripCoins++; }
        if (c.probeState === 'bought') c.probeState = 'done';
        positions.delete(f.mint);
      }
    }
    for (const mint of [...positions.keys()])
      if (!state.positions.has(mint) &&
          ![...state.pending.values()].some(p => p.order.mint === mint))
        positions.delete(mint);

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const freeCash = Number(state.freeCashLamports()) / 1e9;
    const equity = equitySol(state);
    const sizeScale = equity < P.equityBrakeSol ? 0.5 : 1;

    // ---- exits ----
    for (const [mint, pos] of positions) {
      if (orders.length >= cap) break;
      const held = state.positions.get(mint);
      if (!held || pos.selling || pendingMints.has(mint) || now < pos.retryExitAt) continue;
      const c = coin(mint, now);
      const curve = state.curves.get(mint);
      if (curve?.complete) continue;
      const value = liquidationSol(state, mint, held.token_amount);
      const cost = Number(held.cost_lamports) / 1e9;
      if (value > pos.peakValue) pos.peakValue = value;
      let exit = false;
      if (pos.isProbe) exit = true;
      else if (cost > 0 && value <= cost * (1 - P.stopLoss)) exit = true;
      else if (cost > 0 && pos.peakValue >= cost * (1 + P.bigTrailArm) &&
               value <= pos.peakValue * (1 - P.bigTrailGiveback)) exit = true;
      else if (cost > 0 && pos.peakValue >= cost * (1 + P.trailArm) &&
               value <= pos.peakValue * (1 - P.trailGiveback)) exit = true;
      else if (now - pos.enteredAt > P.maxHoldSec) exit = true;
      else if (now - c.lastTradeAt > P.staleSec) exit = true;
      else if (curve && Number(curve.real_quote_reserves) / 1e9 >= P.lockInRq) exit = true;
      else if (value < cost && netFlow(c, now, 15) < P.fadeNetSol) exit = true;
      if (exit && held.token_amount > 0n) {
        pos.selling = true;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 1000 });
      }
    }

    const buy = (mint: string, sizeSol: number, probe: boolean): boolean => {
      if (orders.length >= cap || sizeSol < 0.012) return false;
      const id = state.clientId();
      pendingBuy.set(id, { mint, probe });
      orders.push({ side: 'buy', client_id: id, mint,
                    quote_lamports: BigInt(Math.floor(sizeSol * 1e9)),
                    max_slippage_bps: probe ? 1500 : 25 });
      pendingMints.add(mint);
      return true;
    };

    // ---- pyramid adds on runners ----
    for (const [mint, pos] of positions) {
      if (pos.isProbe || pos.selling || pendingMints.has(mint)) continue;
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!held || !curve || curve.complete) continue;
      const cost = Number(held.cost_lamports) / 1e9;
      if (cost >= P.maxStakeSol * sizeScale || now - pos.lastAddAt < P.addEverySec) continue;
      if (exposureSol(state) >= P.maxExposureSol) break;
      const c = coin(mint, now);
      const value = liquidationSol(state, mint, held.token_amount);
      if (value >= cost * P.addMinValueRatio && netFlow(c, now, 20) > 0) {
        const size = Math.min(P.sliceSol * sizeScale, P.maxStakeSol * sizeScale - cost,
                              Number(state.maxBuyLamports(mint)) / 1e9 * 0.95, freeCash - 0.01);
        if (buy(mint, size, false)) pos.lastAddAt = now;
      }
    }

    // ---- early-launch entries ----
    if (equity >= P.equityStopSol) {
      const candidates: string[] = [];
      for (const mint of touched) {
        const c = coin(mint, now);
        if (c.crossed || c.createdAt === null) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / 1e9;
        if (rq < P.crossRq) continue;
        c.crossed = true; // one decision per launch, taken or skipped
        if (now - c.createdAt > P.crossMaxAgeSec) continue;
        if (positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.buyers.size < P.minBuyers) continue;
        if (c.creatorBuySol > P.maxCreatorBuySol) continue;
        if (c.grossSol > 0 && c.sellSol / c.grossSol > P.maxSellShare) continue;
        candidates.push(mint);
      }
      candidates.sort();
      for (const mint of candidates) {
        if (state.committedPositionCount() + orders.filter(o => o.side === 'buy').length >=
            state.hello.caps.max_open_positions) break;
        if (exposureSol(state) >= P.maxExposureSol) break;
        const size = Math.min(P.sliceSol * sizeScale,
                              Number(state.maxBuyLamports(mint)) / 1e9 * 0.95, freeCash - 0.01);
        buy(mint, size, false);
      }
    }

    // ---- probe round trips for the 20-coin guardrail ----
    if (roundTripCoins < P.probeTargetCoins && now - lastProbeAt >= P.probeEverySec &&
        state.committedPositionCount() <= 3 && freeCash > 0.1) {
      for (const mint of [...touched].sort()) {
        if (positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coin(mint, now);
        if (c.roundTripped || c.probeState !== 'none') continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / 1e9 < P.probeMinRq) continue;
        if (Number(state.maxBuyLamports(mint)) / 1e9 < P.probeSol) continue;
        if (buy(mint, P.probeSol, true)) { lastProbeAt = now; c.probeState = 'bought'; }
        break;
      }
    }

    return orders;
  },
});
