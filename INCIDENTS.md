# Incident report: Lead Desk

All six reported problems were reproduced with regression tests in `test/incidents.test.js` before changing the application code. Each test was confirmed to fail on the original `5f0bd3d` commit and pass after the corresponding fix. Migrations `001`–`003` were already applied in production, so all schema changes are additive migrations (`004`, `005`); none of the existing migration files were edited.

## 1. Late-night leads missing from the next morning's summary

**How I found it.** I read `server/lib/digest.js` alongside the production notes in `README.md`. The scheduler runs at 9:00 AM IST and `digestWindow()` picks "yesterday" in IST, then builds the start boundary with `new Date(`${ymd}T00:00:00`)` — no timezone offset — while the end boundary has an explicit `+05:30`.

**Cause.** AWS Lambda uses `TZ=UTC` regardless of the region it runs in; the region (`ap-south-1`) does not set the process timezone. So on production the unqualified `start` was parsed as **UTC midnight** (05:30 IST), while `end` was IST midnight (`23:59:59.999+05:30`, i.e. `18:29:59.999Z`). The digest window was therefore only 05:30–23:59:59.999 IST, silently excluding every lead received between 00:00 and 05:30 IST — the leads that came in late at night / in the early hours. On a machine configured for IST the mistake is invisible, because the unqualified local midnight happens to be IST midnight.

**Fix.** `server/lib/digest.js` now derives IST dates via `istDate()` and builds day bounds via `istDayBounds()` with explicit `+05:30` on the start and an exclusive upper bound 24 hours later. The query uses `created_at >= start AND created_at < end`, avoiding any gap between `.999` and the next millisecond. Both boundaries are now independent of the host timezone.

**Test.** `digest includes leads from the first half of the IST day on a UTC server` sets `process.env.TZ = 'UTC'`, injects a 9:00 AM IST clock, inserts leads at 01:30 IST ("After Midnight"), 23:30 IST ("Before Midnight") and 00:30 IST the next day ("Today"), and asserts the summary contains exactly the first two. Before the fix: `1 !== 2`. After: passes.

## 2. "Leads today" counter drops back to zero on the live site

**How I found it.** `server/app.js` kept `leadsToday` and `counterDay` as module/local variables inside `createApp()`, incremented on every `POST /api/leads` and returned by `GET /api/stats`.

**Cause.** `README.md` states that Lambda runs several copies of the API concurrently, routes each request to any copy, and freezes/shuts down idle copies. Each copy had its own in-memory counter starting at zero, so each cold start or request routed to a different copy could show a stale or zero count. On a developer's laptop there is a single long-running process, so the counter appears to work.

**Fix.** Removed the in-memory counter entirely. `GET /api/stats` now counts rows in SQLite for today's IST day using `istDate()` / `istDayBounds()` from `server/lib/digest.js`. `POST /api/leads` also writes `created_at` from the injected `clock()` so the single clock controls both writes and day boundaries. The value is now shared by all Lambda instances, survives freezes/restarts, and rolls over at IST midnight.

**Test.** `leads today counter is consistent across API instances and resets at IST midnight` creates two `createApp` instances on one DB (two Lambda copies), creates a lead through the first and reads `/api/stats` through the second (expects `1`), then advances the clock past IST midnight (expects `0`). Before the fix: `{ leadsToday: 0 } !== { leadsToday: 1 }`. After: passes.

## 3. Leads list takes several seconds to load

**How I found it.** In `GET /api/leads`, the handler loaded all leads and then ran two extra queries per lead: one for the owner's name and one for the note count.

**Cause.** A classic N+1 query problem amplified by the hosted SQLite service's ~10 ms per-query network latency: 400 leads meant `1 + 2×400 = 801` round trips (roughly 8 seconds), growing linearly with the number of leads.

**Fix.** Replaced the loop with a single SQL query that `LEFT JOIN`s `users` for `owner_name` and computes `notes_count` with a correlated `COUNT(*)` subquery. Added `idx_notes_lead_id` in migration `004_notes_content_and_index.sql` so the count lookup is indexed. The number of network round trips for the list is now constant (one), regardless of lead count.

**Test.** `GET /api/leads uses a constant number of database queries` seeds 60 leads with owners and notes, wraps `db.prepare` to count queries, and asserts at most 2 queries plus correct `owner_name` and `notes_count`. Before the fix: 122 queries. After: 1 query.

## 4. Sales manager can see Accounts team leads

