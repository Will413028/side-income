---
title: Keep every opportunity type in one listings table with a discriminator, per-type constraints and one evaluator per type
project: side-income
date: 2026-11-20
review-date: 2027-06-24
last-reviewed: 2026-12-24
status: active
tags: [side-income, decision, architecture, data-model]
---

# Keep every opportunity type in one listings table with a discriminator, per-type constraints and one evaluator per type

## Context

`listings` held jobs only. The owner wanted contests, hackathons and bounties found the same way: read daily, listed, saved or skipped. A contest shares identity, title, link, deadline, amount, feedback, versions, retention and run records with a job; it has no category, weekly hours or category score, and adds a prize text, a registration deadline and three flags.

**Constraints:**

- `external` The table is live with production data and there are no backups, and a deploy rolls back to the previous image without rolling back the schema: every migration must let the previous image run.
- `external` One developer and one user: each parallel pipeline is maintained by the same person.
- `inherited` A listing is `(source, external_id)` and its stored `raw` stays parseable by the current contract; still holds because re-evaluation reads `raw`.
- `inherited` Unknown stays null, never guessed; still the owner's rule.

## Options Considered

- **A. One table with an `opportunity_type` discriminator, CHECK constraints per type, one evaluator per type** (baseline: Single Table Inheritance, https://martinfowler.com/eaaCatalog/singleTableInheritance.html). Intake, feedback, versions, retention and runs are shared. Columns of one type are null on the others.
- **B. A core table plus one detail table per type** (Class Table Inheritance, https://martinfowler.com/eaaCatalog/classTableInheritance.html). No null columns, and NOT NULL works per type; every read and write joins, and `listing_versions` needs the same split.
- **C. A separate table per type.** Simplest rows; duplicates intake, feedback, versions, retention and the list query.

## Decision

A (owner, 2026-11-20). `ADMITTED_OPPORTUNITY_TYPES`, `*_job_facts` and `*_contest_columns` in `web/src/db/pg/schema.ts` hold the rules in the database; `web/src/modules/evaluation/registry.ts` is the only way to a type's facts, version, ranking and order. A hackathon is a flag on a contest, and a bounty is a contest with `extra.kind = 'bounty'`, not types of their own. The type rules were added in two deploys, columns nullable first, so each step could roll back.

## Rationale

Six contest columns do not pay for a join on every read and a second versions table. The cost of A is that the table alone does not say which columns belong to which type; the CHECK constraints carry that, so a wrong row is refused rather than found later. They cover the three evaluated job facts and every contest column; the other job-only columns (kind, hours, eligibility flags) are kept null on a contest by `contentColumns` alone. B becomes right when types differ by many columns, and moving from A to B is a data migration inside one database. C would double the code that has had the most defects (intake and versions).

## Expected Outcome

- Jobs behave as before and contests use the same intake, feedback and retention.
- No contest row carries a job fact (production 2026-12-24: 935 contests from 13 sources, 0 with one; 44,018 jobs).

## Revocation Triggers

- More than 5 types, or more than about 10 columns that belong to one type: move to B.
- Bounties need their own filter or ranking, or a bounty source gives a field no contest column holds: make them a type.

## Related

- Plan: `docs/plans/2026-11-20-opportunity-types.md` (D1, D5, D8, D10; steps 2, 3, 5).
