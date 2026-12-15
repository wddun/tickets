import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// TICKETS_DB lets a test run (or a throwaway sandbox) point at its own
// database file instead of the real one. Unset everywhere else, so normal
// runs are unchanged.
const DB_FILE = process.env.TICKETS_DB
    ? path.resolve(process.env.TICKETS_DB)
    : path.join(__dirname, 'tickets.db');

export const db = new Database(DB_FILE);

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

// ── Schema ────────────────────────────────────────────────────────────────────

db.exec(`
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password TEXT,
    emailVerified INTEGER DEFAULT 0,
    verifyToken TEXT,
    createdAt TEXT
);

CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    name TEXT,
    time TEXT,
    endTime TEXT,
    color TEXT,
    imageUrl TEXT,
    scannerPin TEXT,
    location TEXT,
    allowReentry INTEGER DEFAULT 0,
    capacity INTEGER,
    displayToken TEXT,
    reminderEnabled INTEGER DEFAULT 0,
    reminderMessage TEXT,
    reminderHoursBefore INTEGER DEFAULT 24,
    reminderSentAt TEXT,
    customFields TEXT,
    createdAt TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    token TEXT UNIQUE,
    registrationId TEXT,
    name TEXT,
    firstName TEXT,
    lastName TEXT,
    email TEXT,
    customFields TEXT,
    used_at TEXT,
    reentry_status TEXT,
    passHash TEXT,
    updated_at TEXT,
    created_at TEXT,
    wallet_downloaded_at TEXT,
    confirmation_sent_at TEXT
);

CREATE TABLE IF NOT EXISTS sheetLinks (
    id TEXT PRIMARY KEY,
    token TEXT UNIQUE,
    spreadsheetId TEXT,
    sheetName TEXT,
    eventId TEXT,
    createdAt TEXT
);

CREATE TABLE IF NOT EXISTS sheetAccess (
    id TEXT PRIMARY KEY,
    userId TEXT,
    sheetLinkId TEXT,
    claimedAt TEXT,
    permission TEXT DEFAULT 'view'
);

CREATE TABLE IF NOT EXISTS walletDevices (
    id TEXT PRIMARY KEY,
    deviceId TEXT,
    passTypeId TEXT,
    serialNumber TEXT,
    pushToken TEXT,
    registeredAt TEXT
);

-- A tiny tombstone for tickets deleted while their Apple Wallet pass may
-- still be on someone's phone. The wallet web-service routes (walletAuth,
-- GET /passes/:serial) fall back to this once the real tickets row is gone,
-- so they can keep answering the device with a voided pass instead of a 401
-- — Apple has no remote-delete API, so this is the closest a deleted ticket
-- gets to disappearing: greyed out, void, no barcode.
CREATE TABLE IF NOT EXISTS voidedTickets (
    token TEXT PRIMARY KEY,
    ticketId TEXT,
    name TEXT,
    eventName TEXT,
    eventColor TEXT,
    voidedAt TEXT
);

CREATE TABLE IF NOT EXISTS pushDevices (
    id TEXT PRIMARY KEY,
    userId TEXT,
    token TEXT UNIQUE,
    createdAt TEXT,
    lastSeenAt TEXT
);

CREATE TABLE IF NOT EXISTS pushSubscriptions (
    id TEXT PRIMARY KEY,
    userId TEXT,
    eventId TEXT,
    enabled INTEGER DEFAULT 1,
    createdAt TEXT,
    updatedAt TEXT
);

CREATE TABLE IF NOT EXISTS passwordResetTokens (
    id TEXT PRIMARY KEY,
    userId TEXT,
    tokenHash TEXT UNIQUE,
    expiresAt TEXT,
    createdAt TEXT
);

CREATE INDEX IF NOT EXISTS idx_tickets_token ON tickets(token);
CREATE INDEX IF NOT EXISTS idx_tickets_registrationId ON tickets(registrationId);
CREATE INDEX IF NOT EXISTS idx_tickets_eventId ON tickets(eventId);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_events_userId ON events(userId);
CREATE INDEX IF NOT EXISTS idx_events_displayToken ON events(displayToken);
CREATE INDEX IF NOT EXISTS idx_walletDevices_serial ON walletDevices(serialNumber);
CREATE INDEX IF NOT EXISTS idx_walletDevices_deviceId ON walletDevices(deviceId);
CREATE INDEX IF NOT EXISTS idx_pushSubs_userEvent ON pushSubscriptions(userId, eventId);
CREATE INDEX IF NOT EXISTS idx_sheetLinks_eventId ON sheetLinks(eventId);
CREATE INDEX IF NOT EXISTS idx_sheetAccess_linkId ON sheetAccess(sheetLinkId);
CREATE INDEX IF NOT EXISTS idx_sheetAccess_userId ON sheetAccess(userId);

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    sessionId TEXT UNIQUE,
    eventId TEXT,
    registrationId TEXT,
    buyerName TEXT,
    buyerEmail TEXT,
    amount INTEGER,
    currency TEXT DEFAULT 'usd',
    status TEXT DEFAULT 'pending',
    createdAt TEXT,
    fulfilledAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_sessionId ON orders(sessionId);
CREATE INDEX IF NOT EXISTS idx_orders_eventId ON orders(eventId);

CREATE TABLE IF NOT EXISTS auditLog (
    id TEXT PRIMARY KEY,
    userId TEXT,
    userEmail TEXT,
    eventId TEXT,
    action TEXT NOT NULL,
    details TEXT,
    ip TEXT,
    createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auditLog_eventId ON auditLog(eventId);
CREATE INDEX IF NOT EXISTS idx_auditLog_userId ON auditLog(userId);
CREATE INDEX IF NOT EXISTS idx_auditLog_createdAt ON auditLog(createdAt);

CREATE TABLE IF NOT EXISTS discountCodes (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    code TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'percent',
    value INTEGER NOT NULL,
    maxUses INTEGER,
    usedCount INTEGER DEFAULT 0,
    expiresAt TEXT,
    active INTEGER DEFAULT 1,
    createdAt TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_discountCodes_event_code ON discountCodes(eventId, code);

CREATE TABLE IF NOT EXISTS waitlist (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    name TEXT,
    email TEXT NOT NULL,
    customFields TEXT,
    status TEXT NOT NULL DEFAULT 'waiting',
    createdAt TEXT NOT NULL,
    notifiedAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_waitlist_eventId ON waitlist(eventId);
CREATE UNIQUE INDEX IF NOT EXISTS idx_waitlist_event_email ON waitlist(eventId, email);

-- Seat holds: a short-lived claim on a spot, taken when someone opens the
-- public registration form for a capacity-limited event and released when they
-- finish, cancel, or run out of time. Without these, capacity is only checked
-- at submit — so ten people can fill in the form for four spots and six of
-- them get "sold out" after typing everything in, and on a paid event all ten
-- can reach Stripe and pay, because the webhook issues tickets without
-- re-checking capacity.
CREATE TABLE IF NOT EXISTS seatHolds (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    -- active: occupying a seat. consumed: became a real ticket. released:
    -- given back. Only 'active' rows that haven't expired count toward capacity.
    status TEXT NOT NULL DEFAULT 'active',
    sessionId TEXT,
    createdAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seatHolds_eventId ON seatHolds(eventId);
CREATE INDEX IF NOT EXISTS idx_seatHolds_token ON seatHolds(token);
CREATE INDEX IF NOT EXISTS idx_seatHolds_sessionId ON seatHolds(sessionId);

-- No-login scanner access: anyone holding the token can scan/check in tickets
-- for exactly this one event (nothing else — no dashboard, no other events).
-- Multiple links per event so each staffer/device can be named and revoked
-- independently, rather than everyone sharing one link/credential.
CREATE TABLE IF NOT EXISTS scannerLinks (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    createdBy TEXT,
    createdAt TEXT NOT NULL,
    lastUsedAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_scannerLinks_token ON scannerLinks(token);
CREATE INDEX IF NOT EXISTS idx_scannerLinks_eventId ON scannerLinks(eventId);

-- Keys for the public HTTP API. Scoped to exactly one event, so a leaked key
-- can never reach a second one, and carrying a subset of the capabilities the
-- person who created it holds on that event. Only the SHA-256 of the secret is
-- stored: the key itself is shown once, at creation, and is unrecoverable
-- afterwards. The prefix column is the visible first characters, kept purely
-- so a key can be recognised in a list without revealing it.
CREATE TABLE IF NOT EXISTS apiKeys (
    id TEXT PRIMARY KEY,
    eventId TEXT NOT NULL,
    userId TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    prefix TEXT NOT NULL,
    keyHash TEXT UNIQUE NOT NULL,
    scopes TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    lastUsedAt TEXT,
    revokedAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_apiKeys_keyHash ON apiKeys(keyHash);
CREATE INDEX IF NOT EXISTS idx_apiKeys_eventId ON apiKeys(eventId);
`);

// ── Column migrations ─────────────────────────────────────────────────────────
try { db.exec(`ALTER TABLE events ADD COLUMN allowPublicRegistration INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN ticketPrice INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN atDoorEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN paymentIntentId TEXT`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN channel TEXT DEFAULT 'online'`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_paymentIntentId ON orders(paymentIntentId)`); } catch {}
try { db.exec(`ALTER TABLE sheetLinks ADD COLUMN apiKey TEXT`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN discountCodeId TEXT`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN discountAmount INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN refundedAt TEXT`); } catch {}
try { db.exec(`ALTER TABLE orders ADD COLUMN refundAmount INTEGER`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN waitlistEnabled INTEGER DEFAULT 0`); } catch {}
// Per-collaborator capability list (JSON array of capability keys). NULL means
// the grant predates granular permissions — the server derives the capability
// set from the older `permission` column ('view' or 'full') instead, so every
// existing share keeps behaving exactly as it did before this column existed.
try { db.exec(`ALTER TABLE sheetAccess ADD COLUMN capabilities TEXT`); } catch {}
// Who granted this access, for the "shared by" line in the access list.
try { db.exec(`ALTER TABLE sheetAccess ADD COLUMN grantedBy TEXT`); } catch {}
// 1 = a grant the admin gave themselves silently: it works everywhere (rooms
// list, phone app, capabilities) but is left out of every sharing list, count
// and copy that other people can see.
try { db.exec(`ALTER TABLE sheetAccess ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`); } catch {}
// Visual theme for the public registration page (see REGISTRATION_THEMES in
// server.js). NULL means the default.
try { db.exec(`ALTER TABLE events ADD COLUMN theme TEXT`); } catch {}
// Signup limits for public registration. Defaults preserve the old behaviour:
// one person could register any number of people, from any device, with any
// email — including one already used.
try { db.exec(`ALTER TABLE events ADD COLUMN allowMultipleRegistrations INTEGER DEFAULT 1`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN oneRegistrationPerDevice INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN blockDuplicateEmails INTEGER DEFAULT 0`); } catch {}
// Shuttle linking: lets an external system (a linked shuttle/bus app room)
// read-only check tickets for this event via /api/ticket-check, using the
// same ticket the rider already has — without ever touching used_at. Only
// meant for events whose tickets are exclusively for shuttle use; never
// enable on an event whose tickets are also scanned at a door by /api/validate,
// since "boarded the bus" and "entered the venue" need to stay independent.
try { db.exec(`ALTER TABLE events ADD COLUMN shuttleLinkEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN walletLockScreenEnabled INTEGER DEFAULT 1`); } catch {}
// Per-event ticket email layout, stored as the JSON block document the
// dashboard's email editor produces. NULL means "never customised" and the
// built-in default template is used, so existing events keep their current
// emails untouched.
try { db.exec(`ALTER TABLE events ADD COLUMN emailTemplate TEXT`); } catch {}
// Independent layout for giveaway winner notifications, same shape as
// emailTemplate. NULL means "not customised" — the winner email mirrors
// whatever the ticket email currently is until an organiser diverges it.
try { db.exec(`ALTER TABLE events ADD COLUMN winnerEmailTemplate TEXT`); } catch {}
// IANA zone the event physically happens in (e.g. America/New_York). Times are
// stored as true UTC instants; this is what they get rendered back into. NULL
// falls back to DEFAULT_EVENT_TIMEZONE — without it every render used the
// server's zone, which is UTC in production.
try { db.exec(`ALTER TABLE events ADD COLUMN timezone TEXT`); } catch {}
// Default for whether admin-issued tickets (manual add, CSV import, Google
// Sheets import, edits) send a confirmation email. Doesn't affect public
// self-registration, checkout receipts, or waitlist notifications — those
// stay on regardless, since they're the only confirmation the person gets.
try { db.exec(`ALTER TABLE events ADD COLUMN skipConfirmationEmails INTEGER DEFAULT 0`); } catch {}
// Per-source confirmation-email policy, superseding the single
// skipConfirmationEmails flag (which only ever covered staff-issued tickets and
// left the organiser no way to silence public sign-ups). JSON so adding a
// source never needs another migration. NULL means "never configured" — see
// eventEmailPolicy() in server.js, which falls back to the old flag so existing
// events keep behaving exactly as they did.
try { db.exec(`ALTER TABLE events ADD COLUMN emailPolicy TEXT`); } catch {}
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS ticketScans (
            id TEXT PRIMARY KEY,
            ticketId TEXT NOT NULL,
            eventId TEXT NOT NULL,
            scannedAt TEXT NOT NULL,
            source TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_ticketScans_ticketId ON ticketScans(ticketId);
        CREATE INDEX IF NOT EXISTS idx_ticketScans_eventId ON ticketScans(eventId);
    `);
} catch {}

// Optional TOTP-based two-factor auth. totpPendingSecret is separate from
// totpSecret so an abandoned setup (scanned QR but never entered a code)
// never half-enables 2FA on the account.
try { db.exec(`ALTER TABLE users ADD COLUMN totpSecret TEXT`); } catch {}
try { db.exec(`ALTER TABLE users ADD COLUMN totpEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE users ADD COLUMN totpPendingSecret TEXT`); } catch {}
try { db.exec(`ALTER TABLE users ADD COLUMN backupCodes TEXT`); } catch {}
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS trustedDevices (
            id TEXT PRIMARY KEY,
            userId TEXT NOT NULL,
            tokenHash TEXT NOT NULL,
            label TEXT,
            createdAt TEXT NOT NULL,
            lastUsedAt TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_trustedDevices_userId ON trustedDevices(userId);
        CREATE INDEX IF NOT EXISTS idx_trustedDevices_tokenHash ON trustedDevices(tokenHash);
    `);
} catch {}

