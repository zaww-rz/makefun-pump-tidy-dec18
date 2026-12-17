// Dip-pyramid door-exit bot, wide-field variant, for the pump.fun 6H paper
// trading sprint (agent-fun/replay/v2).
//
// Variant rationale (vs the Dec-17 configuration): this field is large
// (thousands of entries), so a paid place needs a bigger right tail, not a
// better mean — but two more aggressive versions of this variant (earlier
// pyramid, wider trailing door, higher caps) graded far worse on the dev
// window (-0.22 and -0.34 SOL vs -0.017 for the base): stacking cost
// earlier mainly stacked it into collapses, and a wider trailing door let
// the dev winner give its gains back. So the proven entry / pyramid /
// door parameters stay, and the tail is widened only where it cannot hurt
// a collapsing coin: partial take-profit sits higher (4x / 8x instead of
// 3.5x / 7x, so more of a true runner stays invested), the re-entry ban
// after a main exit is longer (25 min, no chasing a coin that just
// ejected us), and the qualification lane targets 22 mints for extra
// guardrail margin in a long field.
//
// Tournament doctrine: the score is the highest forward-6h net PnL that passes the
// guardrails, so this bot optimises the right tail, not the mean — but execution is
// strict: deterministic, no clock / random / network / environment reads, every exit
// is retried until it lands, fees are counted in every valuation, and a position is
// valued at what selling it into the curve would actually return (constant-product
// sell value minus curve fees and the tx fee), never at spot mark-to-market.
//
// Two lanes share the 5-position cap:
//   main  (max 3): broad-inflow dip entries on mid-reserve coins, bought at the
//         per-batch size cap (1% of real reserve); pyramiding only into clear
//         winners, never averaging down; door exits (hard stop, inflow reversal
//         only while not yet a winner, trailing from the sell-value peak once the
//         position is a multiple of cost, partial take-profit at large multiples,
//         time stop). A small winner is never locked to breakeven early — that is
//         how winners leave through the door before the pyramid can build.
//   qual  (max 2): small ~0.0135 SOL round trips rotated over liquid coins so the
//         >=0.01 SOL round trip on >=20 mints guardrail is met with margin.
//
// Time is taken only from event timestamps (and slot spacing between events), so
// the two graded executions see identical inputs and produce identical orders:
// hello -> batch (orders decided per slot) -> done.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const HOUR = 3600;

// ---- main lane entry (broad inflow, shallow dip, mid reserve) ----
const ENTRY_RESERVE_MIN = 1.2 * SOL; // real SOL reserve band: early, not late-stage
const ENTRY_RESERVE_MAX = 6 * SOL;
const WINDOW_SEC = 90; // inflow window
const ENTRY_MIN_UNIQUE_BUYERS = 14; // breadth: many distinct buyers, not one whale
const ENTRY_MIN_BUY_SHARE = 0.68; // buy SOL / (buy + sell SOL) in the window
const ENTRY_MIN_NET_INFLOW = 0.35 * SOL; // net SOL inflow in the window
const ENTRY_MAX_AVG_PER_BUYER = 0.6 * SOL; // average buy per unique buyer cap (whale filter; 0.2 was incompatible with the inflow bar)
const ENTRY_DIP_MIN = 0.85; // price vs recent peak: a dip, not a collapse
const ENTRY_DIP_MAX = 0.99; // ... and not exactly at the peak either
const ENTRY_COOLDOWN_SEC = 25; // per-mint pause between entry attempts
const REENTRY_BAN_SEC = 25 * 60; // after a main exit, leave the coin alone a while
const MAIN_MAX_POSITIONS = 3;
const MAIN_MAX_PER_MINT_COST = 3.5 * SOL;
const MAIN_MAX_TOTAL_COST = 7.5 * SOL;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 10_000; // exits must land; price protection is the retry loop

