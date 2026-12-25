# Registration, seats and tickets

How tickets get issued, held, emailed, returned and paid for, and why. The short rules are in
[`../CLAUDE.md`](../CLAUDE.md).

## Capacity & seat holds

capacity was only checked at submit, so ten people could fill in the form for four spots and six
were told "sold out" after typing everything in — and on a paid event all ten could reach Stripe
and pay, because the webhook issued tickets with no capacity check at all. `seatHolds` fixes
both: opening the public form claims a short-lived hold (`POST /api/event/:id/hold`, 8 min,
refreshed every 90s by the page; 25 min once bound to a Stripe session). `eventSeatUsage()` is
the single source of truth — **issued tickets + live holds + unclaimed waitlist offers** — and
every capacity decision must go through it, not a bare ticket count. `consumeHoldOrCheckRoom()`
turns a hold into a seat at registration and still falls back to a plain capacity test, so a
direct API call can't oversell. The hold endpoint returns `granted` (did *you* get a seat),
deliberately **not** `held`, which is the number of seats other people are holding.
`GET /api/event/:id/availability` is the public live counter the registration page polls.

## Holds must be respected by every path that issues a ticket

A hold is only worth something if nothing else can quietly take the seat — the manual add,
sheet/CSV import and at-door routes all go through `eventSeatUsage()` for exactly this reason.
If a new ticket-creating path counts `stmt.tickets.countByEventId` directly it will eat a held
seat and oversell the event. `consumeHoldOrCheckRoom()` also refuses a *valid* hold when
`issued >= capacity` (returning `filledUnderHold`), because a promise can't be honoured past the
point where honouring it oversells. `GET /api/event/:id/availability?holdToken=…` answers from
the caller's point of view — their own seat isn't counted against them, and `holdStillValid`
tells the page when its hold has been overtaken.

## Ticket priority

