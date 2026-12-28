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
CREATE TABLE IF NOT EXISTS order_status_history(id TEXT PRIMARY KEY,"restaurantId" TEXT,"orderId" TEXT,"fromStatus" TEXT,"toStatus" TEXT,event TEXT DEFAULT 'status',"changedBy" TEXT,"createdAt" TEXT);
CREATE TABLE IF NOT EXISTS bills(id TEXT PRIMARY KEY,"restaurantId" TEXT,"orderId" TEXT UNIQUE,"invoiceNo" TEXT,total INTEGER DEFAULT 0,"amountPaid" INTEGER DEFAULT 0,status TEXT DEFAULT 'unpaid',"requestedAt" TEXT,"createdAt" TEXT,"updatedAt" TEXT);
CREATE TABLE IF NOT EXISTS order_payments(id TEXT PRIMARY KEY,"restaurantId" TEXT,"orderId" TEXT,"billId" TEXT,amount INTEGER,method TEXT DEFAULT 'cash',status TEXT DEFAULT 'paid',"transactionId" TEXT,"idempotencyKey" TEXT,"recordedBy" TEXT,"createdAt" TEXT);
CREATE TABLE IF NOT EXISTS backup_runs(id TEXT PRIMARY KEY,kind TEXT,"restaurantId" TEXT DEFAULT '',"toEmail" TEXT,"slotKey" TEXT,status TEXT DEFAULT 'queued',bytes INTEGER DEFAULT 0,counts TEXT DEFAULT '{}',error TEXT DEFAULT '',attempts INTEGER DEFAULT 0,"createdAt" TEXT,"updatedAt" TEXT,"sentAt" TEXT);
`;
for (const stmt of DDL.split(';').map(s => s.trim()).filter(Boolean)) await q(stmt);
// migrations for older DBs (ignore "already exists")
for (const m of [`ALTER TABLE orders ADD COLUMN "updatedAt" TEXT`, `ALTER TABLE orders ADD COLUMN "razorpayOrderId" TEXT`,
  `ALTER TABLE restaurants ADD COLUMN "planStartedAt" TEXT`, `ALTER TABLE restaurants ADD COLUMN "planExpiresAt" TEXT`,
  // 15-day free trial (additive only — existing hotels/accounts/passwords untouched)
  `ALTER TABLE restaurants ADD COLUMN "trialUsedAt" TEXT`,
  // concurrency (additive only — existing hotels/accounts/passwords untouched)
  `ALTER TABLE orders ADD COLUMN "idempotencyKey" TEXT`,
  `ALTER TABLE orders ADD COLUMN "billStatus" TEXT DEFAULT 'not_requested'`,
  `ALTER TABLE orders ADD COLUMN "billRequestedAt" TEXT`,
  `ALTER TABLE orders ADD COLUMN "amountPaid" INTEGER DEFAULT 0`,
  `ALTER TABLE orders ADD COLUMN "razorpayAmount" INTEGER`]) { try { await q(m); } catch {} }
// Unique idempotency: one order per (hotel, requestId) and one payment per
// (hotel, idempotencyKey) / transaction id — enforced by the DB itself, so
// simultaneous duplicate submissions cannot create duplicate rows.
for (const ix of [
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_idempotency ON orders("restaurantId","idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_idempotency ON order_payments("restaurantId","idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_txn ON order_payments("transactionId") WHERE "transactionId" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_orders_rest_status ON orders("restaurantId",status,"createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_orders_rest_table ON orders("restaurantId","tableNo","createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_categories_rest ON categories("restaurantId")`,
  `CREATE INDEX IF NOT EXISTS idx_order_items_menu ON order_items("menuItemId")`,
  `CREATE INDEX IF NOT EXISTS idx_history_order ON order_status_history("orderId","createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_history_rest ON order_status_history("restaurantId","createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_bills_rest_status ON bills("restaurantId",status,"createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_payments_order ON order_payments("orderId","createdAt")`,
  `CREATE INDEX IF NOT EXISTS idx_payments_rest ON order_payments("restaurantId","createdAt")`,
  // Weekly backup: one run per (kind, hotel, week-slot) — DB-enforced, so
  // restarts / multiple instances can never email the same backup twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_backup_runs_slot ON backup_runs(kind,"restaurantId","slotKey")`,
  `CREATE INDEX IF NOT EXISTS idx_backup_runs_created ON backup_runs("createdAt")`,
]) { try { await q(ix); } catch (e) { console.error('index', e.message); } }
await q(`UPDATE users SET role='waiter' WHERE role='staff'`);