**How I found it.** `server/lib/access.js` documented that managers should see every lead in their team, but `leadScope()` returned `{ where: '1 = 1', params: [] }` for `admin || manager`. Additionally, `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope()` at all.

**Cause.** A missing role split in `leadScope()` gave every manager unrestricted read access to all teams' leads. The unscoped detail and notes endpoints also allowed direct access by lead ID, bypassing even the list scoping (and allowing writes to other teams' leads).

**Fix.** `leadScope()` now returns all rows only for `admin`, `leads.team = ?` for `manager`, and the existing team + ownership rule for `member`. Applied `leadScope()` to `GET /api/leads/:id` and `POST /api/leads/:id/notes` as well, returning 404 for out-of-scope leads so their existence is not leaked.

**Test.** `sales manager only sees sales leads` asserts a sales manager's `/api/leads` returns only the sales lead, an accounts manager's returns only the accounts lead, and `GET /api/leads/<accounts_lead_id>` as the sales manager returns 404. Before the fix: `[1, 2]` instead of `[1]` (and 200 on the detail request). After: passes.

## 5. Notes empty after the latest migration

**How I found it.** Migration `003_notes_content.sql` added `content TEXT` and ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, while `GET /api/leads/:id` selects `notes.content AS text`.

**Cause.** The `WHERE` predicate is inverted: immediately after `ADD COLUMN content TEXT`, `content` is `NULL` for every existing row, so `WHERE content IS NOT NULL` matches zero rows and no note is ever backfilled. Because `003` was already applied in production, editing it would not fix production databases (and the README forbids editing applied migrations). Seed data also inserted notes with `body` only, leaving `content` NULL.

**Fix.** Added migration `004_notes_content_and_index.sql` with `UPDATE notes SET content = body WHERE content IS NULL;` to backfill production rows, plus the `idx_notes_lead_id` index. Updated `server/seed.js` to populate `content` alongside `body` for new local databases. New notes written by `POST /api/leads/:id/notes` already set both columns.

**Test.** `new migration backfills notes.content from body for existing notes` applies only `001`–`003` into a temp migration directory, inserts a legacy note with `body` and NULL `content`, then runs the normal `migrate(db)` and asserts via `GET /api/leads/:id` that `notes[0].text` is the original body text. Before the fix: `null !== 'Follow-up from last week'`. After: passes.

## 6. Duplicate thank-you emails and duplicate leads

**How I found it.** `web/src/EnquiryForm.jsx` generates one `submission_id` per form instance and sends it with every tap of Send, but `POST /api/leads` stored `submission_id` without enforcing uniqueness and called `mailer.send()` *before* inserting the lead (with a simulated network delay).

**Cause.** There was no idempotency on the client-supplied `submission_id`, and sending the email before the insert widened the race window for mobile double-taps. Two requests with the same `submission_id` therefore inserted two rows and queued two thank-you messages; retries across frozen/restarted Lambda copies would do the same.

**Fix.** Added migration `005_leads_submission_id_unique.sql` creating a partial unique index on `leads(submission_id)` where `submission_id IS NOT NULL` (so existing NULL values remain allowed). `POST /api/leads` now validates `submission_id`, performs the insert *first*, and catches the `UNIQUE constraint failed: leads.submission_id` error to return the existing lead id with HTTP 200 without sending another email. The thank-you email is only sent when the insert actually created a new lead. Uniqueness is enforced by the database, so concurrent double-taps are safe even across Lambda instances.

**Test.** `repeated enquiry submissions with the same submission_id are idempotent` fires two simultaneous POSTs and one sequential retry with the same `submission_id`, asserting all return the same id, exactly 1 lead row and exactly 1 `outbox` row. Before the fix: 2 leads and duplicate emails. After: passes.

## Extra changes

- `package.json`: changed `"test": "node --test test/"` to `"test": "node --test"`. On Windows, `node --test test/` tries to load `test` as a JS module and fails; bare `node --test` discovers all `test/*.test.js` files on both Windows and POSIX, so `npm test` from the README works cross-platform.
- Migrations `004` and `005` are additive; `001`–`003` are untouched, per the README's database-change rules.

## Verification

- `npm test` — 11 tests, all passing (4 original + 6 new regression tests, plus the empty `test/helpers.js` entry).
- `npm run build` — Vite production build succeeds.
- `DB_PATH=... npm run seed` — creates the DB with all 5 migrations and zero notes with NULL `content`.
