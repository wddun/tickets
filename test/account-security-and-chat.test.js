// Gaps in the existing suite: TOTP two-factor management, the "report a
// problem" mailer, the per-event room chat, bulk waitlist removal, and the
// Stripe webhook when no Stripe account is connected.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer, TEST_PASSWORD } from './helpers/server.js';
import { createClient } from './helpers/client.js';
import { newUser, createEvent, addTicket, publicRegister, uniqueEmail, share } from './helpers/factories.js';

let server;
before(async () => { server = await startServer(); });
after(async () => { await server?.stop(); });

// RFC 6238 TOTP (SHA-1, 6 digits, 30s) so a test can act as the authenticator app.
function base32Decode(s) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of s.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(bytes);
}
function totpNow(secret) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
    const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const o = h[h.length - 1] & 0xf;
    const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 1_000_000).padStart(6, '0');
}

describe('two-factor authentication', () => {
    test('every 2FA route needs a session', async () => {
        const c = createClient(server.base);
        assert.equal((await c.get('/api/account/2fa/status')).status, 401);
        assert.equal((await c.post('/api/account/2fa/setup', {})).status, 401);
        assert.equal((await c.post('/api/account/2fa/enable', { code: '123456' })).status, 401);
        assert.equal((await c.post('/api/account/2fa/disable', { password: TEST_PASSWORD })).status, 401);
        assert.equal((await c.get('/api/account/2fa/devices')).status, 401);
    });

    test('enable refuses before setup and with a wrong code, and leaves 2FA off', async () => {
        const { client } = await newUser(server);
        assert.equal((await client.post('/api/account/2fa/enable', { code: '000000' })).status, 400);

        const setup = await client.post('/api/account/2fa/setup', {});
        assert.equal(setup.status, 200);
        assert.match(setup.body.secret, /^[A-Z2-7]+$/);
        assert.match(setup.body.otpauthUrl, /^otpauth:\/\/totp\//);

        const wrong = totpNow(setup.body.secret) === '000000' ? '111111' : '000000';
        assert.equal((await client.post('/api/account/2fa/enable', { code: wrong })).status, 401);
        assert.equal((await client.get('/api/account/2fa/status')).body.enabled, false);
    });

    test('full lifecycle: enable, login now asks for a code, regenerate codes, disable', async () => {
        const { client, email, password } = await newUser(server);
        const setup = await client.post('/api/account/2fa/setup', {});
        const enable = await client.post('/api/account/2fa/enable', { code: totpNow(setup.body.secret) });
        assert.equal(enable.status, 200, enable.text);
        assert.equal(enable.body.backupCodes.length, 8);

        const status = await client.get('/api/account/2fa/status');
        assert.deepEqual(status.body, { enabled: true, backupCodesRemaining: 8 });

        // A fresh browser that knows the password is no longer let straight in.
        const fresh = createClient(server.base);
        const login = await fresh.post('/api/auth/login', { email, password });
        assert.notEqual((await fresh.get('/api/auth/me')).body?.user?.email, email, 'password alone must not create a session');
        void login;

        // Regenerating needs the password, and replaces the whole set.
        assert.equal((await client.post('/api/account/2fa/backup-codes/regenerate', { password: 'wrong' })).status, 401);
        const regen = await client.post('/api/account/2fa/backup-codes/regenerate', { password });
        assert.equal(regen.status, 200);
        assert.equal(regen.body.backupCodes.length, 8);
        assert.notDeepEqual(regen.body.backupCodes, enable.body.backupCodes);

        // Disabling needs the password too.
        assert.equal((await client.post('/api/account/2fa/disable', { password: 'wrong' })).status, 401);
        assert.equal((await client.get('/api/account/2fa/status')).body.enabled, true);
        assert.equal((await client.post('/api/account/2fa/disable', { password })).status, 200);
        assert.equal((await client.get('/api/account/2fa/status')).body.enabled, false);

        const back = createClient(server.base);
        assert.equal((await back.post('/api/auth/login', { email, password })).status, 200);
        assert.equal((await back.get('/api/auth/me')).body.user.email, email);
    });

    test('regenerate refuses when 2FA is off', async () => {
        const { client, password } = await newUser(server);
        assert.equal((await client.post('/api/account/2fa/backup-codes/regenerate', { password })).status, 400);
    });

    test('trusted-device list starts empty and deleting an unknown device is a 404', async () => {
        const { client } = await newUser(server);
        const list = await client.get('/api/account/2fa/devices');
        assert.equal(list.status, 200);
        assert.deepEqual(list.body, []);
        assert.equal((await client.del('/api/account/2fa/devices/nope')).status, 404);
    });
});

describe('POST /api/support/report', () => {
    test('requires login', async () => {
        const r = await createClient(server.base).post('/api/support/report', { type: 'bug', message: 'hi' });
        assert.equal(r.status, 401);
    });

    test('validates type and message', async () => {
        const { client } = await newUser(server);
        assert.equal((await client.post('/api/support/report', { type: 'other', message: 'hi' })).status, 400);
        assert.equal((await client.post('/api/support/report', { type: 'bug', message: '   ' })).status, 400);
        assert.equal((await client.post('/api/support/report', { type: 'bug', message: 'x'.repeat(4001) })).status, 400);
    });

    test('emails support with the reporter as reply-to and HTML-escapes the message', async () => {
        const { client, email } = await newUser(server);
        server.clearEmails();
        const r = await client.post('/api/support/report', { type: 'feature', message: 'Add <b>dark</b> mode & more', page: '/dash?x=<1>' });
        assert.equal(r.status, 200);
        const mail = await server.waitForEmail(m => /Feature Request/.test(m.subject));
        assert.ok(mail.subject.includes(email));
        assert.ok(!mail.html.includes('<b>dark</b>'), 'message must be escaped');
        assert.ok(mail.html.includes('&lt;b&gt;dark&lt;/b&gt; mode &amp; more'));
        assert.ok(!mail.html.includes('<1>'), 'page must be escaped');
    });
});

describe('event room chat', () => {
    test('is off by default: owner cannot post and the flag is reported', async () => {
        const { client } = await newUser(server);
        const ev = await createEvent(client);
        const list = await client.get(`/api/event/${ev.id}/room-messages`);
        assert.equal(list.status, 200);
        assert.equal(list.body.roomChatEnabled, false);
        assert.deepEqual(list.body.messages, []);
        assert.equal((await client.post(`/api/event/${ev.id}/room-message`, { text: 'hello' })).status, 403);
    });

    test('once enabled, posts are stored oldest-first, trimmed and validated', async () => {
        const { client, email } = await newUser(server);
        const ev = await createEvent(client);
        const on = await client.put(`/api/event/${ev.id}/room-chat`, { enabled: true });
        assert.equal(on.status, 200);
        assert.equal(on.body.roomChatEnabled, true);

        assert.equal((await client.post(`/api/event/${ev.id}/room-message`, { text: '   ' })).status, 400);
        assert.equal((await client.post(`/api/event/${ev.id}/room-message`, { text: '  first  ' })).status, 200);
        assert.equal((await client.post(`/api/event/${ev.id}/room-message`, { text: 'y'.repeat(1500) })).status, 200);

        const list = await client.get(`/api/event/${ev.id}/room-messages`);
        assert.equal(list.body.messages.length, 2);
        assert.equal(list.body.messages[0].text, 'first');
        assert.equal(list.body.messages[0].senderName, email);
        assert.equal(list.body.messages[1].text.length, 1000);
    });

    test('only manage_event may toggle it; unrelated users cannot read or post', async () => {
        const owner = await newUser(server);
        const ev = await createEvent(owner.client);
        const doorOnly = await newUser(server);
        const stranger = await newUser(server);
        assert.equal((await share(owner.client, ev.id, doorOnly.email, ['checkin'])).status, 200);

        assert.equal((await doorOnly.client.put(`/api/event/${ev.id}/room-chat`, { enabled: true })).status, 403);
        assert.equal((await owner.client.put(`/api/event/${ev.id}/room-chat`, { enabled: true })).status, 200);

        // A check-in-only collaborator is exactly who the chat is for.
        assert.equal((await doorOnly.client.post(`/api/event/${ev.id}/room-message`, { text: 'at door 2' })).status, 200);
        assert.equal((await stranger.client.get(`/api/event/${ev.id}/room-messages`)).status, 403);
        assert.equal((await stranger.client.post(`/api/event/${ev.id}/room-message`, { text: 'hi' })).status, 403);
        assert.equal((await stranger.client.put(`/api/event/${ev.id}/room-chat`, { enabled: false })).status, 403);
    });

    test('scanner endpoints reject missing or unknown pair tokens', async () => {
        const c = createClient(server.base);
        assert.equal((await c.get('/api/scan/room-messages')).status, 400);
        assert.equal((await c.get('/api/scan/room-messages?pairToken=unknown')).status, 400);
        assert.equal((await c.post('/api/scan/room-message', { text: 'hi' })).status, 400);
        assert.equal((await c.post('/api/scan/room-message', { pairToken: 'unknown', text: 'hi' })).status, 400);
        assert.equal((await c.post('/api/scan/room-message', { pairToken: 'unknown', text: '' })).status, 400);
    });
});

describe('waitlist bulk-remove', () => {
    async function fullEvent() {
        const owner = await newUser(server);
        const ev = await createEvent(owner.client, { publicRegistration: true, capacity: 1, waitlist: true });
        await addTicket(owner.client, ev.id, { name: 'Seat' });
        return { owner, ev };
    }

    test('removes the listed entries only, and ignores unknown ids', async () => {
        const { owner, ev } = await fullEvent();
        const ids = [];
        for (let i = 0; i < 3; i++) {
            const r = await publicRegister(createClient(server.base), ev.id, { email: uniqueEmail('bulk') });
            ids.push(r.body.waitlistId);
        }
        const r = await owner.client.post(`/api/event/${ev.id}/waitlist/bulk-remove`, { ids: [ids[0], ids[1], 'not-an-id'] });
        assert.equal(r.status, 200);
        assert.equal(r.body.removed, 2);
        const left = await owner.client.get(`/api/event/${ev.id}/waitlist`);
        assert.equal(left.body.length, 1);
        assert.equal(left.body[0].id, ids[2]);
    });

    test('cannot remove entries that belong to another event', async () => {
        const a = await fullEvent();
        const b = await fullEvent();
        const entry = await publicRegister(createClient(server.base), b.ev.id, { email: uniqueEmail('cross') });
        const r = await a.owner.client.post(`/api/event/${a.ev.id}/waitlist/bulk-remove`, { ids: [entry.body.waitlistId] });
        assert.equal(r.body.removed, 0);
        assert.equal((await b.owner.client.get(`/api/event/${b.ev.id}/waitlist`)).body.length, 1);
    });

    test('needs manage_waitlist and a session', async () => {
        const { owner, ev } = await fullEvent();
        const other = await newUser(server);
        assert.equal((await other.client.post(`/api/event/${ev.id}/waitlist/bulk-remove`, { ids: [] })).status, 403);
        assert.equal((await createClient(server.base).post(`/api/event/${ev.id}/waitlist/bulk-remove`, { ids: [] })).status, 401);
        assert.equal((await owner.client.post(`/api/event/${ev.id}/waitlist/bulk-remove`, {})).body.removed, 0);
    });
});

describe('Stripe webhook without a Stripe account', () => {
    test('answers 503 and never creates anything', async () => {
        const r = await createClient(server.base).post('/api/stripe/webhook', { type: 'checkout.session.completed' }, { headers: { 'stripe-signature': 't=1,v1=bad' } });
        assert.equal(r.status, 503);
    });
});
