import { test, before, after } from 'node:test';
import assert from 'node:assert';
process.env.NODE_ENV='test'; process.env.SQLITE_PATH='/tmp/smartrestro-test.db';
delete process.env.DATABASE_URL; delete process.env.SMTP_USERNAME; delete process.env.SMTP_PASSWORD;
process.env.SUPERADMIN_PASSWORD='test-only-super-pass'; const SUPER_PASS=process.env.SUPERADMIN_PASSWORD;
import fs from 'fs';
for(const f of ['/tmp/smartrestro-test.db','/tmp/smartrestro-test.db-wal','/tmp/smartrestro-test.db-shm']) fs.rmSync(f,{force:true});
const { server } = await import('../src/index.js');
let base,superToken,ownerToken,waiterToken,billingToken,hotelId,itemId,item2Id,orderId;
before(async()=>{await new Promise(r=>server.listen(0,r));base=`http://127.0.0.1:${server.address().port}`;});
after(()=>server.close());
const call=async(path,opts={},token)=>{const r=await fetch(base+path,{method:opts.method||'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:opts.body?JSON.stringify(opts.body):undefined});return{status:r.status,data:await r.json().catch(()=>({}))};};

test('no demo; only superadmin Akash',async()=>{
 assert.equal((await call('/api/health')).data.ok,true);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'owner@demo.in',password:'owner123'}})).status,401);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'super@smartrestro.in',password:'super123'}})).status,401);
 assert.equal((await call('/api/public/menu/demo-restro')).status,404);
 const sup=await call('/api/auth/login',{method:'POST',body:{email:'akashpandhare8530@gmail.com',password:SUPER_PASS}});
 assert.equal(sup.data.user.role,'superadmin');superToken=sup.data.token;
 assert.equal((await call('/api/admin/restaurants',{},superToken)).data.length,0);
 assert.equal((await call('/api/auth/register',{method:'POST',body:{restaurantName:'X',name:'X',email:'x@x.in',password:'secret1'}})).status,401);
});

test('superadmin joins hotel + email queued + owner/staff',async()=>{
 const created=await call('/api/admin/restaurants',{method:'POST',body:{restaurantName:'Hotel Shree',name:'Shree Owner',email:'owner@shree.in',password:'owner123',phone:'9876543210',address:'Sangamner',plan:'monthly'}},superToken);
 assert.equal(created.status,201);hotelId=created.data.restaurant.id;
 assert.equal(created.data.email.queued,true);assert.equal(created.data.email.sent,false);
 const outbox=await call('/api/admin/email-outbox',{},superToken);
 assert.ok(outbox.data.some(e=>e.toEmail==='owner@shree.in'&&e.body.includes('http')));
 ownerToken=(await call('/api/auth/login',{method:'POST',body:{email:'owner@shree.in',password:'owner123'}})).data.token;
 const cats=await call('/api/categories',{},ownerToken);assert.ok(cats.data.length>=10);
 const tables=await call('/api/tables',{},ownerToken);assert.equal(tables.data.length,5);
 itemId=(await call('/api/items',{method:'POST',body:{name:'Paneer Tikka',price:24900,categoryId:cats.data[0].id,veg:true}},ownerToken)).data.id;
 item2Id=(await call('/api/items',{method:'POST',body:{name:'Butter Naan',price:4900,categoryId:cats.data[0].id,veg:true}},ownerToken)).data.id;
 await call('/api/staff',{method:'POST',body:{name:'W1',email:'w1@shree.in',password:'waiter123',role:'waiter'}},ownerToken);
 await call('/api/staff',{method:'POST',body:{name:'B1',email:'b1@shree.in',password:'billing123',role:'billing'}},ownerToken);
 waiterToken=(await call('/api/auth/login',{method:'POST',body:{email:'w1@shree.in',password:'waiter123'}})).data.token;
 billingToken=(await call('/api/auth/login',{method:'POST',body:{email:'b1@shree.in',password:'billing123'}})).data.token;
 assert.equal((await call('/api/analytics',{},waiterToken)).status,403);
 assert.equal((await call('/api/items',{},billingToken)).status,403);
});

