# Who can do what

Identities, permissions and the public API. The short rules are in [`../CLAUDE.md`](../CLAUDE.md).

## Admin

Admin privileges are determined purely by `user.email === process.env.ADMIN_EMAIL` — there is no
role column in the database. The admin has authority over every event, but **does not have every
event listed as theirs**: `/api/events`, `/api/events/counts`, `/api/my-rooms` and the monitor
routes are all scoped through `personalEventIdsForUser()` (owned + shared + scan-link), same as
any other user. Everyone else's rooms live behind the admin-only `GET /api/admin/all-rooms`,
which returns every room grouped by owner plus the full user list. The dashboard reaches those
rooms with `openRoomAsAdmin()` → `GET /api/event/:id/context`.

## Permissions

Access to an event is a list of capabilities, defined once in `CAPABILITIES` in `server.js`
(`checkin`, `undo_checkin`, `manage_tickets`, `email_attendees`, `manage_event`,
`manage_waitlist`, `manage_discounts`, `manage_payments`, `export_data`, `manage_access`,
`delete_event`). Always authorize with `userHasEventCapability(userId, eventId, cap)` — never
re-derive owner/admin checks inline. `sheetAccess.capabilities` holds the JSON array; rows
predating it have `NULL` there and fall back to the old `permission` role via
`capabilitiesForAccessRow()` (`'full'` → everything, `'view'` → `['checkin']`), so old grants
keep working untouched. `manage_access` may only be **granted** by a real owner (or the admin) —
`userOwnsEvent()` — so a collaborator who holds it cannot mint more people like themselves, and
nobody may edit their own grant.

## Scan-link sessions (no-login door staff)

resolving a scan link via `GET /api/scanner-links/:token` puts
`req.session.scanLink = {token, eventId}` on the session — a scoped identity with no user
account, granting `SCAN_LINK_CAPABILITIES` (`checkin`, `undo_checkin`) on that one event.
Authorize these routes with `requestHasCapability(req, eventId, cap)` /
`requestEventCapabilities(req, eventId)` and gate them with `requireAuthOrScanLink`, **not**
`userHasEventCapability` (which only knows about `req.session.userId`). `sessionScanLink()`
re-validates the link on every use, so revoking it or deleting the event takes effect
immediately. `/api/auth/me` returns `{user: null, scanLink: {...}}` for these callers, which is
how scanner.html resumes link mode with no token in the URL and how checkin.html knows not to
bounce. `POST /api/scan-link/exit` drops the grant.

## Scanning is authorized per event, not per account

`scannerAuthorized()` used to treat *any* signed-in session as proof for *every* event, so a
stranger with an account could check in (or check out) someone else's attendee. A session now
only counts when it carries `checkin` on that specific event; scan-link tokens and display
tokens still work as before, scoped to their own event.

## My Tickets (attendee sign-in)

`/my-tickets.html` lets an attendee type their email, get a one-time link
(`POST /api/my-tickets/request-link`, 30 min, single-use, only `sha256` stored in
`attendeeLoginTokens`), and see every ticket issued to that address across all events: QR codes,
Apple Wallet, print (`GET /api/my-tickets/print`, the same ticket page the dashboard's Print and
Print Selected use: `renderPrintableTicketsPage()` in server.js, which only prints what the
event's ticket email template shows), and "Email again"
(`POST /api/my-tickets/:registrationId/resend`, sent only to the signed-in address). Redeeming
it (`POST /api/my-tickets/verify`, posted by the page so mail scanners pre-fetching the link
can't burn it) puts `req.session.attendeeEmail` on the session: a third identity next to
`userId` and `scanLink`, gated by `requireAttendee`, good for 14 days. It is **not** an
organiser session: nothing else reads `attendeeEmail`, so it unlocks no organiser route. The
request endpoint answers the same whether or not the address holds tickets and only mails when
it does. Every ticket email carries a "See all your tickets" link, appended outside the block
template. Once an event is over (`eventHasEnded()`: its end time, or a day after it starts when
it has none, the same point its Wallet pass expires) its tickets come back with no token, so
they show greyed out under Past events with no QR, Wallet, print or re-send.

## Who can open the dashboard

`/dashboard.html` is served to anyone signed in, including an account with zero rooms — creating
an event only requires `requireAuth` (`POST /api/events`), so a brand-new account needs the
dashboard's empty state and "+ New" button to create its first one, same as the admin can with
none of their own. Don't redirect a roomless account away: that strands new signups. Admin-only
panels inside the dashboard (server logs, admin overview) are hidden on `currentUser.isAdmin`
and enforced by `requireAdmin` server-side, so opening the page up doesn't expose them.
`requireAdmin` is a hoisted `function`, not a `const` — routes registered earlier in the file
reference it.

## Transferring ownership

`POST /api/event/:id/transfer-ownership` (`userOwnsEvent` only). Sets `events.userId`, drops the
new owner's now-redundant share row, and leaves the outgoing owner a full-capability grant so
they aren't locked out of their own event. Deleting an event archives its
`sheetLinks`/`sheetAccess` with it (`snapshotAndClearEvent()` in `db-sqlite.js`), so grants
never outlive the event.

## The sheet integration's key decides the event, not the reverse

`requireSheetApiKey()` looks a link up *by the key presented* and then checks it belongs to that
event. It used to find the first link naming the event and compare keys — and
`POST /api/sheet/generate-link` had no authorization at all while accepting an `eventId`, so
anyone holding a public registration link (event ids are in every one) could mint a working key
for that event and then issue tickets and rewrite it. Binding a link to an event now needs
`manage_event` on it, by session or by an existing key.

## The scanner PIN is not public

`GET /api/event/:id` is read by the registration page with no session, so it strips `scannerPin`
unless the caller actually has access to the event. Callers who need it get it from the
authenticated `/api/events`.

## Public HTTP API (`/api/v1`)

Documented at `public/api.html`, served at `/api.html` — that page is the contract, and
`test/pages.test.js` fails if a `/api/v1` route exists without appearing in it.

- **Keys are per-event.** `apiKeys` rows bind one key to one event; no request names an event,
  the key decides. A leaked key is a leak of exactly one event. Only `sha256(secret)` is stored
  — the key is shown once at creation and is unrecoverable.
- **Scopes are the existing capabilities**, not a parallel system. `effectiveApiScopes()`
  intersects what the key was granted with `userEventCapabilities(key.userId, key.eventId)` **on
  every request**, so a key narrows when its creator's access narrows and dies when they lose
  the event. `POST /api/event/:id/api-keys` also refuses to grant a scope the creator doesn't
  hold, so nobody can mint authority they don't have. `manage_access` can never be given to a
  key.
- Auth is `Authorization: Bearer wts_…` (or `X-API-Key`), via `apiAuth`; routes are declared
  `...apiRoute('scope')`, which bundles auth + a per-key rate limit (300/min, keyed on the key
  id) + the scope check.
- Every write goes through the same helpers as the dashboard (`eventSeatUsage`, `joinWaitlist`),
  so the API cannot oversell or take a held seat, and lands in the same audit log attributed as
  `api-key:<name>`.
- Deleting an event deletes its keys.
