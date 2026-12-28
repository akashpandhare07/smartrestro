import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'http';
import { Server } from 'socket.io';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { store, seedSuperAdmin, usingPostgres } from './db.js';
import compression from 'compression';
import helmet from 'helmet';
import nodemailer from 'nodemailer';
import zlib from 'zlib';

const app = express();
const server = http.createServer(app);
const SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production'
  ? (() => { throw new Error('JWT_SECRET env is required in production'); })()
  : crypto.randomBytes(32).toString('hex')); // ephemeral dev/test secret, never a known value
const allowedOrigins = [process.env.CLIENT_URL, 'http://localhost:5173', 'http://127.0.0.1:5173'].filter(Boolean);
const corsOrigin = (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin));
const io = new Server(server, { cors: { origin: corsOrigin } });
app.set('trust proxy',1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"], scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
  styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https:'],
  connectSrc: ["'self'", 'ws:', 'wss:', 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
  frameSrc: ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
  objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"] } } }));
app.use(compression());
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: '1mb' }));
io.on('connection', (s) => {
  // Staff room: requires a valid login token for that restaurant (or superadmin).
  // Previously anyone who scanned a QR knew the restaurant id and could join
  // and receive every order incl. customer phone numbers.
  s.on('join', async (rid) => {
    try {
      const u = jwt.verify(s.handshake.auth?.token || '', SECRET, { algorithms: ['HS256'] });
      const dbUser = await store.userById(u.id);
      if (!dbUser || (dbUser.role !== 'superadmin' && dbUser.restaurantId !== rid)) return;
      s.join(`restaurant:${rid}`);
    } catch {}
  });
  // Customer room: order id is an unguessable 96-bit random value; only a
  // minimal status payload is ever sent here.
  s.on('joinOrder', (oid) => { if (typeof oid === 'string' && /^[a-f0-9]{24}$/.test(oid)) s.join(`order:${oid}`); });
});
// Routes call emit() ONLY after the store transaction has committed, so
// PostgreSQL/SQLite stays the source of truth and Socket.IO is just the
// instant notification. Spec event names are emitted alongside the
// original names the frontend already listens to.
const EVENT_ALIASES = { 'order:new': 'new_order', 'order:status': 'order_status',
  'bill:requested': 'bill_requested', 'payment:completed': 'payment_completed', 'payment:partial': 'partial_payment' };
const emit = (rid, event, data) => {
  const names = [event, EVENT_ALIASES[event]].filter(Boolean);
  if (event === 'order:status' && data?.status)
    names.push({ Accepted: 'order_accepted', Preparing: 'order_preparing', Ready: 'order_ready', Completed: 'order_completed' }[data.status]);
  for (const name of names.filter(Boolean)) {
    io.to(`restaurant:${rid}`).emit(name, data);
    if (data?.id) io.to(`order:${data.id}`).emit(name,
      { id: data.id, status: data.status, tableNo: data.tableNo, invoiceNo: data.invoiceNo, total: data.total,
        amountPaid: data.amountPaid, balanceDue: data.balanceDue, billStatus: data.billStatus,
        paymentStatus: data.paymentStatus, deleted: !!data.deleted });
  }
};
const cleanKey = (v) => { const k = String(v || '').trim().slice(0, 128); return /^[A-Za-z0-9._:-]+$/.test(k) ? k : null; };
const slugify = (s) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + crypto.randomBytes(2).toString('hex');
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, restaurantId: u.restaurantId });
const token = (u) => jwt.sign(publicUser(u), SECRET, { expiresIn: '7d', algorithm: 'HS256' });
async function auth(req, res, next) {
  try {
    const u = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET, { algorithms: ['HS256'] });
    const dbUser = await store.userById(u.id);
    if (!dbUser) return res.status(401).json({ error: 'Login required' });
    req.user = publicUser(dbUser); next();
  } catch { res.status(401).json({ error: 'Login required' }); }
}
const roles = (...r) => (req, res, next) => r.includes(req.user.role) ? next() : res.status(403).json({ error: 'Forbidden' });
function tenant(req, res, next) {
  if (req.user.role === 'superadmin') { req.restaurantId = req.params.restaurantId || req.body?.restaurantId || req.query.restaurantId; return next(); }
  req.restaurantId = req.user.restaurantId;
  if (!req.restaurantId) return res.status(403).json({ error: 'No restaurant assigned' });
  next();
}
const STAFF_ROLES=['waiter','billing','kitchen'];
const withQr = async (req,r,t) => { const base=process.env.CLIENT_URL||`${req.protocol}://${req.get('host')}`; const url=`${base}/?menu=${r.slug}&table=${encodeURIComponent(t.tableNo)}`; return {...t,url,qr:await QRCode.toDataURL(url,{width:512,margin:2})}; };
// Subscription plans (amounts in paise, like item prices). Free never
// expires; the 15-day free trial and paid plans last exactly the plan's
// days, then the hotel is blocked (owner can still login + open Plan page
// to renew). Trial is once per hotel (restaurants.trialUsedAt).
export const PLANS = {
  free:    { id:'free',    pricePaise: 0,      days: 0 },
  trial:   { id:'trial',   pricePaise: 0,      days: 15 },   // 15-day free trial
  monthly: { id:'monthly', pricePaise: 99900,  days: 30 },   // ₹999 / month
  yearly:  { id:'yearly',  pricePaise: 750000, days: 365 },  // ₹7,500 / year
};
const normalizePlan = (plan) => ({ basic:'monthly', pro:'monthly' }[plan] || (PLANS[plan] ? plan : 'free')); // legacy names
const planExpired = (r) => !!(r && normalizePlan(r.plan) !== 'free' && r.planExpiresAt && new Date(r.planExpiresAt).getTime() <= Date.now());
const subscriptionInfo = async (r) => {
  if (!r) return null;
  const plan = normalizePlan(r.plan);
  const expiresAt = plan === 'free' ? null : (r.planExpiresAt || null);
  const daysLeft = expiresAt ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 864e5)) : null;
  return { plan, startedAt: r.planStartedAt || null, expiresAt, daysLeft, expired: planExpired(r),
    status: r.subscriptionStatus, plans: Object.values(PLANS),
    trialUsedAt: r.trialUsedAt || null, trialEligible: !r.trialUsedAt,
    razorpayConfigured: !!(process.env.PLATFORM_RAZORPAY_KEY_ID && process.env.PLATFORM_RAZORPAY_KEY_SECRET),
    payments: await store.subscriptionPayments(r.id) };
};
async function activeRestaurant(req,res,next){ if(req.user.role==='superadmin') return next(); const r=await store.restaurantById(req.restaurantId);
  if(r && r.subscriptionStatus!=='active') return res.status(403).json({error:'Restaurant account is deactivated. Contact SmartRestro support.',code:'DEACTIVATED'});
  if(planExpired(r)) return res.status(403).json({error:'Your SmartRestro plan has expired. Please renew your plan to continue.',code:'SUBSCRIPTION_EXPIRED',plan:normalizePlan(r.plan),expiresAt:r.planExpiresAt});
  next(); }
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(e); res.status(400).json({ error: e.message || 'Error' }); });


