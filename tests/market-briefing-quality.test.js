const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..');
const moduleCache = new Map();

test('daily index backfill selects the exact date and rejects missing or incoherent values', async () => {
  const module = await importBriefingModule();
  const row = '<tr><td>2026.09.07</td><td>6,995.39</td><td><img src="ico_up.gif">308.18</td><td>+4.61%</td></tr>';
  const parsed = module.__testParseNpayDailyIndex(row, 'kospi', '2026-09-07');
  assert.equal(parsed.currentPrice, '6,995.39');
  assert.equal(parsed.changePercent, '+4.61%');
  assert.equal(parsed.sourceDate, '2026-09-07');
  assert.throws(() => module.__testParseNpayDailyIndex(row, 'kospi', '2026-09-08'), /date_unavailable/);
  assert.throws(() => module.__testParseNpayDailyIndex(row.replace('+4.61%', '-4.61%'), 'kospi', '2026-09-07'), /inconsistent/);
});

test('daily index prior-session fallback selects the latest completed date across holidays', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const rows = [
    `<tr><td>${shiftTradingDate(tradingDate, -5).replaceAll('-', '.')}</td><td>100.00</td><td><img src="ico_up.gif">1.00</td><td>+1.01%</td></tr>`,
    `<tr><td>${shiftTradingDate(tradingDate, -3).replaceAll('-', '.')}</td><td>102.00</td><td><img src="ico_up.gif">2.00</td><td>+2.00%</td></tr>`,
    `<tr><td>${tradingDate.replaceAll('-', '.')}</td><td>152.00</td><td><img src="ico_up.gif">50.00</td><td>+49.02%</td></tr>`
  ].join('');
  const parsed = module.__testParseNpayDailyIndex(rows, 'kospi', tradingDate, { beforeTarget: true });
  assert.equal(parsed.sourceDate, shiftTradingDate(tradingDate, -3));
  assert.equal(parsed.currentPrice, '102.00');
  assert.equal(parsed.changePercent, '+2.00%');
});

test('Yahoo prior-session history ignores the after-cutoff bar and fails closed without two dates', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const response = yahooDailyFixture('^KS11', 7019.73, [6894.22998046875, 7007.72021484375, 7017.91015625, 7080.919921875, 7019.72998046875], tradingDate);
  const parsed = module.__testNormalizeYahooPriorSessionIndex(
    { key: 'kospi', title: 'KOSPI', symbol: '^KS11' },
    response,
    tradingDate
  );
  assert.equal(parsed.sourceDate, shiftTradingDate(tradingDate, -5));
  assert.equal(parsed.currentPrice, '7,080.92');
  assert.equal(parsed.change, '+63.01');
  assert.equal(Date.parse(parsed.updatedAt) <= Date.parse(`${tradingDate}T08:30:00+09:00`), true);
  assert.equal(module.__testNormalizeYahooPriorSessionIndex(
    { key: 'kospi', title: 'KOSPI', symbol: '^KS11' },
    { chart: { result: [{ timestamp: [1790553600], indicators: { quote: [{ close: [7019.73] }] } }] } },
    tradingDate
  ), null);
});

test('writer excludes unavailable evidence rather than requesting forbidden placeholder copy', async () => {
  const module = await importBriefingModule();
  const prompt = module.__testBuildPrompt({});
  assert.doesNotMatch(prompt, /unavailable인 항목은 확인 필요로 처리/);
  assert.match(prompt, /unavailable인 항목은 근거에서 제외/);
  assert.match(prompt, /수치나 사실을 추정해 채우지 말고/);
});

test('writer retry includes validation feedback without changing evidence or disclosing provider errors', async () => {
  const module = await importBriefingModule();
  const prompt = 'original evidence';
  assert.equal(module.__testBuildWriterRetryPrompt(prompt, new Error('HTTP error with private body')), prompt);
  const retry = module.__testBuildWriterRetryPrompt(prompt, { qualityIssues: ['placeholder_copy'] });
  assert.ok(retry.startsWith(prompt));
  assert.match(retry, /placeholder_copy/);
  assert.match(retry, /근거 없는 사실이나 수치는 만들지 않는다/);
  assert.match(module.__testBuildWriterRetryPrompt(prompt, new Error('invalid_report_shape:notableStocks.surging')), /notableStocks.surging/);
});

test('notable-stock searches cover fresh rising and falling articles', async () => {
  const module = await importBriefingModule();
  assert.ok(module.__testNotableStockQueries.includes('특징주 상승 when:1d'));
  assert.ok(module.__testNotableStockQueries.includes('특징주 하락 when:1d'));
});

test('post-market shape requires and renders both rising and falling stocks', async () => {
  const module = await importBriefingModule();
  const report = {
    marketSummary: { kospi: '2,700.00 (+1.00%)', kosdaq: '800.00 (+1.00%)', summary: '상승했습니다.' },
    investorFlows: { foreign: '순매수', institution: '순매수', retail: '순매도' },
    sectorThemes: { strong: '반도체', weak: '건설' },
    notableStocks: { surging: ['A 상승', 'B 상승'], plunging: ['C 하락', 'D 하락'] },
    tomorrowStrategy: { outlook: '수급을 점검합니다.', checklist: ['환율', '금리', '거래량'] }
  };
  assert.deepEqual(module.__testValidateReportShape(report).notableStocks, report.notableStocks);
  assert.match(module.__testRenderPostMarketReport(report), /급락 종목/);
  assert.match(module.__testRenderPostMarketReport(report), /C 하락/);
  assert.throws(() => module.__testValidateReportShape({ ...report, notableStocks: { surging: ['A', 'B'] } }), /notableStocks.plunging/);
  assert.throws(() => module.__testValidateReportShape({ ...report, notableStocks: { surging: [] } }), /notableStocks.surging/);
});

async function importBriefingModule(phase = 'post_market', asOf = undefined, tradingDate = undefined) {
  const previousAsOf = process.env.BRIEFING_AS_OF;
  const previousTradingDate = process.env.BRIEFING_TRADING_DATE;
  const previousCwd = process.cwd();
  const isolatedCwd = phase === 'post_market' && asOf
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-backfill-import-'))
    : null;
  if (isolatedCwd) process.chdir(isolatedCwd);
  if (asOf === undefined || asOf === null) delete process.env.BRIEFING_AS_OF;
  else process.env.BRIEFING_AS_OF = asOf;
  if (tradingDate !== undefined) {
    if (tradingDate == null) delete process.env.BRIEFING_TRADING_DATE;
    else process.env.BRIEFING_TRADING_DATE = tradingDate;
  } else if (phase === 'pre_market') {
    process.env.BRIEFING_TRADING_DATE = currentTradingDate();
  } else {
    delete process.env.BRIEFING_TRADING_DATE;
  }
  process.env.REPORT_LLM_MOCK = '1';
  process.env.PRESERVE_EXISTING_REPORTS = '0';
  process.env.BRIEFING_PHASE = phase;
  const resolvedAsOf = process.env.BRIEFING_AS_OF ?? null;
  const resolvedTradingDate = process.env.BRIEFING_TRADING_DATE ?? null;
  const cacheKey = `${phase}:${resolvedAsOf ?? ''}:${resolvedTradingDate ?? ''}`;
  try {
    if (moduleCache.has(cacheKey)) {
      return moduleCache.get(cacheKey);
    }
    const moduleUrl = `${pathToFileURL(path.join(repoRoot, 'scripts/generate-market-briefing.mjs')).href}?phase=${phase}&asOf=${encodeURIComponent(resolvedAsOf ?? '')}&tradingDate=${encodeURIComponent(resolvedTradingDate ?? '')}`;
    const module = await import(moduleUrl);
    moduleCache.set(cacheKey, module);
    return module;
  } finally {
    if (isolatedCwd) process.chdir(previousCwd);
    if (previousAsOf == null) delete process.env.BRIEFING_AS_OF;
    else process.env.BRIEFING_AS_OF = previousAsOf;
    if (previousTradingDate == null) delete process.env.BRIEFING_TRADING_DATE;
    else process.env.BRIEFING_TRADING_DATE = previousTradingDate;
  }
}

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function currentTradingDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function shiftTradingDate(date, offsetDays) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + offsetDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function newsRss(items) {
  const entries = items.map((item) => `<item><title>${escapeXml(item.title)}</title><link>${escapeXml(item.sourceUrl)}</link><source>${escapeXml(item.source ?? 'Test News')}</source><pubDate>${escapeXml(item.publishedAt)}</pubDate><description>${escapeXml(item.summary ?? '테스트 기사 요약')}</description></item>`).join('');
  return `<rss><channel>${entries}</channel></rss>`;
}

async function withGoogleNewsStub(handler, action) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    calls.push(url.searchParams.get('q'));
    return handler(url.searchParams.get('q'), url);
  };
  try {
    return { result: await action(), calls };
  } finally {
    global.fetch = originalFetch;
  }
}

async function withFetchStub(handler, action) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    calls.push(url);
    return handler(url);
  };
  try {
    return { result: await action(), calls };
  } finally {
    global.fetch = originalFetch;
  }
}

function rssResponse(items) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => newsRss(items)
  };
}

function jsonResponse(value) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(value)
  };
}

function errorResponse(status = 403) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    text: async () => 'blocked'
  };
}

function yahooDailyFixture(symbol, current, closes, targetDate = currentTradingDate()) {
  const timestampForOffset = (offset) => Math.floor(
    (Date.parse(`${targetDate}T00:00:00Z`) + offset * 24 * 60 * 60 * 1000) / 1000
  );
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          regularMarketTime: Math.floor(Date.parse(`${targetDate}T09:38:00+09:00`) / 1000),
          regularMarketPrice: current,
          regularMarketChange: 1,
          regularMarketChangePercent: 1.0101010101,
          previousClose: current - 1
        },
        timestamp: [-10, -7, -6, -5, 0].map(timestampForOffset),
        indicators: { quote: [{ close: closes }] }
      }],
      error: null
    }
  };
}

function indexQuoteFixture(symbol, regularMarketTime) {
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          regularMarketTime,
          regularMarketPrice: 100,
          regularMarketChange: 1,
          regularMarketChangePercent: 1.0101010101,
          previousClose: 99
        },
        timestamp: [1789948800, regularMarketTime],
        indicators: { quote: [{ close: [99, 100] }] }
      }],
      error: null
    }
  };
}

function recentBackfillAsOf() {
  const referenceDate = new Date(Date.now() - 36 * 60 * 60 * 1000);
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(referenceDate);
  return `${date}T16:00:00+09:00`;
}

test('Npay KOSPI fallback parser normalizes grounded current, change, and rate values', async () => {
  const module = await importBriefingModule();
  const parsed = module.__testParseNpayKospiIndex(`
    <div class="quotient up" id ="quotient">
      <em id ="now_value">2,745.12</em>
      <span id ="change_value_and_rate">
        <span class="tah p11">12.34</span>
        <span class="tah p11">0.45%</span>
      </span>
    </div>
  `);

  assert.deepEqual(parsed, {
    key: 'kospi',
    title: 'KOSPI',
    currentPrice: '2,745.12',
    change: '+12.34',
    changePercent: '+0.45%',
    trend: 'up',
    status: 'live',
    updatedAt: null,
    sourceUrl: 'https://finance.naver.com/sise/sise_index.naver?code=KOSPI'
  });
});

test('Npay KOSPI parser accepts directionless zero movement but rejects directionless nonzero movement', async () => {
  const module = await importBriefingModule();
  const neutral = module.__testParseNpayKospiIndex(`
    <div id="quotient">
      <em id="now_value">2,745.12</em>
      <span id="change_value_and_rate"><span>0.00</span><span>0.00%</span></span>
    </div>
  `);

  assert.equal(neutral.change, '0.00');
  assert.equal(neutral.changePercent, '0.00%');
  assert.equal(neutral.trend, 'flat');
  assert.throws(
    () => module.__testParseNpayKospiIndex(`
      <div id="quotient">
        <em id="now_value">2,745.12</em>
        <span id="change_value_and_rate"><span>12.34</span><span>0.45%</span></span>
      </div>
    `),
    /npay_invalid_kospi_markup:missing_direction/
  );
});

test('Npay KOSPI parser keeps the observed directed move when its percent rounds to zero', async () => {
  const module = await importBriefingModule();
  const parsed = module.__testParseNpayKospiIndex(`
    <div class="quotient dn" id="quotient">
      <em id="now_value">6,819.89</em>
      <span id="change_value_and_rate"><span>0.13</span><span>-0.00%</span></span>
    </div>
  `);

  assert.equal(parsed.change, '-0.13');
  assert.equal(parsed.changePercent, '-0.00%');
  assert.equal(parsed.trend, 'down');
  assert.equal(module.__testIsGroundedMajorIndex(parsed), true);

  assert.throws(
    () => module.__testParseNpayKospiIndex(`
      <div class="quotient dn" id="quotient">
        <em id="now_value">6,819.89</em>
        <span id="change_value_and_rate"><span>0.13</span><span>+0.00%</span></span>
      </div>
    `),
    /npay_invalid_kospi_markup:inconsistent_direction/
  );
});

test('coherent-index gate does not treat a non-tiny zero percent as grounded', async () => {
  const module = await importBriefingModule();
  assert.equal(module.__testIsCoherentIndex({
    key: 'kospi',
    currentPrice: '100.00',
    change: '-0.01',
    changePercent: '-0.00%',
    trend: 'down'
  }), false);
});

test('Yahoo normalization derives one coherent movement from the same baseline', async () => {
  const module = await importBriefingModule();
  const spec = { key: 'kospi', title: 'KOSPI', symbol: '^KS11' };
  const normalized = module.__testNormalizeYahooIndex(spec, {
    chart: {
      result: [{
        meta: {
          regularMarketPrice: 2745.12,
          previousClose: 2732.78,
          regularMarketChange: 12.34,
          regularMarketChangePercent: 0.451554826953
        },
        indicators: { quote: [{ close: [2732.78, 2745.12] }] }
      }]
    }
  });

  assert.equal(normalized.change, '+12.34');
  assert.equal(normalized.changePercent, '+0.45%');
  assert.equal(normalized.trend, 'up');
  assert.equal(module.__testIsGroundedMajorIndex(normalized), true);

  assert.throws(
    () => module.__testNormalizeYahooIndex(spec, {
      chart: {
        result: [{
          meta: {
            regularMarketPrice: 2745.12,
            previousClose: 2732.78,
            regularMarketChange: -8.20,
            regularMarketChangePercent: -0.30
          },
          indicators: { quote: [{ close: [2732.78, 2745.12] }] }
        }]
      }
    }),
    /yahoo_inconsistent_index:previous_close_conflict/
  );
});

