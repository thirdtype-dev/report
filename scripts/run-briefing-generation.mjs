// Runs the briefing generator and, for source-outage failures only, retries it
// inside the same workflow run while the publication window is still open.
// Automatic re-dispatch after a terminal run stays forbidden; this keeps the
// bounded retry inside one publisher run (see docs/briefing-scheduler-20260908.md).
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSlot } from './briefing-slot.mjs';

// EX_TEMPFAIL: the generator exits with this code when required public source
// evidence was unavailable (provider outage), never for writer/quality/auth errors.
export const RETRYABLE_SOURCE_FAILURE_EXIT_CODE = 75;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 180000;
const MAX_ATTEMPTS_LIMIT = 4;
const MAX_RETRY_DELAY_MS = 300000;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = value === undefined || value === '' ? Number.NaN : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(parsed)));
}

export function slotStillOpenAt(env, at) {
  try {
    resolveSlot({
      tradingDate: env.BRIEFING_TRADING_DATE,
      phase: env.BRIEFING_PHASE,
      asOf: env.BRIEFING_AS_OF,
      delayedDate: env.BRIEFING_DELAYED_PRE_MARKET_DATE,
      now: at
    });
    return true;
  } catch {
    return false;
  }
}

export async function runGenerationWithRetry({
  env = process.env,
  runGenerator,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = () => new Date(),
  log = (message, detail) => console.warn(message, detail)
} = {}) {
  const maxAttempts = boundedInteger(env.BRIEFING_GENERATION_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT);
  const delayMs = boundedInteger(env.BRIEFING_GENERATION_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS, 0, MAX_RETRY_DELAY_MS);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const exitCode = await runGenerator(attempt);
    if (exitCode === 0) return { ok: true, attempts: attempt, exitCode, reason: 'generated' };
    if (exitCode !== RETRYABLE_SOURCE_FAILURE_EXIT_CODE) {
      return { ok: false, attempts: attempt, exitCode, reason: 'non_retryable_failure' };
    }
    if (attempt >= maxAttempts) {
      return { ok: false, attempts: attempt, exitCode, reason: 'source_retry_exhausted' };
    }
    // The next attempt must still start inside the frozen slot's publication window.
    if (!slotStillOpenAt(env, new Date(+now() + delayMs))) {
      return { ok: false, attempts: attempt, exitCode, reason: 'publication_window_closing' };
    }
    log('[market-briefing] source outage; regenerating inside the same run', {
      attempt, nextAttempt: attempt + 1, maxAttempts, delayMs
    });
    await sleep(delayMs);
  }
  return { ok: false, attempts: maxAttempts, exitCode: 1, reason: 'source_retry_exhausted' };
}

function spawnGenerator() {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), 'generate-market-briefing.mjs');
  return new Promise((done) => {
    const child = spawn(process.execPath, [script], { stdio: 'inherit', env: process.env });
    child.on('error', () => done(1));
    child.on('close', (code) => done(Number.isInteger(code) ? code : 1));
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = await runGenerationWithRetry({ runGenerator: spawnGenerator });
  if (!result.ok) {
    console.error('[market-briefing] generation did not complete', { attempts: result.attempts, reason: result.reason });
    process.exit(1);
  }
  if (result.attempts > 1) console.info('[market-briefing] generation recovered after source outage', { attempts: result.attempts });
}