test('extra items later + delete item/order',async()=>{
 const order=await call('/api/orders',{method:'POST',body:{tableNo:'2',items:[{menuItemId:itemId,qty:1}]}},waiterToken);
 assert.equal(order.status,201);orderId=order.data.id;assert.equal(order.data.total,24900);
 const extra=await call(`/api/orders/${orderId}/items`,{method:'POST',body:{items:[{menuItemId:item2Id,qty:2},{menuItemId:itemId,qty:1}]}},waiterToken);
 assert.equal(extra.data.total,24900*2+4900*2);
 assert.equal(extra.data.items.find(i=>i.menuItemId===itemId).qty,2);
 assert.equal((await call(`/api/orders/${orderId}/items`,{method:'POST',body:{items:[{menuItemId:itemId,qty:1}]}},billingToken)).status,403);
 const naan=extra.data.items.find(i=>i.menuItemId===item2Id);
 const afterDel=await call(`/api/orders/${orderId}/items/${naan.id}`,{method:'DELETE'},ownerToken);
 assert.equal(afterDel.data.total,24900*2);
 assert.equal((await call(`/api/orders/${orderId}/pay`,{method:'POST',body:{method:'cash'}},billingToken)).data.order.paymentStatus,'paid');
 assert.equal((await call(`/api/orders/${orderId}/items`,{method:'POST',body:{items:[{menuItemId:itemId,qty:1}]}},waiterToken)).status,400);
 const o2=await call('/api/orders',{method:'POST',body:{tableNo:'3',items:[{menuItemId:itemId,qty:1}]}},waiterToken);
 assert.equal((await call(`/api/orders/${o2.data.id}`,{method:'DELETE'},waiterToken)).status,403);
 assert.equal((await call(`/api/orders/${o2.data.id}`,{method:'DELETE'},ownerToken)).data.deleted,true);
 assert.ok(!(await call('/api/orders',{},ownerToken)).data.some(o=>o.id===o2.data.id));
});

test('tenant isolation + backup + admin controls',async()=>{
 const other=await call('/api/admin/restaurants',{method:'POST',body:{restaurantName:'Other Hotel',name:'Other',email:'other@hotel.in',password:'other123'}},superToken);
 const otherToken=(await call('/api/auth/login',{method:'POST',body:{email:'other@hotel.in',password:'other123'}})).data.token;
 assert.equal((await call('/api/orders',{},otherToken)).data.length,0);
 assert.equal((await call(`/api/orders/${orderId}/items`,{method:'POST',body:{items:[{menuItemId:itemId,qty:1}]}},otherToken)).status,404);
 assert.equal((await call(`/api/orders/${orderId}`,{method:'DELETE'},otherToken)).status,404);
 const backup=await call('/api/backup',{},ownerToken);
 assert.equal(backup.data.restaurants.length,1);assert.equal(backup.data.restaurants[0].id,hotelId);
 assert.ok(!JSON.stringify(backup.data).includes('passwordHash'));
 assert.equal((await call('/api/admin/backup',{},superToken)).data.restaurants.length,2);
 assert.equal((await call('/api/admin/stats',{},superToken)).data.restaurants,2);
 await call(`/api/admin/restaurants/${other.data.restaurant.id}`,{method:'PATCH',body:{subscriptionStatus:'paused'}},superToken);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'other@hotel.in',password:'other123'}})).status,403);
 await call(`/api/admin/restaurants/${other.data.restaurant.id}`,{method:'PATCH',body:{subscriptionStatus:'active'}},superToken);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'other@hotel.in',password:'other123'}})).data.user.role,'owner');
});

