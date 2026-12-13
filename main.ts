// Late-flow sniper for Pump.fun Paper Sprint (pumpfun-replay/v2).
// Pass 1 was the pilot default (buy age<=3): dev replay -0.49 SOL over 353 mints.
// Pass 2 (shipped): wait until age>=10, demand +0.2 SOL net flow in the last
// 5 slots, keep fast exits. Dev replay +0.0082 SOL, 25 mints, max DD 0.2%.
// Deterministic: no clock, no randomness, no I/O beyond the replay protocol.
import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy({
  ...DEFAULT_PARAMS,
  minAge: 10,
  maxAge: 200,
  flowWindow: 5,
  minFlowLamports: 200_000_000,
  tpBps: 1500,
  slBps: 1200,
  maxHold: 10,
});

await runBot({ onBatch: (state, batch) => bot.onBatch(state, batch) });
