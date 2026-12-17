import { yahooCloseEvidence } from './briefing-index-close.mjs';
import { krxCashCloseEpoch } from './krx-cash-session.mjs';
import { finalizeEvidenceCopy, finalCopyIssues, stripUnverifiedRates } from './briefing-evidence-boundary.mjs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { withDeadline } from './briefing-deadline.mjs';
import { delayedPublicationNotice } from './briefing-slot.mjs';
import { extractArticles as extractBriefingArticles } from './check-briefing-recovery.mjs';

const OUTPUT_DIR = resolve(process.cwd(), 'public/report');
const DATA_DIR = resolve(OUTPUT_DIR, 'data');
const execFileAsync = promisify(execFile);
const ANALYST_PROVIDER = process.env.ANALYST_PROVIDER ?? 'openrouter';
const ANALYST_MODEL = process.env.ANALYST_MODEL ?? 'deepseek/deepseek-v4-flash';
const OPENCODE_ZEN_BASE_URL = process.env.OPENCODE_ZEN_BASE_URL ?? 'https://opencode.ai/zen/v1';
const PHASE = normalizePhase(process.env.BRIEFING_PHASE);
const BRIEFING_AS_OF = process.env.BRIEFING_AS_OF || null;
const BRIEFING_TRADING_DATE = process.env.BRIEFING_TRADING_DATE || null;
if (BRIEFING_AS_OF && (!/^\d{4}-\d{2}-\d{2}T16:00:00\+09:00$/.test(BRIEFING_AS_OF)
    || !Number.isFinite(Date.parse(BRIEFING_AS_OF)) || PHASE !== 'post_market'
    || Date.parse(BRIEFING_AS_OF) > Date.now()
    || Date.now() - Date.parse(BRIEFING_AS_OF) > 48 * 60 * 60 * 1000)) {
  throw new Error('invalid_briefing_as_of:post_market_within_48_hours_required');
}
const PRE_MARKET_TRADING_DATE = BRIEFING_TRADING_DATE || dateKey(new Date());
const PRE_MARKET_INFORMATION_AS_OF = `${PRE_MARKET_TRADING_DATE}T08:30:00+09:00`;
const INFORMATION_CUTOFF = PHASE === 'pre_market'
  ? PRE_MARKET_INFORMATION_AS_OF
  : BRIEFING_AS_OF;
const INFORMATION_CUTOFF_MS = INFORMATION_CUTOFF ? Date.parse(INFORMATION_CUTOFF) : null;
const PUBLIC_REPORT_URL = process.env.PUBLIC_REPORT_URL ?? 'https://thirdtype-dev.github.io/report/';
const ADSENSE_CLIENT = 'ca-pub-3518959293552717';
const INVESTOR_FLOW_TIMEOUT_MS = Number.parseInt(process.env.INVESTOR_FLOW_TIMEOUT_MS ?? '45000', 10);
const LLM_TIMEOUT_MS = Number.parseInt(process.env.LLM_TIMEOUT_MS ?? '45000', 10);
const LLM_MAX_ATTEMPTS = Number.parseInt(process.env.LLM_MAX_ATTEMPTS ?? '3', 10);
const LLM_RETRY_BASE_DELAY_MS = Number.parseInt(process.env.LLM_RETRY_BASE_DELAY_MS ?? '1500', 10);
const MARKET_SOURCE_MAX_ATTEMPTS = 3;
const MARKET_SOURCE_RETRY_BASE_DELAY_MS = 250;
const MARKET_SOURCE_RETRY_MAX_DELAY_MS = 5000;
const MARKET_SOURCE_RETRY_JITTER_RATIO = 0.2;
// Google News RSS answers short 503 bursts; sub-second retries exhausted both
// circuit strikes within ~2s on 2026-12-17. Back off longer and allow one
// cooled-down second pass before the source gate fails the slot.
const GOOGLE_NEWS_RETRY_BASE_DELAY_MS = nonNegativeEnvMs(process.env.GOOGLE_NEWS_RETRY_BASE_DELAY_MS, 2000);
const GOOGLE_NEWS_CIRCUIT_COOLDOWN_MS = nonNegativeEnvMs(process.env.GOOGLE_NEWS_CIRCUIT_COOLDOWN_MS, 20000);

function nonNegativeEnvMs(value, fallback) {
  const parsed = value === undefined || value === '' ? Number.NaN : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
const INDEX_PERCENT_TOLERANCE_PP = 0.05;
const INDEX_ROUNDED_ZERO_PERCENT_LIMIT_PP = 0.005;
const NEWS_MAX_AGE_MS = 96 * 60 * 60 * 1000;
const NEWS_FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
const YAHOO_SYMBOLS = [
  { key: 'kospi', title: 'KOSPI', symbol: '^KS11' },
  { key: 'kosdaq', title: 'KOSDAQ', symbol: '^KQ11' },
  { key: 'usdkrw', title: 'USD/KRW', symbol: 'KRW=X' },
  { key: 'nasdaq', title: 'NASDAQ', symbol: '^IXIC' },
  { key: 'sp500', title: 'S&P 500', symbol: '^GSPC' },
  { key: 'nasdaq_futures', title: 'Nasdaq Futures', symbol: 'NQ=F' }
];
const NPAY_KOSPI_URL = 'https://finance.naver.com/sise/sise_index.naver?code=KOSPI';
const NEWS_QUERIES = [
  '한국 증시 코스피 코스닥 반도체 2차전지',
  '한국 증시 외국인 기관 수급',
  '한국 주식시장 공시 실적 유상증자 M&A',
  '한국 증시 신규상장 보호예수 주주총회'
];
const MARKET_EVENT_NEWS_QUERIES = [
  '한국 증시 프리마켓 급등 급락 환율 유가 금리 관세',
  '미국 증시 급등 급락 한국 증시 영향',
  '원달러 환율 유가 금리 관세 수출규제 지정학 증시',
  '2차전지 바이오 자동차 조선 금융 건설 해운 방산 급등 급락',
  '삼성전자 SK하이닉스 프리마켓 하락 급락 약세',
  'CXMT 창신메모리 DUV 삼성전자 SK하이닉스',
  '엔비디아 마이크론 필라델피아 반도체지수 SK하이닉스 ADR',
  '중국 메모리 공급과잉 삼성전자 SK하이닉스 수익성'
];
const NOTABLE_STOCK_QUERIES = [
  '특징주 상승 when:1d',
  '특징주 하락 when:1d',
  '특징주 상한가 when:1d',
  '코스피 특징주 상승 when:1d',
  '코스닥 특징주 상승 when:1d',
  '코스닥 특징주 하락 when:1d',
  '코스피 특징주 급등 상승 이유',
  '코스닥 특징주 급등 상승 이유'
];
const INVESTOR_FLOW_NEWS_QUERIES = [
  '코스피 외국인 기관 순매수 순매도',
  '코스닥 외국인 기관 순매수 순매도',
  '증시 수급 외국인 기관 개인 순매수',
  '외국인 선물 순매수 프로그램 매매',
  '연기금 투신 금융투자 순매수 증시'
];
// Post-market only: closing wrap-ups published after the cash close carry the
// day's investor direction when structured flows (KRX/NAVER) are unavailable.
const POST_MARKET_INVESTOR_FLOW_NEWS_QUERIES = [
  '코스피 마감 외국인 기관 when:1d',
  '코스닥 마감 외국인 기관 when:1d'
];
const DISCLOSURE_NEWS_QUERIES = [
  '장 마감 후 주요 공시 실적 유상증자 무상증자',
  '한국 증시 주요 공시 계약 수주 공급계약',
  '주식 주요 공시 자사주 취득 소각 배당',
  '상장사 주요 공시 합병 인수 분할',
  'DART 주요 공시 실적 전망 정정'
];
const MARKET_SCHEDULE_QUERIES = [
  '오늘 증시 일정 신규상장 보호예수 해제',
  '오늘 공모주 상장 청약 보호예수 해제',
  '증시 주요 일정 주주총회 배당 기준일',
  '오늘 경제지표 발표 증시 일정 한국 미국',
  '오늘 상장폐지 거래정지 변경상장 일정'
];
const SECTOR_THEME_QUERIES = [
  '오늘 강세 업종 약세 업종 코스피 코스닥',
  '증시 마감 업종별 등락률 테마 강세 약세',
  '반도체 2차전지 바이오 자동차 조선 업종 흐름',
  '오늘 테마주 강세 약세 시장 마감',
  '코스피 코스닥 업종별 흐름 마감'
];
const MARKET_NEWS_FALLBACK_QUERIES = [
  '코스피 when:4d',
  '코스닥 when:4d'
];
const SECTOR_THEME_FALLBACK_QUERIES = [
  '증시 업종 when:4d',
  '증시 테마 when:4d'
];
const FALLBACK_NEWS_TITLE_ANCHOR_RE = /(증시|코스피|코스닥|주가|주식|업종|상장|株|ETF)/iu;
const REPORT_STYLE = String.raw`
    :root {
      color-scheme: dark;
      scroll-behavior: smooth;
      --bg: #09111f;
      --panel: rgba(15, 24, 39, 0.92);
      --panel-2: rgba(20, 33, 52, 0.9);
      --line: rgba(148, 163, 184, 0.18);
      --text: #eef5ff;
      --muted: #aab8cc;
      --soft: #d7e4f7;
      --accent: #49d19a;
      --accent-2: #7dd3fc;
      --warn: #f8d477;
      --shadow: 0 24px 70px rgba(0, 0, 0, 0.36);
    }
    body {
      font-family: "Pretendard", "SUIT", "IBM Plex Sans KR", "Apple SD Gothic Neo", sans-serif;
      line-height: 1.6;
      margin: 0;
      padding: 0;
      color: var(--text);
      background:
        radial-gradient(circle at 12% -10%, rgba(73, 209, 154, 0.22), transparent 34rem),
        radial-gradient(circle at 92% 2%, rgba(125, 211, 252, 0.18), transparent 30rem),
        linear-gradient(145deg, #08101d 0%, #101827 44%, #172035 100%);
      min-height: 100vh;
    }
    .page {
      width: min(920px, 100%);
      margin: 0 auto;
      padding: 18px;
      box-sizing: border-box;
    }
    .room-header {
      position: sticky;
      top: 0;
      z-index: 10;
      margin: -18px -18px 18px;
      padding: 16px 18px 14px;
      border-bottom: 1px solid var(--line);
      background:
        linear-gradient(180deg, rgba(9, 17, 31, 0.96), rgba(9, 17, 31, 0.82)),
        rgba(9, 17, 31, 0.9);
      backdrop-filter: blur(18px);
    }
    .room-title {
      margin: 0 0 14px;
      color: #ffffff;
      font-size: clamp(1.7rem, 6vw, 2.5rem);
      font-weight: 900;
      letter-spacing: -0.06em;
    }
    .room-tabs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      padding: 5px;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: rgba(8, 16, 29, 0.68);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }
    .room-tab {
      appearance: none;
      border: 0;
      border-radius: 999px;
      padding: 10px 12px;
      color: var(--muted);
      background: transparent;
      font: inherit;
      font-size: 0.95rem;
      font-weight: 900;
      letter-spacing: -0.03em;
      cursor: pointer;
    }
    .room-tab.is-active {
      color: #06111e;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      box-shadow: 0 10px 26px rgba(73, 209, 154, 0.22);
    }
    h1, h2, h3 { line-height: 1.25; }
    .meta { color: var(--muted); margin-top: 0; }
    ul { padding-left: 0; }
    .note { background: var(--panel-2); border-left: 4px solid var(--accent-2); padding: 12px 16px; border-radius: 16px; }
    .section { margin-top: 1.5rem; }
    .report {
      position: relative;
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 28px;
      padding: 24px;
      box-shadow: var(--shadow);
      margin: 0;
      background:
        linear-gradient(180deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018)),
        var(--panel);
      backdrop-filter: blur(16px);
    }
    .report::before {
      content: "";
      position: absolute;
      inset: 0 0 auto;
      height: 5px;
      background: linear-gradient(90deg, var(--accent), var(--accent-2), var(--warn));
    }
    .report.report-pre-market {
      border-color: rgba(125, 211, 252, 0.32);
      background:
        linear-gradient(160deg, rgba(14, 165, 233, 0.18), rgba(20, 184, 166, 0.08) 42%, rgba(255,255,255,0.018)),
        var(--panel);
    }
    .report.report-pre-market::before {
      background: linear-gradient(90deg, #38bdf8, #2dd4bf, #a7f3d0);
    }
    .report.report-post-market {
      border-color: rgba(251, 146, 60, 0.34);
      background:
        linear-gradient(160deg, rgba(251, 146, 60, 0.18), rgba(244, 63, 94, 0.09) 44%, rgba(255,255,255,0.018)),
        rgba(25, 21, 33, 0.92);
    }
    .report.report-post-market::before {
      background: linear-gradient(90deg, #fb923c, #f43f5e, #fde68a);
    }
    .report + .report { margin-top: 18px; }
    .issue-time {
      font-weight: 900;
      letter-spacing: 0;
      color: inherit;
    }
    .report > h1 {
      margin: 8px 0 20px;
      font-size: clamp(1.65rem, 5vw, 2.45rem);
      letter-spacing: -0.055em;
      color: #ffffff;
    }
    .report h2 {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 18px 0 10px;
      color: #f8fbff;
      font-size: clamp(1.03rem, 3vw, 1.2rem);
      letter-spacing: -0.035em;
    }
    .report p, .report li { color: var(--soft); }
    .eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 7px 13px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 800;
      letter-spacing: 0.08em;
      margin-bottom: 8px;
      text-transform: uppercase;
    }
    .eyebrow.published { background: rgba(73, 209, 154, 0.16); color: #a7f3d0; border: 1px solid rgba(73, 209, 154, 0.24); }
    .report-pre-market .eyebrow.published { background: rgba(56, 189, 248, 0.16); color: #bae6fd; border-color: rgba(56, 189, 248, 0.28); }
    .report-post-market .eyebrow.published { background: rgba(251, 146, 60, 0.16); color: #fed7aa; border-color: rgba(251, 146, 60, 0.3); }
    .eyebrow.draft { background: rgba(248, 212, 119, 0.16); color: #fde68a; }
    .small { font-size: 0.95rem; color: var(--muted); }
    code { background: #111827; padding: 0 4px; border-radius: 4px; }
    a { color: #9bdcff; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .news-section {
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid var(--line);
    }
    .page > .disclaimer {
      margin: 16px 0 0;
      border-radius: 20px;
    }
    .news-list {
      list-style: none;
      padding-left: 0;
      margin: 0;
      display: grid;
      gap: 8px;
    }
    .brief-list {
      list-style: none;
      margin: 0;
      display: grid;
      gap: 9px;
    }
    .brief-list li {
      display: grid;
      grid-template-columns: minmax(106px, 0.28fr) 1fr;
      gap: 12px;
      align-items: start;
      padding: 13px 14px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 18px;
      background:
        linear-gradient(135deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018)),
        rgba(8, 16, 29, 0.36);
    }
    .item-label {
      color: #9ee7c4;
      font-size: 0.86rem;
      font-weight: 800;
      letter-spacing: -0.02em;
      word-break: keep-all;
    }
    .report-pre-market .item-label { color: #93e7ff; }
    .report-post-market .item-label { color: #fdba74; }
    .item-value {
      color: #e5eefc;
      font-size: 0.98rem;
      letter-spacing: -0.015em;
    }
    .news-item {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 12px;
      border-radius: 14px;
      background: var(--panel-2);
      border: 1px solid var(--line);
    }
    .news-link {
      color: #c8edff;
      font-weight: 600;
      text-decoration: none;
    }
    .news-link:hover { text-decoration: underline; }
    .news-source {
      font-size: 0.88rem;
      color: var(--muted);
    }
    .news-body {
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid var(--line);
    }
    .news-article {
      margin-top: 12px;
      padding: 14px 14px 16px;
      border-radius: 12px;
      background: rgba(8, 16, 29, 0.48);
      border: 1px solid var(--line);
      scroll-margin-top: 8px;
    }
    .news-article h2 {
      margin: 0 0 6px;
      color: #ffffff;
      font-size: 1rem;
    }
    .disclaimer {
      margin-top: 16px;
      padding: 14px 14px;
      border: 1px solid var(--line);
      border-radius: 18px;
      background: rgba(8, 16, 29, 0.72);
      color: var(--muted);
      font-size: 0.92rem;
    }
    @media (max-width: 640px) {
      .page { padding: 10px; }
      .room-header { margin: -10px -10px 14px; padding: 14px 10px 12px; }
      .room-tab { padding: 9px 10px; font-size: 0.9rem; }
      .report { border-radius: 22px; padding: 18px 14px; }
      .brief-list li { grid-template-columns: 1fr; gap: 4px; }
      .item-label { font-size: 0.82rem; }
    }
`;

const PHASE_CONFIG = {
  pre_market: {
    eyebrow: '장시작 브리핑',
    sessionLabel: '08:30'
  },
  post_market: {
    eyebrow: '장마감 브리핑',
    sessionLabel: '16:00'
  }
};

function normalizePhase(value) {
  if (value === 'post_market' || value === 'post-market' || value === 'close') return 'post_market';
  return 'pre_market';
}

function isTransientLlmError(error) {
  if (error?.retryable === false) return false;
  if (error?.retryable === true) return true;
  const text = `${error?.message ?? ''} ${error?.body ?? ''}`.toLowerCase();
  return [
    text.startsWith('invalid_report_shape:'),
    error?.code === 'briefing_writer_quality_failed',
    error?.name === 'TimeoutError',
    error?.name === 'AbortError',
    error?.status === 408,
    error?.status === 409,
    error?.status === 425,
    error?.status === 429,
    typeof error?.status === 'number' && error.status >= 500,
    text.includes('timed out'),
    text.includes('timeout'),
    text.includes('temporarily unavailable'),
    text.includes('experiencing high demand'),
    text.includes('please try again later'),
    text.includes('invalid_json_response'),
    text.includes('empty_llm_response'),
    text.includes('overloaded'),
    text.includes('request_deadline_exceeded')
  ].some(Boolean);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withLlmRetry(label, operation, options = {}) {
  const requestedAttempts = Number.isFinite(options.maxAttempts)
    ? Math.trunc(options.maxAttempts)
    : LLM_MAX_ATTEMPTS;
  const maxAttempts = Math.max(1, Math.min(LLM_MAX_ATTEMPTS, requestedAttempts));
  const sleepFn = options.sleepFn ?? sleep;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(lastError);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientLlmError(error)) {
        throw error;
      }

      const delayMs = LLM_RETRY_BASE_DELAY_MS * attempt;
      console.warn(`[market-briefing] ${label} transient failure; retrying`, {
        attempt,
        nextAttempt: attempt + 1,
        maxAttempts,
        delayMs,
        error: error.message
      });
      await sleepFn(delayMs);
    }
  }

  throw lastError;
}

const TRANSIENT_MARKET_SOURCE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ERR_NETWORK',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET'
]);

function isTransientMarketSourceError(error) {
  const status = Number(error?.status);
  if ([408, 425, 429].includes(status) || (status >= 500 && status <= 599)) {
    return true;
  }

  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return true;
  }

  if (TRANSIENT_MARKET_SOURCE_CODES.has(String(error?.code ?? '').toUpperCase())) {
    return true;
  }

  const message = String(error?.message ?? '').toLowerCase();
  if (!message || Number.isFinite(status)) return false;
  if (/^fetch_failed_(408|425|429|5\d{2})$/u.test(message)) return true;
  return /(fetch failed|network|socket|connection|connect|timed out|timeout|temporarily unavailable|try again|econnreset|econnrefused|enotfound|eai_again|etimedout)/u.test(message);
}

function parseRetryAfterMs(value, now = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value * 1000;
  }

  const raw = String(value ?? '').trim();
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - now);
}

function retryAfterFromError(error, now = Date.now()) {
  if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) {
    return error.retryAfterMs;
  }

  const headers = error?.headers ?? error?.response?.headers;
  const headerValue = headers?.get?.('retry-after')
    ?? headers?.get?.('Retry-After')
    ?? headers?.['retry-after']
    ?? headers?.['Retry-After']
    ?? error?.retryAfter;
  return parseRetryAfterMs(headerValue, now);
}

function marketSourceRetryDelayMs(error, attempt, {
  random = Math.random,
  now = Date.now,
  baseDelayMs = MARKET_SOURCE_RETRY_BASE_DELAY_MS
} = {}) {
  const retryAfterMs = retryAfterFromError(error, now());
  if (Number.isFinite(retryAfterMs)) {
    return Math.round(Math.min(MARKET_SOURCE_RETRY_MAX_DELAY_MS, retryAfterMs));
  }

  const exponentialMs = Math.min(
    MARKET_SOURCE_RETRY_MAX_DELAY_MS,
    baseDelayMs * (2 ** Math.max(0, attempt - 1))
  );
  const randomValue = Number(random());
  const jitter = exponentialMs * MARKET_SOURCE_RETRY_JITTER_RATIO * (
    Number.isFinite(randomValue) ? Math.max(0, Math.min(1, randomValue)) : 0
  );
  return Math.round(Math.min(MARKET_SOURCE_RETRY_MAX_DELAY_MS, exponentialMs + jitter));
}

async function withMarketSourceRetry(label, operation, options = {}) {
  const requestedAttempts = Number.isFinite(options.maxAttempts)
    ? Math.trunc(options.maxAttempts)
    : MARKET_SOURCE_MAX_ATTEMPTS;
  const maxAttempts = Math.max(1, Math.min(MARKET_SOURCE_MAX_ATTEMPTS, requestedAttempts));
  const sleepFn = options.sleepFn ?? options.sleep ?? sleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const baseDelayMs = Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
    ? options.baseDelayMs
    : MARKET_SOURCE_RETRY_BASE_DELAY_MS;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientMarketSourceError(error)) {
        throw error;
      }

      const delayMs = marketSourceRetryDelayMs(error, attempt, { random, now, baseDelayMs });
      console.warn(`[market-briefing] ${label} transient failure; retrying`, {
        attempt,
        nextAttempt: attempt + 1,
        maxAttempts,
        delayMs,
        error: error.message
      });
      await sleepFn(delayMs);
    }
  }

  throw lastError;
}

function extractJson(text) {
  if (typeof text !== 'string') throw new Error('invalid_json_response');
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty_llm_response');

  const candidates = [
    trimmed,
    ...[...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)].map((match) => match[1].trim())
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // opencode zen can include reasoning text before the final JSON.
    }
  }

  for (let start = 0; start < trimmed.length; start += 1) {
    const opening = trimmed[start];
    if (opening !== '{' && opening !== '[') continue;
    const closing = opening === '{' ? '}' : ']';
    const stack = [closing];
    let inString = false;
    let escaped = false;

    for (let index = start + 1; index < trimmed.length; index += 1) {
      const char = trimmed[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === '{') {
        stack.push('}');
      } else if (char === '[') {
        stack.push(']');
      } else if (char === stack.at(-1)) {
        stack.pop();
        if (!stack.length) {
          try {
            return JSON.parse(trimmed.slice(start, index + 1));
          } catch {
            break;
          }
        }
      }
    }
  }

  try {
    return JSON.parse(trimmed);
  } catch (cause) {
    const error = new Error('invalid_json_response');
    error.bodyLength = text.length;
    error.causeName = cause?.name ?? 'SyntaxError';
    throw error;
  }
}

