# Step 1: opportunity source fields

Measured 2026-11-21 from the development machine, plain tier (`curl -sL` with a desktop browser User-Agent). Field names, presence and counts only; no page content is kept. Pages were read into a temporary directory outside the repo and deleted afterwards. Marks: **present** (seen in the response), **absent** (not in the response), **unknown** (not measured).

Browser-tier sources (Kaggle, 獎金獵人) were read on the VM through the existing `browser` service (Will authorized 2026-11-21): `docker compose … --profile jobs up -d --wait browser`, then `POST http://localhost:3100/render {url, timeoutMs, waitFor}` from inside the container; pages saved to a 0700 temp dir on the VM, analysed there printing only field names and counts, then the dir and the container were removed. robots.txt and terms were read from the development machine with `curl -sL`.

## Summary

| Source | Tier | Usable | Reason |
|---|---|---|---|
| Devpost | plain (JSON API) | yes (Will 2026-11-21) | terms forbid automated access; kept by Will's decision 2026-11-21 (robots.txt allows, public JSON, one read a day) |
| MLContests | plain (HTML, embedded JSON) | yes | structured list, no prohibiting clause found |
| Superteam Earn | plain (JSON API) | yes (bounties) | terms page not found (unknown) |
| airdrops.io | plain (RSS) | no | the RSS feed carries blog posts, not airdrop listings (airdrops deferred, D4) |
| CoinMarketCap Airdrop | plain (HTML) | no | listings are loaded client-side, not in the HTML; terms forbid automated access (airdrops deferred, D4) |
| Kaggle | browser | list only | list renders with `waitFor`; detail pages failed 2 of 3 (`LayoutMissing`); MLContests carries Kaggle slugs with absolute deadlines (D7) |
| 獎金獵人 | browser | yes | list and detail render without `waitFor`; detail has period, TWD prize, eligibility |

## Devpost

Command: `curl -sL "https://devpost.com/api/hackathons?status[]=open&page=1"`; page 7 via `&page=7`; terms via `curl -sL https://info.devpost.com/terms` searched for `scrap|crawl|robot|spider`.

| Field | Mark | Notes |
|---|---|---|
| id | present | `id` (integer) |
| title | present | `title` |
| organiser | present | `organization_name` |
| URL | present | `url` (per-hackathon subdomain) |
| deadline | present, text only | `submission_period_dates` (e.g. `Mon DD - Mon DD, YYYY`, no time or time zone; of the 27 read in step 5a: 15 `Mon DD - Mon DD, YYYY`, 7 `Mon DD - DD, YYYY`, 5 `Mon DD, YYYY - Mon DD, YYYY`), `time_left_to_submission` (relative text). No registration deadline field. No ISO date in the list. |
| prize | present, HTML string | `prize_amount` (`$<span data-currency-value>N</span>`, USD shown; prefixes of the 27 read in step 5a: `$` 24, `€` 2, `$CAD ` 1), `prizes_counts` `{cash, other}` |
| eligibility: region / age / student | absent | not in the list response |
| eligibility: invite-only | present | `invite_only` (bool), `eligibility_requirement_invite_only_description` |
| online/offline | present | `displayed_location.location` (all 9 on page 1 were `Online`); `displayed_location.icon`: `globe` on 22 and `map-marker-alt` on 5 of the 27 read on pages 1, 2 and 7 (step 5a, same command) |
| open/ended | present | `open_state`, `winners_announced` |
| pagination | present | `page=N`, 9 per page (`meta.per_page`) |
| total count | present | `meta.total_count` = 62 open |
| robots.txt | allows `*` | `Disallow:` empty for `*` |
| terms | **forbid** (kept: Will 2026-11-21) | clause: users may not use "automated software, devices, scripts robots … to access, 'scrape,' 'crawl' or 'spider' the Site" |

## MLContests

Command: `curl -sL https://mlcontests.com/`; the list is a JSON array in the `data-competitions` attribute (HTML-entity escaped). Terms: `curl -sL https://mlcontests.com/terms/` (no `scrap|crawl|robot|automated` clause found).