// ---- pyramid (winners only) ----
const PYRAMID_MIN_RATIO = 1.28; // sell value / cost needed for the first add
const PYRAMID_RATIO_STEP = 0.3; // each further add needs a higher multiple
const PYRAMID_MAX_ADDS = 7;
const PYRAMID_COOLDOWN_SEC = 35;

// ---- door exits ----
const HARD_STOP_RATIO = 0.72; // sell value / cost
const REVERSAL_MAX_BUY_SHARE = 0.4;
const REVERSAL_MIN_NET_OUTFLOW = 0.15 * SOL;
const WINNER_RATIO = 1.25; // at/above this peak, reversal exits no longer apply
const TRAIL_ARM_RATIO = 1.7; // trailing arms once peak sell value is 1.7x cost
const TRAIL_KEEP = 0.65; // exit when sell value falls to 65% of its peak
const TRAIL_KEEP_BIG = 0.7; // tighter once the peak was 4x cost or more
const PARTIAL_1_RATIO = 4; // sell 30% here
const PARTIAL_1_FRACTION = 0.3;
const PARTIAL_2_RATIO = 8; // sell 40% of what remains here
const PARTIAL_2_FRACTION = 0.4;
const TIME_STOP_SEC = 35 * 60; // held this long without winning: leave
const TIME_STOP_MAX_RATIO = 1.2;
const MAX_HOLD_SEC = 170 * 60; // even a winner is harvested eventually
const RESERVE_COLLAPSE = 0.4 * SOL;

// ---- qualification lane ----
const QUAL_BUY_LAMPORTS = 10_500_000n; // 0.0105 SOL, above the 0.01 round-trip bar
const QUAL_TARGET_MINTS = 22; // guardrail is 20; main round trips add margin too
const QUAL_MAX_POSITIONS = 2;
const QUAL_RESERVE_MIN = 5 * SOL; // liquid enough that the cap allows the buy
const QUAL_RESERVE_MAX = 25 * SOL;
const QUAL_MIN_UNIQUE_BUYERS = 10;
const QUAL_MIN_BUY_SHARE = 0.65;
const QUAL_MIN_NET_INFLOW = 0.4 * SOL;
const QUAL_HOLD_SEC = 25;
const QUAL_STOP_RATIO = 0.9;
const QUAL_TAKE_RATIO = 1.1;

// ---- schedule (seconds from the first event timestamp) ----
const MAIN_ENTRY_UNTIL = 5.4 * HOUR;
const QUAL_ENTRY_UNTIL = 5.55 * HOUR;
const FLATTEN_FROM = 5.85 * HOUR;

// ---- equity circuit breaker ----
const EQUITY_HALT_DRAWDOWN = 0.18; // no new main risk after an 18% equity drawdown
const EQUITY_HALT_FLOOR = 6.5 * SOL;

interface WindowTrade {
  t: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  queue: WindowTrade[];
  buySol: number;
  sellSol: number;
  buyers: Map<string, number>; // unique buyers in window -> buy count
  price: number; // virtual quote / virtual token, scaled arbitrarily but consistently
  peakPrice: number;
  peakAt: number;
  lastTradeAt: number;
  lastEntryAttemptAt: number;
  mainExitAt: number;
}

interface PositionMeta {
  lane: 'main' | 'qual';
  openedAt: number;
  adds: number;
  lastBuyAt: number;
  peakValue: number; // peak net sell value, lamports
  peakRatio: number;
  partialsTaken: number;
  exitWanted: boolean; // a full exit is owed; retry every batch until it lands
  buyFilledLamports: number; // total filled buy SOL on this position
}

