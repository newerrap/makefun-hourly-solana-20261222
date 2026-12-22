// Cross-sectional momentum + trend/vol filter + trailing stop + cash defence for the
// agent-fun/bars-replay/v1 hourly Solana challenge. Deterministic: no clock, randomness,
// environment, filesystem or network. Paper trading only; no wallet keys or real funds.
//
// Decisions are made on each bar's close and fill at the next bar's open. Sells and buys are
// never sent in the same reply (sell proceeds settle at the next open), so a rebalance that
// sells schedules its buys for the following bar.

import {
  runBars,
  type BarsState,
  type BuyInput,
  type OrderInput,
} from './vendor/makefun-bars.ts';

interface Ind {
  symbol: string;
  close: number;
  ema12: number;
  ema36: number;
  ret6: number;
  ret12: number;
  ret24: number;
  vol: number;
  dd: number;
  score: number;
  len: number;
}

interface PosMeta {
  peak: number;
  entrySeq: number;
}

interface PendingBuys {
  symbols: string[];
  forced: boolean;
}

const MAJORS = new Set(['SOL', 'JITOSOL', 'WETH', 'RAY']);
const MEMECOINS = new Set(['FARTCOIN', 'POPCAT', 'WIF']);

const REBALANCE_EVERY = 6;
const COOLDOWN_BARS = 6;
const MIN_HISTORY = 8;
const EARLY_HISTORY = 4;
const TARGET_WEIGHT_BPS = 2200;
const STRONG_CAP_BPS = 8500;
const WEAK_CAP_BPS = 4500;
const EARLY_WEIGHT_BPS = 1200;
const FORCED_WEIGHT_BPS = 800;
const MIN_ADJUST_FRACTION = 3n; // percent of equity
const IMPACT_LIMIT_BPS = 120n;

const history = new Map<string, number[]>();
const meta = new Map<string, PosMeta>();
const cooldownUntil = new Map<string, number>();
let placedTrades = 0;
let lastRebalanceSeq = -1;
let firstEntryDone = false;
let pendingBuys: PendingBuys | null = null;

function priorOf(symbol: string): number {
  if (symbol === 'SOL' || symbol === 'JITOSOL' || symbol === 'WETH') return 1.05;
  if (symbol === 'RAY') return 1.0;
  return 0.92;
}

function isMeme(symbol: string): boolean {
  return MEMECOINS.has(symbol);
}

function maxSlippage(symbol: string): number {
  return isMeme(symbol) ? 250 : 150;
}

function inCooldown(symbol: string, seq: number): boolean {
  const until = cooldownUntil.get(symbol);
  return until !== undefined && seq < until;
}

function priceOf(state: BarsState, symbol: string): number | null {
  const b = state.latest.get(symbol);
  if (b === undefined) return null;
  const s = state.symbols.get(symbol);
  if (s === undefined) return null;
  return Number(BigInt(b.c)) / Math.pow(10, s.price_scale);
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) {
    e = values[i]! * k + e * (1 - k);
  }
  return e;
}

function retOver(closes: number[], n: number): number {
  const len = closes.length;
  if (len < 2) return 0;
  const k = Math.min(n, len - 1);
  const past = closes[len - 1 - k]!;
  const now = closes[len - 1]!;
  if (!(past > 0)) return 0;
  return now / past - 1;
}