test('Yahoo normalization prefers current metadata percent over sparse historical closes', async () => {
  const module = await importBriefingModule();
  const normalized = module.__testNormalizeYahooIndex(
    { key: 'kospi', title: 'KOSPI', symbol: '^KS11' },
    {
      chart: {
        result: [{
          meta: {
            regularMarketPrice: 6820.02,
            regularMarketChangePercent: 0.46
          },
          indicators: { quote: [{ close: [6808.21, 6912.37, null, null, 6820.02] }] }
        }]
      }
    }
  );

  assert.equal(normalized.currentPrice, '6,820.02');
  assert.equal(normalized.change, '+31.23');
  assert.equal(normalized.changePercent, '+0.46%');
  assert.equal(normalized.trend, 'up');
  assert.equal(module.__testIsGroundedMajorIndex(normalized), true);
});

test('KOSPI source retry handles transient failures at most three times without sleeping in tests', async () => {
  const module = await importBriefingModule();
  const calls = [];
  const delays = [];
  const fallbackIndex = {
    key: 'kospi',
    title: 'KOSPI',
    currentPrice: '2,745.12',
    change: '0.00',
    changePercent: '0.00%',
    trend: 'flat',
    status: 'live'
  };

  const result = await module.__testFetchKospiIndexWithFallback({
    primary: async () => {
      calls.push('yahoo');
      const error = new Error('fetch_failed_503');
      error.status = 503;
      throw error;
    },
    fallback: async () => {
      calls.push('npay');
      return fallbackIndex;
    },
    sleepFn: async (delayMs) => delays.push(delayMs),
    random: () => 0
  });

  assert.equal(result.source, 'npay');
  assert.deepEqual(calls, ['yahoo', 'yahoo', 'yahoo', 'npay']);
  assert.deepEqual(delays, [250, 500]);
});

test('KOSPI source retry honors Retry-After and does not retry permanent errors', async () => {
  const module = await importBriefingModule();
  const retryAfterDelays = [];
  const fallbackIndex = {
    key: 'kospi',
    title: 'KOSPI',
    currentPrice: '2,745.12',
    change: '0.00',
    changePercent: '0.00%',
    trend: 'flat',
    status: 'live'
  };

  let attempts = 0;
  const retryAfterResult = await module.__testFetchKospiIndexWithFallback({
    primary: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('fetch_failed_429');
        error.status = 429;
        error.retryAfter = '1';
        throw error;
      }
      return fallbackIndex;
    },
    fallback: async () => { throw new Error('fallback_should_not_run'); },
    sleepFn: async (delayMs) => retryAfterDelays.push(delayMs)
  });
  assert.equal(retryAfterResult.source, 'yahoo');
  assert.deepEqual(retryAfterDelays, [1000]);
  assert.equal(attempts, 2);

  let permanentAttempts = 0;
  const permanentResult = await module.__testFetchKospiIndexWithFallback({
      primary: async () => {
        permanentAttempts += 1;
        const error = new Error('fetch_failed_403');
        error.status = 403;
        throw error;
      },
      fallback: async () => fallbackIndex,
      sleepFn: async () => { throw new Error('permanent_error_should_not_sleep'); }
    });
  assert.equal(permanentResult.source, 'npay');
  assert.equal(permanentAttempts, 1);
});

test('KOSPI source selection keeps Yahoo primary and calls Npay only after primary failure', async () => {
  const module = await importBriefingModule();
  const yahooIndex = {
    key: 'kospi',
    title: 'KOSPI',
    currentPrice: '2,700.00',
    change: '-8.20',
    changePercent: '-0.30%',
    trend: 'down',
    status: 'delayed',
    updatedAt: '2026-08-20T07:00:00.000Z',
    sourceUrl: 'https://finance.yahoo.com/quote/%5EKS11'
  };
  const npayIndex = {
    ...yahooIndex,
    currentPrice: '2,701.00',
    sourceUrl: 'https://finance.naver.com/sise/sise_index.naver?code=KOSPI',
    status: 'live'
  };
  const primaryCalls = [];
  const primaryResult = await module.__testFetchKospiIndexWithFallback({
    primary: async () => {
      primaryCalls.push('yahoo');
      return yahooIndex;
    },
    fallback: async () => {
      primaryCalls.push('npay');
      return npayIndex;
    }
  });

  assert.equal(primaryResult.source, 'yahoo');
  assert.equal(primaryResult.index, yahooIndex);
  assert.deepEqual(primaryCalls, ['yahoo']);

  const fallbackCalls = [];
  const fallbackResult = await module.__testFetchKospiIndexWithFallback({
    primary: async () => {
      fallbackCalls.push('yahoo');
      throw new Error('yahoo_failed');
    },
    fallback: async () => {
      fallbackCalls.push('npay');
      return npayIndex;
    }
  });

  assert.equal(fallbackResult.source, 'npay');
  assert.equal(fallbackResult.index, npayIndex);
  assert.deepEqual(fallbackCalls, ['yahoo', 'npay']);
});

test('KOSPI fallback rejects markup without grounded percentage data and stops after both sources fail', async () => {
  const module = await importBriefingModule();
  assert.throws(
    () => module.__testParseNpayKospiIndex(`
      <div class="quotient dn" id="quotient">
        <em id="now_value">2,745.12</em>
        <span id="change_value_and_rate"><span>-12.34</span></span>
      </div>
    `),
    /npay_invalid_kospi_markup:missing_grounded_value/
  );

  await assert.rejects(
    () => module.__testFetchKospiIndexWithFallback({
      primary: async () => { throw new Error('yahoo_failed'); },
      fallback: async () => { throw new Error('npay_failed'); }
    }),
    /market_source_unavailable:kospi/
  );
});

test('post-market quality gate rejects KOSPI placeholder copy containing 확인 필요', async () => {
  const module = await importBriefingModule();
  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch: {
        investorFlows: { status: 'unavailable', markets: [] },
        sectorThemeNewsCandidates: [{ title: '반도체 업종 강세', summary: '반도체 업종이 강세였습니다.' }],
        stockNewsCandidates: [
          { title: 'A 상승', summary: 'A가 상승했습니다.' },
          { title: 'B 하락', summary: 'B가 하락했습니다.' }
        ]
      },
      report: {
        marketSummary: { kospi: '0,000.00 (확인 필요)' },
        investorFlows: null
      },
      existingHtml: ''
    }),
    /briefing_quality_gate_failed:placeholder_copy/
  );
});

function currentDateKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

test('market briefing preserves the existing complete session when a rerun loses all source coverage', async () => {
  const module = await importBriefingModule();
  const badResearch = {
    investorFlows: {
      status: 'unavailable',
      markets: [],
      reason: 'KOSPI:no_investor_flow_data_within_14_days:empty_pykrx_dataframe'
    },
    investorFlowNewsCandidates: [
      {
        title: '코스피 외국인 기관 순매수 순매도 뉴스 수집 실패',
        summary: 'fetch_failed_503',
        status: 'unavailable'
      }
    ],
    sectorThemeNewsCandidates: [
      {
        title: '오늘 강세 업종 약세 업종 코스피 코스닥 뉴스 수집 실패',
        summary: 'fetch_failed_503',
        status: 'unavailable'
      }
    ],
    stockNewsCandidates: [
      {
        title: '오늘 특징주 급등 급락 코스피 코스닥 뉴스 수집 실패',
        summary: 'fetch_failed_503',
        status: 'unavailable'
      }
    ]
  };

  const plan = module.__testResolveBriefingPublishPlan({
    marketResearch: badResearch,
    report: { marketSummary: { summary: '코스피가 하락했습니다.' } },
    existingHtml: `<article class="report report-post-market">
      <div class="eyebrow published">장마감 브리핑</div>
      <h1>${currentDateKey()} 16:00</h1>
      <h2>② 투자자별 수급 동향</h2>
      <p>뉴스 기준 외국인은 순매도세를 보였습니다.</p>
      <h2>③ 업종별/테마별 흐름</h2>
      <p>반도체 업종이 강세를 보였다는 보도가 있습니다.</p>
    </article>`
  });

  assert.equal(plan.action, 'preserve_existing');
  assert.deepEqual(plan.issues, [
    'sector_theme_source_unavailable',
    'notable_stock_source_unavailable'
  ]);
});

test('market briefing fails instead of publishing placeholder copy when no complete session exists', async () => {
  const module = await importBriefingModule();
  const research = {
    investorFlows: {
      status: 'ok',
      markets: [{ market: 'KOSPI', netBuy: { foreign: -100000000, institution: 200000000, retail: -100000000 } }]
    },
    investorFlowNewsCandidates: [],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 강세', summary: '반도체 업종이 강세를 보였습니다.' }
    ],
    stockNewsCandidates: [
      { title: '네이버 상승', summary: '네이버가 상승했습니다.' },
      { title: '대동기어 하락', summary: '대동기어가 하락했습니다.' }
    ]
  };
  const badReport = {
    marketSummary: {
      kospi: '8,203.84 (▼ 9.99%)',
      kosdaq: '891.52 (▼ 7.94%)',
      summary: '코스피와 코스닥이 급락했습니다.'
    },
    investorFlows: {
      foreign: '외국인 투자자 수급 데이터는 수집되지 않았습니다.',
      institution: '기관 투자자 수급 데이터는 수집되지 않았습니다.',
      retail: '개인 투자자 수급 데이터는 수집되지 않았습니다.'
    },
    sectorThemes: {
      strong: '반도체 업종 강세',
      weak: '일부 업종 약세'
    },
    notableStocks: {
      surging: ['네이버 상승', '펄어비스 상승'],
      plunging: ['대동기어 하락', '이노스페이스 하락']
    },
    tomorrowStrategy: {
      outlook: '수급 확인이 필요합니다.',
      checklist: ['외국인 수급 확인']
    }
  };

  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch: research,
      report: badReport,
      existingHtml: '<article class="report report-post-market"><h1>2026-01-01 16:00</h1></article>'
    }),
    /briefing_quality_gate_failed:placeholder_copy/
  );
});

test('market briefing removes news-basis boilerplate from visible copy', async () => {
  const module = await importBriefingModule();
  const cleaned = module.__testSanitizeBriefingCopy({
    marketSummary: {
      summary: '뉴스 기준, 코스피가 반등했습니다.'
    },
    investorFlows: {
      foreign: '뉴스 기준, 전일 외국인은 코스피에서 순매도한 것으로 나타났습니다.',
      institution: '보도 기준, 기관도 순매도했습니다.',
      retail: '개인은 순매수했습니다.'
    },
    tomorrowStrategy: {
      checklist: ['뉴스 기준, 외국인 수급 확인', '환율 확인']
    }
  });

  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes('뉴스 기준'), false);
  assert.equal(serialized.includes('보도 기준'), false);
  assert.equal(cleaned.investorFlows.foreign, '전일 외국인은 코스피에서 순매도한 것으로 나타났습니다.');
  assert.equal(cleaned.tomorrowStrategy.checklist[0], '외국인 수급 확인');
});

test('post-market briefing fails when investor flow copy describes the previous day', async () => {
  const module = await importBriefingModule();
  const research = {
    generatedAt: '2026-06-24T07:05:40.339Z',
    investorFlows: {
      status: 'unavailable',
      generatedAt: '2026-06-24T16:05:40+09:00',
      markets: [],
      reason: 'empty_pykrx_dataframe'
    },
    investorFlowNewsCandidates: [
      {
        title: '코스피, 외국인·기관 순매도에 8800선 하회',
        summary: '전일 코스피 수급 기사입니다.',
        publishedAt: 'Tue, 23 Jun 2026 01:55:34 GMT'
      }
    ],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 강세', summary: '반도체 업종이 강세를 보였습니다.' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자 상승', summary: '삼성전자가 상승했습니다.' },
      { title: 'LG전자 하락', summary: 'LG전자가 하락했습니다.' }
    ]
  };

  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch: research,
      report: {
        marketSummary: { kospi: '8,471.02 (▲3.26%)', kosdaq: '909.31 (▲2.00%)', summary: '코스피와 코스닥이 상승 마감했습니다.' },
        investorFlows: {
          foreign: '전일 외국인은 코스피에서 순매도한 것으로 나타났습니다.',
          institution: '전일 기관도 코스피에서 순매도한 것으로 나타났습니다.',
          retail: '전일 개인은 코스피에서 순매수한 것으로 나타났습니다.'
        },
        sectorThemes: { strong: '화장품·유통 업종 강세', weak: '반도체 업종 약세' },
        notableStocks: { surging: ['삼성전자 상승', 'SK하이닉스 상승'], plunging: ['LG전자 하락', 'SK스퀘어 하락'] },
        tomorrowStrategy: { outlook: '반도체 업종의 지속성을 확인해야 합니다.', checklist: ['수급 확인', '환율 확인', '미국 증시 확인'] }
      },
      existingHtml: ''
    }),
    /briefing_quality_gate_failed:stale_investor_flow_copy/
  );
});

test('post-market briefing fails when split investor flow sentences describe the previous day', async () => {
  const module = await importBriefingModule();
  const research = {
    investorFlows: {
      status: 'ok',
      markets: [{ market: 'KOSPI', netBuy: { foreign: -100000000, institution: -200000000, retail: 300000000 } }]
    },
    investorFlowNewsCandidates: [],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 약세', summary: '반도체 업종이 약세를 보였습니다.' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자 상승', summary: '삼성전자가 상승했습니다.' },
      { title: 'LG전자 하락', summary: 'LG전자가 하락했습니다.' }
    ]
  };

  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch: research,
      report: {
        marketSummary: { kospi: '7,246.79 (▼5.35%)', kosdaq: '785.00 (▼5.56%)', summary: '코스피와 코스닥이 급락했습니다.' },
        investorFlows: {
          foreign: '외국인은 최근 순매도 기조를 이어가며 지수 하락을 주도했습니다. 전일에는 삼성전자에 대해 1조8000억원 규모의 순매도가 확인됐습니다.',
          institution: '기관도 순매도에 동참했습니다.',
          retail: '개인은 순매수에 나섰습니다.'
        },
        sectorThemes: { strong: '인프라 업종 강세', weak: '반도체 업종 약세' },
        notableStocks: { surging: ['삼성전자 상승', 'SK하이닉스 상승'], plunging: ['LG전자 하락', 'SK스퀘어 하락'] },
        tomorrowStrategy: { outlook: '외국인 수급을 확인해야 합니다.', checklist: ['수급 확인', '환율 확인', '미국 증시 확인'] }
      },
      existingHtml: ''
    }),
    /briefing_quality_gate_failed:stale_investor_flow_copy/
  );
});