function parseWriterResponse(body, provider) {
  try {
    return JSON.parse(body);
  } catch (cause) {
    const error = new Error(`${provider}_invalid_json_response`);
    error.bodyLength = String(body ?? '').length;
    error.causeName = cause?.name ?? 'SyntaxError';
    throw error;
  }
}

function parseStrictJsonContent(text, provider) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('empty_llm_response');
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    const error = new Error(`${provider}_invalid_json_response`);
    error.bodyLength = text.length;
    error.causeName = cause?.name ?? 'SyntaxError';
    error.retryable = true;
    throw error;
  }
}

function safeProviderErrorCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return null;
  return text.replace(/[^a-z0-9._-]/gu, '_').slice(0, 80) || null;
}

function isTransientProviderFailure(code, message, status) {
  if (status !== null && status !== undefined) {
    const numericStatus = Number(status);
    return [408, 409, 425, 429].includes(numericStatus) || (numericStatus >= 500 && numericStatus <= 599);
  }

  const numericCode = Number(code);
  if (code !== null && code !== undefined && Number.isFinite(numericCode)) {
    return [408, 409, 425, 429].includes(numericCode) || (numericCode >= 500 && numericCode <= 599);
  }

  const text = `${code ?? ''} ${message ?? ''}`.toLowerCase();
  return /(rate.?limit|temporar|unavailable|overload|try again|timed? ?out|timeout|gateway|internal|network|connect|provider[_ -]?error)/u.test(text);
}

function makeProviderError(provider, status, payload = null) {
  const details = isRecord(payload?.error) ? payload.error : {};
  const code = safeProviderErrorCode(details.code ?? details.type ?? details.status ?? status);
  const statusValue = status ?? details.code;
  const numericStatus = statusValue === null || statusValue === undefined || statusValue === ''
    ? NaN
    : Number(statusValue);
  const effectiveStatus = Number.isFinite(numericStatus) ? numericStatus : null;
  const retryable = isTransientProviderFailure(code, details.message, status);
  const suffix = code ?? (effectiveStatus ?? 'response');
  const error = new Error(`${provider}_failed_${suffix}`);
  if (effectiveStatus !== null) error.status = effectiveStatus;
  if (code) error.providerErrorCode = code;
  error.retryable = retryable;
  return error;
}

function responseMetadata(json, model, elapsedMs) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
  const usage = isRecord(json?.usage) ? json.usage : {};
  const safeIdentifier = (value, fallback = null) => {
    if (!isNonEmptyString(value)) return fallback;
    return String(value).trim().replace(/[^a-z0-9._:/-]/giu, '_').slice(0, 120) || fallback;
  };
  const provider = safeIdentifier(json?.provider, 'openrouter');
  const responseModel = safeIdentifier(json?.model, safeIdentifier(model, 'unknown'));
  const numberOrNull = (value) => Number.isFinite(value) ? value : null;
  return {
    provider,
    model: responseModel,
    finishReason: safeIdentifier(choice?.finish_reason),
    promptTokens: numberOrNull(usage.prompt_tokens),
    completionTokens: numberOrNull(usage.completion_tokens),
    totalTokens: numberOrNull(usage.total_tokens),
    elapsedMs: Math.max(0, Math.round(elapsedMs))
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyStringArray(value, minimum = 1) {
  return Array.isArray(value) && value.length >= minimum && value.every((entry) => isNonEmptyString(entry));
}

function invalidReportShapeError(missing) {
  const fields = missing.slice(0, 8);
  const error = new Error(`invalid_report_shape:${fields.join(',')}`);
  error.missingFields = fields;
  return error;
}

function validateReportShape(report) {
  if (!isRecord(report)) {
    throw invalidReportShapeError(['root']);
  }

  const requiredFields = PHASE === 'post_market'
    ? [
        ['marketSummary.kospi', report.marketSummary?.kospi],
        ['marketSummary.kosdaq', report.marketSummary?.kosdaq],
        ['marketSummary.summary', report.marketSummary?.summary],
        ['investorFlows.foreign', report.investorFlows?.foreign],
        ['investorFlows.institution', report.investorFlows?.institution],
        ['investorFlows.retail', report.investorFlows?.retail],
        ['sectorThemes.strong', report.sectorThemes?.strong],
        ['tomorrowStrategy.outlook', report.tomorrowStrategy?.outlook]
      ]
    : [
        ['openingStrategy.keywords', report.openingStrategy?.keywords],
        ['openingStrategy.oneLineStrategy', report.openingStrategy?.oneLineStrategy],
        ['openingStrategy.expectedOpen', report.openingStrategy?.expectedOpen],
        ['investorFlowWatch.continuity', report.investorFlowWatch?.continuity],
        ['investorFlowWatch.keyInvestor', report.investorFlowWatch?.keyInvestor],
        ['investorFlowWatch.checkPoint', report.investorFlowWatch?.checkPoint],
        ['sectorWeather.sunny', report.sectorWeather?.sunny],
        ['sectorWeather.cloudy', report.sectorWeather?.cloudy],
        ['sectorWeather.rainy', report.sectorWeather?.rainy],
        ['disclosuresAndNews.corporateDisclosure', report.disclosuresAndNews?.corporateDisclosure],
        ['disclosuresAndNews.majorNews', report.disclosuresAndNews?.majorNews],
        ['disclosuresAndNews.schedule', report.disclosuresAndNews?.schedule],
        ['watchlist.leaders', report.watchlist?.leaders],
        ['watchlist.technicals', report.watchlist?.technicals],
        ['watchlist.eventDriven', report.watchlist?.eventDriven]
      ];

  const missing = requiredFields
    .filter(([, value]) => !isNonEmptyString(value))
    .map(([label]) => label);

  if (PHASE === 'post_market') {
    const hasWeakSector = isRecord(report.sectorThemes)
      && Object.hasOwn(report.sectorThemes, 'weak');
    if (!hasWeakSector || (report.sectorThemes.weak !== null && !isNonEmptyString(report.sectorThemes.weak))) {
      missing.push('sectorThemes.weak');
    }
    if (!isNonEmptyStringArray(report.notableStocks?.surging, 2)) missing.push('notableStocks.surging');
    if (!isNonEmptyStringArray(report.notableStocks?.plunging, 2)) missing.push('notableStocks.plunging');
    if (!isNonEmptyStringArray(report.tomorrowStrategy?.checklist, 3)) missing.push('tomorrowStrategy.checklist');
  }

  if (missing.length > 0) {
    throw invalidReportShapeError(missing);
  }

  return sanitizeBriefingCopy(report);
}

function sanitizeVisibleText(value) {
  return String(value)
    .replace(/(?:뉴스|보도)\s*기준[,，]?\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeBriefingCopy(value) {
  if (typeof value === 'string') return sanitizeVisibleText(value);
  if (Array.isArray(value)) return value.map((entry) => sanitizeBriefingCopy(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeBriefingCopy(entry)])
    );
  }
  return value;
}

const PLACEHOLDER_COPY_RE = /(수집되지 않았습니다|뉴스 수집 실패|fetch_failed_\d+|재분류해야 합니다|확인되지 않았습니다|확인 불가|확인\s*필요)/u;
const STALE_INVESTOR_FLOW_COPY_RE = /(?:전일(?:에는|의)?|전\s*거래일|이전\s*거래일|지난\s*거래일)[^.!?。]*(?:순매수|순매도|매도|매수)|(?:외국인|기관|개인)[^.!?。]*(?:전일(?:에는|의)?|전\s*거래일|이전\s*거래일|지난\s*거래일)[^.!?。]*(?:순매수|순매도|매도|매수)/u;
const UNAVAILABLE_INVESTOR_FLOW_COPY_RE = /(?:정형\s*수급|투자자별\s*수급)[^.!?。]*(?:완료되지|확정\s*전|미확정|수집\s*(?:중|전|불가|실패)|공개\s*(?:전|대기))|(?:외국인|기관|개인)[^.!?。]*(?:확정\s*전|미확정|수집\s*(?:중|전|불가|실패)|공개\s*(?:전|대기))/u;

function candidateLooksUnavailable(item) {
  const text = `${item?.title ?? ''} ${item?.summary ?? ''}`;
  return item?.status === 'unavailable' || PLACEHOLDER_COPY_RE.test(text);
}

function hasUsableCandidates(items, minimum = 1) {
  if (!Array.isArray(items)) return false;
  return items.filter((item) => !candidateLooksUnavailable(item)).length >= minimum;
}

function placeholderFieldPaths(value, path = '') {
  if (typeof value === 'string') return PLACEHOLDER_COPY_RE.test(value) ? [path] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => placeholderFieldPaths(entry, path ? `${path}.${key}` : key));
}

function reportContainsPlaceholderCopy(report) {
  return PLACEHOLDER_COPY_RE.test(JSON.stringify(report ?? {}));
}

function reportContainsStaleInvestorFlowCopy(report) {
  if (PHASE !== 'post_market') {
    return false;
  }
  const targets = report?.investorFlows;
  return STALE_INVESTOR_FLOW_COPY_RE.test(JSON.stringify(targets ?? {}));
}

function reportContainsUnavailableInvestorFlowCopy(report) {
  if (PHASE !== 'post_market') {
    return false;
  }
  return UNAVAILABLE_INVESTOR_FLOW_COPY_RE.test(JSON.stringify(report?.investorFlows ?? {}));
}

function articleContainsStaleInvestorFlowCopy(article) {
  if (PHASE !== 'post_market') {
    return false;
  }
  return STALE_INVESTOR_FLOW_COPY_RE.test(String(article ?? ''));
}

function articleContainsUnavailableInvestorFlowCopy(article) {
  if (PHASE !== 'post_market') {
    return false;
  }
  return UNAVAILABLE_INVESTOR_FLOW_COPY_RE.test(String(article ?? ''));
}

function hasCurrentPostMarketInvestorFlows(investorFlows) {
  if (PHASE !== 'post_market' || !isInvestorFlowsAvailable(investorFlows)) {
    return false;
  }

  const requiredMarkets = new Map(
    investorFlows.markets.map((market) => [String(market?.market ?? '').toUpperCase(), market])
  );
  return ['KOSPI', 'KOSDAQ'].every((marketName) => {
    const market = requiredMarkets.get(marketName);
    return market?.latestDate === dateKey()
      && ['foreign', 'institution', 'retail'].every((key) => Number.isFinite(market?.netBuy?.[key]));
  });
}

// News-based closing investor direction. Used only when same-day structured flows
// are unavailable. Evidence is limited to articles published after the exchange
// cash close of the trading date and before the collection cutoff; amounts are
// never copied and the copy is generated here, not taken from the writer.
const FLOW_ACTORS = [
  ['foreign', '외국인', /외국인|외인/u],
  ['institution', '기관', /기관/u],
  ['retail', '개인', /개인|개미/u]
];
const FLOW_TOKEN_RE = /(외국인|외인|기관|개인|개미)|(순매수|매수\s*우위|매수세|사자|매수)|(순매도|매도\s*우위|매도세|팔자|투매|매도)/gu;
// Intraday wrap-ups are skipped whole; an intraday or stopped-trend clause is skipped alone.
const FLOW_TITLE_SKIP_RE = /이\s*시각|오전장|개장|출발/u;
const FLOW_CLAUSE_SKIP_RE = /장중|멈|중단|전환\s*실패|축소|둔화|줄여|줄었/u;
const FLOW_ACTOR_DIRECTION_MAX_GAP = 25;

function flowDirectionsFromText(text) {
  const found = { foreign: new Set(), institution: new Set(), retail: new Set() };
  if (FLOW_TITLE_SKIP_RE.test(String(text ?? ''))) return found;
  for (const clause of String(text ?? '').split(/[,;|\[\]()…]|(?<!\d)\.(?!\d)|\s-\s|\svs\.?\s/u)) {
    if (FLOW_CLAUSE_SKIP_RE.test(clause)) continue;
    let pending = [];
    let lastActorEnd = -1;
    for (const match of clause.matchAll(FLOW_TOKEN_RE)) {
      if (match[1]) {
        const actor = FLOW_ACTORS.find(([, , pattern]) => pattern.test(match[1]))?.[0];
        if (actor) pending.push(actor);
        lastActorEnd = match.index + match[0].length;
      } else if (pending.length > 0) {
        if (match.index - lastActorEnd <= FLOW_ACTOR_DIRECTION_MAX_GAP) {
          for (const actor of pending) found[actor].add(match[2] ? 'buy' : 'sell');
        }
        pending = [];
      }
    }
  }
  return found;
}

function postMarketInvestorFlowNewsEvidence(marketResearch, tradingDate = dateKey()) {
  if (PHASE !== 'post_market') return [];
  const closeEpoch = krxCashCloseEpoch(tradingDate, 'kospi');
  const cutoffMs = Date.parse(BRIEFING_AS_OF || marketResearch?.collectedAt || '');
  if (closeEpoch === null || !Number.isFinite(cutoffMs)) return [];
  const seen = new Set();
  return ['investorFlowNewsCandidates', 'marketNews', 'marketEventNewsCandidates', 'stockNewsCandidates', 'sectorThemeNewsCandidates']
    .flatMap((group) => (Array.isArray(marketResearch?.[group]) ? marketResearch[group] : []))
    .filter((item) => {
      const publishedAtMs = newsPublishedAtMs(item);
      const key = item?.sourceUrl || item?.title;
      if (candidateLooksUnavailable(item) || publishedAtMs == null || !key || seen.has(key)) return false;
      if (publishedAtMs < closeEpoch * 1000 || publishedAtMs > cutoffMs || dateKey(new Date(publishedAtMs)) !== tradingDate) return false;
      seen.add(key);
      return true;
    });
}

function newsBasedPostMarketInvestorFlows(marketResearch, tradingDate = dateKey()) {
  const supported = { foreign: new Set(), institution: new Set(), retail: new Set() };
  for (const item of postMarketInvestorFlowNewsEvidence(marketResearch, tradingDate)) {
    const directions = flowDirectionsFromText(item.title);
    for (const [actor] of FLOW_ACTORS) for (const direction of directions[actor]) supported[actor].add(direction);
  }
  // The section is about foreign/institution direction; retail alone does not open it.
  if (supported.foreign.size === 0 && supported.institution.size === 0) return null;
  return Object.fromEntries(FLOW_ACTORS.map(([actor, label]) => {
    const directions = supported[actor];
    if (directions.size === 0) return [actor, `마감 보도에서 ${label} 수급 방향은 따로 다뤄지지 않았습니다.`];
    if (directions.size === 2) return [actor, `${label}은 시장별로 순매수와 순매도가 엇갈린 것으로 전해졌습니다.`];
    return [actor, `${label}은 ${directions.has('buy') ? '순매수' : '순매도'} 우위로 마감한 것으로 전해졌습니다.`];
  }));
}

function briefingQualityIssues(marketResearch, report) {
  const issues = [];

  if (reportContainsPlaceholderCopy(report)) {
    issues.push('placeholder_copy');
  }

  if (reportContainsStaleInvestorFlowCopy(report)) {
    issues.push('stale_investor_flow_copy');
  }

  if (reportContainsUnavailableInvestorFlowCopy(report)) {
    issues.push('unavailable_investor_flow_copy');
  }

  if (PHASE === 'pre_market' && hasContradictoryPreMarketWeather(marketResearch, report)) {
    issues.push('directional_weather_contradiction');
  }

  if (PHASE === 'post_market') {
    const currentStructuredFlows = hasCurrentPostMarketInvestorFlows(marketResearch?.investorFlows);
    if (!currentStructuredFlows && report?.investorFlows != null
        && JSON.stringify(report.investorFlows) !== JSON.stringify(newsBasedPostMarketInvestorFlows(marketResearch))) {
      issues.push('unverified_investor_flow_copy');
    }
    if (currentStructuredFlows && report?.investorFlows == null) {
      issues.push('investor_flow_copy_missing');
    }
  }

  return [...issues, ...finalCopyIssues(report, marketResearch, { phase: PHASE, tradingDate: dateKey(), informationAsOf: PHASE === 'pre_market' ? PRE_MARKET_INFORMATION_AS_OF : (BRIEFING_AS_OF || marketResearch.collectedAt) }), ...briefingSourceIssues(marketResearch)];
}

function briefingSourceIssues(marketResearch) {
  const issues = [];
  if (PHASE === 'pre_market') {
    const investorFlowUsable = isInvestorFlowsAvailable(marketResearch?.investorFlows)
      || hasUsableCandidates(marketResearch?.investorFlowNewsCandidates);
    if (!investorFlowUsable) {
      issues.push('investor_flow_source_unavailable');
    }
  }

  const sectorThemeUsable = hasUsableCandidates(marketResearch?.sectorThemeNewsCandidates)
    || hasUsableCandidates(marketResearch?.marketNews);
  if (!sectorThemeUsable) {
    issues.push('sector_theme_source_unavailable');
  }

  if (PHASE === 'post_market' && !hasUsableCandidates(marketResearch?.stockNewsCandidates, 2)) {
    issues.push('notable_stock_source_unavailable');
  }

  return issues;
}

function currentReportMarkers() {
  const config = PHASE_CONFIG[PHASE];
  const markers = [
    `<div class="eyebrow published">${escapeHtml(config.eyebrow)}</div>`,
    `<h1>${escapeHtml(dateKey())} ${escapeHtml(config.sessionLabel)}</h1>`
  ];
  if (PHASE === 'pre_market') markers.push(`data-information-as-of="${escapeHtml(PRE_MARKET_INFORMATION_AS_OF)}"`);
  return markers;
}

function hasCurrentCompleteReport(existingHtml) {
  const markers = currentReportMarkers();
  return extractArticles(String(existingHtml ?? '')).some((article) => (
    markers.every((marker) => article.includes(marker))
    && !PLACEHOLDER_COPY_RE.test(article)
    && !articleContainsStaleInvestorFlowCopy(article)
    && !articleContainsUnavailableInvestorFlowCopy(article)
  ));
}

function resolveBriefingPublishPlan({ marketResearch, report, existingHtml }) {
  const issues = report == null ? briefingSourceIssues(marketResearch) : briefingQualityIssues(marketResearch, report);
  if (issues.length === 0) {
    return { action: 'publish_new', issues };
  }

  if (hasCurrentCompleteReport(existingHtml)) {
    return { action: 'preserve_existing', issues };
  }

  throw new Error(`briefing_quality_gate_failed:${issues.join(',')}`);
}

const MARKET_EVENT_TOPICS = [
  { key: 'semiconductor', label: '반도체', scope: 'sector', pattern: /(반도체|삼성전자|SK\s*하이닉스|SK하이닉스|엔비디아|마이크론|CXMT|창신메모리|D램|낸드|HBM)/iu },
  { key: 'secondary_battery', label: '2차전지', scope: 'sector', pattern: /(2차전지|이차전지|배터리|리튬|양극재|음극재|전기차)/iu },
  { key: 'bio', label: '바이오·제약', scope: 'sector', pattern: /(바이오|제약|신약|임상|헬스케어)/iu },
  { key: 'automobile', label: '자동차', scope: 'sector', pattern: /(자동차|완성차|현대차|기아|전기차)/iu },
  // A bare '수주' (orders) is not shipbuilding: '로봇 부품 추가 수주' was classified as 조선.
  { key: 'shipbuilding', label: '조선', scope: 'sector', pattern: /(조선|선박|LNG선)/iu },
  { key: 'finance', label: '금융', scope: 'sector', pattern: /(금융|은행|증권|보험|카드)/iu },
  { key: 'construction', label: '건설·부동산', scope: 'sector', pattern: /(건설|부동산|PF|주택|시멘트)/iu },
  { key: 'energy', label: '에너지', scope: 'sector', pattern: /(정유|에너지|석유|가스)/iu },
  { key: 'shipping', label: '해운', scope: 'sector', pattern: /(해운|운임|컨테이너|홍해)/iu },
  { key: 'defense', label: '방산', scope: 'sector', pattern: /(방산|무기|국방|미사일|전투기)/iu },
  { key: 'platform', label: '인터넷·플랫폼', scope: 'sector', pattern: /(인터넷|플랫폼|네이버|카카오|게임)/iu },
  { key: 'consumer', label: '소비·유통', scope: 'sector', pattern: /(소비|유통|면세|화장품|의류|백화점)/iu },
  { key: 'oil', label: '유가', scope: 'factor', pattern: /(원유|유가|WTI|브렌트)/iu },
  { key: 'fx', label: '원/달러 환율', scope: 'factor', pattern: /(원\/달러|원달러|환율|달러\s*강세|달러\s*약세|원화\s*강세|원화\s*약세)/iu },
  { key: 'rates', label: '금리·채권', scope: 'factor', pattern: /(금리|국채|채권|연준|FOMC|기준금리)/iu },
  { key: 'trade', label: '관세·무역', scope: 'factor', pattern: /(관세|무역|수출규제|수입규제|보복관세|무역분쟁)/iu },
  { key: 'geopolitics', label: '지정학', scope: 'factor', pattern: /(전쟁|공습|분쟁|충돌|휴전|제재|지정학)/iu },
  { key: 'foreign_flow', label: '외국인·기관 수급', scope: 'factor', pattern: /(외국인|기관|연기금|프로그램\s*매매|선물\s*수급)/iu },
  { key: 'global_market', label: '해외 증시', scope: 'factor', pattern: /(미국\s*증시|뉴욕증시|나스닥|S&P\s*500|다우\s*지수|필라델피아\s*반도체)/iu },
  { key: 'domestic_market', label: '국내 증시', scope: 'market', pattern: /(코스피|코스닥|KOSPI|KOSDAQ|국내\s*(?:증시|주식시장)|한국\s*(?:증시|주식시장))/iu }
];
const MARKET_NEGATIVE_DIRECT_RE = /(급락|폭락|하락|약세|하한가|투매|붕괴|쇼크|내려|떨어|↓)/iu;
const MARKET_POSITIVE_DIRECT_RE = /(급등|폭등|상승|강세|상한가|반등|랠리|뛰어|올라|↑)/iu;
const MARKET_NEGATIVE_CONTEXT_RE = /(우려|부담|둔화|악화|위축|실패|적자|하향|(?:수요|매출|이익|실적)\s*감소|공급\s*(?:증가|확대|과잉)|경쟁\s*(?:심화|확대)|추격|수익성[^.!?。]{0,20}하방)/iu;
const MARKET_PRE_MARKET_NEGATIVE_CONTEXT_RE = /(울상|피해|악재|우려|부담|둔화|악화|위축|실패|적자|하향|(?:수요|매출|이익|실적)\s*감소|공급\s*(?:증가|확대|과잉)|경쟁\s*(?:심화|확대)|추격|수익성[^.!?。]{0,20}하방)/iu;
const MARKET_POSITIVE_CONTEXT_RE = /(호조|개선|회복|성공|흑자|상향|(?:수요|매출|이익|실적|수주)\s*증가|완화|해소|수주|최대\s*실적)/iu;
const MARKET_CONTEXT_ONLY_RISK_RE = /(악재|우려|부담|둔화|악화|위축|실패|적자|하향|수익성[^.!?。]{0,20}하방)/iu;
const MARKET_SPECULATIVE_HEADLINE_RE = /(할까|될까|가능할까|전망|가능성|예상|관측|분석|진단|탓일까)/iu;
const MARKET_MIXED_CONTEXT_RE = /(딜레마|엇갈|희비|양면성|혼조|갈림)/iu;
const MARKET_PRE_MARKET_CONSUMER_RE = /(소비|유통|식음료|음식료|식품|음료|면세|화장품|의류|백화점)/iu;
const MARKET_PRE_MARKET_SHIPBUILDING_RE = /(조선|선박|LNG선)/iu;
const MARKET_STRONG_MOVE_RE = /(급락|폭락|하한가|투매|붕괴|쇼크|급등|폭등|상한가)/iu;
const MARKET_FACTOR_NEGATIVE_RE = /(?:(?:원\/달러|원달러|환율|유가|원유|금리|국채금리)[^.!?。]{0,24}(?:급등|상승|고공행진|불안)|(?:관세|수출규제|수입규제)[^.!?。]{0,24}(?:부과|인상|확대|강화)|(?:전쟁|공습|분쟁|충돌|제재)[^.!?。]{0,24}(?:확대|격화|강화|발발))/iu;
const MARKET_FACTOR_POSITIVE_RE = /(?:(?:원\/달러|원달러|환율|유가|원유|금리|국채금리)[^.!?。]{0,24}(?:하락|안정|진정)|(?:관세|수출규제|수입규제)[^.!?。]{0,24}(?:철회|인하|완화)|(?:전쟁|공습|분쟁|충돌|제재)[^.!?。]{0,24}(?:휴전|완화|종료|해제))/iu;
const MARKET_SECURITY_MOVE_CONTEXT_RE = /(?:주가|주식|증시|지수|코스피|코스닥|KOSPI|KOSDAQ|ADR|선물|ETF|특징주|상한가|하한가|[가-힣A-Za-z0-9]+주(?:가|는|의|들|로|에서|\s|·|,|$))/iu;
const MARKET_LOW_CONFIDENCE_HEADLINE_RE = /(?:[?？]|전망|가능성|관측|분석|진단|왜\s|(?:무엇|어디)에\s*달렸|탓일까|재검토\s*탓)/iu;
const MARKET_DIRECT_EVENT_MAX_AGE_MS = 18 * 60 * 60 * 1000;
const MARKET_STRUCTURAL_EVENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function candidateText(item) {
  return `${item?.title ?? ''} ${item?.summary ?? ''}`.trim();
}