function computeInd(symbol: string): Ind | null {
  const closes = history.get(symbol);
  if (closes === undefined || closes.length < 4) return null;
  const len = closes.length;
  const close = closes[len - 1]!;
  if (!(close > 0) || !Number.isFinite(close)) return null;
  const e12 = ema(closes, 12);
  const e36 = ema(closes, 36);
  const r6 = retOver(closes, 6);
  const r12 = retOver(closes, 12);
  const r24 = retOver(closes, 24);

  const rets: number[] = [];
  const start = Math.max(1, len - 12);
  for (let i = start; i < len; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  let vol = 0;
  if (rets.length >= 1) {
    let mean = 0;
    for (const r of rets) mean += r;
    mean /= rets.length;
    let variance = 0;
    for (const r of rets) variance += (r - mean) * (r - mean);
    vol = Math.sqrt(variance / rets.length);
  }

  const hiStart = Math.max(0, len - 24);
  let high = closes[hiStart]!;
  for (let i = hiStart + 1; i < len; i++) {
    if (closes[i]! > high) high = closes[i]!;
  }
  const dd = high > 0 ? close / high - 1 : 0;

  const raw = (0.5 * r6 + 0.35 * r12 + 0.15 * r24) / (0.02 + vol);
  const score = raw * priorOf(symbol);
  return {
    symbol,
    close,
    ema12: e12,
    ema36: e36,
    ret6: r6,
    ret12: r12,
    ret24: r24,
    vol,
    dd,
    score,
    len,
  };
}

function qualifies(ind: Ind, seq: number): boolean {
  if (inCooldown(ind.symbol, seq)) return false;
  if (!(ind.close > ind.ema36)) return false;
  if (!(ind.ret12 > 0.003)) return false;
  if (!(ind.vol < 0.06)) return false;
  if (!(ind.dd > -0.20)) return false;
  return true;
}

function medianRet12(inds: Map<string, Ind>, symbols: readonly string[]): number {
  const vals: number[] = [];
  for (const sym of symbols) {
    const ind = inds.get(sym);
    if (ind !== undefined) vals.push(ind.ret12);
  }
  if (vals.length === 0) return 0;
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 === 1 ? vals[mid]! : (vals[mid - 1]! + vals[mid]!) / 2;
}

function minTradeUnits(state: BarsState): bigint {
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const fiftyUsdc = 50n * 10n ** quoteScale;
  const onePercent = state.equity / 100n;
  return fiftyUsdc > onePercent ? fiftyUsdc : onePercent;
}

function bpsOf(value: bigint, bps: number): bigint {
  return (value * BigInt(bps)) / 10000n;
}

function buildBuys(
  state: BarsState,
  symbols: readonly string[],
  targetBps: number,
  totalCapBps: number,
  inds: Map<string, Ind>,
  seq: number,
  requireQualify: boolean,
  smallForced: boolean,
): BuyInput[] {
  const equity = state.equity;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTrade = minTradeUnits(state);
  const maxOrders = state.hello.caps.max_orders_per_bar;

  const totalCap = bpsOf(equity, totalCapBps);
  let invested = 0n;
  for (const [symbol, p] of state.positions) {
    invested += state.value(symbol, p.qty);
  }
  let budget = totalCap > invested ? totalCap - invested : 0n;
  if (state.cash < budget) budget = state.cash;
  if (budget <= 0n) return [];

  const orders: BuyInput[] = [];
  for (const symbol of symbols) {
    if (orders.length >= maxOrders) break;
    if (requireQualify) {
      const ind = inds.get(symbol);
      if (ind === undefined || !qualifies(ind, seq)) continue;
    } else if (inCooldown(symbol, seq)) {
      continue;
    }
    if (state.close(symbol) === null) continue;

    const held = state.positions.get(symbol);
    const current = held !== undefined ? state.value(symbol, held.qty) : 0n;
    const desired = bpsOf(equity, targetBps);
    let delta = desired - current;
    if (delta <= 0n) continue;
    if (current > 0n && delta < (equity * MIN_ADJUST_FRACTION) / 100n) continue;

    const room = (state.weightRoom(symbol) * 98n) / 100n;
    if (room < delta) delta = room;
    if (budget < delta) delta = budget;
    if (delta < minNotional || delta < minTrade) continue;

    const impact = state.impactBps(symbol, delta);
    if (impact === null || impact > IMPACT_LIMIT_BPS) continue;

    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: delta,
      max_slippage_bps: maxSlippage(symbol),
    });
    budget -= delta;
    if (smallForced && orders.length >= 1) break;
  }
  return orders;
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  return {
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: maxSlippage(symbol),
  };
}

function portfolioParams(med: number): { strong: boolean; slots: number; targetBps: number; capBps: number } {
  const strong = med > 0;
  const capBps = strong ? STRONG_CAP_BPS : WEAK_CAP_BPS;
  const slots = strong ? 4 : 3;
  const targetBps = Math.min(TARGET_WEIGHT_BPS, Math.floor(capBps / slots));
  return { strong, slots, targetBps, capBps };
}