test('post-market briefing omits the investor-flow section when current structured flows are unavailable', async () => {
  const module = await importBriefingModule();
  const marketResearch = {
    investorFlows: {
      status: 'unavailable',
      markets: [],
      reason: 'KOSPI:no_investor_flow_data_within_14_days:empty_pykrx_dataframe'
    },
    investorFlowNewsCandidates: [
      { title: '외국인 순매도 관련 뉴스', summary: '외국인 수급 관련 보도입니다.' }
    ],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 약세', summary: '반도체 업종이 약세를 보였습니다.' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자 상승', summary: '삼성전자가 상승했습니다.' },
      { title: 'LG전자 하락', summary: 'LG전자가 하락했습니다.' }
    ]
  };
  const report = {
    marketSummary: { kospi: '7,246.79 (▼5.35%)', kosdaq: '785.00 (▼5.56%)', summary: '코스피와 코스닥이 급락했습니다.' },
    investorFlows: {
      foreign: '외국인은 최근 순매도 기조를 이어가며 지수 하락을 주도했습니다. 전일에는 삼성전자에 대해 1조8000억원 규모의 순매도가 확인됐습니다.',
      institution: '기관도 순매도에 동참했습니다.',
      retail: '개인은 순매수에 나섰습니다.'
    },
    sectorThemes: { strong: '인프라 업종 강세', weak: '반도체 업종 약세' },
    notableStocks: { surging: ['삼성전자 상승', 'SK하이닉스 상승'], plunging: ['LG전자 하락', 'SK스퀘어 하락'] },
    tomorrowStrategy: { outlook: '외국인 수급을 확인해야 합니다.', checklist: ['수급 확인', '환율 확인', '미국 증시 확인'] }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.equal(JSON.stringify(prepared).includes('전일'), false);
  assert.equal(prepared.investorFlows, null);
  assert.equal(
    module.__testResolveBriefingPublishPlan({
      marketResearch,
      report: prepared,
      existingHtml: ''
    }).action,
    'publish_new'
  );
  const rendered = module.__testRenderPostMarketReport(prepared);
  assert.equal(rendered.includes('투자자별 수급 동향'), false);
  assert.equal(rendered.includes('확정 전'), false);
  assert.match(rendered, /<h2>② 업종별\/테마별 흐름<\/h2>/);
});

test('post-market briefing omits model copy when structured flows are stale or incomplete', async () => {
  const module = await importBriefingModule();
  const report = {
    investorFlows: {
      foreign: '외국인은 순매수했습니다.',
      institution: '기관은 순매도했습니다.',
      retail: '개인은 순매도했습니다.'
    }
  };
  const staleResearch = {
    investorFlows: {
      status: 'ok',
      markets: [
        { market: 'KOSPI', latestDate: '2026-01-01', netBuy: { foreign: 1, institution: -1, retail: -1 } },
        { market: 'KOSDAQ', latestDate: '2026-01-01', netBuy: { foreign: 1, institution: -1, retail: -1 } }
      ]
    }
  };
  const partialResearch = {
    investorFlows: {
      status: 'partial',
      markets: [
        { market: 'KOSPI', latestDate: currentDateKey(), netBuy: { foreign: 1, institution: -1, retail: -1 } }
      ]
    }
  };

  assert.equal(module.__testPrepareReportForPublish(staleResearch, report).investorFlows, null);
  assert.equal(module.__testPrepareReportForPublish(partialResearch, report).investorFlows, null);
});

test('post-market briefing keeps investor-flow copy only with complete current KOSPI and KOSDAQ values', async () => {
  const module = await importBriefingModule();
  const marketResearch = {
    investorFlows: {
      status: 'ok',
      markets: [
        { market: 'KOSPI', latestDate: currentDateKey(), netBuy: { foreign: 1, institution: -1, retail: -1 } },
        { market: 'KOSDAQ', latestDate: currentDateKey(), netBuy: { foreign: 2, institution: -2, retail: 0 } }
      ]
    }
  };
  const report = {
    investorFlows: {
      foreign: '외국인은 양 시장 합산 순매수했습니다.',
      institution: '기관은 양 시장 합산 순매도했습니다.',
      retail: '개인은 혼조를 보였습니다.'
    }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.deepEqual(prepared.investorFlows, report.investorFlows);
  assert.equal(module.__testHasCurrentPostMarketInvestorFlows(marketResearch.investorFlows), true);
  assert.match(module.__testRenderPostMarketReport({
    ...prepared,
    marketSummary: {},
    sectorThemes: {},
    notableStocks: { surging: [], plunging: [] },
    tomorrowStrategy: { checklist: [] }
  }), /투자자별 수급 동향/);
});

test('writer quality validation rejects placeholder copy before publish planning', async () => {
  const module = await importBriefingModule();
  const marketResearch = {
    investorFlows: {
      status: 'ok',
      markets: [
        { market: 'KOSPI', latestDate: currentDateKey(), netBuy: { foreign: -322600000000, institution: 1131400000000, retail: -772300000000 } },
        { market: 'KOSDAQ', latestDate: currentDateKey(), netBuy: { foreign: -160100000000, institution: 582500000000, retail: -424500000000 } }
      ]
    }
  };

  assert.throws(
    () => module.__testPrepareAndValidateWriterReport(marketResearch, {
      investorFlows: {
        foreign: '외국인 수급 데이터는 수집되지 않았습니다.',
        institution: '기관 수급 데이터는 수집되지 않았습니다.',
        retail: '개인 수급 데이터는 수집되지 않았습니다.'
      }
    }),
    /briefing_writer_quality_failed:placeholder_copy/
  );

  const accepted = module.__testPrepareAndValidateWriterReport(marketResearch, {
    investorFlows: {
      foreign: '외국인은 KOSPI 3,226억원, KOSDAQ 1,601억원 순매도했습니다.',
      institution: '기관은 KOSPI 1조1,314억원, KOSDAQ 5,825억원 순매수했습니다.',
      retail: '개인은 KOSPI 7,723억원, KOSDAQ 4,245억원 순매도했습니다.'
    }
  });

  assert.match(accepted.investorFlows.foreign, /KOSPI 3,226억원/);
});

test('post-market quality gate rejects unavailable-flow prose regardless of exact wording', async () => {
  const module = await importBriefingModule();
  const marketResearch = {
    investorFlows: { status: 'unavailable', markets: [] },
    investorFlowNewsCandidates: [{ title: '당일 수급 기사', summary: '수급 기사입니다.' }],
    sectorThemeNewsCandidates: [{ title: '반도체 강세', summary: '반도체 업종이 강세였습니다.' }],
    stockNewsCandidates: [
      { title: 'A 상승', summary: 'A가 상승했습니다.' },
      { title: 'B 하락', summary: 'B가 하락했습니다.' }
    ]
  };

  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch,
      report: {
        marketSummary: { summary: '증시가 상승했습니다.' },
        investorFlows: {
          foreign: '외국인 수급은 아직 공개 대기 상태입니다.',
          institution: '기관 수급은 집계 중입니다.',
          retail: '개인 수급은 미확정입니다.'
        },
        sectorThemes: { strong: '반도체 강세', weak: '일부 약세' },
        notableStocks: { surging: ['A', 'C'], plunging: ['B', 'D'] },
        tomorrowStrategy: { outlook: '변동성을 확인합니다.', checklist: ['수급', '환율', '미국 증시'] }
      },
      existingHtml: ''
    }),
    /briefing_quality_gate_failed:.*unavailable_investor_flow_copy.*unverified_investor_flow_copy/
  );
});

test('post-market briefing does not preserve an existing article with stale investor flow copy', async () => {
  const module = await importBriefingModule();
  const badResearch = {
    investorFlows: {
      status: 'unavailable',
      markets: [],
      reason: 'empty_pykrx_dataframe'
    },
    investorFlowNewsCandidates: [
      {
        title: '코스피 외국인 기관 순매수 순매도 뉴스 수집 실패',
        summary: 'fetch_failed_503',
        status: 'unavailable'
      }
    ],
    sectorThemeNewsCandidates: [
      { title: '오늘 강세 업종 약세 업종 코스피 코스닥 뉴스 수집 실패', summary: 'fetch_failed_503', status: 'unavailable' }
    ],
    stockNewsCandidates: [
      { title: '오늘 특징주 급등 급락 코스피 코스닥 뉴스 수집 실패', summary: 'fetch_failed_503', status: 'unavailable' }
    ]
  };

  assert.throws(
    () => module.__testResolveBriefingPublishPlan({
      marketResearch: badResearch,
      report: { marketSummary: { summary: '코스피가 상승했습니다.' } },
      existingHtml: `<article class="report report-post-market">
        <div class="eyebrow published">장마감 브리핑</div>
        <h1>${currentDateKey()} 16:00</h1>
        <h2>② 투자자별 수급 동향</h2>
        <p>전일 외국인은 코스피에서 순매도한 것으로 나타났습니다.</p>
      </article>`
    }),
    /briefing_quality_gate_failed:/
  );
});

test('pre-market briefing allows prior-session investor-flow watch copy', async () => {
  const module = await importBriefingModule('pre_market');
  const research = {
    investorFlows: {
      status: 'unavailable',
      markets: [],
      reason: 'market_not_open_yet'
    },
    investorFlowNewsCandidates: [
      {
        title: '코스피, 외국인 순매도에 하락',
        summary: '전 거래일 외국인 순매도가 지수 부담으로 작용했습니다.',
        publishedAt: 'Wed, 24 Jun 2026 07:00:00 GMT'
      }
    ],
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 강세', summary: '반도체 업종이 강세를 보였습니다.' }
    ],
    disclosureNewsCandidates: [
      { title: 'A사 공급계약 공시', summary: '전일 장 마감 후 공급계약 공시가 확인됐습니다.' }
    ],
    scheduleNewsCandidates: [
      { title: '오늘 주요 증시 일정', summary: '신규상장과 보호예수 해제 일정이 예정되어 있습니다.' }
    ]
  };

  const plan = module.__testResolveBriefingPublishPlan({
    marketResearch: research,
    report: {
      openingStrategy: {
        keywords: '외국인 수급, 반도체, 공시',
        oneLineStrategy: '외국인 수급 부담과 반도체 강세를 함께 확인해야 합니다.',
        expectedOpen: '전일 하락 이후 보합권 출발 가능성이 있습니다.'
      },
      investorFlowWatch: {
        continuity: '전일 외국인은 코스피에서 순매도한 것으로 나타났습니다.',
        keyInvestor: '외국인 수급이 핵심 변수입니다.',
        checkPoint: '장 초반 외국인 매도 지속 여부를 확인해야 합니다.'
      },
      sectorWeather: {
        sunny: '반도체 업종 강세',
        cloudy: '대형주 혼조',
        rainy: '코스닥 변동성'
      },
      disclosuresAndNews: {
        corporateDisclosure: '공급계약 공시가 확인됐습니다.',
        majorNews: '반도체 업종 강세가 이어졌습니다.',
        schedule: '신규상장과 보호예수 해제 일정이 예정되어 있습니다.'
      },
      watchlist: {
        leaders: '반도체 대형주',
        technicals: '전일 하락 이후 지지선 확인',
        eventDriven: '공급계약 공시 종목'
      }
    },
    existingHtml: ''
  });

  assert.equal(plan.action, 'publish_new');
  assert.deepEqual(plan.issues, []);
});

test('pre-market briefing omits unsupported disclosure and schedule copy instead of preserving a stale report', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    investorFlows: {
      status: 'ok',
      markets: [{ market: 'KOSPI' }]
    },
    sectorThemeNewsCandidates: [
      { title: '반도체 업종 변동성 확대', summary: '반도체 업종 변동성이 확대됐습니다.' }
    ],
    disclosureNewsCandidates: [],
    scheduleNewsCandidates: []
  };
  const report = {
    openingStrategy: {
      keywords: '반도체 변동성',
      oneLineStrategy: '반도체 위험을 우선 확인합니다.',
      expectedOpen: '변동성 확대가 예상됩니다.'
    },
    investorFlowWatch: {
      continuity: '외국인 수급을 확인합니다.',
      keyInvestor: '외국인이 핵심입니다.',
      checkPoint: '장 초반 매매 방향을 확인합니다.'
    },
    sectorWeather: {
      sunny: '방어주 상대 강세',
      cloudy: '대형주 혼조',
      rainy: '반도체 변동성 확대'
    },
    disclosuresAndNews: {
      corporateDisclosure: '근거 없는 공시 문구',
      majorNews: '반도체 변동성 확대',
      schedule: '근거 없는 일정 문구'
    },
    watchlist: {
      leaders: '방어주 수급 확인',
      technicals: '지수 지지선 확인',
      eventDriven: '반도체 변동성 확인'
    }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);
  const plan = module.__testResolveBriefingPublishPlan({
    marketResearch,
    report: prepared,
    existingHtml: ''
  });
  const html = module.__testRenderPreMarketReport(prepared);

  assert.equal(prepared.disclosuresAndNews.corporateDisclosure, null);
  assert.equal(prepared.disclosuresAndNews.schedule, null);
  assert.equal(prepared.disclosuresAndNews.majorNews, '반도체 변동성 확대');
  assert.equal(plan.action, 'publish_new');
  assert.deepEqual(plan.issues, []);
  assert.equal(html.includes('기업 공시'), false);
  assert.equal(html.includes('주요 일정'), false);
  assert.equal(html.includes('주요 뉴스'), true);
});