// Topic detection must not read the publisher: '… - 네이버 프리미엄콘텐츠' was
// classified as 인터넷·플랫폼 and '… - 조선비즈' would read as 조선.
function candidateTopicText(item) {
  const source = String(item?.source ?? '').trim();
  const strip = (value) => {
    const text = String(value ?? '').replace(/&nbsp;/giu, ' ').trim();
    if (!source || !text.endsWith(source)) return text;
    return text.slice(0, -source.length).replace(/[\s\-–—|]+$/u, '');
  };
  return `${strip(item?.title)} ${strip(item?.summary)}`.trim();
}

function freshNewsCandidates(items, referenceTimeMs) {
  return rankFreshNewsCandidates(items, items.length, referenceTimeMs)
    .filter((item) => item?.status !== 'unavailable');
}

function marketEventDirection(text, title = text) {
  const normalized = String(text)
    .replace(/(?:우려|부담)\s*(?:완화|해소)/giu, '호재')
    .replace(/(?:낙폭|하락폭)\s*(?:축소|감소)/giu, '반등');
  const normalizedTitle = String(title)
    .replace(/(?:우려|부담)\s*(?:완화|해소)/giu, '호재')
    .replace(/(?:낙폭|하락폭)\s*(?:축소|감소)/giu, '반등');
  const factorNegative = MARKET_FACTOR_NEGATIVE_RE.test(normalizedTitle);
  const factorPositive = MARKET_FACTOR_POSITIVE_RE.test(normalizedTitle);
  if (factorNegative !== factorPositive) {
    const factorPattern = factorNegative ? MARKET_FACTOR_NEGATIVE_RE : MARKET_FACTOR_POSITIVE_RE;
    const residual = normalizedTitle.replace(new RegExp(factorPattern.source, 'giu'), ' ');
    if (factorNegative && MARKET_POSITIVE_DIRECT_RE.test(residual)) return 'mixed';
    if (factorPositive && MARKET_NEGATIVE_DIRECT_RE.test(residual)) return 'mixed';
    return factorNegative ? 'negative' : 'positive';
  }

  if (PHASE === 'pre_market' && MARKET_MIXED_CONTEXT_RE.test(normalized)) return 'mixed';

  const negative = MARKET_NEGATIVE_DIRECT_RE.test(normalized)
    || (PHASE === 'pre_market' ? MARKET_PRE_MARKET_NEGATIVE_CONTEXT_RE : MARKET_NEGATIVE_CONTEXT_RE).test(normalized);
  const positive = MARKET_POSITIVE_DIRECT_RE.test(normalized) || MARKET_POSITIVE_CONTEXT_RE.test(normalized);
  if (negative && positive) return 'mixed';
  if (negative) return 'negative';
  if (positive) return 'positive';
  return 'neutral';
}

function marketTargetLocalEvidence(title, target, targets, { cleanHeadline = true } = {}) {
  const topic = MARKET_EVENT_TOPICS.find((entry) => entry.key === target?.key);
  if (!topic || !['sector', 'market', 'factor'].includes(target.scope)) return null;
  const topicPattern = PHASE === 'pre_market' && topic.key === 'consumer'
    ? MARKET_PRE_MARKET_CONSUMER_RE
    : PHASE === 'pre_market' && topic.key === 'shipbuilding'
      ? MARKET_PRE_MARKET_SHIPBUILDING_RE
      : topic.pattern;
  const normalizedTitle = cleanHeadline
    ? cleanMarketEventHeadline(title)
    : normalizeRepairEvidence(title).replace(/^\[[^\]]+\]\s*/u, '').trim();
  const targetPattern = new RegExp(topicPattern.source, `${topicPattern.flags}g`);
  const targetMatches = [...normalizedTitle.matchAll(targetPattern)];
  if (targetMatches.length === 0) return null;

  const otherTargetStarts = targets.flatMap((candidate) => {
    const candidateTopic = MARKET_EVENT_TOPICS.find((entry) => entry.key === candidate.key);
    if (!candidateTopic) return [];
    const candidatePattern = PHASE === 'pre_market' && candidateTopic.key === 'consumer'
      ? MARKET_PRE_MARKET_CONSUMER_RE
      : PHASE === 'pre_market' && candidateTopic.key === 'shipbuilding'
        ? MARKET_PRE_MARKET_SHIPBUILDING_RE
        : candidateTopic.pattern;
    const pattern = new RegExp(candidatePattern.source, `${candidatePattern.flags}g`);
    return [...normalizedTitle.matchAll(pattern)].map((match) => match.index);
  });
  const boundaryPattern = /(?<!\d)[,，](?!\d)|[、…;；!?。]|(?<!\d)\.(?!\d)|\s+[–—-]\s+|(?:반면|그러나|하지만|한편|반대로)/gu;
  const evidenceCandidates = [];

  for (const targetMatch of targetMatches) {
    const start = targetMatch.index;
    const end = start + targetMatch[0].length;
    const nextTargetStart = otherTargetStarts
      .filter((index) => Number.isInteger(index) && index >= end)
      .reduce((nearest, index) => Math.min(nearest, index), normalizedTitle.length);
    const nextBoundary = boundaryPattern.exec(normalizedTitle.slice(end, nextTargetStart));
    const trailingEnd = nextBoundary ? end + nextBoundary.index : nextTargetStart;
    boundaryPattern.lastIndex = 0;
    const trailing = normalizedTitle.slice(end, trailingEnd);
    const clauseStart = Math.max(
      ...[...normalizedTitle.slice(0, start).matchAll(/(?<!\d)[,，](?!\d)|[、…;；!?。]|(?<!\d)\.(?!\d)|\s+[–—-]\s+|(?:반면|그러나|하지만|한편|반대로)/gu)]
        .map((match) => match.index + match[0].length),
      0
    );
    const precedingClause = normalizedTitle.slice(clauseStart, start);
    const targetAdjacentPrior = precedingClause.match(/(?:급락|폭락|하락|약세|급등|폭등|상승|강세|울상|딜레마|수혜|피해|악재|호조|개선|둔화|악화|우려|부담|위축|회복)(?:\s*(?:보인|보이는|겪은|겪는|기록한|이어진|한))?\s*$/u)?.[0] ?? '';
    const factorEvidence = `${targetMatch[0]}${trailing}`.trim();
    const localText = trailing.trim() && marketEventDirection(trailing, trailing) !== 'neutral'
      ? `${targetMatch[0]}${trailing}`.trim()
      : targetAdjacentPrior
        ? `${targetAdjacentPrior}${targetMatch[0]}`.trim()
        : target.scope === 'factor' && marketEventDirection(factorEvidence, factorEvidence) !== 'neutral'
          ? factorEvidence
          : '';
    if (!localText) continue;

    const direction = marketEventDirection(localText, localText);
    if (direction === 'neutral') continue;
    const explicitMove = MARKET_NEGATIVE_DIRECT_RE.test(localText)
      || MARKET_POSITIVE_DIRECT_RE.test(localText);
    const observedImpact = /울상|피해/u.test(localText);
    const measuredMove = /\d+(?:\.\d+)?\s*%/u.test(localText);
    evidenceCandidates.push({
      direction,
      text: localText,
      direct: explicitMove || observedImpact,
      strength: (explicitMove || observedImpact ? 4 : 0) + (measuredMove ? 2 : 0)
    });
  }
  if (evidenceCandidates.length === 0) return null;
  const strongest = Math.max(...evidenceCandidates.map((candidate) => candidate.strength));
  const selected = evidenceCandidates.filter((candidate) => candidate.strength === strongest);
  const directions = new Set(selected.map((candidate) => candidate.direction));
  if (directions.size > 1) {
    return {
      direction: 'mixed',
      text: [...new Set(selected.map((candidate) => candidate.text))].join(' / '),
      direct: selected.some((candidate) => candidate.direct)
    };
  }
  return selected[0];
}

function marketEventTargets(text) {
  const targets = MARKET_EVENT_TOPICS
    .filter((topic) => (PHASE === 'pre_market' && topic.key === 'consumer'
      ? MARKET_PRE_MARKET_CONSUMER_RE
      : PHASE === 'pre_market' && topic.key === 'shipbuilding'
        ? MARKET_PRE_MARKET_SHIPBUILDING_RE
        : topic.pattern).test(text))
    .map(({ key, label, scope }) => ({ key, label, scope }));
  if (targets.length > 0) return targets;
  return [{ key: 'individual_stock', label: '개별 종목', scope: 'stock' }];
}

function primaryMarketEventTarget(targets) {
  return targets.find((target) => target.scope !== 'market') ?? targets[0];
}

function eventSourceKey(item) {
  if (item?.source) return String(item.source).toLowerCase();
  try {
    return new URL(item?.sourceUrl ?? '').hostname.toLowerCase();
  } catch {
    return String(item?.sourceUrl ?? item?.title ?? '').toLowerCase();
  }
}

function marketEventClusterKey(signal) {
  if (signal.primaryTarget?.scope === 'stock') {
    return `stock:${signal.sourceUrl ?? signal.headline}`;
  }
  return `${signal.primaryTarget?.key ?? 'unknown'}:${signal.direction}`;
}

function buildMarketEventSignals(marketResearch) {
  const referenceTimeMs = Date.parse(marketResearch?.informationAsOf ?? marketResearch?.generatedAt ?? '') || Date.now();
  const candidates = [
    ...(marketResearch?.marketEventNewsCandidates ?? []),
    ...(marketResearch?.marketNews ?? []),
    ...(marketResearch?.stockNewsCandidates ?? []),
    ...(marketResearch?.sectorThemeNewsCandidates ?? []),
    ...(marketResearch?.investorFlowNewsCandidates ?? []),
    ...(marketResearch?.disclosureNewsCandidates ?? []),
    ...(marketResearch?.scheduleNewsCandidates ?? [])
  ];
  const seen = new Set();
  const informationAsOfMs = Date.parse(marketResearch?.informationAsOf ?? '');
  const eligibleCandidates = Number.isFinite(informationAsOfMs)
    ? candidates.filter((item) => newsPublishedAtMs(item) != null && newsPublishedAtMs(item) <= informationAsOfMs)
    : candidates;
  const provisional = freshNewsCandidates(eligibleCandidates, referenceTimeMs)
    .filter((item) => {
      const key = item?.sourceUrl || item?.title;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .flatMap((item) => {
      const publishedAtMs = newsPublishedAtMs(item);
      const ageMs = publishedAtMs == null ? Number.POSITIVE_INFINITY : referenceTimeMs - publishedAtMs;
      const text = candidateText(item);
      const title = String(item?.title ?? '');
      const baseDirection = marketEventDirection(text, title);
      const targets = marketEventTargets(candidateTopicText(item));
      if (ageMs < -NEWS_FUTURE_TOLERANCE_MS) return [];

      const targetSignals = PHASE === 'pre_market'
        ? targets.map((target) => {
            const localEvidence = marketTargetLocalEvidence(title, target, targets);
            const direction = localEvidence?.direction ?? (target.scope === 'stock'
              ? baseDirection
              : 'neutral');
            return { target, direction, localEvidence };
          })
        : [{ target: primaryMarketEventTarget(targets), direction: baseDirection, localEvidence: null }];

      return targetSignals.flatMap(({ target, direction, localEvidence }) => {
        if (direction === 'neutral') return [];
        const primaryTarget = target;
        const signalTargets = PHASE === 'pre_market' ? [target] : targets;
        const evidenceText = localEvidence?.text ?? title;
        const hasDirectionalMove = MARKET_NEGATIVE_DIRECT_RE.test(evidenceText)
          || MARKET_POSITIVE_DIRECT_RE.test(evidenceText);
        const hasMeasuredMove = /\d+(?:\.\d+)?\s*%/u.test(evidenceText);
        const observedImpact = /울상|피해/u.test(evidenceText);
        const contextOnlyRisk = MARKET_CONTEXT_ONLY_RISK_RE.test(evidenceText)
          && !hasDirectionalMove
          && !hasMeasuredMove
          && !observedImpact;
        const speculativeOnly = MARKET_SPECULATIVE_HEADLINE_RE.test(title)
          && !observedImpact;
        const directionallyAmbiguous = PHASE === 'pre_market' && (contextOnlyRisk || speculativeOnly);
        const factorMove = target.scope === 'factor'
          && (MARKET_FACTOR_NEGATIVE_RE.test(evidenceText) || MARKET_FACTOR_POSITIVE_RE.test(evidenceText));
        const direct = PHASE === 'pre_market'
          ? (localEvidence?.direct ?? (factorMove || hasDirectionalMove && (
              MARKET_SECURITY_MOVE_CONTEXT_RE.test(evidenceText)
              || hasMeasuredMove
              || primaryTarget.scope === 'stock'
            ))) || factorMove
          : MARKET_FACTOR_NEGATIVE_RE.test(title)
            || MARKET_FACTOR_POSITIVE_RE.test(title)
            || hasDirectionalMove && (
                MARKET_SECURITY_MOVE_CONTEXT_RE.test(title)
                || hasMeasuredMove
                || primaryTarget.scope === 'stock'
              );
        const resolvedDirect = direct && !directionallyAmbiguous;
        if (resolvedDirect && ageMs > MARKET_DIRECT_EVENT_MAX_AGE_MS) return [];
        if (!resolvedDirect && ageMs > MARKET_STRUCTURAL_EVENT_MAX_AGE_MS) return [];

        const ageHours = ageMs / (60 * 60 * 1000);
        let score = resolvedDirect ? 5 : 2;
        if (MARKET_STRONG_MOVE_RE.test(evidenceText)) score += 4;
        else if (PHASE === 'pre_market' && /울상|피해|악재/u.test(evidenceText)) score += 3;
        if (ageHours <= 6) score += 4;
        else if (ageHours <= 18) score += 3;
        else score += 1;
        if (primaryTarget.scope === 'market') score += 4;
        else if (primaryTarget.scope === 'factor') score += 3;
        else if (primaryTarget.scope === 'sector') score += 2;
        else score += 1;
        if (hasMeasuredMove) score += 2;
        if (MARKET_LOW_CONFIDENCE_HEADLINE_RE.test(title)) {
          score -= resolvedDirect ? 1 : 3;
        }

        return [{
          direction,
          direct: resolvedDirect,
          targets: signalTargets,
          primaryTarget,
          headline: title,
          directionEvidence: localEvidence?.text ?? null,
          summary: String(item?.summary ?? ''),
          source: item?.source ?? null,
          publishedAt: item?.publishedAt ?? null,
          sourceUrl: item?.sourceUrl ?? null,
          score,
          corroboration: 1,
          directionallyAmbiguous
        }];
      });
    })
    .filter(Boolean);

  const corroboratingSources = new Map();
  for (const signal of provisional) {
    const clusterKey = marketEventClusterKey(signal);
    const sources = corroboratingSources.get(clusterKey) ?? new Set();
    sources.add(eventSourceKey(signal));
    corroboratingSources.set(clusterKey, sources);
  }

  const ranked = provisional
    .map((signal) => {
      const clusterKey = marketEventClusterKey(signal);
      const corroboration = corroboratingSources.get(clusterKey)?.size ?? 1;
      const score = signal.score + Math.min(4, Math.max(0, corroboration - 1) * 2);
      return {
        ...signal,
        score,
        corroboration,
        severity: (PHASE !== 'pre_market' || !signal.directionallyAmbiguous) && score >= 11 ? 'high' : score >= 7 ? 'medium' : 'low',
        evidenceConfidence: signal.directionallyAmbiguous
          ? score >= 7 ? 'medium' : 'low'
          : score >= 11 && (signal.direct || corroboration > 1)
            ? 'high'
            : score >= 7
              ? 'medium'
              : 'low'
      };
    })
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return (newsPublishedAtMs(right) ?? 0) - (newsPublishedAtMs(left) ?? 0);
    });
  const clustered = [];
  const clusteredKeys = new Set();
  for (const signal of ranked) {
    const clusterKey = marketEventClusterKey(signal);
    if (clusteredKeys.has(clusterKey)) continue;
    clusteredKeys.add(clusterKey);
    const related = ranked.filter((candidate) => marketEventClusterKey(candidate) === clusterKey);
    const targets = [
      ...new Map(
        related.flatMap((candidate) => candidate.targets ?? [])
          .map((target) => [target.key, target])
      ).values()
    ];
    clustered.push({
      ...signal,
      targets,
      evidenceHeadlines: related.slice(0, 3).map((candidate) => candidate.headline)
    });
  }

  const scopedSignals = clustered
    .filter((signal) => signal.primaryTarget.scope !== 'stock')
    .slice(0, 10);
  const stockSignals = clustered
    .filter((signal) => signal.primaryTarget.scope === 'stock')
    .slice(0, 12 - scopedSignals.length);
  return [...scopedSignals, ...stockSignals].sort((left, right) => right.score - left.score);
}

function marketSignalDominanceScore(signal) {
  return signal.score
    + (signal.direct ? 3 : 0)
    + (signal.evidenceConfidence === 'low' ? -2 : 0);
}

function resolveMarketEventSignals(signals) {
  const stockSignals = signals
    .filter((signal) => signal.primaryTarget?.scope === 'stock')
    .map((signal) => ({
      ...signal,
      confidence: signal.evidenceConfidence,
      resolutionReason: 'individual_stock_only',
      counterEvidence: []
    }));
  const grouped = new Map();
  for (const signal of signals.filter((item) => item.primaryTarget?.scope !== 'stock')) {
    const key = signal.primaryTarget?.key ?? 'unknown';
    const group = grouped.get(key) ?? [];
    group.push(signal);
    grouped.set(key, group);
  }

  const conclusions = [];
  for (const group of grouped.values()) {
    const ranked = [...group].sort((left, right) => (
      marketSignalDominanceScore(right) - marketSignalDominanceScore(left)
    ));
    const leader = ranked[0];
    const runnerUp = ranked.find((signal) => signal.direction !== leader.direction);
    const leaderWeight = marketSignalDominanceScore(leader);
    const runnerUpWeight = runnerUp ? marketSignalDominanceScore(runnerUp) : Number.NEGATIVE_INFINITY;
    const margin = leaderWeight - runnerUpWeight;
    const hasOpposingDirections = ranked.some((signal) => signal.direction === 'negative')
      && ranked.some((signal) => signal.direction === 'positive');
    const unresolvedConflict = runnerUp
      && (
        leader.direction === 'mixed'
        || (runnerUp.direction === 'mixed' && margin < 3)
        || (hasOpposingDirections && margin < 3)
      );
    const direction = unresolvedConflict ? 'mixed' : leader.direction;
    const confidence = !runnerUp
      ? leader.evidenceConfidence
      : unresolvedConflict
        ? 'medium'
        : margin >= 5
          ? 'high'
          : 'medium';
    const targets = [
      ...new Map(
        ranked.flatMap((signal) => signal.targets ?? [])
          .map((target) => [target.key, target])
      ).values()
    ];

    conclusions.push({
      ...leader,
      direction,
      targets,
      confidence,
      dominanceMargin: Number.isFinite(margin) ? margin : null,
      resolutionReason: !runnerUp
        ? 'single_direction'
        : unresolvedConflict
          ? 'conflicting_evidence'
          : leader.direct
            ? 'dominant_direct_price'
            : 'dominant_evidence',
      counterEvidence: ranked
        .filter((signal) => signal.direction !== direction)
        .slice(0, 3)
        .map((signal) => signal.headline)
    });
  }

  return [...conclusions, ...stockSignals]
    .sort((left, right) => marketSignalDominanceScore(right) - marketSignalDominanceScore(left));
}

function marketEventState(marketResearch) {
  const signals = Array.isArray(marketResearch?.marketEventSignals)
    ? marketResearch.marketEventSignals
    : buildMarketEventSignals(marketResearch);
  const conclusions = Array.isArray(marketResearch?.marketEventConclusions)
    ? marketResearch.marketEventConclusions
    : resolveMarketEventSignals(signals);
  const highSignals = conclusions.filter((signal) => (
    signal.severity === 'high'
    && (PHASE !== 'pre_market' || signal.confidence === 'high' || signal.direction === 'mixed')
    && signal.primaryTarget?.scope !== 'stock'
  ));
  return {
    signals,
    conclusions,
    negative: highSignals.filter((signal) => signal.direction === 'negative'),
    positive: highSignals.filter((signal) => signal.direction === 'positive'),
    mixed: highSignals.filter((signal) => signal.direction === 'mixed')
  };
}

