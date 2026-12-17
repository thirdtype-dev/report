import { withDeadline } from './briefing-deadline.mjs';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// One-time, individually approved delayed pre-market publications (same-day, before 16:00 KST).
export const APPROVED_DELAYED_PRE_MARKET_DATES = new Set(['2026-10-30', '2026-12-17']);

export function seoulParts(now = new Date()) {
  const iso = new Date(+now + 9 * 3600000).toISOString();
  return { date: iso.slice(0, 10), hour: Number(iso.slice(11, 13)) };
}
export function resolveSlot({ phase = 'pre_market', tradingDate = '', asOf = '', delayedDate = '', now = new Date(), createdAt } = {}) {
  if (!['pre_market', 'post_market'].includes(phase)) throw new Error('invalid_phase');
  const current = seoulParts(now);
  const originalDate = createdAt ? seoulParts(new Date(createdAt)).date : current.date;
  const date = tradingDate || (asOf ? asOf.slice(0, 10) : originalDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new Error('invalid_trading_date');
  if (asOf) {
    const ms = Date.parse(asOf);
    if (phase !== 'post_market' || asOf !== `${date}T16:00:00+09:00` || !Number.isFinite(ms) || ms > +now || +now - ms > 48 * 3600000) throw new Error('invalid_backfill_cutoff');
  } else {
    if (date !== current.date || originalDate !== current.date) throw new Error('delayed_slot_date_mismatch');
    const approvedDelay = APPROVED_DELAYED_PRE_MARKET_DATES.has(delayedDate) && date === delayedDate && phase === 'pre_market' && current.hour >= 9 && current.hour < 16;
    if (!approvedDelay && (phase === 'pre_market' ? current.hour < 8 || current.hour >= 9 : current.hour < 16)) throw new Error('outside_phase_publication_window');
  }
  return { phase, date, key: `briefing:${date}:${phase}` };
}

const scheduledRecoveryCrons = new Set(['50 23 * * 0-4', '20 7 * * 1-5']);
const skippableScheduleErrors = new Set(['outside_phase_publication_window', 'delayed_slot_date_mismatch']);

export async function runBriefingSlotCli({ env = process.env, now, stdout = process.stdout, stderr = process.stderr, fetchImpl = fetch } = {}) {
  let createdAt;
  if (env.GITHUB_TOKEN && env.GITHUB_RUN_ID) {
    createdAt = await withDeadline(async (signal) => {
      const response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`, { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' }, signal });
      if (!response.ok) throw new Error(`run_metadata_http_${response.status}`);
      return (await response.json()).created_at;
    }, 10000);
    if (!createdAt) throw new Error('run_metadata_missing_created_at');
  }
  const phase = env.INPUT_PHASE || (env.SCHEDULE === '20 7 * * 1-5' ? 'post_market' : 'pre_market');
  let slot;
  try {
    slot = resolveSlot({ phase, tradingDate: env.INPUT_TRADING_DATE, asOf: env.BRIEFING_AS_OF, delayedDate: env.BRIEFING_DELAYED_PRE_MARKET_DATE, createdAt, now });
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    if (env.GITHUB_EVENT_NAME === 'schedule' && scheduledRecoveryCrons.has(env.SCHEDULE) && skippableScheduleErrors.has(reason)) {
      stderr.write(`Skipping expired scheduled recovery before publication: ${reason}\n`);
      stdout.write(`should_run=false\nskip_reason=${reason}\n`);
      return;
    }
    throw error;
  }
  const lines = `BRIEFING_PHASE=${slot.phase}\nBRIEFING_TRADING_DATE=${slot.date}\nKRX_CHECK_DATE=${slot.date}\n`;
  if (env.GITHUB_ENV) await appendFile(env.GITHUB_ENV, lines);
  stdout.write(`should_run=true\nphase=${slot.phase}\ntrading_date=${slot.date}\nslot_key=${slot.key}\n`);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await runBriefingSlotCli();

export function delayedPublicationNotice({ phase, date, approvedDate, publishedAt }) {
  if (phase !== 'pre_market' || !APPROVED_DELAYED_PRE_MARKET_DATES.has(date) || approvedDate !== date) return '';
  const local = new Date(Date.parse(publishedAt) + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  return `<p class="delayed-publication">지연 발행 · 정보 기준: ${date} 08:30 KST · 실제 발행 시각: ${local} KST. 장 시작 전 자료를 복구한 리포트이며 현재 장중 상황을 반영하지 않습니다.</p>`;
}