const appBase = (req) => process.env.CLIENT_URL || `${req.protocol}://${req.get('host')}`;
async function sendWelcomeEmail(req, { to, hotelName, ownerName, password }) {
  const link = appBase(req);
  const subject = `Welcome to SmartRestro — ${hotelName} is ready`;
  const body = `Hello ${ownerName},\n\nYour hotel "${hotelName}" has been added to SmartRestro.\n\nOpen SmartRestro: ${link}\nLogin email: ${to}\nPassword: ${password}\n\nPlease change your password after first login.\n— SmartRestro`;
  const queued = await store.queueEmail(to, subject, body.replace(password, '••••••')); // never persist plain password
  const host = process.env.SMTP_HOST || process.env.BREVO_SMTP_HOST;
  const user = process.env.SMTP_USERNAME || process.env.BREVO_SMTP_USERNAME;
  const pass = process.env.SMTP_PASSWORD || process.env.BREVO_SMTP_PASSWORD;
  if (!host || !user || !pass) { console.log(`[email queued, SMTP not configured] to=${to} subject="${subject}"`); return { queued: true, sent: false }; }
  try {
    const transport = nodemailer.createTransport({ host, port: Number(process.env.SMTP_PORT || 2525), secure: false, auth: { user, pass } });
    await transport.sendMail({ from: process.env.SMTP_FROM || user, to, subject, text: body });
    await store.markEmail(queued.id, 'sent');
    return { queued: true, sent: true };
  } catch (e) {
    console.error('welcome email failed', e.message);
    await store.markEmail(queued.id, 'failed', e.message);
    return { queued: true, sent: false, error: e.message };
  }
}

