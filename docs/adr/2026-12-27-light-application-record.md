# Keep one light application record per job

- Status: accepted (Will, 2026-12-27)
- Relaxes: the 2026-09-28 decision that took proposals and CRM features out of the main flow

## Context

The site finds jobs, and applying happens on the original platform. Once a job was saved there was no place
to note that an application was sent, so an unanswered one was easy to forget.

## Options

- **A. Nothing here; track elsewhere.** No new table, but the record is apart from the job it is about.
- **B. One row per job: status, day applied, one note.** Answers "did I apply, and is it time to ask?".
- **C. Restore the earlier CRM** (contacts, proposals, weekly numbers, reminders). It was unused, and removed.

## Decision

B. `listing_applications` holds a status (applied, interviewing, closed), a day and a note of at most 500
characters. The page marks one that is over 7 days without an answer. Nothing applies, writes to anyone or
sends a reminder.

## Consequences

- A job with a record is never deleted by retention.
- There is no history: a change replaces the row.

## Reopen when

- Several rounds or contacts per job no longer fit in the note.