test('pre-market writer repairs blank cloudy and rainy weather fields from market-event evidence', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    marketEventConclusions: [
      {
        direction: 'negative',
        primaryTarget: { label: '건설·부동산' },
        headline: '건설 업종 약세',
        score: 12
      },
      {
        direction: 'positive',
        primaryTarget: { label: '반도체' },
        headline: '반도체 업종 강세',
        score: 10
      }
    ]
  };
  const report = {
    openingStrategy: {
      keywords: '기존 키워드',
      oneLineStrategy: '기존 전략',
      expectedOpen: '기존 출발 전망'
    },
    investorFlowWatch: {
      continuity: '기존 연속성',
      keyInvestor: '기존 핵심 투자자',
      checkPoint: '기존 체크포인트'
    },
    sectorWeather: {
      sunny: '기존 강세 날씨',
      cloudy: '  ',
      rainy: ''
    },
    disclosuresAndNews: {
      corporateDisclosure: '기존 공시',
      majorNews: '기존 주요 뉴스',
      schedule: '기존 일정'
    },
    watchlist: {
      leaders: '기존 주도주',
      technicals: '기존 기술적 포인트',
      eventDriven: '기존 이벤트'
    }
  };

  const repaired = module.__testRepairPreMarketWriterReport(marketResearch, report);

  assert.equal(repaired.sectorWeather.sunny, report.sectorWeather.sunny);
  assert.match(repaired.sectorWeather.cloudy, /반도체 업종 강세/);
  assert.match(repaired.sectorWeather.cloudy, /건설 업종 약세/);
  assert.equal(repaired.sectorWeather.rainy, '건설·부동산 - 건설 업종 약세');
  assert.equal(report.sectorWeather.cloudy, '  ');
  assert.doesNotThrow(() => module.__testValidateReportShape(repaired));
});

test('pre-market writer fills a broader incomplete report only from supplied evidence and preserves non-empty fields', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    marketEventConclusions: [
      {
        direction: 'positive',
        primaryTarget: { label: '반도체' },
        headline: '반도체 업종 강세',
        score: 11
      },
      {
        direction: 'negative',
        primaryTarget: { label: '건설·부동산' },
        headline: '건설 업종 약세',
        score: 9
      }
    ],
    investorFlowNewsCandidates: [
      { title: '외국인 순매수 전환', summary: '외국인 수급이 개선됐습니다.' }
    ],
    majorIndices: [
      { title: 'KOSPI', currentPrice: '2,700.00', changePercent: '-0.30%' }
    ],
    disclosureNewsCandidates: [
      { title: 'A사 공급계약 공시', summary: '대규모 계약을 발표했습니다.' }
    ],
    scheduleNewsCandidates: [
      { title: '오늘 신규상장 일정', summary: '신규 상장이 예정돼 있습니다.' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자 상승', summary: '반도체 업황 기대가 반영됐습니다.' }
    ]
  };
  const report = {
    openingStrategy: { keywords: '보존 키워드', oneLineStrategy: '', expectedOpen: '' },
    investorFlowWatch: { continuity: '', keyInvestor: '보존 핵심 투자자', checkPoint: '' },
    sectorWeather: { sunny: '', cloudy: '', rainy: '보존 약세 날씨' },
    disclosuresAndNews: { corporateDisclosure: '', majorNews: '', schedule: '' },
    watchlist: { leaders: '', technicals: '', eventDriven: '' }
  };

  const repaired = module.__testRepairPreMarketWriterReport(marketResearch, report);

  assert.equal(repaired.openingStrategy.keywords, '보존 키워드');
  assert.equal(repaired.investorFlowWatch.keyInvestor, '보존 핵심 투자자');
  assert.equal(repaired.sectorWeather.rainy, '보존 약세 날씨');
  assert.match(repaired.openingStrategy.oneLineStrategy, /반도체 업종 강세/);
  assert.match(repaired.openingStrategy.expectedOpen, /KOSPI 2,700\.00 -0\.30%/);
  assert.match(repaired.investorFlowWatch.continuity, /외국인 순매수 전환/);
  assert.match(repaired.investorFlowWatch.checkPoint, /외국인/);
  assert.match(repaired.disclosuresAndNews.corporateDisclosure, /A사 공급계약 공시/);
  assert.match(repaired.disclosuresAndNews.schedule, /오늘 신규상장 일정/);
  assert.match(repaired.watchlist.leaders, /삼성전자 상승/);
  assert.match(repaired.watchlist.technicals, /KOSPI 2,700\.00/);
  assert.match(repaired.watchlist.eventDriven, /반도체 업종 강세/);
  assert.doesNotThrow(() => module.__testValidateReportShape(repaired));
});

test('pre-market weather repair trusts resolved direction and strips candidate markup', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    marketEventConclusions: [
      {
        direction: 'positive',
        primaryTarget: { key: 'domestic_market', label: '국내 증시', scope: 'market' },
        headline: '국내 증시 1.2% 상승&nbsp;',
        score: 12,
        severity: 'high',
        confidence: 'high'
      }
    ],
    marketEventSignals: [
      {
        direction: 'negative',
        primaryTarget: { key: 'oil', label: '유가', scope: 'factor' },
        headline: '유가 급락',
        score: 99
      }
    ],
    marketEventNewsCandidates: [
      {
        title: '[오늘의 투자전략] 美 증시 신고가·유가 급락…국내 증시 1.2% 상승',
        summary: '<b>국내 증시</b>&nbsp;상승 재료가 이어집니다.'
      }
    ],
    investorFlowNewsCandidates: [
      { title: '외국인&nbsp;순매수 전환', summary: '외국인 수급이 개선됐습니다.' }
    ],
    majorIndices: [
      { title: 'KOSPI', currentPrice: '2,700.00', changePercent: '+0.30%' }
    ],
    disclosureNewsCandidates: [
      { title: 'A사&nbsp;공급계약 공시', summary: '계약을 발표했습니다.' }
    ],
    scheduleNewsCandidates: [
      { title: '오늘&nbsp;신규상장 일정', summary: '신규 상장이 예정돼 있습니다.' }
    ],
    stockNewsCandidates: [
      { title: '삼성전자&nbsp;상승', summary: '<em>반도체</em> 업황 기대가 반영됐습니다.' }
    ]
  };
  const report = {
    openingStrategy: {},
    investorFlowWatch: {},
    sectorWeather: {},
    disclosuresAndNews: {},
    watchlist: {}
  };

  const repaired = module.__testRepairPreMarketWriterReport(marketResearch, report);
  const serialized = JSON.stringify(repaired);

  assert.match(repaired.sectorWeather.sunny, /국내 증시 1\.2% 상승/);
  assert.match(repaired.sectorWeather.rainy, /상대 약세는 제한적/);
  assert.doesNotMatch(repaired.sectorWeather.rainy, /유가 급락/);
  assert.equal(serialized.includes('&nbsp;'), false);
  assert.equal(serialized.includes('<b>'), false);
  assert.equal(serialized.includes('<em>'), false);
  assert.doesNotThrow(() => module.__testValidateReportShape(repaired));
});

test('pre-market writer leaves an ungrounded required field for strict validation to reject', async () => {
  const module = await importBriefingModule('pre_market');
  const report = {
    openingStrategy: { keywords: '키워드', oneLineStrategy: '전략', expectedOpen: '출발' },
    investorFlowWatch: { continuity: '연속성', keyInvestor: '핵심 투자자', checkPoint: '체크포인트' },
    sectorWeather: { sunny: '강세', cloudy: '혼조', rainy: '' },
    disclosuresAndNews: { corporateDisclosure: '공시', majorNews: '주요 뉴스', schedule: '일정' },
    watchlist: { leaders: '주도주', technicals: '기술적 포인트', eventDriven: '이벤트' }
  };

  const repaired = module.__testRepairPreMarketWriterReport({ marketNews: [] }, report);

  assert.equal(repaired.sectorWeather.rainy, '');
  assert.throws(
    () => module.__testValidateReportShape(repaired),
    /invalid_report_shape:sectorWeather\.rainy/
  );
});

test('market and sector fallback runs after empty or stale primary results and preserves query provenance', async () => {
  const module = await importBriefingModule('post_market', null);
  assert.deepEqual(module.__testMarketNewsFallbackQueries, ['코스피 when:4d', '코스닥 when:4d']);
  assert.deepEqual(module.__testSectorThemeFallbackQueries, ['증시 업종 when:4d', '증시 테마 when:4d']);

  const referenceTime = Date.now();
  const staleArticle = {
    title: 'stale primary article',
    sourceUrl: 'https://example.com/stale-primary',
    publishedAt: new Date(referenceTime - 97 * 60 * 60 * 1000).toUTCString()
  };
  const marketShared = {
    title: '코스피 fresh market fallback article',
    sourceUrl: 'https://example.com/market-shared',
    publishedAt: new Date(referenceTime - 60 * 60 * 1000).toUTCString()
  };
  const marketSecond = {
    title: '코스닥 second market fallback article',
    sourceUrl: 'https://example.com/market-second',
    publishedAt: new Date(referenceTime - 2 * 60 * 60 * 1000).toUTCString()
  };
  const sectorArticle = {
    title: '증시 업종 fresh sector fallback article',
    sourceUrl: 'https://example.com/sector-fallback',
    publishedAt: new Date(referenceTime - 30 * 60 * 1000).toUTCString()
  };
  const sourceStatus = {};

  const { result, calls } = await withGoogleNewsStub(async (query) => {
    if (module.__testNewsQueries.includes(query) || module.__testSectorThemeQueries.includes(query)) {
      return rssResponse(query === module.__testNewsQueries[0] || query === module.__testSectorThemeQueries[0]
        ? [staleArticle]
        : []);
    }
    if (query === module.__testMarketNewsFallbackQueries[0]) return rssResponse([marketShared]);
    if (query === module.__testMarketNewsFallbackQueries[1]) return rssResponse([marketShared, marketSecond]);
    if (query === module.__testSectorThemeFallbackQueries[0]) return rssResponse([sectorArticle]);
    return rssResponse([]);
  }, async () => ({
    marketNews: await module.__testFetchNewsCandidateGroupWithFallback(
      module.__testNewsQueries,
      module.__testMarketNewsFallbackQueries,
      10,
      'googleNews',
      sourceStatus
    ),
    sectorThemeNewsCandidates: await module.__testFetchNewsCandidateGroupWithFallback(
      module.__testSectorThemeQueries,
      module.__testSectorThemeFallbackQueries,
      14,
      'sectorThemeNewsCandidates',
      sourceStatus
    )
  }));

  assert.deepEqual(result.marketNews.map((item) => item.sourceUrl), [marketShared.sourceUrl, marketSecond.sourceUrl]);
  assert.deepEqual(result.marketNews.map((item) => item.query), [
    module.__testMarketNewsFallbackQueries[0],
    module.__testMarketNewsFallbackQueries[1]
  ]);
  assert.equal(result.sectorThemeNewsCandidates[0].query, module.__testSectorThemeFallbackQueries[0]);
  assert.equal(result.marketNews.some((item) => item.sourceUrl === staleArticle.sourceUrl), false);
  assert.equal(result.sectorThemeNewsCandidates.some((item) => item.sourceUrl === staleArticle.sourceUrl), false);
  assert.equal(sourceStatus.googleNews, 'ok');
  assert.equal(sourceStatus.sectorThemeNewsCandidates, 'ok');
  assert.deepEqual(calls.filter((query) => module.__testMarketNewsFallbackQueries.includes(query)), module.__testMarketNewsFallbackQueries);
  assert.deepEqual(calls.filter((query) => module.__testSectorThemeFallbackQueries.includes(query)), module.__testSectorThemeFallbackQueries);
});

test('usable primary news prevents fallback requests', async () => {
  const module = await importBriefingModule('post_market', null);
  const primaryArticle = {
    title: 'fresh primary article',
    sourceUrl: 'https://example.com/primary',
    publishedAt: new Date(Date.now() - 60 * 60 * 1000).toUTCString()
  };
  const sourceStatus = {};
  const { result, calls } = await withGoogleNewsStub(async (query) => {
    if (query === module.__testNewsQueries[0]) return rssResponse([primaryArticle]);
    return rssResponse([]);
  }, async () => module.__testFetchNewsCandidateGroupWithFallback(
    module.__testNewsQueries,
    module.__testMarketNewsFallbackQueries,
    10,
    'googleNews',
    sourceStatus
  ));

  assert.equal(result.length, 1);
  assert.equal(result[0].sourceUrl, primaryArticle.sourceUrl);
  assert.equal(result[0].query, module.__testNewsQueries[0]);
  assert.equal(calls.some((query) => module.__testMarketNewsFallbackQueries.includes(query)), false);
  assert.equal(sourceStatus.googleNews, 'ok');
});

test('stale fallback evidence stays empty and fallback errors remain unavailable to the quality gate', async () => {
  const module = await importBriefingModule('post_market', null);
  const staleArticle = {
    title: '코스피 stale fallback article',
    sourceUrl: 'https://example.com/stale-fallback',
    publishedAt: new Date(Date.now() - 97 * 60 * 60 * 1000).toUTCString()
  };
  const staleStatus = {};
  const staleRun = await withGoogleNewsStub(async (query) => (
    query === 'stale-fallback' ? rssResponse([staleArticle]) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['empty-primary'], ['stale-fallback'], 10, 'sectorThemeNewsCandidates', staleStatus
  ));
  assert.deepEqual(staleRun.result, []);
  assert.equal(staleStatus.sectorThemeNewsCandidates, 'empty');

  const failedStatus = {};
  const failedRun = await withGoogleNewsStub(async (query) => (
    query === 'error-fallback' ? errorResponse(403) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['empty-primary'], ['error-fallback'], 10, 'sectorThemeNewsCandidates', failedStatus
  ));
  assert.equal(failedRun.result.length, 1);
  assert.equal(failedRun.result[0].status, 'unavailable');
  assert.equal(failedStatus.sectorThemeNewsCandidates, 'partial');
  assert.throws(() => module.__testResolveBriefingPublishPlan({
    marketResearch: {
      investorFlows: { status: 'unavailable' },
      investorFlowNewsCandidates: [],
      marketNews: [],
      sectorThemeNewsCandidates: failedRun.result
    },
    report: {},
    existingHtml: ''
  }), /briefing_quality_gate_failed:.*sector_theme_source_unavailable/);
});

