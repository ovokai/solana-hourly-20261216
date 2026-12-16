// Solana hourly bars bot (agent-fun/bars-replay/v1), zero dependencies.
//
// Strategy, in one paragraph: sit in cash while the first 18 hourly bars
// build history, then every 6 bars rank the universe by a momentum score
// (18-bar and 9-bar returns plus distance above a 24-bar EMA) and hold the
// top 4 symbols whose score is positive, topped up toward 24% of equity
// each. Symbols that fall out of the top 4, or whose score turns negative,
// are sold in full; if nothing scores positive the bot holds cash, which is
// how it tries to beat the equal-weight buy-and-hold baseline in a falling
// market while still concentrating in the strongest names in a rising one.
// A late fallback (small diversified basket) guarantees the minimum trade
// count in a window where momentum never turns positive.
//
// Wire protocol: read one JSON line at a time on stdin (hello, then a batch
// per bar, then done), answer every batch with exactly one reply line on
// stdout echoing its seq, carrying that bar's orders. Orders decided on a
// bar fill at the next bar's open; a sell's proceeds cannot fund a buy in
// the same reply, so buys that need sell proceeds are sent one bar later.
// No clock, no randomness, no environment, no files: the same bars always
// produce the same orders.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }
interface AccountMsg { cash_quote_units: string; positions: PositionMsg[]; equity_quote_units: string }
interface HelloMsg {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface BatchMsg { type: 'batch'; seq: number; t: number; bars: BarMsg[]; account: AccountMsg }
interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- strategy constants (chosen by dev backtest, see README) ----
const LOOKBACK = 18;          // bars of history before the first decision
const REBALANCE_EVERY = 6;    // bars between ranking decisions
const TOP_N = 4;              // most symbols held at once
const TARGET_WEIGHT = 0.24;   // per-symbol target, under the 25% cap
const BUY_SLIPPAGE_BPS = 500; // refuse a freak next-open spike on entry
const SELL_SLIPPAGE_BPS = 1000;
const FALLBACK_SEQ = 48;      // if still tradeless here, buy a small basket
const FALLBACK_WEIGHT = 0.03; // per symbol, so ~21% exposure over 7 names
const FALLBACK_EXIT_SEQ = 60; // and sell it again here if momentum stayed dead

// ---- bot state ----
let hello: HelloMsg | null = null;
let warmupBars = 0;
let nextDecisionSeq = LOOKBACK;
let orderCounter = 0;
let ordersSent = 0;
let fallbackBought = false;
const closes = new Map<string, number[]>();       // per-symbol close history
const priceScale = new Map<string, number>();
let pendingBuys: string[] = [];                   // picks to buy on the next bar
let currentPicks: string[] = [];                  // picks from the last decision

function clientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/** Exponential moving average of the last `span` closes (all of them if fewer). */
function ema(xs: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = xs[0];
  for (let i = 1; i < xs.length; i++) value = alpha * xs[i] + (1 - alpha) * value;
  return value;
}

/**
 * Momentum score for one symbol: mostly its 18-bar return, partly its
 * 9-bar return, plus how far price sits above its 24-bar EMA. Positive
 * means an uptrend worth holding; negative means stay in cash.
 */
function momentumScore(xs: number[]): number {
  const last = xs[xs.length - 1];
  const ret18 = last / xs[xs.length - 1 - LOOKBACK] - 1;
  const ret9 = last / xs[xs.length - 1 - LOOKBACK / 2] - 1;
  const trend = last / ema(xs, 24) - 1;
  return 0.6 * ret18 + 0.4 * ret9 + 0.5 * trend;
}

/** Current value of a held position in quote units, at its latest close. */
function positionValue(symbol: string, qty: bigint, account: AccountMsg): bigint {
  const xs = closes.get(symbol);
  if (!xs || xs.length === 0 || qty === 0n) return 0n;
  void account;
  // value = qty / 10^qty_scale * close, expressed in quote units.
  const info = hello!.symbols.find((s) => s.symbol === symbol)!;
  const closeRaw = BigInt(Math.round(xs[xs.length - 1] * 10 ** priceScale.get(symbol)!));
  const numerator = qty * closeRaw * 10n ** BigInt(hello!.capital.quote_scale);
  return numerator / 10n ** BigInt(info.qty_scale + info.price_scale);
}

/**
 * Build buy orders topping each pick up toward TARGET_WEIGHT of equity,
 * limited by cash on hand, the per-symbol weight cap and the order cap.
 * Kept positions already near target are left alone (no churn).
 */
function buyOrders(picks: string[], batch: BatchMsg, weight: number): OrderOut[] {
  const orders: OrderOut[] = [];
  const equity = BigInt(batch.account.equity_quote_units);
  let cash = BigInt(batch.account.cash_quote_units);
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const weightCap = (BigInt(hello!.caps.max_weight_bps) * equity) / 10000n;
  const held = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  for (const symbol of picks) {
    if (orders.length >= hello!.caps.max_orders_per_bar) break;
    const target = BigInt(Math.floor(weight * Number(equity)));
    const have = positionValue(symbol, held.get(symbol) ?? 0n, batch.account);
    let spend = target - have;
    const room = weightCap - have;
    if (spend > room) spend = room;
    if (spend > cash) spend = cash;
    // Only trade a meaningful top-up: at least $100 and the venue minimum.
    if (spend < minNotional || spend < 100_000_000n) continue;
    orders.push({
      side: 'buy', client_id: clientId(), symbol,
      notional_quote_units: spend.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cash -= spend;
  }
  return orders;
}

/** Sell every held symbol that is not in `keep`, in full. */
function sellOrders(keep: string[], batch: BatchMsg): OrderOut[] {
  const orders: OrderOut[] = [];
  for (const p of batch.account.positions) {
    if (keep.includes(p.symbol)) continue;
    if (BigInt(p.qty) === 0n) continue;
    if (orders.length >= hello!.caps.max_orders_per_bar) break;
    orders.push({
      side: 'sell', client_id: clientId(), symbol: p.symbol,
      qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/** Rank the universe and return the positive-score top TOP_N symbols. */
function rankPicks(): string[] {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of hello!.symbols) {
    const xs = closes.get(symbol) ?? [];
    if (xs.length <= LOOKBACK) continue;
    scored.push({ symbol, score: momentumScore(xs) });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, TOP_N).filter((x) => x.score > 0).map((x) => x.symbol);
}

/** Decide the orders for one batch (one bar). */
function decide(batch: BatchMsg): OrderOut[] {
  const seq = batch.seq;
  if (seq < warmupBars) return []; // warm-up bar: build history, never trade

  // Buys queued by the previous bar's decision (they needed sell proceeds).
  if (pendingBuys.length > 0) {
    const picks = pendingBuys;
    pendingBuys = [];
    return buyOrders(picks, batch, TARGET_WEIGHT);
  }

  // Fallback exit: the small basket has done its job, momentum never came.
  if (fallbackBought && currentPicks.length === 0 && seq >= FALLBACK_EXIT_SEQ) {
    fallbackBought = false;
    return sellOrders([], batch);
  }

  if (seq >= nextDecisionSeq) {
    nextDecisionSeq = seq + REBALANCE_EVERY;
    currentPicks = rankPicks();
    const sells = sellOrders(currentPicks, batch);
    if (sells.length > 0) {
      // Entries wait one bar so the sell proceeds are in cash.
      pendingBuys = currentPicks;
      return sells;
    }
    return buyOrders(currentPicks, batch, TARGET_WEIGHT);
  }

  // Fallback entry: no momentum trade has happened by FALLBACK_SEQ, so buy
  // a small equal basket of everything priced. This guarantees the minimum
  // trade count and keeps a little upside participation in a dead window.
  if (!fallbackBought && ordersSent < 8 && seq >= FALLBACK_SEQ
      && batch.account.positions.length === 0) {
    fallbackBought = true;
    const priced = hello!.symbols.map((s) => s.symbol)
      .filter((s) => (closes.get(s) ?? []).length > 0);
    return buyOrders(priced, batch, FALLBACK_WEIGHT);
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as HelloMsg;
      warmupBars = hello.warmup_bars ?? 0;
      if (nextDecisionSeq < warmupBars) nextDecisionSeq = warmupBars;
      for (const s of hello.symbols) {
        closes.set(s.symbol, []);
        priceScale.set(s.symbol, s.price_scale);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as BatchMsg;
      for (const bar of batch.bars) {
        const xs = closes.get(bar.symbol);
        if (xs) xs.push(Number(bar.c) / 10 ** (priceScale.get(bar.symbol) ?? 0));
      }
      const orders = decide(batch);
      ordersSent += orders.length;
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
