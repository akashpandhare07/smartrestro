import { useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { T, catName, statusName, roleName } from './i18n';
const inr=(p:number)=>'₹'+(p/100).toLocaleString('en-IN',{maximumFractionDigits:0});
const newRequestId=()=> (crypto as any).randomUUID ? crypto.randomUUID() : 'req-'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
const waPhone=(raw:any)=>{let d=String(raw||'').replace(/\D/g,'');if(d.startsWith('0091'))d=d.slice(4);if(d.length===12&&d.startsWith('91'))d=d.slice(2);if(d.length===11&&d.startsWith('0'))d=d.slice(1);return /^[6-9]\d{9}$/.test(d)?'91'+d:'';};
async function api(path:string,opts:any={},token?:string){const r=await fetch('/api'+path,{method:opts.method||'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:opts.body?JSON.stringify(opts.body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Request failed');return d;}
function idbSet(k:string,v:any){try{const q=indexedDB.open('smartrestro',1);q.onupgradeneeded=()=>q.result.createObjectStore('kv');q.onsuccess=()=>{q.result.transaction('kv','readwrite').objectStore('kv').put(v,k);};}catch{}}
const LangBar=({lang,setLang,light}:any)=>(<span className="inline-flex gap-1">{[['en','EN'],['hi','हिंदी'],['mr','मराठी']].map(([l,label])=><button key={l} onClick={()=>{setLang(l);localStorage.setItem('lang',l);}} className={`px-2.5 py-1 rounded-full text-xs font-bold transition ${lang===l?'bg-gradient-to-r from-orange-600 to-amber-500 text-white shadow':light?'bg-white/15 text-white':'bg-orange-100 text-orange-800'}`}>{label}</button>)}</span>);

export default function App(){
 const params=new URLSearchParams(location.search),menuSlug=params.get('menu');
 const [lang,setLang]=useState(localStorage.getItem('lang')||'en'),t=T[lang]||T.en;
 const [token,setToken]=useState(localStorage.getItem('token')||''),[user,setUser]=useState<any>(null),[restaurant,setRestaurant]=useState<any>(null);
 const [view,setView]=useState('dashboard'),[orders,setOrders]=useState<any[]>([]),[items,setItems]=useState<any[]>([]),[cats,setCats]=useState<any[]>([]);
 const [stats,setStats]=useState<any>(null),[staff,setStaff]=useState<any[]>([]),[adminList,setAdminList]=useState<any[]>([]),[tables,setTables]=useState<any[]>([]);
 const [cart,setCart]=useState<any>({}),[extraFor,setExtraFor]=useState<string|null>(null),[extraCart,setExtraCart]=useState<any>({});
 const [adminDetail,setAdminDetail]=useState<any>(null),[msg,setMsg]=useState(''),[form,setForm]=useState<any>({}),[sub,setSub]=useState<any>(null);
 const [forgot,setForgot]=useState(0);const [waFor,setWaFor]=useState<string|null>(null),[waNum,setWaNum]=useState<any>({});const [placing,setPlacing]=useState(false),[payBusy,setPayBusy]=useState(''),[payAmt,setPayAmt]=useState<any>({});
 const orderKeyRef=useRef({sig:'',key:''});
 const orderRequestId=(sig:string)=>{if(orderKeyRef.current.sig!==sig)orderKeyRef.current={sig,key:newRequestId()};return orderKeyRef.current.key;}; // 0=login, 1=enter email, 2=enter OTP + new password
 const F=(k:string)=>(e:any)=>setForm((f:any)=>({...f,[k]:e.target.type==='checkbox'?e.target.checked:e.target.value}));
 const load=async()=>{if(!token||menuSlug)return;try{const me=await api('/auth/me',{},token);setUser(me.user);setRestaurant(me.restaurant);
   if(me.user.role==='superadmin'){const [list,st]=await Promise.all([api('/admin/restaurants',{},token),api('/admin/stats',{},token)]);setAdminList(list);setStats(st);setView('admin');return;}
   if(me.user.role==='owner'){const sb=await api('/subscription',{},token).catch(()=>null);setSub(sb);
     if(sb?.expired){setView('plan');setMsg(t.planExpired);return;}}
   const [ord,tbl]=await Promise.all([api('/orders',{},token),api('/tables',{},token).catch(()=>[])]);
   setOrders(ord);setTables(tbl);
   if(me.user.role!=='billing'){const [it,ct]=await Promise.all([api('/items',{},token),api('/categories',{},token)]);setItems(it);setCats(ct);}
   if(me.user.role==='owner'){const [an,sf]=await Promise.all([api('/analytics',{},token),api('/staff',{},token)]);setStats(an);setStaff(sf);}
   setView((v:string)=>v==='dashboard'&&me.user.role==='waiter'?'orders':v==='dashboard'&&me.user.role==='billing'?'billing':v==='dashboard'&&me.user.role==='kitchen'?'kitchen':v);
 }catch(e:any){setMsg(e.message);}};
 useEffect(()=>{load();},[token]);
 useEffect(()=>{if(!restaurant?.id||!token)return;const s=io({transports:['websocket','polling'],auth:{token}});s.on('connect',()=>s.emit('join',restaurant.id));s.on('order:new',load);s.on('order:status',load);s.on('bill:requested',load);s.on('payment:completed',load);s.on('payment:partial',load);return()=>{s.disconnect();};},[restaurant?.id,token]);
 if(menuSlug)return <PublicMenu slug={menuSlug} table={params.get('table')||'1'} t={t} lang={lang} setLang={setLang}/>;
 const login=async(e:any)=>{e.preventDefault();try{const d=await api('/auth/login',{method:'POST',body:form});localStorage.setItem('token',d.token);setToken(d.token);}catch(x:any){setMsg(x.message);}};
 const logout=()=>{localStorage.removeItem('token');setToken('');setUser(null);setView('dashboard');};
 if(!token||!user)return(<div className="min-h-screen grid place-items-center p-4 login-bg">
   <div className="card w-full max-w-md !p-8 !rounded-[2rem] login-card">
   <div className="flex justify-between items-start"><div className="logo-badge">🍽️</div><LangBar lang={lang} setLang={setLang}/></div>
   <h1 className="text-4xl font-black brand-text mt-3">SmartRestro</h1>
   <p className="text-stone-500 mb-5">{t.tagline}</p>
   {msg&&<p className="bg-red-50 text-red-700 p-2 rounded mb-3">{msg}</p>}
   {forgot===0&&<form onSubmit={login} className="space-y-3">
     <input className="input" placeholder={t.email} type="email" onChange={F('email')} required/>
     <input className="input" placeholder={t.password} type="password" onChange={F('password')} required/>
     <button className="btn w-full !py-3">{t.login}</button>
     <button type="button" className="w-full text-center text-orange-700 underline text-sm" onClick={()=>{setMsg('');setForgot(1);}}>{t.forgotPassword}</button></form>}
   {forgot===1&&<form className="space-y-3" onSubmit={async e=>{e.preventDefault();try{await api('/auth/forgot-password',{method:'POST',body:{email:form.email,lang}});setMsg(t.otpSent);setForgot(2);}catch(x:any){setMsg(x.message);}}}>
     <p className="text-stone-500 text-sm">{t.forgotHelp}</p>
     <input className="input" placeholder={t.email} type="email" value={form.email||''} onChange={F('email')} required/>
     <button className="btn w-full !py-3">{t.sendCode}</button>
     <button type="button" className="w-full text-center text-orange-700 underline text-sm" onClick={()=>{setMsg('');setForgot(0);}}>{t.backToLogin}</button></form>}
   {forgot===2&&<form className="space-y-3" onSubmit={async e=>{e.preventDefault();try{await api('/auth/verify-otp',{method:'POST',body:{email:form.email,otp:form.otp}});
     await api('/auth/reset-password',{method:'POST',body:{email:form.email,otp:form.otp,newPassword:form.newPassword}});
     setMsg(t.passwordChanged);setForgot(0);}catch(x:any){setMsg(x.message);}}}>
     <p className="text-stone-500 text-sm">{t.codeExpires}</p>
     <input className="input" placeholder={t.email} type="email" value={form.email||''} onChange={F('email')} required/>
     <input className="input" placeholder={t.enterOtp} inputMode="numeric" maxLength={6} onChange={F('otp')} required/>
     <input className="input" placeholder={t.newPassword} type="password" onChange={F('newPassword')} required/>
     <button className="btn w-full !py-3">{t.verifyAndReset}</button>
     <div className="flex justify-between text-sm"><button type="button" className="text-orange-700 underline" onClick={async()=>{try{await api('/auth/forgot-password',{method:'POST',body:{email:form.email,lang}});setMsg(t.otpSent);}catch(x:any){setMsg(x.message);}}}>{t.resendCode}</button>
     <button type="button" className="text-orange-700 underline" onClick={()=>{setMsg('');setForgot(0);}}>{t.backToLogin}</button></div></form>}
   </div></div>);
 const nav=user.role==='superadmin'?[['admin','🏢 '+t.admin]]:
   user.role==='waiter'?[['orders','🧾 '+t.takeOrder],['menu','🍛 '+t.menu]]:
   user.role==='billing'?[['billing','💳 '+t.billing],['orders','🧾 '+t.orders]]:
   user.role==='kitchen'?[['kitchen','👨‍🍳 '+t.kitchen],['orders','🧾 '+t.orders]]:
   [['dashboard','📊 '+t.dashboard],['orders','🧾 '+t.orders],['kitchen','👨‍🍳 '+t.kitchen],['menu','🍛 '+t.menu],['billing','💳 '+t.billing],['tables','📱 '+t.tables],['staff','👥 '+t.staff],['plan','⭐ '+t.planPage]];
 const setStatus=async(o:any,status:string)=>{await api(`/orders/${o.id}/status`,{method:'PATCH',body:{status}},token);load();};
 const pay=async(o:any,method:string)=>{const d=await api(`/orders/${o.id}/pay`,{method:'POST',body:{method}},token);
   if(d.razorpay){const rz=new (window as any).Razorpay({key:d.razorpay.keyId,amount:d.razorpay.amount,currency:'INR',order_id:d.razorpay.orderId,name:'SmartRestro',handler:async(r:any)=>{await api(`/orders/${o.id}/razorpay-verify`,{method:'POST',body:r},token);load();}});rz.open();}
   else{setMsg(d.demo?t.paidDemo:t.paid+' ✓');load();}};
 const payPlan=async(plan:string)=>{try{const d=await api('/subscription/checkout',{method:'POST',body:{plan}},token);
   const rz=new (window as any).Razorpay({key:d.razorpay.keyId,amount:d.razorpay.amount,currency:'INR',order_id:d.razorpay.orderId,name:'SmartRestro',description:plan,handler:async(r:any)=>{try{const v=await api('/subscription/razorpay-verify',{method:'POST',body:r},token);setSub(v.subscription);setMsg(t.planUpdated+' ✓');load();}catch(e:any){setMsg(e.message);}}});rz.open();
  }catch(e:any){setMsg(e.message);}};
 const startTrial=async()=>{try{const d=await api('/subscription/trial',{method:'POST',body:{}},token);setSub(d.subscription);setMsg(t.trial+' ✓');load();}catch(e:any){setMsg(e.message);}};
 const downloadBackup=async()=>{const r=await fetch('/api'+(user.role==='superadmin'?'/admin/backup':'/backup'),{headers:{Authorization:'Bearer '+token}});
   const blob=await r.blob();const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='smartrestro-backup.json';a.click();URL.revokeObjectURL(a.href);};
 // Weekly backup also arrives by email automatically (owner = own hotel only,
 // superadmin = all hotels). This button sends one right now to my own email.
 const emailBackup=async()=>{try{const d=await api('/backup/email-now',{method:'POST',body:{}},token);
   setMsg((d.sent?t.backupEmailed:t.backupQueued)+' ✓');}catch(x:any){setMsg(x.message);}};
 const cartPicker=(c:any,setC:any,stacked=false)=>{
   const avail=items.filter((i:any)=>i.available);
   if(!avail.length)return <p className="text-sm text-stone-500 bg-orange-50 rounded-xl p-3">{t.noMenuItems}</p>;
   return (<div className={stacked?"flex flex-col gap-2 max-h-[55vh] overflow-auto pr-1":"grid md:grid-cols-2 xl:grid-cols-3 gap-2 max-h-72 overflow-auto pr-1"}>
   {avail.map((i:any)=><div key={i.id} className={`pick w-full ${(c[i.id]||0)>0?'!border-orange-400 !bg-orange-50':''}`}>
     <span className="flex-1 min-w-0 text-sm"><b className="break-words">{i.veg?'🟢':'🔴'} {i.name}</b><br/><span className="text-orange-600 font-bold">{inr(i.price)}</span> <span className="badge">{catName(t,i.category?.name)}</span></span>
     <button type="button" aria-label="-" className="btn2 !px-0 !py-0 w-11 h-11 shrink-0 text-xl leading-none" onClick={()=>setC((x:any)=>({...x,[i.id]:Math.max(0,(x[i.id]||0)-1)}))}>−</button>
     <b className="w-8 text-center shrink-0">{c[i.id]||0}</b>
     <button type="button" aria-label="+" className="btn !px-0 !py-0 w-11 h-11 shrink-0 text-xl leading-none" onClick={()=>setC((x:any)=>({...x,[i.id]:(x[i.id]||0)+1}))}>+</button>
   </div>)}
   </div>);};
 // WhatsApp bill: a real <a href> link, NOT prompt()+window.open().
 // prompt() breaks the user-gesture chain, so iOS Safari/PWA popup-blocks
 // window.open() and nothing happens ("bill yet nahi"). A native anchor
 // click is never popup-blocked and iOS opens the WhatsApp app directly.
 const billText=(o:any)=>[`🧾 *${restaurant?.name||'SmartRestro'}*`,`${t.billTitle}: ${o.invoiceNo||''}`,`🪑 ${t.table} ${o.tableNo} · ${o.customerName||''}`,'----------------',
   ...(o.items||[]).map((i:any)=>`${i.qty} × ${i.name} = ${inr(i.price*i.qty)}`),'----------------',
   `*${t.total}: ${inr(o.total)}*`,
   ...(o.amountPaid>0&&o.paymentStatus!=='paid'?[`${t.amountPaid}: ${inr(o.amountPaid)}`,`${t.balanceDue}: ${inr(o.balanceDue??Math.max(0,o.total-o.amountPaid))}`]:[]),
   `${o.paymentStatus==='paid'?t.paid:t.pending}${o.paymentMethod?' · '+o.paymentMethod:''}`,'',t.thankYou].join('\n');
 const waBillUrl=(o:any,phone:string)=>`https://wa.me/${phone}?text=${encodeURIComponent(billText(o))}`;
 const saveWaPhone=(o:any,phone:string)=>{ // remember number on the order for next time
   if(waPhone(o.customerPhone)===phone)return;
   api(`/orders/${o.id}/customer-phone`,{method:'PATCH',body:{customerPhone:phone.slice(2)}},token).then(()=>load()).catch(()=>{});};
 const copyBill=async(o:any)=>{try{await navigator.clipboard.writeText(billText(o));setMsg(t.billCopied+' ✓');}catch{setMsg(t.copyFailed);}};
 return(<div className="min-h-screen md:flex">
  <aside className="sidebar">
   <h1 className="text-2xl font-black text-orange-400">🍽️ SmartRestro</h1><p className="text-stone-300 text-sm">{restaurant?.name||t.platformAdmin}</p>
   <p className="text-xs badge mt-2">{user.name} · {roleName(t,user.role)}</p>
   <nav className="flex md:flex-col gap-2 flex-wrap mt-5">{nav.map(([v,l]:any)=><button key={v} onClick={()=>setView(v)} className={`navbtn ${view===v?'navbtn-active':''}`}>{l}</button>)}</nav>
   <div className="mt-6"><LangBar lang={lang} setLang={setLang} light/></div>
   {(user.role==='owner'||user.role==='superadmin')&&<><button onClick={downloadBackup} className="mt-4 block text-stone-300 underline text-sm">⬇ {t.backup}</button>
   <button onClick={emailBackup} className="mt-2 block text-stone-300 underline text-sm">📧 {t.emailBackup}</button>
   <p className="mt-1 text-xs text-stone-400">{t.weeklyBackupNote}</p></>}
   <button onClick={logout} className="mt-3 text-stone-300 underline text-sm">{t.logout}</button></aside>
  <main className="flex-1 p-4 md:p-8 max-w-6xl mx-auto w-full">
   {msg&&<p className="toast">{msg} <button onClick={()=>setMsg('')}>✕</button></p>}

   {view==='dashboard'&&user.role==='owner'&&stats&&<><h2 className="page-title">📊 {t.dashboard}</h2>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">{[[t.todayRevenue,inr(stats.todayRevenue)],['📈 '+t.thisWeek,inr(stats.weekRevenue)],['🗓️ '+t.thisMonth,inr(stats.monthRevenue)],['🧾 '+t.totalOrders,stats.totalOrders],['✅ '+t.completed,stats.completedOrders],['⏳ '+t.pending,stats.pendingOrders],['🪑 '+t.tables,tables.length],['⭐ '+t.plan,t[stats.plan]||restaurant?.plan]].map(([k,v]:any)=><div key={k} className="card stat"><p className="text-stone-500 text-sm">{k}</p><p className="text-2xl font-black text-orange-600">{v}</p></div>)}</div>
    <div className="card mt-4"><h3 className="font-bold mb-3">{t.last7}</h3><div className="flex items-end gap-2 h-36">{stats.last7.map((d:any)=>{const max=Math.max(...stats.last7.map((x:any)=>x.revenue),1);return<div key={d.day} className="flex-1 text-center"><div className="chart-bar" style={{height:`${Math.max(4,d.revenue/max*110)}px`}} title={inr(d.revenue)}/><p className="text-xs mt-1">{d.day}</p></div>;})}</div></div>
    <div className="card mt-4"><h3 className="font-bold">{t.popular}</h3>{stats.popularItems.map((p:any)=><p key={p.name}>{p.name} <span className="badge">{p.qty} {t.sold}</span></p>)}</div></>}

   {(view==='orders'||view==='kitchen'||view==='billing')&&<><h2 className="page-title">{view==='kitchen'?'👨‍🍳 '+t.kitchenDisplay:view==='billing'?'💳 '+t.billingCounter:'🧾 '+t.orders}</h2>
    {(user.role==='waiter'||user.role==='owner')&&view==='orders'&&<div className="card mb-4 !p-5"><h3 className="font-black text-lg mb-3">🧾 {t.newOrder}</h3>
     <div className="flex gap-2 flex-wrap mb-3"><select className="input !w-44" value={form.tableNo||'1'} onChange={F('tableNo')}>{tables.filter((x:any)=>x.active).map((x:any)=><option key={x.id} value={x.tableNo}>🪑 {t.table} {x.tableNo}{x.label?' · '+x.label:''}</option>)}</select>
     <input className="input !w-48" placeholder={t.customerName} onChange={F('customerName')}/>
     <input className="input !w-56" placeholder={t.customerPhone} inputMode="tel" onChange={F('customerPhone')}/></div>
     {cartPicker(cart,setCart)}
     <button className="btn mt-3" disabled={placing||!Object.values(cart).some((q:any)=>q>0)} onClick={async()=>{if(placing)return;setPlacing(true);try{const items=Object.entries(cart).filter(([,q]:any)=>q>0).map(([menuItemId,qty])=>({menuItemId,qty}));
     await api('/orders',{method:'POST',body:{tableNo:form.tableNo||'1',customerName:form.customerName||'Guest',customerPhone:form.customerPhone||'',requestId:orderRequestId(JSON.stringify([form.tableNo,items])),items}},token);
     orderKeyRef.current={sig:'',key:''};setCart({});setMsg(t.orderPlaced+' ✓');load();}catch(e:any){setMsg(e.message);}finally{setPlacing(false);}}}>{t.placeToKitchen}</button></div>}
    <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">{orders.filter(o=>view!=='kitchen'||['Pending','Accepted','Preparing','Ready'].includes(o.status)).map(o=><div key={o.id} className={`card order-card ${extraFor===o.id?'md:col-span-2 xl:col-span-3':''}`}>
     <div className="flex justify-between items-center"><b className="text-lg">🪑 {t.table} {o.tableNo}</b><span className="badge">{statusName(t,o.status)}</span></div>
     <p className="text-sm text-stone-500">{o.customerName}{o.customerPhone?' · 📱 '+o.customerPhone:''} · {new Date(o.createdAt).toLocaleString('en-IN')} · {o.invoiceNo}</p>
     {o.items.map((i:any)=><p key={i.id} className="flex items-center gap-2"><span className="flex-1">{i.qty} × {i.name}</span><span>{inr(i.price*i.qty)}</span>
       {(user.role==='owner'||user.role==='waiter'||user.role==='billing')&&o.paymentStatus!=='paid'&&<button title={t.delete} className="text-red-600 font-black" onClick={async()=>{if(confirm(t.confirmDeleteItem)){try{await api(`/orders/${o.id}/items/${i.id}`,{method:'DELETE'},token);setMsg(t.itemDeleted);load();}catch(e:any){setMsg(e.message);}}}}>✕</button>}</p>)}
     <p className="font-black border-t pt-2 mt-2">{t.total}: {inr(o.total)} <span className="badge">{o.paymentStatus==='paid'?t.paid:o.paymentStatus==='partially_paid'?t.partiallyPaid:t.pending} · {o.paymentMethod}</span>
      {o.billStatus==='requested'&&<span className="badge !bg-amber-200">🧾 {t.billRequested}</span>}</p>
     {(o.amountPaid>0)&&<p className="text-sm">{t.amountPaid}: <b>{inr(o.amountPaid)}</b> · {t.balanceDue}: <b className="text-orange-600">{inr(o.balanceDue??Math.max(0,o.total-o.amountPaid))}</b></p>}
     {(o.payments||[]).map((pay:any)=><p key={pay.id} className="text-xs text-stone-500">💳 {inr(pay.amount)} · {pay.method} · {new Date(pay.createdAt).toLocaleString('en-IN')}</p>)}
     <div className="flex gap-2 flex-wrap mt-3">
      {(user.role==='owner'||user.role==='kitchen')&&['Accepted','Preparing','Ready','Completed'].map(s=><button key={s} className="btn2 !py-1 !px-2 text-sm" onClick={()=>setStatus(o,s)}>{statusName(t,s)}</button>)}
      {(user.role==='owner'||user.role==='waiter')&&o.paymentStatus!=='paid'&&!['Completed','Cancelled'].includes(o.status)&&<button className="btn !py-1 !px-2 text-sm" onClick={()=>{setExtraFor(extraFor===o.id?null:o.id);setExtraCart({});}}>➕ {t.addExtra}</button>}
      {o.paymentStatus!=='paid'&&o.billStatus!=='requested'&&<button className="btn2 !py-1 !px-2 text-sm" onClick={async()=>{try{await api(`/orders/${o.id}/request-bill`,{method:'POST',body:{}},token);setMsg(t.billRequested+' ✓');load();}catch(e:any){setMsg(e.message);}}}>🧾 {t.requestBill}</button>}
      {(user.role==='owner'||user.role==='billing')&&o.paymentStatus!=='paid'&&<span className="flex gap-1 items-center"><input className="input !w-28 !py-1" type="number" min="1" placeholder={t.splitAmount} value={payAmt[o.id]||''} onChange={e=>setPayAmt((x:any)=>({...x,[o.id]:e.target.value}))}/>
      <button className="btn !py-1 !px-2 text-sm" disabled={payBusy===o.id||!(Number(payAmt[o.id])>0)} onClick={async()=>{setPayBusy(o.id);try{await api(`/orders/${o.id}/payments`,{method:'POST',body:{amountPaise:Math.round(Number(payAmt[o.id])*100),method:'cash',requestId:newRequestId()}},token);setPayAmt((x:any)=>({...x,[o.id]:''}));setMsg(t.paid+' ✓');load();}catch(e:any){setMsg(e.message);}finally{setPayBusy('');}}}>{t.splitPayment}</button></span>}
      {(user.role==='owner'||user.role==='billing')&&o.paymentStatus!=='paid'&&<><button className="btn !py-1 !px-2 text-sm" onClick={()=>pay(o,'cash')}>{t.cashPaid}</button><button className="btn !py-1 !px-2 text-sm !bg-stone-900" onClick={()=>pay(o,'online')}>{t.payOnline}</button></>}
      {(user.role==='owner'||user.role==='billing')&&<button className="btn2 !py-1 !px-2 text-sm" onClick={()=>window.print()}>🖨 {t.receipt}</button>}
      {(user.role==='owner'||user.role==='billing')&&(()=>{const saved=waPhone(o.customerPhone);const entered=waPhone(waNum[o.id]);
        if(saved&&waFor!==o.id)return <span className="inline-flex gap-1 items-center"><a className="btn !py-1 !px-2 text-sm !bg-green-600" href={waBillUrl(o,saved)} target="_blank" rel="noopener noreferrer" title={t.whatsappHint}>💬 {t.whatsappBill}</a>
          <button type="button" className="btn2 !py-1 !px-2 text-sm" title={t.changeNumber} onClick={()=>{setWaNum((x:any)=>({...x,[o.id]:o.customerPhone||''}));setWaFor(o.id);}}>✏️</button></span>;
        return <button type="button" className="btn !py-1 !px-2 text-sm !bg-green-600" onClick={()=>{setWaNum((x:any)=>({...x,[o.id]:x[o.id]??o.customerPhone??''}));setWaFor(waFor===o.id?null:o.id);}}>💬 {t.whatsappBill}</button>;})()}
      {(user.role==='owner'||user.role==='billing')&&<button className="btn2 !py-1 !px-2 text-sm !bg-red-50 !text-red-700" onClick={async()=>{if(confirm(t.confirmDeleteOrder)){await api(`/orders/${o.id}`,{method:'DELETE'},token);setMsg(t.orderDeleted);load();}}}>🗑 {t.deleteOrder}</button>}
     </div>
     {waFor===o.id&&(user.role==='owner'||user.role==='billing')&&<div className="mt-3 border-t border-green-100 pt-3">
       <label className="text-sm font-bold">{t.customerPhone}</label>
       <div className="flex gap-2 mt-1 flex-wrap"><input className="input !w-52" inputMode="tel" autoComplete="tel" placeholder="98XXXXXXXX" value={waNum[o.id]||''}
         onChange={e=>setWaNum((x:any)=>({...x,[o.id]:e.target.value}))}/>
       {waPhone(waNum[o.id])
         ?<a className="btn !bg-green-600" href={waBillUrl(o,waPhone(waNum[o.id]))} target="_blank" rel="noopener noreferrer" onClick={()=>{saveWaPhone(o,waPhone(waNum[o.id]));setWaFor(null);}}>💬 {t.whatsappBill}</a>
         :<button type="button" className="btn !bg-green-600 opacity-50" onClick={()=>setMsg(t.invalidPhone)}>💬 {t.whatsappBill}</button>}
       <button type="button" className="btn2" onClick={()=>copyBill(o)}>📋 {t.copyBill}</button></div>
       <p className="text-xs text-stone-500 mt-2">ℹ️ {t.whatsappHint}</p></div>}
     {extraFor===o.id&&<div className="mt-3 border-t border-orange-100 pt-3"><b className="text-base">{t.extraFor} {t.table} {o.tableNo}</b>
       <div className="mt-2">{cartPicker(extraCart,setExtraCart,true)}</div>
       {(()=>{const sel=Object.entries(extraCart).filter(([,q]:any)=>q>0);const qty=sel.reduce((a:number,[,q]:any)=>a+q,0);
         const amt=sel.reduce((a:number,[id,q]:any)=>a+(items.find((i:any)=>i.id===id)?.price||0)*q,0);
         return <button type="button" className="btn mt-3 w-full !py-3 text-base" disabled={!qty} onClick={async()=>{try{await api(`/orders/${o.id}/items`,{method:'POST',body:{items:sel.map(([menuItemId,q])=>({menuItemId,qty:q}))}},token);setExtraCart({});setExtraFor(null);setMsg(t.extraAdded+' ✓');load();}catch(e:any){setMsg(e.message);}}}>➕ {t.confirmExtra}{qty?` · ${qty} ${t.selectedItems} · ${inr(amt)}`:''}</button>;})()}
       </div>}
     </div>)}</div>{!orders.length&&<p>{t.noOrders}</p>}</>}

   {view==='menu'&&<><h2 className="page-title">🍛 {t.menuManagement}</h2>
    <div className="flex gap-2 flex-wrap mb-4">{cats.map((c:any)=><span key={c.id} className="badge !text-sm !py-1">{catName(t,c.name)} · {items.filter((i:any)=>i.categoryId===c.id).length}</span>)}</div>
    {user.role==='owner'&&<><form className="card grid md:grid-cols-5 gap-2 mb-4" onSubmit={async e=>{e.preventDefault();await api('/items',{method:'POST',body:{...form,price:Number(form.price)*100,veg:form.veg!=='nonveg'}},token);load();}}>
     <input className="input" placeholder={t.itemName} onChange={F('name')} required/><input className="input" placeholder={t.price} type="number" onChange={F('price')} required/>
     <select className="input" onChange={F('categoryId')} required><option value="">{t.category}</option>{cats.map(c=><option key={c.id} value={c.id}>{catName(t,c.name)}</option>)}</select>
     <select className="input" onChange={F('veg')}><option value="veg">{t.veg} 🟢</option><option value="nonveg">{t.nonVeg} 🔴</option></select><button className="btn">+ {t.add}</button>
     <input className="input md:col-span-3" placeholder={t.description} onChange={F('description')}/><input className="input md:col-span-2" placeholder={t.imageUrl} onChange={F('imageUrl')}/></form>
    <form className="flex gap-2 mb-4" onSubmit={async e=>{e.preventDefault();await api('/categories',{method:'POST',body:{name:form.catName}},token);load();}}><input className="input" placeholder={t.newCategory} onChange={F('catName')} required/><button className="btn2 whitespace-nowrap">+ {t.category}</button></form></>}
    <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">{items.map(i=><div key={i.id} className="card overflow-hidden">{i.imageUrl&&<img src={i.imageUrl} loading="lazy" className="h-32 w-full object-cover rounded-xl mb-2"/>}<b>{i.veg?'🟢':'🔴'} {i.name}</b> <span className="badge">{catName(t,i.category?.name)}</span><p className="text-stone-500 text-sm">{i.description}</p><p className="font-black text-orange-600 text-lg">{inr(i.price)}</p>
     {user.role==='owner'&&<div className="flex gap-2 mt-2"><button className="btn2 !py-1 text-sm" onClick={async()=>{await api(`/items/${i.id}`,{method:'PUT',body:{available:!i.available}},token);load();}}>{i.available?t.markUnavailable:t.markAvailable}</button><button className="btn2 !py-1 text-sm !bg-red-50 !text-red-700" onClick={async()=>{if(confirm(t.confirmDelete)){await api(`/items/${i.id}`,{method:'DELETE'},token);load();}}}>{t.delete}</button></div>}</div>)}</div></>}

   {view==='tables'&&user.role==='owner'&&<><h2 className="page-title">📱 {t.tableQrTitle}</h2><p className="text-stone-500 mb-4">{t.tableQrHelp}</p>
    <form className="card flex gap-2 flex-wrap mb-4" onSubmit={async e=>{e.preventDefault();try{await api('/tables',{method:'POST',body:{tableNo:form.newTable,label:form.newTableLabel||''}},token);load();}catch(x:any){setMsg(x.message);}}}>
     <input className="input !w-36" placeholder={t.tableNo} onChange={F('newTable')} required/><input className="input !w-56" placeholder={t.labelOptional} onChange={F('newTableLabel')}/><button className="btn">+ {t.addTableQr}</button></form>
    <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-4">{tables.map((tb:any)=><div key={tb.id} className="card text-center !p-5 qr-card"><p className="text-sm font-bold tracking-widest text-stone-400">{restaurant?.name}</p><h3 className="text-3xl font-black text-orange-600">{t.table.toUpperCase()} {tb.tableNo}</h3>{tb.label&&<p className="badge">{tb.label}</p>}
     <img src={tb.qr} className="w-52 mx-auto my-3 rounded-xl border border-orange-100"/><p className="text-xs break-all text-stone-500">{tb.url}</p><p className="badge mt-2">{tb.active?'🟢 '+t.active:'🔴 '+t.inactive}</p>
     <div className="flex gap-2 justify-center flex-wrap mt-3"><a className="btn !py-1 text-sm" href={tb.qr} download={`table-${tb.tableNo}-qr.png`}>⬇ QR</a>
     <button className="btn2 !py-1 text-sm" onClick={async()=>{const n=prompt(t.newTableNumber,tb.tableNo);if(n){try{await api(`/tables/${tb.id}`,{method:'PUT',body:{tableNo:n}},token);load();}catch(e:any){setMsg(e.message);}}}}>✏️ {t.change}</button>
     <button className="btn2 !py-1 text-sm" onClick={async()=>{await api(`/tables/${tb.id}`,{method:'PUT',body:{active:!tb.active}},token);load();}}>{tb.active?t.deactivate:t.activate}</button>
     <button className="btn2 !py-1 text-sm !bg-red-50 !text-red-700" onClick={async()=>{if(confirm(t.confirmDeleteTable)){await api(`/tables/${tb.id}`,{method:'DELETE'},token);load();}}}>{t.delete}</button></div></div>)}</div></>}

   {view==='staff'&&user.role==='owner'&&<><h2 className="page-title">👥 {t.staffLogins}</h2>
    <form className="card grid md:grid-cols-5 gap-2 mb-4" onSubmit={async e=>{e.preventDefault();try{await api('/staff',{method:'POST',body:{...form,role:form.role||'waiter'}},token);load();}catch(x:any){setMsg(x.message);}}}>
     <input className="input" placeholder={t.name} onChange={F('name')} required/><input className="input" placeholder={t.email} onChange={F('email')} required/><input className="input" placeholder={t.password} onChange={F('password')} required/>
     <select className="input" value={form.role||'waiter'} onChange={F('role')}><option value="waiter">🧑‍🍳 {t.roleWaiter}</option><option value="billing">💳 {t.roleBilling}</option><option value="kitchen">👨‍🍳 {t.roleKitchen}</option></select><button className="btn">+ {t.addStaff}</button></form>
    {staff.map(s=><div key={s.id} className="card mb-2 flex justify-between"><span><b>{s.name}</b> · {s.email} <span className="badge">{roleName(t,s.role)}</span></span>{s.role!=='owner'&&<button className="text-red-600 font-bold" onClick={async()=>{await api(`/staff/${s.id}`,{method:'DELETE'},token);load();}}>{t.remove}</button>}</div>)}
    <div className="card mt-4"><h3 className="font-bold">{t.subscriptionPlans}</h3><p>{t.trial} ₹0 · {t.monthly} ₹999/{t.month} · {t.yearly} ₹7,500/{t.year} — {t.current}: <span className="badge">{t[sub?.plan||restaurant?.plan]||restaurant?.plan}</span>{sub?.expiresAt?' · '+t.validTill+' '+new Date(sub.expiresAt).toLocaleDateString('en-IN')+' ('+sub.daysLeft+' '+t.daysLeft+')':''}</p></div></>}

   {view==='plan'&&user.role==='owner'&&<><h2 className="page-title">⭐ {t.subscriptionPlans}</h2>
    {sub?.expired&&<p className="toast">🔴 {t.planExpired}</p>}
    <div className="card mb-4"><b>{t.currentPlan}: {t[sub?.plan]||sub?.plan||'—'}</b>
     <p className="text-stone-500">{sub?.expiresAt?t.validTill+' '+new Date(sub.expiresAt).toLocaleString('en-IN')+' · '+sub.daysLeft+' '+t.daysLeft:t.noExpiry}</p></div>
    <div className="grid md:grid-cols-3 gap-3">
     {[['trial','₹0',' · 15 '+t.days],['monthly','₹999','/'+t.month+' · 30 '+t.days],['yearly','₹7,500','/'+t.year+' · 365 '+t.days]].map(([id,price,per]:any)=>
      <div key={id} className={`card text-center !p-6 ${sub?.plan===id?'!border-orange-400 ring-2 ring-orange-200':''}`}>
       <h3 className="font-black text-xl">{t[id]}</h3><p className="text-3xl font-black text-orange-600 my-2">{price}<span className="text-sm text-stone-500">{per}</span></p>
       {sub?.plan===id&&!sub?.expired?<span className="badge">✅ {t.current}</span>:
        id==='trial'?(sub?.trialEligible?<button className="btn w-full" onClick={startTrial}>{t.startTrial}</button>:<span className="badge">{t.trialUsed}</span>):
        <button className="btn w-full" onClick={()=>payPlan(id)}>{t.payAndActivate}</button>}
      </div>)}
    </div>
    {!sub?.razorpayConfigured&&<p className="text-sm text-stone-500 mt-3">ℹ️ {t.onlineNotSetup}</p>}
    <div className="card mt-4"><h3 className="font-bold mb-2">🧾 {t.paymentHistory}</h3>
     {(sub?.payments||[]).map((pay:any)=><p key={pay.id} className="text-sm border-b border-orange-50 py-1">{new Date(pay.createdAt).toLocaleString('en-IN')} · <b>{t[pay.plan]||pay.plan}</b> · {inr(pay.amount)} · {pay.method} · <span className="badge">{pay.status}</span>{pay.periodEnd?' · '+t.validTill+' '+new Date(pay.periodEnd).toLocaleDateString('en-IN'):''}{pay.note?' · '+pay.note:''}</p>)}
     {!(sub?.payments||[]).length&&<p className="text-stone-500 text-sm">—</p>}</div></>}

   {view==='admin'&&<><h2 className="page-title">🏢 {t.allHotels}</h2>
    {stats&&<div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">{[[t.restaurants,stats.restaurants],[t.users,stats.users],[t.orders,stats.orders],[t.revenue,inr(stats.revenue)]].map(([k,v]:any)=><div key={k} className="card stat"><p className="text-stone-500">{k}</p><p className="text-2xl font-black text-orange-600">{v}</p></div>)}</div>}
    <form className="card grid md:grid-cols-3 gap-2 mb-4 !p-5" onSubmit={async e=>{e.preventDefault();try{const d=await api('/admin/restaurants',{method:'POST',body:{restaurantName:form.hotelName,name:form.ownerName,email:form.ownerEmail,password:form.ownerPassword||undefined,phone:form.hotelPhone||'',address:form.hotelAddress||'',plan:form.hotelPlan||'trial'}},token);
      setMsg(`${t.hotelAdded} ${d.email?.sent?t.emailSent:t.emailQueued}${d.ownerPassword?' · '+t.temporary+' '+t.password+': '+d.ownerPassword:''}`);load();}catch(x:any){setMsg(x.message);}}}>
     <h3 className="font-black text-lg md:col-span-3">🏨 {t.addHotel}</h3>
     <input className="input" placeholder={t.hotelName} onChange={F('hotelName')} required/>
     <input className="input" placeholder={t.ownerName} onChange={F('ownerName')} required/>
     <input className="input" placeholder={t.ownerEmail} type="email" onChange={F('ownerEmail')} required/>
     <input className="input" placeholder={t.ownerPassword} onChange={F('ownerPassword')}/>
     <input className="input" placeholder={t.phone} onChange={F('hotelPhone')}/>
     <select className="input" value={form.hotelPlan||'trial'} onChange={F('hotelPlan')}><option value="trial">{t.trial} ₹0 · 15 {t.days}</option><option value="free">{t.free}</option><option value="monthly">{t.monthly} ₹999/{t.month}</option><option value="yearly">{t.yearly} ₹7,500/{t.year}</option></select>
     <input className="input md:col-span-2" placeholder={t.address} onChange={F('hotelAddress')}/>
     <button className="btn">{t.joinHotel}</button></form>
    {adminList.map(r=><div key={r.id} className="card mb-3"><div className="flex flex-wrap gap-3 items-start justify-between">
     <span><b className="text-lg">🏨 {r.name}</b> <span className="badge">{r.subscriptionStatus==='active'?'🟢 '+t.active:'🔴 '+t.inactive}</span><br/>
     <span className="text-sm text-stone-500">/{r.slug} · {r.address||'—'} · 📞 {r.phone||'—'} · {t.joined} {new Date(r.createdAt).toLocaleDateString('en-IN')}</span><br/>
     <span className="text-sm">👑 {t.owner}: <b>{r.owner?.name||'—'}</b> · {r.owner?.email||'—'}</span><br/>
     <span className="text-sm">⭐ {t[r.plan]||r.plan}{r.planExpiresAt?' · '+t.validTill+' '+new Date(r.planExpiresAt).toLocaleDateString('en-IN')+(new Date(r.planExpiresAt).getTime()<=Date.now()?' 🔴 '+t.expired:''):''}</span><br/>
     <span className="text-sm text-stone-600">{r._count.orders} {t.orders} · {r._count.users} {t.users} · {r._count.items} {t.items} · {r._count.tables} {t.tables} · {t.revenue} {inr(r.revenue||0)}{r.lastOrderAt?' · '+t.lastOrder+' '+new Date(r.lastOrderAt).toLocaleString('en-IN'):''}</span></span>
     <span className="flex gap-2 flex-wrap"><select className="input !w-auto" value={r.plan} onChange={async e=>{await api(`/admin/restaurants/${r.id}`,{method:'PATCH',body:{plan:e.target.value}},token);load();}}><option value="trial" disabled={!!r.trialUsedAt&&r.plan!=='trial'}>{t.trial} ₹0 · 15 {t.days}</option><option value="free">{t.free}</option><option value="monthly">{t.monthly} ₹999/{t.month}</option><option value="yearly">{t.yearly} ₹7,500/{t.year}</option></select>
     <button className="btn2 !py-1 text-sm" onClick={async()=>{await api(`/admin/restaurants/${r.id}`,{method:'PATCH',body:{subscriptionStatus:r.subscriptionStatus==='active'?'paused':'active'}},token);load();}}>{r.subscriptionStatus==='active'?t.deactivate:t.activate}</button>
     <button className="btn2 !py-1 text-sm" onClick={async()=>setAdminDetail(adminDetail?.id===r.id?null:await api(`/admin/restaurants/${r.id}`,{},token))}>{t.details}</button>
     <button className="btn2 !py-1 text-sm" onClick={async()=>{const pw=prompt(`${t.resetOwnerPassword} (${r.owner?.email})`);if(pw===null)return;const d=await api(`/admin/restaurants/${r.id}/reset-owner-password`,{method:'POST',body:pw?{password:pw}:{}},token);setMsg(`${t.passwordReset} ✓ ${d.ownerEmail}${d.temporaryPassword?' · '+t.temporary+': '+d.temporaryPassword:''}`);}}>🔑 {t.resetOwnerPassword}</button></span></div>
     {adminDetail?.id===r.id&&<div className="mt-3 border-t border-orange-100 pt-3 text-sm"><b>{t.users}:</b>{adminDetail.users?.map((u:any)=><p key={u.id}>• {u.name} · {u.email} <span className="badge">{roleName(t,u.role)}</span></p>)}
     <b className="block mt-2">🧾 {t.paymentHistory}:</b>{(adminDetail.subscriptionPayments||[]).map((pay:any)=><p key={pay.id}>• {new Date(pay.createdAt).toLocaleString('en-IN')} · {t[pay.plan]||pay.plan} · {inr(pay.amount)} · {pay.method} · {pay.status}{pay.periodEnd?' · '+t.validTill+' '+new Date(pay.periodEnd).toLocaleDateString('en-IN'):''}{pay.note?' · '+pay.note:''}</p>)}</div>}
    </div>)}</>}
  </main></div>);
}
function PublicMenu({slug,table,t,lang,setLang}:any){
 const [data,setData]=useState<any>(null),[cart,setCart]=useState<any>({}),[name,setName]=useState(''),[phone,setPhone]=useState(''),[placed,setPlaced]=useState<any>(null),[err,setErr]=useState(''),[placing,setPlacing]=useState(false);
 const keyRef=useRef({sig:'',key:''});const requestIdFor=(sig:string)=>{if(keyRef.current.sig!==sig)keyRef.current={sig,key:newRequestId()};return keyRef.current.key;};
 useEffect(()=>{api(`/public/menu/${slug}`).then(d=>{setData(d);idbSet('menu:'+slug,d);}).catch(e=>setErr(e.message));},[]);
 useEffect(()=>{if(!placed)return;const s=io({transports:['websocket','polling']});s.on('connect',()=>s.emit('joinOrder',placed.id));const upd=(o:any)=>{if(o.id===placed.id&&!o.deleted)setPlaced((p:any)=>({...p,...o}));};s.on('order:status',upd);s.on('bill:requested',upd);s.on('payment:completed',upd);s.on('payment:partial',upd);return()=>{s.disconnect();};},[placed?.id]);
 const total=useMemo(()=>Object.values(cart).reduce((s:number,c:any)=>s+c.price*c.qty,0),[cart]);
 if(err)return<div className="p-8 text-center">❌ {err}</div>; if(!data)return<div className="p-8 text-center">{t.loadingMenu}</div>;
 const add=(item:any,d:number)=>setCart((c:any)=>{const cur=c[item.id]||{...item,qty:0};const qty=Math.max(0,cur.qty+d);const n={...c,[item.id]:{...cur,qty}};if(!qty)delete n[item.id];return n;});
 return(<div className="max-w-2xl mx-auto p-4 pb-32">
  <header className="hero text-white rounded-[2rem] p-6 mb-4 shadow-2xl"><div className="flex justify-between gap-2"><h1 className="text-3xl font-black">🍽️ {data.restaurant.name}</h1><LangBar lang={lang} setLang={setLang} light/></div>
  <p>{data.restaurant.address}</p><p className="inline-block glass rounded-full px-4 py-1 font-black mt-2">🪑 {t.table.toUpperCase()} {table}</p></header>
  {placed&&<div className="card !bg-green-50 mb-4"><b>✅ {t.orderPlacedTable} {placed.tableNo}</b> {t.status}: <span className="badge">{statusName(t,placed.status)}</span> · {placed.invoiceNo} · {inr(placed.total)}
   {placed.amountPaid>0&&<span> · {t.amountPaid} {inr(placed.amountPaid)} · {t.balanceDue} {inr(placed.balanceDue??placed.total-placed.amountPaid)}</span>}
   {placed.paymentStatus==='paid'?<span className="badge ml-2">✅ {t.paid}</span>:placed.billStatus==='requested'
     ?<span className="badge !bg-amber-200 ml-2">🧾 {t.billRequested}</span>
     :<button className="btn !py-1 !px-3 text-sm ml-2" onClick={async()=>{try{const o=await api(`/public/orders/${placed.id}/request-bill`,{method:'POST',body:{}});setPlaced((p:any)=>({...p,...o}));}catch(e:any){setErr(e.message);}}}>🧾 {t.requestBill}</button>}</div>}
  {data.categories.filter((c:any)=>c.items.length).map((c:any)=><section key={c.id} className="mb-5"><h2 className="text-xl font-black mb-2">{catName(t,c.name)}</h2>
   {c.items.map((i:any)=><div key={i.id} className="card mb-2 flex gap-3 items-center">{i.imageUrl&&<img src={i.imageUrl} loading="lazy" className="w-16 h-16 object-cover rounded-xl"/>}
   <div className="flex-1"><b>{i.veg?'🟢':'🔴'} {i.name}</b><p className="text-sm text-stone-500">{i.description}</p><b className="text-orange-600">{inr(i.price)}</b></div>
   <div className="flex items-center gap-2"><button className="btn2 !px-3" onClick={()=>add(i,-1)}>−</button><b>{cart[i.id]?.qty||0}</b><button className="btn !px-3" onClick={()=>add(i,1)}>+</button></div></div>)}</section>)}
  <div className="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur border-t p-4 shadow-2xl"><div className="max-w-2xl mx-auto flex gap-2 flex-wrap">
   <input className="input !w-36" placeholder={t.yourName} value={name} onChange={e=>setName(e.target.value)}/><input className="input !w-36" placeholder={t.phone} value={phone} onChange={e=>setPhone(e.target.value)}/>
   <button className="btn flex-1" disabled={!total||placing} onClick={async()=>{if(placing)return;setPlacing(true);try{const items=Object.values(cart).map((c:any)=>({menuItemId:c.id,qty:c.qty}));
     const o=await api('/public/orders',{method:'POST',body:{slug,tableNo:table,customerName:name||'Guest',customerPhone:phone,requestId:requestIdFor(JSON.stringify([table,items])),items}});
     keyRef.current={sig:'',key:''};setPlaced(o);setCart({});}catch(e:any){setErr(e.message);}finally{setPlacing(false);}}}>{t.placeOrder} · {t.table} {table} · {t.total} {inr(total)}</button>
  </div></div></div>);
}
