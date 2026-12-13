// Late-flow sniper for Pump.fun Paper Sprint (pumpfun-replay/v2).
// Wait for age >= 12 slots, demand +0.25 SOL net flow in the last 5 slots,
// skip dev-sold coins, exit on +14% / -10% / 9 slots / dev sell.
// Stake 0.1 SOL a coin. Deterministic: no clock, no randomness.
import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy({ ...DEFAULT_PARAMS });

await runBot({ onBatch: (state, batch) => bot.onBatch(state, batch) });
