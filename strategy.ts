// Late-flow sniper, written for this entry.
//
// Idea: fresh pump.fun coins are mostly noise and dev rugs in their first
// slots. Wait until a coin is at least `minAge` slots old, then only buy when
// strangers are still pushing real SOL into the curve (net signed flow
// over the last `flowWindow` slots clears `minFlowLamports`) and the dev
// has not sold. Exits are mechanical and fast: take profit, stop loss,
// max hold, or the dev selling — whichever comes first. Small fixed stake,
// many coins, no averaging down, never re-buy a coin we already traded.

import type { Batch, BotState, OrderInput } from './vendor/agentfun-bot.ts';

export interface Params {
  minAge: number; // slots after creation before a coin is eligible
  maxAge: number; // slots after creation after which we stop chasing
  flowWindow: number; // slots of trade flow summed for the entry signal
  minFlowLamports: number; // net signed SOL flow required in that window
  tpBps: number; // take profit, bps over cost
  slBps: number; // stop loss, bps under cost
  maxHold: number; // slots to hold before a time exit
  stakeLamports: number; // fixed buy size
}

export const DEFAULT_PARAMS: Params = {
  minAge: 12,
  maxAge: 60,
  flowWindow: 5,
  minFlowLamports: 250_000_000, // +0.25 SOL net in 5 slots
  tpBps: 1400, // +14%
  slBps: 1000, // -10%
  maxHold: 9,
  stakeLamports: 100_000_000, // 0.1 SOL
};

interface Coin {
  born: number;
  dev: string;
  devSold: boolean;
  flow: { slot: number; signed: bigint; user: string }[];
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const traded = new Set<string>();
  const enteredAt = new Map<string, number>(); // mint -> fill slot
  const selling = new Set<string>(); // sell sent, fill not back yet

  function noteEvents(batch: Batch): Set<string> {
    const devDumped = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, { born: e.slot, dev: e.creator, devSold: false, flow: [] });
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          // First seen mid-life: age unknown, treat as born now so the
          // minAge wait still applies before we can buy it.
          c = { born: e.slot, dev: e.creator, devSold: false, flow: [] };
          coins.set(e.mint, c);
        }
        const amt = BigInt(e.quote_amount);
        c.flow.push({ slot: e.slot, signed: e.is_buy ? amt : -amt, user: e.user });
        if (!e.is_buy && e.user === c.dev) {
          c.devSold = true;
          devDumped.add(e.mint);
        }
      }
    }
    return devDumped;
  }

  function netFlow(c: Coin, slot: number): bigint {
    const from = slot - p.flowWindow;
    let sum = 0n;
    c.flow = c.flow.filter((f) => f.slot > from);
    for (const f of c.flow) sum += f.signed;
    return sum;
  }

  // Mark value of a holding at current curve reserves (pre-fee estimate).
  function markValue(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0n;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  function exits(state: BotState, batch: Batch, devDumped: Set<string>): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, hold] of state.positions) {
      if (selling.has(mint)) continue;
      const since = enteredAt.get(mint);
      const held = since === undefined ? 0 : batch.slot - since;
      const value = markValue(state, mint, hold.token_amount);
      const cost = hold.cost_lamports;
      const hitTp = value * 10_000n >= cost * BigInt(10_000 + p.tpBps);
      const hitSl = value * 10_000n <= cost * BigInt(10_000 - p.slBps);
      if (devDumped.has(mint) || held >= p.maxHold || hitTp || hitSl) {
        selling.add(mint);
        orders.push({
          side: 'sell',
          mint,
          token_amount: hold.token_amount,
          max_slippage_bps: 2000,
        });
      }
    }
    return orders;
  }

  function entries(state: BotState, batch: Batch, room: number): OrderInput[] {
    if (room <= 0) return [];
    const stake = BigInt(p.stakeLamports);
    const fee = state.txFeeLamports();
    const wanted: { mint: string; flow: bigint; size: bigint }[] = [];

    for (const [mint, c] of coins) {
      if (traded.has(mint) || c.devSold) continue;
      if (state.positions.has(mint)) continue;
      const age = batch.slot - c.born;
      if (age < p.minAge || age > p.maxAge) continue;
      const flow = netFlow(c, batch.slot);
      if (flow < BigInt(p.minFlowLamports)) continue;
      // Flow from one wallet is a wash, not demand: want several buyers.
      const buyers = new Set(c.flow.filter((f) => f.signed > 0n).map((f) => f.user));
      if (buyers.size < 12) continue;
      // And a curve with some real SOL already in it, not an empty shell.
      const curve = state.curves.get(mint);
      if (!curve || curve.real_quote_reserves < 20_000_000_000n) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < 10_000_000n) continue; // under the 0.01 SOL round-trip bar
      wanted.push({ mint, flow, size: cap < stake ? cap : stake });
    }

    // Strongest flow first; mint as tiebreak keeps it deterministic.
    wanted.sort((a, b) =>
      a.flow === b.flow ? (a.mint < b.mint ? -1 : 1) : a.flow > b.flow ? -1 : 1,
    );

    const orders: OrderInput[] = [];
    let cash = state.freeCashLamports();
    for (const w of wanted) {
      if (orders.length >= room) break;
      if (cash < w.size + fee) break;
      cash -= w.size + fee;
      traded.add(w.mint);
      orders.push({
        side: 'buy',
        mint: w.mint,
        quote_lamports: w.size,
        max_slippage_bps: 1500,
      });
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled') enteredAt.set(f.mint, f.slot);
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (f.status === 'filled') enteredAt.delete(f.mint);
        }
      }
      const devDumped = noteEvents(batch);
      const orders = exits(state, batch, devDumped);
      const cap = state.hello.caps;
      // One new coin per batch and at most four open at once: the signal
      // fires in clusters, and taking every one just pays fees on the
      // same market move several times over.
      const room = Math.min(
        1,
        cap.max_orders_per_batch - orders.length,
        4 - state.committedPositionCount(),
      );
      orders.push(...entries(state, batch, room));
      return orders.slice(0, cap.max_orders_per_batch);
    },
  };
}
