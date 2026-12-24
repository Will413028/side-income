---
title: Read Kaggle's public pages with a stealth browser tier instead of its API or a retried plain browser
project: side-income
date: 2026-11-22
review-date: 2027-06-24
last-reviewed: 2026-12-24
status: active
tags: [side-income, decision, sources, access]
---

# Read Kaggle's public pages with a stealth browser tier instead of its API or a retried plain browser

## Context

Sources are read with the lowest tier that works: plain request, browser-like request, browser (`docs/adr/2026-11-15-self-hosted-vm-postgres-tailscale.md`). From the VM, Kaggle's public list answered the browser tier with a `Checking your browser - reCAPTCHA` page on 1 of 3 renders and an error on one more.

**Constraints:**

- `external` Only public pages that need no login; no login, no CAPTCHA solving, no IP rotation (owner's rule, `AGENTS.md`).
- `external` The VM is shared and its memory is limited: a browser runs only during the daily run.
- `external` Kaggle's list page shows relative deadlines only; the absolute ones are on the detail pages.

## Options Considered

- **A. The official Kaggle API with the owner's token** (baseline: a provider's documented API, https://www.kaggle.com/docs/api). Stable and complete, with absolute deadlines; needs an account credential in production and an exception to the no-login rule.
- **B. The existing browser tier with retries.** Nothing new to run; fails on some days and gave relative deadlines only.
- **C. A stealth browser as a fourth tier** (Scrapling). Read the list 5 of 5 times and 3 of 3 detail pages on the VM without meeting the check; one more image and a Python service, and a browser that hides that it is automated.

## Decision

C (owner, 2026-11-22). A source uses it only when its catalog entry has `maxTier: "stealth"`; today that is Kaggle alone. Challenge solving stays off, and a test on the service's single fetch call holds that.

## Rationale

A was the technically safer choice and was declined because it breaks the no-login rule and puts a personal account behind a daily job. B fails the goal on the days it is challenged. C keeps the rule as written (no login, nothing solved, one address) at the price of a second runtime to update and of working against the site's bot detection, which can stop it at any time. It is one tier behind one service, so removing it is deleting the service and disabling one source.

## Expected Outcome

- Kaggle's open competitions with absolute deadlines in the daily run (production 2026-12-24: 31 stored, last seen that day).

## Revocation Triggers

- Kaggle meets the check on several days in a row, or asks for a login: disable the source or revisit A; MLContests still lists part of its competitions.
- The no-login rule changes: A becomes the better option.

## Related

- Plan: `docs/plans/2026-11-20-opportunity-types.md` (D15; steps 6c-2, 6c-3).