test('forgot password OTP for every user',async()=>{
 // generic response for unknown email (no account enumeration)
 const unknown=await call('/api/auth/forgot-password',{method:'POST',body:{email:'nobody@x.in'}});
 assert.equal(unknown.status,200);assert.equal(unknown.data.ok,true);
 // waiter requests OTP (Marathi email)
 const req=await call('/api/auth/forgot-password',{method:'POST',body:{email:'w1@shree.in',lang:'mr'}});
 assert.equal(req.status,200);assert.equal(req.data.ok,true);
 const outbox=await call('/api/admin/email-outbox',{},superToken);
 const mail=outbox.data.find(e=>e.toEmail==='w1@shree.in');
 assert.ok(mail&&mail.body.includes('कोड आहे'));
 const otp=mail.body.match(/\b(\d{6})\b/)[1];
 // wrong OTP rejected, correct verifies without consuming
 assert.equal((await call('/api/auth/verify-otp',{method:'POST',body:{email:'w1@shree.in',otp:'000000'}})).status,400);
 assert.equal((await call('/api/auth/verify-otp',{method:'POST',body:{email:'w1@shree.in',otp}})).status,200);
 // reset, old password dies, new works, OTP single-use
 assert.equal((await call('/api/auth/reset-password',{method:'POST',body:{email:'w1@shree.in',otp,newPassword:'waiter456'}})).status,200);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'w1@shree.in',password:'waiter123'}})).status,401);
 assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'w1@shree.in',password:'waiter456'}})).data.user.role,'waiter');
 assert.equal((await call('/api/auth/reset-password',{method:'POST',body:{email:'w1@shree.in',otp,newPassword:'waiter789'}})).status,400);
 // rate limit: 3 codes/hour per account (1 used above, 2 more ok, 4th blocked)
 assert.equal((await call('/api/auth/forgot-password',{method:'POST',body:{email:'w1@shree.in'}})).status,200);
 assert.equal((await call('/api/auth/forgot-password',{method:'POST',body:{email:'w1@shree.in'}})).status,200);
 assert.equal((await call('/api/auth/forgot-password',{method:'POST',body:{email:'w1@shree.in'}})).status,429);
 // superadmin can also reset via OTP
 assert.equal((await call('/api/auth/forgot-password',{method:'POST',body:{email:'akashpandhare8530@gmail.com'}})).status,200);
 const mail2=(await call('/api/admin/email-outbox',{},superToken)).data.find(e=>e.toEmail==='akashpandhare8530@gmail.com');
 const otp2=mail2.body.match(/\b(\d{6})\b/)[1];
 assert.equal((await call('/api/auth/reset-password',{method:'POST',body:{email:'akashpandhare8530@gmail.com',otp:otp2,newPassword:SUPER_PASS}})).status,200);
});

test('security: deleted staff token dies, login brute-force limit, razorpay binding', async () => {
  // create + delete a waiter; old token must stop working immediately
  await call('/api/staff',{method:'POST',body:{name:'Temp',email:'temp@shree.in',password:'temp1234',role:'waiter'}},ownerToken);
  const tempToken=(await call('/api/auth/login',{method:'POST',body:{email:'temp@shree.in',password:'temp1234'}})).data.token;
  assert.equal((await call('/api/orders',{},tempToken)).status,200);
  const staff=await call('/api/staff',{},ownerToken);
  const temp=staff.data.find(u=>u.email==='temp@shree.in');
  await call(`/api/staff/${temp.id}`,{method:'DELETE'},ownerToken);
  assert.equal((await call('/api/orders',{},tempToken)).status,401);
  // welcome email outbox must not contain owner password in plain text
  const outbox=await call('/api/admin/email-outbox',{},superToken);
  assert.ok(!outbox.data.some(e=>e.body.includes('owner123')));
  // razorpay verify without a bound razorpay order id is rejected (no replay)
  const o=await call('/api/orders',{method:'POST',body:{tableNo:'4',items:[{menuItemId:itemId,qty:1}]}},ownerToken);
  process.env.RAZORPAY_KEY_SECRET='test-secret';
  const crypto=await import('crypto');
  const sig=crypto.createHmac('sha256','test-secret').update('order_fake|pay_fake').digest('hex');
  assert.equal((await call(`/api/orders/${o.data.id}/razorpay-verify`,{method:'POST',body:{razorpay_order_id:'order_fake',razorpay_payment_id:'pay_fake',razorpay_signature:sig}},billingToken)).status,400);
  delete process.env.RAZORPAY_KEY_SECRET;
  // login brute force: 10 failures then 429 (distinct email so other tests unaffected)
  for(let i=0;i<10;i++) await call('/api/auth/login',{method:'POST',body:{email:'brute@x.in',password:'wrong-pass'}});
  assert.equal((await call('/api/auth/login',{method:'POST',body:{email:'brute@x.in',password:'wrong-pass'}})).status,429);
});

