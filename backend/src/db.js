// SmartRestro data layer — strong persistence, tenant isolation, transactions.
// Production: PostgreSQL when DATABASE_URL is set (Render Postgres, persistent).
// Local/dev fallback: SQLite file with WAL + synchronous=FULL (durable commits).
// Every row that belongs to a hotel carries restaurantId; all queries below
// scope by restaurantId so one hotel can never read/write another's data.
import Database from 'better-sqlite3';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';

export const usingPostgres = !!process.env.DATABASE_URL;
let pgPool = null, sqlite = null;
if (usingPostgres) {
  const { default: pg } = await import('pg');
  pgPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    max: 10, idleTimeoutMillis: 30000,
  });
} else {
  const file = process.env.SQLITE_PATH || path.join(process.cwd(), 'smartrestro.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');       // crash-safe journaling
  sqlite.pragma('synchronous = FULL');       // fsync on every commit — no lost orders
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
}
export const db = sqlite; // may be null on Postgres

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
async function q(sql, params = [], client = null) {
  if (usingPostgres) return (await (client || pgPool).query(toPg(sql), params)).rows;
  const stmt = sqlite.prepare(sql);
  return /^\s*(select|with)/i.test(sql) ? stmt.all(...params) : (stmt.run(...params), []);
}
const one = async (sql, p, c) => (await q(sql, p, c))[0] || null;
async function tx(fn) {
  if (usingPostgres) {
    const client = await pgPool.connect();
    try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; }
    catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  }
  sqlite.exec('BEGIN IMMEDIATE');
  try { const r = await fn(null); sqlite.exec('COMMIT'); return r; }
  catch (e) { try { sqlite.exec('ROLLBACK'); } catch {} throw e; }
}

const DDL = `
CREATE TABLE IF NOT EXISTS restaurants(id TEXT PRIMARY KEY,name TEXT,slug TEXT UNIQUE,address TEXT DEFAULT '',phone TEXT DEFAULT '',plan TEXT DEFAULT 'free',"subscriptionStatus" TEXT DEFAULT 'active',"createdAt" TEXT);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,"passwordHash" TEXT,name TEXT,role TEXT,"restaurantId" TEXT,"createdAt" TEXT);
CREATE TABLE IF NOT EXISTS categories(id TEXT PRIMARY KEY,name TEXT,"restaurantId" TEXT);
CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,name TEXT,description TEXT DEFAULT '',price INTEGER,"imageUrl" TEXT DEFAULT '',veg INTEGER DEFAULT 1,available INTEGER DEFAULT 1,"categoryId" TEXT,"restaurantId" TEXT);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,"restaurantId" TEXT,"tableNo" TEXT,"customerName" TEXT,"customerPhone" TEXT DEFAULT '',status TEXT,subtotal INTEGER,total INTEGER,"paymentStatus" TEXT,"paymentMethod" TEXT,"invoiceNo" TEXT UNIQUE,"createdAt" TEXT,"updatedAt" TEXT);
CREATE TABLE IF NOT EXISTS order_items(id TEXT PRIMARY KEY,"orderId" TEXT,"menuItemId" TEXT,name TEXT,price INTEGER,qty INTEGER);
CREATE TABLE IF NOT EXISTS tables(id TEXT PRIMARY KEY,"restaurantId" TEXT,"tableNo" TEXT,label TEXT DEFAULT '',active INTEGER DEFAULT 1,"createdAt" TEXT,UNIQUE("restaurantId","tableNo"));
CREATE TABLE IF NOT EXISTS email_outbox(id TEXT PRIMARY KEY,"toEmail" TEXT,subject TEXT,body TEXT,status TEXT DEFAULT 'queued',error TEXT DEFAULT '',"createdAt" TEXT,"sentAt" TEXT);
CREATE TABLE IF NOT EXISTS password_resets(id TEXT PRIMARY KEY,"userId" TEXT,"otpHash" TEXT,"expiresAt" TEXT,attempts INTEGER DEFAULT 0,"createdAt" TEXT,"usedAt" TEXT);
CREATE INDEX IF NOT EXISTS idx_orders_rest ON orders("restaurantId","createdAt");
CREATE INDEX IF NOT EXISTS idx_items_rest ON items("restaurantId");
CREATE INDEX IF NOT EXISTS idx_users_rest ON users("restaurantId");
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items("orderId");
CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets("userId","createdAt");
CREATE TABLE IF NOT EXISTS subscription_payments(id TEXT PRIMARY KEY,"restaurantId" TEXT,plan TEXT,amount INTEGER DEFAULT 0,days INTEGER DEFAULT 0,method TEXT DEFAULT 'manual',status TEXT DEFAULT 'paid',"razorpayOrderId" TEXT,"razorpayPaymentId" TEXT,note TEXT DEFAULT '',"recordedBy" TEXT,"periodStart" TEXT,"periodEnd" TEXT,"createdAt" TEXT,"paidAt" TEXT);
CREATE INDEX IF NOT EXISTS idx_sub_pay_rest ON subscription_payments("restaurantId","createdAt");
`;
for (const stmt of DDL.split(';').map(s => s.trim()).filter(Boolean)) await q(stmt);
// migrations for older DBs (ignore "already exists")
for (const m of [`ALTER TABLE orders ADD COLUMN "updatedAt" TEXT`, `ALTER TABLE orders ADD COLUMN "razorpayOrderId" TEXT`,
  `ALTER TABLE restaurants ADD COLUMN "planStartedAt" TEXT`, `ALTER TABLE restaurants ADD COLUMN "planExpiresAt" TEXT`]) { try { await q(m); } catch {} }