// Reserved-spot claims: when a waitlist entry for a PAID event is promoted,
// it gets a claimToken + claimExpiresAt instead of converting immediately —
// the capacity check treats an active (non-expired, unclaimed) reservation
// as an occupied seat, so the promoted person's spot can't be lost to a
// regular registrant in the meantime, and the hold naturally lapses if they
// never complete checkout, without needing a cron job.
try { db.exec(`ALTER TABLE waitlist ADD COLUMN claimToken TEXT`); } catch {}
try { db.exec(`ALTER TABLE waitlist ADD COLUMN claimExpiresAt TEXT`); } catch {}

// How long a promoted claim stays open before the auto-promote sweep (below)
// gives up on it and offers the seat to the next person in line. Per-event so
// an organiser running a fast-turnaround door event can shorten it from the
// 48h default.
try { db.exec(`ALTER TABLE events ADD COLUMN waitlistClaimHours INTEGER DEFAULT 48`); } catch {}

// Stable per-event link for the live giveaway pot/spinner — mirrors
// events.displayToken (lazy-created, never changes) so re-presenting mid-event
// never orphans whatever's already on the venue screen. See giveawayChannels/
// giveawayRoomState in server.js.
try { db.exec(`ALTER TABLE events ADD COLUMN giveawayToken TEXT`); } catch {}

// Persistent scanner history/labels/chat — scannerRegistry in server.js is
// in-memory only (lost on restart, and only ever holds the single latest
// scan result), so none of this could outlive a server restart or answer
// "what has this scanner been doing." Keyed by pairToken, which is a
// per-device value stored client-side (@AppStorage / localStorage) that
// outlives app/server restarts on the same physical device, not any DB row.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS scannerActivity (
            id TEXT PRIMARY KEY,
            pairToken TEXT NOT NULL,
            eventId TEXT,
            type TEXT NOT NULL,      -- 'scan' | 'online' | 'offline'
            status TEXT,             -- scan result status, when type='scan'
            name TEXT,               -- attendee name, when type='scan'
            registrationId TEXT,
            createdAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scannerActivity_pairToken ON scannerActivity(pairToken, createdAt);

        CREATE TABLE IF NOT EXISTS scannerLabels (
            pairToken TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            updatedAt TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS scannerMessages (
            id TEXT PRIMARY KEY,
            pairToken TEXT NOT NULL,
            eventId TEXT,
            direction TEXT NOT NULL, -- 'to_scanner' | 'from_scanner'
            text TEXT NOT NULL,
            byUserId TEXT,           -- set on 'to_scanner' messages
            createdAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scannerMessages_pairToken ON scannerMessages(pairToken, createdAt);
    `);
} catch {}

// A hard cutoff after which any not-yet-checked-in ticket for this event
// stops working — the scanner refuses it, and the Apple Wallet pass is
// voided (QR removed, shown as expired) the same way a deleted ticket's
// pass is. Independent of the event's own time/endTime, since an organiser
// may want tickets to die well before or after the event itself (e.g. a
// same-day giveaway where an unclaimed QR is worthless by midnight). NULL
// means tickets never expire on their own.
try { db.exec(`ALTER TABLE events ADD COLUMN ticketExpiresAt TEXT`); } catch {}
// How many not-yet-checked-in tickets the cutoff above actually expires, and
// in what order — see ticketsEligibleForExpiry() in server.js. NULL limit
// means "expire everyone past the cutoff", the original all-or-nothing
// behavior, so every event predating this stays exactly as it was. A limit
// is a running cap on how many tickets this event has ever had expired (any
// source — cutoff, sweep, or a manual per-ticket expire all count toward
// it), not "expire N more every time the sweep ticks".
try { db.exec(`ALTER TABLE events ADD COLUMN ticketExpiryLimit INTEGER`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN ticketExpiryOrder TEXT DEFAULT 'oldest'`); } catch {}

// Governs which not-yet-used tickets ticketsEligibleForExpiry() (server.js)
// treats as fair game once the cutoff above is reached:
//   'freeSeatsOnly'     (default) — only expires tickets when doing so would
//                        hand a freed seat to someone: waitlist enabled, at
//                        least one person actually waiting, event sold out.
//                        The original, narrow behavior every event predating
//                        this column keeps.
//   'ifWaitlistEnabled' — expires every not-yet-checked-in ticket at the
//                        cutoff as soon as the waitlist feature is turned on
//                        for this event, whether or not anyone is currently
//                        waiting or the event is full.
//   'always'            — hard cutoff: expires every not-yet-checked-in
//                        ticket the moment it's reached, waitlist or not.
// ticketExpiryLimit/Order still apply on top of whichever set gets selected.
try { db.exec(`ALTER TABLE events ADD COLUMN ticketExpiryMode TEXT DEFAULT 'freeSeatsOnly'`); } catch {}

// Whether an expiring ticket (cutoff sweep, or a manual/bulk expire) hands its
// freed seat to the next waitlist entry — see expireTicket() in server.js.
// Defaults to 1 (the original behavior, the whole reason the cutoff exists)
// so every event predating this column is unaffected; an organiser can turn
// it off when the cutoff is just meant to kill unused QR codes at day's end
// rather than start seating more people.
try { db.exec(`ALTER TABLE events ADD COLUMN ticketExpiryPromotesWaitlist INTEGER DEFAULT 1`); } catch {}

// Superseded by waitlistEmailTemplate below (the full block editor) — column
// kept so a value someone already set doesn't just vanish, but nothing reads
// it anymore.
try { db.exec(`ALTER TABLE events ADD COLUMN waitlistMessage TEXT`); } catch {}
// Per-event waitlist-join email layout, same block-document shape as
// emailTemplate. NULL means "never customised" — DEFAULT_WAITLIST_EMAIL_TEMPLATE
// is used, so existing events keep their current waitlist email untouched.
try { db.exec(`ALTER TABLE events ADD COLUMN waitlistEmailTemplate TEXT`); } catch {}
// Layout for the "a spot is available" email sent when a paid event's
// waitlist entry is promoted (see promoteWaitlistEntry in server.js). Same
// block-document shape as the others; NULL means the built-in default is
// used. Previously this email was hardcoded HTML with no organiser control
// at all — the one waitlist-adjacent email the block editor didn't reach.
try { db.exec(`ALTER TABLE events ADD COLUMN waitlistClaimEmailTemplate TEXT`); } catch {}

// When a single ticket was expired — either by the organiser directly, or
// by the sweep that watches events.ticketExpiresAt (see server.js). This is
// the one source of truth isTicketExpired() checks; the event-level cutoff
// is only the trigger that decides when to stamp this column, not something
// checked at scan time itself. NULL means never expired. Set only on a
// not-yet-used ticket — used_at already answers "did this ticket do its job".
try { db.exec(`ALTER TABLE tickets ADD COLUMN expiredAt TEXT`); } catch {}

// Scanning a scanner-link QR while signed in grants that account standing
// "scanner" access to the event — it shows up in Your Events from then on,
// not just for that one device/session. Deliberately separate from
// sheetAccess (that's tied to the Google Sheets integration, which a
// scanner link has nothing to do with). Scanner access is intentionally
// weaker than a 'full' sheetAccess grant — it lets someone scan/check
// people in but not undo a check-in or manage the event.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS scannerAccess (
            id TEXT PRIMARY KEY,
            userId TEXT NOT NULL,
            eventId TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            UNIQUE(userId, eventId)
        );
        CREATE INDEX IF NOT EXISTS idx_scannerAccess_userId ON scannerAccess(userId);
        CREATE INDEX IF NOT EXISTS idx_scannerAccess_eventId ON scannerAccess(eventId);
    `);
} catch {}

// Sheet watcher: the server polls a link-shared Google Sheet (a form's
// response sheet) and issues tickets for new rows whose trigger column
// contains the configured option — the no-code alternative to the Apps
// Script snippet. One watcher per event. `config` is a JSON blob of the
// column mapping so adding mapping options never needs a migration.
// sheetWatcherSeen records rows already processed (or intentionally
// skipped at connect time) so a row is never double-issued.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS sheetWatchers (
            id TEXT PRIMARY KEY,
            eventId TEXT UNIQUE NOT NULL,
            url TEXT NOT NULL,
            csvUrl TEXT NOT NULL,
            config TEXT NOT NULL,
            intervalMinutes INTEGER DEFAULT 2,
            enabled INTEGER DEFAULT 1,
            lastPolledAt TEXT,
            lastError TEXT,
            issuedCount INTEGER DEFAULT 0,
            createdAt TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sheetWatcherSeen (
            eventId TEXT NOT NULL,
            seenKey TEXT NOT NULL,
            processedAt TEXT NOT NULL,
            PRIMARY KEY (eventId, seenKey)
        );
    `);
} catch {}

// sheetWatcherSeen used to be keyed by sheetWatchers.id — the specific
// connection instance — rather than the event itself. That meant every
// disconnect+reconnect (a fresh watcher row, a fresh id) started this
// table over from nothing: the connect-time "skip existing rows" sweep
// would re-run against the *whole* sheet again, and anyone whose row
// already existed at that moment — including someone who'd already been
// correctly skipped, or worse, already issued a ticket under the old
// watcher id — looked brand new again. Re-keying by the event's own id,
// which never changes across any number of reconnects to the same event,
// is what actually makes "ignore rows already in the sheet" permanent
// instead of something a reconnect quietly undoes.
try { db.exec(`ALTER TABLE sheetWatcherSeen RENAME COLUMN watcherId TO eventId`); } catch {}
// One-time data fix for rows written before the rename above: their
// eventId column still holds the old connection-instance watcher id, not
// the event id. Only touches rows whose value currently matches a live
// watcher's id — an already-migrated row holds a real event id, which
// never collides with a watcher id, so this is safe to run on every boot.
try {
    db.exec(`
        UPDATE sheetWatcherSeen
        SET eventId = (SELECT eventId FROM sheetWatchers WHERE sheetWatchers.id = sheetWatcherSeen.eventId)
        WHERE eventId IN (SELECT id FROM sheetWatchers)
    `);
} catch {}

