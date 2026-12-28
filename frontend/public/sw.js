const C='smartrestro-v3';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['/','/manifest.webmanifest'])));});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const url=new URL(e.request.url);
  // NEVER intercept cross-origin requests/navigations (wa.me WhatsApp bill,
  // Razorpay): turning them into a fetch breaks iOS universal links, so
  // WhatsApp never opens. Let the browser handle them natively.
  if(e.request.method!=='GET'||url.origin!==self.location.origin)return;
  if(url.pathname.startsWith('/api/')||url.pathname.startsWith('/socket.io/'))return;
  if(url.pathname.startsWith('/assets/')){ // hashed immutable assets: cache-first (fast repeat loads)
    e.respondWith(caches.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{const c=r.clone();caches.open(C).then(x=>x.put(e.request,c));return r;})));
    return;
  }
  e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(C).then(x=>x.put(e.request,c));return r;}).catch(()=>caches.match(e.request).then(hit=>hit||caches.match('/'))));
});