function hasContradictoryPreMarketWeather(marketResearch, report) {
  if (PHASE !== 'pre_market') return false;
  const conclusions = marketEventState(marketResearch).conclusions;
  const negative = conclusions.filter((signal) => (
    signal.direction === 'negative'
    && signal.confidence === 'high'
    && signal.primaryTarget?.scope === 'sector'
  ));
  const positive = conclusions.filter((signal) => (
    signal.direction === 'positive'
    && signal.confidence === 'high'
    && signal.primaryTarget?.scope === 'sector'
  ));
  return negative.some((signal) => {
    const topic = MARKET_EVENT_TOPICS.find((entry) => entry.key === signal.primaryTarget.key);
    return topic?.pattern.test(String(report?.sectorWeather?.sunny ?? '')) ?? false;
  }) || positive.some((signal) => {
    const topic = MARKET_EVENT_TOPICS.find((entry) => entry.key === signal.primaryTarget.key);
    return topic?.pattern.test(String(report?.sectorWeather?.rainy ?? '')) ?? false;
  });
}

function uniqueTopMarketSignals(signals, limit = 3) {
  const seen = new Set();
  return signals.filter((signal) => {
    const key = signal.primaryTarget?.key ?? 'unknown';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}

function marketSignalLabels(signals) {
  const labels = signals.flatMap((signal) => {
    const specificTargets = (signal.targets ?? []).filter((target) => target.scope !== 'market');
    return (specificTargets.length > 0 ? specificTargets : [signal.primaryTarget])
      .map((target) => target?.label)
      .filter(Boolean);
  });
  return [...new Set(labels)].slice(0, 4);
}

function cleanMarketEventHeadline(value) {
  return normalizeRepairEvidence(value)
    .replace(/^\[[^\]]+\]\s*/u, '')
    .replace(/\s+-\s+[^-]{1,40}$/u, '')
    .replace(/\s*[|｜]+\s*$/u, '')
    .trim();
}

function marketEventSummary(signals, { sectorLabels = false } = {}) {
  return signals.map(signal => {
    const sectorTarget = sectorLabels ? (signal.targets ?? []).find((target) => target?.scope === 'sector') : null;
    const label = sectorTarget?.label ?? signal.primaryTarget?.label ?? '시장';
    // Closing headlines almost always carry a rate; drop the figure, keep the reason.
    const headline = stripUnverifiedRates(cleanMarketEventHeadline(signal.directionEvidence ?? signal.headline));
    const unsafe = headline.length < 6 || /%|퍼센트|(?:급락|급등|하락|상승|상승세|하락세|약세|강세)에(?:도)?$|관세.*(?:발표|시행|부과|인상안)/u.test(headline);
    return `${label}: ${unsafe ? '관련 보도와 수급 변화' : headline}`;
  }).join(' / ');
}

// Sector lines list sectors only: 외국인·기관 수급, 환율, 유가 and other factors are not sectors.
function signalsWithSectorTarget(signals) {
  return signals.filter((signal) => (signal.targets ?? []).some((target) => target?.scope === 'sector'));
}

function marketSectorLabels(signals) {
  const labels = signals.flatMap((signal) => (signal.targets ?? [])
    .filter((target) => target?.scope === 'sector')
    .map((target) => target.label)
    .filter(Boolean));
  return [...new Set(labels)].slice(0, 4);
}

function signalTargetsText(signal, text) {
  return (signal.targets ?? []).some((target) => {
    const topic = MARKET_EVENT_TOPICS.find((entry) => entry.key === target.key);
    return topic?.pattern.test(String(text ?? '')) ?? false;
  });
}

function signalPrimaryTargetText(signal, text) {
  const topic = MARKET_EVENT_TOPICS.find((entry) => entry.key === signal.primaryTarget?.key);
  return topic?.pattern.test(String(text ?? '')) ?? false;
}

function signalTargetHasDirectionalEvidence(signal, text) {
  if (signal.primaryTarget?.scope === 'factor') return false;
  const targets = marketEventTargets(String(text ?? ''));
  return marketTargetLocalEvidence(text, signal.primaryTarget, targets, { cleanHeadline: false }) !== null;
}

function applyPreMarketEventGuard(report, state) {
  const negative = uniqueTopMarketSignals(state.negative);
  const positive = uniqueTopMarketSignals(state.positive);
  const mixed = uniqueTopMarketSignals(state.mixed);
  if (negative.length === 0 && positive.length === 0 && mixed.length === 0) return report;

  const next = {
    ...report,
    openingStrategy: { ...report.openingStrategy },
    sectorWeather: { ...report.sectorWeather },
    disclosuresAndNews: { ...report.disclosuresAndNews },
    watchlist: { ...report.watchlist }
  };

  if (negative.length > 0) {
    const labels = marketSignalLabels(negative);
    const summary = marketEventSummary(negative);
    const broadRisk = negative.some((signal) => (
      (signal.targets ?? []).some((target) => ['market', 'factor'].includes(target.scope))
    ));
    next.openingStrategy = {
      ...next.openingStrategy,
      keywords: `${labels.join(', ')} 하방 위험, 변동성 확대`,
      oneLineStrategy: `${summary} 등의 흐름이 나타나 ${broadRisk ? '국내 증시' : '관련 업종'}의 하방 위험과 장 초반 변동성을 우선 점검해야 합니다.`,
      expectedOpen: broadRisk
        ? '하락 출발 가능성과 높은 변동성 경계'
        : `${labels.join('·')} 중심 약세와 높은 변동성 경계`
    };
    next.sectorWeather.rainy = `${labels.join('·')} - ${summary}`;
    if (broadRisk || negative.some((signal) => signalTargetsText(signal, next.watchlist.leaders))) {
      next.watchlist.leaders = `${labels.join(', ')} - 주도주 추격보다 하방 위험과 변동성 우선 확인 대상`;
    }
  }

  if (positive.length > 0) {
    const labels = marketSignalLabels(positive);
    next.sectorWeather.sunny = `${labels.join('·')} - ${marketEventSummary(positive)}`;
  }
  if (mixed.length > 0) {
    const labels = marketSignalLabels(mixed);
    const summary = marketEventSummary(mixed);
    next.sectorWeather.cloudy = `${labels.join('·')} - ${summary}`;
    if (negative.length === 0) {
      next.openingStrategy = {
        ...next.openingStrategy,
        keywords: `${labels.join(', ')} 방향성 혼조, 변동성 확대`,
        oneLineStrategy: `${summary}처럼 상·하방 영향이 함께 확인돼 대상별 수혜와 시장 부담을 분리해 해석해야 합니다.`,
        expectedOpen: `${labels.join('·')} 영향으로 방향성 혼조와 높은 변동성 경계`
      };
    }
  }
  if ([...negative, ...mixed].some((signal) => signalTargetHasDirectionalEvidence(signal, next.sectorWeather.sunny))) {
    next.sectorWeather.sunny = '상대강도 확인 - 상위 하방·혼조 사건과 분리되는 업종 흐름만 확인해야 합니다.';
  }
  if ([...negative, ...positive].some((signal) => signalTargetHasDirectionalEvidence(signal, next.sectorWeather.cloudy))) {
    next.sectorWeather.cloudy = '방향성 혼조 - 지배 방향이 확정되지 않은 업종만 확인해야 합니다.';
  }
  if ([...positive, ...mixed].some((signal) => signalTargetHasDirectionalEvidence(signal, next.sectorWeather.rainy))) {
    next.sectorWeather.rainy = '하방 위험 확인 - 상방·혼조 결론과 분리되는 업종만 확인해야 합니다.';
  }

  const eventSummary = [
    negative.length > 0 ? `하방: ${marketEventSummary(negative)}` : null,
    positive.length > 0 ? `상방: ${marketEventSummary(positive)}` : null,
    mixed.length > 0 ? `혼조: ${marketEventSummary(mixed)}` : null
  ].filter(Boolean).join(' / ');
  next.disclosuresAndNews.majorNews = eventSummary;
  return next;
}

function applyPostMarketEventGuard(report, state) {
  const negative = uniqueTopMarketSignals(state.negative);
  const positive = uniqueTopMarketSignals(state.positive);
  const mixed = uniqueTopMarketSignals(state.mixed);
  if (negative.length === 0 && positive.length === 0 && mixed.length === 0) return report;

  const summaries = [
    negative.length > 0 ? `하방: ${marketEventSummary(negative)}` : null,
    positive.length > 0 ? `상방: ${marketEventSummary(positive)}` : null,
    mixed.length > 0 ? `혼조: ${marketEventSummary(mixed)}` : null
  ].filter(Boolean);
  const next = {
    ...report,
    marketSummary: {
      ...report.marketSummary,
      summary: `핵심 시장 사건은 ${summaries.join(' / ')}입니다.`
    },
    sectorThemes: { ...report.sectorThemes },
    tomorrowStrategy: {
      ...report.tomorrowStrategy,
      outlook: `${summaries.join(' / ')}의 지속 여부가 다음 거래일의 핵심 변수입니다.`
    }
  };
  const negativeSectors = signalsWithSectorTarget(negative);
  const positiveSectors = signalsWithSectorTarget(positive);
  const mixedSectors = signalsWithSectorTarget(mixed);
  if (negativeSectors.length > 0) {
    next.sectorThemes.weak = `${marketSectorLabels(negativeSectors).join('·')} - ${marketEventSummary(negativeSectors, { sectorLabels: true })}`;
  }
  if (positiveSectors.length > 0) {
    next.sectorThemes.strong = `${marketSectorLabels(positiveSectors).join('·')} - ${marketEventSummary(positiveSectors, { sectorLabels: true })}`;
  }
  if (mixedSectors.length > 0 && isNonEmptyString(next.sectorThemes.weak)) {
    const mixedSuffix = ` / 혼조: ${marketSectorLabels(mixedSectors).join('·')} - ${marketEventSummary(mixedSectors, { sectorLabels: true })}`;
    if (!next.sectorThemes.weak.endsWith(mixedSuffix)) {
      next.sectorThemes.weak = `${next.sectorThemes.weak}${mixedSuffix}`;
    }
  }
  if ([...negative, ...mixed].some((signal) => signalPrimaryTargetText(signal, next.sectorThemes.strong))) {
    next.sectorThemes.strong = '상대강도 확인 - 하방·혼조 결론과 분리되는 업종만 확인해야 합니다.';
  }
  if (isNonEmptyString(next.sectorThemes.weak)
    && positive.some((signal) => signalPrimaryTargetText(signal, next.sectorThemes.weak))) {
    next.sectorThemes.weak = null;
  }
  return next;
}

const PRE_MARKET_WRITER_SECTIONS = [
  'openingStrategy',
  'investorFlowWatch',
  'sectorWeather',
  'disclosuresAndNews',
  'watchlist'
];

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function firstUsableCandidate(...groups) {
  return groups
    .flatMap((items) => Array.isArray(items) ? items : [])
    .find((item) => !candidateLooksUnavailable(item) && isNonEmptyString(candidateText(item)));
}

function normalizeRepairEvidence(value) {
  return stripHtml(value)
    .replace(/&nbsp;/giu, ' ')
    .replace(/\u00a0/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function candidateEvidenceText(item) {
  if (!item || candidateLooksUnavailable(item)) return null;
  const title = normalizeRepairEvidence(item.title);
  const summary = normalizeRepairEvidence(item.summary);
  if (!title && !summary) return null;
  if (!title || title === summary) return title || summary;
  return summary ? `${title} - ${summary}` : title;
}

function eventEvidenceEntries(marketResearch) {
  const conclusions = Array.isArray(marketResearch?.marketEventConclusions)
    ? marketResearch.marketEventConclusions
    : [];
  const suppliedSignals = Array.isArray(marketResearch?.marketEventSignals)
    ? marketResearch.marketEventSignals
    : [];
  let resolved = conclusions;
  const hasDirectionalConclusion = resolved.some((signal) => (
    ['positive', 'negative', 'mixed'].includes(signal?.direction)
    && signal?.primaryTarget?.scope !== 'stock'
  ));
  if (!hasDirectionalConclusion && suppliedSignals.length > 0) {
    resolved = resolveMarketEventSignals(suppliedSignals);
  }
  if (resolved.length === 0) {
    const derived = buildMarketEventSignals(marketResearch);
    resolved = resolveMarketEventSignals(derived);
  }

  const entries = resolved
    .filter((signal) => (
      ['positive', 'negative', 'mixed'].includes(signal?.direction)
      && signal?.primaryTarget?.scope !== 'stock'
      && (PHASE !== 'pre_market'
        || ((signal?.severity == null || signal.severity === 'high')
          && (signal?.confidence == null || signal.confidence === 'high' || signal.direction === 'mixed')))
    ))
    .map((signal) => {
      const text = cleanMarketEventHeadline(signal.directionEvidence ?? signal.headline ?? signal.summary ?? '');
      if (!isNonEmptyString(text) || PLACEHOLDER_COPY_RE.test(text)) return null;
      return {
        direction: signal.direction,
        label: signal.primaryTarget?.label ?? null,
        text,
        score: Number.isFinite(signal.score) ? signal.score : 0
      };
    })
    .filter(Boolean);

  const seen = new Set();
  return entries
    .sort((left, right) => right.score - left.score)
    .filter((entry) => {
      const key = `${entry.direction}:${entry.label ?? ''}:${entry.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function candidateEvidenceEntries(marketResearch) {
  const candidates = [
    ...(Array.isArray(marketResearch?.marketEventNewsCandidates) ? marketResearch.marketEventNewsCandidates : []),
    ...(Array.isArray(marketResearch?.sectorThemeNewsCandidates) ? marketResearch.sectorThemeNewsCandidates : []),
    ...(Array.isArray(marketResearch?.marketNews) ? marketResearch.marketNews : [])
  ];
  return candidates
    .map((item) => {
      const text = candidateEvidenceText(item);
      const targets = marketEventTargets(candidateTopicText(item));
      if (!text || targets.every((target) => target.scope === 'stock')) return null;
      return {
        direction: PHASE === 'pre_market' ? 'neutral' : marketEventDirection(candidateText(item), item.title),
        label: null,
        text,
        score: 0
      };
    })
    .filter(Boolean);
}

function formatEventEvidence(entry) {
  if (!entry) return null;
  if (entry.label && !entry.text.includes(entry.label)) {
    return `${entry.label} - ${entry.text}`;
  }
  return entry.text;
}

function firstEvidenceForDirection(entries, direction) {
  return entries.find((entry) => entry.direction === direction) ?? null;
}

function weatherFallback(entries, category) {
  const directions = new Set(entries.map((entry) => entry.direction));

  if (directions.has('mixed')) {
    if (category === 'sunny') return '혼조 결론 안에서 상대강도가 높은 업종을 확인합니다.';
    if (category === 'rainy') return '혼조 결론 안에서 하방 위험이 큰 업종을 확인합니다.';
    return '혼조 결론 안에서 업종별 선별 흐름을 확인합니다.';
  }

  if (directions.has('positive') && directions.has('negative')) {
    return '상방·하방 흐름이 엇갈려 업종별 차별화를 확인합니다.';
  }

  if (directions.has('positive')) {
    if (category === 'rainy') return '상방 흐름에서 상대 약세는 제한적이며 분리되는 업종을 점검합니다.';
    if (category === 'cloudy') return '상방 흐름 안에서 업종별 차별화를 확인합니다.';
  }

  if (directions.has('negative')) {
    if (category === 'sunny') return '하방 흐름에서 상대 강세는 제한적이며 분리되는 업종을 점검합니다.';
    if (category === 'cloudy') return '하방 흐름 안에서 업종별 차별화를 확인합니다.';
  }

  return null;
}

function firstInvestorFlowEvidence(marketResearch) {
  const flow = marketResearch?.investorFlows;
  const hasValues = Array.isArray(flow?.markets)
    && flow.markets.some((market) => (
      ['foreign', 'institution', 'retail'].some((key) => Number.isFinite(market?.netBuy?.[key]))
    ));
  if (hasValues) {
    const summary = summarizeInvestorFlows(flow);
    if (isNonEmptyString(summary) && !PLACEHOLDER_COPY_RE.test(summary)) return summary;
  }
  return candidateEvidenceText(firstUsableCandidate(marketResearch?.investorFlowNewsCandidates));
}

function investorFlowActors(text) {
  return [...new Set(String(text ?? '').match(/외국인|기관|개인|연기금|프로그램(?:\s*매매)?|선물(?:\s*포지션)?/gu) ?? [])];
}

function firstIndexEvidence(marketResearch) {
  const indicators = [
    ...(Array.isArray(marketResearch?.majorIndices) ? marketResearch.majorIndices : []),
    ...(Array.isArray(marketResearch?.indicators) ? marketResearch.indicators : [])
  ];
  const item = indicators.find((entry) => (
    isNonEmptyString(entry?.title)
    && (isNonEmptyString(entry?.changePercent) || isNonEmptyString(entry?.change) || isNonEmptyString(entry?.value))
  ));
  if (!item) return null;
  const value = [item.currentPrice ?? item.value, item.changePercent ?? item.change]
    .filter((entry) => isNonEmptyString(entry))
    .join(' ');
  return `${item.title}${value ? ` ${value}` : ''}`.trim();
}

function setBlankWriterField(target, section, field, value) {
  if (!isRecord(target[section])) target[section] = {};
  if (!isNonEmptyString(target[section][field]) && isNonEmptyString(value)) {
    target[section][field] = value;
  }
}

function repairPreMarketWriterReport(marketResearch, report) {
  if (PHASE !== 'pre_market') return report;

  const repaired = isRecord(report) ? { ...report } : {};
  for (const section of PRE_MARKET_WRITER_SECTIONS) {
    repaired[section] = isRecord(repaired[section]) ? { ...repaired[section] } : {};
  }

  const eventEntries = eventEvidenceEntries(marketResearch);
  const candidateEntries = candidateEvidenceEntries(marketResearch);
  const allEntries = [...eventEntries, ...candidateEntries];
  const positive = firstEvidenceForDirection(eventEntries, 'positive');
  const negative = firstEvidenceForDirection(eventEntries, 'negative');
  const mixed = firstEvidenceForDirection(eventEntries, 'mixed');
  const primary = allEntries[0] ?? null;
  const positiveText = formatEventEvidence(positive);
  const negativeText = formatEventEvidence(negative);
  const mixedText = formatEventEvidence(mixed);
  const primaryText = formatEventEvidence(primary);

  setBlankWriterField(
    repaired,
    'sectorWeather',
    'sunny',
    positiveText ?? weatherFallback(eventEntries, 'sunny')
  );
  setBlankWriterField(
    repaired,
    'sectorWeather',
    'rainy',
    negativeText ?? weatherFallback(eventEntries, 'rainy')
  );
  setBlankWriterField(
    repaired,
    'sectorWeather',
    'cloudy',
    mixedText
      ?? (positiveText && negativeText
        ? `${positiveText}와 ${negativeText}의 방향이 엇갈려 업종별 차별화를 확인합니다.`
        : weatherFallback(eventEntries, 'cloudy'))
  );

  const flowEvidence = firstInvestorFlowEvidence(marketResearch);
  const actors = investorFlowActors(flowEvidence);
  const actorLabel = actors.slice(0, 2).join('·') || '투자자별';
  setBlankWriterField(
    repaired,
    'investorFlowWatch',
    'continuity',
    flowEvidence ? `장 초반 ${flowEvidence} 흐름의 연속성을 확인합니다.` : null
  );
  setBlankWriterField(
    repaired,
    'investorFlowWatch',
    'keyInvestor',
    flowEvidence ? `${actorLabel} 흐름을 우선 확인합니다.` : null
  );
  setBlankWriterField(
    repaired,
    'investorFlowWatch',
    'checkPoint',
    flowEvidence ? `제공된 ${actorLabel} 흐름이 장 초반에도 이어지는지 확인합니다.` : null
  );

  const indexEvidence = firstIndexEvidence(marketResearch);
  const keywordEvidence = eventEntries
    .map((entry) => entry.label)
    .filter(Boolean)
    .slice(0, 3);
  setBlankWriterField(
    repaired,
    'openingStrategy',
    'keywords',
    keywordEvidence.length > 0
      ? keywordEvidence.join(', ')
      : primaryText
  );
  setBlankWriterField(
    repaired,
    'openingStrategy',
    'oneLineStrategy',
    primaryText ? `${primaryText}를 근거로 장 초반 방향성과 변동성을 확인합니다.` : null
  );
  setBlankWriterField(
    repaired,
    'openingStrategy',
    'expectedOpen',
    indexEvidence
      ? `${indexEvidence}를 반영한 장 초반 출발 방향성을 확인합니다.`
      : primaryText ? `${primaryText}를 반영한 장 초반 출발 방향성을 확인합니다.` : null
  );

  const disclosureEvidence = candidateEvidenceText(firstUsableCandidate(marketResearch?.disclosureNewsCandidates));
  const scheduleEvidence = candidateEvidenceText(firstUsableCandidate(marketResearch?.scheduleNewsCandidates));
  const majorNewsEvidence = primaryText
    ?? candidateEvidenceText(firstUsableCandidate(
      marketResearch?.marketEventNewsCandidates,
      marketResearch?.marketNews,
      marketResearch?.sectorThemeNewsCandidates
    ));
  setBlankWriterField(repaired, 'disclosuresAndNews', 'corporateDisclosure', disclosureEvidence);
  setBlankWriterField(repaired, 'disclosuresAndNews', 'majorNews', majorNewsEvidence);
  setBlankWriterField(repaired, 'disclosuresAndNews', 'schedule', scheduleEvidence);

  const stockEvidence = candidateEvidenceText(firstUsableCandidate(marketResearch?.stockNewsCandidates));
  const technicalEvidence = indexEvidence
    ?? candidateEvidenceText(firstUsableCandidate(marketResearch?.sectorThemeNewsCandidates));
  const eventDrivenEvidence = primaryText
    ?? disclosureEvidence
    ?? scheduleEvidence;
  setBlankWriterField(repaired, 'watchlist', 'leaders', stockEvidence ?? positiveText);
  setBlankWriterField(repaired, 'watchlist', 'technicals', technicalEvidence);
  setBlankWriterField(repaired, 'watchlist', 'eventDriven', eventDrivenEvidence);

  return repaired;
}

function prepareReportBeforeEvidenceBoundary(marketResearch, report) {
  const prepared = sanitizeBriefingCopy(report);
  const eventState = marketEventState(marketResearch);
  const riskGuarded = PHASE === 'pre_market'
    ? applyPreMarketEventGuard(prepared, eventState)
    : applyPostMarketEventGuard(prepared, eventState);
  if (PHASE === 'pre_market') {
    return {
      ...riskGuarded,
      disclosuresAndNews: {
        ...riskGuarded.disclosuresAndNews,
        corporateDisclosure: hasUsableCandidates(marketResearch?.disclosureNewsCandidates)
          ? riskGuarded.disclosuresAndNews?.corporateDisclosure
          : null,
        schedule: hasUsableCandidates(marketResearch?.scheduleNewsCandidates)
          ? riskGuarded.disclosuresAndNews?.schedule
          : null
      }
    };
  }
  if (PHASE === 'post_market' && !hasCurrentPostMarketInvestorFlows(marketResearch?.investorFlows)) {
    return {
      ...riskGuarded,
      investorFlows: newsBasedPostMarketInvestorFlows(marketResearch)
    };
  }
  return riskGuarded;
}

function prepareReportForPublish(marketResearch, report) {
  return finalizeEvidenceCopy(prepareReportBeforeEvidenceBoundary(marketResearch, report), marketResearch, {
    phase: PHASE,
    tradingDate: dateKey(),
    informationAsOf: PHASE === 'pre_market' ? PRE_MARKET_INFORMATION_AS_OF : (BRIEFING_AS_OF || marketResearch.collectedAt)
  });
}

const WRITER_REJECTED_QUALITY_ISSUES = new Set([
  'placeholder_copy',
  'unfinished_editorial_copy',
  'unbound_closing_copy',
  'unbound_rate_decision_copy',
  'unbound_policy_stage_copy',
  'dangling_source_separator',
  'stale_investor_flow_copy',
  'unavailable_investor_flow_copy',
  'unverified_investor_flow_copy',
  'investor_flow_copy_missing',
  'directional_weather_contradiction'
]);

function prepareAndValidateWriterReport(marketResearch, report) {
  const prepared = prepareReportForPublish(
    marketResearch,
    repairPreMarketWriterReport(marketResearch, report)
  );
  const issues = briefingQualityIssues(marketResearch, prepared)
    .filter((issue) => WRITER_REJECTED_QUALITY_ISSUES.has(issue));
  if (issues.length > 0) {
    const error = new Error(`briefing_writer_quality_failed:${issues.join(',')}`);
    error.code = 'briefing_writer_quality_failed';
    error.qualityIssues = issues;
    error.invalidFields = placeholderFieldPaths(prepared).slice(0, 12);
    throw error;
  }
  return prepared;
}

function reportSchema() {
  if (PHASE === 'post_market') {
    return {
      marketSummary: {
        kospi: '0,000.00 (▲/▼ 0.00%)',
        kosdaq: '0,000.00 (▲/▼ 0.00%)',
        summary: 'string'
      },
      investorFlows: {
        foreign: 'string',
        institution: 'string',
        retail: 'string'
      },
      sectorThemes: {
        strong: 'string',
        weak: null
      },
      notableStocks: {
        surging: ['첫 번째 종목명 — 근거에 있는 상승 사유', '두 번째 종목명 — 근거에 있는 상승 사유'],
        plunging: ['첫 번째 종목명 — 근거에 있는 하락 사유', '두 번째 종목명 — 근거에 있는 하락 사유']
      },
      tomorrowStrategy: {
        outlook: 'string',
        checklist: ['string', 'string', 'string']
      }
    };
  }

  return {
    openingStrategy: {
      keywords: 'string',
      oneLineStrategy: 'string',
      expectedOpen: 'string'
    },
    investorFlowWatch: {
      continuity: 'string',
      keyInvestor: 'string',
      checkPoint: 'string'
    },
    sectorWeather: {
      sunny: 'string',
      cloudy: 'string',
      rainy: 'string'
    },
    disclosuresAndNews: {
      corporateDisclosure: 'string',
      majorNews: 'string',
      schedule: 'string'
    },
    watchlist: {
      leaders: 'string',
      technicals: 'string',
      eventDriven: 'string'
    }
  };
}

function jsonSchemaFromPromptShape(value) {
  if (value === null) {
    return { type: ['string', 'null'] };
  }
  if (Array.isArray(value)) {
    return {
      type: 'array',
      minItems: value.length,
      items: jsonSchemaFromPromptShape(value[0] ?? 'string')
    };
  }
  if (value && typeof value === 'object') {
    const properties = Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, jsonSchemaFromPromptShape(entry)])
    );
    return {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false
    };
  }
  return { type: 'string' };
}

function reportJsonSchema() {
  return jsonSchemaFromPromptShape(reportSchema());
}

function buildPrompt(marketResearch) {
  const config = PHASE_CONFIG[PHASE];
  return [
    '너는 한국 증시 일일 브리핑을 작성하는 애널리스트다.',
    `브리핑 단계는 ${config.sessionLabel}이다.`,
    '아래 JSON에 포함된 수치와 문장만 근거로 사용한다.',
    '입력 JSON은 공개 데이터 소스(Yahoo Finance chart, Google News RSS 또는 장애 시 대체 뉴스 RSS, pykrx/KRX 투자자별 거래대금)를 정규화한 것이다.',
    'status가 unavailable인 항목은 근거에서 제외한다. 수치나 사실을 추정해 채우지 말고, 해당 섹션의 다른 확인된 근거만 사용한다.',
    '각 문장의 근거는 sources, marketNews, marketEventNewsCandidates, marketEventSignals, marketEventConclusions, investorFlows, investorFlowNewsCandidates, disclosureNewsCandidates, scheduleNewsCandidates, sectorThemeNewsCandidates, stockNewsCandidates 범위 안에서만 사용한다.',
    'marketEventSignals는 모든 최신 뉴스에서 대상, 방향, 범위, 강도, 복수 출처 확인 수를 계산한 우선순위 사건 목록이다.',
    'marketEventConclusions는 같은 대상의 상충 신호를 직접 가격 움직임, 시의성, 복수 출처, 제목 신뢰도로 합산한 최종 방향이다. 브리핑 방향과 업종 날씨는 이 결론을 우선한다.',
    'severity가 high인 결론을 최우선으로 반영하되, 업종 사건을 전체 지수 방향으로 과장하거나 개별 종목 사건을 업종 전체로 일반화하지 않는다.',
    '직접 가격 신호는 18시간, 구조적 사건은 24시간 안의 근거만 사용하며, 직접 가격 신호가 오래된 전망 기사보다 우선한다.',
    '같은 대상은 marketEventConclusions의 최종 방향에 해당하는 날씨 한 곳에만 배치한다. counterEvidence는 결론을 뒤집지 않는 보조 위험으로만 서술한다.',
    '하방 사건 대상은 강세 전환이나 주도주 후보로, 상방 사건 대상은 약세 업종으로 반대로 해석하지 않는다.',
    '장시작 외국인/기관 수급 관전 포인트는 investorFlows를 우선 사용하고, unavailable이면 investorFlowNewsCandidates에서 당일 장 전후 맥락만 추출해 작성한다.',
    '장마감 투자자별 수급 동향은 investorFlows의 당일 정형 수급만 사용한다. investorFlows가 unavailable이거나 최신 거래일이 오늘이 아니면 전일/과거 수급을 현재 장마감 수급처럼 쓰지 않는다.',
    '수급 코멘트가 뉴스 기반일 때도 "뉴스 기준", "보도 기준" 같은 메타 표현은 쓰지 말고, 확인된 흐름만 자연스럽게 서술한다.',
    '장시작 기업 공시는 disclosureNewsCandidates에서 실적, 유상증자, 무상증자, 계약, 자사주, 배당, M&A 관련 뉴스를 추출해 작성한다.',
    '장시작 주요 일정은 scheduleNewsCandidates에서 신규상장, 청약, 보호예수, 주총, 경제지표, 거래정지/변경상장 일정을 추출해 작성한다.',
    '장마감 업종별/테마별 흐름은 sectorThemeNewsCandidates와 marketNews에서 강세/약세 업종과 테마를 분리해 작성한다. 단, 같은 장의 확인된 약세 업종 근거가 없으면 sectorThemes.weak에 문자열이나 회피 문구를 만들지 말고 명시적으로 null을 출력한다. 약세 근거가 있으면 비어 있지 않은 근거 기반 문자열을 출력한다.',
    '장시작/장마감의 수급, 공시, 일정, 업종/테마 섹션에서 "확인 필요", "없음", "데이터 부족", "수집 실패" 같은 회피 문구는 금지한다.',
    '장마감 주요 특징주는 stockNewsCandidates에서 뉴스 제목/요약에 직접 언급된 종목만 사용한다.',
    '장마감 notableStocks.surging과 notableStocks.plunging은 각각 최소 2개 이상 작성한다. 상승과 하락의 방향을 확인된 기사 근거에 맞게 분리한다.',
    '개별 종목의 등락률(%) 수치는 어떤 필드에도 쓰지 않는다. 공식 종가 근거가 없는 종목 등락률 문장은 발행 전에 통째로 제거된다. 주요 특징주는 "종목명 — 상승/하락 사유" 형태로 종목명과 재료만 쓴다.',
    '주요 특징주 섹션에서 "확인 필요", "없음", "데이터 부족" 같은 회피 문구는 금지한다.',
    '투자 권유, 매수/매도 지시, 확정적 수익 표현은 금지한다.',
    '사용자에게 노출되는 문장은 한국어 존댓말로 작성한다.',
    `아래 ${config.sessionLabel} 전용 섹션 구조와 라벨을 유지한다.`,
    '출력 JSON은 지정된 모든 키를 반드시 포함하고, 섹션의 중첩 객체·배열 구조를 유지하며 문자열 항목과 배열 원소는 문자열로 작성한다. 단, 장마감 sectorThemes.weak만 같은 장의 확인된 약세 업종 근거가 없을 때 예외적으로 null이며, 키 자체를 생략해서는 안 된다.',
    '모든 출력 필드(특히 tomorrowStrategy.outlook과 checklist 포함)에서 확인 필요, 확인 불가, 확인되지 않았습니다 같은 미완성 표현을 쓰지 않는다. 전략과 체크리스트는 구체적으로 관찰할 변수와 조건을 완결된 문장으로 쓴다. 근거 없는 종목이나 수치를 만들어 항목 수를 채우지 않는다.',
    '반드시 JSON만 출력한다. 마크다운, 코드펜스, 설명 문장을 붙이지 않는다.',
    '',
    '출력 스키마:',
    JSON.stringify(reportSchema()),
    '',
    '입력 데이터:',
    JSON.stringify(marketResearch)
  ].join('\n');
}

function normalizeMarketResearch(raw, apiPayload = {}) {
  const citations = Array.isArray(apiPayload?.citations) ? apiPayload.citations : [];
  const searchResults = Array.isArray(apiPayload?.search_results) ? apiPayload.search_results : [];
  const sources = Array.isArray(raw.sources) && raw.sources.length > 0
    ? raw.sources
    : searchResults.map((item) => ({ title: item.title ?? item.url, url: item.url, date: item.date ?? item.last_updated ?? null }));

  const normalized = {
    generatedAt: raw.generatedAt ?? new Date().toISOString(),
    ...(raw.collectedAt ? { collectedAt: raw.collectedAt } : {}),
    ...(raw.informationAsOf || PHASE === 'pre_market'
      ? { informationAsOf: raw.informationAsOf ?? PRE_MARKET_INFORMATION_AS_OF }
      : {}),
    phase: raw.phase ?? PHASE,
    sessionLabel: raw.sessionLabel ?? PHASE_CONFIG[PHASE].sessionLabel,
    summary: raw.summary ?? { signal: 'yellow', totalScore: 0, delayed: true, guide: '공개 무키 데이터 소스 기준으로 시장 상황을 점검합니다.' },
    indicators: Array.isArray(raw.indicators) ? raw.indicators : [],
    majorIndices: Array.isArray(raw.majorIndices) ? raw.majorIndices : [],
    marketNews: Array.isArray(raw.marketNews) ? raw.marketNews : [],
    marketEventNewsCandidates: Array.isArray(raw.marketEventNewsCandidates) ? raw.marketEventNewsCandidates : [],
    marketEventSignals: Array.isArray(raw.marketEventSignals) ? raw.marketEventSignals : [],
    marketEventConclusions: Array.isArray(raw.marketEventConclusions) ? raw.marketEventConclusions : [],
    stockNewsCandidates: Array.isArray(raw.stockNewsCandidates) ? raw.stockNewsCandidates : [],
    investorFlowNewsCandidates: Array.isArray(raw.investorFlowNewsCandidates) ? raw.investorFlowNewsCandidates : [],
    disclosureNewsCandidates: Array.isArray(raw.disclosureNewsCandidates) ? raw.disclosureNewsCandidates : [],
    scheduleNewsCandidates: Array.isArray(raw.scheduleNewsCandidates) ? raw.scheduleNewsCandidates : [],
    sectorThemeNewsCandidates: Array.isArray(raw.sectorThemeNewsCandidates) ? raw.sectorThemeNewsCandidates : [],
    investorFlows: raw.investorFlows ?? { status: 'unavailable', reason: 'not_collected' },
    sourceStatus: raw.sourceStatus ?? {},
    dataQuality: raw.dataQuality ?? '공개 무키 데이터 소스 기반으로 생성되었습니다. unavailable 항목은 추정하지 않습니다.',
    sources,
    citations,
    searchResults
  };
  normalized.marketEventSignals = normalized.marketEventSignals.length > 0
    ? normalized.marketEventSignals
    : buildMarketEventSignals(normalized);
  normalized.marketEventConclusions = normalized.marketEventConclusions.length > 0
    ? normalized.marketEventConclusions
    : resolveMarketEventSignals(normalized.marketEventSignals);
  return normalized;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: {
      accept: 'application/json,text/plain,*/*',
      'user-agent': 'market-briefing-report/1.0'
    }
  });
  const body = await res.text();
  if (!res.ok) {
    const error = new Error(`fetch_failed_${res.status}`);
    error.status = res.status;
    error.body = body.slice(0, 500);
    error.retryAfter = res.headers?.get?.('retry-after') ?? null;
    throw error;
  }
  return JSON.parse(body);
}

async function fetchText(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: {
      accept: 'application/rss+xml,text/xml,text/html,*/*',
      'user-agent': 'market-briefing-report/1.0'
    }
  });
  const body = await res.text();
  if (!res.ok) {
    const error = new Error(`fetch_failed_${res.status}`);
    error.status = res.status;
    error.body = body.slice(0, 500);
    error.retryAfter = res.headers?.get?.('retry-after') ?? null;
    throw error;
  }
  return body;
}

function decodeXml(value) {
  return String(value ?? '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'");
}

function stripHtml(value) {
  return decodeXml(value).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function formatNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(value);
}

function formatChange(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const sign = value > 0 ? '+' : '';
  return `${sign}${formatNumber(value, digits)}`;
}

function trendFromChange(value) {
  if (!Number.isFinite(value)) return 'unknown';
  if (value > 0) return 'up';
  if (value < 0) return 'down';
  return 'flat';
}

function signalFromChangePercent(value) {
  if (!Number.isFinite(value)) return 'yellow';
  if (value > 0.2) return 'blue';
  if (value < -0.2) return 'red';
  return 'yellow';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractElementById(html, id) {
  const source = String(html ?? '');
  const openingTag = new RegExp(
    `<([a-z][\\w:-]*)\\b[^>]*\\bid\\s*=\\s*["']${escapeRegExp(id)}["'][^>]*>`,
    'iu'
  ).exec(source);
  if (!openingTag) return null;

  const tagName = openingTag[1].toLowerCase();
  const contentStart = openingTag.index + openingTag[0].length;
  const tagPattern = /<\/?([a-z][\w:-]*)(?:\s[^>]*)?>/giu;
  tagPattern.lastIndex = contentStart;
  let depth = 1;
  let token;

  while ((token = tagPattern.exec(source)) !== null) {
    const tokenTagName = token[1].toLowerCase();
    if (token[0].startsWith('</')) {
      if (tokenTagName !== tagName) continue;
      depth -= 1;
      if (depth === 0) {
        return {
          content: source.slice(contentStart, token.index),
          openTag: openingTag[0]
        };
      }
    } else if (!token[0].endsWith('/>') && tokenTagName === tagName) {
      depth += 1;
    }
  }

  return {
    content: source.slice(contentStart),
    openTag: openingTag[0]
  };
}

function numericTokens(value) {
  return [...String(value ?? '').matchAll(/[+-]?\d[\d,]*(?:\.\d+)?%?/g)]
    .map((match) => ({
      raw: match[0],
      value: Number(match[0].replaceAll(',', '').replace(/%$/u, '')),
      isPercent: match[0].endsWith('%')
    }))
    .filter((token) => Number.isFinite(token.value));
}

function applyNpayDirection(value, raw, direction) {
  const hasExplicitSign = /^[+-]/u.test(raw);
  if (!direction) {
    if (value === 0) return 0;
    throw new Error('npay_invalid_kospi_markup:missing_direction');
  }

  if (direction === 'dn' || direction === 'down') {
    if (hasExplicitSign && value > 0) {
      throw new Error('npay_invalid_kospi_markup:inconsistent_direction');
    }
    return -Math.abs(value);
  }

  if (direction === 'up') {
    if (hasExplicitSign && value < 0) {
      throw new Error('npay_invalid_kospi_markup:inconsistent_direction');
    }
    return Math.abs(value);
  }

  if (direction === 'same' || direction === 'no') {
    if (value !== 0) {
      throw new Error('npay_invalid_kospi_markup:inconsistent_direction');
    }
    return 0;
  }

  throw new Error('npay_invalid_kospi_markup:missing_direction');
}

function explicitNumericSign(raw) {
  if (/^\+/u.test(raw)) return 1;
  if (/^-/u.test(raw)) return -1;
  return null;
}

function assertNpayDirectionAgreement(changeToken, percentToken, change, direction) {
  if (change === 0) return;

  const changeSign = Math.sign(change);
  const directionSign = direction === 'dn' || direction === 'down'
    ? -1
    : direction === 'up' ? 1 : null;
  if (directionSign !== null && directionSign !== changeSign) {
    throw new Error('npay_invalid_kospi_markup:inconsistent_direction');
  }

  for (const token of [changeToken, percentToken]) {
    const rawSign = explicitNumericSign(token.raw);
    if (rawSign !== null && rawSign !== changeSign) {
      throw new Error('npay_invalid_kospi_markup:inconsistent_direction');
    }
  }
}

function parseNpayKospiIndex(html) {
  const quotient = extractElementById(html, 'quotient');
  const nowValue = extractElementById(html, 'now_value');
  const changeAndRate = extractElementById(html, 'change_value_and_rate');
  const direction = quotient?.openTag.match(/\b(up|dn|down|same|no)\b/iu)?.[1]?.toLowerCase();
  const current = numericTokens(stripHtml(nowValue?.content ?? ''))[0]?.value;
  const changes = numericTokens(stripHtml(changeAndRate?.content ?? ''));
  const changeToken = changes.find((token) => !token.isPercent);
  const percentToken = changes.find((token) => token.isPercent);

  if (!quotient || !nowValue || !changeAndRate || !Number.isFinite(current) || current <= 0 || !changeToken || !percentToken) {
    throw new Error('npay_invalid_kospi_markup:missing_grounded_value');
  }

  const change = applyNpayDirection(changeToken.value, changeToken.raw, direction);
  const changePercent = applyNpayDirection(percentToken.value, percentToken.raw, direction);
  assertNpayDirectionAgreement(changeToken, percentToken, change, direction);

  const parsed = {
    key: 'kospi',
    title: 'KOSPI',
    currentPrice: formatNumber(current),
    change: formatChange(change),
    changePercent: `${formatChange(changePercent)}%`,
    trend: trendFromChange(change),
    status: 'live',
    updatedAt: null,
    sourceUrl: NPAY_KOSPI_URL
  };

  if (!isGroundedMajorIndex(parsed)) {
    throw new Error('npay_invalid_kospi_markup:inconsistent_values');
  }
  return parsed;
}

function parseIndexNumber(value) {
  const parsed = Number.parseFloat(String(value ?? '').replaceAll(',', '').replace(/%$/u, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function isRawIndexMovementCoherent(current, change, changePercent) {
  if (![current, change, changePercent].every(Number.isFinite) || current <= 0) {
    return false;
  }
  const previous = current - change;
  if (!(previous > 0)) return false;
  const expectedPercent = (change / previous) * 100;
  if (change !== 0
    && changePercent === 0
    && Math.abs(expectedPercent) >= INDEX_ROUNDED_ZERO_PERCENT_LIMIT_PP) {
    return false;
  }
  return Math.abs(expectedPercent - changePercent) <= INDEX_PERCENT_TOLERANCE_PP + 1e-9;
}

function isCoherentIndex(index) {
  const current = parseIndexNumber(index?.currentPrice);
  const change = parseIndexNumber(index?.change);
  const changePercent = parseIndexNumber(index?.changePercent);
  if (!isRawIndexMovementCoherent(current, change, changePercent)) return false;

  const expectedTrend = trendFromChange(change);
  const actualTrend = String(index?.trend ?? '').toLowerCase();
  if (actualTrend !== expectedTrend) return false;

  const previous = current - change;
  const expectedPercent = (change / previous) * 100;
  const acceptsRoundedZeroPercent = change !== 0
    && changePercent === 0
    && Math.abs(expectedPercent) < INDEX_ROUNDED_ZERO_PERCENT_LIMIT_PP;

  if ((expectedTrend === 'up' && changePercent <= 0 && !acceptsRoundedZeroPercent)
    || (expectedTrend === 'down' && changePercent >= 0 && !acceptsRoundedZeroPercent)
    || (expectedTrend === 'flat' && changePercent !== 0)) {
    return false;
  }
  return true;
}

function isGroundedMajorIndex(index) {
  return index?.key === 'kospi'
    && index.status !== 'unavailable'
    && isCoherentIndex(index);
}

function errorReason(error) {
  return String(error?.message ?? error ?? 'unknown').replace(/\s+/g, ' ').slice(0, 240);
}

async function fetchNpayKospiIndex({ fetcher = fetchText } = {}) {
  return parseNpayKospiIndex(await fetcher(NPAY_KOSPI_URL));
}

function parseNpayDailyIndex(html, key, targetDate, { beforeTarget = false } = {}) {
  if (!['kospi', 'kosdaq'].includes(key)) throw new Error('unsupported_daily_index');
  let selected = null;
  for (const match of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...match[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => cell[1]);
    const sourceDate = stripHtml(cells[0] ?? '').trim().replaceAll('.', '-');
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(sourceDate)) continue;
    if (beforeTarget ? sourceDate >= targetDate : sourceDate !== targetDate) continue;
    if (selected && sourceDate <= selected.sourceDate) continue;
    const current = numericTokens(stripHtml(cells[1] ?? ''))[0]?.value;
    const changeToken = numericTokens(stripHtml(cells[2] ?? ''))[0];
    const rate = numericTokens(stripHtml(cells[3] ?? ''))[0]?.value;
    const arrow = cells[2]?.match(/ico_(up|down|same)\.gif/i)?.[1];
    if (!changeToken || !Number.isFinite(rate) || !Number.isFinite(current)) throw new Error('invalid_daily_index_values');
    const direction = arrow ?? (rate > 0 ? 'up' : rate < 0 ? 'down' : 'same');
    const change = applyNpayDirection(changeToken.value, changeToken.raw, direction);
    const index = {
      key, title: key.toUpperCase(), currentPrice: formatNumber(current),
      change: formatChange(change), changePercent: `${formatChange(rate)}%`,
      trend: trendFromChange(change), status: 'delayed',
      updatedAt: `${sourceDate}T00:00:00+09:00`, sourceDate,
      sourceUrl: `https://finance.naver.com/sise/sise_index_day.naver?code=${key.toUpperCase()}&page=1`
    };
    if (!isCoherentIndex(index)) throw new Error('inconsistent_daily_index_values');
    selected = index;
  }
  if (selected) return selected;
  throw new Error(`daily_index_date_unavailable:${key}:${targetDate}`);
}

async function fetchKospiIndexWithFallback({
  primary = () => fetchYahooIndex(YAHOO_SYMBOLS.find((item) => item.key === 'kospi')),
  fallback = () => fetchNpayKospiIndex(),
  retry = {},
  ...retryOverrides
} = {}) {
  const retryOptions = { ...retry, ...retryOverrides };
  let primaryError;
  try {
    const primaryIndex = await withMarketSourceRetry('yahoo:kospi', primary, retryOptions);
    if (isGroundedMajorIndex(primaryIndex)) {
      return { index: primaryIndex, source: 'yahoo' };
    }
    primaryError = new Error('unusable_index');
  } catch (error) {
    primaryError = error;
  }

  try {
    const fallbackIndex = await withMarketSourceRetry('npay:kospi', fallback, retryOptions);
    if (isGroundedMajorIndex(fallbackIndex)) {
      return { index: fallbackIndex, source: 'npay', primaryError: errorReason(primaryError) };
    }
    throw new Error('unusable_index');
  } catch (error) {
    throw new Error(`market_source_unavailable:kospi:yahoo=${errorReason(primaryError)};npay=${errorReason(error)}`);
  }
}

function summarizeNewsCandidates(items, limit = 4) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return items
    .slice(0, limit)
    .map((item) => `${item.title}${item.source ? ` (${item.source})` : ''}`)
    .join(' / ');
}

function normalizeYahooIndex({ key, title, symbol }, json) {
  const result = json?.chart?.result?.[0];
  const meta = result?.meta ?? {};
  const quote = result?.indicators?.quote?.[0] ?? {};
  const closes = Array.isArray(quote.close) ? quote.close.filter(Number.isFinite) : [];
  const current = Number.isFinite(meta.regularMarketPrice) ? meta.regularMarketPrice : closes.at(-1);
  const metadataPrevious = Number.isFinite(meta.previousClose) && meta.previousClose > 0
    ? meta.previousClose
    : null;
  const metadataChange = Number.isFinite(meta.regularMarketChange) ? meta.regularMarketChange : null;
  const metadataChangePercent = Number.isFinite(meta.regularMarketChangePercent)
    ? meta.regularMarketChangePercent
    : null;

  let change = null;
  let changePercent = null;
  if (Number.isFinite(current) && current > 0) {
    if (metadataChangePercent !== null) {
      if (metadataChangePercent <= -100) {
        throw new Error('yahoo_inconsistent_index:invalid_percent');
      }
      const previousFromPercent = current / (1 + (metadataChangePercent / 100));
      const changeFromPercent = current - previousFromPercent;
      if (!(previousFromPercent > 0) || !isRawIndexMovementCoherent(current, changeFromPercent, metadataChangePercent)) {
        throw new Error('yahoo_inconsistent_index:invalid_percent');
      }

      if (metadataChange !== null && !isRawIndexMovementCoherent(current, metadataChange, metadataChangePercent)) {
        throw new Error('yahoo_inconsistent_index:change_percent_conflict');
      }
      if (metadataPrevious !== null && !isRawIndexMovementCoherent(
        current,
        current - metadataPrevious,
        metadataChangePercent
      )) {
        throw new Error('yahoo_inconsistent_index:previous_close_conflict');
      }

      change = changeFromPercent;
      changePercent = metadataChangePercent;
    } else if (metadataChange !== null) {
      const previousFromChange = current - metadataChange;
      if (!(previousFromChange > 0)) {
        throw new Error('yahoo_inconsistent_index:invalid_change');
      }
      const changePercentFromChange = (metadataChange / previousFromChange) * 100;
      if (metadataPrevious !== null && !isRawIndexMovementCoherent(
        current,
        current - metadataPrevious,
        changePercentFromChange
      )) {
        throw new Error('yahoo_inconsistent_index:previous_close_conflict');
      }

      change = metadataChange;
      changePercent = changePercentFromChange;
    } else {
      const previous = metadataPrevious ?? closes.at(-2);
      if (Number.isFinite(previous) && previous > 0) {
        change = current - previous;
        changePercent = (change / previous) * 100;
      }
    }
  }

  const normalized = {
    key,
    title,
    currentPrice: Number.isFinite(current) ? formatNumber(current, 2) : null,
    change: Number.isFinite(change) ? formatChange(change) : null,
    changePercent: Number.isFinite(changePercent) ? `${formatChange(changePercent)}%` : null,
    trend: Number.isFinite(change) ? trendFromChange(change) : 'unknown',
    status: Number.isFinite(current) ? 'delayed' : 'unavailable',
    updatedAt: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
    sourceDate: meta.regularMarketTime
      ? dateKey(new Date(meta.regularMarketTime * 1000))
      : null,
    sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
    closeEvidence: yahooCloseEvidence(key, json)
  };

  if (Number.isFinite(change) && Number.isFinite(changePercent) && !isCoherentIndex(normalized)) {
    throw new Error('yahoo_inconsistent_index:normalized_values');
  }
  return normalized;
}

function normalizeYahooPriorSessionIndex({ key, title, symbol }, json, targetDate) {
  const result = json?.chart?.result?.[0];
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes)) return null;

  const byDate = new Map();
  timestamps.forEach((timestamp, index) => {
    const close = closes[index];
    if (!Number.isFinite(timestamp) || !Number.isFinite(close) || close <= 0) return;
    const sourceDate = dateKey(new Date(timestamp * 1000));
    if (sourceDate >= targetDate) return;
    const current = byDate.get(sourceDate);
    if (!current || timestamp > current.timestamp) byDate.set(sourceDate, { timestamp, close, sourceDate });
  });

  const sessions = [...byDate.values()].sort((left, right) => left.sourceDate.localeCompare(right.sourceDate));
  if (sessions.length < 2) return null;
  const latest = sessions.at(-1);
  const previous = sessions.at(-2);
  if (latest.sourceDate === previous.sourceDate) return null;
  const change = latest.close - previous.close;
  const changePercent = (change / previous.close) * 100;
  const index = {
    key,
    title,
    currentPrice: formatNumber(latest.close, 2),
    change: formatChange(change),
    changePercent: `${formatChange(changePercent)}%`,
    trend: trendFromChange(change),
    status: 'delayed',
    updatedAt: new Date(latest.timestamp * 1000).toISOString(),
    sourceDate: latest.sourceDate,
    sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`
  };
  if (!isCoherentIndex(index)) return null;
  return index;
}

async function fetchYahooIndex({ key, title, symbol }) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`;
  const json = await fetchJson(url);
  if (PHASE === 'pre_market' && ['kospi', 'kosdaq'].includes(key)) {
    const result = json?.chart?.result?.[0];
    const latestTimestamp = result?.meta?.regularMarketTime
      ?? (Array.isArray(result?.timestamp) ? result.timestamp.at(-1) : null);
    const latestUpdatedAt = Number.isFinite(latestTimestamp) ? new Date(latestTimestamp * 1000) : null;
    const latestSourceDate = latestUpdatedAt ? dateKey(latestUpdatedAt) : null;
    if (latestUpdatedAt && Date.parse(latestUpdatedAt) <= INFORMATION_CUTOFF_MS
      && latestSourceDate && latestSourceDate < PRE_MARKET_TRADING_DATE) {
      return normalizeYahooIndex({ key, title, symbol }, json);
    }
    const historical = normalizeYahooPriorSessionIndex({ key, title, symbol }, json, PRE_MARKET_TRADING_DATE);
    if (historical) return historical;
    throw new Error('index_prior_session_unavailable');
  }

  const index = normalizeYahooIndex({ key, title, symbol }, json);
  if (INFORMATION_CUTOFF_MS !== null && (!index.updatedAt || Date.parse(index.updatedAt) > INFORMATION_CUTOFF_MS)) {
    throw new Error('index_after_information_cutoff');
  }
  return index;
}

// Fallback provider, used only after Google News stayed unavailable through the
// cooled-down second pass. Items go through the same cutoff/freshness/anchor filters.
function bingNewsSearchUrl(query) {
  const plainQuery = String(query).replace(/\b(?:when|after|before):\S+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return `https://www.bing.com/news/search?q=${encodeURIComponent(plainQuery)}&format=rss&setlang=ko&cc=KR`;
}

function publisherUrlFromBingLink(link) {
  try {
    const url = new URL(link);
    const target = /(^|\.)bing\.com$/u.test(url.hostname) ? url.searchParams.get('url') : link;
    const publisher = new URL(target ?? '');
    return ['https:', 'http:'].includes(publisher.protocol) && !/(^|\.)bing\.com$/u.test(publisher.hostname)
      ? publisher.toString()
      : null;
  } catch {
    return null;
  }
}

function parseBingNewsRss(xml) {
  return [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)].map((match) => {
    const item = match[1];
    const headline = stripHtml(item.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
    const source = stripHtml(item.match(/<News:Source>([\s\S]*?)<\/News:Source>/i)?.[1]);
    const sourceUrl = publisherUrlFromBingLink(decodeXml(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? ''));
    const publishedAt = stripHtml(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]);
    const summary = stripHtml(item.match(/<description>([\s\S]*?)<\/description>/)?.[1]);
    // Match the Google News "headline - publisher" title convention used downstream.
    const title = headline && source && !headline.endsWith(` - ${source}`) ? `${headline} - ${source}` : headline;
    return { title, summary, source, publishedAt, sourceUrl };
  }).filter((item) => item.title && item.sourceUrl && item.source);
}

function parseGoogleNewsRss(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((match) => {
    const item = match[1];
    const title = stripHtml(item.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
    const link = decodeXml(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '');
    const source = stripHtml(item.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1]);
    const publishedAt = stripHtml(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]);
    const summary = stripHtml(item.match(/<description>([\s\S]*?)<\/description>/)?.[1]);
    return { title, summary, source, publishedAt, sourceUrl: link };
  }).filter((item) => item.title && item.sourceUrl);
}

function newsPublishedAtMs(item) {
  const parsed = Date.parse(item?.publishedAt ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

function rankFreshNewsCandidates(items, limit = 10, referenceTimeMs = Date.now()) {
  const fresh = [];
  const unavailable = [];

  for (const item of items) {
    if (item?.status === 'unavailable') {
      unavailable.push(item);
      continue;
    }

    const publishedAtMs = newsPublishedAtMs(item);
    if (publishedAtMs == null) continue;
    const ageMs = referenceTimeMs - publishedAtMs;
    if (ageMs < -NEWS_FUTURE_TOLERANCE_MS || ageMs > NEWS_MAX_AGE_MS) continue;
    fresh.push({ item, publishedAtMs });
  }

  fresh.sort((left, right) => right.publishedAtMs - left.publishedAtMs);
  return [
    ...fresh.map(({ item }) => item),
    ...unavailable
  ].slice(0, limit);
}

async function fetchGoogleNews(queries = NEWS_QUERIES, limit = 10, { candidateFilter, circuit = { failures: 0 }, provider = 'google' } = {}) {
  // Date-bounded backfills depend on Google search operators; never switch provider there.
  const useBing = provider === 'bing' && !BRIEFING_AS_OF;
  const collected = [];
  for (const query of queries) {
    if (circuit.failures >= 2) break;
    const searchQuery = BRIEFING_AS_OF
      ? `${query.replace(/when:\S+/g, '')} after:${dateKey(new Date(Date.parse(BRIEFING_AS_OF) - 86400000))} before:${dateKey(new Date(Date.parse(BRIEFING_AS_OF) + 86400000))}`
      : query;
    const url = useBing
      ? bingNewsSearchUrl(searchQuery)
      : `https://news.google.com/rss/search?q=${encodeURIComponent(searchQuery)}&hl=ko&gl=KR&ceid=KR:ko`;
    try {
      const items = (useBing ? parseBingNewsRss : parseGoogleNewsRss)(await withMarketSourceRetry(
        useBing ? 'bing-news' : 'google-news', () => fetchText(url), { baseDelayMs: GOOGLE_NEWS_RETRY_BASE_DELAY_MS }
      )).map((item) => ({ ...item, query }));
      circuit.failures = 0;
      collected.push(...items);
    } catch (error) {
      circuit.failures = isTransientMarketSourceError(error) ? circuit.failures + 1 : 0;
      collected.push({
        title: `${query} 뉴스 수집 실패`,
        summary: error.message,
        source: useBing ? 'Bing News RSS' : 'Google News RSS',
        publishedAt: null,
        sourceUrl: url,
        status: 'unavailable'
      });
    }
  }

  const seen = new Set();
  const deduplicated = collected.filter((item) => {
    const key = item.sourceUrl || item.title;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const filtered = candidateFilter
    ? deduplicated.filter((item) => item?.status === 'unavailable' || candidateFilter(item))
    : deduplicated;
  const eligible = INFORMATION_CUTOFF_MS !== null
    ? filtered.filter((item) => newsPublishedAtMs(item) != null && newsPublishedAtMs(item) <= INFORMATION_CUTOFF_MS)
    : filtered;
  return rankFreshNewsCandidates(eligible, limit, INFORMATION_CUTOFF_MS ?? Date.now());
}

async function fetchNewsCandidateGroup(queries, limit, statusKey, sourceStatus, options = {}) {
  try {
    const items = await fetchGoogleNews(queries, limit, options);
    sourceStatus[statusKey] = options.circuit?.failures >= 2
      ? (hasUsableCandidates(items) ? 'partial' : 'unavailable:google_news_circuit_open')
      : items.length === 0
      ? 'empty'
      : items.some((item) => item.status === 'unavailable') ? 'partial' : 'ok';
    return items;
  } catch (error) {
    sourceStatus[statusKey] = `unavailable:${error.message}`;
    return [];
  }
}

async function fetchNewsCandidateGroupWithFallback(primaryQueries, fallbackQueries, limit, statusKey, sourceStatus, options = {}) {
  const primarySourceStatus = {};
  const primary = await fetchNewsCandidateGroup(primaryQueries, limit, statusKey, primarySourceStatus, options);
  if (hasUsableCandidates(primary)) {
    sourceStatus[statusKey] = primarySourceStatus[statusKey];
    return primary;
  }

  const fallbackSourceStatus = {};
  const fallback = await fetchNewsCandidateGroup(
    fallbackQueries,
    limit,
    statusKey,
    fallbackSourceStatus,
    { ...options, candidateFilter: (item) => FALLBACK_NEWS_TITLE_ANCHOR_RE.test(item?.title ?? '') }
  );
  const items = [
    ...fallback,
    ...primary.filter((item) => item?.status === 'unavailable')
  ].slice(0, limit);
  const sourceStatuses = [primarySourceStatus[statusKey], fallbackSourceStatus[statusKey]];
  const hadUnavailableQueries = sourceStatuses.some((status) => (
    status === 'partial' || status?.startsWith('unavailable:')
  ));
  const hasUnavailableItems = items.some((item) => item?.status === 'unavailable');
  sourceStatus[statusKey] = options.circuit?.failures >= 2
    ? (hasUsableCandidates(items) ? 'partial' : 'unavailable:google_news_circuit_open')
    : items.length === 0
    ? 'empty'
    : hadUnavailableQueries || hasUnavailableItems ? 'partial' : 'ok';
  return items;
}

function investorFlowFailureKinds(investorFlows) {
  if (isInvestorFlowsAvailable(investorFlows)) return [];
  // Never log the raw collector error: it may contain subprocess arguments or credentials.
  const reason = String(investorFlows?.reason ?? '');
  const kinds = [
    ['collector_timeout', /timeout|timed out|ETIMEDOUT/iu],
    ['pykrx_unavailable', /No module named ['"]pykrx|pykrx_unavailable/iu],
    ['http_error', /HTTP Error|fetch_failed_\d{3}/iu],
    ['no_prior_session_data', /no_prior_session_flow_data/u],
    ['no_data_in_lookback', /no_investor_flow_data_within_/u],
    ['invalid_payload', /invalid_pykrx_payload/u],
    ['disabled', /disabled_by_env/u]
  ].filter(([, pattern]) => pattern.test(reason)).map(([kind]) => kind);
  return kinds.length ? kinds : ['source_unavailable'];
}

function unavailableInvestorFlows(reason) {
  return {
    status: 'unavailable',
    generatedAt: new Date().toISOString(),
    source: 'NAVER Finance/KRX + pykrx/KRX',
    reason,
    markets: []
  };
}

async function fetchInvestorFlows() {
  if (process.env.INVESTOR_FLOW_DISABLED === '1') {
    return unavailableInvestorFlows('disabled_by_env');
  }

  try {
    const { stdout } = await execFileAsync(
      process.env.PYTHON_BIN ?? 'python3',
      ['scripts/fetch_investor_flows.py'],
      {
        timeout: INVESTOR_FLOW_TIMEOUT_MS,
        maxBuffer: 1024 * 1024
      }
    );
    const parsed = JSON.parse(stdout);
    return parsed?.status ? parsed : unavailableInvestorFlows('invalid_pykrx_payload');
  } catch (error) {
    const stderr = error?.stderr ? ` ${String(error.stderr).slice(0, 500)}` : '';
    return unavailableInvestorFlows(`${error?.message ?? 'pykrx_failed'}${stderr}`.trim());
  }
}

function isInvestorFlowsAvailable(investorFlows) {
  return ['ok', 'partial'].includes(investorFlows?.status) && Array.isArray(investorFlows.markets) && investorFlows.markets.length > 0;
}

function formatFlowAmount(value) {
  if (!Number.isFinite(value)) return null;
  const absEok = Math.abs(value) / 100000000;
  const formatted = new Intl.NumberFormat('ko-KR', {
    maximumFractionDigits: absEok >= 100 ? 0 : 1
  }).format(absEok);
  return `${value >= 0 ? '순매수' : '순매도'} ${formatted}억원`;
}

function summarizeInvestorFlows(investorFlows) {
  if (!isInvestorFlowsAvailable(investorFlows)) return null;

  const summaries = investorFlows.markets.map((market) => {
    const foreign = formatFlowAmount(market?.netBuy?.foreign);
    const institution = formatFlowAmount(market?.netBuy?.institution);
    const retail = formatFlowAmount(market?.netBuy?.retail);
    return `${market.market} ${market.latestDate}: 외국인 ${foreign ?? '확인 불가'}, 기관 ${institution ?? '확인 불가'}, 개인 ${retail ?? '확인 불가'}`;
  });

  return summaries.join(' / ');
}

function normalizedFlowDate(value) {
  const text = String(value ?? '');
  if (/^\d{8}$/u.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  return /^\d{4}-\d{2}-\d{2}$/u.test(text) ? text : null;
}

function filterPreMarketInvestorFlows(investorFlows, targetDate = PRE_MARKET_TRADING_DATE) {
  if (PHASE !== 'pre_market') return investorFlows;
  const markets = (Array.isArray(investorFlows?.markets) ? investorFlows.markets : [])
    .map((market) => {
      const rows = Array.isArray(market?.recent)
        ? market.recent.map((row) => ({ date: normalizedFlowDate(row?.date), netBuy: row?.netBuy }))
        : [];
      const latestDate = normalizedFlowDate(market?.latestDate);
      if (latestDate && latestDate < targetDate && !rows.some((row) => row.date === latestDate)) {
        rows.push({ date: latestDate, netBuy: market?.netBuy });
      }
      const selected = rows
        .filter((row) => row.date && row.date < targetDate && row.netBuy && Object.values(row.netBuy).some(Number.isFinite))
        .sort((left, right) => left.date.localeCompare(right.date))
        .at(-1);
      if (!selected) return null;
      const netBuy = Object.fromEntries(['foreign', 'institution', 'retail']
        .filter((key) => Number.isFinite(selected.netBuy[key]))
        .map((key) => [key, selected.netBuy[key]]));
      if (Object.keys(netBuy).length === 0) return null;
      return {
        market: market.market,
        latestDate: selected.date,
        unit: market.unit,
        netBuy,
        source: market.source,
        sourceUrl: market.sourceUrl
      };
    })
    .filter(Boolean);

  if (markets.length === 0) {
    return {
      status: 'unavailable',
      generatedAt: investorFlows?.generatedAt ?? new Date().toISOString(),
      source: investorFlows?.source ?? 'NAVER Finance/KRX + pykrx/KRX',
      sourceUrls: investorFlows?.sourceUrls ?? [],
      reason: investorFlows?.status === 'unavailable'
        ? investorFlows.reason ?? 'investor_flow_data_unavailable'
        : 'no_prior_session_flow_data',
      markets: []
    };
  }

  return {
    status: markets.length === 2 && investorFlows?.status === 'ok' ? 'ok' : 'partial',
    generatedAt: investorFlows?.generatedAt ?? new Date().toISOString(),
    source: investorFlows?.source,
    sourceUrls: investorFlows?.sourceUrls ?? [],
    markets
  };
}

async function collectPublicMarketResearch({
  fetchInvestorFlowsImpl = fetchInvestorFlows,
  newsCircuitCooldownMs = GOOGLE_NEWS_CIRCUIT_COOLDOWN_MS,
  sleepFn = sleep
} = {}) {
  const indices = [];
  const sourceStatus = {};
  // Shared only within this collection; two exhausted transient queries stop the provider.
  const newsOptions = { circuit: { failures: 0 } };

  for (const item of YAHOO_SYMBOLS) {
    if (BRIEFING_AS_OF && ['kospi', 'kosdaq'].includes(item.key)) {
      const url = `https://finance.naver.com/sise/sise_index_day.naver?code=${item.key.toUpperCase()}&page=1`;
      const html = await withMarketSourceRetry(`npay-daily:${item.key}`, () => fetchText(url));
      indices.push(parseNpayDailyIndex(html, item.key, dateKey()));
      sourceStatus[`npay-daily:${item.key}`] = 'ok';
      continue;
    }
    if (PHASE === 'pre_market' && ['kospi', 'kosdaq'].includes(item.key)) {
      let yahooError;
      try {
        const index = await withMarketSourceRetry(`yahoo:${item.key}`, () => fetchYahooIndex(item));
        if (index.sourceDate && index.sourceDate < PRE_MARKET_TRADING_DATE) {
          indices.push(index);
          sourceStatus[`yahoo:${item.key}`] = 'ok';
          continue;
        }
        yahooError = new Error('index_not_from_completed_prior_session');
      } catch (error) {
        yahooError = error;
      }

      try {
        const url = `https://finance.naver.com/sise/sise_index_day.naver?code=${item.key.toUpperCase()}&page=1`;
        const html = await withMarketSourceRetry(`npay-daily:${item.key}`, () => fetchText(url));
        indices.push(parseNpayDailyIndex(html, item.key, PRE_MARKET_TRADING_DATE, { beforeTarget: true }));
        sourceStatus[`yahoo:${item.key}`] = `rejected:${errorReason(yahooError)}`;
        sourceStatus[`npay-daily:${item.key}`] = 'ok';
      } catch (dailyError) {
        indices.push({
          key: item.key,
          title: item.title,
          currentPrice: null,
          change: null,
          changePercent: null,
          trend: 'unknown',
          status: 'unavailable',
          updatedAt: null,
          sourceDate: null,
          sourceUrl: `https://finance.naver.com/sise/sise_index_day.naver?code=${item.key.toUpperCase()}&page=1`
        });
        sourceStatus[`yahoo:${item.key}`] = `unavailable:${errorReason(yahooError)}`;
        sourceStatus[`npay-daily:${item.key}`] = `unavailable:${errorReason(dailyError)}`;
      }
      continue;
    }
    if (item.key === 'kospi') {
      const selected = await fetchKospiIndexWithFallback();
      if (BRIEFING_AS_OF && selected.source !== 'yahoo') throw new Error('backfill_requires_timestamped_kospi');
      indices.push(selected.index);
      sourceStatus[`yahoo:${item.key}`] = selected.source === 'yahoo'
        ? 'ok'
        : `unavailable:${selected.primaryError}`;
      sourceStatus['npay:kospi'] = selected.source === 'npay' ? 'ok' : 'not_needed';
      continue;
    }

    try {
      indices.push(await withMarketSourceRetry(`yahoo:${item.key}`, () => fetchYahooIndex(item)));
      sourceStatus[`yahoo:${item.key}`] = 'ok';
    } catch (error) {
      indices.push({
        key: item.key,
        title: item.title,
        currentPrice: null,
        change: null,
        changePercent: null,
        trend: 'unknown',
        status: 'unavailable',
        updatedAt: null,
        sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(item.symbol)}`
      });
      sourceStatus[`yahoo:${item.key}`] = `unavailable:${error.message}`;
    }
  }

  const collectNewsGroups = async () => {
    const marketNews = await fetchNewsCandidateGroupWithFallback(
      NEWS_QUERIES,
      MARKET_NEWS_FALLBACK_QUERIES,
      10,
      'googleNews',
      sourceStatus,
      newsOptions
    );
    const marketEventNewsCandidates = await fetchNewsCandidateGroup(
      MARKET_EVENT_NEWS_QUERIES,
      20,
      'marketEventNewsCandidates',
      sourceStatus,
      newsOptions
    );
    const stockNewsCandidates = await fetchNewsCandidateGroup(NOTABLE_STOCK_QUERIES, 18, 'stockNewsCandidates', sourceStatus, newsOptions);
    const investorFlowNewsCandidates = await fetchNewsCandidateGroup(
      PHASE === 'post_market' && !BRIEFING_AS_OF
        ? [...POST_MARKET_INVESTOR_FLOW_NEWS_QUERIES, ...INVESTOR_FLOW_NEWS_QUERIES]
        : INVESTOR_FLOW_NEWS_QUERIES,
      12,
      'investorFlowNewsCandidates',
      sourceStatus,
      newsOptions
    );
    const disclosureNewsCandidates = await fetchNewsCandidateGroup(DISCLOSURE_NEWS_QUERIES, 12, 'disclosureNewsCandidates', sourceStatus, newsOptions);
    const scheduleNewsCandidates = await fetchNewsCandidateGroup(MARKET_SCHEDULE_QUERIES, 12, 'scheduleNewsCandidates', sourceStatus, newsOptions);
    const sectorThemeNewsCandidates = await fetchNewsCandidateGroupWithFallback(
      SECTOR_THEME_QUERIES,
      SECTOR_THEME_FALLBACK_QUERIES,
      14,
      'sectorThemeNewsCandidates',
      sourceStatus,
      newsOptions
    );
    return { marketNews, marketEventNewsCandidates, stockNewsCandidates, investorFlowNewsCandidates, disclosureNewsCandidates, scheduleNewsCandidates, sectorThemeNewsCandidates };
  };
  let newsGroups = await collectNewsGroups();
  // One cooled-down second pass when the provider circuit opened and the
  // evidence the source gate requires is still missing.
  if (newsOptions.circuit.failures >= 2
      && !hasUsableCandidates(newsGroups.marketNews)
      && !hasUsableCandidates(newsGroups.sectorThemeNewsCandidates)) {
    console.warn('[market-briefing] google-news circuit open; retrying news collection once after cooldown', {
      cooldownMs: newsCircuitCooldownMs
    });
    await sleepFn(newsCircuitCooldownMs);
    newsOptions.circuit.failures = 0;
    newsGroups = await collectNewsGroups();
  }
  // Google News still down after the cooldown: one pass through the fallback provider.
  if (!BRIEFING_AS_OF
      && newsOptions.circuit.failures >= 2
      && !hasUsableCandidates(newsGroups.marketNews)
      && !hasUsableCandidates(newsGroups.sectorThemeNewsCandidates)) {
    console.warn('[market-briefing] google-news unavailable after cooldown; collecting news from the fallback provider');
    newsOptions.circuit.failures = 0;
    newsOptions.provider = 'bing';
    newsGroups = await collectNewsGroups();
    sourceStatus.newsProvider = 'bing-news-rss-fallback';
  }
  const { marketNews, marketEventNewsCandidates, stockNewsCandidates, investorFlowNewsCandidates, disclosureNewsCandidates, scheduleNewsCandidates, sectorThemeNewsCandidates } = newsGroups;

  const investorFlows = filterPreMarketInvestorFlows(await fetchInvestorFlowsImpl());
  sourceStatus.investorFlows = isInvestorFlowsAvailable(investorFlows)
    ? investorFlows.status
    : `unavailable:${investorFlows.reason ?? 'unknown'}`;
  const investorFlowSummary = summarizeInvestorFlows(investorFlows);

  const indicators = indices.map((item) => ({
    key: item.key,
    title: item.title,
    value: item.currentPrice,
    change: item.changePercent,
    signal: signalFromChangePercent(Number.parseFloat(item.changePercent)),
    status: item.status,
    updatedAt: item.updatedAt,
    reason: item.status === 'unavailable' ? '공개 무키 소스에서 확인하지 못했습니다.' : `${item.title} 공개 지연 시세입니다.`,
    sourceUrl: item.sourceUrl
  }));

  indicators.push(
    {
      key: 'investor_flow',
      title: '투자자별 수급',
      value: investorFlowSummary,
      change: null,
      signal: 'yellow',
      status: isInvestorFlowsAvailable(investorFlows) ? 'delayed' : 'unavailable',
      updatedAt: PHASE === 'pre_market'
        ? investorFlows.markets?.map((market) => market.latestDate).filter(Boolean).sort().at(-1) ?? null
        : investorFlows.generatedAt ?? null,
      reason: isInvestorFlowsAvailable(investorFlows)
        ? `${investorFlows.source ?? 'KRX'} 투자자별 순매수 거래대금을 수집했습니다. 장시작 브리핑에서는 최신 완료 거래일 기준으로 해석합니다.`
        : `KRX 기반 정형 수급은 수집되지 않았고, investorFlowNewsCandidates 뉴스 후보를 보조 근거로 사용합니다: ${summarizeNewsCandidates(investorFlowNewsCandidates, 3) ?? investorFlows.reason ?? 'unknown'}`,
      sourceUrl: investorFlows.sourceUrls?.[0] ?? 'https://data.krx.co.kr/contents/MDC/MAIN/main/index.cmd'
    },
    {
      key: 'disclosures',
      title: '공시',
      value: summarizeNewsCandidates(disclosureNewsCandidates, 4),
      change: null,
      signal: 'yellow',
      status: disclosureNewsCandidates.length > 0 ? 'news_based' : 'unavailable',
      updatedAt: new Date().toISOString(),
      reason: disclosureNewsCandidates.length > 0
        ? 'Google News RSS 공시 전용 후보를 보조 근거로 사용합니다.'
        : '공시 전용 뉴스 후보를 수집하지 못했습니다.',
      sourceUrl: 'https://news.google.com/rss'
    }
  );

  const collectedAt = new Date().toISOString();
  return normalizeMarketResearch({
    generatedAt: PHASE === 'post_market' && BRIEFING_AS_OF
      ? new Date(BRIEFING_AS_OF).toISOString()
      : collectedAt,
    collectedAt,
    ...(PHASE === 'pre_market' ? { informationAsOf: PRE_MARKET_INFORMATION_AS_OF } : {}),
    phase: PHASE,
    sessionLabel: PHASE_CONFIG[PHASE].sessionLabel,
    summary: {
      signal: 'yellow',
      totalScore: 0,
      delayed: true,
      guide: 'Yahoo Finance 공개 지연 시세와 Google News RSS를 기준으로 작성합니다. unavailable 항목은 근거에서 제외하며 수치나 사실을 추정하지 않습니다.'
    },
    indicators,
    majorIndices: indices,
    marketNews,
    marketEventNewsCandidates,
    stockNewsCandidates,
    investorFlowNewsCandidates,
    disclosureNewsCandidates,
    scheduleNewsCandidates,
    sectorThemeNewsCandidates,
    investorFlows,
    dataQuality: isInvestorFlowsAvailable(investorFlows)
      ? `공개 데이터 소스 기반입니다. 지수는 지연 시세일 수 있고, 투자자별 수급은 ${investorFlows.source ?? 'KRX'} 최신 완료 거래일 기준입니다. 공시/일정/업종테마/특징주는 전용 뉴스 후보를 보조 근거로 사용합니다.`
      : '공개 데이터 소스 기반입니다. 지수는 지연 시세일 수 있고, 정형 수급 실패 시 투자자 수급 뉴스 후보를 보조 근거로 사용합니다. 공시/일정/업종테마/특징주는 전용 뉴스 후보를 근거로 작성합니다.',
    sourceStatus,
    sources: [
      { title: 'Yahoo Finance chart API', url: 'https://query1.finance.yahoo.com/v8/finance/chart/', date: null },
      { title: 'Npay Finance KOSPI (KRX-backed fallback)', url: NPAY_KOSPI_URL, date: null },
      { title: 'Google News RSS', url: 'https://news.google.com/rss', date: null },
      { title: 'KRX investor trading value via NAVER Finance or pykrx', url: investorFlows.sourceUrls?.[0] ?? 'https://data.krx.co.kr/contents/MDC/MAIN/main/index.cmd', date: null }
    ],
    citations: [],
    searchResults: []
  });
}

function mockMarketResearch() {
  return {
    generatedAt: new Date().toISOString(),
    phase: PHASE,
    sessionLabel: PHASE_CONFIG[PHASE].sessionLabel,
    summary: {
      signal: 'yellow',
      totalScore: 6,
      delayed: false,
      guide: '목업 데이터 기준으로 변동성 구간을 점검합니다.'
    },
    indicators: [
      {
        key: 'nasdaq_futures',
        title: '나스닥 선물',
        value: '-0.35%',
        change: '-0.35%',
        signal: 'yellow',
        status: 'live',
        updatedAt: 'mock',
        reason: '미국 성장주 선행 심리가 약해졌습니다.',
        sourceUrl: 'https://example.com/nasdaq-futures'
      },
      {
        key: 'vix',
        title: 'VIX',
        value: '18.2',
        change: '+0.8',
        signal: 'yellow',
        status: 'live',
        updatedAt: 'mock',
        reason: '변동성 지표가 경계권에 있습니다.',
        sourceUrl: 'https://example.com/vix'
      }
    ],
    majorIndices: [
      { key: 'kospi', title: 'KOSPI', currentPrice: '2,745.12', change: '-8.20', changePercent: '-0.30%', trend: 'down', status: 'live', updatedAt: 'mock', sourceUrl: 'https://example.com/kospi' },
      { key: 'kosdaq', title: 'KOSDAQ', currentPrice: '852.44', change: '+2.10', changePercent: '+0.25%', trend: 'up', status: 'live', updatedAt: 'mock', sourceUrl: 'https://example.com/kosdaq' }
    ],
    marketNews: [
      { title: '반도체 대형주 변동성 확대', summary: '외국인 수급과 미국 기술주 흐름을 함께 확인할 필요가 있습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/news-1' },
      { title: '원/달러 환율 경계감 지속', summary: '환율 흐름이 외국인 수급의 주요 변수로 남아 있습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/news-2' },
      { title: '미국 기술주 선물 약세', summary: '국내 성장주 투자심리에 부담을 줄 수 있습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/news-3' },
      { title: '2차전지 업종 변동성 확대', summary: '테마 내 종목별 차별화가 필요합니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/news-4' },
      { title: '기관 수급 업종별 편차', summary: '대형주와 중소형주의 체감 흐름이 다를 수 있습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/news-5' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자, 반도체 업황 기대에 상승', summary: '메모리 가격 회복 기대와 외국인 매수세가 부각됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/stock-1', query: 'mock 특징주' },
      { title: 'SK하이닉스, AI 반도체 수요 기대에 강세', summary: 'AI 서버 투자 확대 기대가 반영됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/stock-2', query: 'mock 특징주' },
      { title: 'HDC현대산업개발, 부동산 PF 우려에 약세', summary: '건설 업종 투자심리가 위축됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/stock-3', query: 'mock 특징주' },
      { title: '한화시스템, 우주항공 테마 차익실현에 하락', summary: '테마 과열 부담으로 매물이 출회됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/stock-4', query: 'mock 특징주' }
    ],
    investorFlowNewsCandidates: [
      { title: '외국인, 반도체 대형주 중심 순매수 지속', summary: '기관은 금융투자 중심으로 차익 실현 매물이 나왔습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/flow-1', query: 'mock 수급' },
      { title: '연기금, 코스피 대형주 매수 전환 여부 주목', summary: '선물 시장 외국인 포지션 변화가 장중 변수로 거론됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/flow-2', query: 'mock 수급' }
    ],
    disclosureNewsCandidates: [
      { title: 'A사, 대규모 공급계약 체결 공시', summary: '전일 장 마감 후 수주 공시가 확인됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/disclosure-1', query: 'mock 공시' },
      { title: 'B사, 자사주 취득 결정', summary: '주주환원 정책 강화 공시가 부각됐습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/disclosure-2', query: 'mock 공시' }
    ],
    scheduleNewsCandidates: [
      { title: '오늘 신규상장 및 보호예수 해제 일정', summary: '신규 상장주와 일부 보호예수 해제 물량이 예정돼 있습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/schedule-1', query: 'mock 일정' },
      { title: '미국 경제지표 발표 앞두고 관망세', summary: '장 시작 전 해외 지표 확인이 필요합니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/schedule-2', query: 'mock 일정' }
    ],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 강세, 메모리 가격 반등 기대', summary: '대형 반도체주가 지수 방어를 주도했습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/theme-1', query: 'mock 업종' },
      { title: '건설 업종 약세, 부동산 PF 우려 부각', summary: '금리 부담과 부실채권 우려가 투자심리를 제한했습니다.', source: 'Mock News', publishedAt: 'mock', sourceUrl: 'https://example.com/theme-2', query: 'mock 업종' }
    ],
    dataQuality: 'mock 데이터입니다.',
    sources: [{ title: 'Mock market source', url: 'https://example.com/news', date: null }],
    citations: [],
    searchResults: []
  };
}

function buildBriefingChatRequest(prompt, model = ANALYST_MODEL, options = {}) {
  const request = {
    model,
    messages: [
      {
        role: 'system',
        content: 'Return only valid JSON. Use only provided data. Do not provide investment advice.'
      },
      { role: 'user', content: prompt }
    ],
    temperature: 0.35
  };
  if (options.disableThinking) {
    request.thinking = { type: 'disabled' };
  }
  return request;
}

function buildOpenRouterBriefingRequest(prompt, model = ANALYST_MODEL) {
  return {
    ...buildBriefingChatRequest(prompt, model),
    max_tokens: 8192,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'market_briefing',
        strict: true,
        schema: reportJsonSchema()
      }
    },
    provider: {
      require_parameters: true,
      sort: 'latency'
    },
    reasoning: { enabled: false }
  };
}

function buildOpenCodeZenBriefingRequest(prompt, model = ANALYST_MODEL) {
  return buildBriefingChatRequest(prompt, model, { disableThinking: true });
}

async function callOpenCodeZen(prompt, options = {}) {
  const apiKey = options.apiKey ?? process.env.OPENCODE_ZEN_API_KEY;
  if (!apiKey) throw new Error('missing_opencode_zen_api_key');

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
  const { res, body } = await withDeadline(async (signal) => {
    const res = await fetchImpl(`${OPENCODE_ZEN_BASE_URL}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(buildOpenCodeZenBriefingRequest(prompt, options.model ?? ANALYST_MODEL))
    });
    return { res, body: await res.text() };
  }, timeoutMs);

  if (!res.ok) {
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {
      // Keep provider response bodies out of errors and logs.
    }
    throw makeProviderError('opencode_zen', res.status, payload);
  }

  const json = parseWriterResponse(body, 'opencode_zen');
  const rawReport = extractJson(json?.choices?.[0]?.message?.content ?? '');
  return validateReportShape(repairPreMarketWriterReport(options.marketResearch, rawReport));
}

async function callOpenRouter(prompt, options = {}) {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('missing_openrouter_api_key');

  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const model = options.model ?? ANALYST_MODEL;
  const timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
  const { res, body } = await withDeadline(async (signal) => {
    const res = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'http-referer': process.env.OPENROUTER_SITE_URL ?? 'https://thirdtype-dev.github.io',
        'x-title': process.env.OPENROUTER_APP_TITLE ?? 'Maedo Signal Market Briefing'
      },
      body: JSON.stringify(buildOpenRouterBriefingRequest(prompt, model))
    });
    return { res, body: await res.text() };
  }, timeoutMs);
  if (!res.ok) {
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {
      // Keep provider response bodies out of errors and logs.
    }
    throw makeProviderError('openrouter', res.status, payload);
  }

  const json = parseWriterResponse(body, 'openrouter');
  if (isRecord(json?.error)) {
    throw makeProviderError('openrouter', null, json);
  }
  if (!isRecord(json) || !Array.isArray(json.choices) || json.choices.length === 0) {
    const error = new Error('openrouter_invalid_response_envelope');
    error.retryable = true;
    throw error;
  }

  const choice = json.choices[0];
  if (choice?.finish_reason === 'length') {
    const error = new Error('openrouter_truncated_response');
    error.finishReason = 'length';
    error.retryable = true;
    throw error;
  }

  const content = choice?.message?.content;
  if (typeof content !== 'string') {
    const error = new Error(content == null ? 'empty_llm_response' : 'openrouter_invalid_json_response');
    error.retryable = true;
    throw error;
  }

  let rawReport;
  rawReport = parseStrictJsonContent(content, 'openrouter');

  if (!isRecord(rawReport)) {
    throw invalidReportShapeError(['root']);
  }

  const report = validateReportShape(repairPreMarketWriterReport(options.marketResearch, rawReport));
  console.info('[market-briefing] writer response', responseMetadata(json, model, now() - startedAt));
  return report;
}

async function callPrimaryWriter(prompt, options = {}) {
  if (ANALYST_PROVIDER === 'opencode-zen') return callOpenCodeZen(prompt, options);
  if (ANALYST_PROVIDER === 'openrouter') return callOpenRouter(prompt, options);
  throw new Error(`unsupported_analyst_provider_${ANALYST_PROVIDER}`);
}

function mockReport(marketResearch) {
  if (PHASE === 'post_market') {
    return {
      marketSummary: {
        kospi: '2,745.12 (▼ 0.30%)',
        kosdaq: '852.44 (▲ 0.25%)',
        summary: '미국 기술주 선물 약세에도 반도체 대형주 수급이 지수를 방어했고, 코스닥은 일부 성장주 반등으로 상대적으로 견조했습니다.'
      },
      investorFlows: {
        foreign: '순매수 우위. 반도체와 자동차 대형주 중심으로 매수세가 유입됐습니다.',
        institution: '프로그램 매매 영향으로 업종별 편차가 컸고, 금융과 배당주는 일부 차익 실현이 확인됐습니다.',
        retail: '코스닥 중소형 테마주와 2차전지 반등 구간에서 단기 매매 비중이 높았습니다.'
      },
      sectorThemes: {
        strong: '반도체 - 메모리 가격 반등 기대와 대형주 실적 개선 기대가 동시에 반영됐습니다.',
        weak: '건설/부동산 - 금리 부담과 부실 채권 우려가 투자심리를 제한했습니다.'
      },
      notableStocks: {
        surging: [
          '삼성전자, +1.8%, 외국인 순매수와 메모리 업황 개선 기대',
          '에코프로비엠, +3.2%, 2차전지 소재주 반등 흐름'
        ],
        plunging: [
          'HDC현대산업개발, -2.4%, 부동산 PF 우려 재부각',
          '한화시스템, -1.9%, 우주/방산 테마 차익 실현'
        ]
      },
      tomorrowStrategy: {
        outlook: '지수는 박스권 상단 확인 구간이며, 주도 업종의 거래대금 유지 여부가 다음 거래일 방향성을 가를 가능성이 큽니다.',
        checklist: [
          '미국 나스닥 선물과 필라델피아 반도체 지수 흐름',
          '원/달러 환율의 1차 저항선 돌파 여부',
          '외국인 선물 포지션과 프로그램 매매 방향'
        ]
      }
    };
  }

  return {
    openingStrategy: {
      keywords: '반도체 실적 랠리, 원/달러 환율 경계, 2차전지 반등 시도',
      oneLineStrategy: '지수 추격보다 장 초반 거래대금이 붙는 주도 업종 중심으로 눌림목 대응이 유리합니다.',
      expectedOpen: '전일 미국 기술주 혼조와 환율 부담을 함께 반영해 강보합 출발 후 업종별 차별화가 예상됩니다.'
    },
    investorFlowWatch: {
      continuity: '외국인의 반도체 업종 3거래일 연속 매수세가 유지되는지 확인합니다.',
      keyInvestor: '최근 매도세를 보였던 연기금이 대형주로 복귀하는지 주목합니다.',
      checkPoint: '선물 시장의 외국인 포지션 변화와 프로그램 매매 순매수 전환 여부를 함께 봅니다.'
    },
    sectorWeather: {
      sunny: '이차전지 - 전일 테슬라 반등과 리튬 가격 안정 기대가 투자심리를 보완합니다.',
      cloudy: '은행/금융 - 금리 변동성 확대 속 배당 매력과 차익 실현 압력이 공존합니다.',
      rainy: '건설/부동산 - 부실 채권 우려와 금리 부담이 이어져 방어적 접근이 필요합니다.'
    },
    disclosuresAndNews: {
      corporateDisclosure: '전일 장 마감 후 반도체 부품주의 실적 가이던스 상향 공시가 확인됐습니다.',
      majorNews: '정부의 첨단산업 세제 지원 확대 논의가 반도체와 배터리 밸류체인에 영향을 줄 수 있습니다.',
      schedule: '금일 신규 상장 종목과 일부 바이오주의 보호예수 해제 물량을 확인해야 합니다.'
    },
    watchlist: {
      leaders: '삼성전자, SK하이닉스 - 반도체 대형주 수급 연속성 확인 대상',
      technicals: 'LG에너지솔루션 - 단기 이동평균선 회복 여부와 거래대금 증가 여부 확인',
      eventDriven: '전일 공시 및 정책 뉴스에 노출된 반도체 소재주 중심으로 변동성 확대 가능성'
    }
  };
}

async function writeReport(marketResearch) {
  if (process.env.REPORT_LLM_MOCK === '1') {
    return { report: mockReport(marketResearch), writer: { provider: 'mock', model: 'mock', fallbackReason: null } };
  }

  const prompt = buildPrompt(marketResearch);
  const report = await withLlmRetry(ANALYST_PROVIDER, async (lastError) => (
    prepareAndValidateWriterReport(marketResearch, await callPrimaryWriter(
      buildWriterRetryPrompt(prompt, lastError), { marketResearch }
    ))
  ));
  return {
    report,
    writer: { provider: ANALYST_PROVIDER, model: ANALYST_MODEL, fallbackReason: null }
  };
}

function buildWriterRetryPrompt(prompt, error) {
  if (!error?.qualityIssues?.length && !String(error?.message ?? '').startsWith('invalid_report_shape:')) return prompt;
  const issues = error.qualityIssues?.join(',') ?? error.message;
  const fields = error.invalidFields?.length ? `\n수정이 필요한 필드: ${error.invalidFields.join(',')}` : '';
  return `${prompt}\n\n이전 응답 검증 결과: ${issues}${fields}\n출력 스키마의 필수 키를 모두 포함하고, "확인 필요", "확인 불가", "확인되지 않았습니다" 등 미완성 문구를 쓰지 않는다. 장마감 sectorThemes.weak는 같은 장의 확인된 약세 업종 근거가 없을 때만 명시적으로 null을 출력하며, 임의의 거부 문구를 null로 바꾸지 않는다. 입력의 확인된 근거만 사용하여 전체 JSON을 다시 작성한다. 근거 없는 사실이나 수치는 만들지 않는다.`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function labeledList(entries) {
  const visibleEntries = entries.filter(([, value]) => isNonEmptyString(value));
  return `<ul class="brief-list">${visibleEntries.map(([label, value]) => `<li><span class="item-label">${escapeHtml(label)}</span><span class="item-value">${escapeHtml(value)}</span></li>`).join('')}</ul>`;
}

function dateKey(value = new Date(BRIEFING_AS_OF || (BRIEFING_TRADING_DATE ? `${BRIEFING_TRADING_DATE}T00:00:00+09:00` : Date.now()))) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(value);
}

function renderArticle(report, publishedAt = new Date().toISOString()) {
  const config = PHASE_CONFIG[PHASE];
  const body = PHASE === 'post_market' ? renderPostMarketReport(report) : renderPreMarketReport(report);
  const articleClass = PHASE === 'post_market' ? 'report-post-market' : 'report-pre-market';
  const informationAsOfAttribute = PHASE === 'pre_market'
    ? ` data-information-as-of="${escapeHtml(PRE_MARKET_INFORMATION_AS_OF)}"`
    : '';
  const informationBasis = PHASE === 'pre_market'
    ? `<p class="information-basis">정보 기준: ${escapeHtml(PRE_MARKET_TRADING_DATE)} 08:30 KST</p>`
    : '';

  return `<article class="report ${articleClass}"${informationAsOfAttribute}>
      <div class="eyebrow published">${escapeHtml(config.eyebrow)}</div>
      <h1>${escapeHtml(dateKey())} ${escapeHtml(config.sessionLabel)}</h1>
${informationBasis}
${delayedPublicationNotice({ phase: PHASE, date: PRE_MARKET_TRADING_DATE, approvedDate: process.env.BRIEFING_DELAYED_PRE_MARKET_DATE, publishedAt })}
${body}
    </article>`;
}

function renderPreMarketReport(report) {
  return `<h2>① 오늘의 증시 키워드 &amp; 개장 전략</h2>
${labeledList([
  ['핵심 키워드', report.openingStrategy?.keywords],
  ['한줄 전략', report.openingStrategy?.oneLineStrategy],
  ['개장 예상', report.openingStrategy?.expectedOpen]
])}
<h2>② 외국인/기관 수급 관전 포인트</h2>
${labeledList([
  ['수급 연속성 체크', report.investorFlowWatch?.continuity],
  ['관심 주체', report.investorFlowWatch?.keyInvestor],
  ['체크 사항', report.investorFlowWatch?.checkPoint]
])}
<h2>③ 주요 업종별 기상도 (강세/약세 예보)</h2>
${labeledList([
  ['☀️ 강세 예보', report.sectorWeather?.sunny],
  ['☁️ 중립 예보', report.sectorWeather?.cloudy],
  ['☔ 약세 예보', report.sectorWeather?.rainy]
])}
<h2>④ 당일 핵심 공시 및 뉴스 요약</h2>
${labeledList([
  ['기업 공시', report.disclosuresAndNews?.corporateDisclosure],
  ['주요 뉴스', report.disclosuresAndNews?.majorNews],
  ['주요 일정', report.disclosuresAndNews?.schedule]
])}
<h2>⑤ 금일의 전략 종목 (Watchlist)</h2>
${labeledList([
  ['주도주 후보', report.watchlist?.leaders],
  ['기술적 관심주', report.watchlist?.technicals],
  ['이슈 종목', report.watchlist?.eventDriven]
])}`;
}

function renderPostMarketReport(report) {
  const plunging = Array.isArray(report.notableStocks?.plunging) && report.notableStocks.plunging.length > 0
    ? report.notableStocks.plunging.join(' / ')
    : '특징주 뉴스 후보에서 하락 종목을 재분류해야 합니다.';
  const surging = Array.isArray(report.notableStocks?.surging) && report.notableStocks.surging.length > 0
    ? report.notableStocks.surging.join(' / ')
    : '특징주 뉴스 후보에서 상승 종목을 재분류해야 합니다.';

  const hasInvestorFlows = report.investorFlows != null;
  const investorFlowSection = hasInvestorFlows
    ? `<h2>② 투자자별 수급 동향</h2>
${labeledList([
  ['외국인', report.investorFlows?.foreign],
  ['기관', report.investorFlows?.institution],
  ['개인', report.investorFlows?.retail]
])}
`
    : '';
  const sectorNumber = hasInvestorFlows ? '③' : '②';
  const stocksNumber = hasInvestorFlows ? '④' : '③';
  const strategyNumber = hasInvestorFlows ? '⑤' : '④';

  return `<h2>① 시장 총평</h2>
${labeledList([
  ['KOSPI', report.marketSummary?.kospi],
  ['KOSDAQ', report.marketSummary?.kosdaq],
  ['요약', report.marketSummary?.summary]
])}
${investorFlowSection}<h2>${sectorNumber} 업종별/테마별 흐름</h2>
${labeledList([
  ['✅ 강세 업종', report.sectorThemes?.strong],
  ['❌ 약세 업종', report.sectorThemes?.weak]
])}
<h2>${stocksNumber} 주요 특징주</h2>
${labeledList([
  ['급등 종목', surging],
  ['급락 종목', plunging]
])}
<h2>${strategyNumber} 내일의 투자 전략</h2>
${labeledList([
  ['시장 전망', report.tomorrowStrategy?.outlook],
  ['체크리스트', (report.tomorrowStrategy?.checklist ?? []).join(' / ')]
])}`;
}

function renderRoomScript() {
  return `<script>
    (() => {
      const READING_ROOM_PASSWORD = '1710';
      const READING_ROOM_AUTH_KEY = 'reading-room-auth';
      const params = new URLSearchParams(window.location.search);
      const isAppEntry = params.get('maedo_app') === '1'
        || params.get('source') === 'maedo-signal'
        || /\\bwv\\b|MaedoSignal|maedo-signal|com\\.maedo\\.signal/iu.test(window.navigator.userAgent);

      if (isAppEntry) {
        sessionStorage.setItem(READING_ROOM_AUTH_KEY, 'app');
        if (params.has('maedo_app') || params.has('source')) {
          params.delete('maedo_app');
          params.delete('source');
          const query = params.toString();
          window.history.replaceState(null, '', \`\${window.location.pathname}\${query ? \`?\${query}\` : ''}\${window.location.hash}\`);
        }
      } else if (sessionStorage.getItem(READING_ROOM_AUTH_KEY) !== 'ok') {
        const input = window.prompt('리딩방 비밀번호를 입력하세요');
        if (input === READING_ROOM_PASSWORD) {
          sessionStorage.setItem(READING_ROOM_AUTH_KEY, 'ok');
        } else {
          document.body.innerHTML = '<main class="page"><article class="report"><div class="eyebrow published">리딩방</div><h1>접근이 제한되었습니다</h1><p>비밀번호 확인 후 다시 접속해 주세요.</p></article></main>';
          return;
        }
      }

      const tabs = document.querySelectorAll('[data-room-tab]');
      tabs.forEach((tab) => {
        tab.addEventListener('click', () => {
          const href = tab.getAttribute('data-room-link');
          if (href) window.location.href = href;
        });
      });
    })();
  </script>`;
}

function decorateArticlePhase(article) {
  if (article.includes('report-pre-market') || article.includes('report-post-market')) return article;
  if (article.includes('장마감') || article.includes('장종료')) {
    return article.replace('<article class="report"', '<article class="report report-post-market"');
  }
  return article.replace('<article class="report"', '<article class="report report-pre-market"');
}

function shouldPreserveExistingReports() {
  return process.env.PRESERVE_EXISTING_REPORTS !== '0';
}

function extractArticles(html) {
  return extractBriefingArticles(html).map((article) => article.html);
}

async function readExistingOutputArticles() {
  try {
    return extractArticles(await readFile(resolve(OUTPUT_DIR, 'index.html'), 'utf-8'));
  } catch {
    return [];
  }
}

async function readExistingCommittedArticles() {
  if (process.env.REPORT_PREVIOUS_INDEX_PATH) {
    return extractArticles(await readFile(resolve(process.env.REPORT_PREVIOUS_INDEX_PATH), 'utf-8'));
  }
  return extractArticles(await readExistingCommittedReportHtml());
}

async function fetchPublishedArticles() {
  if (process.env.REPORT_LLM_MOCK === '1' && process.env.PRESERVE_EXISTING_REPORTS !== '1') return [];

  try {
    const res = await fetch(PUBLIC_REPORT_URL, {
      headers: {
        'user-agent': 'market-briefing-report/1.0'
      }
    });
    if (!res.ok) return [];
    return extractArticles(await res.text());
  } catch {
    return [];
  }
}

async function legacyArticles(currentArticle) {
  if (!shouldPreserveExistingReports()) return [];

  const config = PHASE_CONFIG[PHASE];
  const currentMarkers = [
    `<div class="eyebrow published">${escapeHtml(config.eyebrow)}</div>`,
    `<h1>${escapeHtml(dateKey())} ${escapeHtml(config.sessionLabel)}</h1>`
  ];
  const articles = [
    ...(await readExistingCommittedArticles()),
    ...(await readExistingOutputArticles()),
    ...(await fetchPublishedArticles())
  ];
  const seen = new Set([currentArticle]);

  return articles.filter((article) => {
    const isCurrentReport = currentMarkers.every((marker) => article.includes(marker));
    if (isCurrentReport || seen.has(article)) return false;
    seen.add(article);
    return true;
  });
}

async function readExistingCommittedReportHtml() {
  try {
    return await readFile(resolve(process.cwd(), 'report/index.html'), 'utf-8');
  } catch {
    return '';
  }
}

async function preserveExistingCommittedReportOutputs() {
  await mkdir(DATA_DIR, { recursive: true });
  await copyFile(resolve(process.cwd(), 'report/index.html'), resolve(OUTPUT_DIR, 'index.html'));
  await copyFile(resolve(process.cwd(), 'report/data/market-research.json'), resolve(DATA_DIR, 'market-research.json'));
  await copyFile(resolve(process.cwd(), 'report/data/report.json'), resolve(DATA_DIR, 'report.json'));
}

async function renderHtml(_marketResearch, report, writer) {
  const publishedAt = new Date().toISOString();
  const currentArticle = renderArticle(report, publishedAt);
  const articles = [currentArticle, ...(await legacyArticles(currentArticle))]
    .slice(0, 2)
    .map(decorateArticlePhase)
    .join('\n');

  return `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="google-adsense-account" content="${ADSENSE_CLIENT}" />
    <title>브리핑</title>
    <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}" crossorigin="anonymous"></script>
    <style>
${REPORT_STYLE}
    </style>
  </head>
  <body>
    <main class="page" data-published-at="${escapeHtml(publishedAt)}"${PHASE === 'pre_market' ? ` data-information-as-of="${escapeHtml(PRE_MARKET_INFORMATION_AS_OF)}"` : ''} data-writer-provider="${escapeHtml(writer.provider)}" data-writer-model="${escapeHtml(writer.model)}" data-fallback-reason="${escapeHtml(writer.fallbackReason ?? '')}">
      <section class="room-header">
        <h1 class="room-title">리딩방</h1>
        <div class="room-tabs" role="tablist" aria-label="리딩방 상단 탭">
          <button type="button" class="room-tab is-active" data-room-tab="briefing" aria-selected="true">브리핑</button>
          <button type="button" class="room-tab" data-room-tab="realtime" data-room-link="./realtime.html" aria-selected="false">실시간 급등</button>
        </div>
      </section>
      <section id="briefing-pane">
${articles}
      </section>
      <section class="disclaimer">본 서비스의 투자 정보는 단순 참고용이며, 종목 추천이나 투자 권유가 아닙니다. 최종적인 투자 결정과 그에 따른 책임은 투자자 본인에게 있음을 알려드립니다</section>
    </main>
    ${renderRoomScript()}
  </body>
</html>
`;
}

async function writePreparedReportArtifacts(marketResearch, inputReport, writer) {
  const report = prepareAndValidateWriterReport(marketResearch, inputReport);
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(resolve(DATA_DIR, 'market-research.json'), JSON.stringify(marketResearch, null, 2), 'utf-8');
  await writeFile(resolve(DATA_DIR, 'report.json'), JSON.stringify({ report, writer }, null, 2), 'utf-8');
  await writeFile(resolve(OUTPUT_DIR, 'index.html'), await renderHtml(marketResearch, report, writer), 'utf-8');
  return report;
}

async function main() {
  if (BRIEFING_TRADING_DATE && (!/^\d{4}-\d{2}-\d{2}$/.test(BRIEFING_TRADING_DATE)
      || !Number.isFinite(Date.parse(`${BRIEFING_TRADING_DATE}T00:00:00Z`))
      || new Date(`${BRIEFING_TRADING_DATE}T00:00:00Z`).toISOString().slice(0, 10) !== BRIEFING_TRADING_DATE
      || BRIEFING_TRADING_DATE !== dateKey(new Date(BRIEFING_AS_OF || Date.now())))) {
    throw new Error('invalid_briefing_trading_date:execution_date_or_backfill_must_match');
  }
  if (BRIEFING_AS_OF) {
    const existing = await readExistingCommittedReportHtml();
    const titles = [...existing.matchAll(/<h1>(\d{4}-\d{2}-\d{2} \d{2}:\d{2})<\/h1>/g)];
    if (titles.some((match) => match[1] > `${dateKey()} 16:00`)) throw new Error('backfill_would_replace_newer_briefing');
  }
  const marketResearch = process.env.REPORT_LLM_MOCK === '1' ? mockMarketResearch() : await collectPublicMarketResearch();
  console.info('[market-briefing] source coverage', {
    phase: PHASE,
    tradingDate: dateKey(),
    informationAsOf: marketResearch.informationAsOf ?? BRIEFING_AS_OF ?? marketResearch.generatedAt,
    generatedAt: marketResearch.generatedAt,
    collectedAt: marketResearch.collectedAt ?? null,
    marketNews: marketResearch.marketNews?.length ?? 0,
    stockNewsCandidates: marketResearch.stockNewsCandidates?.length ?? 0,
    sectorThemeNewsCandidates: marketResearch.sectorThemeNewsCandidates?.length ?? 0,
    investorFlows: marketResearch.investorFlows?.status ?? 'unavailable',
    investorFlowFailureKinds: investorFlowFailureKinds(marketResearch.investorFlows),
    newsCircuitOpen: Object.values(marketResearch.sourceStatus ?? {}).some((status) => status === 'unavailable:google_news_circuit_open')
  });
  // Reject missing evidence before spending time on the writer. Preserve a complete
  // report for this exact slot using the same policy as the final quality gate.
  const sourcePlan = resolveBriefingPublishPlan({
    marketResearch, existingHtml: await readExistingCommittedReportHtml()
  });
  if (sourcePlan.action === 'preserve_existing') {
    await preserveExistingCommittedReportOutputs();
    console.warn('[market-briefing] preserved existing complete report after source failure', { issues: sourcePlan.issues });
    return;
  }
  const { report: generatedReport, writer } = await writeReport(marketResearch);
  const report = prepareAndValidateWriterReport(marketResearch, generatedReport);
  const publishPlan = resolveBriefingPublishPlan({
    marketResearch,
    report,
    existingHtml: await readExistingCommittedReportHtml()
  });

  if (publishPlan.action === 'preserve_existing') {
    await preserveExistingCommittedReportOutputs();
    console.warn('[market-briefing] preserved existing complete report after degraded rerun', {
      issues: publishPlan.issues
    });
    return;
  }

  await writePreparedReportArtifacts(marketResearch, report, writer);

  console.log('[market-briefing] report generated', {
    output: resolve(OUTPUT_DIR, 'index.html'),
    researchProvider: process.env.REPORT_LLM_MOCK === '1' ? 'mock' : 'public-no-key',
    researchModel: process.env.REPORT_LLM_MOCK === '1' ? 'mock' : 'yahoo-finance+google-news-rss',
    writer
  });
}

// EX_TEMPFAIL (75): required public source evidence was unavailable. Only this
// failure class is regenerated by scripts/run-briefing-generation.mjs.
function isRetryableSourceFailure(error) {
  const message = String(error?.message ?? '');
  if (message.startsWith('market_source_unavailable:')) return true;
  if (!message.startsWith('briefing_quality_gate_failed:')) return false;
  const issues = message.slice('briefing_quality_gate_failed:'.length).split(',').filter(Boolean);
  return issues.length > 0 && issues.every((issue) => issue.endsWith('_source_unavailable'));
}

export const __testMainCompleted = main().catch((error) => {
  console.error('[market-briefing] failed', error);
  process.exit(isRetryableSourceFailure(error) ? 75 : 1);
});
export const __testIsRetryableSourceFailure = isRetryableSourceFailure;
export const __testParseBingNewsRss = parseBingNewsRss;
export const __testBingNewsSearchUrl = bingNewsSearchUrl;

export const __testResolveBriefingPublishPlan = resolveBriefingPublishPlan;
export const __testHasContradictoryPreMarketWeather = hasContradictoryPreMarketWeather;
export const __testSanitizeBriefingCopy = sanitizeBriefingCopy;
export const __testValidateReportShape = validateReportShape;
export const __testRepairPreMarketWriterReport = repairPreMarketWriterReport;
export const __testPrepareReportForPublish = prepareReportForPublish;
export const __testCandidateTopicText = candidateTopicText;
export const __testMarketEventSummary = marketEventSummary;
export const __testFlowDirectionsFromText = flowDirectionsFromText;
export const __testNewsBasedPostMarketInvestorFlows = newsBasedPostMarketInvestorFlows;
export const __testPrepareAndValidateWriterReport = prepareAndValidateWriterReport;
export const __testRenderPostMarketReport = renderPostMarketReport;
export const __testRenderPreMarketReport = renderPreMarketReport;
export const __testHasCurrentPostMarketInvestorFlows = hasCurrentPostMarketInvestorFlows;
export const __testIsTransientLlmError = isTransientLlmError;
export const __testWithLlmRetry = withLlmRetry;
export const __testRankFreshNewsCandidates = rankFreshNewsCandidates;
export const __testBuildMarketEventSignals = buildMarketEventSignals;
export const __testResolveMarketEventSignals = resolveMarketEventSignals;
export const __testMarketEventState = marketEventState;
export const __testBuildPrompt = buildPrompt;
export const __testBuildWriterRetryPrompt = buildWriterRetryPrompt;
export const __testReportSchema = reportSchema;
export const __testReportJsonSchema = reportJsonSchema;
export const __testBuildBriefingChatRequest = buildBriefingChatRequest;
export const __testBuildOpenRouterBriefingRequest = buildOpenRouterBriefingRequest;
export const __testCallOpenRouter = callOpenRouter;
export const __testWriteReport = writeReport;
export const __testNotableStockQueries = NOTABLE_STOCK_QUERIES;
export const __testParseNpayKospiIndex = parseNpayKospiIndex;
export const __testParseNpayDailyIndex = parseNpayDailyIndex;
export const __testFilterPreMarketInvestorFlows = filterPreMarketInvestorFlows;
export const __testFetchKospiIndexWithFallback = fetchKospiIndexWithFallback;
export const __testIsTransientMarketSourceError = isTransientMarketSourceError;
export const __testParseRetryAfterMs = parseRetryAfterMs;
export const __testMarketSourceRetryDelayMs = marketSourceRetryDelayMs;
export const __testWithMarketSourceRetry = withMarketSourceRetry;
export const __testNormalizeYahooIndex = normalizeYahooIndex;
export const __testNormalizeYahooPriorSessionIndex = normalizeYahooPriorSessionIndex;
export const __testFetchYahooIndex = fetchYahooIndex;
export const __testFetchGoogleNews = fetchGoogleNews;
export const __testIsCoherentIndex = isCoherentIndex;
export const __testIsGroundedMajorIndex = isGroundedMajorIndex;
export const __testFetchNewsCandidateGroupWithFallback = fetchNewsCandidateGroupWithFallback;
export const __testCollectPublicMarketResearch = collectPublicMarketResearch;
export const __testRenderArticle = renderArticle;
export const __testNewsQueries = NEWS_QUERIES;
export const __testSectorThemeQueries = SECTOR_THEME_QUERIES;
export const __testMarketNewsFallbackQueries = MARKET_NEWS_FALLBACK_QUERIES;
export const __testSectorThemeFallbackQueries = SECTOR_THEME_FALLBACK_QUERIES;

export const __testInvestorFlowFailureKinds = investorFlowFailureKinds;

export const __testWritePreparedReportArtifacts = writePreparedReportArtifacts;

export const __testCleanMarketEventHeadline = cleanMarketEventHeadline;