| Field | Mark | Notes |
|---|---|---|
| id | absent | no id field; `url` (with `?ref=mlcontests`) is the only stable key |
| title | present | `name` |
| organiser | present | `platform` (Kaggle 119, Zindi 68, Independent 44, Codabench 36, …), `sponsor` (nullable) |
| URL | present | `url`, `additional-urls` |
| deadline | present | `deadline` (`D Mon YYYY` / `DD Mon YYYY`, date only, no time zone; 1 of 413 is a range), `registration-deadline` (null in 109 of 413), `launched`, `added` |
| prize | present | `prize` (`$N,NNN` string, USD; null in 42 of 413), `additional-prizes` |
| eligibility (region, age, student, invite-only) | absent | only free-text `note` |
| online/offline | absent | all are online ML competitions (inferred) |
| open/ended | absent as a field | derived from `deadline`: 16 of 413 have `deadline` ≥ 2026-11-21 |
| pagination | none | one page holds all 413 (current and past) |
| total count | 413 | array length |
| robots.txt | absent | 404 |
| terms | no prohibiting clause found | |
| **D7: Kaggle ids** | **present** | 119 entries with `platform` Kaggle; 118 carry a `kaggle.com/competitions/<slug>` URL (108 in `url`, the rest in `additional-urls`); 8 of the 16 open entries are Kaggle |

## Superteam Earn

Command: `curl -sL "https://earn.superteam.fun/api/listings?take=100"`; detail: `curl -sL https://earn.superteam.fun/api/listings/details/<slug>`. The `type=` and `take=` query values did not change the answer (always 12 rows, all `bounty`). Re-measured 2026-11-23 (step 7): the host moved to `superteam.fun` (308 from `earn.superteam.fun`); `superteam.fun/api/listings?context=all&tab=bounties&status=open` gives the 12 open bounties and `/api/listings/count` with the same query states `All: 12`; `/api/listings/live` gives a different 10 (home page, 7 bounties and 3 projects).

| Field | Mark | Notes |
|---|---|---|
| id | present | `id` (UUID), `slug` |
| title | present | `title` |
| organiser | present | `sponsor.name` |
| URL | derived | from `slug` (no URL field) |
| deadline | present | `deadline` (ISO 8601 UTC); single deadline, no registration deadline |
| prize | present | `rewardAmount` (number), `token` (USDC 7, USDG 2, NOS 2, other 1 of 12), `compensationType` (`fixed` in all 12); detail `rewards` per place |
| eligibility: region | detail only | `region` in the detail response (e.g. `Global`), absent from the list |
| eligibility: age / student | absent | detail `eligibility` holds submission questions, not eligibility rules |
| eligibility: invite-only | detail only | `isPrivate` |
| online/offline | absent | online by nature (inferred) |
| open/ended | present | `status` (`OPEN`), `isWinnersAnnounced` |
| pagination | unknown | list returns 12 regardless of `take` |
| total count | absent | |
| robots.txt | allows `/` | disallows dashboard and auth paths only |
| terms | unknown | `/terms-of-use` returns 404 |

## airdrops.io

Command: `curl -sL https://airdrops.io/feed/`. The 10 items all carry category `Blog`: the feed is the blog, not the airdrop list. Item fields: `title`, `link`, `guid` (`?p=N`), `pubDate`, `category`, `content:encoded`. No airdrop fields (deadline, reward, eligibility) as structured data. robots.txt allows `*` except admin, `/visit/`, `/search/`. Terms: `/terms-of-use/` 404 (unknown). Every other field: absent.

## CoinMarketCap Airdrop

Command: `curl -sL https://coinmarketcap.com/airdrop/`. `__NEXT_DATA__` holds only translations and global metrics (`pageProps` keys: `namespacesRequired`, `reqLang`, `globalMetrics`, `pageSharedData`, `pageSize`, `noindex`); no `/currencies/*/airdrop` link in the HTML. Listing fields: absent at plain tier. robots.txt allows `/airdrop/`. Terms: forbid "data mining, crawling, 'scraping', robot or similar automated … extraction".

## Kaggle

Commands: render `https://www.kaggle.com/competitions` with `waitFor: 'a[href^="/competitions/"]'` (without `waitFor` the response is a 25 KB shell with no listings); detail `https://www.kaggle.com/competitions/<slug>` with `waitFor: 'a[href$="/leaderboard"]'` (1 of 3 attempts rendered: a Getting Started competition; `waitFor: 'h1'` and the second Featured slug returned 422 `LayoutMissing`).

| Field | Mark | Notes |
|---|---|---|
| id | present | slug in `href="/competitions/<slug>"` (34 distinct on the list page) |
| title | present | card text |
| organiser | detail only | `Host` section on the rendered detail |
| URL | derived | `https://www.kaggle.com/competitions/<slug>` |
| deadline | relative only | list shows `N days/months to go` (22 cards); no absolute date or time zone in the rendered list or the one rendered detail; absolute deadline: unknown |
| prize | present | `$N,NNN` text on cards (USD); non-cash shown as `Knowledge`, `Swag`, `Kudos` |
| category | present | `Featured`, `Research`, `Playground`, `Getting Started`, `Community` labels |
| eligibility (region, age, student, invite-only) | unknown | detail page not rendered for a prize competition |
| online/offline | absent | online by nature (inferred) |
| open/ended | partial | `to go` vs `ago`; `Ongoing` for Getting Started |
| pagination | unknown | one rendered page; infinite scroll not measured |
| total count | unknown | |
| robots.txt | unknown | `curl` returned 200 but no `User-agent`/`Disallow` lines (likely an app shell) |
| terms | unknown | `/terms` is a JavaScript shell without the terms text |