// ---- Forgot password (OTP by email) for every user: superadmin, owner,
// waiter, billing, kitchen. OTP is hashed at rest, expires in 10 minutes,
// max 5 verify attempts, max 3 requests/hour per account + IP rate limit.
const OTP_TTL_MIN = 10, OTP_MAX_ATTEMPTS = 5, OTP_MAX_PER_HOUR = 3;
const otpHash = (userId, otp) => crypto.createHmac('sha256', SECRET).update(`${userId}:${otp}`).digest('hex');
const ipHits = new Map();
function ipRateLimited(req, key, max, windowMs) {
  const k = `${key}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  const nowMs = Date.now();
  const hits = (ipHits.get(k) || []).filter((t) => nowMs - t < windowMs);
  hits.push(nowMs); ipHits.set(k, hits);
  return hits.length > max;
}
const OTP_TEXT = {
  en: { subject: 'SmartRestro — your password reset code',
    body: (name, otp) => `Hello ${name},\n\nYour SmartRestro password reset code is: ${otp}\n\nThis code expires in ${OTP_TTL_MIN} minutes. If you did not request it, ignore this email.\n— SmartRestro` },
  hi: { subject: 'SmartRestro — आपका पासवर्ड बदलने का कोड',
    body: (name, otp) => `नमस्ते ${name},\n\nआपका SmartRestro पासवर्ड बदलने का कोड है: ${otp}\n\nयह कोड ${OTP_TTL_MIN} मिनट में समाप्त हो जाएगा। अगर आपने यह नहीं माँगा था, तो इस ईमेल को अनदेखा करें।\n— SmartRestro` },
  mr: { subject: 'SmartRestro — तुमचा पासवर्ड बदलण्याचा कोड',
    body: (name, otp) => `नमस्कार ${name},\n\nतुमचा SmartRestro पासवर्ड बदलण्याचा कोड आहे: ${otp}\n\nहा कोड ${OTP_TTL_MIN} मिनिटांत संपेल. तुम्ही हा मागितला नसेल तर या ईमेलकडे दुर्लक्ष करा.\n— SmartRestro` },
};
async function sendOtpEmail(user, otp, lang) {
  const t = OTP_TEXT[lang] || OTP_TEXT.en;
  const subject = t.subject, body = t.body(user.name || '', otp);
  // Never persist the plain OTP in the outbox (except test env, so tests can
  // read the delivered code the way a user reads their inbox).
  const queued = await store.queueEmail(user.email, subject,
    process.env.NODE_ENV === 'test' ? body : body.replace(otp, '••••••'));
  const host = process.env.SMTP_HOST || process.env.BREVO_SMTP_HOST || 'smtp-relay.brevo.com';
  const smtpUser = process.env.SMTP_USERNAME || process.env.BREVO_SMTP_USERNAME;
  const pass = process.env.SMTP_PASSWORD || process.env.BREVO_SMTP_PASSWORD;
  if (!smtpUser || !pass) { console.log(`[otp email queued, SMTP not configured] to=${user.email}`); return { queued: true, sent: false }; }
  try {
    const transport = nodemailer.createTransport({ host, port: Number(process.env.SMTP_PORT || process.env.BREVO_SMTP_PORT || 2525), secure: false, auth: { user: smtpUser, pass } });
    await transport.sendMail({ from: process.env.SMTP_FROM || process.env.BREVO_SMTP_FROM || smtpUser, to: user.email, subject, text: body });
    await store.markEmail(queued.id, 'sent');
    return { queued: true, sent: true };
  } catch (e) {
    console.error('otp email failed', e.message);
    await store.markEmail(queued.id, 'failed', e.message);
    return { queued: true, sent: false, error: e.message };
  }
}
async function checkOtp(email, otp) {
  const user = await store.userByEmail(email || '');
  if (!user) return { error: 'Invalid or expired code', status: 400 };
  const reset = await store.latestPasswordReset(user.id);
  if (!reset || new Date(reset.expiresAt).getTime() < Date.now()) return { error: 'Invalid or expired code', status: 400 };
  if (Number(reset.attempts) >= OTP_MAX_ATTEMPTS) return { error: 'Too many wrong attempts. Request a new code.', status: 429 };
  const expected = Buffer.from(reset.otpHash), given = Buffer.from(otpHash(user.id, String(otp || '').trim()));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    await store.bumpPasswordResetAttempts(reset.id);
    return { error: 'Invalid or expired code', status: 400 };
  }
  return { user, reset };
}

// ---- Weekly backup email -------------------------------------------------
// Every Monday 03:00 IST (BACKUP_WEEKDAY / BACKUP_TIME_IST to change):
//   * each hotel OWNER gets a gzipped JSON backup of ONLY their own hotel
//     (exportData(restaurantId) — tenant-scoped, password hashes excluded);
//   * the SUPERADMIN gets the full all-hotels backup (BACKUP_TO_SUPERADMIN=false to skip).
// The check runs on startup + hourly, so a sleeping free-tier server catches
// up on its next wake. A DB unique slot (kind+hotel+week) makes duplicate
// emails impossible across restarts; failed sends retry after 6 hours.
// BACKUP_EMAIL_ENABLED=false disables the scheduler (manual send still works).
const BACKUP_MAX_ATTACH_BYTES = 15 * 1024 * 1024; // stay under Brevo limits
const backupConfig = () => ({
  enabled: process.env.BACKUP_EMAIL_ENABLED !== 'false',
  weekday: Math.min(6, Math.max(0, parseInt(process.env.BACKUP_WEEKDAY ?? '1', 10) || 0)), // 1 = Monday
  time: /^([01]\d|2[0-3]):[0-5]\d$/.test(process.env.BACKUP_TIME_IST || '') ? process.env.BACKUP_TIME_IST : '03:00',
  toSuperadmin: process.env.BACKUP_TO_SUPERADMIN !== 'false',
});
// India has no DST, so IST = UTC+5:30 always.
const istDate = (d) => new Date(d.getTime() + 330 * 60000);
function backupSlot(nowDate = new Date()) {
  const { weekday, time } = backupConfig();
  const [hh, mm] = time.split(':').map(Number);
  const ist = istDate(nowDate);
  let diff = (ist.getUTCDay() - weekday + 7) % 7;
  if (diff === 0 && (ist.getUTCHours() * 60 + ist.getUTCMinutes()) < hh * 60 + mm) diff = 7; // today, not yet time
  const slot = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - diff));
  return slot.toISOString().slice(0, 10); // most recent scheduled date (IST)
}
function nextBackupAt(nowDate = new Date()) {
  const { time } = backupConfig();
  const [hh, mm] = time.split(':').map(Number);
  const [y, m, d] = backupSlot(nowDate).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 7, hh, mm) - 330 * 60000).toISOString();
}
function smtpTransport() {
  const host = process.env.SMTP_HOST || process.env.BREVO_SMTP_HOST || 'smtp-relay.brevo.com';
  const user = process.env.SMTP_USERNAME || process.env.BREVO_SMTP_USERNAME;
  const pass = process.env.SMTP_PASSWORD || process.env.BREVO_SMTP_PASSWORD;
  if (!user || !pass) return null;
  return { transport: nodemailer.createTransport({ host, port: Number(process.env.SMTP_PORT || process.env.BREVO_SMTP_PORT || 2525), secure: false, auth: { user, pass } }),
    from: process.env.SMTP_FROM || process.env.BREVO_SMTP_FROM || user };
}
const backupCounts = (data) => Object.fromEntries(Object.entries(data)
  .filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
async function sendOneBackup({ kind, restaurantId = '', toEmail, slotKey, label, slug = 'all-hotels', transportOverride = null, fromOverride = null }) {
  const { run, claimed } = await store.claimBackupRun({ kind, restaurantId, toEmail, slotKey });
  if (!claimed) return { toEmail, restaurantId: restaurantId || null, label, status: run.status, sent: false, skipped: true, slotKey };
  try {
    const data = await store.exportData(restaurantId || null); // own hotel only, or all for superadmin
    const counts = backupCounts(data);
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(data)));
    const dateStr = istDate(new Date()).toISOString().slice(0, 10);
    const filename = `smartrestro-backup-${slug}-${dateStr}.json.gz`;
    const tooLarge = gz.length > BACKUP_MAX_ATTACH_BYTES;
    const subject = `SmartRestro weekly backup — ${label} (${dateStr})`;
    const body = [
      `Hello,`, ``,
      `Your SmartRestro weekly backup for "${label}" is attached (${filename}, ${(gz.length / 1024).toFixed(1)} KB).`,
      restaurantId ? `This file contains ONLY your hotel's data.` : `This file contains ALL hotels' data (Super Admin full backup).`,
      ``,
      `Inside: ${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(', ')}.`,
      `Password hashes are excluded for security.`,
      tooLarge ? `\nThe backup is too large to attach by email. Please use Download Backup inside SmartRestro instead.` : ``,
      ``,
      `To open: unzip the .gz file — inside is a JSON file with your restaurants, menu, tables, orders, bills and payments.`,
      `Keep this email safe. Next backup arrives next week.`,
      ``, `— SmartRestro`,
    ].filter((l) => l !== '').join('\n');
    const queued = await store.queueEmail(toEmail, subject, body); // visible in admin outbox (attachment itself is not stored)
    const smtp = transportOverride ? { transport: transportOverride, from: fromOverride || process.env.SMTP_FROM || 'smartrestro@localhost' } : smtpTransport();
    if (!smtp) {
      await store.finishBackupRun(run.id, { status: 'failed', bytes: gz.length, counts, error: 'SMTP not configured' });
      console.log(`[backup queued, SMTP not configured] to=${toEmail} label="${label}" bytes=${gz.length}`);
      return { toEmail, restaurantId: restaurantId || null, label, status: 'queued', sent: false, bytes: gz.length, counts, slotKey };
    }
    try {
      await smtp.transport.sendMail({ from: smtp.from, to: toEmail, subject, text: body,
        attachments: tooLarge ? [] : [{ filename, content: gz, contentType: 'application/gzip' }] });
    } catch (e) {
      await store.markEmail(queued.id, 'failed', e.message);
      throw e;
    }
    await store.markEmail(queued.id, 'sent');
    await store.finishBackupRun(run.id, { status: 'sent', bytes: gz.length, counts });
    return { toEmail, restaurantId: restaurantId || null, label, status: 'sent', sent: true, bytes: gz.length, counts, attached: !tooLarge, slotKey };
  } catch (e) {
    console.error('backup email failed', toEmail, e.message);
    await store.finishBackupRun(run.id, { status: 'failed', error: e.message }).catch(() => {});
    return { toEmail, restaurantId: restaurantId || null, label, status: 'failed', sent: false, error: e.message, slotKey };
  }
}
export async function runWeeklyBackups({ now = new Date(), transport = null, manual = false } = {}) {
  const slotKey = manual ? `manual-${now.toISOString()}` : backupSlot(now);
  const prefix = manual ? 'manual' : 'weekly';
  const results = [];
  for (const o of await store.hotelOwners()) // sequential: no SMTP burst
    results.push(await sendOneBackup({ kind: `${prefix}-owner`, restaurantId: o.restaurantId, toEmail: o.email,
      slotKey, label: o.restaurantName, slug: o.slug || o.restaurantId, transportOverride: transport }));
  if (backupConfig().toSuperadmin) {
    const sup = await store.superadminUser();
    const toEmail = sup?.email || process.env.SUPERADMIN_EMAIL;
    if (toEmail) results.push(await sendOneBackup({ kind: `${prefix}-superadmin`, restaurantId: '', toEmail,
      slotKey, label: 'All Hotels (Super Admin)', slug: 'all-hotels', transportOverride: transport }));
  }
  return { slotKey, manual, sent: results.filter((r) => r.sent).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => r.status === 'failed').length, results };
}
function startBackupScheduler() {
  if (process.env.NODE_ENV === 'test') return;
  if (!backupConfig().enabled) { console.log('[backup] weekly backup email disabled (BACKUP_EMAIL_ENABLED=false)'); return; }
  const check = () => runWeeklyBackups()
    .then((r) => { if (r.sent || r.failed) console.log(`[backup] slot=${r.slotKey} sent=${r.sent} skipped=${r.skipped} failed=${r.failed}`); })
    .catch((e) => console.error('[backup] scheduler', e.message));
  setTimeout(check, 20000).unref?.();            // catch up shortly after boot/wake
  setInterval(check, 60 * 60 * 1000).unref?.(); // hourly; DB slot prevents duplicates
  console.log(`[backup] weekly backup email on (weekday=${backupConfig().weekday} ${backupConfig().time} IST, next=${nextBackupAt()})`);
}

async function createHotel(req, { restaurantName, name, email, password, phone = '', address = '', plan = 'trial' }) {
  if (!restaurantName || !name || !email) throw new Error('Hotel name, owner name and email required');
  const ownerPassword = password || ('Smart@' + crypto.randomBytes(4).toString('hex'));
  if (ownerPassword.length < 6) throw new Error('Password (6+) required');
  if (await store.userByEmail(email)) throw new Error('Email already registered');
  const planId = normalizePlan(plan);
  const restaurant = await store.createRestaurant({ name: restaurantName, slug: slugify(restaurantName), phone, address, plan: planId });
  const user = await store.createUser({ name, email: email.toLowerCase(), passwordHash: await bcrypt.hash(ownerPassword, 10), role: 'owner', restaurantId: restaurant.id });
  if (planId !== 'free') await store.applySubscription(restaurant.id, { plan: planId, days: PLANS[planId].days, amount: PLANS[planId].pricePaise, method: planId === 'trial' ? 'trial' : 'manual', status: planId === 'trial' ? 'trial' : 'paid', note: planId === 'trial' ? '15-day free trial started at onboarding' : 'Assigned by Super Admin at onboarding', recordedBy: req.user?.email || 'superadmin' });
  await store.ensureBasicCategories(restaurant.id);
  for (let i = 1; i <= 5; i++) await store.createTable(restaurant.id, i);
  const emailResult = await sendWelcomeEmail(req, { to: email.toLowerCase(), hotelName: restaurantName, ownerName: name, password: ownerPassword });
  return { restaurant: await store.restaurantById(restaurant.id), user, ownerPassword: password ? undefined : ownerPassword, email: emailResult };
}

app.get('/api/health', (_, res) => res.json({ ok: true, app: 'SmartRestro', database: usingPostgres ? 'postgresql' : 'sqlite', time: new Date().toISOString() }));

app.post('/api/auth/register', auth, roles('superadmin'), wrap(async (req, res) => {
  const out = await createHotel(req, req.body);
  res.status(201).json({ user: publicUser(out.user), restaurant: out.restaurant, ownerPassword: out.ownerPassword, email: out.email });
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const failKey = `login:${String(req.body.email || '').toLowerCase()}`;
  const recentFails = (ipHits.get(`${failKey}:${req.ip || 'unknown'}`) || []).filter((t) => Date.now() - t < 15 * 60 * 1000);
  if (recentFails.length >= 10) return res.status(429).json({ error: 'Too many failed logins. Try again after 15 minutes.' });
  const user = await store.userByEmail(req.body.email || '');
  if (!user || !(await bcrypt.compare(req.body.password || '', user.passwordHash))) {
    ipRateLimited(req, failKey, 10, 15 * 60 * 1000);
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  const rest=user.restaurantId?await store.restaurantById(user.restaurantId):null;
  if(user.role!=='superadmin' && rest && rest.subscriptionStatus!=='active') return res.status(403).json({error:'Restaurant account is deactivated. Contact SmartRestro support.',code:'DEACTIVATED'});
  if(user.role!=='superadmin' && user.role!=='owner' && planExpired(rest)) return res.status(403).json({error:'Your SmartRestro plan has expired. Please ask the hotel owner to renew.',code:'SUBSCRIPTION_EXPIRED'});
  res.json({ token: token(user), user: publicUser(user), restaurant: rest, subscription: rest ? await subscriptionInfo(rest) : null });
}));

app.post('/api/auth/forgot-password', wrap(async (req, res) => {
  // Generic response always: never reveal whether an email is registered.
  const generic = { ok: true, message: 'If this email is registered, a reset code has been sent.' };
  if (ipRateLimited(req, 'forgot', 10, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Try again later.' });
  const user = await store.userByEmail(req.body.email || '');
  if (!user) return res.json(generic);
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  if (await store.passwordResetCountSince(user.id, since) >= OTP_MAX_PER_HOUR)
    return res.status(429).json({ error: 'Too many reset codes requested. Try again after an hour.' });
  const otp = String(crypto.randomInt(100000, 1000000));
  await store.createPasswordReset(user.id, otpHash(user.id, otp),
    new Date(Date.now() + OTP_TTL_MIN * 60 * 1000).toISOString());
  const email = await sendOtpEmail(user, otp, ['en','hi','mr'].includes(req.body.lang) ? req.body.lang : 'en');
  res.json({ ...generic, emailSent: email.sent });
}));
app.post('/api/auth/verify-otp', wrap(async (req, res) => {
  if (ipRateLimited(req, 'verify-otp', 20, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const out = await checkOtp(req.body.email, req.body.otp);
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json({ ok: true });
}));
app.post('/api/auth/reset-password', wrap(async (req, res) => {
  if (ipRateLimited(req, 'reset-password', 20, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const { email, otp, newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'New password (6+) required' });
  const out = await checkOtp(email, otp);
  if (out.error) return res.status(out.status).json({ error: out.error });
  await store.consumePasswordReset(out.reset.id, out.user.id, await bcrypt.hash(newPassword, 10));
  res.json({ ok: true });
}));
app.get('/api/auth/me', auth, wrap(async (req, res) => {
  const user = await store.userById(req.user.id);
  const rest = user.restaurantId ? await store.restaurantById(user.restaurantId) : null;
  res.json({ user: publicUser(user), restaurant: rest, subscription: rest ? await subscriptionInfo(rest) : null });
}));

app.get('/api/public/menu/:slug', wrap(async (req, res) => {
  const r = await store.restaurantBySlug(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  if (r.subscriptionStatus!=='active' || planExpired(r)) return res.status(403).json({ error: 'Restaurant is currently unavailable', code: planExpired(r) ? 'SUBSCRIPTION_EXPIRED' : 'DEACTIVATED' });
  res.json({ restaurant: { id: r.id, name: r.name, slug: r.slug, address: r.address, phone: r.phone }, categories: await store.categories(r.id), tables: (await store.tables(r.id)).filter(t=>t.active) });
}));
app.post('/api/public/orders', wrap(async (req, res) => {
  if (ipRateLimited(req, 'public-order', 60, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many orders. Please ask the staff.' });
  const { slug, tableNo = '1', customerName = 'Guest', customerPhone = '', items = [] } = req.body;
  const idempotencyKey = cleanKey(req.body.requestId || req.body.idempotencyKey || req.headers['idempotency-key']);
  const r = await store.restaurantBySlug(slug || '');
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  if (r.subscriptionStatus!=='active' || planExpired(r)) return res.status(403).json({ error: 'Restaurant is currently unavailable', code: planExpired(r) ? 'SUBSCRIPTION_EXPIRED' : 'DEACTIVATED' });
  const tbl=await store.tableByNo(r.id,tableNo); if((await store.tables(r.id)).length && (!tbl||!tbl.active)) return res.status(400).json({error:`Table ${tableNo} QR is not active`});
  if (!Array.isArray(items) || !items.length || items.length > 50) throw new Error('Cart is empty or too large');
  const order = await store.createOrder({ restaurantId: r.id, tableNo: String(tableNo).slice(0, 20),
    customerName: String(customerName).slice(0, 80), customerPhone: String(customerPhone).slice(0, 20),
    idempotencyKey, createdBy: 'customer',
    invoiceNo: 'SR' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase() }, items);
  if (!order.duplicate) emit(r.id, 'order:new', order); // after DB commit
  res.status(order.duplicate ? 200 : 201).json({ ...order, customerPhone: undefined });
}));
app.get('/api/public/orders/:id', wrap(async (req, res) => {
  const o = await store.orderById(req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json({ id: o.id, status: o.status, tableNo: o.tableNo, invoiceNo: o.invoiceNo, total: o.total, items: o.items,
    paymentStatus: o.paymentStatus, amountPaid: o.amountPaid, balanceDue: o.balanceDue, billStatus: o.billStatus, statusHistory: o.statusHistory });
}));
// Customer requests the bill from their QR order screen (idempotent).
app.post('/api/public/orders/:id/request-bill', wrap(async (req, res) => {
  const existing = await store.orderById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Order not found' });
  const r = await store.restaurantById(existing.restaurantId);
  if (!r || r.subscriptionStatus !== 'active' || planExpired(r)) return res.status(403).json({ error: 'Restaurant is currently unavailable' });
  const order = await store.requestBill(req.params.id, existing.restaurantId, 'customer');
  if (!order.duplicate && !order.alreadyPaid) emit(existing.restaurantId, 'bill:requested', order);
  res.json({ id: order.id, status: order.status, tableNo: order.tableNo, invoiceNo: order.invoiceNo, total: order.total,
    amountPaid: order.amountPaid, balanceDue: order.balanceDue, billStatus: order.billStatus, paymentStatus: order.paymentStatus, duplicate: !!order.duplicate });
}));

app.get('/api/subscription', auth, roles('owner','superadmin'), tenant, wrap(async (req, res) => {
  const r = await store.restaurantById(req.restaurantId);
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  res.json(await subscriptionInfo(r));
}));
// Owner starts the 15-day free trial — once per hotel, and not while a
// paid plan is still active (that would downgrade paid validity).
app.post('/api/subscription/trial', auth, roles('owner'), tenant, wrap(async (req, res) => {
  const r = await store.restaurantById(req.restaurantId);
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  if (r.trialUsedAt) return res.status(400).json({ error: '15-day free trial already used for this hotel', code: 'TRIAL_ALREADY_USED' });
  if (['monthly', 'yearly'].includes(normalizePlan(r.plan)) && !planExpired(r))
    return res.status(400).json({ error: 'A paid plan is already active for this hotel', code: 'PAID_PLAN_ACTIVE' });
  const out = await store.applySubscription(req.restaurantId, { plan: 'trial', days: PLANS.trial.days, amount: 0, method: 'trial', status: 'trial', note: '15-day free trial started by owner', recordedBy: req.user.email });
  res.status(201).json({ trial: true, payment: out.payment, subscription: await subscriptionInfo(out.restaurant) });
}));
app.post('/api/subscription/checkout', auth, roles('owner'), tenant, wrap(async (req, res) => {
  const plan = PLANS[req.body.plan];
  if (!plan || plan.id === 'free' || plan.id === 'trial') throw new Error('Choose Monthly (₹999) or Yearly (₹7,500)');
  const keyId = process.env.PLATFORM_RAZORPAY_KEY_ID, keySecret = process.env.PLATFORM_RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return res.status(503).json({ error: 'Online plan payment is not set up yet. Please contact SmartRestro to renew manually.', code: 'PLATFORM_RAZORPAY_NOT_CONFIGURED' });
  const auth64 = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const rp = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: `Basic ${auth64}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: plan.pricePaise, currency: 'INR', receipt: `sub_${req.restaurantId.slice(0,8)}_${Date.now().toString(36)}`, notes: { restaurantId: req.restaurantId, plan: plan.id } }) });
  const data = await rp.json();
  if (!rp.ok) throw new Error(data.error?.description || 'Razorpay error');
  await store.createPendingSubscription(req.restaurantId, { plan: plan.id, days: plan.days, amount: plan.pricePaise, razorpayOrderId: data.id });
  res.json({ razorpay: { keyId, orderId: data.id, amount: plan.pricePaise, currency: 'INR' }, plan: plan.id, days: plan.days });
}));
app.post('/api/subscription/razorpay-verify', auth, roles('owner'), tenant, wrap(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const keySecret = process.env.PLATFORM_RAZORPAY_KEY_SECRET;
  if (!keySecret) throw new Error('Online plan payment is not set up yet');
  // Bound to OUR pending payment for THIS hotel — no replay across hotels.
  const pay = await store.subscriptionPaymentByRazorpayOrder(razorpay_order_id || '');
  if (!pay || pay.restaurantId !== req.restaurantId) return res.status(400).json({ error: 'Payment does not match this hotel' });
  const expected = crypto.createHmac('sha256', keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(razorpay_signature || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(400).json({ error: 'Invalid signature' });
  const out = await store.completeSubscriptionPayment(pay.id, req.restaurantId, razorpay_payment_id);
  res.json({ paid: true, alreadyPaid: !!out.alreadyPaid, payment: out.payment, subscription: await subscriptionInfo(out.restaurant) });
}));

app.get('/api/restaurant', auth, tenant, activeRestaurant, wrap(async (req, res) => res.json(await store.restaurantById(req.restaurantId))));
app.put('/api/restaurant', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) =>
  res.json(await store.updateRestaurant(req.restaurantId, { name: req.body.name, address: req.body.address, phone: req.body.phone }))));
