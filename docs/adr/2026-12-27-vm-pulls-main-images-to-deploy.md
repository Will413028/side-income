---
title: The VM pulls and deploys main's published images instead of CI reaching into the VM
project: side-income
date: 2026-12-27
review-date: 2027-06-27
last-reviewed: 2026-12-27
status: active
tags: [side-income, decision, deploy, ci]
---

# The VM pulls and deploys main's published images instead of CI reaching into the VM

## Context

Every deploy was a person or agent running `deploy.sh` over SSH, which built three images on the VM. The owner wants a merge to be enough.

**Constraints:**

- `external` The VM is shared with other systems; the repository is public.
- `self-imposed` Images were built on the VM, and each deploy was authorized separately. Both changed here.

## Options Considered

- **A. CI publishes images to GHCR; a timer on the VM pulls and deploys.** No way into the VM from CI and no credential on either side. Up to 5 minutes later than a push, and a stopped timer is silent unless something else checks it.
- **B. A GitHub Actions job joins the private network and runs the deploy over SSH.** Immediate, with the log in Actions. Gives a public repository's CI a path into the shared host, and a dropped connection can cut a deploy short.
- **C. A self-hosted runner on the VM.** A public repository's code could run on the shared host.

Trigger: `main` or `dev`. `dev` would deploy every merge, with no required check on the branch.

## Decision

A, triggered by `main` (owner, 2026-12-27). Merging `dev`→`main` is the approval to deploy. The images are public.

## Rationale

A keeps the shared host closed. An image named after a commit exists only when that commit's CI passed, so the VM needs no GitHub API call or token to know it may deploy. The images hold only code that is already public.

## Expected Outcome

- A merge into `main` is live within CI's time plus 5 minutes, outside the windows around the daily run.
- A failed deploy goes back to the previous image and sends one message.

Reconsider when a deploy must be immediate, or the repository stops being public (the VM would then need a registry credential). Going back is stopping the timer and running `deploy.sh` by hand.