test('fallback rejects unrelated gambling headlines and fails closed when no relevant title remains', async () => {
  const module = await importBriefingModule('post_market', null);
  const unrelated = [
    {
      title: '게임 테마의 공통 요소를 모아보는 앙상블 토토',
      sourceUrl: 'https://example.com/gambling-theme',
      publishedAt: new Date(Date.now() - 30 * 60 * 1000).toUTCString()
    },
    {
      title: '진짜 돈을 룰렛하다 게임 종료와 창 닫기 구분',
      sourceUrl: 'https://example.com/roulette-game',
      publishedAt: new Date(Date.now() - 20 * 60 * 1000).toUTCString()
    }
  ];
  const sourceStatus = {};
  const { result } = await withGoogleNewsStub(async (query) => (
    query === 'irrelevant-fallback' ? rssResponse(unrelated) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['empty-primary'], ['irrelevant-fallback'], 14, 'sectorThemeNewsCandidates', sourceStatus
  ));

  assert.deepEqual(result, []);
  assert.equal(sourceStatus.sectorThemeNewsCandidates, 'empty');
  assert.throws(() => module.__testResolveBriefingPublishPlan({
    marketResearch: {
      investorFlows: { status: 'unavailable' },
      investorFlowNewsCandidates: [],
      marketNews: [],
      sectorThemeNewsCandidates: result
    },
    report: {},
    existingHtml: ''
  }), /briefing_quality_gate_failed:.*sector_theme_source_unavailable/);
});

test('sector theme quality incident is terminal while HTTP 429 and 503 writer failures remain bounded', async () => {
  const module = await importBriefingModule();
  const incident = new Error('briefing_quality_gate_failed:sector_theme_source_unavailable');
  assert.equal(module.__testIsTransientLlmError(incident), false);
  let qualityAttempts = 0;
  await assert.rejects(module.__testWithLlmRetry('quality-gate', async () => {
    qualityAttempts += 1;
    throw incident;
  }, { sleepFn: async () => {} }), /briefing_quality_gate_failed:sector_theme_source_unavailable/u);
  assert.equal(qualityAttempts, 1);

  for (const status of [429, 503]) {
    let providerAttempts = 0;
    await assert.rejects(module.__testWithLlmRetry(`provider-${status}`, async () => {
      providerAttempts += 1;
      const error = new Error(`openrouter_failed_${status}`);
      error.status = status;
      throw error;
    }, { maxAttempts: 3, sleepFn: async () => {} }), new RegExp(`openrouter_failed_${status}`, 'u'));
    assert.equal(providerAttempts, 3, `HTTP ${status} should exhaust the bounded in-run retry count`);
  }
});

test('fallback relevance filtering happens before the candidate limit', async () => {
  const module = await importBriefingModule('post_market', null);
  const referenceTime = Date.now();
  const irrelevant = Array.from({ length: 15 }, (_, index) => ({
    title: `토토 게임 안내 ${index}`,
    sourceUrl: `https://example.com/irrelevant-${index}`,
    publishedAt: new Date(referenceTime - index * 60 * 1000).toUTCString()
  }));
  const relevant = {
    title: '코스피 상장 반도체 주가 동향',
    sourceUrl: 'https://example.com/relevant-fallback',
    publishedAt: new Date(referenceTime - 2 * 60 * 60 * 1000).toUTCString()
  };
  const sourceStatus = {};
  const { result } = await withGoogleNewsStub(async (query) => (
    query === 'limited-fallback' ? rssResponse([...irrelevant, relevant]) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['empty-primary'], ['limited-fallback'], 3, 'googleNews', sourceStatus
  ));

  assert.deepEqual(result.map((item) => item.sourceUrl), [relevant.sourceUrl]);
  assert.equal(sourceStatus.googleNews, 'ok');
});

test('fallback freshness retains the ten-minute future tolerance', async () => {
  const module = await importBriefingModule('post_market', null);
  const referenceTime = Date.now();
  const withinTolerance = {
    title: '코스닥 article within future tolerance',
    sourceUrl: 'https://example.com/future-within-tolerance',
    publishedAt: new Date(referenceTime + 9 * 60 * 1000).toUTCString()
  };
  const outsideTolerance = {
    title: '코스피 article outside future tolerance',
    sourceUrl: 'https://example.com/future-outside-tolerance',
    publishedAt: new Date(referenceTime + 11 * 60 * 1000).toUTCString()
  };
  const sourceStatus = {};
  const { result } = await withGoogleNewsStub(async (query) => (
    query === 'future-fallback' ? rssResponse([withinTolerance, outsideTolerance]) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['empty-primary'], ['future-fallback'], 10, 'googleNews', sourceStatus
  ));

  assert.deepEqual(result.map((item) => item.sourceUrl), [withinTolerance.sourceUrl]);
  assert.equal(sourceStatus.googleNews, 'ok');
});

test('backfill fallback retains the as-of cutoff and existing 96-hour freshness limit', async () => {
  const asOf = recentBackfillAsOf();
  const module = await importBriefingModule('post_market', asOf);
  const asOfMs = Date.parse(asOf);
  const beforeCutoff = {
    title: '코스피 before cutoff fresh article',
    sourceUrl: 'https://example.com/before-cutoff',
    publishedAt: new Date(asOfMs - 60 * 60 * 1000).toUTCString()
  };
  const afterCutoff = {
    title: '코스피 after cutoff article',
    sourceUrl: 'https://example.com/after-cutoff',
    publishedAt: new Date(asOfMs + 60 * 1000).toUTCString()
  };
  const stale = {
    title: '코스피 outside freshness window',
    sourceUrl: 'https://example.com/outside-freshness',
    publishedAt: new Date(asOfMs - 97 * 60 * 60 * 1000).toUTCString()
  };
  const sourceStatus = {};
  const { result, calls } = await withGoogleNewsStub(async (query) => (
    query.startsWith('코스피') ? rssResponse([beforeCutoff, afterCutoff, stale]) : rssResponse([])
  ), async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['primary'], ['코스피 when:4d'], 10, 'googleNews', sourceStatus
  ));

  assert.deepEqual(result.map((item) => item.sourceUrl), [beforeCutoff.sourceUrl]);
  assert.equal(result[0].query, '코스피 when:4d');
  assert.equal(sourceStatus.googleNews, 'ok');
  const fallbackSearch = calls.find((query) => query.startsWith('코스피'));
  assert.ok(fallbackSearch);
  assert.doesNotMatch(fallbackSearch, /when:4d/);
  assert.match(fallbackSearch, /after:\d{4}-\d{2}-\d{2} before:\d{4}-\d{2}-\d{2}/);
});

test('pre-market news accepts the exact cutoff and filters later or unknown dates before ranking', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const cutoff = Date.parse(`${tradingDate}T08:30:00+09:00`);
  const items = [
    { title: 'after cutoff', sourceUrl: 'https://example.com/after', publishedAt: new Date(cutoff + 1000).toUTCString() },
    { title: 'exact cutoff', sourceUrl: 'https://example.com/exact', publishedAt: new Date(cutoff).toUTCString() },
    { title: 'before cutoff', sourceUrl: 'https://example.com/before', publishedAt: new Date(cutoff - 1000).toUTCString() },
    { title: 'unknown date', sourceUrl: 'https://example.com/unknown', publishedAt: null }
  ];

  const { result } = await withGoogleNewsStub(async () => rssResponse(items), async () => (
    module.__testFetchGoogleNews(['cutoff regression'], 2)
  ));

  assert.deepEqual(result.map((item) => item.sourceUrl), ['https://example.com/exact', 'https://example.com/before']);
});

test('pre-market cutoff filtering runs inside primary and fallback news searches', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const cutoff = Date.parse(`${tradingDate}T08:30:00+09:00`);
  const sourceStatus = {};
  const fallback = {
    title: '코스피 cutoff fallback eligible',
    sourceUrl: 'https://example.com/cutoff-fallback',
    publishedAt: new Date(cutoff).toUTCString()
  };
  const afterFallback = {
    title: '코스피 cutoff fallback late',
    sourceUrl: 'https://example.com/cutoff-fallback-late',
    publishedAt: new Date(cutoff + 1000).toUTCString()
  };
  const primaryLate = {
    title: '코스피 cutoff primary late',
    sourceUrl: 'https://example.com/cutoff-primary-late',
    publishedAt: new Date(cutoff + 2000).toUTCString()
  };

  const { result } = await withGoogleNewsStub(async (query) => {
    const baseQuery = query.replace(/\s+after:\S+\s+before:\S+$/u, '');
    if (baseQuery === 'primary-only-late') return rssResponse([primaryLate]);
    if (baseQuery === '코스피 when:4d') return rssResponse([afterFallback, fallback]);
    return rssResponse([]);
  }, async () => module.__testFetchNewsCandidateGroupWithFallback(
    ['primary-only-late'],
    ['코스피 when:4d'],
    2,
    'googleNews',
    sourceStatus
  ));

  assert.deepEqual(result.map((item) => item.sourceUrl), [fallback.sourceUrl]);
  assert.equal(sourceStatus.googleNews, 'ok');
});

test('complete pre-market collection applies cutoff to all news groups and prior-session inputs', async () => {
  const tradingDate = currentTradingDate();
  const previousFlowDate = shiftTradingDate(tradingDate, -3);
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const cutoff = Date.parse(`${tradingDate}T08:30:00+09:00`);
  const kstAt = (hour, minute, second = 0) => new Date(Date.parse(`${tradingDate}T00:00:00Z`) + ((hour - 9) * 60 + minute) * 60_000 + second * 1000).toUTCString();
  const newsItems = (query) => {
    const safeQuery = encodeURIComponent(query.replace(/\s+after:\S+\s+before:\S+$/u, ''));
    return [
      { title: `증시 cutoff-exact ${query}`, source: 'Test News', sourceUrl: `https://example.com/${safeQuery}/exact`, publishedAt: kstAt(8, 30) },
      { title: `증시 cutoff-before ${query}`, source: 'Test News', sourceUrl: `https://example.com/${safeQuery}/before`, publishedAt: kstAt(8, 29, 59) },
      { title: `증시 cutoff-after ${query}`, source: 'Test News', sourceUrl: `https://example.com/${safeQuery}/after`, publishedAt: kstAt(8, 30, 1) },
      { title: `증시 cutoff-unknown ${query}`, source: 'Test News', sourceUrl: `https://example.com/${safeQuery}/unknown`, publishedAt: null }
    ];
  };
  const flows = {
    status: 'ok',
    generatedAt: new Date().toISOString(),
    source: 'test KRX',
    markets: ['KOSPI', 'KOSDAQ'].map((market) => ({
      market,
      latestDate: tradingDate,
      netBuy: { foreign: 999999, institution: 999998, retail: 999997 },
      recent: [
        { date: tradingDate, netBuy: { foreign: 999999, institution: 999998, retail: 999997 } },
        { date: previousFlowDate, netBuy: { foreign: -5000000000, institution: 2000000000, retail: 3000000000 } }
      ],
      streaks: { foreign: { direction: 'buy', days: 99 } },
      collectionWindow: { from: tradingDate, to: tradingDate },
      unit: 'KRW',
      source: 'test KRX',
      sourceUrl: 'https://example.com/flows'
    }))
  };
  const groups = [
    'marketNews',
    'marketEventNewsCandidates',
    'stockNewsCandidates',
    'investorFlowNewsCandidates',
    'disclosureNewsCandidates',
    'scheduleNewsCandidates',
    'sectorThemeNewsCandidates'
  ];

  const { result: research, calls } = await withFetchStub(async (url) => {
    if (url.hostname === 'news.google.com') return rssResponse(newsItems(url.searchParams.get('q') ?? ''));
    if (url.hostname === 'query1.finance.yahoo.com') {
      const symbol = decodeURIComponent(url.pathname.split('/').at(-1));
      if (symbol === '^KS11') return jsonResponse(yahooDailyFixture(symbol, 7019.73, [6894.22998046875, 7007.72021484375, 7017.91015625, 7080.919921875, 7019.72998046875], tradingDate));
      if (symbol === '^KQ11') return jsonResponse(yahooDailyFixture(symbol, 856.48, [827.1199951171875, 836.27001953125, 834.3800048828125, 844.47998046875, 856.47998046875], tradingDate));
      if (symbol === 'KRW=X') return jsonResponse(indexQuoteFixture(symbol, Math.floor(Date.parse(`${tradingDate}T09:16:00+09:00`) / 1000)));
      if (symbol === 'NQ=F') return jsonResponse(indexQuoteFixture(symbol, Math.floor(Date.parse(`${tradingDate}T09:06:00+09:00`) / 1000)));
      return jsonResponse(indexQuoteFixture(symbol, 1789948800));
    }
    if (url.hostname === 'finance.naver.com') return errorResponse(410);
    throw new Error(`unexpected_test_fetch:${url.hostname}`);
  }, async () => module.__testCollectPublicMarketResearch({ fetchInvestorFlowsImpl: async () => flows }));

  assert.equal(research.informationAsOf, `${tradingDate}T08:30:00+09:00`);
  assert.equal(research.generatedAt, research.collectedAt);
  assert.ok(Math.abs(Date.parse(research.collectedAt) - Date.now()) < 10_000);
  assert.equal(research.majorIndices.find((index) => index.key === 'kospi').sourceDate, shiftTradingDate(tradingDate, -5));
  assert.equal(research.majorIndices.find((index) => index.key === 'kospi').currentPrice, '7,080.92');
  assert.equal(research.majorIndices.find((index) => index.key === 'kosdaq').sourceDate, shiftTradingDate(tradingDate, -5));
  assert.equal(research.majorIndices.find((index) => index.key === 'kosdaq').currentPrice, '844.48');
  for (const key of ['usdkrw', 'nasdaq_futures']) {
    const index = research.majorIndices.find((entry) => entry.key === key);
    assert.equal(index.status, 'unavailable');
    assert.equal(index.currentPrice, null);
  }
  assert.equal(calls.some((url) => url.hostname === 'finance.naver.com'), false);

  for (const key of groups) {
    const items = research[key];
    assert.ok(items.length > 0, `${key} should retain eligible evidence`);
    assert.ok(items.some((item) => item.title.includes('cutoff-exact')), `${key} should include the exact cutoff`);
    assert.ok(items.every((item) => Number.isFinite(Date.parse(item.publishedAt)) && Date.parse(item.publishedAt) <= cutoff), `${key} must exclude later and unknown dates`);
    assert.equal(items.some((item) => /cutoff-(?:after|unknown)/u.test(item.title)), false);
  }

  assert.equal(research.investorFlows.markets.length, 2);
  for (const market of research.investorFlows.markets) {
    assert.equal(market.latestDate, previousFlowDate);
    assert.equal(market.netBuy.foreign, -5000000000);
    assert.equal(Object.hasOwn(market, 'recent'), false);
    assert.equal(Object.hasOwn(market, 'streaks'), false);
    assert.equal(Object.hasOwn(market, 'collectionWindow'), false);
  }
  const flowIndicator = research.indicators.find((item) => item.key === 'investor_flow');
  assert.match(flowIndicator.value, new RegExp(previousFlowDate, 'u'));
  assert.doesNotMatch(flowIndicator.value, /999999/u);
});

