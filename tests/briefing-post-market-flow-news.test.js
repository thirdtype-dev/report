const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function importPostMarketModule() {
  const previous = { phase: process.env.BRIEFING_PHASE, asOf: process.env.BRIEFING_AS_OF, date: process.env.BRIEFING_TRADING_DATE, mock: process.env.REPORT_LLM_MOCK, flows: process.env.INVESTOR_FLOW_DISABLED, cwd: process.cwd() };
  const fs = require('node:fs');
  const os = require('node:os');
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-flow-news-'));
  process.chdir(isolated);
  process.env.BRIEFING_PHASE = 'post_market';
  delete process.env.BRIEFING_AS_OF;
  delete process.env.BRIEFING_TRADING_DATE;
  process.env.REPORT_LLM_MOCK = '1';
  process.env.INVESTOR_FLOW_DISABLED = '1';
  try {
    const url = `${pathToFileURL(path.resolve(__dirname, '../scripts/generate-market-briefing.mjs')).href}?flow-news=${Date.now()}`;
    const module = await import(url);
    await module.__testMainCompleted;
    return module;
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of [['BRIEFING_PHASE', previous.phase], ['BRIEFING_AS_OF', previous.asOf], ['BRIEFING_TRADING_DATE', previous.date], ['REPORT_LLM_MOCK', previous.mock], ['INVESTOR_FLOW_DISABLED', previous.flows]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

// Titles captured from Google News RSS for the 2026-12-15 and 2026-12-16 closes.
const item = (title, kst, day = '2026-12-16') => ({ title, source: 'Test', sourceUrl: `https://example.com/${encodeURIComponent(title)}`, publishedAt: new Date(`${day}T${kst}:00+09:00`).toUTCString() });
const research = (items, extra = {}) => ({ collectedAt: '2026-12-16T07:00:52.851Z', investorFlowNewsCandidates: items, ...extra });
const directions = (found) => Object.fromEntries(Object.entries(found).map(([actor, set]) => [actor, [...set].sort()]));

test('investor directions are read only from an actor followed by its own direction word', async () => {
  const module = await importPostMarketModule();
  const read = (text) => directions(module.__testFlowDirectionsFromText(text));
  assert.deepEqual(read("코스피 5000선 방어…외국인 8700억 '팔자' vs 기타법인 9300억 '사자' - 이투데이"), { foreign: ['sell'], institution: [], retail: [] });
  assert.deepEqual(read('기관 매수세에 오천피 사수…코스닥 1%↓ [MTN 마감시황] - MTN 머니투데이방송'), { foreign: [], institution: ['buy'], retail: [] });
  assert.deepEqual(read('[마감시황] 코스피, 외국인 2.8조원 순매도에 2.36% 하락…5000선 턱걸이 - 브릿지경제'), { foreign: ['sell'], institution: [], retail: [] });
  assert.deepEqual(read('코스피 하락 마감, 외국인·기관 동반 순매도…개인 홀로 순매수'), { foreign: ['sell'], institution: ['sell'], retail: ['buy'] });
  assert.deepEqual(read('코스피 장중 −4.5%에서 5,010으로… 외국인 2.8조 매도를 개인·기관이 받아낸 날 - 네이버'), { foreign: ['sell'], institution: [], retail: [] });
  // No actor before the direction word, an intraday clause, and a stopped trend are not evidence.
  assert.deepEqual(read('코스피, AI반도체 저가매수 유입에 5000선 회복 마감 - 한국경제'), { foreign: [], institution: [], retail: [] });
  assert.deepEqual(read('[이 시각 시황] 외국인 순매도에 코스피 4900선 붕괴'), { foreign: [], institution: [], retail: [] });
  assert.deepEqual(read('외국인 순매도 행진 멈췄다'), { foreign: [], institution: [], retail: [] });
});

test('closing flow copy uses only same-day articles published after the cash close and before the cutoff', async () => {
  const module = await importPostMarketModule();
  const build = (items, extra) => module.__testNewsBasedPostMarketInvestorFlows(research(items, extra), '2026-12-16');
  const closing = [
    item("코스피 5000선 방어…외국인 8700억 '팔자' vs 기타법인 9300억 '사자' - 이투데이", '15:41'),
    item('기관 매수세에 오천피 사수…코스닥 1%↓ [MTN 마감시황] - MTN 머니투데이방송', '15:45')
  ];
  const flows = build(closing);
  assert.deepEqual(flows, {
    foreign: '외국인은 순매도 우위로 마감한 것으로 전해졌습니다.',
    institution: '기관은 순매수 우위로 마감한 것으로 전해졌습니다.',
    retail: '마감 보도에서 개인 수급 방향은 따로 다뤄지지 않았습니다.'
  });
  assert.doesNotMatch(JSON.stringify(flows), /\d/u, 'amounts are never copied');

  // Intraday, previous-day, after-cutoff and unavailable rows are not closing evidence.
  assert.equal(build([item('외국인 순매도에 코스피 하락', '13:41')]), null);
  assert.equal(build([item('외국인 2.8조원 순매도에 코스피 하락 마감', '15:35', '2026-12-15')]), null);
  assert.equal(build([item('외국인 순매도에 코스피 하락 마감', '16:04')]), null);
  assert.equal(build([{ ...item('외국인 순매도에 코스피 하락 마감', '15:40'), status: 'unavailable' }]), null);
  // Retail alone does not open the section; other news groups count as evidence.
  assert.equal(build([item('개인 순매수에 코스닥 상승 마감', '15:40')]), null);
  assert.equal(build([], { stockNewsCandidates: [item("[마감시황] 3% 급등했던 코스피…외국인 '팔자'에 하락 마감 - 뉴스핌", '15:46')] }).foreign, '외국인은 순매도 우위로 마감한 것으로 전해졌습니다.');
  // Conflicting directions across markets are stated as mixed, never resolved by guessing.
  assert.equal(build([item('코스피 마감, 외국인 순매도', '15:40'), item('코스닥 마감, 외국인 순매수', '15:42')]).foreign, '외국인은 시장별로 순매수와 순매도가 엇갈린 것으로 전해졌습니다.');
  // A holiday or weekend has no cash close, so nothing is evidence.
  assert.equal(module.__testNewsBasedPostMarketInvestorFlows({ collectedAt: '2026-12-19T07:00:52.851Z', investorFlowNewsCandidates: [item('외국인 순매도에 코스피 하락 마감', '15:40', '2026-12-19')] }, '2026-12-19'), null);
});

test('writer flow copy is replaced by the news-based copy and passes the publish quality gate', async (t) => {
  const module = await importPostMarketModule();
  const { krxCashCloseEpoch } = await import('../scripts/krx-cash-session.mjs');
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  if (krxCashCloseEpoch(today, 'kospi') === null) return t.skip('not a KRX trading day');
  const news = (title, kst) => item(title, kst, today);
  const marketResearch = {
    collectedAt: `${today}T16:00:30+09:00`,
    investorFlows: { status: 'unavailable', reason: 'HTTP Error 410', markets: [] },
    majorIndices: [],
    marketNews: [news('코스피 마감 시황', '15:36')],
    sectorThemeNewsCandidates: [news('반도체 업종 강세 마감', '15:37')],
    stockNewsCandidates: [news('특징주 A 상승 마감', '15:38'), news('특징주 B 하락 마감', '15:39')],
    investorFlowNewsCandidates: [news('코스피 하락 마감, 외국인·기관 동반 순매도…개인 홀로 순매수', '15:41')]
  };
  const report = {
    marketSummary: { kospi: 'x', kosdaq: 'y', summary: '지수는 혼조로 마감했습니다.' },
    investorFlows: { foreign: '외국인은 1조원 순매수했습니다.', institution: '기관은 순매수했습니다.', retail: '개인은 순매도했습니다.' },
    sectorThemes: { strong: '반도체 업종이 강세였습니다.', weak: null },
    notableStocks: { surging: ['A — 수주 기대', 'C — 실적 기대'], plunging: ['B — 차익 실현', 'D — 수급 부담'] },
    tomorrowStrategy: { outlook: '수급 변화를 살펴봅니다.', checklist: ['환율을 봅니다.', '수급을 봅니다.', '지수를 봅니다.'] }
  };
  const prepared = module.__testPrepareReportForPublish(marketResearch, report);
  assert.deepEqual(prepared.investorFlows, {
    foreign: '외국인은 순매도 우위로 마감한 것으로 전해졌습니다.',
    institution: '기관은 순매도 우위로 마감한 것으로 전해졌습니다.',
    retail: '개인은 순매수 우위로 마감한 것으로 전해졌습니다.'
  });
  assert.deepEqual(module.__testPrepareReportForPublish(marketResearch, prepared), prepared);
  const plan = module.__testResolveBriefingPublishPlan({ marketResearch, report: prepared, existingHtml: '' });
  assert.equal(plan.action, 'publish_new');
  // The writer's own unverified flow copy is still rejected when it is not the generated copy.
  assert.throws(
    () => module.__testResolveBriefingPublishPlan({ marketResearch, report: { ...prepared, investorFlows: report.investorFlows }, existingHtml: '' }),
    /unverified_investor_flow_copy/u
  );
  // Without closing evidence the section is omitted exactly as before.
  assert.equal(module.__testPrepareReportForPublish({ ...marketResearch, investorFlowNewsCandidates: [] }, report).investorFlows, null);
});