## 獎金獵人 (bhuntr)

Commands: render `https://bhuntr.com/tw/competitions` and one detail `https://bhuntr.com/tw/competitions/<id>`, no `waitFor` needed.

| Field | Mark | Notes |
|---|---|---|
| id | present | `/tw/competitions/<id>` (lowercase alphanumeric, 18 chars; 26 distinct on the list page) |
| title | present | card and detail heading |
| organiser | detail only | `主辦單位`, `協辦單位` |
| URL | present | detail href |
| deadline | detail | `徵件期間 YYYY-MM-DD HH:MM 至 YYYY-MM-DD HH:MM`; the list shows `N 天` left and a `截止` badge. **Time zone: rendered in the browser's zone** (the container is UTC: an end time of `15:59` is 23:59 Asia/Taipei), so the connector must fix the zone or read a zone-free source; registration vs submission: one period (`徵件期間`), no separate registration deadline seen |
| prize | present | list `總獎金` (`N 萬` and full number), detail `N TWD`; per-place amounts in the description |
| eligibility: student | present | `參加資格 / 身分限制` (education levels, e.g. 大學, 碩士 (一般生)) |
| eligibility: region | present | `國籍/地區限制` (e.g. `不限`) |
| eligibility: age / invite-only | absent | not as fields (free text only) |
| online/offline | absent | not as a field |
| open/ended | present | state tag (e.g. `投稿中`) |
| other | present | `刊登時間`, `最後更新`, category tags, schema.org JSON-LD (`@graph`) |
| pagination | unknown | one list page read |
| total count | unknown | |
| robots.txt | allows `*` | disallows archives, `/*/user/`, `/*/portal/`, reset pages only |
| terms | no prohibiting clause found | `/tw/terms` served 7.5 KB of text, no `爬蟲|自動化|scrap|crawl|robot` match (may be partial) |

## Added 2026-11-22 (D13): Zindi, DrivenData, CrunchDAO

Measured 2026-11-22 from the development machine, plain tier, `curl -sL` with the project's own User-Agent (`side-income/0.1 personal-job-discovery`). Field names, value shapes and counts only; pages deleted afterwards.

MLContests coverage, same command as above: of 413 entries, 15 have `deadline` ≥ 2026-11-22: Kaggle 8, Codabench 4, CrunchDAO 1, Zindi 1, Synapse 1. All-time by platform: Kaggle 119, Zindi 68, Independent 44, Codabench 36, DrivenData 13, Hugging Face 13, ThinkOnward 13, CrunchDAO 11.

### Zindi

Command: `curl -sL "https://api.zindi.africa/v1/competitions?active=true"` (10 rows, all `open: true`); without `active`, `?page=0&per_page=20` returns 20 of all.

| Field | Mark | Notes |
|---|---|---|
| id | present | `id` (a slug of lowercase words joined by `-`) |
| title | present | `title` |
| organiser | partial | `organization` (null in 7 of the 10 open) |
| URL | derived | from `id` (no URL field; the path is unknown until the connector step reads one page) |
| deadline | present | `end_time` (ISO 8601 with milliseconds and `Z`, all 20); `entries_close_at` (same format, null in 18 of 20): the registration deadline; `start_time` |
| prize | present, text | `reward` (`$N NNN USD` 14, `€N NNN EUR` 3, `R25 000 ZAR` 1, `… CHF` 1, `… Points` 1 of 20: thousands separated by a space, the currency code last); `reward_type` (`prize` 19, `points` 1) |
| eligibility: invite-only | present | `secret_code_required` (true in 1 of 20), `is_access_restricted` (true in 2 of 20) |
| eligibility: region / age / student | absent | not in the list |
| online/offline | absent | online by nature (inferred) |
| open/ended | present | `open` (bool); `meta`: `total_count` 527, `open_count` 10, `closed_count` 517 |
| hackathon | present | `kind` (`competition` 19, `hackathon` 1) |
| pagination | present | `page`, `per_page`; the open list fits one request (10) |
| robots.txt | absent | 404 |
| terms | no prohibiting clause found | `/terms` served 33.7 KB, no `scrap|crawl|robot|spider|automated` match (may be an app shell) |

### DrivenData

Command: `curl -sL https://www.drivendata.org/competitions/` (304 KB HTML, no embedded JSON).

