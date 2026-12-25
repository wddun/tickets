# CLAUDE.md

Guidance for AI agents working on WTS Tickets: event registration, QR tickets, door scanning and
an iOS app. **This repo is public**: never put secrets, server addresses or customer details in
it.

| Read this | Before changing |
| --- | --- |
| [`docs/registration.md`](docs/registration.md) | signup, capacity and holds, waitlist, payments, emails and texts, returns, transfers, event groups, sheet imports |
| [`docs/access.md`](docs/access.md) | permissions, sharing, scan links, attendee sign-in, API keys and `/api/v1` |
| [`docs/live.md`](docs/live.md) | scanners, SSE, door display, service worker, offline backup, giveaway |
| [`DESIGN.md`](DESIGN.md) | colors, type and the two themes |
| [`test/README.md`](test/README.md) | tests |

`CHANGELOG.md` is history only.

## Commands

```bash
npm run dev                                             # node --watch; no build step
npm test                                                # everything
node --test --test-reporter=spec "test/scanner.test.js" # one file
node ~/.claude/scripts/ccdeploy.js tickets              # pm2 name ticketcheckin, /opt/tickets
```

Tests boot a real `server.js` over HTTP with nothing mocked. They can't send real mail or texts or
reach Stripe.

## Structure

- `server.js`: every route. `db-sqlite.js`: schema and all prepared statements (better-sqlite3,
  WAL).
- `public/`: self-contained HTML pages with vanilla JS, no framework or bundler. Light "office"
  pages use `style.css` and have a dark-mode toggle; door pages use `kiosk.css` and are always dark
  on purpose.
- `Ticket Check In/`: the iOS app.
- `sms.js`: Twilio. `pass-assets.pass/pass.json`: the Wallet pass template.

## Rules that are easy to break

**Data and sending**
- Use the exported `stmt.*` statements; never write ad-hoc queries in `server.js`. Convert rows
  with `rowToTicket`, `rowToEvent` and `rowToUser`.
- Send mail with `sendEmail()`, never `ses.send()`: it queues sends to respect the SES rate limit.
- Record consequential organizer actions with `logAudit(req, { eventId, action, details })`.
- **A new table with an `eventId` column must be added to `EVENT_SCOPED_TABLES`.** Deleting an event
  archives it (`archiveEvent()`) and `purgeExpiredDeletions()` erases it 90 days later, as
  `privacy.html` promises. `auditLog` and `voidedTickets` stay until the purge, and a live event's
  audit history is never purged. `test/data-retention.test.js` fails if a table is missing.

**Permissions**
- Authorize with `userHasEventCapability(userId, eventId, cap)`; never re-derive owner or admin
  checks inline. Routes that door staff use without an account need `requireAuthOrScanLink` and
  `requestHasCapability()` instead.
- The admin is whoever has `ADMIN_EMAIL`; there is no role column.
- `GET /api/event/:id` is public: strip anything private, as it does `scannerPin`.

**Seats**
- Every path that issues a ticket checks room with `eventSeatUsage()` (issued + holds + waitlist
  offers), never a bare ticket count, or it oversells the event.
- Paid events never go through `/api/register`. Payments are a testing-only beta, and the UI says so.

**Live connections**
- SSE responses need `X-Accel-Buffering: no`, `no-transform` and 2 KB of padding to get through
  Cloudflare. Keep the `compression()` filter that skips streams.
- Don't bump the service worker's `CACHE` to ship a change; pages are already network-first.

**Documentation that ships with the change**
- A dashboard setting or behavior: update its entry in `public/help-content.js` in the same commit.
  Show it with `helpIcon('key')` placed after a button, never inside one. A control in a settings
  tab that isn't itself a setting needs `data-no-dirty`, or it triggers the unsaved-changes bar.
- An `/api/v1` route: document it in `public/api.html` (`test/pages.test.js` checks).
- A new outside service, or new data stored about people: update `public/privacy.html`. Organizer
  and attendee terms are in `public/terms.html`. Load browser libraries from `public/`, not a CDN.
- Address lookup follows Nominatim's policy: on Enter only, at most one a second, with the
  OpenStreetMap credit shown.

## iOS app

SwiftUI, no external packages, **minimum iOS 15.6** (iPhone 8). Keep the `#available(iOS 16, *)` and
`#available(iOS 17, *)` guards and the `NavigationView` fallbacks. `baseURL` in `APIService.swift`
must match the server's `BASE_URL`.

- `ContentView.swift`: tabs for Scanner, Manual Check-In, Stats and Settings.
- `APIService.swift`: every server call; the password is in the keychain for auto-login.
  `Item.swift`: the models it decodes. `test/ios-app.test.js` covers these endpoints.
- `ScannerView.swift`, `OfflineBackupStore.swift`: camera scanning and its offline copy.
- `DisplayView.swift` (SSE or Bluetooth), `BluetoothManager.swift` (pairing without internet).
- `EventsView.swift`: sign-in, manual check-in and the attendee list.

## Configuration

`.env`: `PORT` (3002), `BASE_URL`, `SESSION_SECRET`, `ADMIN_EMAIL`, `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `SES_FROM`, `SES_MIN_INTERVAL_MS` (100), and
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (texting is off when unset).

Never commit `.env`, `sessions/`, `certs/`, `public/uploads/`, `*.pkpass`, `tickets.db*` or
`db.json`.

- On a fresh install, claim `/api/auth/setup-admin` right after first boot: it is open until an
  admin exists.
- A dashboard card pinned to a corner in a very wide preview screenshot is a preview artifact.
  Check element bounds before chasing a CSS bug.
