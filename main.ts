import { runBot } from './vendor/makefun-bot.ts';
import { createSharpestStrategy, SHARPEST_PARAMS } from './strategy.ts';

await runBot(createSharpestStrategy(SHARPEST_PARAMS));
