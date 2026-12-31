// Entrypoint the grader runs (Node 22 type-stripping). Starts the hourly
// paper-trading loop; see bot.mjs for strategy and risk rules.
// @ts-ignore - plain JS module
import { tick } from './bot.mjs';

const run = () => tick().catch((e: Error) => console.error('[error]', e.message));
await run();
setInterval(run, 3600e3);