export const id = () => crypto.randomBytes(12).toString('hex');
const now = () => new Date().toISOString();
const boolItem = (r) => r && ({ ...r, veg: !!Number(r.veg), available: !!Number(r.available) });
const num = (r, ...ks) => { if (r) ks.forEach(k => { if (r[k] != null) r[k] = Number(r[k]); }); return r; };

export const BASIC_CATEGORIES = ['Starters','Main Course','Breads & Roti','Rice & Biryani','Chinese','South Indian','Pizza & Fast Food','Thali & Combos','Desserts','Beverages'];

const LOCK = usingPostgres ? ' FOR UPDATE' : ''; // row lock inside PG tx (SQLite tx is BEGIN IMMEDIATE)
async function orderWithItems(oid, client = null) {
  const o = await one('SELECT * FROM orders WHERE id=?', [oid], client);
  if (!o) return null;
  num(o, 'subtotal', 'total', 'amountPaid', 'razorpayAmount');
  o.amountPaid = o.amountPaid || 0;
  o.balanceDue = Math.max(0, o.total - o.amountPaid);
  o.billStatus = o.billStatus || 'not_requested';
  o.items = (await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], client)).map(i => num(i, 'price', 'qty'));
  o.payments = (await q('SELECT * FROM order_payments WHERE "orderId"=? ORDER BY "createdAt"', [oid], client)).map(i => num(i, 'amount'));
  o.statusHistory = await q('SELECT * FROM order_status_history WHERE "orderId"=? ORDER BY "createdAt"', [oid], client);
  const bill = await one('SELECT * FROM bills WHERE "orderId"=?', [oid], client);
  o.bill = bill ? num(bill, 'total', 'amountPaid') : null;
  return o;
}
async function recordHistory(c, o, fromStatus, toStatus, changedBy = null, event = 'status') {
  await q('INSERT INTO order_status_history(id,"restaurantId","orderId","fromStatus","toStatus",event,"changedBy","createdAt") VALUES (?,?,?,?,?,?,?,?)',
    [id(), o.restaurantId, o.id, fromStatus, toStatus, event, changedBy, now()], c);
}
// Keep the bills row in sync with the order inside the caller's transaction.
async function syncBill(c, o) {
  const paid = Number(o.amountPaid || 0), total = Number(o.total);
  const status = paid >= total && total > 0 ? 'paid' : paid > 0 ? 'partially_paid'
    : (o.billStatus === 'requested' ? 'requested' : 'unpaid');
  const existing = await one('SELECT * FROM bills WHERE "orderId"=?', [o.id], c);
  if (!existing && o.billStatus !== 'requested' && paid === 0) return null;
  if (existing) {
    await q('UPDATE bills SET total=?,"amountPaid"=?,status=?,"requestedAt"=COALESCE("requestedAt",?),"updatedAt"=? WHERE id=?',
      [total, paid, status, o.billRequestedAt || null, now(), existing.id], c);
    return { ...existing, total, amountPaid: paid, status };
  }
  const bill = { id: id(), restaurantId: o.restaurantId, orderId: o.id, invoiceNo: o.invoiceNo, total, amountPaid: paid, status, requestedAt: o.billRequestedAt || null, createdAt: now(), updatedAt: now() };
  await q('INSERT INTO bills(id,"restaurantId","orderId","invoiceNo",total,"amountPaid",status,"requestedAt","createdAt","updatedAt") VALUES (?,?,?,?,?,?,?,?,?,?)',
    [bill.id, bill.restaurantId, bill.orderId, bill.invoiceNo, total, paid, status, bill.requestedAt, bill.createdAt, bill.updatedAt], c);
  return bill;
}
const paymentStatusFor = (total, paid) => paid >= total && total > 0 ? 'paid' : paid > 0 ? 'partially_paid' : 'unpaid';
const linesFrom = async (rid, items, client = null) => {
  // Prices/names always come from the DB menu (never client-submitted), and
  // duplicate cart lines for the same dish merge into one line.
  const byId = new Map();
  for (const i of items) {
    const m = boolItem(await one('SELECT * FROM items WHERE id=?', [i.menuItemId], client));
    if (!m || m.restaurantId !== rid || !m.available) throw new Error('Some items unavailable');
    const qty = Math.min(99, Math.max(1, parseInt(i.qty) || 1));
    const cur = byId.get(m.id);
    if (cur) cur.qty = Math.min(99, cur.qty + qty);
    else byId.set(m.id, { menuItemId: m.id, name: m.name, price: Number(m.price), qty });
  }
  return [...byId.values()];
};