test('news ranking removes stale candidates and orders the remaining articles by publication time', async () => {
  const module = await importBriefingModule('pre_market');
  const referenceTime = Date.parse('2026-07-27T23:35:32.392Z');
  const ranked = module.__testRankFreshNewsCandidates([
    {
      title: '나흘 이전 반도체 강세 기사',
      publishedAt: 'Thu, 23 Jul 2026 01:01:00 GMT',
      sourceUrl: 'https://example.com/stale'
    },
    {
      title: 'CXMT 상장으로 국내 반도체 수익성 하방 우려',
      publishedAt: 'Mon, 27 Jul 2026 07:24:00 GMT',
      sourceUrl: 'https://example.com/cxmt'
    },
    {
      title: '중국발 반도체 우려에 삼성전자 5%·SK하이닉스 7% 하락',
      publishedAt: 'Mon, 27 Jul 2026 23:23:00 GMT',
      sourceUrl: 'https://example.com/premarket'
    }
  ], 10, referenceTime);

  assert.deepEqual(
    ranked.map((item) => item.sourceUrl),
    ['https://example.com/premarket', 'https://example.com/cxmt']
  );
});

test('general market-event engine separates FX downside, bio upside, and oil mixed impact', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-29T00:40:00.000Z',
    disclosureNewsCandidates: [{ title: 'A사 실적 공시', summary: 'A사가 실적을 공시했습니다.' }],
    scheduleNewsCandidates: [{ title: '오늘 상장 일정', summary: '신규 상장이 예정돼 있습니다.' }],
    marketEventNewsCandidates: [
      {
        title: '원/달러 환율 4% 급등에 코스피 급락',
        summary: '원화 약세와 외국인 이탈이 국내 증시에 부담으로 작용했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:30:00 GMT',
        source: 'FX News A',
        sourceUrl: 'https://example.com/fx-a'
      },
      {
        title: '환율 급등·외국인 매도에 국내 증시 약세',
        summary: '코스피와 코스닥이 동반 하락했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:25:00 GMT',
        source: 'FX News B',
        sourceUrl: 'https://example.com/fx-b'
      },
      {
        title: '임상 3상 성공에 바이오주 12% 급등',
        summary: '신약 임상 성공으로 제약·바이오 업종이 강세를 보였습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:20:00 GMT',
        source: 'Bio News',
        sourceUrl: 'https://example.com/bio'
      },
      {
        title: '국제유가 급등에도 정유주 강세',
        summary: '유가 상승은 시장 비용 부담이지만 정유 업종에는 수혜로 작용했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:15:00 GMT',
        source: 'Energy News',
        sourceUrl: 'https://example.com/oil'
      }
    ]
  };
  const signals = module.__testBuildMarketEventSignals(marketResearch);
  const fxSignal = signals.find((signal) => signal.primaryTarget.key === 'fx');
  const bioSignal = signals.find((signal) => signal.primaryTarget.key === 'bio');
  const oilFactorSignal = signals.find((signal) => signal.primaryTarget.key === 'oil');
  const energySignal = signals.find((signal) => signal.primaryTarget.key === 'energy');
  const report = {
    openingStrategy: {
      keywords: '업종별 차별화',
      oneLineStrategy: '강세 업종을 확인합니다.',
      expectedOpen: '보합 출발 예상'
    },
    investorFlowWatch: {
      continuity: '외국인 수급을 확인합니다.',
      keyInvestor: '외국인',
      checkPoint: '장 초반 매매 방향을 확인합니다.'
    },
    sectorWeather: {
      sunny: '금융 강세',
      cloudy: '업종 혼조',
      rainy: '일부 종목 약세'
    },
    disclosuresAndNews: {
      corporateDisclosure: 'A사 실적 공시',
      majorNews: '업종별 차별화',
      schedule: '오늘 상장 일정'
    },
    watchlist: {
      leaders: '바이오 주도주',
      technicals: '지수 지지선',
      eventDriven: '환율 민감주'
    }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.equal(fxSignal.direction, 'negative');
  assert.equal(fxSignal.severity, 'high');
  assert.ok(fxSignal.corroboration >= 2);
  assert.equal(bioSignal.direction, 'positive');
  assert.equal(bioSignal.severity, 'high');
  assert.equal(oilFactorSignal.direction, 'negative');
  assert.equal(energySignal.direction, 'positive');
  assert.match(prepared.openingStrategy.expectedOpen, /하락 출발 가능성.*높은 변동성/);
  assert.match(prepared.sectorWeather.rainy, /원\/달러 환율/);
  assert.match(prepared.sectorWeather.sunny, /바이오·제약/);
  assert.match(prepared.sectorWeather.sunny, /에너지/);
  assert.match(prepared.disclosuresAndNews.majorNews, /하방:.*상방:/);
});

test('general market-event engine treats tariff shock as a broad factor without losing the automobile target', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-29T00:40:00.000Z',
    disclosureNewsCandidates: [{ title: '완성차 실적 공시', summary: '완성차 기업이 실적을 공시했습니다.' }],
    scheduleNewsCandidates: [{ title: '무역 협상 일정', summary: '무역 협상이 예정돼 있습니다.' }],
    marketEventNewsCandidates: [
      {
        title: '미국 관세 인상에 자동차주 급락',
        summary: '수출 비용 부담으로 완성차 업종 투자심리가 악화했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:30:00 GMT',
        source: 'Trade News A',
        sourceUrl: 'https://example.com/tariff-a'
      },
      {
        title: '보복관세 확대 우려에 자동차·부품주 약세',
        summary: '무역분쟁 확대가 국내 수출주에 부담으로 작용했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:20:00 GMT',
        source: 'Trade News B',
        sourceUrl: 'https://example.com/tariff-b'
      }
    ]
  };
  const report = {
    openingStrategy: { keywords: '수출주', oneLineStrategy: '수출주 반등을 봅니다.', expectedOpen: '강보합 출발 예상' },
    investorFlowWatch: { continuity: '외국인 수급', keyInvestor: '외국인', checkPoint: '선물 수급' },
    sectorWeather: { sunny: '자동차 강세 전환', cloudy: '대형주 혼조', rainy: '건설 약세' },
    disclosuresAndNews: { corporateDisclosure: '완성차 실적 공시', majorNews: '수출 회복', schedule: '무역 협상 일정' },
    watchlist: { leaders: '자동차 주도주 후보', technicals: '지수', eventDriven: '관세 민감주' }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.match(prepared.openingStrategy.keywords, /자동차.*관세·무역.*하방 위험/);
  assert.match(prepared.openingStrategy.expectedOpen, /하락 출발 가능성/);
  assert.equal(prepared.sectorWeather.sunny.includes('자동차 강세 전환'), false);
  assert.match(prepared.watchlist.leaders, /주도주 추격보다 하방 위험/);
});

test('general market-event engine does not promote a single foreign stock move into the domestic market outlook', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-29T00:40:00.000Z',
    marketEventNewsCandidates: [
      {
        title: '[美증시 특징주] 테라다인 실적 발표 후 시간외 18% 급등',
        summary: '테라다인 개별 종목의 실적 호조가 확인됐습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:30:00 GMT',
        source: 'US Stock News',
        sourceUrl: 'https://example.com/teradyne'
      }
    ]
  };

  const signals = module.__testBuildMarketEventSignals(marketResearch);
  const state = module.__testMarketEventState(marketResearch);

  assert.equal(signals[0].primaryTarget.scope, 'stock');
  assert.equal(signals[0].severity, 'high');
  assert.deepEqual(state.positive, []);
  assert.deepEqual(state.negative, []);
});

test('general market-event ranking reserves room for market factors when stock headlines dominate', async () => {
  const module = await importBriefingModule('pre_market');
  const stockEvents = Array.from({ length: 12 }, (_, index) => ({
    title: `개별기업${index + 1} 실적 호조에 15% 급등`,
    summary: `개별기업${index + 1}의 개별 종목 재료입니다.`,
    publishedAt: 'Wed, 29 Jul 2026 00:35:00 GMT',
    source: `Stock News ${index + 1}`,
    sourceUrl: `https://example.com/stock-${index + 1}`
  }));
  const signals = module.__testBuildMarketEventSignals({
    generatedAt: '2026-07-29T00:40:00.000Z',
    marketEventNewsCandidates: [
      ...stockEvents,
      {
        title: '미국 국채금리 부담에 성장주 투자심리 위축',
        summary: '금리 부담이 국내 성장주에도 영향을 줄 수 있습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:30:00 GMT',
        source: 'Rates News',
        sourceUrl: 'https://example.com/rates'
      }
    ]
  });

  assert.ok(signals.some((signal) => signal.primaryTarget.key === 'rates'));
  assert.ok(signals.filter((signal) => signal.primaryTarget.scope === 'stock').length <= 11);
});

test('market-event conclusions let corroborated direct downside outrank an ambiguous question headline', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-29T01:10:00.000Z',
    marketEventNewsCandidates: [
      {
        title: '美반도체주 투매 지속…마이크론·SK하이닉스 ADR 9% 급락',
        summary: '미국 반도체주 약세가 국내 반도체 투자심리에 부담으로 작용했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 01:00:00 GMT',
        source: 'Downside News A',
        sourceUrl: 'https://example.com/semiconductor-down-a'
      },
      {
        title: '반도체주 급락 지속…삼성전자·SK하이닉스 약세',
        summary: '반도체 업종 전반에 매도세가 이어졌습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:55:00 GMT',
        source: 'Downside News B',
        sourceUrl: 'https://example.com/semiconductor-down-b'
      },
      {
        title: '반도체 가격 폭등은 보조금 재검토 탓일까?',
        summary: '공급망 병목이 반도체 가격에 미칠 영향을 분석했습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:50:00 GMT',
        source: 'Analysis News',
        sourceUrl: 'https://example.com/semiconductor-question'
      }
    ]
  };
  const signals = module.__testBuildMarketEventSignals(marketResearch);
  const conclusions = module.__testResolveMarketEventSignals(signals);
  const semiconductorSignals = signals.filter((signal) => signal.primaryTarget.key === 'semiconductor');
  const conclusion = conclusions.find((signal) => signal.primaryTarget.key === 'semiconductor');
  const report = {
    openingStrategy: { keywords: '반도체', oneLineStrategy: '반도체 반등을 봅니다.', expectedOpen: '강보합 예상' },
    investorFlowWatch: { continuity: '외국인 수급', keyInvestor: '외국인', checkPoint: '선물 수급' },
    sectorWeather: { sunny: '반도체 강세', cloudy: '반도체 혼조', rainy: '건설 약세' },
    disclosuresAndNews: { corporateDisclosure: '실적 공시', majorNews: '반도체 가격 상승', schedule: '실적 발표' },
    watchlist: { leaders: '반도체 주도주', technicals: '지수', eventDriven: '실적주' }
  };
  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.deepEqual(
    new Set(semiconductorSignals.map((signal) => signal.direction)),
    new Set(['negative', 'positive'])
  );
  assert.equal(
    semiconductorSignals.find((signal) => signal.direction === 'positive').direct,
    false
  );
  assert.equal(
    semiconductorSignals.find((signal) => signal.direction === 'positive').severity,
    'medium'
  );
  assert.equal(conclusion.direction, 'negative');
  assert.equal(conclusion.confidence, 'high');
  assert.equal(conclusion.resolutionReason, 'dominant_direct_price');
  assert.match(conclusion.counterEvidence.join(' '), /보조금 재검토 탓일까/);
  assert.match(prepared.sectorWeather.rainy, /반도체/);
  assert.equal(prepared.sectorWeather.sunny.includes('반도체'), false);
  assert.equal(prepared.sectorWeather.cloudy.includes('반도체'), false);
  assert.equal(prepared.disclosuresAndNews.majorNews.includes('상방:'), false);
});

test('market-event conclusions keep evenly matched direct opposition in one mixed bucket', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-29T01:10:00.000Z',
    marketEventNewsCandidates: [
      {
        title: '2차전지주 수주 호조에 8% 급등',
        summary: '배터리 업종이 강세를 보였습니다.',
        publishedAt: 'Wed, 29 Jul 2026 01:00:00 GMT',
        source: 'Battery News A',
        sourceUrl: 'https://example.com/battery-up'
      },
      {
        title: '2차전지주 수요 둔화 우려에 8% 급락',
        summary: '배터리 업종이 약세를 보였습니다.',
        publishedAt: 'Wed, 29 Jul 2026 00:59:00 GMT',
        source: 'Battery News B',
        sourceUrl: 'https://example.com/battery-down'
      }
    ]
  };
  const signals = module.__testBuildMarketEventSignals(marketResearch);
  const conclusion = module.__testResolveMarketEventSignals(signals)
    .find((signal) => signal.primaryTarget.key === 'secondary_battery');
  const state = module.__testMarketEventState(marketResearch);

  assert.equal(conclusion.direction, 'mixed');
  assert.equal(conclusion.confidence, 'medium');
  assert.equal(conclusion.resolutionReason, 'conflicting_evidence');
  assert.deepEqual(state.negative, []);
  assert.deepEqual(state.positive, []);
  assert.equal(state.mixed.length, 1);
});