// Boost sync: a temporary window during which the watcher polls every few
// seconds instead of every few minutes, for the handful of minutes when a
// whole room is filling the form in at once. boostUntil is an absolute time
// so the boost expires on its own — a forgotten one can't keep hammering
// Google forever, and a server restart doesn't lose or extend it.
try { db.exec(`ALTER TABLE sheetWatchers ADD COLUMN boostUntil TEXT`); } catch {}
try { db.exec(`ALTER TABLE sheetWatchers ADD COLUMN boostSeconds INTEGER DEFAULT 5`); } catch {}
// When a confirmation email carrying this ticket was actually sent (first
// send only — see setConfirmationSent). Existing rows predate this column
// and there's no way to know after the fact whether their email went out, so
// on the migration that adds it they're backfilled to created_at — the same
// "assume it was sent" behaviour the dashboard's Sent/Opened badge already
// had. Only rows created from here on can genuinely be NULL (never sent).
{
    let addedConfirmationSentAt = false;
    try { db.exec(`ALTER TABLE tickets ADD COLUMN confirmation_sent_at TEXT`); addedConfirmationSentAt = true; } catch {}
    if (addedConfirmationSentAt) {
        db.exec(`UPDATE tickets SET confirmation_sent_at = created_at WHERE confirmation_sent_at IS NULL`);
    }
}
// How long a scan result stays full-screen before the scanner returns to
// ready, in milliseconds. NULL means "no event-level policy" — each
// scanner (web or iOS) falls back to its own local per-device preference.
// Setting this from the dashboard overrides that for every scanner working
// this event, so door staff can't drift out of sync with each other.
try { db.exec(`ALTER TABLE events ADD COLUMN scanResultDurationMs INTEGER`); } catch {}

// Self-service ticket returns — an attendee who finds they can't come giving
// their own ticket back, instead of the organiser having to expire it for
// them. Off by default, so an event that never opts in behaves exactly as it
// did before. `ticketReturnRefund` only means anything on a paid event:
// 'none' releases the seat and leaves the money alone, 'auto' issues the full
// Stripe refund at the moment of return. There is deliberately no approval
// queue in between — the organiser makes that choice once, here, rather than
// per return.
//
// The cutoff closes returns that long before the event starts, and is stored
// in minutes so every unit an organiser might pick — "30 minutes", "2 days",
// "1 week" — is one comparable number rather than a rounded-off count of
// hours. `ticketReturnCutoffUnit` records only which unit they typed it in,
// so the dashboard can show "2 days" back rather than "2880 minutes"; it
// never takes part in the comparison itself. 0 minutes (the default) leaves
// returns open right up to the start time.
try { db.exec(`ALTER TABLE events ADD COLUMN ticketReturnsEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN ticketReturnRefund TEXT DEFAULT 'none'`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN ticketReturnCutoffMinutes INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN ticketReturnCutoffUnit TEXT DEFAULT 'hours'`); } catch {}

// Stamped alongside expiredAt when the *attendee* handed the ticket back,
// rather than the organiser expiring it. A return is an expiry with a
// different author, so everything that already keys off expiredAt — capacity
// accounting via countActiveByEventId, the door scan's refusal in
// isTicketExpired(), the voided Wallet pass — needs no change at all. This
// column exists only to record who did it, so the dashboard, the audit log
// and the attendee's own page can tell the two apart.
try { db.exec(`ALTER TABLE tickets ADD COLUMN returnedAt TEXT`); } catch {}

// Recorded giveaway wins — one row per draw, kept even after the pool resets
// or the page reloads, so "who won" survives the operator closing the tab
// mid-event and doubles as the "won" status shown against the registration's
// ticket elsewhere in the app (checkin.html). registrationId is not unique:
// the same person can legitimately win more than once across separate draws.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS giveawayWinners (
            id TEXT PRIMARY KEY,
            eventId TEXT NOT NULL,
            registrationId TEXT NOT NULL,
            name TEXT,
            email TEXT,
            prizeLabel TEXT,
            emailedAt TEXT,
            createdAt TEXT NOT NULL,
            createdBy TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_giveawayWinners_eventId ON giveawayWinners(eventId);
        CREATE INDEX IF NOT EXISTS idx_giveawayWinners_registrationId ON giveawayWinners(registrationId);
    `);
} catch {}

// One shared thread per event/room — every scanner (web or iOS) working it
// plus whoever has the monitor open, rather than the admin<->scanner 1:1
// DMs in scannerMessages above. Off by default (`roomChatEnabled`) like the
// other per-event opt-ins, so an existing event's door staff don't suddenly
// see a new chat surface nobody asked for.
try { db.exec(`ALTER TABLE events ADD COLUMN roomChatEnabled INTEGER DEFAULT 0`); } catch {}

// Offline backup for scanners (web + iOS). When on, every scanner working the
// event keeps a local copy of the ticket list (hashed tokens, never the raw
// ones — see /api/event/:id/offline-snapshot) and falls back to it when
// /api/validate hasn't answered within offlineFallbackMs. Check-ins made
// against the copy are queued on the device and replayed through
// /api/event/:id/offline-sync once the connection is back. Off by default.
try { db.exec(`ALTER TABLE events ADD COLUMN offlineBackupEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN offlineFallbackMs INTEGER`); } catch {}

