const test = require('node:test');
const assert = require('node:assert/strict');

const preMarketEnv = { BRIEFING_TRADING_DATE: '2026-12-17', BRIEFING_PHASE: 'pre_market' };
const at = (iso) => () => new Date(iso);

test('source outage is regenerated inside the same run and stops on success', async () => {
  const { runGenerationWithRetry, RETRYABLE_SOURCE_FAILURE_EXIT_CODE } = await import('../scripts/run-briefing-generation.mjs');
  const codes = [RETRYABLE_SOURCE_FAILURE_EXIT_CODE, 0];
  const sleeps = [];
  const result = await runGenerationWithRetry({
    env: preMarketEnv,
    runGenerator: async () => codes.shift(),
    sleep: async (ms) => { sleeps.push(ms); },
    now: at('2026-12-17T08:31:00+09:00'),
    log: () => {}
  });
  assert.deepEqual(result, { ok: true, attempts: 2, exitCode: 0, reason: 'generated' });
  assert.deepEqual(sleeps, [180000]);
});

test('writer, quality and other failures are never regenerated', async () => {
  const { runGenerationWithRetry } = await import('../scripts/run-briefing-generation.mjs');
  let runs = 0;
  const result = await runGenerationWithRetry({
    env: preMarketEnv,
    runGenerator: async () => { runs += 1; return 1; },
    sleep: async () => { throw new Error('must_not_sleep'); },
    now: at('2026-12-17T08:31:00+09:00'),
    log: () => {}
  });
  assert.equal(runs, 1);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'non_retryable_failure');
});

test('source retries are bounded and never wait past the pre-market window', async () => {
  const { runGenerationWithRetry, RETRYABLE_SOURCE_FAILURE_EXIT_CODE } = await import('../scripts/run-briefing-generation.mjs');
  let runs = 0;
  const exhausted = await runGenerationWithRetry({
    env: preMarketEnv,
    runGenerator: async () => { runs += 1; return RETRYABLE_SOURCE_FAILURE_EXIT_CODE; },
    sleep: async () => {},
    now: at('2026-12-17T08:31:00+09:00'),
    log: () => {}
  });
  assert.equal(runs, 3);
  assert.equal(exhausted.reason, 'source_retry_exhausted');

  runs = 0;
  const closing = await runGenerationWithRetry({
    env: preMarketEnv,
    runGenerator: async () => { runs += 1; return RETRYABLE_SOURCE_FAILURE_EXIT_CODE; },
    sleep: async () => { throw new Error('must_not_sleep'); },
    now: at('2026-12-17T08:58:00+09:00'),
    log: () => {}
  });
  assert.equal(runs, 1);
  assert.equal(closing.reason, 'publication_window_closing');
});

test('attempt and delay overrides are clamped', async () => {
  const { runGenerationWithRetry, RETRYABLE_SOURCE_FAILURE_EXIT_CODE } = await import('../scripts/run-briefing-generation.mjs');
  let runs = 0;
  const sleeps = [];
  await runGenerationWithRetry({
    env: { BRIEFING_TRADING_DATE: '2026-12-17', BRIEFING_PHASE: 'post_market', BRIEFING_GENERATION_MAX_ATTEMPTS: '99', BRIEFING_GENERATION_RETRY_DELAY_MS: '99999999' },
    runGenerator: async () => { runs += 1; return RETRYABLE_SOURCE_FAILURE_EXIT_CODE; },
    sleep: async (ms) => { sleeps.push(ms); },
    now: at('2026-12-17T16:01:00+09:00'),
    log: () => {}
  });
  assert.equal(runs, 4);
  assert.deepEqual(sleeps, [300000, 300000, 300000]);
});