| Field | Mark | Notes |
|---|---|---|
| id | present | `href="/competitions/<N>/<slug>/"` (53 distinct on the page, open and completed together) |
| title | present | card heading |
| organiser | unknown | a logo image on the card, no text |
| URL | present | the href |
| deadline | absent from the list | one date in the whole page; the detail page is not measured yet (step 6b measures it first) |
| prize | present, text | `$N,NNN` (53 amounts on the page) |
| eligibility | unknown | detail page |
| open/ended | unknown | the cards carry `data-category_*` attributes only; the words `Open` 4 and `Completed` 1 appear, their link to a card is not measured |
| pagination | none seen | one page holds all 53 |
| robots.txt | allows `*` | disallows `/accounts/`, `/competitions/search/`, leaderboard partials |
| terms | unknown | `/terms/` returns 404 |

Re-measured 2026-11-22 for step 6b, plain tier, without following redirects (`curl -s`, no `-L`; the list page and the detail pages answer 200 directly). The list holds 75 cards (it grew from 53): each card is a `div.panel-container` with `data-status_active` / `data-status_completed`, `data-reward_prize` / `data-reward_practice` and `data-deadline` (`-1YYYYMMDD` on an active card, `-11YYYYMMDD` on a completed one); the title link is in `h3.panel-competition-title`; the host is the logo's `alt="Hosted by …"`; the prize is `.prize strong` (`$`, `€` or `£` with thousands commas). Active: 9 cards, 3 with prizes (one a `/benchmarks/` link, one hosted on another site), 6 practice. The competition's own page states `Competition End Date Dec. 3, 2026, 10 p.m. UTC` (Django's date format, in UTC), so the deadline is readable at plain tier; the 停止條件 did not trigger.

### CrunchDAO

Command: `curl -sL https://api.hub.crunchdao.com/v2/competitions` (JSON: `content`, `pageNumber`, `pageSize` 20, `totalElements` 25, `totalPages` 2).

| Field | Mark | Notes |
|---|---|---|
| id | present | `id` (integer), `name` (slug) |
| title | present | `displayName`, `fullName`, `shortDescription` |
| organiser | present | `hostedByName` |
| URL | present | `url` (`hub.crunchdao.com` on 15, another `*.crunchdao.com` host on 3, null on 1 of 20) |
| deadline | present, no zone | `end` (`YYYY-MM-DDTHH:MM:SS` without an offset on 14, with milliseconds on 1, null on 5 of 20); `continuous` true on 9 of 20 |
| prize | present | `prizePoolUsd` (number; 0 on 2 of 20), `prizePoolText`, `prizePoolShortText` (some are per month) |
| eligibility | absent | not in the list |
| open/ended | present | `status` (`CLOSED` 15, `OPEN` 2, `LATE_SUBMISSIONS` 1, `SCORING` 1, `PENDING` 1); `visibility` (`PUBLIC` 17, `HIDDEN` 3) |
| pagination | present | 2 pages of 20 |
| robots.txt | allows `/` | disallows login, account, dashboard and admin paths (`hub.crunchdao.com`) |
| terms | unknown | `www.crunchdao.com/terms` returns 404 |


Re-measured 2026-11-22 for step 6b without following redirects (`curl -s`): both pages answer 200 directly, 25 competitions, 2 `OPEN` and `PUBLIC` (both `continuous`, `end` null). The list's `url` is the hub's front page (`https://hub.crunchdao.com/`) on 17 of 20, not the competition; `https://hub.crunchdao.com/competitions/<name>` answers 200 directly, so the connector derives the URL from `name`. No API documentation stating the zone of `end` was found, so `end` stays `no_timezone`.

## Re-measured 2026-11-22 for step 6c

On the VM (Will authorized the temporary containers): the `browser` service as in step 1, and the official Scrapling image (`pyd4vinci/scrapling`, arm64) running `StealthyFetcher.fetch(url, headless=True, network_idle=True, wait_selector=…)`. Status, markers and counts only; the temp directory, containers and the Scrapling image were removed afterwards.

- 獎金獵人: plain request answers 404 (development machine, the project's User-Agent). Browser tier: list 200, 24 distinct `/tw/competitions/<id>` cards (`bh-contest-card`; `bh-title` link; `bh-item-total` with `bh-amount` and `bh-currency` `TWD`; `bh-timeline-block` with `is-processing` and `N 天`), no embedded data, no API host, no pagination marker. Detail 200: `徵件期間 2026-10-22 02:00 至 2026-11-30 15:59` while the browser container's zone is UTC (`date +%Z`) and the page text says `2026 年 11 月 30 日 23:59`; JSON-LD `Event` with `subEvents[].endDate` `2026-11-30T15:59:00` (no offset) and `offers[].price`/`priceCurrency` `TWD`; the top-level `endDate` equals the render time (unusable).
- 獎金獵人, re-measured 2026-12-23 after its 2026-12-18 release (`last-modified` of its bundle; daily runs failed 422 from 2026-12-19): plain with the project's User-Agent still answers 404 (VM). Browser tier on the VM: a detail page no longer shows `徵件期間` (422 with that `waitFor`); without `waitFor` 200 in 3.1 to 3.6 s, its JSON-LD `WebPage.about[]` holds one `Event` per period (`<title> · 收件期間[ · <category>]`, `投票期間`, `得獎公布時間`) with `startDate`/`endDate` in UTC (`Z`) and `organizer.name`. On 21 stored contests the latest `收件期間` end equals the stored deadline to the minute. The list page is unchanged (24 cards, 23 open).
- Kaggle, browser tier: `/competitions` without `waitFor` gave a `Checking your browser - reCAPTCHA` page (52 `captcha` markers, no links); `?listOption=active` gave the shell without the list; with `waitFor: 'a[href*="/competitions/"]'` 33 slugs and 17 `N days to go`. Earlier the same day, `waitFor: 'a[href^="/competitions/"]'` answered 422 `LayoutMissing`. Official API `/api/v1/competitions/list`: 401 `Unauthenticated` without a token.
- Kaggle, Scrapling: the list 5 of 5 reads 200, about 5 s each, no reCAPTCHA, 33 slugs, 17 `to go`, no absolute date; 3 detail pages 3 of 3, each with `Start <Mon D, YYYY>` / `Close <Mon D, YYYY>`, a `Timeline` (`Entry Deadline`, `Team Merger Deadline`, `Final Submission Deadline` as `Month D, YYYY`) and a note that deadlines are at 11:59 PM UTC (`UTC` 1 to 2 times a page). The three read were closed competitions (the slugs were taken alphabetically), so the open state on a detail page is not measured yet (6c-3 measures it first).

## Added 2026-11-22: candidates never given a disposition, and new candidates (D14)

Why: the 2026-11-20 measurement found 8 sources readable that no step, 不做 or 延後 line ever named, and it counted MLContests' all-time entries per platform, not the open ones. This pass gives every candidate a row. Measured 2026-11-22 from the development machine: one plain request per list page with the project's own User-Agent, plus `robots.txt`; only status, structure markers and counts were printed, and the pages were deleted. "Listings in the HTML" means links or embedded data were found in the response; no field was parsed, so every row still needs a field measurement before a connector.

| Candidate | Kind | Plain request | What the response holds | robots.txt for `*` | Terms |
|---|---|---|---|---|---|
| Unstop | hackathons, competitions (India-centred) | 200, public JSON (`/api/public/opportunity/search-result?opportunity=hackathons`) | 7,031 total, 15 a page; `id`, `title`, `end_date` (ISO with offset), `prizes`, `region`, `regnRequirements`, `status`, `organisation`, `public_url` | disallows `/api/*` but allows `/api/public/*`, the longer rule, which wins (RFC 9309; corrected 2026-11-23, the first reading missed the `Allow`) | read 2026-12-13 (step 6f) |

Re-measured 2026-12-13 for step 6f (plain tier, development machine; `robots.txt` still has `Allow: /api/public/*`): `opportunity=hackathons&oppstatus=open&per_page=100` gave `total` 205 but 200 entries over `last_page` 3 (page 1 held 97 of 100), all distinct ids, every one `type: hackathons`, `subtype: online_coding_challenge`, `status: LIVE`, `regn_open: 1`, `visibility: public`; `end_date` with offset `+05:30` on all 200; `region` online 93, offline and hybrid the rest; cash prizes on 110 (INR, USD; one with both); `isPaid` (a registration fee) 34; `regnRequirements` gives `end_regn_dt`, team size and a free-text `eligibility`, and `filters` of type `eligible` name the audiences (Undergraduate, Engineering Students, All, …). `opportunity=competitions` (779 stated, 768 read) includes those 200 hackathons plus general competitions 335, quizzes 111, case competitions 64 and innovation challenges 56, mostly for students; Will 2026-12-13: hackathons only.
| AIcrowd | ML competitions | 200 | 18 distinct challenge links; `Prize` 27, `Completed` 19; no date in the list | allows `*` with `Crawl-delay: 10` (blocks LLM bots) | **forbid** (`spider, scrape` in Restrictions; kept by D17, Will 2026-12-17) |
| Hugging Face competitions | ML competitions | 200 | 9 distinct links; `Ongoing` 3, `Finished` 3, `Prize` 6 | allows `/` | no prohibiting match found (`scrap\|crawl\|robot\|spider\|automat`) |
| CodaLab | ML competitions (research) | 200, 1.5 MB | 1,255 competition links, open and past together | 404 | not read |
| Codabench | ML competitions (research) | 200, a JavaScript shell (7 KB) | nothing at plain tier; the guessed API path answers the same shell | 404 | not read |
| MLH | student hackathons | 200 | events in the HTML (`startDate` 24, `In-Person` 48); link pattern not identified | disallows account, auth and admin paths | not read |
| ETHGlobal | Web3 hackathons | 200, 1.9 MB | 94 distinct event links, past and future together | 404 | not read |
| HackQuest | Web3 hackathons | 200 | 4 hackathon links | disallows `/api/` and account paths | not read |
| Taikai | hackathons | 200 | Next.js page whose data is not in the page props (loaded afterwards) | disallows `/auth` | not read |
| Devfolio | hackathons | 200 (HTML + public JSON `api.devfolio.co/api/hackathons`) | `uuid`, `slug`, `name`, `tagline`, `desc`, `ends_at`, `hackathon_setting.reg_ends_at`, `is_online`, `hackathon_setting.is_hybrid`, city/state/country/location, `type`, `status`, `private`, `tokenproof_gating_enabled`, `team_min`/`team_size`, `themes`; no organiser or prizes in list | `devfolio.co` & `api.devfolio.co`: allows `*` (`Disallow:` empty, blocks AI training crawlers only) | `/terms-of-use`: no scraping/crawling restriction found (read 2026-12-17, step 6e) |
| dev.events | developer events (conferences more than contests) | 200, RSS | 100 items | allows `/` | not read |
| lablab.ai | AI hackathons | redirects to `starfieldlabs.ai` | no hackathon list found at the redirected page | allows `/` | not read |
| AI CUP (`aicup.tw`) | Taiwan AI competitions | 200 | a site-builder page, 3 competition links, dates 23 | allows `/` | not read |
| T-Brain | Taiwan AI competitions | redirects to another Trend Micro site; `/Competitions` 404 | not found | n/a | n/a |
| Meet.jobs | jobs (Taiwan, international) | home 200 (5 KB); the guessed list paths 404 | not found: the list URL is unknown | 404 | not read |
| 104 外包網 | freelance cases (Taiwan) | the two hostnames tried do not resolve | not found: current URL unknown, or the service closed | n/a | n/a |
| 518 外包網 | freelance cases (Taiwan) | `case.518.com.tw` redirects to `tasker.com.tw` | it is 出任務 (Tasker), already a source | n/a | n/a |

Not measured, named only (from searches and the MLContests platform list): Solafune, ThinkOnward, EvalAI, Grand Challenge, Synapse, Topcoder, HackerEarth, Numerai; bounty platforms Algora, Opire, MergeFund; security bounties Immunefi, HackerOne.


## Re-measured 2026-11-22 for step 6a: MLContests, Zindi

Same commands as above, development machine, plain tier, the project's User-Agent; counts and shapes only, pages deleted afterwards.

- MLContests: 413 entries, one `data-competitions` attribute; 15 with `deadline` on or after 2026-11-22. 8 URLs appear twice, all on past entries. The query differs between entries (`?ref=mlcontests` 300, `?utm_source=…` 41, `?ref=mlc` 17, none 25), so the connector drops `ref` and `utm_*` before using the URL as the id. One deadline is not a single day (`11 May 2026 Apr 2026`, a past entry): it is set aside on every read and counted in `rejected`.
- Zindi: `?active=true` returns the first 10 (all open), but with `per_page` it returns closed ones too, and `active=true&page=1` returns 10 closed: the parameter does not filter, the list is ordered open first. `meta.open_count` 10, `total_count` 527. The connector pages with `per_page=50` until the first closed competition and checks the open count. `reward` over 100 competitions: `$N NNN USD`, `€N NNN EUR`, `N NNN CHF`, `RN NNN ZAR`, points, and free text (`To be awarded`, `$N NNN USD + AWS credits`, `N,NNN,NNN XOF to be shared`). Every id matches `[A-Za-z0-9-]+` (some have capitals). `https://zindi.africa/competitions/<id>` answers 301 to `https://zindi.world/competitions/<id>`, which answers 200: the connector links to `zindi.world`. The API host moved too: `api.zindi.africa` answers 308 to `api.zindi.world` (hidden by `curl -L` above; found by the first VM run after deploy F, whose fetcher follows no redirect), so the connector asks `api.zindi.world`.

## Re-measured 2026-12-17 for step 6d: AIcrowd, Hugging Face competitions

Measured 2026-12-17 from the development machine, plain tier, without following redirects (`User-Agent: side-income/0.1 personal-job-discovery`). Field names, counts and structure markers only; no pages kept.

- AIcrowd (`https://www.aicrowd.com/challenges?status=running&page=1`, `robots.txt`, `/terms`):
  - `robots.txt`: allows `*` with `Crawl-delay: 10` (blocks GPTBot/ClaudeBot/CCBot/etc. only).
  - `/terms`: Restrictions clause forbids automated access ("deep-link, reverse engineer, disassemble or monitor (e.g. spider, scrape)"). Kept by Will's decision D17 (2026-12-17, same precedent as Devpost D9).
  - List vs detail: `challenges?status=running` returns 200 directly with 6 `.card-challenge` cards on page 1 and 0 cards on page 2 (`?status=running&page=2` returns 200 with the layout shell `form.filter-dropdown-form[action="/challenges"] #status_running` and `[data-controller="load-more"]`). All required fields sit on the list card (no detail fetch needed): slug in `a[href^="/challenges/"]`, title in `a[href^="/challenges/"]:not(.card-img-overlay)`, short description in `p.card-text`, organisers in `a[href^="/organizers/"] span[title]`, prizes in `.prize-item` / `.prize-item-cash`, tags in `.badge.badge-outline`, status in `.badge.badge-primary` (5 open) or `.badge.badge-success` (`: Completed`, 1 card), and the active round's UTC deadline in `.badge-primary[title]` (`YYYY-MM-DD HH:MM:SS UTC` on all 5 open cards: 4 long-running benchmark/post-challenge rounds ending 2030–2100 and 1 `#classroom` test ending 2027-06-17). Region, online/offline, invite-only and hackathon flags are absent (stay null).
  - `status=completed&page=1` returns 18 cards with prizes (`USD 17,000 Prize Money`, `10,000 AUD Prize Money`, `$150,000+ Prize Money`, `1 x € 1500, 1 x € 500 Prize Money`, etc.).
  - MLContests (measured same day) lists 9 all-time AIcrowd competitions (latest deadline `19 Sep 2026`).
- Hugging Face competitions (`https://huggingface.co/competitions`, `https://huggingface.co/api/spaces/competitions/README`, `https://huggingface.co/api/spaces?filter=competition&sort=lastModified&direction=-1&limit=100`):
  - `huggingface.co/competitions` renders `spaces/competitions/README`, whose `lastModified` is `2024-11-25T10:19:35.000Z`; the 17 rows under "Ongoing Competitions" all have deadlines between `2024-04-10` and `2025-02-01` (0 actually open).
  - `api/spaces?filter=competition` returns 98 Spaces (24 modified in 2026). Sampling the top 5 (`nureasoning/nureasoning-challenge-2026`, `TruckScenes/MANTruckScenesDetectionChallenge`, `DeepFunding/PredictiveFundingChallengeforOpenSourceDependencies`, `FINAL-Bench/ViKernel-RedTeam`, `SZU-SIC/10thLiDARConference`) at `https://<subdomain>.hf.space` and `/openapi.json`: the `huggingface/competitions` template endpoints (`/competition_info`, `/dataset_info`, `/rules`, `/submission_info`) return free-form Markdown prose only (`{"response": "..."}`) with no structured deadline, open/ended status, or prize fields; custom Spaces have no uniform schema.
  - Hit step 6d stop condition (no machine-readable deadline or open state at plain tier, and absent in the markup itself so higher tiers would not help). MLContests lists 13 all-time Hugging Face competitions (latest deadline `25 May 2026`). Deferred by Will's decision D17 (2026-12-17).

## Re-measured 2026-12-17 for step 6e: Devfolio

Measured 2026-12-17 from the development machine, plain tier, without following redirects (`User-Agent: side-income/0.1 personal-job-discovery`). Field names, counts and structure markers only; no pages kept.

- `robots.txt` (`https://devfolio.co/robots.txt`, `https://api.devfolio.co/robots.txt`): both return 200, disallowing listed AI training crawlers (`ClaudeBot`, `GPTBot`, `CCBot`, etc.) and allowing `*` (`Disallow:` empty; comment notes personal AI assistants are not affected; no `Crawl-delay`).
- `https://devfolio.co/terms-of-use`: 200 (~19 KB text); "User Obligations and Prohibited Use" prohibits illegal content, impersonation, and security disruption/DDoS/malware only; no scraping, crawling, or automated-reading prohibition found.
- Public GET JSON API (`https://api.devfolio.co/api/hackathons?filter=<filter>&page=<page>&limit=50`) returns `{ result, count, pages }`:
  - `filter=application_open`: `count=25, pages=1, len(result)=25` (`ends_at` `2026-12-27T01:00:00.000Z`..`2027-03-30T18:29:00.000Z`, `reg_ends_at` `2026-12-19T17:00:00.000Z`..`2027-03-27T18:29:00.000Z`).
  - `filter=upcoming`: `count=6, pages=1, len(result)=6` (`ends_at` `2027-02-14T11:30:00.000Z`..`2027-05-14T18:29:00.000Z`, `reg_ends_at` `2027-01-15T18:29:00.000Z`..`2027-04-21T18:29:00.000Z`), disjoint from `application_open` (`overlap=0`).
  - `filter=live`: `count=6, pages=1, len(result)=6`; 5 of 6 already have `reg_ends_at` in the past (`2026-11-30`..`2026-12-14`), and the 1 still accepting applications (`skyvex`) is already in `application_open`. Connector reads `application_open` and `upcoming`.
  - Pagination behavior: `application_open&limit=10` returned `count=25, pages=3` with 10/10/5/0 items on pages 1–4, while `past&limit=50` returned 40 items (`count=1774, pages=36`), showing the server can filter items after page slicing. Reads must stop at `page >= pages` or `pages === 0`, never on a short page or `seen === count`.
- Fields across all 31 `application_open` + `upcoming` items:
  - Identity & URL: `uuid` (32-char lowercase hex on 31/31), `slug` (matches `hackathon_setting.subdomain` on 31/31, `[a-z0-9-]+`; `https://<slug>.devfolio.co/` returns 200), `name` (title), `tagline` (non-null 26/31, 0–65 chars), `desc` (Markdown, 244–9,974 chars).
  - Deadlines: `ends_at` and `hackathon_setting.reg_ends_at` are RFC 3339 UTC instants (`...Z`) on 31/31.
  - Flags & location: `is_online` (`true` 2, `false` 29), `hackathon_setting.is_hybrid` (`false` 31), `city` (23/31), `state`/`country`/`location` (25/31), `type` (`"HACKATHON"` 31/31), `status` (`"publish"` 31/31), `private` (`false` 31/31), `hackathon_setting.tokenproof_gating_enabled` (`false` 31/31), `hackathon_setting.review` (`true` 5, `false` 26), `hackathon_setting.paid` (`true` 2, `false` 29), `is_university_hackathon` (`false` 31/31), `team_min`/`team_size`, `themes`, `timezone`, `starts_at`.
  - Organiser absent (`hosted_by`, `hackathon_brand`, `edition_name` null on 31/31).
  - Prizes absent from list API; `/api/hackathons/<slug>/prizes` omits sponsor tracks (e.g., `hack-nexus` SSR `aggregatePrizeValue` USD 52,242 vs `/prizes` USD 3,691), mixes SaaS creator-plan perks into USD (`$22 × 100`), and converts INR to fractional USD (`1291.0000`, `774.9900`, `516.6600`). Connector leaves prize unknown (`null`) rather than issuing 31+ extra requests for incomplete/mixed numbers.

## Measured 2026-12-23 for step 6g

Plain GETs from the development machine with the project's User-Agent, no login; page contents not kept.

| Source | Reads | Open contests and deadline | robots.txt |
|---|---|---|---|
| Codabench | public JSON: list `/api/competitions/public/?page=N&page_size=100` (1,689, newest first; `reward`, `competition_type`), detail `/api/competitions/<id>/` | the list has no end; the detail has `phases[]` with `start`, `end` (UTC), `status`, `is_final_phase`, so one request per competition. The newest 100 were created 2026-11-16 to 12-21, 4 of them with a `reward`; 216 of 1,689 have one. A detail took 3.6 s on average (25 reads), the 17 list pages 31 s at 3 at a time | 404 |
| Taikai | `/hackathons` `__NEXT_DATA__`: 20 newest of 279, `isClosed`, `prize`, currency, organiser, `steps[]` | 1 open of 20; its steps carry `startDate`, but only `Registration` has a name, so which step is the submission deadline is not readable from the list; the detail page names every step, in the organiser's own words, still without an end or a deadline field (one page read). `?page=` changes nothing | disallows `/auth` |
| MLH | `/seasons/2027/events`: schema.org Event microdata and page JSON (`startsAt`, `endsAt`, `formatType`) | 24 events, all in the future; no registration or submission deadline and no prize field | disallows account, auth, admin and some API paths, not `/seasons` |
| CodaLab | `/competitions/`: 1,255 tiles with a date range | 876 ended, 323 `No end date`, 56 in the future, the 12 looked at ending 2027 to 9999 (placeholders) | 404 |
| AI CUP | the site-builder home page: prose posts | no structured deadline or open state on the home page; the 2026 competition page is not measured | allows `/` |