interface Intent {
  mint: string;
  lane: 'main' | 'qual';
  kind: 'entry' | 'add' | 'exit' | 'partial';
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PositionMeta>();
const intents = new Map<string, Intent>();
const roundTripped = new Set<string>(); // mints with a completed >=0.01 SOL round trip
const boughtEnough = new Set<string>(); // mints whose filled buys reached 0.01 SOL
let t0 = -1;
let now = 0;
let lastSlot = -1;
let orderCounter = 0;
let peakEquity = 0;
let batchCount = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      queue: [],
      buySol: 0,
      sellSol: 0,
      buyers: new Map(),
      price: 0,
      peakPrice: 0,
      peakAt: 0,
      lastTradeAt: 0,
      lastEntryAttemptAt: -1e9,
      mainExitAt: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

function pruneWindow(c: Coin, at: number): void {
  const cutoff = at - WINDOW_SEC;
  let drop = 0;
  while (drop < c.queue.length && c.queue[drop].t < cutoff) {
    const q = c.queue[drop];
    if (q.buy) {
      c.buySol -= q.sol;
      const n = (c.buyers.get(q.user) ?? 1) - 1;
      if (n <= 0) c.buyers.delete(q.user);
      else c.buyers.set(q.user, n);
    } else {
      c.sellSol -= q.sol;
    }
    drop += 1;
  }
  if (drop > 0) c.queue.splice(0, drop);
  if (c.buySol < 0) c.buySol = 0;
  if (c.sellSol < 0) c.sellSol = 0;
}

/** Net lamports selling `tokens` into this curve would return, fees included. */
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vQuote = Number(curve.virtual_quote_reserves);
  const vToken = Number(curve.virtual_token_reserves);
  if (vQuote <= 0 || vToken <= 0) return 0;
  const t = Number(tokens);
  const gross = (vQuote * t) / (vToken + t); // constant-product sell proceeds
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const net = gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
  return net > 0 ? net : 0;
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, holding] of state.positions) total += sellValue(state, mint, holding.token_amount);
  return total;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function laneCount(state: BotState, lane: 'main' | 'qual'): number {
  const mints = new Set<string>();
  for (const mint of state.positions.keys()) if (metas.get(mint)?.lane === lane) mints.add(mint);
  for (const intent of intents.values()) {
    if (intent.lane === lane && intent.kind === 'entry') mints.add(intent.mint);
  }
  return mints.size;
}

function mainCost(state: BotState): number {
  let total = 0;
  for (const [mint, holding] of state.positions) {
    if (metas.get(mint)?.lane === 'main') total += Number(holding.cost_lamports);
  }
  return total;
}

