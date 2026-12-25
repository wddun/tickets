# Scanning, live screens and the giveaway

Everything that holds a connection open or has to keep working at the door. The short rules are
in [`../CLAUDE.md`](../CLAUDE.md).

## Real-time / SSE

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

**Cloudflare/SSE requirement**: SSE responses must include `X-Accel-Buffering: no`,
`Cache-Control: no-cache, no-transform`, and an initial 2 KB padding chunk
(`res.write(': ' + ' '.repeat(2048) + '\n\n')`) to force Cloudflare's edge to flush immediately.
The `compression()` middleware is filtered to skip stream paths — do not remove that filter.

## Reload on deploy

On SIGTERM/SIGINT, `broadcastRestartToAll()` sends `{type: 'restarting'}` to the passive live
screens (door display, giveaway display, monitor, waitlist status), which reload themselves a few
seconds later. The giveaway controller is left out on purpose because an operator is using it;
the scanner, check-in and index pages refresh through the service worker instead. See
`test/deploy-reload.test.js`.

## Service worker

`public/sw.js` serves documents **network-first** (3.5s timeout, cache fallback) and everything
else **stale-while-revalidate**. A connected device always renders current HTML; an offline one
falls back to the `PRECACHE` copy so the door still works. **You do not need to bump `CACHE` to
ship a change** — it only discards an old cache's shape, so bump it only if the caching layout
itself changes. `public/sw-register.js` (included by scanner/checkin/index) handles
registration, checks for updates every 15 min and on foreground, promotes a waiting worker, and
reloads the page once a new worker claims it. A page can set `window.__swHoldReload = true` to
defer that reload while something is on screen (scanner.html does this around scan results).
**`?fresh=1`** is carried by every generated link — the `/scan/:token` redirect appends it (so
links already printed on a QR code get it too, while the copyable URL stays clean) and display
URLs include it. It is *conditional*: the page pings the active worker for its version, and only
purges when nothing answers, which is how it tells a legacy cache-first worker (no message
handler, can never reply) from a current one. On a current worker it strips the param and
carries on, touching nothing — purging unconditionally would throw away the offline copy the
door depends on at the worst possible moment. `scanToken` survives the purge-and-reload.

## Offline backup for scanners

`events.offlineBackupEnabled` / `offlineFallbackMs` (`PUT /api/event/:id/offline-backup`,
`manage_event`, pushed live as `settings_update`). When on, every scanner (scanner.html and the
iOS app's `OfflineBackupStore`) keeps a copy of the guest list from
`POST /api/event/:id/offline-snapshot`, refreshed on the 30s heartbeat. **The server is always
asked first** — the copy only answers once `/api/validate` has failed with a connection error or
5xx, or hasn't replied within `offlineFallbackMs`; a 401 is never waved through by it. The
snapshot carries `sha256(token)` only and no emails, so a lost phone can't mint working tickets,
and display tokens are refused (`scannerAuthorized(..., { allowDisplayToken: false })`). Offline
check-ins queue on the device and replay through `POST /api/event/:id/offline-sync`, stamped
with the real scan time (clamped: never future, never older than 7 days); each item comes back
`applied` / `already_used` / `expired` / `invalid` and is dropped from the queue whatever the
answer. A retry whose `used_at` already equals its own timestamp reports `applied`, not a double
entry. The timed-out `/api/validate` request is deliberately **not** aborted: if its late reply
says it checked the person in, the client removes the matching queue item, so the sync can't
misreport its own scan as someone else's. The queue survives the setting being switched off. On
iOS, `verifyEventAccess()` treats a `URLError` as "unreachable", not "signed out" — it used to
throw the sign-in wall up the moment the signal dropped.

## Giveaway room

Controllers and displays pair through a persistent per-event token (`events.giveawayToken`), and
the server holds the state (`giveawayRoomState`), fanned out over SSE to any number of both
(`giveawayChannels`). Don't go back to a per-tab session id: refreshing the controller used to
orphan the display in the middle of a live event. See `test/giveaway-room.test.js`.

## The giveaway's Paper Pot lives in one file, not two

`giveaway.html` and `giveaway-display.html` each carry their own hand-kept copy of the reel and
wheel physics, with "must match giveaway.html exactly" comments on every shared function — every
change there has to be made twice or the operator's screen and the room's screen visibly
disagree. The pot avoids that: `public/giveaway-pot.js` is one module both pages instantiate
(`GiveawayPot.create(canvas, {accent, onEvent})`), driven by the same numbers over the existing
SSE channel. It draws to a single canvas because a few hundred simultaneously tumbling DOM nodes
is not something a projector-driving laptop keeps at 60fps. Its frame loop is generation-guarded
(`loopGen`) and restarts on `visibilitychange`: a browser suspends `requestAnimationFrame`
entirely in a background tab, so a loop that was mid-flight when the operator switched away
never schedules its next frame, and without the restart the pot would stay frozen forever once
they came back.

## Live giveaway entries

the giveaway pool used to be a snapshot taken when the page loaded — fine for a closed guest
list, useless for a room filling in a Google Form while you watch. `giveaway.html` polls
`GET /api/event/:id/giveaway/entrants` (a deliberately small one-row-per-registration feed —
`/tickets` returns QR tokens, custom fields and scan history, far too much to re-fetch every few
seconds with several hundred attendees) and hands the new names to the pot. Arrivals that land
mid-spin are held in `arrivalsDuringSpin` and flushed when the spinner settles, so the pool can
never move under a draw in progress. The pot paces its own queue — release gap, slips in flight
and fall speed all scale with the backlog — so three arrivals read as three slips and a hundred
read as paper pouring in, rather than a hundred appearing at once or a ten-minute single-file
queue.