test('subscription plans: expiry blocks, manual + razorpay renew', async () => {
  const { store } = await import('../src/db.js');
  // onboarded on Monthly ₹999 -> ~30 days validity + manual payment recorded
  let sub = (await call('/api/subscription', {}, ownerToken)).data;
  assert.equal(sub.plan, 'monthly'); assert.equal(sub.expired, false);
  assert.ok(sub.daysLeft >= 29 && sub.daysLeft <= 30, `daysLeft=${sub.daysLeft}`);
  assert.equal(sub.payments[0].amount, 99900); assert.equal(sub.payments[0].method, 'manual');
  assert.equal(sub.plans.find(p => p.id === 'yearly').pricePaise, 750000);
  // no platform keys -> online checkout honestly unavailable
  delete process.env.PLATFORM_RAZORPAY_KEY_ID; delete process.env.PLATFORM_RAZORPAY_KEY_SECRET;
  assert.equal((await call('/api/subscription/checkout', { method:'POST', body:{ plan:'monthly' } }, ownerToken)).status, 503);
  // superadmin records manual Yearly ₹7,500 -> days stack (30 + 365)
  const yr = await call(`/api/admin/restaurants/${hotelId}/subscription`, { method:'POST', body:{ plan:'yearly', amount:750000, method:'upi', note:'UPI test' } }, superToken);
  assert.equal(yr.status, 201); assert.equal(yr.data.payment.amount, 750000); assert.equal(yr.data.payment.method, 'upi');
  assert.ok(yr.data.subscription.daysLeft >= 394, `daysLeft=${yr.data.subscription.daysLeft}`);
  // simulate expiry (time passing) -> hotel blocked, owner can still login/renew
  await store.updateRestaurant(hotelId, { planExpiresAt: new Date(Date.now() - 864e5).toISOString() });
  const blocked = await call('/api/orders', {}, ownerToken);
  assert.equal(blocked.status, 403); assert.equal(blocked.data.code, 'SUBSCRIPTION_EXPIRED');
  assert.equal((await call('/api/auth/login', { method:'POST', body:{ email:'owner@shree.in', password:'owner123' } })).status, 200);
  assert.equal((await call('/api/auth/login', { method:'POST', body:{ email:'w1@shree.in', password:'waiter456' } })).status, 403);
  const slug = (await call(`/api/admin/restaurants/${hotelId}`, {}, superToken)).data.slug;
  assert.equal((await call(`/api/public/menu/${slug}`)).status, 403);
  sub = (await call('/api/subscription', {}, ownerToken)).data;
  assert.equal(sub.expired, true); assert.equal(sub.daysLeft, 0);
  // Razorpay platform verify: pending bound to this hotel extends 30 days
  process.env.PLATFORM_RAZORPAY_KEY_SECRET = 'platform-test-secret';
  const crypto = await import('crypto');
  const pending = await store.createPendingSubscription(hotelId, { plan:'monthly', days:30, amount:99900, razorpayOrderId:'order_sub_test' });
  const sig = crypto.createHmac('sha256', 'platform-test-secret').update('order_sub_test|pay_sub_test').digest('hex');
  const otherToken = (await call('/api/auth/login', { method:'POST', body:{ email:'other@hotel.in', password:'other123' } })).data.token;
  assert.equal((await call('/api/subscription/razorpay-verify', { method:'POST', body:{ razorpay_order_id:'order_sub_test', razorpay_payment_id:'pay_sub_test', razorpay_signature:sig } }, otherToken)).status, 400);
  const verified = await call('/api/subscription/razorpay-verify', { method:'POST', body:{ razorpay_order_id:'order_sub_test', razorpay_payment_id:'pay_sub_test', razorpay_signature:sig } }, ownerToken);
  assert.equal(verified.status, 200); assert.equal(verified.data.subscription.expired, false);
  assert.ok(verified.data.subscription.daysLeft >= 29 && verified.data.subscription.daysLeft <= 30);
  assert.equal((await call('/api/orders', {}, ownerToken)).status, 200);
  // replay does not double-extend
  const replay = await call('/api/subscription/razorpay-verify', { method:'POST', body:{ razorpay_order_id:'order_sub_test', razorpay_payment_id:'pay_sub_test', razorpay_signature:sig } }, ownerToken);
  assert.equal(replay.data.alreadyPaid, true);
  assert.equal(replay.data.subscription.expiresAt, verified.data.subscription.expiresAt);
  delete process.env.PLATFORM_RAZORPAY_KEY_SECRET;
  // manual renewal stacks +30; Free removes expiry; backup carries payments
  const man = await call(`/api/admin/restaurants/${hotelId}/subscription`, { method:'POST', body:{ plan:'monthly', amount:99900, method:'cash', note:'Cash at counter' } }, superToken);
  assert.ok(man.data.subscription.daysLeft >= 59, `daysLeft=${man.data.subscription.daysLeft}`);
  const backup = await call('/api/backup', {}, ownerToken);
  assert.ok(backup.data.subscriptionPayments.length >= 4);
  const free = await call(`/api/admin/restaurants/${hotelId}/subscription`, { method:'POST', body:{ plan:'free' } }, superToken);
  assert.equal(free.data.subscription.plan, 'free'); assert.equal(free.data.subscription.expiresAt, null);
  assert.equal((await call('/api/orders', {}, ownerToken)).status, 200);
});