app.get('/api/restaurant/qr', auth, roles('owner','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const r = await store.restaurantById(req.restaurantId);
  const t = await store.tableByNo(r.id, req.query.table || '1') || { tableNo: String(req.query.table || '1') };
  res.json(await withQr(req, r, t));
}));
// Table QR management (owner)
app.get('/api/tables', auth, roles('owner','waiter','billing','kitchen','superadmin'), tenant, activeRestaurant, wrap(async (req,res)=>{
  const r=await store.restaurantById(req.restaurantId); res.json(await Promise.all((await store.tables(r.id)).map(t=>withQr(req,r,t))));
}));
app.post('/api/tables', auth, roles('owner','superadmin'), tenant, activeRestaurant, wrap(async (req,res)=>{
  const tableNo=String(req.body.tableNo||'').trim(); if(!tableNo) throw new Error('Table number required');
  if(await store.tableByNo(req.restaurantId,tableNo)) return res.status(409).json({error:`Table ${tableNo} already exists`});
  const t=await store.createTable(req.restaurantId,tableNo,req.body.label||'');
  res.status(201).json(await withQr(req,await store.restaurantById(req.restaurantId),t));
}));
app.put('/api/tables/:id', auth, roles('owner','superadmin'), tenant, activeRestaurant, wrap(async (req,res)=>{
  const tableNo=req.body.tableNo!=null?String(req.body.tableNo).trim():undefined;
  if(tableNo!==undefined && !tableNo) throw new Error('Table number required');
  const clash=tableNo&&await store.tableByNo(req.restaurantId,tableNo); if(clash&&clash.id!==req.params.id) return res.status(409).json({error:`Table ${tableNo} already exists`});
  const t=await store.updateTable(req.params.id,req.restaurantId,{tableNo,label:req.body.label,active:req.body.active});
  if(!t) return res.status(404).json({error:'Table not found'});
  res.json(await withQr(req,await store.restaurantById(req.restaurantId),t));
}));
app.delete('/api/tables/:id', auth, roles('owner','superadmin'), tenant, activeRestaurant, wrap(async (req,res)=>{ await store.deleteTable(req.params.id,req.restaurantId); res.json({ok:true}); }));
app.get('/api/categories', auth, roles('owner','waiter','kitchen','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => res.json(await store.categories(req.restaurantId))));
app.post('/api/categories', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => res.status(201).json(await store.createCategory(req.body.name, req.restaurantId))));
app.delete('/api/categories/:id', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => { await store.deleteCategory(req.params.id, req.restaurantId); res.json({ ok: true }); }));
app.get('/api/items', auth, roles('owner','waiter','kitchen','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => res.json(await store.items(req.restaurantId))));
app.post('/api/items', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const { name, description = '', price, categoryId, imageUrl = '', veg = true } = req.body;
  if (!await store.categoryById(categoryId, req.restaurantId) || !name || !(price >= 0) || price > 10000000) throw new Error('Name, price and valid category required');
  if (imageUrl && !/^https?:\/\//i.test(imageUrl)) throw new Error('Image URL must start with http:// or https://');
  res.status(201).json(await store.createItem({ name, description, price: Math.round(price), categoryId, imageUrl, veg: !!veg, restaurantId: req.restaurantId }));
}));
app.put('/api/items/:id', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const { name, description, price, categoryId, imageUrl, veg, available } = req.body;
  if (categoryId && !await store.categoryById(categoryId, req.restaurantId)) throw new Error('Valid category required');
  if (price != null && (!(price >= 0) || price > 10000000)) throw new Error('Valid price required');
  if (imageUrl && !/^https?:\/\//i.test(imageUrl)) throw new Error('Image URL must start with http:// or https://');
  const it = await store.updateItem(req.params.id, req.restaurantId, { name, description, price: price != null ? Math.round(price) : undefined, categoryId, imageUrl, veg, available });
  if (!it) return res.status(404).json({ error: 'Item not found' });
  res.json(it);
}));
app.delete('/api/items/:id', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => { await store.deleteItem(req.params.id, req.restaurantId); res.json({ ok: true }); }));