export const store = {
  usingPostgres,
  restaurantBySlug: (slug) => one('SELECT * FROM restaurants WHERE slug=?', [slug]),
  restaurantById: (rid) => one('SELECT * FROM restaurants WHERE id=?', [rid]),
  createRestaurant: async (d) => { const r = { id: id(), plan: 'free', subscriptionStatus: 'active', address: '', phone: '', planStartedAt: null, planExpiresAt: null, trialUsedAt: null, ...d, createdAt: now() };
    await q('INSERT INTO restaurants(id,name,slug,address,phone,plan,"subscriptionStatus","planStartedAt","planExpiresAt","trialUsedAt","createdAt") VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [r.id, r.name, r.slug, r.address, r.phone, r.plan, r.subscriptionStatus, r.planStartedAt, r.planExpiresAt, r.trialUsedAt ?? null, r.createdAt]); return r; },
  updateRestaurant: async (rid, d) => { const cur = await store.restaurantById(rid); if (!cur) return null;
    const r = { ...cur, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) };
    await q('UPDATE restaurants SET name=?,address=?,phone=?,plan=?,"subscriptionStatus"=?,"planStartedAt"=?,"planExpiresAt"=?,"trialUsedAt"=? WHERE id=?', [r.name, r.address, r.phone, r.plan, r.subscriptionStatus, r.planStartedAt ?? null, r.planExpiresAt ?? null, r.trialUsedAt ?? null, rid]); return r; },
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

  // Idempotent order creation: same (hotel, requestId/idempotencyKey) always
  // returns the original order — double-taps / slow-network retries and
  // simultaneous duplicate submissions create exactly one order. The unique
  // index is the final guard under true concurrency (PostgreSQL).
  createOrder: async (d, rawItems) => {
    const key = d.idempotencyKey || d.requestId || null;
    const findExisting = async () => key
      ? orderWithItems((await one('SELECT id FROM orders WHERE "restaurantId"=? AND "idempotencyKey"=?', [d.restaurantId, key]))?.id) : null;
    try {
      return await tx(async (c) => {
        if (key) {
          const ex = await one('SELECT id FROM orders WHERE "restaurantId"=? AND "idempotencyKey"=?', [d.restaurantId, key], c);
          if (ex) return { ...(await orderWithItems(ex.id, c)), duplicate: true };
        }
        const lines = Array.isArray(rawItems) && rawItems[0]?.name ? rawItems : await linesFrom(d.restaurantId, rawItems, c);
        const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0); // backend total only
        const o = { id: id(), status: 'Pending', paymentStatus: 'unpaid', paymentMethod: 'cash', customerPhone: '', ...d, subtotal, total: subtotal, createdAt: d.createdAt || now() };
        await q('INSERT INTO orders(id,"restaurantId","tableNo","customerName","customerPhone",status,subtotal,total,"paymentStatus","paymentMethod","invoiceNo","createdAt","updatedAt","idempotencyKey","billStatus","amountPaid") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)',
          [o.id, o.restaurantId, String(o.tableNo), o.customerName, o.customerPhone, o.status, o.subtotal, o.total, o.paymentStatus, o.paymentMethod, o.invoiceNo, o.createdAt, now(), key, 'not_requested'], c);
        for (const l of lines) await q('INSERT INTO order_items(id,"orderId","menuItemId",name,price,qty) VALUES (?,?,?,?,?,?)', [id(), o.id, l.menuItemId, l.name, l.price, l.qty], c);
        await recordHistory(c, o, null, 'Pending', d.createdBy || null, 'created');
        return orderWithItems(o.id, c);
      });
    } catch (e) {
      // Lost a concurrent insert race on the unique idempotency index:
      // the winner's order is the answer, not an error.
      if (key && /unique|duplicate/i.test(e.message || '')) {
        const ex = await findExisting();
        if (ex) return { ...ex, duplicate: true };
      }
      throw e;
    }
  },
  // Add extra items to an existing (not fully paid/completed/cancelled) order.
  addOrderItems: async (oid, rid, rawItems, changedBy = null) => tx(async (c) => {
    const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
    if (!o) return null;
    if (o.paymentStatus === 'paid') throw new Error('Order already paid — start a new order for extra items');
    if (['Completed', 'Cancelled'].includes(o.status)) throw new Error(`Order is ${o.status} — extra items cannot be added`);
    const lines = await linesFrom(rid, rawItems, c);
    for (const l of lines) {
      const ex = await one('SELECT * FROM order_items WHERE "orderId"=? AND "menuItemId"=?', [oid, l.menuItemId], c);
      if (ex) await q('UPDATE order_items SET qty=CASE WHEN qty+?>99 THEN 99 ELSE qty+? END WHERE id=?', [l.qty, l.qty, ex.id], c);
      else await q('INSERT INTO order_items(id,"orderId","menuItemId",name,price,qty) VALUES (?,?,?,?,?,?)', [id(), oid, l.menuItemId, l.name, l.price, l.qty], c);
    }
    const items = await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], c);
    const total = items.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
    const paid = Number(o.amountPaid || 0);
    await q('UPDATE orders SET subtotal=?,total=?,"paymentStatus"=?,"updatedAt"=? WHERE id=?', [total, total, paymentStatusFor(total, paid), now(), oid], c);
    await syncBill(c, { ...o, total, amountPaid: paid });
    await recordHistory(c, o, o.status, o.status, changedBy, 'items_added');
    return orderWithItems(oid, c);
  }),
  // Delete one item line from an order; empty unpaid order is removed.
  // Never lets the total drop below what was already paid.
  deleteOrderItem: async (oid, rid, itemLineId, changedBy = null) => tx(async (c) => {
    const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
    if (!o) return null;
    if (o.paymentStatus === 'paid') throw new Error('Order already paid — items cannot be deleted');
    const line = await one('SELECT * FROM order_items WHERE id=? AND "orderId"=?', [itemLineId, oid], c);
    if (!line) return orderWithItems(oid, c);
    const items = await q('SELECT * FROM order_items WHERE "orderId"=?', [oid], c);
    const total = items.filter(i => i.id !== itemLineId).reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
    const paid = Number(o.amountPaid || 0);
    if (total < paid) throw new Error('Cannot remove — customer has already paid more than the new total');
    await q('DELETE FROM order_items WHERE id=? AND "orderId"=?', [itemLineId, oid], c);
    if (!items.filter(i => i.id !== itemLineId).length) {
      await q('DELETE FROM bills WHERE "orderId"=?', [oid], c);
      await q('DELETE FROM order_status_history WHERE "orderId"=?', [oid], c);
      await q('DELETE FROM orders WHERE id=?', [oid], c);
      return { deleted: true, id: oid };
    }
    await q('UPDATE orders SET subtotal=?,total=?,"paymentStatus"=?,"updatedAt"=? WHERE id=?', [total, total, paymentStatusFor(total, paid), now(), oid], c);
    await syncBill(c, { ...o, total, amountPaid: paid });
    await recordHistory(c, o, o.status, o.status, changedBy, 'item_removed');
    return orderWithItems(oid, c);
  }),
  deleteOrder: async (oid, rid) => tx(async (c) => {
    const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
    if (!o) return null;
    if (Number(o.amountPaid || 0) > 0 || o.paymentStatus === 'paid')
      throw new Error('Order has payments recorded — it cannot be deleted (financial record)');
    await q('DELETE FROM order_items WHERE "orderId"=?', [oid], c);
    await q('DELETE FROM bills WHERE "orderId"=?', [oid], c);
    await q('DELETE FROM order_status_history WHERE "orderId"=?', [oid], c);
    await q('DELETE FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid], c);
    return { deleted: true, id: oid };
  }),
  // Save the customer's WhatsApp number on the order (existing column,
  // additive only) so the WhatsApp bill button works in one tap next time.
  setCustomerPhone: async (oid, rid, phone) => {
    if (!(await one('SELECT id FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid]))) return null;
    await q('UPDATE orders SET "customerPhone"=?,"updatedAt"=? WHERE id=? AND "restaurantId"=?', [phone, now(), oid, rid]);
    return orderWithItems(oid);
  },
  setRazorpayOrderId: (oid, rid, rpId, amount = null) => q('UPDATE orders SET "razorpayOrderId"=?,"razorpayAmount"=? WHERE id=? AND "restaurantId"=?', [rpId, amount, oid, rid]),
  orderById: (oid) => orderWithItems(oid),
  orderForRestaurant: async (oid, rid) => (await one('SELECT id FROM orders WHERE id=? AND "restaurantId"=?', [oid, rid])) ? orderWithItems(oid) : null,
  orders: async (rid) => { const rows = await q('SELECT id FROM orders WHERE "restaurantId"=? ORDER BY "createdAt" DESC LIMIT 200', [rid]);
    return Promise.all(rows.map(r => orderWithItems(r.id))); },
  // Status change + history in one transaction, row-locked. Forward-only
  // (Pending→Accepted→Preparing→Ready→Completed, Cancelled from open states);
  // repeating the same status is an idempotent no-op.
  updateOrderStatus: async (oid, rid, status, changedBy = null) => tx(async (c) => {
    const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
    if (!o) return null;
    if (o.status === status) return orderWithItems(oid, c);
    const FLOW = ['Pending', 'Accepted', 'Preparing', 'Ready', 'Completed'];
    const ok = status === 'Cancelled' ? o.status !== 'Completed' && o.status !== 'Cancelled'
      : FLOW.indexOf(status) > FLOW.indexOf(o.status) && o.status !== 'Cancelled';
    if (!ok) throw new Error(`Order cannot move from ${o.status} to ${status}`);
    await q('UPDATE orders SET status=?,"updatedAt"=? WHERE id=?', [status, now(), oid], c);
    await recordHistory(c, o, o.status, status, changedBy, 'status');
    return orderWithItems(oid, c);
  }),
  // Customer/staff asks for the bill. Idempotent; creates the bills row and
  // flags the order so billing sees it instantly (socket emitted by route
  // only after this transaction commits).
  requestBill: async (oid, rid, changedBy = null) => tx(async (c) => {
    const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
    if (!o) return null;
    if (o.paymentStatus === 'paid') return { ...(await orderWithItems(oid, c)), alreadyPaid: true };
    if (o.billStatus === 'requested') return { ...(await orderWithItems(oid, c)), duplicate: true };
    const requestedAt = now();
    await q('UPDATE orders SET "billStatus"=?,"billRequestedAt"=?,"updatedAt"=? WHERE id=?', ['requested', requestedAt, now(), oid], c);
    await syncBill(c, { ...o, billStatus: 'requested', billRequestedAt: requestedAt });
    await recordHistory(c, o, o.status, o.status, changedBy, 'bill_requested');
    return orderWithItems(oid, c);
  }),
  // Record a (partial/split/full) payment. Row-locked transaction + unique
  // idempotencyKey/transactionId => the same payment can never be counted
  // twice, and simultaneous payments cannot overpay the bill.
  recordPayment: async (oid, rid, { amount, method = 'cash', transactionId = null, idempotencyKey = null, recordedBy = null }) => {
    try {
      return await tx(async (c) => {
        const o = await one(`SELECT * FROM orders WHERE id=? AND "restaurantId"=?${LOCK}`, [oid, rid], c);
        if (!o) return null;
        const dup = idempotencyKey
          ? await one('SELECT * FROM order_payments WHERE "restaurantId"=? AND "idempotencyKey"=?', [rid, idempotencyKey], c)
          : transactionId ? await one('SELECT * FROM order_payments WHERE "transactionId"=?', [transactionId], c) : null;
        if (dup) {
          if (dup.orderId !== oid) throw new Error('This payment reference was already used for another order');
          return { order: await orderWithItems(oid, c), payment: num(dup, 'amount'), duplicate: true };
        }
        const total = Number(o.total), paidBefore = Number(o.amountPaid || 0);
        const balance = total - paidBefore;
        if (balance <= 0) return { order: await orderWithItems(oid, c), alreadyPaid: true };
        const amt = amount == null ? balance : Math.round(Number(amount));
        if (!(amt > 0)) throw new Error('Payment amount must be more than ₹0');
        if (amt > balance) throw new Error(`Amount is more than the balance due (₹${(balance / 100).toLocaleString('en-IN')})`);
        const paid = paidBefore + amt;
        const status = paymentStatusFor(total, paid);
        const bill = await syncBill(c, { ...o, amountPaid: paid, billStatus: o.billStatus === 'requested' ? 'requested' : o.billStatus });
        const pay = { id: id(), restaurantId: rid, orderId: oid, billId: bill?.id || null, amount: amt, method, status: 'paid', transactionId, idempotencyKey, recordedBy, createdAt: now() };
        await q('INSERT INTO order_payments(id,"restaurantId","orderId","billId",amount,method,status,"transactionId","idempotencyKey","recordedBy","createdAt") VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [pay.id, rid, oid, pay.billId, amt, method, 'paid', transactionId, idempotencyKey, recordedBy, pay.createdAt], c);
        await q('UPDATE orders SET "amountPaid"=?,"paymentStatus"=?,"paymentMethod"=?,"billStatus"=?,"updatedAt"=? WHERE id=?',
          [paid, status, method, status === 'paid' ? 'paid' : (o.billStatus || 'not_requested'), now(), oid], c);
        await syncBill(c, { ...o, amountPaid: paid, billStatus: status === 'paid' ? 'paid' : o.billStatus });
        await recordHistory(c, o, o.status, o.status, recordedBy, status === 'paid' ? 'payment_completed' : 'partial_payment');
        return { order: await orderWithItems(oid, c), payment: pay };
      });
    } catch (e) {
      if (/unique|duplicate/i.test(e.message || '') && (idempotencyKey || transactionId)) {
        const dup = idempotencyKey
          ? await one('SELECT * FROM order_payments WHERE "restaurantId"=? AND "idempotencyKey"=?', [rid, idempotencyKey])
          : await one('SELECT * FROM order_payments WHERE "transactionId"=?', [transactionId]);
        if (dup && dup.orderId === oid) return { order: await orderWithItems(oid), payment: num(dup, 'amount'), duplicate: true };
      }
      throw e;
    }
  },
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
    const r = await one(`SELECT * FROM restaurants WHERE id=?${usingPostgres ? ' FOR UPDATE' : ''}`, [rid], c);
    if (!r) return null;
    // 15-day free trial: once per hotel, ever (trialUsedAt). Checked inside
    // the transaction (row-locked on Postgres) so simultaneous starts can't
    // both win. Trial starts now and never stacks onto paid validity.
    if (plan === 'trial' && r.trialUsedAt) throw new Error('15-day free trial already used for this hotel');
    const nowMs = Date.now();
    const curExp = r.planExpiresAt ? new Date(r.planExpiresAt).getTime() : 0;
    const base = (plan === 'monthly' || plan === 'yearly') && curExp > nowMs ? curExp : nowMs;
    const periodStart = new Date(base).toISOString();
    const periodEnd = plan === 'free' ? null : new Date(base + days * 864e5).toISOString();
    const startedAt = plan === 'free' ? null : (plan !== 'trial' && curExp > nowMs && r.planStartedAt ? r.planStartedAt : periodStart);
    await q('UPDATE restaurants SET plan=?,"planStartedAt"=?,"planExpiresAt"=?,"trialUsedAt"=? WHERE id=?', [plan, startedAt, periodEnd, plan === 'trial' ? new Date(nowMs).toISOString() : (r.trialUsedAt ?? null), rid], c);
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
  // ---- Weekly backup email runs (additive table; hotels/passwords untouched)
  superadminUser: () => one("SELECT id,email,name,role FROM users WHERE role='superadmin' ORDER BY \"createdAt\" LIMIT 1"),
  // Every hotel owner (own-hotel backup recipient). A hotel with two owner
  // accounts gets the same own-hotel backup to both; staff never receive it.
  hotelOwners: () => q(`SELECT u.id AS "ownerId",u.email,u.name AS "ownerName",
      r.id AS "restaurantId",r.name AS "restaurantName",r.slug
    FROM users u JOIN restaurants r ON r.id=u."restaurantId"
    WHERE u.role='owner' ORDER BY r."createdAt",u."createdAt"`),
  // Claim a backup slot before sending. Returns claimed=false when this
  // (kind, hotel, week) was already sent/queued — duplicates impossible.
  // A failed run may be retried after retryAfterMs (max 10 attempts).
  claimBackupRun: async ({ kind, restaurantId = '', toEmail, slotKey, retryAfterMs = 6 * 3600e3 }) => tx(async (c) => {
    const existing = await one('SELECT * FROM backup_runs WHERE kind=? AND "restaurantId"=? AND "slotKey"=?' + LOCK,
      [kind, restaurantId || '', slotKey], c);
    if (!existing) {
      const run = { id: id(), kind, restaurantId: restaurantId || '', toEmail, slotKey, status: 'queued', attempts: 1, createdAt: now(), updatedAt: now() };
      await q('INSERT INTO backup_runs(id,kind,"restaurantId","toEmail","slotKey",status,attempts,"createdAt","updatedAt") VALUES (?,?,?,?,?,?,1,?,?)',
        [run.id, kind, run.restaurantId, toEmail, slotKey, 'queued', run.createdAt, run.updatedAt], c);
      return { run, claimed: true };
    }
    const staleQueued = existing.status === 'queued' &&
      Date.now() - new Date(existing.updatedAt || existing.createdAt).getTime() > 3600e3; // crashed mid-send
    const retryable = (existing.status === 'failed' &&
      Date.now() - new Date(existing.updatedAt || existing.createdAt).getTime() >= retryAfterMs) || staleQueued;
    if (retryable && Number(existing.attempts) < 10) {
      await q('UPDATE backup_runs SET status=?,attempts=attempts+1,"toEmail"=?,"updatedAt"=? WHERE id=?',
        ['queued', toEmail, now(), existing.id], c);
      return { run: { ...existing, status: 'queued', attempts: Number(existing.attempts) + 1, toEmail }, claimed: true };
    }
    return { run: existing, claimed: false };
  }),
  finishBackupRun: (runId, { status, bytes = 0, counts = {}, error = '' }) =>
    q('UPDATE backup_runs SET status=?,bytes=?,counts=?,error=?,"updatedAt"=?,"sentAt"=? WHERE id=?',
      [status, Math.round(bytes) || 0, JSON.stringify(counts), String(error || '').slice(0, 500), now(),
       status === 'sent' ? now() : null, runId]),
  backupRuns: async (limit = 50) => (await q('SELECT * FROM backup_runs ORDER BY "createdAt" DESC LIMIT ?', [limit]))
    .map((r) => { num(r, 'bytes', 'attempts'); try { r.counts = JSON.parse(r.counts || '{}'); } catch { r.counts = {}; } return r; }),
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
    data.bills = await q(`SELECT * FROM bills${where} ORDER BY "createdAt"`, p);
    data.orderPayments = await q(`SELECT * FROM order_payments${where} ORDER BY "createdAt"`, p);
    data.orderStatusHistory = await q(`SELECT * FROM order_status_history${where} ORDER BY "createdAt"`, p);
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
      for (const t of ['order_items','bills','order_payments','order_status_history'])
        await q(`DELETE FROM ${t} WHERE "orderId" IN (SELECT id FROM orders WHERE "restaurantId"=?)`, [demo.id], c);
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