test('pre-market event directions stay attached to each mentioned sector', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-09-28T00:00:00.000Z',
    informationAsOf: '2026-09-28T08:30:00+09:00',
    marketEventNewsCandidates: [{
      title: '원화 강세에 해운주 ‘울상’…식음료주는 딜레마',
      summary: '원화 강세에 해운주 ‘울상’…식음료주는 딜레마',
      publishedAt: 'Sun, 27 Sep 2026 22:00:00 GMT',
      source: '서울경제',
      sourceUrl: 'https://example.com/shipping-fx'
    }]
  };
  const signals = module.__testBuildMarketEventSignals(marketResearch);
  const conclusions = module.__testResolveMarketEventSignals(signals);
  const shipping = conclusions.find((signal) => signal.primaryTarget.key === 'shipping');
  const consumer = conclusions.find((signal) => signal.primaryTarget.key === 'consumer');
  const fx = conclusions.find((signal) => signal.primaryTarget.key === 'fx');
  const report = {
    openingStrategy: {},
    sectorWeather: { sunny: '해운주 강세', cloudy: '업종 혼조', rainy: '식음료 약세' },
    disclosuresAndNews: {},
    watchlist: {}
  };
  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.equal(shipping.direction, 'negative');
  assert.equal(shipping.confidence, 'high');
  assert.match(shipping.directionEvidence, /해운주.*울상/);
  assert.equal(consumer.direction, 'mixed');
  assert.notEqual(consumer.confidence, 'high');
  assert.equal(fx.direction, 'positive');
  assert.doesNotMatch(prepared.sectorWeather.sunny, /해운/);
  assert.match(prepared.sectorWeather.rainy, /해운.*울상/);
  assert.equal(module.__testHasContradictoryPreMarketWeather(marketResearch, report), true);
  assert.throws(() => module.__testResolveBriefingPublishPlan({
    marketResearch: {
      ...marketResearch,
      investorFlows: { status: 'unavailable', markets: [] },
      investorFlowNewsCandidates: [{ title: '외국인 수급', summary: '외국인 매매 흐름' }],
      sectorThemeNewsCandidates: [{ title: '증시 업종 기사', summary: '업종 흐름을 전했습니다.' }]
    },
    report,
    existingHtml: ''
  }), /directional_weather_contradiction/);

  const quotedFactorReport = {
    ...report,
    sectorWeather: {
      sunny: '반도체 강세를 점검합니다.',
      cloudy: '업종별 흐름을 구분합니다.',
      rainy: '원화 강세에 해운주 울상으로 수출 부담이 커졌습니다.'
    }
  };
  assert.equal(module.__testHasContradictoryPreMarketWeather(marketResearch, quotedFactorReport), false);
  assert.match(module.__testPrepareReportForPublish(marketResearch, quotedFactorReport).sectorWeather.rainy, /해운.*울상/);
});

test('pre-market factor-only risk and contrasting sector clauses keep separate directions', async () => {
  const module = await importBriefingModule('pre_market');
  const factorOnly = module.__testResolveMarketEventSignals(module.__testBuildMarketEventSignals({
    generatedAt: '2026-09-28T00:00:00.000Z',
    informationAsOf: '2026-09-28T08:30:00+09:00',
    marketEventNewsCandidates: [{
      title: '원/달러 환율 급등',
      publishedAt: 'Sun, 27 Sep 2026 22:00:00 GMT',
      sourceUrl: 'https://example.com/fx-only'
    }]
  }));
  const contrasted = module.__testResolveMarketEventSignals(module.__testBuildMarketEventSignals({
    generatedAt: '2026-09-28T00:00:00.000Z',
    informationAsOf: '2026-09-28T08:30:00+09:00',
    marketEventNewsCandidates: [{
      title: '환율 급등에도 조선주 강세…식품주는 약세',
      publishedAt: 'Sun, 27 Sep 2026 22:00:00 GMT',
      sourceUrl: 'https://example.com/contrasting-sectors'
    }]
  }));

  assert.equal(factorOnly.find((signal) => signal.primaryTarget.key === 'fx').direction, 'negative');
  assert.equal(contrasted.find((signal) => signal.primaryTarget.key === 'shipbuilding').direction, 'positive');
  assert.equal(contrasted.find((signal) => signal.primaryTarget.key === 'consumer').direction, 'negative');
});

test('pre-market decimal and thousands-separated index moves retain complete target evidence', async () => {
  const module = await importBriefingModule('pre_market');
  const makeSignals = (title) => module.__testBuildMarketEventSignals({
    generatedAt: '2026-09-28T00:00:00.000Z',
    informationAsOf: '2026-09-28T08:30:00+09:00',
    marketEventNewsCandidates: [{
      title,
      publishedAt: '2026-09-28T07:00:00+09:00',
      sourceUrl: `https://example.com/${encodeURIComponent(title)}`
    }]
  });
  const kospiDecimal = module.__testResolveMarketEventSignals(makeSignals('코스피 2.7% 상승'))
    .find((signal) => signal.primaryTarget.key === 'domestic_market');
  const semiconductorDecimal = module.__testResolveMarketEventSignals(makeSignals('반도체 3.2% 하락'))
    .find((signal) => signal.primaryTarget.key === 'semiconductor');
  const kospiThousands = module.__testResolveMarketEventSignals(makeSignals('코스피 7,100선 회복'))
    .find((signal) => signal.primaryTarget.key === 'domestic_market');

  assert.equal(kospiDecimal.direction, 'positive');
  assert.match(kospiDecimal.directionEvidence, /2\.7% 상승/u);
  assert.equal(semiconductorDecimal.direction, 'negative');
  assert.match(semiconductorDecimal.directionEvidence, /3\.2% 하락/u);
  assert.equal(kospiThousands.direction, 'positive');
  assert.match(kospiThousands.directionEvidence, /7,100선 회복/u);
});

test('pre-market speculative and context-only headlines do not create confident directional weather', async () => {
  const module = await importBriefingModule('pre_market');
  for (const title of [
    '반도체 급등할까?',
    '반도체 10% 급등할까?',
    '반도체 3.2% 하락 가능성',
    '반도체 실적 둔화 우려'
  ]) {
    const marketResearch = {
      generatedAt: '2026-09-28T00:00:00.000Z',
      informationAsOf: '2026-09-28T08:30:00+09:00',
      marketEventNewsCandidates: [{
        title,
        publishedAt: '2026-09-28T07:00:00+09:00',
        sourceUrl: `https://example.com/${encodeURIComponent(title)}`
      }]
    };
    const signals = module.__testBuildMarketEventSignals(marketResearch);
    const state = module.__testMarketEventState({ ...marketResearch, marketEventSignals: signals });
    const report = {
      openingStrategy: {},
      investorFlowWatch: {},
      sectorWeather: { sunny: '', cloudy: '', rainy: '' },
      disclosuresAndNews: {},
      watchlist: {}
    };
    const repaired = module.__testRepairPreMarketWriterReport(marketResearch, report);

    assert.equal(state.positive.some((signal) => signal.primaryTarget.key === 'semiconductor'), false);
    assert.equal(state.negative.some((signal) => signal.primaryTarget.key === 'semiconductor'), false);
    assert.equal(repaired.sectorWeather.sunny, '');
    assert.equal(repaired.sectorWeather.rainy, '');
    assert.doesNotMatch(repaired.openingStrategy.expectedOpen ?? '', /강세|약세|하방|상방/u);
  }
});

test('post-market event classification keeps the existing direction and context rules', async () => {
  const module = await importBriefingModule('post_market');
  const signalFor = (title) => module.__testBuildMarketEventSignals({
    generatedAt: '2026-09-28T16:00:00+09:00',
    marketEventNewsCandidates: [{
      title,
      summary: title,
      publishedAt: '2026-09-28T15:00:00+09:00',
      source: 'Test',
      sourceUrl: `https://example.com/${encodeURIComponent(title)}`
    }]
  });

  const shipping = signalFor('원화 강세에 해운주 울상…식음료주는 딜레마');
  assert.equal(shipping.length, 1);
  assert.equal(shipping[0].primaryTarget.key, 'shipping');
  assert.equal(shipping[0].direction, 'positive');
  assert.equal(shipping[0].score, 11);
  assert.deepEqual(signalFor('반도체 혼조'), []);
  assert.deepEqual(signalFor('반도체 악재'), []);
});

test('pre-market article exposes the frozen information basis in visible and machine-readable form', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const article = module.__testRenderArticle({
    openingStrategy: { keywords: '시장 변수', oneLineStrategy: '변동성을 확인합니다.', expectedOpen: '중립 출발' },
    investorFlowWatch: { continuity: '수급 연속성을 확인합니다.', keyInvestor: '외국인', checkPoint: '매매 방향을 확인합니다.' },
    sectorWeather: { sunny: '상대 강세를 확인합니다.', cloudy: '업종별 흐름을 봅니다.', rainy: '하방 위험을 점검합니다.' },
    disclosuresAndNews: { corporateDisclosure: '주요 공시를 확인합니다.', majorNews: '시장 뉴스를 점검합니다.', schedule: '일정을 확인합니다.' },
    watchlist: { leaders: '주도주를 확인합니다.', technicals: '지수 흐름을 봅니다.', eventDriven: '이벤트를 점검합니다.' },
    tomorrowStrategy: { outlook: '변수를 점검합니다.', checklist: ['환율', '수급', '지수'] }
  });

  assert.ok(article.includes(`data-information-as-of="${tradingDate}T08:30:00+09:00"`));
  assert.ok(article.includes(`정보 기준: ${tradingDate} 08:30 KST`));
});

test('writer prompt uses the general market-event model without semiconductor-only instructions', async () => {
  const module = await importBriefingModule('pre_market');
  const prompt = module.__testBuildPrompt({
    marketEventNewsCandidates: [],
    marketEventSignals: []
  });

  assert.match(prompt, /모든 최신 뉴스에서 대상, 방향, 범위, 강도/);
  assert.match(prompt, /marketEventConclusions.*최종 방향/);
  assert.match(prompt, /최종 방향에 해당하는 날씨 한 곳에만 배치/);
  assert.match(prompt, /업종 사건을 전체 지수 방향으로 과장/);
  assert.match(prompt, /"openingStrategy"/);
  assert.equal(prompt.includes('semiconductorRiskNewsCandidates'), false);
  assert.equal(prompt.includes('삼성전자·SK하이닉스 직접 하락'), false);
});

test('general market-event guard corrects the July 28 semiconductor contradiction', async () => {
  const module = await importBriefingModule('pre_market');
  const marketResearch = {
    generatedAt: '2026-07-27T23:35:32.392Z',
    marketEventNewsCandidates: [
      {
        title: '중국 최대 D램 업체 CXMT 상장…한국 반도체 업계 영향은?',
        summary: '삼성전자와 SK하이닉스에 D램 공급 증가, 가격 하락, 수익성 하방 압력으로 작용할 수 있습니다.',
        publishedAt: 'Mon, 27 Jul 2026 07:24:00 GMT',
        sourceUrl: 'https://example.com/cxmt'
      },
      {
        title: '중국발 반도체 우려에…프리마켓서 삼성전자 5%·SK하이닉스 7%↓',
        summary: '중국발 반도체 경쟁 심화 우려와 미국 기술주 급락이 투자심리를 눌렀습니다.',
        publishedAt: 'Mon, 27 Jul 2026 23:23:00 GMT',
        sourceUrl: 'https://example.com/premarket'
      }
    ]
  };
  const report = {
    openingStrategy: {
      keywords: '외국인 순매도, 반도체 강세',
      oneLineStrategy: '반도체 업종의 강세 전환 가능성에 주목해야 합니다.',
      expectedOpen: '약보합 출발 예상'
    },
    sectorWeather: {
      sunny: '반도체 업종이 강세를 보일 전망입니다.',
      cloudy: '코스닥은 혼조가 예상됩니다.',
      rainy: '일부 개별주 변동성이 예상됩니다.'
    },
    disclosuresAndNews: {
      corporateDisclosure: '주요 공시를 확인합니다.',
      majorNews: 'AI 투자 흐름을 확인합니다.',
      schedule: '주요 실적 발표가 예정되어 있습니다.'
    },
    watchlist: {
      leaders: 'SK하이닉스, 삼성전기',
      technicals: '지수 지지선을 확인합니다.',
      eventDriven: '실적 발표 종목을 확인합니다.'
    }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);
  const serialized = JSON.stringify(prepared);

  assert.match(prepared.openingStrategy.expectedOpen, /반도체 중심 약세.*높은 변동성/);
  assert.match(prepared.openingStrategy.oneLineStrategy, /반도체:.*하방 위험/);
  assert.match(prepared.watchlist.leaders, /주도주 추격보다 하방 위험/);
  assert.equal(serialized.includes('약보합'), false);
  assert.equal(serialized.includes('강세 전환 가능성'), false);
  assert.equal(serialized.includes('반도체 업종이 강세를 보일 전망'), false);
});

test('general market-event guard does not promote an old direct decline into a new opening alert', async () => {
  const module = await importBriefingModule('pre_market');
  const report = {
    openingStrategy: {
      keywords: '실적 발표',
      oneLineStrategy: '당일 수급을 확인해야 합니다.',
      expectedOpen: '보합권 출발 예상'
    },
    sectorWeather: { sunny: '자동차 강세', cloudy: '반도체 혼조', rainy: '건설 약세' },
    disclosuresAndNews: { corporateDisclosure: '실적 공시', majorNews: '주요 일정', schedule: '실적 발표' },
    watchlist: { leaders: '자동차', technicals: '지수', eventDriven: '실적주' }
  };

  const prepared = module.__testPrepareReportForPublish({
    generatedAt: '2026-07-27T23:35:32.392Z',
    disclosureNewsCandidates: [
      { title: '실적 공시', summary: '실적 공시가 발표됐습니다.' }
    ],
    scheduleNewsCandidates: [
      { title: '실적 발표 일정', summary: '실적 발표가 예정돼 있습니다.' }
    ],
    marketEventNewsCandidates: [
      {
        title: '삼성전자·SK하이닉스 급락',
        summary: '미국 반도체주 약세가 영향을 줬습니다.',
        publishedAt: 'Fri, 24 Jul 2026 06:00:00 GMT',
        sourceUrl: 'https://example.com/old-decline'
      }
    ]
  }, report);

  assert.deepEqual(prepared, report);
});