test('concurrency: idempotency, history, bill request, split payments', async () => {
  // free plan again after subscription test; waiter password is waiter456
  const wTok=(await call('/api/auth/login',{method:'POST',body:{email:'w1@shree.in',password:'waiter456'}})).data.token;
  const bTok=(await call('/api/auth/login',{method:'POST',body:{email:'b1@shree.in',password:'billing123'}})).data.token;
  const otherTok=(await call('/api/auth/login',{method:'POST',body:{email:'other@hotel.in',password:'other123'}})).data.token;
  const slug=(await call(`/api/admin/restaurants/${hotelId}`,{},superToken)).data.slug;
  // 5 simultaneous identical QR submissions (same requestId, fake client price) -> ONE order, backend total
  const body={slug,tableNo:'1',customerName:'Conc',items:[{menuItemId:itemId,qty:2,price:1}],requestId:'req-conc-1'};
  const rs=await Promise.all([...Array(5)].map(()=>call('/api/public/orders',{method:'POST',body})));
  const ids=new Set(rs.map(r=>r.data.id));
  assert.equal(ids.size,1); assert.equal(rs.filter(r=>r.status===201).length,1);
  assert.equal(rs[0].data.total,24900*2);
  const oid=rs[0].data.id;
  // different requestIds at other tables in parallel -> independent orders
  const multi=await Promise.all(['2','3','4'].map((tableNo,i)=>call('/api/public/orders',{method:'POST',body:{slug,tableNo,items:[{menuItemId:item2Id,qty:1}],requestId:'req-table-'+i}})));
  assert.equal(new Set(multi.map(r=>r.data.id)).size,3);
  assert.ok(multi.every(r=>r.status===201));
  // status flow + history, backward rejected, repeat is no-op
  assert.equal((await call(`/api/orders/${oid}/status`,{method:'PATCH',body:{status:'Preparing'}},ownerToken)).status,200);
  assert.equal((await call(`/api/orders/${oid}/status`,{method:'PATCH',body:{status:'Pending'}},ownerToken)).status,400);
  assert.equal((await call(`/api/orders/${oid}/status`,{method:'PATCH',body:{status:'Ready'}},ownerToken)).status,200);
  const hist=(await call('/api/orders',{},ownerToken)).data.find(o=>o.id===oid).statusHistory;
  assert.deepEqual(hist.filter(h=>h.event==='status'||h.event==='created').map(h=>h.toStatus),['Pending','Preparing','Ready']);
  // bill request: customer, idempotent, visible to billing; cross-tenant blocked
  const br=await call(`/api/public/orders/${oid}/request-bill`,{method:'POST',body:{}});
  assert.equal(br.data.billStatus,'requested'); assert.equal(br.data.balanceDue,49800);
  assert.equal((await call(`/api/public/orders/${oid}/request-bill`,{method:'POST',body:{}})).data.duplicate,true);
  assert.equal((await call(`/api/orders/${oid}/request-bill`,{method:'POST',body:{}},otherTok)).status,404);
  const bill=await call(`/api/orders/${oid}/bill`,{},bTok);
  assert.equal(bill.data.bill.status,'requested'); assert.equal(bill.data.balanceDue,49800);
  // split payment 200 + 298 rupees; duplicate key/txn never double-counts; overpay rejected
  const p1=await call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:20000,method:'upi',transactionId:'txn-split-1',requestId:'pay-1'}},bTok);
  assert.equal(p1.status,201); assert.equal(p1.data.order.paymentStatus,'partially_paid'); assert.equal(p1.data.order.balanceDue,29800);
  const dup=await call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:20000,method:'upi',transactionId:'txn-split-1',requestId:'pay-1'}},bTok);
  assert.equal(dup.data.duplicate,true); assert.equal(dup.data.order.amountPaid,20000);
  assert.equal((await call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:999999,method:'cash'}},bTok)).status,400);
  assert.equal((await call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:100,method:'cash'}},otherTok)).status,404);
  assert.equal((await call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:100,method:'cash'}},wTok)).status,403);
  // simultaneous split payments racing for the remaining balance: exactly one wins the last chunk
  const race=await Promise.all([...Array(4)].map((_,i)=>call(`/api/orders/${oid}/payments`,{method:'POST',body:{amountPaise:29800,method:'cash',requestId:'pay-race-'+i}},bTok)));
  assert.equal(race.filter(r=>r.status===201).length,1);
  const final=(await call(`/api/orders/${oid}/bill`,{},bTok)).data;
  assert.equal(final.paymentStatus,'paid'); assert.equal(final.amountPaid,49800); assert.equal(final.balanceDue,0);
  assert.equal(final.bill.status,'paid'); assert.equal(final.payments.length,2);
  // double-pay guard on legacy /pay and delete protection for paid order
  assert.equal((await call(`/api/orders/${oid}/pay`,{method:'POST',body:{method:'cash'}},bTok)).data.alreadyPaid,true);
  assert.equal((await call(`/api/orders/${oid}`,{method:'DELETE'},ownerToken)).status,400);
  // backup carries bills/payments/history
  const backup=await call('/api/backup',{},ownerToken);
  assert.ok(backup.data.bills.some(b=>b.orderId===oid&&b.status==='paid'));
  assert.equal(backup.data.orderPayments.filter(p=>p.orderId===oid).length,2);
  assert.ok(backup.data.orderStatusHistory.some(h=>h.orderId===oid&&h.event==='bill_requested'));
});