issued tickets > waitlist claim offers > active seat holds > everyone else, *including staff*. A
held spot outranks a manual add, a sheet/CSV import, an at-door sale and another visitor — all
of them get refused rather than taking it. The only thing that can still take a held spot is the
organiser lowering capacity below issued+held, which is allowed (it's their event) but returns
`capacityWarning` on `PUT /api/event/:id` so the dashboard can say how many in-progress signups
it strands. A Stripe payment that lands with no hold behind it is also seated rather than
refused — the money is already taken — and logged as `capacity.exceeded`.

## Signup limits

`allowMultipleRegistrations` (shows "Register Another Person"), `blockDuplicateEmails` (one
ticket per email, case-insensitive), `oneRegistrationPerDevice` (a `wtsreg_<eventId>` cookie — a
deterrent, not a lock; cookies clear, private windows exist). All three are enforced in one
place, `signupBlockReason()`, called from the hold endpoint (so the visitor is turned away
*before* filling anything in), `/api/register` and `/api/checkout/:eventId`. Defaults preserve
the old behaviour. A waitlist claim link bypasses them — that seat was already promised.

## Waitlist

`waitlist` table + `events.waitlistEnabled`. Registering (free `/api/register` or paid
`/api/checkout/:eventId`) for a full event with the waitlist enabled returns
`{waitlisted: true}` instead of erroring. `POST /api/waitlist/:id/promote` issues a free ticket
directly for free events, or emails a claim link for paid events (money still only changes hands
through Stripe).

## Discount codes

`discountCodes` table, percent or fixed-amount, per-event, optional `maxUses`/`expiresAt`.
Applied in `POST /api/checkout/:eventId` via `discountCode` in the body; validated with
`validateDiscountCode()`. A 100%-off code issues the ticket directly (bypasses Stripe — Checkout
doesn't support $0 payment-mode sessions). `usedCount` only increments on confirmed payment
(webhook), not at checkout creation, so abandoned carts don't burn a redemption.

## Payments (Beta)

paid ticketing is a **testing-only** feature — an organiser can set a price with no Stripe
account behind it, so the ticket-price field, the free→paid confirmation and the Payments panel
all say it is beta and point at support@willstechsupport.com, and the `!stripe` refusals on
checkout/refund say the same rather than "Stripe not configured". `POST /api/register` refuses a
paid event outright (it is the free-ticket path; without that guard, posting to it hands out a
paid event's tickets for nothing). `GET /api/event/:id/orders` lists orders;
`POST /api/orders/:id/refund` issues a real Stripe refund and updates the order. Requires
`orders.paymentIntentId`, which is set when the webhook fulfills a session — a 100%-discount
order has none (nothing was ever charged) and can't be refunded through this route. The webhook
also listens for `charge.refunded` so refunds issued directly from the Stripe dashboard stay in
sync.

## Confirmation emails are a per-source policy, not one switch

`events.emailPolicy` (JSON) holds a boolean per source — `public` (the registration link, the
kiosk, and the paid checkout receipt), `door` (staff at-door sales), `import` (sheet watcher,
CSV, API) and `manual` (dashboard add/edit) — set via `PUT /api/event/:id/email-policy` and read
through `shouldSendConfirmation(source, explicitFlag, event)`. It replaced
`skipConfirmationEmails`, a single boolean that only ever governed staff-issued tickets: an
organiser running a giveaway could silence their own imports but had **no way at all** to stop
the public form emailing every entrant. A per-request `explicitFlag` (the sheet watcher's own
setting, an import's "don't email" box) still wins over the policy; a `null` source means the
send isn't policy-governed at all, which is how waitlist claim links, password resets and the
operator's own Resend/Direct/Bulk email actions stay unaffected — switching those off would
break what they exist for rather than just quieten them. `emailPolicy` being NULL means "never
configured", and `eventEmailPolicy()` then reproduces the old flag's behaviour exactly, so no
existing event changed what it does. The legacy column is still written in sync, and
`PUT /api/event/:id/skip-confirmation-emails` still works, because a dashboard cached in
someone's browser may still call it.

## Ticket by text

`events.smsEnabled` (`PUT /api/event/:id/sms`, `manage_event`) adds an optional, opt-in mobile
number field to the public form; it's only shown when `sms.smsConfigured()` (Twilio env vars
set), exposed to the page as `smsAvailable` on `GET /api/event/:id`. `/api/register` and
`/api/checkout/:eventId` validate it with `publicSmsPhone()` *before* issuing anything (US
numbers only, stored E.164 in `tickets.phone`; the paid path carries it through Stripe
metadata). `textTicketToAttendee()` sends one text through `sms.js` (Twilio REST, never throws,
never undoes the ticket) linking to `/t/<token>` → `ticket.html`, which reads
`GET /api/ticket/:token`. That link is the ticket's own QR token, the same bearer credential the
Wallet link in every email already is, so it shows the QR. Manual adds, imports and door sales
aren't texted. Twilio handles STOP/HELP replies on the number itself. US carriers drop texts
from an unregistered 10DLC number, so the Twilio A2P brand + campaign must be approved before
texts are actually delivered.

## Self-service ticket returns

an attendee who can't come hands their own ticket back rather than emailing the organiser to be
taken off the list. Off per event until `events.ticketReturnsEnabled` is set
(`PUT /api/event/:id/ticket-returns`, `manage_event`). **A return is an expiry, not a new kind
of void** — it goes through the same `expireTicket()` with `{returnedByAttendee: true}`, so the
freed seat, the voided Wallet pass, `isTicketExpired()`'s refusal at the door and the waitlist
promotion are all the existing, already-tested behaviour; the extra `tickets.returnedAt` stamp
only records *who* did it, which is how the dashboard says "Returned" rather than "Expired" and
how `ticket.returned` is distinguished in the audit log. Un-expiring clears `returnedAt` too, so
a reinstated ticket isn't left labelled as given back. Both attendee routes
(`GET /api/registration/:id/manage`, `POST /api/registration/:id/return`) are session-less, on
the same trust model as the waitlist's own status page: the `registrationId` is a nanoid known
only to the person it was emailed to, and already acts as a bearer token for that registration's
Wallet passes. They deliberately **never return ticket QR tokens** — a manage link must not
double as a scannable ticket. The link is appended to the confirmation email *outside* the block
template (like an unsubscribe link), because an organiser who enables returns but has a saved
custom template would otherwise advertise a feature nobody can reach.

## Return cutoff and refunds

The cutoff is stored as `events.ticketReturnCutoffMinutes` with `ticketReturnCutoffUnit`
alongside it purely for redisplay — minutes are the one comparable number, so "2 days" and "48
hours" are the same cutoff, and the unit never takes part in deciding whether the window is open
(`ticketReturnWindow()`). 0 keeps returns open to the start time; an event with no start time
never closes them. `events.ticketReturnRefund` is `'none'` or `'auto'` and is reported as
`'none'` on a free event whatever is stored — there is no approval queue by design, the
organiser chooses once. `refundReturnedTickets()` **never throws and never rolls the return
back**: by the time it runs the seat is released and the waitlist may already have moved, and
re-seating someone who has said they aren't coming is worse than a refund that needs chasing. It
refunds the returned tickets' share of the order (the whole remainder once nothing in the
registration is still live, so rounding can't strand a few cents) and reports `refunded` /
`failed` / `unavailable` / `nothing_to_refund` honestly — the attendee is never told they were
refunded when they weren't.

## Ticket transfers

`events.ticketTransfersEnabled` (`PUT /api/event/:id/ticket-transfers`, `manage_event`, off by
default) lets an attendee hand a ticket to someone else from the manage page
(`/manage-ticket.html?id=<registrationId>&action=transfer`, linked from the confirmation email
and My Tickets). `POST /api/registration/:id/transfer` keeps the ticket row and its seat but
gives it a new token and registrationId, the new holder's name/email, and clears
customFields/phone; the old token gets a Wallet tombstone via `voidWalletTickets()`, so the old
QR and pass stop working. Both people are emailed. `ticketTransferWindow()` decides: refused
when disabled, on a paid event (the order and refund stay tied to the buyer), or once
`eventHasEnded()`; used/expired tickets are refused, and `blockDuplicateEmails` is respected. My
Tickets splits tickets into Active and Inactive and only shows "Return ticket" while
`ticketReturnWindow().open`.

## Event groups

`eventGroups` (owner `userId`), `groupMembers` (one row per person, `token` = the group pass QR,
never changes), `events.groupId` and `tickets.groupMemberId`. Each event in a group stays an
ordinary event and each member holds an ordinary ticket in it, so capacity, check-in lists,
reminders and the audit log need nothing new; **every group ticket goes through
`issueGroupTicket()`**, which respects `eventSeatUsage()` and links a same-email ticket the
person already holds instead of issuing a second. Adding a member
(`POST /api/group/:id/members`, or public `POST /api/group/:id/register`) issues tickets for
every group event that hasn't ended; creating an event with `groupId` + `addGroupMembers` on
`POST /api/events`, or `POST /api/group/:id/events/:eventId/add-members`, issues them for one
event. No per-event confirmation emails for group tickets: the member gets one pass email
(`sendGroupPassEmail()`). **Scanning**: `/api/validate` falls back to `resolveGroupPassScan()`
when the token isn't a ticket, using the `eventId` the scanner sends (or its pairToken's event),
after `scannerAuthorized()` for that event; a member with no ticket there is issued one at the
door if there's room. No eventId, or an event outside the group, is refused. Offline snapshots
key a member's ticket on the pass token's hash and `offline-sync` resolves it the same way.
**The pass moves on**: `groupPassState()` picks the soonest non-ended event the member hasn't
been checked into (re-entry events stay current); `groupMembers.passKey` records what their
Wallet pass last showed and `refreshGroupPasses()` (after a group check-in, and a 5-minute sweep
over members with Wallet devices) stamps `updatedAt` and pushes when it changes. The Wallet pass
is `generatePassBuffer()` with group `opts` (member serial/auth token, never voided, expires
after the group's last event). Groups are **free only** (paid events can't join; a grouped event
can't be priced). Managing a group is owner/admin only (`userCanManageGroup`); adding an event
also needs `manage_event` on it. Deleting a group or member voids passes via a `voidedTickets`
tombstone with `eventId = 'group:<id>'`, purged after 90 days like an event's; deleting a group
leaves its events and tickets as ordinary events. My Tickets shows group passes (`groupPasses`)
instead of the member's per-event tickets. Pages: `groups.html` (organiser),
`group-register.html`, `group-pass.html` (`/g/<token>`); `scanner.html?group=<id>` limits the
event picker to that group. Leaderboard: `GET /api/group/:id/leaderboard` and `.csv`.

## Registration themes

`REGISTRATION_THEMES` in `server.js` is the only definition — the dashboard picker and
`register.html` both read it, so they can't drift. A theme with `useEventColor` defers to the
event's own colour. The event image doubles as the registration banner. Set via
`PUT /api/event/:id/theme` (`manage_event`).

## Clearing a venue clears it

`PUT /api/event/:id` used to fall back to the stored location when a location field arrived
empty, so a venue typed in by mistake could only ever be replaced, never removed — and it kept
printing on every ticket. An empty field that was actually sent now means "clear this", the same
way `time`/`endTime` treat it.

## The sheet watcher only ever fetches Google

`sheetCsvUrl()`/`fetchSheetRows()` are given a URL by a caller and fetch it server-side, and the
preview endpoint hands the body straight back — an unrestricted URL there is SSRF with full
response disclosure, reachable by any signed-up account. `SHEET_ALLOWED_HOSTS` gates the input
URL and the post-redirect URL.

## Boost sync

`sheetWatchers.boostUntil`/`boostSeconds` (`POST /api/event/:id/sheet-watch/boost`, `minutes: 0`
to stop) put a watcher on a few-seconds poll for a bounded window, for the minutes when a whole
room is submitting the form at once — a 2-minute interval there means a hundred names land in
one lump and then nothing. `boostUntil` is an absolute time so it expires on its own (a
forgotten boost can't keep hammering Google, and a restart neither loses nor extends it), and
`BOOST_MIN_SECONDS`/`BOOST_MAX_MINUTES` bound it. The scheduler ticks every second and asks
`watcherPollDueMs()` per watcher. Speeding up only the page's own poll would be pointless — it
would just poll faster for rows the server hasn't fetched yet — so the giveaway page's Boost
button turns up both rates together.