await runBars({
  onHello(state) {
    history.clear();
    meta.clear();
    cooldownUntil.clear();
    placedTrades = 0;
    lastRebalanceSeq = -1;
    firstEntryDone = false;
    pendingBuys = null;
    for (const s of state.hello.symbols) history.set(s.symbol, []);
  },

  onBatch(state, batch) {
    const universe = state.hello.symbols.map((s) => s.symbol);

    // 1. Build per-symbol close history (warm-up bars included).
    for (const b of batch.bars) {
      const s = state.symbols.get(b.symbol);
      if (s === undefined) continue;
      const arr = history.get(b.symbol);
      if (arr === undefined) continue;
      const price = Number(BigInt(b.c)) / Math.pow(10, s.price_scale);
      arr.push(price);
    }

    // 2. Count our filled trades (guardrail min_trades).
    for (const f of batch.fills) {
      if (f.status === 'filled') placedTrades++;
    }

    // Warm-up bars are history only; no orders are placed during them.
    if (state.warmingUp) return [];

    // 3. Track peaks since entry and drop closed positions.
    for (const [symbol] of state.positions) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      let m = meta.get(symbol);
      if (m === undefined) {
        m = { peak: price, entrySeq: state.seq };
        meta.set(symbol, m);
      } else if (price > m.peak) {
        m.peak = price;
      }
    }
    for (const symbol of [...meta.keys()]) {
      if (!state.positions.has(symbol)) meta.delete(symbol);
    }

    // 4. Indicators and cross-sectional ranking.
    const inds = new Map<string, Ind>();
    for (const symbol of universe) {
      const ind = computeInd(symbol);
      if (ind !== null) inds.set(symbol, ind);
    }
    const ranked = [...inds.values()].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });
    const rankMap = new Map<string, number>();
    for (let i = 0; i < ranked.length; i++) rankMap.set(ranked[i]!.symbol, i + 1);
    const med = medianRet12(inds, universe);

    // 5. Cash defence: a broad downtrend liquidates everything and holds cash.
    //    Exception: if min_trades is still unreachable near the end, the forced small
    //    rotation below takes priority so the guardrail can be met.
    const scoredSeq = state.seq - state.warmupBars;
    const forceNeeded = scoredSeq >= 44 && placedTrades < 8;
    if (med < -0.02 && !forceNeeded) {
      pendingBuys = null;
      if (state.positions.size === 0) return [];
      const sells: OrderInput[] = [];
      for (const [symbol, p] of state.positions) sells.push(sellOrder(symbol, p.qty));
      return sells;
    }

    // 6. Hard exits: trailing stop, hard stop vs cost, trend break, rank-out.
    const exitSells: OrderInput[] = [];
    const cooldownMarks: { symbol: string; bars: number }[] = [];
    for (const [symbol, p] of state.positions) {
      const ind = inds.get(symbol);
      const price = priceOf(state, symbol);
      const m = meta.get(symbol);
      if (price === null || m === undefined) continue;
      const trail = isMeme(symbol) ? 0.09 : 0.07;
      let stopped = false;
      if (m.peak > 0 && price <= m.peak * (1 - trail)) stopped = true;
      const value = state.value(symbol, p.qty);
      if (p.cost > 0n && value * 100n < p.cost * 90n) stopped = true;

      let exit = stopped;
      if (ind !== undefined) {
        if (price < ind.ema36 && ind.ret6 < -0.02) exit = true;
        const rank = rankMap.get(symbol);
        if (rank !== undefined && rank > 5 && ind.ret12 < 0) exit = true;
      }
      if (exit) {
        exitSells.push(sellOrder(symbol, p.qty));
        // Stops cool down for the full 6 bars; trend/rank exits get a shorter 3-bar
        // cooldown so a weak bounce does not immediately re-buy the same falling asset.
        cooldownMarks.push({ symbol, bars: stopped ? COOLDOWN_BARS : 3 });
      }
    }
    if (exitSells.length > 0) {
      for (const mark of cooldownMarks) {
        const until = state.seq + mark.bars;
        const prev = cooldownUntil.get(mark.symbol);
        if (prev === undefined || until > prev) cooldownUntil.set(mark.symbol, until);
      }
      pendingBuys = null;
      return exitSells;
    }

    // 7. Buys scheduled by the previous bar's sells (never in the same reply as a sell).
    if (pendingBuys !== null) {
      const pb = pendingBuys;
      pendingBuys = null;
      if (pb.forced) {
        const orders = buildBuys(
          state,
          pb.symbols,
          FORCED_WEIGHT_BPS,
          FORCED_WEIGHT_BPS,
          inds,
          state.seq,
          false,
          true,
        );
        if (orders.length > 0) return orders;
      } else {
        const orders = buildBuys(
          state,
          pb.symbols,
          portfolioParams(med).targetBps,
          portfolioParams(med).capBps,
          inds,
          state.seq,
          true,
          false,
        );
        if (orders.length > 0) return orders;
      }
    }

    // 8. Forced small rotation near the end if min_trades is still short.
    if (forceNeeded) {
      if (state.positions.size > 0) {
        let weakest: string | null = null;
        let weakestScore = Infinity;
        for (const [symbol] of state.positions) {
          const ind = inds.get(symbol);
          const score = ind !== undefined ? ind.score : -Infinity;
          if (score < weakestScore) {
            weakestScore = score;
            weakest = symbol;
          }
        }
        if (weakest !== null) {
          const held = new Set(state.positions.keys());
          const candidates = universe.filter(
            (sym) => !held.has(sym) && !inCooldown(sym, state.seq),
          );
          candidates.sort((a, b) => {
            const sa = inds.get(a)?.score ?? -Infinity;
            const sb = inds.get(b)?.score ?? -Infinity;
            if (sb !== sa) return sb - sa;
            return a < b ? -1 : a > b ? 1 : 0;
          });
          const target = candidates[0];
          if (target !== undefined) {
            const p = state.positions.get(weakest)!;
            pendingBuys = { symbols: [target], forced: true };
            return [sellOrder(weakest, p.qty)];
          }
        }
      } else {
        const candidates = universe.filter((sym) => !inCooldown(sym, state.seq));
        candidates.sort((a, b) => {
          const sa = inds.get(a)?.score ?? -Infinity;
          const sb = inds.get(b)?.score ?? -Infinity;
          if (sb !== sa) return sb - sa;
          return a < b ? -1 : a > b ? 1 : 0;
        });
        const target = candidates[0];
        if (target !== undefined) {
          const orders = buildBuys(
            state,
            [target],
            FORCED_WEIGHT_BPS,
            FORCED_WEIGHT_BPS,
            inds,
            state.seq,
            false,
            true,
          );
          if (orders.length > 0) {
            firstEntryDone = true;
            lastRebalanceSeq = state.seq;
            return orders;
          }
        }
      }
    }

    // 9. First entry: after enough history (warm-up counts), or an early small starter
    //    trade at 4 bars when there is no warm-up so min_trades stays reachable.
    if (!firstEntryDone) {
      const histBars = state.seq + 1;
      const early = state.warmupBars === 0 && histBars < MIN_HISTORY;
      if (state.warmupBars > 0) {
        if (histBars < MIN_HISTORY) return [];
      } else if (histBars < EARLY_HISTORY) {
        return [];
      }
      const qualifiers = ranked.filter((ind) => qualifies(ind, state.seq));
      if (qualifiers.length === 0) return [];
      const params = portfolioParams(med);
      const chosen = early
        ? [qualifiers[0]!.symbol]
        : qualifiers.slice(0, params.slots).map((x) => x.symbol);
      const orders = early
        ? buildBuys(state, chosen, EARLY_WEIGHT_BPS, EARLY_WEIGHT_BPS, inds, state.seq, true, true)
        : buildBuys(state, chosen, params.targetBps, params.capBps, inds, state.seq, true, false);
      if (orders.length > 0) {
        firstEntryDone = true;
        lastRebalanceSeq = state.seq;
        return orders;
      }
      return [];
    }

    // 10. Scheduled rebalance, at most every 6 bars after first entry (stops bypass this).
    if (lastRebalanceSeq < 0) lastRebalanceSeq = state.seq;
    if (state.seq - lastRebalanceSeq < REBALANCE_EVERY) return [];

    lastRebalanceSeq = state.seq;
    const params = portfolioParams(med);
    const qualifiers = ranked.filter((ind) => qualifies(ind, state.seq));
    const qualifiedSet = new Set(qualifiers.map((x) => x.symbol));

    // Keep held symbols that still pass the trend/vol filter; rotate out only those that
    // no longer qualify. This avoids selling a healthy holding just because its rank slipped.
    const rotateSells: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (!qualifiedSet.has(symbol)) rotateSells.push(sellOrder(symbol, p.qty));
    }
    if (rotateSells.length > 0) {
      const remaining = state.positions.size - rotateSells.length;
      const capacity = Math.max(0, params.slots - remaining);
      const held = new Set(state.positions.keys());
      const toBuy = qualifiers
        .map((x) => x.symbol)
        .filter((sym) => !held.has(sym))
        .slice(0, capacity);
      pendingBuys = { symbols: toBuy, forced: false };
      return rotateSells;
    }

    const heldQualified = [...state.positions.keys()].filter((sym) => qualifiedSet.has(sym));
    const capacity = Math.max(0, params.slots - state.positions.size);
    const fresh = qualifiers
      .map((x) => x.symbol)
      .filter((sym) => !state.positions.has(sym))
      .slice(0, capacity);
    const desired = [...heldQualified, ...fresh];
    return buildBuys(
      state,
      desired,
      params.targetBps,
      params.capBps,
      inds,
      state.seq,
      true,
      false,
    );
  },
});
