# SmartRestro 🍽️
Multi-tenant SaaS restaurant management for small/medium restaurants, cafes & hotels in India.
QR digital menu, customer ordering, live kitchen display, simple billing (no extra charges), cash/online payment, analytics, staff & super-admin.

## Stack
- Frontend: React + TypeScript + Tailwind CSS (Vite), PWA manifest + service worker, IndexedDB menu cache
- Backend: Node.js + Express + Socket.IO (real-time order updates)
- Database: Prisma schema for PostgreSQL (`backend/prisma/schema.postgresql.prisma`); production runs on PostgreSQL (`DATABASE_URL`, Render Postgres in `render.yaml`); local dev falls back to a durable SQLite file (WAL + synchronous=FULL) with identical models — see Database below
- Payments: Razorpay (env keys) with cash + online payment
- **Subscription plans**: **15-day free trial** ₹0 (once per hotel, tracked by additive `restaurants.trialUsedAt`; new hotels start on it by default, and the owner can start it once from the **Plan** page), Free ₹0 (no expiry, Super Admin only), Monthly ₹999/30 days, Yearly ₹7,500/365 days. Paid days stack on remaining validity (trial never stacks and cannot be repeated); after trial/paid expiry the hotel is blocked (public QR menu/orders + staff APIs) until renewed — the owner can still login and open the **Plan** page to pay. Super Admin can assign/extend any plan and record manual payments (cash/UPI/bank); every plan start/payment is recorded in `subscription_payments` and shown in owner Plan page + Super Admin hotel details + backups.
- Languages: full English / full Devanagari Hindi / full Devanagari Marathi toggle (no Roman Hindi/Marathi), ₹ INR, responsive mobile/tablet/desktop

## Roles
- **Super Admin (SaaS owner)** — all registered hotels with owner/contact/stats, activate/deactivate, plan change, reset owner password
- **Restaurant Owner** — everything: menu, categories, staff add/remove, orders, kitchen status, billing, analytics, table QRs
- **Waiter** — take orders + check order status only
- **Billing Counter** — billing + orders view / payment only
- **Kitchen** — kitchen display + status updates
- **Customer** — scan QR → menu → order → live status (no login)

## Run locally
```bash
cd backend && cp .env.example .env && npm install && npm run seed
cd ../frontend && npm install
cd .. && npm install && npm run dev
```
Frontend http://localhost:5173 · API http://localhost:4000/api/health

## Super Admin (only seeded account — no demo data)
| Role | Email | Password |
|---|---|---|
| Super Admin (Akash) | akashpandhare8530@gmail.com | set only via `SUPERADMIN_PASSWORD` env — never commit it |

There is **no demo hotel and no public self-registration**. Super Admin joins each new
hotel from **Super Admin → Add New Hotel** (hotel name, owner name/email/password, phone,
address, plan). The owner then receives an email with the SmartRestro project link and
login credentials (Brevo SMTP via `SMTP_*` env; **Forgot password** on the login screen emails a 6-digit OTP to any user — superadmin, owner, waiter, billing, kitchen — hashed at rest, 10-minute expiry, 5 verify attempts, 3 requests/hour; if SMTP is not configured the email is
safely queued in the `email_outbox` table and visible at `GET /api/admin/email-outbox`).
Any old demo hotel/accounts from earlier installs are automatically purged on startup.

## Table QR & categories
Owner → **Table QR**: add multiple tables, change table number, activate/deactivate, delete, download QR (each QR opens menu with its table number). New restaurants auto-get basic categories: Starters, Main Course, Breads & Roti, Rice & Biryani, Chinese, South Indian, Pizza & Fast Food, Thali & Combos, Desserts, Beverages — owner adds menu items into them. Simple billing only, no extra tax charges. Extra items are added from a one-below-another list on the order. Owner/Billing can send the bill to the customer's WhatsApp: the green **WhatsApp Bill** button is a real `wa.me` link (never `prompt()` + `window.open()`, which iOS popup-blocks) with the itemised bill pre-filled — WhatsApp opens and staff press **Send** there to deliver it (WhatsApp does not allow silent auto-sending from a website). If the order has no customer number, an inline number box appears and the number is saved on the order (`PATCH /api/orders/:id/customer-phone`) for one-tap sending next time; a Copy Bill fallback is included. The service worker never intercepts cross-origin navigations, so the `wa.me` universal link opens the WhatsApp app on iPhone/Android.

## Tests & build
```bash
npm test        # backend API tests: auth/roles, order+bill+pay, tenant isolation, analytics
npm run build   # frontend production build + backend syntax check
```

## Deploy (Render free)
`render.yaml` included: one free web service, backend serves built frontend.
Free tier notes: the web service sleeps when idle (first request ~50s). Render **free PostgreSQL expires after 30 days** — upgrade the database plan or export backups before then so hotel financial data is never lost. The **weekly backup email** (Monday 03:00 IST, owner = own hotel only, superadmin = everything) plus in-app **Download Backup** protect the data; still upgrade/migrate the database before the free expiry.

## Database — strong persistence, no data loss
- **Production: PostgreSQL** when `DATABASE_URL` is set (`render.yaml` provisions a free
  Render Postgres and injects `connectionString`). Data survives restarts/redeploys.
- **Local fallback: SQLite** file with WAL journaling + `synchronous=FULL` (fsync per commit).
- Orders, extra-item additions and deletions run in **transactions**; totals are always
  recomputed from order items inside the same transaction.
