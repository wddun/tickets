// Admin-only surfaces and the audit trail: who can read them, and whether
// consequential actions actually get recorded.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer } from './helpers/server.js';
import { createClient } from './helpers/client.js';
import { newUser, newAdmin, createEvent, addTicket, listTickets, share, uniqueEmail } from './helpers/factories.js';

let server, admin, owner;
before(async () => {
    server = await startServer();
    admin = await newAdmin(server);
    owner = await newUser(server);
});
after(async () => { await server?.stop(); });

const anon = () => createClient(server.base);

/** Waits for an audit entry matching `pred` — the write happens after the response. */
async function auditEntry(client, eventId, pred, timeoutMs = 3000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
        const r = await client.get(`/api/event/${eventId}/audit-log?limit=200`);
        const hit = (r.body?.entries || []).find(pred);
        if (hit) return hit;
        if (Date.now() > until) {
            throw new Error('no matching audit entry; saw: ' +
                JSON.stringify((r.body?.entries || []).map(e => e.action)));
        }
        await new Promise(r2 => setTimeout(r2, 50));
    }
}

describe('admin-only routes', () => {
    const adminRoutes = ['/api/admin/logs', '/api/admin/audit-log', '/api/admin/metrics', '/api/admin/all-rooms', '/api/admin/system-metrics'];

    for (const route of adminRoutes) {
        test(`${route} is 401 signed out, 403 for a normal user, 200 for the admin`, async () => {
            assert.equal((await anon().get(route)).status, 401);
            assert.equal((await owner.client.get(route)).status, 403);
            assert.equal((await admin.client.get(route)).status, 200);
        });
    }

    test('the server log buffer comes back as a list of entries', async () => {
        const r = await admin.client.get('/api/admin/logs');
        assert.ok(Array.isArray(r.body));
        if (r.body.length) {
            assert.ok(r.body[0].time && r.body[0].tag, 'log entries carry a time and a tag');
        }
    });

    // log() infers a level from the same [ERR]/[warn]/[OK] bracket convention
    // every call site already used, rather than a level param nobody passes —
    // these drive real requests down paths known to log each shape and check
    // what actually landed in the buffer.
    describe('inferred log levels', () => {
        test('an [ERR]-tagged line is level: error', async () => {
            await anon().post('/api/auth/signup', { email: '', password: '' });
            const r = await admin.client.get('/api/admin/logs');
            const hit = r.body.find(e => e.tag === 'signup' && /Missing fields/.test(e.msg));
            assert.ok(hit, 'expected the missing-fields signup log line');
            assert.equal(hit.level, 'error');
        });

        test('a [warn]-tagged line is level: warn', async () => {
            const email = uniqueEmail('dupe-signup');
            await anon().post('/api/auth/signup', { email, password: 'longenoughpassword' });
            await anon().post('/api/auth/signup', { email, password: 'longenoughpassword' });
            const r = await admin.client.get('/api/admin/logs');
            const hit = r.body.find(e => e.tag === 'signup' && e.msg.includes(email) && /Already exists/.test(e.msg));
            assert.ok(hit, 'expected the already-exists signup log line');
            assert.equal(hit.level, 'warn');
        });

        test('an untagged / [OK] line is level: info', async () => {
            const email = uniqueEmail('ok-signup');
            await anon().post('/api/auth/signup', { email, password: 'longenoughpassword' });
            const r = await admin.client.get('/api/admin/logs');
            const hit = r.body.find(e => e.tag === 'signup' && e.msg.includes(email) && /Account created/.test(e.msg));
            assert.ok(hit, 'expected the account-created signup log line');
            assert.equal(hit.level, 'info');
        });
    });

    test('admin metrics cover every event on the instance', async () => {
        const ev = await createEvent(owner.client, { name: 'Counted By Admin' });
        await addTicket(owner.client, ev.id, { name: 'Counted Guest' });

        const r = await admin.client.get('/api/admin/metrics');
        assert.equal(r.status, 200);
        const seen = r.body.events.find(e => e.id === ev.id || e.eventId === ev.id);
        assert.ok(seen, 'admin metrics missed an event owned by someone else');
        assert.ok(r.body.totalTickets >= 1);
    });
});

