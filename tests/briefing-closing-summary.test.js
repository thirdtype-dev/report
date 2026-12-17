const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function importPostMarketModule() {
  const keys = ['BRIEFING_PHASE', 'BRIEFING_AS_OF', 'BRIEFING_TRADING_DATE', 'REPORT_LLM_MOCK', 'INVESTOR_FLOW_DISABLED'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const cwd = process.cwd();
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-closing-summary-')));
  Object.assign(process.env, { BRIEFING_PHASE: 'post_market', REPORT_LLM_MOCK: '1', INVESTOR_FLOW_DISABLED: '1' });
  delete process.env.BRIEFING_AS_OF;
  delete process.env.BRIEFING_TRADING_DATE;
  try {
    const module = await import(`${pathToFileURL(path.resolve(__dirname, '../scripts/generate-market-briefing.mjs')).href}?closing-summary=${Date.now()}`);
    await module.__testMainCompleted;
    return module;
  } finally {
    process.chdir(cwd);
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}

test('unverified rate figures are removed while the subject and reason stay', async () => {
  const { stripUnverifiedRates } = await import('../scripts/briefing-evidence-boundary.mjs');
  // Headlines captured from the 2026-12-17 post-market run.
  for (const [input, expected] of [
    ['코스피, 기관 ‘사자’에 2% 상승… 美 반도체 지수 급등', '코스피, 기관 ‘사자’에 상승… 美 반도체 지수 급등'],
    ["코스피, 기관 '사자'에 5100선 탈환…코스닥도 1.49% 상승 마감", "코스피, 기관 '사자'에 5100선 탈환…코스닥도 상승 마감"],
    ['12월 17일(목) 마감시황 : 코스피 5,153(+2.26%)·코스닥 743(+1.49%) 동반 급등!', '12월 17일(목) 마감시황: 코스피 5,153·코스닥 743 동반 급등!'],
    ['S-Oil 5% 약세 등 정유주 동반 하락…국제 유가 하락 영향', 'S-Oil 약세 등 정유주 동반 하락…국제 유가 하락 영향'],
    ['차기작 업데이트 영상 공개한 펄어비스, 14.7% 하락(종합)', '차기작 업데이트 영상 공개한 펄어비스, 하락(종합)'],
    ['벨로크, 해킹 우려 속 정보보안주 급등에 11%대 상승', '벨로크, 해킹 우려 속 정보보안주 급등에 상승'],
    ['기관 매수·반도체 강세에 코스피 2.26%↑…5150선 마감', '기관 매수·반도체 강세에 코스피…5150선 마감'],
    ['삼성전자 13%·SK하이닉스 14% 급락', '삼성전자·SK하이닉스 급락'],
    ['삼전·닉스, 美 반도체주 급락에 동반 약세…장중 5~6% 하락', '삼전·닉스, 美 반도체주 급락에 동반 약세…장중 하락'],
    ['LG에너지솔루션, 생산시설 가동 중단… 주가 8%↓', 'LG에너지솔루션, 생산시설 가동 중단'],
    ['반도체 강세 마감', '반도체 강세 마감']
  ]) {
    assert.equal(stripUnverifiedRates(input), expected);
    assert.doesNotMatch(stripUnverifiedRates(input), /%|퍼센트/u);
  }
});

test('notable-stock lines lose only the unverified rate, and an empty remainder stays neutral', async () => {
  const { finalizeEvidenceCopy } = await import('../scripts/briefing-evidence-boundary.mjs');
  const neutral = '종목별 공시와 수급 변화, 업종별 흐름을 점검합니다.';
  const report = {
    marketSummary: { kospi: 'x', kosdaq: 'y', summary: '삼성전자 9.87% 하락이 지수를 눌렀습니다.' },
    notableStocks: {
      surging: ['세미파이브 — ASIC 수주 기대감에 10%대 급등', '삼기 — 로봇 부품 추가 수주'],
      plunging: ['펄어비스 — 차기작 영상 공개에도 14.7% 하락', '-9.87%']
    },
    tomorrowStrategy: { outlook: '전망입니다.', checklist: ['환율을 봅니다.', 'SK하이닉스 9%대 하락을 확인합니다.', '지수를 봅니다.'] }
  };
  const options = { phase: 'post_market', informationAsOf: '2026-12-17T16:00:30+09:00' };
  const result = finalizeEvidenceCopy(report, { majorIndices: [] }, options);
  assert.deepEqual(result.notableStocks.surging, ['세미파이브 — ASIC 수주 기대감에 급등', '삼기 — 로봇 부품 추가 수주']);
  assert.deepEqual(result.notableStocks.plunging, ['펄어비스 — 차기작 영상 공개에도 하락']);
  // Other fields keep the stricter rule: the whole sentence is neutralized.
  assert.equal(result.marketSummary.summary, neutral);
  assert.deepEqual(result.tomorrowStrategy.checklist, ['환율을 봅니다.', '지수를 봅니다.']);
  assert.doesNotMatch(JSON.stringify(result), /%|퍼센트/u);
  assert.deepEqual(finalizeEvidenceCopy(result, { majorIndices: [] }, options), result);
});

test('topic detection ignores the publisher and does not read orders as shipbuilding', async () => {
  const module = await importPostMarketModule();
  assert.equal(
    module.__testCandidateTopicText({ title: '보안주 폭발적 반등 & 내일 전략 - 네이버 프리미엄콘텐츠', summary: '보안주 폭발적 반등 & 내일 전략&nbsp;&nbsp;네이버 프리미엄콘텐츠', source: '네이버 프리미엄콘텐츠' }),
    '보안주 폭발적 반등 & 내일 전략 보안주 폭발적 반등 & 내일 전략'
  );
  const targets = (item) => module.__testBuildMarketEventSignals({
    generatedAt: '2026-12-17T07:00:42.441Z',
    marketEventNewsCandidates: [{ publishedAt: 'Thu, 17 Dec 2026 06:46:00 GMT', sourceUrl: `https://example.com/${encodeURIComponent(item.title)}`, ...item }]
  }).flatMap((signal) => signal.targets.map((target) => target.key));
  assert.equal(targets({ title: '코스피·코스닥 동반 급등 마감 - 네이버 프리미엄콘텐츠', source: '네이버 프리미엄콘텐츠' }).includes('platform'), false);
  assert.equal(targets({ title: '네이버·카카오 동반 급등 마감 - 한국경제', source: '한국경제' }).includes('platform'), true);
  assert.equal(targets({ title: '코스피 급등 마감, 반도체 강세 - 조선비즈', source: '조선비즈' }).includes('shipbuilding'), false);
  assert.equal(targets({ title: '삼기, 휴머노이드 로봇 부품 추가 수주에 급등 - 아주경제', source: '아주경제' }).includes('shipbuilding'), false);
  assert.equal(targets({ title: '조선주 LNG선 수주에 급등 마감 - 아주경제', source: '아주경제' }).includes('shipbuilding'), true);
});

test('post-market summary keeps headline reasons and sector lines list sectors only', async () => {
  const module = await importPostMarketModule();
  const at = 'Thu, 17 Dec 2026 06:50:00 GMT';
  const marketResearch = {
    generatedAt: '2026-12-17T07:00:42.441Z',
    investorFlows: { status: 'unavailable', markets: [] },
    marketEventNewsCandidates: [
      { title: '[마켓뷰] 코스피, 기관 ‘사자’에 2% 상승… 美 반도체 지수 급등 - Chosunbiz', source: 'Chosunbiz', publishedAt: at, sourceUrl: 'https://example.com/1' },
      { title: "코스피, 기관 '사자'에 5100선 탈환…코스닥도 1.49% 상승 마감 - 이투데이", source: '이투데이', publishedAt: at, sourceUrl: 'https://example.com/2' }
    ]
  };
  const report = {
    marketSummary: { kospi: 'x', kosdaq: 'y', summary: '시장은 상승했습니다.' },
    investorFlows: { foreign: '외국인은 순매도했습니다.', institution: '기관은 순매수했습니다.', retail: '개인은 순매도했습니다.' },
    sectorThemes: { strong: '주력 업종 강세', weak: null },
    notableStocks: { surging: ['A전자 — 수주 기대', 'B화학 — 실적 기대'], plunging: ['C건설 — 차익 실현', 'D통신 — 수급 부담'] },
    tomorrowStrategy: { outlook: '수급을 봅니다.', checklist: ['환율을 봅니다.', '수급을 봅니다.', '지수를 봅니다.'] }
  };
  const prepared = module.__testPrepareReportForPublish(marketResearch, report);
  assert.match(prepared.marketSummary.summary, /반도체: 코스피, 기관 ‘사자’에 상승… 美 반도체 지수 급등/u);
  assert.match(prepared.marketSummary.summary, /외국인·기관 수급: 코스피, 기관 '사자'에 5100선 탈환…코스닥도 상승 마감/u);
  assert.doesNotMatch(JSON.stringify(prepared), /관련 보도와 수급 변화|%/u);
  // 수급 is a factor, not a sector: it stays in the summary but not in the sector line.
  assert.equal(prepared.sectorThemes.strong, '반도체 - 반도체: 코스피, 기관 ‘사자’에 상승… 美 반도체 지수 급등');
  assert.doesNotMatch(prepared.sectorThemes.strong, /수급|해외 증시|국내 증시/u);
  // Factor-only signals leave the writer's sector line untouched.
  const factorOnly = module.__testPrepareReportForPublish({ ...marketResearch, marketEventNewsCandidates: [marketResearch.marketEventNewsCandidates[1]] }, report);
  assert.equal(factorOnly.sectorThemes.strong, '주력 업종 강세');
});
