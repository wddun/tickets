// Event groups: one sign-up and one pass for a set of events. Each event stays
// an ordinary event and each member holds an ordinary ticket in it; what these
// tests pin down is the group layer on top: who gets tickets when, that the one
// pass code checks into whichever event the scanner is set to (and nowhere
// else), that it moves on to the next event, and the attendance leaderboard.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer } from './helpers/server.js';
import { createClient } from './helpers/client.js';
import { newUser, createEvent, updateEvent, addTicket, listTickets, scanLinkClient, setCapacity, uniqueEmail } from './helpers/factories.js';

let server, owner;
before(async () => {
    server = await startServer();
    owner = await newUser(server);
});
after(async () => { await server?.stop(); });

const anon = () => createClient(server.base);
const DAY = 86400000;
const at = (days) => new Date(Date.now() + days * DAY).toISOString();

async function newGroup(client = owner.client, name = 'Spring series') {
    const r = await client.post('/api/groups', { name, color: '#123456' });
    assert.equal(r.status, 200, r.text);
    return r.body.group;
}

async function groupEvent(group, fields = {}, { addMembers = true } = {}) {
    const r = await owner.client.post('/api/events', {
        name: fields.name || `Session ${crypto.randomUUID().slice(0, 6)}`,
        time: fields.time || at(1),
        endTime: fields.endTime || null,
        groupId: group.id,
        addGroupMembers: addMembers,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.event.groupId, group.id);
    return r.body.event;
}

async function addMember(group, { name = 'Ada Lovelace', email = uniqueEmail('member'), sendEmail = false } = {}) {
    const r = await owner.client.post(`/api/group/${group.id}/members`, { name, email, sendEmail });
    assert.equal(r.status, 200, r.text);
    return { ...r.body, email };
}

async function registerPublic(group, { name = 'Pat Public', email = uniqueEmail('pub') } = {}) {
    const r = await anon().post(`/api/group/${group.id}/register`, { name, email });
    return { r, email };
}

const scan = (client, token, eventId) => client.post('/api/validate', { token: `ticket:${token}`, eventId });

describe('making groups', () => {
    test('a group is private to its owner', async () => {
        const group = await newGroup();
        const stranger = await newUser(server);
        assert.equal((await stranger.client.get(`/api/group/${group.id}`)).status, 404);
        assert.equal((await stranger.client.get(`/api/group/${group.id}/leaderboard`)).status, 404);
        assert.equal((await stranger.client.post(`/api/group/${group.id}/members`, { name: 'X' })).status, 404);
        const mine = await owner.client.get('/api/groups');
        assert.ok(mine.body.some(g => g.id === group.id));
        const theirs = await stranger.client.get('/api/groups');
        assert.ok(!theirs.body.some(g => g.id === group.id));
    });

    test('paid events cannot join a group, and a grouped event cannot be given a price', async () => {
        const group = await newGroup();
        const paid = await createEvent(owner.client, { ticketPrice: 10 });
        const r = await owner.client.post(`/api/group/${group.id}/events`, { eventId: paid.id });
        assert.equal(r.status, 400);
        const ev = await groupEvent(group);
        const fresh = (await owner.client.get(`/api/event/${ev.id}`)).body;
        const u = await updateEvent(owner.client, fresh, { ticketPrice: '5' });
        assert.equal(u.status, 400, 'pricing a grouped event must be refused');
    });

    test("you can only add an event you can manage", async () => {
        const group = await newGroup();
        const stranger = await newUser(server);
        const theirs = await createEvent(stranger.client);
        const r = await owner.client.post(`/api/group/${group.id}/events`, { eventId: theirs.id });
        assert.equal(r.status, 400);
    });
});

describe('signing people up', () => {
    test('adding a person gives them a ticket to every upcoming event in the group', async () => {
        const group = await newGroup();
        const a = await groupEvent(group, { time: at(1) });
        const b = await groupEvent(group, { time: at(8) });
        const past = await groupEvent(group, { time: at(-10) });
        const m = await addMember(group);
        assert.equal(m.sync.issued, 2, 'ended events are skipped');
        for (const ev of [a, b]) {
            const tickets = await listTickets(owner.client, ev.id);
            assert.equal(tickets.filter(t => t.email === m.email).length, 1);
        }
        assert.equal((await listTickets(owner.client, past.id)).length, 0);
    });

    test('creating an event in a group can give every member a ticket, or not', async () => {
        const group = await newGroup();
        await addMember(group);
        await addMember(group);
        const withAll = await groupEvent(group, {}, { addMembers: true });
        const without = await groupEvent(group, {}, { addMembers: false });
        assert.equal((await listTickets(owner.client, withAll.id)).length, 2);
        assert.equal((await listTickets(owner.client, without.id)).length, 0);
        const r = await owner.client.post(`/api/group/${group.id}/events/${without.id}/add-members`);
        assert.equal(r.status, 200);
        assert.equal(r.body.sync.issued, 2);
        assert.equal((await listTickets(owner.client, without.id)).length, 2);
    });

    test('capacity is respected: a member who does not fit is counted, not seated', async () => {
        const group = await newGroup();
        const ev = await groupEvent(group, {}, { addMembers: false });
        await setCapacity(owner.client, ev.id, 1);
        await addMember(group);
        await addMember(group);
        const tickets = await listTickets(owner.client, ev.id);
        assert.equal(tickets.length, 1);
    });

    test('public sign-up issues tickets and emails one pass; a repeat address gets the pass re-sent, not shown', async () => {
        const group = await newGroup(owner.client, 'Public group');
        const ev = await groupEvent(group);
        server.clearEmails();
        const { r, email } = await registerPublic(group);
        assert.equal(r.status, 200, r.text);
        assert.ok(r.body.token);
        const mail = await server.waitForEmail(m => m.to === email && /group pass/i.test(m.subject));
        assert.match(mail.html, new RegExp(`/g/${r.body.token}`));
        assert.equal((await listTickets(owner.client, ev.id)).length, 1);
        // No per-event confirmation email for group tickets.
        assert.equal(server.emails().filter(m => m.to === email).length, 1);

        const again = await anon().post(`/api/group/${group.id}/register`, { name: 'Someone', email: email.toUpperCase() });
        assert.equal(again.status, 200);
        assert.equal(again.body.alreadyRegistered, true);
        assert.equal(again.body.token, undefined, 'never hand an existing pass to whoever typed the address');
    });

    test('sign-up can be closed', async () => {
        const group = await newGroup();
        await owner.client.put(`/api/group/${group.id}`, { registrationOpen: false });
        const { r } = await registerPublic(group);
        assert.equal(r.status, 403);
    });

    test('adding an existing event links tickets people already hold instead of issuing a second', async () => {
        const group = await newGroup();
        const ev = await createEvent(owner.client);
        const email = uniqueEmail('early');
        await addTicket(owner.client, ev.id, { name: 'Early Bird', email });
        await addMember(group, { name: 'Early Bird', email });
        const r = await owner.client.post(`/api/group/${group.id}/events`, { eventId: ev.id, addMembers: true });
        assert.equal(r.status, 200, r.text);
        assert.equal((await listTickets(owner.client, ev.id)).length, 1);
    });

    test("importing an event's attendees makes them members", async () => {
        const group = await newGroup();
        const ev = await createEvent(owner.client);
        await addTicket(owner.client, ev.id, { name: 'One' });
        await addTicket(owner.client, ev.id, { name: 'Two' });
        const r = await owner.client.post(`/api/group/${group.id}/events`, { eventId: ev.id, importAttendees: true });
        assert.equal(r.body.imported, 2);
        const members = await owner.client.get(`/api/group/${group.id}/members`);
        assert.equal(members.body.members.length, 2);
    });
});

describe('scanning a group pass', () => {
    async function setup() {
        const group = await newGroup();
        const first = await groupEvent(group, { name: 'First', time: at(-0.1), endTime: at(0.1) });
        const second = await groupEvent(group, { name: 'Second', time: at(7) });
        const { r } = await registerPublic(group);
        return { group, first, second, token: r.body.token };
    }

    test('checks into whichever event the scanner is set to, once each', async () => {
        const { first, second, token } = await setup();
        const one = await scan(owner.client, token, first.id);
        assert.equal(one.body.status, 'valid', one.text);
        assert.equal(one.body.groupPass, true);
        assert.equal(one.body.eventId, first.id);
        assert.equal((await scan(owner.client, token, first.id)).body.status, 'used');
        assert.equal((await scan(owner.client, token, second.id)).body.status, 'valid');
    });

    test('with no event chosen, or at an event outside the group, it is refused', async () => {
        const { token } = await setup();
        const none = await owner.client.post('/api/validate', { token: `ticket:${token}` });
        assert.equal(none.body.status, 'invalid');
        assert.match(none.body.message, /choose which event/i);
        const other = await createEvent(owner.client);
        assert.equal((await scan(owner.client, token, other.id)).body.status, 'invalid');
    });

    test('a scanner not authorized for the event cannot use it, and nothing is issued', async () => {
        const { group, token } = await setup();
        const late = await groupEvent(group, {}, { addMembers: false });
        const stranger = await newUser(server);
        const r = await scan(stranger.client, token, late.id);
        assert.equal(r.status, 401);
        assert.equal((await listTickets(owner.client, late.id)).length, 0);
    });

    test('a member with no ticket yet is issued one at the door, unless the event is full', async () => {
        const { group, token } = await setup();
        const late = await groupEvent(group, {}, { addMembers: false });
        const r = await scan(owner.client, token, late.id);
        assert.equal(r.body.status, 'valid', r.text);
        assert.equal(r.body.issuedAtDoor, true);

        const full = await groupEvent(group, {}, { addMembers: false });
        await setCapacity(owner.client, full.id, 1);
        await addTicket(owner.client, full.id, { name: 'Somebody else' });
        const refused = await scan(owner.client, token, full.id);
        assert.equal(refused.body.status, 'invalid');
        assert.match(refused.body.message, /full/i);
    });

    test('works through a scan link for the event', async () => {
        const { first, token } = await setup();
        const { client } = await scanLinkClient(server, owner.client, first.id);
        const r = await scan(client, token, first.id);
        assert.equal(r.body.status, 'valid', r.text);
    });

    test('the pass moves on to the next event once checked in', async () => {
        const { first, second, token } = await setup();
        let pass = await anon().get(`/api/group-pass/${token}`);
        assert.equal(pass.body.current.id, first.id);
        await scan(owner.client, token, first.id);
        pass = await anon().get(`/api/group-pass/${token}`);
        assert.equal(pass.body.current.id, second.id);
        assert.equal(pass.body.attendedCount, 1);
    });

    test('offline backup keys the member on their pass and replays it', async () => {
        const { first, token } = await setup();
        await owner.client.put(`/api/event/${first.id}/offline-backup`, { enabled: true, fallbackMs: 3000 });
        const snap = await owner.client.post(`/api/event/${first.id}/offline-snapshot`, {});
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        assert.ok(snap.body.tickets.some(t => t.h === hash));
        const sync = await owner.client.post(`/api/event/${first.id}/offline-sync`, {
            scans: [{ id: 'q1', token: `ticket:${token}`, scannedAt: new Date().toISOString() }],
        });
        assert.equal(sync.body.results[0].result, 'applied', sync.text);
    });
});

describe('people, leaderboard and export', () => {
    test('ranks members by events attended and exports a CSV with a column per event', async () => {
        const group = await newGroup(owner.client, 'Board group');
        const e1 = await groupEvent(group, { name: 'Week 1', time: at(-0.1), endTime: at(0.1) });
        const e2 = await groupEvent(group, { name: 'Week 2', time: at(-0.05), endTime: at(0.2) });
        const a = await registerPublic(group, { name: 'Alice' });
        const b = await registerPublic(group, { name: 'Bob' });
        await registerPublic(group, { name: 'Carol' });
        await scan(owner.client, a.r.body.token, e1.id);
        await scan(owner.client, a.r.body.token, e2.id);
        await scan(owner.client, b.r.body.token, e1.id);

        const board = await owner.client.get(`/api/group/${group.id}/leaderboard`);
        assert.equal(board.status, 200);
        assert.deepEqual(board.body.rows.map(r => [r.name, r.attended, r.rank]), [['Alice', 2, 1], ['Bob', 1, 2], ['Carol', 0, 3]]);
        assert.equal(board.body.rows[0].possible, 2);

        const csv = await owner.client.get(`/api/group/${group.id}/leaderboard.csv`);
        assert.equal(csv.status, 200);
        assert.match(csv.headers.get('content-type'), /text\/csv/);
        const lines = csv.text.split('\r\n');
        assert.match(lines[0], /"Week 1","Week 2"$/);
        assert.match(lines[1], /^"1","Alice".*"Yes","Yes"$/);
    });

    test('removing a member cancels their unused upcoming tickets and stops their pass', async () => {
        const group = await newGroup();
        const ev = await groupEvent(group);
        const { r } = await registerPublic(group);
        const members = await owner.client.get(`/api/group/${group.id}/members`);
        const del = await owner.client.del(`/api/group/${group.id}/members/${members.body.members[0].memberId}`);
        assert.equal(del.status, 200);
        assert.equal(del.body.ticketsRemoved, 1);
        assert.equal((await listTickets(owner.client, ev.id)).length, 0);
        assert.equal((await scan(owner.client, r.body.token, ev.id)).body.status, 'invalid');
        assert.equal((await anon().get(`/api/group-pass/${r.body.token}`)).status, 404);
    });

    test('editing a member updates the name on their tickets', async () => {
        const group = await newGroup();
        const ev = await groupEvent(group);
        const m = await addMember(group, { name: 'Old Name' });
        await owner.client.put(`/api/group/${group.id}/members/${m.member.id}`, { name: 'New Name' });
        const [t] = await listTickets(owner.client, ev.id);
        assert.equal(t.name, 'New Name');
    });

    test('deleting a group keeps its events and tickets', async () => {
        const group = await newGroup();
        const ev = await groupEvent(group);
        await addMember(group);
        const del = await owner.client.del(`/api/group/${group.id}`);
        assert.equal(del.status, 200);
        const fresh = await owner.client.get(`/api/event/${ev.id}`);
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.groupId, null);
        assert.equal((await listTickets(owner.client, ev.id)).length, 1);
    });

    test('My Tickets shows the group pass instead of each event ticket', async () => {
        const group = await newGroup(owner.client, 'Mine group');
        await groupEvent(group);
        await groupEvent(group, { time: at(3) });
        const { r, email } = await registerPublic(group);
        server.clearEmails();
        await anon().post('/api/my-tickets/request-link', { email });
        const mail = await server.waitForEmail(m => m.to === email && /sign-in link/i.test(m.subject));
        const token = mail.html.match(/my-tickets\.html\?token=([0-9a-f]+)/)[1];
        const client = anon();
        await client.post('/api/my-tickets/verify', { token });
        const list = await client.get('/api/my-tickets');
        assert.equal(list.body.registrations.length, 0);
        assert.equal(list.body.groupPasses.length, 1);
        assert.equal(list.body.groupPasses[0].token, r.body.token);
    });

    test('the events list names each event’s group, for the scanners', async () => {
        const group = await newGroup(owner.client, 'Named group');
        const ev = await groupEvent(group);
        const list = await owner.client.get('/api/events');
        const row = list.body.find(e => e.id === ev.id);
        assert.equal(row.groupName, 'Named group');
    });
});