describe('system metrics', () => {
    test('reports process memory, host load, the email queue, and activity shape', async () => {
        const r = await admin.client.get('/api/admin/system-metrics');
        assert.equal(r.status, 200, r.text);
        assert.equal(typeof r.body.process.pid, 'number');
        assert.equal(typeof r.body.process.rssMB, 'number');
        assert.ok(r.body.process.rssMB > 0);
        assert.equal(typeof r.body.process.uptimeSec, 'number');
        assert.ok(Array.isArray(r.body.system.loadavg) && r.body.system.loadavg.length === 3);
        assert.equal(typeof r.body.system.cpuCount, 'number');
        assert.equal(typeof r.body.system.totalMemMB, 'number');
        assert.equal(typeof r.body.system.freeMemMB, 'number');
        assert.equal(typeof r.body.email.queueDepth, 'number');
        assert.ok(Array.isArray(r.body.email.recent));
        assert.ok(Array.isArray(r.body.activity));
    });

    test('a scan lands in the recent-activity feed', async () => {
        const ev = await createEvent(owner.client, { name: 'Activity Feed Event' });
        await addTicket(owner.client, ev.id, { name: 'Scanned For Activity' });
        const [ticket] = await listTickets(owner.client, ev.id);
        const r = await owner.client.post('/api/validate', { token: ticket.token, eventId: ev.id });
        assert.equal(r.status, 200, r.text);

        const m = await admin.client.get('/api/admin/system-metrics');
        const hit = m.body.activity.find(a => a.type === 'scan' && a.eventName === 'Activity Feed Event' && a.name === 'Scanned For Activity');
        assert.ok(hit, 'expected the scan to show up in the admin activity feed');
        assert.equal(hit.status, 'valid');
    });

    describe('the live log stream', () => {
        test('is 401 signed out and 403 for a normal user', async () => {
            assert.equal((await anon().get('/api/admin/logs/stream')).status, 401);
            assert.equal((await owner.client.get('/api/admin/logs/stream')).status, 403);
        });

        test('pushes the current buffer on connect, then a new line as it happens', async () => {
            const marker = uniqueEmail('sse-marker');
            await anon().post('/api/auth/signup', { email: '', password: '' }); // pre-existing line, should be in the initial buffer

            const ac = new AbortController();
            const res = await fetch(`${admin.client.base}/api/admin/logs/stream`, {
                headers: { cookie: admin.client.cookies() },
                signal: ac.signal,
            });
            assert.equal(res.status, 200);
            assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            const readUntil = async (needle, timeoutMs) => {
                const deadline = Date.now() + timeoutMs;
                while (!buf.includes(needle)) {
                    if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; saw: ${buf.slice(0, 500)}`);
                    const { value, done } = await reader.read();
                    if (done) throw new Error('stream closed early');
                    buf += decoder.decode(value, { stream: true });
                }
            };

            await readUntil('"type":"initial"', 3000);
            assert.match(buf, /Missing fields/, 'the initial frame should carry the buffer, including the line logged before connecting');

            // A line logged *after* connecting should arrive as its own push,
            // not require a reconnect or a poll to see.
            await anon().post('/api/auth/signup', { email: marker, password: 'longenoughpassword' });
            await readUntil('"type":"log"', 3000);
            assert.match(buf, new RegExp(marker), 'a post-connect log line should be pushed live');

            ac.abort();
        });
    });
});

describe('per-event metrics', () => {
    test('count tickets, check-ins and the percentage', async () => {
        const ev = await createEvent(owner.client, { name: 'Metrics Event' });
        await addTicket(owner.client, ev.id, { name: 'Scanned Guest' });
        await addTicket(owner.client, ev.id, { name: 'No Show' });
        const tickets = await listTickets(owner.client, ev.id);
        await owner.client.post('/api/validate', { token: tickets[0].token, eventId: ev.id });

        const r = await owner.client.get(`/api/event/${ev.id}/metrics`);
        assert.equal(r.status, 200);
        assert.equal(r.body.total, 2);
        assert.equal(r.body.scanned, 1);
        assert.equal(r.body.pct, 50);
        assert.equal(r.body.uniqueRegistrations, 2);
    });

    test('are readable by anyone with access to the event and nobody else', async () => {
        const ev = await createEvent(owner.client, { name: 'Metrics Access' });
        const staff = await newUser(server);
        await share(owner.client, ev.id, staff.email, ['checkin']);

        assert.equal((await staff.client.get(`/api/event/${ev.id}/metrics`)).status, 200);
        assert.equal((await admin.client.get(`/api/event/${ev.id}/metrics`)).status, 200);

        const stranger = await newUser(server);
        assert.equal((await stranger.client.get(`/api/event/${ev.id}/metrics`)).status, 403);
        assert.equal((await anon().get(`/api/event/${ev.id}/metrics`)).status, 401);
    });
});

describe('the audit trail', () => {
    test('records who created the event', async () => {
        const ev = await createEvent(owner.client, { name: 'Audited Creation' });
        const entry = await auditEntry(owner.client, ev.id, e => e.action === 'event.created');
        assert.equal(entry.userEmail, owner.email);
        assert.equal(entry.details.name, 'Audited Creation');
        assert.ok(entry.createdAt || entry.timestamp || entry.at, 'an audit entry needs a timestamp');
    });

    test('records a check-in and its undo', async () => {
        const ev = await createEvent(owner.client, { name: 'Audited Door' });
        await addTicket(owner.client, ev.id, { name: 'Audited Guest' });
        const [ticket] = await listTickets(owner.client, ev.id);

        await owner.client.post(`/api/checkin/${ticket.registrationId}`, {});
        const inn = await auditEntry(owner.client, ev.id, e => e.action === 'checkin.manual');
        assert.equal(inn.details.name, 'Audited Guest');

        await owner.client.del(`/api/checkin/${ticket.registrationId}`);
        await auditEntry(owner.client, ev.id, e => e.action.startsWith('checkin.undo') || e.action.includes('undo'));
    });

    test('records access being granted and changed', async () => {
        const ev = await createEvent(owner.client, { name: 'Audited Sharing' });
        const mate = await newUser(server);
        await share(owner.client, ev.id, mate.email, ['checkin']);

        const granted = await auditEntry(owner.client, ev.id, e => e.action === 'access.granted');
        assert.equal(granted.details.email, mate.email);
        assert.deepEqual(granted.details.capabilities, ['checkin']);

        const row = (await owner.client.get(`/api/event/${ev.id}/access`)).body.access.find(a => a.email === mate.email);
        await owner.client.patch(`/api/sheet/access/${row.id}`, { capabilities: ['checkin', 'export_data'] });
        await auditEntry(owner.client, ev.id, e => e.action === 'access.updated');
    });

    test('records lowering capacity out from under people who are mid-signup', async () => {
        const ev = await createEvent(owner.client, { name: 'Audited Capacity', publicRegistration: true, capacity: 3 });
        await addTicket(owner.client, ev.id, { name: 'Seated' });
        await anon().post(`/api/event/${ev.id}/hold`, {});

        const fd = new FormData();
        fd.append('name', ev.name);
        fd.append('capacity', '1');
        await owner.client.put(`/api/event/${ev.id}`, undefined, { form: fd });

        const entry = await auditEntry(owner.client, ev.id, e => e.action === 'capacity.lowered_over_holds');
        assert.equal(entry.details.from, 3);
        assert.equal(entry.details.to, 1);
        assert.equal(entry.details.affected, 1);
    });

    test('is paginated and reports a total', async () => {
        const ev = await createEvent(owner.client, { name: 'Audited Paging' });
        for (let i = 0; i < 4; i++) {
            await owner.client.put(`/api/event/${ev.id}/waitlist-enabled`, { enabled: i % 2 === 0 });
        }

        const page = await owner.client.get(`/api/event/${ev.id}/audit-log?limit=2&offset=0`);
        assert.equal(page.status, 200);
        assert.equal(page.body.entries.length, 2);
        assert.ok(page.body.total >= 4);

        const next = await owner.client.get(`/api/event/${ev.id}/audit-log?limit=2&offset=2`);
        assert.notEqual(next.body.entries[0].id, page.body.entries[0].id, 'offset should move the window');
    });

    test('is readable by anyone with access to the event, and no one else', async () => {
        const ev = await createEvent(owner.client, { name: 'Audit Access' });
        const staff = await newUser(server);
        await share(owner.client, ev.id, staff.email, ['checkin']);

        assert.equal((await staff.client.get(`/api/event/${ev.id}/audit-log`)).status, 200);

        const stranger = await newUser(server);
        assert.equal((await stranger.client.get(`/api/event/${ev.id}/audit-log`)).status, 403);
        assert.equal((await anon().get(`/api/event/${ev.id}/audit-log`)).status, 401);
    });

    test('the system-wide log spans every event', async () => {
        const ev = await createEvent(owner.client, { name: 'System Wide Audit' });
        const r = await admin.client.get('/api/admin/audit-log?limit=200');
        assert.equal(r.status, 200);
        assert.ok(r.body.entries.some(e => e.eventId === ev.id), 'the admin log should see other people\'s events');
        assert.ok(r.body.total >= r.body.entries.length);
    });
});

describe('the admin room overview', () => {
    test('groups every room by owner and lists the collaborators on it', async () => {
        const ev = await createEvent(owner.client, { name: 'Overview Room' });
        const mate = await newUser(server);
        await share(owner.client, ev.id, mate.email, ['checkin', 'export_data']);
        await addTicket(owner.client, ev.id, { name: 'Counted' });

        const r = await admin.client.get('/api/admin/all-rooms');
        const room = r.body.rooms.find(x => x.event.id === ev.id);

        assert.equal(room.owner.email, owner.email);
        assert.equal(room.ticketCount, 1);
        assert.equal(room.isMine, false, 'someone else\'s room is not the admin\'s own');

        const collab = room.collaborators.find(c => c.email === mate.email);
        assert.ok(collab, 'collaborator missing from the overview');
        assert.deepEqual([...collab.capabilities].sort(), ['checkin', 'export_data']);
    });

    test('lists every account, including one holding no rooms at all', async () => {
        const roomless = await newUser(server, uniqueEmail('roomless'));
        const r = await admin.client.get('/api/admin/all-rooms');

        const seen = r.body.users.find(u => u.email === roomless.email);
        assert.ok(seen, 'an account with no rooms should still be listed');
        assert.equal(seen.ownedRooms, 0);
        assert.equal(seen.sharedRooms, 0);
        assert.equal(seen.emailVerified, true);
    });

    test('counts owned and shared rooms per account', async () => {
        const solo = await newUser(server);
        const ev = await createEvent(solo.client, { name: 'Their Own Room' });
        const guest = await newUser(server);
        await share(solo.client, ev.id, guest.email, ['checkin']);

        const users = (await admin.client.get('/api/admin/all-rooms')).body.users;
        assert.equal(users.find(u => u.email === solo.email).ownedRooms, 1);
        assert.equal(users.find(u => u.email === guest.email).sharedRooms, 1);
        assert.equal(users.find(u => u.email === guest.email).ownedRooms, 0);
    });
});

describe('admin adding themselves to a room', () => {
    test('a normal user cannot use the add-self route', async () => {
        const ev = await createEvent(owner.client, { name: 'Add Self Guard' });
        assert.equal((await owner.client.post(`/api/admin/event/${ev.id}/add-self`, {})).status, 403);
    });

    test('a visible add shows on the sharing list and in the admin rooms', async () => {
        const ev = await createEvent(owner.client, { name: 'Visible Add' });
        assert.equal((await admin.client.post(`/api/admin/event/${ev.id}/add-self`, { silent: false })).status, 200);

        const access = (await owner.client.get(`/api/event/${ev.id}/access`)).body.access;
        assert.ok(access.some(a => a.email === admin.email), 'a visible add should be on the sharing list');
        const mine = (await admin.client.get('/api/events')).body;
        assert.ok(mine.some(e => e.id === ev.id), 'the room should be in the admin\'s own list');
    });

    test('a silent add works everywhere but is off the sharing list, the count and the event audit log', async () => {
        const ev = await createEvent(owner.client, { name: 'Silent Add' });
        const r = await admin.client.post(`/api/admin/event/${ev.id}/add-self`, { silent: true });
        assert.equal(r.status, 200);
        assert.equal(r.body.myAccess.hidden, true);

        const access = (await owner.client.get(`/api/event/${ev.id}/access`)).body.access;
        assert.ok(!access.some(a => a.email === admin.email), 'a silent add must not appear on the owner\'s sharing list');

        const mine = (await admin.client.get('/api/events')).body;
        const entry = mine.find(e => e.id === ev.id);
        assert.ok(entry, 'the room should still be in the admin\'s own list');
        assert.ok(entry.capabilities.includes('checkin'));

        const overview = (await admin.client.get('/api/admin/all-rooms')).body.rooms.find(x => x.event.id === ev.id);
        assert.equal(overview.isMine, true);
        assert.equal(overview.myAccess.hidden, true);

        const linkInfo = (await anon().get(`/api/sheet/link-info/${(await owner.client.get(`/api/event/${ev.id}/access`)).body.linkUrl.split('/link/')[1]}`)).body;
        assert.equal(linkInfo.accessCount, 0, 'a silent grant must not count toward the link\'s access count');

        const ownerLog = (await owner.client.get(`/api/event/${ev.id}/audit-log?limit=200`)).body.entries;
        assert.ok(!ownerLog.some(e => e.action.startsWith('access.')), 'no access entry on the event\'s own log');
        const sysLog = (await admin.client.get('/api/admin/audit-log?limit=200')).body.entries;
        assert.ok(sysLog.some(e => e.action === 'access.self_added_silent' && e.details?.eventId === ev.id), 'the admin-wide log still records it');
    });

    test('duplicating a room with access does not copy a silent grant', async () => {
        const ev = await createEvent(owner.client, { name: 'Silent Dup' });
        await admin.client.post(`/api/admin/event/${ev.id}/add-self`, { silent: true });
        const dup = await owner.client.post(`/api/event/${ev.id}/duplicate`, { includeAccess: true });
        assert.equal(dup.status, 200);
        assert.equal(dup.body.copiedAccess, 0);
    });

    test('leaving removes the grant', async () => {
        const ev = await createEvent(owner.client, { name: 'Leave Room' });
        await admin.client.post(`/api/admin/event/${ev.id}/add-self`, { silent: true });
        assert.equal((await admin.client.del(`/api/admin/event/${ev.id}/add-self`)).status, 200);
        const mine = (await admin.client.get('/api/events')).body;
        assert.ok(!mine.some(e => e.id === ev.id));
    });

    test('the admin cannot add themselves to a room they already own', async () => {
        const ev = await createEvent(admin.client, { name: 'Own Room' });
        assert.equal((await admin.client.post(`/api/admin/event/${ev.id}/add-self`, {})).status, 400);
    });
});

describe('log lines carry the event they are about', () => {
    test('a line written inside an /api/event/:id route is tagged with that event', async () => {
        const event = await createEvent(owner.client, { name: 'Log Tag Event' });
        const r1 = await owner.client.put(`/api/event/${event.id}/reminder`, { enabled: false });
        assert.equal(r1.status, 200, r1.text);
        const r = await admin.client.get('/api/admin/logs');
        const hit = r.body.find(e => e.tag === 'reminder' && e.eventId === event.id);
        assert.ok(hit, 'expected the reminder settings line tagged with the event');
        assert.equal(hit.eventName, 'Log Tag Event');
    });

    test('a line that is not about any event has no event tag', async () => {
        const email = uniqueEmail('untagged');
        await anon().post('/api/auth/signup', { email, password: 'longenoughpassword' });
        const r = await admin.client.get('/api/admin/logs');
        const hit = r.body.find(e => e.tag === 'signup' && e.msg.includes(email));
        assert.ok(hit);
        assert.equal(hit.eventId, undefined);
    });
});

describe('Wallet pass refresh', () => {
    // Last-Modified is sent at whole-second precision, so a device echoes the time back
    // without milliseconds. An unchanged pass must still answer 304 to that echo, not be
    // re-generated and re-sent on every refresh.
    // Needs the Apple Wallet signing certs, which are gitignored (absent on CI / fresh clones).
    const walletCerts = ['wwdr.pem', 'signer.pem', 'signer.key'].every(f => fs.existsSync(new URL(`../certs/${f}`, import.meta.url)));
    test('an unchanged pass answers 304 to the Last-Modified time the device echoes back', { skip: !walletCerts && 'Apple Wallet certs not present (certs/ is gitignored)' }, async () => {
        const event = await createEvent(owner.client);
        await addTicket(owner.client, event.id, { name: 'Wallet Refresh' });
        const [t] = await listTickets(owner.client, event.id);
        const full = await owner.client.get(`/api/event/${event.id}/tickets`);
        const ticket = (Array.isArray(full.body) ? full.body : full.body.tickets || []).find(x => x.id === t.id) || t;
        assert.ok(ticket.token, 'ticket list exposes the token');
        const lastMod = new Date(ticket.updated_at || ticket.created_at || ticket.createdAt);
        assert.ok(!Number.isNaN(lastMod.getTime()), 'ticket list exposes a timestamp: ' + Object.keys(ticket).join(','));

        const r = await anon().get(`/api/wallet/v1/passes/pass.test/${ticket.token}`, {
            headers: { authorization: `ApplePass ${ticket.id}${ticket.token}`, 'if-modified-since': lastMod.toUTCString() },
        });
        assert.equal(r.status, 304);

        const logs = await admin.client.get('/api/admin/logs');
        const hit = logs.body.find(e => e.tag === 'wallet-pass' && /Not modified/.test(e.msg) && e.eventId === event.id);
        assert.ok(hit, 'the Wallet line is tagged with the ticket\'s event');
    });
});