test('whatsapp bill: save customer phone, bill carries it, tenant-safe', async () => {
  const bTok=(await call('/api/auth/login',{method:'POST',body:{email:'b1@shree.in',password:'billing123'}})).data.token;
  const otherTok=(await call('/api/auth/login',{method:'POST',body:{email:'other@hotel.in',password:'other123'}})).data.token;
  const orders=(await call('/api/orders',{},ownerToken)).data;
  const oid=orders[0].id;
  // +91 / spaces normalised to 10 digits
  const saved=await call(`/api/orders/${oid}/customer-phone`,{method:'PATCH',body:{customerPhone:'+91 98765 43210'}},bTok);
  assert.equal(saved.status,200); assert.equal(saved.data.customerPhone,'9876543210');
  // bill API (owner/billing) must include the number for the wa.me link
  const bill=await call(`/api/orders/${oid}/bill`,{},bTok);
  assert.equal(bill.data.customerPhone,'9876543210');
  // invalid numbers rejected, other hotel cannot touch it
  assert.equal((await call(`/api/orders/${oid}/customer-phone`,{method:'PATCH',body:{customerPhone:'12345'}},bTok)).status,400);
  assert.equal((await call(`/api/orders/${oid}/customer-phone`,{method:'PATCH',body:{customerPhone:'9876543210'}},otherTok)).status,404);
});
