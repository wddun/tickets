import express from 'express';
import { db, stmt, rowToTicket, rowToEvent, rowToUser, rowToDiscountCode, rowToWaitlistEntry, rowToGiveawayWinner, getWalletDevicesBySerials, getTicketsByTokens, DUPLICABLE_EVENT_COLUMNS, archiveEvent, recordAccountDeletion, purgeExpiredDeletions, backfillOrphanedDeletions } from './db-sqlite.js';
import { nanoid } from 'nanoid';
import QRCode from 'qrcode';
import { SESClient, SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import fs from 'fs';
import { PKPass } from 'passkit-generator';
import JSZip from 'jszip';
import multer from 'multer';
import sharp from 'sharp';

import compression from 'compression';
import session from 'express-session';
import FileStoreFactory from 'session-file-store';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import http2 from 'http2';
import os from 'os';
import { AsyncLocalStorage } from 'async_hooks';
import * as phone from './phone.js';
import * as sms from './sms.js';
const FileStore = FileStoreFactory(session);

dotenv.config({ quiet: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3002;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const REPLY_TO_EMAIL = 'support@willstechsupport.com';

// One definition of the password rule, so signup, reset and change can't
// drift apart — signup used to accept a single character.
const MIN_PASSWORD_LENGTH = 8;

const stripeMode = (process.env.STRIPE_MODE || 'live').toUpperCase();
const stripeSecretKey = process.env[`STRIPE_SECRET_KEY_${stripeMode}`];
const stripeWebhookSecret = process.env[`STRIPE_WEBHOOK_SECRET_${stripeMode}`];
let stripe = null;
if (stripeSecretKey) {
    const _require = createRequire(import.meta.url);
    try {
        _require.resolve('stripe');
        const { default: Stripe } = await import('stripe');
        stripe = new Stripe(stripeSecretKey, { apiVersion: '2023-10-16' });
        console.log(`[stripe] Mode: ${stripeMode.toLowerCase()} (${stripeSecretKey.startsWith('sk_test') ? 'sandbox' : 'live charges'})`);
    } catch { console.warn('[stripe] Package not installed — Stripe features disabled.'); }
}

const logBuffer = [];
const MAX_LOG_ENTRIES = 1000;
// The System panel's live log viewer (see GET /api/admin/logs/stream below) —
// a plain Set of open SSE responses, pushed to at the bottom of log() itself
// so every single call site gets streaming for free, the same way they
// already get buffering for free. Declared up here, ahead of anywhere an
// admin SSE route could register a client, since log() can fire before the
// rest of the app finishes setting up (e.g. during startup logging).
const adminLogStreamClients = new Set();
// Every call site already prefixes its own message with a bracketed tag —
// [ERR]/[error], [warn], [OK]/[note] — that convention predates this and is
// used verbatim rather than adding a level param to every one of the
// hundreds of existing log() calls across the file. A message with none of
// these lands as 'info', same as it always implicitly was.
function inferLogLevel(msg) {
    if (/\[(ERR|ERROR|FATAL)\]/i.test(msg)) return 'error';
    if (/\[warn(ing)?\]/i.test(msg)) return 'warn';
    return 'info';
}
// Which event a log line is about. A request carries a small context (set up by
// the middleware right after the session middleware) that log() reads, so a line
// written anywhere inside a request for /api/event/:id/... is tagged with no change
// at the call site. Routes that only learn the event later (a Wallet serial, a
// scanned token) call setLogEvent() once they know it; background jobs pass
// { eventId } as log()'s third argument.
const logContext = new AsyncLocalStorage();
function setLogEvent(eventId) {
    const store = logContext.getStore();
    if (store && eventId) store.eventId = eventId;
}
function eventIdFromRequest(req) {
    if (!req) return null;
    if (req.params?.eventId) return req.params.eventId;
    if (req.apiKey?.eventId) return req.apiKey.eventId;
    if (req.session?.scanLink?.eventId) return req.session.scanLink.eventId;
    if (req.params?.id && /^\/api\/events?\/:id\b/.test(req.route?.path || '')) return req.params.id;
    return null;
}
function logEventFor(explicit) {
    const store = logContext.getStore();
    const eventId = explicit || store?.eventId || eventIdFromRequest(store?.req) || null;
    if (!eventId) return null;
    let eventName = null;
    try { eventName = stmt.events.byId.get(eventId)?.name || null; } catch (_) {}
    return { eventId, eventName };
}
function log(tag, msg, opts = {}) {
    const ev = logEventFor(opts.eventId);
    const entry = { time: new Date().toISOString(), tag, msg, level: inferLogLevel(msg) };
    if (ev) { entry.eventId = ev.eventId; entry.eventName = ev.eventName; }
    console.log(`[${entry.time}] [${tag}] ${msg}${ev ? `  [event ${ev.eventId}]` : ''}`);
    logBuffer.unshift(entry);
    if (logBuffer.length > MAX_LOG_ENTRIES) logBuffer.pop();
    if (adminLogStreamClients.size) {
        const chunk = `data: ${JSON.stringify({ type: 'log', entry })}\n\n`;
        for (const client of adminLogStreamClients) {
            try { client.write(chunk); } catch { adminLogStreamClients.delete(client); }
        }
    }
}
function getIP(req) {
    return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
}

// Persistent audit trail (separate from the in-memory `log()` ring buffer
// above, which is lost on every restart and isn't meant for accountability —
// this is for "who did what, when" on consequential actions: event/ticket
// mutations, check-ins, refunds, discount codes, access changes.
function logAudit(req, { eventId = null, action, details = null }) {
    try {
        const userId = req.session?.userId || null;
        const user = userId ? rowToUser(stmt.users.byId.get(userId)) : null;
        stmt.auditLog.insert.run(
            nanoid(10),
            userId,
            user?.email || null,
            eventId,
            action,
            details ? JSON.stringify(details) : null,
            getIP(req),
            new Date().toISOString()
        );
    } catch (err) {
        log('audit', `[ERROR] Failed to write audit entry — action: ${action}  error: ${err.message}`);
    }
}

const ses = new SESClient({
    region: process.env.AWS_REGION || 'us-east-1',
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

// Serialised email queue — guarantees a minimum gap between SES sends.
// SES default rate for new accounts is 1/sec; set SES_MIN_INTERVAL_MS in .env to tune.
const SES_INTERVAL_MS = parseInt(process.env.SES_MIN_INTERVAL_MS || '100');
let emailChain = Promise.resolve();

// Visibility into the queue above, for the admin System panel — separate
// from emailChain itself, which only ever needs to know "the last task",
// not how many are waiting behind it. queueDepth counts every send() called
// but not yet settled (queued + the one actively sending); recent is a
// small ring buffer of outcomes so "is it stuck or just slow" has an answer
// without grepping logs.
let emailQueueDepth = 0;
const emailActivity = [];
const MAX_EMAIL_ACTIVITY = 100;
function recordEmailActivity(entry) {
    emailActivity.unshift({ time: new Date().toISOString(), ...entry });
    if (emailActivity.length > MAX_EMAIL_ACTIVITY) emailActivity.pop();
}

// Same idea, for door activity — scans (from recordScan, the one place
// every /api/validate outcome already funnels through) and Wallet pass
// downloads. Instance-wide, not per-event, since the System panel is a
// super-admin surface looking across everything at once.
const recentActivity = [];
const MAX_RECENT_ACTIVITY = 150;
function recordActivity(type, details) {
    recentActivity.unshift({ time: new Date().toISOString(), type, ...details });
    if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.pop();
}

// Gmail (and several other clients) strip `data:` URI images out of HTML
// email bodies as a security measure — they only render images that are
// attached to the message and referenced by Content-ID (`cid:`). So any
// email carrying inline images (QR codes, the wallet badge) must be sent
// as a raw multipart/related MIME message rather than through SES's plain
// SendEmailCommand, which has no way to attach anything.
function wrapBase64Lines(buf) {
    return buf.toString('base64').replace(/(.{76})/g, '$1\r\n');
}

// Small HTML→plain-text reducer for the mandatory text/plain alternative —
// not meant to preserve exact formatting, just to give mail filters a normal
// multipart/alternative message instead of an HTML-only one. Missing the
// plain-text part is a well-known spam-score signal at strict mail systems
// (university/enterprise filters especially).
function htmlToPlainText(html) {
    return html
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
            const t = inner.replace(/<[^>]+>/g, '').trim();
            return t && t !== href ? `${t} (${href})` : href;
        })
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&mdash;/gi, '—')
        .replace(/&ndash;/gi, '–')
        .replace(/&hellip;/gi, '…')
        .replace(/&copy;/gi, '©')
        .replace(/&reg;/gi, '®')
        .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&quot;/gi, '"')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// multipart/alternative(text/plain, multipart/related(text/html, inline images))
// — the standard nesting for "plain fallback + rich HTML with inline images".
// Alternative parts are ordered least- to most-preferred per RFC 2046, so
// plain text comes first and the HTML+images part comes last.
// Attachments split two ways: anything carrying a `cid` is an inline image
// referenced from the HTML and belongs inside multipart/related; everything
// else (the .ics calendar invite) is a genuine file attachment and has to sit
// in an outer multipart/mixed instead. Putting a calendar part inside
// multipart/related as `inline` is what makes clients quietly ignore it rather
// than offering "Add to Calendar".
//
//   multipart/mixed
//   ├── multipart/alternative
//   │   ├── text/plain
//   │   └── multipart/related
//   │       ├── text/html
//   │       └── inline images (cid:)
//   └── file attachments
function buildRawMimeEmail({ from, to, replyTo, subject, html, text, attachments = [] }) {
    const mixedBoundary = `b_${crypto.randomBytes(16).toString('hex')}`;
    const altBoundary = `b_${crypto.randomBytes(16).toString('hex')}`;
    const relBoundary = `b_${crypto.randomBytes(16).toString('hex')}`;
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;

    const inlineParts = attachments.filter(a => a.cid);
    const fileParts = attachments.filter(a => !a.cid);

    const lines = [
        `From: ${from}`,
        `To: ${to}`,
    ];
    if (replyTo) lines.push(`Reply-To: ${replyTo}`);
    lines.push(`Subject: ${encodedSubject}`);
    lines.push(`MIME-Version: 1.0`);

    if (fileParts.length) {
        lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
        lines.push('');
        lines.push(`--${mixedBoundary}`);
    }

    lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    lines.push('');

    lines.push(`--${altBoundary}`);
    lines.push(`Content-Type: text/plain; charset=UTF-8`);
    lines.push(`Content-Transfer-Encoding: base64`);
    lines.push('');
    lines.push(wrapBase64Lines(Buffer.from(text, 'utf8')));

    lines.push(`--${altBoundary}`);
    lines.push(`Content-Type: multipart/related; boundary="${relBoundary}"`);
    lines.push('');
    lines.push(`--${relBoundary}`);
    lines.push(`Content-Type: text/html; charset=UTF-8`);
    lines.push(`Content-Transfer-Encoding: base64`);
    lines.push('');
    lines.push(wrapBase64Lines(Buffer.from(html, 'utf8')));

    for (const att of inlineParts) {
        lines.push(`--${relBoundary}`);
        lines.push(`Content-Type: ${att.contentType}`);
        lines.push(`Content-Transfer-Encoding: base64`);
        lines.push(`Content-ID: <${att.cid}>`);
        lines.push(`Content-Disposition: inline; filename="${att.filename}"`);
        lines.push('');
        lines.push(wrapBase64Lines(att.content));
    }
    lines.push(`--${relBoundary}--`);
    lines.push(`--${altBoundary}--`);

    for (const att of fileParts) {
        lines.push(`--${mixedBoundary}`);
        lines.push(`Content-Type: ${att.contentType}${att.contentType.startsWith('text/') ? '; charset=UTF-8' : ''}${att.method ? `; method=${att.method}` : ''}`);
        lines.push(`Content-Transfer-Encoding: base64`);
        lines.push(`Content-Disposition: attachment; filename="${att.filename}"`);
        lines.push('');
        lines.push(wrapBase64Lines(att.content));
    }
    if (fileParts.length) lines.push(`--${mixedBoundary}--`);

    return lines.join('\r\n');
}

// EMAIL_SINK diverts every outgoing email to a JSONL file instead of SES.
// It exists for the test suite: a test run must never send real mail, and
// asserting on what would have been sent is the only way to cover the email
// content itself. Unset in production, where this whole branch is dead.
const EMAIL_SINK = process.env.EMAIL_SINK || null;
function sinkEmail(payload) {
    try {
        fs.appendFileSync(EMAIL_SINK, JSON.stringify({ ...payload, at: new Date().toISOString() }) + '\n');
    } catch (err) {
        console.warn('[email-sink] write failed:', err.message);
    }
}

async function sendEmail({ to, subject, html, registrationId, fromName, replyTo, attachments = [] }) {
    if (EMAIL_SINK) {
        sinkEmail({
            to, subject, html, registrationId, fromName, replyTo,
            attachments: attachments.map(a => ({ filename: a.filename, cid: a.cid, contentType: a.contentType }))
        });
        return { MessageId: 'sink-' + nanoid(8) };
    }
    emailQueueDepth++;
    const task = emailChain.then(() => new Promise(r => setTimeout(r, SES_INTERVAL_MS))).then(async () => {
        // Append legitimacy footer to every email
        const footer = `<div style="text-align:center; margin-top:40px; padding-top:24px; border-top:1px solid #e5e7eb; font-size:12px; color:#6b7280;">
            <p style="margin:0 0 8px; color:#4b5563;"><strong>Will's Tech Support</strong></p>
            <p style="margin:0 0 12px; color:#6b7280;">Questions? Reply to this email or visit <a href="${BASE_URL}" style="color:#0284c7; text-decoration:none;">our support page</a></p>
            <p style="margin:0; color:#9ca3af; font-size:11px;">&copy; 2026 Will's Tech Support. All rights reserved.<br>This is an automated message — please do not reply with sensitive information.</p>
        </div>`;
        // Most callers pass a bare fragment (footer just appends), but the
        // ticket/winner email is a full document (see buildTicketEmailHtml) —
        // appending after </html> would put the footer outside the document.
        const withFooter = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : html + footer;
        const text = htmlToPlainText(withFooter);

        const sesFrom = (process.env.SES_FROM || '').trim();
        // Only wrap in display-name format if sesFrom is a plain email (no angle brackets already)
        const source = (fromName && sesFrom && !sesFrom.includes('<'))
            ? `"${fromName.replace(/["<>\\]/g, '').trim()}" <${sesFrom}>`
            : sesFrom;

        if (attachments.length) {
            const raw = buildRawMimeEmail({ from: source, to, replyTo, subject, html: withFooter, text, attachments });
            return ses.send(new SendRawEmailCommand({ Source: source, RawMessage: { Data: Buffer.from(raw, 'utf8') } }));
        }

        return ses.send(new SendEmailCommand({
            Source: source,
            Destination: { ToAddresses: [to] },
            ReplyToAddresses: replyTo ? [replyTo] : undefined,
            Message: {
                Subject: { Data: subject, Charset: 'UTF-8' },
                Body: {
                    Html: { Data: withFooter, Charset: 'UTF-8' },
                    Text: { Data: text, Charset: 'UTF-8' }
                }
            }
        }));
    });
    // Keep the chain alive even if this send fails, so later sends still run
    emailChain = task.catch(() => { });
    // Separate subscribers purely for the System panel's visibility — don't
    // touch what `task` itself resolves/rejects with, callers await that
    // directly and must see the real SES result (or error) unchanged.
    task.then(() => {
        emailQueueDepth--;
        recordEmailActivity({ to, subject, status: 'sent' });
    }).catch((err) => {
        emailQueueDepth--;
        recordEmailActivity({ to, subject, status: 'failed', error: err.message });
    });
    return task;
}

// One verification email, used by every path that creates an account —
// ordinary signup, resend, and claiming a room through a share link. The
// link-claim path used to create an account with no verify token at all,
// which quietly exempted it from the check /api/auth/login makes.
function sendVerificationEmail(email, verifyToken) {
    const verifyURL = `${BASE_URL}/verify-email.html?token=${verifyToken}`;
    return sendEmail({
        to: email,
        subject: 'Verify your WTS Tickets account',
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;">
  <div style="text-align:center;margin-bottom:28px;">
    <div style="background:#1a1f3c;display:inline-block;padding:14px 20px;border-radius:12px;">
      <span style="color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.5px;">WTS Tickets</span>
    </div>
  </div>
  <h2 style="font-size:22px;font-weight:700;color:#1a1f3c;margin:0 0 10px;">Verify your email</h2>
  <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 28px;">
    Thank you for creating an account. Please click the button below to verify your email address and activate your account.
  </p>
  <div style="text-align:center;margin-bottom:28px;">
    <a href="${verifyURL}" style="background:#c4294a;color:#fff;text-decoration:none;font-size:16px;font-weight:700;padding:14px 32px;border-radius:10px;display:inline-block;">
      Verify Email Address
    </a>
  </div>
  <p style="color:#94a3b8;font-size:13px;line-height:1.6;margin:0;">
    This link will expire in 24 hours. If you did not create this account, no further action is required.
  </p>
  <div style="margin-top:12px;padding:12px 14px;background:#f8fafc;border-radius:8px;word-break:break-all;">
    <span style="color:#64748b;font-size:12px;">${verifyURL}</span>
  </div>
</div>`,
    });
}

// ── Confirmation-email policy ────────────────────────────────────────────────
// Which ways of getting a ticket send the holder a confirmation. This used to
// be one boolean, skipConfirmationEmails, which covered only staff-issued
// tickets — an organiser running a giveaway could silence their own imports but
// had no way at all to stop the public registration form emailing every entrant.
// Now each source is switchable on its own.
//
//   public           — someone registering themselves: the public link, the
//                       kiosk, and the paid checkout receipt (which carries
//                       their only ticket)
//   door             — staff issuing a ticket at the door from the iOS app
//   import           — the Google Sheet watcher, CSV import, Apps Script,
//                       API imports
//   manual           — adding or editing an attendee from the dashboard
//   waitlistJoined   — sent the moment someone joins the waitlist
//   waitlistPromoted — sent when a waitlisted person is promoted: the claim
//                       link on a paid event, or the ticket itself on a free
//                       one (issueTicketForPayment's `source: 'waitlistPromoted'`
//                       calls route through here rather than always sending)
//
// Deliberately NOT covered, because switching them off would break the thing
// they exist for rather than just quieten it: password resets, and the
// operator's own Resend / Direct email / Bulk email actions, which are an
// explicit instruction to send.
const EMAIL_SOURCES = ['public', 'door', 'import', 'manual', 'waitlistJoined', 'waitlistPromoted'];

function eventEmailPolicy(event) {
    const stored = event && event.emailPolicy;
    if (stored && typeof stored === 'object') {
        const out = {};
        for (const src of EMAIL_SOURCES) out[src] = stored[src] !== false;
        return out;
    }
    // Never configured: reproduce the old flag's behaviour exactly, so no
    // existing event changes what it does the moment this ships.
    const skip = !!(event && event.skipConfirmationEmails);
    return { public: true, door: true, import: !skip, manual: !skip, waitlistJoined: true, waitlistPromoted: true };
}

// `explicitFlag` is a per-request override (the sheet watcher's own setting, an
// import's "don't email" tickbox) and always wins when present. A null `source`
// means the caller is not a policy-governed confirmation at all.
function shouldSendConfirmation(source, explicitFlag, event) {
    if (explicitFlag !== undefined && explicitFlag !== null) return explicitFlag !== false;
    if (!source) return true;
    return eventEmailPolicy(event)[source] !== false;
}

// ── Custom field definitions ─────────────────────────────────────────────────
// events.customFields used to be a bare array of label strings — a free-text
// value box next to each one, filled in only by staff (manual add, import,
// API). It's now an array of small definitions, so the same fields can be
// asked as real questions on the public registration form:
//   label            — the question text, and the key ticket.customFields
//                       values are stored under (unchanged from before)
//   type             — 'short_answer' (free text) or 'multiple_choice'
//   options          — the choices, multiple_choice only
//   required         — must be answered to submit the public form
//   showOnPublicForm — appears on register.html at all; a field left off
//                       still works exactly as before (staff-only)
// A bare string (the old shape) normalizes to a short-answer field that
// stays off the public form, so an event that predates this keeps behaving
// exactly as it did — nothing new appears on anyone's registration page
// until an organiser opts a field in.
function normalizeCustomFieldDef(raw) {
    if (typeof raw === 'string') {
        const label = raw.trim().slice(0, 100);
        return label ? { label, type: 'short_answer', options: [], required: false, showOnPublicForm: false } : null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const label = String(raw.label || '').trim().slice(0, 100);
    if (!label) return null;
    const type = raw.type === 'multiple_choice' ? 'multiple_choice' : 'short_answer';
    const options = type === 'multiple_choice'
        ? [...new Set((Array.isArray(raw.options) ? raw.options : []).map(o => String(o).trim().slice(0, 100)).filter(Boolean))].slice(0, 30)
        : [];
    // A multiple-choice field with nothing to choose from can't be answered —
    // drop it rather than store a question with no possible response.
    if (type === 'multiple_choice' && !options.length) return null;
    return {
        label,
        type,
        options,
        required: raw.required === true,
        showOnPublicForm: raw.showOnPublicForm === true,
    };
}

// The event's field definitions, normalized and deduplicated by label
// (case-insensitively — "Meal" and "meal" would otherwise collide as two
// different ticket.customFields keys that look identical to an organiser).
function eventCustomFieldDefs(event) {
    const raw = Array.isArray(event?.customFields) ? event.customFields : [];
    const out = [];
    const seen = new Set();
    for (const entry of raw) {
        const def = normalizeCustomFieldDef(entry);
        if (!def) continue;
        const key = def.label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(def);
    }
    return out.slice(0, 20);
}

// Shapes and validates whatever a public registration submission sent as
// `customFields` against this event's public-facing definitions. Only a
// defined public field's label is ever accepted as a key — the public form
// can't smuggle arbitrary keys into a ticket's record by sending extra ones,
// and a field the organiser never opted into showing publicly can't be
// answered from here even if someone guesses its label.
function collectPublicCustomFields(event, rawBody) {
    const defs = eventCustomFieldDefs(event).filter(f => f.showOnPublicForm);
    const raw = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) ? rawBody : {};
    const out = {};
    for (const def of defs) {
        let val = raw[def.label];
        val = val === undefined || val === null ? '' : String(val).trim();
        if (def.type === 'multiple_choice') {
            if (val && !def.options.includes(val)) {
                return { error: `"${val}" is not a valid option for "${def.label}".` };
            }
        } else {
            val = val.slice(0, 500);
        }
        if (def.required && !val) return { error: `${def.label} is required.` };
        if (val) out[def.label] = val;
    }
    return { fields: out };
}

// Shared HTML email template used by all ticket confirmation emails
// Cached in memory (read once, reused for every email) so we're not doing
// disk I/O per send — this is a small static asset that never changes.
let _walletBadgeBuffer = null;
function getWalletBadgeBuffer() {
    if (!_walletBadgeBuffer) {
        _walletBadgeBuffer = fs.readFileSync(path.join(__dirname, 'public', 'apple-wallet-badge.png'));
    }
    return _walletBadgeBuffer;
}

// ── Event time formatting ──────────────────────────────────────────────────
// events.time is a true UTC instant. Rendering it needs an explicit zone:
// toLocaleString without `timeZone` uses the *server's* zone, which is UTC in
// production, so an 8pm Eastern event rendered as "12:00 AM" the next day in
// every email. Times are therefore always formatted in the event's own zone
// and always labelled (EDT/CST/…) so a reader never has to guess.
const DEFAULT_EVENT_TIMEZONE = process.env.DEFAULT_EVENT_TIMEZONE || 'America/New_York';

function isValidTimeZone(tz) {
    if (!tz || typeof tz !== 'string') return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function eventTimeZone(event) {
    return isValidTimeZone(event?.timezone) ? event.timezone : DEFAULT_EVENT_TIMEZONE;
}

function formatEventDateTime(value, event, { withWeekday = true, timeOnly = false, dateOnly = false, showZone = true } = {}) {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return '';
    const opts = { timeZone: eventTimeZone(event) };
    if (!dateOnly) {
        Object.assign(opts, { hour: 'numeric', minute: '2-digit', hour12: true });
        if (showZone) opts.timeZoneName = 'short';
    }
    if (!timeOnly) {
        Object.assign(opts, { month: 'long', day: 'numeric', year: 'numeric' });
        if (withWeekday) opts.weekday = 'long';
    }
    return d.toLocaleString('en-US', opts);
}

// "Thursday, August 20, 2026 at 8:00 PM – 9:15 PM EDT" — the zone label is
// attached to whichever part ends the string so it reads naturally.
function formatEventDateRange(event, { withWeekday = true } = {}) {
    if (!event?.time) return '';
    const start = formatEventDateTime(event.time, event, { withWeekday, showZone: !event.endTime });
    if (!event.endTime) return start;
    const tz = eventTimeZone(event);
    const sameDay = new Date(event.time).toLocaleDateString('en-US', { timeZone: tz })
        === new Date(event.endTime).toLocaleDateString('en-US', { timeZone: tz });
    const end = formatEventDateTime(event.endTime, event, { withWeekday, timeOnly: sameDay });
    return `${start} – ${end}`;
}

// Wall-clock parts of an instant *in a given zone* — needed wherever the
// calendar-local date/time matters rather than the absolute instant (Google's
// ctz parameter, "is this event tonight?" phrasing).
function zonedParts(value, timeZone) {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(d).reduce((acc, p) => (acc[p.type] = p.value, acc), {});
    // 'en-CA' renders midnight as 24 rather than 00 in some ICU builds.
    if (parts.hour === '24') parts.hour = '00';
    return parts;
}

// ── Calendar invites ───────────────────────────────────────────────────────
// Ticket emails carry the event as a real calendar attachment (.ics) plus a
// one-tap Google Calendar link, so attendees can add it without retyping
// anything. Apple Mail / Outlook surface an attached text/calendar part as an
// "Add to Calendar" affordance directly in the message.

// Events with no explicit end time get this much duration in the invite —
// an .ics with DTSTART == DTEND renders as a zero-length blip in most
// calendar clients rather than a normal block.
const DEFAULT_EVENT_DURATION_MS = 2 * 60 * 60 * 1000;

function icsEscape(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');
}

// RFC 5545 caps content lines at 75 octets; longer lines are folded onto
// continuation lines beginning with a single space. Folding by octet (not
// character) matters because escaped UTF-8 text can be multi-byte.
function icsFold(line) {
    const bytes = Buffer.from(line, 'utf8');
    if (bytes.length <= 75) return line;
    const parts = [];
    let start = 0;
    let limit = 75;
    while (start < bytes.length) {
        let end = Math.min(start + limit, bytes.length);
        // Don't split in the middle of a multi-byte sequence.
        while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        parts.push(bytes.subarray(start, end).toString('utf8'));
        start = end;
        limit = 74; // continuation lines lose one octet to the leading space
    }
    return parts.join('\r\n ');
}

function icsStamp(value) {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function eventCalendarWindow(event) {
    if (!event?.time) return null;
    const start = new Date(event.time);
    if (isNaN(start.getTime())) return null;
    let end = event.endTime ? new Date(event.endTime) : null;
    if (!end || isNaN(end.getTime()) || end <= start) {
        end = new Date(start.getTime() + DEFAULT_EVENT_DURATION_MS);
    }
    return { start, end };
}

// The event's venue, or nothing at all.
//
// Events created or edited without a location used to have their name written
// as the literal string 'Venue' (see /api/sheet/create-event and PUT
// /api/event/:id, which no longer do this). Downstream that placeholder read
// as a real venue, so tickets, wallet passes and reminder emails for an event
// with no location announced one called "Venue". Those rows are still in the
// database, so treat the placeholder as absent on the way out rather than
// rewriting people's data. Anything genuinely typed by an organiser — "TBD"
// included — is left alone, because they meant to say it.
function eventVenue(event) {
    let name = (event?.location?.name || '').trim();
    const address = (event?.location?.address || '').trim();
    if (name.toLowerCase() === 'venue') name = '';
    return { name, address, hasAny: !!(name || address) };
}

// ── Registration page themes ───────────────────────────────────────────────
//
// Presets for the public registration page, defined once here so the picker in
// the dashboard and the page itself can never disagree about what a theme is.
// Each is a small palette plus a couple of shape decisions; the event's own
// accent colour still wins when the theme says `useEventColor`.
const REGISTRATION_THEMES = [
    {
        key: 'classic',
        label: 'Classic',
        description: 'Clean and neutral. Uses your event colour as the accent.',
        useEventColor: true,
        vars: {
            bg: '#f3f4f6', surface: '#ffffff', text: '#111827', muted: '#6b7280',
            accent: '#4f46e5', accentText: '#ffffff', border: '#e5e7eb',
            radius: '14px', headerHeight: '150px', font: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        },
    },
    {
        key: 'professional',
        label: 'Professional',
        description: 'Restrained navy and slate. Good for conferences and corporate events.',
        useEventColor: false,
        vars: {
            bg: '#eef1f6', surface: '#ffffff', text: '#0f172a', muted: '#64748b',
            accent: '#1e3a8a', accentText: '#ffffff', border: '#dbe2ec',
            radius: '8px', headerHeight: '140px', font: "'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif",
        },
    },
    {
        key: 'fun',
        label: 'Fun',
        description: 'Bright and rounded, with a warm gradient header.',
        useEventColor: false,
        vars: {
            bg: '#fff7ed', surface: '#ffffff', text: '#1f2937', muted: '#78716c',
            accent: '#ea580c', accentText: '#ffffff', border: '#fed7aa',
            radius: '22px', headerHeight: '170px', font: "'Trebuchet MS', -apple-system, BlinkMacSystemFont, sans-serif",
            headerGradient: 'linear-gradient(135deg, #fb923c, #f43f5e 55%, #a855f7)',
        },
    },
    {
        key: 'midnight',
        label: 'Midnight',
        description: 'Dark background with a bright accent. Suits nightlife and concerts.',
        useEventColor: true,
        dark: true,
        vars: {
            bg: '#0b0f1a', surface: '#151b2b', text: '#f8fafc', muted: '#94a3b8',
            accent: '#38bdf8', accentText: '#0b0f1a', border: '#243049',
            radius: '16px', headerHeight: '170px', font: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        },
    },
    {
        key: 'garden',
        label: 'Garden',
        description: 'Soft greens and cream. Fits weddings, brunches and daytime events.',
        useEventColor: false,
        vars: {
            bg: '#f2f7f0', surface: '#ffffff', text: '#1f2a24', muted: '#6b7d70',
            accent: '#3f7d5a', accentText: '#ffffff', border: '#d9e6dc',
            radius: '18px', headerHeight: '160px', font: "Georgia, 'Times New Roman', serif",
        },
    },
];
const REGISTRATION_THEME_KEYS = REGISTRATION_THEMES.map(t => t.key);
const DEFAULT_REGISTRATION_THEME = 'classic';

function themeForEvent(event) {
    const key = REGISTRATION_THEME_KEYS.includes(event?.theme) ? event.theme : DEFAULT_REGISTRATION_THEME;
    const theme = REGISTRATION_THEMES.find(t => t.key === key);
    const vars = { ...theme.vars };
    // The event's own colour is the organiser's choice, so it takes precedence
    // over the preset's accent wherever the preset allows it.
    if (theme.useEventColor && event?.color) vars.accent = normalizeCssColor(event.color) || vars.accent;
    return { key: theme.key, label: theme.label, dark: !!theme.dark, vars };
}

// "rgb(99, 102, 241)" → "#6366f1"; passes hex through untouched.
function normalizeCssColor(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (s.startsWith('#')) return s;
    const nums = s.match(/\d+/g);
    if (!nums || nums.length < 3) return null;
    return '#' + nums.slice(0, 3).map(n => Math.max(0, Math.min(255, parseInt(n, 10))).toString(16).padStart(2, '0')).join('');
}

// Given a CSS color (hex or "rgb(r,g,b)"), returns black or white — whichever
// reads clearly against it — using the standard relative-luminance formula.
// Falls back to white (the old hardcoded value) if the color can't be parsed.
function contrastTextColor(raw) {
    const hex = normalizeCssColor(raw);
    if (!hex) return '#ffffff';
    const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!m) return '#ffffff';
    const [r, g, b] = m.slice(1).map(h => parseInt(h, 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luminance > 0.6 ? '#000000' : '#ffffff';
}

function eventLocationLine(event) {
    const { name, address } = eventVenue(event);
    if (name && address && name !== address) return `${name}, ${address}`;
    return name || address || '';
}

// Builds the VCALENDAR body for an event. `uid` should be stable per
// (event, recipient) so a re-sent ticket updates the existing calendar entry
// instead of creating a duplicate one.
function buildEventIcs(event, { uid, sequence = 0 } = {}) {
    const window = eventCalendarWindow(event);
    if (!window) return null;
    const stamp = icsStamp(new Date());
    const host = (() => { try { return new URL(BASE_URL).host; } catch { return 'tickets.local'; } })();

    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        `PRODID:-//Will's Tech Support//WTS Tickets//EN`,
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        `UID:${icsEscape(uid || `${event.id}@${host}`)}`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${icsStamp(window.start)}`,
        `DTEND:${icsStamp(window.end)}`,
        `SUMMARY:${icsEscape(event.name || 'Event')}`,
        `SEQUENCE:${Number.isFinite(sequence) ? sequence : 0}`,
        'STATUS:CONFIRMED',
        'TRANSP:OPAQUE',
    ];

    const location = eventLocationLine(event);
    if (location) lines.push(`LOCATION:${icsEscape(location)}`);
    lines.push(`URL:${icsEscape(BASE_URL)}`);
    lines.push('BEGIN:VALARM', 'TRIGGER:-PT1H', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(event.name || 'Event')}`, 'END:VALARM');
    lines.push('END:VEVENT', 'END:VCALENDAR');

    return lines.map(icsFold).join('\r\n') + '\r\n';
}

function googleCalendarUrl(event) {
    const window = eventCalendarWindow(event);
    if (!window) return null;
    const tz = eventTimeZone(event);
    // Wall-clock times plus ctz, rather than a UTC instant: this pins the entry
    // to the *venue's* zone, so it still reads as an 8pm event for someone
    // whose Google Calendar is set to a different timezone than the event.
    const local = (d) => {
        const p = zonedParts(d, tz);
        return p ? `${p.year}${p.month}${p.day}T${p.hour}${p.minute}${p.second}` : null;
    };
    const start = local(window.start);
    const end = local(window.end);
    if (!start || !end) return null;
    const params = new URLSearchParams({
        action: 'TEMPLATE',
        text: event.name || 'Event',
        dates: `${start}/${end}`,
        ctz: tz,
    });
    const location = eventLocationLine(event);
    if (location) params.set('location', location);
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// ── Ticket email templates ─────────────────────────────────────────────────
// The ticket email is a list of blocks stored per-event (events.emailTemplate),
// authored in the dashboard's drag-and-drop editor. Rendering lives here on the
// server and nowhere else — the editor's live preview calls back into this same
// renderer, so what an organiser sees is what actually gets mailed.
//
// Blocks are either *static* (text/button/image/divider — content comes from
// the template) or *dynamic* (tickets/eventDetails/calendar/changes/customFields
// — content comes from the send-time context and can't be typed by hand).

const EMAIL_TEXT_SIZES = { sm: 15, md: 16, lg: 18, xl: 22 };
const EMAIL_ALIGNMENTS = new Set(['left', 'center', 'right']);
const DEFAULT_TICKET_RETURN_TEXT = "Can't make it? [Return your {{ticketWord}}]({{returnUrl}}) so someone else can take the {{spotWord}}.";

function escEmailText(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Shared by the real winner-notification send and the email editor's "Winner
// Email" preview toggle, so the preview shows exactly what confirmWinner()
// actually mails rather than a hand-maintained approximation of it.
function giveawayWinnerIntroHtml(eventName, customMessage, prizeLabel) {
    const prizeHtml = prizeLabel ? ` Prize: <strong>${escEmailText(prizeLabel)}</strong>.` : '';
    return customMessage
        ? `${escEmailText(customMessage)}${prizeHtml}`
        : `Congratulations, you are a winner of the <strong>${escEmailText(eventName)}</strong> giveaway.${prizeHtml}`;
}

// The winner email is a fully independent template (own blocks, own design)
// once an organiser saves one — events.winnerEmailTemplate. Until then it
// mirrors whatever the ticket email currently is (customised or default),
// so a giveaway run before anyone's touched the Winner Email tab still gets
// a sensible layout instead of the bare built-in default.
function resolveWinnerEmailTemplate(event) {
    return event.winnerEmailTemplate
        ? normalizeEmailTemplate(event.winnerEmailTemplate)
        : normalizeEmailTemplate(event.emailTemplate);
}

// Only http(s)/mailto get through — a template is authored by an event owner,
// but the rendered result is mailed to third parties, so javascript:/data:
// URLs must never survive into the output.
function safeEmailUrl(value) {
    const url = String(value ?? '').trim();
    return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

// Same rule as safeEmailUrl, but an image block is the one place organisers
// commonly paste a path copied straight out of the browser (their event's
// own /uploads/... image) rather than a full URL — that's site-relative and
// resolves fine on the page, but a bare "/uploads/x.png" has no base to
// resolve against in an email client, so the image silently never loads.
// Absolute it against BASE_URL instead of just rejecting it.
function safeEmailImageUrl(value) {
    const url = String(value ?? '').trim();
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith('/')) return `${BASE_URL}${url}`;
    return null;
}

function safeEmailColor(value, fallback) {
    const color = String(value ?? '').trim();
    return /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(color) ? color : fallback;
}

function applyEmailVars(text, vars) {
    return String(text ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : match);
}

// Deliberately tiny markup dialect rather than raw HTML: organiser-authored
// text is escaped first, then a fixed set of inline patterns is re-enabled.
// That keeps arbitrary markup (and anything script-shaped) out of mail we send
// on their behalf, while still allowing bold/italic/links.
function renderEmailInline(text, vars) {
    let out = escEmailText(applyEmailVars(text, vars));
    out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, url) =>
        /^(https?:\/\/|mailto:)/i.test(url)
            ? `<a href="${url}" style="color:#2563eb;text-decoration:underline;">${label}</a>`
            : match);
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return out.replace(/\r?\n/g, '<br>');
}

const EMAIL_BLOCK_TYPES = new Set([
    'header', 'text', 'intro', 'eventImage', 'eventDetails', 'calendar', 'changes',
    'customFields', 'tickets', 'button', 'divider', 'spacer', 'image', 'footerNote',
    'ticketReturn',
]);

// A waitlist-join email has no ticket to attach yet, nothing to add to a
// calendar (there's no confirmed spot), and no per-registration edits or
// custom fields — so its palette is the same shared blocks minus everything
// that only makes sense once a ticket exists, plus one block only this email
// needs: waitlistPosition, the "you're #N in line" line. waitlistStatusButton
// is the equivalent of the `tickets` block here — dynamic, no props, content
// (the per-recipient status-page link) only exists at send time.
const WAITLIST_EMAIL_BLOCK_TYPES = new Set([
    'header', 'text', 'waitlistPosition', 'eventImage', 'eventDetails',
    'waitlistStatusButton', 'button', 'divider', 'spacer', 'image', 'footerNote',
]);

// The "a spot is available" email sent when a paid event's waitlist entry is
// promoted — was hardcoded HTML with no organiser control until this palette
// existed. Like the waitlist-join email it has no ticket yet, but it does
// need its own primary CTA (waitlistClaimButton, the "Complete Registration"
// link) rather than waitlistStatusButton's "check your position" link.
const WAITLIST_CLAIM_EMAIL_BLOCK_TYPES = new Set([
    'header', 'text', 'waitlistClaimButton', 'eventImage', 'eventDetails',
    'button', 'divider', 'spacer', 'image', 'footerNote',
]);

const DEFAULT_TICKET_EMAIL_TEMPLATE = {
    version: 1,
    settings: { accent: 'auto', pageBackground: '#f3f4f6', cardBackground: '#ffffff', subject: '' },
    blocks: [
        { id: 'b-eventimage', type: 'eventImage', props: {} },
        { id: 'b-header', type: 'header', props: { eyebrow: 'Your Registration Confirmation', title: '{{eventName}}' } },
        { id: 'b-greeting', type: 'text', props: { text: 'Dear **{{firstName}}**,', size: 'md', align: 'left', color: '#374151' } },
        // The one line that actually says *why* this particular email landed
        // — new registration, an edit, a resend, or (via giveawayWinnerIntroHtml)
        // a giveaway win. Every send path already computes this text and passes
        // it as `intro`; it only renders here, wherever this block sits in the
        // organiser's layout. Without it in the default template, every one of
        // those context-specific messages — including "you won!" — was
        // computed server-side and then silently dropped.
        { id: 'b-intro', type: 'intro', props: {} },
        // Deliberately says nothing the status line above it already said
        // ("your registration is confirmed" / "...updated" / "you won!") —
        // this is the one line in the default template that's the same on
        // every send, so it only carries the one piece of info that's true
        // regardless of context: the ticket lives in this email.
        { id: 'b-body', type: 'text', props: { text: "Please retain this email — it contains your ticket and is required for check-in at the event.", size: 'sm', align: 'left', color: '#555555' } },
        { id: 'b-details', type: 'eventDetails', props: { showMaps: true } },
        { id: 'b-calendar', type: 'calendar', props: { google: true, ics: true } },
        { id: 'b-changes', type: 'changes', props: {} },
        { id: 'b-fields', type: 'customFields', props: {} },
        { id: 'b-tickets', type: 'tickets', props: { showWallet: true, showToken: true } },
        { id: 'b-footer', type: 'footerNote', props: { lines: ["Retain this email as your entry ticket.", "Do not share your QR code with others."] } },
        { id: 'b-return', type: 'ticketReturn', props: { text: DEFAULT_TICKET_RETURN_TEXT } },
    ],
};

const DEFAULT_WAITLIST_EMAIL_TEMPLATE = {
    version: 1,
    settings: { accent: 'auto', pageBackground: '#f3f4f6', cardBackground: '#ffffff', subject: 'You are on the waitlist for {{eventName}}' },
    blocks: [
        { id: 'b-header', type: 'header', props: { eyebrow: 'Waitlist Confirmation', title: '{{eventName}}' } },
        { id: 'b-position', type: 'waitlistPosition', props: {} },
        { id: 'b-body', type: 'text', props: { text: 'You will be notified by email if a spot becomes available. You may check your position at any time.', size: 'sm', align: 'left', color: '#64748b' } },
        { id: 'b-button', type: 'waitlistStatusButton', props: {} },
    ],
};

const DEFAULT_WAITLIST_CLAIM_EMAIL_TEMPLATE = {
    version: 1,
    settings: { accent: 'auto', pageBackground: '#f3f4f6', cardBackground: '#ffffff', subject: 'A spot is available for {{eventName}}' },
    blocks: [
        { id: 'b-header', type: 'header', props: { eyebrow: 'Waitlist Update', title: 'A Spot Is Available' } },
        { id: 'b-body', type: 'text', props: { text: 'A ticket for **{{eventName}}** has become available and is reserved for you.', size: 'sm', align: 'left', color: '#475569' } },
        { id: 'b-window', type: 'text', props: { text: 'This reservation will be held for **{{claimWindow}}**. Please complete your registration within that time to keep your spot.', size: 'sm', align: 'left', color: '#64748b' } },
        { id: 'b-button', type: 'waitlistClaimButton', props: {} },
    ],
};

// Coerces whatever the client sent into a template we're willing to render.
// Unknown block types and unknown props are dropped rather than rejected so a
// newer editor talking to an older server degrades instead of erroring.
// Shared by the ticket/winner editor and the waitlist editor — only the
// allowed block-type set and the fallback default differ between them.
function normalizeEmailTemplateWith(raw, allowedTypes, defaultTemplate) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.blocks)) {
        return JSON.parse(JSON.stringify(defaultTemplate));
    }
    const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    const blocks = raw.blocks
        .filter(b => b && typeof b === 'object' && allowedTypes.has(b.type))
        .slice(0, 40)
        .map((b, i) => {
            const p = b.props && typeof b.props === 'object' ? b.props : {};
            const props = {};
            switch (b.type) {
                case 'header':
                    props.eyebrow = String(p.eyebrow ?? '').slice(0, 120);
                    props.title = String(p.title ?? '{{eventName}}').slice(0, 200);
                    break;
                case 'text':
                    props.text = String(p.text ?? '').slice(0, 4000);
                    props.size = EMAIL_TEXT_SIZES[p.size] ? p.size : 'sm';
                    props.align = EMAIL_ALIGNMENTS.has(p.align) ? p.align : 'left';
                    props.color = safeEmailColor(p.color, '#555555');
                    props.bold = p.bold === true;
                    break;
                case 'eventDetails':
                    props.showMaps = p.showMaps !== false;
                    break;
                case 'calendar':
                    props.google = p.google !== false;
                    props.ics = p.ics !== false;
                    break;
                case 'tickets':
                    props.showWallet = p.showWallet !== false;
                    props.showToken = p.showToken !== false;
                    break;
                case 'button': {
                    props.label = String(p.label ?? 'View details').slice(0, 80);
                    props.url = safeEmailUrl(p.url) || '';
                    props.align = EMAIL_ALIGNMENTS.has(p.align) ? p.align : 'center';
                    // 'auto' (the default) means "match the template's own accent
                    // colour", same convention as settings.accent — resolved at
                    // render time in renderEmailBlock, not here, since the accent
                    // itself can be event-derived.
                    props.color = p.color === 'auto' || !p.color ? 'auto' : safeEmailColor(p.color, 'auto');
                    break;
                }
                case 'spacer': {
                    // parseInt(...) || 16 would silently turn an explicit 0 (a
                    // deliberately tight/no-gap spacer) into 16, since 0 is falsy
                    // — clamped below to 4 (the real minimum) instead, same as
                    // any other in-range value.
                    const h = parseInt(p.height, 10);
                    props.height = Math.min(80, Math.max(4, Number.isFinite(h) ? h : 16));
                    break;
                }
                case 'divider':
                    props.color = safeEmailColor(p.color, '#e5e7eb');
                    props.thickness = (() => {
                        const t = parseInt(p.thickness, 10);
                        return Math.min(6, Math.max(1, Number.isFinite(t) ? t : 1));
                    })();
                    break;
                case 'image': {
                    props.url = safeEmailImageUrl(p.url) || '';
                    props.href = safeEmailUrl(p.href) || '';
                    const w = parseInt(p.width, 10);
                    props.width = Math.min(560, Math.max(40, Number.isFinite(w) ? w : 320));
                    props.align = EMAIL_ALIGNMENTS.has(p.align) ? p.align : 'center';
                    props.alt = String(p.alt ?? '').slice(0, 200);
                    break;
                }
                case 'footerNote':
                    props.lines = (Array.isArray(p.lines) ? p.lines : [])
                        .slice(0, 6).map(l => String(l ?? '').slice(0, 300));
                    break;
                case 'ticketReturn':
                    props.text = String(p.text ?? DEFAULT_TICKET_RETURN_TEXT).slice(0, 500);
                    break;
                default:
                    break; // intro / eventImage / changes / customFields / waitlistPosition / waitlistStatusButton carry no props
            }
            return { id: typeof b.id === 'string' && b.id ? b.id.slice(0, 40) : `b-${i}`, type: b.type, props };
        });

    return {
        version: 1,
        settings: {
            accent: s.accent === 'auto' || !s.accent ? 'auto' : safeEmailColor(s.accent, 'auto'),
            pageBackground: safeEmailColor(s.pageBackground, '#f3f4f6'),
            cardBackground: safeEmailColor(s.cardBackground, '#ffffff'),
            subject: String(s.subject ?? '').slice(0, 200),
        },
        blocks: blocks.length ? blocks : JSON.parse(JSON.stringify(defaultTemplate.blocks)),
    };
}

function normalizeEmailTemplate(raw) {
    return normalizeEmailTemplateWith(raw, EMAIL_BLOCK_TYPES, DEFAULT_TICKET_EMAIL_TEMPLATE);
}

function normalizeWaitlistEmailTemplate(raw) {
    return normalizeEmailTemplateWith(raw, WAITLIST_EMAIL_BLOCK_TYPES, DEFAULT_WAITLIST_EMAIL_TEMPLATE);
}

function normalizeWaitlistClaimEmailTemplate(raw) {
    return normalizeEmailTemplateWith(raw, WAITLIST_CLAIM_EMAIL_BLOCK_TYPES, DEFAULT_WAITLIST_CLAIM_EMAIL_TEMPLATE);
}

// Renders one block to email-safe HTML. `ctx` carries everything dynamic:
// precomputed ticket/QR markup, event detail rows, calendar links, and the
// variable bag used for {{...}} substitution.
function renderEmailBlock(block, ctx) {
    const p = block.props || {};
    switch (block.type) {
        case 'header':
            return `<tr><td style="background:${ctx.accentHex};padding:28px 32px;text-align:center;">
    ${p.eyebrow ? `<p style="margin:0 0 6px;font-size:11px;font-weight:700;color:rgba(255,255,255,0.7);text-transform:uppercase;letter-spacing:2px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">${renderEmailInline(p.eyebrow, ctx.vars)}</p>` : ''}
    <h1 style="margin:0;font-size:26px;font-weight:800;color:#ffffff;line-height:1.2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">${renderEmailInline(p.title, ctx.vars)}</h1>
  </td></tr>`;

        case 'text':
            if (!String(p.text || '').trim()) return '';
            return `<p style="font-size:${EMAIL_TEXT_SIZES[p.size] || 15}px;font-weight:${p.bold ? 700 : 400};color:${p.color};margin:0 0 24px;line-height:1.6;text-align:${p.align};">${renderEmailInline(p.text, ctx.vars)}</p>`;

        // The event's own photo, full-bleed above the header so nothing —
        // header text included — ever sits on top of it. Sized like the
        // organiser-added `image` block (max-width AND max-height together,
        // both auto on the other axis): a wide banner or a tall/square logo
        // both scale down to fit with nothing cropped, at whatever aspect
        // ratio the organiser uploaded. Silently absent for events with no
        // photo — nothing to show, not a broken image icon.
        case 'eventImage':
            if (!ctx.eventImageUrl) return '';
            return `<tr><td align="center" style="padding:24px 24px 0;">
    <img src="${ctx.eventImageUrl}" alt="" style="display:block;max-width:100%;max-height:240px;width:auto;height:auto;border:0;border-radius:10px;">
    </td></tr>`;

        case 'intro':
            return ctx.intro ? `<p style="font-size:15px;color:#555;margin:0 0 24px;line-height:1.6;">${ctx.intro}</p>` : '';

        case 'eventDetails': {
            const rows = (ctx.dateRowHtml || '') + (p.showMaps ? (ctx.locRowHtml || '') : (ctx.locRowPlainHtml || ''));
            if (!rows.trim()) return '';
            return `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;margin-bottom:24px;">
    <tr><td style="padding:18px 20px;"><table cellpadding="0" cellspacing="0" width="100%">${rows}</table></td></tr>
    </table>`;
        }

        case 'calendar': {
            const links = [];
            if (p.google && ctx.googleCalendarUrl) links.push({ href: ctx.googleCalendarUrl, label: 'Google Calendar' });
            if (p.ics && ctx.icsUrl) links.push({ href: ctx.icsUrl, label: 'Apple / Outlook' });
            if (!links.length) return '';
            return `<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;"><tr><td align="center" style="padding:4px 0 0;">
    <p style="font-size:13px;font-weight:600;color:#555;margin:0 0 10px;">Add this event to your calendar</p>
    ${links.map(l => `<a href="${l.href}" style="display:inline-block;margin:0 4px 6px;padding:9px 16px;border:1px solid #d1d5db;border-radius:8px;font-size:13px;font-weight:600;color:#374151;text-decoration:none;background:#fff;">${l.label}</a>`).join('')}
    </td></tr></table>`;
        }

        case 'changes':
            return ctx.changesHtml || '';

        case 'customFields':
            return ctx.customFieldsHtml || '';

        case 'tickets':
            return (ctx.addAllHtml || '') + (ctx.qrBlocksHtml || '');

        case 'waitlistPosition':
            return ctx.waitlistPositionHtml || '';

        case 'waitlistStatusButton':
            return ctx.waitlistStatusButtonHtml || '';

        case 'waitlistClaimButton':
            return ctx.waitlistClaimButtonHtml || '';

        case 'button': {
            const url = safeEmailUrl(applyEmailVars(p.url, ctx.vars));
            if (!url || !p.label) return '';
            const bg = p.color && p.color !== 'auto' ? p.color : ctx.accentHex;
            return `<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;"><tr><td align="${p.align}">
    <a href="${url}" style="display:inline-block;padding:13px 26px;background:${bg};color:#ffffff;font-size:15px;font-weight:700;border-radius:10px;text-decoration:none;">${renderEmailInline(p.label, ctx.vars)}</a>
    </td></tr></table>`;
        }

        case 'divider':
            return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;"><tr><td style="border-top:${p.thickness || 1}px solid ${p.color || '#e5e7eb'};font-size:0;line-height:0;">&nbsp;</td></tr></table>`;

        case 'spacer':
            return `<div style="height:${p.height}px;line-height:${p.height}px;font-size:0;">&nbsp;</div>`;

        case 'image': {
            // p.url is already absolutized/validated by normalizeEmailTemplate
            // (safeEmailImageUrl) — a relative /uploads/... path pasted from
            // the dashboard used to get rejected there and silently render
            // nothing, with no indication why.
            if (!p.url) return '';
            // Constrained by max-width AND max-height together (both auto on
            // the other axis) rather than a fixed width — a wide banner scales
            // to the organiser's chosen width same as before, but a tall or
            // square logo is capped by height instead of rendering as tall as
            // its width would otherwise force, and either way the whole image
            // shows: nothing here crops, only scales down to fit.
            const img = `<img src="${p.url}" alt="${escEmailText(p.alt || '')}" style="max-width:min(${p.width}px,100%);max-height:220px;width:auto;height:auto;display:block;border:0;border-radius:8px;">`;
            return `<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;"><tr><td align="${p.align}">${p.href ? `<a href="${p.href}" style="text-decoration:none;">${img}</a>` : img}</td></tr></table>`;
        }

        case 'footerNote': {
            const lines = (p.lines || []).filter(l => String(l).trim());
            if (!lines.length) return '';
            return `<table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #f3f4f6;margin-top:8px;"><tr><td style="padding-top:20px;text-align:center;">
    ${lines.map((l, i) => `<p style="font-size:12px;color:#9ca3af;margin:0 0 ${i === lines.length - 1 ? '0' : '4px'};">${renderEmailInline(l, ctx.vars)}</p>`).join('')}
    </td></tr></table>`;
        }

        // The self-service ticket-return link. Renders nothing unless the
        // organiser has both turned returns on for this event AND this
        // registration actually has a return URL to point at (ctx.vars sets
        // returnUrl only when ticketReturnWindow(event).enabled) — an event
        // that never opted in sends the email it always did, block present
        // or not, and an organiser who doesn't want the nudge can just
        // remove the block like any other.
        case 'ticketReturn': {
            if (!ctx.vars.returnUrl) return '';
            const text = p.text || DEFAULT_TICKET_RETURN_TEXT;
            return `<div style="border-top:1px solid #e5e7eb;padding-top:16px;margin-top:4px;text-align:center;">
    <p style="margin:0;font-size:12px;color:#6b7280;line-height:1.6;">${renderEmailInline(text, ctx.vars)}</p>
  </div>`;
        }

        default:
            return '';
    }
}

// Ticket emails embed the QR (and the wallet badge) as inline images attached
// to the message and referenced by Content-ID (cid:), rather than linking to
// /qr/:token or the static badge file, or embedding them as `data:` URIs.
// Gmail (and several other mail clients) deliberately strip `data:` URI
// images from HTML bodies as a security measure and will only render images
// that arrive as real MIME attachments — cid: is the only reliable way to
// get an image to always render without a live fetch, on Gmail included.
// Returns { html, attachments, subject } — attachments must be passed to
// sendEmail(); subject is non-empty only when the template overrides it.
// Shared by buildTicketEmailHtml and buildWaitlistEmailHtml — the date/venue
// rows an `eventDetails` block renders are identical regardless of which
// email they end up in.
function buildEventDetailRows(event) {
    const dateStr = formatEventDateRange(event);
    const dateRowHtml = dateStr ? `
        <tr>
          <td style="padding:5px 0;font-size:14px;color:#6b7280;vertical-align:top;white-space:nowrap;width:20px;">📅</td>
          <td style="padding:5px 0 5px 8px;font-size:14px;color:#374151;">${dateStr}</td>
        </tr>` : '';

    const { name: locName, address: locAddress } = eventVenue(event);
    const mapsQuery = encodeURIComponent(locAddress || locName);
    const googleMapsUrl = mapsQuery ? `https://www.google.com/maps/search/?api=1&query=${mapsQuery}` : null;
    const appleMapsUrl  = mapsQuery ? `https://maps.apple.com/?q=${mapsQuery}` : null;
    const locCellOpen = `
        <tr>
          <td style="padding:5px 0;font-size:14px;color:#6b7280;vertical-align:top;white-space:nowrap;width:20px;">📍</td>
          <td style="padding:5px 0 5px 8px;font-size:14px;color:#374151;">
            ${locName || locAddress}`;
    const locRowHtml = (locName || locAddress) ? `${locCellOpen}
            ${googleMapsUrl ? `<br><span style="font-size:12px;"><a href="${googleMapsUrl}" style="color:#6366f1;text-decoration:none;font-weight:500;">Google Maps</a>&nbsp;&middot;&nbsp;<a href="${appleMapsUrl}" style="color:#6366f1;text-decoration:none;font-weight:500;">Apple Maps</a></span>` : ''}
          </td>
        </tr>` : '';
    const locRowPlainHtml = (locName || locAddress) ? `${locCellOpen}
          </td>
        </tr>` : '';

    return { dateStr, dateRowHtml, locRowHtml, locRowPlainHtml };
}

// Accent color: convert "rgb(r,g,b)" → hex if needed
function eventAccentHexFor(event) {
    const rawColor = event.color || 'rgb(99,102,241)';
    return rawColor.startsWith('rgb')
        ? '#' + rawColor.match(/\d+/g).map(n => parseInt(n).toString(16).padStart(2, '0')).join('')
        : rawColor;
}

async function buildTicketEmailHtml({ firstName, intro, event, tickets, changesHtml = '', customFieldsHtml = '', template: templateOverride = null }) {
    const { dateStr, dateRowHtml, locRowHtml, locRowPlainHtml } = buildEventDetailRows(event);
    const eventAccentHex = eventAccentHexFor(event);

    const template = templateOverride || normalizeEmailTemplate(event.emailTemplate);
    const accentHex = template.settings.accent === 'auto' ? eventAccentHex : template.settings.accent;
    // Header/button/badge blocks paint text over accentHex — pick black or
    // white so it stays readable when an organiser picks a light event color.
    const accentTextColor = contrastTextColor(accentHex);
    const accentTextRgb = accentTextColor === '#000000' ? '0,0,0' : '255,255,255';

    // Only build what the template actually asks for: generating QR images (and
    // attaching the wallet badge, or the .ics) for blocks the organiser removed
    // would mean paying for the work and shipping unreferenced MIME parts.
    const ticketsBlock = template.blocks.find(b => b.type === 'tickets');
    const calendarBlock = template.blocks.find(b => b.type === 'calendar');

    const n = tickets.length;
    // Content-ID must look like an RFC 2392/822 addr-spec (unique-id@domain) —
    // a bare slug like "wallet-badge" is non-conformant and Gmail silently
    // fails to resolve the cid: reference even though the rest of the MIME
    // parses fine, leaving just the alt text where the image should be.
    const walletBadgeCid = 'wallet-badge@tickets.willstechsupport.com';
    const showWallet = !!ticketsBlock && ticketsBlock.props.showWallet !== false;
    const attachments = showWallet ? [{
        cid: walletBadgeCid,
        content: getWalletBadgeBuffer(),
        contentType: 'image/png',
        filename: 'add-to-apple-wallet.png',
    }] : [];

    const walletBadgeHtml = (url, alt) => `
    <a href="${url}" style="display:inline-block;text-decoration:none;">
      <table role="presentation" width="141" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;"><tr><td>
        <img src="cid:${walletBadgeCid}" alt="${alt}" width="141" height="44" style="display:block;width:141px;height:44px;">
      </td></tr></table>
    </a>`;

    const qrBlocksHtml = !ticketsBlock ? '' : (await Promise.all(tickets.map(async (t, i) => {
        const qrBuffer = await QRCode.toBuffer(`ticket:${t.token}`);
        const qrCid = `qr-${t.token}@tickets.willstechsupport.com`;
        attachments.push({ cid: qrCid, content: qrBuffer, contentType: 'image/png', filename: `ticket-qr-${i}.png` });
        return `
<div style="border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;margin-bottom:16px;background:#fff;">
  ${n > 1 ? `<div style="background:${accentHex};padding:7px 16px;"><p style="font-size:11px;font-weight:700;color:rgba(255,255,255,0.9);text-transform:uppercase;letter-spacing:1px;margin:0;">Ticket ${i + 1} of ${n}</p></div>` : ''}
  <div style="padding:24px;text-align:center;">
    <p style="font-size:15px;font-weight:600;color:#111;margin:0 0 16px;">${t.name}</p>
    <table role="presentation" width="200" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 12px;">
      <tr><td>
        <img src="cid:${qrCid}" alt="QR Code" width="200" height="200" style="width:200px;height:200px;display:block;border:1px solid #f3f4f6;border-radius:8px;background:#fff;padding:8px;">
      </td></tr>
    </table>
    ${ticketsBlock.props.showToken !== false ? `<p style="font-size:10px;color:#9ca3af;font-family:monospace;margin:0 0 16px;word-break:break-all;">${t.token}</p>` : ''}
    ${showWallet ? walletBadgeHtml(`${BASE_URL}/api/pass/${t.token}.pkpass`, 'Add to Apple Wallet') : ''}
  </div>
</div>`;
    }))).join('');

    const addAllHtml = (ticketsBlock && showWallet && n > 1) ? `
<div style="text-align:center;margin-bottom:20px;padding:16px;background:#f9fafb;border-radius:12px;border:1px solid #e5e7eb;">
  <p style="font-size:13px;font-weight:600;color:#555;margin:0 0 10px;">Add all ${n} tickets to Apple Wallet at once:</p>
  ${walletBadgeHtml(`${BASE_URL}/api/passes/bundle/${tickets[0].registrationId}`, 'Add All to Apple Wallet')}
</div>` : '';

    // The .ics rides along as a real file attachment (so Apple Mail/Outlook
    // offer "Add to Calendar" inline) *and* is linked, for clients that hide
    // attachments. UID is per-event so a re-send updates rather than duplicates.
    let icsUrl = null;
    if (calendarBlock && calendarBlock.props.ics && event.time) {
        const ics = buildEventIcs(event, { uid: `event-${event.id}@${(() => { try { return new URL(BASE_URL).host; } catch { return 'tickets.local'; } })()}` });
        if (ics) {
            attachments.push({
                content: Buffer.from(ics, 'utf8'),
                contentType: 'text/calendar',
                method: 'PUBLISH',
                filename: 'event.ics',
            });
            icsUrl = `${BASE_URL}/api/event/${event.id}/calendar.ics`;
        }
    }

    const ctx = {
        accentHex,
        accentTextColor,
        accentTextRgb,
        eventImageUrl: safeEmailImageUrl(event.imageUrl) || null,
        intro,
        changesHtml,
        customFieldsHtml,
        dateRowHtml,
        locRowHtml,
        locRowPlainHtml,
        qrBlocksHtml,
        addAllHtml,
        icsUrl,
        googleCalendarUrl: (calendarBlock && calendarBlock.props.google) ? googleCalendarUrl(event) : null,
        vars: {
            firstName: firstName || '',
            fullName: tickets[0]?.name || firstName || '',
            lastName: tickets[0]?.lastName || '',
            eventName: event.name || '',
            eventDate: dateStr ? dateStr.replace(/&ndash;/g, '–') : '',
            eventLocation: eventLocationLine(event),
            ticketCount: String(n),
            // Set only while returns are actually reachable for this
            // registration — the ticketReturn block checks this to decide
            // whether it renders at all, the same way other blocks check
            // for their own dynamic content (e.g. calendar links).
            ...(tickets[0]?.registrationId && ticketReturnWindow(event).enabled ? {
                returnUrl: `${BASE_URL}/manage-ticket.html?id=${tickets[0].registrationId}`,
                ticketWord: n > 1 ? 'tickets' : 'ticket',
                spotWord: n > 1 ? 'spots' : 'spot',
            } : {}),
        },
    };

    // `header` and `eventImage` blocks are full-bleed (their own row, not
    // inset in the padded body cell); everything else lives inside the
    // padded body cell. Consecutive body blocks are coalesced into a single
    // cell so padding isn't repeated between them.
    const rows = [];
    let bodyBuffer = [];
    const flushBody = () => {
        if (!bodyBuffer.length) return;
        const inner = bodyBuffer.join('\n').trim();
        bodyBuffer = [];
        if (inner) rows.push(`<tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">${inner}</td></tr>`);
    };
    for (const block of template.blocks) {
        if (block.type === 'header' || block.type === 'eventImage') {
            flushBody();
            rows.push(renderEmailBlock(block, ctx));
        } else {
            bodyBuffer.push(renderEmailBlock(block, ctx));
        }
    }
    flushBody();
    // Outside the block template on purpose (like an unsubscribe link): an
    // organiser's saved custom template can't drop the one way back to a
    // lost ticket.
    rows.push(`<tr><td style="padding:14px 32px 20px;border-top:1px solid #f3f4f6;text-align:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <p style="margin:0;font-size:12px;color:#6b7280;line-height:1.5;">Lost a ticket email? <a href="${BASE_URL}/my-tickets.html" style="color:#4f46e5;text-decoration:underline;">See all your tickets</a> in one place.</p>${tickets[0]?.registrationId && ticketTransferWindow(event).open ? `
  <p style="margin:6px 0 0;font-size:12px;color:#6b7280;line-height:1.5;">Can't go? <a href="${BASE_URL}/manage-ticket.html?id=${tickets[0].registrationId}&action=transfer" style="color:#4f46e5;text-decoration:underline;">Transfer your ticket</a> to someone who can.</p>` : ''}
</td></tr>`);

    // Every color here (page/card background, block text, an organiser's
    // custom accent) is authored assuming light mode and never adapts —
    // there's no dark-mode palette to switch into. Left undeclared, Apple
    // Mail's automatic dark-mode conversion "corrects" colors it judges too
    // light or too dark block-by-block rather than holistically, which is
    // exactly wrong for a branded header: a dark accent (an organiser's
    // black, say) with white text already has full contrast, but Apple Mail
    // sees a dark background and force-lightens it, taking the white text's
    // background out from under it and leaving white-on-white. Declaring
    // color-scheme/supported-color-schemes as light-only is the standard
    // fix — it tells clients that honor it (Apple Mail, Outlook.com) to
    // render exactly as authored instead of reinterpreting it.
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background:${template.settings.pageBackground};">
<div style="margin:0;padding:0;background:${template.settings.pageBackground};">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${template.settings.pageBackground};">
<tr><td align="center" style="padding:24px 16px;">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${template.settings.cardBackground};border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
${rows.join('\n')}
</table>
</td></tr>
</table>
</div>
</body>
</html>`;

    const subject = template.settings.subject
        ? applyEmailVars(template.settings.subject, ctx.vars).trim()
        : '';

    return { html, attachments, subject };
}

// Renders the waitlist-join email through the same block system as
// buildTicketEmailHtml, restricted to WAITLIST_EMAIL_BLOCK_TYPES — no
// tickets/calendar/customFields/changes blocks, since none of those exist
// yet for someone who isn't seated. `position` is null for the editor's
// preview, where there's no real queue to report a number from.
function buildWaitlistEmailHtml({ firstName, event, position, statusUrl, template: templateOverride = null }) {
    const { dateStr, dateRowHtml, locRowHtml, locRowPlainHtml } = buildEventDetailRows(event);
    const eventAccentHex = eventAccentHexFor(event);

    const template = templateOverride || normalizeWaitlistEmailTemplate(event.waitlistEmailTemplate);
    const accentHex = template.settings.accent === 'auto' ? eventAccentHex : template.settings.accent;
    const accentTextColor = contrastTextColor(accentHex);
    const accentTextRgb = accentTextColor === '#000000' ? '0,0,0' : '255,255,255';

    const waitlistPositionHtml = position
        ? `<p style="font-size:15px;color:#475569;margin:0 0 24px;line-height:1.6;">You are number <strong>${position}</strong> in line for <strong>${escEmailText(event.name || '')}</strong>.</p>`
        : '';

    const waitlistStatusButtonHtml = statusUrl ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;"><tr><td align="center">
    <a href="${statusUrl}" style="display:inline-block;padding:13px 26px;background:${accentHex};color:#ffffff;font-size:15px;font-weight:700;border-radius:10px;text-decoration:none;">View Your Position</a>
    </td></tr></table>` : '';

    const ctx = {
        accentHex,
        accentTextColor,
        accentTextRgb,
        eventImageUrl: safeEmailImageUrl(event.imageUrl) || null,
        dateRowHtml,
        locRowHtml,
        locRowPlainHtml,
        waitlistPositionHtml,
        waitlistStatusButtonHtml,
        vars: {
            firstName: firstName || '',
            eventName: event.name || '',
            eventDate: dateStr ? dateStr.replace(/&ndash;/g, '–') : '',
            eventLocation: eventLocationLine(event),
            position: position != null ? String(position) : '',
        },
    };

    const rows = [];
    let bodyBuffer = [];
    const flushBody = () => {
        if (!bodyBuffer.length) return;
        const inner = bodyBuffer.join('\n').trim();
        bodyBuffer = [];
        if (inner) rows.push(`<tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">${inner}</td></tr>`);
    };
    for (const block of template.blocks) {
        if (block.type === 'header' || block.type === 'eventImage') {
            flushBody();
            rows.push(renderEmailBlock(block, ctx));
        } else {
            bodyBuffer.push(renderEmailBlock(block, ctx));
        }
    }
    flushBody();

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background:${template.settings.pageBackground};">
<div style="margin:0;padding:0;background:${template.settings.pageBackground};">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${template.settings.pageBackground};">
<tr><td align="center" style="padding:24px 16px;">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${template.settings.cardBackground};border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
${rows.join('\n')}
</table>
</td></tr>
</table>
</div>
</body>
</html>`;

    const subject = template.settings.subject
        ? applyEmailVars(template.settings.subject, ctx.vars).trim()
        : `You are on the waitlist for ${event.name}`;

    return { html, subject };
}

// Renders the "a spot is available" claim email through the same block
// system, restricted to WAITLIST_CLAIM_EMAIL_BLOCK_TYPES. This used to be
// hardcoded HTML sent directly from promoteWaitlistEntry with no organiser
// control — the one waitlist-adjacent email the customization system didn't
// reach. `windowLabel` is the human-readable claim window ("2 days"), used
// both in the {{claimWindow}} var and to build the button context.
function buildWaitlistClaimEmailHtml({ firstName, event, claimUrl, windowLabel, template: templateOverride = null }) {
    const { dateStr, dateRowHtml, locRowHtml, locRowPlainHtml } = buildEventDetailRows(event);
    const eventAccentHex = eventAccentHexFor(event);

    const template = templateOverride || normalizeWaitlistClaimEmailTemplate(event.waitlistClaimEmailTemplate);
    const accentHex = template.settings.accent === 'auto' ? eventAccentHex : template.settings.accent;
    const accentTextColor = contrastTextColor(accentHex);
    const accentTextRgb = accentTextColor === '#000000' ? '0,0,0' : '255,255,255';

    const waitlistClaimButtonHtml = claimUrl ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;"><tr><td align="center">
    <a href="${claimUrl}" style="display:inline-block;padding:13px 26px;background:${accentHex};color:#ffffff;font-size:15px;font-weight:700;border-radius:10px;text-decoration:none;">Complete Registration</a>
    </td></tr></table>` : '';

    const ctx = {
        accentHex,
        accentTextColor,
        accentTextRgb,
        eventImageUrl: safeEmailImageUrl(event.imageUrl) || null,
        dateRowHtml,
        locRowHtml,
        locRowPlainHtml,
        waitlistClaimButtonHtml,
        vars: {
            firstName: firstName || '',
            eventName: event.name || '',
            eventDate: dateStr ? dateStr.replace(/&ndash;/g, '–') : '',
            eventLocation: eventLocationLine(event),
            claimWindow: windowLabel || '',
        },
    };

    const rows = [];
    let bodyBuffer = [];
    const flushBody = () => {
        if (!bodyBuffer.length) return;
        const inner = bodyBuffer.join('\n').trim();
        bodyBuffer = [];
        if (inner) rows.push(`<tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">${inner}</td></tr>`);
    };
    for (const block of template.blocks) {
        if (block.type === 'header' || block.type === 'eventImage') {
            flushBody();
            rows.push(renderEmailBlock(block, ctx));
        } else {
            bodyBuffer.push(renderEmailBlock(block, ctx));
        }
    }
    flushBody();

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background:${template.settings.pageBackground};">
<div style="margin:0;padding:0;background:${template.settings.pageBackground};">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${template.settings.pageBackground};">
<tr><td align="center" style="padding:24px 16px;">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${template.settings.cardBackground};border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
${rows.join('\n')}
</table>
</td></tr>
</table>
</div>
</body>
</html>`;

    const subject = template.settings.subject
        ? applyEmailVars(template.settings.subject, ctx.vars).trim()
        : `A spot is available for ${event.name}`;

    return { html, subject };
}

// The email sent when a promoted claim lapses unclaimed — not part of the
// block-editor system (unlike the join/claim emails next to it): this is a
// single fixed-copy heads-up, not a moment an organiser needs to brand, and
// giving it a fourth editable variant for one sentence of copy would be
// customization for its own sake. Still uses the event's own accent colour
// and photo so it doesn't look like a foreign system message.
function buildWaitlistExpiredEmailHtml(event) {
    const accentHex = eventAccentHexFor(event);
    const accentTextColor = contrastTextColor(accentHex);
    const imageHtml = safeEmailImageUrl(event.imageUrl)
        ? `<img src="${safeEmailImageUrl(event.imageUrl)}" alt="" style="display:block;max-width:100%;max-height:200px;width:auto;height:auto;border:0;">`
        : '';
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>
<body style="margin:0;padding:0;background:#f3f4f6;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;"><tr><td align="center" style="padding:24px 16px;">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
${imageHtml ? `<tr><td>${imageHtml}</td></tr>` : ''}
<tr><td style="background:${accentHex};padding:24px 32px;"><h1 style="margin:0;font-size:22px;font-weight:800;color:${accentTextColor};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">Reservation Expired</h1></td></tr>
<tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<p style="font-size:15px;color:#374151;margin:0 0 8px;line-height:1.6;">Your reserved spot for <strong>${escEmailText(event.name || '')}</strong> was not claimed in time and has been released to the next person on the waitlist.</p>
<p style="font-size:14px;color:#6b7280;margin:0;line-height:1.6;">Contact the organiser if you would still like to attend.</p>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;
}

// ── APNs push for Wallet pass updates ──────────────────────────────────────
let _apnsJwtCache = { token: null, iat: 0 };
const APP_BUNDLE_ID = process.env.APP_BUNDLE_ID || 'com.willstechsupport.wtstickets';

function getApnsJwt() {
    const now = Math.floor(Date.now() / 1000);
    if (_apnsJwtCache.token && now - _apnsJwtCache.iat < 3300) return _apnsJwtCache.token;
    const keyPath = process.env.APNS_KEY_PATH;
    if (!keyPath) return null;
    let key;
    try { key = fs.readFileSync(keyPath, 'utf8'); } catch { return null; }
    const keyId = process.env.APNS_KEY_ID;
    const teamId = process.env.APNS_TEAM_ID || process.env.TEAM_ID;
    if (!keyId || !teamId) return null;
    const b64u = (v) => Buffer.from(typeof v === 'object' ? JSON.stringify(v) : String(v)).toString('base64url');
    const header = b64u({ alg: 'ES256', kid: keyId });
    const payload = b64u({ iss: teamId, iat: now });
    const msg = `${header}.${payload}`;
    const sig = crypto.sign('SHA256', Buffer.from(msg), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    _apnsJwtCache = { token: `${msg}.${sig}`, iat: now };
    return _apnsJwtCache.token;
}

async function pushWalletUpdate(serialNumbers) {
    if (!Array.isArray(serialNumbers)) serialNumbers = [serialNumbers];
    const passTypeId = process.env.PASS_TYPE_ID;
    if (!passTypeId || !process.env.APNS_KEY_ID || !process.env.APNS_KEY_PATH) return;
    const jwt = getApnsJwt();
    if (!jwt) return;

    const devices = getWalletDevicesBySerials(serialNumbers);
    if (!devices.length) return;
    const pushTokens = [...new Set(devices.map(d => d.pushToken))];

    const host = process.env.APNS_PRODUCTION === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
    let client;
    try { client = http2.connect(`https://${host}`); } catch { return; }

    for (const pushToken of pushTokens) {
        await new Promise((resolve) => {
            try {
                const req = client.request({
                    ':method': 'POST', ':path': `/3/device/${pushToken}`,
                    'authorization': `bearer ${jwt}`,
                    'apns-topic': passTypeId,
                    'content-type': 'application/json', 'content-length': '2',
                });
                req.write('{}'); req.end();
                req.on('response', (headers) => {
                    const status = headers[':status'];
                    log('apns', `[device] Push → ${pushToken.slice(0, 8)}… status: ${status}`);
                    if (status === 410) {
                        stmt.walletDevices.deleteByPushToken.run(pushToken);
                    }
                    resolve();
                });
                req.on('error', (err) => { log('apns', `[ERR] Push error: ${err.message}`); resolve(); });
            } catch (e) { resolve(); }
        });
    }
    try { client.close(); } catch { }
}

// ── TOTP (RFC 6238) two-factor auth — implemented manually with Node's
// built-in crypto module, no otplib/speakeasy dependency ─────────────────────
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
    let bits = 0, value = 0, output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(str) {
    const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0, value = 0;
    const bytes = [];
    for (const char of clean) {
        const idx = BASE32_ALPHABET.indexOf(char);
        if (idx === -1) continue;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function generateBase32Secret(byteLength = 20) {
    return base32Encode(crypto.randomBytes(byteLength));
}

// HMAC-SHA1-based HOTP (RFC 4226)
function hotp(secretBuffer, counter, digits = 6) {
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    counterBuf.writeUInt32BE(counter % 0x100000000, 4);
    const hmac = crypto.createHmac('sha1', secretBuffer).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const code = ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);
    return (code % (10 ** digits)).toString().padStart(digits, '0');
}

// TOTP (RFC 6238): HOTP with counter derived from a 30s time step
function totp(base32Secret, { step = 30, digits = 6, time = Date.now() } = {}) {
    const counter = Math.floor(time / 1000 / step);
    return hotp(base32Decode(base32Secret), counter, digits);
}

// Accepts a code from the previous/current/next time step (+/-1) to tolerate clock drift
function verifyTotp(base32Secret, code, { step = 30, digits = 6, window = 1 } = {}) {
    if (!base32Secret || typeof code !== 'string' || !/^\d{6}$/.test(code)) return false;
    const now = Date.now();
    const codeBuf = Buffer.from(code);
    for (let w = -window; w <= window; w++) {
        const candidate = Buffer.from(totp(base32Secret, { step, digits, time: now + w * step * 1000 }));
        if (candidate.length === codeBuf.length && crypto.timingSafeEqual(candidate, codeBuf)) return true;
    }
    return false;
}

// ── Signed short-lived tokens for the 2FA login handshake, and signed
// "remember this device" cookies — both HMAC'd with SESSION_SECRET rather
// than stored/trusted as opaque values ───────────────────────────────────────
const PENDING_TOTP_TOKEN_TTL_MS = 5 * 60 * 1000;
const REMEMBER_DEVICE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function hmacSign(payload) {
    return crypto.createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest('base64url');
}

function timingSafeStringEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function signPendingTotpToken(userId) {
    const payload = `${userId}.${Date.now() + PENDING_TOTP_TOKEN_TTL_MS}`;
    return `${payload}.${hmacSign(payload)}`;
}

// Returns the userId if the token is well-formed, correctly signed, and not expired
function verifyPendingTotpToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [userId, expStr, sig] = parts;
    const payload = `${userId}.${expStr}`;
    if (!timingSafeStringEqual(hmacSign(payload), sig)) return null;
    const exp = parseInt(expStr, 10);
    if (!exp || Date.now() > exp) return null;
    return userId;
}

function signDeviceToken() {
    const selector = crypto.randomBytes(24).toString('hex');
    const payload = `${selector}.${Date.now()}`;
    return `${payload}.${hmacSign(payload)}`;
}

// Returns the raw token string if well-formed, correctly signed, and within
// the remember-device max age; the caller still has to check the hash
// against a live (non-revoked) trustedDevices row.
function verifyDeviceToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [selector, issuedAtStr, sig] = parts;
    const payload = `${selector}.${issuedAtStr}`;
    if (!timingSafeStringEqual(hmacSign(payload), sig)) return null;
    const issuedAt = parseInt(issuedAtStr, 10);
    if (!issuedAt || Date.now() - issuedAt > REMEMBER_DEVICE_MAX_AGE_MS) return null;
    return token;
}

function hashDeviceToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function parseCookies(req) {
    const header = req.headers.cookie;
    const out = {};
    if (!header) return out;
    for (const pair of header.split(';')) {
        const idx = pair.indexOf('=');
        if (idx < 0) continue;
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
    }
    return out;
}

// One-time backup codes shown once at 2FA-enable time; only bcrypt hashes are stored
function generateBackupCodes(count = 8, length = 10) {
    const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I
    const codes = [];
    for (let i = 0; i < count; i++) {
        const bytes = crypto.randomBytes(length);
        let code = '';
        for (let j = 0; j < length; j++) code += charset[bytes[j] % charset.length];
        codes.push(code);
    }
    return codes;
}

// Checks a submitted backup code against the account's stored bcrypt hashes.
// A match is consumed immediately (removed from storage) so it can never be
// replayed — backup codes are one-time by design, unlike a TOTP code which
// is naturally single-use only within its 30s window.
async function consumeBackupCode(user, submittedCode) {
    const clean = String(submittedCode || '').toUpperCase().replace(/[\s-]/g, '');
    if (!clean || !user.backupCodes) return false;
    let hashedCodes;
    try { hashedCodes = JSON.parse(user.backupCodes); } catch { return false; }
    if (!Array.isArray(hashedCodes) || !hashedCodes.length) return false;

    for (let i = 0; i < hashedCodes.length; i++) {
        if (await bcrypt.compare(clean, hashedCodes[i])) {
            const remaining = hashedCodes.filter((_, idx) => idx !== i);
            stmt.users.setBackupCodes.run(JSON.stringify(remaining), user.id);
            return true;
        }
    }
    return false;
}

function deviceLabelFromUserAgent(ua) {
    if (!ua) return 'Unknown device';
    const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
        : /Macintosh/.test(ua) ? 'Mac'
        : /Android/.test(ua) ? 'Android'
        : /Windows/.test(ua) ? 'Windows'
        : /Linux/.test(ua) ? 'Linux'
        : 'Unknown OS';
    const browser = /Edg\//.test(ua) ? 'Edge'
        : /Chrome\//.test(ua) ? 'Chrome'
        : /Firefox\//.test(ua) ? 'Firefox'
        : /Safari\//.test(ua) ? 'Safari'
        : 'Browser';
    return `${browser} on ${os}`;
}

async function pushAppNotificationToUser(userId, { title, body, data } = {}) {
    if (!userId) return;
    if (!APP_BUNDLE_ID || !process.env.APNS_KEY_ID || !process.env.APNS_KEY_PATH) return;
    const jwt = getApnsJwt();
    if (!jwt) return;

    const user = rowToUser(stmt.users.byId.get(userId));
    if (!user) return;
    const devices = stmt.pushDevices.byUserId.all(user.id);
    if (!devices.length) return;

    const pushTokens = [...new Set(devices.map(d => d.token))];
    const payload = JSON.stringify({
        aps: {
            alert: { title: title || 'New Registration', body: body || '' },
            sound: 'default'
        },
        data: data || {}
    });

    const host = process.env.APNS_PRODUCTION === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
    let client;
    try { client = http2.connect(`https://${host}`); } catch { return; }

    for (const pushToken of pushTokens) {
        await new Promise((resolve) => {
            try {
                const req = client.request({
                    ':method': 'POST', ':path': `/3/device/${pushToken}`,
                    'authorization': `bearer ${jwt}`,
                    'apns-topic': APP_BUNDLE_ID,
                    'apns-push-type': 'alert',
                    'apns-priority': '10',
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload)
                });
                req.write(payload);
                req.end();
                req.on('response', (headers) => {
                    const status = headers[':status'];
                    log('apns', `[push] App push → ${pushToken.slice(0, 8)}… status: ${status}`);
                    if (status === 410) {
                        stmt.pushDevices.deleteByToken.run(pushToken);
                    }
                    resolve();
                });
                req.on('error', (err) => { log('apns', `[ERR] App push error: ${err.message}`); resolve(); });
            } catch { resolve(); }
        });
    }
    try { client.close(); } catch { }
}

async function pushAppNotificationToTokens(tokens, { title, body, data } = {}) {
    if (!Array.isArray(tokens) || !tokens.length) return;
    if (!APP_BUNDLE_ID || !process.env.APNS_KEY_ID || !process.env.APNS_KEY_PATH) return;
    const jwt = getApnsJwt();
    if (!jwt) return;

    const payload = JSON.stringify({
        aps: {
            alert: { title: title || 'Notification', body: body || '' },
            sound: 'default'
        },
        data: data || {}
    });

    const host = process.env.APNS_PRODUCTION === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
    let client;
    try { client = http2.connect(`https://${host}`); } catch { return; }

    for (const pushToken of [...new Set(tokens)]) {
        await new Promise((resolve) => {
            try {
                const req = client.request({
                    ':method': 'POST', ':path': `/3/device/${pushToken}`,
                    'authorization': `bearer ${jwt}`,
                    'apns-topic': APP_BUNDLE_ID,
                    'apns-push-type': 'alert',
                    'apns-priority': '10',
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload)
                });
                req.write(payload);
                req.end();
                req.on('response', (headers) => {
                    const status = headers[':status'];
                    log('apns', `[push] App push → ${pushToken.slice(0, 8)}… status: ${status}`);
                    if (status === 410) {
                        stmt.pushDevices.deleteByToken.run(pushToken);
                    }
                    resolve();
                });
                req.on('error', (err) => { log('apns', `[ERR] App push error: ${err.message}`); resolve(); });
            } catch { resolve(); }
        });
    }
    try { client.close(); } catch { }
}

app.set('trust proxy', 1);
app.use(compression({
    filter: (req, res) => {
        // Never gzip Server-Sent Events — compression buffers small chunks and
        // breaks real-time delivery. Skip on path prefix because Content-Type may
        // not be set yet when the filter runs.
        if (req.path && /\/(stream|monitor\/stream)(\/|$)/.test(req.path)) return false;
        return compression.filter(req, res);
    }
}));
app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set('X-XSS-Protection', '0');
    next();
});
app.use(express.json({
    limit: '20mb',
    verify: (req, _res, buf) => { if (req.path === '/api/stripe/webhook') req.rawBody = buf; },
}));
// Express 5 leaves req.body undefined when a request has no body; keep Express 4's {}.
app.use((req, _res, next) => { if (req.body === undefined) req.body = {}; next(); });
app.get('/sw.js', (req, res) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.resolve(__dirname, 'public/sw.js'));
});
app.use(session({
    store: new FileStore({
        // SESSIONS_DIR lets a test run keep its sessions in a throwaway
        // directory instead of the real one. Unset in normal runs.
        path: process.env.SESSIONS_DIR || './sessions',
        retries: 0
    }),
    secret: process.env.SESSION_SECRET || (() => { throw new Error('SESSION_SECRET env var is required'); })(),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
        httpOnly: true,
        sameSite: 'strict',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 30 * 24 * 60 * 60 * 1000
    }
}));
// Log context for this request (see logContext). Registered after the body parser
// and session so their stream/file callbacks can't drop it before a route runs.
app.use((req, res, next) => logContext.run({ req, eventId: null }, next));
// Gate these pages before express.static gets a chance to serve them
// unconditionally — static file matches short-circuit the pipeline, so this
// must run first (scanner is PIN-protected itself, so excluded).
app.get('/admin.html', (req, res) => res.redirect('/dashboard.html'));
// The dashboard is for any signed-in account — same as the admin, who can
// always open it and create their first event from an empty room list. Every
// API it calls is scoped to the caller, so a collaborator (or a brand-new
// account with no rooms yet) sees only their own rooms and the "+ New" button
// to create one; the admin-only panels inside it are hidden client-side and
// enforced by requireAdmin server-side. There is no reason to turn away an
// account with zero rooms — creating an event only requires being logged in
// (see POST /api/events), so that's exactly the account this page is for.
app.get('/dashboard.html', (req, res, next) => {
    if (!req.session.userId) return res.redirect('/login.html');
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.redirect('/login.html');
    next();
});
// Event groups are managed from their own page; signed-in users only, like
// the dashboard (the API behind it checks group ownership on every call).
app.get('/groups.html', (req, res, next) => {
    if (!req.session.userId) return res.redirect('/login.html');
    if (!stmt.users.byId.get(req.session.userId)) return res.redirect('/login.html');
    next();
});
// A bulk-seed/delete tool for QA — real registrations, real deletes, a
// minted API key. Admin only, not just "has a room": every other gated page
// is for running an event, this one is for testing the app itself.
app.get('/seed-test-data.html', (req, res, next) => {
    if (!req.session.userId) return res.redirect('/login.html');
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user || user.email !== process.env.ADMIN_EMAIL) return res.redirect('/');
    next();
});
app.use(express.static('public', {
    extensions: ['html'],
    maxAge: '1d',
    setHeaders: (res, filePath) => {
        // Documents stay revalidate-on-load (sw.js already serves them
        // network-first); only static assets (css/js/images/fonts) get a
        // browser cache lifetime, since none of them are content-hashed.
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
}));
app.get('/html5-qrcode.min.js', (req, res) => {
    res.sendFile(path.resolve(__dirname, 'node_modules/html5-qrcode/html5-qrcode.min.js'));
});
app.get('/support', (req, res) => res.redirect('/support.html'));

// Android TWA domain verification — fill in sha256_cert_fingerprints after generating your APK with PWA Builder
app.get('/.well-known/assetlinks.json', (req, res) => {
    res.json([{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
            namespace: 'android_app',
            package_name: process.env.ANDROID_PACKAGE_NAME || 'com.willstechsupport.tickets',
            sha256_cert_fingerprints: (process.env.ANDROID_SHA256_FINGERPRINT || '').split(',').filter(Boolean)
        }
    }]);
});

// iOS Universal Links. Apple fetches this to decide which paths on this
// domain open the WTS Tickets app instead of Safari. Only /scan/* is claimed:
// a shared scan link opens straight into the app's scanner when it's
// installed, and when it isn't, iOS just loads the URL as normal and the
// /scan/:token redirect below lands them on the web scanner. Every other path
// (registration, dashboard, ticket pages) stays in the browser. Must be JSON
// at this exact path with no redirect, or iOS silently ignores it.
const IOS_APP_ID = process.env.IOS_APP_ID || 'G39XK56M64.com.willstechsupport.wtstickets';
app.get('/.well-known/apple-app-site-association', (req, res) => {
    res.json({
        applinks: {
            apps: [],
            details: [{
                appIDs: [IOS_APP_ID],
                appID: IOS_APP_ID, // iOS 12 and earlier read the singular form
                components: [{ '/': '/scan/*' }],
                paths: ['/scan/*']
            }]
        }
    });
});

// Rate limiting is real protection in production but makes an automated
// test run flaky the moment it logs in eleven times, so the suite turns it
// off with DISABLE_RATE_LIMITS=1. The limiter tests deliberately boot a
// server without that flag, so the limits themselves still get exercised.
const rateLimitsOff = process.env.DISABLE_RATE_LIMITS === '1';
const passThrough = (req, res, next) => next();
const makeLimiter = (opts) => rateLimitsOff ? passThrough : rateLimit(opts);

const loginLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again later.' }
});

const forgotPasswordLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many password reset requests. Please try again later.' }
});

// Public, unauthenticated writes — signing up, taking a seat hold, joining a
// waitlist, bootstrapping a sheet. Each of these creates rows, sends mail, or
// both, and none of them sat behind any limit at all.
const publicWriteLimiter = makeLimiter({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down and try again shortly.' },
});

const validateLimiter = makeLimiter({
    windowMs: 60 * 1000,
    max: 240,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many scan requests.' }
});

const supportReportLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many reports sent. Please try again later.' }
});

// Create pass-cache directory for pre-generated .pkpass files
const passCacheDir = process.env.PASS_CACHE_DIR
    ? path.resolve(process.env.PASS_CACHE_DIR)
    : path.resolve(__dirname, 'pass-cache');
fs.mkdirSync(passCacheDir, { recursive: true });

// Backfill scannerPin on any events that don't have one yet
{
    const backfillPin = db.prepare(`UPDATE events SET scannerPin = ? WHERE id = ? AND (scannerPin IS NULL OR scannerPin = '')`);
    const eventsNoPin = db.prepare(`SELECT id FROM events WHERE scannerPin IS NULL OR scannerPin = ''`).all();
    if (eventsNoPin.length > 0) {
        console.log(`[sync] Adding scanner PINs to ${eventsNoPin.length} existing event(s)...`);
        const tx = db.transaction(() => {
            for (const e of eventsNoPin) {
                backfillPin.run(Math.floor(100000 + Math.random() * 900000).toString(), e.id);
            }
        });
        tx();
        console.log('[OK] Scanner PINs assigned. View them in the dashboard.');
    }
}

const uploadsDir = path.resolve(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

// Auto-generate PWA icons from icon.svg if the PNGs don't exist yet
const iconsDir = path.resolve(__dirname, 'public', 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
const svgIconPath = path.join(iconsDir, 'icon.svg');
const icon192Path = path.join(iconsDir, 'icon-192.png');
const icon512Path = path.join(iconsDir, 'icon-512.png');
if (fs.existsSync(svgIconPath) && (!fs.existsSync(icon192Path) || !fs.existsSync(icon512Path))) {
    const svgBuf = fs.readFileSync(svgIconPath);
    await Promise.all([
        sharp(svgBuf).resize(192, 192).png().toFile(icon192Path),
        sharp(svgBuf).resize(512, 512).png().toFile(icon512Path),
    ]);
    console.log('[OK] PWA icons generated (icon-192.png, icon-512.png)');
}
const upload = multer({
    storage: multer.diskStorage({
        destination: uploadsDir,
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase() || '.png';
            cb(null, `${Date.now()}-${nanoid(8)}${ext}`);
        }
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ok = file.mimetype === 'image/png' || file.mimetype === 'image/jpeg';
        cb(ok ? null : new Error('Only PNG or JPG images are allowed'), ok);
    }
});

// --- Auth API ---
// Signup enabled — creates a standard staff account
app.post('/api/auth/signup', loginLimiter, async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        log('signup', `[ERR] Missing fields — ip: ${getIP(req)}`);
        return res.status(400).json({ error: 'email and password required' });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }

    const normalizedEmail = email.toLowerCase();
    log('signup', `[note] Attempt — email: ${normalizedEmail}  ip: ${getIP(req)}`);

    const existing = rowToUser(stmt.users.byEmail.get(normalizedEmail));
    if (existing) {
        log('signup', `[warn] Already exists — email: ${normalizedEmail}`);
        return res.status(400).json({ error: 'An account with this email already exists. Please log in instead.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const verifyToken = crypto.randomBytes(32).toString('hex');
    const newUser = {
        id: nanoid(),
        email: normalizedEmail,
        password: hashedPassword,
        emailVerified: false,
        verifyToken,
        createdAt: new Date().toISOString()
    };
    stmt.users.insert.run(newUser.id, newUser.email, newUser.password, 0, newUser.verifyToken, newUser.createdAt);
    log('signup', `[OK] Account created (unverified) — email: ${normalizedEmail}  id: ${newUser.id}`);

    sendVerificationEmail(normalizedEmail, verifyToken)
        .catch(err => log('signup', `[warn] Verification email failed — ${err.message}`));

    res.json({ success: true, needsVerification: true, email: normalizedEmail });
});

// One-time admin setup — only works if no admin account exists yet
app.post('/api/auth/setup-admin', loginLimiter, async (req, res) => {
    const { password } = req.body;
    const adminEmail = process.env.ADMIN_EMAIL;
    log('setup-admin', `[setup] Attempt — ip: ${getIP(req)}`);
    if (!adminEmail) return res.status(500).json({ error: 'ADMIN_EMAIL not set in .env' });
    if (!password) return res.status(400).json({ error: 'password required' });

    const existing = rowToUser(stmt.users.byEmail.get(adminEmail));
    if (existing) {
        log('setup-admin', `[warn] Admin already exists — email: ${adminEmail}`);
        return res.status(400).json({ error: 'Admin account already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = { id: nanoid(), email: adminEmail, password: hashedPassword, emailVerified: true, createdAt: new Date().toISOString() };
    stmt.users.insert.run(newUser.id, newUser.email, newUser.password, 1, null, newUser.createdAt);
    req.session.userId = newUser.id;
    log('setup-admin', `[OK] Admin created — email: ${adminEmail}  id: ${newUser.id}`);
    res.json({ success: true, message: `Admin account created for ${adminEmail}` });
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
    const { email, password, rememberMe } = req.body;
    const normalizedEmail = (email || '').toLowerCase();
    log('login', `[login] Attempt — email: ${normalizedEmail}  ip: ${getIP(req)}`);

    const user = rowToUser(stmt.users.byEmail.get(normalizedEmail));
    if (!user) {
        log('login', `[ERR] No account found — email: ${normalizedEmail}  ip: ${getIP(req)}`);
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
        log('login', `[ERR] Wrong password — email: ${normalizedEmail}  ip: ${getIP(req)}`);
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Block login for unverified accounts (field absent = legacy user, treat as verified)
    if (user.emailVerified === false) {
        log('login', `[warn] Unverified email — email: ${normalizedEmail}`);
        return res.status(403).json({ error: 'Please verify your email before logging in. Check your inbox for a verification link.', needsVerification: true, email: normalizedEmail });
    }

    const isAdmin = user.email === process.env.ADMIN_EMAIL;

    if (user.totpEnabled) {
        let deviceTrusted = false;
        const rawDeviceToken = parseCookies(req).rememberDevice;
        const verifiedToken = verifyDeviceToken(rawDeviceToken);
        if (verifiedToken) {
            const device = stmt.trustedDevices.byTokenHash.get(hashDeviceToken(verifiedToken));
            if (device && device.userId === user.id) {
                deviceTrusted = true;
                stmt.trustedDevices.touchLastUsed.run(new Date().toISOString(), device.id);
            }
        }

        if (!deviceTrusted) {
            const pendingToken = signPendingTotpToken(user.id);
            log('login', `[2fa] TOTP required — email: ${normalizedEmail}  id: ${user.id}  ip: ${getIP(req)}`);
            return res.json({ needsTotp: true, pendingToken });
        }
    }

    req.session.userId = user.id;
    // Unchecking "Remember me" drops the cookie's Expires/Max-Age so it's a
    // browser-session cookie — gone once the browser fully closes, instead
    // of the default 30-day persistent login.
    if (rememberMe === false) req.session.cookie.expires = false;
    log('login', `[OK] Success — email: ${normalizedEmail}  id: ${user.id}  role: ${isAdmin ? 'admin' : 'staff'}  ip: ${getIP(req)}`);
    res.json({ success: true, user: { id: user.id, email: user.email } });
});

// Second step of login when the account has TOTP 2FA enabled — exchanges the
// short-lived pendingToken from /api/auth/login plus a 6-digit code for a
// real session, optionally remembering this device for future logins.
app.post('/api/auth/login/totp-verify', loginLimiter, async (req, res) => {
    const { pendingToken, code, remember, rememberMe } = req.body;
    const userId = verifyPendingTotpToken(pendingToken);
    if (!userId) {
        log('login', `[2fa] [ERR] Invalid/expired pending token  ip: ${getIP(req)}`);
        return res.status(401).json({ error: 'Invalid code' });
    }

    const user = rowToUser(stmt.users.byId.get(userId));
    if (!user || !user.totpEnabled || !user.totpSecret) {
        return res.status(401).json({ error: 'Invalid code' });
    }

    const codeStr = String(code || '').trim();
    let usedBackupCode = false;
    // TEMPORARY — added 2026-09-02 for tester@willstechsupport.com only (e.g. App
    // Store review access without a real authenticator app). Does not touch any
    // other account's 2FA. REMOVE this block once the test account no longer
    // needs it — do not let it become permanent like TOTP_ENFORCEMENT_DISABLED did.
    const isForcedTestBypass = user.email === 'tester@willstechsupport.com' && codeStr === '000000';
    if (isForcedTestBypass) {
        log('login', `[2fa] [BYPASS] Forced test code accepted — email: ${user.email}  id: ${user.id}  ip: ${getIP(req)}`);
    } else if (!verifyTotp(user.totpSecret, codeStr)) {
        usedBackupCode = await consumeBackupCode(user, codeStr);
        if (!usedBackupCode) {
            log('login', `[2fa] [ERR] Wrong code — email: ${user.email}  id: ${user.id}  ip: ${getIP(req)}`);
            return res.status(401).json({ error: 'Invalid code' });
        }
        log('login', `[2fa] [OK] Backup code used — email: ${user.email}  id: ${user.id}  ip: ${getIP(req)}`);
    }

    req.session.userId = user.id;
    if (rememberMe === false) req.session.cookie.expires = false;

    if (remember === true) {
        const deviceToken = signDeviceToken();
        const now = new Date().toISOString();
        stmt.trustedDevices.insert.run(
            nanoid(),
            user.id,
            hashDeviceToken(deviceToken),
            deviceLabelFromUserAgent(req.headers['user-agent']),
            now,
            now
        );
        res.cookie('rememberDevice', deviceToken, {
            httpOnly: true,
            sameSite: 'strict',
            secure: process.env.NODE_ENV === 'production',
            maxAge: REMEMBER_DEVICE_MAX_AGE_MS,
        });
    }

    const isAdmin = user.email === process.env.ADMIN_EMAIL;
    log('login', `[OK] TOTP verified — email: ${user.email}  id: ${user.id}  role: ${isAdmin ? 'admin' : 'staff'}  ip: ${getIP(req)}`);
    res.json({ success: true, user: { id: user.id, email: user.email }, usedBackupCode });
});

app.get('/api/auth/verify/:token', async (req, res) => {
    const { token } = req.params;
    if (!token || token.length < 32) return res.status(400).json({ error: 'Invalid token.' });
    const user = rowToUser(stmt.users.byVerifyToken.get(token));
    if (!user) return res.status(400).json({ error: 'This verification link is invalid or has already been used.' });
    stmt.users.setVerified.run(user.id);
    req.session.userId = user.id;
    log('verify', `[OK] Email verified — email: ${user.email}  id: ${user.id}`);
    res.json({ success: true, user: { id: user.id, email: user.email } });
});

app.post('/api/auth/resend-verify', loginLimiter, async (req, res) => {
    const normalizedEmail = ((req.body.email || '') + '').toLowerCase().trim();
    if (!normalizedEmail) return res.status(400).json({ error: 'Email required.' });
    const user = rowToUser(stmt.users.byEmail.get(normalizedEmail));
    // Always 200 — don't reveal account existence
    if (!user || user.emailVerified !== false) return res.json({ success: true });
    const verifyToken = crypto.randomBytes(32).toString('hex');
    stmt.users.setVerifyToken.run(verifyToken, normalizedEmail);
    sendVerificationEmail(normalizedEmail, verifyToken)
        .catch(err => log('resend-verify', `[warn] Email failed — email: ${normalizedEmail}  err: ${err.message}`));
    log('resend-verify', `[OK] Verification email resent — email: ${normalizedEmail}`);
    res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
    if (!req.session.userId) {
        // Door staff on a scan link have no account, but they are a caller —
        // report the scoped identity so the scanner and check-in list can tell
        // the difference between "not signed in" and "signed in as nobody".
        const scoped = sessionScanLink(req);
        if (scoped) {
            const event = rowToEvent(stmt.events.byId.get(scoped.eventId));
            // Enough for the scanner to rebuild its locked-event state when
            // the page is reopened without the token in the URL — coming back
            // from the check-in list, mainly.
            return res.json({
                user: null,
                scanLink: {
                    eventId: scoped.eventId,
                    eventName: event ? event.name : '',
                    color: event ? event.color : null,
                    allowReentry: event ? event.allowReentry : false,
                    scanResultDurationMs: event ? event.scanResultDurationMs : null,
                    roomChatEnabled: event ? event.roomChatEnabled : false,
                    offlineBackupEnabled: event ? event.offlineBackupEnabled : false,
                    offlineFallbackMs: event ? event.offlineFallbackMs : null,
                    capabilities: scanLinkCapabilities(event),
                },
            });
        }
        return res.status(401).json({ error: 'Not logged in' });
    }
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    const isAdmin = user.email === process.env.ADMIN_EMAIL;
    res.json({ user: { id: user.id, email: user.email, isAdmin, createdAt: user.createdAt } });
});



app.post('/api/auth/logout', (req, res) => {
    const userId = req.session.userId;
    const user = userId ? rowToUser(stmt.users.byId.get(userId)) : null;
    log('logout', `[logout] User logged out — email: ${user?.email || 'unknown'}  id: ${userId || 'none'}  ip: ${getIP(req)}`);
    req.session.destroy();
    res.json({ success: true });
});

app.post('/api/auth/forgot-password', forgotPasswordLimiter, async (req, res) => {
    const normalizedEmail = ((req.body.email || '') + '').toLowerCase().trim();
    const user = rowToUser(stmt.users.byEmail.get(normalizedEmail));
    // Always respond 200 — don't reveal whether an account exists
    if (!user) {
        log('forgot-password', `[note] No account for email — ip: ${getIP(req)}`);
        return res.json({ success: true });
    }
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    stmt.passwordResetTokens.deleteByUserId.run(user.id);
    stmt.passwordResetTokens.insert.run(nanoid(10), user.id, tokenHash, expiresAt, new Date().toISOString());
    const resetUrl = `${BASE_URL}/reset-password.html?token=${rawToken}`;
    await sendEmail({
        to: normalizedEmail,
        subject: 'Password Reset for Will\'s Tech Support Tickets',
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:520px;margin:auto;padding:32px 24px;background:#fff;border-radius:12px;">
            <div style="margin-bottom:24px;"><img src="${BASE_URL}/logo.png" alt="Will's Tech Support" style="height:28px;"></div>
            <h2 style="color:#1a1f3c;margin:0 0 8px;">Reset Your Password</h2>
            <p style="color:#64748b;margin:0 0 28px;">A request was received to reset the password for <strong>${normalizedEmail}</strong>. Please click the button below to choose a new password.</p>
            <div style="text-align:center;margin:0 0 28px;">
                <a href="${resetUrl}" style="background:#1a1f3c;color:#fff;text-decoration:none;padding:14px 36px;border-radius:10px;font-weight:700;font-size:15px;display:inline-block;">Reset Password</a>
            </div>
            <p style="color:#94a3b8;font-size:13px;margin:0 0 8px;">This link will expire in 1 hour. If you did not request this change, no further action is required.</p>
            <p style="color:#cbd5e1;font-size:11px;word-break:break-all;">Direct link: ${resetUrl}</p>
        </div>`
    }).catch(err => log('forgot-password', `[ERR] Email failed — email: ${normalizedEmail}  err: ${err.message}`));
    log('forgot-password', `[OK] Reset email sent — email: ${normalizedEmail}  ip: ${getIP(req)}`);
    res.json({ success: true });
});

app.post('/api/auth/reset-password', forgotPasswordLimiter, async (req, res) => {
    const { token, password } = req.body;
    if (!token || !password) return res.status(400).json({ error: 'Token and password are required.' });
    if (password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    const entry = stmt.passwordResetTokens.byTokenHash.get(tokenHash);
    if (!entry || new Date(entry.expiresAt) < new Date()) {
        log('reset-password', `[ERR] Invalid or expired token  ip: ${getIP(req)}`);
        return res.status(400).json({ error: 'This reset link is invalid or has expired.' });
    }
    const user = rowToUser(stmt.users.byId.get(entry.userId));
    if (!user) return res.status(400).json({ error: 'Account not found.' });
    const hashedPassword = await bcrypt.hash(password, 10);
    stmt.users.setPassword.run(hashedPassword, entry.userId);
    stmt.passwordResetTokens.deleteByTokenHash.run(tokenHash);
    log('reset-password', `[OK] Password reset — email: ${user.email}  ip: ${getIP(req)}`);
    res.json({ success: true });
});

app.delete('/api/auth/account', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const userId = req.session.userId;
    const userToDelete = rowToUser(stmt.users.byId.get(userId));
    log('account', `[delete] Account deletion — email: ${userToDelete?.email || 'unknown'}  id: ${userId}  ip: ${getIP(req)}`);
    // Audit entries written before the user row goes, so they still carry the email.
    const ownedEvents = stmt.events.byUserId.all(userId);
    for (const ev of ownedEvents) logAudit(req, { eventId: ev.id, action: 'event.deleted', details: { name: ev.name, reason: 'account deleted' } });
    logAudit(req, { action: 'account.deleted' });
    // Each owned event goes the same way as deleting it directly (archived, purged 90
    // days later). This used to delete only tickets and events, leaving waitlists,
    // orders, giveaway winners, scans and the rest behind for good.
    const archivedEvents = [];
    const ownedGroups = stmt.eventGroups.byUserId.all(userId).map(rowToGroup);
    const deleteAccount = db.transaction(() => {
        for (const g of ownedGroups) deleteGroup(g);
        for (const ev of ownedEvents) {
            const archived = archiveEvent(ev.id, userId);
            if (archived) archivedEvents.push(archived);
        }
        stmt.sheetAccess.deleteByUserId.run(userId);
        stmt.scannerAccess.deleteByUserId.run(userId);
        stmt.pushDevices.deleteByUserId.run(userId);
        stmt.pushSubscriptions.deleteByUserId.run(userId);
        stmt.trustedDevices.deleteByUserId.run(userId);
        stmt.passwordResetTokens.deleteByUserId.run(userId);
        recordAccountDeletion(userId, userToDelete?.email);
        stmt.users.deleteById.run(userId);
    });
    deleteAccount();
    for (const { event, tickets } of archivedEvents) voidWalletTickets(tickets, rowToEvent(event));
    req.session.destroy();
    res.json({ success: true });
});

// Middleware to protect routes
const requireAuth = (req, res, next) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    next();
};

// "Report a problem" — a bug report or feature request from inside the app,
// emailed straight to support rather than making the user leave and compose
// their own message. Requires login so a report always carries a real
// reply-to address and we're not an open mail relay for anonymous input.
app.post('/api/support/report', requireAuth, supportReportLimiter, async (req, res) => {
    const { type, message } = req.body || {};
    if (type !== 'bug' && type !== 'feature') return res.status(400).json({ error: 'Invalid report type.' });
    const trimmed = String(message || '').trim();
    if (!trimmed) return res.status(400).json({ error: 'Please describe the issue.' });
    if (trimmed.length > 4000) return res.status(400).json({ error: 'Message is too long.' });

    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const escaped = trimmed.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    const label = type === 'bug' ? 'Bug Report' : 'Feature Request';
    const pageUrl = String(req.body.page || '').slice(0, 300).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    try {
        await sendEmail({
            to: REPLY_TO_EMAIL,
            subject: `[${label}] from ${user.email}`,
            html: `
                <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
                    <p><strong>${label}</strong> submitted from WTS Tickets</p>
                    <p>From: ${user.name ? `${user.name} ` : ''}&lt;${user.email}&gt;</p>
                    ${pageUrl ? `<p>Page: ${pageUrl}</p>` : ''}
                    <div style="margin-top:16px;padding:16px;background:#f9fafb;border-left:4px solid #6366f1;border-radius:8px;">
                        <p style="white-space:pre-wrap;margin:0;">${escaped}</p>
                    </div>
                </div>`,
            replyTo: user.email,
        });
        log('support-report', `[${type}] from ${user.email}: ${trimmed.slice(0, 120)}`);
        res.json({ success: true });
    } catch (err) {
        log('support-report', `[ERR] Failed to send report from ${user.email}: ${err.message}`);
        res.status(500).json({ error: 'Failed to send your report. Please email support@willstechsupport.com directly.' });
    }
});

// --- Optional TOTP two-factor auth (account settings) ---

// Start (or restart) 2FA setup: generates a new secret that isn't active
// until confirmed via /api/account/2fa/enable, so an abandoned setup never
// half-enables 2FA on the account.
app.post('/api/account/2fa/setup', requireAuth, async (req, res) => {
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const secret = generateBase32Secret();
    stmt.users.setTotpPendingSecret.run(secret, user.id);

    const otpauthUrl = `otpauth://totp/WTS%20Tickets:${encodeURIComponent(user.email)}?secret=${secret}&issuer=WTS%20Tickets&algorithm=SHA1&digits=6&period=30`;
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl);
    log('2fa', `[setup] Pending secret generated — email: ${user.email}  id: ${user.id}`);
    res.json({ secret, otpauthUrl, qrDataUrl });
});

// Confirm setup with a live code from the authenticator app; only now does
// totpPendingSecret get promoted to the real totpSecret and 2FA turn on.
app.post('/api/account/2fa/enable', requireAuth, async (req, res) => {
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!user.totpPendingSecret) return res.status(400).json({ error: 'No pending 2FA setup. Start setup again.' });

    const codeStr = String(req.body?.code || '').trim();
    if (!verifyTotp(user.totpPendingSecret, codeStr)) {
        log('2fa', `[enable] [ERR] Wrong code — email: ${user.email}  id: ${user.id}`);
        return res.status(401).json({ error: 'Invalid code' });
    }

    const backupCodes = generateBackupCodes();
    const hashedCodes = await Promise.all(backupCodes.map(c => bcrypt.hash(c, 10)));
    stmt.users.enableTotp.run(user.totpPendingSecret, JSON.stringify(hashedCodes), user.id);
    log('2fa', `[enable] [OK] 2FA enabled — email: ${user.email}  id: ${user.id}`);
    // Backup codes are shown once, in plaintext, and never retrievable again.
    res.json({ success: true, backupCodes });
});

// Turn 2FA off. Re-checks the password (not just the session) since this is
// a security-lowering action, then clears secrets, backup codes, and every
// remembered device for the account.
app.post('/api/account/2fa/disable', requireAuth, async (req, res) => {
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const match = user.password ? await bcrypt.compare(String(req.body?.password || ''), user.password) : false;
    if (!match) {
        log('2fa', `[disable] [ERR] Wrong password — email: ${user.email}  id: ${user.id}`);
        return res.status(401).json({ error: 'Invalid password' });
    }

    stmt.users.disableTotp.run(user.id);
    stmt.trustedDevices.deleteByUserId.run(user.id);
    log('2fa', `[disable] [OK] 2FA disabled — email: ${user.email}  id: ${user.id}`);
    res.json({ success: true });
});

app.get('/api/account/2fa/status', requireAuth, (req, res) => {
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    let backupCodesRemaining = 0;
    if (user.backupCodes) {
        try { backupCodesRemaining = JSON.parse(user.backupCodes).length; } catch {}
    }
    res.json({ enabled: !!user.totpEnabled, backupCodesRemaining });
});

// Invalidates all existing backup codes and issues a fresh set of 8 — same
// one-time-display UX as at initial enable. Password-gated like disable,
// since this silently invalidates codes the user may still be holding onto.
app.post('/api/account/2fa/backup-codes/regenerate', requireAuth, async (req, res) => {
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user || !user.totpEnabled) return res.status(400).json({ error: 'Two-factor authentication is not enabled' });

    const match = user.password ? await bcrypt.compare(String(req.body?.password || ''), user.password) : false;
    if (!match) {
        log('2fa', `[backup-codes] [ERR] Wrong password — email: ${user.email}  id: ${user.id}`);
        return res.status(401).json({ error: 'Invalid password' });
    }

    const backupCodes = generateBackupCodes();
    const hashedCodes = await Promise.all(backupCodes.map(c => bcrypt.hash(c, 10)));
    stmt.users.setBackupCodes.run(JSON.stringify(hashedCodes), user.id);
    log('2fa', `[backup-codes] [OK] Regenerated — email: ${user.email}  id: ${user.id}`);
    res.json({ success: true, backupCodes });
});

app.get('/api/account/2fa/devices', requireAuth, (req, res) => {
    const devices = stmt.trustedDevices.byUserId.all(req.session.userId).map(d => ({
        id: d.id,
        label: d.label,
        createdAt: d.createdAt,
        lastUsedAt: d.lastUsedAt,
    }));
    res.json(devices);
});

app.delete('/api/account/2fa/devices/:id', requireAuth, (req, res) => {
    const device = stmt.trustedDevices.byId.get(req.params.id);
    if (!device || device.userId !== req.session.userId) {
        return res.status(404).json({ error: 'Not found' });
    }
    stmt.trustedDevices.deleteById.run(device.id);
    res.json({ success: true });
});

app.post('/api/account/password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword required' });

    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match) return res.status(401).json({ error: 'Current password is incorrect' });

    if (newPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    stmt.users.setPassword.run(hashedPassword, user.id);
    res.json({ success: true });
});

app.get('/api/admin/logs', requireAdmin, (req, res) => {
    res.json(logBuffer);
});

// Live push companion to the route above, for the System panel's log
// viewer — every log() call broadcasts here (see adminLogStreamClients),
// so a new line shows up the instant it's written instead of waiting for
// the next poll. Sends the current buffer once up front so a client that
// just opened the panel isn't staring at a blank pane until something new
// happens to log.
app.get('/api/admin/logs/stream', requireAdmin, (req, res) => {
    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`retry: 2000\n`);
    res.write(`: ${' '.repeat(2048)}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'initial', entries: logBuffer })}\n\n`);

    adminLogStreamClients.add(res);
    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { clearInterval(keepAlive); }
    }, 25000);
    req.on('close', () => {
        clearInterval(keepAlive);
        adminLogStreamClients.delete(res);
    });
});

// Persistent, per-event audit trail (view-level access — anyone who can see
// the event's dashboard can see who did what to it).
app.get('/api/event/:id/audit-log', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventAccess(req.session.userId, eventId)) {
        return res.status(403).json({ error: 'You do not have access to this event' });
    }
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const entries = stmt.auditLog.byEventId.all(eventId, limit, offset).map(row => ({
        ...row,
        details: row.details ? JSON.parse(row.details) : null,
    }));
    const total = stmt.auditLog.countByEventId.get(eventId)?.cnt ?? 0;
    res.json({ entries, total });
});

// Register device for app push notifications
app.post('/api/push/register', requireAuth, async (req, res) => {
    const token = String(req.body?.token || '').trim();
    if (!token) return res.status(400).json({ error: 'token required' });

    const userId = req.session.userId;
    const now = new Date().toISOString();

    const existing = stmt.pushDevices.byToken.get(token);
    if (existing) {
        stmt.pushDevices.upsert.run(userId, now, token);
    } else {
        stmt.pushDevices.insert.run(nanoid(8), userId, token, now, now);
    }

    res.json({ success: true });
});

// Declared as a function, not a const, so routes registered earlier in the
// file can reference it without hitting the temporal dead zone.
function requireAdmin(req, res, next) {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    if (!user || user.email !== process.env.ADMIN_EMAIL) {
        return res.status(403).json({ error: 'Admin access required' });
    }
    next();
}

// System-wide audit trail (admin only).
app.get('/api/admin/audit-log', requireAdmin, (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const entries = stmt.auditLog.all.all(limit, offset).map(row => ({
        ...row,
        details: row.details ? JSON.parse(row.details) : null,
    }));
    const total = stmt.auditLog.countAll.get()?.cnt ?? 0;
    res.json({ entries, total });
});

// Tells every open scanner PWA session, across every event, to reload right
// now instead of waiting for its own 15-minute update check or its next time
// in the foreground. Documents are served network-first (see sw.js), so the
// reload alone is enough to pick up a just-shipped change — there's nothing
// to purge. A scan or checkout in progress on the receiving device still
// finishes first: the client defers via the same __swHoldReload flag a real
// service-worker update uses.
app.post('/api/admin/scanners/force-update', requireAdmin, (req, res) => {
    const sent = broadcastToAllScanners({ type: 'force-update' });
    log('admin', `[note] Force-update pushed to ${sent} scanner(s) — by: ${req.session.userId}`);
    res.json({ success: true, sent });
});

// ── Phone Call (Admin Overview) ─────────────────────────────────────────────
// Speaks typed text to one of the PBX's extensions or a US/Canada number, via
// the Asterisk server on this box. phone.js does the work; it is off unless the
// PHONE_* env vars are set, so tests and other machines never place real calls.
app.get('/api/admin/phone', requireAdmin, (req, res) => {
    res.json({
        enabled: phone.phoneEnabled(),
        extensions: phone.phoneExtensions(),
        voices: phone.VOICES,
        maxChars: phone.MAX_CHARS,
        calls: phone.recentCalls(),
    });
});

app.post('/api/admin/phone/call', requireAdmin, (req, res) => {
    if (!phone.phoneEnabled()) return res.status(503).json({ error: 'The phone system is not set up on this server.' });
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Type something to say.' });
    if (text.length > phone.MAX_CHARS) return res.status(400).json({ error: `Keep it under ${phone.MAX_CHARS} characters.` });
    const voice = String(req.body?.voice || phone.VOICES[0].id);
    if (!phone.VOICES.some(v => v.id === voice)) return res.status(400).json({ error: 'Unknown voice.' });
    let target;
    try { target = phone.parseTarget(req.body?.target); } catch (err) { return res.status(400).json({ error: err.message }); }
    // One at a time: speech generation uses the whole CPU on this box.
    if (phone.callInProgress()) return res.status(409).json({ error: 'A call is already in progress. Wait for it to finish.' });

    const call = phone.startCall({ target, text, voice });
    log('admin', `[note] Phone call to ${target.label} (${text.length} chars) — by: ${req.session.userId}`);
    logAudit(req, { action: 'phone.call', details: { to: target.dial, kind: target.kind, chars: text.length, voice } });
    res.status(202).json({ call });
});

app.get('/api/admin/phone/call/:id', requireAdmin, (req, res) => {
    const call = phone.getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call not found' });
    res.json({ call });
});

// ── Granular per-collaborator permissions ──────────────────────────────────
//
// A share used to be one of two things: 'view' (can check people in) or
// 'full' (can do everything the owner can). That's now the preset layer over
// a real capability list, so an owner can hand out, say, refunds and exports
// without also handing over the ability to delete the event.
//
// Order matters — it's the order capabilities render in the sharing UI.
const CAPABILITIES = [
    { key: 'checkin',          label: 'Check attendees in',       hint: 'Scan tickets and check people in at the door.' },
    { key: 'undo_checkin',     label: 'Undo check-ins',           hint: 'Reverse a check-in that was made by mistake.' },
    { key: 'manage_tickets',   label: 'Manage registrations',     hint: 'Add, edit, and remove attendees.' },
    { key: 'email_attendees',  label: 'Email and notify',         hint: 'Send confirmations, bulk email, reminders, and push.' },
    { key: 'manage_event',     label: 'Edit event settings',      hint: 'Change event details, custom fields, and scanner links.' },
    { key: 'manage_waitlist',  label: 'Manage the waitlist',      hint: 'Promote or remove people waiting for a spot.' },
    { key: 'manage_discounts', label: 'Manage discount codes',    hint: 'Create, edit, and delete discount codes.' },
    { key: 'manage_payments',  label: 'View orders and refund',   hint: 'See paid orders and issue refunds through Stripe.' },
    { key: 'export_data',      label: 'Export attendee data',     hint: 'Download CSVs and use the event API key.' },
    { key: 'manage_access',    label: 'Manage who has access',    hint: 'Share the event with others and change their permissions.' },
    { key: 'delete_event',     label: 'Delete the event',         hint: 'Permanently delete the event and everything in it.' },
];
const CAPABILITY_KEYS = CAPABILITIES.map(c => c.key);
// The two legacy roles, expressed as capability lists. 'view' has always meant
// "can check people in but not undo it", so that's exactly what it maps to.
const ROLE_CAPABILITIES = {
    view: ['checkin'],
    full: CAPABILITY_KEYS.slice(),
};

function normalizeCapabilities(list) {
    if (!Array.isArray(list)) return null;
    const seen = new Set(list.filter(c => CAPABILITY_KEYS.includes(c)));
    // Anything that implies being at the door implies being able to check in,
    // otherwise a grant like "undo check-ins" would be unusable on its own.
    if (seen.has('undo_checkin')) seen.add('checkin');
    return CAPABILITY_KEYS.filter(k => seen.has(k));
}

// The capability list a sheetAccess row actually grants. Rows written before
// the capabilities column existed have NULL there and fall back to their role.
function capabilitiesForAccessRow(access) {
    if (!access) return [];
    if (access.capabilities) {
        try {
            const parsed = normalizeCapabilities(JSON.parse(access.capabilities));
            if (parsed) return parsed;
        } catch { /* fall through to the role below */ }
    }
    return ROLE_CAPABILITIES[access.permission === 'full' ? 'full' : 'view'].slice();
}

// The role label to show for a grant: one of the two presets when the
// capability list matches it exactly, otherwise 'custom'.
function roleForCapabilities(caps) {
    const key = caps.slice().sort().join(',');
    if (key === ROLE_CAPABILITIES.full.slice().sort().join(',')) return 'full';
    if (key === ROLE_CAPABILITIES.view.slice().sort().join(',')) return 'view';
    return 'custom';
}

// Everything a user can do on an event. Admin and owner get the lot; a scan
// link grants check-in only; a share grants whatever its row says.
function userEventCapabilities(userId, eventId) {
    const user = rowToUser(stmt.users.byId.get(userId));
    const isAdmin = user && user.email === process.env.ADMIN_EMAIL;
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return [];
    // The admin keeps authority over every event — they just don't have those
    // events listed as theirs (see /api/events and /api/my-rooms).
    if (isAdmin || event.userId === userId) return CAPABILITY_KEYS.slice();

    const caps = new Set();
    if (stmt.scannerAccess.byUserAndEvent.get(userId, eventId)) caps.add('checkin');
    for (const a of stmt.sheetAccess.byUserId.all(userId)) {
        const link = stmt.sheetLinks.byId.get(a.sheetLinkId);
        if (!link || link.eventId !== eventId) continue;
        for (const c of capabilitiesForAccessRow(a)) caps.add(c);
    }
    return CAPABILITY_KEYS.filter(k => caps.has(k));
}

function userHasEventCapability(userId, eventId, capability) {
    return userEventCapabilities(userId, eventId).includes(capability);
}

// ── Scan-link sessions (no-login door staff) ───────────────────────────────
//
// Opening a scan link puts a scoped identity on the session: one event, a
// fixed set of capabilities, no user account. It lets door staff work the
// check-in list and put a display on screen without an account, while staying
// far short of what a real collaborator can do — no editing the event, no
// emailing attendees, no exports, no access management.
const SCAN_LINK_CAPABILITIES = ['checkin', 'undo_checkin'];

// A scan link's checkout ability isn't a separate grant — /api/validate only
// ever returns reentry_exit (the prompt that leads to /api/checkout) when the
// organiser has reentry turned on for the event, so there's nothing to gate
// beyond that. Exposed as a capability anyway (rather than left for the
// client to re-derive from allowReentry itself) so "what can this scan link
// do" has one answer wherever it's asked, same as every other capability.
function scanLinkCapabilities(event) {
    const caps = SCAN_LINK_CAPABILITIES.slice();
    if (event?.allowReentry) caps.push('checkout');
    return caps;
}

// The session's scan link, re-validated on every use so revoking the link (or
// deleting the event) takes effect immediately rather than at session expiry.
function sessionScanLink(req) {
    const scoped = req.session?.scanLink;
    if (!scoped?.token) return null;
    const link = stmt.scannerLinks.byToken.get(scoped.token);
    if (!link || link.eventId !== scoped.eventId) return null;
    if (!stmt.events.byId.get(link.eventId)) return null;
    return { linkId: link.id, eventId: link.eventId, token: link.token };
}

// What the caller may do to this event, whoever they are — a signed-in user
// or a scan link. Use this (not userHasEventCapability) on any route that
// no-login door staff are meant to reach.
function requestEventCapabilities(req, eventId) {
    if (req.session?.userId) return userEventCapabilities(req.session.userId, eventId);
    const scoped = sessionScanLink(req);
    if (scoped && scoped.eventId === eventId) return scanLinkCapabilities(rowToEvent(stmt.events.byId.get(eventId)));
    return [];
}

function requestHasCapability(req, eventId, capability) {
    return requestEventCapabilities(req, eventId).includes(capability);
}

// Like requireAuth, but a scan-link session counts as a caller too.
function requireAuthOrScanLink(req, res, next) {
    if (req.session?.userId || sessionScanLink(req)) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

// True when the user can see the event at all — any capability is enough.
function userHasEventAccess(userId, eventId) {
    return userEventCapabilities(userId, eventId).length > 0;
}

// Retained for the handful of places that genuinely mean "can do everything
// here", and for the `fullAccess` flag the dashboard and iOS app already read.
function userHasEventFullAccess(userId, eventId) {
    const caps = userEventCapabilities(userId, eventId);
    return CAPABILITY_KEYS.every(k => caps.includes(k));
}

// True when this user owns the event outright (or is the admin), as opposed to
// holding a share on it. Used to decide who may hand out `manage_access`.
function userOwnsEvent(userId, eventId) {
    const user = rowToUser(stmt.users.byId.get(userId));
    if (user && user.email === process.env.ADMIN_EMAIL) return true;
    const event = rowToEvent(stmt.events.byId.get(eventId));
    return !!(event && event.userId === userId);
}

// The event IDs this user has been given personally: owned outright, shared
// with them, or reached through a scan link. Deliberately does NOT special-case
// the admin — the admin's own room list is just their rooms, and everyone
// else's live behind the separate admin overview.
function personalEventIdsForUser(userId) {
    const ids = new Set(stmt.events.byUserId.all(userId).map(e => e.id));
    for (const a of stmt.sheetAccess.byUserId.all(userId)) {
        const link = stmt.sheetLinks.byId.get(a.sheetLinkId);
        if (link && link.eventId) ids.add(link.eventId);
    }
    for (const a of stmt.scannerAccess.byUserId.all(userId)) ids.add(a.eventId);
    // Grants can outlive the event they point at (older deletions didn't clean
    // up sheetLinks/sheetAccess). Drop the dead ones so callers that just count
    // this set — /api/my-rooms, /api/events/counts — aren't fooled by a ghost.
    for (const id of ids) {
        if (!stmt.events.byId.get(id)) ids.delete(id);
    }
    return ids;
}

app.get('/api/event/:id/push-subscription', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventAccess(req.session.userId, eventId)) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const sub = stmt.pushSubscriptions.byUserAndEvent.get(req.session.userId, eventId);
    res.json({ enabled: !!(sub?.enabled) });
});

app.patch('/api/event/:id/push-subscription', requireAuth, async (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventAccess(req.session.userId, eventId)) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const enabled = !!req.body?.enabled;
    const now = new Date().toISOString();
    const sub = stmt.pushSubscriptions.byUserAndEvent.get(req.session.userId, eventId);
    if (sub) {
        stmt.pushSubscriptions.setEnabled.run(enabled ? 1 : 0, now, req.session.userId, eventId);
    } else {
        stmt.pushSubscriptions.insert.run(nanoid(8), req.session.userId, eventId, enabled ? 1 : 0, now, now);
    }
    res.json({ success: true, enabled });
});

app.get('/api/event/:id/push-devices', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventCapability(req.session.userId, eventId, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const subs = stmt.pushSubscriptions.byEventEnabled.all(eventId);
    const userIds = new Set(subs.map(s => s.userId));
    const allDevices = db.prepare(`SELECT * FROM pushDevices WHERE userId IN (${[...userIds].map(() => '?').join(',') || "''"})`)
        .all(...userIds);
    const devices = allDevices.map(d => {
        const u = rowToUser(stmt.users.byId.get(d.userId));
        return { id: d.id, token: d.token, userId: d.userId, email: u?.email || 'unknown', lastSeenAt: d.lastSeenAt || d.createdAt };
    });
    res.json(devices);
});

app.post('/api/event/:id/push-send', requireAuth, async (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventCapability(req.session.userId, eventId, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const title = String(req.body?.title || '').trim() || `Update • ${event.name}`;
    const body = String(req.body?.body || '').trim();
    const target = req.body?.target === 'devices' ? 'devices' : 'subscribers';

    // Also show as an in-app banner to anyone with a scanner open for this
    // event right now — same mechanism as Monitor's Notify (SSE), so unlike
    // the real APNs push below it doesn't depend on notification permission
    // at all. APNs is still needed to reach devices where the app isn't open.
    const bannerPayload = { type: 'notification', title, message: body, sentAt: new Date().toISOString() };
    broadcastToEventScanners(eventId, bannerPayload);

    if (target === 'devices') {
        const tokens = Array.isArray(req.body?.tokens) ? req.body.tokens.filter(Boolean) : [];
        if (!tokens.length) return res.status(400).json({ error: 'No devices selected' });
        await pushAppNotificationToTokens(tokens, { title, body });
        return res.json({ success: true, sent: tokens.length });
    }

    const subs = stmt.pushSubscriptions.byEventEnabled.all(eventId);
    const userIds = new Set(subs.map(s => s.userId));
    const tokens = userIds.size
        ? db.prepare(`SELECT token FROM pushDevices WHERE userId IN (${[...userIds].map(() => '?').join(',')})`).all(...userIds).map(d => d.token)
        : [];
    await pushAppNotificationToTokens(tokens, { title, body });
    res.json({ success: true, sent: tokens.length });
});

// ── Seat holds ─────────────────────────────────────────────────────────────
//
// Capacity used to be checked only at submit, which meant ten people could
// fill in the form for four spots and six of them were told "sold out" after
// typing everything in. On a paid event it was worse: all ten could reach
// Stripe and pay, because the webhook issues the ticket without re-checking.
//
// A hold is a short-lived claim taken when the form is opened. Held seats
// count as occupied, so the eleventh person is turned away *before* filling
// anything in, and nobody pays for a seat that isn't there.

// How long a hold survives without being refreshed. Long enough to fill in a
// form unhurried; short enough that abandoned tabs free their seat quickly.
// The page refreshes its hold well inside this.
const SEAT_HOLD_MS = 8 * 60 * 1000;
// Checkout needs longer — the person is on Stripe's page, off ours.
const SEAT_HOLD_CHECKOUT_MS = 25 * 60 * 1000;

function purgeStaleHolds() {
    try { stmt.seatHolds.purgeStale.run(new Date().toISOString()); } catch (_) {}
}

// ── Signup limits ──────────────────────────────────────────────────────────
//
// Three independent restrictions an organiser can put on public registration.
// All default off (or, for multiple registrations, on) so existing events keep
// behaving exactly as they did.

// Nothing on this server parses cookies, and the only one we set is this
// marker, so a small reader beats pulling in cookie-parser.
function readCookie(req, name) {
    const raw = req.headers?.cookie;
    if (!raw) return null;
    for (const part of raw.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return null;
}

const deviceCookieName = (eventId) => `wtsreg_${eventId}`;

// A browser-level marker, not an identity. Clearing cookies, a private window
// or a second phone all defeat it — it stops the same person casually
// registering twice, and nothing more. Worth being honest about in the UI.
function deviceAlreadyRegistered(req, eventId) {
    return readCookie(req, deviceCookieName(eventId)) === '1';
}

function markDeviceRegistered(res, eventId) {
    res.cookie(deviceCookieName(eventId), '1', {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 180 * 24 * 60 * 60 * 1000,
    });
}

function emailAlreadyRegistered(eventId, email) {
    if (!email) return false;
    return !!stmt.tickets.byEventAndEmail.get(eventId, String(email).trim().toLowerCase());
}

// The one place that decides whether this visitor may register at all, so the
// hold endpoint, the free path and checkout can't drift apart. Returns null
// when they're clear, or `{ code, error }` describing the refusal.
function signupBlockReason(req, event, email) {
    if (event.oneRegistrationPerDevice && deviceAlreadyRegistered(req, event.id)) {
        return { code: 'device_already_registered', error: 'This device has already registered for this event.' };
    }
    if (email && event.blockDuplicateEmails && emailAlreadyRegistered(event.id, email)) {
        return { code: 'email_already_registered', error: 'That email address is already registered for this event.' };
    }
    return null;
}

// The single source of truth for "is there room?". Issued tickets, live holds
// and unclaimed waitlist offers all occupy a seat.
function eventSeatUsage(eventId) {
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return null;
    const nowIso = new Date().toISOString();
    // Excludes an expired, never-claimed ticket — that seat has been freed
    // (see expireTicket()), same as a cancelled one would be.
    const issued = stmt.tickets.countActiveByEventId.get(eventId)?.cnt ?? 0;
    const held = event.capacity ? (stmt.seatHolds.countActive.get(eventId, nowIso)?.cnt ?? 0) : 0;
    const claimed = event.capacity ? (stmt.waitlist.countActiveClaims.get(eventId, nowIso)?.cnt ?? 0) : 0;
    const capacity = event.capacity || null;
    const taken = issued + held + claimed;
    return {
        capacity,
        issued,
        held,
        claimed,
        taken,
        // Only what a stranger should see: how many seats are left, and whether
        // the door is shut. Never leaks the hold/claim breakdown publicly.
        remaining: capacity ? Math.max(0, capacity - taken) : null,
        soldOut: capacity ? taken >= capacity : false,
        unlimited: !capacity,
    };
}

// Take (or refresh) a hold. Refreshing an existing token never consumes a
// second seat, so a page that reloads mid-form keeps the one it already had.
// Responds with `granted` (did *you* get a seat) — deliberately not `held`,
// which is the number of seats other people are holding.
app.post('/api/event/:id/hold', publicWriteLimiter, (req, res) => {
    purgeStaleHolds();
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.allowPublicRegistration) {
        return res.status(403).json({ error: 'Registration is not open for this event' });
    }

    // Same door check as registration, applied up front — being told "you've
    // already registered" after filling in a form is the thing this whole
    // hold mechanism exists to avoid.
    const blocked = signupBlockReason(req, event, null);
    if (blocked) return res.status(409).json({ granted: false, reason: blocked.code, error: blocked.error, ...eventSeatUsage(event.id) });

    const qty = Math.max(1, Math.min(20, parseInt(req.body?.quantity, 10) || 1));
    const existingToken = (req.body?.holdToken || '').trim();
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SEAT_HOLD_MS).toISOString();

    // No capacity means no scarcity to manage — say so and skip the bookkeeping.
    if (!event.capacity) {
        return res.json({ granted: true, unlimited: true, holdToken: null, ...eventSeatUsage(event.id) });
    }

    const existing = existingToken ? stmt.seatHolds.byToken.get(existingToken) : null;
    if (existing && existing.eventId === event.id && existing.status === 'active' && existing.expiresAt > nowIso) {
        // Growing an existing hold still has to fit.
        if (qty > existing.quantity) {
            const usage = eventSeatUsage(event.id);
            if (usage.taken - existing.quantity + qty > usage.capacity) {
                return res.status(409).json({ granted: false, reason: 'not_enough_room', ...usage });
            }
        }
        stmt.seatHolds.touch.run(expiresAt, qty, existingToken);
        return res.json({ granted: true, holdToken: existingToken, expiresAt, ...eventSeatUsage(event.id) });
    }

    const usage = eventSeatUsage(event.id);
    if (usage.taken + qty > usage.capacity) {
        return res.status(409).json({
            granted: false,
            reason: usage.issued >= usage.capacity ? 'sold_out' : 'all_held',
            waitlistEnabled: !!event.waitlistEnabled,
            ...usage,
        });
    }

    const token = nanoid(20);
    stmt.seatHolds.insert.run(nanoid(10), event.id, token, qty, 'active', null, nowIso, expiresAt);
    res.json({ granted: true, holdToken: token, expiresAt, ...eventSeatUsage(event.id) });
});

// Give a seat back — sent when the form is closed or abandoned.
app.post('/api/event/:id/hold/release', (req, res) => {
    const token = (req.body?.holdToken || '').trim();
    if (token) {
        const hold = stmt.seatHolds.byToken.get(token);
        if (hold && hold.eventId === req.params.id && hold.status === 'active') {
            stmt.seatHolds.setStatus.run('released', token);
        }
    }
    res.json({ success: true });
});

// Live availability for the public registration page. Answers from the
// caller's point of view: pass your own holdToken and your seat is not counted
// against you, and you're told whether that seat is still good.
app.get('/api/event/:id/availability', (req, res) => {
    purgeStaleHolds();
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const usage = eventSeatUsage(event.id);

    const token = (req.query.holdToken || '').trim();
    const hold = token ? stmt.seatHolds.byToken.get(token) : null;
    const mine = hold && hold.eventId === event.id && hold.status === 'active'
        && hold.expiresAt > new Date().toISOString() ? hold.quantity : 0;

    // A hold only means something while issued tickets alone leave room for
    // it. Other paths (manual add, sheet import, door sales) can fill the
    // event out from under a holder, and telling them they still have a spot
    // when they don't is worse than telling them they lost it.
    const holdStillValid = usage.capacity ? (mine > 0 && usage.issued + mine <= usage.capacity) : !!mine;

    res.json({
        capacity: usage.capacity,
        registered: usage.issued,
        // Seats free to someone who isn't already holding one — a holder
        // shouldn't see "none left" while looking at their own reserved spot.
        remaining: usage.capacity ? Math.max(0, usage.capacity - usage.taken + mine) : null,
        soldOut: usage.capacity ? (usage.taken - mine) >= usage.capacity : false,
        unlimited: usage.unlimited,
        // Someone else is mid-signup — worth showing so a visitor understands
        // why the count moved without a ticket being issued.
        holding: Math.max(0, usage.held - mine),
        holdStillValid,
        waitlistEnabled: !!event.waitlistEnabled,
        registrationOpen: !!event.allowPublicRegistration,
    });
});

// Explains a refusal in terms the person reading it can act on — "at
// capacity" is confusing when the tickets aren't actually issued yet.
function heldSeatMessage(usage, wanted = 1) {
    const base = `Event is at capacity (${usage.capacity} max, ${usage.issued} registered`;
    if (usage.held > 0) {
        return `${base}, ${usage.held} being filled in right now). Those held spots are released automatically if they aren't completed.`;
    }
    return `${base})${wanted > 1 ? ` — not enough room for ${wanted}` : ''}.`;
}

// Turns a hold into a seat. Returns ok when the caller may proceed: either
// they presented a live hold, or there was room anyway.
function consumeHoldOrCheckRoom(event, holdToken, quantity = 1) {
    if (!event.capacity) return { ok: true };
    const nowIso = new Date().toISOString();
    const hold = holdToken ? stmt.seatHolds.byToken.get(holdToken) : null;
    const holdValid = hold && hold.eventId === event.id && hold.status === 'active' && hold.expiresAt > nowIso;

    if (holdValid) {
        // A hold is a promise, but it can't be honoured past the point where
        // honouring it oversells the event. Tickets issued through paths that
        // don't reserve seats — a manual add, a sheet import, a door sale —
        // can fill the event out from under a hold. Issue the ticket anyway
        // and the event goes over capacity, which is the one outcome nobody
        // can undo, so refuse and say plainly what happened.
        const usage = eventSeatUsage(event.id);
        if (usage.issued + quantity > usage.capacity) {
            stmt.seatHolds.setStatus.run('released', holdToken);
            return { ok: false, usage, filledUnderHold: true };
        }
        stmt.seatHolds.setStatus.run('consumed', holdToken);
        return { ok: true, usedHold: true };
    }

    // No hold (or it lapsed): fall back to the plain capacity test, so a
    // direct API call or an expired form still can't oversell.
    const usage = eventSeatUsage(event.id);
    if (usage.taken + quantity > usage.capacity) return { ok: false, usage };
    return { ok: true, usedHold: false };
}

// ── Ticket by text message ────────────────────────────────────────────────────
// An event with smsEnabled shows an optional phone field on its public form
// (only when the server has Twilio configured — see sms.js). The number is
// opt-in per signup and the text carries one link, /t/<token>, to a page that
// shows the ticket's QR. That link is the same bearer credential the Wallet
// link in every confirmation email already is (/api/pass/<token>).

// What the public form sent in its phone field: { phone: null } when the
// field is off or left blank, { error } when something unusable was typed.
function publicSmsPhone(event, raw) {
    if (!event.smsEnabled || !sms.smsConfigured()) return { phone: null };
    if (raw == null || String(raw).trim() === '') return { phone: null };
    const phone = sms.normalizeUsPhone(raw);
    if (!phone) return { error: 'Enter a valid US mobile number, or leave the phone field blank.' };
    return { phone };
}

function ticketLink(token) {
    return `${BASE_URL}/t/${token}`;
}

// Stores the number on the registration and texts the ticket link. Never
// throws: a failed text must not undo a ticket that's already issued, and the
// email (when sent) still carries the ticket.
function textTicketToAttendee({ event, registrationId, phone, firstName, ticket }) {
    if (!phone || !ticket) return;
    stmt.tickets.setPhone.run(phone, registrationId);
    let when = '';
    try { if (event.time) when = formatEventDateTime(event.time, event, { withWeekday: false, showZone: false }); } catch {}
    const hi = firstName ? `Hi ${firstName}, you're` : `You're`;
    const body = `${hi} registered for ${event.name}${when ? ` (${when})` : ''}. Your ticket: ${ticketLink(ticket.token)}\nReply STOP to opt out.`;
    sms.sendSms({ to: phone, body }).then(() => {
        stmt.tickets.setSmsSent.run(new Date().toISOString(), registrationId);
        log('sms', `[sent] Ticket text — event: ${event.name}  to: ${sms.formatUsPhone(phone)}`, { eventId: event.id });
    }).catch(err => {
        log('sms', `[error] Ticket text failed — event: ${event.name}  to: ${sms.formatUsPhone(phone)}  ${err.code ? `(${err.code}) ` : ''}${err.message}`, { eventId: event.id });
    });
}

// Public self-registration — creates a free ticket and emails it
app.post('/api/register', publicWriteLimiter, async (req, res) => {
    const { name, email, eventId, holdToken } = req.body;
    if (!name || !email || !eventId) {
        return res.status(400).json({ error: 'Name, email, and event are required' });
    }

    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.allowPublicRegistration) {
        return res.status(403).json({ error: 'Registration is not open for this event' });
    }
    // This is the free-ticket path. /api/checkout/:eventId refuses a free
    // event and points here; without the matching refusal in this direction,
    // posting straight to this route hands out a paid event's tickets for
    // nothing, Stripe never involved.
    if (event.ticketPrice > 0) {
        return res.status(400).json({ error: 'This event is paid. Please use the checkout link to purchase a ticket.' });
    }

    const cf = collectPublicCustomFields(event, req.body.customFields);
    if (cf.error) return res.status(400).json({ error: cf.error });
    const smsPhone = publicSmsPhone(event, req.body.phone);
    if (smsPhone.error) return res.status(400).json({ error: smsPhone.error, reason: 'invalid_phone' });

    const blockedHere = signupBlockReason(req, event, email);
    if (blockedHere) return res.status(409).json({ error: blockedHere.error, reason: blockedHere.code });

    // Presenting a live hold guarantees the seat that was set aside when this
    // form was opened; without one this still falls back to a capacity check,
    // so a direct API call can't slip past.
    const seat = consumeHoldOrCheckRoom(event, holdToken);
    if (!seat.ok) {
        if (event.waitlistEnabled) {
            return res.json(await joinWaitlist(event, name, email, shouldSendConfirmation('waitlistJoined', null, event), cf.fields));
        }
        return res.status(400).json({
            error: seat.filledUnderHold
                ? 'This event filled up while you were signing up, so the spot that was being held for you is no longer available.'
                : 'This event is sold out',
            reason: seat.filledUnderHold ? 'filled_under_hold' : 'sold_out',
        });
    }

    const nameParts = name.trim().split(/\s+/);
    const firstName = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : nameParts[0];
    const lastName = nameParts.length > 1 ? nameParts[nameParts.length - 1] : null;
    const token = nanoid(12);
    const ticketId = nanoid(8);
    const registrationId = nanoid(10);
    const now = new Date().toISOString();

    stmt.tickets.insert.run(ticketId, eventId, token, registrationId, name.trim(), firstName, lastName, email.trim().toLowerCase(), Object.keys(cf.fields).length ? JSON.stringify(cf.fields) : null, null, null, null, null, now, null);
    const ticket = rowToTicket(stmt.tickets.byToken.get(token));

    const qrDataUrl = await QRCode.toDataURL(`ticket:${token}`);

    if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID && shouldSendConfirmation('public', null, event)) {
        const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
            firstName,
            intro: `Your registration for <strong>${event.name}</strong> is confirmed.`,
            event,
            tickets: [ticket],
        });
        sendEmail({
            to: email.trim().toLowerCase(),
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subjectOverride || `Your ticket for ${event.name}`,
            html,
            attachments,
            registrationId,
        }).then(() => {
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), registrationId);
        }).catch(() => {});
    }

    textTicketToAttendee({ event, registrationId, phone: smsPhone.phone, firstName, ticket });

    log('register', `[public] New registration — name: ${name}  email: ${email}  event: ${event.name}`);
    // Marks this browser so "one registration per device" can recognise it
    // later. Only set on success, so a failed attempt doesn't lock anyone out.
    if (event.oneRegistrationPerDevice) markDeviceRegistered(res, event.id);
    res.json({ success: true, ticket: { token, registrationId }, qr: qrDataUrl });
});

// Toggle public registration on/off for an event
app.put('/api/event/:id/public-registration', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });

    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setPublicRegistration.run(enabled ? 1 : 0, req.params.id);
    log('event-settings', `[edit] Public registration ${enabled ? 'enabled' : 'disabled'} — event: ${event.name}  by: ${req.session.userId}`);
    res.json({ success: true, allowPublicRegistration: enabled });
});

// ── Stripe ────────────────────────────────────────────────────────────────────

// Shared helper: issue a ticket + send confirmation email after a confirmed payment.
// Returns { ticket, dbEvent, firstName, registrationId } or null if event missing.
// Returns { discountCode, discountAmount, finalAmount } on success, or { error }.
// baseAmount is in cents. Does NOT increment usedCount — that only happens
// once a payment is actually confirmed (webhook), so abandoned checkouts
// don't burn a redemption.
function validateDiscountCode(eventId, rawCode, baseAmount) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) return { error: 'No code provided' };
    const row = stmt.discountCodes.byEventAndCode.get(eventId, code);
    if (!row) return { error: 'Invalid discount code' };
    const discountCode = rowToDiscountCode(row);
    if (!discountCode.active) return { error: 'This discount code is no longer active' };
    if (discountCode.expiresAt && new Date(discountCode.expiresAt) < new Date()) {
        return { error: 'This discount code has expired' };
    }
    if (discountCode.maxUses != null && discountCode.usedCount >= discountCode.maxUses) {
        return { error: 'This discount code has reached its usage limit' };
    }
    const discountAmount = discountCode.type === 'percent'
        ? Math.round(baseAmount * discountCode.value / 100)
        : Math.min(baseAmount, discountCode.value);
    return { discountCode, discountAmount, finalAmount: Math.max(0, baseAmount - discountAmount) };
}

// `source` decides which slice of the event's confirmation-email policy
// applies: 'public' for checkout, 'door' for a staff at-door sale,
// 'waitlistPromoted' for a free-event waitlist promotion (issuing the ticket
// directly has no separate "claim" step to notify, so this same policy toggle
// covers both that and the paid-event claim-link email sent from
// promoteWaitlistEntry). Turning waitlistPromoted off still reserves/issues
// the seat — it only silences the notification, so the organiser is choosing
// to tell that person some other way.
async function issueTicketForPayment({ eventId, buyerName, buyerEmail, source = 'public', customFields = null, phone = null }) {
    const dbEvent = rowToEvent(stmt.events.byId.get(eventId));
    if (!dbEvent) return null;

    const nameParts = (buyerName || '').split(/\s+/).filter(Boolean);
    const firstName = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : (nameParts[0] || '');
    const lastName  = nameParts.length > 1 ? nameParts[nameParts.length - 1] : null;
    const token = nanoid(12);
    const ticketId = nanoid(8);
    const registrationId = nanoid(10);
    const now = new Date().toISOString();

    const cfJson = customFields && Object.keys(customFields).length ? JSON.stringify(customFields) : null;
    stmt.tickets.insert.run(ticketId, eventId, token, registrationId, buyerName, firstName, lastName, buyerEmail, cfJson, null, null, null, null, now, null);
    const ticket = rowToTicket(stmt.tickets.byToken.get(token));

    if (buyerEmail && process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID
        && shouldSendConfirmation(source, null, dbEvent)) {
        const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
            firstName,
            intro: `Your registration for <strong>${dbEvent.name}</strong> is confirmed.`,
            event: dbEvent,
            tickets: [ticket],
        });
        sendEmail({
            to: buyerEmail,
            fromName: `Tickets - ${dbEvent.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subjectOverride || `Your ticket for ${dbEvent.name}`,
            html,
            attachments,
            registrationId,
        }).then(() => {
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), registrationId);
        }).catch(() => {});
    }

    textTicketToAttendee({ event: dbEvent, registrationId, phone, firstName, ticket });

    return { ticket, dbEvent, firstName, registrationId };
}

// Create a Checkout Session for a paid ticket
app.post('/api/checkout/:eventId', publicWriteLimiter, async (req, res) => {
    // Paid ticketing is beta: an organiser can set a price without a Stripe
    // account existing behind it, and the first person to notice is whoever
    // tries to buy. Say what's actually wrong and who fixes it.
    if (!stripe) return res.status(503).json({ error: 'Ticket sales are not connected for this event yet. The organiser needs to have a Stripe account connected (support@willstechsupport.com) before tickets can be sold.' });
    const { name, email, discountCode, claimToken } = req.body;
    if (!name || !email) return res.status(400).json({ error: 'Name and email required' });

    const event = rowToEvent(stmt.events.byId.get(req.params.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.ticketPrice) return res.status(400).json({ error: 'This event is free. Please use /api/register.' });

    const cf = collectPublicCustomFields(event, req.body.customFields);
    if (cf.error) return res.status(400).json({ error: cf.error });
    const smsPhone = publicSmsPhone(event, req.body.phone);
    if (smsPhone.error) return res.status(400).json({ error: smsPhone.error, reason: 'invalid_phone' });

    const cleanEmail = email.trim().toLowerCase();
    const cleanName  = name.trim();

    // A promoted waitlist entry gets a claimToken good for a limited window —
    // presenting a still-active one bypasses the capacity gate entirely,
    // since the organizer already chose to seat this specific person.
    let claimEntry = null;
    if (claimToken) {
        const candidate = stmt.waitlist.byEventAndClaimToken.get(event.id, claimToken);
        if (candidate && candidate.status === 'notified' && candidate.claimExpiresAt > new Date().toISOString()) {
            claimEntry = candidate;
        }
    }

    // A claim link always gets a shot at checkout, same as register.html's own
    // client-side gate already assumes ("the backend re-validates the claim
    // regardless of whether registration is generally open") — the organiser
    // already promised this specific person a seat, so closing registration
    // generally shouldn't strand a claim already in flight.
    if (!claimEntry && !event.allowPublicRegistration) {
        return res.status(403).json({ error: 'Registration is not open for this event' });
    }

    // A promoted waitlist entry already has a seat set aside, so it skips the
    // capacity gate. Everyone else must still fit — counting issued tickets,
    // live holds and outstanding waitlist offers.
    const paidHoldToken = (req.body?.holdToken || '').trim();

    // A claim link is a seat the organiser already promised to this person, so
    // it isn't subject to the general signup limits.
    if (!claimEntry) {
        const blockedPaid = signupBlockReason(req, event, cleanEmail);
        if (blockedPaid) return res.status(409).json({ error: blockedPaid.error, reason: blockedPaid.code });
    }

    if (event.capacity && !claimEntry) {
        const usage = eventSeatUsage(event.id);
        const heldByCaller = paidHoldToken ? stmt.seatHolds.byToken.get(paidHoldToken) : null;
        const callerHoldsSeat = heldByCaller && heldByCaller.eventId === event.id
            && heldByCaller.status === 'active' && heldByCaller.expiresAt > new Date().toISOString();
        if (!callerHoldsSeat && usage.taken >= usage.capacity) {
            if (event.waitlistEnabled) {
                return res.json(await joinWaitlist(event, name, email, shouldSendConfirmation('waitlistJoined', null, event), cf.fields));
            }
            return res.status(400).json({ error: 'This event is sold out' });
        }
    }

    let finalAmount = event.ticketPrice;
    let discountCodeId = null;
    let discountAmount = 0;
    if (discountCode) {
        const result = validateDiscountCode(event.id, discountCode, event.ticketPrice);
        if (result.error) return res.status(400).json({ error: result.error });
        discountCodeId = result.discountCode.id;
        discountAmount = result.discountAmount;
        finalAmount = result.finalAmount;
    }

    const dateLabel  = (() => { if (!event.time) return ''; try { return formatEventDateTime(event.time, event, { withWeekday: false, showZone: false }); } catch { return ''; } })();

    // A 100%-off code means nothing to actually charge — Stripe Checkout
    // doesn't support $0 payment-mode sessions, so issue the ticket directly
    // instead of round-tripping through Stripe for no reason.
    if (finalAmount <= 0) {
        const issued = await issueTicketForPayment({ eventId: event.id, buyerName: cleanName, buyerEmail: cleanEmail, customFields: cf.fields, phone: smsPhone.phone });
        if (!issued) return res.status(500).json({ error: 'Failed to issue ticket' });
        if (discountCodeId) stmt.discountCodes.incrementUse.run(discountCodeId);
        stmt.orders.insert.run(nanoid(8), nanoid(16), event.id, issued.registrationId, cleanName, cleanEmail, 0, 'usd', 'fulfilled', new Date().toISOString(), discountCodeId, discountAmount);
        if (claimEntry) { stmt.waitlist.setStatus.run('converted', claimEntry.id); broadcastWaitlistChanged(event.id); }
        const qrDataUrl = await QRCode.toDataURL(`ticket:${issued.ticket.token}`);
        log('stripe', `[checkout] 100% discount — ticket issued directly — name: ${cleanName}  event: ${event.name}  code: ${discountCode}`);
        return res.json({ success: true, ticket: { token: issued.ticket.token, registrationId: issued.registrationId }, qr: qrDataUrl });
    }

    const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: [{
            price_data: {
                currency: 'usd',
                product_data: {
                    name: `${event.name} — Ticket`,
                    description: [eventVenue(event).name, dateLabel].filter(Boolean).join(' · ') || undefined,
                    images: event.imageUrl ? [`${BASE_URL}${event.imageUrl}`] : [],
                },
                unit_amount: finalAmount,
            },
            quantity: 1,
        }],
        mode: 'payment',
        customer_email: cleanEmail,
        metadata: {
            eventId: event.id, buyerName: cleanName, buyerEmail: cleanEmail,
            discountCodeId: discountCodeId || '', waitlistId: claimEntry?.id || '', holdToken: paidHoldToken || '',
            phone: smsPhone.phone || '',
            // Stripe caps a metadata value at 500 characters — well past what
            // the short-answer length cap and option list already keep this
            // under in practice, but a session that somehow doesn't fit loses
            // the answers rather than failing to create at all; the ticket
            // still gets issued once payment completes.
            customFields: (() => { const s = JSON.stringify(cf.fields); return s.length <= 500 ? s : ''; })(),
        },
        success_url: `${BASE_URL}/register.html?session={CHECKOUT_SESSION_ID}&id=${event.id}`,
        cancel_url: `${BASE_URL}/register.html?id=${event.id}`,
    });

    // Keep the seat held while they're away on Stripe's page, and tie the hold
    // to the session so the webhook can turn it into the ticket. Without this
    // the hold would lapse mid-payment and the seat could be sold twice.
    if (event.capacity && paidHoldToken) {
        const hold = stmt.seatHolds.byToken.get(paidHoldToken);
        if (hold && hold.eventId === event.id && hold.status === 'active') {
            stmt.seatHolds.bindSession.run(session.id, new Date(Date.now() + SEAT_HOLD_CHECKOUT_MS).toISOString(), paidHoldToken);
        }
    }

    stmt.orders.insert.run(nanoid(8), session.id, event.id, null, cleanName, cleanEmail, finalAmount, 'usd', 'pending', new Date().toISOString(), discountCodeId, discountAmount);
    log('stripe', `[checkout] Session created — name: ${cleanName}  event: ${event.name}  amount: ${finalAmount}${discountCodeId ? ` (discount: ${discountAmount})` : ''}`);
    res.json({ url: session.url });
});

// Get order/ticket status for the post-payment success page
app.get('/api/stripe/session/:sessionId', async (req, res) => {
    const order = stmt.orders.bySessionId.get(req.params.sessionId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const ticket = order.registrationId
        ? stmt.tickets.byRegistrationId.all(order.registrationId).map(rowToTicket)[0]
        : null;
    let qr = null;
    if (ticket) {
        try { qr = await QRCode.toDataURL(`ticket:${ticket.token}`); } catch {}
    }
    // The paid path completes in the webhook, which has no browser to set a
    // cookie on — this poll from the success page is the first chance to mark
    // the device, and only once the order is actually fulfilled.
    if (order.status === 'fulfilled' && order.eventId) {
        const paidEvent = rowToEvent(stmt.events.byId.get(order.eventId));
        if (paidEvent?.oneRegistrationPerDevice) markDeviceRegistered(res, paidEvent.id);
    }
    res.json({
        status: order.status,
        name: order.buyerName,
        ticket: ticket ? { token: ticket.token } : null,
        qr,
    });
});

// Stripe webhook — issues ticket after confirmed payment
app.post('/api/stripe/webhook', async (req, res) => {
    if (!stripe) return res.status(503).send('Stripe not configured');
    const sig = req.headers['stripe-signature'];
    let stripeEvent;
    try {
        stripeEvent = stripe.webhooks.constructEvent(req.rawBody, sig, stripeWebhookSecret);
    } catch (err) {
        log('stripe', `[webhook] Bad signature: ${err.message}`);
        return res.status(400).send(`Webhook error: ${err.message}`);
    }

    if (stripeEvent.type === 'checkout.session.completed') {
        const session = stripeEvent.data.object;
        const { eventId, buyerName, buyerEmail, discountCodeId, waitlistId } = session.metadata || {};
        setLogEvent(eventId);
        if (!eventId || !buyerName || !buyerEmail) return res.json({ received: true });

        const existing = stmt.orders.bySessionId.get(session.id);
        if (existing?.status === 'fulfilled') return res.json({ received: true });

        // Release the seat this payment was holding, so it isn't counted twice
        // once the ticket exists. The hold is looked up by session rather than
        // by token so it works even if the metadata was trimmed.
        const paidHold = stmt.seatHolds.bySessionId.get(session.id)
            || (session.metadata?.holdToken ? stmt.seatHolds.byToken.get(session.metadata.holdToken) : null);
        if (paidHold && paidHold.status === 'active') stmt.seatHolds.setStatus.run('consumed', paidHold.token);

        // Backstop: this route issued tickets with no capacity check at all, so
        // a paid event could be oversold outright. A payment that arrives with
        // no hold behind it and no room left is logged rather than silently
        // seated — the money is already taken, so refusing here would be worse
        // than seating them, but the organiser needs to know.
        const capEvent = rowToEvent(stmt.events.byId.get(eventId));
        if (capEvent?.capacity && !paidHold && !waitlistId) {
            const usage = eventSeatUsage(eventId);
            if (usage.issued >= usage.capacity) {
                log('stripe', `[webhook] OVER CAPACITY — paid with no seat hold: ${buyerEmail}  event: ${capEvent.name}  issued: ${usage.issued}/${usage.capacity}  session: ${session.id}`);
                logAudit(req, { eventId, action: 'capacity.exceeded', details: { email: buyerEmail, sessionId: session.id, issued: usage.issued, capacity: usage.capacity } });
            }
        }

        let customFields = null;
        if (session.metadata?.customFields) {
            try { customFields = JSON.parse(session.metadata.customFields); } catch { customFields = null; }
        }
        // Re-normalised rather than trusted: it round-tripped through Stripe.
        const phone = sms.normalizeUsPhone(session.metadata?.phone);
        const issued = await issueTicketForPayment({ eventId, buyerName, buyerEmail, customFields, phone });
        if (!issued) return res.json({ received: true });

        stmt.orders.fulfill.run(issued.registrationId, new Date().toISOString(), session.payment_intent || null, session.id);
        // Only counts toward the code's usage limit once payment is actually
        // confirmed — an abandoned checkout never gets here.
        if (discountCodeId) stmt.discountCodes.incrementUse.run(discountCodeId);
        // Releases the reserved-seat hold now that the promoted person has
        // actually completed checkout — the ticket itself is what counts
        // toward capacity from here on.
        if (waitlistId) { stmt.waitlist.setStatus.run('converted', waitlistId); broadcastWaitlistChanged(eventId); }
        log('stripe', `[webhook] Ticket issued — name: ${buyerName}  event: ${issued.dbEvent.name}  session: ${session.id}`);
    } else if (stripeEvent.type === 'charge.refunded') {
        // Catches refunds issued directly from the Stripe dashboard, not just
        // ones initiated through our own refund endpoint below — keeps our
        // order status in sync either way.
        const charge = stripeEvent.data.object;
        const order = charge.payment_intent ? stmt.orders.byPaymentIntentId.get(charge.payment_intent) : null;
        if (order && order.status !== 'refunded') {
            stmt.orders.refund.run(new Date().toISOString(), charge.amount_refunded, order.id);
            log('stripe', `[webhook] Refund recorded — order: ${order.id}  amount: ${charge.amount_refunded}`);
        }
    }

    res.json({ received: true });
});

// ── At-Door (in-app) ──────────────────────────────────────────────────────────

// Toggle at-door ticket sales on/off for an event (owner or admin).
// When enabled, the iOS app shows an "At Door" tab — free events get an in-app
// register form; paid events get a QR code linking to the public registration
// page so the customer pays on their own phone via Stripe Checkout.
app.put('/api/event/:id/at-door', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });

    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setAtDoorEnabled.run(enabled ? 1 : 0, req.params.id);
    log('event-settings', `[edit] At-door sales ${enabled ? 'enabled' : 'disabled'} — event: ${event.name}  by: ${req.session.userId}`);
    res.json({ success: true, atDoorEnabled: enabled });
});

// Issue a free ticket at the door for a FREE event — staff fills the form in the iOS app.
app.post('/api/event/:eventId/at-door-register', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.atDoorEnabled) return res.status(403).json({ error: 'At-door sales are not enabled for this event' });
    if (event.ticketPrice) return res.status(400).json({ error: 'This event is paid. Please share the registration QR code instead.' });

    if (event.capacity) {
        // Counts seats people are holding mid-signup, not just issued tickets —
        // otherwise a door sale silently takes a spot already promised to
        // someone part-way through the online form, and the event oversells.
        const usage = eventSeatUsage(event.id);
        if (usage.taken >= usage.capacity) {
            return res.status(400).json({ error: heldSeatMessage(usage) });
        }
    }

    const { name, email } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });
    const issued = await issueTicketForPayment({
        eventId: event.id,
        buyerName: name.trim(),
        buyerEmail: email ? email.trim().toLowerCase() : null,
        source: 'door',
    });
    if (!issued) return res.status(500).json({ error: 'Failed to issue ticket' });
    log('at-door', `[free] Ticket issued — name: ${name}  event: ${event.name}  by: ${req.session.userId}`);
    res.json({ ticket: issued.ticket, name });
});

// ── Discount / Promo Codes ─────────────────────────────────────────────────────

app.get('/api/event/:id/discount-codes', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventAccess(req.session.userId, eventId)) {
        return res.status(403).json({ error: 'You do not have access to this event' });
    }
    res.json(stmt.discountCodes.byEventId.all(eventId).map(rowToDiscountCode));
});

app.post('/api/event/:id/discount-codes', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventCapability(req.session.userId, eventId, 'manage_discounts')) {
        return res.status(403).json({ error: 'Only the event owner can manage discount codes' });
    }
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const code = String(req.body.code || '').trim().toUpperCase();
    const type = req.body.type === 'fixed' ? 'fixed' : 'percent';
    const value = parseInt(req.body.value, 10);
    if (!code) return res.status(400).json({ error: 'Code is required' });
    if (!Number.isFinite(value) || value <= 0) return res.status(400).json({ error: 'Value must be a positive number' });
    if (type === 'percent' && value > 100) return res.status(400).json({ error: 'Percent discount cannot exceed 100' });
    if (stmt.discountCodes.byEventAndCode.get(eventId, code)) {
        return res.status(409).json({ error: 'A code with that name already exists for this event' });
    }
    const maxUses = req.body.maxUses != null && req.body.maxUses !== '' ? parseInt(req.body.maxUses, 10) : null;
    const expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt).toISOString() : null;

    const id = nanoid(10);
    stmt.discountCodes.insert.run(id, eventId, code, type, value, maxUses, expiresAt, 1, new Date().toISOString());
    logAudit(req, { eventId, action: 'discount_code.created', details: { code, type, value } });
    res.json({ success: true, discountCode: rowToDiscountCode(stmt.discountCodes.byId.get(id)) });
});

app.patch('/api/discount-codes/:id', requireAuth, (req, res) => {
    const discountCode = rowToDiscountCode(stmt.discountCodes.byId.get(req.params.id));
    if (!discountCode) return res.status(404).json({ error: 'Discount code not found' });
    if (!userHasEventCapability(req.session.userId, discountCode.eventId, 'manage_discounts')) {
        return res.status(403).json({ error: 'Only the event owner can manage discount codes' });
    }
    const active = req.body.active === true || req.body.active === 'true';
    stmt.discountCodes.setActive.run(active ? 1 : 0, req.params.id);
    logAudit(req, { eventId: discountCode.eventId, action: active ? 'discount_code.activated' : 'discount_code.deactivated', details: { code: discountCode.code } });
    res.json({ success: true });
});

app.delete('/api/discount-codes/:id', requireAuth, (req, res) => {
    const discountCode = rowToDiscountCode(stmt.discountCodes.byId.get(req.params.id));
    if (!discountCode) return res.status(404).json({ error: 'Discount code not found' });
    if (!userHasEventCapability(req.session.userId, discountCode.eventId, 'manage_discounts')) {
        return res.status(403).json({ error: 'Only the event owner can manage discount codes' });
    }
    stmt.discountCodes.deleteById.run(req.params.id);
    logAudit(req, { eventId: discountCode.eventId, action: 'discount_code.deleted', details: { code: discountCode.code } });
    res.json({ success: true });
});

// Public — lets the registration page preview a discount before checkout,
// without exposing the full code list.
app.get('/api/event/:id/discount-codes/preview', (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const result = validateDiscountCode(req.params.id, req.query.code, event.ticketPrice);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ valid: true, discountAmount: result.discountAmount, finalAmount: result.finalAmount });
});

// ── Waitlist ────────────────────────────────────────────────────────────────────

// Shared by /api/register and /api/checkout so both entry points behave
// identically. Emails an immediate confirmation with a link to check live
// status, since there's no attendee login to come back and look this up
// any other way.
// Where someone stands in the queue. Two people who join inside the same
// millisecond share a createdAt, so insertion order (rowid) breaks the tie —
// otherwise both were told they were the same number in line.
function waitlistPosition(eventId, entry) {
    const ahead = stmt.waitlist.countWaitingAheadOf.get(
        eventId, entry.createdAt, entry.createdAt, entry.rowid ?? 0,
    )?.cnt ?? 0;
    return ahead + 1;
}

async function joinWaitlist(event, name, email, sendEmailFlag = true, customFields = null) {
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();
    const existing = stmt.waitlist.byEventAndEmail.get(event.id, cleanEmail);
    if (existing) {
        const position = existing.status === 'waiting'
            ? waitlistPosition(event.id, existing)
            : null;
        return { waitlisted: true, alreadyOnList: true, position, waitlistId: existing.id };
    }
    const id = nanoid(10);
    const now = new Date().toISOString();
    const cfJson = customFields && Object.keys(customFields).length ? JSON.stringify(customFields) : null;
    const inserted = stmt.waitlist.insert.run(id, event.id, cleanName, cleanEmail, cfJson, 'waiting', now);
    const position = waitlistPosition(event.id, { createdAt: now, rowid: inserted.lastInsertRowid });
    log('waitlist', `[join] Added to waitlist — name: ${cleanName}  email: ${cleanEmail}  event: ${event.name}  position: ${position}`);

    if (sendEmailFlag && process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID) {
        const statusUrl = `${BASE_URL}/waitlist-status.html?id=${id}`;
        const nameParts = cleanName.split(/\s+/).filter(Boolean);
        const firstName = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : (nameParts[0] || '');
        const { html, subject } = buildWaitlistEmailHtml({ firstName, event, position, statusUrl });
        sendEmail({
            to: cleanEmail,
            fromName: `Tickets - ${event.name}`,
            subject,
            html,
        }).catch(() => {});
    }

    broadcastWaitlistChanged(event.id);
    broadcastEventCounts(event.id);
    return { waitlisted: true, position, waitlistId: id };
}

// Public — a waitlisted person's own status/position, looked up by their
// waitlist entry id (opaque nanoid, emailed to them — not guessable, no
// separate auth needed since it grants no more than "see your own position").
app.get('/api/waitlist/entry/:id', (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(entry.eventId));
    if (!event) return res.status(404).json({ error: 'Not found' });

    let position = null;
    if (entry.status === 'waiting') {
        position = waitlistPosition(entry.eventId, entry);
    }

    const claimActive = entry.status === 'notified' && entry.claimToken && entry.claimExpiresAt && entry.claimExpiresAt > new Date().toISOString();
    res.json({
        status: entry.status,
        position,
        eventName: event.name,
        eventId: event.id,
        isPaid: event.ticketPrice > 0,
        claimUrl: claimActive ? `${BASE_URL}/register.html?id=${event.id}&claim=${entry.claimToken}` : null,
        claimExpired: entry.status === 'notified' && !claimActive,
        // So waitlist-status.html can carry the same look as the event's own
        // registration page instead of a fixed, unbranded template — the same
        // theme/colour/photo an organiser already picked via REGISTRATION_THEMES.
        theme: themeForEvent(event),
        eventImageUrl: safeEmailImageUrl(event.imageUrl) || null,
        // Leaving is only offered while there's actually something to give up —
        // once converted/expired the entry is inert either way.
        canLeave: entry.status === 'waiting' || (entry.status === 'notified' && claimActive),
    });
});

// Public self-service — lets the waitlisted person themselves give up their
// spot, rather than only the organiser (see DELETE /api/waitlist/:id below).
// Same trust model as the GET route above: the id is an unguessable nanoid
// known only to the person it was emailed to. Leaving an active claim (not
// just a 'waiting' entry) immediately frees it to the auto-chain sweep's
// next-in-line, the same as if the claim had simply expired — there's no
// reason to make someone who knows they don't want it wait out the window.
app.post('/api/waitlist/entry/:id/leave', publicWriteLimiter, async (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Not found' });
    const claimActive = entry.status === 'notified' && entry.claimToken && entry.claimExpiresAt && entry.claimExpiresAt > new Date().toISOString();
    if (entry.status !== 'waiting' && !claimActive) {
        return res.status(409).json({ error: 'This waitlist entry can no longer be left' });
    }
    const event = rowToEvent(stmt.events.byId.get(entry.eventId));
    stmt.waitlist.deleteById.run(entry.id);
    logAudit(req, { eventId: entry.eventId, action: 'waitlist.left', details: { email: entry.email } });
    broadcastWaitlistChanged(entry.eventId);
    broadcastEventCounts(entry.eventId);

    if (claimActive && event && event.waitlistEnabled) {
        const next = stmt.waitlist.nextWaitingByEventId.get(entry.eventId);
        if (next) {
            const nextEntry = rowToWaitlistEntry(next);
            try {
                const result = await promoteWaitlistEntry(nextEntry, event);
                if (result.success) logAudit(req, { eventId: event.id, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: nextEntry.email, source: 'self_release' } });
            } catch (err) {
                log('waitlist', `[ERR] Auto-promote after self-release failed — email: ${entry.email}  err: ${err.message}`);
            }
        }
    }
    res.json({ success: true });
});

// Public SSE companion to the route above — waitlist-status.html holds this
// open instead of polling. It carries no data of its own: on any change it
// just pings 'changed' and the page re-fetches GET /api/waitlist/entry/:id
// (the single source of truth for position/status), so this stream can't
// drift out of sync with what that route would say. Also doubles as the
// connection whose connect/disconnect drives the page's "Live" indicator,
// and receives the 'restarting' broadcast on deploy (see broadcastRestartToAll).
app.get('/api/waitlist/entry/:id/stream', (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry) return res.status(404).send('Not found');

    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`retry: 2000\n`);
    res.write(`: ${' '.repeat(2048)}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

    if (!waitlistStreamClients.has(entry.eventId)) waitlistStreamClients.set(entry.eventId, new Set());
    waitlistStreamClients.get(entry.eventId).add(res);

    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { clearInterval(keepAlive); }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        const clients = waitlistStreamClients.get(entry.eventId);
        if (clients) { clients.delete(res); if (!clients.size) waitlistStreamClients.delete(entry.eventId); }
    });
});

app.put('/api/event/:id/waitlist-enabled', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setWaitlistEnabled.run(enabled ? 1 : 0, req.params.id);
    logAudit(req, { eventId: event.id, action: enabled ? 'waitlist.enabled' : 'waitlist.disabled' });
    res.json({ success: true, waitlistEnabled: enabled });
});

// How long a promoted claim stays open before the auto-chain sweep (below)
// offers the seat to the next person in line.
app.put('/api/event/:id/waitlist-claim-hours', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const hours = Math.max(1, Math.min(240, parseInt(req.body.hours) || 48));
    stmt.events.setWaitlistClaimHours.run(hours, req.params.id);
    logAudit(req, { eventId: event.id, action: 'waitlist.claimHoursChanged', details: { hours } });
    res.json({ success: true, waitlistClaimHours: hours });
});

// How long a scan result stays full-screen before a scanner (web or iOS)
// returns to ready. Overrides every scanner working this event — see
// scanResultDurationMs in db-sqlite.js. `ms: null` clears the override,
// handing control back to each scanner's own local preference.
app.put('/api/event/:id/scan-result-duration', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const raw = req.body.ms;
    const ms = raw === null || raw === undefined || raw === '' ? null : Math.max(300, Math.min(5000, parseInt(raw) || 1200));
    stmt.events.setScanResultDuration.run(ms, req.params.id);
    logAudit(req, { eventId: event.id, action: 'scanner.resultDurationChanged', details: { ms } });
    // Pushed live so every open scanner (web or iOS) picks it up immediately —
    // they used to only see this on their next 30s poll.
    broadcastToEventScanners(event.id, { type: 'settings_update', scanResultDurationMs: ms });
    res.json({ success: true, scanResultDurationMs: ms });
});

// One shared thread for every scanner (web or iOS) working this event plus
// whoever has the monitor open — see roomMessages in db-sqlite.js. Off by
// default; toggled here rather than folded into the generic event update so
// flipping it can push live to every open scanner immediately, the same way
// scan-result-duration above does.
app.put('/api/event/:id/room-chat', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = !!req.body.enabled;
    stmt.events.setRoomChatEnabled.run(enabled ? 1 : 0, event.id);
    logAudit(req, { eventId: event.id, action: 'roomChat.toggled', details: { enabled } });
    broadcastToEventScanners(event.id, { type: 'settings_update', roomChatEnabled: enabled });
    broadcastToMonitors(event.id, { type: 'room_chat_toggled', eventId: event.id, enabled });
    res.json({ success: true, roomChatEnabled: enabled });
});

// Offline backup for scanners — see offlineBackupEnabled in db-sqlite.js.
// Pushed live like room chat, so a scanner already at the door starts (or
// stops) keeping its local copy without being reopened. Turning it off also
// tells every scanner to throw its copy away.
app.put('/api/event/:id/offline-backup', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = 'enabled' in req.body ? !!req.body.enabled : event.offlineBackupEnabled;
    const raw = parseInt(req.body.fallbackMs, 10);
    const fallbackMs = Number.isFinite(raw) ? Math.max(1000, Math.min(15000, raw)) : event.offlineFallbackMs;
    stmt.events.setOfflineBackup.run(enabled ? 1 : 0, fallbackMs, event.id);
    logAudit(req, { eventId: event.id, action: 'scanner.offlineBackupChanged', details: { enabled, fallbackMs } });
    broadcastToEventScanners(event.id, { type: 'settings_update', offlineBackupEnabled: enabled, offlineFallbackMs: fallbackMs });
    res.json({ success: true, offlineBackupEnabled: enabled, offlineFallbackMs: fallbackMs });
});

// "Text me my ticket" — see textTicketToAttendee. The dashboard reads
// /api/sms/status to say so when the server has no Twilio account behind it.
app.get('/api/sms/status', requireAuth, (req, res) => {
    res.json({ configured: sms.smsConfigured() });
});

app.put('/api/event/:id/sms', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setSmsEnabled.run(enabled ? 1 : 0, event.id);
    logAudit(req, { eventId: event.id, action: 'event.smsChanged', details: { enabled } });
    log('event-settings', `[edit] Ticket texts ${enabled ? 'enabled' : 'disabled'} — event: ${event.name}  by: ${req.session.userId}`);
    res.json({ success: true, smsEnabled: enabled, configured: sms.smsConfigured() });
});

// The link a ticket text carries. Short on purpose — it's read on a phone.
app.get('/t/:token', (req, res) => {
    res.redirect(302, `/ticket.html?t=${encodeURIComponent(req.params.token)}`);
});

// What /ticket.html shows: the ticket behind one QR token, plus the others in
// the same registration (one buyer, one email, so the same person). Knowing a
// token is already enough to scan in with it, so returning it here grants
// nothing new; a voided ticket's token is withheld, as on My Tickets.
app.get('/api/ticket/:token', (req, res) => {
    const first = rowToTicket(stmt.tickets.byToken.get(req.params.token));
    if (!first) return res.status(404).json({ error: 'Ticket not found' });
    const event = rowToEvent(stmt.events.byId.get(first.eventId));
    if (!event) return res.status(404).json({ error: 'Ticket not found' });
    const tickets = first.registrationId
        ? stmt.tickets.byRegistrationId.all(first.registrationId).map(rowToTicket)
        : [first];
    let when = null;
    try { if (event.time) when = formatEventDateTime(event.time, event); } catch {}
    res.json({
        event: {
            name: event.name,
            when,
            location: eventLocationLine(event) || null,
            color: eventAccentHexFor(event),
            imageUrl: safeEmailImageUrl(event.imageUrl) || null,
        },
        walletAvailable: !checkPassPrereqs(),
        registrationId: first.registrationId || null,
        tickets: tickets.map(t => ({
            name: t.name,
            checkedIn: !!t.used_at,
            returned: !!t.returnedAt,
            expired: !!t.expiredAt,
            token: t.expiredAt ? null : t.token,
        })),
    });
});


// Which ways of getting a ticket send a confirmation. Body is one boolean per
// source in EMAIL_SOURCES; an omitted source keeps whatever it resolves to now,
// so a client that predates a newly added source can't silently reset it.
app.put('/api/event/:id/email-policy', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });

    const current = eventEmailPolicy(event);
    const policy = {};
    for (const src of EMAIL_SOURCES) {
        const sent = req.body ? req.body[src] : undefined;
        policy[src] = sent === undefined || sent === null ? current[src] : !(sent === false || sent === 'false');
    }
    stmt.events.setEmailPolicy.run(JSON.stringify(policy), req.params.id);
    // Keep the legacy column consistent so anything still reading it — an old
    // cached dashboard, the import screen's default tickbox — agrees with the
    // policy rather than contradicting it.
    stmt.events.setSkipConfirmationEmails.run(policy.import || policy.manual ? 0 : 1, req.params.id);
    logAudit(req, { eventId: event.id, action: 'emailPolicy.updated', details: policy });
    res.json({ success: true, emailPolicy: policy });
});

// Superseded by /email-policy above; kept because an old dashboard still cached
// in someone's browser calls it. Maps onto the two sources it used to govern.
app.put('/api/event/:id/skip-confirmation-emails', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    const policy = { ...eventEmailPolicy(event), import: !enabled, manual: !enabled };
    stmt.events.setEmailPolicy.run(JSON.stringify(policy), req.params.id);
    stmt.events.setSkipConfirmationEmails.run(enabled ? 1 : 0, req.params.id);
    logAudit(req, { eventId: event.id, action: enabled ? 'skipConfirmationEmails.enabled' : 'skipConfirmationEmails.disabled' });
    res.json({ success: true, skipConfirmationEmails: enabled, emailPolicy: policy });
});

// See the shuttleLinkEnabled comment in db-sqlite.js — only for events whose
// tickets are exclusively used for shuttle boarding, never a door.
app.put('/api/event/:id/shuttle-link-enabled', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setShuttleLinkEnabled.run(enabled ? 1 : 0, req.params.id);
    logAudit(req, { eventId: event.id, action: enabled ? 'shuttlelink.enabled' : 'shuttlelink.disabled' });
    res.json({ success: true, shuttleLinkEnabled: enabled });
});

// Apple Wallet passes can surface a lock-screen "Tonight at 8pm" style
// reminder near the event time and when the phone is near the venue
// (see setRelevantDates/setLocations in generatePassBuffer). This lets an
// organizer turn that off so the ticket sits silently in Wallet.
app.put('/api/event/:id/wallet-lock-screen-enabled', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    stmt.events.setWalletLockScreenEnabled.run(enabled ? 1 : 0, req.params.id);
    logAudit(req, { eventId: event.id, action: enabled ? 'wallet_lock_screen.enabled' : 'wallet_lock_screen.disabled' });
    const updated = rowToEvent(stmt.events.byId.get(req.params.id));
    const eventTickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
    pushWalletIfChanged(eventTickets, updated).catch(() => {});
    res.json({ success: true, walletLockScreenEnabled: enabled });
});

app.get('/api/event/:id/waitlist', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventAccess(req.session.userId, eventId)) {
        return res.status(403).json({ error: 'You do not have access to this event' });
    }
    res.json(stmt.waitlist.byEventId.all(eventId).map(rowToWaitlistEntry));
});

app.get('/api/event/:id/waitlist/export-csv', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const entries = stmt.waitlist.byEventId.all(event.id).map(rowToWaitlistEntry);
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvRows = [['Name', 'Email', 'Status', 'Joined'].map(esc).join(',')];
    for (const w of entries) {
        const joined = w.createdAt ? new Date(w.createdAt).toLocaleString('en-US', { timeZone: eventTimeZone(event) }) : '';
        csvRows.push([w.name || '', w.email, w.status, joined].map(esc).join(','));
    }
    const safeName = (event.name || 'event').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'event';
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-waitlist.csv"`);
    res.send(csvRows.join('\r\n'));
});

// Join the waitlist directly (shown by register.html when an event is full).
app.post('/api/event/:id/waitlist', publicWriteLimiter, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.waitlistEnabled) return res.status(403).json({ error: 'This event does not have a waitlist' });
    const { name, email } = req.body;
    if (!name || !email) return res.status(400).json({ error: 'Name and email required' });
    const cf = collectPublicCustomFields(event, req.body.customFields);
    if (cf.error) return res.status(400).json({ error: cf.error });
    res.json(await joinWaitlist(event, name, email, shouldSendConfirmation('waitlistJoined', null, event), cf.fields));
});

// Shared by the manual Promote button, the claim-expiry auto-chain sweep, and
// the no-show waitlist release — one place that decides what "promote this
// person" actually does, so all three stay consistent. For a paid event this
// is a reservation, not a ticket: the claim token is good for the event's
// configured window (waitlistClaimHours, default 48h) and the capacity check
// elsewhere treats an active claim as an occupied seat, so this specific
// person's spot can't be lost to someone else registering in the meantime.
// For a free event there's nothing to hold open for, so it issues the ticket
// immediately.
async function promoteWaitlistEntry(entry, event) {
    if (event.ticketPrice > 0) {
        const claimToken = nanoid(24);
        const claimHours = event.waitlistClaimHours || 48;
        // WAITLIST_CLAIM_MS_OVERRIDE is a test hook only (unset in production,
        // same as WAITLIST_SWEEP_MS above) — the real minimum is 1 hour
        // (enforced in the /waitlist-claim-hours route), too long for a test
        // to actually wait out, so this lets a test exercise the real
        // expiry -> auto-chain-promote path end to end instead of leaving it
        // unverified.
        const claimMs = parseInt(process.env.WAITLIST_CLAIM_MS_OVERRIDE) || (claimHours * 60 * 60 * 1000);
        const claimExpiresAt = new Date(Date.now() + claimMs).toISOString();
        stmt.waitlist.setClaim.run(new Date().toISOString(), claimToken, claimExpiresAt, entry.id);
        if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID && shouldSendConfirmation('waitlistPromoted', null, event)) {
            const claimUrl = `${BASE_URL}/register.html?id=${event.id}&claim=${claimToken}`;
            const windowLabel = claimHours % 24 === 0 ? `${claimHours / 24} day${claimHours === 24 ? '' : 's'}` : `${claimHours} hours`;
            const nameParts = (entry.name || '').trim().split(/\s+/).filter(Boolean);
            const firstName = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : (nameParts[0] || '');
            const { html, subject } = buildWaitlistClaimEmailHtml({ firstName, event, claimUrl, windowLabel });
            sendEmail({
                to: entry.email,
                fromName: `Tickets - ${event.name}`,
                replyTo: REPLY_TO_EMAIL,
                subject,
                html,
            }).catch(() => {});
        }
        broadcastWaitlistChanged(event.id);
        broadcastEventCounts(event.id);
        return { success: true, notified: true };
    }

    // Take the entry off the waitlist *before* issuing, not after.
    // issueTicketForPayment inserts the ticket and then awaits the
    // confirmation email build; while the entry still counted as waiting
    // across that await, a concurrent expiry pass (the cutoff sweep, or a
    // save/return/manual expire landing at the same moment) saw the event
    // sold out again with someone still waiting, expired a second attendee's
    // ticket, and promoted this same entry again. Marking it converted here
    // and the ticket insert both happen before the first await, so nothing
    // can run in between. issueTicketForPayment only returns null before
    // inserting anything (event gone), so undoing the status then is safe; a
    // throw after the insert leaves it converted, which is correct, since
    // they hold the ticket.
    const priorStatus = entry.status || 'waiting';
    stmt.waitlist.setStatus.run('converted', entry.id);
    const issued = await issueTicketForPayment({ eventId: event.id, buyerName: entry.name, buyerEmail: entry.email, source: 'waitlistPromoted', customFields: entry.customFields });
    if (!issued) {
        stmt.waitlist.setStatus.run(priorStatus, entry.id);
        return { success: false, error: 'Failed to issue ticket' };
    }
    broadcastWaitlistChanged(event.id);
    broadcastEventCounts(event.id);
    return { success: true, ticket: issued.ticket };
}

// Promote someone off the waitlist. Doesn't auto-check capacity — the
// organizer is explicitly choosing to seat this person, e.g. after a
// cancellation.
app.post('/api/waitlist/:id/promote', requireAuth, async (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Waitlist entry not found' });
    if (!userHasEventCapability(req.session.userId, entry.eventId, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Only the event owner can manage the waitlist' });
    }
    const event = rowToEvent(stmt.events.byId.get(entry.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const result = await promoteWaitlistEntry(entry, event);
    if (!result.success) return res.status(500).json({ error: result.error });
    logAudit(req, { eventId: event.id, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: entry.email } });
    res.json(result);
});

app.delete('/api/waitlist/:id', requireAuth, (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Waitlist entry not found' });
    if (!userHasEventCapability(req.session.userId, entry.eventId, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Only the event owner can manage the waitlist' });
    }
    stmt.waitlist.deleteById.run(req.params.id);
    logAudit(req, { eventId: entry.eventId, action: 'waitlist.removed', details: { email: entry.email } });
    broadcastWaitlistChanged(entry.eventId);
    broadcastEventCounts(entry.eventId);
    res.json({ success: true });
});

// Bulk remove, for the dashboard's multi-select — otherwise clearing out a
// batch of stale/duplicate entries is one request per row. Silently skips
// any id that doesn't belong to this event rather than failing the whole
// batch, since the selection was built from a list the caller already had
// access to.
app.post('/api/event/:id/waitlist/bulk-remove', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Only the event owner can manage the waitlist' });
    }
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 500) : [];
    let removed = 0;
    for (const id of ids) {
        const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(id));
        if (!entry || entry.eventId !== event.id) continue;
        stmt.waitlist.deleteById.run(id);
        removed++;
        logAudit(req, { eventId: event.id, action: 'waitlist.removed', details: { email: entry.email } });
    }
    if (removed) { broadcastWaitlistChanged(event.id); broadcastEventCounts(event.id); }
    res.json({ success: true, removed });
});

// No-show → waitlist release. Deliberately organizer-triggered only — nothing
// cancels an attendee's ticket on a timer. This just tells the dashboard how
// many not-yet-checked-in tickets and how many waiting people there are, so
// an organizer can decide for themselves whether it's worth releasing any.
app.get('/api/event/:id/no-show-release/preview', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets') || !userHasEventCapability(req.session.userId, event.id, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const notCheckedInCount = stmt.tickets.byEventId.all(event.id).filter(t => !t.used_at).length;
    const waitingCount = stmt.waitlist.countWaitingByEventId.get(event.id)?.cnt ?? 0;
    res.json({
        notCheckedInCount, waitingCount,
        eventStarted: !event.time || event.time <= new Date().toISOString(),
    });
});

// Cancels up to `count` not-checked-in tickets and hands those seats to the
// next people waiting, in the same order and via the same promote logic
// (claim window, emails) as a manual or auto-chain promote. Requires both
// manage_tickets (cancelling someone else's ticket) and manage_waitlist
// (deciding who gets the freed seats) — this is genuinely two permissions at
// once, not one capability wearing two hats.
app.post('/api/event/:id/no-show-release', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets') || !userHasEventCapability(req.session.userId, event.id, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    // A safety floor, not just a UI hint — refuses a click that lands before
    // the event has actually started, e.g. someone browsing the panel early.
    if (event.time && event.time > new Date().toISOString()) {
        return res.status(409).json({ error: "This event hasn't started yet" });
    }
    const requestedCount = Math.max(0, parseInt(req.body.count) || 0);
    if (!requestedCount) return res.status(400).json({ error: 'count is required' });

    // Never trust a count the client computed earlier — someone may have
    // checked in between the preview and this click.
    const notCheckedIn = stmt.tickets.byEventId.all(event.id).map(rowToTicket).filter(t => !t.used_at);
    if (!notCheckedIn.length) return res.status(409).json({ error: 'Nothing to release. Every ticket is checked in.' });

    // Released whole registrations at a time (a family of four sharing one
    // registration goes together), oldest first, until at least `count`
    // tickets are freed — matches how "one person" is counted everywhere
    // else a registration groups multiple tickets.
    const byRegistration = new Map();
    for (const t of notCheckedIn) {
        const rid = t.registrationId || t.id;
        if (!byRegistration.has(rid)) byRegistration.set(rid, []);
        byRegistration.get(rid).push(t);
    }
    const registrations = [...byRegistration.values()].sort((a, b) => String(a[0].created_at || '').localeCompare(String(b[0].created_at || '')));

    const toRelease = [];
    for (const regTickets of registrations) {
        if (toRelease.length >= requestedCount) break;
        toRelease.push(...regTickets);
    }

    const del = db.transaction(() => { for (const t of toRelease) stmt.tickets.deleteById.run(t.id); });
    del();
    voidWalletTickets(toRelease, [event]);
    for (const t of toRelease) clearSheetWatcherEmailBlock(event.id, t.email);
    logAudit(req, { eventId: event.id, action: 'waitlist.noShowReleased', details: { count: toRelease.length } });
    broadcastEventCounts(event.id);

    const promotedEmails = [];
    for (let i = 0; i < toRelease.length; i++) {
        const next = stmt.waitlist.nextWaitingByEventId.get(event.id);
        if (!next) break;
        const nextEntry = rowToWaitlistEntry(next);
        const result = await promoteWaitlistEntry(nextEntry, event);
        if (result.success) {
            promotedEmails.push(nextEntry.email);
            logAudit(req, { eventId: event.id, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: nextEntry.email, source: 'no_show_release' } });
        }
    }

    res.json({ success: true, released: toRelease.length, promoted: promotedEmails.length });
});

// Raises capacity and promotes that many people off the waitlist, oldest
// first — distinct from no-show-release above, which frees existing seats
// rather than adding new ones. Requires manage_event (raising capacity) and
// manage_waitlist (deciding who gets the new seats), same two-capability
// shape as no-show-release for the same reason.
app.post('/api/event/:id/waitlist/release-capacity', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event') || !userHasEventCapability(req.session.userId, event.id, 'manage_waitlist')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    if (!event.capacity) return res.status(400).json({ error: 'This event has no capacity limit set' });
    const requestedCount = Math.max(0, parseInt(req.body.count) || 0);
    if (!requestedCount) return res.status(400).json({ error: 'count is required' });

    const waitingCount = stmt.waitlist.countWaitingByEventId.get(event.id)?.cnt ?? 0;
    if (!waitingCount) return res.status(409).json({ error: 'Nobody is on the waitlist' });
    // Capped at how many are actually waiting — capacity shouldn't inflate
    // past what there's anyone left to fill it with.
    const actualCount = Math.min(requestedCount, waitingCount);

    const newCapacity = event.capacity + actualCount;
    stmt.events.setCapacity.run(newCapacity, event.id);
    const updatedEvent = rowToEvent(stmt.events.byId.get(event.id));
    logAudit(req, { eventId: event.id, action: 'waitlist.capacityReleased', details: { count: actualCount, from: event.capacity, to: newCapacity } });

    const promotedEmails = [];
    for (let i = 0; i < actualCount; i++) {
        const next = stmt.waitlist.nextWaitingByEventId.get(event.id);
        if (!next) break;
        const nextEntry = rowToWaitlistEntry(next);
        const result = await promoteWaitlistEntry(nextEntry, updatedEvent);
        if (result.success) {
            promotedEmails.push(nextEntry.email);
            logAudit(req, { eventId: event.id, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: nextEntry.email, source: 'capacity_release' } });
        }
    }

    res.json({ success: true, released: actualCount, newCapacity, promoted: promotedEmails.length });
});

// ── Payments (Beta) — orders & refunds ─────────────────────────────────────────

app.get('/api/event/:id/orders', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userHasEventCapability(req.session.userId, eventId, 'manage_payments')) {
        return res.status(403).json({ error: 'You do not have permission to view orders for this event' });
    }
    res.json(stmt.orders.byEventId.all(eventId));
});

app.post('/api/orders/:id/refund', requireAuth, async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Stripe is not yet connected. Please email support@willstechsupport.com to connect your Stripe account.' });
    const order = stmt.orders.byId.get(req.params.id);
    setLogEvent(order?.eventId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!userHasEventCapability(req.session.userId, order.eventId, 'manage_payments')) {
        return res.status(403).json({ error: 'Only the event owner can issue refunds' });
    }
    if (order.status === 'refunded') return res.status(400).json({ error: 'Already refunded' });
    if (order.status !== 'fulfilled') return res.status(400).json({ error: 'Only fulfilled orders can be refunded' });
    if (!order.paymentIntentId) return res.status(400).json({ error: 'No payment on file for this order (was it a 100%-discount ticket?)' });

    try {
        const refund = await stripe.refunds.create({ payment_intent: order.paymentIntentId });
        stmt.orders.refund.run(new Date().toISOString(), refund.amount, order.id);
        const event = rowToEvent(stmt.events.byId.get(order.eventId));
        logAudit(req, { eventId: order.eventId, action: 'order.refunded', details: { buyerEmail: order.buyerEmail, amount: refund.amount } });
        log('stripe', `[refund] Issued — order: ${order.id}  event: ${event?.name}  amount: ${refund.amount}  by: ${req.session.userId}`);
        res.json({ success: true, refundAmount: refund.amount });
    } catch (err) {
        log('stripe', `[refund] FAILED — order: ${order.id}  error: ${err.message}`);
        res.status(500).json({ error: err.message || 'Refund failed' });
    }
});

// Every sheet-integration call below (except create-event, which mints the key)
// must present the apiKey that was returned when the room's event was created.
function requireSheetApiKey(eventId, apiKey) {
    if (!apiKey || !eventId) return false;
    // Look the link up *by the key presented*, then check that key really
    // belongs to this event. The old order — find the first link naming this
    // event, then compare keys — meant any second link pointing at the same
    // event could be treated as authoritative.
    const link = stmt.sheetLinks.byApiKey.get(apiKey);
    return !!(link && link.eventId === eventId);
}

// API: Bulk Register Tickets (for Google Sheets integration)
app.post('/api/register-bulk', async (req, res) => {
    const { firstName, lastName, email, eventId, ticketCount, apiKey } = req.body;
    const isResend = req.body.resend === true;
    // Opt-in escape hatch for the duplicate-email guard below: a caller
    // that means for the same address to get more than one ticket (e.g.
    // the sheet watcher with "dedupe by email" turned off — one row per
    // submission is the whole point there, not a bug to refuse) sets this
    // explicitly. Default stays refuse, same as before this existed.
    const force = req.body.force === true;

    if (!requireSheetApiKey(eventId, apiKey)) {
        return res.status(401).json({ error: 'Invalid or missing apiKey for this room' });
    }

    if (!firstName || !lastName || !email || !eventId || !ticketCount) {
        return res.status(400).json({ error: 'firstName, lastName, email, eventId, and ticketCount are required' });
    }

    log('bulk-register', `[list] ${isResend ? 'Resend' : 'New'} registration — email: ${email}  name: ${firstName} ${lastName}  tickets: ${ticketCount}  eventId: ${eventId}  ip: ${getIP(req)}`);

    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const count = parseInt(ticketCount, 10);
    if (isNaN(count) || count < 1 || count > 500) {
        return res.status(400).json({ error: 'ticketCount must be a number between 1 and 500' });
    }

    // Checked before capacity, deliberately: an email that already holds a
    // ticket for this event must be recognized as already-registered even
    // when the event happens to be full at the moment their row is processed
    // (a manual add or an earlier row already took the last seat) — not sent
    // to the waitlist a second time behind their own real ticket. force:true
    // (oneTicketPerEmail off) still bypasses this, same as it always has
    // further down for the same email, so a caller that really does want a
    // repeat ticket for that address isn't blocked by this earlier check.
    if (!isResend && !force && emailAlreadyRegistered(eventId, email)) {
        return res.json({ success: true, alreadyRegistered: true, tokens: [], tickets: [] });
    }

    // Capacity check — only enforced for new registrations, not resends.
    // Sheet rows are processed one at a time (Apps Script/the sheet-watch
    // poller are both synchronous per row), so re-querying `registered` on
    // every call naturally waitlists overflow rows in sheet order.
    if (!isResend && event.capacity) {
        const usage = eventSeatUsage(event.id);
        const registered = usage.taken;
        if (registered + count > event.capacity) {
            if (event.waitlistEnabled) {
                // 'waitlistJoined', not 'import' — this person didn't get a
                // ticket, they joined the waitlist, and that has its own
                // policy toggle for exactly this reason. Checking 'import'
                // here meant an organiser with import confirmations on but
                // waitlistJoined off still got every overflow row emailed
                // "you're on the waitlist" against their explicit setting.
                const result = await joinWaitlist(event, `${firstName} ${lastName}`, email, shouldSendConfirmation('waitlistJoined', req.body.sendEmail, event));
                return res.json(result);
            }
            return res.status(409).json({ error: heldSeatMessage(usage, count) });
        }
    }

    const fullName = `${firstName} ${lastName}`;
    // customFields: any extra data from the sheet e.g. { "T-Shirt Size": "M", "Meal": "Veg" }
    const customFields = (req.body.customFields && typeof req.body.customFields === 'object')
        ? req.body.customFields : {};

    // When resending, use the tokens the sheet already has to pin to the exact registrationId.
    // Falling back to email+eventId would match ALL rows for that email (e.g. 2 different rows).
    let existingTickets = [];
    if (isResend && Array.isArray(req.body.existingTokens) && req.body.existingTokens.length > 0) {
        const tokenSet = new Set(req.body.existingTokens);
        const placeholders = [...tokenSet].map(() => '?').join(',');
        const matched = rowToTicket(db.prepare(`SELECT * FROM tickets WHERE token IN (${placeholders}) LIMIT 1`).get(...tokenSet));
        if (matched) {
            existingTickets = stmt.tickets.byRegistrationId.all(matched.registrationId).map(rowToTicket);
        }
    } else if (!isResend) {
        // New row — no lookup needed, always create fresh
    }

    let ticketsToSend;
    let countChanged = null;
    let changes = [];
    try {
        if (isResend && existingTickets.length > 0) {
            const existingCount = existingTickets.length;
            const registrationId = existingTickets[0].registrationId;

            // Compute what changed for the email
            const oldTicket = existingTickets[0];
            const oldName = oldTicket.name || '';
            const oldCustomFields = oldTicket.customFields || {};
            if (oldName !== fullName) changes.push(`Name: <strong>${oldName}</strong> → <strong>${fullName}</strong>`);
            if (existingCount !== count) changes.push(`Ticket count: <strong>${existingCount}</strong> → <strong>${count}</strong>`);
            const allFieldKeys = new Set([...Object.keys(oldCustomFields), ...Object.keys(customFields)]);
            allFieldKeys.forEach(k => {
                const oldVal = oldCustomFields[k] ?? null;
                const newVal = customFields[k] ?? null;
                if (oldVal !== newVal) {
                    changes.push(`${k}: <strong>${oldVal ?? '(none)'}</strong> → <strong>${newVal ?? '(removed)'}</strong>`);
                }
            });

            const cfJson = JSON.stringify(customFields);
            if (count > existingCount) {
                // Add more tickets with same registrationId
                const newTickets = Array.from({ length: count - existingCount }, () => ({
                    id: nanoid(8), token: nanoid(12), registrationId, eventId,
                    name: fullName, firstName, lastName, email, customFields,
                    created_at: new Date().toISOString(), used_at: null
                }));
                const bulkUpdate = db.transaction(() => {
                    for (const t of existingTickets) {
                        stmt.tickets.updateInfo.run(fullName, firstName, lastName, email, cfJson, t.id);
                        t.name = fullName; t.firstName = firstName; t.lastName = lastName; t.customFields = customFields;
                    }
                    for (const t of newTickets) {
                        stmt.tickets.insert.run(t.id, t.eventId, t.token, t.registrationId, t.name, t.firstName, t.lastName, t.email, cfJson, null, null, null, null, t.created_at, null);
                    }
                });
                bulkUpdate();
                ticketsToSend = [...existingTickets, ...newTickets];
                countChanged = { from: existingCount, to: count };
            } else if (count < existingCount) {
                // Remove extra tickets — prefer unused ones first
                const unused = existingTickets.filter(t => !t.used_at);
                const used = existingTickets.filter(t => t.used_at);
                const toRemove = [...unused, ...used].slice(0, existingCount - count).map(t => t.id);
                const toKeep = existingTickets.filter(t => !toRemove.includes(t.id));
                const bulkUpdate = db.transaction(() => {
                    for (const id of toRemove) stmt.tickets.deleteById.run(id);
                    for (const t of toKeep) {
                        stmt.tickets.updateInfo.run(fullName, firstName, lastName, email, cfJson, t.id);
                        t.name = fullName; t.firstName = firstName; t.lastName = lastName; t.customFields = customFields;
                    }
                });
                bulkUpdate();
                ticketsToSend = toKeep;
                countChanged = { from: existingCount, to: count };
            } else {
                // Same count — just update name/customFields
                ticketsToSend = existingTickets;
                const bulkUpdate = db.transaction(() => {
                    for (const t of ticketsToSend) {
                        stmt.tickets.updateInfo.run(fullName, firstName, lastName, email, cfJson, t.id);
                        t.name = fullName; t.firstName = firstName; t.lastName = lastName; t.email = email; t.customFields = customFields;
                    }
                });
                bulkUpdate();
            }
        } else {
            // New row, or a resend request that named tokens which matched no
            // existing ticket — treated as a new row rather than failing outright,
            // since a resend for a ticket that no longer exists still ought to
            // register the person. The plain !isResend case for a duplicate email
            // was already refused above, before capacity was even checked; this
            // catches the resend-with-nothing-found case, which reaches here with
            // isResend still true and so skips that earlier check.
            if (!force && emailAlreadyRegistered(eventId, email)) {
                return res.json({ success: true, alreadyRegistered: true, tokens: [], tickets: [] });
            }
            const registrationId = nanoid(10);
            ticketsToSend = Array.from({ length: count }, () => ({
                id: nanoid(8), token: nanoid(12), registrationId, eventId,
                name: fullName, firstName, lastName, email, customFields,
                created_at: new Date().toISOString(), used_at: null
            }));
            const cfJson = JSON.stringify(customFields);
            const insertAll = db.transaction(() => {
                for (const t of ticketsToSend) {
                    stmt.tickets.insert.run(t.id, t.eventId, t.token, t.registrationId, t.name, t.firstName, t.lastName, t.email, cfJson, null, null, null, null, t.created_at, null);
                }
            });
            insertAll();
        }

        if (!isResend) {
            const actualCount = ticketsToSend.length;
            const subs = stmt.pushSubscriptions.byEventEnabled.all(event.id);
            const userIds = [...new Set(subs.map(s => s.userId))];
            userIds.forEach(uid => {
                pushAppNotificationToUser(uid, {
                    title: 'New registration',
                    body: `${event.name} — ${fullName} • ${actualCount} ticket${actualCount === 1 ? '' : 's'}`
                }).catch(() => { });
            });
        }

        // Build one email with all QR codes
        if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID) {
            const actualCount = ticketsToSend.length;
            const ticketLabel = actualCount === 1 ? 'Ticket' : `${actualCount} Tickets`;
            const isUpdate = isResend && changes.length > 0;

            const changesHtml = isUpdate && changes.length > 0 ? `
<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:10px;padding:14px 18px;margin:0 0 24px;">
  <p style="font-weight:700;color:#92400e;font-size:14px;margin:0 0 8px;">What changed:</p>
  <ul style="margin:0;padding-left:20px;color:#78350f;font-size:14px;">
    ${changes.map(c => `<li style="margin:4px 0;">${c}</li>`).join('')}
  </ul>
</div>` : '';
            const customFieldsHtml = Object.keys(customFields).length > 0 ? `
<div style="border:1px solid #f0f0f0;border-radius:10px;overflow:hidden;margin:0 0 24px;font-size:14px;">
  ${Object.entries(customFields).map(([k, v]) => `
  <div style="display:flex;padding:10px 14px;border-bottom:1px solid #f8f8f8;">
    <span style="color:#999;font-weight:600;min-width:38%;flex-shrink:0;">${k}</span>
    <span style="color:#333;">${v}</span>
  </div>`).join('')}
</div>` : '';
            const shouldSendEmail = shouldSendConfirmation('import', req.body.sendEmail, event) && process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID;
            if (shouldSendEmail) {
                const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
                    firstName,
                    intro: isUpdate
                        ? `Your registration for <strong>${event.name}</strong> has been updated.`
                        : `Your registration for <strong>${event.name}</strong> is confirmed.`,
                    event,
                    tickets: ticketsToSend,
                    changesHtml,
                    customFieldsHtml,
                });
                await sendEmail({
                    to: email,
                    fromName: `Tickets - ${event.name}`,
                    replyTo: REPLY_TO_EMAIL,
                    subject: subjectOverride || (isUpdate ? `Your registration for ${event.name} has been updated` : `Your ${ticketLabel} for ${event.name}`),
                    html,
                    attachments,
                    registrationId: ticketsToSend[0].registrationId
                });
                stmt.tickets.setConfirmationSent.run(new Date().toISOString(), ticketsToSend[0].registrationId);
                log('bulk-register', `[email] Email ${isUpdate ? 'updated' : 'sent'} → ${email}  name: ${fullName}  tickets: ${actualCount}  event: ${event.name}  regId: ${ticketsToSend[0].registrationId}`);
            }
        }

        const response = {
            success: true,
            tokens: ticketsToSend.map(t => t.token),
            tickets: ticketsToSend
        };
        if (countChanged) response.countChanged = countChanged;
        res.json(response);
    } catch (error) {
        console.error('Bulk registration error:', error);
        res.status(500).json({ error: 'Failed to process registration' });
    }
});

// Shared helper — server fetches image directly from Google Drive thumbnail URL.
// This avoids sending large payloads through the reverse proxy entirely.
async function fetchAndSaveImage(driveFileId) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(String(driveFileId || ''))) {
        throw new Error('Invalid Drive file id');
    }
    const url = `https://drive.google.com/thumbnail?id=${encodeURIComponent(driveFileId)}&sz=w1200`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Drive fetch failed: ${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const filename = `${Date.now()}-${nanoid(8)}.png`;
    const filepath = path.join(uploadsDir, filename);
    // Always convert to PNG via sharp (input is JPEG from Google's thumbnail)
    await sharp(buffer).png().toFile(filepath);
    return `/uploads/${filename}`;
}

// API: Update Event from Google Sheet
app.post('/api/sheet/update-event', async (req, res) => {
    const { eventId, name, time, endTime, color, locationName, address, lat, lng, driveFileId, apiKey } = req.body;

    if (!eventId) return res.status(400).json({ error: 'eventId is required' });
    if (!requireSheetApiKey(eventId, apiKey)) {
        return res.status(401).json({ error: 'Invalid or missing apiKey for this room' });
    }

    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    try {
        if (name) event.name = name;
        if (time) event.time = time;
        if (endTime !== undefined) event.endTime = endTime || null;
        if (color) event.color = color;
        if (!event.location) event.location = {};
        if (locationName) event.location.name = locationName;
        if (address) event.location.address = address;
        if (lat != null && !isNaN(parseFloat(lat))) event.location.lat = parseFloat(lat);
        if (lng != null && !isNaN(parseFloat(lng))) event.location.lng = parseFloat(lng);

        if (driveFileId) {
            try { event.imageUrl = await fetchAndSaveImage(driveFileId); }
            catch (imgErr) { console.warn('Image update failed:', imgErr.message); }
        }

        stmt.events.setSheetFields.run(event.name, event.time, event.endTime, event.color, JSON.stringify(event.location), event.id);
        if (driveFileId) stmt.events.setImageUrl.run(event.imageUrl, event.id);

        const eventTickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
        pushWalletIfChanged(eventTickets, event).catch(() => {});

        res.json({ success: true, event });
    } catch (error) {
        console.error('Update event error:', error);
        res.status(500).json({ error: 'Failed to update event' });
    }
});

// API: Create Event from Google Sheet.
// Mints the room's identity: creates (or reuses) the sheetLinks row for this
// spreadsheetId and returns its apiKey — every other sheet-integration call
// below must present that key. This is what makes "one sheet per room" safe
// for many independent organizers sharing one server.
app.post('/api/sheet/create-event', publicWriteLimiter, async (req, res) => {
    const { name, time, endTime, color, locationName, address, lat, lng, driveFileId, spreadsheetId, sheetName } = req.body;

    if (!name || !time) {
        return res.status(400).json({ error: 'name and time are required' });
    }
    if (!spreadsheetId) {
        return res.status(400).json({ error: 'spreadsheetId is required' });
    }

    // Fallback owner until the organizer claims the sheet to their own account
    // (see /api/sheet/claim) — events created this way still show up somewhere
    // in the meantime rather than being orphaned.
    const ownerEmail = process.env.SHEET_USER_EMAIL;
    const owner = ownerEmail ? rowToUser(stmt.users.byEmail.get(ownerEmail)) : null;
    const userId = owner ? owner.id : 'sheet';

    let imageUrl = null;
    if (driveFileId) {
        try { imageUrl = await fetchAndSaveImage(driveFileId); }
        catch (imgErr) { console.warn('Image save failed, continuing without image:', imgErr.message); }
    }

    const newEvent = {
        id: nanoid(10),
        userId,
        name,
        time,
        endTime: endTime || null,
        color: color || 'rgb(99, 102, 241)',
        imageUrl,
        scannerPin: Math.floor(100000 + Math.random() * 900000).toString(),
        location: {
            // No placeholder: an event with no venue must stay empty, or it
            // shows up as a venue literally called "Venue" on tickets.
            name: locationName || address || '',
            address: address || '',
            lat: parseFloat(lat) || 0,
            lng: parseFloat(lng) || 0
        }
    };

    stmt.events.insert.run(newEvent.id, newEvent.userId, newEvent.name, newEvent.time, newEvent.endTime, newEvent.color, newEvent.imageUrl, newEvent.scannerPin, JSON.stringify(newEvent.location), 0, null, null, 0, null, 24, null, null, new Date().toISOString());

    let link = stmt.sheetLinks.bySpreadsheetId.get(spreadsheetId);
    if (link) {
        stmt.sheetLinks.update.run(newEvent.id, sheetName || link.sheetName, link.id);
        if (!link.apiKey) stmt.sheetLinks.setApiKey.run(nanoid(24), link.id);
        link = stmt.sheetLinks.byId.get(link.id);
    } else {
        link = {
            id: nanoid(10),
            token: nanoid(20),
            spreadsheetId,
            sheetName: sheetName || name,
            eventId: newEvent.id,
            createdAt: new Date().toISOString(),
            apiKey: nanoid(24),
        };
        stmt.sheetLinks.insert.run(link.id, link.token, link.spreadsheetId, link.sheetName, link.eventId, link.createdAt, link.apiKey);
    }

    res.json({ success: true, eventId: newEvent.id, event: newEvent, apiKey: link.apiKey });
});

// API: Batch ticket scan status (for Google Sheet)
// Cache: keyed by sorted token list, expires after 60 seconds
const ticketStatusCache = new Map(); // key -> { result, expiresAt }
const TICKET_STATUS_TTL = 60_000;

app.post('/api/ticket-status', (req, res) => {
    const { tokens, spreadsheetId, apiKey } = req.body;
    if (!tokens || !Array.isArray(tokens)) {
        return res.status(400).json({ error: 'tokens array required' });
    }
    const link = spreadsheetId ? stmt.sheetLinks.bySpreadsheetId.get(spreadsheetId) : null;
    if (!link || !link.apiKey || link.apiKey !== apiKey) {
        return res.status(401).json({ error: 'Invalid or missing apiKey for this room' });
    }

    const trimmed = tokens.map(t => t.trim()).filter(Boolean);
    const cacheKey = trimmed.slice().sort().join(',');
    const cached = ticketStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return res.json(cached.result);
    }

    const fetched = getTicketsByTokens(trimmed);
    const byToken = new Map(fetched.map(t => [t.token, t]));
    const result = trimmed.map(token => {
        const ticket = byToken.get(token);
        if (!ticket) return { token, status: 'not found' };
        return { token, status: ticket.used_at ? 'scanned' : 'not scanned', used_at: ticket.used_at || null };
    });

    ticketStatusCache.set(cacheKey, { result, expiresAt: Date.now() + TICKET_STATUS_TTL });
    res.json(result);
});

// Decorates an event with what the current user may actually do to it, so the
// dashboard, iOS app and checkin.html can hide controls they'd only get a 403
// from. `fullAccess` is kept for older clients that read just that flag.
function withUserCapabilities(userId) {
    return (e) => {
        const capabilities = userEventCapabilities(userId, e.id);
        return {
            ...e,
            capabilities,
            fullAccess: CAPABILITY_KEYS.every(k => capabilities.includes(k)),
            isOwner: e.userId === userId,
        };
    };
}

// The rooms that belong to *you*: owned, shared with you, or reached via a
// scan link. Deliberately the same for the admin as for anyone else — being
// admin grants authority over every event, but other people's events are not
// the admin's own rooms and shouldn't clutter their list. The admin reaches
// everything else through /api/admin/all-rooms instead.
app.get('/api/events', requireAuthOrScanLink, (req, res) => {
    // A scan-link session has exactly one event, with the link's capabilities.
    if (!req.session.userId) {
        const scoped = sessionScanLink(req);
        const event = scoped && rowToEvent(stmt.events.byId.get(scoped.eventId));
        if (!event) return res.json([]);
        return res.json([{
            ...event,
            capabilities: scanLinkCapabilities(event),
            fullAccess: false,
            isOwner: false,
        }]);
    }

    const withAccess = withUserCapabilities(req.session.userId);
    const owned = stmt.events.byUserId.all(req.session.userId).map(rowToEvent);
    const seen = new Set(owned.map(e => e.id));
    const shared = [...personalEventIdsForUser(req.session.userId)]
        .filter(id => !seen.has(id))
        .map(id => rowToEvent(stmt.events.byId.get(id)))
        .filter(Boolean);
    // groupName lets the scanners and the dashboard file events under their group.
    const groupNames = new Map();
    const nameOf = id => {
        if (!groupNames.has(id)) groupNames.set(id, stmt.eventGroups.byId.get(id)?.name || null);
        return groupNames.get(id);
    };
    res.json([...owned, ...shared].map(withAccess).map(e => (e.groupId ? { ...e, groupName: nameOf(e.groupId) } : e)));
});

// Admin-only overview: every room on the instance, grouped by who owns it,
// with the collaborators on each. This is where "see all users and their
// rooms" lives — separate from the admin's own room list above.
app.get('/api/admin/all-rooms', requireAdmin, (req, res) => {
    const mine = personalEventIdsForUser(req.session.userId);
    const rooms = stmt.events.all.all().map(rowToEvent).map(event => {
        const owner = rowToUser(stmt.users.byId.get(event.userId));
        const link = stmt.sheetLinks.byEventId.get(event.id);
        const accessRows = link ? stmt.sheetAccess.byLinkId.all(link.id) : [];
        // The admin's own grant (silent or not) is reported separately so the
        // overview can offer "leave" / "show in sharing" instead of listing it
        // as one more collaborator.
        const myRow = accessRows.find(a => a.userId === req.session.userId);
        const collaborators = link
            ? accessRows
                .filter(a => a.userId !== event.userId && a.userId !== req.session.userId)
                .map(a => {
                    const u = rowToUser(stmt.users.byId.get(a.userId));
                    const capabilities = capabilitiesForAccessRow(a);
                    return { id: a.id, userId: a.userId, email: u ? u.email : 'Unknown', role: roleForCapabilities(capabilities), capabilities, claimedAt: a.claimedAt };
                })
            : [];
        return {
            event,
            owner: { userId: event.userId, email: owner ? owner.email : 'Unknown' },
            collaborators,
            myAccess: myRow ? { id: myRow.id, hidden: !!myRow.hidden } : null,
            ticketCount: stmt.tickets.countByEventId.get(event.id)?.cnt ?? 0,
            // Lets the UI mark which of these already show up under "My rooms".
            isMine: mine.has(event.id),
        };
    });

    // Everyone with an account, so the admin can see who exists even if they
    // hold no rooms at all.
    const users = stmt.users.all.all().map(rowToUser).map(u => ({
        id: u.id,
        email: u.email,
        emailVerified: !!u.emailVerified,
        createdAt: u.createdAt,
        ownedRooms: rooms.filter(r => r.owner.userId === u.id).length,
        sharedRooms: rooms.filter(r => r.collaborators.some(c => c.userId === u.id)).length,
    })).sort((a, b) => a.email.localeCompare(b.email));

    res.json({ rooms, users });
});

app.post('/api/events', requireAuth, async (req, res) => {
    const { name, time, endTime, locationName, locationAddress, lat, lng, color, timezone } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Event name is required' });

    const newEvent = {
        id: nanoid(10),
        userId: req.session.userId,
        name: name.trim(),
        time: time || null,
        endTime: endTime || null,
        color: color || 'rgb(99, 102, 241)',
        imageUrl: null,
        scannerPin: Math.floor(100000 + Math.random() * 900000).toString(),
        location: {
            name:    locationName    ? locationName.trim()    : '',
            address: locationAddress ? locationAddress.trim() : '',
            lat:     lat != null && !isNaN(parseFloat(lat)) ? parseFloat(lat) : null,
            lng:     lng != null && !isNaN(parseFloat(lng)) ? parseFloat(lng) : null,
        },
    };

    stmt.events.insert.run(newEvent.id, newEvent.userId, newEvent.name, newEvent.time, newEvent.endTime, newEvent.color, newEvent.imageUrl, newEvent.scannerPin, JSON.stringify(newEvent.location), 0, null, null, 0, null, 24, null, null, new Date().toISOString());
    // Captured from the organiser's browser so the event renders in the zone
    // it actually happens in, rather than the server's.
    if (isValidTimeZone(timezone)) stmt.events.setTimezone.run(timezone, newEvent.id);
    logAudit(req, { eventId: newEvent.id, action: 'event.created', details: { name: newEvent.name } });
    // Created straight into a group, optionally with every member given a ticket.
    let group = null;
    if (req.body.groupId) {
        const g = rowToGroup(stmt.eventGroups.byId.get(String(req.body.groupId)));
        if (g && userCanManageGroup(req.session.userId, g)) {
            const r = addEventToGroup(req, g, rowToEvent(stmt.events.byId.get(newEvent.id)), { addMembers: !!req.body.addGroupMembers });
            if (typeof r !== 'string') {
                newEvent.groupId = g.id;
                group = { id: g.id, name: g.name, ...r };
                refreshGroupPasses(stmt.groupMembers.byGroupId.all(g.id));
            }
        }
    }
    res.json({ success: true, eventId: newEvent.id, event: newEvent, group });
});

// Copy an event's setup into a brand-new event — the season, the tour, the
// monthly meetup. What makes this worth a route rather than "create one and
// fill it in again" is how much setup an established event carries that never
// appears on the create form: custom fields, the registration theme, the
// email template and per-source email policy, signup limits, waitlist
// settings, the reminder, the return policy. Retyping all of it is where the
// mistakes come from.
//
// Requires `manage_event` on the source — you have to be able to see every
// setting to be allowed to copy it — and the copy is owned by whoever asked
// for it, not by the original's owner, since it is a new event of theirs.
//
// Nothing that happened *to* the original comes across: no tickets, waitlist,
// orders, discount codes, API keys, scan links, audit log or giveaway
// winners. A duplicate is a copy of the setup, not of the history.
app.post('/api/event/:id/duplicate', requireAuth, (req, res) => {
    const source = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!source) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, source.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to duplicate this event' });
    }

    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const name = (rawName || `${source.name || 'Event'} (Copy)`).slice(0, 200);
    // The date is the one setting a duplicate deliberately does NOT inherit.
    // A copy of a past event is nearly always for a future date, and carrying
    // the original's over would create an event that is already finished —
    // with its reminder and every "before the event starts" deadline already
    // blown. Omitted (or blank) means "no date yet"; a caller who really does
    // want the same date passes it explicitly.
    const time = typeof req.body?.time === 'string' ? (req.body.time.trim() || null) : null;
    const endTime = typeof req.body?.endTime === 'string' ? (req.body.endTime.trim() || null) : null;

    const row = stmt.events.byId.get(source.id);
    const newId = nanoid(10);
    const overrides = {
        id: newId,
        userId: req.session.userId,
        name,
        time,
        endTime,
        createdAt: new Date().toISOString(),
        // A door PIN is a shared secret for one event. Copying it would mean
        // one leaked PIN opens two events, so the copy gets its own.
        scannerPin: Math.floor(100000 + Math.random() * 900000).toString(),
    };
    stmt.events.duplicate.run(...DUPLICABLE_EVENT_COLUMNS.map(col => (
        Object.prototype.hasOwnProperty.call(overrides, col) ? overrides[col] : (row[col] ?? null)
    )));

    // Collaborators, optionally. Off unless asked for: a duplicate is a new
    // event, and silently granting several people access to it is not
    // something to do by default.
    let copiedAccess = 0;
    if (req.body?.includeAccess) {
        const sourceLink = stmt.sheetLinks.byEventId.get(source.id);
        const grants = sourceLink ? stmt.sheetAccess.byLinkId.all(sourceLink.id).filter(g => !g.hidden) : [];
        if (grants.length) {
            const newEvent = rowToEvent(stmt.events.byId.get(newId));
            const newLink = ensureSheetLink(newEvent);
            for (const g of grants) {
                // The copy's owner is whoever asked for it; a grant to them
                // would be redundant with owning it.
                if (g.userId === req.session.userId) continue;
                stmt.sheetAccess.insert.run(nanoid(10), g.userId, newLink.id, new Date().toISOString(), g.permission, g.capabilities, req.session.userId);
                copiedAccess++;
            }
        }
    }

    logAudit(req, { eventId: newId, action: 'event.duplicated', details: { from: source.id, fromName: source.name, name, copiedAccess } });
    log('events', `[duplicate] "${source.name}" -> "${name}"  newId: ${newId}  access copied: ${copiedAccess}  by: ${req.session.userId}`);
    res.json({ success: true, eventId: newId, event: rowToEvent(stmt.events.byId.get(newId)), copiedAccess });
});

app.get('/api/events/counts', requireAuth, (req, res) => {
    // Scoped exactly like /api/events — the admin's counts cover their own
    // rooms, not everyone else's.
    const userEvents = [...personalEventIdsForUser(req.session.userId)]
        .map(id => rowToEvent(stmt.events.byId.get(id)))
        .filter(Boolean);
    const counts = {};
    userEvents.forEach(e => {
        // Same "expired, never-claimed tickets don't count" rule as
        // eventSeatUsage() — this feeds the sidebar's "N/M checked in" badge.
        const activeTickets = stmt.tickets.byEventId.all(e.id).filter(t => t.used_at || !t.expiredAt);
        counts[e.id] = {
            total: activeTickets.length,
            scanned: activeTickets.filter(t => t.used_at).length,
            waiting: e.waitlistEnabled ? (stmt.waitlist.countWaitingByEventId.get(e.id)?.cnt ?? 0) : 0,
        };
    });
    res.json(counts);
});

app.get('/api/event/:id', (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (event.capacity) {
        const usage = eventSeatUsage(event.id);
        // Held seats count as gone: showing them as available is what let ten
        // people start filling in a form for four spots.
        event.ticketsRemaining = usage.remaining;
        event.seatsHeld = usage.held;
        event.soldOut = usage.soldOut;
    }
    // Lets the public registration page style itself without a second request.
    event.themeStyle = themeForEvent(event);
    // So the form can hide "Register Another Person" and warn about a repeat
    // signup before the visitor fills anything in.
    event.deviceAlreadyRegistered = event.oneRegistrationPerDevice && deviceAlreadyRegistered(req, event.id);
    // Whether the form should offer "Text me my ticket" — the organiser's
    // switch alone isn't enough if this server can't send texts.
    event.smsAvailable = event.smsEnabled && sms.smsConfigured();
    // This route is public — the registration page reads it with no session.
    // The scanner PIN is a door credential and has no business travelling to
    // anyone who merely knows an event id; callers with real access get it
    // from /api/events, which is authenticated.
    if (!req.session.userId || !userHasEventAccess(req.session.userId, event.id)) delete event.scannerPin;
    // The giveaway room token grants read access to live entrant names and
    // draw state — unlike displayToken (just ticket counts), that's personal
    // data, so it never travels on the public event object. Organizers fetch
    // it from the dedicated, capability-checked /giveaway/token route.
    delete event.giveawayToken;
    // Only fields the organiser explicitly opted into showing publicly reach
    // this route — an internal-only field (staff notes, an import-mapping
    // column) has no business being visible to, or answerable by, a stranger
    // who merely knows the event id. required/showOnPublicForm beyond this
    // point would just be noise for a form that already filtered on it.
    event.customFields = eventCustomFieldDefs(event)
        .filter(f => f.showOnPublicForm)
        .map(({ label, type, options, required }) => ({ label, type, options, required }));
    res.json(event);
});

// The theme catalog, for the picker in the dashboard.
app.get('/api/registration-themes', (req, res) => {
    res.json(REGISTRATION_THEMES.map(t => ({
        key: t.key, label: t.label, description: t.description,
        useEventColor: !!t.useEventColor, dark: !!t.dark, vars: t.vars,
    })));
});

app.put('/api/event/:id/registration-limits', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    const b = req.body || {};
    const allowMultiple = b.allowMultipleRegistrations !== false;
    const perDevice = b.oneRegistrationPerDevice === true;
    const blockDupes = b.blockDuplicateEmails === true;
    stmt.events.setRegistrationLimits.run(allowMultiple ? 1 : 0, perDevice ? 1 : 0, blockDupes ? 1 : 0, event.id);
    logAudit(req, { eventId: event.id, action: 'event.registration_limits_changed', details: { allowMultiple, perDevice, blockDupes } });
    res.json({ success: true, allowMultipleRegistrations: allowMultiple, oneRegistrationPerDevice: perDevice, blockDuplicateEmails: blockDupes });
});

app.put('/api/event/:id/theme', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    const theme = req.body?.theme;
    if (!REGISTRATION_THEME_KEYS.includes(theme)) {
        return res.status(400).json({ error: 'Unknown theme' });
    }
    stmt.events.setTheme.run(theme, event.id);
    logAudit(req, { eventId: event.id, action: 'event.theme_changed', details: { theme } });
    res.json({ success: true, theme, themeStyle: themeForEvent({ ...event, theme }) });
});

// One event decorated with the caller's capabilities, for opening a room that
// isn't in their own list — the admin reaching into someone else's room from
// the admin overview, mainly.
app.get('/api/event/:id/context', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventAccess(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'You do not have access to this event' });
    }
    const owner = rowToUser(stmt.users.byId.get(event.userId));
    res.json({
        ...withUserCapabilities(req.session.userId)(event),
        owner: { userId: event.userId, email: owner ? owner.email : 'Unknown' },
    });
});

// Calendar invite for an event. Public on purpose: it's linked from ticket
// emails, so it has to open for a recipient who has no session — and it
// exposes nothing the public registration page doesn't already show.
app.get('/api/event/:id/calendar.ics', (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).send('Event not found');
    const ics = buildEventIcs(event);
    if (!ics) return res.status(400).send('This event has no scheduled time yet.');
    const safeName = (event.name || 'event').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'event';
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.ics"`);
    res.send(ics);
});

// Edit event details
app.put('/api/event/:id', requireAuth, upload.single('image'), async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    // Groups are free only: one pass covers every event in them.
    if (event.groupId && req.body.ticketPrice !== undefined && (parseFloat(req.body.ticketPrice) || 0) > 0) {
        return res.status(400).json({ error: 'This event is in a group, and events in a group are free. Remove it from the group to charge for tickets.' });
    }

    const { name, time, endTime, color, locationName, locationAddress, lat, lng, timezone } = req.body;

    let imageUrl = event.imageUrl;
    if (req.file) {
        if (req.file.mimetype === 'image/jpeg') {
            const pngName = req.file.filename.replace(/\.[^.]+$/, '.png');
            const pngPath = path.join(uploadsDir, pngName);
            await sharp(req.file.path).png().toFile(pngPath);
            await fs.promises.unlink(req.file.path);
            imageUrl = `/uploads/${pngName}`;
        } else {
            imageUrl = `/uploads/${req.file.filename}`;
        }
    } else if (req.body.removeImage === 'true') {
        if (event.imageUrl && event.imageUrl.startsWith('/uploads/')) {
            try {
                const oldPath = path.join(uploadsDir, path.basename(event.imageUrl));
                fs.unlinkSync(oldPath);
            } catch (_) {
                // best-effort — missing file shouldn't fail the request
            }
        }
        imageUrl = null;
    }

    const allowReentry = req.body.allowReentry === 'true';
    const capacityRaw = req.body.capacity !== undefined ? req.body.capacity : undefined;
    const newName = name || event.name;
    const newTime = time !== undefined ? (time || null) : event.time;
    const newEndTime = endTime !== undefined ? (endTime || null) : event.endTime;
    const newColor = color || event.color;
    const newCapacity = capacityRaw !== undefined ? (parseInt(capacityRaw) || null) : event.capacity;
    const newLocation = {
        // An empty field that was actually sent means "clear this", the same
        // way time/endTime treat it. Falling back to the stored value made a
        // venue impossible to remove once set — the organiser could only ever
        // replace it, so a venue typed in by mistake stayed on every ticket.
        name: locationName !== undefined ? String(locationName).trim() : (event.location?.name || ''),
        address: locationAddress !== undefined ? String(locationAddress).trim() : (event.location?.address || ''),
        lat: parseFloat(lat) || event.location?.lat || 37.33182,
        lng: parseFloat(lng) || event.location?.lng || -122.03118,
    };

    // Lowering capacity is the one remaining way a spot already promised to
    // someone mid-signup can be taken away — every ticket-issuing path now
    // counts held seats, but the organiser can still shrink the event out from
    // under them. It's their event, so this goes through; it just doesn't go
    // through silently.
    let capacityWarning = null;
    if (newCapacity && newCapacity !== event.capacity) {
        const before = eventSeatUsage(event.id);
        const stranded = Math.max(0, (before.issued + before.held) - newCapacity);
        if (stranded > 0 && before.held > 0) {
            const affected = Math.min(stranded, before.held);
            capacityWarning = `${affected} ${affected === 1 ? 'person is' : 'people are'} part-way through signing up and will lose their spot at this capacity. They'll be told the event filled up.`;
            logAudit(req, { eventId: event.id, action: 'capacity.lowered_over_holds', details: { from: event.capacity, to: newCapacity, affected } });
        }
    }

    stmt.events.update.run(newName, newTime, newEndTime, newColor, imageUrl, allowReentry ? 1 : 0, newCapacity, JSON.stringify(newLocation), req.params.id);
    if (isValidTimeZone(timezone)) stmt.events.setTimezone.run(timezone, req.params.id);
    if (req.body.ticketExpiresAt !== undefined) {
        stmt.events.setTicketExpiresAt.run(req.body.ticketExpiresAt || null, req.params.id);
    }
    if (req.body.ticketExpiryLimit !== undefined || req.body.ticketExpiryOrder !== undefined) {
        const limit = req.body.ticketExpiryLimit !== undefined
            ? (req.body.ticketExpiryLimit === '' || req.body.ticketExpiryLimit === null ? null : Math.max(1, parseInt(req.body.ticketExpiryLimit, 10) || 1))
            : event.ticketExpiryLimit;
        const order = req.body.ticketExpiryOrder !== undefined
            ? (req.body.ticketExpiryOrder === 'newest' ? 'newest' : 'oldest')
            : event.ticketExpiryOrder;
        stmt.events.setTicketExpiryScope.run(limit, order, req.params.id);
    }
    if (req.body.ticketExpiryPromotesWaitlist !== undefined) {
        stmt.events.setTicketExpiryPromotesWaitlist.run(req.body.ticketExpiryPromotesWaitlist === 'false' ? 0 : 1, req.params.id);
    }
    if (req.body.ticketExpiryMode !== undefined) {
        const mode = TICKET_EXPIRY_MODES.includes(req.body.ticketExpiryMode) ? req.body.ticketExpiryMode : 'freeSeatsOnly';
        stmt.events.setTicketExpiryMode.run(mode, req.params.id);
    }

    const priceCents = req.body.ticketPrice !== undefined
        ? Math.round(Math.max(0, parseFloat(req.body.ticketPrice) || 0) * 100)
        : event.ticketPrice;
    stmt.events.setTicketPrice.run(priceCents, req.params.id);

    const updated = rowToEvent(stmt.events.byId.get(req.params.id));
    log('event-edit', `[edit] Updated event — name: ${updated.name}  id: ${updated.id}  by: ${req.session.userId}`);

    const eventTickets = stmt.tickets.byEventId.all(req.params.id).map(rowToTicket);
    pushWalletIfChanged(eventTickets, updated).catch(() => {});

    // A cutoff that's already in the past when it's saved (an organiser
    // closing things out right now, rather than scheduling ahead) shouldn't
    // wait for the next sweep tick to actually take effect.
    if (updated.ticketExpiresAt && updated.ticketExpiresAt <= new Date().toISOString()) {
        const eligible = ticketsEligibleForExpiry(updated);
        for (const ticket of eligible) {
            try { await expireTicket(ticket, updated, req); }
            catch (err) { log('ticket-expiry', `[ERR] Immediate expire failed — ticket: ${ticket.id}  err: ${err.message}`, { eventId: ticket.eventId }); }
        }
    }

    res.json(capacityWarning ? { ...updated, capacityWarning } : updated);
});

// Update event custom field definitions
app.patch('/api/event/:id', requireAuth, async (req, res) => {
    const { customFields } = req.body;
    if (!Array.isArray(customFields)) return res.status(400).json({ error: 'customFields must be an array' });

    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const cleaned = eventCustomFieldDefs({ customFields });
    stmt.events.setCustomFields.run(JSON.stringify(cleaned), req.params.id);

    log('event-settings', `[edit] Updated customFields — event: ${event.name}  fields: [${cleaned.map(f => f.label).join(', ')}]  by: ${req.session.userId}`);
    res.json({ success: true, customFields: cleaned });
});

app.get('/api/event/:id/tickets', requireAuthOrScanLink, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event || !requestEventCapabilities(req, req.params.id).length) {
        return res.status(401).json({ error: 'Unauthorized or not found' });
    }
    const tickets = stmt.tickets.byEventId.all(req.params.id).map(rowToTicket);
    const lastSeen = new Map(stmt.ticketScans.lastPerTicketByEventId.all(req.params.id).map(r => [r.ticketId, r.lastSeenAt]));
    tickets.forEach(t => { t.lastSeenAt = lastSeen.get(t.id) || null; t.expired = isTicketExpired(t); });
    // Giveaway win status, shown as a badge next to the ticket wherever the
    // attendee list is rendered. Keyed by registrationId the same way the
    // giveaway pool dedupes entrants — one registration, one draw entry,
    // even if it bought several tickets.
    const winsByRegistration = new Map();
    for (const w of stmt.giveawayWinners.byEventId.all(req.params.id)) {
        if (!winsByRegistration.has(w.registrationId)) winsByRegistration.set(w.registrationId, []);
        winsByRegistration.get(w.registrationId).push({ id: w.id, prizeLabel: w.prizeLabel || null, wonAt: w.createdAt, emailedAt: w.emailedAt || null });
    }
    tickets.forEach(t => { t.giveawayWins = winsByRegistration.get(t.registrationId || t.id) || []; });
    res.json(tickets);
});

// Giveaway pool feed: one small row per registration, cheap enough to poll
// every few seconds while a form is filling up. /api/event/:id/tickets returns
// the whole ticket record — QR token, custom fields, wallet/email timestamps,
// last-seen scan — which is far too much to re-fetch at that rate once a few
// hundred people have signed up. Same authorization as that route (any
// capability on the event) since this returns a strict subset of it.
// One entrant per registration, not per ticket — a family of four bought one
// entry into the draw, not four. Shared by the authenticated (controller)
// entrants route and the public room-token one below, since they're the same
// data with email included or stripped.
function buildGiveawayEntrants(eventId, { includeEmail = true } = {}) {
    const byRegistration = new Map();
    for (const t of stmt.tickets.byEventId.all(eventId)) {
        const rid = t.registrationId || t.id;
        const existing = byRegistration.get(rid);
        if (!existing) {
            byRegistration.set(rid, {
                registrationId: rid,
                name: t.name || '',
                ...(includeEmail ? { email: t.email || '' } : {}),
                checkedIn: !!t.used_at,
                createdAt: t.created_at || null,
            });
        } else if (t.used_at) {
            existing.checkedIn = true;
        }
    }
    const entrants = [...byRegistration.values()];
    // Oldest first, so a client diffing against what it already has sees new
    // arrivals in the order they actually signed up.
    entrants.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return entrants;
}

app.get('/api/event/:id/giveaway/entrants', requireAuth, (req, res) => {
    if (!stmt.events.byId.get(req.params.id) || !userEventCapabilities(req.session.userId, req.params.id).length) {
        return res.status(401).json({ error: 'Unauthorized or not found' });
    }
    const entrants = buildGiveawayEntrants(req.params.id);
    res.json({ entrants, total: entrants.length });
});

// Public, room-token gated (see the pairing block further down for what the
// token is) — lets giveaway-display.html poll for new entrants directly
// instead of relying solely on the controller to relay them, so the venue
// screen stays current even if every controller tab is closed or
// backgrounded. Names only: no email, since this reaches an unauthenticated
// audience-facing screen.
app.get('/api/giveaway/room/:eventId/entrants', (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.eventId));
    if (!event || !event.giveawayToken || req.query.token !== event.giveawayToken) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const entrants = buildGiveawayEntrants(event.id, { includeEmail: false });
    res.json({ entrants, total: entrants.length });
});

// Lazily creates (or returns) the event's persistent giveaway room link —
// stable forever, unlike the old crypto.randomUUID() session that reset
// every time the controller tab refreshed and orphaned whatever was already
// on the venue screen. Mirrors /api/display/token/:eventId exactly.
app.get('/api/event/:id/giveaway/token', requireAuth, (req, res) => {
    const eventId = req.params.id;
    if (!userEventCapabilities(req.session.userId, eventId).length) return res.status(403).json({ error: 'Not authorized' });
    let event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.giveawayToken) {
        stmt.events.setGiveawayToken.run(crypto.randomBytes(24).toString('hex'), eventId);
        event = rowToEvent(stmt.events.byId.get(eventId));
    }
    res.json({
        token: event.giveawayToken,
        // The controller authenticates by session, not the token — it's
        // only here so the operator's own bookmark also lands on the right
        // event without needing the dashboard's event picker.
        controllerUrl: `${BASE_URL}/giveaway.html?eventId=${eventId}`,
        displayUrl: `${BASE_URL}/giveaway-display.html?eventId=${eventId}&token=${event.giveawayToken}`,
    });
});

// Regenerates the room link, invalidating the old one — for if it leaks.
app.post('/api/giveaway/token/:eventId/rotate', requireAuth, (req, res) => {
    const eventId = req.params.eventId;
    if (!userEventCapabilities(req.session.userId, eventId).length) return res.status(403).json({ error: 'Not authorized' });
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const token = crypto.randomBytes(24).toString('hex');
    stmt.events.setGiveawayToken.run(token, eventId);
    logAudit(req, { eventId, action: 'giveaway.tokenRotated' });
    res.json({
        token,
        controllerUrl: `${BASE_URL}/giveaway.html?eventId=${eventId}`,
        displayUrl: `${BASE_URL}/giveaway-display.html?eventId=${eventId}&token=${token}`,
    });
});

// Giveaway mode: email a spinner-drawn winner using their existing ticket(s)
// for this event — reuses the standard ticket-confirmation email/QR flow
// with a winner-specific intro, rather than a separate notification system.
app.post('/api/event/:id/giveaway/notify-winner', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const { registrationId, prizeLabel, customMessage, winnerId } = req.body;
    if (!registrationId) return res.status(400).json({ error: 'registrationId is required' });

    const tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    if (!tickets.length || tickets[0].eventId !== event.id) {
        return res.status(404).json({ error: 'Registration not found for this event' });
    }

    if (!process.env.SES_FROM || !process.env.AWS_ACCESS_KEY_ID) {
        return res.status(400).json({ error: 'Email is not configured on this server' });
    }

    const winner = tickets[0];
    const intro = giveawayWinnerIntroHtml(event.name, customMessage, prizeLabel);
    const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
        firstName: winner.firstName,
        intro,
        event,
        tickets,
        template: resolveWinnerEmailTemplate(event),
    });
    try {
        await sendEmail({
            to: winner.email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subjectOverride || `You won! ${event.name}`,
            html,
            attachments,
            registrationId,
        });
        stmt.tickets.setConfirmationSent.run(new Date().toISOString(), registrationId);
        // winnerId ties this send back to a specific recorded draw (there can
        // be more than one per registration across separate draws) so the
        // Winners list shows "Emailed" against the right entry rather than
        // guessing which of a registration's wins this send was for.
        if (winnerId) {
            const row = rowToGiveawayWinner(stmt.giveawayWinners.byId.get(winnerId));
            if (row && row.eventId === event.id) stmt.giveawayWinners.setEmailed.run(new Date().toISOString(), winnerId);
        }
    } catch (err) {
        log('giveaway', `[ERR] Email send failed — email: ${winner.email}  err: ${err.message}`);
        return res.status(502).json({ error: 'Failed to send the winner email' });
    }

    log('giveaway', `[winner] Notified — name: ${winner.name}  email: ${winner.email}  event: ${event.name} (${event.id})  by: ${req.session.userId}`);
    logAudit(req, { eventId: event.id, action: 'giveaway.winnerNotified', details: { email: winner.email, prizeLabel: prizeLabel || null } });
    res.json({ success: true });
});

// Recorded win history for the event — persists across page reloads and
// browser sessions, unlike the controller's own in-memory winners list,
// which is lost the moment giveaway.html is closed or the event is switched.
// Also what /api/event/:id/tickets reads to attach a "won" status to a
// registration's ticket(s).
app.get('/api/event/:id/giveaway/winners', requireAuth, (req, res) => {
    if (!stmt.events.byId.get(req.params.id) || !userEventCapabilities(req.session.userId, req.params.id).length) {
        return res.status(401).json({ error: 'Unauthorized or not found' });
    }
    res.json(stmt.giveawayWinners.byEventId.all(req.params.id).map(rowToGiveawayWinner));
});

// Records a draw result independently of whether the "you won" email was
// sent — confirmWinner() in giveaway.html calls this every time regardless
// of the email toggle, so the persisted list matches what the operator
// actually confirmed, not just the subset that got emailed.
app.post('/api/event/:id/giveaway/winners', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const { registrationId, prizeLabel } = req.body;
    if (!registrationId) return res.status(400).json({ error: 'registrationId is required' });

    const tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    if (!tickets.length || tickets[0].eventId !== event.id) {
        return res.status(404).json({ error: 'Registration not found for this event' });
    }
    const winner = tickets[0];

    const row = {
        id: nanoid(),
        eventId: event.id,
        registrationId,
        name: winner.name || null,
        email: winner.email || null,
        prizeLabel: prizeLabel || null,
        emailedAt: null,
        createdAt: new Date().toISOString(),
        createdBy: req.session.userId,
    };
    stmt.giveawayWinners.insert.run(row.id, row.eventId, row.registrationId, row.name, row.email, row.prizeLabel, row.emailedAt, row.createdAt, row.createdBy);
    logAudit(req, { eventId: event.id, action: 'giveaway.winnerRecorded', details: { email: winner.email, prizeLabel: prizeLabel || null } });
    res.json(row);
});

app.delete('/api/event/:id/giveaway/winners/:winnerId', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const row = rowToGiveawayWinner(stmt.giveawayWinners.byId.get(req.params.winnerId));
    if (!row || row.eventId !== event.id) return res.status(404).json({ error: 'Winner record not found' });

    stmt.giveawayWinners.deleteById.run(req.params.winnerId, event.id);
    logAudit(req, { eventId: event.id, action: 'giveaway.winnerRemoved', details: { email: row.email, prizeLabel: row.prizeLabel } });
    res.json({ success: true });
});

// A separate, custom-composed email to some or all recorded winners — for
// prize pickup logistics, a delayed announcement, etc. — distinct from the
// automatic "here's your ticket, you won" notification sent at draw time.
app.post('/api/event/:id/giveaway/email-winners', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const { subject, message, registrationIds } = req.body;
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });

    const allWinners = stmt.giveawayWinners.byEventId.all(event.id).map(rowToGiveawayWinner);
    if (!allWinners.length) return res.status(400).json({ error: 'No recorded winners for this event' });

    // One email per registration, even if they won (and so appear) more than once.
    const seen = new Set();
    const recipients = allWinners.filter(w => {
        if (registrationIds && !registrationIds.includes(w.registrationId)) return false;
        if (seen.has(w.registrationId)) return false;
        seen.add(w.registrationId);
        return true;
    });
    if (!recipients.length) return res.status(400).json({ error: 'No matching winners to email' });

    const escapedMessage = message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    let sent = 0;
    const errors = [];
    for (const w of recipients) {
        if (!w.email) { errors.push(w.registrationId); continue; }
        const html = `
            <div style="margin:0;padding:0;background:#f3f4f6;">
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
            <tr><td align="center" style="padding:24px 16px;">
            <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
              <tr><td style="background:#2563eb;padding:24px 32px;text-align:center;">
                <p style="margin:0;font-size:11px;font-weight:700;color:rgba(255,255,255,0.8);text-transform:uppercase;letter-spacing:1px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">Giveaway winner update</p>
                <h2 style="margin:8px 0 0;font-size:22px;font-weight:700;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">${event.name}</h2>
              </td></tr>
              <tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
                <p style="font-size:15px;color:#374151;margin:0 0 20px;line-height:1.6;">Dear ${escEmailText(w.name || '')},</p>
                <div style="background:#f9fafb;border-left:4px solid #2563eb;padding:20px;margin:24px 0;border-radius:8px;">
                  <p style="color:#555;white-space:pre-wrap;margin:0;font-size:15px;line-height:1.6;">${escapedMessage}</p>
                </div>
                <p style="font-size:13px;color:#888;margin:0 0 12px;line-height:1.5;">For any questions, please reply to this email; the organizer will respond shortly.</p>
              </td></tr>
            </table>
            </td></tr>
            </table>
            </div>
        `;
        try {
            await sendEmail({
                to: w.email,
                fromName: `Tickets - ${event.name}`,
                replyTo: REPLY_TO_EMAIL,
                subject,
                html,
                registrationId: w.registrationId,
            });
            sent++;
        } catch (err) {
            errors.push(w.email);
            log('giveaway', `[ERR] Winner email failed — email: ${w.email}  err: ${err.message}`);
        }
    }

    log('giveaway', `[winners-email] Sent — event: ${event.name} (${event.id})  sent: ${sent}  failed: ${errors.length}  by: ${req.session.userId}`);
    logAudit(req, { eventId: event.id, action: 'giveaway.winnersEmailed', details: { subject, sent, failed: errors.length } });
    res.json({ success: true, sent, failed: errors.length });
});

// ── Giveaway room pairing (SSE) ─────────────────────────────────────────────
// Lets any number of organizer devices control the spin/pot while any number
// of audience-facing devices (TVs/projectors) show a clean live view — no
// pool list, no controls, no attendee emails. Keyed by eventId, not a
// per-tab session, and gated by the persistent room token from
// /api/event/:id/giveaway/token above: a controller refreshing, a second
// staff member opening the same link, or a display reconnecting after a
// network blip all land back in the exact same room, and giveawayRoomState
// (below) means a client that joins mid-event is caught up immediately
// rather than sitting blank until the next broadcast happens to reach it.
// Nothing sensitive is ever sent over this channel beyond entrant names.
function giveawayRoomCounts(eventId) {
    const conns = giveawayChannels.get(eventId);
    const counts = { controllers: 0, displays: 0 };
    if (conns) for (const c of conns) counts[c.role === 'display' ? 'displays' : 'controllers']++;
    return counts;
}
function broadcastGiveawayPresence(eventId) {
    const conns = giveawayChannels.get(eventId);
    if (!conns || !conns.size) return;
    const msg = `data: ${JSON.stringify({ type: 'presence', counts: giveawayRoomCounts(eventId) })}\n\n`;
    for (const c of conns) { try { c.res.write(msg); } catch (_) { conns.delete(c); } }
}

app.get('/api/giveaway/room/:eventId/stream', (req, res) => {
    const { eventId } = req.params;
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).send('Not found');
    const token = req.query.token || '';
    const authedBySession = !!(req.session?.userId && userEventCapabilities(req.session.userId, eventId).length);
    const authedByToken = !!(token && event.giveawayToken && token === event.giveawayToken);
    if (!authedBySession && !authedByToken) return res.status(403).send('Not authorized');

    const role = req.query.role === 'display' ? 'display' : 'controller';
    const clientId = String(req.query.clientId || '').slice(0, 64) || null;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Speeds up the browser's default EventSource reconnect delay (a few
    // seconds) so a dropped connection — laptop sleep, a network blip —
    // comes back faster during a live draw.
    res.write(`retry: 2000\n`);
    res.write(`: ${' '.repeat(2048)}\n\n`);

    const conn = { res, role, clientId };
    if (!giveawayChannels.has(eventId)) giveawayChannels.set(eventId, new Set());
    giveawayChannels.get(eventId).add(conn);

    res.write(`data: ${JSON.stringify({ type: 'connected', role, counts: giveawayRoomCounts(eventId) })}\n\n`);
    // Catches this connection up on whatever's already happened in the room
    // — the last mode switch and, if one was mid-flight, the last spin —
    // instead of it sitting idle until the next broadcast happens to land.
    const state = giveawayRoomState.get(eventId);
    if (state?.potMode) res.write(`data: ${JSON.stringify(state.potMode)}\n\n`);
    if (state?.spin) res.write(`data: ${JSON.stringify(state.spin)}\n\n`);

    broadcastGiveawayPresence(eventId);

    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { clearInterval(keepAlive); }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        const conns = giveawayChannels.get(eventId);
        if (conns) {
            conns.delete(conn);
            if (!conns.size) giveawayChannels.delete(eventId);
        }
        broadcastGiveawayPresence(eventId);
    });
});

// The server's clock, for public/server-clock.js. Screens in a giveaway room
// estimate their offset from it so a spin starts at the same instant on every
// one of them rather than whenever each happens to receive the message.
app.get('/api/time', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ now: Date.now() });
});

// How many controllers/displays are currently in the room — the Present
// panel polls this so it can show real connection counts instead of a
// binary connected/disconnected dot.
app.get('/api/giveaway/room/:eventId/status', requireAuth, (req, res) => {
    if (!userEventCapabilities(req.session.userId, req.params.eventId).length) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    res.json(giveawayRoomCounts(req.params.eventId));
});

// The only way to change what the room shows — mode switches, spins, pot
// additions, resets. Requires real event capability (the old sessionId-based
// route had no ownership check at all beyond being logged in). Updates the
// room's authoritative state before fanning out, so a client that joins a
// moment later still gets it via the replay above.
app.post('/api/giveaway/room/:eventId/broadcast', requireAuth, (req, res) => {
    const { eventId } = req.params;
    if (!userEventCapabilities(req.session.userId, eventId).length) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const type = req.body?.type;
    if (!['spin', 'potMode', 'potAdd', 'reset'].includes(type)) {
        return res.status(400).json({ error: 'Invalid message type' });
    }
    const msg = { type, payload: req.body?.payload || {}, clientId: req.body?.clientId || null };

    let state = giveawayRoomState.get(eventId);
    if (!state) { state = {}; giveawayRoomState.set(eventId, state); }
    if (type === 'potMode') state.potMode = msg;
    else if (type === 'spin') state.spin = msg;
    else if (type === 'reset') state.spin = null;

    const conns = giveawayChannels.get(eventId);
    let delivered = 0;
    if (conns) {
        const payload = `data: ${JSON.stringify(msg)}\n\n`;
        for (const conn of conns) {
            // The sender already applied this locally — skip the echo so it
            // doesn't re-run its own optimistic update or restart an
            // animation it just started.
            if (conn.clientId && conn.clientId === msg.clientId) continue;
            try { conn.res.write(payload); delivered++; } catch (_) { conns.delete(conn); }
        }
    }
    res.json({ success: true, delivered, connected: !!(conns && conns.size) });
});

// Delete an event
app.delete('/api/event/:id', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    // Still a 404 rather than a 403: someone with no access at all shouldn't
    // learn whether the event exists.
    if (!event || !userHasEventCapability(req.session.userId, event.id, 'delete_event')) {
        return res.status(404).json({ error: 'Event not found' });
    }

    // Gone from every live table at once; kept as an archive for 90 days, then purged
    // with its audit history (archiveEvent / purgeExpiredDeletions in db-sqlite.js).
    const archived = archiveEvent(event.id, req.session.userId);
    if (archived) voidWalletTickets(archived.tickets, event);
    logAudit(req, { eventId: event.id, action: 'event.deleted', details: { name: event.name } });
    res.json({ success: true });
});

// Bulk delete events
app.delete('/api/events/bulk', requireAuth, async (req, res) => {
    const { eventIds } = req.body;
    if (!Array.isArray(eventIds) || !eventIds.length) return res.status(400).json({ error: 'eventIds required' });
    const allowed = new Set(
        eventIds.filter(id => userHasEventCapability(req.session.userId, id, 'delete_event'))
    );
    const ticketsBeforeDelete = [];
    const eventsBeforeDelete = [];
    const bulkDelete = db.transaction(() => {
        for (const eventId of allowed) {
            const archived = archiveEvent(eventId, req.session.userId);
            if (!archived) continue;
            ticketsBeforeDelete.push(...archived.tickets);
            eventsBeforeDelete.push(rowToEvent(archived.event));
        }
    });
    bulkDelete();
    voidWalletTickets(ticketsBeforeDelete, eventsBeforeDelete);
    for (const eventId of allowed) {
        logAudit(req, { eventId, action: 'event.deleted', details: { bulk: true } });
    }
    res.json({ success: true, deleted: allowed.size });
});

// Bulk delete registrations (by registrationId)
app.delete('/api/registrations/bulk', requireAuth, async (req, res) => {
    const { registrationIds } = req.body;
    if (!Array.isArray(registrationIds) || !registrationIds.length) return res.status(400).json({ error: 'registrationIds required' });

    const allowedRegistrationIds = new Set();
    const eventIdsForRegs = new Set();
    for (const regId of registrationIds) {
        const tickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        for (const t of tickets) eventIdsForRegs.add(t.eventId);
    }

    const eventsById = new Map();
    for (const eventId of eventIdsForRegs) {
        const event = rowToEvent(stmt.events.byId.get(eventId));
        if (!event) continue;
        eventsById.set(eventId, event);
        if (userHasEventCapability(req.session.userId, eventId, 'manage_tickets')) {
            for (const regId of registrationIds) {
                const tickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket).filter(t => t.eventId === eventId);
                for (const t of tickets) allowedRegistrationIds.add(t.registrationId);
            }
        }
    }

    let deleted = 0;
    const deletedEventIds = new Set();
    const deletedTickets = [];
    const bulkDel = db.transaction(() => {
        for (const regId of allowedRegistrationIds) {
            const tickets = stmt.tickets.byRegistrationId.all(regId);
            deleted += tickets.length;
            for (const t of tickets) {
                deletedEventIds.add(t.eventId);
                deletedTickets.push(t);
                stmt.tickets.deleteById.run(t.id);
            }
        }
    });
    bulkDel();
    voidWalletTickets(deletedTickets, [...eventsById.values()]);
    for (const t of deletedTickets) clearSheetWatcherEmailBlock(t.eventId, t.email);
    for (const eventId of deletedEventIds) {
        logAudit(req, { eventId, action: 'registrations.deleted', details: { count: allowedRegistrationIds.size } });
        broadcastEventCounts(eventId);
    }

    // A deleted ticket frees its seat the same as an expired one — see
    // expireTicket() — so promote up to as many waitlist entries, per event,
    // as tickets were freed on that event. An already-expired ticket never
    // occupied a counted seat in the first place (see eventSeatUsage /
    // isTicketExpired), so deleting one frees nothing — counting it here
    // would promote someone into a seat that was never actually taken,
    // pushing the event over capacity instead of just tidying up the list.
    let promoted = 0;
    for (const eventId of deletedEventIds) {
        const event = eventsById.get(eventId);
        if (!event.waitlistEnabled) continue;
        const freedCount = deletedTickets.filter(t => t.eventId === eventId && !isTicketExpired(t)).length;
        for (let i = 0; i < freedCount; i++) {
            const next = stmt.waitlist.nextWaitingByEventId.get(eventId);
            if (!next) break;
            const nextEntry = rowToWaitlistEntry(next);
            const result = await promoteWaitlistEntry(nextEntry, event);
            if (result.success) {
                promoted++;
                logAudit(req, { eventId, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: nextEntry.email, source: 'registration_deleted' } });
            }
        }
    }
    res.json({ success: true, deleted, promoted });
});

// Create ticket manually
app.post('/api/event/:id/ticket', requireAuth, async (req, res) => {
    const { name, email, ticketCount, customFields = {} } = req.body;
    if (!name || !email) return res.status(400).json({ error: 'Name and email required' });

    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });


    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) {
        return res.status(403).json({ error: 'Not authorized to create tickets' });
    }

    const count = Math.max(1, parseInt(ticketCount) || 1);

    if (event.capacity) {
        const usage = eventSeatUsage(event.id);
        if (usage.taken + count > usage.capacity) {
            return res.status(409).json({ error: heldSeatMessage(usage, count) });
        }
    }
    const registrationId = nanoid(10);
    const newTickets = [];
    const now = new Date().toISOString();

    const insertTickets = db.transaction(() => {
        for (let i = 0; i < count; i++) {
            const nameParts = name.trim().split(/\s+/);
            const t = {
                id: nanoid(8),
                token: nanoid(12),
                eventId: event.id,
                registrationId,
                name,
                firstName: nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : nameParts[0],
                lastName: nameParts.length > 1 ? nameParts[nameParts.length - 1] : null,
                email,
                customFields: customFields || {},
                created_at: now,
                used_at: null
            };
            stmt.tickets.insert.run(t.id, t.eventId, t.token, t.registrationId, t.name, t.firstName, t.lastName, t.email, JSON.stringify(t.customFields), null, null, null, null, t.created_at, null);
            newTickets.push(t);
        }
    });
    insertTickets();

    log('ticket-create', `[ticket] Created ${newTickets.length} ticket(s) — name: ${name}  email: ${email}  event: ${event.name} (${event.id})  regId: ${registrationId}  by: ${req.session.userId}`);

    const subs = stmt.pushSubscriptions.byEventEnabled.all(event.id);
    const userIds = [...new Set(subs.map(s => s.userId))];
    userIds.forEach(userId => {
        pushAppNotificationToUser(userId, {
            title: 'New registration',
            body: `${event.name} — ${name} • ${newTickets.length} ticket${newTickets.length === 1 ? '' : 's'}`
        }).catch(() => { });
    });

    const explicitSendEmail = req.body.noEmail === true ? false : req.body.sendEmail;
    if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID && shouldSendConfirmation('manual', explicitSendEmail, event)) {
        const actualCount = newTickets.length;
        const ticketLabel = actualCount === 1 ? 'Ticket' : `${actualCount} Tickets`;
        const eventOwner = rowToUser(stmt.users.byId.get(event.userId));

        const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
            firstName: newTickets[0].firstName,
            intro: `Your registration for <strong>${event.name}</strong> is confirmed.`,
            event,
            tickets: newTickets,
        });
        await sendEmail({
            to: email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subjectOverride || `Your ${ticketLabel} for ${event.name}`,
            html,
            attachments,
            registrationId
        }).then(() => {
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), registrationId);
        }).catch(err => {
            log('ticket-create', `[ERR] Email send failed — email: ${email}  err: ${err.message}`);
        });
    }

    res.json({ success: true, ticket: newTickets[0], tickets: newTickets });
});

// Edit ticket manually
app.put('/api/ticket/:id', requireAuth, async (req, res) => {
    const { name, email, customFields = {}, noEmail } = req.body;
    if (!name || !email) return res.status(400).json({ error: 'Name and email required' });

    const queryTicket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!queryTicket) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(queryTicket.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) {
        return res.status(403).json({ error: 'Not authorized to edit tickets' });
    }

    const groupTickets = stmt.tickets.byRegistrationId.all(queryTicket.registrationId).map(rowToTicket);
    const firstName = name.split(' ')[0];
    const lastName = name.split(' ').slice(1).join(' ');
    const updateGroup = db.transaction(() => {
        for (const t of groupTickets) {
            stmt.tickets.updateInfo.run(name, firstName, lastName, email, JSON.stringify(customFields), t.id);
        }
    });
    updateGroup();

    const updatedTickets = groupTickets.map(t => ({ ...t, name, firstName, lastName, email, customFields }));

    log('ticket-edit', `[edit] Edited ${updatedTickets.length} ticket(s) — name: ${name}  email: ${email}  event: ${event.name} (${event.id})  regId: ${updatedTickets[0].registrationId}  by: ${req.session.userId}`);

    const editExplicitSendEmail = noEmail === true ? false : undefined;
    if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID && shouldSendConfirmation('manual', editExplicitSendEmail, event)) {
        const eventOwner = rowToUser(stmt.users.byId.get(event.userId));
        const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
            firstName: updatedTickets[0].firstName,
            intro: `Your registration details for <strong>${event.name}</strong> have been updated.`,
            event,
            tickets: updatedTickets,
        });
        await sendEmail({
            to: email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subjectOverride || `Updated registration for ${event.name}`,
            html,
            attachments,
            registrationId: updatedTickets[0].registrationId
        }).then(() => {
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), updatedTickets[0].registrationId);
        }).catch(err => {
            log('ticket-edit', `[ERR] Email send failed — email: ${email}  err: ${err.message}`);
        });
    } else if (noEmail) {
        log('ticket-edit', `[skip] Email skipped (save only)`);
    } else {
        log('ticket-edit', `[warn] Email skipped (SES not configured)`);
    }

    res.json({ success: true, tickets: updatedTickets });
    pushWalletIfChanged(updatedTickets, event).catch(() => { });
});

// Which not-yet-used, not-yet-expired tickets the ticketExpiresAt cutoff
// actually expires, once it's reached — called from both trigger points
// (the immediate-expire-on-save branch of PUT /api/event/:id, and the
// periodic sweep below).
//
// events.ticketExpiryMode (see db-sqlite.js) picks which of three gates
// apply before anything is touched:
//
//   'freeSeatsOnly' (default) — the mechanism exists to free seats for a
//   waitlist, so it only ever does anything when that would actually help
//   someone: the event needs a waitlist enabled, with at least one person
//   still in 'waiting' status, and the event needs to actually be full
//   (eventSeatUsage().soldOut — an event with no capacity set can never be
//   "full", so it never applies here either). With no events.ticketExpiryLimit
//   set, the budget is however many people are actually waiting right now —
//   not "everyone eligible" — so a stale cutoff left over from earlier
//   testing can't expire more tickets than there are waiters to hand them
//   to. Both budgets are re-checked fresh on every call, so as the waitlist
//   empties out (everyone still waiting gets promoted) the cutoff naturally
//   stops expiring further tickets — there's nobody left for the freed seat
//   to go to.
//
//   'ifWaitlistEnabled' — the cutoff is a hard deadline, but only an
//   organiser who has the waitlist feature switched on for this event is
//   assumed to want that: everyone not yet checked in expires, whether or
//   not anyone is actually waiting right now or the event is full.
//
//   'always' — an unconditional hard cutoff. Every not-yet-checked-in
//   ticket expires the moment it's reached, waitlist or not. Whether the
//   freed seats then go to anyone still runs through expireTicket()'s own
//   waitlistEnabled/ticketExpiryPromotesWaitlist check, same as the other
//   two modes — this only controls which tickets get selected, not what
//   happens to the seat afterward.
//
// With a limit set, it's a running cap: "this event should never have more
// than N tickets expired, total" — not "expire N more every time this
// runs". Re-deriving `remaining` from countExpiredByEventId on every call is
// what makes that safe to call repeatedly (the sweep re-scans every
// TICKET_EXPIRY_SWEEP_MS): once the cap's been reached, remaining is 0 and
// nothing further happens, however many times this fires. It also means an
// organiser un-expiring a ticket (freeing up budget under the cap) lets the
// next sweep tick expire another one to refill it — the cap holds going
// forward, not just at the one moment the cutoff was first reached.
//
// Selection itself mirrors no-show-release: tickets are grouped by
// registration (a family sharing one registration expires together, never
// split) and whole registrations are taken oldest- or newest-first (per
// events.ticketExpiryOrder) until the remaining budget is met — so the
// actual count expired can run slightly over the limit to keep a
// registration intact, exactly like no-show-release's own count param.
const TICKET_EXPIRY_MODES = ['freeSeatsOnly', 'ifWaitlistEnabled', 'always'];
function ticketsEligibleForExpiry(event) {
    const mode = TICKET_EXPIRY_MODES.includes(event.ticketExpiryMode) ? event.ticketExpiryMode : 'freeSeatsOnly';

    let waitingCount = 0;
    if (mode === 'freeSeatsOnly') {
        if (!event.waitlistEnabled) return [];
        waitingCount = stmt.waitlist.countWaitingByEventId.get(event.id)?.cnt ?? 0;
        if (waitingCount === 0) return [];
        if (!eventSeatUsage(event.id).soldOut) return [];
    } else if (mode === 'ifWaitlistEnabled') {
        if (!event.waitlistEnabled) return [];
    }
    // mode === 'always' has no gate at all — the cutoff is unconditional.

    const active = stmt.tickets.activeUnexpiredByEventId.all(event.id).map(rowToTicket);

    // 'freeSeatsOnly' budgets an unset limit to the number of people
    // actually waiting — expiring past that cancels a ticket with nobody to
    // hand the seat to. The other two modes have nothing to weigh that
    // against, so an unset limit there means "everyone past the cutoff."
    const remaining = event.ticketExpiryLimit
        ? Math.max(0, event.ticketExpiryLimit - (stmt.tickets.countExpiredByEventId.get(event.id)?.cnt ?? 0))
        : (mode === 'freeSeatsOnly' ? waitingCount : active.length);
    if (remaining <= 0) return [];

    const byRegistration = new Map();
    for (const t of active) {
        const rid = t.registrationId || t.id;
        if (!byRegistration.has(rid)) byRegistration.set(rid, []);
        byRegistration.get(rid).push(t);
    }
    const registrations = [...byRegistration.values()].sort((a, b) => {
        const cmp = String(a[0].created_at || '').localeCompare(String(b[0].created_at || ''));
        return event.ticketExpiryOrder === 'newest' ? -cmp : cmp;
    });

    const selected = [];
    for (const regTickets of registrations) {
        if (selected.length >= remaining) break;
        selected.push(...regTickets);
    }
    return selected;
}

// The units an organiser may express the return cutoff in, and what each one
// is worth in minutes. Minutes are the canonical stored quantity — the unit
// exists so the dashboard can show back "2 days" instead of "2880 minutes",
// and never takes part in deciding whether the window is open.
const RETURN_CUTOFF_UNITS = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };
const RETURN_CUTOFF_UNIT_KEYS = Object.keys(RETURN_CUTOFF_UNITS);
// A year, in minutes. Only there so a typo'd cutoff can't close returns
// before the confirmation email carrying the link has even been sent.
const RETURN_CUTOFF_MAX_MINUTES = 525600;

// Whether an attendee may hand this event's tickets back right now, and why
// not when they may not. `closesAt` is the moment returns shut: the event's
// start time pulled back by the cutoff, so 0 (the default) keeps them open
// right up to the moment the event begins. An event with no start time has
// nothing to count back from, so its returns simply stay open rather than
// being silently impossible. `refund` is reported as 'none' on a free event
// whatever the stored setting says — there is no money to give back.
function ticketReturnWindow(event) {
    const enabled = !!event?.ticketReturnsEnabled;
    const cutoffMinutes = Math.max(0, parseInt(event?.ticketReturnCutoffMinutes, 10) || 0);
    const cutoffUnit = RETURN_CUTOFF_UNIT_KEYS.includes(event?.ticketReturnCutoffUnit) ? event.ticketReturnCutoffUnit : 'hours';
    const isPaid = (event?.ticketPrice || 0) > 0;
    let closesAt = null;
    if (event?.time) {
        const start = new Date(event.time);
        if (!isNaN(start.getTime())) closesAt = new Date(start.getTime() - cutoffMinutes * 60000).toISOString();
    }
    const closed = !!closesAt && closesAt <= new Date().toISOString();
    return {
        enabled,
        cutoffMinutes,
        cutoffUnit,
        // The number as the organiser typed it, so a client can render the
        // pair back without having to re-derive it from the minutes.
        cutoffValue: cutoffMinutes / RETURN_CUTOFF_UNITS[cutoffUnit],
        closesAt,
        refund: isPaid && event?.ticketReturnRefund === 'auto' ? 'auto' : 'none',
        open: enabled && !closed,
        reason: !enabled ? 'disabled' : (closed ? 'closed' : null),
    };
}

// Expires one not-yet-used ticket — the single place that stamps
// tickets.expiredAt, voids its Wallet pass (same treatment as a deleted
// ticket — see generatePassBuffer), and, if the event runs a waitlist,
// immediately hands the seat it just freed to whoever has waited longest.
// Called from the organiser's manual "Expire Ticket" action, the cutoff
// sweep below, PUT /api/event/:id when a newly-saved cutoff is already in the
// past, and the attendee's own self-service return. `req` is only used for
// logAudit's actor — the sweep passes a system-actor shape the same way the
// waitlist sweep does.
//
// A return *is* an expiry — the seat is freed, the pass is voided and the
// waitlist moves in exactly the same way — so it goes through here rather
// than reimplementing any of that. `returnedByAttendee` only changes who the
// record says did it: the extra returnedAt stamp, the audit action, and the
// source the promoted waitlist entry is attributed to.
async function expireTicket(ticket, event, req, { returnedByAttendee = false } = {}) {
    const now = new Date().toISOString();
    if (stmt.tickets.setExpired.run(now, now, ticket.id).changes === 0) return null;
    ticket.expiredAt = now;
    ticket.updated_at = now;
    if (returnedByAttendee) {
        stmt.tickets.setReturned.run(now, ticket.id);
        ticket.returnedAt = now;
    }
    logAudit(req, {
        eventId: event.id,
        action: returnedByAttendee ? 'ticket.returned' : 'ticket.expired',
        details: { ticketId: ticket.id, name: ticket.name, email: ticket.email },
    });
    pushWalletIfChanged([ticket], event).catch(() => {});
    broadcastEventCounts(event.id);

    if (!event.waitlistEnabled) return { promoted: null };
    if (event.ticketExpiryPromotesWaitlist === false) return { promoted: null };
    const next = stmt.waitlist.nextWaitingByEventId.get(event.id);
    if (!next) return { promoted: null };
    const nextEntry = rowToWaitlistEntry(next);
    try {
        const result = await promoteWaitlistEntry(nextEntry, event);
        if (!result.success) return { promoted: null };
        logAudit(req, { eventId: event.id, action: result.notified ? 'waitlist.notified' : 'waitlist.promoted', details: { email: nextEntry.email, source: returnedByAttendee ? 'ticket_returned' : 'ticket_expired' } });
        return { promoted: nextEntry.email };
    } catch (err) {
        log('waitlist', `[ERR] Auto-promote after ${returnedByAttendee ? 'return' : 'expiry'} failed — email: ${nextEntry.email}  err: ${err.message}`);
        return { promoted: null };
    }
}

app.post('/api/ticket/:id/expire', requireAuth, async (req, res) => {
    const ticket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) {
        return res.status(403).json({ error: 'Not authorized to edit tickets' });
    }
    if (ticket.used_at) return res.status(409).json({ error: 'This ticket is already checked in' });
    if (ticket.expiredAt) return res.status(409).json({ error: 'This ticket is already expired' });

    const result = await expireTicket(ticket, event, req);
    res.json({ success: true, promoted: result?.promoted || null });
});

// Bulk expire, for the dashboard's multi-select — reuses expireTicket() per
// ticket rather than a bespoke loop, so this behaves exactly like the
// single-ticket button: silently skips a ticket that's already checked in
// or already expired, and auto-promotes a waitlist entry per ticket
// actually expired (see expireTicket() above). Silently skips any
// registration the caller lacks manage_tickets on, same as the other bulk
// routes — the selection was built from a list the caller already had
// access to.
app.post('/api/tickets/expire-bulk', requireAuth, async (req, res) => {
    const { registrationIds } = req.body;
    if (!Array.isArray(registrationIds) || !registrationIds.length) return res.status(400).json({ error: 'registrationIds required' });

    let expired = 0;
    let promoted = 0;

    for (const regId of registrationIds) {
        const tickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        if (!tickets.length) continue;
        const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) continue;

        for (const t of tickets) {
            if (t.used_at || t.expiredAt) continue;
            const result = await expireTicket(t, event, req);
            if (result) {
                expired++;
                if (result.promoted) promoted++;
            }
        }
    }

    ticketStatusCache.clear();
    log('ticket-expiry', `[bulk] Expired ${expired} ticket(s) across ${registrationIds.length} registration(s)  by: ${req.session.userId}`);
    res.json({ success: true, expired, promoted });
});

app.post('/api/ticket/:id/unexpire', requireAuth, (req, res) => {
    const ticket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) {
        return res.status(403).json({ error: 'Not authorized to edit tickets' });
    }
    if (!ticket.expiredAt) return res.status(409).json({ error: 'This ticket is not expired' });

    const now = new Date().toISOString();
    stmt.tickets.clearExpired.run(now, ticket.id);
    ticket.expiredAt = null;
    // Reinstating a ticket the attendee handed back un-returns it too — see
    // stmt.tickets.clearExpired. This is the organiser's route back for
    // someone who returned a ticket and then found they could come after all.
    ticket.returnedAt = null;
    ticket.updated_at = now;
    logAudit(req, { eventId: event.id, action: 'ticket.unexpired', details: { ticketId: ticket.id, name: ticket.name, email: ticket.email } });
    pushWalletIfChanged([ticket], event).catch(() => {});
    broadcastEventCounts(event.id);
    res.json({ success: true });
});

// ── Self-service ticket returns ────────────────────────────────────────────
// An attendee who can't come giving their own ticket back, without having to
// email the organiser and ask to be removed. Off unless the organiser turns
// it on per event (PUT /api/event/:id/ticket-returns below).
//
// Trust model is the same as the waitlist's own self-service pages: the
// registrationId is a nanoid known only to the person it was emailed to, and
// it already acts as a bearer token for that registration's Wallet passes
// (see GET /api/passes/bundle/:registrationId, linked from every confirmation
// email). It grants no more than "see and give up your own tickets", so these
// two routes need no session of their own. Ticket QR tokens are deliberately
// *not* in the response — a manage link must not double as a scannable
// ticket.

app.get('/api/registration/:id/manage', (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    if (!tickets.length) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
    setLogEvent(tickets[0].eventId);
    if (!event) return res.status(404).json({ error: 'Not found' });

    const window = ticketReturnWindow(event);
    res.json({
        eventId: event.id,
        eventName: event.name,
        eventTime: event.time || null,
        eventEndTime: event.endTime || null,
        eventLocation: eventLocationLine(event) || null,
        isPaid: (event.ticketPrice || 0) > 0,
        returns: window,
        transfers: ticketTransferWindow(event),
        tickets: tickets.map(t => ({
            id: t.id,
            name: t.name,
            checkedIn: !!t.used_at,
            expired: !!t.expiredAt,
            returned: !!t.returnedAt,
            // The one field the page actually gates its checkboxes on, decided
            // here rather than re-derived client-side, so the button can never
            // offer something POST .../return would then refuse.
            returnable: !t.used_at && !t.expiredAt,
            transferable: !t.used_at && !t.expiredAt && ticketTransferWindow(event).open,
        })),
        // Same branding the registration page and waitlist status page already
        // carry, so this doesn't land as an unstyled stranger mid-journey.
        theme: themeForEvent(event),
        eventImageUrl: safeEmailImageUrl(event.imageUrl) || null,
    });
});

app.post('/api/registration/:id/return', publicWriteLimiter, async (req, res) => {
    const all = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    if (!all.length) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(all[0].eventId));
    setLogEvent(all[0].eventId);
    if (!event) return res.status(404).json({ error: 'Not found' });

    const window = ticketReturnWindow(event);
    if (!window.enabled) return res.status(403).json({ error: 'This event does not accept ticket returns. Please contact the organizer.' });
    if (!window.open) return res.status(409).json({ error: 'Returns for this event have closed. Please contact the organizer.' });

    // No ticketIds means "all of them" — the single-ticket case, and the
    // "I'm not coming at all" button on a group booking.
    const requested = Array.isArray(req.body?.ticketIds) ? req.body.ticketIds.map(String) : null;
    const pool = requested ? all.filter(t => requested.includes(t.id)) : all;
    const returnable = pool.filter(t => !t.used_at && !t.expiredAt);
    if (!returnable.length) {
        return res.status(409).json({ error: 'None of those tickets can be returned — they have already been used or returned.' });
    }

    let promoted = 0;
    for (const t of returnable) {
        const result = await expireTicket(t, event, req, { returnedByAttendee: true });
        if (result?.promoted) promoted++;
    }
    ticketStatusCache.clear();
    log('ticket-return', `[return] ${returnable.length} ticket(s) returned — registration: ${req.params.id}  event: ${event.name}  promoted: ${promoted}  ip: ${getIP(req)}`);

    const refund = await refundReturnedTickets({ event, registrationId: req.params.id, returnedCount: returnable.length, orderSize: all.length, window, req });
    res.json({ success: true, returned: returnable.length, refund });
});

// Money side of a return, kept out of the route so the seat-release above
// reads as the one thing it is. Deliberately never throws: by the time this
// runs the tickets are already given back and the waitlist may already have
// moved, and rolling that back to re-seat someone who has said they aren't
// coming would be worse than a refund that needs chasing. A failure is
// reported to the attendee, logged, and left visible in the Payments panel as
// an order that is still un-refunded.
async function refundReturnedTickets({ event, registrationId, returnedCount, orderSize, window, req }) {
    if (window.refund !== 'auto') return { attempted: false };
    if (!stripe) {
        log('ticket-return', `[refund] SKIPPED, Stripe not configured — registration: ${registrationId}  event: ${event.name}`);
        return { attempted: true, status: 'unavailable' };
    }
    const order = stmt.orders.byRegistrationId.get(registrationId);
    if (!order || order.status === 'refunded' || !order.paymentIntentId) {
        // No payment to give back: a comped ticket, a 100%-discount order
        // (nothing was ever charged), or an order already fully refunded.
        return { attempted: true, status: 'nothing_to_refund' };
    }

    const alreadyRefunded = order.refundAmount || 0;
    const remaining = Math.max(0, (order.amount || 0) - alreadyRefunded);
    if (!remaining) return { attempted: true, status: 'nothing_to_refund' };

    // Give back this return's share of what was paid. If nothing from the
    // registration is still live afterwards, hand back the whole remainder
    // instead — otherwise repeated partial returns can leave a few cents
    // stranded to rounding on an order that is now entirely given up.
    const stillLive = stmt.tickets.byRegistrationId.all(registrationId)
        .filter(t => !t.used_at && !t.expiredAt).length;
    const share = orderSize > 0 ? Math.round((order.amount || 0) * returnedCount / orderSize) : remaining;
    const amount = stillLive === 0 ? remaining : Math.min(remaining, share);
    if (amount <= 0) return { attempted: true, status: 'nothing_to_refund' };

    try {
        const refund = await stripe.refunds.create({ payment_intent: order.paymentIntentId, amount });
        const total = alreadyRefunded + refund.amount;
        stmt.orders.recordRefund.run(total >= (order.amount || 0) ? 'refunded' : order.status, new Date().toISOString(), total, order.id);
        logAudit(req, { eventId: event.id, action: 'order.refunded', details: { buyerEmail: order.buyerEmail, amount: refund.amount, source: 'ticket_return' } });
        log('stripe', `[refund] Issued for return — order: ${order.id}  event: ${event.name}  amount: ${refund.amount}`);
        return { attempted: true, status: 'refunded', amount: refund.amount, currency: order.currency || 'usd' };
    } catch (err) {
        log('stripe', `[refund] FAILED for return — order: ${order.id}  event: ${event.name}  error: ${err.message}`);
        return { attempted: true, status: 'failed' };
    }
}

app.put('/api/event/:id/ticket-returns', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to change event settings' });
    }
    const enabled = !!req.body?.enabled;
    const refund = req.body?.refund === 'auto' ? 'auto' : 'none';
    // The cutoff arrives as the organiser typed it — a number and a unit —
    // and is stored as minutes plus the unit for redisplay, so "2 days" and
    // "48 hours" are the same stored cutoff and compare identically.
    const cutoffUnit = RETURN_CUTOFF_UNIT_KEYS.includes(req.body?.cutoffUnit) ? req.body.cutoffUnit : 'hours';
    const rawValue = Math.max(0, parseInt(req.body?.cutoffValue, 10) || 0);
    const cutoffMinutes = Math.min(RETURN_CUTOFF_MAX_MINUTES, rawValue * RETURN_CUTOFF_UNITS[cutoffUnit]);

    stmt.events.setTicketReturns.run(enabled ? 1 : 0, refund, cutoffMinutes, cutoffUnit, event.id);
    logAudit(req, { eventId: event.id, action: 'event.ticket_returns_updated', details: { enabled, refund, cutoffMinutes, cutoffUnit } });
    res.json({
        success: true,
        ticketReturnsEnabled: enabled,
        ticketReturnRefund: refund,
        ticketReturnCutoffMinutes: cutoffMinutes,
        ticketReturnCutoffUnit: cutoffUnit,
        cutoffValue: cutoffMinutes / RETURN_CUTOFF_UNITS[cutoffUnit],
    });
});

// ── Ticket transfers ───────────────────────────────────────────────────────
// An attendee who can't come handing their ticket to someone who can, instead
// of returning it and hoping the right person gets the seat. Off per event
// until the organiser turns it on (PUT /api/event/:id/ticket-transfers).
//
// Same trust model as returns: the registrationId is the bearer credential
// (the manage link in the email, and My Tickets, which links to the same page).
// A transfer keeps the ticket row and its seat but gives it a new holder, a new
// QR token and a new registrationId, so nothing the old holder kept (the email,
// the Wallet pass, the manage link) works for it any more. The old Wallet pass
// is voided through the same tombstone a deleted ticket uses.
//
// Paid events are excluded: the order, and any later refund, belongs to the
// original buyer's registration, and moving a ticket off it would leave a
// refund with nowhere sensible to go.
function ticketTransferWindow(event) {
    const enabled = !!event?.ticketTransfersEnabled;
    const isPaid = (event?.ticketPrice || 0) > 0;
    const ended = !!event && eventHasEnded(event);
    const reason = !enabled ? 'disabled' : (isPaid ? 'paid' : (ended ? 'ended' : null));
    return { enabled, open: !reason, reason };
}

app.put('/api/event/:id/ticket-transfers', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to change event settings' });
    }
    const enabled = req.body?.enabled === true || req.body?.enabled === 'true';
    stmt.events.setTicketTransfers.run(enabled ? 1 : 0, event.id);
    logAudit(req, { eventId: event.id, action: 'event.ticket_transfers_updated', details: { enabled } });
    log('event-settings', `[edit] Ticket transfers ${enabled ? 'enabled' : 'disabled'} — event: ${event.name}  by: ${req.session.userId}`);
    res.json({ success: true, ticketTransfersEnabled: enabled });
});

app.post('/api/registration/:id/transfer', publicWriteLimiter, async (req, res) => {
    const all = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    if (!all.length) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(all[0].eventId));
    setLogEvent(all[0].eventId);
    if (!event) return res.status(404).json({ error: 'Not found' });

    const window = ticketTransferWindow(event);
    if (window.reason === 'disabled') return res.status(403).json({ error: 'This event does not allow ticket transfers. Please contact the organizer.' });
    if (window.reason === 'paid') return res.status(403).json({ error: 'Tickets for paid events cannot be transferred online. Please contact the organizer.' });
    if (window.reason === 'ended') return res.status(409).json({ error: 'This event has ended, so its tickets can no longer be transferred.' });

    const ticket = all.find(t => t.id === String(req.body?.ticketId || '')) || (all.length === 1 ? all[0] : null);
    if (!ticket) return res.status(400).json({ error: 'Choose which ticket to transfer.' });
    if (ticket.groupMemberId) return res.status(403).json({ error: 'This ticket is part of a group pass and cannot be transferred on its own. Please contact the organizer.' });
    if (ticket.used_at) return res.status(409).json({ error: 'This ticket has already been used at the door, so it cannot be transferred.' });
    if (ticket.expiredAt) return res.status(409).json({ error: 'This ticket is no longer valid, so it cannot be transferred.' });

    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name) return res.status(400).json({ error: "Enter the new holder's name." });
    if (!EMAIL_SHAPE.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address for the new holder.' });
    if (email === (ticket.email || '').toLowerCase().trim()) return res.status(400).json({ error: 'That is already the email on this ticket.' });
    if (event.blockDuplicateEmails) {
        const held = stmt.tickets.byEventAndEmail.get(event.id, email);
        if (held && !held.expiredAt) return res.status(409).json({ error: 'That person already has a ticket for this event, and this event allows one ticket per email address.' });
    }

    const parts = name.split(' ');
    const firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0];
    const lastName = parts.length > 1 ? parts[parts.length - 1] : null;
    const newToken = nanoid(12);
    const newRegistrationId = nanoid(10);
    const now = new Date().toISOString();
    const result = stmt.tickets.transfer.run(newToken, newRegistrationId, name, firstName, lastName, email, now, now, ticket.id);
    if (!result.changes) return res.status(409).json({ error: 'This ticket changed a moment ago (it may have just been scanned). Please reload and try again.' });

    // The old token is gone from the tickets table now, so a device holding the
    // old pass gets the voided copy from the tombstone on its next check-in.
    voidWalletTickets([{ ...ticket }], event);
    ticketStatusCache.clear();

    logAudit(req, { eventId: event.id, action: 'ticket.transferred', details: { ticketId: ticket.id, fromName: ticket.name, fromEmail: ticket.email, toName: name, toEmail: email } });
    log('ticket-transfer', `[transfer] ticket: ${ticket.id}  from: ${ticket.email}  to: ${email}  event: ${event.name}  ip: ${getIP(req)}`);
    broadcastEventCounts(event.id);

    const moved = rowToTicket(stmt.tickets.byId.get(ticket.id));
    let emailed = false;
    try {
        const { html, attachments, subject } = await buildTicketEmailHtml({
            firstName,
            intro: `${escEmailText(ticket.name || 'Someone')} has transferred a ticket for <strong>${escEmailText(event.name)}</strong> to you.`,
            event,
            tickets: [moved],
        });
        await sendEmail({
            to: email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subject || `Your ticket for ${event.name}`,
            html,
            attachments,
            registrationId: newRegistrationId,
        });
        stmt.tickets.setConfirmationSent.run(new Date().toISOString(), newRegistrationId);
        emailed = true;
    } catch (err) {
        log('ticket-transfer', `[ERR] Ticket email to new holder failed — email: ${email}  err: ${err.message}`);
    }
    if (ticket.email) {
        const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#111827;max-width:520px;">
  <p>Your ticket for <strong>${escEmailText(event.name)}</strong> has been transferred to ${escEmailText(name)}.</p>
  <p>The QR code and Apple Wallet pass you had for it no longer work. If you didn't do this, contact the event organizer right away.</p>
</div>`;
        sendEmail({ to: ticket.email, fromName: `Tickets - ${event.name}`, replyTo: REPLY_TO_EMAIL, subject: `Your ticket for ${event.name} was transferred`, html, registrationId: req.params.id })
            .catch(err => log('ticket-transfer', `[ERR] Notice to previous holder failed — email: ${ticket.email}  err: ${err.message}`));
    }

    res.json({ success: true, transferredTo: name, emailed });
});

// ── My Tickets (attendee sign-in by emailed link) ──────────────────────────
// An attendee who has lost a confirmation email, or wants every ticket they
// hold in one place, types their address on /my-tickets.html and is emailed a
// one-time sign-in link. Following it puts `attendeeEmail` on the session —
// a third kind of identity next to `userId` (organiser) and `scanLink` (door
// staff) — which grants exactly "see, re-send and print the tickets issued
// to this address". No account is created and nothing else is unlocked:
// organiser routes still look only at req.session.userId.
//
// The link is single-use and short-lived, and only its sha256 is stored. The
// link opens a page that *posts* the token rather than redeeming it on GET,
// so a mail provider's link scanner pre-fetching it can't burn it first.
// Whether an address holds any tickets is never revealed to the requester:
// the response is the same either way, and mail only goes out when there is
// something to show.
const ATTENDEE_LINK_TTL_MS = 30 * 60 * 1000;
const ATTENDEE_LINK_RESEND_GAP_MS = 60 * 1000;
const ATTENDEE_SESSION_MAX_MS = 14 * 24 * 60 * 60 * 1000;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const attendeeLinkLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please try again in a few minutes.' },
});
const attendeeResendLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many emails requested. Please try again in a few minutes.' },
});

function hashAttendeeToken(raw) {
    return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function sessionAttendeeEmail(req) {
    const email = req.session?.attendeeEmail;
    if (!email) return null;
    const since = Date.parse(req.session.attendeeSince || '');
    if (!since || Date.now() - since > ATTENDEE_SESSION_MAX_MS) {
        delete req.session.attendeeEmail;
        delete req.session.attendeeSince;
        return null;
    }
    return email;
}

function requireAttendee(req, res, next) {
    const email = sessionAttendeeEmail(req);
    if (!email) return res.status(401).json({ error: 'Please sign in with the link we emailed you.' });
    req.attendeeEmail = email;
    next();
}

// The tickets at `registrationId` that were issued to the signed-in address.
// A group booking normally shares one email, but filtering per ticket means a
// registration someone else is also on can never leak their ticket.
function attendeeRegistrationTickets(req, registrationId) {
    return stmt.tickets.byRegistrationId.all(String(registrationId)).map(rowToTicket)
        .filter(t => (t.email || '').toLowerCase().trim() === req.attendeeEmail);
}

app.post('/api/my-tickets/request-link', attendeeLinkLimiter, async (req, res) => {
    const email = String(req.body?.email || '').toLowerCase().trim();
    if (!EMAIL_SHAPE.test(email) || email.length > 254) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const now = Date.now();
    stmt.attendeeLoginTokens.deleteExpired.run(new Date(now).toISOString());

    const has = stmt.tickets.countByEmail.get(email).cnt > 0;
    const latest = stmt.attendeeLoginTokens.latestForEmail.get(email);
    const tooSoon = latest && now - Date.parse(latest.createdAt) < ATTENDEE_LINK_RESEND_GAP_MS;
    if (!has || tooSoon) {
        log('my-tickets', `[note] Link not sent (${!has ? 'no tickets' : 'requested again too soon'}) — email: ${email}  ip: ${getIP(req)}`);
        return res.json({ success: true });
    }

    const raw = crypto.randomBytes(32).toString('hex');
    stmt.attendeeLoginTokens.insert.run(hashAttendeeToken(raw), email, new Date(now + ATTENDEE_LINK_TTL_MS).toISOString(), new Date(now).toISOString());
    const link = `${BASE_URL}/my-tickets.html?token=${raw}`;
    sendEmail({
        to: email,
        subject: 'Your sign-in link for WTS Tickets',
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;">
  <h2 style="font-size:22px;font-weight:700;color:#1a1f3c;margin:0 0 10px;">View your tickets</h2>
  <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 28px;">
    Use the button below to see every ticket issued to <strong>${escEmailText(email)}</strong>. From there you can add them to Apple Wallet, print them, or have them emailed again.
  </p>
  <div style="text-align:center;margin-bottom:28px;">
    <a href="${link}" style="background:#1a1f3c;color:#fff;text-decoration:none;font-size:16px;font-weight:700;padding:14px 32px;border-radius:10px;display:inline-block;">View My Tickets</a>
  </div>
  <p style="color:#94a3b8;font-size:13px;line-height:1.6;margin:0;">
    This link works once and expires in 30 minutes. If you did not ask for it, you can ignore this email.
  </p>
  <div style="margin-top:12px;padding:12px 14px;background:#f8fafc;border-radius:8px;word-break:break-all;">
    <span style="color:#64748b;font-size:12px;">${link}</span>
  </div>
</div>`,
    }).catch(err => log('my-tickets', `[ERR] Link email failed — email: ${email}  err: ${err.message}`));
    log('my-tickets', `[OK] Sign-in link sent — email: ${email}  ip: ${getIP(req)}`);
    res.json({ success: true });
});

app.post('/api/my-tickets/verify', attendeeLinkLimiter, (req, res) => {
    const raw = String(req.body?.token || '');
    const now = new Date().toISOString();
    stmt.attendeeLoginTokens.deleteExpired.run(now);
    const hash = hashAttendeeToken(raw);
    const entry = raw ? stmt.attendeeLoginTokens.byTokenHash.get(hash) : null;
    if (!entry) {
        log('my-tickets', `[ERR] Invalid or expired sign-in link  ip: ${getIP(req)}`);
        return res.status(400).json({ error: 'This link has expired or has already been used. Please request a new one.' });
    }
    stmt.attendeeLoginTokens.deleteByTokenHash.run(hash);
    req.session.attendeeEmail = entry.email;
    req.session.attendeeSince = now;
    log('my-tickets', `[OK] Signed in — email: ${entry.email}  ip: ${getIP(req)}`);
    res.json({ success: true, email: entry.email });
});

app.post('/api/my-tickets/logout', (req, res) => {
    if (req.session) {
        delete req.session.attendeeEmail;
        delete req.session.attendeeSince;
    }
    res.json({ success: true });
});

// When My Tickets treats an event as over: its end time, or a day after it starts
// when it has none (the same point a Wallet pass for it expires). Counting from the
// start time alone would take the QR away from someone standing at the door while
// the event is still on.
function eventHasEnded(event, now = Date.now()) {
    const end = event.endTime ? Date.parse(event.endTime)
        : event.time ? Date.parse(event.time) + 24 * 60 * 60 * 1000 : NaN;
    return !Number.isNaN(end) && end < now;
}

app.get('/api/my-tickets', requireAttendee, (req, res) => {
    const groups = new Map();
    for (const t of stmt.tickets.byEmail.all(req.attendeeEmail).map(rowToTicket)) {
        // A group member's tickets are covered by their one group pass.
        if (t.groupMemberId && stmt.groupMembers.byId.get(t.groupMemberId)) continue;
        const key = t.registrationId || t.id;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
    }

    const walletAvailable = !checkPassPrereqs();
    const eventCache = new Map();
    const registrations = [];
    for (const [registrationId, tickets] of groups) {
        const eventId = tickets[0].eventId;
        if (!eventCache.has(eventId)) eventCache.set(eventId, rowToEvent(stmt.events.byId.get(eventId)));
        const event = eventCache.get(eventId);
        if (!event) continue;
        registrations.push({
            registrationId,
            registeredAt: tickets[0].created_at || null,
            event: {
                id: event.id,
                name: event.name,
                time: event.time || null,
                endTime: event.endTime || null,
                location: eventLocationLine(event) || null,
                color: eventAccentHexFor(event),
                imageUrl: safeEmailImageUrl(event.imageUrl) || null,
            },
            returnsEnabled: ticketReturnWindow(event).enabled,
            // Only offer "Return ticket" while a return would actually be accepted:
            // past the cutoff the button would just lead to a closed page.
            returnsOpen: ticketReturnWindow(event).open,
            transfersOpen: ticketTransferWindow(event).open,
            ended: eventHasEnded(event),
            tickets: tickets.map(t => {
                // Once the event is over the ticket is a record, not a pass:
                // no QR, no Wallet, nothing to re-send.
                const live = !t.expiredAt && !eventHasEnded(event);
                return {
                    id: t.id,
                    name: t.name,
                    checkedIn: !!t.used_at,
                    returned: !!t.returnedAt,
                    expired: !!t.expiredAt,
                    // The holder has proved they own this address, which is
                    // exactly what the confirmation email already trusts with
                    // the QR. A voided ticket's token is withheld — it would
                    // only produce a QR the door refuses.
                    token: live ? t.token : null,
                };
            }),
        });
    }

    // Upcoming events first, soonest at the top; then past ones, most recent
    // first; events with no date at all after the upcoming ones.
    const when = r => (r.event.time ? Date.parse(r.event.time) : NaN);
    const isPast = r => r.ended;
    registrations.sort((a, b) => {
        const pa = isPast(a), pb = isPast(b);
        if (pa !== pb) return pa ? 1 : -1;
        const ta = when(a), tb = when(b);
        if (isNaN(ta) || isNaN(tb)) return isNaN(ta) - isNaN(tb);
        return pa ? tb - ta : ta - tb;
    });
    for (const r of registrations) r.past = isPast(r);

    const groupPasses = stmt.groupMembers.byEmail.all(req.attendeeEmail).map(groupPassPayload).filter(Boolean);
    res.json({ email: req.attendeeEmail, walletAvailable, registrations, groupPasses });
});

app.post('/api/my-tickets/:registrationId/resend', requireAttendee, attendeeResendLimiter, async (req, res) => {
    const tickets = attendeeRegistrationTickets(req, req.params.registrationId);
    if (!tickets.length) return res.status(404).json({ error: 'Not found' });
    const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
    setLogEvent(tickets[0].eventId);
    if (!event) return res.status(404).json({ error: 'Not found' });
    if (eventHasEnded(event)) return res.status(409).json({ error: 'This event has ended, so there is nothing to send.' });
    const live = tickets.filter(t => !t.expiredAt);
    if (!live.length) return res.status(409).json({ error: 'These tickets are no longer valid, so there is nothing to send.' });

    const n = live.length;
    try {
        const { html, attachments, subject } = await buildTicketEmailHtml({
            firstName: live[0].firstName,
            intro: `This is a copy of your ticket${n > 1 ? 's' : ''} for <strong>${escEmailText(event.name)}</strong>.`,
            event,
            tickets: live,
        });
        await sendEmail({
            to: req.attendeeEmail,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subject || `Your ticket${n > 1 ? 's' : ''} for ${event.name}`,
            html,
            attachments,
            registrationId: live[0].registrationId,
        });
    } catch (err) {
        log('my-tickets', `[ERR] Resend failed — email: ${req.attendeeEmail}  err: ${err.message}`);
        return res.status(500).json({ error: 'Could not send the email. Please try again.' });
    }
    logAudit(req, { eventId: event.id, action: 'ticket.resent_by_attendee', details: { email: req.attendeeEmail, count: n } });
    log('my-tickets', `[email] Attendee re-sent ${n} ticket(s) — email: ${req.attendeeEmail}  event: ${event.name}`);
    res.json({ success: true, count: n });
});

// Resend ticket email without changing any data
// ── Ticket email template ──────────────────────────────────────────────────
// Authorisation reuses canManageEvent (admin, owner, or a 'full' sheet-share
// grant) — the same rule the rest of event settings uses.
app.get('/api/event/:id/email-template', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!canManageEvent(req, event.id)) return res.status(403).json({ error: 'Not authorized' });
    res.json({
        customized: !!event.emailTemplate,
        template: normalizeEmailTemplate(event.emailTemplate),
        defaultTemplate: DEFAULT_TICKET_EMAIL_TEMPLATE,
        winnerCustomized: !!event.winnerEmailTemplate,
        winnerTemplate: resolveWinnerEmailTemplate(event),
        waitlistCustomized: !!event.waitlistEmailTemplate,
        waitlistTemplate: normalizeWaitlistEmailTemplate(event.waitlistEmailTemplate),
        waitlistClaimCustomized: !!event.waitlistClaimEmailTemplate,
        waitlistClaimTemplate: normalizeWaitlistClaimEmailTemplate(event.waitlistClaimEmailTemplate),
    });
});

const EMAIL_TEMPLATE_VARIANTS = new Set(['ticket', 'winner', 'waitlist', 'waitlistClaim']);

app.put('/api/event/:id/email-template', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!canManageEvent(req, event.id)) return res.status(403).json({ error: 'Not authorized' });

    // Four independent templates share this route, picked by `variant`: the
    // ticket-confirmation layout (default), the giveaway winner layout, the
    // waitlist-join layout, and the waitlist "spot available" claim layout.
    const variant = EMAIL_TEMPLATE_VARIANTS.has(req.body?.variant) ? req.body.variant : 'ticket';
    const setStmt = variant === 'winner' ? stmt.events.setWinnerEmailTemplate
        : variant === 'waitlist' ? stmt.events.setWaitlistEmailTemplate
        : variant === 'waitlistClaim' ? stmt.events.setWaitlistClaimEmailTemplate
        : stmt.events.setEmailTemplate;
    const auditAction = variant === 'winner' ? 'winner_email_template'
        : variant === 'waitlist' ? 'waitlist_email_template'
        : variant === 'waitlistClaim' ? 'waitlist_claim_email_template'
        : 'email_template';
    const normalize = variant === 'waitlist' ? normalizeWaitlistEmailTemplate
        : variant === 'waitlistClaim' ? normalizeWaitlistClaimEmailTemplate
        : normalizeEmailTemplate;

    // An explicit null resets back to the fallback rather than persisting a
    // copy of it, so future changes to that fallback still apply: the
    // built-in default for the ticket/waitlist/claim email, or the current
    // ticket email for the winner email (its "not customised" state).
    if (req.body?.template === null) {
        setStmt.run(null, event.id);
        logAudit(req, { eventId: event.id, action: `${auditAction}_reset` });
        const fallback = variant === 'winner' ? normalizeEmailTemplate(event.emailTemplate)
            : variant === 'waitlist' ? DEFAULT_WAITLIST_EMAIL_TEMPLATE
            : variant === 'waitlistClaim' ? DEFAULT_WAITLIST_CLAIM_EMAIL_TEMPLATE
            : DEFAULT_TICKET_EMAIL_TEMPLATE;
        return res.json({ success: true, customized: false, template: fallback });
    }

    const template = normalize(req.body?.template);
    setStmt.run(JSON.stringify(template), event.id);
    logAudit(req, { eventId: event.id, action: `${auditAction}_update`, details: { blocks: template.blocks.length } });
    res.json({ success: true, customized: true, template });
});

// Renders a draft template with sample data so the editor's preview goes
// through the exact same renderer that real sends do.
app.post('/api/event/:id/email-template/preview', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!canManageEvent(req, event.id)) return res.status(403).json({ error: 'Not authorized' });

    if (req.body?.variant === 'waitlist') {
        const template = normalizeWaitlistEmailTemplate(req.body?.template);
        try {
            const { html } = buildWaitlistEmailHtml({
                firstName: 'Jane',
                event,
                position: 3,
                statusUrl: `${BASE_URL}/waitlist-status.html?id=SAMPLE`,
                template,
            });
            return res.json({ html });
        } catch (err) {
            log('email-template', `[ERR] Waitlist preview failed — event: ${event.id}  ${err.message}`);
            return res.status(500).json({ error: 'Could not render preview.' });
        }
    }

    if (req.body?.variant === 'waitlistClaim') {
        const template = normalizeWaitlistClaimEmailTemplate(req.body?.template);
        try {
            const { html } = buildWaitlistClaimEmailHtml({
                firstName: 'Jane',
                event,
                claimUrl: `${BASE_URL}/register.html?id=${event.id}&claim=SAMPLE`,
                windowLabel: `${event.waitlistClaimHours || 48} hours`,
                template,
            });
            return res.json({ html });
        } catch (err) {
            log('email-template', `[ERR] Waitlist claim preview failed — event: ${event.id}  ${err.message}`);
            return res.status(500).json({ error: 'Could not render preview.' });
        }
    }

    const template = normalizeEmailTemplate(req.body?.template);
    const sampleCount = Math.min(2, Math.max(1, parseInt(req.body?.ticketCount, 10) || 1));
    const real = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
    const sample = Array.from({ length: sampleCount }, (_, i) => real[i] || {
        token: `SAMPLE${i + 1}TOKEN`,
        name: i === 0 ? 'Jane Smith' : 'Alex Smith',
        firstName: i === 0 ? 'Jane' : 'Alex',
        lastName: 'Smith',
        registrationId: 'SAMPLEREG',
    });

    const isWinnerVariant = req.body?.variant === 'winner';
    const intro = isWinnerVariant
        ? giveawayWinnerIntroHtml(event.name, null, 'a $50 gift card')
        : `Your registration for <strong>${event.name}</strong> is confirmed.`;

    try {
        const { html } = await buildTicketEmailHtml({
            firstName: sample[0].firstName || 'Jane',
            intro,
            event,
            tickets: sample,
            template,
        });
        // Inline images are cid: references that only resolve inside a real
        // message, so swap in a live QR endpoint for the preview only.
        const previewHtml = html
            .replace(/src="cid:qr-([^@"]+)@[^"]*"/g, (m, token) => `src="${BASE_URL}/qr/${encodeURIComponent(token)}"`)
            .replace(/src="cid:wallet-badge@[^"]*"/g, `src="${BASE_URL}/apple-wallet-badge.png"`);
        res.json({ html: previewHtml });
    } catch (err) {
        log('email-template', `[ERR] Preview failed — event: ${event.id}  ${err.message}`);
        res.status(500).json({ error: 'Could not render preview.' });
    }
});

app.post('/api/ticket/:id/resend', requireAuth, async (req, res) => {
    const ticket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    setLogEvent(ticket.eventId);
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const groupTickets = stmt.tickets.byRegistrationId.all(ticket.registrationId).map(rowToTicket);
    log('resend-email', `[email] Resending ${groupTickets.length} ticket(s) — email: ${ticket.email}  event: ${event.name}  regId: ${ticket.registrationId}  by: ${req.session.userId}`);

    if (!process.env.SES_FROM || !process.env.AWS_ACCESS_KEY_ID) {
        return res.status(503).json({ error: 'Email not configured' });
    }

    const actualCount = groupTickets.length;
    const eventOwner = rowToUser(stmt.users.byId.get(event.userId));
    const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
        firstName: groupTickets[0].firstName,
        intro: `This is a copy of your ticket${actualCount > 1 ? 's' : ''} for <strong>${event.name}</strong>.`,
        event,
        tickets: groupTickets,
    });
    await sendEmail({
        to: ticket.email,
        fromName: `Tickets - ${event.name}`,
        replyTo: REPLY_TO_EMAIL,
        subject: subjectOverride || `Your ticket${actualCount > 1 ? 's' : ''} for ${event.name}`,
        html,
        attachments,
        registrationId: ticket.registrationId
    }).then(() => {
        stmt.tickets.setConfirmationSent.run(new Date().toISOString(), ticket.registrationId);
        res.json({ success: true, count: actualCount });
    }).catch(err => {
        log('resend-email', `[ERR] Send failed — email: ${ticket.email}  err: ${err.message}`);
        res.status(500).json({ error: 'Failed to send email' });
    });
});

// Send a direct custom email to a ticket holder
app.post('/api/ticket/:id/direct-email', requireAuth, async (req, res) => {
    const ticket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const { subject, message } = req.body;
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });

    const html = `
        <div style="font-family:sans-serif; max-width:600px; margin:auto; padding:24px; border:1px solid #eee; border-radius:12px;">
            <p style="color:#555; white-space:pre-wrap;">${message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>
        </div>
    `;

    const eventOwner = rowToUser(stmt.users.byId.get(event.userId));
    try {
        await sendEmail({
            to: ticket.email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject,
            html,
            registrationId: ticket.registrationId
        });
        log('direct-email', `[email] Direct email sent — ticket: ${ticket.id}  to: ${ticket.email}  event: ${event.name}  by: ${req.session.userId}`);
        res.json({ success: true });
    } catch (err) {
        log('direct-email', `[ERR] Direct email failed — ticket: ${ticket.id}  err: ${err.message}`);
        res.status(500).json({ error: 'Failed to send email' });
    }
});

// Send a bulk custom email to all registrants of an event
app.post('/api/event/:id/bulk-email', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const { subject, message, registrationIds } = req.body;
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });

    // One email per unique registration (not per ticket); optionally filtered to specific regIds
    const eventTickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
    const seen = new Set();
    const registrations = eventTickets.filter(t => {
        if (registrationIds && !registrationIds.includes(t.registrationId)) return false;
        if (seen.has(t.registrationId)) return false;
        seen.add(t.registrationId);
        return true;
    });

    if (registrations.length === 0) return res.status(400).json({ error: 'No registrations found for this event' });

    const replyTo = REPLY_TO_EMAIL;
    const escapedMessage = message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

    let sent = 0;
    const errors = [];
    for (const ticket of registrations) {
        const html = `
            <div style="margin:0;padding:0;background:#f3f4f6;">
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
            <tr><td align="center" style="padding:24px 16px;">
            <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
              <tr><td style="background:#2563eb;padding:24px 32px;text-align:center;">
                <p style="margin:0;font-size:11px;font-weight:700;color:rgba(255,255,255,0.8);text-transform:uppercase;letter-spacing:1px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">Update from Event Organizer</p>
                <h2 style="margin:8px 0 0;font-size:22px;font-weight:700;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">${event.name}</h2>
              </td></tr>
              <tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
                <p style="font-size:15px;color:#374151;margin:0 0 20px;line-height:1.6;">Hello,</p>
                <p style="font-size:14px;color:#666;margin:0 0 20px;line-height:1.6;">The event organizer has sent you an important update:</p>
                <div style="background:#f9fafb;border-left:4px solid #2563eb;padding:20px;margin:24px 0;border-radius:8px;">
                  <p style="color:#555;white-space:pre-wrap;margin:0;font-size:15px;line-height:1.6;">${escapedMessage}</p>
                </div>
                <p style="font-size:13px;color:#888;margin:0 0 12px;line-height:1.5;">For any questions, please reply to this email; the organizer will respond shortly.</p>
              </td></tr>
            </table>
            </td></tr>
            </table>
            </div>
        `;
        try {
            await sendEmail({
                to: ticket.email,
                fromName: `Tickets - ${event.name}`,
                replyTo,
                subject,
                html,
                registrationId: ticket.registrationId
            });
            sent++;
        } catch (err) {
            errors.push(ticket.email);
            log('bulk-email', `[ERR] Failed — email: ${ticket.email}  err: ${err.message}`);
        }
    }

    log('bulk-email', `[email] Bulk email sent — event: ${event.name} (${event.id})  sent: ${sent}  failed: ${errors.length}  by: ${req.session.userId}`);
    logAudit(req, { eventId: event.id, action: 'email.bulk_sent', details: { subject, sent, failed: errors.length } });
    res.json({ success: true, sent, failed: errors.length });
});

// ── Printable tickets ──────────────────────────────────────────────────────
// One renderer for every "Print" button: the dashboard's per-registration
// Print, its "Print Selected", and the attendee's My Tickets page. Each
// ticket is laid out like a real admission ticket (main body + perforated
// stub with the QR), but everything printed on it comes from the event's
// ticket email template, so paper never says anything the email doesn't and
// the organiser controls it from the same editor:
//   - logo: the event photo when the template has the eventImage block,
//     otherwise the first image block the organiser added
//   - title: the header block's title (defaults to the event name)
//   - date and venue: only when the template keeps the eventDetails block
//   - the ticket code under the QR: only when the tickets block shows it
//   - the small print: the footerNote block's lines
//   - colour: the template accent (or the event colour on 'auto')
// Custom-field answers are left off on purpose: the normal confirmation email
// does not carry them, and some fields are organiser-only notes.
const PRINT_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>';

function printableTicketLook(event) {
    const template = normalizeEmailTemplate(event.emailTemplate);
    const has = type => template.blocks.find(b => b.type === type);
    const accent = template.settings.accent === 'auto' ? eventAccentHexFor(event) : template.settings.accent;
    const eventImage = has('eventImage') ? safeEmailImageUrl(event.imageUrl) : null;
    const imageBlock = template.blocks.find(b => b.type === 'image' && b.props.url);
    const header = has('header');
    const ticketsBlock = has('tickets');
    const footer = has('footerNote');
    return {
        accent,
        accentText: contrastTextColor(accent),
        logoUrl: eventImage || (imageBlock ? imageBlock.props.url : null),
        titleSource: header ? (header.props.title || '{{eventName}}') : '{{eventName}}',
        showDetails: !!has('eventDetails'),
        showCode: !ticketsBlock || ticketsBlock.props.showToken !== false,
        fineLines: footer ? (footer.props.lines || []).filter(l => String(l).trim()) : [],
    };
}

// groups: [{ event, tickets }], tickets already filtered to the ones worth
// printing. Returns a complete HTML page.
async function renderPrintableTicketsPage(groups, { pageTitle } = {}) {
    const looks = new Map();
    const cards = [];
    for (const { event, tickets } of groups) {
        if (!looks.has(event.id)) looks.set(event.id, printableTicketLook(event));
        const look = looks.get(event.id);
        const dateStr = formatEventDateRange(event);
        const { name: venueName, address: venueAddress } = eventVenue(event);
        const n = tickets.length;
        for (let i = 0; i < n; i++) {
            const t = tickets[i];
            const vars = {
                firstName: t.firstName || '',
                fullName: t.name || '',
                lastName: t.lastName || '',
                eventName: event.name || '',
                eventDate: dateStr,
                eventLocation: eventLocationLine(event),
                ticketCount: String(n),
            };
            const qrSvg = await QRCode.toString(`ticket:${t.token}`, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
            const label = n > 1 ? `Ticket ${i + 1} of ${n}` : 'Ticket';
            const fields = [`<div class="f f-wide"><dt>Attendee</dt><dd class="attendee">${escEmailText(t.name || '')}</dd></div>`];
            if (look.showDetails && dateStr) fields.push(`<div class="f f-wide"><dt>Date &amp; time</dt><dd>${escEmailText(dateStr)}</dd></div>`);
            if (look.showDetails && (venueName || venueAddress)) {
                fields.push(`<div class="f f-wide"><dt>Venue</dt><dd>${escEmailText(venueName || venueAddress)}${venueName && venueAddress && venueName !== venueAddress ? `<span class="sub">${escEmailText(venueAddress)}</span>` : ''}</dd></div>`);
            }
            cards.push(`
<article class="tkt" style="--accent:${look.accent};--accent-text:${look.accentText};">
  <div class="tkt-main">
    <div class="tkt-head">
      ${look.logoUrl ? `<img class="tkt-logo" src="${escEmailText(look.logoUrl)}" alt="">` : ''}
      <div class="tkt-head-text">
        <div class="tkt-kicker">${label}</div>
        <h2 class="tkt-title">${renderEmailInline(look.titleSource, vars)}</h2>
      </div>
    </div>
    <dl class="tkt-fields">${fields.join('')}</dl>
    ${look.fineLines.length ? `<div class="tkt-fine">${look.fineLines.map(l => `<p>${renderEmailInline(l, vars)}</p>`).join('')}</div>` : ''}
  </div>
  <div class="tkt-stub">
    <div class="tkt-qr" role="img" aria-label="QR code">${qrSvg}</div>
    ${look.showCode ? `<div class="tkt-code">${escEmailText(t.token)}</div>` : ''}
    ${n > 1 ? `<div class="tkt-stub-label">${i + 1} of ${n}</div>` : ''}
  </div>
</article>`);
        }
    }

    const count = cards.length;
    const title = pageTitle || (count === 1 ? 'Ticket' : `Tickets (${count})`);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light">
<title>${escEmailText(title)}</title>
<style>
  :root { --page: #eceef2; --ink: #111827; --muted: #6b7280; --rule: #d1d5db; }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  body { background: var(--page); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
  .bar { position: sticky; top: 0; z-index: 2; background: #fff; border-bottom: 1px solid #e5e7eb; padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .bar-title { font-size: 14px; font-weight: 600; color: #374151; }
  .bar-hint { font-size: 13px; color: var(--muted); }
  .bar button { display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; font: inherit; font-size: 14px; font-weight: 600; color: #fff; background: #111827; border: 0; border-radius: 8px; cursor: pointer; }
  .bar button:hover { background: #1f2937; }
  .sheet { max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; display: flex; flex-direction: column; gap: 20px; }

  .tkt { display: flex; background: #fff; border-radius: 14px; overflow: hidden; border: 1px solid var(--rule); break-inside: avoid; page-break-inside: avoid; min-height: 248px; }
  .tkt-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; border-left: 10px solid var(--accent); }
  .tkt-head { display: flex; align-items: center; gap: 16px; padding: 20px 24px 14px; }
  .tkt-logo { display: block; max-height: 64px; max-width: 132px; width: auto; height: auto; border-radius: 8px; flex-shrink: 0; object-fit: contain; }
  .tkt-head-text { min-width: 0; }
  .tkt-kicker { display: inline-block; font-size: 10.5px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: var(--accent-text); background: var(--accent); padding: 3px 8px; border-radius: 4px; margin-bottom: 7px; }
  .tkt-title { margin: 0; font-size: 22px; line-height: 1.2; font-weight: 800; letter-spacing: -0.2px; overflow-wrap: anywhere; }
  .tkt-fields { margin: 0; padding: 4px 24px 16px; display: grid; gap: 10px; }
  .f { min-width: 0; }
  .f dt { font-size: 10px; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; color: var(--muted); margin: 0 0 2px; }
  .f dd { margin: 0; font-size: 14px; line-height: 1.4; color: var(--ink); overflow-wrap: anywhere; }
  .f dd.attendee { font-size: 17px; font-weight: 700; }
  .f dd .sub { display: block; font-size: 12.5px; color: var(--muted); }
  .tkt-fine { margin-top: auto; padding: 10px 24px 14px; border-top: 1px solid #eef0f3; }
  .tkt-fine p { margin: 0; font-size: 10.5px; line-height: 1.5; color: var(--muted); }
  .tkt-fine a { color: inherit; }

  .tkt-stub { position: relative; flex: 0 0 214px; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 18px 18px 16px; border-left: 2px dashed var(--rule); background: #fff; }
  .tkt-stub::before, .tkt-stub::after { content: ''; position: absolute; left: -12px; width: 22px; height: 22px; border-radius: 50%; background: var(--page); border: 1px solid var(--rule); }
  .tkt-stub::before { top: -12px; }
  .tkt-stub::after { bottom: -12px; }
  .tkt-qr { width: 164px; height: 164px; }
  .tkt-qr svg { display: block; width: 100%; height: 100%; }
  .tkt-code { margin-top: 10px; max-width: 176px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 9.5px; line-height: 1.35; color: var(--muted); text-align: center; word-break: break-all; }
  .tkt-stub-label { margin-top: 8px; font-size: 10px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: var(--ink); }

  @media (max-width: 560px) {
    .tkt { flex-direction: column; }
    .tkt-stub { flex-basis: auto; border-left: 0; border-top: 2px dashed var(--rule); }
    .tkt-stub::before, .tkt-stub::after { top: -12px; bottom: auto; }
    .tkt-stub::before { left: -12px; }
    .tkt-stub::after { left: auto; right: -12px; }
  }

  @page { margin: 12mm; }
  @media print {
    :root { --page: #fff; }
    body { background: #fff; }
    .bar { display: none !important; }
    .sheet { max-width: none; padding: 0; gap: 8mm; }
    .tkt { flex-direction: row; min-height: 70mm; border-color: #bbb; }
    .tkt-stub { flex-basis: 58mm; border-top: 0; border-left: 2px dashed #bbb; }
    .tkt-stub::before { top: -12px; left: -12px; right: auto; bottom: auto; }
    .tkt-stub::after { bottom: -12px; left: -12px; right: auto; top: auto; }
    .tkt-main, .tkt-kicker { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
<div class="bar">
  <span class="bar-title">${count === 1 ? '1 ticket' : `${count} tickets`}</span>
  <span id="printAction"><button type="button" id="printBtn">${PRINT_ICON_SVG}Print or save as PDF</button></span>
</div>
<main class="sheet">
${cards.join('\n')}
</main>
<script>
  (function () {
    // window.print() on iOS Safari blanks the page while the dialog is open,
    // so there the share sheet's Print is the reliable route.
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIOS) {
      document.getElementById('printAction').innerHTML = '<span class="bar-hint">Tap Share, then Print, to print or save as PDF.</span>';
      return;
    }
    document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
  })();
</script>
</body>
</html>`;
}

function printableTicketsEmptyPage(message) {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Tickets</title>
<style>body{margin:0;background:#eceef2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#374151;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;box-sizing:border-box}p{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px 24px;max-width:420px;text-align:center;line-height:1.5;margin:0}</style></head>
<body><p>${escEmailText(message)}</p></body></html>`;
}

// A voided ticket (returned, transferred away, expired) prints nothing: its QR
// would only be refused at the door.
const printableTickets = tickets => tickets.filter(t => t.token && !t.expiredAt);

// Dashboard: one registration's tickets.
app.get('/api/ticket/:id/preview', requireAuth, async (req, res) => {
    const ticket = rowToTicket(stmt.tickets.byId.get(req.params.id));
    if (!ticket) return res.status(404).send('Ticket not found');

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).send('Event not found');

    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).send('Not authorized');
    }

    const tickets = printableTickets(stmt.tickets.byRegistrationId.all(ticket.registrationId).map(rowToTicket));
    res.type('html');
    if (!tickets.length) return res.send(printableTicketsEmptyPage('This registration has no valid tickets left to print.'));
    res.send(await renderPrintableTicketsPage([{ event, tickets }], { pageTitle: `Ticket - ${ticket.name} - ${event.name}` }));
});

// Dashboard: "Print Selected", several registrations at once.
app.get('/api/tickets/bulk-preview', requireAuth, async (req, res) => {
    const rawIds = [...new Set((req.query.regIds || '').split(',').map(s => s.trim()).filter(Boolean))];
    if (!rawIds.length) return res.status(400).send('No registration IDs provided');

    const groups = [];
    const events = new Map();
    for (const regId of rawIds) {
        const tickets = printableTickets(stmt.tickets.byRegistrationId.all(regId).map(rowToTicket));
        if (!tickets.length) continue;
        const eventId = tickets[0].eventId;
        if (!events.has(eventId)) events.set(eventId, rowToEvent(stmt.events.byId.get(eventId)));
        const event = events.get(eventId);
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) continue;
        groups.push({ event, tickets });
    }

    if (!groups.length) return res.status(404).type('html').send(printableTicketsEmptyPage('None of the selected registrations have valid tickets to print.'));
    res.type('html').send(await renderPrintableTicketsPage(groups));
});

// My Tickets: the signed-in attendee's own tickets, one booking (?reg=) or
// every booking still worth printing. Same rule as the list: only tickets
// that still carry a QR (not voided, event not over).
app.get('/api/my-tickets/print', async (req, res) => {
    // A page opened in its own tab, so a lapsed sign-in goes back to the
    // sign-in screen rather than showing a bare JSON error.
    req.attendeeEmail = sessionAttendeeEmail(req);
    if (!req.attendeeEmail) return res.redirect('/my-tickets.html');
    const only = req.query.reg ? String(req.query.reg) : null;
    const byReg = new Map();
    for (const t of stmt.tickets.byEmail.all(req.attendeeEmail).map(rowToTicket)) {
        // A group member's tickets are covered by their one group pass.
        if (t.groupMemberId && stmt.groupMembers.byId.get(t.groupMemberId)) continue;
        const key = t.registrationId || t.id;
        if (only && key !== only) continue;
        if (!byReg.has(key)) byReg.set(key, []);
        byReg.get(key).push(t);
    }
    const events = new Map();
    const groups = [];
    for (const tickets of byReg.values()) {
        const eventId = tickets[0].eventId;
        if (!events.has(eventId)) events.set(eventId, rowToEvent(stmt.events.byId.get(eventId)));
        const event = events.get(eventId);
        if (!event || eventHasEnded(event)) continue;
        const live = printableTickets(tickets);
        if (live.length) groups.push({ event, tickets: live });
    }
    // Soonest event first, the same order as the list.
    const when = g => (g.event.time ? Date.parse(g.event.time) : Infinity);
    groups.sort((a, b) => when(a) - when(b));
    res.type('html');
    if (!groups.length) return res.status(404).send(printableTicketsEmptyPage('There are no valid tickets to print.'));
    res.send(await renderPrintableTicketsPage(groups));
});

// Bulk check-in (must be defined before /:registrationId to avoid route conflict)
app.post('/api/checkin/bulk', requireAuth, async (req, res) => {
    const { registrationIds } = req.body;
    if (!Array.isArray(registrationIds) || !registrationIds.length) return res.status(400).json({ error: 'registrationIds required' });

    const now = new Date().toISOString();
    let checkedIn = 0;
    const touchedEventIds = new Map();

    for (const regId of registrationIds) {
        const tickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        if (!tickets.length) continue;
        const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'checkin')) continue;

        let eventCheckedIn = 0;
        db.transaction(() => {
            for (const t of tickets) {
                if (!t.used_at) {
                    checkedIn++;
                    eventCheckedIn++;
                    if (event.allowReentry) {
                        stmt.tickets.checkInReentry.run(now, now, t.id);
                    } else {
                        stmt.tickets.checkIn.run(now, now, t.id);
                    }
                }
            }
        })();
        if (eventCheckedIn > 0) touchedEventIds.set(event.id, (touchedEventIds.get(event.id) || 0) + eventCheckedIn);
        pushWalletIfChanged(tickets, event).catch(() => {});
    }

    ticketStatusCache.clear();
    log('checkin', `[bulk] Checked in ${checkedIn} ticket(s) across ${registrationIds.length} registration(s)  by: ${req.session.userId}`);
    for (const [eventId, count] of touchedEventIds) {
        logAudit(req, { eventId, action: 'checkin.bulk', details: { count } });
    }
    res.json({ success: true, checkedIn });
});

// Bulk undo check-in (must be defined before /:registrationId)
app.delete('/api/checkin/bulk', requireAuth, async (req, res) => {
    const { registrationIds } = req.body;
    if (!Array.isArray(registrationIds) || !registrationIds.length) return res.status(400).json({ error: 'registrationIds required' });

    const now = new Date().toISOString();
    let cleared = 0;
    const touchedEventIds = new Map();

    for (const regId of registrationIds) {
        const tickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        if (!tickets.length) continue;
        const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'undo_checkin')) continue;

        let eventCleared = 0;
        db.transaction(() => {
            for (const t of tickets) {
                if (t.used_at) { cleared++; eventCleared++; }
                stmt.tickets.undoCheckIn.run(now, t.id);
            }
        })();
        if (eventCleared > 0) touchedEventIds.set(event.id, (touchedEventIds.get(event.id) || 0) + eventCleared);
        pushWalletIfChanged(tickets, event).catch(() => {});
    }

    ticketStatusCache.clear();
    log('uncheckin', `[bulk] Cleared ${cleared} ticket(s) across ${registrationIds.length} registration(s)  by: ${req.session.userId}`);
    for (const [eventId, count] of touchedEventIds) {
        logAudit(req, { eventId, action: 'checkin.bulk_undo', details: { count } });
    }
    res.json({ success: true, cleared });
});

// Bulk resend ticket emails
app.post('/api/registrations/bulk-resend', requireAuth, async (req, res) => {
    const { registrationIds } = req.body;
    if (!Array.isArray(registrationIds) || !registrationIds.length) return res.status(400).json({ error: 'registrationIds required' });

    if (!process.env.SES_FROM || !process.env.AWS_ACCESS_KEY_ID) {
        return res.status(503).json({ error: 'Email not configured' });
    }

    let sent = 0, failed = 0;

    for (const regId of registrationIds) {
        const groupTickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        if (!groupTickets.length) continue;
        const ticket = groupTickets[0];
        const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) continue;

        const actualCount = groupTickets.length;
        const eventOwner = rowToUser(stmt.users.byId.get(event.userId));
        try {
            const { html, attachments, subject: subjectOverride } = await buildTicketEmailHtml({
                firstName: ticket.firstName,
                intro: `This is a copy of your ticket${actualCount > 1 ? 's' : ''} for <strong>${event.name}</strong>.`,
                event,
                tickets: groupTickets,
            });
            await sendEmail({
                to: ticket.email,
                fromName: `Tickets - ${event.name}`,
                replyTo: REPLY_TO_EMAIL,
                subject: subjectOverride || `Your ticket${actualCount > 1 ? 's' : ''} for ${event.name}`,
                html,
                attachments,
                registrationId: regId
            });
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), regId);
            sent++;
        } catch (err) {
            failed++;
            log('resend-email', `[ERR] Bulk resend failed — email: ${ticket.email}  err: ${err.message}`);
        }
    }

    log('resend-email', `[bulk] Resent to ${sent} registration(s)  failed: ${failed}  by: ${req.session.userId}`);
    res.json({ success: true, sent, failed });
});

// CSV export for selected registrations
app.get('/api/tickets/export-csv', requireAuth, async (req, res) => {
    const rawIds = (req.query.regIds || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!rawIds.length) return res.status(400).send('No registration IDs provided');


    const rows = [];
    const customFieldKeys = new Set();

    for (const regId of rawIds) {
        const groupTickets = stmt.tickets.byRegistrationId.all(regId).map(rowToTicket);
        if (!groupTickets.length) continue;
        const ticket = groupTickets[0];
        const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
        if (!event) continue;
        if (!userHasEventCapability(req.session.userId, event.id, 'export_data')) continue;

        Object.keys(ticket.customFields || {}).forEach(k => customFieldKeys.add(k));
        rows.push({ ticket, groupTickets, event });
    }

    if (!rows.length) return res.status(404).send('No accessible registrations found');

    const cfKeys = [...customFieldKeys];
    const headers = ['Name', 'Email', 'Tickets', 'Registered', 'Status', ...cfKeys];
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;

    const csvRows = [headers.map(esc).join(',')];
    for (const { ticket, groupTickets, event } of rows) {
        const checkedIn = groupTickets.filter(t => t.used_at).length;
        const total = groupTickets.length;
        const status = checkedIn === 0 ? 'Pending' : checkedIn === total ? 'Checked In' : `${checkedIn}/${total} Checked In`;
        const registered = ticket.created_at ? new Date(ticket.created_at).toLocaleDateString('en-US', { timeZone: eventTimeZone(event) }) : '';
        csvRows.push([ticket.name, ticket.email, total, registered, status, ...cfKeys.map(k => ticket.customFields?.[k] ?? '')].map(esc).join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="tickets-export.csv"`);
    res.send(csvRows.join('\r\n'));
});

// API: Validate QR Code
// Manual check-in by registrationId (marks all tickets in the group)
app.post('/api/checkin/:registrationId', requireAuthOrScanLink, async (req, res) => {
    const { registrationId } = req.params;

    let tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    if (!tickets.length) {
        const single = rowToTicket(stmt.tickets.byId.get(registrationId));
        if (single) tickets = [single];
    }

    if (!tickets.length) {
        log('checkin', `[ERR] FAILED — no ticket/registration found for id: ${registrationId}  by: ${req.session.userId}`);
        return res.status(404).json({ error: 'Not found' });
    }

    // This route had no per-event check at all, so any signed-in account could
    // check in a ticket for an event it has nothing to do with.
    if (!requestHasCapability(req, tickets[0].eventId, 'checkin')) {
        return res.status(403).json({ error: 'Not authorized to check in for this event' });
    }

    const checkinEvent = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
    setLogEvent(tickets[0].eventId);
    const now = new Date().toISOString();
    let checkedInCount = 0;
    const doCheckin = db.transaction(() => {
        for (const t of tickets) {
            const wasUsed = !!t.used_at;
            if (!wasUsed) {
                t.used_at = now;
                checkedInCount++;
            }
            if (checkinEvent?.allowReentry) {
                t.reentry_status = 'inside';
                if (!wasUsed) {
                    stmt.tickets.checkInReentry.run(now, now, t.id);
                } else {
                    stmt.tickets.reentryEnter.run(now, t.id);
                }
            } else if (!wasUsed) {
                stmt.tickets.checkIn.run(now, now, t.id);
            }
        }
    });
    doCheckin();

    if (checkedInCount === 0) {
        log('checkin', `[warn] Already checked in — regId: ${registrationId}  name: ${tickets[0]?.name}  event: ${checkinEvent?.name}  by: ${req.session.userId}`);
    } else {
        log('checkin', `[OK] Checked in ${checkedInCount}/${tickets.length} ticket(s) — regId: ${registrationId}  name: ${tickets[0]?.name}  event: ${checkinEvent?.name}  by: ${req.session.userId}`);
    }

    ticketStatusCache.clear();
    if (checkedInCount > 0) {
        logAudit(req, { eventId: checkinEvent?.id, action: 'checkin.manual', details: { registrationId, name: tickets[0]?.name, count: checkedInCount } });
    }
    res.json({ success: true });
    pushWalletIfChanged(tickets, checkinEvent).catch(() => { });
});

app.delete('/api/checkin/:registrationId', requireAuthOrScanLink, async (req, res) => {
    const { registrationId } = req.params;

    let tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    if (!tickets.length) {
        const single = rowToTicket(stmt.tickets.byId.get(registrationId));
        if (single) tickets = [single];
    }

    if (!tickets.length) return res.status(404).json({ error: 'Not found' });

    const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
    setLogEvent(tickets[0].eventId);
    if (!event || !requestHasCapability(req, event.id, 'undo_checkin')) {
        return res.status(403).json({ error: 'You do not have permission to undo check-ins for this event' });
    }

    const uncheckinNow = new Date().toISOString();
    let clearedCount = 0;
    const doUndo = db.transaction(() => {
        for (const t of tickets) {
            if (t.used_at) clearedCount++;
            t.used_at = null;
            t.reentry_status = null;
            t.updated_at = uncheckinNow;
            stmt.tickets.undoCheckIn.run(uncheckinNow, t.id);
        }
    });
    doUndo();

    log('uncheckin', `[undo] Cleared ${clearedCount} ticket(s) — regId: ${registrationId}  name: ${tickets[0]?.name}  event: ${event?.name}  by: ${req.session.userId}`);
    if (clearedCount > 0) {
        logAudit(req, { eventId: event?.id, action: 'checkin.undo', details: { registrationId, name: tickets[0]?.name, count: clearedCount } });
    }
    ticketStatusCache.clear();

    if (event?.displayToken) {
        const allT = stmt.tickets.byEventId.all(event.id);
        const payload = { type: 'scan', status: 'undo', name: tickets[0]?.name, registrationId, total: allT.length, scanned: allT.filter(t => t.used_at).length };
        broadcastToDisplayToken(event.displayToken, payload);
        for (const [pairToken, data] of scannerRegistry.entries()) {
            if (data.eventId === event.id) broadcastToPair(pairToken, payload);
        }
    }

    res.json({ success: true });
    pushWalletIfChanged(tickets, event).catch(() => { });
});

app.post('/api/validate', validateLimiter, async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Token is required' });

    const cleanToken = (token.startsWith('ticket:') ? token.split(':')[1] : token).trim();
    let ticket = rowToTicket(stmt.tickets.byToken.get(cleanToken));
    setLogEvent(ticket?.eventId || req.body?.eventId);

    // A group pass: one code for every event in a group. It stands for the
    // member's ticket in whichever event this scanner is set to (issued now if
    // they don't hold one yet), and from there it's an ordinary check-in.
    // Authorization is checked first, against the event being scanned for,
    // so an unauthorized caller can't make the server issue anything.
    let groupScan = null;
    if (!ticket && stmt.groupMembers.byToken.get(cleanToken)) {
        const scanEventId = req.body.eventId || scannerRegistry.get(req.body.pairToken)?.eventId || null;
        if (scanEventId && !scannerAuthorized(req, scanEventId)) {
            log('validate', `[ERR] UNAUTHORIZED group pass scan — event: ${scanEventId}  ip: ${getIP(req)}`);
            return res.status(401).json({ status: 'unauthorized', message: 'Sign in or use a valid scan link to check in tickets.' });
        }
        groupScan = resolveGroupPassScan(cleanToken, scanEventId);
        if (groupScan.error) {
            log('validate', `[ERR] GROUP PASS refused — member: ${groupScan.member.id}  event: ${scanEventId || '-'}  reason: ${groupScan.error}  ip: ${getIP(req)}`);
            return res.json({ status: 'invalid', message: groupScan.error, groupPass: true });
        }
        ticket = groupScan.ticket;
    }

    if (!ticket) {
        log('validate', `[ERR] INVALID token: ${cleanToken}  ip: ${getIP(req)}`);
        const pt = req.body.pairToken;
        if (pt) {
            const sd = scannerRegistry.get(pt);
            if (sd?.eventId) {
                const ev = rowToEvent(stmt.events.byId.get(sd.eventId));
                if (ev?.displayToken) {
                    const evT = stmt.tickets.byEventId.all(ev.id);
                    broadcastToDisplayToken(ev.displayToken, { type: 'scan', status: 'invalid', name: 'Unknown Ticket', total: evT.length, scanned: evT.filter(t => t.used_at).length });
                }
            }
        }
        return res.json({ status: 'invalid', message: 'Invalid ticket' });
    }

    // Require proof this caller is actually authorized to scan for this
    // ticket's event — a live session, a real scan-link token, or a real
    // display token. Checked before any ticket state is revealed or
    // mutated, so an unauthorized caller can't check someone in or even
    // learn the attendee's name/email.
    if (!scannerAuthorized(req, ticket.eventId)) {
        log('validate', `[ERR] UNAUTHORIZED scan attempt — ticket: ${ticket.id}  event: ${ticket.eventId}  ip: ${getIP(req)}`);
        return res.status(401).json({ status: 'unauthorized', message: 'Sign in or use a valid scan link to check in tickets.' });
    }

    // Security: a ticket is only ever valid for the event it was actually
    // issued for. Scanning clients pass the eventId the door staff selected
    // on their device — if it doesn't match the ticket's real event, reject
    // it as invalid rather than letting a ticket from event A validate at
    // event B. (Older, not-yet-updated scanner clients that don't send
    // eventId yet still fall through to the normal check below — this only
    // enforces once a caller actually tells us which event it's scanning for.)
    if (req.body.eventId && req.body.eventId !== ticket.eventId) {
        log('validate', `[ERR] WRONG EVENT — ticket: ${ticket.id}  ticketEvent: ${ticket.eventId}  scannedFor: ${req.body.eventId}  ip: ${getIP(req)}`);
        return res.json({ status: 'invalid', message: 'This ticket is not valid for this event' });
    }

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    const ticketFields = {
        name: ticket.name, firstName: ticket.firstName ?? null, lastName: ticket.lastName ?? null,
        email: ticket.email, customFields: ticket.customFields ?? null,
        ticketId: ticket.id, registrationId: ticket.registrationId,
        eventId: ticket.eventId, eventName: event ? event.name : null,
        ...(groupScan ? { groupPass: true, issuedAtDoor: !!groupScan.issuedAtDoor } : {}),
    };
    // The member's pass moves on once they're in (to the next event they
    // haven't attended). Deferred so it runs after this scan is written.
    if (ticket.groupMemberId) setImmediate(() => { try { refreshGroupPasses([ticket.groupMemberId]); } catch {} });

    // Checked before the used_at branch below since expiry only ever applies
    // to a ticket that was never redeemed — see isTicketExpired().
    if (isTicketExpired(ticket)) {
        log('validate', `[warn] EXPIRED — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event?.name}  expiredAt: ${ticket.expiredAt}  ip: ${getIP(req)}`);
        res.json({ status: 'expired', message: 'This ticket has expired', ...ticketFields });
        if (event) { const _t = stmt.tickets.byEventId.all(event.id); recordScan(req.body.pairToken, event, 'expired', ticket, _t); }
        return;
    }

    if (ticket.used_at) {
        if (event && event.allowReentry) {
            const currentStatus = ticket.reentry_status || 'inside';
            if (currentStatus === 'inside') {
                log('validate', `[exit] REENTRY EXIT PROMPT — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event?.name}  ip: ${getIP(req)}`);
                if (event?.displayToken) {
                    const _t = stmt.tickets.byEventId.all(event.id);
                    broadcastToDisplayToken(event.displayToken, { type: 'scan', status: 'reentry_exit', name: ticket.name, registrationId: ticket.registrationId, total: _t.length, scanned: _t.filter(t => t.used_at).length });
                }
                return res.json({ status: 'reentry_exit', message: 'Confirm check-out?', used_at: ticket.used_at, ...ticketFields });
            } else {
                const reentryAt = new Date().toISOString();
                ticket.reentry_status = 'inside';
                ticket.updated_at = reentryAt;
                stmt.tickets.reentryEnter.run(reentryAt, ticket.id);
                ticketStatusCache.clear();
                log('validate', `[OK] REENTRY ENTER — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event?.name}  ip: ${getIP(req)}`);
                res.json({ status: 'reentry_enter', message: `Welcome back to ${event ? event.name : 'the event'}!`, ...ticketFields });
                if (event) { const _t = stmt.tickets.byEventId.all(event.id); recordScan(req.body.pairToken, event, 'reentry_enter', ticket, _t); }
                pushWalletIfChanged([ticket], event).catch(() => { });
                return;
            }
        }
        log('validate', `[warn] ALREADY USED — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event?.name}  used_at: ${ticket.used_at}  ip: ${getIP(req)}`);
        res.json({ status: 'used', message: 'Ticket already used', used_at: ticket.used_at, ...ticketFields });
        if (event) { const _t = stmt.tickets.byEventId.all(event.id); recordScan(req.body.pairToken, event, 'used', ticket, _t); }
        return;
    }

    const validatedAt = new Date().toISOString();
    ticket.used_at = validatedAt;
    ticket.updated_at = validatedAt;
    if (event && event.allowReentry) {
        ticket.reentry_status = 'inside';
        stmt.tickets.checkInReentry.run(validatedAt, validatedAt, ticket.id);
    } else {
        stmt.tickets.checkIn.run(validatedAt, validatedAt, ticket.id);
    }
    ticketStatusCache.clear();

    log('validate', `[OK] VALID — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event?.name}  ip: ${getIP(req)}`);
    res.json({ status: 'valid', message: `Welcome to ${event ? event.name : 'the event'} !`, ...ticketFields });
    if (event) { const _t = stmt.tickets.byEventId.all(event.id); recordScan(req.body.pairToken, event, 'valid', ticket, _t); }
    pushWalletIfChanged([ticket], event).catch(() => { });
});

// Read-only ticket check — for external systems linked to a specific event
// (e.g. a shuttle app checking riders onto a bus with the same ticket they
// already have for the event). Never sets used_at and never gates on it —
// a ticket can be checked as many times as the rider boards. Only usable for
// events the organizer has explicitly opted in via shuttleLinkEnabled, and
// only within the linked event (the caller's eventId must match). This is
// deliberately a separate endpoint from /api/validate rather than a mode on
// it, so door check-in logic is never at risk from this feature.
app.post('/api/ticket-check', validateLimiter, (req, res) => {
    const { token, eventId } = req.body;
    if (!token || !eventId) return res.status(400).json({ error: 'token and eventId are required' });

    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event || !event.shuttleLinkEnabled) {
        return res.status(403).json({ error: 'This event is not enabled for external ticket checks' });
    }

    const cleanToken = (token.startsWith('ticket:') ? token.split(':')[1] : token).trim();
    const ticket = rowToTicket(stmt.tickets.byToken.get(cleanToken));
    setLogEvent(ticket?.eventId || eventId);

    if (!ticket || ticket.eventId !== eventId) {
        log('ticket-check', `[ERR] INVALID/WRONG EVENT — token: ${cleanToken}  eventId: ${eventId}  ip: ${getIP(req)}`);
        return res.json({ valid: false });
    }

    // Informational log only — never gates future checks
    try { stmt.ticketScans.insert.run(nanoid(), ticket.id, ticket.eventId, new Date().toISOString(), req.body.source || null); } catch {}

    log('ticket-check', `[OK] ticket: ${ticket.id}  name: ${ticket.name}  event: ${event.name}  ip: ${getIP(req)}`);
    res.json({
        valid: true,
        name: ticket.name, firstName: ticket.firstName ?? null,
        ticketId: ticket.id, registrationId: ticket.registrationId,
        eventId: ticket.eventId, eventName: event.name,
    });
});

// ── Event groups ───────────────────────────────────────────────────────────
// A group is a set of events (a season, a class series, a weekly meetup) that a
// person signs up for once. Each event in it stays an ordinary event, and each
// member holds an ordinary ticket in it with tickets.groupMemberId set, so
// capacity, the check-in list, offline backup and the audit log all work
// unchanged. What's new is the member's group pass: one QR code
// (groupMembers.token) that never changes. A scanner set to any event in the
// group resolves it to that member's ticket for that event — see
// resolveGroupPassScan(), called from /api/validate — and the pass itself
// (Wallet, the pass page, My Tickets) always shows the next event the person
// hasn't been checked into yet.
//
// Groups are free only: a paid event can't join one, and an event in a group
// can't be given a price. Managing a group is for its owner (and the admin);
// adding an event also needs manage_event on that event. Scanning stays
// authorized per event, exactly as before.

const GROUP_PASS_SWEEP_MS = Number(process.env.GROUP_PASS_SWEEP_MS) || 5 * 60 * 1000;

function rowToGroup(row) {
    if (!row) return null;
    return { ...row, registrationOpen: !!row.registrationOpen };
}

function isAdminUserId(userId) {
    const user = userId ? rowToUser(stmt.users.byId.get(userId)) : null;
    return !!(user && user.email === process.env.ADMIN_EMAIL);
}

function userCanManageGroup(userId, group) {
    return !!(group && userId && (group.userId === userId || isAdminUserId(userId)));
}

// Loads the group named in the URL and checks the caller may manage it;
// answers the request itself (and returns null) when not.
function managedGroupOr404(req, res) {
    const group = rowToGroup(stmt.eventGroups.byId.get(req.params.id));
    if (!group || !userCanManageGroup(req.session.userId, group)) {
        res.status(404).json({ error: 'Group not found' });
        return null;
    }
    return group;
}

function eventStartMs(event) {
    const t = event?.time ? Date.parse(event.time) : NaN;
    return Number.isNaN(t) ? null : t;
}

// The group's events, soonest first; undated events go last, in creation order.
function groupEventsSorted(groupId) {
    return stmt.groupLinks.eventsByGroupId.all(groupId).map(rowToEvent).sort((a, b) => {
        const ta = eventStartMs(a), tb = eventStartMs(b);
        if (ta === null || tb === null) {
            if (ta === null && tb === null) return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
            return ta === null ? 1 : -1;
        }
        return ta - tb;
    });
}

function splitName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return {
        firstName: parts.length > 1 ? parts.slice(0, -1).join(' ') : (parts[0] || ''),
        lastName: parts.length > 1 ? parts[parts.length - 1] : null,
    };
}

function looksLikeEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// Gives a member their ticket for one event in the group. Never issues a
// second one, and respects capacity through eventSeatUsage() like every other
// path that creates a ticket, so a group can't take a seat someone is holding.
// Returns { ticket, created } or { full: true }.
function issueGroupTicket(member, event) {
    const existing = stmt.groupLinks.ticketForMember.get(event.id, member.id);
    if (existing) return { ticket: rowToTicket(existing), created: false };
    // Someone who registered for this event on its own before it joined the
    // group (same email) already has a seat: link that ticket rather than
    // issuing a second one.
    if (member.email) {
        const loose = stmt.groupLinks.unlinkedTicketsByEventAndEmail.get(event.id, member.email.toLowerCase());
        if (loose) {
            stmt.groupLinks.setTicketMember.run(member.id, loose.id);
            ticketStatusCache.clear();
            return { ticket: rowToTicket({ ...loose, groupMemberId: member.id }), created: false, linked: true };
        }
    }
    if (event.capacity) {
        const usage = eventSeatUsage(event.id);
        if (usage && usage.taken >= usage.capacity) return { full: true };
    }
    const now = new Date().toISOString();
    const { firstName, lastName } = splitName(member.name);
    const t = {
        id: nanoid(8), token: nanoid(12), eventId: event.id, registrationId: nanoid(10),
        name: member.name, firstName, lastName, email: member.email || '', customFields: {},
        created_at: now, used_at: null, reentry_status: null, groupMemberId: member.id,
    };
    stmt.groupLinks.insertTicket.run(t.id, t.eventId, t.token, t.registrationId, t.name, t.firstName, t.lastName, t.email, '{}', now, member.id);
    ticketStatusCache.clear();
    return { ticket: t, created: true };
}

// Issues a member their ticket in every event of the group that hasn't ended.
function syncMemberTickets(member) {
    const out = { issued: 0, full: [] };
    for (const event of groupEventsSorted(member.groupId)) {
        if (eventHasEnded(event)) continue;
        const r = issueGroupTicket(member, event);
        if (r.full) out.full.push(event.name);
        else if (r.created || r.linked) out.issued++;
    }
    return out;
}

// Issues every member of the event's group a ticket in it. Members who don't
// fit under capacity are counted, not refused: they can still be admitted at
// the door if a seat frees up (see resolveGroupPassScan()).
function syncEventMembers(event) {
    const out = { issued: 0, alreadyHad: 0, full: 0 };
    if (!event.groupId) return out;
    for (const member of stmt.groupMembers.byGroupId.all(event.groupId)) {
        const r = issueGroupTicket(member, event);
        if (r.full) out.full++;
        else if (r.created || r.linked) out.issued++;
        else out.alreadyHad++;
    }
    return out;
}

// Creates a member and issues their tickets. Returns { member, existing } —
// an address already in the group gets its existing membership back.
function createGroupMember(group, { name, email, source }) {
    const cleanEmail = String(email || '').trim();
    const existing = cleanEmail ? stmt.groupMembers.byGroupAndEmail.get(group.id, cleanEmail.toLowerCase()) : null;
    if (existing) return { member: existing, existing: true, sync: syncMemberTickets(existing) };
    const now = new Date().toISOString();
    const cleanName = String(name || '').trim().slice(0, 200);
    const { firstName, lastName } = splitName(cleanName);
    const member = {
        id: nanoid(10), groupId: group.id, token: nanoid(16), name: cleanName, firstName, lastName,
        email: cleanEmail, source: source || 'manual', passKey: null, createdAt: now, updatedAt: now,
    };
    stmt.groupMembers.insert.run(member.id, member.groupId, member.token, member.name, member.firstName, member.lastName, member.email, member.source, null, now, now);
    return { member, existing: false, sync: syncMemberTickets(member) };
}

// Where a member's pass stands right now: the group's events, the member's
// ticket in each, and the event the pass should show. That is the soonest
// event that hasn't ended and that they haven't already been checked into
// (re-entry events stay current while they last); once nothing is left it's
// the most recent event, shown as checked in or not.
function groupPassState(member, now = Date.now()) {
    const events = groupEventsSorted(member.groupId);
    const tickets = new Map(stmt.groupLinks.ticketsForMember.all(member.id).map(rowToTicket).map(t => [t.eventId, t]));
    const upcoming = events.filter(e => !eventHasEnded(e, now));
    const done = e => { const t = tickets.get(e.id); return !!(t && t.used_at && !e.allowReentry); };
    const past = events.filter(e => eventHasEnded(e, now));
    const target = upcoming.find(e => !done(e)) || upcoming[0] || past[past.length - 1] || null;
    return { events, tickets, upcoming, target, targetTicket: target ? tickets.get(target.id) || null : null, finished: !upcoming.length };
}

// What the Wallet pass shows, as a short key: when it changes, the pass is
// re-served and Wallet is pushed.
function groupPassKey(member, group, state) {
    const e = state.target;
    const t = state.targetTicket;
    return crypto.createHash('sha256').update(JSON.stringify({
        v: PASS_TEMPLATE_VERSION, g: group?.name, n: member.name,
        e: e ? [e.id, e.name, e.time, e.endTime, e.color, e.imageUrl, JSON.stringify(e.location), e.allowReentry] : null,
        t: t ? [t.used_at, t.reentry_status] : null,
        u: state.upcoming.map(x => [x.id, x.name, x.time]),
    })).digest('hex').slice(0, 24);
}

// Recomputes members' passes and pushes Wallet for any whose content moved
// on (checked in, the event ended, the next event was edited).
function refreshGroupPasses(members) {
    const changed = [];
    const groups = new Map();
    for (const m of members) {
        const member = typeof m === 'string' ? stmt.groupMembers.byId.get(m) : m;
        if (!member) continue;
        if (!groups.has(member.groupId)) groups.set(member.groupId, stmt.eventGroups.byId.get(member.groupId));
        const key = groupPassKey(member, groups.get(member.groupId), groupPassState(member));
        if (key !== member.passKey) {
            stmt.groupMembers.setPassKey.run(key, new Date().toISOString(), member.id);
            changed.push(member.token);
        }
    }
    if (changed.length) pushWalletUpdate(changed).catch(() => { });
    return changed.length;
}

setInterval(() => {
    try { refreshGroupPasses(stmt.groupMembers.withWalletDevices.all()); }
    catch (err) { log('group-pass', `[ERR] Pass sweep failed: ${err.message}`); }
}, GROUP_PASS_SWEEP_MS);

// A scanned token that isn't a ticket may be a group pass. Resolves it to the
// member's ticket for the event the scanner is set to, issuing one on the spot
// (capacity permitting) when they don't hold one yet. The caller must already
// have checked the scanner is authorized for `eventId`. Returns null when the
// token isn't a group pass at all.
function resolveGroupPassScan(token, eventId, { issue = true } = {}) {
    const member = stmt.groupMembers.byToken.get(token);
    if (!member) return null;
    if (!eventId) return { member, error: 'This is a group pass. Choose which event you are scanning for, then scan again.' };
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event || event.groupId !== member.groupId) return { member, error: 'This group pass is not valid for this event' };
    const existing = stmt.groupLinks.ticketForMember.get(event.id, member.id);
    if (existing) return { member, event, ticket: rowToTicket(existing) };
    if (!issue) return { member, event, error: 'Not registered for this event' };
    const r = issueGroupTicket(member, event);
    if (r.full) return { member, event, error: `${event.name} is full` };
    if (r.created) log('group-pass', `[ticket] Issued at the door — member: ${member.id}  event: ${event.name} (${event.id})`);
    return { member, event, ticket: r.ticket, issuedAtDoor: !!r.created };
}

function groupPassUrl(member) {
    return `${BASE_URL}/g/${member.token}`;
}

async function sendGroupPassEmail(member, group) {
    if (!member.email) return false;
    const state = groupPassState(member);
    const accent = eventAccentHexFor({ color: group.color });
    const qrBuffer = await QRCode.toBuffer(`ticket:${member.token}`);
    const qrCid = `group-qr-${member.token}@tickets.willstechsupport.com`;
    const attachments = [{ cid: qrCid, content: qrBuffer, contentType: 'image/png', filename: 'group-pass-qr.png' }];
    const walletOn = !checkPassPrereqs() && state.events.length > 0;
    let walletHtml = '';
    if (walletOn) {
        const badgeCid = 'wallet-badge@tickets.willstechsupport.com';
        attachments.push({ cid: badgeCid, content: getWalletBadgeBuffer(), contentType: 'image/png', filename: 'add-to-apple-wallet.png' });
        walletHtml = `<p style="margin:16px 0 0;"><a href="${BASE_URL}/api/pass/${member.token}.pkpass" style="display:inline-block;text-decoration:none;"><img src="cid:${badgeCid}" alt="Add to Apple Wallet" width="141" height="44" style="display:block;width:141px;height:44px;margin:0 auto;"></a></p>`;
    }
    const eventRows = state.upcoming.map(e => {
        const when = formatEventDateRange(e);
        const where = eventLocationLine(e);
        return `<tr><td style="padding:8px 0;border-top:1px solid #f1f5f9;font-size:14px;color:#111;">
            <strong>${escEmailText(e.name)}</strong>
            ${when ? `<br><span style="color:#6b7280;font-size:13px;">${when}</span>` : ''}
            ${where ? `<br><span style="color:#6b7280;font-size:13px;">${escEmailText(where)}</span>` : ''}
        </td></tr>`;
    }).join('');
    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#fff;border-radius:14px;overflow:hidden;">
  <tr><td style="background:${accent};padding:20px 24px;color:${contrastTextColor(accent)};">
    <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;opacity:.85;">Group pass</p>
    <p style="margin:4px 0 0;font-size:22px;font-weight:700;">${escEmailText(group.name)}</p>
  </td></tr>
  <tr><td style="padding:24px;">
    <p style="margin:0 0 12px;font-size:15px;color:#111;">Hi ${escEmailText(member.firstName || member.name || 'there')},</p>
    <p style="margin:0 0 20px;font-size:15px;color:#374151;line-height:1.5;">This one code gets you into every event in <strong>${escEmailText(group.name)}</strong>. Show it at the door each time; it always stays the same.</p>
    <div style="text-align:center;border:1px solid #e5e7eb;border-radius:12px;padding:20px;">
      <p style="margin:0 0 12px;font-size:15px;font-weight:600;color:#111;">${escEmailText(member.name)}</p>
      <img src="cid:${qrCid}" alt="Group pass QR code" width="200" height="200" style="width:200px;height:200px;display:block;margin:0 auto;">
      ${walletHtml}
      <p style="margin:16px 0 0;font-size:14px;"><a href="${groupPassUrl(member)}" style="color:${accent};font-weight:600;">Open your pass and schedule</a></p>
    </div>
    ${eventRows ? `<p style="margin:24px 0 4px;font-size:13px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;">Upcoming events</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${eventRows}</table>` : ''}
  </td></tr>
</table>
</td></tr></table></body></html>`;
    await sendEmail({
        to: member.email,
        fromName: `Tickets - ${group.name}`,
        replyTo: REPLY_TO_EMAIL,
        subject: `Your group pass for ${group.name}`,
        html,
        attachments,
    });
    return true;
}

function sendGroupPassEmailQuietly(member, group) {
    if (!process.env.SES_FROM || !process.env.AWS_ACCESS_KEY_ID) return;
    sendGroupPassEmail(member, group).catch(err => {
        log('group-pass', `[ERR] Pass email failed — member: ${member.id}  err: ${err.message}`);
    });
}

function publicGroupEvent(e) {
    return {
        id: e.id, name: e.name, time: e.time || null, endTime: e.endTime || null,
        location: eventLocationLine(e) || null, color: eventAccentHexFor(e),
        timezone: eventTimeZone(e), ended: eventHasEnded(e),
    };
}

// Per-member attendance across the group's events, best attenders first. An
// event "counts" toward the possible total once it has started.
function groupLeaderboard(group) {
    const events = groupEventsSorted(group.id);
    const now = Date.now();
    const started = new Set(events.filter(e => { const s = eventStartMs(e); return eventHasEnded(e, now) || (s !== null && s <= now); }).map(e => e.id));
    const eventIds = new Set(events.map(e => e.id));
    const byMember = new Map();
    for (const t of stmt.groupLinks.ticketsForGroup.all(group.id)) {
        if (!eventIds.has(t.eventId)) continue;
        if (!byMember.has(t.groupMemberId)) byMember.set(t.groupMemberId, new Map());
        byMember.get(t.groupMemberId).set(t.eventId, t);
    }
    const rows = stmt.groupMembers.byGroupId.all(group.id).map(m => {
        const mine = byMember.get(m.id) || new Map();
        const attendedIds = events.filter(e => mine.get(e.id)?.used_at).map(e => e.id);
        const lastAt = attendedIds.map(id => mine.get(id).used_at).sort().pop() || null;
        return {
            memberId: m.id, name: m.name, email: m.email, joinedAt: m.createdAt,
            attended: attendedIds.length,
            registered: mine.size,
            possible: started.size,
            rate: started.size ? Math.round((attendedIds.length / started.size) * 100) : null,
            lastCheckIn: lastAt,
            attendedEventIds: attendedIds,
        };
    });
    rows.sort((a, b) => b.attended - a.attended || String(a.name || '').localeCompare(String(b.name || '')));
    // Competition ranking: equal attendance shares a rank.
    let rank = 0, prev = null;
    rows.forEach((r, i) => { if (r.attended !== prev) { rank = i + 1; prev = r.attended; } r.rank = rank; });
    return { events: events.map(e => ({ ...publicGroupEvent(e), started: started.has(e.id) })), rows };
}

function groupSummary(group) {
    const events = groupEventsSorted(group.id);
    const next = events.find(e => !eventHasEnded(e)) || null;
    return {
        id: group.id, name: group.name, description: group.description || '', color: group.color || null,
        registrationOpen: group.registrationOpen, createdAt: group.createdAt,
        eventCount: events.length, memberCount: stmt.groupMembers.countByGroupId.get(group.id)?.cnt ?? 0,
        nextEvent: next ? publicGroupEvent(next) : null,
    };
}

// Puts an event into a group. Returns an error string, or null.
function addEventToGroup(req, group, event, { addMembers = false, importAttendees = false } = {}) {
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return 'You need permission to manage that event to add it to a group';
    if (event.groupId && event.groupId !== group.id) return 'That event is already in another group';
    if (event.ticketPrice > 0) return 'Paid events cannot be in a group yet. Groups are for free events.';
    stmt.groupLinks.setEventGroup.run(group.id, event.id);
    event.groupId = group.id;
    let imported = 0;
    if (importAttendees) {
        for (const t of stmt.groupLinks.unlinkedTicketsByEvent.all(event.id)) {
            if (!looksLikeEmail(t.email)) continue;
            // Links this ticket to the new member (or an existing one with
            // the same address) and issues their other events.
            const { existing } = createGroupMember(group, { name: t.name, email: t.email, source: 'import' });
            if (!existing) imported++;
        }
    }
    const sync = addMembers ? syncEventMembers(event) : { issued: 0, alreadyHad: 0, full: 0 };
    // Link tickets of existing members who registered for this event on their own.
    if (!addMembers) {
        for (const m of stmt.groupMembers.byGroupId.all(group.id)) {
            if (!m.email || stmt.groupLinks.ticketForMember.get(event.id, m.id)) continue;
            const loose = stmt.groupLinks.unlinkedTicketsByEventAndEmail.get(event.id, m.email.toLowerCase());
            if (loose) stmt.groupLinks.setTicketMember.run(m.id, loose.id);
        }
    }
    logAudit(req, { eventId: event.id, action: 'group.eventAdded', details: { groupId: group.id, groupName: group.name, ...sync, imported } });
    return { sync, imported };
}

// ── Organiser routes ──

app.get('/api/groups', requireAuth, (req, res) => {
    res.json(stmt.eventGroups.byUserId.all(req.session.userId).map(rowToGroup).map(groupSummary));
});

app.post('/api/groups', requireAuth, (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'Group name is required' });
    const now = new Date().toISOString();
    const id = nanoid(10);
    stmt.eventGroups.insert.run(id, req.session.userId, name, String(req.body.description || '').trim().slice(0, 1000) || null,
        req.body.color || null, req.body.registrationOpen === false ? 0 : 1, now, now);
    logAudit(req, { action: 'group.created', details: { groupId: id, name } });
    res.json({ success: true, group: groupSummary(rowToGroup(stmt.eventGroups.byId.get(id))) });
});

app.get('/api/group/:id', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const events = groupEventsSorted(group.id).map(e => {
        const tickets = stmt.tickets.byEventId.all(e.id);
        return {
            ...publicGroupEvent(e), capacity: e.capacity || null,
            ticketCount: tickets.length,
            checkedIn: tickets.filter(t => t.used_at).length,
            memberTickets: tickets.filter(t => t.groupMemberId).length,
            canManage: userHasEventCapability(req.session.userId, e.id, 'manage_event'),
        };
    });
    res.json({ group: groupSummary(group), events, registrationUrl: `${BASE_URL}/group-register.html?g=${group.id}`, scannerUrl: `${BASE_URL}/scanner.html?group=${group.id}` });
});

app.put('/api/group/:id', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const name = req.body.name !== undefined ? String(req.body.name).trim().slice(0, 120) : group.name;
    if (!name) return res.status(400).json({ error: 'Group name is required' });
    const description = req.body.description !== undefined ? (String(req.body.description).trim().slice(0, 1000) || null) : group.description;
    const color = req.body.color !== undefined ? (req.body.color || null) : group.color;
    const open = req.body.registrationOpen !== undefined ? !!req.body.registrationOpen : group.registrationOpen;
    stmt.eventGroups.update.run(name, description, color, open ? 1 : 0, new Date().toISOString(), group.id);
    logAudit(req, { action: 'group.updated', details: { groupId: group.id, name } });
    res.json({ success: true, group: groupSummary(rowToGroup(stmt.eventGroups.byId.get(group.id))) });
});

// Deleting a group removes the group and its members' passes. The events and
// every ticket in them stay exactly as they are: they're ordinary events again.
function deleteGroup(group) {
    const members = stmt.groupMembers.byGroupId.all(group.id);
    db.transaction(() => {
        for (const m of members) stmt.groupLinks.unlinkMemberTickets.run(m.id);
        stmt.groupMembers.deleteByGroupId.run(group.id);
        stmt.groupLinks.clearGroupFromEvents.run(group.id);
        stmt.eventGroups.deleteById.run(group.id);
    })();
    voidGroupPasses(members, group);
}

function voidGroupPasses(members, group) {
    if (!members.length) return;
    voidWalletTickets(members.map(m => ({ token: m.token, id: m.id, name: m.name, eventId: `group:${group.id}` })),
        { name: group.name, color: group.color });
}

app.delete('/api/group/:id', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    deleteGroup(group);
    logAudit(req, { action: 'group.deleted', details: { groupId: group.id, name: group.name } });
    res.json({ success: true });
});

app.post('/api/group/:id/events', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const event = rowToEvent(stmt.events.byId.get(req.body.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const r = addEventToGroup(req, group, event, { addMembers: !!req.body.addMembers, importAttendees: !!req.body.importAttendees });
    if (typeof r === 'string') return res.status(event.groupId && event.groupId !== group.id ? 409 : 400).json({ error: r });
    refreshGroupPasses(stmt.groupMembers.byGroupId.all(group.id));
    res.json({ success: true, ...r });
});

app.post('/api/group/:id/events/:eventId/add-members', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const event = rowToEvent(stmt.events.byId.get(req.params.eventId));
    if (!event || event.groupId !== group.id) return res.status(404).json({ error: 'Event not found in this group' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_tickets')) return res.status(403).json({ error: 'Not authorized to issue tickets for that event' });
    const sync = syncEventMembers(event);
    logAudit(req, { eventId: event.id, action: 'group.membersAdded', details: { groupId: group.id, ...sync } });
    refreshGroupPasses(stmt.groupMembers.byGroupId.all(group.id));
    res.json({ success: true, sync });
});

app.delete('/api/group/:id/events/:eventId', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const event = rowToEvent(stmt.events.byId.get(req.params.eventId));
    if (!event || event.groupId !== group.id) return res.status(404).json({ error: 'Event not found in this group' });
    // Tickets keep their groupMemberId, so putting the event back reconnects
    // them; while it's out, group passes simply don't scan there.
    stmt.groupLinks.setEventGroup.run(null, event.id);
    logAudit(req, { eventId: event.id, action: 'group.eventRemoved', details: { groupId: group.id, groupName: group.name } });
    refreshGroupPasses(stmt.groupMembers.byGroupId.all(group.id));
    res.json({ success: true });
});

app.get('/api/group/:id/members', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const board = groupLeaderboard(group);
    res.json({ members: board.rows, events: board.events });
});

app.post('/api/group/:id/members', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim();
    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (email && !looksLikeEmail(email)) return res.status(400).json({ error: 'That email address does not look right' });
    const { member, existing, sync } = createGroupMember(group, { name, email, source: 'manual' });
    if (existing) return res.status(409).json({ error: 'Someone with that email is already in this group', memberId: member.id });
    logAudit(req, { action: 'group.memberAdded', details: { groupId: group.id, memberId: member.id, name, issued: sync.issued } });
    refreshGroupPasses([member.id]);
    if (email && req.body.sendEmail !== false) sendGroupPassEmailQuietly(stmt.groupMembers.byId.get(member.id), group);
    res.json({ success: true, member: { id: member.id, name: member.name, email: member.email }, sync });
});

app.put('/api/group/:id/members/:memberId', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const member = stmt.groupMembers.byId.get(req.params.memberId);
    if (!member || member.groupId !== group.id) return res.status(404).json({ error: 'Member not found' });
    const name = req.body.name !== undefined ? String(req.body.name).trim().slice(0, 200) : member.name;
    const email = req.body.email !== undefined ? String(req.body.email).trim() : member.email;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (email && !looksLikeEmail(email)) return res.status(400).json({ error: 'That email address does not look right' });
    const clash = email ? stmt.groupMembers.byGroupAndEmail.get(group.id, email.toLowerCase()) : null;
    if (clash && clash.id !== member.id) return res.status(409).json({ error: 'Someone with that email is already in this group' });
    const { firstName, lastName } = splitName(name);
    const now = new Date().toISOString();
    db.transaction(() => {
        stmt.groupMembers.updateInfo.run(name, firstName, lastName, email, now, member.id);
        stmt.groupLinks.updateTicketHolder.run(name, firstName, lastName, email, now, member.id);
    })();
    ticketStatusCache.clear();
    logAudit(req, { action: 'group.memberUpdated', details: { groupId: group.id, memberId: member.id } });
    refreshGroupPasses([member.id]);
    res.json({ success: true });
});

// Removing a member takes back their unused tickets for events still to come
// (so the seats free up) and keeps the rest, unlinked, as the record of what
// they attended. Their pass stops scanning at once.
app.delete('/api/group/:id/members/:memberId', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const member = stmt.groupMembers.byId.get(req.params.memberId);
    if (!member || member.groupId !== group.id) return res.status(404).json({ error: 'Member not found' });
    const removed = [];
    db.transaction(() => {
        for (const t of stmt.groupLinks.ticketsForMember.all(member.id).map(rowToTicket)) {
            const event = rowToEvent(stmt.events.byId.get(t.eventId));
            if (event && !t.used_at && !eventHasEnded(event)) {
                stmt.tickets.deleteById.run(t.id);
                removed.push({ t, event });
            }
        }
        stmt.groupLinks.unlinkMemberTickets.run(member.id);
        stmt.groupMembers.deleteById.run(member.id);
    })();
    ticketStatusCache.clear();
    voidGroupPasses([member], group);
    logAudit(req, { action: 'group.memberRemoved', details: { groupId: group.id, memberId: member.id, name: member.name, ticketsRemoved: removed.length } });
    res.json({ success: true, ticketsRemoved: removed.length });
});

app.post('/api/group/:id/members/:memberId/resend', requireAuth, async (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const member = stmt.groupMembers.byId.get(req.params.memberId);
    if (!member || member.groupId !== group.id) return res.status(404).json({ error: 'Member not found' });
    if (!member.email) return res.status(400).json({ error: 'This member has no email address' });
    try {
        await sendGroupPassEmail(member, group);
        logAudit(req, { action: 'group.passResent', details: { groupId: group.id, memberId: member.id } });
        res.json({ success: true });
    } catch (err) {
        log('group-pass', `[ERR] Resend failed — member: ${member.id}  err: ${err.message}`);
        res.status(500).json({ error: 'Could not send the email' });
    }
});

app.get('/api/group/:id/leaderboard', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    res.json({ group: groupSummary(group), ...groupLeaderboard(group) });
});

app.get('/api/group/:id/leaderboard.csv', requireAuth, (req, res) => {
    const group = managedGroupOr404(req, res);
    if (!group) return;
    const { events, rows } = groupLeaderboard(group);
    const esc = v => {
        let s = String(v ?? '');
        // Keep a spreadsheet from reading a name as a formula.
        if (/^[=+\-@]/.test(s)) s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
    };
    const header = ['Rank', 'Name', 'Email', 'Events attended', 'Events so far', 'Attendance %', 'Last check-in', ...events.map(e => e.name)];
    const lines = [header.map(esc).join(',')];
    const tz = events[0]?.timezone;
    for (const r of rows) {
        const attended = new Set(r.attendedEventIds);
        lines.push([
            r.rank, r.name, r.email, r.attended, r.possible, r.rate === null ? '' : r.rate,
            r.lastCheckIn ? new Date(r.lastCheckIn).toLocaleString('en-US', tz ? { timeZone: tz } : undefined) : '',
            ...events.map(e => attended.has(e.id) ? 'Yes' : ''),
        ].map(esc).join(','));
    }
    const safeName = (group.name || 'group').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'group';
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-attendance.csv"`);
    res.send(lines.join('\r\n'));
});

// ── Public routes ──

app.get('/api/group/:id/public', (req, res) => {
    const group = rowToGroup(stmt.eventGroups.byId.get(req.params.id));
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const events = groupEventsSorted(group.id).filter(e => !eventHasEnded(e)).map(publicGroupEvent);
    res.json({ id: group.id, name: group.name, description: group.description || '', color: group.color || null, registrationOpen: group.registrationOpen, events });
});

app.post('/api/group/:id/register', publicWriteLimiter, async (req, res) => {
    const group = rowToGroup(stmt.eventGroups.byId.get(req.params.id));
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.registrationOpen) return res.status(403).json({ error: 'Sign-up is closed for this group' });
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim();
    if (!name || !email) return res.status(400).json({ error: 'Name and email are required' });
    if (!looksLikeEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
    const { member, existing, sync } = createGroupMember(group, { name, email, source: 'public' });
    if (existing) {
        // Never hand the pass to whoever typed the address: send it to the
        // address instead, which is where it already went the first time.
        sendGroupPassEmailQuietly(member, group);
        return res.json({ success: true, alreadyRegistered: true });
    }
    logAudit(req, { action: 'group.registered', details: { groupId: group.id, memberId: member.id, issued: sync.issued } });
    refreshGroupPasses([member.id]);
    sendGroupPassEmailQuietly(stmt.groupMembers.byId.get(member.id), group);
    res.json({ success: true, token: member.token, passUrl: `/g/${member.token}`, full: sync.full });
});

app.get('/g/:token', (req, res) => {
    res.redirect(302, `/group-pass.html?t=${encodeURIComponent(req.params.token)}`);
});

// The pass page's data. The token is the pass itself (the same bearer
// credential that's in the QR), so returning it grants nothing new.
function groupPassPayload(member) {
    const group = rowToGroup(stmt.eventGroups.byId.get(member.groupId));
    if (!group) return null;
    const state = groupPassState(member);
    return {
        token: member.token,
        name: member.name,
        group: { id: group.id, name: group.name, description: group.description || '', color: group.color || null },
        walletAvailable: !checkPassPrereqs() && state.events.length > 0,
        current: state.target ? {
            ...publicGroupEvent(state.target),
            checkedIn: !!state.targetTicket?.used_at,
        } : null,
        finished: state.finished,
        events: state.events.map(e => ({
            ...publicGroupEvent(e),
            attended: !!state.tickets.get(e.id)?.used_at,
            hasTicket: state.tickets.has(e.id),
        })),
        attendedCount: state.events.filter(e => state.tickets.get(e.id)?.used_at).length,
    };
}

app.get('/api/group-pass/:token', (req, res) => {
    const member = stmt.groupMembers.byToken.get(String(req.params.token || ''));
    const payload = member && groupPassPayload(member);
    if (!payload) return res.status(404).json({ error: 'Pass not found' });
    res.json(payload);
});

// Builds the Wallet pass for a member: the ordinary ticket pass, drawn for the
// event the pass currently points at, but carrying the member's own serial,
// auth token and QR. It's never voided and doesn't expire before the group's
// last event, so it carries on to the next event rather than dying after one.
async function generateGroupPassBuffer(member) {
    const group = rowToGroup(stmt.eventGroups.byId.get(member.groupId));
    const state = groupPassState(member);
    if (!group || !state.target) return null;
    const t = state.targetTicket;
    const ticketLike = {
        id: member.id, token: member.token, name: member.name, customFields: {},
        used_at: t?.used_at || null, reentry_status: t?.reentry_status || null, expiredAt: null,
    };
    let expiresAt = null;
    const ends = state.events.map(e => {
        const end = e.endTime ? Date.parse(e.endTime) : eventStartMs(e);
        return Number.isFinite(end) ? end : null;
    });
    if (state.upcoming.some(e => eventStartMs(e) === null)) expiresAt = new Date(Date.now() + 365 * 86400000);
    else if (ends.some(x => x !== null)) expiresAt = new Date(Math.max(...ends.filter(x => x !== null)) + 24 * 3600000);
    const later = state.upcoming.filter(e => e.id !== state.target.id);
    return generatePassBuffer(ticketLike, state.target, {
        group: true,
        serialNumber: member.token,
        authToken: member.id + member.token,
        expiresAt,
        groupName: group.name,
        policy: `This group pass gets you into each event in ${group.name}. It always shows your next event and its code never changes.`,
        extraBackFields: [{ key: 'group_name', label: 'GROUP', value: group.name }, ...(later.length ? [{
            key: 'group_upcoming', label: 'ALSO COMING UP',
            value: later.slice(0, 10).map(e => `${e.name}${formatEventDateRange(e) ? ` - ${String(formatEventDateRange(e)).replace(/&ndash;/g, '-')}` : ''}`).join('\n'),
        }] : [])],
    });
}

// ── Offline backup ─────────────────────────────────────────────────────────
// A scanner with offlineBackupEnabled on keeps this snapshot locally and
// answers from it when /api/validate doesn't come back in time. Tokens are
// sent as sha256 hashes only: the device can recognise a ticket it scans, but
// a lost phone (or anyone reading its storage) can't turn the copy back into
// working QR codes. Email is left out for the same reason — the door needs a
// name, not a mailing list. POST, not GET, so the scan-link token can ride in
// the body the same way it does for /api/validate; display tokens are not
// accepted — a door display has no business holding the guest list.
function offlineTokenHash(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

app.post('/api/event/:id/offline-snapshot', validateLimiter, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!scannerAuthorized(req, event.id, { allowDisplayToken: false })) {
        return res.status(401).json({ error: 'Sign in or use a valid scan link to download the offline copy.' });
    }
    if (!event.offlineBackupEnabled) return res.status(403).json({ error: 'Offline backup is not enabled for this event', offlineBackupEnabled: false });
    // A group member scans with their group pass, not this event's ticket
    // token (which they were never sent), so their entry is keyed on that.
    const passTokens = new Map(event.groupId ? stmt.groupMembers.byGroupId.all(event.groupId).map(m => [m.id, m.token]) : []);
    const tickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket).map(t => ({
        h: offlineTokenHash(passTokens.get(t.groupMemberId) || t.token),
        id: t.id,
        registrationId: t.registrationId,
        name: t.name,
        firstName: t.firstName ?? null,
        lastName: t.lastName ?? null,
        customFields: t.customFields ?? null,
        usedAt: t.used_at || null,
        reentryStatus: t.reentry_status || null,
        expired: isTicketExpired(t),
    }));
    res.json({
        eventId: event.id,
        eventName: event.name,
        allowReentry: event.allowReentry,
        offlineFallbackMs: event.offlineFallbackMs,
        generatedAt: new Date().toISOString(),
        tickets,
    });
});

// Replays check-ins a scanner made against its offline copy. Each scan is
// final once it has a result here — the device drops it from its queue
// whatever the answer — so this never errors per item, it reports:
//   applied       checked in now, stamped with the time it actually happened
//   already_used  someone else got there first (another device, online or
//                 off) — the person was let in twice; logged, nothing to undo
//   expired       the ticket was expired before the device scanned it
//   invalid       not a ticket for this event
// A retry of a scan that already landed (the reply was lost on the way back)
// finds used_at equal to the time it would have written and reports
// `applied` again rather than a false double-entry.
const OFFLINE_SYNC_MAX = 500;
const OFFLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

app.post('/api/event/:id/offline-sync', validateLimiter, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!scannerAuthorized(req, event.id, { allowDisplayToken: false })) {
        return res.status(401).json({ error: 'Sign in or use a valid scan link to sync offline check-ins.' });
    }
    const scans = Array.isArray(req.body.scans) ? req.body.scans.slice(0, OFFLINE_SYNC_MAX) : [];
    const pairToken = req.body.pairToken || null;
    const now = Date.now();
    const results = [];
    const applied = [];
    const counts = { applied: 0, already_used: 0, expired: 0, invalid: 0 };

    for (const scan of scans) {
        const id = String(scan?.id || '');
        const raw = String(scan?.token || '');
        const cleanToken = (raw.startsWith('ticket:') ? raw.split(':')[1] : raw).trim();
        let ticket = cleanToken ? rowToTicket(stmt.tickets.byToken.get(cleanToken)) : null;
        // A group pass scanned offline: the member's ticket for this event, if
        // they held one (the offline copy only ever knew those).
        if (!ticket && cleanToken) ticket = resolveGroupPassScan(cleanToken, event.id, { issue: false })?.ticket || null;
        // A device clock can be wrong; never stamp the future, and don't
        // trust anything older than a week.
        const t = Date.parse(scan?.scannedAt);
        const scannedAt = new Date(Number.isFinite(t) && t <= now + 60000 && now - t < OFFLINE_MAX_AGE_MS ? Math.min(t, now) : now).toISOString();
        let result;
        if (!ticket || ticket.eventId !== event.id) {
            result = 'invalid';
        } else if (scan.kind === 'reentry_enter') {
            if (ticket.used_at && event.allowReentry && ticket.reentry_status === 'outside') {
                stmt.tickets.reentryEnter.run(scannedAt, ticket.id);
                ticket.reentry_status = 'inside';
                applied.push({ ticket, status: 'reentry_enter' });
                result = 'applied';
            } else {
                // Already back inside — fine either way, nothing to change.
                result = ticket.used_at ? 'applied' : 'invalid';
            }
        } else if (ticket.used_at) {
            result = ticket.used_at === scannedAt ? 'applied' : 'already_used';
        } else if (isTicketExpired(ticket)) {
            result = 'expired';
        } else {
            if (event.allowReentry) stmt.tickets.checkInReentry.run(scannedAt, scannedAt, ticket.id);
            else stmt.tickets.checkIn.run(scannedAt, scannedAt, ticket.id);
            ticket.used_at = scannedAt;
            ticket.updated_at = scannedAt;
            if (event.allowReentry) ticket.reentry_status = 'inside';
            applied.push({ ticket, status: 'valid' });
            result = 'applied';
        }
        counts[result]++;
        results.push({ id, result, usedAt: ticket?.used_at || null });
        if (result === 'already_used') {
            log('offline-sync', `[warn] DOUBLE ENTRY — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event.name}  usedAt: ${ticket.used_at}  offlineScanAt: ${scannedAt}`);
        }
    }

    if (applied.length) {
        ticketStatusCache.clear();
        const all = stmt.tickets.byEventId.all(event.id);
        for (const { ticket, status } of applied) recordScan(pairToken, event, status, ticket, all);
        pushWalletIfChanged(applied.map(a => a.ticket), event).catch(() => { });
        const memberIds = applied.map(a => a.ticket.groupMemberId).filter(Boolean);
        if (memberIds.length) refreshGroupPasses(memberIds);
    }
    if (scans.length) {
        log('offline-sync', `[OK] event: ${event.name}  pair: ${pairToken || '-'}  ${JSON.stringify(counts)}  ip: ${getIP(req)}`);
        logAudit(req, { eventId: event.id, action: 'checkin.offlineSync', details: { ...counts, pairToken } });
    }
    res.json({ results, counts });
});

// Create a no-login scanner link for one event. Anyone with the link can
// scan/check in tickets for exactly this event (nothing else) — no account
// needed. Multiple links per event so each staffer/device can be named and
// revoked independently instead of everyone sharing one credential.
app.post('/api/event/:id/scanner-links', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    const label = (req.body.label || '').trim();
    const link = { id: nanoid(10), eventId: event.id, token: nanoid(24), label, createdBy: req.session.userId, createdAt: new Date().toISOString() };
    stmt.scannerLinks.insert.run(link.id, link.eventId, link.token, link.label, link.createdBy, link.createdAt);
    logAudit(req, { eventId: event.id, action: 'scannerlink.created', details: { label } });
    res.json({ success: true, link: { ...link, url: `${BASE_URL}/scan/${link.token}` } });
});

// Auto-creates a first link so a brand-new event always has something to
// show on the dashboard immediately — same lazy-init pattern as displayToken.
app.get('/api/event/:id/scanner-links', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventAccess(req.session.userId, event.id)) return res.status(403).json({ error: 'Forbidden' });
    if (!stmt.scannerLinks.byEventId.all(event.id).length) {
        const link = { id: nanoid(10), eventId: event.id, token: nanoid(24), label: '', createdBy: req.session.userId, createdAt: new Date().toISOString() };
        stmt.scannerLinks.insert.run(link.id, link.eventId, link.token, link.label, link.createdBy, link.createdAt);
    }
    const links = stmt.scannerLinks.byEventId.all(event.id).map(l => ({ ...l, url: `${BASE_URL}/scan/${l.token}` }));
    res.json(links);
});

// QR code PNG for a scan link — lets any phone's regular camera app open it
app.get('/api/scanner-links/:id/qr', requireAuth, async (req, res) => {
    const link = stmt.scannerLinks.byId.get(req.params.id);
    if (!link) return res.status(404).json({ error: 'Link not found' });
    if (!userHasEventAccess(req.session.userId, link.eventId)) return res.status(403).json({ error: 'Forbidden' });
    const url = `${BASE_URL}/scan/${link.token}`;
    try {
        const png = await QRCode.toBuffer(url, { width: 400, margin: 2 });
        res.set('Content-Type', 'image/png').set('Cache-Control', 'no-cache').send(png);
    } catch (err) {
        res.status(500).json({ error: 'QR generation failed' });
    }
});

app.delete('/api/scanner-links/:id', requireAuth, (req, res) => {
    const link = stmt.scannerLinks.byId.get(req.params.id);
    if (!link) return res.status(404).json({ error: 'Link not found' });
    if (!userHasEventCapability(req.session.userId, link.eventId, 'manage_event')) return res.status(403).json({ error: 'Forbidden' });
    stmt.scannerLinks.deleteById.run(link.id);
    logAudit(req, { eventId: link.eventId, action: 'scannerlink.revoked', details: { label: link.label } });
    res.json({ success: true });
});

// PUBLIC: resolve a scan link to its event — no auth required, this is the
// whole point. Scanning itself (/api/validate, /api/checkout) already works
// without a session; this endpoint's job is telling the device which event
// to lock to. If the request DOES carry a valid session (the person opening
// the link happens to be signed in), also grant that account standing
// "scanner" access to the event, so it shows up in Your Events from now on
// instead of only being locked in for this one device/session.
app.get('/api/scanner-links/:token', (req, res) => {
    const link = stmt.scannerLinks.byToken.get(req.params.token);
    if (!link) return res.status(404).json({ error: 'Invalid or revoked scan link' });
    const event = rowToEvent(stmt.events.byId.get(link.eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    stmt.scannerLinks.touchLastUsed.run(new Date().toISOString(), link.id);
    if (req.session.userId && req.session.userId !== event.userId) {
        stmt.scannerAccess.insert.run(nanoid(10), req.session.userId, event.id, new Date().toISOString());
    } else if (!req.session.userId) {
        // Scope this session to the one event behind the link, so the rest of
        // the scanner (check-in list, undo, door display) works without a
        // login instead of only /api/validate.
        req.session.scanLink = { token: link.token, eventId: event.id };
    }
    res.json({
        eventId: event.id,
        eventName: event.name,
        color: event.color,
        allowReentry: event.allowReentry,
        scanResultDurationMs: event.scanResultDurationMs,
        roomChatEnabled: event.roomChatEnabled,
        offlineBackupEnabled: event.offlineBackupEnabled,
        offlineFallbackMs: event.offlineFallbackMs,
        linkLabel: link.label || '',
        capabilities: req.session.userId
            ? userEventCapabilities(req.session.userId, event.id)
            : scanLinkCapabilities(event),
    });
});

// Hand back the scan link — used when door staff leave scan-link mode, so the
// scoped grant doesn't linger on the session.
app.post('/api/scan-link/exit', (req, res) => {
    if (req.session) req.session.scanLink = null;
    res.json({ success: true });
});

// fresh=1 rides along on every scan link, including ones already printed on a
// QR code or shared months ago — adding it here rather than to the emitted URL
// means the link people copy stays clean and old links get it for free. It is
// a no-op for a client already on a self-updating worker (see sw-register.js);
// it only does anything for one still stuck on the old cache-first build.
app.get('/scan/:token', (req, res) => {
    res.redirect(`/scanner.html?scanToken=${encodeURIComponent(req.params.token)}&fresh=1`);
});

// Confirm reentry check-out — no session required (scanner/display support
// no-login access via scan links and display tokens), but scannerAuthorized
// below still requires proof of one of those, same as /api/validate.
app.post('/api/checkout', async (req, res) => {
    const { token, registrationId, pairToken } = req.body;
    if (!token && !registrationId) return res.status(400).json({ error: 'Token or registrationId is required' });

    let ticket;
    if (token) {
        const cleanToken = (token.startsWith('ticket:') ? token.split(':')[1] : token).trim();
        ticket = rowToTicket(stmt.tickets.byToken.get(cleanToken));
    } else {
        ticket = rowToTicket(stmt.tickets.firstByRegistrationId.get(registrationId));
    }
    if (!ticket) return res.json({ status: 'invalid', message: 'Invalid ticket' });

    if (!scannerAuthorized(req, ticket.eventId)) {
        log('checkout', `[ERR] UNAUTHORIZED checkout attempt — ticket: ${ticket.id}  event: ${ticket.eventId}  ip: ${getIP(req)}`);
        return res.status(401).json({ status: 'unauthorized', message: 'Sign in or use a valid scan link to check out.' });
    }

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event || !event.allowReentry) return res.status(400).json({ error: 'Reentry not enabled for this event' });

    const ticketFields = {
        name: ticket.name, firstName: ticket.firstName ?? null, lastName: ticket.lastName ?? null,
        email: ticket.email, customFields: ticket.customFields ?? null,
        ticketId: ticket.id, registrationId: ticket.registrationId,
        eventId: ticket.eventId, eventName: event.name,
    };

    const now = new Date().toISOString();
    ticket.reentry_status = 'outside';
    ticket.updated_at = now;
    stmt.tickets.reentryExit.run(now, ticket.id);
    ticketStatusCache.clear();

    log('checkout', `[exit] CHECKED OUT — ticket: ${ticket.id}  name: ${ticket.name}  event: ${event.name}  ip: ${getIP(req)}`);
    res.json({ status: 'checked_out', message: 'Checked out successfully', ...ticketFields });
    {
        const allT = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
        const scanned = allT.filter(t => t.used_at).length;
        if (event?.displayToken) {
            const payload = { type: 'scan', status: 'checked_out', name: ticket.name, registrationId: ticket.registrationId, total: allT.length, scanned };
            broadcastToDisplayToken(event.displayToken, payload);
            for (const [pairToken, data] of scannerRegistry.entries()) {
                if (data.eventId === event.id) broadcastToPair(pairToken, payload);
            }
        }
        // Broadcast to dashboard / monitor so checkout reflects live
        broadcastToMonitors(event.id, {
            type: 'ticket_scan',
            eventId: event.id,
            pairToken: pairToken || null,
            registrationId: ticket.registrationId,
            status: 'checked_out',
            name: ticket.name,
            total: allT.length,
            scanned,
            usedAt: ticket.used_at,
            reentryStatus: 'outside',
        });
        if (pairToken) {
            upsertScanner(pairToken, {
                lastSeen: new Date().toISOString(),
                lastResult: { status: 'checked_out', name: ticket.name || '', registrationId: ticket.registrationId, total: allT.length, scanned }
            });
        }
    }
    pushWalletIfChanged([ticket], event).catch(() => { });
});

// Helper: QR Generation Route (Alternative for frontend display)
app.get('/qr/:token', async (req, res) => {
    try {
        const qrContent = `ticket:${req.params.token}`;
        const qrBuffer = await QRCode.toBuffer(qrContent);
        res.type('png').send(qrBuffer);
    } catch (err) {
        res.status(500).send('Error generating QR');
    }
});

// Stamp updated_at and push to Wallet only when pass content actually changed.
// Returns true if a push was triggered.
async function pushWalletIfChanged(tickets, events) {
    if (!Array.isArray(tickets)) tickets = [tickets];
    const changed = [];
    const now = new Date().toISOString();
    for (const ticket of tickets) {
        const event = events.find ? events.find(e => e.id === ticket.eventId) : events;
        if (!event) continue;
        const newHash = passContentHash(ticket, event);
        if (ticket.passHash !== newHash) {
            ticket.passHash = newHash;
            ticket.updated_at = now;
            stmt.tickets.setPassHash.run(newHash, now, ticket.id);
            // Invalidate pass cache so next Apple fetch regenerates
            const cachePath = path.join(passCacheDir, `${ticket.token}.pkpass`);
            try { if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath); } catch (_) {}
            try { if (fs.existsSync(cachePath + '.meta')) fs.unlinkSync(cachePath + '.meta'); } catch (_) {}
            changed.push(ticket.token);
        }
    }
    if (changed.length) {
        pushWalletUpdate(changed).catch(() => { });
    }
    return changed.length > 0;
}

// Called right before a ticket row is deleted. Apple has no remote-delete
// API for Wallet — the closest a pass gets to disappearing is being served
// back as voided (greyed out, no barcode) the next time the device checks
// in, which the APNs push below prompts immediately. Once the tickets row
// is gone, the wallet web-service routes have nothing left to answer a
// device with, so this stamps a small tombstone (voidedTickets) they can
// fall back to — see walletAuth() and GET .../passes/:passTypeId/:serial.
function voidWalletTickets(tickets, events) {
    if (!Array.isArray(tickets)) tickets = [tickets];
    const now = new Date().toISOString();
    const voided = [];
    for (const ticket of tickets) {
        const event = events && events.find ? events.find(e => e.id === ticket.eventId) : events;
        stmt.voidedTickets.insert.run(ticket.token, ticket.id, ticket.name, event?.name || null, event?.color || null, now, ticket.eventId || event?.id || null);
        const cachePath = path.join(passCacheDir, `${ticket.token}.pkpass`);
        try { if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath); } catch (_) {}
        try { if (fs.existsSync(cachePath + '.meta')) fs.unlinkSync(cachePath + '.meta'); } catch (_) {}
        voided.push(ticket.token);
    }
    if (voided.length) pushWalletUpdate(voided).catch(() => { });
}

// Builds a minimal .pkpass for a ticket that no longer exists — voided, no
// barcode, no location/time fields (the live event may be gone too). Not
// cached: a deleted ticket's pass is fetched at most a handful of times.
async function generateVoidedPassBuffer(tombstone) {
    const certPath = path.resolve(__dirname, 'certs');
    const modelPath = path.resolve(__dirname, 'pass-assets.pass');
    const pass = await PKPass.from({
        model: modelPath,
        certificates: {
            wwdr: fs.readFileSync(path.join(certPath, 'wwdr.pem')),
            signerCert: fs.readFileSync(path.join(certPath, 'signer.pem')),
            signerKey: fs.readFileSync(path.join(certPath, 'signer.key')),
            signerKeyPassphrase: process.env.PASS_CERT_PASSWORD || undefined,
        }
    }, {
        serialNumber: tombstone.token,
        passTypeIdentifier: process.env.PASS_TYPE_ID,
        teamIdentifier: process.env.TEAM_ID,
        description: tombstone.eventName || 'Ticket removed',
        logoText: 'REMOVED',
        backgroundColor: 'rgb(90, 90, 90)',
        foregroundColor: 'rgb(255, 255, 255)',
        labelColor: 'rgb(255, 255, 255)',
        // Must be set here, in the props passed to PKPass.from() — passkit-generator
        // has no `voided` setter, so assigning pass.voided after construction
        // (as this file previously did for the check-in case below) is a silent
        // no-op that never reaches pass.json.
        voided: true,
    });
    return pass.getAsBuffer();
}

// Compute a short hash of the fields that actually affect pass content.
// Only when this changes should we stamp updated_at and push to Wallet.
// Bump PASS_TEMPLATE_VERSION whenever template-level fields (organizationName, relevantText, etc.) change.
const PASS_TEMPLATE_VERSION = 19;
// A ticket the organiser expired — manually, or via the sweep watching
// events.ticketExpiresAt (see expireTicket() and the sweep below). Once
// used_at is set the ticket already did its job, so expiry never applies
// retroactively — only the door-scan and Wallet-pass paths need to care.
function isTicketExpired(ticket) {
    return !ticket.used_at && !!ticket.expiredAt;
}

function passContentHash(ticket, event) {
    const data = JSON.stringify({
        _v: PASS_TEMPLATE_VERSION,
        name: ticket.name,
        token: ticket.token,
        used_at: ticket.used_at ?? null,
        expiredAt: ticket.expiredAt ?? null,
        reentry_status: ticket.reentry_status ?? null,
        customFields: ticket.customFields ?? {},
        eventName: event.name,
        eventColor: event.color,
        eventTime: event.time,
        eventImageUrl: event.imageUrl,
        eventLat: event.location?.lat,
        eventLng: event.location?.lng,
        allowReentry: !!event.allowReentry,
        walletLockScreenEnabled: !!event.walletLockScreenEnabled,
    });
    return crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
}

// morning/afternoon/tonight has to be decided by the clock at the venue, not
// on the server — getHours() here would read UTC in production.
function humanEventTime(date, event) {
    const timeStr = formatEventDateTime(date, event, { timeOnly: true, showZone: false });
    const parts = zonedParts(date, eventTimeZone(event));
    const h = parts ? parseInt(parts.hour, 10) : date.getUTCHours();
    if (h < 12) return `This morning at ${timeStr}`;
    if (h < 17) return `This afternoon at ${timeStr}`;
    return `Tonight at ${timeStr}`;
}

// The pass model's logo.png/logo@2x.png are white-on-transparent, sized for
// the default dark/saturated backgrounds. When an organiser picks a bright
// event color, contrastTextColor() flips the text to black — but a white
// logo would then vanish the same way the white text would have. Recolor it
// to black (keeping the original alpha, so anti-aliased edges stay clean)
// the same way, and cache the result since the source logo never changes.
let _blackLogoCache = null;
async function getBlackLogoBuffers() {
    if (_blackLogoCache) return _blackLogoCache;
    const modelPath = path.resolve(__dirname, 'pass-assets.pass');
    const blacken = async (file) => {
        const img = sharp(path.join(modelPath, file));
        const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
        for (let i = 0; i < data.length; i += info.channels) {
            data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; // RGB → black; leave alpha (i+3) untouched
        }
        return sharp(data, { raw: info }).png().toBuffer();
    };
    _blackLogoCache = {
        logo: await blacken('logo.png'),
        logo2x: await blacken('logo@2x.png'),
    };
    return _blackLogoCache;
}

// Shared helper — builds and returns a .pkpass Buffer for a ticket+event
// `opts` is for a group pass (see generateGroupPassBuffer()): its own serial,
// auth token, expiry and back-of-pass wording, drawn for one event at a time.
async function generatePassBuffer(ticket, event, opts = {}) {
    const certPath = path.resolve(__dirname, 'certs');
    const wwdrFile = path.join(certPath, 'wwdr.pem');
    const signerCertFile = path.join(certPath, 'signer.pem');
    const signerKeyFile = path.join(certPath, 'signer.key');
    const modelPath = path.resolve(__dirname, 'pass-assets.pass');

    const isInsideReentry = event.allowReentry && ticket.reentry_status === 'inside';
    const isCheckedIn = !event.allowReentry && !!ticket.used_at;
    const isExpired = !opts.group && isTicketExpired(ticket);
    const showCheckedInStyle = isCheckedIn || isInsideReentry;

    const passBackgroundColor = (showCheckedInStyle || isExpired) ? "rgb(90, 90, 90)" : (event.color || "rgb(99, 102, 241)");
    const passTextColor = contrastTextColor(passBackgroundColor) === '#000000' ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
    const passOverride = {
        serialNumber: opts.serialNumber || ticket.token,
        passTypeIdentifier: process.env.PASS_TYPE_ID,
        teamIdentifier: process.env.TEAM_ID,
        description: event.name,
        // organizationName is what iOS shows on the Lock Screen suggestion
        // widget for a relevant pass — left at the template's default ("WTS
        // Tickets") it named the app instead of the event on every ticket.
        organizationName: event.name,
        logoText: showCheckedInStyle ? "✓ CHECKED IN" : isExpired ? "EXPIRED" : event.name,
        backgroundColor: passBackgroundColor,
        foregroundColor: passTextColor,
        labelColor: passTextColor,
        // Checking in never voids the pass — it flips to the greyed-out
        // "CHECKED IN" style (via showCheckedInStyle above) but stays a live,
        // barcode-less pass so Wallet doesn't slap a VOID banner on it the
        // moment door staff scan it. The pass only actually voids when the
        // organiser's ticket-expiry cutoff has passed with the ticket never
        // used (isExpired) — a genuinely no-show ticket. Everything else
        // rides out to pass.expirationDate (event end + 24h, set below),
        // which is when Wallet itself expires the pass. This must be set
        // here, in the props passed to PKPass.from() — passkit-generator has
        // no `voided` setter, so assigning pass.voided after construction (as
        // this previously did) is a silent no-op that never reaches pass.json.
        voided: isExpired,
    };
    // Enable push updates if APNs is configured (authenticationToken must be ≥16 chars)
    if (process.env.APNS_KEY_ID && process.env.APNS_KEY_PATH) {
        passOverride.webServiceURL = `${BASE_URL}/api/wallet/`;
        passOverride.authenticationToken = opts.authToken || (ticket.id + ticket.token); // 8+12=20 chars
    }

    const pass = await PKPass.from({
        model: modelPath,
        certificates: {
            wwdr: fs.readFileSync(wwdrFile),
            signerCert: fs.readFileSync(signerCertFile),
            signerKey: fs.readFileSync(signerKeyFile),
            signerKeyPassphrase: process.env.PASS_CERT_PASSWORD || undefined,
        }
    }, passOverride);

    // The model's logo is white — swap it for the black variant whenever the
    // background is bright enough that text went black too, or it disappears.
    if (passTextColor === "rgb(0, 0, 0)") {
        const { logo, logo2x } = await getBlackLogoBuffers();
        pass.addBuffer('logo.png', logo);
        pass.addBuffer('logo@2x.png', logo2x);
    }

    if (!isCheckedIn && !isExpired) {
        pass.setBarcodes({
            format: "PKBarcodeFormatQR",
            message: `ticket:${ticket.token}`,
            messageEncoding: "iso-8859-1"
        });
    }

    const lat = event.location?.lat;
    const lng = event.location?.lng;
    // event.time is null for an intentionally undated event — new Date(null)
    // would silently evaluate to the Unix epoch rather than an invalid date,
    // so "has a time at all" and "has a *valid* time" are tracked separately.
    const hasTime = !!event.time;
    const eventDate = hasTime ? new Date(event.time) : null;
    const hasValidDate = hasTime && !Number.isNaN(eventDate.getTime());
    if (event.walletLockScreenEnabled) {
        if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
            const multiDay = !!(event.endTime && !Number.isNaN(new Date(event.endTime).getTime()));
            const locObj = { latitude: Number(lat), longitude: Number(lng) };
            if (!multiDay && hasValidDate) locObj.relevantText = humanEventTime(eventDate, event);
            pass.setLocations(locObj);
        }
    }

    // When checked in or expired, show name + greyed-out event name; logoText already says so
    pass.primaryFields.push({ key: "attendee", label: showCheckedInStyle ? "CHECKED IN" : isExpired ? "EXPIRED" : "NAME", value: ticket.name });

    const customFields = ticket.customFields || {};
    const cfEntries = Object.entries(customFields);

    const eventEndDate = event.endTime ? new Date(event.endTime) : null;
    const isMultiDay = eventEndDate && !Number.isNaN(eventEndDate.getTime());
    const hasNote = !!cfEntries[0];

    const buildDateLabel = () => {
        if (!isMultiDay) return 'DATE';
        return 'DATES';
    };

    const buildDateValue = (date) => {
        if (!isMultiDay) return date;
        // For multi-day events show a compact range string
        const fmtOpts = { month: 'short', day: 'numeric', timeZone: eventTimeZone(event), hour: 'numeric', minute: '2-digit', hour12: true };
        const startStr = eventDate.toLocaleString('en-US', fmtOpts);
        const endStr = eventEndDate.toLocaleString('en-US', fmtOpts);
        return `${startStr} – ${endStr}`;
    };

    const setRelevantDatesAndExpiry = () => {
        const expiresAt = isMultiDay
            ? new Date(eventEndDate.getTime() + 24 * 60 * 60 * 1000)
            : new Date(eventDate.getTime() + 24 * 60 * 60 * 1000);
        // passkit-generator v3 has no expirationDate setter — plain assignment
        // (as this previously did) is the same silent no-op as `voided`
        // below, so no pass ever carried an expiry and checked-in tickets sat
        // in Wallet indefinitely.
        pass.setExpirationDate(expiresAt);
        if (event.walletLockScreenEnabled) {
            const windowStart = new Date(eventDate.getTime() - 2 * 60 * 60 * 1000);
            const windowEnd = isMultiDay
                ? new Date(eventEndDate.getTime() + 2 * 60 * 60 * 1000)
                : new Date(eventDate.getTime() + 2 * 60 * 60 * 1000);
            pass.setRelevantDates([{ startDate: windowStart, endDate: windowEnd }]);
        }
    };

    // Date always lives in secondaryFields, never headerFields — a header
    // field with no room beside a long event title wraps onto its own line
    // underneath the title, which reads as broken rather than intentional.
    // Three cases: a valid date (format it and drive relevance/expiry), a
    // present-but-unparseable legacy value (show the raw string, no
    // relevance/expiry), or no date at all (omit the field entirely, no
    // relevance window). With no usable date there is nothing to count the
    // expiry from, so an undated pass instead expires 24h after the ticket
    // is first checked in — otherwise it would sit in Wallet forever.
    if (hasValidDate) {
        if (isMultiDay) {
            pass.secondaryFields.push({ key: "date", label: buildDateLabel(), value: buildDateValue(eventDate) });
        } else {
            pass.secondaryFields.push({
                key: "date", label: buildDateLabel(), value: eventDate,
                dateStyle: "PKDateStyleMedium", timeStyle: "PKDateStyleShort"
            });
        }
        setRelevantDatesAndExpiry();
    } else if (hasTime) {
        pass.secondaryFields.push({ key: "date", label: "DATE", value: String(event.time) });
    }
    if (!hasValidDate && ticket.used_at) {
        const checkedInAt = new Date(ticket.used_at);
        if (!Number.isNaN(checkedInAt.getTime())) pass.setExpirationDate(new Date(checkedInAt.getTime() + 24 * 60 * 60 * 1000));
    }

    // Auxiliary row: Location, plus the first custom field alongside it —
    // this row otherwise sits mostly empty, so it has more room to spare
    // than doubling the field count in the (already full-width) date row.
    const { name: locName, address: locAddress } = eventVenue(event);
    // Front: venue name, or just the street portion of the address
    const frontLoc = locName || (locAddress ? locAddress.split(',')[0].trim() : null);
    if (frontLoc) {
        pass.auxiliaryFields.push({ key: "loc", label: "LOCATION", value: frontLoc });
    }
    if (hasNote) {
        pass.auxiliaryFields.push({ key: 'cf_0', label: cfEntries[0][0].toUpperCase(), value: String(cfEntries[0][1]) });
    }

    // Back: remaining custom fields
    cfEntries.slice(1).forEach(([label, value], i) => {
        pass.backFields.push({ key: `cf_back_${i} `, label: label, value: String(value) });
    });

    if (locAddress) {
        pass.backFields.push({
            key: 'venue_address',
            label: locName || 'VENUE ADDRESS',
            value: locAddress
        });
    }

    for (const f of opts.extraBackFields || []) pass.backFields.push(f);

    pass.backFields.push({
        key: 'ticket_id',
        label: opts.group ? 'PASS ID' : 'TICKET ID',
        value: ticket.token
    });

    pass.backFields.push({
        key: 'terms',
        label: 'ENTRY POLICY',
        value: opts.policy || 'This ticket is valid for one-time entry only. Once scanned at the door it cannot be used again.'
    });

    // A group pass lives until the group's last event, not just this one.
    if (opts.expiresAt) pass.setExpirationDate(opts.expiresAt);

    if (event.imageUrl) {
        const imagePath = path.resolve(__dirname, 'public', event.imageUrl.replace(/^\/+/, ''));
        if (fs.existsSync(imagePath)) {
            const [thumb1x, thumb2x, thumb3x] = await Promise.all([
                sharp(imagePath).resize(90, 90, { fit: 'cover' }).png().toBuffer(),
                sharp(imagePath).resize(180, 180, { fit: 'cover' }).png().toBuffer(),
                sharp(imagePath).resize(270, 270, { fit: 'cover' }).png().toBuffer(),
            ]);
            pass.addBuffer('thumbnail.png', thumb1x);
            pass.addBuffer('thumbnail@2x.png', thumb2x);
            pass.addBuffer('thumbnail@3x.png', thumb3x);
        }
    }

    return pass.getAsBuffer();
}

// Validates Apple Wallet prerequisites, returns error string or null
function checkPassPrereqs() {
    const missing = [];
    if (!process.env.PASS_TYPE_ID) missing.push('PASS_TYPE_ID');
    if (!process.env.TEAM_ID) missing.push('TEAM_ID');
    if (missing.length) return `Missing env vars: ${missing.join(', ')} `;

    const certPath = path.resolve(__dirname, 'certs');
    const files = ['wwdr.pem', 'signer.pem', 'signer.key'];
    const missingFiles = files.filter(f => !fs.existsSync(path.join(certPath, f)));
    if (missingFiles.length) return `Missing cert files: ${missingFiles.join(', ')} `;

    const modelPath = path.resolve(__dirname, 'pass-assets.pass');
    if (!fs.existsSync(path.join(modelPath, 'pass.json'))) return 'Pass model missing';

    return null;
}

// API: Generate single Apple Wallet Pass
app.get(['/api/pass/:token', '/api/pass/:token.pkpass'], async (req, res) => {
    const rawToken = req.params.token;
    const token = rawToken.endsWith('.pkpass') ? rawToken.slice(0, -7) : rawToken;
    const ticket = rowToTicket(stmt.tickets.byToken.get(token));
    const groupMember = !ticket && stmt.groupMembers.byToken.get(token);
    if (groupMember) {
        const prereq = checkPassPrereqs();
        if (prereq) return res.status(503).send(`Apple Wallet not configured: ${prereq} `);
        try {
            // Record what this copy shows, so the sweep only pushes real changes.
            refreshGroupPasses([groupMember.id]);
            const buffer = await generateGroupPassBuffer(stmt.groupMembers.byId.get(groupMember.id));
            if (!buffer) return res.status(404).send('This group has no events yet');
            res.set('Content-Type', 'application/vnd.apple.pkpass');
            res.set('Content-Disposition', `attachment; filename = "group-pass-${groupMember.token}.pkpass"`);
            res.set('Content-Length', buffer.length);
            res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            return res.send(buffer);
        } catch (err) {
            console.error('Error generating group pass:', err);
            return res.status(500).send('Error generating Apple Wallet Pass');
        }
    }
    if (!ticket) return res.status(404).send('Ticket not found');

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).send('Event not found');

    const prereqError = checkPassPrereqs();
    if (prereqError) return res.status(503).send(`Apple Wallet not configured: ${prereqError} `);

    try {
        // Serve from pass cache when content hash matches
        const currentHash = passContentHash(ticket, event);
        const cachePath = path.join(passCacheDir, `${ticket.token}.pkpass`);
        let buffer;
        try {
            if (fs.existsSync(cachePath) && fs.existsSync(cachePath + '.meta')) {
                const meta = JSON.parse(fs.readFileSync(cachePath + '.meta', 'utf8'));
                if (meta.hash === currentHash) buffer = fs.readFileSync(cachePath);
            }
        } catch (_) {}

        if (!buffer) {
            log('wallet-download', `[ticket] Generating pass — name: ${ticket.name}  token: ${ticket.token}`);
            buffer = await generatePassBuffer(ticket, event);
            log('wallet-download', `[pass] Buffer ${buffer.length} bytes — token: ${ticket.token}`);
            try {
                fs.writeFileSync(cachePath, buffer);
                fs.writeFileSync(cachePath + '.meta', JSON.stringify({ hash: currentHash }));
            } catch (_) {}
        }

        if (!ticket.wallet_downloaded_at) {
            stmt.tickets.setWalletDownloaded.run(new Date().toISOString(), token);
            log('wallet-download', `[OK] Downloaded — name: ${ticket.name}  event: ${event.name}  token: ${ticket.token}`);
            recordActivity('wallet', { name: ticket.name, eventName: event.name });
        }

        res.set('Content-Type', 'application/vnd.apple.pkpass');
        res.set('Content-Disposition', `attachment; filename = "ticket-${ticket.token}.pkpass"`);
        res.set('Content-Length', buffer.length);
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.send(buffer);
    } catch (err) {
        console.error('Error generating pass:', err);
        res.status(500).send('Error generating Apple Wallet Pass');
    }
});

// API: Bundle all passes for a registration into one .pkpassbundle
app.get('/api/passes/bundle/:registrationId', async (req, res) => {
    const { registrationId } = req.params;
    const tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    setLogEvent(tickets[0]?.eventId);
    if (!tickets.length) return res.status(404).send('No tickets found for this registration');

    if (tickets.length === 1) {
        return res.redirect(`/api/pass/${tickets[0].token}`);
    }

    const prereqError = checkPassPrereqs();
    if (prereqError) return res.status(503).send(`Apple Wallet not configured: ${prereqError} `);

    const event = rowToEvent(stmt.events.byId.get(tickets[0].eventId));
    if (!event) return res.status(404).send('Event not found');

    try {
        console.log(`[pass] Generating bundle of ${tickets.length} passes for registration ${registrationId}`);
        const zip = new JSZip();

        for (const ticket of tickets) {
            const passBuffer = await generatePassBuffer(ticket, event);
            zip.file(`ticket - ${ticket.token}.pkpass`, passBuffer);
        }

        const bundleBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
        res.set('Content-Type', 'application/vnd.apple.pkpasses');
        res.set('Content-Disposition', `attachment; filename = "tickets-${registrationId}.pkpassbundle"`);
        res.set('Content-Length', bundleBuffer.length);
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.send(bundleBuffer);
    } catch (err) {
        console.error('Error generating pass bundle:', err);
        res.status(500).send('Error generating Apple Wallet pass bundle');
    }
});

// ============================================================
//  APPLE WALLET PUSH UPDATE — PassKit Web Service Protocol
//  https://developer.apple.com/documentation/walletpasses/adding_a_web_service_to_update_passes
// ============================================================

// Helper: verify ApplePass auth token and return ticket. Falls back to the
// voidedTickets tombstone once a ticket's row has actually been deleted, so
// a device that already has the pass can still authenticate and be served
// a voided copy — see generateVoidedPassBuffer().
function walletAuth(req, serialNumber) {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.replace(/^ApplePass\s+/i, '').trim();
    const ticket = rowToTicket(stmt.tickets.byToken.get(serialNumber));
    if (ticket) {
        if (ticket.id + ticket.token !== token) return null;
        return ticket;
    }
    const member = stmt.groupMembers.byToken.get(serialNumber);
    if (member) {
        if (member.id + member.token !== token) return null;
        return { __group: member };
    }
    const tombstone = stmt.voidedTickets.byToken.get(serialNumber);
    if (!tombstone) return null;
    if (tombstone.ticketId + tombstone.token !== token) return null;
    return { ...tombstone, __voided: true };
}

// Register a device to receive push updates for a pass
app.post('/api/wallet/v1/devices/:deviceId/registrations/:passTypeId/:serialNumber', async (req, res) => {
    const { deviceId, serialNumber } = req.params;
    const ticket = walletAuth(req, serialNumber);
    setLogEvent(ticket?.eventId);
    if (!ticket) return res.status(401).send();

    const { pushToken } = req.body;
    if (!pushToken) return res.status(400).send();

    const existing = stmt.walletDevices.byDeviceAndSerial.get(deviceId, serialNumber);
    if (existing) {
        if (existing.pushToken !== pushToken) {
            stmt.walletDevices.setPushToken.run(pushToken, deviceId, serialNumber);
        }
        return res.status(200).send();
    }

    stmt.walletDevices.insert.run(nanoid(8), deviceId, req.params.passTypeId, serialNumber, pushToken, new Date().toISOString());
    log('wallet-register', `[push] Device registered — serial: ${serialNumber.slice(0, 8)}…  device: ${deviceId.slice(0, 8)}…`);
    res.status(201).send();
});

// Unregister a device
app.delete('/api/wallet/v1/devices/:deviceId/registrations/:passTypeId/:serialNumber', async (req, res) => {
    const { deviceId, serialNumber } = req.params;
    const ticket = walletAuth(req, serialNumber);
    setLogEvent(ticket?.eventId);
    if (!ticket) return res.status(401).send();

    stmt.walletDevices.delete.run(deviceId, serialNumber);
    log('wallet-register', `[push] Device unregistered — serial: ${serialNumber.slice(0, 8)}…`);
    res.status(200).send();
});

// List passes updated since a given date for a device
app.get('/api/wallet/v1/devices/:deviceId/registrations/:passTypeId', async (req, res) => {
    const { deviceId } = req.params;
    const deviceEntries = stmt.walletDevices.byDeviceId.all(deviceId);
    if (!deviceEntries.length) {
        log('wallet-list', `[list] Device not found — device: ${deviceId.slice(0, 8)}…`);
        return res.status(404).send();
    }

    let serialNumbers = deviceEntries.map(d => d.serialNumber);

    const since = req.query.passesUpdatedSince;
    if (since) {
        const sinceDate = new Date(since);
        serialNumbers = serialNumbers.filter(sn => {
            const t = stmt.tickets.byToken.get(sn);
            if (t) return new Date(t.updated_at || t.created_at) > sinceDate;
            const gm = stmt.groupMembers.byToken.get(sn);
            if (gm) return new Date(gm.updatedAt || gm.createdAt) > sinceDate;
            // Ticket's gone — still "updated" if it was voided after the
            // device's last check, so the delete reaches devices that
            // registered before the ticket was removed.
            const voided = stmt.voidedTickets.byToken.get(sn);
            return voided && new Date(voided.voidedAt) > sinceDate;
        });
    }

    if (!serialNumbers.length) {
        log('wallet-list', `[list] No updates — device: ${deviceId.slice(0, 8)}…  since: ${since || 'never'}`);
        return res.status(204).send();
    }
    log('wallet-list', `[list] ${serialNumbers.length} updated — device: ${deviceId.slice(0, 8)}…  serials: ${serialNumbers.map(s => s.slice(0, 8)).join(', ')}`);
    res.json({ serialNumbers, lastUpdated: new Date().toISOString() });
});

// Return the latest version of a pass
app.get('/api/wallet/v1/passes/:passTypeId/:serialNumber', async (req, res) => {
    const { serialNumber } = req.params;
    const ticket = walletAuth(req, serialNumber);
    setLogEvent(ticket?.eventId);
    if (!ticket) {
        log('wallet-pass', `[auth] Auth failed — serial: ${serialNumber.slice(0, 8)}…`);
        return res.status(401).send();
    }

    const prereqError = checkPassPrereqs();
    if (prereqError) return res.status(503).send();

    if (ticket.__voided) {
        try {
            const buffer = await generateVoidedPassBuffer(ticket);
            res.set('Content-Type', 'application/vnd.apple.pkpass');
            res.set('Last-Modified', new Date(ticket.voidedAt).toUTCString());
            res.set('Cache-Control', 'no-store');
            log('wallet-pass', `[pass] Serving voided pass (ticket deleted) — serial: ${serialNumber.slice(0, 8)}…`);
            return res.send(buffer);
        } catch (err) {
            log('wallet-pass', `[ERR] Voided pass generate failed — serial: ${serialNumber.slice(0, 8)}…  err: ${err.message}`);
            return res.status(500).send();
        }
    }

    if (ticket.__group) {
        const member = ticket.__group;
        const lastMod = new Date(member.updatedAt || member.createdAt);
        const ims = req.headers['if-modified-since'];
        if (ims) {
            const imsSec = Math.floor(new Date(ims).getTime() / 1000);
            if (!Number.isNaN(imsSec) && Math.floor(lastMod.getTime() / 1000) <= imsSec) return res.status(304).send();
        }
        try {
            const buffer = await generateGroupPassBuffer(member);
            if (!buffer) return res.status(404).send();
            res.set('Content-Type', 'application/vnd.apple.pkpass');
            res.set('Last-Modified', lastMod.toUTCString());
            res.set('Cache-Control', 'no-store');
            return res.send(buffer);
        } catch (err) {
            log('wallet-pass', `[ERR] Group pass generate failed — serial: ${serialNumber.slice(0, 8)}…  err: ${err.message}`);
            return res.status(500).send();
        }
    }

    const event = rowToEvent(stmt.events.byId.get(ticket.eventId));
    if (!event) return res.status(404).send();

    const ims = req.headers['if-modified-since'];
    if (ims) {
        // Last-Modified goes out at whole-second precision (toUTCString), so the device
        // echoes back a time with the milliseconds dropped. Compare at that precision,
        // or a stored "…:15.516Z" is always newer than the echoed "…:15" and an unchanged
        // pass is re-generated and re-sent on every Wallet refresh.
        const lastModSec = Math.floor(new Date(ticket.updated_at || ticket.created_at).getTime() / 1000);
        const imsSec = Math.floor(new Date(ims).getTime() / 1000);
        if (!Number.isNaN(imsSec) && lastModSec <= imsSec) {
            log('wallet-pass', `[skip] Not modified — serial: ${serialNumber.slice(0, 8)}…`);
            return res.status(304).send();
        }
    }

    try {
        // Serve from pass cache when available and hash matches
        const currentHash = passContentHash(ticket, event);
        const cachePath = path.join(passCacheDir, `${ticket.token}.pkpass`);
        let buffer;
        try {
            if (fs.existsSync(cachePath) && fs.existsSync(cachePath + '.meta')) {
                const meta = JSON.parse(fs.readFileSync(cachePath + '.meta', 'utf8'));
                if (meta.hash === currentHash) buffer = fs.readFileSync(cachePath);
            }
        } catch (_) {}

        if (!buffer) {
            buffer = await generatePassBuffer(ticket, event);
            try {
                fs.writeFileSync(cachePath, buffer);
                fs.writeFileSync(cachePath + '.meta', JSON.stringify({ hash: currentHash }));
            } catch (_) {}
        }

        const lastMod = new Date(ticket.updated_at || ticket.created_at);
        res.set('Content-Type', 'application/vnd.apple.pkpass');
        res.set('Last-Modified', lastMod.toUTCString());
        res.set('Cache-Control', 'no-store');
        log('wallet-pass', `[pass] Serving updated pass — serial: ${serialNumber.slice(0, 8)}…  name: ${ticket.name}`);
        res.send(buffer);
    } catch (err) {
        log('wallet-pass', `[ERR] Generate failed — serial: ${serialNumber.slice(0, 8)}…  err: ${err.message}`);
        res.status(500).send();
    }
});

// Receive device error logs
app.post('/api/wallet/v1/log', (req, res) => {
    const { logs } = req.body || {};
    if (Array.isArray(logs)) logs.forEach(l => log('wallet-device', `[device] ${l}`));
    res.status(200).send();
});

// ============================================================
//  SHEET LINKING — allows Google Sheet users to link a sheet
//  to their website account so events appear in their dashboard
// ============================================================

// Generate a sharing link for a Google Sheet (called from Apps Script)
app.post('/api/sheet/generate-link', publicWriteLimiter, async (req, res) => {
    const { spreadsheetId, sheetName, eventId, apiKey } = req.body;
    if (!spreadsheetId) return res.status(400).json({ error: 'spreadsheetId is required' });

    // Binding a link to an event hands out an apiKey that can issue tickets
    // for it and rewrite its details. This route had no authorization at all,
    // and event ids are public — they are in every registration URL and QR
    // code — so anyone with a registration link could mint themselves a key
    // for that event. Naming an event here now requires the right to manage
    // it, either through a session or through a key already bound to it.
    if (eventId) {
        const event = rowToEvent(stmt.events.byId.get(eventId));
        if (!event) return res.status(404).json({ error: 'Event not found' });
        const bySession = req.session.userId
            && userHasEventCapability(req.session.userId, eventId, 'manage_event');
        const byExistingKey = requireSheetApiKey(eventId, apiKey);
        if (!bySession && !byExistingKey) {
            log('sheet-link', `[ERR] Refused link bind — event: ${eventId}  ip: ${getIP(req)}`);
            return res.status(403).json({ error: 'You do not have permission to link a sheet to this event' });
        }
    }

    let link = stmt.sheetLinks.bySpreadsheetId.get(spreadsheetId);
    if (link) {
        // Links created before the apiKey migration have none yet — allow this
        // one bootstrap call through, then require the key on every call after.
        if (link.apiKey && link.apiKey !== apiKey) {
            return res.status(401).json({ error: 'Invalid or missing apiKey for this room' });
        }
        if (!link.apiKey) stmt.sheetLinks.setApiKey.run(nanoid(24), link.id);
        if (eventId || sheetName) {
            stmt.sheetLinks.update.run(eventId || link.eventId, sheetName || link.sheetName, link.id);
        }
        link = stmt.sheetLinks.byId.get(link.id);
        return res.json({ success: true, linkUrl: `${BASE_URL}/link/${link.token}`, token: link.token, apiKey: link.apiKey });
    }

    link = {
        id: nanoid(10),
        token: nanoid(20),
        spreadsheetId,
        sheetName: sheetName || 'Untitled Sheet',
        eventId: eventId || null,
        createdAt: new Date().toISOString(),
        apiKey: nanoid(24),
    };
    stmt.sheetLinks.insert.run(link.id, link.token, link.spreadsheetId, link.sheetName, link.eventId, link.createdAt, link.apiKey);
    res.json({ success: true, linkUrl: `${BASE_URL}/link/${link.token}`, token: link.token, apiKey: link.apiKey });
});

// Redirect /link/:token → link.html?token=...
app.get('/link/:token', (req, res) => {
    res.redirect(`/link.html?token=${req.params.token}`);
});

// Get info about a link token (public)
app.get('/api/sheet/link-info/:token', (req, res) => {
    const link = stmt.sheetLinks.byToken.get(req.params.token);
    if (!link) return res.status(404).json({ error: 'Link not found or expired' });

    const event = link.eventId ? rowToEvent(stmt.events.byId.get(link.eventId)) : null;
    let alreadyLinked = false;
    if (req.session.userId) {
        alreadyLinked = !!stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId);
    }
    const accessCount = stmt.sheetAccess.countByLinkId.get(link.id).cnt;

    res.json({
        sheetName: link.sheetName,
        eventName: event ? event.name : null,
        eventId: link.eventId,
        alreadyLinked,
        accessCount
    });
});

// Claim a link — links the sheet to the current user's account
app.post('/api/sheet/claim', requireAuth, async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'token required' });

    const link = stmt.sheetLinks.byToken.get(token);
    if (!link) return res.status(404).json({ error: 'Link not found' });

    const existing = stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId);
    if (existing) return res.json({ success: true, message: 'Already linked' });

    // If the room's event still belongs to the shared fallback account (nobody
    // has claimed it yet), transfer real ownership to the claiming user instead
    // of only granting view access — this is what makes "different people,
    // their own rooms" true per-account isolation rather than everyone's sheet
    // events secretly belonging to one shared account.
    const fallbackEmail = process.env.SHEET_USER_EMAIL;
    const fallbackOwner = fallbackEmail ? rowToUser(stmt.users.byEmail.get(fallbackEmail)) : null;
    const fallbackUserId = fallbackOwner ? fallbackOwner.id : 'sheet';

    const event = link.eventId ? rowToEvent(stmt.events.byId.get(link.eventId)) : null;
    if (event && event.userId === fallbackUserId && event.userId !== req.session.userId) {
        stmt.events.setOwner.run(req.session.userId, event.id);
        log('sheet-claim', `[claim] Ownership transferred — event: ${event.name}  to: ${req.session.userId}`);
        return res.json({ success: true, message: 'Room claimed — it now belongs to your account!', ownershipTransferred: true });
    }

    stmt.sheetAccess.insert.run(nanoid(10), req.session.userId, link.id, new Date().toISOString(), 'view');
    res.json({ success: true, message: 'Sheet linked to your account!' });
});

// Allow account creation during claim flow (since signup is normally disabled)
app.post('/api/auth/signup-for-link', publicWriteLimiter, async (req, res) => {
    const { email, password, token } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });
    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    if (!token) return res.status(400).json({ error: 'link token required' });

    const link = stmt.sheetLinks.byToken.get(token);
    if (!link) return res.status(400).json({ error: 'Invalid link token' });

    const existing = rowToUser(stmt.users.byEmail.get(email.toLowerCase()));
    if (existing) return res.status(400).json({ error: 'An account with this email already exists. Please log in instead.' });

    const hashedPassword = await bcrypt.hash(password, 10);
    // This account is unverified like any other, and gets the same
    // verification email — it used to be created with no token at all, so it
    // could never be verified and permanently sidestepped the check that
    // /api/auth/login makes. The session is still granted so the claim this
    // signup exists for can go through.
    const verifyToken = crypto.randomBytes(32).toString('hex');
    const newUser = { id: nanoid(), email: email.toLowerCase(), password: hashedPassword };
    stmt.users.insert.run(newUser.id, newUser.email, newUser.password, 0, verifyToken, new Date().toISOString());
    req.session.userId = newUser.id;
    sendVerificationEmail(newUser.email, verifyToken).catch(() => {});
    res.json({ success: true, user: { id: newUser.id, email: newUser.email }, needsVerification: true });
});

// My Rooms — get all rooms/events the current user has access to
// Rooms shared with this user. Same scoping rule as /api/events: the admin
// sees the rooms they were actually given, not every room on the instance.
app.get('/api/my-rooms', requireAuth, (req, res) => {
    const rooms = stmt.sheetAccess.byUserId.all(req.session.userId).map(access => {
        const link = stmt.sheetLinks.byId.get(access.sheetLinkId);
        if (!link) return null;
        const event = link.eventId ? rowToEvent(stmt.events.byId.get(link.eventId)) : null;
        if (!event) return null;
        const owner = rowToUser(stmt.users.byId.get(event.userId));
        return {
            event,
            sheetLink: link,
            accessId: access.id,
            claimedAt: access.claimedAt,
            owner: { userId: event.userId, email: owner ? owner.email : 'Unknown' },
            capabilities: capabilitiesForAccessRow(access),
            role: roleForCapabilities(capabilitiesForAccessRow(access)),
        };
    }).filter(Boolean);

    res.json(rooms);
});

// Get access entries for a specific event (for settings cog in dashboard).
// Always includes the owner as the first row so it's obvious who the event
// belongs to — theirs is the one grant nobody can edit or revoke.
app.get('/api/event/:id/access', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_access')) {
        return res.status(403).json({ error: 'You do not have permission to manage access for this event' });
    }

    const owner = rowToUser(stmt.users.byId.get(event.userId));
    const ownerEntry = {
        id: null,
        userId: event.userId,
        email: owner ? owner.email : 'Unknown',
        claimedAt: event.createdAt || null,
        role: 'owner',
        capabilities: CAPABILITY_KEYS.slice(),
        isOwner: true,
        isSelf: event.userId === req.session.userId,
        grantedByEmail: null,
    };

    const link = stmt.sheetLinks.byEventId.get(req.params.id);
    const shared = link
        ? stmt.sheetAccess.byLinkId.all(link.id)
            // The owner can also hold a stale share row on their own event;
            // showing it twice would just be confusing. Hidden rows are the
            // admin's silent self-grant and stay off every sharing list.
            .filter(a => a.userId !== event.userId && !a.hidden)
            .map(a => {
                const u = rowToUser(stmt.users.byId.get(a.userId));
                const grantedBy = a.grantedBy ? rowToUser(stmt.users.byId.get(a.grantedBy)) : null;
                const capabilities = capabilitiesForAccessRow(a);
                return {
                    id: a.id,
                    userId: a.userId,
                    email: u ? u.email : 'Unknown',
                    claimedAt: a.claimedAt,
                    role: roleForCapabilities(capabilities),
                    capabilities,
                    isOwner: false,
                    isSelf: a.userId === req.session.userId,
                    grantedByEmail: grantedBy ? grantedBy.email : null,
                };
            })
        : [];

    res.json({
        access: [ownerEntry, ...shared],
        owner: { userId: event.userId, email: ownerEntry.email },
        linkUrl: link ? BASE_URL + '/link/' + link.token : null,
        capabilityCatalog: CAPABILITIES,
        rolePresets: ROLE_CAPABILITIES,
        // Only a real owner (or the admin) may delegate the power to hand out
        // access, so the UI can grey that checkbox out for everyone else.
        canGrantManageAccess: userOwnsEvent(req.session.userId, event.id),
        // Same test — handing the event to someone else is an owner-only act.
        canTransferOwnership: userOwnsEvent(req.session.userId, event.id),
    });
});

// True when the session user may manage this event: admin, owner, or a
// sheet-share grant with 'full' permission (same rule used across settings).
// Authorization for scanner actions (/api/validate, /api/checkout) — these
// intentionally support no-login door staff via scan links, so they can't
// use requireAuth. But they must still prove ONE of: a logged-in session, a
// real scan-link token that exists in the DB for this exact event, or a
// real display token for this exact event. Without this, any client that
// merely presents a plausible-looking ticket token can check someone in —
// which is exactly what let a stale cached scanner.html page (with no live
// session and no scan-link) keep scanning.
function scannerAuthorized(req, eventId, { allowDisplayToken = true } = {}) {
    // Having *an* account was treated as proof for *every* event, so any
    // signed-in user could check in (or check out) an attendee at an event
    // they have nothing to do with. A session only counts when it actually
    // carries check-in rights here.
    if (req.session?.userId) return userHasEventCapability(req.session.userId, eventId, 'checkin');
    // A scan link opened in this session counts as proof for that one event,
    // the same as passing its token in the body.
    const scoped = sessionScanLink(req);
    if (scoped && scoped.eventId === eventId) return true;
    const linkToken = req.body?.scanLinkToken;
    if (linkToken) {
        const link = stmt.scannerLinks.byToken.get(linkToken);
        if (link && link.eventId === eventId) return true;
    }
    const dToken = allowDisplayToken ? req.body?.displayToken : null;
    if (dToken) {
        const event = rowToEvent(stmt.events.byId.get(eventId));
        if (event?.displayToken && event.displayToken === dToken) return true;
    }
    return false;
}

function canManageEvent(req, eventId) {
    if (!req.session.userId) return false;
    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    const isAdmin = user && user.email === process.env.ADMIN_EMAIL;
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return false;
    if (isAdmin || event.userId === req.session.userId) return true;
    const link = stmt.sheetLinks.byEventId.get(eventId);
    if (!link) return false;
    const access = stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId);
    return !!(access && access.permission === 'full');
}

// Returns the event's integration apiKey, minting the backing sheetLink
// row if the event has never had one.
function ensureEventApiKey(eventId) {
    let link = stmt.sheetLinks.byEventId.get(eventId);
    if (!link) {
        link = {
            id: nanoid(10),
            token: nanoid(20),
            spreadsheetId: null,
            sheetName: 'API Access',
            eventId,
            createdAt: new Date().toISOString(),
            apiKey: nanoid(24),
        };
        stmt.sheetLinks.insert.run(link.id, link.token, link.spreadsheetId, link.sheetName, link.eventId, link.createdAt, link.apiKey);
        return link.apiKey;
    }
    if (!link.apiKey) {
        const apiKey = nanoid(24);
        stmt.sheetLinks.setApiKey.run(apiKey, link.id);
        return apiKey;
    }
    return link.apiKey;
}

// Get (or mint) the apiKey for an event, for use with /api/register-bulk from
// external integrations like a Google Form Apps Script trigger.
app.get('/api/event/:id/api-key', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    res.json({ eventId: event.id, apiKey: ensureEventApiKey(event.id) });
});

// ============================================================
//  SHEET WATCHER — the server polls a link-shared Google Sheet
//  (a form's response sheet) and issues tickets for new rows
//  whose trigger column has the configured option checked.
//  The no-code alternative to the Apps Script snippet.
// ============================================================

// Minimal RFC-4180-ish CSV parser (quotes, escaped quotes, newlines in cells).
function parseCsv(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += c;
        } else if (c === '"') {
            inQuotes = true;
        } else if (c === ',') {
            row.push(field); field = '';
        } else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++;
            row.push(field); field = '';
            rows.push(row); row = [];
        } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

// Normalises any pasted Google Sheets link into a CSV export URL.
// Handles regular /d/<id> share links (with optional #gid=), already-
// published /d/e/…/pub links, and passes through any other direct URL.
// The watcher fetches this URL from the server, so whatever a caller can put
// here, the server will request from its own network position. Left open, that
// is a server-side request forgery: paste http://127.0.0.1:… or a cloud
// metadata address and the preview endpoint hands the response straight back.
// Only Google's own spreadsheet hosts are ever fetched.
const SHEET_ALLOWED_HOSTS = new Set(['docs.google.com', 'drive.google.com']);

function sheetHostAllowed(url) {
    try {
        const u = new URL(url);
        return (u.protocol === 'https:' || u.protocol === 'http:') && SHEET_ALLOWED_HOSTS.has(u.hostname.toLowerCase());
    } catch { return false; }
}

// A CSV export request to docs.google.com redirects to a per-file CDN host
// under googleusercontent.com to actually serve the bytes (e.g.
// doc-08-4o-sheets.googleusercontent.com) — that is Google's own
// infrastructure, not an open redirect, so it's allowed as a landing spot
// even though it's never an allowed *starting* URL.
function sheetRedirectAllowed(url) {
    try {
        const u = new URL(url);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
        const host = u.hostname.toLowerCase();
        return SHEET_ALLOWED_HOSTS.has(host) || host.endsWith('.googleusercontent.com');
    } catch { return false; }
}

// Test-only escape hatch, mirroring the other five (TICKETS_DB,
// SESSIONS_DIR, PASS_CACHE_DIR, EMAIL_SINK, DISABLE_RATE_LIMITS — see
// test/README.md): unset in production, so this branch never runs there.
// The sheet watcher only ever fetches from Google by design (SSRF
// protection — see sheetHostAllowed), which makes it untestable at scale
// through the real HTTP path without either hitting the live network or
// weakening that protection. A `test-fixture:<file>` URL instead reads a
// local CSV under SHEET_TEST_FIXTURES_DIR, so a test can exercise the exact
// preview/condition-matching code a 10,000+ row sheet would hit, with
// nothing mocked past the fetch itself.
const SHEET_TEST_FIXTURE_SCHEME = 'test-fixture:';
function sheetCsvUrl(shareUrl) {
    if (process.env.SHEET_TEST_FIXTURES_DIR && shareUrl.startsWith(SHEET_TEST_FIXTURE_SCHEME)) return shareUrl;
    if (!/^https?:\/\//i.test(shareUrl)) return null;
    if (!sheetHostAllowed(shareUrl)) return null;
    if (shareUrl.includes('/spreadsheets/d/e/')) {
        if (shareUrl.includes('output=csv')) return shareUrl;
        return shareUrl + (shareUrl.includes('?') ? '&' : '?') + 'output=csv';
    }
    const m = shareUrl.match(/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (m) {
        const gid = (shareUrl.match(/[#?&]gid=(\d+)/) || [])[1] || '0';
        return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`;
    }
    return shareUrl;
}

async function fetchSheetRows(csvUrl) {
    if (process.env.SHEET_TEST_FIXTURES_DIR && csvUrl.startsWith(SHEET_TEST_FIXTURE_SCHEME)) {
        const file = path.join(process.env.SHEET_TEST_FIXTURES_DIR, csvUrl.slice(SHEET_TEST_FIXTURE_SCHEME.length));
        const text = fs.readFileSync(file, 'utf8');
        const rows = parseCsv(text);
        if (!rows.length) throw new Error('The sheet appears to be empty.');
        return { headers: rows[0].map(h => String(h).trim()), rows: rows.slice(1) };
    }
    if (!sheetHostAllowed(csvUrl)) {
        throw new Error('Only Google Sheets links are supported here.');
    }
    let resp;
    try {
        resp = await fetch(csvUrl, { redirect: 'follow' });
    } catch (err) {
        throw new Error(`Could not reach the sheet: ${err.message}`);
    }
    // Google redirects export links around its own hosts; anything that lands
    // somewhere else is not a sheet and its body is not ours to hand back.
    if (resp.url && !sheetRedirectAllowed(resp.url)) {
        throw new Error('That link redirected somewhere that is not Google Sheets.');
    }
    if (!resp.ok) {
        // Only an access-type status can mean the sharing setting is wrong; a 5xx (or 429)
        // is Google having trouble, and pointing at sharing then sends people the wrong way.
        if ([401, 403, 404].includes(resp.status)) {
            throw new Error(`Sheet fetch failed (HTTP ${resp.status}) — is the sheet shared as "Anyone with the link"?`);
        }
        throw new Error(`Google Sheets returned a temporary error (HTTP ${resp.status}); will retry on the next poll.`);
    }
    const text = await resp.text();
    if (/^\s*</.test(text)) throw new Error('Google returned a sign-in page instead of the sheet. Share it as "Anyone with the link — Viewer" and try again.');
    const rows = parseCsv(text);
    if (!rows.length) throw new Error('The sheet appears to be empty.');
    return { headers: rows[0].map(h => String(h).trim()), rows: rows.slice(1) };
}

function watcherConfig(w) {
    try { return JSON.parse(w.config) || {}; } catch { return {}; }
}

const CONDITION_OPERATORS = new Set([
    'equals', 'notEquals', 'contains', 'notContains',
    'greaterThan', 'lessThan', 'greaterOrEqual', 'lessOrEqual',
    'dateAfter', 'dateBefore',
    'isEmpty', 'isNotEmpty',
]);

// Best-effort parse of a sheet cell as a date/time — covers both a Google
// Forms auto-timestamp ("8/27/2026 16:12:06", locale-dependent) and the
// datetime-local value the condition builder's date picker produces
// ("2026-08-27T16:12"). No timezone is attached to either side, so this
// compares in whatever timezone the machine parsing it is in — good enough
// for "pull the ones after this point," not a source of truth across zones.
function parseSheetDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
}

// caseSensitive only affects the text operators (equals/notEquals/
// contains/notContains) — it's meaningless for the numeric, date, and
// empty/not-empty checks, so those never touch it and keep reading the
// plain trimmed value/target regardless of how the toggle is set.
function cellMatchesCondition(cell, operator, targetValue, caseSensitive) {
    const value = String(cell || '').trim();
    const target = String(targetValue || '').trim();
    const cv = caseSensitive ? value : value.toLowerCase();
    const ct = caseSensitive ? target : target.toLowerCase();
    switch (operator) {
        case 'equals': return cv === ct;
        case 'notEquals': return cv !== ct;
        case 'contains': return cv.includes(ct);
        case 'notContains': return !cv.includes(ct);
        case 'greaterThan': return parseFloat(value) > parseFloat(target);
        case 'lessThan': return parseFloat(value) < parseFloat(target);
        case 'greaterOrEqual': return parseFloat(value) >= parseFloat(target);
        case 'lessOrEqual': return parseFloat(value) <= parseFloat(target);
        case 'dateAfter': {
            const cellDate = parseSheetDate(value), targetDate = parseSheetDate(target);
            return !!cellDate && !!targetDate && cellDate.getTime() > targetDate.getTime();
        }
        case 'dateBefore': {
            const cellDate = parseSheetDate(value), targetDate = parseSheetDate(target);
            return !!cellDate && !!targetDate && cellDate.getTime() < targetDate.getTime();
        }
        case 'isEmpty': return value === '';
        case 'isNotEmpty': return value !== '';
        default: return false;
    }
}

// Evaluates a flat left-to-right chain of conditions — each condition's
// `join` ('AND'/'OR', absent on the first) combines it with the running
// result so far, the same way you'd read a row of spreadsheet formula
// terms. No parentheses/precedence — that's more control than a no-code
// trigger builder needs, and keeps the UI a straight list of rows.
function evaluateConditions(conditions, headers, row) {
    if (!Array.isArray(conditions) || !conditions.length) return false;
    let result = null;
    for (const cond of conditions) {
        const idx = headers.indexOf(cond.column);
        const cell = idx >= 0 ? row[idx] : '';
        const matched = cellMatchesCondition(cell, cond.operator, cond.value, cond.caseSensitive);
        result = result === null ? matched : (cond.join === 'OR' ? (result || matched) : (result && matched));
    }
    return !!result;
}

// Configs saved before the condition builder existed only have a single
// triggerColumn/triggerValue/matchMode — translate them into an equivalent
// one-condition list so old watchers keep working without a re-save.
function watcherConditions(cfg) {
    if (Array.isArray(cfg.conditions) && cfg.conditions.length) return cfg.conditions;
    if (cfg.triggerColumn) {
        return [{ column: cfg.triggerColumn, operator: 'contains', value: cfg.triggerValue }];
    }
    return [];
}

// ── Grouped condition model (the current format) ─────────────────────────────
// A node is either a leaf {column, operator, value} or a group
// {match:'all'|'any', children:[node,…]}. Groups nest arbitrarily, so the
// UI can express (A AND B) OR C and A AND (B OR C) unambiguously — no
// operator precedence to reason about, unlike the old flat left-to-right list.
function evaluateNode(node, headers, row) {
    if (!node) return false;
    if (Array.isArray(node.children)) {
        const kids = node.children;
        if (!kids.length) return false;
        return node.match === 'any'
            ? kids.some(k => evaluateNode(k, headers, row))
            : kids.every(k => evaluateNode(k, headers, row));
    }
    const idx = headers.indexOf(node.column);
    const cell = idx >= 0 ? row[idx] : '';
    return cellMatchesCondition(cell, node.operator, node.value, node.caseSensitive);
}

// Unified "does this row trigger?" — prefers the grouped tree, falls back to
// the old flat list / legacy single-trigger config for watchers saved before
// the group model existed.
function watcherMatches(cfg, headers, row) {
    if (cfg.conditionGroup && Array.isArray(cfg.conditionGroup.children)) {
        return evaluateNode(cfg.conditionGroup, headers, row);
    }
    return evaluateConditions(watcherConditions(cfg), headers, row);
}

// Every column a tree references, so poll-time validation can confirm the
// sheet still has them and back-fill can key off the right cells.
function groupColumns(node, out = []) {
    if (!node) return out;
    if (Array.isArray(node.children)) node.children.forEach(k => groupColumns(k, out));
    else if (node.column) out.push(node.column);
    return out;
}

// Validate/clean an incoming tree from the dashboard: enforce the operator
// whitelist, cap nesting depth and total node count (a runaway payload guard),
// and drop leaves with no column. Returns null if nothing usable survives.
function sanitizeGroup(node, depth = 0, budget = { nodes: 0 }) {
    if (!node || depth > 4 || budget.nodes > 100) return null;
    budget.nodes++;
    if (Array.isArray(node.children)) {
        const children = node.children
            .map(k => sanitizeGroup(k, depth + 1, budget))
            .filter(Boolean);
        if (!children.length) return null;
        return { match: node.match === 'any' ? 'any' : 'all', children };
    }
    const column = String(node.column || '').trim();
    if (!column) return null;
    return {
        column,
        operator: CONDITION_OPERATORS.has(node.operator) ? node.operator : 'contains',
        value: String(node.value || '').trim(),
        caseSensitive: !!node.caseSensitive,
    };
}

// A row's *position* identity: timestamp + email, always — independent of
// oneTicketPerEmail. This answers "have I looked at this exact row before",
// nothing more. It's what the connect-time skip-existing sweep records
// (see the sheet-watch connect route below), and what every poll checks
// first, so a row that predates the watcher is never re-examined —
// including never re-validated, never re-issued — regardless of whether its
// email happens to match some other row entirely.
//
// Falls back to the row's own index whenever the timestamp cell is blank,
// not just when there's no Timestamp column at all — a live Google Form
// submission always auto-stamps, but a row typed or pasted directly into
// the sheet doesn't, and a sheet with any history of that has more than
// one blank-timestamp row. Using the literal empty string as "the
// timestamp" collapses every blank-timestamp row for the same email onto
// one identical key, so sweeping one already-blank historical row as
// "existing" silently also swallows every future blank-timestamp row from
// that same address — including a brand new one added after a reconnect,
// which is indistinguishable from the old one by timestamp alone.
function watcherRowPositionKey(row, rowIndex, tsIdx, email) {
    const ts = tsIdx >= 0 ? String(row[tsIdx]).trim() : '';
    return `${ts || 'row' + rowIndex}|${email.toLowerCase()}`;
}

// A row's dedupe key for actually issuing: the position key, unless
// cfg.oneTicketPerEmail is set, in which case it's just the email — a
// second *new* row from the same address is treated as already handled.
// Deliberately only ever recorded by pollSheetWatcher on a real successful
// issue (see below), never by the skip-existing sweep — an email merely
// appearing somewhere in the sheet's history is not itself a block, only
// one that has actually received a ticket through this watcher is. That
// split is what lets "ignore everything already in the sheet" and "one
// ticket per email" both hold at once: a brand-new row from someone whose
// email happens to show up in old, never-issued rows still gets a ticket;
// a second new row from an email that already got one does not.
function watcherRowKey(row, rowIndex, tsIdx, email, cfg) {
    if (cfg?.oneTicketPerEmail) return email.toLowerCase();
    return watcherRowPositionKey(row, rowIndex, tsIdx, email);
}

// sheetWatcherSeen deliberately outlives the ticket it caused (see
// watcherRowKey above) — that's what stops a re-fetched row from looping
// forever. But it means deleting someone's ticket on an event with
// oneTicketPerEmail left their address permanently unable to receive
// another one through the sheet, even though the ticket that "used up"
// their one shot is gone. Deleting the ticket now also clears the bare-email
// key, so a *future, different* row for that address can issue again. It
// deliberately does NOT touch the row's own position key (watcherRowPositionKey)
// — the literal row that already issued stays marked seen, so re-polling an
// unchanged sheet can't resurrect the exact same submission over and over.
function clearSheetWatcherEmailBlock(eventId, email) {
    if (!email) return;
    const watcher = stmt.sheetWatchers.byEventId.get(eventId);
    if (!watcher) return;
    try {
        if (watcherConfig(watcher).oneTicketPerEmail) {
            stmt.sheetWatcherSeen.deleteByKey.run(eventId, email.toLowerCase());
        }
    } catch {}
}

// A poll processes rows one at a time, each through a real internal HTTP
// round-trip (see below) — on a large sheet that easily runs past the
// scheduler's own 1-second tick, and lastPolledAt isn't written until the
// whole pass finishes. Left alone, that means a slow poll is still "due" the
// next time the tick (or a manual "Check now", or Boost) checks — starting
// a second, fully concurrent pass over the same watcher, which races the
// first on `sheetWatcherSeen` and double-issues whichever rows land in the
// gap between the two. pollSheetWatcherOnce coalesces every caller onto the
// same in-flight run per watcher instead.
const sheetPollInFlight = new Map(); // watcherId -> in-flight poll promise
function pollSheetWatcherOnce(watcher) {
    const existing = sheetPollInFlight.get(watcher.id);
    if (existing) return existing;
    const p = pollSheetWatcher(watcher).finally(() => sheetPollInFlight.delete(watcher.id));
    sheetPollInFlight.set(watcher.id, p);
    return p;
}

async function pollSheetWatcher(watcher) {
    const cfg = watcherConfig(watcher);
    const conditionCols = cfg.conditionGroup ? groupColumns(cfg.conditionGroup) : watcherConditions(cfg).map(c => c.column);
    const summary = { matched: 0, issued: 0, alreadySeen: 0, failed: 0 };
    let lastError = null;
    try {
        const { headers, rows } = await fetchSheetRows(watcher.csvUrl);
        const need = (name, label) => {
            const i = headers.indexOf(name);
            if (i === -1) throw new Error(`${label} column "${name}" not found — did the sheet's headers change?`);
            return i;
        };
        if (!conditionCols.length) throw new Error('No trigger conditions configured');
        conditionCols.forEach(c => need(c, 'Condition'));
        const firstIdx = need(cfg.firstNameColumn, 'First-name');
        const emailIdx = need(cfg.emailColumn, 'Email');
        const lastIdx = cfg.lastNameColumn ? headers.indexOf(cfg.lastNameColumn) : -1;
        const tsIdx = headers.findIndex(h => h.toLowerCase().includes('timestamp'));
        const apiKey = ensureEventApiKey(watcher.eventId);

        for (let r = 0; r < rows.length; r++) {
            const row = rows[r];
            if (!watcherMatches(cfg, headers, row)) continue;
            summary.matched++;

            // Checked before any validation, deliberately — a row already
            // marked seen (issued before, or swept into "seen" at connect
            // time by the include-existing-rows skip) is done either way,
            // and re-validating it every poll forever just to re-report the
            // same unfixable problem (e.g. a legacy row with no real email)
            // is noise, not signal.
            const email = String(row[emailIdx] || '').trim();
            const positionKey = watcherRowPositionKey(row, r, tsIdx, email);
            if (stmt.sheetWatcherSeen.exists.get(watcher.eventId, positionKey)) { summary.alreadySeen++; continue; }
            // Separately, under oneTicketPerEmail: has this address already
            // gotten a ticket from a *different* row (checked only here, not
            // by the skip-existing sweep — see watcherRowKey above).
            const key = watcherRowKey(row, r, tsIdx, email, cfg);
            if (key !== positionKey && stmt.sheetWatcherSeen.exists.get(watcher.eventId, key)) { summary.alreadySeen++; continue; }
            if (!email.includes('@')) { summary.failed++; lastError = `Row ${r + 2}: missing or invalid email`; continue; }

            let firstName = String(row[firstIdx] || '').trim();
            let lastName = lastIdx >= 0 ? String(row[lastIdx] || '').trim() : '';
            if (!lastName && firstName.includes(' ')) {
                const parts = firstName.split(/\s+/);
                firstName = parts.shift();
                lastName = parts.join(' ');
            }
            if (!firstName) { summary.failed++; lastError = `Row ${r + 2}: missing first name`; continue; }

            // Copy selected columns onto the ticket, renaming to the custom
            // label the organizer chose (form-question headers are often long
            // and ugly — "What size shirt? (S/M/L)" → "Shirt Size").
            const customFields = {};
            (cfg.extraColumns || []).forEach(name => {
                const i = headers.indexOf(name);
                if (i >= 0 && String(row[i] || '').trim()) {
                    const label = (cfg.extraColumnLabels && cfg.extraColumnLabels[name]) || name;
                    customFields[label] = String(row[i]).trim();
                }
            });

            // Ticket count: fixed by default, or pulled per-row from a column
            // (e.g. a "How many guests?" answer). Strip non-digits so "+3" or
            // "3 people" still parse; cap so a typo can't issue hundreds. In
            // column mode an empty/unparseable cell means 1 (they're coming,
            // they just didn't say how many).
            let ticketCount = cfg.ticketCountColumn ? 1 : (cfg.ticketCount || 1);
            if (cfg.ticketCountColumn) {
                const tci = headers.indexOf(cfg.ticketCountColumn);
                if (tci >= 0) {
                    const parsed = parseInt(String(row[tci] || '').replace(/[^0-9]/g, ''), 10);
                    if (Number.isFinite(parsed) && parsed > 0) ticketCount = Math.min(parsed, 50);
                }
            }

            // Issue through the real register-bulk route so capacity checks,
            // audit logging, and the ticket email all stay on one code path.
            const resp = await fetch(`http://127.0.0.1:${PORT}/api/register-bulk`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    firstName,
                    lastName: lastName || '(none)',
                    email,
                    eventId: watcher.eventId,
                    ticketCount,
                    apiKey,
                    customFields,
                    // Passed straight through, undefined included: register-bulk
                    // treats an explicit flag as final and anything else as
                    // "fall back to the event's skipConfirmationEmails". Sending
                    // `cfg.sendEmail !== false` here would turn an unset watcher
                    // into a hard `true` and silently override that setting.
                    sendEmail: cfg.sendEmail,
                    // With "dedupe by email" off, the organiser is explicitly
                    // asking for a separate ticket per row even from a repeat
                    // address — register-bulk's own duplicate-email guard
                    // must not silently swallow those, so tell it to allow
                    // one here. With it on, this watcher's own key is already
                    // the bare email (watcherRowKey above), so a second row
                    // from the same address never reaches this call at all —
                    // force is irrelevant either way in that mode.
                    force: !cfg.oneTicketPerEmail,
                }),
            });
            if (resp.ok) {
                // Both keys: this literal row (so a re-fetch of the sheet
                // never reprocesses it) and, under oneTicketPerEmail, the
                // bare email too (so a *different* future row from the same
                // address is now correctly blocked — it wasn't before this).
                stmt.sheetWatcherSeen.insert.run(watcher.eventId, positionKey, new Date().toISOString());
                if (key !== positionKey) stmt.sheetWatcherSeen.insert.run(watcher.eventId, key, new Date().toISOString());
                const respBody = await resp.json().catch(() => ({}));
                if (respBody.alreadyRegistered) {
                    // register-bulk's own duplicate-email guard caught this
                    // one, not us — count it as already handled, not a fresh
                    // issue, so "Issued: N" doesn't overcount.
                    summary.alreadySeen++;
                    log('sheet-watch', `[already-registered] ${firstName} ${lastName || ''} <${email}> — event: ${watcher.eventId}`, { eventId: watcher.eventId });
                } else {
                    stmt.sheetWatchers.incrementIssued.run(1, watcher.id);
                    summary.issued++;
                    log('sheet-watch', `[issued] ${firstName} ${lastName || ''} <${email}> — event: ${watcher.eventId}`, { eventId: watcher.eventId });
                }
            } else {
                // Deliberately NOT marked seen — a transient failure (e.g. at
                // capacity) retries on the next poll instead of losing the row.
                summary.failed++;
                const body = await resp.text().catch(() => '');
                lastError = `Row ${r + 2} (${email}): HTTP ${resp.status} ${body.slice(0, 200)}`;
                log('sheet-watch', `[ERR] ${lastError}`, { eventId: watcher.eventId });
            }
        }
    } catch (err) {
        lastError = err.message;
        log('sheet-watch', `[ERR] Poll failed — watcher: ${watcher.id}  ${err.message}`, { eventId: watcher.eventId });
    }
    stmt.sheetWatchers.setPollResult.run(new Date().toISOString(), lastError, watcher.id);
    return summary;
}

// Boost sync: while boostUntil is in the future the watcher polls every
// boostSeconds instead of every intervalMinutes. It exists for the few
// minutes when a room full of people is filling the form in at once — a
// 2-minute interval there means a hundred names land in one lump and then
// nothing for another two minutes, which is exactly what the giveaway pot
// can't smooth over. Bounds keep an over-eager boost from becoming a scraper:
// at most one request every BOOST_MIN_SECONDS, for at most BOOST_MAX_MINUTES.
const BOOST_MIN_SECONDS = 3;
const BOOST_MAX_SECONDS = 60;
const BOOST_MAX_MINUTES = 90;
const SHEET_POLL_TICK_MS = 1000;

function watcherBoostActive(w) {
    return !!(w.boostUntil && Date.parse(w.boostUntil) > Date.now());
}

// How long since the last poll before this watcher is due again. The normal
// path keeps its original 5s of slack so a 2-minute watcher isn't pushed to
// 2.5 minutes by the tick granularity; a boosted one is already fine-grained.
function watcherPollDueMs(w) {
    if (watcherBoostActive(w)) {
        const secs = Math.min(BOOST_MAX_SECONDS, Math.max(BOOST_MIN_SECONDS, w.boostSeconds || 5));
        return secs * 1000;
    }
    return Math.max(0, (w.intervalMinutes || 2) * 60 * 1000 - 5000);
}

// What the dashboard and the giveaway page see: the row plus its parsed
// config and the derived boost state, so no client has to re-implement the
// expiry arithmetic (and disagree with the server about whether it's on).
function sheetWatcherView(w) {
    if (!w) return null;
    const active = watcherBoostActive(w);
    return {
        ...w,
        config: watcherConfig(w),
        boostActive: active,
        boostSecondsLeft: active ? Math.max(0, Math.round((Date.parse(w.boostUntil) - Date.now()) / 1000)) : 0,
        pollEverySeconds: Math.round(watcherPollDueMs(w) / 1000) || 1,
    };
}

// Scheduler: wakes every second and polls each enabled watcher whose interval
// has elapsed. The tick is cheap (one indexed SELECT over a handful of rows);
// the poll itself — one small HTTP GET plus a few ms of parsing — still only
// happens when a watcher is actually due.
let sheetPollBusy = false;
setInterval(async () => {
    if (sheetPollBusy) return;
    sheetPollBusy = true;
    try {
        const now = Date.now();
        for (const w of stmt.sheetWatchers.allEnabled.all()) {
            const last = w.lastPolledAt ? new Date(w.lastPolledAt).getTime() : 0;
            if (now - last >= watcherPollDueMs(w)) await pollSheetWatcherOnce(w);
        }
    } catch (err) {
        log('sheet-watch', `[ERR] Poll loop: ${err.message}`);
    } finally {
        sheetPollBusy = false;
    }
}, SHEET_POLL_TICK_MS);

// Fetch the sheet once and return headers + rows + auto-suggested column
// mapping, so the dashboard can offer dropdowns instead of typing. Used to
// cap at 10 rows, which was fine for spot-checking a handful of test
// submissions but told the organiser nothing about how a real, several
// -thousand-row response sheet would actually be handled. Later raised to a
// 50,000-row cap, then dropped entirely: the live watcher itself already
// scans every row of the sheet with no cap on every poll (see
// pollSheetWatcher), so a preview that stopped short of the real count was
// the only place in the feature that couldn't show what the watcher would
// actually do — and dashboard.html's match-preview table is virtualized
// (renders only the rows scrolled into view), so there's no longer a
// DOM-cost reason to hold anything back either.
app.post('/api/event/:id/sheet-watch/preview', requireAuth, async (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const url = String(req.body?.url || '').trim();
    if (!url) return res.status(400).json({ error: 'url required' });
    const csvUrl = sheetCsvUrl(url);
    if (!csvUrl) return res.status(400).json({ error: "This does not appear to be a Google Sheets link. Please paste the sheet's URL from your browser's address bar." });
    try {
        const { headers, rows } = await fetchSheetRows(csvUrl);
        const lower = headers.map(h => h.toLowerCase());
        const findH = (...words) => {
            const i = lower.findIndex(h => words.some(w => h.includes(w)));
            return i === -1 ? null : headers[i];
        };
        res.json({
            headers,
            sampleRows: rows,
            rowCount: rows.length,
            truncated: false,
            suggested: {
                conditionColumn: findH('check any', 'apply', 'interest'),
                firstNameColumn: findH('first name') || findH('name'),
                lastNameColumn: findH('last name'),
                emailColumn: findH('email'),
            },
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.get('/api/event/:id/sheet-watch', requireAuth, (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const w = stmt.sheetWatchers.byEventId.get(req.params.id);
    if (!w) return res.json({ watcher: null });
    res.json({ watcher: { ...sheetWatcherView(w), seenCount: stmt.sheetWatcherSeen.countByEventId.get(w.eventId).cnt } });
});

// Create or update the event's watcher.
app.post('/api/event/:id/sheet-watch', requireAuth, async (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const { url, conditionGroup, conditions, firstNameColumn, lastNameColumn, emailColumn, extraColumns, extraColumnLabels, ticketCountColumn, intervalMinutes, ticketCount, includeExisting, oneTicketPerEmail, sendEmail } = req.body || {};
    // New grouped format (preferred); fall back to the old flat list if a
    // client still sends it.
    const cleanGroup = conditionGroup ? sanitizeGroup(conditionGroup) : null;
    const cleanConditions = Array.isArray(conditions)
        ? conditions
            .map((c, i) => ({
                column: String(c?.column || '').trim(),
                operator: CONDITION_OPERATORS.has(c?.operator) ? c.operator : 'contains',
                value: String(c?.value || '').trim(),
                caseSensitive: !!c?.caseSensitive,
                ...(i > 0 ? { join: c?.join === 'OR' ? 'OR' : 'AND' } : {}),
            }))
            .filter(c => c.column)
            .slice(0, 10)
        : [];
    const conditionCount = cleanGroup ? groupColumns(cleanGroup).length : cleanConditions.length;
    if (!url || !conditionCount || !firstNameColumn || !emailColumn) {
        return res.status(400).json({ error: 'url, at least one condition, firstNameColumn, and emailColumn are required' });
    }
    const cleanUrl = String(url).trim();
    const csvUrl = sheetCsvUrl(cleanUrl);
    if (!csvUrl) return res.status(400).json({ error: "This does not appear to be a valid sheet link." });
    const interval = Math.min(15, Math.max(1, parseInt(intervalMinutes, 10) || 2));
    const cleanExtraColumns = Array.isArray(extraColumns) ? extraColumns.slice(0, 20) : [];
    // Keep only labels for columns that are actually selected, and only when
    // the label differs from the raw header (no point storing a no-op rename).
    const cleanLabels = {};
    if (extraColumnLabels && typeof extraColumnLabels === 'object') {
        cleanExtraColumns.forEach(col => {
            const lbl = String(extraColumnLabels[col] || '').trim().slice(0, 60);
            if (lbl && lbl !== col) cleanLabels[col] = lbl;
        });
    }
    const configObj = {
        firstNameColumn,
        lastNameColumn: lastNameColumn || null,
        emailColumn,
        extraColumns: cleanExtraColumns,
        extraColumnLabels: cleanLabels,
        ticketCountColumn: ticketCountColumn ? String(ticketCountColumn) : null,
        ticketCount: Math.min(10, Math.max(1, parseInt(ticketCount, 10) || 1)),
        oneTicketPerEmail: !!oneTicketPerEmail,
    };
    // Deliberately tri-state, and deliberately only set when the client says
    // so: absent means "no preference, use the event's own setting", which is
    // not the same as false. JSON.stringify drops an undefined value, so an
    // omitted flag leaves no key behind for pollSheetWatcher to read.
    if (sendEmail !== undefined && sendEmail !== null) configObj.sendEmail = !!sendEmail;
    if (cleanGroup) configObj.conditionGroup = cleanGroup;
    else configObj.conditions = cleanConditions;
    const config = JSON.stringify(configObj);

    let watcher = stmt.sheetWatchers.byEventId.get(req.params.id);
    const isNew = !watcher;
    if (watcher) {
        stmt.sheetWatchers.updateConfig.run(cleanUrl, csvUrl, config, interval, watcher.id);
    } else {
        stmt.sheetWatchers.insert.run(nanoid(10), req.params.id, cleanUrl, csvUrl, config, interval, 1, new Date().toISOString());
    }
    watcher = stmt.sheetWatchers.byEventId.get(req.params.id);

    // On first connect, unless the user asked to back-fill existing rows,
    // mark every currently-matching row as seen so only rows submitted
    // from now on get tickets. Always by row *position* (watcherRowPositionKey),
    // never by watcherRowKey's bare-email form even under oneTicketPerEmail —
    // this must record "this specific existing row is spoken for", not "this
    // email may never receive a ticket". A sheet accumulated over months
    // routinely already contains someone's email from an earlier, unrelated
    // context; blocking a genuinely new future row from that same address
    // would defeat "one per email" (which should mean per email that has
    // actually *received* a ticket, not per email that merely exists
    // somewhere in the sheet's history) rather than honour it.
    if (isNew && !includeExisting) {
        try {
            const cfg = watcherConfig(watcher);
            const { headers, rows } = await fetchSheetRows(csvUrl);
            const emailIdx = headers.indexOf(cfg.emailColumn);
            const tsIdx = headers.findIndex(h => h.toLowerCase().includes('timestamp'));
            rows.forEach((row, r) => {
                if (!watcherMatches(cfg, headers, row)) return;
                const email = String(row[emailIdx] || '').trim();
                stmt.sheetWatcherSeen.insert.run(watcher.eventId, watcherRowPositionKey(row, r, tsIdx, email), new Date().toISOString());
            });
        } catch { /* the first scheduled poll will surface any fetch error */ }
    }

    logAudit(req, { eventId: req.params.id, action: isNew ? 'sheet_watch.connected' : 'sheet_watch.updated', details: { url: cleanUrl, conditionCount, intervalMinutes: interval } });
    res.json({ success: true, watcher: sheetWatcherView(watcher) });
});

// Boost sync on/off. `minutes: 0` ends the boost immediately; anything else
// starts (or extends) one running from now. Turning it on polls once straight
// away so the operator sees the effect the moment they press the button rather
// than up to boostSeconds later.
app.post('/api/event/:id/sheet-watch/boost', requireAuth, async (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const w = stmt.sheetWatchers.byEventId.get(req.params.id);
    if (!w) return res.status(404).json({ error: 'No sheet watcher configured for this event' });

    const minutes = Math.min(BOOST_MAX_MINUTES, Math.max(0, parseInt(req.body?.minutes, 10) || 0));
    const seconds = Math.min(BOOST_MAX_SECONDS, Math.max(BOOST_MIN_SECONDS, parseInt(req.body?.seconds, 10) || 5));

    if (!minutes) {
        stmt.sheetWatchers.setBoost.run(null, seconds, w.id);
        log('sheet-watch', `[boost] Off — watcher: ${w.id}  event: ${req.params.id}`);
        logAudit(req, { eventId: req.params.id, action: 'sheet_watch.boostStopped', details: {} });
        const off = stmt.sheetWatchers.byEventId.get(req.params.id);
        return res.json({ success: true, watcher: sheetWatcherView(off) });
    }

    const until = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    stmt.sheetWatchers.setBoost.run(until, seconds, w.id);
    log('sheet-watch', `[boost] On — watcher: ${w.id}  every ${seconds}s until ${until}`);
    logAudit(req, { eventId: req.params.id, action: 'sheet_watch.boostStarted', details: { minutes, seconds } });

    let summary = null;
    if (w.enabled) {
        try { summary = await pollSheetWatcherOnce(stmt.sheetWatchers.byEventId.get(req.params.id)); } catch (_) {}
    }
    const fresh = stmt.sheetWatchers.byEventId.get(req.params.id);
    res.json({ success: true, summary, watcher: sheetWatcherView(fresh) });
});

// Manual "Check now".
app.post('/api/event/:id/sheet-watch/poll', requireAuth, async (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const w = stmt.sheetWatchers.byEventId.get(req.params.id);
    if (!w) return res.status(404).json({ error: 'No sheet watcher configured for this event' });
    const summary = await pollSheetWatcherOnce(w);
    const fresh = stmt.sheetWatchers.byEventId.get(req.params.id);
    res.json({ success: true, summary, watcher: sheetWatcherView(fresh) });
});

app.post('/api/event/:id/sheet-watch/toggle', requireAuth, (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const w = stmt.sheetWatchers.byEventId.get(req.params.id);
    if (!w) return res.status(404).json({ error: 'No sheet watcher configured for this event' });
    stmt.sheetWatchers.setEnabled.run(req.body?.enabled ? 1 : 0, w.id);
    logAudit(req, { eventId: req.params.id, action: req.body?.enabled ? 'sheet_watch.resumed' : 'sheet_watch.paused', details: {} });
    res.json({ success: true });
});

app.delete('/api/event/:id/sheet-watch', requireAuth, (req, res) => {
    if (!canManageEvent(req, req.params.id)) return res.status(403).json({ error: 'Admin access required' });
    const w = stmt.sheetWatchers.byEventId.get(req.params.id);
    if (!w) return res.status(404).json({ error: 'No sheet watcher configured for this event' });
    // Disconnecting resets what counts as "already in the sheet, ignore
    // it" — a later reconnect draws that line fresh, at whatever the
    // sheet looks like at that moment (its own connect-time sweep, same
    // as a first-ever connect). What it must NOT do is let anyone get a
    // second ticket: that's guaranteed independently, by register-bulk's
    // own duplicate-email check (see emailAlreadyRegistered above) rather
    // than by this table remembering who was already issued one — so
    // clearing it here is safe even for someone who already has a ticket.
    stmt.sheetWatcherSeen.deleteByEventId.run(w.eventId);
    stmt.sheetWatchers.deleteById.run(w.id);
    logAudit(req, { eventId: req.params.id, action: 'sheet_watch.disconnected', details: { url: w.url } });
    res.json({ success: true });
});

// Sharing hangs off a sheetLink, which an event may not have yet (it only
// exists once someone shares or connects a sheet). Create one on demand.
function ensureSheetLink(event) {
    const existing = stmt.sheetLinks.byEventId.get(event.id);
    if (existing) return existing;
    const link = { id: nanoid(10), token: nanoid(20), spreadsheetId: 'manual', sheetName: event.name, eventId: event.id, createdAt: new Date().toISOString(), apiKey: nanoid(24) };
    stmt.sheetLinks.insert.run(link.id, link.token, link.spreadsheetId, link.sheetName, link.eventId, link.createdAt, link.apiKey);
    return link;
}

// Hand an event to another account. Only a real owner (or the admin) can do
// this, since it's the one action that takes control away from the person who
// has it. The outgoing owner keeps a full-capability share rather than being
// locked out of their own event — they can be revoked afterwards like anyone.
app.post('/api/event/:id/transfer-ownership', requireAuth, (req, res) => {
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ error: 'email is required' });

    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userOwnsEvent(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'Only the event owner can transfer ownership' });
    }

    const target = rowToUser(stmt.users.byEmail.get(String(email).toLowerCase()));
    if (!target) return res.status(404).json({ error: 'User ' + email + ' does not have an account. They must register first.' });
    if (target.id === event.userId) return res.status(400).json({ error: 'That user already owns this event' });

    const previousOwner = rowToUser(stmt.users.byId.get(event.userId));
    const link = ensureSheetLink(event);

    db.transaction(() => {
        stmt.events.setOwner.run(target.id, event.id);
        // The new owner's old share row is now redundant — ownership already
        // grants everything, and leaving it would show them twice.
        const targetShare = stmt.sheetAccess.byLinkAndUser.get(link.id, target.id);
        if (targetShare) stmt.sheetAccess.deleteById.run(targetShare.id);
        // Keep the outgoing owner in the room with full permissions.
        if (previousOwner) {
            const caps = JSON.stringify(ROLE_CAPABILITIES.full);
            const existing = stmt.sheetAccess.byLinkAndUser.get(link.id, previousOwner.id);
            if (existing) stmt.sheetAccess.setGrant.run('full', caps, link.id, previousOwner.id);
            else stmt.sheetAccess.insert.run(nanoid(10), previousOwner.id, link.id, new Date().toISOString(), 'full', caps, req.session.userId);
        }
    })();

    logAudit(req, { eventId: event.id, action: 'event.ownership_transferred', details: { from: previousOwner?.email, to: target.email } });
    log('event-settings', `[owner] Ownership transferred — event: ${event.name}  from: ${previousOwner?.email}  to: ${target.email}  by: ${req.session.userId}`);

    if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID) {
        sendEmail({
            to: target.email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: `You now own ${event.name}`,
            html: `
                <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:520px;margin:auto;padding:32px 24px;background:#fff;border-radius:12px;border:1px solid #e5e7eb;">
                    <div style="margin-bottom:24px;"><div style="background:#1a1f3c;display:inline-block;padding:14px 20px;border-radius:12px;"><span style="color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.5px;">WTS Tickets</span></div></div>
                    <h2 style="color:#1a1f3c;margin:0 0 8px;">Ownership Transferred</h2>
                    <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 12px;"><strong>${previousOwner?.email || 'An administrator'}</strong> has transferred ownership of <strong>${event.name}</strong> to you. You now have full control of the event, including management of access for other users.</p>
                    <div style="text-align:center;margin:28px 0 8px;">
                        <a href="${BASE_URL}/login.html" style="background:#1a1f3c;color:#fff;text-decoration:none;padding:14px 36px;border-radius:10px;font-weight:700;font-size:15px;display:inline-block;">Open the dashboard</a>
                    </div>
                </div>`,
        }).catch(() => {});
    }

    res.json({ success: true, owner: { userId: target.id, email: target.email } });
});

// Resolve what a share request is actually asking for. `capabilities` wins
// when present; otherwise the legacy `permission` role is expanded. Returns
// null when the request names no capability we recognise.
function resolveRequestedGrant({ permission, capabilities }) {
    const explicit = normalizeCapabilities(capabilities);
    if (explicit && explicit.length) return { role: roleForCapabilities(explicit), capabilities: explicit };
    if (permission === 'full' || permission === 'view') {
        const caps = ROLE_CAPABILITIES[permission].slice();
        return { role: permission, capabilities: caps };
    }
    return null;
}

app.post('/api/sheet/share', requireAuth, async (req, res) => {
    const { eventId, email, permission, capabilities } = req.body;
    if (!eventId || !email) return res.status(400).json({ error: 'Missing fields' });

    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'manage_access')) {
        return res.status(403).json({ error: 'Permission denied to share room' });
    }

    const grant = resolveRequestedGrant({ permission, capabilities });
    if (!grant) return res.status(400).json({ error: 'Select at least one permission to grant' });
    // Only a real owner can pass on the right to manage access; a collaborator
    // who merely holds `manage_access` can't mint more people like themselves.
    if (grant.capabilities.includes('manage_access') && !userOwnsEvent(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'Only the event owner can grant permission to manage access' });
    }

    const link = ensureSheetLink(event);

    const targetUser = rowToUser(stmt.users.byEmail.get(email.toLowerCase()));
    if (!targetUser) return res.status(404).json({ error: 'User ' + email + ' does not have an account. They must register first.' });
    if (targetUser.id === req.session.userId) return res.status(400).json({ error: 'Cannot share with yourself' });
    if (targetUser.id === event.userId) return res.status(400).json({ error: 'That user already owns this event' });

    const capsJson = JSON.stringify(grant.capabilities);
    const existingAccess = stmt.sheetAccess.byLinkAndUser.get(link.id, targetUser.id);
    if (existingAccess) {
        stmt.sheetAccess.setGrant.run(grant.role, capsJson, link.id, targetUser.id);
    } else {
        stmt.sheetAccess.insert.run(nanoid(10), targetUser.id, link.id, new Date().toISOString(), grant.role, capsJson, req.session.userId);
    }
    logAudit(req, { eventId: event.id, action: 'access.granted', details: { email: targetUser.email, permission: grant.role, capabilities: grant.capabilities } });

    if (process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID) {
        const permissionLabel = grant.role === 'full' ? 'full' : grant.role === 'view' ? 'view' : 'custom';
        sendEmail({
            to: targetUser.email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: `${user?.email} shared access to ${event.name}`,
            html: `
                <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:520px;margin:auto;padding:32px 24px;background:#fff;border-radius:12px;border:1px solid #e5e7eb;">
                    <div style="margin-bottom:24px;"><div style="background:#1a1f3c;display:inline-block;padding:14px 20px;border-radius:12px;"><span style="color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.5px;">WTS Tickets</span></div></div>
                    <h2 style="color:#1a1f3c;margin:0 0 8px;">Access Granted</h2>
                    <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 12px;"><strong>${user?.email}</strong> has shared <strong>${permissionLabel}</strong> access to <strong>${event.name}</strong> with you.</p>
                    <p style="color:#64748b;font-size:14px;line-height:1.6;margin:0 0 28px;">Please log in to view it.</p>
                    <div style="text-align:center;margin-bottom:8px;">
                        <a href="${BASE_URL}/login.html" style="background:#1a1f3c;color:#fff;text-decoration:none;padding:14px 36px;border-radius:10px;font-weight:700;font-size:15px;display:inline-block;">Log In</a>
                    </div>
                </div>`,
        }).catch(() => {});
    }

    res.json({ success: true, message: 'Access granted' });
});

// Change an existing collaborator's permissions without having to revoke and
// re-share them.
app.patch('/api/sheet/access/:id', requireAuth, (req, res) => {
    const access = stmt.sheetAccess.byId.get(req.params.id);
    if (!access) return res.status(404).json({ error: 'Access entry not found' });

    const link = stmt.sheetLinks.byId.get(access.sheetLinkId);
    const event = link && link.eventId ? rowToEvent(stmt.events.byId.get(link.eventId)) : null;
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventCapability(req.session.userId, event.id, 'manage_access')) {
        return res.status(403).json({ error: 'You do not have permission to manage access for this event' });
    }
    // Nobody edits their own grant — that's the one way to quietly promote
    // yourself past what the owner gave you.
    if (access.userId === req.session.userId && !userOwnsEvent(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'You cannot change your own permissions' });
    }

    const grant = resolveRequestedGrant(req.body || {});
    if (!grant) return res.status(400).json({ error: 'Select at least one permission to grant' });
    if (grant.capabilities.includes('manage_access') && !userOwnsEvent(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'Only the event owner can grant permission to manage access' });
    }

    stmt.sheetAccess.setGrantById.run(grant.role, JSON.stringify(grant.capabilities), access.id);
    const targetUser = rowToUser(stmt.users.byId.get(access.userId));
    logAudit(req, { eventId: event.id, action: 'access.updated', details: { email: targetUser?.email, permission: grant.role, capabilities: grant.capabilities } });
    res.json({ success: true, role: grant.role, capabilities: grant.capabilities });
});

// Revoke access to a room
app.delete('/api/sheet/access/:id', requireAuth, async (req, res) => {
    const access = stmt.sheetAccess.byId.get(req.params.id);
    if (!access) return res.status(404).json({ error: 'Access entry not found' });

    const link = stmt.sheetLinks.byId.get(access.sheetLinkId);
    const event = link && link.eventId ? rowToEvent(stmt.events.byId.get(link.eventId)) : null;

    // Anyone may hand back their own access; removing someone else needs the
    // permission to manage access on that event.
    const removingSelf = access.userId === req.session.userId;
    if (!removingSelf && !(event && userHasEventCapability(req.session.userId, event.id, 'manage_access'))) {
        return res.status(403).json({ error: 'Not authorized to revoke others' });
    }

    stmt.sheetAccess.deleteById.run(req.params.id);
    const revokedUser = rowToUser(stmt.users.byId.get(access.userId));
    logAudit(req, { eventId: access.hidden ? null : event?.id, action: 'access.revoked', details: { email: revokedUser?.email, ...(access.hidden ? { eventId: event?.id, hidden: true } : {}) } });
    res.json({ success: true });
});

// The admin's own way into someone else's room. Deliberately separate from
// /api/sheet/share, which refuses to share with yourself. `silent` marks the
// grant hidden: it works like any other (rooms list, phone app, capabilities)
// but never appears on the room's sharing list, in its access count, in a
// duplicate's copied access, or in that event's own audit log.
app.post('/api/admin/event/:id/add-self', requireAdmin, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (event.userId === req.session.userId) return res.status(400).json({ error: 'You already own this room' });

    const silent = !!req.body?.silent;
    const me = rowToUser(stmt.users.byId.get(req.session.userId));
    const link = ensureSheetLink(event);
    const caps = CAPABILITY_KEYS.slice();
    const role = roleForCapabilities(caps);

    const existing = stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId);
    let accessId;
    if (existing) {
        stmt.sheetAccess.setGrant.run(role, JSON.stringify(caps), link.id, req.session.userId);
        accessId = existing.id;
    } else {
        accessId = nanoid(10);
        stmt.sheetAccess.insert.run(accessId, req.session.userId, link.id, new Date().toISOString(), role, JSON.stringify(caps), req.session.userId);
    }
    stmt.sheetAccess.setHiddenById.run(silent ? 1 : 0, accessId);

    logAudit(req, {
        eventId: silent ? null : event.id,
        action: silent ? 'access.self_added_silent' : 'access.granted',
        details: silent
            ? { email: me?.email, eventId: event.id, eventName: event.name }
            : { email: me?.email, permission: role, capabilities: caps },
    });
    res.json({ success: true, myAccess: { id: accessId, hidden: silent } });
});

// Leave a room the admin added themselves to (silent or not).
app.delete('/api/admin/event/:id/add-self', requireAdmin, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const link = stmt.sheetLinks.byEventId.get(event.id);
    const access = link ? stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId) : null;
    if (!access) return res.status(404).json({ error: 'You have no access entry on this room' });

    stmt.sheetAccess.deleteById.run(access.id);
    const me = rowToUser(stmt.users.byId.get(req.session.userId));
    logAudit(req, {
        eventId: access.hidden ? null : event.id,
        action: 'access.revoked',
        details: { email: me?.email, ...(access.hidden ? { eventId: event.id, hidden: true } : {}) },
    });
    res.json({ success: true });
});

// ── 24-hour reminder emails ────────────────────────────────────────────────

function buildReminderHtml(event, customMessage) {
    const hours = event.reminderHoursBefore ?? 24;
    const timeLabel = hours === 24 ? 'tomorrow' : hours < 24 ? `in ${hours} hour${hours !== 1 ? 's' : ''}` : `in ${Math.round(hours / 24)} day${Math.round(hours / 24) !== 1 ? 's' : ''}`;
    const msg = (customMessage || `This is a reminder that ${event.name} is scheduled to take place ${timeLabel}.`)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    return `
        <div style="margin:0;padding:0;background:#f3f4f6;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
        <tr><td align="center" style="padding:24px 16px;">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr><td style="background:#059669;padding:24px 32px;text-align:center;">
            <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:rgba(255,255,255,0.8);text-transform:uppercase;letter-spacing:1px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">Event Reminder</p>
            <h1 style="margin:8px 0 0;font-size:26px;font-weight:800;color:#fff;line-height:1.2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">Reminder: ${event.name}</h1>
          </td></tr>
          <tr><td style="padding:32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <p style="font-size:15px;color:#374151;margin:0 0 20px;line-height:1.6;">Hello,</p>
            <p style="font-size:14px;color:#666;margin:0 0 24px;line-height:1.6;">Your event is scheduled to take place ${timeLabel}. Details are provided below.</p>

            <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:20px;margin:24px 0;">
              <table width="100%" cellpadding="0" cellspacing="0">
                <tr><td style="padding-bottom:12px;">
                  <p style="font-weight:700;font-size:15px;color:#1a1a2e;margin:0 0 8px;">${event.name}</p>
                </td></tr>
                ${event.time ? `<tr><td style="padding-bottom:8px;">
                  <p style="color:#555;margin:0;font-size:14px;"><span style="font-weight:600;">Date & Time:</span><br>${formatEventDateRange(event)}</p>
                </td></tr>` : ''}
                ${(() => {
                    const venue = eventVenue(event);
                    if (!venue.hasAny) return '';
                    return `<tr><td>
                  <p style="color:#555;margin:0;font-size:14px;"><span style="font-weight:600;">Location:</span><br>${venue.name}${venue.name && venue.address ? '<br>' : ''}${venue.address}</p>
                </td></tr>`;
                })()}
              </table>
            </div>

            <div style="background:#f0f9ff;border-left:4px solid #0284c7;padding:16px;margin:24px 0;border-radius:6px;">
              <p style="color:#0c4a6e;white-space:pre-wrap;margin:0;font-size:14px;line-height:1.6;">${msg}</p>
            </div>

            <p style="font-size:14px;color:#666;margin:0 0 16px;line-height:1.6;"><strong>What to bring:</strong> This email contains your ticket. Please retain it, or forward it to your phone, for check-in upon arrival.</p>
            <p style="font-size:13px;color:#888;margin:0;">If you cannot locate your original ticket, reply to this email and a copy will be sent to you.</p>
          </td></tr>
        </table>
        </td></tr>
        </table>
        </div>
    `;
}

// GET reminder settings
app.get('/api/event/:id/reminder', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    res.json({
        enabled: !!event.reminderEnabled,
        message: event.reminderMessage || '',
        hoursBefore: event.reminderHoursBefore ?? 24,
        sentAt: event.reminderSentAt || null
    });
});

// PUT reminder settings
app.put('/api/event/:id/reminder', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    const { enabled, message, hoursBefore } = req.body;
    const newHours = Math.max(1, Math.min(168, parseInt(hoursBefore) || 24));
    const resetSentAt = event.reminderSentAt && newHours !== (event.reminderHoursBefore ?? 24) ? null : event.reminderSentAt;
    stmt.events.setReminder.run(!!enabled ? 1 : 0, message || '', newHours, resetSentAt, req.params.id);
    log('reminder', `[config] Settings updated — event: ${event.name}  enabled: ${!!enabled}  by: ${req.session.userId}`);
    res.json({ success: true });
});

// GET reminder email preview
app.get('/api/event/:id/reminder/preview', requireAuth, async (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).send('Event not found');
    const link = stmt.sheetLinks.byEventId.get(event.id);
    const access = link ? stmt.sheetAccess.byLinkAndUser.get(link.id, req.session.userId) : null;
    if (!userHasEventCapability(req.session.userId, event.id, 'email_attendees')) {
        return res.status(403).send('Not authorized');
    }
    res.type('html').send(buildReminderHtml(event, event.reminderMessage));
});

// Background job: check every 5 minutes for events ~24h away
setInterval(async () => {
    const now = Date.now();

    const due = stmt.events.reminderDue.all().map(rowToEvent).filter(e => {
        if (!e.time) return false; // undated event — nothing to count down to
        const hours = e.reminderHoursBefore ?? 24;
        const eventMs = new Date(e.time).getTime();
        const windowStart = now + (hours - 1) * 60 * 60 * 1000;
        const windowEnd = now + (hours + 1) * 60 * 60 * 1000;
        return eventMs >= windowStart && eventMs <= windowEnd;
    });

    for (const event of due) {
        const tickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
        const seen = new Set();
        const registrations = tickets.filter(t => {
            if (seen.has(t.registrationId)) return false;
            seen.add(t.registrationId);
            return true;
        });

        if (!registrations.length) continue;

        const replyTo = REPLY_TO_EMAIL;
        const html = buildReminderHtml(event, event.reminderMessage);
        let sent = 0;

        for (const ticket of registrations) {
            try {
                await sendEmail({
                    to: ticket.email,
                    fromName: `Tickets - ${event.name}`,
                    replyTo,
                    subject: `Reminder: ${event.name} is ${(event.reminderHoursBefore ?? 24) === 24 ? 'tomorrow' : 'coming up soon'}!`,
                    html,
                    registrationId: ticket.registrationId
                });
                sent++;
            } catch (err) {
                log('reminder', `[ERR] Send failed — email: ${ticket.email}  err: ${err.message}`, { eventId: ticket.eventId });
            }
        }

        stmt.events.setReminderSentAt.run(new Date().toISOString(), event.id);
        log('reminder', `[email] Sent to ${sent} registrant(s) — event: ${event.name} (${event.id})`, { eventId: event.id });
    }
}, 5 * 60 * 1000);

// Background job: waitlist claim-expiry auto-chain. Before this, a promoted
// offer that went unclaimed just sat there forever — nobody else got that
// seat until an organizer happened to notice and re-promote manually. Every
// 5 minutes, expire anything past its claim window and hand the seat to the
// next person waiting; if that offer also lapses, the following tick chains
// to the person after them, and so on. logAudit needs a request-shaped
// object for the actor's IP/session — this job has neither, so it logs as
// a 'system' actor rather than faking a user. WAITLIST_SWEEP_MS is a test
// hook only (unset in production, same as the other env vars listed in
// test/README.md) — a real test can shrink it instead of waiting 5 minutes
// for an unmocked sweep to actually fire.
const WAITLIST_SWEEP_REQ = { headers: {}, ip: 'system', session: {} };
const WAITLIST_SWEEP_MS = parseInt(process.env.WAITLIST_SWEEP_MS) || 5 * 60 * 1000;
setInterval(async () => {
    const nowIso = new Date().toISOString();
    const lapsed = stmt.waitlist.expiredClaims.all(nowIso).map(rowToWaitlistEntry);
    for (const entry of lapsed) {
        // Only affects the row if it's still 'notified' — guards against a
        // race with a manual promote/claim completing between the query
        // above and this write, so a seat already claimed in that window
        // can't also be handed to the next person.
        if (stmt.waitlist.setExpired.run(entry.id).changes === 0) continue;
        logAudit(WAITLIST_SWEEP_REQ, { eventId: entry.eventId, action: 'waitlist.claimExpired', details: { email: entry.email } });
        broadcastWaitlistChanged(entry.eventId);

        const event = rowToEvent(stmt.events.byId.get(entry.eventId));
        if (event && process.env.SES_FROM && process.env.AWS_ACCESS_KEY_ID) {
            // Previously the only way to learn a claim had lapsed was to
            // revisit waitlist-status.html and notice it now said "expired" —
            // nothing ever told the person it happened.
            sendEmail({
                to: entry.email,
                fromName: `Tickets - ${event.name}`,
                replyTo: REPLY_TO_EMAIL,
                subject: `Your reservation for ${event.name} has expired`,
                html: buildWaitlistExpiredEmailHtml(event),
            }).catch(() => {});
        }
        if (!event || !event.waitlistEnabled) continue;
        const next = stmt.waitlist.nextWaitingByEventId.get(entry.eventId);
        if (!next) continue;
        const nextEntry = rowToWaitlistEntry(next);
        try {
            const result = await promoteWaitlistEntry(nextEntry, event);
            if (result.success) {
                logAudit(WAITLIST_SWEEP_REQ, { eventId: event.id, action: 'waitlist.autoPromoted', details: { email: nextEntry.email, notified: !!result.notified } });
                log('waitlist', `[auto-promote] ${nextEntry.email} — event: ${event.name} (${event.id})`, { eventId: event.id });
            }
        } catch (err) {
            log('waitlist', `[ERR] Auto-promote failed — email: ${nextEntry.email}  err: ${err.message}`);
        }
    }
}, WAITLIST_SWEEP_MS);

// Background job: catch a ticket-expiry cutoff (events.ticketExpiresAt) the
// moment it passes, even though nobody clicked anything — the PUT
// /api/event/:id handler already expires eligible tickets immediately when
// a cutoff that's already in the past is saved, but a cutoff set for later
// (the normal case — "expires at midnight" set that afternoon) needs
// something watching the clock. expireTicket() no-ops on a ticket that's
// already expired (or used), and ticketsEligibleForExpiry() re-derives its
// own remaining budget from events.ticketExpiryLimit each call, so
// re-scanning the same events every tick is cheap and safe once a batch (or
// the whole limit) has already been processed. Same system-actor shape as
// WAITLIST_SWEEP_REQ, for the same reason: no real session to log audit
// entries under. TICKET_EXPIRY_SWEEP_MS is a test hook only, same as
// WAITLIST_SWEEP_MS.
const TICKET_EXPIRY_SWEEP_REQ = { headers: {}, ip: 'system', session: {} };
const TICKET_EXPIRY_SWEEP_MS = parseInt(process.env.TICKET_EXPIRY_SWEEP_MS) || 5 * 60 * 1000;
setInterval(async () => {
    const nowIso = new Date().toISOString();
    const withExpiry = stmt.events.all.all().map(rowToEvent).filter(e => e.ticketExpiresAt && e.ticketExpiresAt <= nowIso);
    for (const event of withExpiry) {
        const tickets = ticketsEligibleForExpiry(event);
        for (const ticket of tickets) {
            try { await expireTicket(ticket, event, TICKET_EXPIRY_SWEEP_REQ); }
            catch (err) { log('ticket-expiry', `[ERR] Sweep expire failed — ticket: ${ticket.id}  err: ${err.message}`, { eventId: ticket.eventId }); }
        }
    }
}, TICKET_EXPIRY_SWEEP_MS);

// Deleted events and accounts: archived at deletion, erased once this long has passed
// (privacy.html promises 90 days). Both env vars are test hooks only, like the sweeps
// above — unset in production. The backfill runs once at startup to bring deletions
// made before archiving existed onto the same schedule.
const DELETED_DATA_RETENTION_MS = parseInt(process.env.DELETED_DATA_RETENTION_MS) || 90 * 24 * 60 * 60 * 1000;
const DELETED_DATA_SWEEP_MS = parseInt(process.env.DELETED_DATA_SWEEP_MS) || 60 * 60 * 1000;
function runDeletedDataPurge() {
    try {
        const { events, accounts } = purgeExpiredDeletions(DELETED_DATA_RETENTION_MS);
        if (events || accounts) log('retention', `[purge] Erased ${events} deleted event(s), ${accounts} deleted account(s) past the retention period`);
    } catch (err) {
        log('retention', `[ERR] Purge failed — ${err.message}`);
    }
}
try {
    const { events, accounts } = backfillOrphanedDeletions();
    if (events || accounts) log('retention', `[backfill] Archived leftovers of ${events} previously deleted event(s), ${accounts} deleted account(s)`);
} catch (err) {
    log('retention', `[ERR] Backfill failed — ${err.message}`);
}
runDeletedDataPurge();
setInterval(runDeletedDataPurge, DELETED_DATA_SWEEP_MS);



// ── Door Display / SSE ──────────────────────────────────────────────────────
const displayTokenClients = new Map(); // displayToken → Set<res>  (display screens, event-scoped)
const scannerChannels     = new Map(); // pairToken → res           (scanner's persistent SSE channel)
const scannerRegistry     = new Map(); // pairToken → flat scanner data object
const monitorClients      = new Set(); // { res, eventIds: Set<string> }
const giveawayChannels    = new Map(); // eventId → Set<{res, role, clientId}>  (giveaway room, fan-out to N controllers + N displays)
const giveawayRoomState   = new Map(); // eventId → { potMode, spin }          (authoritative — replayed in full to every new connection)
const waitlistStreamClients = new Map(); // eventId → Set<res>  (waitlist-status.html's live-update companion)

// Pinged whenever a waitlist mutation could change what someone watching
// their own status page would see — a join, promote, removal, claim expiry,
// or claim completing at checkout. Carries no payload; the client re-fetches
// GET /api/waitlist/entry/:id itself, so this can never drift out of sync
// with what that route would actually say.
function broadcastWaitlistChanged(eventId) {
    const clients = waitlistStreamClients.get(eventId);
    if (!clients || !clients.size) return;
    const msg = `data: ${JSON.stringify({ type: 'changed' })}\n\n`;
    for (const res of clients) { try { res.write(msg); } catch (_) { clients.delete(res); } }
}

function broadcastToMonitors(eventId, payload) {
    const chunk = `data: ${JSON.stringify(payload)}\n\n`;
    let sent = 0, eligible = 0;
    for (const client of monitorClients) {
        if (client.eventIds.has(eventId)) {
            eligible++;
            try {
                if (client.res.writable && !client.res.socket?.destroyed) {
                    client.res.write(chunk);
                    sent++;
                }
            } catch (_) { }
        }
    }
    log('monitor-broadcast', `[${payload.type}] event=${eventId} sent=${sent}/${eligible} (${monitorClients.size} total clients)`, { eventId });
}

// Pushes a fresh snapshot of the dashboard's headline numbers — valid
// tickets, checked in, expired, waiting — to every monitor client watching
// this event, so the stat row updates live wherever it's open instead of
// only on the next manual refresh. Called from every mutation that can
// change one of those four counts (expire/unexpire, waitlist join/leave/
// promote, registration delete). Recomputed from scratch each time rather
// than incremented, since it can fire from several independent call sites
// in the same request (e.g. a delete that also triggers a promotion) —
// a snapshot can't drift out of sync the way a running tally could.
function broadcastEventCounts(eventId) {
    const tickets = stmt.tickets.byEventId.all(eventId).map(rowToTicket);
    const total = tickets.filter(t => t.used_at || !isTicketExpired(t)).length;
    const scanned = tickets.filter(t => t.used_at).length;
    const expired = tickets.filter(t => isTicketExpired(t)).length;
    const waiting = stmt.waitlist.countWaitingByEventId.get(eventId)?.cnt ?? 0;
    broadcastToMonitors(eventId, { type: 'counts_update', eventId, total, scanned, expired, waiting });
}

function getClientIP(req) {
    return (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

// A scan-link scanner is otherwise anonymous — this is what lets the monitor
// tell "Front Gate" and "VIP Entrance" apart even though both are just
// SCAN_LINK_CAPABILITIES sessions with no account behind them. Looked up by
// the same token already carried on every validate/checkout/heartbeat call
// from a link-mode scanner (see getScanLinkToken() in scanner.html).
function resolveLinkTag(scanLinkToken) {
    if (!scanLinkToken) return null;
    const link = stmt.scannerLinks.byToken.get(scanLinkToken);
    return link ? { linkId: link.id, linkLabel: link.label || '' } : null;
}

// Persists one row to scannerActivity and trims that scanner's history back
// to the most recent 500 rows — never allowed to break the caller (a scan or
// a heartbeat must still succeed even if this write fails for some reason).
function logScannerActivity(pairToken, eventId, type, extra = {}) {
    try {
        stmt.scannerActivity.insert.run(nanoid(), pairToken, eventId || null, type, extra.status || null, extra.name || null, extra.registrationId || null, new Date().toISOString());
        stmt.scannerActivity.trim.run(pairToken, pairToken);
    } catch {}
}

function upsertScanner(pairToken, patch) {
    const existing = scannerRegistry.get(pairToken) || {};
    const updated = { ...existing, ...patch, pairToken };
    // A custom label (see PUT /api/monitor/scanners/:pairToken/label) is the
    // one piece of scanner state that outlives a server restart — hydrate it
    // once per scanner rather than on every heartbeat.
    if (updated.label === undefined) {
        const row = stmt.scannerLabels.byPairToken.get(pairToken);
        updated.label = row ? row.label : null;
    }
    // Only a real online/offline transition is worth a history row — a
    // heartbeat re-asserting the same state every 30s would otherwise flood
    // scannerActivity with nothing to show for it. Compared against `true`/
    // `=== true` rather than plain inequality so a brand-new scanner's very
    // first heartbeat (which can legitimately report online:false, since it
    // fires before the SSE channel is even open) doesn't log a nonsensical
    // "went offline" for a scanner that was never online in the first place.
    if (patch.online === true && existing.online !== true) {
        logScannerActivity(pairToken, updated.eventId, 'online');
    } else if (patch.online === false && existing.online === true) {
        logScannerActivity(pairToken, updated.eventId, 'offline');
    }
    scannerRegistry.set(pairToken, updated);
    // If scanner switched events, notify the old event's monitors so they can remove the stale card
    if (existing.eventId && existing.eventId !== updated.eventId) {
        broadcastToMonitors(existing.eventId, { type: 'scanner_update', scanner: updated });
    }
    if (updated.eventId) broadcastToMonitors(updated.eventId, { type: 'scanner_update', scanner: updated });
    return updated;
}

function recordScan(pairToken, event, status, ticket, allTickets) {
    const scanned = allTickets.filter(t => t.used_at).length;
    const displayPayload = { type: 'scan', status, name: ticket.name, registrationId: ticket.registrationId, total: allTickets.length, scanned };
    if (event?.displayToken) broadcastToDisplayToken(event.displayToken, displayPayload);

    // Broadcast per-ticket update to dashboard / monitor clients so rows update live
    if (event) {
        broadcastToMonitors(event.id, {
            type: 'ticket_scan',
            eventId: event.id,
            pairToken: pairToken || null,
            registrationId: ticket.registrationId,
            status,
            name: ticket.name,
            total: allTickets.length,
            scanned,
            usedAt: ticket.used_at || null,
            reentryStatus: ticket.reentry_status || null,
        });
    }

    if (event) recordActivity('scan', { status, name: ticket.name, eventName: event.name });

    if (!pairToken || !event) return;
    logScannerActivity(pairToken, event.id, 'scan', { status, name: ticket.name, registrationId: ticket.registrationId });
    upsertScanner(pairToken, {
        eventId: event.id, eventName: event.name, lastSeen: new Date().toISOString(),
        lastResult: { status, name: ticket.name || '', registrationId: ticket.registrationId, total: allTickets.length, scanned }
    });
}

// Send to a specific scanner's SSE channel (for admin notifications)
function broadcastToPair(pairToken, payload) {
    if (!pairToken) return false;
    const ch = scannerChannels.get(pairToken);
    if (!ch) return false;
    // Detect stale sockets (common on Windows where close events don't always fire)
    if (!ch.writable || ch.socket?.destroyed || ch.socket?.readyState === 'closed') {
        scannerChannels.delete(pairToken);
        return false;
    }
    try {
        ch.write(`data: ${JSON.stringify(payload)}\n\n`);
        return true;
    } catch {
        scannerChannels.delete(pairToken);
        return false;
    }
}

// Push to every scanner (web or iOS) currently working a given event —
// same registry lookup already used by the manual-notify broadcast above.
function broadcastToEventScanners(eventId, payload) {
    for (const [pairToken, data] of scannerRegistry) {
        if (data.eventId === eventId) broadcastToPair(pairToken, payload);
    }
}

// Push to literally every open scanner PWA session, regardless of event —
// scannerChannels holds one entry per connected device, not per event, so
// this is the only broadcast that can reach a device before it's picked an
// event (or one working an event the admin doesn't otherwise have access
// to). Used for "Force Update" — see the force-update route below.
function broadcastToAllScanners(payload) {
    let sent = 0;
    for (const pairToken of [...scannerChannels.keys()]) {
        if (broadcastToPair(pairToken, payload)) sent++;
    }
    return sent;
}

// Every event this pairToken has ever been seen working, from the live
// registry plus its persisted history — a scanner that's currently offline
// (or whose process restarted) still has to resolve to *some* event so an
// owner can look up its history/chat after the fact.
function scannerEventIdsKnown(pairToken) {
    const ids = new Set();
    const live = scannerRegistry.get(pairToken);
    if (live?.eventId) ids.add(live.eventId);
    for (const r of stmt.scannerActivity.eventIdsByPairToken.all(pairToken)) ids.add(r.eventId);
    for (const r of stmt.scannerMessages.eventIdsByPairToken.all(pairToken)) ids.add(r.eventId);
    return ids;
}

// Same "does this user have any personal claim on this event" check the
// scanner list itself is filtered by (GET /api/monitor/scanners) — applied
// per-scanner for its history/label/chat routes.
function userCanAccessScanner(userId, pairToken) {
    const scannerEventIds = scannerEventIdsKnown(pairToken);
    if (!scannerEventIds.size) return false;
    const userEventIds = personalEventIdsForUser(userId);
    for (const id of scannerEventIds) if (userEventIds.has(id)) return true;
    return false;
}

// Send to all display screens connected for a given event (by displayToken)
function broadcastToDisplayToken(displayToken, payload) {
    if (!displayToken) return;
    const clients = displayTokenClients.get(displayToken);
    if (!clients || clients.size === 0) return;
    const chunk = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
        try { client.write(chunk); } catch { /* disconnected */ }
    }
}

// Generate or retrieve display token (auth required — only event owner/access)
app.get('/api/display/token/:eventId', requireAuthOrScanLink, async (req, res) => {
    const { eventId } = req.params;
    if (!requestEventCapabilities(req, eventId).length) return res.status(403).json({ error: 'Not authorized' });
    let event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.displayToken) {
        const tok = crypto.randomBytes(24).toString('hex');
        stmt.events.setDisplayToken.run(tok, eventId);
        event = rowToEvent(stmt.events.byId.get(eventId));
    }
    res.json({ token: event.displayToken, url: `${BASE_URL}/display.html?token=${event.displayToken}&fresh=1` });
});

// QR code PNG for the display URL (used by web scanner settings page)
app.get('/api/display/qr/:eventId', requireAuthOrScanLink, async (req, res) => {
    const { eventId } = req.params;
    if (!requestEventCapabilities(req, eventId).length) return res.status(403).json({ error: 'Not authorized' });
    let event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.displayToken) {
        const tok = crypto.randomBytes(24).toString('hex');
        stmt.events.setDisplayToken.run(tok, eventId);
        event = rowToEvent(stmt.events.byId.get(eventId));
    }
    const pair = req.query.pair || '';
    const url = `${BASE_URL}/display.html?token=${event.displayToken}${pair ? `&pair=${encodeURIComponent(pair)}` : ''}&fresh=1`;
    try {
        const png = await QRCode.toBuffer(url, { width: 400, margin: 2 });
        res.set('Content-Type', 'image/png').set('Cache-Control', 'no-cache').send(png);
    } catch (err) {
        res.status(500).json({ error: 'QR generation failed' });
    }
});

// Regenerate display token (invalidates old links)
app.post('/api/display/token/:eventId/rotate', requireAuthOrScanLink, async (req, res) => {
    const { eventId } = req.params;
    if (!requestEventCapabilities(req, eventId).length) return res.status(403).json({ error: 'Not authorized' });
    const tok = crypto.randomBytes(24).toString('hex');
    stmt.events.setDisplayToken.run(tok, eventId);
    res.json({ token: tok, url: `${BASE_URL}/display.html?token=${tok}&fresh=1` });
});

// Event info for display page (public — display token is the auth)
app.get('/api/display/info/:token', (req, res) => {
    const event = rowToEvent(stmt.events.byDisplayToken.get(req.params.token));
    if (!event) return res.status(404).json({ error: 'Not found' });
    const tickets = stmt.tickets.byEventId.all(event.id);
    res.json({
        event: { id: event.id, name: event.name, time: event.time, location: event.location, capacity: event.capacity || null },
        total: tickets.length,
        scanned: tickets.filter(t => t.used_at).length
    });
});

// SSE stream — display token is the auth, pairToken routes to specific scanner
app.get('/api/display/stream/:token', (req, res) => {
    const { token } = req.params;
    if (!token || token.length < 32) return res.status(400).send('Invalid token');
    const event = rowToEvent(stmt.events.byDisplayToken.get(token));
    if (!event) return res.status(404).send('Not found');

    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();

    const tickets = stmt.tickets.byEventId.all(event.id);
    res.write(`data: ${JSON.stringify({
        type: 'init',
        event: { id: event.id, name: event.name, time: event.time, capacity: event.capacity || null },
        total: tickets.length,
        scanned: tickets.filter(t => t.used_at).length
    })}\n\n`);

    if (!displayTokenClients.has(token)) displayTokenClients.set(token, new Set());
    displayTokenClients.get(token).add(res);

    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        displayTokenClients.get(token)?.delete(res);
    });
});
// ── Scanner Monitor ──────────────────────────────────────────────────────────

app.get('/api/monitor/stream', requireAuth, async (req, res) => {
    const userId = req.session.userId;
    const { eventId } = req.query;

    // Naming one event still works for any event the user can reach (the
    // admin included); the unfiltered firehose is scoped to their own rooms.
    let eventIds;
    if (eventId) {
        if (!userHasEventAccess(userId, eventId)) return res.status(403).json({ error: 'Not authorized' });
        eventIds = new Set([eventId]);
    } else {
        eventIds = personalEventIdsForUser(userId);
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // 2KB padding chunk forces Cloudflare/nginx to release its buffer immediately
    res.write(`: ${' '.repeat(2048)}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'monitor_connected' })}\n\n`);

    const client = { res, eventIds };
    monitorClients.add(client);

    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { clearInterval(keepAlive); }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        monitorClients.delete(client);
    });
});


// ── Scanner-side notification SSE stream ──────────────────────────────────────
// ── Monitor bootstrap: list all known scanners ─────────────────────────────────
app.get('/api/monitor/scanners', requireAuth, async (req, res) => {
    const userId = req.session.userId;
    const userEventIds = personalEventIdsForUser(userId);
    const userEvents = [...userEventIds].map(id => rowToEvent(stmt.events.byId.get(id))).filter(Boolean);

    // Hydrate scannerRegistry; filter to events this user can see
    const scannerList = [...scannerRegistry.values()].filter(s =>
        !s.eventId || userEventIds.has(s.eventId)
    );

    res.json({ scanners: scannerList, events: userEvents });
});

// ── Scanner Heartbeat ────────────────────────────────────────────────────────
// Called by iOS app/web scanner on launch and every 30 s to stay visible in
// the monitor even before any scan has happened.
app.post('/api/scan/heartbeat', async (req, res) => {
    const { pairToken, eventId, platform, deviceName, appVersion, osVersion, pushEnabled, pushToken, scanLinkToken } = req.body;
    if (!pairToken) return res.status(400).json({ error: 'pairToken required' });

    const ev = eventId ? rowToEvent(stmt.events.byId.get(eventId)) : null;

    const patch = {
        ip: getClientIP(req),
        platform: platform || 'unknown',
        deviceName: deviceName || 'Unknown device',
        appVersion: appVersion || null,
        osVersion: osVersion || null,
        userAgent: req.headers['user-agent'] || null,
        lastSeen: new Date().toISOString(),
        online: scannerChannels.has(pairToken),
        eventId: eventId || null,
        eventName: ev ? ev.name : null,
        // Whether this device has OS notification permission granted — lets
        // admin spot devices that won't get a real push (they'll still get
        // the in-app banner via this SSE channel regardless) and nudge them
        // in person. Undefined (not 'true'/'false') means unknown, e.g. an
        // older app build that doesn't report it yet.
        pushEnabled: pushEnabled === undefined ? undefined : pushEnabled === true || pushEnabled === 'true',
    };
    // Unlike pushEnabled, only set pushToken when this heartbeat actually
    // carries one — a token stays valid across heartbeats, so a build that
    // doesn't report it yet (or a momentary gap before APNs registration
    // finishes) shouldn't wipe out a previously-known good token.
    if (pushToken) patch.pushToken = pushToken;
    // Only set when this heartbeat is from a scan-link scanner — a
    // signed-in scanner's heartbeat carries no scanLinkToken and must not
    // wipe out a tag it never had.
    if (scanLinkToken) {
        const tag = resolveLinkTag(scanLinkToken);
        if (tag) { patch.linkId = tag.linkId; patch.linkLabel = tag.linkLabel; }
    }
    upsertScanner(pairToken, patch);

    res.json({ ok: true });
});

// A scanner's half of the chat — no login, same trust model as the
// heartbeat above (pairToken is the device's bearer credential). Only
// works while the scanner is actively working an event, same as recordScan.
app.post('/api/scan/message', validateLimiter, (req, res) => {
    const { pairToken } = req.body;
    if (!pairToken) return res.status(400).json({ error: 'pairToken required' });
    const text = String(req.body?.text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: 'text is required' });

    const scannerData = scannerRegistry.get(pairToken);
    const eventId = scannerData?.eventId || null;
    if (!eventId) return res.status(400).json({ error: 'Scanner is not currently working an event' });

    const at = new Date().toISOString();
    stmt.scannerMessages.insert.run(nanoid(), pairToken, eventId, 'from_scanner', text, null, at);
    broadcastToMonitors(eventId, { type: 'scanner_chat', pairToken, direction: 'from_scanner', text, at });
    res.json({ success: true });
});

// Whatever a scanner or the monitor should call this device by in the room
// chat: an admin-set label (scannerLabels) wins, same precedence as the
// monitor's own card, otherwise the device's own name (self-chosen in
// Settings, or auto-detected) is at least better than a bare pairToken.
function scannerDisplayName(pairToken) {
    const s = scannerRegistry.get(pairToken);
    return (s?.label || s?.deviceName || 'Scanner').trim() || 'Scanner';
}

// ── Room chat: one shared thread per event, not the 1:1 admin<->scanner DM
// above. Toggled per event via PUT /api/event/:id/room-chat; every route
// below refuses to work while it's off, so a disabled thread can't be read
// or posted to just by knowing a pairToken.
app.get('/api/scan/room-messages', (req, res) => {
    const pairToken = req.query.pairToken;
    if (!pairToken) return res.status(400).json({ error: 'pairToken required' });
    const eventId = scannerRegistry.get(pairToken)?.eventId || null;
    if (!eventId) return res.status(400).json({ error: 'Scanner is not currently working an event' });
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event?.roomChatEnabled) return res.status(403).json({ error: 'Room chat is not enabled for this event' });
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 100));
    res.json({ messages: stmt.roomMessages.byEventId.all(eventId, limit).reverse() });
});

app.post('/api/scan/room-message', validateLimiter, (req, res) => {
    const { pairToken } = req.body;
    if (!pairToken) return res.status(400).json({ error: 'pairToken required' });
    const text = String(req.body?.text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: 'text is required' });

    const eventId = scannerRegistry.get(pairToken)?.eventId || null;
    if (!eventId) return res.status(400).json({ error: 'Scanner is not currently working an event' });
    const event = rowToEvent(stmt.events.byId.get(eventId));
    if (!event?.roomChatEnabled) return res.status(403).json({ error: 'Room chat is not enabled for this event' });

    const id = nanoid();
    const at = new Date().toISOString();
    const senderName = scannerDisplayName(pairToken);
    stmt.roomMessages.insert.run(id, eventId, pairToken, 'scanner', senderName, null, text, at);
    stmt.roomMessages.trim.run(eventId, eventId);

    const payload = { type: 'room_chat', id, eventId, pairToken, senderType: 'scanner', senderName, text, createdAt: at };
    broadcastToMonitors(eventId, payload);
    broadcastToEventScanners(eventId, payload);
    res.json({ success: true });
});

// ── Scanner SSE Channel ───────────────────────────────────────────────────────
// Scanner opens this on launch to receive admin notifications and appear as
// "online" immediately — no scan required.
app.get('/api/scan/stream/:pairToken', async (req, res) => {
    const { pairToken } = req.params;
    const { eventId, platform, deviceName, appVersion, osVersion, scanLinkToken } = req.query;
    if (!pairToken) return res.status(400).send('pairToken required');

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(`: ${' '.repeat(2048)}\n\n`);

    const ev = eventId ? rowToEvent(stmt.events.byId.get(eventId)) : null;

    const streamPatch = {
        ip: getClientIP(req),
        platform: platform || 'unknown',
        deviceName: deviceName || 'Unknown device',
        appVersion: appVersion || null,
        osVersion: osVersion || null,
        userAgent: req.headers['user-agent'] || null,
        lastSeen: new Date().toISOString(),
        online: true,
        eventId: eventId || (scannerRegistry.get(pairToken)?.eventId) || null,
        eventName: ev ? ev.name : (scannerRegistry.get(pairToken)?.eventName) || null,
    };
    if (scanLinkToken) {
        const tag = resolveLinkTag(scanLinkToken);
        if (tag) { streamPatch.linkId = tag.linkId; streamPatch.linkLabel = tag.linkLabel; }
    }
    upsertScanner(pairToken, streamPatch);

    // Close any previous channel for this token
    const prev = scannerChannels.get(pairToken);
    if (prev && prev !== res) { try { prev.end(); } catch (_) {} }
    scannerChannels.set(pairToken, res);

    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

    const keepAlive = setInterval(() => {
        try {
            res.write(': ping\n\n');
            const s = scannerRegistry.get(pairToken);
            if (s) { s.lastSeen = new Date().toISOString(); }
        } catch (_) { clearInterval(keepAlive); }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        // Only the close of the currently active channel counts — an old
        // connection's close firing after a reconnect already replaced it
        // must not flip a now-online scanner back to offline, and must not
        // log a bogus 'offline' transition into its history.
        const isCurrentChannel = scannerChannels.get(pairToken) === res;
        if (isCurrentChannel) scannerChannels.delete(pairToken);
        if (isCurrentChannel && scannerRegistry.has(pairToken)) {
            upsertScanner(pairToken, { online: false });
        }
    });
});

// ── Monitor Notifications ────────────────────────────────────────────────────
// Send a message to one or all scanners (SSE → app shows alert/notification)
app.post('/api/monitor/notify', requireAuth, async (req, res) => {
    const { pairToken } = req.body;
    const rawTitle = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();
    // Either field alone is enough to send — a quick "Break time" needs only
    // a title, and a longer note doesn't need a title restating it.
    if (!rawTitle && !message) return res.status(400).json({ error: 'Title or message is required' });
    const title = rawTitle || 'Admin Message';

    const userId = req.session.userId;
    const userEventIds = personalEventIdsForUser(userId);

    const payload = { type: 'notification', title, message, sentAt: new Date().toISOString() };
    let notified = 0;
    let delivered = 0;
    let pushed = 0;

    // Deliver over the scanner's live SSE channel when the app has it open;
    // otherwise fall back to a real APNs push so it still reaches the
    // device's lock screen instead of silently going nowhere.
    const notifyOne = (token, data) => {
        notified++;
        if (broadcastToPair(token, payload)) { delivered++; return; }
        if (data?.pushToken) {
            pushAppNotificationToTokens([data.pushToken], { title, body: message }).catch(() => {});
            pushed++;
        }
    };

    if (pairToken === '*') {
        // Broadcast to all scanners for owned events
        for (const [token, data] of scannerRegistry) {
            if (!data.eventId || userEventIds.has(data.eventId)) notifyOne(token, data);
        }
    } else {
        // Notify a specific scanner — verify it belongs to an owned event
        const scannerData = scannerRegistry.get(pairToken);
        if (!scannerData) return res.status(404).json({ error: 'Scanner not found' });
        if (scannerData.eventId && !userEventIds.has(scannerData.eventId)) {
            return res.status(403).json({ error: 'Not authorized' });
        }
        notifyOne(pairToken, scannerData);
    }

    log('monitor-notify', `[notify] SSE ${delivered}/${notified}, push fallback ${pushed} — by: ${userId}  msg: ${message.slice(0, 60)}`);
    res.json({ ok: true, notified, delivered, pushed });
});

// ── Scanner History / Labels / Chat ────────────────────────────────────────
// Everything here is scoped by pairToken and gated by userCanAccessScanner,
// which resolves to "any event this device has ever worked" so it still
// answers after the scanner goes offline or the server restarts — the whole
// point of persisting this instead of relying on scannerRegistry alone.

app.get('/api/monitor/scanners/:pairToken/history', requireAuth, (req, res) => {
    const { pairToken } = req.params;
    if (!userCanAccessScanner(req.session.userId, pairToken)) return res.status(403).json({ error: 'Not authorized' });
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    res.json({ activity: stmt.scannerActivity.byPairToken.all(pairToken, limit) });
});

app.put('/api/monitor/scanners/:pairToken/label', requireAuth, (req, res) => {
    const { pairToken } = req.params;
    if (!userCanAccessScanner(req.session.userId, pairToken)) return res.status(403).json({ error: 'Not authorized' });
    const label = String(req.body?.label || '').trim().slice(0, 60);
    if (label) stmt.scannerLabels.upsert.run(pairToken, label, new Date().toISOString());
    else stmt.scannerLabels.delete.run(pairToken);

    const existing = scannerRegistry.get(pairToken);
    if (existing) {
        existing.label = label || null;
        scannerRegistry.set(pairToken, existing);
        if (existing.eventId) broadcastToMonitors(existing.eventId, { type: 'scanner_update', scanner: existing });
    }
    res.json({ success: true, label: label || null });
});

app.get('/api/monitor/scanners/:pairToken/messages', requireAuth, (req, res) => {
    const { pairToken } = req.params;
    if (!userCanAccessScanner(req.session.userId, pairToken)) return res.status(403).json({ error: 'Not authorized' });
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    // Stored newest-first (for the trim-friendly LIMIT), reversed here so the
    // panel can just append in reading order.
    res.json({ messages: stmt.scannerMessages.byPairToken.all(pairToken, limit).reverse() });
});

app.post('/api/monitor/scanners/:pairToken/message', requireAuth, (req, res) => {
    const { pairToken } = req.params;
    if (!userCanAccessScanner(req.session.userId, pairToken)) return res.status(403).json({ error: 'Not authorized' });
    const text = String(req.body?.text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: 'text is required' });

    const scannerData = scannerRegistry.get(pairToken);
    const eventId = scannerData?.eventId || [...scannerEventIdsKnown(pairToken)][0] || null;
    const at = new Date().toISOString();
    const id = nanoid();
    stmt.scannerMessages.insert.run(id, pairToken, eventId, 'to_scanner', text, req.session.userId, at);

    const delivered = broadcastToPair(pairToken, { type: 'chat_message', direction: 'to_scanner', text, at, id });
    if (eventId) broadcastToMonitors(eventId, { type: 'scanner_chat', pairToken, direction: 'to_scanner', text, at, id });
    if (eventId) logAudit(req, { eventId, action: 'scanner.messageSent', details: { pairToken, delivered } });
    res.json({ success: true, delivered });
});

// The monitor's half of the room chat (see /api/scan/room-message above for
// the scanner's half). Anyone who can see this event on the monitor can read
// and post — same bar as the monitor page itself, not manage_event, since a
// check-in-only collaborator working the door is exactly who this is for.
app.get('/api/event/:id/room-messages', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventAccess(req.session.userId, event.id)) return res.status(403).json({ error: 'Not authorized' });
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 100));
    res.json({ messages: stmt.roomMessages.byEventId.all(event.id, limit).reverse(), roomChatEnabled: !!event.roomChatEnabled });
});

app.post('/api/event/:id/room-message', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventAccess(req.session.userId, event.id)) return res.status(403).json({ error: 'Not authorized' });
    if (!event.roomChatEnabled) return res.status(403).json({ error: 'Room chat is not enabled for this event' });
    const text = String(req.body?.text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: 'text is required' });

    const user = rowToUser(stmt.users.byId.get(req.session.userId));
    const senderName = user?.email || 'Organiser';
    const id = nanoid();
    const at = new Date().toISOString();
    stmt.roomMessages.insert.run(id, event.id, null, 'monitor', senderName, req.session.userId, text, at);
    stmt.roomMessages.trim.run(event.id, event.id);

    const payload = { type: 'room_chat', id, eventId: event.id, pairToken: null, senderType: 'monitor', senderName, text, createdAt: at };
    broadcastToMonitors(event.id, payload);
    broadcastToEventScanners(event.id, payload);
    res.json({ success: true });
});

// ── Per-Event Metrics ────────────────────────────────────────────────────────

app.get('/api/event/:id/metrics', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });

    if (!userHasEventAccess(req.session.userId, event.id)) {
        return res.status(403).json({ error: 'Not authorized' });
    }

    const allTickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
    // Same rule as eventSeatUsage(): an expired or returned ticket that was
    // never used gave its seat back, so it is not part of "how many people are
    // coming" — it is reported separately below instead of quietly inflating
    // the totals the check-in percentage is measured against.
    const tickets = allTickets.filter(t => t.used_at || !t.expiredAt);
    const total = tickets.length;
    const scanned = tickets.filter(t => t.used_at).length;
    const pct = total ? Math.round(scanned / total * 100) : 0;
    const uniqueRegistrations = new Set(tickets.map(t => t.registrationId || t.id)).size;
    const walletDownloads = tickets.filter(t => t.wallet_downloaded_at).length;

    // Everything below is additive — the dashboard's metrics modal predates
    // it and reads only the fields above. It exists so the iOS Stats tab can
    // answer "how is the door doing right now" from this one call rather than
    // stitching together /api/events, /api/events/counts and the waitlist.
    const givenUp = allTickets.filter(t => !t.used_at && t.expiredAt);
    const expired = givenUp.filter(t => !t.returnedAt).length;
    const returned = givenUp.filter(t => t.returnedAt).length;
    const usage = eventSeatUsage(event.id);
    const waiting = event.waitlistEnabled ? (stmt.waitlist.countWaitingByEventId.get(event.id)?.cnt ?? 0) : 0;

    // Check-in timeline grouped by hour (server local time)
    const checkinByHour = {};
    tickets.filter(t => t.used_at).forEach(t => {
        const d = new Date(t.used_at);
        const key = `${d.getHours().toString().padStart(2, '0')}:00`;
        checkinByHour[key] = (checkinByHour[key] || 0) + 1;
    });
    const checkinTimeline = Object.entries(checkinByHour)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([hour, count]) => ({ hour, count }));

    // Registration timeline grouped by day
    const regByDay = {};
    tickets.forEach(t => {
        if (!t.created_at) return;
        const day = t.created_at.substring(0, 10);
        regByDay[day] = (regByDay[day] || 0) + 1;
    });
    const registrationTimeline = Object.entries(regByDay)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, count]) => ({ day, count }));

    // Custom field value breakdowns
    const customFieldBreakdowns = {};
    tickets.forEach(t => {
        const fields = t.customFields || {};
        Object.entries(fields).forEach(([key, val]) => {
            if (val == null || val === '') return;
            if (!customFieldBreakdowns[key]) customFieldBreakdowns[key] = {};
            const v = String(val).trim();
            customFieldBreakdowns[key][v] = (customFieldBreakdowns[key][v] || 0) + 1;
        });
    });

    res.json({
        total, scanned, pct, uniqueRegistrations, walletDownloads,
        // Email open tracking is gone (mail clients prefetch images, so every
        // email read as opened). Installed iOS builds decode this as a
        // required Int, so it stays as a constant until they've updated.
        emailOpens: 0,
        checkinTimeline, registrationTimeline, customFieldBreakdowns,
        eventName: event.name,
        eventTime: event.time || null,
        capacity: usage?.capacity ?? null,
        remaining: usage?.remaining ?? null,
        soldOut: !!usage?.soldOut,
        held: usage?.held ?? 0,
        waitlistEnabled: !!event.waitlistEnabled,
        waiting,
        expired,
        returned,
    });
});

// ── Admin Overview Metrics ───────────────────────────────────────────────────

app.get('/api/admin/metrics', requireAdmin, (req, res) => {
    const allEvents = stmt.events.all.all().map(rowToEvent);
    let totalTickets = 0, totalScanned = 0, totalWallet = 0;

    const eventStats = allEvents.map(event => {
        const tickets = stmt.tickets.byEventId.all(event.id).map(rowToTicket);
        const total = tickets.length;
        const scanned = tickets.filter(t => t.used_at).length;
        const walletDownloads = tickets.filter(t => t.wallet_downloaded_at).length;
        const uniqueRegistrations = new Set(tickets.map(t => t.registrationId || t.id)).size;
        totalTickets += total;
        totalScanned += scanned;
        totalWallet += walletDownloads;
        return {
            id: event.id,
            name: event.name,
            time: event.time,
            color: event.color,
            total,
            scanned,
            pct: total ? Math.round(scanned / total * 100) : 0,
            walletDownloads,
            uniqueRegistrations
        };
    });

    // Sort by event time descending (most recent first)
    eventStats.sort((a, b) => (b.time || '').localeCompare(a.time || ''));

    res.json({
        totalEvents: allEvents.length,
        totalTickets,
        totalScanned,
        totalPct: totalTickets ? Math.round(totalScanned / totalTickets * 100) : 0,
        totalWalletDownloads: totalWallet,
        events: eventStats
    });
});

// System health for the admin System panel: this process's own memory (the
// number that actually matters if something's leaking) alongside host-wide
// load/memory for context — this box runs several other apps side by side,
// so "the server is under load" and "this app is under load" are different
// questions, and only the process numbers are this app's own to act on.
// Polled every few seconds from the dashboard; cheap enough (a handful of
// os.*/process.* calls, no disk or DB access) to not need caching.
app.get('/api/admin/system-metrics', requireAdmin, (req, res) => {
    const mem = process.memoryUsage();
    const toMB = (bytes) => Math.round(bytes / 1048576);
    res.json({
        process: {
            pid: process.pid,
            nodeVersion: process.version,
            uptimeSec: Math.round(process.uptime()),
            rssMB: toMB(mem.rss),
            heapUsedMB: toMB(mem.heapUsed),
            heapTotalMB: toMB(mem.heapTotal),
        },
        system: {
            loadavg: os.loadavg(),
            cpuCount: os.cpus().length,
            freeMemMB: toMB(os.freemem()),
            totalMemMB: toMB(os.totalmem()),
            uptimeSec: Math.round(os.uptime()),
        },
        email: {
            queueDepth: emailQueueDepth,
            recent: emailActivity.slice(0, 25),
        },
        activity: recentActivity.slice(0, 30),
    });
});

// ══════════════════════════════════════════════════════════════════════════
//  PUBLIC HTTP API  (/api/v1)
// ══════════════════════════════════════════════════════════════════════════
//
// Authentication is a bearer key. Every key belongs to exactly one event, so
// there is no request in which a caller names the event they want — the key
// decides it, and nothing a caller sends can widen that. A leaked key is a
// leak of one event.
//
// Authorization reuses the capability model rather than inventing a second
// one. A key carries a subset of the capabilities its creator held on that
// event, and its effective permissions are re-intersected with that person's
// *current* capabilities on every request: if their access is reduced or
// revoked, every key they made narrows or dies with it. That is the property
// that makes handing out keys safe — nobody can mint authority they do not
// themselves have, or keep it after losing it.
//
// The secret is shown once. Only its SHA-256 is stored, so a database read
// does not yield working keys.

const API_KEY_PREFIX = 'wts_';
const API_KEY_BYTES = 24;

function mintApiKeySecret() {
    return API_KEY_PREFIX + crypto.randomBytes(API_KEY_BYTES).toString('base64url');
}

function hashApiKey(secret) {
    return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

// Accepts the standard `Authorization: Bearer <key>` and, because a lot of
// no-code tools can only set a plain header, `X-API-Key`.
function apiKeyFromRequest(req) {
    const auth = req.headers.authorization || '';
    const bearer = auth.match(/^Bearer\s+(.+)$/i);
    if (bearer) return bearer[1].trim();
    const header = req.headers['x-api-key'];
    if (typeof header === 'string' && header.trim()) return header.trim();
    return null;
}

// What this key can actually do right now: what it was granted, narrowed to
// what its creator still holds on that event.
function effectiveApiScopes(keyRow) {
    const granted = normalizeCapabilities(JSON.parse(keyRow.scopes || '[]')) || [];
    const live = userEventCapabilities(keyRow.userId, keyRow.eventId);
    return granted.filter(s => live.includes(s));
}

const apiError = (res, status, code, message) => res.status(status).json({ error: { code, message } });

// Per-key rate limiting. Keyed by the key's id rather than by IP, so one
// integration cannot be starved by another behind the same NAT, and a single
// leaked key cannot be used to hammer the instance from many addresses.
const apiLimiter = makeLimiter({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.apiKey?.id || getIP(req),
    message: { error: { code: 'rate_limited', message: 'Too many requests. The limit is 300 requests per minute per key.' } },
});

let lastTouchedAt = new Map();
function touchApiKey(keyRow) {
    // lastUsedAt is for humans deciding whether a key is still in use, so it
    // does not need a write on every single request.
    const now = Date.now();
    if ((lastTouchedAt.get(keyRow.id) || 0) > now - 60_000) return;
    lastTouchedAt.set(keyRow.id, now);
    try { stmt.apiKeys.touch.run(new Date().toISOString(), keyRow.id); } catch { /* best effort */ }
}

// Resolves the key and hangs the event, the key row and its live scopes off
// the request. Everything under /api/v1 goes through this.
function apiAuth(req, res, next) {
    const presented = apiKeyFromRequest(req);
    if (!presented) {
        return apiError(res, 401, 'missing_key', 'Send your key as "Authorization: Bearer <key>".');
    }
    const keyRow = stmt.apiKeys.byHash.get(hashApiKey(presented));
    if (!keyRow || keyRow.revokedAt) {
        log('api', `[ERR] Bad key — ip: ${getIP(req)}`);
        return apiError(res, 401, 'invalid_key', 'That key is not valid, or has been revoked.');
    }
    const event = rowToEvent(stmt.events.byId.get(keyRow.eventId));
    if (!event) {
        return apiError(res, 404, 'event_gone', 'The event this key belongs to no longer exists.');
    }
    req.apiKey = keyRow;
    req.apiEvent = event;
    req.apiScopes = effectiveApiScopes(keyRow);
    touchApiKey(keyRow);
    next();
}

// Gate a route on one capability. The message names the scope so whoever is
// wiring the integration up can see exactly what to add.
const requireScope = (scope) => (req, res, next) => {
    if (!req.apiScopes.includes(scope)) {
        return apiError(res, 403, 'missing_scope',
            `This key does not have the "${scope}" scope for this event.`);
    }
    next();
};

// Writes through the API land in the same audit trail as writes from the
// dashboard, attributed to the key rather than to a person.
function logApiAudit(req, action, details) {
    try {
        stmt.auditLog.insert.run(
            nanoid(10), req.apiKey.userId, `api-key:${req.apiKey.name || req.apiKey.prefix}`,
            req.apiEvent.id, action, details ? JSON.stringify(details) : null,
            getIP(req), new Date().toISOString(),
        );
    } catch (err) {
        log('api', `[ERROR] audit write failed — ${err.message}`);
    }
}

const apiRoute = (scope) => scope ? [apiAuth, apiLimiter, requireScope(scope)] : [apiAuth, apiLimiter];

// One shape for a registration everywhere in the API, so a caller can learn
// it once. A "registration" is the group of tickets issued together.
function apiRegistration(tickets) {
    const first = tickets[0];
    return {
        id: first.registrationId,
        name: first.name,
        firstName: first.firstName ?? null,
        lastName: first.lastName ?? null,
        email: first.email ?? null,
        customFields: first.customFields || {},
        ticketCount: tickets.length,
        checkedIn: tickets.every(t => !!t.used_at),
        checkedInAt: tickets.map(t => t.used_at).filter(Boolean).sort()[0] || null,
        createdAt: first.created_at ?? null,
        tickets: tickets.map(t => ({
            id: t.id,
            token: t.token,
            checkedInAt: t.used_at ?? null,
            reentryStatus: t.reentry_status ?? null,
        })),
    };
}

function registrationsForEvent(eventId) {
    const groups = new Map();
    for (const t of stmt.tickets.byEventId.all(eventId).map(rowToTicket)) {
        const key = t.registrationId || t.id;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
    }
    return [...groups.values()];
}

// ── Discovery ─────────────────────────────────────────────────────────────

// Tells a caller what their key is for and what it may do — the first call to
// make when wiring something up, and the only one that needs no scope.
app.get('/api/v1/me', ...apiRoute(), (req, res) => {
    res.json({
        key: {
            id: req.apiKey.id,
            name: req.apiKey.name,
            prefix: req.apiKey.prefix,
            createdAt: req.apiKey.createdAt,
            lastUsedAt: req.apiKey.lastUsedAt,
        },
        event: { id: req.apiEvent.id, name: req.apiEvent.name },
        scopes: req.apiScopes,
    });
});

// ── The event ─────────────────────────────────────────────────────────────

app.get('/api/v1/event', ...apiRoute('checkin'), (req, res) => {
    const event = req.apiEvent;
    const usage = eventSeatUsage(event.id);
    res.json({
        id: event.id,
        name: event.name,
        startsAt: event.time ?? null,
        endsAt: event.endTime ?? null,
        timezone: event.timezone ?? null,
        venue: eventVenue(event).hasAny
            ? { name: eventVenue(event).name || null, address: eventVenue(event).address || null }
            : null,
        capacity: usage.capacity,
        registered: usage.issued,
        checkedIn: stmt.tickets.byEventId.all(event.id).filter(t => t.used_at).length,
        remaining: usage.remaining,
        soldOut: usage.soldOut,
        registrationOpen: !!event.allowPublicRegistration,
        waitlistEnabled: !!event.waitlistEnabled,
        ticketPriceCents: event.ticketPrice || 0,
        registrationUrl: `${BASE_URL}/register.html?id=${event.id}`,
    });
});

// Live seat counts. Cheap and safe to poll — this is what a dashboard tile or
// a "spots left" widget should read.
app.get('/api/v1/availability', ...apiRoute('checkin'), (req, res) => {
    const usage = eventSeatUsage(req.apiEvent.id);
    res.json({
        capacity: usage.capacity,
        registered: usage.issued,
        held: usage.held,
        remaining: usage.remaining,
        soldOut: usage.soldOut,
        unlimited: usage.unlimited,
    });
});

// ── Registrations ─────────────────────────────────────────────────────────

app.get('/api/v1/registrations', ...apiRoute('checkin'), (req, res) => {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    let groups = registrationsForEvent(req.apiEvent.id).map(apiRegistration);

    if (req.query.checkedIn === 'true') groups = groups.filter(g => g.checkedIn);
    if (req.query.checkedIn === 'false') groups = groups.filter(g => !g.checkedIn);
    if (req.query.email) {
        const wanted = String(req.query.email).trim().toLowerCase();
        groups = groups.filter(g => (g.email || '').toLowerCase() === wanted);
    }
    if (req.query.search) {
        const needle = String(req.query.search).trim().toLowerCase();
        groups = groups.filter(g =>
            (g.name || '').toLowerCase().includes(needle) ||
            (g.email || '').toLowerCase().includes(needle));
    }

    groups.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    res.json({ total: groups.length, limit, offset, registrations: groups.slice(offset, offset + limit) });
});

app.get('/api/v1/registrations/:id', ...apiRoute('checkin'), (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket)
        .filter(t => t.eventId === req.apiEvent.id);
    if (!tickets.length) return apiError(res, 404, 'not_found', 'No registration with that id on this event.');
    res.json(apiRegistration(tickets));
});

app.post('/api/v1/registrations', ...apiRoute('manage_tickets'), async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const ticketCount = Math.max(1, Math.min(50, parseInt(req.body?.ticketCount, 10) || 1));
    const customFields = (req.body?.customFields && typeof req.body.customFields === 'object' && !Array.isArray(req.body.customFields))
        ? req.body.customFields : {};

    if (!name) return apiError(res, 400, 'invalid_request', 'name is required.');
    if (!email) return apiError(res, 400, 'invalid_request', 'email is required.');

    const event = req.apiEvent;

    // Every path that issues a ticket goes through the same seat accounting,
    // so the API cannot quietly take a spot someone is mid-signup for.
    if (event.capacity) {
        const usage = eventSeatUsage(event.id);
        if (usage.taken + ticketCount > usage.capacity) {
            if (event.waitlistEnabled) {
                const result = await joinWaitlist(event, name, email, false);
                return res.status(202).json({ waitlisted: true, position: result.position, waitlistId: result.waitlistId });
            }
            return apiError(res, 409, 'sold_out', heldSeatMessage(usage, ticketCount));
        }
    }

    const registrationId = nanoid(10);
    const now = new Date().toISOString();
    const parts = name.split(/\s+/);
    const firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0];
    const lastName = parts.length > 1 ? parts[parts.length - 1] : null;

    const made = [];
    db.transaction(() => {
        for (let i = 0; i < ticketCount; i++) {
            const id = nanoid(8);
            const token = nanoid(12);
            stmt.tickets.insert.run(id, event.id, token, registrationId, name, firstName, lastName,
                email, JSON.stringify(customFields), null, null, null, null, now, null);
            made.push(token);
        }
    })();

    logApiAudit(req, 'api.registration_created', { name, email, ticketCount });
    log('api', `[OK] Registration created — name: ${name}  event: ${event.name}  key: ${req.apiKey.prefix}`);

    // Sending the ticket is opt-in: plenty of integrations import people who
    // have already been told, and a surprise mailshot is not recoverable.
    if (req.body?.sendEmail === true && req.apiScopes.includes('email_attendees')) {
        const tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
        buildTicketEmailHtml({
            firstName,
            intro: `Your registration for <strong>${event.name}</strong> is confirmed.`,
            event,
            tickets,
        }).then(({ html, attachments, subject }) => sendEmail({
            to: email,
            fromName: `Tickets - ${event.name}`,
            replyTo: REPLY_TO_EMAIL,
            subject: subject || `Your ticket for ${event.name}`,
            html, attachments, registrationId,
        })).then(() => {
            stmt.tickets.setConfirmationSent.run(new Date().toISOString(), registrationId);
        }).catch(err => log('api', `[warn] Ticket email failed — ${err.message}`));
    }

    const tickets = stmt.tickets.byRegistrationId.all(registrationId).map(rowToTicket);
    res.status(201).json(apiRegistration(tickets));
});

app.patch('/api/v1/registrations/:id', ...apiRoute('manage_tickets'), (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket)
        .filter(t => t.eventId === req.apiEvent.id);
    if (!tickets.length) return apiError(res, 404, 'not_found', 'No registration with that id on this event.');

    const current = tickets[0];
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : current.name;
    const email = req.body?.email !== undefined ? String(req.body.email).trim().toLowerCase() : current.email;
    const customFields = req.body?.customFields !== undefined ? req.body.customFields : (current.customFields || {});
    if (!name) return apiError(res, 400, 'invalid_request', 'name cannot be empty.');

    const parts = name.split(/\s+/);
    const firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0];
    const lastName = parts.length > 1 ? parts[parts.length - 1] : null;

    db.transaction(() => {
        for (const t of tickets) {
            stmt.tickets.updateInfo.run(name, firstName, lastName, email, JSON.stringify(customFields), t.id);
        }
    })();

    logApiAudit(req, 'api.registration_updated', { registrationId: req.params.id, name, email });
    const updated = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    res.json(apiRegistration(updated));
});

app.delete('/api/v1/registrations/:id', ...apiRoute('manage_tickets'), async (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket)
        .filter(t => t.eventId === req.apiEvent.id);
    if (!tickets.length) return apiError(res, 404, 'not_found', 'No registration with that id on this event.');

    db.transaction(() => { for (const t of tickets) stmt.tickets.deleteById.run(t.id); })();
    voidWalletTickets(tickets, req.apiEvent);
    for (const t of tickets) clearSheetWatcherEmailBlock(req.apiEvent.id, t.email);
    ticketStatusCache.clear();
    logApiAudit(req, 'api.registration_deleted', { registrationId: req.params.id, name: tickets[0].name });
    broadcastEventCounts(req.apiEvent.id);

    // Frees a seat per non-expired ticket — promote that many off the
    // waitlist, same as expireTicket() does for a single expired ticket.
    // An already-expired ticket never occupied a counted seat (see
    // eventSeatUsage / isTicketExpired), so it doesn't free one either.
    const freedCount = tickets.filter(t => !isTicketExpired(t)).length;
    let promoted = 0;
    if (req.apiEvent.waitlistEnabled) {
        for (let i = 0; i < freedCount; i++) {
            const next = stmt.waitlist.nextWaitingByEventId.get(req.apiEvent.id);
            if (!next) break;
            const nextEntry = rowToWaitlistEntry(next);
            const result = await promoteWaitlistEntry(nextEntry, req.apiEvent);
            if (result.success) {
                promoted++;
                logApiAudit(req, result.notified ? 'waitlist.notified' : 'waitlist.promoted', { email: nextEntry.email, source: 'registration_deleted' });
            }
        }
    }
    res.json({ deleted: tickets.length, promoted });
});

// ── The door ──────────────────────────────────────────────────────────────

app.post('/api/v1/registrations/:id/checkin', ...apiRoute('checkin'), (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket)
        .filter(t => t.eventId === req.apiEvent.id);
    if (!tickets.length) return apiError(res, 404, 'not_found', 'No registration with that id on this event.');

    const now = new Date().toISOString();
    let changed = 0;
    db.transaction(() => {
        for (const t of tickets) {
            if (t.used_at) continue;
            changed++;
            if (req.apiEvent.allowReentry) stmt.tickets.checkInReentry.run(now, now, t.id);
            else stmt.tickets.checkIn.run(now, now, t.id);
        }
    })();
    ticketStatusCache.clear();
    if (changed) logApiAudit(req, 'api.checkin', { registrationId: req.params.id, name: tickets[0].name, count: changed });

    const updated = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    res.json({ ...apiRegistration(updated), alreadyCheckedIn: changed === 0 });
});

app.delete('/api/v1/registrations/:id/checkin', ...apiRoute('undo_checkin'), (req, res) => {
    const tickets = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket)
        .filter(t => t.eventId === req.apiEvent.id);
    if (!tickets.length) return apiError(res, 404, 'not_found', 'No registration with that id on this event.');

    db.transaction(() => { for (const t of tickets) stmt.tickets.undoCheckIn.run(new Date().toISOString(), t.id); })();
    ticketStatusCache.clear();
    logApiAudit(req, 'api.checkin_undone', { registrationId: req.params.id, name: tickets[0].name });

    const updated = stmt.tickets.byRegistrationId.all(req.params.id).map(rowToTicket);
    res.json(apiRegistration(updated));
});

// Scan a ticket the way a door device does: hand over what the QR code
// contains and get back the same verdict the scanner would show.
app.post('/api/v1/scan', ...apiRoute('checkin'), (req, res) => {
    const raw = String(req.body?.token || '').trim();
    if (!raw) return apiError(res, 400, 'invalid_request', 'token is required: the contents of the QR code.');
    const token = raw.startsWith('ticket:') ? raw.slice('ticket:'.length).trim() : raw;

    const ticket = rowToTicket(stmt.tickets.byToken.get(token));
    // A ticket for another event is "invalid" here, not "belongs to event X" —
    // a key for one event learns nothing about any other.
    if (!ticket || ticket.eventId !== req.apiEvent.id) {
        return res.json({ status: 'invalid', message: 'Not a valid ticket for this event.' });
    }
    if (ticket.used_at) {
        return res.json({
            status: 'already_used',
            message: 'This ticket has already been checked in.',
            checkedInAt: ticket.used_at,
            registration: apiRegistration(stmt.tickets.byRegistrationId.all(ticket.registrationId).map(rowToTicket)),
        });
    }

    const now = new Date().toISOString();
    if (req.apiEvent.allowReentry) stmt.tickets.checkInReentry.run(now, now, ticket.id);
    else stmt.tickets.checkIn.run(now, now, ticket.id);
    ticketStatusCache.clear();
    logApiAudit(req, 'api.scan', { name: ticket.name, ticketId: ticket.id });

    res.json({
        status: 'valid',
        message: `Welcome to ${req.apiEvent.name}!`,
        checkedInAt: now,
        registration: apiRegistration(stmt.tickets.byRegistrationId.all(ticket.registrationId).map(rowToTicket)),
    });
});

// ── Waitlist ──────────────────────────────────────────────────────────────

app.get('/api/v1/waitlist', ...apiRoute('manage_waitlist'), (req, res) => {
    const entries = stmt.waitlist.byEventId.all(req.apiEvent.id).map(rowToWaitlistEntry).map(e => ({
        id: e.id,
        name: e.name,
        email: e.email,
        status: e.status,
        position: e.status === 'waiting' ? waitlistPosition(req.apiEvent.id, e) : null,
        createdAt: e.createdAt,
    }));
    res.json({ total: entries.length, entries });
});

app.post('/api/v1/waitlist/:id/promote', ...apiRoute('manage_waitlist'), async (req, res) => {
    const entry = rowToWaitlistEntry(stmt.waitlist.byId.get(req.params.id));
    if (!entry || entry.eventId !== req.apiEvent.id) {
        return apiError(res, 404, 'not_found', 'No waitlist entry with that id on this event.');
    }
    if (req.apiEvent.ticketPrice > 0) {
        return apiError(res, 409, 'paid_event',
            'Promoting on a paid event sends a personal checkout link, which only the dashboard can do — money changes hands through Stripe alone.');
    }
    const issued = await issueTicketForPayment({ eventId: req.apiEvent.id, buyerName: entry.name, buyerEmail: entry.email, source: 'waitlistPromoted', customFields: entry.customFields });
    if (!issued) return apiError(res, 500, 'promote_failed', 'Could not issue the ticket.');
    stmt.waitlist.setStatus.run('converted', entry.id);
    broadcastWaitlistChanged(req.apiEvent.id);
    logApiAudit(req, 'api.waitlist_promoted', { email: entry.email });
    res.json({ promoted: true, ticket: { token: issued.ticket.token, registrationId: issued.registrationId } });
});

// ── Orders (Beta — paid ticketing) ────────────────────────────────────────

app.get('/api/v1/orders', ...apiRoute('manage_payments'), (req, res) => {
    res.json({ orders: stmt.orders.byEventId.all(req.apiEvent.id) });
});

// ── Audit ─────────────────────────────────────────────────────────────────

app.get('/api/v1/audit-log', ...apiRoute('manage_event'), (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const entries = stmt.auditLog.byEventId.all(req.apiEvent.id, limit, offset).map(row => ({
        ...row, details: row.details ? JSON.parse(row.details) : null,
    }));
    res.json({ total: stmt.auditLog.countByEventId.get(req.apiEvent.id)?.cnt ?? 0, limit, offset, entries });
});

// ── Key management (session-authenticated, from the dashboard) ────────────

const apiKeyView = (row) => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: JSON.parse(row.scopes || '[]'),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    // What the key can do *now*, which is not always what it was granted:
    // the creator's access may have narrowed since.
    effectiveScopes: row.revokedAt ? [] : effectiveApiScopes(row),
});

app.get('/api/event/:id/api-keys', requireAuth, (req, res) => {
    if (!userHasEventCapability(req.session.userId, req.params.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to manage keys for this event' });
    }
    res.json(stmt.apiKeys.byEventId.all(req.params.id).map(apiKeyView));
});

app.post('/api/event/:id/api-keys', requireAuth, (req, res) => {
    const event = rowToEvent(stmt.events.byId.get(req.params.id));
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!userHasEventCapability(req.session.userId, event.id, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to manage keys for this event' });
    }

    const requested = normalizeCapabilities(req.body?.scopes);
    if (!requested || !requested.length) {
        return res.status(400).json({ error: 'Choose at least one scope for this key' });
    }
    // Nobody can mint a key more powerful than themselves.
    const mine = userEventCapabilities(req.session.userId, event.id);
    const over = requested.filter(s => !mine.includes(s));
    if (over.length) {
        return res.status(403).json({ error: `You do not have these permissions yourself: ${over.join(', ')}` });
    }
    // manage_access through a key would let the holder hand out access
    // without ever signing in. Sharing stays a thing a person does.
    if (requested.includes('manage_access')) {
        return res.status(400).json({ error: 'Access sharing cannot be granted to an API key' });
    }

    const secret = mintApiKeySecret();
    const row = {
        id: nanoid(10),
        eventId: event.id,
        userId: req.session.userId,
        name: String(req.body?.name || '').trim().slice(0, 60) || 'Untitled key',
        prefix: secret.slice(0, API_KEY_PREFIX.length + 6),
        keyHash: hashApiKey(secret),
        scopes: JSON.stringify(requested),
        createdAt: new Date().toISOString(),
    };
    stmt.apiKeys.insert.run(row.id, row.eventId, row.userId, row.name, row.prefix, row.keyHash, row.scopes, row.createdAt);
    logAudit(req, { eventId: event.id, action: 'api_key.created', details: { name: row.name, scopes: requested } });
    log('api', `[OK] Key created — name: ${row.name}  event: ${event.name}  by: ${req.session.userId}`);

    // The only time the secret exists outside the caller's hands.
    res.status(201).json({ ...apiKeyView(stmt.apiKeys.byId.get(row.id)), key: secret });
});

app.delete('/api/api-keys/:keyId', requireAuth, (req, res) => {
    const row = stmt.apiKeys.byId.get(req.params.keyId);
    if (!row) return res.status(404).json({ error: 'Key not found' });
    if (!userHasEventCapability(req.session.userId, row.eventId, 'manage_event')) {
        return res.status(403).json({ error: 'Not authorized to manage keys for this event' });
    }
    stmt.apiKeys.revoke.run(new Date().toISOString(), row.id);
    logAudit(req, { eventId: row.eventId, action: 'api_key.revoked', details: { name: row.name } });
    res.json({ success: true });
});


// ── Deploy-triggered reload for passive live screens ────────────────────────
// A `pm2 restart` (every deploy) used to just abruptly drop every open SSE
// connection — a door display, a giveaway screen, or a waitlist status page
// left open would silently sit on stale JS/HTML until someone thought to
// refresh it by hand. On SIGTERM/SIGINT this broadcasts a 'restarting'
// message into every passive/read-only live channel; each such page's own
// client JS schedules a reload a few seconds later, once the new process is
// actually back up. Deliberately excludes the giveaway *controller*
// (giveaway.html never listens for this message, even though it shares the
// giveawayChannels connections with the display side) and the scanner/
// check-in staff tools — those are active operator surfaces where an
// unannounced reload mid-action would be disruptive, not passive screens;
// scanner/checkin/index already get a gentler, batched refresh via their own
// service worker (public/sw-register.js).
function broadcastRestartToAll() {
    const msg = `data: ${JSON.stringify({ type: 'restarting' })}\n\n`;
    const write = (res) => { try { res.write(msg); } catch (_) { /* already gone */ } };
    for (const clients of displayTokenClients.values()) for (const res of clients) write(res);
    for (const conns of giveawayChannels.values()) for (const conn of conns) write(conn.res);
    for (const clients of waitlistStreamClients.values()) for (const res of clients) write(res);
    for (const client of monitorClients) write(client.res);
}

let shuttingDown = false;
function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('server', `[shutdown] ${signal} received — notifying connected live screens.`);
    try { broadcastRestartToAll(); } catch (err) { log('server', `[shutdown] broadcast failed: ${err.message}`); }
    // better-sqlite3 writes are synchronous, so there's no buffered data to
    // flush — the only reason to wait at all is giving the writes above an
    // actual chance to leave the process before it exits. Bounded well under
    // pm2's default kill_timeout so a broadcast that somehow hangs can never
    // turn a routine restart into a stuck deploy.
    httpServer.close();
    setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Bumping PASS_TEMPLATE_VERSION changes every ticket's passContentHash, but
// nothing re-hashes a ticket until something else about it changes — so a
// template fix would only ever reach a pass already in someone's Wallet by
// accident. On boot, re-check every ticket that has a registered Wallet
// device and push the ones whose content no longer matches what they were
// last sent. A no-op on an ordinary restart (every hash already matches).
async function refreshStaleWalletPasses() {
    const rows = stmt.tickets.withWalletDevices.all().map(rowToTicket);
    if (!rows.length) return;
    const byEvent = new Map();
    for (const t of rows) {
        if (!byEvent.has(t.eventId)) byEvent.set(t.eventId, []);
        byEvent.get(t.eventId).push(t);
    }
    let pushedEvents = 0;
    for (const [eventId, tickets] of byEvent) {
        const event = rowToEvent(stmt.events.byId.get(eventId));
        if (!event) continue;
        if (await pushWalletIfChanged(tickets, event)) pushedEvents++;
    }
    if (pushedEvents) log('wallet-pass', `[startup] Refreshed stale Wallet passes across ${pushedEvents} event(s)`);
}
if (!process.env.TICKETS_DB) setTimeout(() => refreshStaleWalletPasses().catch(err => log('wallet-pass', `[ERR] Startup refresh: ${err.message}`)), 10000);

const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\nTicket Check-in System running at:\n - Local: http://localhost:${PORT}\n   - Network:  http://0.0.0.0:${PORT}\n`);
});