app.get('/api/staff', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => res.json((await store.usersByRestaurant(req.restaurantId)).map(publicUser))));
app.post('/api/staff', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const { name, email, password, role='waiter' } = req.body;
  if (!name || !email || !password || password.length < 6) throw new Error('Name, email, password (6+) required');
  if (!STAFF_ROLES.includes(role)) throw new Error('Role must be waiter, billing or kitchen');
  if (await store.userByEmail(email)) throw new Error('Email already registered');
  res.status(201).json(publicUser(await store.createUser({ name, email, passwordHash: await bcrypt.hash(password, 10), role, restaurantId: req.restaurantId })));
}));
app.delete('/api/staff/:id', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => { await store.deleteStaff(req.params.id, req.restaurantId); res.json({ ok: true }); }));

app.get('/api/orders', auth, roles('owner','waiter','billing','kitchen','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => res.json(await store.orders(req.restaurantId))));
app.post('/api/orders', auth, roles('owner','waiter','superadmin'), tenant, activeRestaurant, wrap(async (req,res)=>{
  const { tableNo='1', customerName='Guest', customerPhone='', items=[] } = req.body;
  const tbl=await store.tableByNo(req.restaurantId,tableNo); if((await store.tables(req.restaurantId)).length && (!tbl||!tbl.active)) return res.status(400).json({error:`Table ${tableNo} is not active`});
  if(!Array.isArray(items)||!items.length||items.length>50) throw new Error('Cart is empty or too large');
  const order=await store.createOrder({restaurantId:req.restaurantId,tableNo:String(tableNo),customerName,customerPhone,
    idempotencyKey:cleanKey(req.body.requestId||req.body.idempotencyKey||req.headers['idempotency-key']),createdBy:req.user.email,
    invoiceNo:'SR'+Date.now().toString(36).toUpperCase()+crypto.randomBytes(2).toString('hex').toUpperCase()},items);
  if(!order.duplicate) emit(req.restaurantId,'order:new',order);
  res.status(order.duplicate?200:201).json(order);
}));
const STATUSES = ['Pending', 'Accepted', 'Preparing', 'Ready', 'Completed', 'Cancelled'];
app.patch('/api/orders/:id/status', auth, roles('owner','kitchen','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  if (!STATUSES.includes(req.body.status)) throw new Error('Invalid status');
  const order = await store.updateOrderStatus(req.params.id, req.restaurantId, req.body.status, req.user.email);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  emit(req.restaurantId, 'order:status', order);
  res.json(order);
}));
// Save customer WhatsApp number (validated Indian mobile, stored as 10 digits)
app.patch('/api/orders/:id/customer-phone', auth, roles('owner','waiter','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  let d = String(req.body.customerPhone || '').replace(/\D/g, '');
  if (d.startsWith('0091')) d = d.slice(4);
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) return res.status(400).json({ error: 'Enter a valid 10-digit WhatsApp number' });
  const order = await store.setCustomerPhone(req.params.id, req.restaurantId, d);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
}));
app.get('/api/orders/:id/bill', auth, roles('owner','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const o = await store.orderForRestaurant(req.params.id, req.restaurantId);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  const r = await store.restaurantById(req.restaurantId);
  res.json({ id: o.id, invoiceNo: o.invoiceNo, restaurant: r.name, tableNo: o.tableNo, customerName: o.customerName, customerPhone: o.customerPhone || '', items: o.items, subtotal: o.subtotal, total: o.total,
    amountPaid: o.amountPaid, balanceDue: o.balanceDue, billStatus: o.billStatus, billRequestedAt: o.billRequestedAt, bill: o.bill,
    payments: o.payments, paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod, createdAt: o.createdAt });
}));
app.post('/api/orders/:id/request-bill', auth, roles('owner','waiter','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const order = await store.requestBill(req.params.id, req.restaurantId, req.user.email);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!order.duplicate && !order.alreadyPaid) emit(req.restaurantId, 'bill:requested', order);
  res.json(order);
}));
// Partial / split payment (amount in paise). Idempotency-Key header or body
// requestId makes retries safe; overpayment is rejected in the transaction.
app.post('/api/orders/:id/payments', auth, roles('owner','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const method = ['cash','upi','card','online','bank'].includes(req.body.method) ? req.body.method : 'cash';
  const out = await store.recordPayment(req.params.id, req.restaurantId, {
    amount: req.body.amountPaise ?? req.body.amount, method,
    transactionId: req.body.transactionId ? String(req.body.transactionId).slice(0, 128) : null,
    idempotencyKey: cleanKey(req.body.requestId || req.body.idempotencyKey || req.headers['idempotency-key']),
    recordedBy: req.user.email });
  if (!out) return res.status(404).json({ error: 'Order not found' });
  if (!out.duplicate && !out.alreadyPaid)
    emit(req.restaurantId, out.order.paymentStatus === 'paid' ? 'payment:completed' : 'payment:partial', out.order);
  res.status(out.duplicate || out.alreadyPaid ? 200 : 201)
    .json({ paid: out.order.paymentStatus === 'paid', alreadyPaid: !!out.alreadyPaid, duplicate: !!out.duplicate, payment: out.payment, order: out.order });
}));
app.post('/api/orders/:id/pay', auth, roles('owner','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const method = req.body.method === 'online' ? 'online' : (['upi','card','bank'].includes(req.body.method) ? req.body.method : 'cash');
  const order = await store.orderForRestaurant(req.params.id, req.restaurantId);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.paymentStatus === 'paid' || order.balanceDue <= 0)
    return res.json({ paid: true, alreadyPaid: true, order }); // double-pay guard
  const amount = req.body.amountPaise ?? req.body.amount;
  const amt = amount == null ? order.balanceDue : Math.round(Number(amount));
  if (!(amt > 0) || amt > order.balanceDue) throw new Error('Amount must be within the balance due');
  if (method === 'online' && process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    const auth64 = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    const rp = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: `Basic ${auth64}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: amt, currency: 'INR', receipt: order.invoiceNo }) });
    const data = await rp.json();
    if (!rp.ok) throw new Error(data.error?.description || 'Razorpay error');
    await store.setRazorpayOrderId(order.id, req.restaurantId, data.id, amt);
    return res.json({ razorpay: { keyId: process.env.RAZORPAY_KEY_ID, orderId: data.id, amount: amt, currency: 'INR' }, order });
  }
  if (method === 'online' && process.env.NODE_ENV === 'production')
    return res.status(503).json({ error: 'Online payment is not configured for this restaurant. Please pay by cash.' });
  const out = await store.recordPayment(order.id, req.restaurantId, { amount: amt, method,
    transactionId: req.body.transactionId ? String(req.body.transactionId).slice(0, 128) : null,
    idempotencyKey: cleanKey(req.body.requestId || req.body.idempotencyKey || req.headers['idempotency-key']),
    recordedBy: req.user.email });
  if (!out.duplicate && !out.alreadyPaid)
    emit(req.restaurantId, out.order.paymentStatus === 'paid' ? 'payment:completed' : 'payment:partial', out.order);
  res.json({ paid: out.order.paymentStatus === 'paid', alreadyPaid: !!out.alreadyPaid, duplicate: !!out.duplicate, demo: method === 'online', payment: out.payment, order: out.order });
}));
app.post('/api/orders/:id/razorpay-verify', auth, roles('owner','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!process.env.RAZORPAY_KEY_SECRET) throw new Error('Razorpay not configured');
  // Tenant + binding check: a valid signature for one order must never mark
  // another hotel's (or another) order paid.
  const order = await store.orderForRestaurant(req.params.id, req.restaurantId);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.paymentStatus === 'paid') return res.json({ paid: true, alreadyPaid: true, order });
  if (!order.razorpayOrderId || order.razorpayOrderId !== razorpay_order_id)
    return res.status(400).json({ error: 'Payment does not match this order' });
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(razorpay_signature || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(400).json({ error: 'Invalid signature' });
  const out = await store.recordPayment(order.id, req.restaurantId, {
    amount: order.razorpayAmount || order.balanceDue, method: 'online',
    transactionId: String(razorpay_payment_id), recordedBy: req.user.email });
  if (!out.duplicate && !out.alreadyPaid)
    emit(req.restaurantId, out.order.paymentStatus === 'paid' ? 'payment:completed' : 'payment:partial', out.order);
  res.json({ paid: out.order.paymentStatus === 'paid', alreadyPaid: !!out.alreadyPaid, duplicate: !!out.duplicate, payment: out.payment, order: out.order });
}));


// Extra items later + delete order/item (owner/waiter add; owner/billing delete)
app.post('/api/orders/:id/items', auth, roles('owner','waiter','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const items = req.body.items || [];
  if (!Array.isArray(items) || !items.length || items.length > 50) throw new Error('No items to add');
  const order = await store.addOrderItems(req.params.id, req.restaurantId, items, req.user.email);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  emit(req.restaurantId, 'order:status', order);
  res.json(order);
}));
app.delete('/api/orders/:id/items/:itemId', auth, roles('owner','waiter','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const order = await store.deleteOrderItem(req.params.id, req.restaurantId, req.params.itemId, req.user.email);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  emit(req.restaurantId, 'order:status', order.deleted ? { id: order.id, deleted: true } : order);
  res.json(order);
}));
app.delete('/api/orders/:id', auth, roles('owner','billing','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const out = await store.deleteOrder(req.params.id, req.restaurantId);
  if (!out) return res.status(404).json({ error: 'Order not found' });
  emit(req.restaurantId, 'order:status', { id: out.id, deleted: true });
  res.json(out);
}));
// Backup / export — owner exports own hotel, superadmin exports everything.
app.get('/api/backup', auth, roles('owner','superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const data = await store.exportData(req.user.role === 'superadmin' && !req.query.restaurantId ? null : req.restaurantId);
  res.setHeader('Content-Disposition', `attachment; filename="smartrestro-backup-${new Date().toISOString().slice(0,10)}.json"`);
  res.json(data);
}));

app.get('/api/analytics', auth, roles('owner', 'superadmin'), tenant, activeRestaurant, wrap(async (req, res) => {
  const orders = (await store.orders(req.restaurantId)).filter((o) => o.status !== 'Cancelled').map((o) => ({ ...o, createdAt: new Date(o.createdAt) }));
  const now = new Date(); const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const sum = (l) => l.reduce((s, o) => s + o.total, 0);
  const popular = {};
  orders.forEach((o) => o.items.forEach((i) => { popular[i.name] = (popular[i.name] || 0) + i.qty; }));
  const last7 = [...Array(7)].map((_, i) => { const d = startOf(new Date(now - (6 - i) * 864e5)); const next = new Date(d.getTime() + 864e5);
    return { day: d.toLocaleDateString('en-IN', { weekday: 'short' }), revenue: sum(orders.filter((o) => o.createdAt >= d && o.createdAt < next)) }; });
  res.json({ todayRevenue: sum(orders.filter((o) => o.createdAt >= startOf(now))), weekRevenue: sum(orders.filter((o) => o.createdAt >= new Date(now - 7 * 864e5))),
    monthRevenue: sum(orders.filter((o) => o.createdAt >= new Date(now - 30 * 864e5))), totalOrders: orders.length,
    completedOrders: orders.filter((o) => o.status === 'Completed').length, pendingOrders: orders.filter((o) => ['Pending', 'Accepted', 'Preparing'].includes(o.status)).length,
    popularItems: Object.entries(popular).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, qty]) => ({ name, qty })), last7 });
}));

app.get('/api/admin/restaurants', auth, roles('superadmin'), wrap(async (_, res) => res.json(await store.allRestaurants())));
app.get('/api/admin/restaurants/:id', auth, roles('superadmin'), wrap(async (req,res)=>{ const r=await store.restaurantDetail(req.params.id); if(!r) return res.status(404).json({error:'Restaurant not found'}); res.json(r); }));
app.patch('/api/admin/restaurants/:id', auth, roles('superadmin'), wrap(async (req, res) => {
  if(req.body.plan && !PLANS[req.body.plan] && !['basic','pro'].includes(req.body.plan)) throw new Error('Invalid plan');
  if(req.body.subscriptionStatus && !['active','paused'].includes(req.body.subscriptionStatus)) throw new Error('Invalid status');
  const existing=await store.restaurantById(req.params.id); if(!existing) return res.status(404).json({error:'Restaurant not found'});
  if(req.body.plan==='trial' && existing.trialUsedAt) return res.status(400).json({error:'15-day free trial already used for this hotel',code:'TRIAL_ALREADY_USED'});
  const upd=await store.updateRestaurant(req.params.id, { subscriptionStatus: req.body.subscriptionStatus, name:req.body.name, address:req.body.address, phone:req.body.phone });
  if (req.body.plan) { const planId = normalizePlan(req.body.plan);
    await store.applySubscription(req.params.id, { plan: planId, days: PLANS[planId].days, amount: PLANS[planId].pricePaise, method: planId === 'trial' ? 'trial' : 'manual', status: planId === 'trial' ? 'trial' : 'paid', note: planId === 'trial' ? '15-day free trial assigned by Super Admin' : 'Plan assigned by Super Admin', recordedBy: req.user.email }); }
  res.json(await store.restaurantDetail(upd.id));
}));
// Super Admin: assign/extend plan + record a manual payment (cash/UPI/bank).
app.post('/api/admin/restaurants/:id/subscription', auth, roles('superadmin'), wrap(async (req, res) => {
  const planId = normalizePlan(req.body.plan || 'monthly');
  if (!PLANS[req.body.plan] && !['basic','pro'].includes(req.body.plan)) throw new Error('Plan must be free, trial, monthly or yearly');
  const existing = await store.restaurantById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Restaurant not found' });
  if (planId === 'trial' && existing.trialUsedAt) return res.status(400).json({ error: '15-day free trial already used for this hotel', code: 'TRIAL_ALREADY_USED' });
  const days = planId === 'trial' ? PLANS.trial.days : (req.body.days != null ? Math.max(0, Math.min(3650, parseInt(req.body.days) || 0)) : PLANS[planId].days);
  const amount = planId === 'trial' ? 0 : (req.body.amount != null ? Math.max(0, Math.round(Number(req.body.amount) || 0)) : PLANS[planId].pricePaise); // paise
  const out = await store.applySubscription(req.params.id, { plan: planId, days, amount,
    method: planId === 'trial' ? 'trial' : (['manual','cash','upi','bank'].includes(req.body.method) ? req.body.method : 'manual'),
    status: planId === 'trial' ? 'trial' : 'paid',
    note: String(req.body.note || 'Manual payment recorded by Super Admin').slice(0, 200), recordedBy: req.user.email });
  res.status(201).json({ restaurant: await store.restaurantDetail(req.params.id), payment: out.payment, subscription: await subscriptionInfo(out.restaurant) });
}));
app.get('/api/admin/restaurants/:id/subscription', auth, roles('superadmin'), wrap(async (req, res) => {
  const r = await store.restaurantById(req.params.id);
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  res.json(await subscriptionInfo(r));
}));
app.post('/api/admin/restaurants/:id/reset-owner-password', auth, roles('superadmin'), wrap(async (req,res)=>{
  const detail=await store.restaurantDetail(req.params.id); if(!detail) return res.status(404).json({error:'Restaurant not found'});
  if(!detail.owner) return res.status(404).json({error:'Owner not found'});
  const password=req.body.password || ('Smart@'+crypto.randomBytes(4).toString('hex'));
  if(password.length<6) throw new Error('Password 6+ required');
  await store.resetUserPassword(detail.owner.id, await bcrypt.hash(password,10));
  res.json({ok:true, ownerEmail:detail.owner.email, temporaryPassword: req.body.password?undefined:password});
}));

app.post('/api/admin/restaurants', auth, roles('superadmin'), wrap(async (req, res) => {
  const out = await createHotel(req, req.body);
  res.status(201).json({ restaurant: await store.restaurantDetail(out.restaurant.id), owner: publicUser(out.user), ownerPassword: out.ownerPassword, email: out.email });
}));
// Backup email now: owner = own hotel to own email; superadmin = full backup
// to superadmin email (or one hotel if ?restaurantId= is given).
app.post('/api/backup/email-now', auth, roles('owner','superadmin'), tenant, wrap(async (req, res) => {
  const rid = req.user.role === 'owner' ? req.restaurantId : (req.restaurantId || '');
  const rest = rid ? await store.restaurantById(rid) : null;
  if (rid && !rest) return res.status(404).json({ error: 'Restaurant not found' });
  const out = await sendOneBackup({ kind: rid ? 'manual-owner' : 'manual-superadmin', restaurantId: rid || '',
    toEmail: req.user.email, slotKey: `manual-${new Date().toISOString()}`,
    label: rest ? rest.name : 'All Hotels (Super Admin)', slug: rest?.slug || 'all-hotels' });
  res.json(out);
}));
// Super Admin: send this week's backup to every owner (+ full to superadmin) now.
app.post('/api/admin/backup/email-now', auth, roles('superadmin'), wrap(async (_, res) =>
  res.json(await runWeeklyBackups({ manual: true }))));
app.get('/api/admin/backup/runs', auth, roles('superadmin'), wrap(async (_, res) => res.json({
  enabled: backupConfig().enabled, weekday: backupConfig().weekday, timeIST: backupConfig().time,
  currentSlot: backupSlot(), nextBackupAt: nextBackupAt(), runs: await store.backupRuns(50) })));
app.get('/api/admin/email-outbox', auth, roles('superadmin'), wrap(async (_, res) => res.json(await store.emailOutbox())));
app.get('/api/admin/backup', auth, roles('superadmin'), wrap(async (_, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="smartrestro-full-backup-${new Date().toISOString().slice(0,10)}.json"`);
  res.json(await store.exportData(null));
}));

app.get('/api/admin/stats', auth, roles('superadmin'), wrap(async (_, res) => res.json(await store.stats())));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(__dirname, '../../frontend/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { maxAge: '7d', immutable: true, index: false }));
  app.get('*', (req, res, next) => { if (req.path.startsWith('/api')) return next(); res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(dist, 'index.html')); });
}
const PORT = process.env.PORT || 4000;
await seedSuperAdmin().catch((e) => console.error('seed', e));
startBackupScheduler();
if (process.env.NODE_ENV !== 'test') server.listen(PORT, () => console.log(`SmartRestro API on :${PORT}`));
export { app, server };
