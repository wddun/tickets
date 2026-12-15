# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## House style

- **No emojis in code, UI text, comments, commit messages, or files unless the user explicitly asks or there's no alternative that fits.** Prefer inline SVG icons (the codebase already uses them widely — see scanner.html, checkin.html, dashboard.html) or plain text labels. When editing existing UI that already contains emojis, do not add more — leave the existing ones in place unless asked to clean them up.

## Legal pages and outside services

`public/privacy.html` lists every outside service that sees user data (Oracle Cloud,
Cloudflare, AWS SES, Stripe, Apple push, Google Sheets, OpenStreetMap Nominatim) and every
place IP addresses are kept (server logs, `auditLog`, the scanner monitor);
`public/terms.html` holds the organizer/attendee terms. Adding an outside call, or
starting to store something new about people, means updating the privacy policy in the
same change. Load browser libraries from `public/` (e.g. `public/qrcode.js`), not a CDN.
Address lookup must keep to Nominatim's usage policy: lookups on Enter only (no
keystroke autocomplete), at most one a second, with the OpenStreetMap credit shown.

**Deletion is archive-then-purge** (privacy.html's Data Retention promises it).
Deleting an event (single, bulk, or via account deletion) goes through `archiveEvent()`
in db-sqlite.js: every row in `EVENT_SCOPED_TABLES` moves into a JSON snapshot in
`deletedEvents` and out of the live tables; `auditLog` and `voidedTickets` stay put.
`purgeExpiredDeletions()` (hourly, plus at startup) erases the snapshot, the event's
audit history, tombstones and Wallet registrations 90 days later; account-level audit
entries go 90 days after `deletedAccounts` records the account. A live event's audit
history is never purged. **A new table with an `eventId` column must be added to
`EVENT_SCOPED_TABLES`**, or deleted events' rows in it stay forever;
`test/data-retention.test.js` fails if one is missing.

## Line endings

**Every file in this repo is LF**, and `.gitattributes` (`* text=auto eol=lf`) enforces it
on every machine, overriding `core.autocrlf`, so a Windows checkout can't write CRLF back.
Don't reintroduce CRLF: a scripted edit that normalises newlines would otherwise rewrite a
whole file and bury the real change in the diff. To check, use `git ls-files --eol` (every
line should read `i/lf`). Don't rely on `file`: it doesn't report line endings for JSON,
and a `git ls-files | xargs file` loop skips paths with spaces (all of `Ticket Check In/`).
`rtk diff` also hides CRLF-only differences (see `~/.claude/DEPLOY.md`).

**On the Windows PC (`D:\projects\tickets`)**, every CRLF file this repo ever had came from there.
`.gitattributes` already stops git from checking files out as CRLF, but it can't stop an
editor or a script from *writing* CRLF into a file. So on Windows:

- Set git to never convert, once per machine:
  `git config --global core.autocrlf false` and `git config --global core.eol lf`.
- Write files with `\n` only. In PowerShell, `Set-Content`/`Out-File` and `>` write CRLF.
  Use the Write/Edit tools, or `[IO.File]::WriteAllText(path, text.Replace("`r`n","`n"))`.
- Editors: set VS Code's `"files.eol": "\n"` (or click CRLF in the status bar and pick LF).
- Before committing, `git ls-files --eol | Select-String "w/crlf"` must print nothing.
  If it lists files, convert those to LF and commit them on their own, not mixed in with
  a real change.

## Sync with GitHub before anything else

This repo is worked on from the Mac, the Windows PC and several parallel sessions. Before
editing anything, run `git fetch` and `git status -sb`; if it says `behind`, pull or rebase
first. **Never run `ccdeploy.js` from a checkout that's behind `origin/main`:** it rsyncs
the local files, so a stale checkout puts old code on production. That happened on
2026-10-08: a Mac checkout 7 commits behind deployed over newer work from the PC, and it was
only caught because the push afterwards was rejected.

## Production

Production is the same Ubuntu VPS as the other WTS apps: pm2 process `ticketcheckin`, path
`/opt/tickets`, deployed with `node ~/.claude/scripts/ccdeploy.js tickets`. (A memory file
once claimed it was a separate Windows/RDP machine; that was wrong. Check `pm2 list` on the
box rather than trusting a note.)

Production has drifted ahead of git before, from hand edits on the server. Before changing
server-side code that may have been edited live, diff the server's copy against git; if it
has content you don't recognise, apply your change on top of the live file and commit the
result, rather than overwriting it.

- `/api/auth/setup-admin` creates the single admin account and is only safe because one
  already exists in production. On a fresh deploy, claim it right after first boot.
- `pass-assets.pass/pass.json` is the real Wallet pass template; there is no root `pass.json`.
- A dashboard screenshot at a wide preview viewport can look broken (card pinned to a
  corner). That's a preview-tool artifact; check element bounds before chasing a CSS bug.

Past audits and incidents are in `CHANGELOG.md`.

## Running the server

```bash
npm start          # production
npm run dev        # development (auto-restarts on file change via --watch)
pm2 restart ticketcheckin   # restart in production (PM2 manages the process)
pm2 logs ticketcheckin      # tail logs
```

No build step. The server is a single `server.js` file; `public/` is served as static files with no bundler.

## Tests

```bash
npm test                                                # everything, ~12s
node --test --test-reporter=spec "test/scanner.test.js" # one file
```

`test/` holds the whole suite (see `test/README.md`). Each file boots a **real** copy of `server.js` as a child process on its own port and talks to it over HTTP — nothing is mocked, so a test can only do what a browser or the iOS app could do. Isolation comes from seven env vars that exist purely as test hooks and are unset in production: `TICKETS_DB`, `SESSIONS_DIR`, `PASS_CACHE_DIR`, `EMAIL_SINK` (diverts every send to a JSONL file instead of SES, which is also how the tests assert on email content), `SMS_SINK` (the same for text messages; the helper also blanks the Twilio credentials), `DISABLE_RATE_LIMITS`, and `SHEET_TEST_FIXTURES_DIR` (lets a `test-fixture:<file>` sheet-watch URL read a local CSV instead of fetching Google Sheets, so the import-matching logic is testable at scale without a real network call). **No test can send real mail or texts, or reach a live Stripe account** — the sink intercepts before the SES client, the AWS credentials handed to the child are dummies, and the Stripe key is blanked so `stripe` stays `null`.

Run the suite before deploying. It covers auth, the capability model route by route, seat holds and ticket priority, the waitlist, scan links and the door display, the exact endpoint set the iOS app uses, the apiKey integration routes, email content, the audit log, and the service-worker contract.

## Architecture overview

### Backend (`server.js` + `db-sqlite.js`)

- **Single-file Express server** (`server.js`, ~2100+ lines). All routes live here.
- **Database**: `better-sqlite3` (SQLite WAL mode). Schema and all prepared statements are in `db-sqlite.js`. Always use the exported `stmt.*` prepared statements — never write ad-hoc queries in `server.js`. Row converters (`rowToTicket`, `rowToEvent`, `rowToUser`) parse JSON columns (location, customFields) before returning objects.
- **Admin**: Admin privileges are determined purely by `user.email === process.env.ADMIN_EMAIL` — there is no role column in the database. The admin has authority over every event, but **does not have every event listed as theirs**: `/api/events`, `/api/events/counts`, `/api/my-rooms` and the monitor routes are all scoped through `personalEventIdsForUser()` (owned + shared + scan-link), same as any other user. Everyone else's rooms live behind the admin-only `GET /api/admin/all-rooms`, which returns every room grouped by owner plus the full user list. The dashboard reaches those rooms with `openRoomAsAdmin()` → `GET /api/event/:id/context`.
- **Scan-link sessions (no-login door staff)**: resolving a scan link via `GET /api/scanner-links/:token` puts `req.session.scanLink = {token, eventId}` on the session — a scoped identity with no user account, granting `SCAN_LINK_CAPABILITIES` (`checkin`, `undo_checkin`) on that one event. Authorize these routes with `requestHasCapability(req, eventId, cap)` / `requestEventCapabilities(req, eventId)` and gate them with `requireAuthOrScanLink`, **not** `userHasEventCapability` (which only knows about `req.session.userId`). `sessionScanLink()` re-validates the link on every use, so revoking it or deleting the event takes effect immediately. `/api/auth/me` returns `{user: null, scanLink: {...}}` for these callers, which is how scanner.html resumes link mode with no token in the URL and how checkin.html knows not to bounce. `POST /api/scan-link/exit` drops the grant.
- **Service worker**: `public/sw.js` serves documents **network-first** (3.5s timeout, cache fallback) and everything else **stale-while-revalidate**. A connected device always renders current HTML; an offline one falls back to the `PRECACHE` copy so the door still works. **You do not need to bump `CACHE` to ship a change** — it only discards an old cache's shape, so bump it only if the caching layout itself changes. `public/sw-register.js` (included by scanner/checkin/index) handles registration, checks for updates every 15 min and on foreground, promotes a waiting worker, and reloads the page once a new worker claims it. A page can set `window.__swHoldReload = true` to defer that reload while something is on screen (scanner.html does this around scan results). **`?fresh=1`** is carried by every generated link — the `/scan/:token` redirect appends it (so links already printed on a QR code get it too, while the copyable URL stays clean) and display URLs include it. It is *conditional*: the page pings the active worker for its version, and only purges when nothing answers, which is how it tells a legacy cache-first worker (no message handler, can never reply) from a current one. On a current worker it strips the param and carries on, touching nothing — purging unconditionally would throw away the offline copy the door depends on at the worst possible moment. `scanToken` survives the purge-and-reload.
- **My Tickets (attendee sign-in)**: `/my-tickets.html` lets an attendee type their email, get a one-time link (`POST /api/my-tickets/request-link`, 30 min, single-use, only `sha256` stored in `attendeeLoginTokens`), and see every ticket issued to that address across all events: QR codes, Apple Wallet, print (`GET /api/my-tickets/print`, the same ticket page the dashboard's Print and Print Selected use: `renderPrintableTicketsPage()` in server.js, which only prints what the event's ticket email template shows), and "Email again" (`POST /api/my-tickets/:registrationId/resend`, sent only to the signed-in address). Redeeming it (`POST /api/my-tickets/verify`, posted by the page so mail scanners pre-fetching the link can't burn it) puts `req.session.attendeeEmail` on the session: a third identity next to `userId` and `scanLink`, gated by `requireAttendee`, good for 14 days. It is **not** an organiser session: nothing else reads `attendeeEmail`, so it unlocks no organiser route. The request endpoint answers the same whether or not the address holds tickets and only mails when it does. Every ticket email carries a "See all your tickets" link, appended outside the block template. Once an event is over (`eventHasEnded()`: its end time, or a day after it starts when it has none, the same point its Wallet pass expires) its tickets come back with no token, so they show greyed out under Past events with no QR, Wallet, print or re-send.
- **Who can open the dashboard**: `/dashboard.html` is served to anyone signed in, including an account with zero rooms — creating an event only requires `requireAuth` (`POST /api/events`), so a brand-new account needs the dashboard's empty state and "+ New" button to create its first one, same as the admin can with none of their own. (It used to redirect a roomless non-admin account to `/` instead, on the reasoning that they had "nothing to see" — that stranded new signups with no way to ever reach "+ New", and made `/login.html` bounce a signed-in roomless visitor back to `/` on every visit, which looked like an infinite loop from "Organizer Login".) Admin-only panels inside the dashboard (server logs, admin overview) are hidden on `currentUser.isAdmin` and enforced by `requireAdmin` server-side, so opening the page up doesn't expose them. `requireAdmin` is a hoisted `function`, not a `const` — routes registered earlier in the file reference it.
- **Transferring ownership**: `POST /api/event/:id/transfer-ownership` (`userOwnsEvent` only). Sets `events.userId`, drops the new owner's now-redundant share row, and leaves the outgoing owner a full-capability grant so they aren't locked out of their own event. Deleting an event tears down its `sheetLinks`/`sheetAccess` via `deleteEventSharing()` — without it, grants outlive the event and count toward `hasRooms`.
- **Permissions**: Access to an event is a list of capabilities, defined once in `CAPABILITIES` in `server.js` (`checkin`, `undo_checkin`, `manage_tickets`, `email_attendees`, `manage_event`, `manage_waitlist`, `manage_discounts`, `manage_payments`, `export_data`, `manage_access`, `delete_event`). Always authorize with `userHasEventCapability(userId, eventId, cap)` — never re-derive owner/admin checks inline. `sheetAccess.capabilities` holds the JSON array; rows predating it have `NULL` there and fall back to the old `permission` role via `capabilitiesForAccessRow()` (`'full'` → everything, `'view'` → `['checkin']`), so old grants keep working untouched. `manage_access` may only be **granted** by a real owner (or the admin) — `userOwnsEvent()` — so a collaborator who holds it cannot mint more people like themselves, and nobody may edit their own grant.
- **Sessions**: `express-session` + `session-file-store` (files in `sessions/`). Cookies are the only auth mechanism; no JWT.
- **Email**: AWS SES via `@aws-sdk/client-ses`. All sends go through the serialised `emailChain` queue in `server.js` to respect the SES rate limit (`SES_MIN_INTERVAL_MS`). Never call `ses.send()` directly — use `sendEmail()`.
- **Apple Wallet**: `passkit-generator` with certs in `certs/` (never committed). Pass template is `pass-assets.pass/`. Generated `.pkpass` files are cached in `pass-cache/`.
- **Audit log**: `auditLog` table (persistent — separate from the in-memory `logBuffer` ring buffer, which is lost on restart). Written via `logAudit(req, { eventId, action, details })`, called from consequential admin actions (event/registration CRUD, check-in/undo, bulk email, access sharing, refunds, discount codes, waitlist). `GET /api/event/:id/audit-log` (view access) and `GET /api/admin/audit-log` (admin only), both paginated.
- **Discount codes**: `discountCodes` table, percent or fixed-amount, per-event, optional `maxUses`/`expiresAt`. Applied in `POST /api/checkout/:eventId` via `discountCode` in the body; validated with `validateDiscountCode()`. A 100%-off code issues the ticket directly (bypasses Stripe — Checkout doesn't support $0 payment-mode sessions). `usedCount` only increments on confirmed payment (webhook), not at checkout creation, so abandoned carts don't burn a redemption.
- **Waitlist**: `waitlist` table + `events.waitlistEnabled`. Registering (free `/api/register` or paid `/api/checkout/:eventId`) for a full event with the waitlist enabled returns `{waitlisted: true}` instead of erroring. `POST /api/waitlist/:id/promote` issues a free ticket directly for free events, or emails a claim link for paid events (money still only changes hands through Stripe).
- **Payments (Beta)**: paid ticketing is a **testing-only** feature — an organiser can set a price with no Stripe account behind it, so the ticket-price field, the free→paid confirmation and the Payments panel all say it is beta and point at support@willstechsupport.com, and the `!stripe` refusals on checkout/refund say the same rather than "Stripe not configured". `POST /api/register` refuses a paid event outright (it is the free-ticket path; without that guard, posting to it hands out a paid event's tickets for nothing). `GET /api/event/:id/orders` lists orders; `POST /api/orders/:id/refund` issues a real Stripe refund and updates the order. Requires `orders.paymentIntentId`, which is set when the webhook fulfills a session — a 100%-discount order has none (nothing was ever charged) and can't be refunded through this route. The webhook also listens for `charge.refunded` so refunds issued directly from the Stripe dashboard stay in sync.

### Public HTTP API (`/api/v1`)

Documented at `public/api.html`, served at `/api.html` — that page is the contract, and `test/pages.test.js` fails if a `/api/v1` route exists without appearing in it.

- **Keys are per-event.** `apiKeys` rows bind one key to one event; no request names an event, the key decides. A leaked key is a leak of exactly one event. Only `sha256(secret)` is stored — the key is shown once at creation and is unrecoverable.
- **Scopes are the existing capabilities**, not a parallel system. `effectiveApiScopes()` intersects what the key was granted with `userEventCapabilities(key.userId, key.eventId)` **on every request**, so a key narrows when its creator's access narrows and dies when they lose the event. `POST /api/event/:id/api-keys` also refuses to grant a scope the creator doesn't hold, so nobody can mint authority they don't have. `manage_access` can never be given to a key.
- Auth is `Authorization: Bearer wts_…` (or `X-API-Key`), via `apiAuth`; routes are declared `...apiRoute('scope')`, which bundles auth + a per-key rate limit (300/min, keyed on the key id) + the scope check.
- Every write goes through the same helpers as the dashboard (`eventSeatUsage`, `joinWaitlist`), so the API cannot oversell or take a held seat, and lands in the same audit log attributed as `api-key:<name>`.
- Deleting an event deletes its keys.

### Real-time / SSE

Three in-memory maps manage live connections — these are lost on server restart:

| Variable | Purpose |
|---|---|
| `monitorClients` | Set of browser sessions subscribed to `/api/monitor/stream` (dashboard + monitor pages) |
| `scannerChannels` | `Map<pairToken, Response>` for web scanner SSE at `/api/scan/stream/:pairToken` |
| `scannerRegistry` | `Map<pairToken, scannerState>` — current state of every known scanner |

Key functions:
- `broadcastToMonitors(eventId, payload)` — fans a JSON event out to all `monitorClients` watching that event
- `upsertScanner(pairToken, patch)` — merges state into `scannerRegistry` and calls `broadcastToMonitors` with a `scanner_update` event
- `recordScan(pairToken, ...)` — called from `/api/validate` on every scan result; calls `upsertScanner` and `broadcastToMonitors` with a `ticket_scan` event

**Cloudflare/SSE requirement**: SSE responses must include `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`, and an initial 2 KB padding chunk (`res.write(': ' + ' '.repeat(2048) + '\n\n')`) to force Cloudflare's edge to flush immediately. The `compression()` middleware is filtered to skip stream paths — do not remove that filter.

### Frontend (`public/`)

Plain HTML + vanilla JS, no framework, no bundler. Each page is self-contained:

- `dashboard.html` — event management for logged-in owners/admin (create events, manage tickets, metrics)
- `monitor.html` — live scanner monitor (SSE consumer, admin/owner only)
- `scanner.html` — installable web PWA scanner (SSE producer + consumer)
- `register.html` — public registration form
- `display.html` — browser-based door display (SSE consumer, opened via QR code)
- `checkin.html` — manual attendee check-in list
- `settings.html` — event settings page (custom fields, access sharing, notifications)
- `giveaway.html` — prize-draw controller (spinner styles, live entries, winner emails)
- `giveaway-display.html` — audience-facing giveaway screen, paired over SSE
- `giveaway-pot.js` — the Paper Pot animation, shared by both giveaway pages
- `help-content.js` — content for the dashboard's inline "?" help icons (`window.HELP_CONTENT`, one entry per settings field/block type/system concept, rendered via `helpIcon()`/`showHelp()` in dashboard.html). **Whenever a dashboard setting, field, or system behavior changes or is added, update the matching entry here (or add one) in the same commit** — this is the one place that documentation lives, and it drifting out of sync with the code defeats the point of it.

### iOS app (`Ticket Check In/`)

SwiftUI app, **minimum deployment target iOS 15.6** (supports iPhone 8). No external Swift packages.

**Always keep `#available(iOS 16, *)` and `#available(iOS 17, *)` guards and legacy `NavigationView` fallbacks** throughout the app — dropping them breaks iOS 15 compatibility.

Key files:
- `APIService.swift` — all server API calls; `@MainActor` singleton; uses `URLSession.shared` (session cookies persist automatically); keychain stores email/password for auto-login
- `Item.swift` — all model types (`Event`, `Ticket`, `AuthUser`, `ValidateResponse`, etc.)
- `ContentView.swift` — root tab bar: Scanner (0) / Events (1) / Settings (2)
- `EventsView.swift` — `EventsView` auth gate → `EventsListView` → `AttendeesView`; also contains `LoginView`, `AttendeeGroupRow`, `TicketPickerSheet`, `NotificationSettingsSheet`
- `ScannerView.swift` — camera QR scanning, BLE display pairing, checkout flow
- `DisplayView.swift` — fullscreen door display mode, SSE-based or BLE-based
- `BluetoothManager.swift` — CoreBluetooth scanner↔display pairing (no internet required)
- `NotificationManager.swift` — APNs device token handling and sync

`baseURL` in `APIService.swift` must match the server's `BASE_URL`.

## Environment variables

```
PORT=3002
BASE_URL=https://your-domain.com
SESSION_SECRET=...
ADMIN_EMAIL=...           # single admin; determines elevated access everywhere
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=us-east-1
SES_FROM=noreply@...
SES_MIN_INTERVAL_MS=100   # email throttle (default 100ms)
TWILIO_ACCOUNT_SID=...    # ticket texts (sms.js); all three unset = texting off
TWILIO_AUTH_TOKEN=...
TWILIO_FROM=+19844004433
```

## Files never committed

`.env`, `sessions/`, `certs/`, `public/uploads/`, `*.pkpass`, `tickets.db*`, `db.json`

- **Capacity & seat holds**: capacity was only checked at submit, so ten people could fill in the form for four spots and six were told "sold out" after typing everything in — and on a paid event all ten could reach Stripe and pay, because the webhook issued tickets with no capacity check at all. `seatHolds` fixes both: opening the public form claims a short-lived hold (`POST /api/event/:id/hold`, 8 min, refreshed every 90s by the page; 25 min once bound to a Stripe session). `eventSeatUsage()` is the single source of truth — **issued tickets + live holds + unclaimed waitlist offers** — and every capacity decision must go through it, not a bare ticket count. `consumeHoldOrCheckRoom()` turns a hold into a seat at registration and still falls back to a plain capacity test, so a direct API call can't oversell. The hold endpoint returns `granted` (did *you* get a seat), deliberately **not** `held`, which is the number of seats other people are holding. `GET /api/event/:id/availability` is the public live counter the registration page polls.
- **Registration themes**: `REGISTRATION_THEMES` in `server.js` is the only definition — the dashboard picker and `register.html` both read it, so they can't drift. A theme with `useEventColor` defers to the event's own colour. The event image doubles as the registration banner. Set via `PUT /api/event/:id/theme` (`manage_event`).
- **Holds must be respected by every path that issues a ticket.** A hold is only worth something if nothing else can quietly take the seat — the manual add, sheet/CSV import and at-door routes all go through `eventSeatUsage()` for exactly this reason. If a new ticket-creating path counts `stmt.tickets.countByEventId` directly it will eat a held seat and oversell the event. `consumeHoldOrCheckRoom()` also refuses a *valid* hold when `issued >= capacity` (returning `filledUnderHold`), because a promise can't be honoured past the point where honouring it oversells. `GET /api/event/:id/availability?holdToken=…` answers from the caller's point of view — their own seat isn't counted against them, and `holdStillValid` tells the page when its hold has been overtaken.
- **Signup limits**: `allowMultipleRegistrations` (shows "Register Another Person"), `blockDuplicateEmails` (one ticket per email, case-insensitive), `oneRegistrationPerDevice` (a `wtsreg_<eventId>` cookie — a deterrent, not a lock; cookies clear, private windows exist). All three are enforced in one place, `signupBlockReason()`, called from the hold endpoint (so the visitor is turned away *before* filling anything in), `/api/register` and `/api/checkout/:eventId`. Defaults preserve the old behaviour. A waitlist claim link bypasses them — that seat was already promised.
- **Scanning is authorized per event, not per account.** `scannerAuthorized()` used to treat *any* signed-in session as proof for *every* event, so a stranger with an account could check in (or check out) someone else's attendee. A session now only counts when it carries `checkin` on that specific event; scan-link tokens and display tokens still work as before, scoped to their own event.
- **Clearing a venue clears it.** `PUT /api/event/:id` used to fall back to the stored location when a location field arrived empty, so a venue typed in by mistake could only ever be replaced, never removed — and it kept printing on every ticket. An empty field that was actually sent now means "clear this", the same way `time`/`endTime` treat it.
- **The sheet integration's key decides the event, not the reverse.** `requireSheetApiKey()` looks a link up *by the key presented* and then checks it belongs to that event. It used to find the first link naming the event and compare keys — and `POST /api/sheet/generate-link` had no authorization at all while accepting an `eventId`, so anyone holding a public registration link (event ids are in every one) could mint a working key for that event and then issue tickets and rewrite it. Binding a link to an event now needs `manage_event` on it, by session or by an existing key.
- **The sheet watcher only ever fetches Google.** `sheetCsvUrl()`/`fetchSheetRows()` are given a URL by a caller and fetch it server-side, and the preview endpoint hands the body straight back — an unrestricted URL there is SSRF with full response disclosure, reachable by any signed-up account. `SHEET_ALLOWED_HOSTS` gates the input URL and the post-redirect URL.
- **The scanner PIN is not public.** `GET /api/event/:id` is read by the registration page with no session, so it strips `scannerPin` unless the caller actually has access to the event. Callers who need it get it from the authenticated `/api/events`.
- **Confirmation emails are a per-source policy, not one switch.** `events.emailPolicy` (JSON) holds a boolean per source — `public` (the registration link, the kiosk, and the paid checkout receipt), `door` (staff at-door sales), `import` (sheet watcher, CSV, API) and `manual` (dashboard add/edit) — set via `PUT /api/event/:id/email-policy` and read through `shouldSendConfirmation(source, explicitFlag, event)`. It replaced `skipConfirmationEmails`, a single boolean that only ever governed staff-issued tickets: an organiser running a giveaway could silence their own imports but had **no way at all** to stop the public form emailing every entrant. A per-request `explicitFlag` (the sheet watcher's own setting, an import's "don't email" box) still wins over the policy; a `null` source means the send isn't policy-governed at all, which is how waitlist claim links, password resets and the operator's own Resend/Direct/Bulk email actions stay unaffected — switching those off would break what they exist for rather than just quieten them. `emailPolicy` being NULL means "never configured", and `eventEmailPolicy()` then reproduces the old flag's behaviour exactly, so no existing event changed what it does. The legacy column is still written in sync, and `PUT /api/event/:id/skip-confirmation-emails` still works, because a dashboard cached in someone's browser may still call it.
- **The giveaway's Paper Pot lives in one file, not two.** `giveaway.html` and `giveaway-display.html` each carry their own hand-kept copy of the reel and wheel physics, with "must match giveaway.html exactly" comments on every shared function — every change there has to be made twice or the operator's screen and the room's screen visibly disagree. The pot avoids that: `public/giveaway-pot.js` is one module both pages instantiate (`GiveawayPot.create(canvas, {accent, onEvent})`), driven by the same numbers over the existing SSE channel. It draws to a single canvas because a few hundred simultaneously tumbling DOM nodes is not something a projector-driving laptop keeps at 60fps. Its frame loop is generation-guarded (`loopGen`) and restarts on `visibilitychange`: a browser suspends `requestAnimationFrame` entirely in a background tab, so a loop that was mid-flight when the operator switched away never schedules its next frame, and without the restart the pot would stay frozen forever once they came back.
- **Live entries**: the giveaway pool used to be a snapshot taken when the page loaded — fine for a closed guest list, useless for a room filling in a Google Form while you watch. `giveaway.html` polls `GET /api/event/:id/giveaway/entrants` (a deliberately small one-row-per-registration feed — `/tickets` returns QR tokens, custom fields and scan history, far too much to re-fetch every few seconds with several hundred attendees) and hands the new names to the pot. Arrivals that land mid-spin are held in `arrivalsDuringSpin` and flushed when the spinner settles, so the pool can never move under a draw in progress. The pot paces its own queue — release gap, slips in flight and fall speed all scale with the backlog — so three arrivals read as three slips and a hundred read as paper pouring in, rather than a hundred appearing at once or a ten-minute single-file queue.
- **Boost sync**: `sheetWatchers.boostUntil`/`boostSeconds` (`POST /api/event/:id/sheet-watch/boost`, `minutes: 0` to stop) put a watcher on a few-seconds poll for a bounded window, for the minutes when a whole room is submitting the form at once — a 2-minute interval there means a hundred names land in one lump and then nothing. `boostUntil` is an absolute time so it expires on its own (a forgotten boost can't keep hammering Google, and a restart neither loses nor extends it), and `BOOST_MIN_SECONDS`/`BOOST_MAX_MINUTES` bound it. The scheduler ticks every second and asks `watcherPollDueMs()` per watcher. Speeding up only the page's own poll would be pointless — it would just poll faster for rows the server hasn't fetched yet — so the giveaway page's Boost button turns up both rates together.
- **Ticket priority**: issued tickets > waitlist claim offers > active seat holds > everyone else, *including staff*. A held spot outranks a manual add, a sheet/CSV import, an at-door sale and another visitor — all of them get refused rather than taking it. The only thing that can still take a held spot is the organiser lowering capacity below issued+held, which is allowed (it's their event) but returns `capacityWarning` on `PUT /api/event/:id` so the dashboard can say how many in-progress signups it strands. A Stripe payment that lands with no hold behind it is also seated rather than refused — the money is already taken — and logged as `capacity.exceeded`.
- **Self-service ticket returns**: an attendee who can't come hands their own ticket back rather than emailing the organiser to be taken off the list. Off per event until `events.ticketReturnsEnabled` is set (`PUT /api/event/:id/ticket-returns`, `manage_event`). **A return is an expiry, not a new kind of void** — it goes through the same `expireTicket()` with `{returnedByAttendee: true}`, so the freed seat, the voided Wallet pass, `isTicketExpired()`'s refusal at the door and the waitlist promotion are all the existing, already-tested behaviour; the extra `tickets.returnedAt` stamp only records *who* did it, which is how the dashboard says "Returned" rather than "Expired" and how `ticket.returned` is distinguished in the audit log. Un-expiring clears `returnedAt` too, so a reinstated ticket isn't left labelled as given back. Both attendee routes (`GET /api/registration/:id/manage`, `POST /api/registration/:id/return`) are session-less, on the same trust model as the waitlist's own status page: the `registrationId` is a nanoid known only to the person it was emailed to, and already acts as a bearer token for that registration's Wallet passes. They deliberately **never return ticket QR tokens** — a manage link must not double as a scannable ticket. The link is appended to the confirmation email *outside* the block template (like an unsubscribe link), because an organiser who enables returns but has a saved custom template would otherwise advertise a feature nobody can reach.
- **Return cutoff and refunds.** The cutoff is stored as `events.ticketReturnCutoffMinutes` with `ticketReturnCutoffUnit` alongside it purely for redisplay — minutes are the one comparable number, so "2 days" and "48 hours" are the same cutoff, and the unit never takes part in deciding whether the window is open (`ticketReturnWindow()`). 0 keeps returns open to the start time; an event with no start time never closes them. `events.ticketReturnRefund` is `'none'` or `'auto'` and is reported as `'none'` on a free event whatever is stored — there is no approval queue by design, the organiser chooses once. `refundReturnedTickets()` **never throws and never rolls the return back**: by the time it runs the seat is released and the waitlist may already have moved, and re-seating someone who has said they aren't coming is worse than a refund that needs chasing. It refunds the returned tickets' share of the order (the whole remainder once nothing in the registration is still live, so rounding can't strand a few cents) and reports `refunded` / `failed` / `unavailable` / `nothing_to_refund` honestly — the attendee is never told they were refunded when they weren't.
- **Offline backup for scanners.** `events.offlineBackupEnabled` / `offlineFallbackMs` (`PUT /api/event/:id/offline-backup`, `manage_event`, pushed live as `settings_update`). When on, every scanner (scanner.html and the iOS app's `OfflineBackupStore`) keeps a copy of the guest list from `POST /api/event/:id/offline-snapshot`, refreshed on the 30s heartbeat. **The server is always asked first** — the copy only answers once `/api/validate` has failed with a connection error or 5xx, or hasn't replied within `offlineFallbackMs`; a 401 is never waved through by it. The snapshot carries `sha256(token)` only and no emails, so a lost phone can't mint working tickets, and display tokens are refused (`scannerAuthorized(..., { allowDisplayToken: false })`). Offline check-ins queue on the device and replay through `POST /api/event/:id/offline-sync`, stamped with the real scan time (clamped: never future, never older than 7 days); each item comes back `applied` / `already_used` / `expired` / `invalid` and is dropped from the queue whatever the answer. A retry whose `used_at` already equals its own timestamp reports `applied`, not a double entry. The timed-out `/api/validate` request is deliberately **not** aborted: if its late reply says it checked the person in, the client removes the matching queue item, so the sync can't misreport its own scan as someone else's. The queue survives the setting being switched off. On iOS, `verifyEventAccess()` treats a `URLError` as "unreachable", not "signed out" — it used to throw the sign-in wall up the moment the signal dropped.
- **Ticket transfers.** `events.ticketTransfersEnabled` (`PUT /api/event/:id/ticket-transfers`, `manage_event`, off by default) lets an attendee hand a ticket to someone else from the manage page (`/manage-ticket.html?id=<registrationId>&action=transfer`, linked from the confirmation email and My Tickets). `POST /api/registration/:id/transfer` keeps the ticket row and its seat but gives it a new token and registrationId, the new holder's name/email, and clears customFields/phone; the old token gets a Wallet tombstone via `voidWalletTickets()`, so the old QR and pass stop working. Both people are emailed. `ticketTransferWindow()` decides: refused when disabled, on a paid event (the order and refund stay tied to the buyer), or once `eventHasEnded()`; used/expired tickets are refused, and `blockDuplicateEmails` is respected. My Tickets splits tickets into Active and Inactive and only shows "Return ticket" while `ticketReturnWindow().open`.
- **Event groups.** `eventGroups` (owner `userId`), `groupMembers` (one row per person, `token` = the group pass QR, never changes), `events.groupId` and `tickets.groupMemberId`. Each event in a group stays an ordinary event and each member holds an ordinary ticket in it, so capacity, check-in lists, reminders and the audit log need nothing new; **every group ticket goes through `issueGroupTicket()`**, which respects `eventSeatUsage()` and links a same-email ticket the person already holds instead of issuing a second. Adding a member (`POST /api/group/:id/members`, or public `POST /api/group/:id/register`) issues tickets for every group event that hasn't ended; creating an event with `groupId` + `addGroupMembers` on `POST /api/events`, or `POST /api/group/:id/events/:eventId/add-members`, issues them for one event. No per-event confirmation emails for group tickets: the member gets one pass email (`sendGroupPassEmail()`). **Scanning**: `/api/validate` falls back to `resolveGroupPassScan()` when the token isn't a ticket, using the `eventId` the scanner sends (or its pairToken's event), after `scannerAuthorized()` for that event; a member with no ticket there is issued one at the door if there's room. No eventId, or an event outside the group, is refused. Offline snapshots key a member's ticket on the pass token's hash and `offline-sync` resolves it the same way. **The pass moves on**: `groupPassState()` picks the soonest non-ended event the member hasn't been checked into (re-entry events stay current); `groupMembers.passKey` records what their Wallet pass last showed and `refreshGroupPasses()` (after a group check-in, and a 5-minute sweep over members with Wallet devices) stamps `updatedAt` and pushes when it changes. The Wallet pass is `generatePassBuffer()` with group `opts` (member serial/auth token, never voided, expires after the group's last event). Groups are **free only** (paid events can't join; a grouped event can't be priced). Managing a group is owner/admin only (`userCanManageGroup`); adding an event also needs `manage_event` on it. Deleting a group or member voids passes via a `voidedTickets` tombstone with `eventId = 'group:<id>'`, purged after 90 days like an event's; deleting a group leaves its events and tickets as ordinary events. My Tickets shows group passes (`groupPasses`) instead of the member's per-event tickets. Pages: `groups.html` (organiser), `group-register.html`, `group-pass.html` (`/g/<token>`); `scanner.html?group=<id>` limits the event picker to that group. Leaderboard: `GET /api/group/:id/leaderboard` and `.csv`.
- **Ticket by text.** `events.smsEnabled` (`PUT /api/event/:id/sms`, `manage_event`) adds an optional, opt-in mobile number field to the public form; it's only shown when `sms.smsConfigured()` (Twilio env vars set), exposed to the page as `smsAvailable` on `GET /api/event/:id`. `/api/register` and `/api/checkout/:eventId` validate it with `publicSmsPhone()` *before* issuing anything (US numbers only, stored E.164 in `tickets.phone`; the paid path carries it through Stripe metadata). `textTicketToAttendee()` sends one text through `sms.js` (Twilio REST, never throws, never undoes the ticket) linking to `/t/<token>` → `ticket.html`, which reads `GET /api/ticket/:token`. That link is the ticket's own QR token, the same bearer credential the Wallet link in every email already is, so it shows the QR. Manual adds, imports and door sales aren't texted. Twilio handles STOP/HELP replies on the number itself. US carriers drop texts from an unregistered 10DLC number, so the Twilio A2P brand + campaign must be approved before texts are actually delivered.