- **Concurrency / simultaneous orders:** every order submission carries a client
  `requestId` (idempotency key) with a DB **unique index per hotel** — double-taps,
  slow-network retries and simultaneous duplicate submissions return the original
  order instead of creating duplicates. Prices/totals are always calculated on the
  backend from the menu. Status changes are forward-only, row-locked
  (`FOR UPDATE` on PostgreSQL) and recorded in `order_status_history`.
  Customers/staff can **request the bill** (`bill_requested`); billing supports
  **partial/split payments** in `order_payments` (unique idempotency key +
  transaction id, overpayment rejected, already-paid orders cannot be paid or
  deleted again). Socket.IO events (`new_order`, `order_accepted`,
  `order_preparing`, `order_ready`, `bill_requested`, `partial_payment`,
  `payment_completed`, plus the original `order:new`/`order:status`) are emitted
  only **after** the DB transaction commits — the database is the source of truth,
  so a reconnecting client re-reads the latest state. All migrations are additive
  (new columns/tables/indexes only); existing hotels, accounts and passwords are
  never touched. For many server instances later, add Redis adapter for Socket.IO
  + a transactional outbox (not needed for a single instance).
- **Tenant isolation:** every hotel row carries `restaurantId`; every query is scoped by it,
  so one hotel can never see or modify another hotel's orders/menu/staff.
- **Backup/export:** `GET /api/backup` (owner, own hotel) and `GET /api/admin/backup`
  (superadmin, all hotels) download full JSON (password hashes excluded).
- **Weekly backup email:** every **Monday 03:00 IST** (`BACKUP_WEEKDAY` 0=Sun..6=Sat,
  `BACKUP_TIME_IST`) each **hotel owner receives a gzipped JSON backup of only their
  own hotel** by email (Brevo SMTP, attachment `smartrestro-backup-<hotel>-<date>.json.gz`),
  and the **Super Admin receives the full all-hotels backup**
  (`BACKUP_TO_SUPERADMIN=false` to skip; `BACKUP_EMAIL_ENABLED=false` disables the
  scheduler). The check runs on startup + hourly, so a sleeping free-tier server
  catches up on its next wake; a DB unique slot in the additive `backup_runs` table
  (kind + hotel + week) makes duplicate emails impossible across restarts, and
  failed sends retry after 6 hours (max 10 attempts). If SMTP is not configured the
  run is recorded as failed/queued and visible in the admin outbox — no data is
  attached or stored in the outbox. Attachments over 15 MB are not emailed; the
  email then tells the owner to use Download Backup. Manual send: sidebar
  **📧 Email Backup Now** (owner = own hotel to own email, superadmin = full),
  `POST /api/backup/email-now`, `POST /api/admin/backup/email-now` (all owners +
  superadmin now), status/history `GET /api/admin/backup/runs`.
- Prisma schemas: `backend/prisma/schema.prisma` (SQLite) and
  `backend/prisma/schema.postgresql.prisma` (PostgreSQL) mirror the runtime models.

## Razorpay
Set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in backend `.env` / host env.
With keys: real Razorpay order + checkout + signature verification.

Two separate Razorpay setups:
- `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` — customer bill payments (per deployment).
- `PLATFORM_RAZORPAY_KEY_ID` / `PLATFORM_RAZORPAY_KEY_SECRET` — **Akash's own Razorpay account**: hotels pay SmartRestro subscription fees (₹999/month, ₹7,500/year) from the owner Plan page. Checkout creates a pending `subscription_payments` row bound to that hotel; signature verification extends `planExpiresAt` by the plan's days. Without these keys the Plan page shows online payment as not set up and Super Admin records manual payments instead. Never commit real keys.
Without keys: online payment is marked paid in demo mode, cash always works.

## API (main)
`POST /api/auth/login`, `POST /api/admin/restaurants` (superadmin joins hotel + welcome email), `GET /api/public/menu/:slug`, `POST /api/public/orders`,
`GET/POST/PUT/DELETE /api/items`, `/api/categories`, `/api/staff`,
`GET /api/orders`, `POST /api/orders/:id/items` (extra items later), `DELETE /api/orders/:id/items/:itemId`, `DELETE /api/orders/:id`, `PATCH /api/orders/:id/status`, `GET /api/backup`, `GET /api/orders/:id/bill`,
`POST /api/orders/:id/pay` (full/partial, double-pay safe), `POST /api/orders/:id/payments` (split payment, amount in paise), `POST /api/orders/:id/request-bill`, `POST /api/public/orders/:id/request-bill`, `POST /api/orders` (waiter/owner take order, `requestId` idempotency), `GET /api/analytics`,
`GET/POST/PUT/DELETE /api/tables` (table QRs), `GET /api/restaurant/qr?table=N`,
`GET/PATCH /api/admin/restaurants`, `GET /api/admin/restaurants/:id`,
`POST /api/admin/restaurants/:id/reset-owner-password`, `GET /api/admin/stats`,
`GET /api/subscription` (owner plan/expiry/payments), `POST /api/subscription/checkout` + `POST /api/subscription/razorpay-verify` (owner renews via platform Razorpay), `POST/GET /api/admin/restaurants/:id/subscription` (superadmin assign/extend + manual payment record)
Auth: JWT Bearer. Tenant isolation: non-superadmin users only access their own restaurant.

## Security notes
- Secrets (`SUPERADMIN_PASSWORD`, `JWT_SECRET`, SMTP/Razorpay keys) come from host env only — never commit them. Production refuses to start without `JWT_SECRET`; the superadmin is created only when `SUPERADMIN_PASSWORD` env is set, and existing accounts/passwords/hotels are never changed by deploys (additive DB migrations only).
- Socket.IO staff rooms require a valid login token for that restaurant; customers only get a minimal status for their own order id.
- Login brute-force limit, OTP hashing/expiry/attempt limits, tenant isolation on every query, Razorpay signature bound to the exact order + restaurant, welcome/OTP emails never store plain passwords/codes in the outbox.