await q(`UPDATE users SET role='waiter' WHERE role='staff'`);

export const id = () => crypto.randomBytes(12).toString('hex');
const now = () => new Date().toISOString();
const boolItem = (r) => r && ({ ...r, veg: !!Number(r.veg), available: !!Number(r.available) });
const num = (r, ...ks) => { if (r) ks.forEach(k => { if (r[k] != null) r[k] = Number(r[k]); }); return r; };

export const BASIC_CATEGORIES = ['Starters','Main Course','Breads & Roti','Rice & Biryani','Chinese','South Indian','Pizza & Fast Food','Thali & Combos','Desserts','Beverages'];

async function orderWithItems(oid, client = null) {
  const o = await one('SELECT * FROM orders WHERE id=?', [oid], client);
  if (!o) return null;
  num(o, 'subtotal', 'total');
  o.items = (await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], client)).map(i => num(i, 'price', 'qty'));
  return o;
}
const linesFrom = async (rid, items, client = null) => {
  const lines = [];
  for (const i of items) {
    const m = boolItem(await one('SELECT * FROM items WHERE id=?', [i.menuItemId], client));
    if (!m || m.restaurantId !== rid || !m.available) throw new Error('Some items unavailable');
    lines.push({ menuItemId: m.id, name: m.name, price: Number(m.price), qty: Math.min(99, Math.max(1, parseInt(i.qty) || 1)) });
  }
  return lines;
};

