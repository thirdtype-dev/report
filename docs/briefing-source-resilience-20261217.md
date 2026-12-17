# Briefing source resilience and closing copy — 2026-12-17

## Incident

Publish run 49932123071 (`briefing:2026-12-17:pre_market`) failed in `Generate briefing`.
Google News RSS answered 503 to two consecutive queries (three attempts each, 0.25s/0.5s
apart), the provider circuit opened within about two seconds, every news group came back
empty and the source gate stopped the run with
`investor_flow_source_unavailable,sector_theme_source_unavailable`. The gate behaved as
designed. The slot was republished at 09:44 KST through a one-time delayed-publication
exception (`delayed_pre_market_20261217`), with the delayed-publication notice.

## Changes

- **Google News backoff.** Google News retries wait 2s/4s (other sources unchanged).
- **Cooled-down second pass.** If the circuit opened and both market and sector/theme news
  are unusable, collection waits 20s and runs the news groups once more.
- **Fallback provider.** If Google News is still unavailable after that pass, the news
  groups are collected once from Bing News RSS (`format=rss`). Publisher links are resolved
  from the redirect, titles keep the `headline - publisher` shape, and items pass the same
  cutoff, freshness and anchor filters. `sourceStatus.newsProvider` records
  `bing-news-rss-fallback`. Backfills (`BRIEFING_AS_OF`) never switch provider. This
  reverses the 2026-10-20 note that no alternative provider is added; the source gate itself
  is not weakened.
- **In-run regeneration.** `scripts/run-briefing-generation.mjs` wraps the generator. The
  generator exits 75 only when required source evidence was unavailable; the wrapper then
  regenerates up to 3 times, 3 minutes apart, and only while the frozen slot's publication
  window is still open at the next attempt. Writer, quality, authentication and all other
  failures exit 1 and are not regenerated. Automatic re-dispatch after a terminal run is
  still suppressed.
- **Closing index rows.** `verifiedIndexClose` rejected rows when the vendor quote
  percentage and the daily-bar percentage rounded on opposite sides of a half unit (bar
  0.8649 vs quote +0.87%). That affected 4 of the last 14 post-market cards. A difference
  of one display unit (0.01pp) with an identical sign is now accepted; values are still
  formatted from the bars. A missing prior daily bar (2026-12-16) is still rejected.
- **Notable stocks.** The writer is told not to write individual stock percentages, which
  the closing-evidence boundary removes without official close evidence. Repeated neutral
  sentences in a list collapse to the verified entries, or to a single neutral line.

## Not changed

- Investor flows: every recent run shows `naver:HTTP Error 410` and
  `pykrx:missing_krx_credentials`. This is not transient, so no retry was added. Structured
  flows need `KRX_ID`/`KRX_PW` repository secrets or a different source.
- Event-guard summary text (`관련 보도와 수급 변화`, headline-concatenated summaries).
- Signal server (Cloud Run): its 240s observer reports `workflow_observation_timeout` while
  an in-run regeneration is waiting; a later call observes the same run.

## Verification

- Full suite `node --test --test-concurrency=1 tests/*.test.js`: 239 passed.
- Fallback provider parsing was checked against a live Bing News RSS response shape on
  2026-12-17; it has not yet run from a GitHub-hosted runner.

## Post-market investor direction from closing news — 2026-12-17

Structured same-day flows have been unavailable on every recent run, so the post-market
investor section was always omitted. When structured flows are missing, the section is now
generated from closing news instead of being dropped:

- Evidence is limited to candidate titles published on the trading date, at or after the
  exchange cash close (`krxCashCloseEpoch`) and at or before the collection cutoff.
- A direction counts only when an investor (외국인/기관/개인) is followed by its own
  direction word in the same clause. Intraday wrap-ups, intraday clauses and stopped-trend
  clauses are skipped. Retail alone does not open the section.
- The copy is generated in code (direction only). Amounts, quantities and streaks are never
  copied, and the writer's own flow text is still rejected as `unverified_investor_flow_copy`.
- Opposite directions across articles are stated as mixed. Without closing evidence the
  section is omitted exactly as before, so this change cannot fail a run.
- Two post-market-only queries (`코스피/코스닥 마감 외국인 기관 when:1d`) are added to the
  investor-flow news group. Replaying the last ten post-market research files with the old
  queries yields a section on 2 of 10 days; the effect of the new queries is not yet measured.

Full suite after this change: 242 passed.

## Post-market summary, sector line and notable stocks — 2026-12-17

The first post-market run after the changes above (run 49996745368) published, but three
copy problems remained. Causes and fixes:

- **Summary/outlook/sector text was all `관련 보도와 수급 변화`.** The event guard writes
  these fields from the top event headlines and replaced any headline containing `%` with
  that sentence. Closing wrap-up headlines almost always carry a rate, so every entry was
  replaced. The rate figure is now removed (`stripUnverifiedRates`) and the rest of the
  headline is kept; the neutral sentence remains only for fragments and tariff-stage claims.
- **`외국인 수급` was listed as a strong sector.** Sector lines used every non-market target
  of the positive signals, including factors (수급, 해외 증시, 유가, 환율). Post-market sector
  lines now list sector-scope targets only; a factor-only signal leaves the writer's sector
  text unchanged. The factor label is now `외국인·기관 수급`, since its pattern also matches
  기관/연기금. Pre-market sector weather still mixes factors and was not changed.
- **Wrong topics.** Topic detection read the publisher suffix (`- 네이버 프리미엄콘텐츠` became
  인터넷·플랫폼) and treated any `수주` as 조선. The publisher is now stripped before topic
  detection and the shipbuilding pattern no longer matches a bare `수주`.
- **Falling stocks were a single neutral sentence** although a candidate existed. A
  notable-stock line with an unverified rate was replaced whole. Notable-stock lines now
  lose only the rate figure; a line with nothing left is still neutralized. Other fields
  keep the stricter whole-sentence rule. The writer's raw output is not stored, so the
  cause for that run is inferred, not observed.

Replaying the 2026-12-17 post-market research through the new code yields no neutral
sentence in the summary, `반도체` alone on the strong-sector line, and passes the publish
plan. Full suite after this change: 246 passed.
