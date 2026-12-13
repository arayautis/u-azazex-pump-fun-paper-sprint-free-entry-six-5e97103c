// Doorstep Compounding -- pump.fun paper sprint entry (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`: hello, then one batch per slot, each
// answered with orders. Strategy lives in strategy.ts; the wire protocol is
// the kit's SDK shim vendored byte for byte in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