function nextId(kind: string): string {
  orderCounter += 1;
  return `${kind}${orderCounter}`;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchCount += 1;
    // ---- clock: event timestamps only, slot spacing fills silent batches ----
    let batchNow = -1;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > batchNow) batchNow = ts;
    }
    if (t0 < 0 && batchNow > 0) {
      t0 = batchNow;
      now = batchNow;
    } else if (batchNow > 0) {
      now = Math.max(now, batchNow);
    } else if (lastSlot >= 0) {
      now += Math.max(0, batch.slot - lastSlot) * 0.4;
    }
    lastSlot = batch.slot;
    const elapsed = t0 < 0 ? 0 : now - t0;

    // ---- fold fills into position metadata ----
    for (const fill of batch.fills) {
      const intent = intents.get(fill.client_id);
      intents.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const lane = intent?.lane ?? 'main';
        let meta = metas.get(fill.mint);
        if (meta === undefined) {
          meta = {
            lane,
            openedAt: now,
            adds: 0,
            lastBuyAt: now,
            peakValue: 0,
            peakRatio: 0,
            partialsTaken: 0,
            exitWanted: false,
            buyFilledLamports: 0,
          };
          metas.set(fill.mint, meta);
        }
        if (intent?.kind === 'add') meta.adds += 1;
        meta.lastBuyAt = now;
        meta.buyFilledLamports += Number(fill.quote_lamports);
        if (meta.buyFilledLamports >= 10_000_000) boughtEnough.add(fill.mint);
      } else {
        // A sell filled. If the position is gone, the round trip is complete.
        if (!state.positions.has(fill.mint)) {
          if (boughtEnough.has(fill.mint)) roundTripped.add(fill.mint);
          const meta = metas.get(fill.mint);
          if (meta?.lane === 'main') coin(fill.mint).mainExitAt = now;
          metas.delete(fill.mint);
        }
      }
    }
    // Positions closed by the harness (complete / flatten) lose their meta too.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) {
        if (boughtEnough.has(mint) && elapsed >= FLATTEN_FROM) roundTripped.add(mint);
        metas.delete(mint);
      }
    }

    // ---- fold this batch's trades into per-coin inflow windows ----
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const ts = Number(e.timestamp);
      const at = Number.isFinite(ts) && ts > 0 ? ts : now;
      const sol = Number(e.quote_amount);
      pruneWindow(c, at);
      c.queue.push({ t: at, user: e.user, buy: e.is_buy, sol });
      if (e.is_buy) {
        c.buySol += sol;
        c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + 1);
      } else {
        c.sellSol += sol;
      }
      const vToken = Number(e.virtual_token_reserves);
      if (vToken > 0) {
        c.price = Number(e.virtual_quote_reserves) / vToken;
        if (c.price > c.peakPrice || at - c.peakAt > 15 * 60) {
          c.peakPrice = c.price;
          c.peakAt = at;
        }
      }
      c.lastTradeAt = at;
      traded.add(e.mint);
    }
    // Periodic cleanup so dead coins do not accumulate window state.
    if (batchCount % 600 === 0) {
      for (const [mint, c] of coins) {
        if (!state.positions.has(mint) && now - c.lastTradeAt > 20 * 60) coins.delete(mint);
      }
    }

    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const riskHalted =
      peakEquity > 0 && (eq < peakEquity * (1 - EQUITY_HALT_DRAWDOWN) || eq < EQUITY_HALT_FLOOR);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const room = (): boolean => orders.length < maxOrders;

    const pushSell = (mint: string, tokens: bigint, lane: 'main' | 'qual', kind: 'exit' | 'partial'): void => {
      if (!room() || tokens <= 0n) return;
      const id = nextId(kind === 'exit' ? 'x' : 'p');
      intents.set(id, { mint, lane, kind });
      orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      free -= tx;
    };
    const pushBuy = (mint: string, amount: bigint, lane: 'main' | 'qual', kind: 'entry' | 'add'): void => {
      if (!room() || amount <= 0n || free < amount + tx) return;
      // Buys on one mint in one reply share one size cap (1% of real reserve):
      // never let main + qual (or an add) together exceed it.
      let already = 0n;
      for (const o of orders) {
        if (o.side === 'buy' && o.mint === mint) already += BigInt(o.quote_lamports);
      }
      if (already + amount > state.maxBuyLamports(mint)) return;
      const id = nextId(kind === 'entry' ? 'e' : 'a');
      intents.set(id, { mint, lane, kind });
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
    };

    // ---- 1. door exits first: they free slots and stop losses ----
    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      if (meta === undefined) {
        // A position we have no meta for (should not happen): adopt as main.
        metas.set(mint, {
          lane: 'main', openedAt: now, adds: 0, lastBuyAt: now, peakValue: 0,
          peakRatio: 0, partialsTaken: 0, exitWanted: false, buyFilledLamports: Number(holding.cost_lamports),
        });
        continue;
      }
      const value = sellValue(state, mint, holding.token_amount);
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? value / cost : 0;
      if (value > meta.peakValue) meta.peakValue = value;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      if (pendingSide(state, mint, 'sell')) continue; // an exit is already in flight

      if (elapsed >= FLATTEN_FROM) meta.exitWanted = true;

      if (meta.lane === 'qual') {
        const held = now - meta.openedAt;
        if (held >= QUAL_HOLD_SEC || ratio <= QUAL_STOP_RATIO || ratio >= QUAL_TAKE_RATIO) {
          meta.exitWanted = true;
        }
      } else {
        const held = now - meta.openedAt;
        const curve = state.curves.get(mint);
        const reserve = curve === undefined ? 0 : Number(curve.real_quote_reserves);
        if (ratio <= HARD_STOP_RATIO) meta.exitWanted = true;
        if (reserve > 0 && reserve < RESERVE_COLLAPSE && ratio < 1) meta.exitWanted = true;
        // Inflow reversal only while the position has not yet become a winner.
        // Read the last 35 seconds of the window, not the whole 90: the inflow
        // that justified entry must not mask the outflow that ends it.
        if (!meta.exitWanted && meta.peakRatio < WINNER_RATIO && held >= 45) {
          const c = coin(mint);
          pruneWindow(c, now);
          let recentBuy = 0;
          let recentSell = 0;
          for (let i = c.queue.length - 1; i >= 0 && c.queue[i].t >= now - 35; i -= 1) {
            if (c.queue[i].buy) recentBuy += c.queue[i].sol;
            else recentSell += c.queue[i].sol;
          }
          const total = recentBuy + recentSell;
          const buyShare = total > 0 ? recentBuy / total : 1;
          const net = recentBuy - recentSell;
          if (buyShare <= REVERSAL_MAX_BUY_SHARE && net <= -REVERSAL_MIN_NET_OUTFLOW) {
            meta.exitWanted = true;
          }
        }
        // Trailing from the sell-value peak, armed only at a real multiple.
        if (!meta.exitWanted && meta.peakRatio >= TRAIL_ARM_RATIO) {
          const keep = meta.peakRatio >= 4 ? TRAIL_KEEP_BIG : TRAIL_KEEP;
          if (value <= meta.peakValue * keep) meta.exitWanted = true;
        }
        if (held >= TIME_STOP_SEC && ratio < TIME_STOP_MAX_RATIO) meta.exitWanted = true;
        if (held >= MAX_HOLD_SEC) meta.exitWanted = true;
        // Partial take-profit at large multiples; the rest keeps riding.
        if (!meta.exitWanted && meta.partialsTaken === 0 && ratio >= PARTIAL_1_RATIO) {
          meta.partialsTaken = 1;
          const part = (holding.token_amount * BigInt(Math.round(PARTIAL_1_FRACTION * 100))) / 100n;
          pushSell(mint, part, 'main', 'partial');
          continue;
        }
        if (!meta.exitWanted && meta.partialsTaken === 1 && ratio >= PARTIAL_2_RATIO) {
          meta.partialsTaken = 2;
          const part = (holding.token_amount * BigInt(Math.round(PARTIAL_2_FRACTION * 100))) / 100n;
          pushSell(mint, part, 'main', 'partial');
          continue;
        }
      }
      if (meta.exitWanted) pushSell(mint, holding.token_amount, meta.lane, 'exit');
    }

    // ---- 2. pyramid into winners (never average down) ----
    if (elapsed < MAIN_ENTRY_UNTIL && !riskHalted) {
      for (const [mint, holding] of state.positions) {
        const meta = metas.get(mint);
        if (meta === undefined || meta.lane !== 'main' || meta.exitWanted) continue;
        if (meta.adds >= PYRAMID_MAX_ADDS) continue;
        if (now - meta.lastBuyAt < PYRAMID_COOLDOWN_SEC) continue;
        if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
        const cost = Number(holding.cost_lamports);
        if (cost >= MAIN_MAX_PER_MINT_COST) continue;
        if (mainCost(state) >= MAIN_MAX_TOTAL_COST) continue;
        const value = sellValue(state, mint, holding.token_amount);
        const ratio = cost > 0 ? value / cost : 0;
        if (ratio < PYRAMID_MIN_RATIO + PYRAMID_RATIO_STEP * meta.adds) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < 10_000_000n) continue;
        const headroom = BigInt(Math.floor(Math.min(MAIN_MAX_PER_MINT_COST - cost, MAIN_MAX_TOTAL_COST - mainCost(state))));
        pushBuy(mint, cap < headroom ? cap : headroom, 'main', 'add');
      }
    }

    // ---- 3. main entries from this batch's traded coins ----
    if (elapsed < MAIN_ENTRY_UNTIL && !riskHalted && laneCount(state, 'main') < MAIN_MAX_POSITIONS) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve < ENTRY_RESERVE_MIN || reserve > ENTRY_RESERVE_MAX) continue;
        const c = coin(mint);
        if (now - c.lastEntryAttemptAt < ENTRY_COOLDOWN_SEC) continue;
        if (now - c.mainExitAt < REENTRY_BAN_SEC) continue;
        pruneWindow(c, now);
        const unique = c.buyers.size;
        if (unique < ENTRY_MIN_UNIQUE_BUYERS) continue;
        const total = c.buySol + c.sellSol;
        if (total <= 0) continue;
        const buyShare = c.buySol / total;
        const net = c.buySol - c.sellSol;
        if (buyShare < ENTRY_MIN_BUY_SHARE) continue;
        if (net < ENTRY_MIN_NET_INFLOW) continue;
        if (c.buySol / unique > ENTRY_MAX_AVG_PER_BUYER) continue;
        if (c.peakPrice <= 0 || c.price <= 0) continue;
        const dip = c.price / c.peakPrice;
        if (dip < ENTRY_DIP_MIN || dip > ENTRY_DIP_MAX) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < 10_000_000n) continue;
        // Score: net inflow relative to reserve, breadth, and buy share.
        const score = (net / reserve) * 2 + unique / 40 + buyShare;
        candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (laneCount(state, 'main') >= MAIN_MAX_POSITIONS) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        if (mainCost(state) >= MAIN_MAX_TOTAL_COST) break;
        const cap = state.maxBuyLamports(cand.mint);
        coin(cand.mint).lastEntryAttemptAt = now;
        pushBuy(cand.mint, cap, 'main', 'entry');
      }
    }

    // ---- 4. qualification lane: rotate small round trips over liquid coins ----
    const qualDone = roundTripped.size + laneCount(state, 'qual');
    if (elapsed < QUAL_ENTRY_UNTIL && qualDone < QUAL_TARGET_MINTS) {
      const urgent = elapsed > 4 * HOUR && roundTripped.size < 20;
      const qualCap = urgent ? state.hello.caps.max_open_positions - laneCount(state, 'main') : QUAL_MAX_POSITIONS;
      if (laneCount(state, 'qual') < qualCap) {
        const candidates: { mint: string; reserve: number }[] = [];
        for (const mint of traded) {
          if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
          if (orders.some((o) => o.side === 'buy' && o.mint === mint)) continue;
          if (roundTripped.has(mint) || boughtEnough.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves);
          if (reserve < QUAL_RESERVE_MIN || reserve > QUAL_RESERVE_MAX) continue;
          if (state.maxBuyLamports(mint) < QUAL_BUY_LAMPORTS) continue;
          const c = coin(mint);
          pruneWindow(c, now);
          if (!urgent) {
            if (c.buyers.size < QUAL_MIN_UNIQUE_BUYERS) continue;
            const total = c.buySol + c.sellSol;
            if (total <= 0 || c.buySol / total < QUAL_MIN_BUY_SHARE) continue;
            if (c.buySol - c.sellSol < QUAL_MIN_NET_INFLOW) continue;
            // A dip below the recent peak, like a main entry — buying exactly
            // at the peak of a hot coin pays for other people's exit.
            if (c.peakPrice <= 0 || c.price <= 0) continue;
            const dip = c.price / c.peakPrice;
            if (dip < 0.82 || dip > 0.97) continue;
          }
          candidates.push({ mint, reserve });
        }
        candidates.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (laneCount(state, 'qual') >= qualCap) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          pushBuy(cand.mint, QUAL_BUY_LAMPORTS, 'qual', 'entry');
        }
      }
    }

    return orders;
  },
});