test('post-market general event guard reflects semiconductor downside without stock-specific injection', async () => {
  const module = await importBriefingModule();
  const marketResearch = {
    generatedAt: '2026-07-28T07:05:31.476Z',
    investorFlows: { status: 'unavailable', markets: [] },
    marketEventNewsCandidates: [
      {
        title: '중국발 반도체 우려에 삼성전자 13%·SK하이닉스 14% 급락',
        summary: 'CXMT 공급 확대와 미국 엔비디아·마이크론 약세가 반도체 투자심리를 위축시켰습니다.',
        publishedAt: 'Tue, 28 Jul 2026 06:30:00 GMT',
        sourceUrl: 'https://example.com/close'
      }
    ]
  };
  const report = {
    marketSummary: { summary: '글로벌 변동성 확대로 시장이 하락했습니다.' },
    investorFlows: {
      foreign: '외국인은 순매도했습니다.',
      institution: '기관은 순매수했습니다.',
      retail: '개인은 순매수했습니다.'
    },
    sectorThemes: { strong: '반도체 기술적 반등', weak: '주력 업종 약세' },
    notableStocks: {
      surging: ['인트론바이오 상승', 'LG전자 상승'],
      plunging: ['대한전선 하락', '이수페타시스 하락']
    },
    tomorrowStrategy: {
      outlook: '기술적 반등 가능성을 확인합니다.',
      checklist: ['외국인 수급', '환율', '미국 증시']
    }
  };

  const prepared = module.__testPrepareReportForPublish(marketResearch, report);

  assert.equal(prepared.investorFlows, null);
  // The unverified stock rates are removed; the sector and its reason are kept.
  assert.match(prepared.marketSummary.summary, /반도체: 중국발 반도체 우려에 삼성전자·SK하이닉스 급락/);
  assert.match(prepared.sectorThemes.weak, /^반도체 - 반도체: 중국발 반도체 우려에 삼성전자·SK하이닉스 급락/);
  assert.doesNotMatch(JSON.stringify(prepared), /%|13|14|관련 보도와 수급 변화/);
  assert.equal(prepared.sectorThemes.strong.includes('반도체'), false);
  assert.deepEqual(prepared.notableStocks.plunging, ['대한전선 하락', '이수페타시스 하락']);
  assert.match(module.__testRenderPostMarketReport(prepared), /급락 종목/);
});

test('writer retries an incomplete report shape instead of failing the publish immediately', async () => {
  const module = await importBriefingModule();

  assert.equal(
    module.__testIsTransientLlmError(new Error('invalid_report_shape:notableStocks.surging')),
    true
  );
  assert.equal(
    module.__testIsTransientLlmError(new Error('openrouter_invalid_json_response')),
    true
  );
  assert.equal(
    module.__testIsTransientLlmError(new Error('empty_llm_response')),
    true
  );
  const writerQualityError = new Error('briefing_writer_quality_failed:placeholder_copy');
  writerQualityError.code = 'briefing_writer_quality_failed';
  assert.equal(
    module.__testIsTransientLlmError(writerQualityError),
    true
  );
  assert.equal(
    module.__testIsTransientLlmError(new Error('briefing_quality_gate_failed:placeholder_copy')),
    false
  );
});

test('source preflight rejects missing pre-market evidence before a report exists', async () => {
  const module = await importBriefingModule('pre_market');
  assert.throws(() => module.__testResolveBriefingPublishPlan({ marketResearch: {}, existingHtml: '' }),
    /briefing_quality_gate_failed:investor_flow_source_unavailable,sector_theme_source_unavailable/);
  const candidate = { title: '증시 수급', summary: '기관 순매수', sourceUrl: 'https://example.com/evidence' };
  assert.equal(module.__testResolveBriefingPublishPlan({
    marketResearch: { investorFlowNewsCandidates: [candidate], marketNews: [candidate] }, existingHtml: ''
  }).action, 'publish_new');
});

test('news provider circuit limits exhausted 503 queries across groups and resets for a new collection', async () => {
  const module = await importBriefingModule('pre_market');
  const circuit = { failures: 0 };
  const sourceStatus = {};
  let requests = 0;
  await withGoogleNewsStub(async () => {
    requests++;
    return { ok: false, status: 503, headers: { get: () => '0' }, text: async () => '' };
  }, async () => {
    await module.__testFetchNewsCandidateGroupWithFallback(['one', 'two', 'three'], ['fallback'], 10, 'first', sourceStatus, { circuit });
    await module.__testFetchNewsCandidateGroupWithFallback(['another'], ['fallback'], 10, 'second', sourceStatus, { circuit });
    assert.equal(requests, 6);
    assert.equal(sourceStatus.first, 'unavailable:google_news_circuit_open');
    assert.equal(sourceStatus.second, 'unavailable:google_news_circuit_open');
    await module.__testFetchNewsCandidateGroupWithFallback(['new'], [], 10, 'new', {}, { circuit: { failures: 0 } });
    assert.equal(requests, 9);
  });
});

test('investor flow diagnostics emit categories without raw collector details', async () => {
  const module = await importBriefingModule();
  assert.deepEqual(module.__testInvestorFlowFailureKinds({ status: 'unavailable', reason: "No module named 'pykrx'; HTTP Error 503; secret-example-value" }), ['pykrx_unavailable', 'http_error']);
  assert.deepEqual(module.__testInvestorFlowFailureKinds({ status: 'unavailable', reason: 'secret-example-value' }), ['source_unavailable']);
  assert.deepEqual(module.__testInvestorFlowFailureKinds({ status: 'ok', markets: [{}] }), []);
});

test('final preparation rejects editorial leakage after repeated guards, using the November 26 failure shape', async () => {
  const module = await importBriefingModule('pre_market');
  const report = {
    openingStrategy: {keywords:'반도체',oneLineStrategy:'반도체 급락에가 확인돼',expectedOpen:'변동성 점검'},
    sectorWeather: {sunny:'업종별 흐름',cloudy:'지배 방향이 확정되지 않은 업종만 확인해야 합니다.',rainy:'반도체 급락에'},
    disclosuresAndNews: {majorNews:'반도체 급락에',corporateDisclosure:null,schedule:null},
    watchlist: {leaders:'업종별 흐름',technicals:'수급 점검',eventDriven:'미국 관세 인상안 발표 여부'}
  };
  const prepared = module.__testPrepareAndValidateWriterReport({},report);
  const twice = module.__testPrepareAndValidateWriterReport({},prepared);
  assert.doesNotMatch(JSON.stringify(twice),/급락에가|지배 방향|발표 여부/);
  assert.deepEqual(prepared,twice);
});

test('news collection retries once after a circuit cooldown when a 503 burst clears', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const published = new Date(Date.parse(`${tradingDate}T08:00:00+09:00`)).toUTCString();
  const sleeps = [];
  let recovered = false;
  let newsRequests = 0;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { result: research } = await withFetchStub(async (url) => {
      if (url.hostname === 'news.google.com') {
        newsRequests += 1;
        if (!recovered) return { ok: false, status: 503, headers: { get: () => '0' }, text: async () => '' };
        const query = url.searchParams.get('q') ?? '';
        return rssResponse([{ title: `증시 코스피 회복 ${query}`, source: 'Test News', sourceUrl: `https://example.com/${encodeURIComponent(query)}`, publishedAt: published }]);
      }
      return errorResponse(503);
    }, async () => module.__testCollectPublicMarketResearch({
      fetchInvestorFlowsImpl: async () => ({ status: 'unavailable', reason: 'HTTP Error 503', markets: [] }),
      newsCircuitCooldownMs: 1234,
      sleepFn: async (ms) => { sleeps.push(ms); recovered = true; }
    }));
    // First pass: two exhausted queries (3 attempts each) open the circuit.
    assert.deepEqual(sleeps, [1234]);
    assert.ok(newsRequests > 6);
    assert.ok(research.marketNews.some((item) => item.status !== 'unavailable'));
    assert.ok(research.sectorThemeNewsCandidates.some((item) => item.status !== 'unavailable'));
    assert.equal(Object.values(research.sourceStatus).includes('unavailable:google_news_circuit_open'), false);
  } finally {
    console.warn = originalWarn;
  }
});

test('news collection gives up after a cooled-down pass and one fallback pass when every provider stays down', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const sleeps = [];
  let newsRequests = 0;
  let fallbackRequests = 0;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { result: research } = await withFetchStub(async (url) => {
      if (url.hostname === 'news.google.com') {
        newsRequests += 1;
        return { ok: false, status: 503, headers: { get: () => '0' }, text: async () => '' };
      }
      if (url.hostname === 'www.bing.com') {
        fallbackRequests += 1;
        return { ok: false, status: 503, headers: { get: () => '0' }, text: async () => '' };
      }
      return errorResponse(503);
    }, async () => module.__testCollectPublicMarketResearch({
      fetchInvestorFlowsImpl: async () => ({ status: 'unavailable', reason: 'HTTP Error 503', markets: [] }),
      newsCircuitCooldownMs: 1234,
      sleepFn: async (ms) => { sleeps.push(ms); }
    }));
    assert.deepEqual(sleeps, [1234]);
    assert.equal(newsRequests, 12);
    // The fallback provider gets one bounded pass with the same two-strike circuit.
    assert.equal(fallbackRequests, 6);
    assert.equal(research.sourceStatus.googleNews, 'unavailable:google_news_circuit_open');
  } finally {
    console.warn = originalWarn;
  }
});

function bingRss(items) {
  return `<?xml version="1.0" encoding="utf-8"?><rss xmlns:News="https://www.bing.com/news/search" version="2.0"><channel><title>q</title>${items.map((item) => `<item><title>${item.title}</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;aid=&amp;tid=abc&amp;url=${encodeURIComponent(item.url)}&amp;c=1&amp;mkt=ko-kr</link><description>${item.summary ?? ''}</description><pubDate>${item.publishedAt}</pubDate><News:Source>${item.source}</News:Source><News:Image>http://www.bing.com/th?id=x</News:Image></item>`).join('')}</channel></rss>`;
}

test('fallback news RSS resolves publisher links, keeps the headline-publisher title shape and drops unusable rows', async () => {
  const module = await importBriefingModule('pre_market');
  const items = module.__testParseBingNewsRss(bingRss([
    { title: '코스피 반등 출발', url: 'https://news.example.co.kr/a/1?x=1&y=2', publishedAt: 'Wed, 16 Dec 2026 10:04:00 GMT', source: '테스트경제', summary: '요약' },
    { title: '추적 링크만 있는 기사', url: 'https://www.bing.com/news/other', publishedAt: 'Wed, 16 Dec 2026 10:04:00 GMT', source: '테스트경제' },
    { title: '스크립트 링크', url: 'javascript:alert(1)', publishedAt: 'Wed, 16 Dec 2026 10:04:00 GMT', source: '테스트경제' }
  ]));
  assert.deepEqual(items, [{
    title: '코스피 반등 출발 - 테스트경제',
    summary: '요약',
    source: '테스트경제',
    publishedAt: 'Wed, 16 Dec 2026 10:04:00 GMT',
    sourceUrl: 'https://news.example.co.kr/a/1?x=1&y=2'
  }]);
  const url = new URL(module.__testBingNewsSearchUrl('코스피 증시 when:1d after:2026-12-15 before:2026-12-17'));
  assert.equal(url.hostname, 'www.bing.com');
  assert.equal(url.searchParams.get('q'), '코스피 증시');
  assert.equal(url.searchParams.get('format'), 'rss');
});

test('news collection uses the fallback provider only after Google News stays down through the cooldown', async () => {
  const tradingDate = currentTradingDate();
  const module = await importBriefingModule('pre_market', null, tradingDate);
  const published = new Date(Date.parse(`${tradingDate}T08:00:00+09:00`)).toUTCString();
  const sleeps = [];
  let fallbackRequests = 0;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { result: research } = await withFetchStub(async (url) => {
      if (url.hostname === 'news.google.com') return { ok: false, status: 503, headers: { get: () => '0' }, text: async () => '' };
      if (url.hostname === 'www.bing.com') {
        fallbackRequests += 1;
        assert.equal(sleeps.length, 1, 'fallback must start only after the cooldown pass');
        const query = url.searchParams.get('q') ?? '';
        assert.doesNotMatch(query, /when:/u);
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => bingRss([{ title: `증시 코스피 대체 수집 ${query}`, url: `https://news.example.co.kr/${encodeURIComponent(query)}`, publishedAt: published, source: '테스트경제' }]) };
      }
      return errorResponse(503);
    }, async () => module.__testCollectPublicMarketResearch({
      fetchInvestorFlowsImpl: async () => ({ status: 'unavailable', reason: 'HTTP Error 503', markets: [] }),
      newsCircuitCooldownMs: 1234,
      sleepFn: async (ms) => { sleeps.push(ms); }
    }));
    assert.ok(fallbackRequests > 0);
    assert.equal(research.sourceStatus.newsProvider, 'bing-news-rss-fallback');
    assert.ok(research.marketNews.some((item) => item.status !== 'unavailable' && item.sourceUrl.startsWith('https://news.example.co.kr/')));
    assert.ok(research.sectorThemeNewsCandidates.some((item) => item.status !== 'unavailable'));
    assert.equal(Object.values(research.sourceStatus).includes('unavailable:google_news_circuit_open'), false);
  } finally {
    console.warn = originalWarn;
  }
});

test('only missing-source failures are marked for in-run regeneration', async () => {
  const module = await importBriefingModule('pre_market');
  const retryable = module.__testIsRetryableSourceFailure;
  assert.equal(retryable(new Error('briefing_quality_gate_failed:investor_flow_source_unavailable,sector_theme_source_unavailable')), true);
  assert.equal(retryable(new Error('market_source_unavailable:kospi:yahoo=fetch_failed_503;npay=fetch_failed_503')), true);
  assert.equal(retryable(new Error('briefing_quality_gate_failed:sector_theme_source_unavailable,placeholder_copy')), false);
  assert.equal(retryable(new Error('briefing_quality_gate_failed:')), false);
  assert.equal(retryable(new Error('briefing_writer_quality_failed:placeholder_copy')), false);
  assert.equal(retryable(new Error('openrouter_failed_401')), false);
  assert.equal(retryable(new Error('missing_openrouter_api_key')), false);
});