export const store = {
  usingPostgres,
  restaurantBySlug: (slug) => one('SELECT * FROM restaurants WHERE slug=?', [slug]),
  restaurantById: (rid) => one('SELECT * FROM restaurants WHERE id=?', [rid]),
  createRestaurant: async (d) => { const r = { id: id(), plan: 'free', subscriptionStatus: 'active', address: '', phone: '', planStartedAt: null, planExpiresAt: null, ...d, createdAt: now() };
    await q('INSERT INTO restaurants(id,name,slug,address,phone,plan,"subscriptionStatus","planStartedAt","planExpiresAt","createdAt") VALUES (?,?,?,?,?,?,?,?,?,?)',
      [r.id, r.name, r.slug, r.address, r.phone, r.plan, r.subscriptionStatus, r.planStartedAt, r.planExpiresAt, r.createdAt]); return r; },
  updateRestaurant: async (rid, d) => { const cur = await store.restaurantById(rid); if (!cur) return null;
    const r = { ...cur, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) };
    await q('UPDATE restaurants SET name=?,address=?,phone=?,plan=?,"subscriptionStatus"=?,"planStartedAt"=?,"planExpiresAt"=? WHERE id=?', [r.name, r.address, r.phone, r.plan, r.subscriptionStatus, r.planStartedAt ?? null, r.planExpiresAt ?? null, rid]); return r; },
  allRestaurants: async () => {
    const rows = await q(`SELECT r.*,
      (SELECT COUNT(*) FROM orders WHERE "restaurantId"=r.id) AS "orderCount",
      (SELECT COUNT(*) FROM users WHERE "restaurantId"=r.id) AS "userCount",
      (SELECT COUNT(*) FROM items WHERE "restaurantId"=r.id) AS "itemCount",
      (SELECT COUNT(*) FROM tables WHERE "restaurantId"=r.id) AS "tableCount",
      (SELECT COALESCE(SUM(total),0) FROM orders WHERE "restaurantId"=r.id AND status!='Cancelled') AS revenue,
      (SELECT MAX("createdAt") FROM orders WHERE "restaurantId"=r.id) AS "lastOrderAt"
      FROM restaurants r ORDER BY r."createdAt" DESC`);
    for (const r of rows) {
      num(r, 'orderCount', 'userCount', 'itemCount', 'tableCount', 'revenue');
      r.users = (await store.usersByRestaurant(r.id)).map(({ passwordHash, ...u }) => u);
      r.owner = r.users.find(u => u.role === 'owner') || null;
      r._count = { orders: r.orderCount, users: r.userCount, items: r.itemCount, tables: r.tableCount };
      r.subscriptionPayments = await store.subscriptionPayments(r.id);
    }
    return rows;
  },
  restaurantDetail: async (rid) => (await store.allRestaurants()).find(r => r.id === rid) || null,
  resetUserPassword: (uid, passwordHash) => q('UPDATE users SET "passwordHash"=? WHERE id=?', [passwordHash, uid]),
  userByEmail: (email) => one('SELECT * FROM users WHERE lower(email)=lower(?)', [String(email || '')]),
  userById: (uid) => one('SELECT * FROM users WHERE id=?', [uid]),
  createUser: async (d) => { const u = { id: id(), restaurantId: null, ...d, createdAt: now() };
    await q('INSERT INTO users(id,email,"passwordHash",name,role,"restaurantId","createdAt") VALUES (?,?,?,?,?,?,?)',
      [u.id, u.email, u.passwordHash, u.name, u.role, u.restaurantId, u.createdAt]); return u; },
  usersByRestaurant: (rid) => q('SELECT * FROM users WHERE "restaurantId"=? ORDER BY "createdAt"', [rid]),
  deleteStaff: (uid, rid) => q("DELETE FROM users WHERE id=? AND \"restaurantId\"=? AND role IN ('waiter','billing','kitchen','staff')", [uid, rid]),
  tables: async (rid) => (await q('SELECT * FROM tables WHERE "restaurantId"=?', [rid]))
    .map(t => ({ ...t, active: !!Number(t.active) }))
    .sort((a, b) => (parseInt(a.tableNo) || 0) - (parseInt(b.tableNo) || 0) || String(a.tableNo).localeCompare(String(b.tableNo))),
  tableByNo: async (rid, no) => { const t = await one('SELECT * FROM tables WHERE "restaurantId"=? AND "tableNo"=?', [rid, String(no)]); return t && { ...t, active: !!Number(t.active) }; },
  createTable: async (rid, tableNo, label = '') => { const t = { id: id(), restaurantId: rid, tableNo: String(tableNo), label, active: 1, createdAt: now() };
    await q('INSERT INTO tables(id,"restaurantId","tableNo",label,active,"createdAt") VALUES (?,?,?,?,?,?)', [t.id, rid, t.tableNo, label, 1, t.createdAt]);
    return { ...t, active: true }; },
  updateTable: async (tid, rid, d) => { const cur = await one('SELECT * FROM tables WHERE id=? AND "restaurantId"=?', [tid, rid]); if (!cur) return null;
    const r = { ...cur, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) };
    await q('UPDATE tables SET "tableNo"=?,label=?,active=? WHERE id=? AND "restaurantId"=?', [String(r.tableNo), r.label, r.active ? 1 : 0, tid, rid]);
    return { ...r, tableNo: String(r.tableNo), active: !!Number(r.active) }; },
  deleteTable: (tid, rid) => q('DELETE FROM tables WHERE id=? AND "restaurantId"=?', [tid, rid]),
  ensureBasicCategories: async (rid) => { const existing = new Set((await q('SELECT name FROM categories WHERE "restaurantId"=?', [rid])).map(c => c.name));
    for (const n of BASIC_CATEGORIES) if (!existing.has(n)) await store.createCategory(n, rid); },
  categories: async (rid) => { const cats = await q('SELECT * FROM categories WHERE "restaurantId"=?', [rid]);
    for (const c of cats) c.items = await store.itemsByCategory(c.id); return cats; },
  categoryById: (cid, rid) => one('SELECT * FROM categories WHERE id=? AND "restaurantId"=?', [cid, rid]),
  createCategory: async (name, rid) => { const c = { id: id(), name, restaurantId: rid };
    await q('INSERT INTO categories(id,name,"restaurantId") VALUES (?,?,?)', [c.id, name, rid]); return c; },
  deleteCategory: (cid, rid) => tx(async (c) => {
    await q('DELETE FROM items WHERE "categoryId"=? AND "restaurantId"=?', [cid, rid], c);
    await q('DELETE FROM categories WHERE id=? AND "restaurantId"=?', [cid, rid], c); }),
  items: async (rid) => (await q('SELECT i.*,c.name AS "categoryName" FROM items i LEFT JOIN categories c ON c.id=i."categoryId" WHERE i."restaurantId"=?', [rid]))
    .map(r => ({ ...boolItem(num(r, 'price')), category: { id: r.categoryId, name: r.categoryName } })),
  itemsByCategory: async (cid) => (await q('SELECT * FROM items WHERE "categoryId"=? AND available=1', [cid])).map(r => boolItem(num(r, 'price'))),
  itemById: async (iid) => boolItem(await one('SELECT * FROM items WHERE id=?', [iid])),
  createItem: async (d) => { const it = { id: id(), description: '', imageUrl: '', available: 1, ...d, veg: d.veg ? 1 : 0 };
    await q('INSERT INTO items(id,name,description,price,"imageUrl",veg,available,"categoryId","restaurantId") VALUES (?,?,?,?,?,?,?,?,?)',
      [it.id, it.name, it.description, it.price, it.imageUrl, it.veg, 1, it.categoryId, it.restaurantId]); return boolItem(it); },
  updateItem: async (iid, rid, d) => { const cur = await one('SELECT * FROM items WHERE id=? AND "restaurantId"=?', [iid, rid]); if (!cur) return null;
    const r = { ...cur, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) };
    await q('UPDATE items SET name=?,description=?,price=?,"imageUrl"=?,veg=?,available=?,"categoryId"=? WHERE id=? AND "restaurantId"=?',
      [r.name, r.description, r.price, r.imageUrl, r.veg ? 1 : 0, r.available ? 1 : 0, r.categoryId, iid, rid]); return boolItem(r); },
  deleteItem: (iid, rid) => q('DELETE FROM items WHERE id=? AND "restaurantId"=?', [iid, rid]),

  createOrder: async (d, rawItems) => tx(async (c) => {
    const lines = Array.isArray(rawItems) && rawItems[0]?.name ? rawItems : await linesFrom(d.restaurantId, rawItems, c);
    const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
    const o = { id: id(), status: 'Pending', paymentStatus: 'unpaid', paymentMethod: 'cash', customerPhone: '', ...d, subtotal, total: subtotal, createdAt: d.createdAt || now() };
    await q('INSERT INTO orders(id,"restaurantId","tableNo","customerName","customerPhone",status,subtotal,total,"paymentStatus","paymentMethod","invoiceNo","createdAt","updatedAt") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [o.id, o.restaurantId, String(o.tableNo), o.customerName, o.customerPhone, o.status, o.subtotal, o.total, o.paymentStatus, o.paymentMethod, o.invoiceNo, o.createdAt, now()], c);
    for (const l of lines) await q('INSERT INTO order_items(id,"orderId","menuItemId",name,price,qty) VALUES (?,?,?,?,?,?)', [id(), o.id, l.menuItemId, l.name, l.price, l.qty], c);
    return orderWithItems(o.id, c);
  }),
  // Add extra items to an existing (unpaid, not completed/cancelled) order.
  addOrderItems: async (oid, rid, rawItems) => tx(async (c) => {
    const o = await one('SELECT * FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid], c);
    if (!o) return null;
    if (o.paymentStatus === 'paid') throw new Error('Order already paid — start a new order for extra items');
    if (['Completed', 'Cancelled'].includes(o.status)) throw new Error(`Order is ${o.status} — extra items cannot be added`);
    const lines = await linesFrom(rid, rawItems, c);
    for (const l of lines) {
      const ex = await one('SELECT * FROM order_items WHERE "orderId"=? AND "menuItemId"=?', [oid, l.menuItemId], c);
      if (ex) await q('UPDATE order_items SET qty=qty+? WHERE id=?', [l.qty, ex.id], c);
      else await q('INSERT INTO order_items(id,"orderId","menuItemId",name,price,qty) VALUES (?,?,?,?,?,?)', [id(), oid, l.menuItemId, l.name, l.price, l.qty], c);
    }
    const items = await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], c);
    const total = items.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
    await q('UPDATE orders SET subtotal=?,total=?,"updatedAt"=? WHERE id=?', [total, total, now(), oid], c);
    return orderWithItems(oid, c);
  }),
  // Delete one item line from an order (unpaid only); empty order is removed.
  deleteOrderItem: async (oid, rid, itemLineId) => tx(async (c) => {
    const o = await one('SELECT * FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid], c);
    if (!o) return null;
    if (o.paymentStatus === 'paid') throw new Error('Order already paid — items cannot be deleted');
    await q('DELETE FROM order_items WHERE id=? AND "orderId"=?', [itemLineId, oid], c);
    const items = await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], c);
    if (!items.length) { await q('DELETE FROM orders WHERE id=?', [oid], c); return { deleted: true, id: oid }; }
    const total = items.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
    await q('UPDATE orders SET subtotal=?,total=?,"updatedAt"=? WHERE id=?', [total, total, now(), oid], c);
    return orderWithItems(oid, c);
  }),
  deleteOrder: async (oid, rid) => tx(async (c) => {
    const o = await one('SELECT * FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid], c);
    if (!o) return null;
    await q('DELETE FROM order_items WHERE "orderId"=?', [oid], c);
    await q('DELETE FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid], c);
    return { deleted: true, id: oid };
  }),
  setRazorpayOrderId: (oid, rid, rpId) => q('UPDATE orders SET "razorpayOrderId"=? WHERE id=? AND "restaurantId"=?', [rpId, oid, rid]),
  orderById: (oid) => orderWithItems(oid),
  orderForRestaurant: async (oid, rid) => (await one('SELECT id FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid])) ? orderWithItems(oid) : null,
  orders: async (rid) => { const rows = await q('SELECT id FROM orders WHERE "restaurantId"=? ORDER BY "createdAt" DESC LIMIT 200', [rid]);
    return Promise.all(rows.map(r => orderWithItems(r.id))); },
  updateOrder: async (oid, d) => { const cur = await one('SELECT * FROM orders WHERE id=?', [oid]); if (!cur) return null;
    const r = { ...cur, ...d };
    await q('UPDATE orders SET status=?,"paymentStatus"=?,"paymentMethod"=?,"updatedAt"=? WHERE id=?', [r.status, r.paymentStatus, r.paymentMethod, now(), oid]);
    return orderWithItems(oid); },
  subscriptionPayments: async (rid) => (await q('SELECT * FROM subscription_payments WHERE "restaurantId"=? ORDER BY "createdAt" DESC LIMIT 50', [rid]))
    .map(r => num(r, 'amount', 'days')),
  // Assign/extend a plan + record the payment in ONE transaction. Paid days
  // stack on top of any remaining validity; Free has no expiry. Existing
  // hotels/accounts/passwords are never touched (additive columns/table only).
  applySubscription: async (rid, { plan, days = 0, amount = 0, method = 'manual', status = 'paid', razorpayOrderId = null, razorpayPaymentId = null, note = '', recordedBy = null }) => tx(async (c) => {
    const r = await one('SELECT * FROM restaurants WHERE id=?', [rid], c);
    if (!r) return null;
    const nowMs = Date.now();
    const curExp = r.planExpiresAt ? new Date(r.planExpiresAt).getTime() : 0;
    const base = plan !== 'free' && curExp > nowMs ? curExp : nowMs;
    const periodStart = new Date(base).toISOString();
    const periodEnd = plan === 'free' ? null : new Date(base + days * 864e5).toISOString();
    const startedAt = plan === 'free' ? null : (curExp > nowMs && r.planStartedAt ? r.planStartedAt : periodStart);
    await q('UPDATE restaurants SET plan=?,"planStartedAt"=?,"planExpiresAt"=? WHERE id=?', [plan, startedAt, periodEnd, rid], c);
    const pay = { id: id(), restaurantId: rid, plan, amount, days, method, status, razorpayOrderId, razorpayPaymentId, note, recordedBy, periodStart, periodEnd, createdAt: now(), paidAt: status === 'paid' ? now() : null };
    await q('INSERT INTO subscription_payments(id,"restaurantId",plan,amount,days,method,status,"razorpayOrderId","razorpayPaymentId",note,"recordedBy","periodStart","periodEnd","createdAt","paidAt") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [pay.id, rid, plan, amount, days, method, status, razorpayOrderId, razorpayPaymentId, note, recordedBy, periodStart, periodEnd, pay.createdAt, pay.paidAt], c);
    return { restaurant: await one('SELECT * FROM restaurants WHERE id=?', [rid], c), payment: pay };
  }),
  createPendingSubscription: async (rid, { plan, days, amount, razorpayOrderId }) => {
    const pay = { id: id(), restaurantId: rid, plan, amount, days, method: 'razorpay', status: 'pending', razorpayOrderId, createdAt: now() };
    await q('INSERT INTO subscription_payments(id,"restaurantId",plan,amount,days,method,status,"razorpayOrderId","createdAt") VALUES (?,?,?,?,?,?,?,?,?)',
      [pay.id, rid, plan, amount, days, 'razorpay', 'pending', razorpayOrderId, pay.createdAt]);
    return pay;
  },
  subscriptionPaymentByRazorpayOrder: (rpId) => one('SELECT * FROM subscription_payments WHERE "razorpayOrderId"=?', [rpId]),
  // Verify-then-extend: only a pending payment bound to this hotel can extend it.
  completeSubscriptionPayment: async (payId, rid, razorpayPaymentId) => tx(async (c) => {
    const pay = await one('SELECT * FROM subscription_payments WHERE id=? AND "restaurantId"=?', [payId, rid], c);
    if (!pay) return null;
    if (pay.status === 'paid') return { alreadyPaid: true, payment: num(pay, 'amount', 'days'), restaurant: await one('SELECT * FROM restaurants WHERE id=?', [rid], c) };
    const r = await one('SELECT * FROM restaurants WHERE id=?', [rid], c);
    const nowMs = Date.now();
    const curExp = r.planExpiresAt ? new Date(r.planExpiresAt).getTime() : 0;
    const base = curExp > nowMs ? curExp : nowMs;
    const periodStart = new Date(base).toISOString();
    const periodEnd = new Date(base + Number(pay.days) * 864e5).toISOString();
    const startedAt = curExp > nowMs && r.planStartedAt ? r.planStartedAt : periodStart;
    await q('UPDATE restaurants SET plan=?,"planStartedAt"=?,"planExpiresAt"=? WHERE id=?', [pay.plan, startedAt, periodEnd, rid], c);
    await q('UPDATE subscription_payments SET status=?,method=?,"razorpayPaymentId"=?,"periodStart"=?,"periodEnd"=?,"paidAt"=? WHERE id=?',
      ['paid', 'razorpay', razorpayPaymentId, periodStart, periodEnd, now(), payId], c);
    return { payment: { ...num(pay, 'amount', 'days'), status: 'paid', razorpayPaymentId, periodStart, periodEnd }, restaurant: await one('SELECT * FROM restaurants WHERE id=?', [rid], c) };
  }),
  stats: async () => ({
    restaurants: Number((await one('SELECT COUNT(*) c FROM restaurants')).c),
    users: Number((await one('SELECT COUNT(*) c FROM users')).c),
    orders: Number((await one('SELECT COUNT(*) c FROM orders')).c),
    revenue: Number((await one('SELECT COALESCE(SUM(total),0) s FROM orders')).s),
    database: usingPostgres ? 'postgresql' : 'sqlite',
  }),
  // Forgot-password OTP: only a hash is stored, never the plain code.
  createPasswordReset: async (userId, otpHash, expiresAt) => tx(async (c) => {
    await q('UPDATE password_resets SET "usedAt"=? WHERE "userId"=? AND "usedAt" IS NULL', [now(), userId], c);
    const r = { id: id(), userId, otpHash, expiresAt, attempts: 0, createdAt: now() };
    await q('INSERT INTO password_resets(id,"userId","otpHash","expiresAt",attempts,"createdAt") VALUES (?,?,?,?,0,?)',
      [r.id, userId, otpHash, expiresAt, r.createdAt], c);
    return r;
  }),
  latestPasswordReset: (userId) => one('SELECT * FROM password_resets WHERE "userId"=? AND "usedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1', [userId]),
  passwordResetCountSince: async (userId, sinceIso) => Number((await one(
    'SELECT COUNT(*) c FROM password_resets WHERE "userId"=? AND "createdAt">=?', [userId, sinceIso])).c),
  bumpPasswordResetAttempts: (rid) => q('UPDATE password_resets SET attempts=attempts+1 WHERE id=?', [rid]),
  consumePasswordReset: async (rid, userId, passwordHash) => tx(async (c) => {
    await q('UPDATE users SET "passwordHash"=? WHERE id=?', [passwordHash, userId], c);
    await q('UPDATE password_resets SET "usedAt"=? WHERE "userId"=? AND "usedAt" IS NULL', [now(), userId], c);
  }),
  queueEmail: async (toEmail, subject, body) => { const e = { id: id(), toEmail, subject, body, status: 'queued', createdAt: now() };
    await q('INSERT INTO email_outbox(id,"toEmail",subject,body,status,"createdAt") VALUES (?,?,?,?,?,?)', [e.id, toEmail, subject, body, 'queued', e.createdAt]); return e; },
  markEmail: (eid, status, error = '') => q('UPDATE email_outbox SET status=?,error=?,"sentAt"=? WHERE id=?', [status, error, status === 'sent' ? now() : null, eid]),
  emailOutbox: () => q('SELECT * FROM email_outbox ORDER BY "createdAt" DESC LIMIT 50'),
  // Full JSON backup/export (superadmin all, owner own hotel only).
  exportData: async (rid = null) => {
    const where = rid ? ' WHERE "restaurantId"=?' : ''; const p = rid ? [rid] : [];
    const data = { exportedAt: now(), app: 'SmartRestro', database: usingPostgres ? 'postgresql' : 'sqlite' };
    data.restaurants = rid ? await q('SELECT * FROM restaurants WHERE id=?', [rid]) : await q('SELECT * FROM restaurants');
    data.users = (await q(`SELECT id,email,name,role,"restaurantId","createdAt" FROM users${where}`, p)); // no password hashes
    data.categories = await q(`SELECT * FROM categories${where}`, p);
    data.items = await q(`SELECT * FROM items${where}`, p);
    data.tables = await q(`SELECT * FROM tables${where}`, p);
    data.orders = await q(`SELECT * FROM orders${where} ORDER BY "createdAt"`, p);
    data.subscriptionPayments = await q(`SELECT * FROM subscription_payments${where} ORDER BY "createdAt"`, p);
    data.orderItems = rid
      ? await q('SELECT oi.* FROM order_items oi JOIN orders o ON o.id=oi."orderId" WHERE o."restaurantId"=?', [rid])
      : await q('SELECT * FROM order_items');
    return data;
  },
};

// Remove every demo account/hotel from older installs, then seed ONLY the
// superadmin (Akash). Real hotels are created by superadmin onboarding.
export async function seedSuperAdmin() {
  await tx(async (c) => {
    const demo = await one("SELECT id FROM restaurants WHERE slug='demo-restro'", [], c);
    if (demo) {
      await q('DELETE FROM order_items WHERE "orderId" IN (SELECT id FROM orders WHERE "restaurantId"=?)', [demo.id], c);
      for (const t of ['orders', 'items', 'categories', 'tables', 'users']) await q(`DELETE FROM ${t} WHERE "restaurantId"=?`, [demo.id], c);
      await q('DELETE FROM restaurants WHERE id=?', [demo.id], c);
    }
    await q("DELETE FROM users WHERE lower(email) IN ('super@smartrestro.in','owner@demo.in','waiter@demo.in','billing@demo.in','kitchen@demo.in','staff@demo.in')", [], c);
  });
  const email = (process.env.SUPERADMIN_EMAIL || 'akashpandhare8530@gmail.com').toLowerCase();
  const password = process.env.SUPERADMIN_PASSWORD; // env only — never hardcode/commit a password
  const existing = await store.userByEmail(email);
  if (!existing && !password) throw new Error('SUPERADMIN_PASSWORD env is required to create the superadmin account (existing accounts/passwords are never changed)');
  if (!existing) {
    await store.createUser({ name: process.env.SUPERADMIN_NAME || 'Akash Pandhare', email, passwordHash: await bcrypt.hash(password, 10), role: 'superadmin' });
  } else if (existing.role !== 'superadmin') {
    await q("UPDATE users SET role='superadmin' WHERE id=?", [existing.id]);
  }
  return email;
}
export const seedDemo = seedSuperAdmin; // backwards-compat alias (no demo data anymore)