// Ticket by text message. When an event has smsEnabled, its public form shows
// an optional "Text me my ticket" phone field; a number entered there is kept
// on the tickets (E.164, US only) and a text with a link to the ticket goes
// out once it's issued. Off by default, and only offered at all when the
// server has Twilio configured (sms.js).
try { db.exec(`ALTER TABLE events ADD COLUMN smsEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE tickets ADD COLUMN phone TEXT`); } catch {}
try { db.exec(`ALTER TABLE tickets ADD COLUMN sms_sent_at TEXT`); } catch {}
// Ticket transfers: an attendee handing their own ticket to someone else (a new
// name, email, QR token and registration). Off per event until the organiser
// turns it on. transferredAt marks a ticket that has changed hands at least once.
try { db.exec(`ALTER TABLE events ADD COLUMN ticketTransfersEnabled INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE tickets ADD COLUMN transferredAt TEXT`); } catch {}
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS roomMessages (
            id TEXT PRIMARY KEY,
            eventId TEXT NOT NULL,
            pairToken TEXT,           -- sending scanner; NULL when senderType='monitor'
            senderType TEXT NOT NULL, -- 'scanner' | 'monitor'
            senderName TEXT NOT NULL, -- snapshot at send time (device/admin label can change later)
            byUserId TEXT,            -- set when senderType='monitor'
            text TEXT NOT NULL,
            createdAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_roomMessages_eventId ON roomMessages(eventId, createdAt);
    `);
} catch {}
// Deletion is archive-then-purge: deleting an event (or an account, which deletes its
// events) removes everything from the live tables at once, keeps a JSON snapshot here,
// and purgeExpiredDeletions() erases the snapshot plus the event's audit history 90
// days later. See archiveEvent() below and privacy.html's Data Retention section.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS deletedEvents (
            eventId TEXT PRIMARY KEY,
            userId TEXT,               -- owner at deletion time
            name TEXT,
            deletedAt TEXT NOT NULL,
            deletedBy TEXT,            -- userId who deleted it (NULL for the legacy backfill)
            snapshot TEXT NOT NULL     -- JSON: { event, tickets, waitlist, orders, ... }
        );
        CREATE INDEX IF NOT EXISTS idx_deletedEvents_deletedAt ON deletedEvents(deletedAt);
        CREATE TABLE IF NOT EXISTS deletedAccounts (
            userId TEXT PRIMARY KEY,
            email TEXT,
            deletedAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_deletedAccounts_deletedAt ON deletedAccounts(deletedAt);
    `);
} catch {}
// "My Tickets" sign-in links: an attendee types their email, gets a one-time
// link, and following it lets that browser see every ticket issued to that
// address. Only sha256(token) is stored, and a row lives at most
// ATTENDEE_LINK_TTL_MS (see server.js) — expired rows are swept on every new
// request and every redemption, so this never holds more than a handful.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS attendeeLoginTokens (
            tokenHash TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            expiresAt TEXT NOT NULL,
            createdAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_attendeeLoginTokens_email ON attendeeLoginTokens(email);
        CREATE INDEX IF NOT EXISTS idx_tickets_email_lower ON tickets(lower(email));
    `);
} catch {}
// Lets a voided ticket's tombstone be purged with its event. Rows written before this
// column existed stay NULL and are left alone (nothing to tie them to).
try { db.exec(`ALTER TABLE voidedTickets ADD COLUMN eventId TEXT`); } catch {}

// Event groups: a set of events one person attends with a single group pass.
// Each event in a group is still a normal event and each member still holds a
// normal ticket in it (tickets.groupMemberId says whose), so capacity, check-in
// lists, offline backup and the audit log need nothing new. groupMembers.token
// is the pass's QR code and never changes; /api/validate resolves it to the
// member's ticket for whichever event the scanner is set to. passKey records
// what the member's Wallet pass last showed, so the pass sweep can tell when
// the "next event" on it has moved on.
try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS eventGroups (
            id TEXT PRIMARY KEY,
            userId TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT,
            color TEXT,
            registrationOpen INTEGER NOT NULL DEFAULT 1,
            createdAt TEXT,
            updatedAt TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_eventGroups_userId ON eventGroups(userId);
        CREATE TABLE IF NOT EXISTS groupMembers (
            id TEXT PRIMARY KEY,
            groupId TEXT NOT NULL,
            token TEXT UNIQUE NOT NULL,
            name TEXT,
            firstName TEXT,
            lastName TEXT,
            email TEXT,
            source TEXT,
            passKey TEXT,
            createdAt TEXT,
            updatedAt TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_groupMembers_groupId ON groupMembers(groupId);
        CREATE INDEX IF NOT EXISTS idx_groupMembers_email_lower ON groupMembers(lower(email));
    `);
} catch {}
try { db.exec(`ALTER TABLE events ADD COLUMN groupId TEXT`); } catch {}
try { db.exec(`ALTER TABLE tickets ADD COLUMN groupMemberId TEXT`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tickets_groupMemberId ON tickets(groupMemberId)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_events_groupId ON events(groupId)`); } catch {}

// ── One-time migration from db.json ──────────────────────────────────────────

const migrationFlag = path.join(__dirname, 'db-migrated.flag');
const legacyDb = path.join(__dirname, 'db.json');

if (!fs.existsSync(migrationFlag) && fs.existsSync(legacyDb)) {
    console.log('[migration] Starting migration from db.json...');
    try {
        const raw = JSON.parse(fs.readFileSync(legacyDb, 'utf8'));

        const insertUser = db.prepare(`INSERT OR IGNORE INTO users (id, email, password, emailVerified, verifyToken, createdAt) VALUES (?,?,?,?,?,?)`);
        const insertEvent = db.prepare(`INSERT OR IGNORE INTO events (id, userId, name, time, endTime, color, imageUrl, scannerPin, location, allowReentry, capacity, displayToken, reminderEnabled, reminderMessage, reminderHoursBefore, reminderSentAt, customFields, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        const insertTicket = db.prepare(`INSERT OR IGNORE INTO tickets (id, eventId, token, registrationId, name, firstName, lastName, email, customFields, used_at, reentry_status, passHash, updated_at, created_at, wallet_downloaded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        const insertSheetLink = db.prepare(`INSERT OR IGNORE INTO sheetLinks (id, token, spreadsheetId, sheetName, eventId, createdAt) VALUES (?,?,?,?,?,?)`);
        const insertSheetAccess = db.prepare(`INSERT OR IGNORE INTO sheetAccess (id, userId, sheetLinkId, claimedAt, permission) VALUES (?,?,?,?,?)`);
        const insertWalletDevice = db.prepare(`INSERT OR IGNORE INTO walletDevices (id, deviceId, passTypeId, serialNumber, pushToken, registeredAt) VALUES (?,?,?,?,?,?)`);
        const insertPushDevice = db.prepare(`INSERT OR IGNORE INTO pushDevices (id, userId, token, createdAt, lastSeenAt) VALUES (?,?,?,?,?)`);
        const insertPushSub = db.prepare(`INSERT OR IGNORE INTO pushSubscriptions (id, userId, eventId, enabled, createdAt, updatedAt) VALUES (?,?,?,?,?,?)`);
        const insertPwdToken = db.prepare(`INSERT OR IGNORE INTO passwordResetTokens (id, userId, tokenHash, expiresAt, createdAt) VALUES (?,?,?,?,?)`);

        const migrate = db.transaction(() => {
            let counts = {};

            counts.users = 0;
            for (const u of (raw.users || [])) {
                insertUser.run(u.id, u.email, u.password, u.emailVerified ? 1 : 0, u.verifyToken || null, u.createdAt || null);
                counts.users++;
            }

            counts.events = 0;
            for (const e of (raw.events || [])) {
                insertEvent.run(
                    e.id, e.userId, e.name, e.time, e.endTime || null, e.color || null,
                    e.imageUrl || null, e.scannerPin || null,
                    e.location ? JSON.stringify(e.location) : null,
                    e.allowReentry ? 1 : 0, e.capacity || null, e.displayToken || null,
                    e.reminderEnabled ? 1 : 0, e.reminderMessage || null,
                    e.reminderHoursBefore ?? 24, e.reminderSentAt || null,
                    e.customFields ? JSON.stringify(e.customFields) : null,
                    e.createdAt || null
                );
                counts.events++;
            }

            counts.tickets = 0;
            for (const t of (raw.tickets || [])) {
                insertTicket.run(
                    t.id, t.eventId, t.token, t.registrationId || null,
                    t.name || null, t.firstName || null, t.lastName || null, t.email || null,
                    t.customFields ? JSON.stringify(t.customFields) : null,
                    t.used_at || null, t.reentry_status || null, t.passHash || null,
                    t.updated_at || null, t.created_at || null,
                    t.wallet_downloaded_at || null
                );
                counts.tickets++;
            }

            counts.sheetLinks = 0;
            for (const l of (raw.sheetLinks || [])) {
                insertSheetLink.run(l.id, l.token, l.spreadsheetId, l.sheetName || null, l.eventId || null, l.createdAt || null);
                counts.sheetLinks++;
            }

            counts.sheetAccess = 0;
            for (const a of (raw.sheetAccess || [])) {
                insertSheetAccess.run(a.id, a.userId, a.sheetLinkId, a.claimedAt || null, a.permission || 'view');
                counts.sheetAccess++;
            }

            counts.walletDevices = 0;
            for (const d of (raw.walletDevices || [])) {
                insertWalletDevice.run(d.id, d.deviceId, d.passTypeId || null, d.serialNumber, d.pushToken, d.registeredAt || null);
                counts.walletDevices++;
            }

            counts.pushDevices = 0;
            for (const d of (raw.pushDevices || [])) {
                insertPushDevice.run(d.id, d.userId, d.token, d.createdAt || null, d.lastSeenAt || null);
                counts.pushDevices++;
            }

            counts.pushSubscriptions = 0;
            for (const s of (raw.pushSubscriptions || [])) {
                insertPushSub.run(s.id, s.userId, s.eventId, s.enabled ? 1 : 0, s.createdAt || null, s.updatedAt || null);
                counts.pushSubscriptions++;
            }

            counts.passwordResetTokens = 0;
            for (const t of (raw.passwordResetTokens || [])) {
                insertPwdToken.run(t.id, t.userId, t.tokenHash, t.expiresAt, t.createdAt || null);
                counts.passwordResetTokens++;
            }

            return counts;
        });

        const counts = migrate();
        fs.writeFileSync(migrationFlag, new Date().toISOString());
        console.log(`[migration] Complete — tickets: ${counts.tickets}, users: ${counts.users}, events: ${counts.events}, sheetLinks: ${counts.sheetLinks}, walletDevices: ${counts.walletDevices}`);
    } catch (err) {
        console.error('[migration] FAILED:', err.message);
        console.error('[migration] db.json is intact — fix the error and restart to retry');
        process.exit(1);
    }
}

// ── Row-to-object converters ───────────────────────────────────────────────────

export function rowToTicket(row) {
    if (!row) return null;
    return {
        ...row,
        customFields: row.customFields ? JSON.parse(row.customFields) : {},
    };
}

// Events saved without a location used to get the literal string 'Venue' as
// their location name, which then read as a real venue everywhere downstream —
// tickets, wallet passes, the public registration page. The write paths no
// longer do this, but those rows are still in the database, so strip the
// placeholder on the way out instead of rewriting people's data. A name an
// organiser actually typed is left alone.
function normalizeEventLocation(location) {
    if (!location) return location;
    if (typeof location.name === 'string' && location.name.trim().toLowerCase() === 'venue') {
        return { ...location, name: '' };
    }
    return location;
}

export function rowToEvent(row) {
    if (!row) return null;
    return {
        ...row,
        location: normalizeEventLocation(row.location ? JSON.parse(row.location) : null),
        allowReentry: !!row.allowReentry,
        allowPublicRegistration: !!row.allowPublicRegistration,
        ticketPrice: row.ticketPrice || 0,
        atDoorEnabled: !!row.atDoorEnabled,
        reminderEnabled: !!row.reminderEnabled,
        waitlistEnabled: !!row.waitlistEnabled,
        // Default to the historical behaviour when the column predates this:
        // several registrations per person were always allowed.
        allowMultipleRegistrations: row.allowMultipleRegistrations === null || row.allowMultipleRegistrations === undefined ? true : !!row.allowMultipleRegistrations,
        oneRegistrationPerDevice: !!row.oneRegistrationPerDevice,
        blockDuplicateEmails: !!row.blockDuplicateEmails,
        shuttleLinkEnabled: !!row.shuttleLinkEnabled,
        skipConfirmationEmails: !!row.skipConfirmationEmails,
        waitlistClaimHours: row.waitlistClaimHours ?? 48,
        scanResultDurationMs: row.scanResultDurationMs ?? null,
        ticketExpiryLimit: row.ticketExpiryLimit ?? null,
        ticketExpiryOrder: row.ticketExpiryOrder === 'newest' ? 'newest' : 'oldest',
        ticketExpiryMode: ['freeSeatsOnly', 'ifWaitlistEnabled', 'always'].includes(row.ticketExpiryMode) ? row.ticketExpiryMode : 'freeSeatsOnly',
        ticketReturnsEnabled: !!row.ticketReturnsEnabled,
        roomChatEnabled: !!row.roomChatEnabled,
        offlineBackupEnabled: !!row.offlineBackupEnabled,
        smsEnabled: !!row.smsEnabled,
        ticketTransfersEnabled: !!row.ticketTransfersEnabled,
        // How long a scanner waits on the server before answering from its
        // local copy. NULL (never configured) reads as the default.
        offlineFallbackMs: Math.max(1000, Math.min(15000, parseInt(row.offlineFallbackMs, 10) || 4000)),
        // Anything that isn't the explicit opt-in reads as 'none', so a NULL
        // from before the column existed can never mean "refund automatically".
        ticketReturnRefund: row.ticketReturnRefund === 'auto' ? 'auto' : 'none',
        ticketReturnCutoffMinutes: Math.max(0, parseInt(row.ticketReturnCutoffMinutes, 10) || 0),
        // Display only — which unit the organiser typed the cutoff in. Never
        // consulted when deciding whether the window is open.
        ticketReturnCutoffUnit: ['minutes', 'hours', 'days', 'weeks'].includes(row.ticketReturnCutoffUnit) ? row.ticketReturnCutoffUnit : 'hours',
        ticketExpiryPromotesWaitlist: row.ticketExpiryPromotesWaitlist === null || row.ticketExpiryPromotesWaitlist === undefined ? true : !!row.ticketExpiryPromotesWaitlist,
        emailPolicy: (() => { try { return row.emailPolicy ? JSON.parse(row.emailPolicy) : null; } catch { return null; } })(),
        walletLockScreenEnabled: row.walletLockScreenEnabled === null || row.walletLockScreenEnabled === undefined ? true : !!row.walletLockScreenEnabled,
        emailTemplate: (() => { try { return row.emailTemplate ? JSON.parse(row.emailTemplate) : null; } catch { return null; } })(),
        winnerEmailTemplate: (() => { try { return row.winnerEmailTemplate ? JSON.parse(row.winnerEmailTemplate) : null; } catch { return null; } })(),
        waitlistEmailTemplate: (() => { try { return row.waitlistEmailTemplate ? JSON.parse(row.waitlistEmailTemplate) : null; } catch { return null; } })(),
        waitlistClaimEmailTemplate: (() => { try { return row.waitlistClaimEmailTemplate ? JSON.parse(row.waitlistClaimEmailTemplate) : null; } catch { return null; } })(),
        customFields: row.customFields ? JSON.parse(row.customFields) : null,
    };
}

export function rowToUser(row) {
    if (!row) return null;
    return { ...row, emailVerified: !!row.emailVerified, totpEnabled: !!row.totpEnabled };
}

export function rowToDiscountCode(row) {
    if (!row) return null;
    return { ...row, active: !!row.active };
}

export function rowToWaitlistEntry(row) {
    if (!row) return null;
    return {
        ...row,
        customFields: row.customFields ? JSON.parse(row.customFields) : {},
    };
}

export function rowToGiveawayWinner(row) {
    if (!row) return null;
    return { ...row };
}

// The event columns a duplicate carries over, in one explicit list.
//
// A `SELECT *` copy is the tempting version and the wrong one: it would
// silently clone `displayToken` and `giveawayToken` — live credentials that
// let a door display and a giveaway room subscribe to an event — into a
// second event, so two events would answer to one token. What gets copied
// has to be a decision, not a default, which is what this list is.
//
// Deliberately NOT here, and why:
//   displayToken, giveawayToken  live per-event credentials (above)
//   reminderSentAt               the copy's reminder must still be able to fire
//   ticketExpiresAt              an absolute cutoff pinned to the original's date
//
// `scannerPin` IS in the list, but the caller passes a freshly generated one
// rather than the original's — the column is copied, the value is not.
export const DUPLICABLE_EVENT_COLUMNS = [
    'id', 'userId', 'name', 'time', 'endTime', 'color', 'imageUrl', 'scannerPin',
    'location', 'allowReentry', 'capacity', 'customFields', 'createdAt', 'timezone',
    'allowPublicRegistration', 'ticketPrice', 'atDoorEnabled', 'waitlistEnabled', 'theme',
    'allowMultipleRegistrations', 'oneRegistrationPerDevice', 'blockDuplicateEmails',
    'shuttleLinkEnabled', 'walletLockScreenEnabled', 'emailTemplate', 'winnerEmailTemplate',
    'skipConfirmationEmails', 'emailPolicy', 'waitlistClaimHours',
    'ticketExpiryLimit', 'ticketExpiryOrder', 'ticketExpiryPromotesWaitlist', 'ticketExpiryMode',
    'waitlistMessage', 'waitlistEmailTemplate', 'waitlistClaimEmailTemplate',
    'scanResultDurationMs', 'reminderEnabled', 'reminderMessage', 'reminderHoursBefore',
    'ticketReturnsEnabled', 'ticketReturnRefund', 'ticketReturnCutoffMinutes', 'ticketReturnCutoffUnit',
    'roomChatEnabled', 'offlineBackupEnabled', 'offlineFallbackMs', 'smsEnabled',
    'ticketTransfersEnabled',
];

// ── Prepared statements ────────────────────────────────────────────────────────

export const stmt = {
    users: {
        byId: db.prepare('SELECT * FROM users WHERE id = ?'),
        byEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
        byVerifyToken: db.prepare('SELECT * FROM users WHERE verifyToken = ?'),
        all: db.prepare('SELECT * FROM users'),
        insert: db.prepare(`INSERT INTO users (id, email, password, emailVerified, verifyToken, createdAt) VALUES (?,?,?,?,?,?)`),
        setVerified: db.prepare(`UPDATE users SET emailVerified = 1, verifyToken = NULL WHERE id = ?`),
        setVerifyToken: db.prepare(`UPDATE users SET verifyToken = ? WHERE email = ?`),
        setPassword: db.prepare(`UPDATE users SET password = ? WHERE id = ?`),
        deleteById: db.prepare(`DELETE FROM users WHERE id = ?`),
        setTotpPendingSecret: db.prepare(`UPDATE users SET totpPendingSecret=? WHERE id=?`),
        enableTotp: db.prepare(`UPDATE users SET totpSecret=?, totpEnabled=1, totpPendingSecret=NULL, backupCodes=? WHERE id=?`),
        disableTotp: db.prepare(`UPDATE users SET totpSecret=NULL, totpEnabled=0, totpPendingSecret=NULL, backupCodes=NULL WHERE id=?`),
        setBackupCodes: db.prepare(`UPDATE users SET backupCodes=? WHERE id=?`),
    },
    events: {
        byId: db.prepare('SELECT * FROM events WHERE id = ?'),
        byDisplayToken: db.prepare('SELECT * FROM events WHERE displayToken = ?'),
        byGiveawayToken: db.prepare('SELECT * FROM events WHERE giveawayToken = ?'),
        byUserId: db.prepare('SELECT * FROM events WHERE userId = ?'),
        all: db.prepare('SELECT * FROM events'),
        insert: db.prepare(`INSERT INTO events (id, userId, name, time, endTime, color, imageUrl, scannerPin, location, allowReentry, capacity, displayToken, reminderEnabled, reminderMessage, reminderHoursBefore, reminderSentAt, customFields, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
        update: db.prepare(`UPDATE events SET name=?, time=?, endTime=?, color=?, imageUrl=?, allowReentry=?, capacity=?, location=? WHERE id=?`),
        updateFull: db.prepare(`UPDATE events SET name=?, time=?, endTime=?, color=?, imageUrl=?, allowReentry=?, capacity=?, location=?, reminderEnabled=?, reminderMessage=?, reminderHoursBefore=?, reminderSentAt=?, customFields=?, scannerPin=? WHERE id=?`),
        setDisplayToken: db.prepare(`UPDATE events SET displayToken=? WHERE id=?`),
        setGiveawayToken: db.prepare(`UPDATE events SET giveawayToken=? WHERE id=?`),
        setWaitlistClaimHours: db.prepare(`UPDATE events SET waitlistClaimHours=? WHERE id=?`),
        setScanResultDuration: db.prepare(`UPDATE events SET scanResultDurationMs=? WHERE id=?`),
        setTicketReturns: db.prepare(`UPDATE events SET ticketReturnsEnabled=?, ticketReturnRefund=?, ticketReturnCutoffMinutes=?, ticketReturnCutoffUnit=? WHERE id=?`),
        setRoomChatEnabled: db.prepare(`UPDATE events SET roomChatEnabled=? WHERE id=?`),
        setOfflineBackup: db.prepare(`UPDATE events SET offlineBackupEnabled=?, offlineFallbackMs=? WHERE id=?`),
        setSmsEnabled: db.prepare(`UPDATE events SET smsEnabled=? WHERE id=?`),
        setTicketTransfers: db.prepare(`UPDATE events SET ticketTransfersEnabled=? WHERE id=?`),
        setTicketExpiryScope: db.prepare(`UPDATE events SET ticketExpiryLimit=?, ticketExpiryOrder=? WHERE id=?`),
        setTicketExpiryMode: db.prepare(`UPDATE events SET ticketExpiryMode=? WHERE id=?`),
        setTicketExpiryPromotesWaitlist: db.prepare(`UPDATE events SET ticketExpiryPromotesWaitlist=? WHERE id=?`),
        setReminderSentAt: db.prepare(`UPDATE events SET reminderSentAt=? WHERE id=?`),
        setReminder: db.prepare(`UPDATE events SET reminderEnabled=?, reminderMessage=?, reminderHoursBefore=?, reminderSentAt=? WHERE id=?`),
        setCustomFields: db.prepare(`UPDATE events SET customFields=? WHERE id=?`),
        setTheme: db.prepare(`UPDATE events SET theme=? WHERE id=?`),
        setRegistrationLimits: db.prepare(`UPDATE events SET allowMultipleRegistrations=?, oneRegistrationPerDevice=?, blockDuplicateEmails=? WHERE id=?`),
        setImageUrl: db.prepare(`UPDATE events SET imageUrl=? WHERE id=?`),
        setPublicRegistration: db.prepare(`UPDATE events SET allowPublicRegistration=? WHERE id=?`),
        setTicketPrice: db.prepare(`UPDATE events SET ticketPrice=? WHERE id=?`),
        setAtDoorEnabled: db.prepare(`UPDATE events SET atDoorEnabled=? WHERE id=?`),
        setWaitlistEnabled: db.prepare(`UPDATE events SET waitlistEnabled=? WHERE id=?`),
        setCapacity: db.prepare(`UPDATE events SET capacity=? WHERE id=?`),
        setTicketExpiresAt: db.prepare(`UPDATE events SET ticketExpiresAt=? WHERE id=?`),
        setWaitlistMessage: db.prepare(`UPDATE events SET waitlistMessage=? WHERE id=?`),
        setSkipConfirmationEmails: db.prepare(`UPDATE events SET skipConfirmationEmails=? WHERE id=?`),
        setEmailPolicy: db.prepare(`UPDATE events SET emailPolicy=? WHERE id=?`),
        setShuttleLinkEnabled: db.prepare(`UPDATE events SET shuttleLinkEnabled=? WHERE id=?`),
        setWalletLockScreenEnabled: db.prepare(`UPDATE events SET walletLockScreenEnabled=? WHERE id=?`),
        setEmailTemplate: db.prepare(`UPDATE events SET emailTemplate=? WHERE id=?`),
        setWinnerEmailTemplate: db.prepare(`UPDATE events SET winnerEmailTemplate=? WHERE id=?`),
        setWaitlistEmailTemplate: db.prepare(`UPDATE events SET waitlistEmailTemplate=? WHERE id=?`),
        setWaitlistClaimEmailTemplate: db.prepare(`UPDATE events SET waitlistClaimEmailTemplate=? WHERE id=?`),
        setTimezone: db.prepare(`UPDATE events SET timezone=? WHERE id=?`),
        setSheetFields: db.prepare(`UPDATE events SET name=?, time=?, endTime=?, color=?, location=? WHERE id=?`),
        setOwner: db.prepare(`UPDATE events SET userId=? WHERE id=?`),
        // Placeholders generated from the column list itself, so the two can
        // never drift out of count — see DUPLICABLE_EVENT_COLUMNS above.
        duplicate: db.prepare(`INSERT INTO events (${DUPLICABLE_EVENT_COLUMNS.join(', ')}) VALUES (${DUPLICABLE_EVENT_COLUMNS.map(() => '?').join(', ')})`),
        deleteById: db.prepare(`DELETE FROM events WHERE id=?`),
        deleteByUserId: db.prepare(`DELETE FROM events WHERE userId=?`),
        reminderDue: db.prepare(`SELECT * FROM events WHERE reminderEnabled=1 AND reminderSentAt IS NULL`),
    },
    tickets: {
        byToken: db.prepare('SELECT * FROM tickets WHERE token = ?'),
        byId: db.prepare('SELECT * FROM tickets WHERE id = ?'),
        byRegistrationId: db.prepare('SELECT * FROM tickets WHERE registrationId = ?'),
        firstByRegistrationId: db.prepare('SELECT * FROM tickets WHERE registrationId = ? LIMIT 1'),
        firstByRegistrationIdOrId: db.prepare('SELECT * FROM tickets WHERE registrationId = ? OR id = ? LIMIT 1'),
        byEventId: db.prepare('SELECT * FROM tickets WHERE eventId = ?'),
        countByEventId: db.prepare('SELECT COUNT(*) as cnt FROM tickets WHERE eventId = ?'),
        // "Still occupies a seat" — a used ticket always counts (it happened);
        // an unused one counts unless it's expired. Backs capacity accounting
        // so an expired, never-claimed ticket stops holding its spot.
        countActiveByEventId: db.prepare(`SELECT COUNT(*) as cnt FROM tickets WHERE eventId = ? AND (used_at IS NOT NULL OR expiredAt IS NULL)`),
        // Not-yet-used, not-yet-expired tickets for an event — what the
        // ticket-expiry cutoff sweep and PUT /api/event/:id act on.
        activeUnexpiredByEventId: db.prepare(`SELECT * FROM tickets WHERE eventId = ? AND used_at IS NULL AND expiredAt IS NULL`),
        // How many tickets this event has ever had expired, by any means —
        // the running total ticketsEligibleForExpiry() in server.js weighs
        // against events.ticketExpiryLimit.
        countExpiredByEventId: db.prepare(`SELECT COUNT(*) as cnt FROM tickets WHERE eventId = ? AND expiredAt IS NOT NULL`),
        byEventAndEmail: db.prepare('SELECT * FROM tickets WHERE eventId = ? AND lower(email) = ? LIMIT 1'),
        // Every ticket issued to an address, across all events — what the
        // attendee "My Tickets" page lists. `email` must already be lowercased.
        byEmail: db.prepare('SELECT * FROM tickets WHERE lower(email) = ? ORDER BY created_at'),
        countByEmail: db.prepare('SELECT COUNT(*) as cnt FROM tickets WHERE lower(email) = ?'),
        insert: db.prepare(`INSERT INTO tickets (id, eventId, token, registrationId, name, firstName, lastName, email, customFields, used_at, reentry_status, passHash, updated_at, created_at, wallet_downloaded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
        updateInfo: db.prepare(`UPDATE tickets SET name=?, firstName=?, lastName=?, email=?, customFields=? WHERE id=?`),
        // Hands a ticket to a new holder. Everything tied to the old holder (their
        // answers, phone, Wallet state, email/text stamps) is cleared, and the
        // token and registration change so the old QR, Wallet pass and manage
        // link stop working. Guarded so a ticket scanned or expired a moment
        // earlier is never transferred.
        transfer: db.prepare(`UPDATE tickets SET token=?, registrationId=?, name=?, firstName=?, lastName=?, email=?,
            customFields=NULL, phone=NULL, sms_sent_at=NULL, passHash=NULL, wallet_downloaded_at=NULL,
            confirmation_sent_at=NULL, transferredAt=?, updated_at=? WHERE id=? AND used_at IS NULL AND expiredAt IS NULL`),
        checkIn: db.prepare(`UPDATE tickets SET used_at=?, updated_at=? WHERE id=?`),
        checkInReentry: db.prepare(`UPDATE tickets SET used_at=?, updated_at=?, reentry_status='inside' WHERE id=?`),
        reentryEnter: db.prepare(`UPDATE tickets SET reentry_status='inside', updated_at=? WHERE id=?`),
        reentryExit: db.prepare(`UPDATE tickets SET reentry_status='outside', updated_at=? WHERE id=?`),
        undoCheckIn: db.prepare(`UPDATE tickets SET used_at=NULL, reentry_status=NULL, updated_at=? WHERE id=?`),
        setExpired: db.prepare(`UPDATE tickets SET expiredAt=?, updated_at=? WHERE id=? AND used_at IS NULL AND expiredAt IS NULL`),
        // Un-expiring also clears returnedAt: reinstating a ticket the
        // attendee gave back means it is no longer returned, and leaving the
        // stamp would keep it labelled "Returned" while being perfectly valid.
        clearExpired: db.prepare(`UPDATE tickets SET expiredAt=NULL, returnedAt=NULL, updated_at=? WHERE id=?`),
        setReturned: db.prepare(`UPDATE tickets SET returnedAt=? WHERE id=?`),
        setPassHash: db.prepare(`UPDATE tickets SET passHash=?, updated_at=? WHERE id=?`),
        withWalletDevices: db.prepare(`SELECT * FROM tickets WHERE token IN (SELECT DISTINCT serialNumber FROM walletDevices)`),
        setWalletDownloaded: db.prepare(`UPDATE tickets SET wallet_downloaded_at=? WHERE token=?`),
        setConfirmationSent: db.prepare(`UPDATE tickets SET confirmation_sent_at=? WHERE registrationId=? AND confirmation_sent_at IS NULL`),
        setPhone: db.prepare(`UPDATE tickets SET phone=? WHERE registrationId=?`),
        setSmsSent: db.prepare(`UPDATE tickets SET sms_sent_at=? WHERE registrationId=? AND sms_sent_at IS NULL`),
        deleteById: db.prepare(`DELETE FROM tickets WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM tickets WHERE eventId=?`),
    },
    ticketScans: {
        insert: db.prepare(`INSERT INTO ticketScans (id, ticketId, eventId, scannedAt, source) VALUES (?,?,?,?,?)`),
        countByTicket: db.prepare(`SELECT COUNT(*) as cnt FROM ticketScans WHERE ticketId=?`),
        lastByTicket: db.prepare(`SELECT * FROM ticketScans WHERE ticketId=? ORDER BY scannedAt DESC LIMIT 1`),
        byEventId: db.prepare(`SELECT * FROM ticketScans WHERE eventId=? ORDER BY scannedAt DESC`),
        lastPerTicketByEventId: db.prepare(`SELECT ticketId, MAX(scannedAt) as lastSeenAt FROM ticketScans WHERE eventId=? GROUP BY ticketId`),
    },
    scannerActivity: {
        insert: db.prepare(`INSERT INTO scannerActivity (id, pairToken, eventId, type, status, name, registrationId, createdAt) VALUES (?,?,?,?,?,?,?,?)`),
        byPairToken: db.prepare(`SELECT * FROM scannerActivity WHERE pairToken=? ORDER BY createdAt DESC LIMIT ?`),
        eventIdsByPairToken: db.prepare(`SELECT DISTINCT eventId FROM scannerActivity WHERE pairToken=? AND eventId IS NOT NULL`),
        // Keeps the table from growing unboundedly over a long-running scanner —
        // called after every insert; cheap relative to the insert itself, and
        // simpler than a separate cron sweep.
        trim: db.prepare(`DELETE FROM scannerActivity WHERE pairToken=? AND id NOT IN (SELECT id FROM scannerActivity WHERE pairToken=? ORDER BY createdAt DESC LIMIT 500)`),
    },
    scannerLabels: {
        byPairToken: db.prepare(`SELECT * FROM scannerLabels WHERE pairToken=?`),
        upsert: db.prepare(`INSERT INTO scannerLabels (pairToken, label, updatedAt) VALUES (?,?,?) ON CONFLICT(pairToken) DO UPDATE SET label=excluded.label, updatedAt=excluded.updatedAt`),
        delete: db.prepare(`DELETE FROM scannerLabels WHERE pairToken=?`),
    },
    scannerMessages: {
        insert: db.prepare(`INSERT INTO scannerMessages (id, pairToken, eventId, direction, text, byUserId, createdAt) VALUES (?,?,?,?,?,?,?)`),
        byPairToken: db.prepare(`SELECT * FROM scannerMessages WHERE pairToken=? ORDER BY createdAt DESC LIMIT ?`),
        eventIdsByPairToken: db.prepare(`SELECT DISTINCT eventId FROM scannerMessages WHERE pairToken=? AND eventId IS NOT NULL`),
    },
    roomMessages: {
        insert: db.prepare(`INSERT INTO roomMessages (id, eventId, pairToken, senderType, senderName, byUserId, text, createdAt) VALUES (?,?,?,?,?,?,?,?)`),
        byEventId: db.prepare(`SELECT * FROM roomMessages WHERE eventId=? ORDER BY createdAt DESC LIMIT ?`),
        trim: db.prepare(`DELETE FROM roomMessages WHERE eventId=? AND id NOT IN (SELECT id FROM roomMessages WHERE eventId=? ORDER BY createdAt DESC LIMIT 500)`),
    },
    walletDevices: {
        byDeviceAndSerial: db.prepare(`SELECT * FROM walletDevices WHERE deviceId=? AND serialNumber=?`),
        byDeviceId: db.prepare(`SELECT * FROM walletDevices WHERE deviceId=?`),
        insert: db.prepare(`INSERT INTO walletDevices (id, deviceId, passTypeId, serialNumber, pushToken, registeredAt) VALUES (?,?,?,?,?,?)`),
        setPushToken: db.prepare(`UPDATE walletDevices SET pushToken=? WHERE deviceId=? AND serialNumber=?`),
        delete: db.prepare(`DELETE FROM walletDevices WHERE deviceId=? AND serialNumber=?`),
        deleteByPushToken: db.prepare(`DELETE FROM walletDevices WHERE pushToken=?`),
    },
    voidedTickets: {
        byToken: db.prepare(`SELECT * FROM voidedTickets WHERE token=?`),
        insert: db.prepare(`INSERT OR REPLACE INTO voidedTickets (token, ticketId, name, eventName, eventColor, voidedAt, eventId) VALUES (?,?,?,?,?,?,?)`),
    },
    pushDevices: {
        byToken: db.prepare('SELECT * FROM pushDevices WHERE token=?'),
        byUserId: db.prepare('SELECT * FROM pushDevices WHERE userId=?'),
        insert: db.prepare(`INSERT INTO pushDevices (id, userId, token, createdAt, lastSeenAt) VALUES (?,?,?,?,?)`),
        upsert: db.prepare(`UPDATE pushDevices SET userId=?, lastSeenAt=? WHERE token=?`),
        deleteByToken: db.prepare(`DELETE FROM pushDevices WHERE token=?`),
        deleteByUserId: db.prepare(`DELETE FROM pushDevices WHERE userId=?`),
    },
    pushSubscriptions: {
        byUserAndEvent: db.prepare('SELECT * FROM pushSubscriptions WHERE userId=? AND eventId=?'),
        byEventEnabled: db.prepare('SELECT * FROM pushSubscriptions WHERE eventId=? AND enabled=1'),
        insert: db.prepare(`INSERT INTO pushSubscriptions (id, userId, eventId, enabled, createdAt, updatedAt) VALUES (?,?,?,?,?,?)`),
        setEnabled: db.prepare(`UPDATE pushSubscriptions SET enabled=?, updatedAt=? WHERE userId=? AND eventId=?`),
        deleteByEventId: db.prepare(`DELETE FROM pushSubscriptions WHERE eventId=?`),
        deleteByUserId: db.prepare(`DELETE FROM pushSubscriptions WHERE userId=?`),
    },
    sheetLinks: {
        bySpreadsheetId: db.prepare('SELECT * FROM sheetLinks WHERE spreadsheetId=?'),
        byToken: db.prepare('SELECT * FROM sheetLinks WHERE token=?'),
        byEventId: db.prepare('SELECT * FROM sheetLinks WHERE eventId=?'),
        byApiKey: db.prepare('SELECT * FROM sheetLinks WHERE apiKey=?'),
        byId: db.prepare('SELECT * FROM sheetLinks WHERE id=?'),
        insert: db.prepare(`INSERT INTO sheetLinks (id, token, spreadsheetId, sheetName, eventId, createdAt, apiKey) VALUES (?,?,?,?,?,?,?)`),
        update: db.prepare(`UPDATE sheetLinks SET eventId=?, sheetName=? WHERE id=?`),
        setApiKey: db.prepare(`UPDATE sheetLinks SET apiKey=? WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM sheetLinks WHERE eventId=?`),
    },
    scannerLinks: {
        byToken: db.prepare('SELECT * FROM scannerLinks WHERE token=?'),
        byId: db.prepare('SELECT * FROM scannerLinks WHERE id=?'),
        byEventId: db.prepare('SELECT * FROM scannerLinks WHERE eventId=? ORDER BY createdAt DESC'),
        insert: db.prepare(`INSERT INTO scannerLinks (id, eventId, token, label, createdBy, createdAt) VALUES (?,?,?,?,?,?)`),
        touchLastUsed: db.prepare(`UPDATE scannerLinks SET lastUsedAt=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM scannerLinks WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM scannerLinks WHERE eventId=?`),
    },
    sheetAccess: {
        byId: db.prepare('SELECT * FROM sheetAccess WHERE id=?'),
        byLinkId: db.prepare('SELECT * FROM sheetAccess WHERE sheetLinkId=?'),
        byUserId: db.prepare('SELECT * FROM sheetAccess WHERE userId=?'),
        byLinkAndUser: db.prepare('SELECT * FROM sheetAccess WHERE sheetLinkId=? AND userId=?'),
        countByLinkId: db.prepare('SELECT COUNT(*) as cnt FROM sheetAccess WHERE sheetLinkId=? AND hidden=0'),
        setHiddenById: db.prepare(`UPDATE sheetAccess SET hidden=? WHERE id=?`),
        insert: db.prepare(`INSERT INTO sheetAccess (id, userId, sheetLinkId, claimedAt, permission, capabilities, grantedBy) VALUES (?,?,?,?,?,?,?)`),
        setPermission: db.prepare(`UPDATE sheetAccess SET permission=? WHERE sheetLinkId=? AND userId=?`),
        setGrant: db.prepare(`UPDATE sheetAccess SET permission=?, capabilities=? WHERE sheetLinkId=? AND userId=?`),
        setGrantById: db.prepare(`UPDATE sheetAccess SET permission=?, capabilities=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM sheetAccess WHERE id=?`),
        deleteByUserId: db.prepare(`DELETE FROM sheetAccess WHERE userId=?`),
        deleteByLinkId: db.prepare(`DELETE FROM sheetAccess WHERE sheetLinkId=?`),
    },
    scannerAccess: {
        byUserId: db.prepare('SELECT * FROM scannerAccess WHERE userId=?'),
        byUserAndEvent: db.prepare('SELECT * FROM scannerAccess WHERE userId=? AND eventId=?'),
        insert: db.prepare(`INSERT OR IGNORE INTO scannerAccess (id, userId, eventId, createdAt) VALUES (?,?,?,?)`),
        deleteByUserId: db.prepare(`DELETE FROM scannerAccess WHERE userId=?`),
        deleteByEventId: db.prepare(`DELETE FROM scannerAccess WHERE eventId=?`),
    },
    attendeeLoginTokens: {
        byTokenHash: db.prepare('SELECT * FROM attendeeLoginTokens WHERE tokenHash=?'),
        latestForEmail: db.prepare('SELECT * FROM attendeeLoginTokens WHERE email=? ORDER BY createdAt DESC LIMIT 1'),
        insert: db.prepare(`INSERT INTO attendeeLoginTokens (tokenHash, email, expiresAt, createdAt) VALUES (?,?,?,?)`),
        deleteByTokenHash: db.prepare(`DELETE FROM attendeeLoginTokens WHERE tokenHash=?`),
        deleteExpired: db.prepare(`DELETE FROM attendeeLoginTokens WHERE expiresAt < ?`),
    },
    passwordResetTokens: {
        byTokenHash: db.prepare('SELECT * FROM passwordResetTokens WHERE tokenHash=?'),
        insert: db.prepare(`INSERT INTO passwordResetTokens (id, userId, tokenHash, expiresAt, createdAt) VALUES (?,?,?,?,?)`),
        deleteByUserId: db.prepare(`DELETE FROM passwordResetTokens WHERE userId=?`),
        deleteByTokenHash: db.prepare(`DELETE FROM passwordResetTokens WHERE tokenHash=?`),
    },
    orders: {
        byId: db.prepare('SELECT * FROM orders WHERE id=?'),
        bySessionId: db.prepare('SELECT * FROM orders WHERE sessionId=?'),
        byPaymentIntentId: db.prepare('SELECT * FROM orders WHERE paymentIntentId=?'),
        byEventId: db.prepare('SELECT * FROM orders WHERE eventId=? ORDER BY createdAt DESC'),
        insert: db.prepare(`INSERT INTO orders (id, sessionId, eventId, registrationId, buyerName, buyerEmail, amount, currency, status, createdAt, discountCodeId, discountAmount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`),
        fulfill: db.prepare(`UPDATE orders SET status='fulfilled', registrationId=?, fulfilledAt=?, paymentIntentId=? WHERE sessionId=?`),
        refund: db.prepare(`UPDATE orders SET status='refunded', refundedAt=?, refundAmount=? WHERE id=?`),
        byRegistrationId: db.prepare('SELECT * FROM orders WHERE registrationId=? ORDER BY createdAt DESC'),
        // Partial-refund-aware sibling of `refund` above: a self-service return
        // may give back only some of a multi-ticket order, so status and the
        // running refunded total are both decided by the caller rather than
        // hardcoded to a single full refund.
        recordRefund: db.prepare(`UPDATE orders SET status=?, refundedAt=?, refundAmount=? WHERE id=?`),
    },
    auditLog: {
        insert: db.prepare(`INSERT INTO auditLog (id, userId, userEmail, eventId, action, details, ip, createdAt) VALUES (?,?,?,?,?,?,?,?)`),
        byEventId: db.prepare('SELECT * FROM auditLog WHERE eventId=? ORDER BY createdAt DESC LIMIT ? OFFSET ?'),
        countByEventId: db.prepare('SELECT COUNT(*) as cnt FROM auditLog WHERE eventId=?'),
        all: db.prepare('SELECT * FROM auditLog ORDER BY createdAt DESC LIMIT ? OFFSET ?'),
        countAll: db.prepare('SELECT COUNT(*) as cnt FROM auditLog'),
    },
    discountCodes: {
        byId: db.prepare('SELECT * FROM discountCodes WHERE id=?'),
        byEventId: db.prepare('SELECT * FROM discountCodes WHERE eventId=? ORDER BY createdAt DESC'),
        byEventAndCode: db.prepare('SELECT * FROM discountCodes WHERE eventId=? AND code=?'),
        insert: db.prepare(`INSERT INTO discountCodes (id, eventId, code, type, value, maxUses, expiresAt, active, createdAt) VALUES (?,?,?,?,?,?,?,?,?)`),
        incrementUse: db.prepare(`UPDATE discountCodes SET usedCount = usedCount + 1 WHERE id=?`),
        setActive: db.prepare(`UPDATE discountCodes SET active=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM discountCodes WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM discountCodes WHERE eventId=?`),
    },
    trustedDevices: {
        byId: db.prepare('SELECT * FROM trustedDevices WHERE id=?'),
        byUserId: db.prepare('SELECT * FROM trustedDevices WHERE userId=? ORDER BY createdAt DESC'),
        byTokenHash: db.prepare('SELECT * FROM trustedDevices WHERE tokenHash=?'),
        insert: db.prepare(`INSERT INTO trustedDevices (id, userId, tokenHash, label, createdAt, lastUsedAt) VALUES (?,?,?,?,?,?)`),
        touchLastUsed: db.prepare(`UPDATE trustedDevices SET lastUsedAt=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM trustedDevices WHERE id=?`),
        deleteByUserId: db.prepare(`DELETE FROM trustedDevices WHERE userId=?`),
    },
    apiKeys: {
        byHash: db.prepare('SELECT * FROM apiKeys WHERE keyHash=?'),
        byId: db.prepare('SELECT * FROM apiKeys WHERE id=?'),
        byEventId: db.prepare('SELECT * FROM apiKeys WHERE eventId=? ORDER BY createdAt DESC'),
        insert: db.prepare(`INSERT INTO apiKeys (id, eventId, userId, name, prefix, keyHash, scopes, createdAt) VALUES (?,?,?,?,?,?,?,?)`),
        touch: db.prepare('UPDATE apiKeys SET lastUsedAt=? WHERE id=?'),
        revoke: db.prepare('UPDATE apiKeys SET revokedAt=? WHERE id=?'),
        deleteByEventId: db.prepare('DELETE FROM apiKeys WHERE eventId=?'),
    },
    waitlist: {
        // rowid comes back with these rows because it is insertion order, and
        // createdAt alone is not: it has millisecond resolution, so a burst of
        // people joining at once shared a timestamp and were all told they
        // were the same number in the queue.
        byId: db.prepare('SELECT rowid AS rowid, * FROM waitlist WHERE id=?'),
        byEventId: db.prepare('SELECT rowid AS rowid, * FROM waitlist WHERE eventId=? ORDER BY createdAt ASC, rowid ASC'),
        byEventAndEmail: db.prepare('SELECT rowid AS rowid, * FROM waitlist WHERE eventId=? AND email=?'),
        byEventAndClaimToken: db.prepare(`SELECT * FROM waitlist WHERE eventId=? AND claimToken=?`),
        countWaitingByEventId: db.prepare(`SELECT COUNT(*) as cnt FROM waitlist WHERE eventId=? AND status='waiting'`),
        countWaitingAheadOf: db.prepare(`SELECT COUNT(*) as cnt FROM waitlist WHERE eventId=? AND status='waiting' AND (createdAt < ? OR (createdAt = ? AND rowid < ?))`),
        countActiveClaims: db.prepare(`SELECT COUNT(*) as cnt FROM waitlist WHERE eventId=? AND status='notified' AND claimExpiresAt>?`),
        // Oldest still-waiting entry for an event — who a freed seat goes to
        // next, whether that's a manual Promote click or the auto-chain sweep.
        nextWaitingByEventId: db.prepare(`SELECT rowid AS rowid, * FROM waitlist WHERE eventId=? AND status='waiting' ORDER BY createdAt ASC, rowid ASC LIMIT 1`),
        // Every event's unclaimed, past-expiry offers, for the auto-promote
        // sweep — global like reminderDue, not scoped to one event.
        expiredClaims: db.prepare(`SELECT rowid AS rowid, * FROM waitlist WHERE status='notified' AND claimExpiresAt IS NOT NULL AND claimExpiresAt<=?`),
        insert: db.prepare(`INSERT INTO waitlist (id, eventId, name, email, customFields, status, createdAt) VALUES (?,?,?,?,?,?,?)`),
        setStatus: db.prepare(`UPDATE waitlist SET status=? WHERE id=?`),
        setNotified: db.prepare(`UPDATE waitlist SET status='notified', notifiedAt=? WHERE id=?`),
        setClaim: db.prepare(`UPDATE waitlist SET status='notified', notifiedAt=?, claimToken=?, claimExpiresAt=? WHERE id=?`),
        setExpired: db.prepare(`UPDATE waitlist SET status='expired' WHERE id=? AND status='notified'`),
        deleteById: db.prepare(`DELETE FROM waitlist WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM waitlist WHERE eventId=?`),
    },
    seatHolds: {
        byToken: db.prepare('SELECT * FROM seatHolds WHERE token=?'),
        bySessionId: db.prepare('SELECT * FROM seatHolds WHERE sessionId=?'),
        // Only unexpired active holds occupy a seat.
        countActive: db.prepare(`SELECT COALESCE(SUM(quantity),0) as cnt FROM seatHolds WHERE eventId=? AND status='active' AND expiresAt>?`),
        insert: db.prepare(`INSERT INTO seatHolds (id, eventId, token, quantity, status, sessionId, createdAt, expiresAt) VALUES (?,?,?,?,?,?,?,?)`),
        touch: db.prepare(`UPDATE seatHolds SET expiresAt=?, quantity=? WHERE token=?`),
        setStatus: db.prepare(`UPDATE seatHolds SET status=? WHERE token=?`),
        bindSession: db.prepare(`UPDATE seatHolds SET sessionId=?, expiresAt=? WHERE token=?`),
        deleteByEventId: db.prepare(`DELETE FROM seatHolds WHERE eventId=?`),
        // Housekeeping so the table doesn't grow without bound.
        purgeStale: db.prepare(`DELETE FROM seatHolds WHERE expiresAt<? AND status!='consumed'`),
    },
    sheetWatchers: {
        byId: db.prepare('SELECT * FROM sheetWatchers WHERE id=?'),
        byEventId: db.prepare('SELECT * FROM sheetWatchers WHERE eventId=?'),
        allEnabled: db.prepare('SELECT * FROM sheetWatchers WHERE enabled=1'),
        insert: db.prepare(`INSERT INTO sheetWatchers (id, eventId, url, csvUrl, config, intervalMinutes, enabled, createdAt) VALUES (?,?,?,?,?,?,?,?)`),
        updateConfig: db.prepare(`UPDATE sheetWatchers SET url=?, csvUrl=?, config=?, intervalMinutes=? WHERE id=?`),
        setEnabled: db.prepare(`UPDATE sheetWatchers SET enabled=? WHERE id=?`),
        setPollResult: db.prepare(`UPDATE sheetWatchers SET lastPolledAt=?, lastError=? WHERE id=?`),
        incrementIssued: db.prepare(`UPDATE sheetWatchers SET issuedCount = issuedCount + ? WHERE id=?`),
        setBoost: db.prepare(`UPDATE sheetWatchers SET boostUntil=?, boostSeconds=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM sheetWatchers WHERE id=?`),
        deleteByEventId: db.prepare(`DELETE FROM sheetWatchers WHERE eventId=?`),
    },
    sheetWatcherSeen: {
        // Keyed by eventId (not the sheet watcher row's own id — see the
        // rename comment above the table's creation) so this survives any
        // number of disconnect+reconnects to the same event.
        exists: db.prepare('SELECT 1 FROM sheetWatcherSeen WHERE eventId=? AND seenKey=?'),
        countByEventId: db.prepare('SELECT COUNT(*) as cnt FROM sheetWatcherSeen WHERE eventId=?'),
        insert: db.prepare(`INSERT OR IGNORE INTO sheetWatcherSeen (eventId, seenKey, processedAt) VALUES (?,?,?)`),
        deleteByEventId: db.prepare(`DELETE FROM sheetWatcherSeen WHERE eventId=?`),
        deleteByKey: db.prepare(`DELETE FROM sheetWatcherSeen WHERE eventId=? AND seenKey=?`),
    },
    giveawayWinners: {
        byId: db.prepare('SELECT * FROM giveawayWinners WHERE id=?'),
        byEventId: db.prepare('SELECT * FROM giveawayWinners WHERE eventId=? ORDER BY createdAt DESC'),
        byRegistrationId: db.prepare('SELECT * FROM giveawayWinners WHERE registrationId=? ORDER BY createdAt DESC'),
        insert: db.prepare(`INSERT INTO giveawayWinners (id, eventId, registrationId, name, email, prizeLabel, emailedAt, createdAt, createdBy) VALUES (?,?,?,?,?,?,?,?,?)`),
        setEmailed: db.prepare(`UPDATE giveawayWinners SET emailedAt=? WHERE id=?`),
        deleteById: db.prepare(`DELETE FROM giveawayWinners WHERE id=? AND eventId=?`),
        deleteByEventId: db.prepare(`DELETE FROM giveawayWinners WHERE eventId=?`),
    },
    eventGroups: {
        byId: db.prepare('SELECT * FROM eventGroups WHERE id=?'),
        byUserId: db.prepare('SELECT * FROM eventGroups WHERE userId=? ORDER BY createdAt'),
        insert: db.prepare(`INSERT INTO eventGroups (id, userId, name, description, color, registrationOpen, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)`),
        update: db.prepare(`UPDATE eventGroups SET name=?, description=?, color=?, registrationOpen=?, updatedAt=? WHERE id=?`),
        deleteById: db.prepare('DELETE FROM eventGroups WHERE id=?'),
    },
    groupMembers: {
        byId: db.prepare('SELECT * FROM groupMembers WHERE id=?'),
        byToken: db.prepare('SELECT * FROM groupMembers WHERE token=?'),
        byGroupId: db.prepare('SELECT * FROM groupMembers WHERE groupId=? ORDER BY lower(name), createdAt'),
        countByGroupId: db.prepare('SELECT COUNT(*) AS cnt FROM groupMembers WHERE groupId=?'),
        byGroupAndEmail: db.prepare('SELECT * FROM groupMembers WHERE groupId=? AND lower(email)=? LIMIT 1'),
        // `email` must already be lowercased.
        byEmail: db.prepare('SELECT * FROM groupMembers WHERE lower(email)=? ORDER BY createdAt'),
        insert: db.prepare(`INSERT INTO groupMembers (id, groupId, token, name, firstName, lastName, email, source, passKey, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`),
        updateInfo: db.prepare(`UPDATE groupMembers SET name=?, firstName=?, lastName=?, email=?, updatedAt=? WHERE id=?`),
        setPassKey: db.prepare(`UPDATE groupMembers SET passKey=?, updatedAt=? WHERE id=?`),
        withWalletDevices: db.prepare(`SELECT * FROM groupMembers WHERE token IN (SELECT DISTINCT serialNumber FROM walletDevices)`),
        deleteById: db.prepare('DELETE FROM groupMembers WHERE id=?'),
        deleteByGroupId: db.prepare('DELETE FROM groupMembers WHERE groupId=?'),
    },
    groupLinks: {
        eventsByGroupId: db.prepare('SELECT * FROM events WHERE groupId=?'),
        setEventGroup: db.prepare('UPDATE events SET groupId=? WHERE id=?'),
        clearGroupFromEvents: db.prepare('UPDATE events SET groupId=NULL WHERE groupId=?'),
        ticketForMember: db.prepare('SELECT * FROM tickets WHERE eventId=? AND groupMemberId=? LIMIT 1'),
        ticketsForMember: db.prepare('SELECT * FROM tickets WHERE groupMemberId=?'),
        // Every ticket in the group's events that belongs to one of its members —
        // what the attendance leaderboard counts.
        ticketsForGroup: db.prepare(`SELECT t.* FROM tickets t JOIN events e ON e.id = t.eventId
            WHERE e.groupId=? AND t.groupMemberId IS NOT NULL`),
        setTicketMember: db.prepare('UPDATE tickets SET groupMemberId=? WHERE id=?'),
        unlinkMemberTickets: db.prepare('UPDATE tickets SET groupMemberId=NULL WHERE groupMemberId=?'),
        insertTicket: db.prepare(`INSERT INTO tickets (id, eventId, token, registrationId, name, firstName, lastName, email, customFields, used_at, reentry_status, passHash, updated_at, created_at, wallet_downloaded_at, groupMemberId) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,?,NULL,?)`),
        updateTicketHolder: db.prepare(`UPDATE tickets SET name=?, firstName=?, lastName=?, email=?, updated_at=? WHERE groupMemberId=?`),
        unlinkedTicketsByEventAndEmail: db.prepare(`SELECT * FROM tickets WHERE eventId=? AND groupMemberId IS NULL AND lower(email)=? ORDER BY created_at LIMIT 1`),
        unlinkedTicketsByEvent: db.prepare(`SELECT * FROM tickets WHERE eventId=? AND groupMemberId IS NULL AND email IS NOT NULL AND email != '' ORDER BY created_at`),
        voidedGroupPassesBefore: db.prepare(`SELECT token FROM voidedTickets WHERE eventId LIKE 'group:%' AND voidedAt < ?`),
    },
};

// Dynamic IN clause helper for walletDevices serial lookup
export function getWalletDevicesBySerials(serialNumbers) {
    if (!serialNumbers.length) return [];
    const placeholders = serialNumbers.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM walletDevices WHERE serialNumber IN (${placeholders})`).all(...serialNumbers);
}

// Dynamic IN clause helper for tickets by tokens
export function getTicketsByTokens(tokens) {
    if (!tokens.length) return [];
    const placeholders = tokens.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM tickets WHERE token IN (${placeholders})`).all(...tokens).map(rowToTicket);
}

// ── Deletion: archive now, purge after the retention period ──────────────────
//
// Every table that holds rows for one event, other than `events` itself and
// `auditLog` (which stays in place as the event's change history until the purge).
// Adding a table with an eventId column means adding it here, or a deleted event's
// rows in it are left behind forever. test/data-retention.test.js checks this list
// against the live schema.
export const EVENT_SCOPED_TABLES = [
    'tickets', 'waitlist', 'orders', 'giveawayWinners', 'discountCodes',
    'ticketScans', 'scannerActivity', 'scannerMessages', 'roomMessages',
    'scannerLinks', 'scannerAccess', 'apiKeys', 'pushSubscriptions', 'seatHolds',
    'sheetWatchers', 'sheetWatcherSeen', 'sheetLinks',
];
const eventScoped = Object.fromEntries(EVENT_SCOPED_TABLES.map(t => [t, {
    select: db.prepare(`SELECT * FROM ${t} WHERE eventId=?`),
    remove: db.prepare(`DELETE FROM ${t} WHERE eventId=?`),
}]));
const retention = {
    eventIdsWithRows: db.prepare(
        EVENT_SCOPED_TABLES.map(t => `SELECT DISTINCT eventId FROM ${t}`).join(' UNION ') +
        ' UNION SELECT DISTINCT eventId FROM auditLog WHERE eventId IS NOT NULL'),
    eventExists: db.prepare('SELECT 1 FROM events WHERE id=?'),
    lastDeletedAudit: db.prepare(`SELECT MAX(createdAt) AS at FROM auditLog WHERE eventId=? AND action='event.deleted'`),
    sheetAccessByLink: db.prepare('SELECT * FROM sheetAccess WHERE sheetLinkId=?'),
    deleteSheetAccessByLink: db.prepare('DELETE FROM sheetAccess WHERE sheetLinkId=?'),
    insertDeletedEvent: db.prepare(`INSERT OR REPLACE INTO deletedEvents (eventId, userId, name, deletedAt, deletedBy, snapshot) VALUES (?,?,?,?,?,?)`),
    deletedEventById: db.prepare('SELECT * FROM deletedEvents WHERE eventId=?'),
    expiredDeletedEvents: db.prepare('SELECT * FROM deletedEvents WHERE deletedAt < ?'),
    removeDeletedEvent: db.prepare('DELETE FROM deletedEvents WHERE eventId=?'),
    insertDeletedAccount: db.prepare(`INSERT OR REPLACE INTO deletedAccounts (userId, email, deletedAt) VALUES (?,?,?)`),
    expiredDeletedAccounts: db.prepare('SELECT * FROM deletedAccounts WHERE deletedAt < ?'),
    removeDeletedAccount: db.prepare('DELETE FROM deletedAccounts WHERE userId=?'),
    auditDeleteByEvent: db.prepare('DELETE FROM auditLog WHERE eventId=?'),
    auditDeleteAccountLevel: db.prepare('DELETE FROM auditLog WHERE userId=? AND eventId IS NULL'),
    voidedDeleteByEvent: db.prepare('DELETE FROM voidedTickets WHERE eventId=?'),
    voidedDeleteByToken: db.prepare('DELETE FROM voidedTickets WHERE token=?'),
    walletDeleteBySerial: db.prepare('DELETE FROM walletDevices WHERE serialNumber=?'),
    orphanAuditUserIds: db.prepare(`SELECT DISTINCT userId FROM auditLog WHERE userId IS NOT NULL
        AND userId NOT IN (SELECT id FROM users) AND userId NOT IN (SELECT userId FROM deletedAccounts)`),
    deleteOrphanTrustedDevices: db.prepare('DELETE FROM trustedDevices WHERE userId NOT IN (SELECT id FROM users)'),
    deleteOrphanResetTokens: db.prepare('DELETE FROM passwordResetTokens WHERE userId NOT IN (SELECT id FROM users)'),
    deleteOrphanPushDevices: db.prepare('DELETE FROM pushDevices WHERE userId NOT IN (SELECT id FROM users)'),
};

function snapshotAndClearEvent(eventId) {
    const snapshot = {};
    for (const t of EVENT_SCOPED_TABLES) snapshot[t] = eventScoped[t].select.all(eventId);
    snapshot.sheetAccess = snapshot.sheetLinks.flatMap(l => retention.sheetAccessByLink.all(l.id));
    for (const l of snapshot.sheetLinks) retention.deleteSheetAccessByLink.run(l.id);
    for (const t of EVENT_SCOPED_TABLES) eventScoped[t].remove.run(eventId);
    return snapshot;
}

// Removes an event and everything attached to it from the live tables (so it's gone
// for organizers, attendees, scanners and the API at once) and keeps a snapshot in
// deletedEvents until purgeExpiredDeletions() erases it. The event's auditLog rows
// stay where they are until then. Returns { event, tickets } (raw rows) for the caller
// to void Wallet passes, or null if there was no such event. Safe to call inside
// another transaction (better-sqlite3 nests them as savepoints).
export const archiveEvent = db.transaction((eventId, deletedBy, now = new Date().toISOString()) => {
    const event = stmt.events.byId.get(eventId);
    if (!event) return null;
    const snapshot = { event, ...snapshotAndClearEvent(eventId) };
    stmt.events.deleteById.run(eventId);
    retention.insertDeletedEvent.run(eventId, event.userId || null, event.name || null, now, deletedBy || null, JSON.stringify(snapshot));
    return { event, tickets: snapshot.tickets };
});

// Called with an account's deletion: its own audit entries (sign-ins, account
// actions — the ones with no eventId) are purged with it after the retention period.
export function recordAccountDeletion(userId, email, now = new Date().toISOString()) {
    retention.insertDeletedAccount.run(userId, email || null, now);
}

// Erases deleted events and accounts whose retention period has run out: the
// archive snapshot, the event's audit history, its voided-ticket tombstones and the
// Wallet registrations for its passes; for an account, its account-level audit
// entries. Audit entries a deleted user made on someone else's event belong to that
// event's history and go with that event instead.
export const purgeExpiredDeletions = db.transaction((retentionMs, now = Date.now()) => {
    const cutoff = new Date(now - retentionMs).toISOString();
    let events = 0, accounts = 0;
    for (const row of retention.expiredDeletedEvents.all(cutoff)) {
        let tokens = [];
        try { tokens = (JSON.parse(row.snapshot).tickets || []).map(t => t.token).filter(Boolean); } catch {}
        retention.auditDeleteByEvent.run(row.eventId);
        retention.voidedDeleteByEvent.run(row.eventId);
        for (const token of tokens) {
            retention.voidedDeleteByToken.run(token);
            retention.walletDeleteBySerial.run(token);
        }
        retention.removeDeletedEvent.run(row.eventId);
        events++;
    }
    // A removed group pass leaves a tombstone (eventId 'group:<id>') so Wallet
    // can be told it's void; it goes on the same schedule as an event's.
    for (const { token } of stmt.groupLinks.voidedGroupPassesBefore.all(cutoff)) {
        retention.voidedDeleteByToken.run(token);
        retention.walletDeleteBySerial.run(token);
    }
    for (const row of retention.expiredDeletedAccounts.all(cutoff)) {
        retention.auditDeleteAccountLevel.run(row.userId);
        retention.removeDeletedAccount.run(row.userId);
        accounts++;
    }
    return { events, accounts };
});

// One-time catch-up for deletions made before archiving existed: those left rows
// behind in the event-scoped tables (account deletion only removed tickets and
// events) and never cleaned up the audit log. Archives whatever is still there for
// each event that no longer exists, dated by its 'event.deleted' audit entry when
// there is one (so it's purged 90 days after the real deletion) or now otherwise;
// does the same for deleted users' account-level audit entries; and drops sign-in
// leftovers (trusted devices, reset tokens, push devices) for users that no longer
// exist. Idempotent: once caught up it finds nothing.
export const backfillOrphanedDeletions = db.transaction((now = new Date().toISOString()) => {
    let events = 0, accounts = 0;
    for (const { eventId } of retention.eventIdsWithRows.all()) {
        if (!eventId || retention.eventExists.get(eventId) || retention.deletedEventById.get(eventId)) continue;
        const snapshot = { event: null, legacy: true, ...snapshotAndClearEvent(eventId) };
        const deletedAt = retention.lastDeletedAudit.get(eventId)?.at || now;
        retention.insertDeletedEvent.run(eventId, null, null, deletedAt, null, JSON.stringify(snapshot));
        events++;
    }
    for (const { userId } of retention.orphanAuditUserIds.all()) {
        retention.insertDeletedAccount.run(userId, null, now);
        accounts++;
    }
    retention.deleteOrphanTrustedDevices.run();
    retention.deleteOrphanResetTokens.run();
    retention.deleteOrphanPushDevices.run();
    return { events, accounts };
});
