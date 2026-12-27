// Service worker：讓頁面可以「加到主畫面」並在離線時開啟。
// - 自己的檔案（index.html 等）：網路優先，失敗才用快取 → 更新後重新整理就會拿到新版
// - jsDelivr 上的 Chart.js（版本已固定）：快取優先
// - 幣價、匯率、TradingView 等 API：不攔截，由頁面自己處理失敗（會顯示上次成功的價格）
const CACHE = 'crypto-pie-v10';
const SHELL = [
  './', './index.html', './app.css', './lock.js', './calc.js', './app.js', './import.js', './tx-tools.js', './accounts.js', './analysis.js', './overview.js', './insight.js', './kline.js', './plan.js', './manifest.webmanifest',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
  'https://cdn.jsdelivr.net/npm/chart.js@4.6.3',
  'https://cdn.jsdelivr.net/npm/chartjs-plugin-datalabels@2.2.0'
];

self.addEventListener('install', e=>{
  e.waitUntil(
    caches.open(CACHE)
      // 個別加入：其中一個失敗（例如 CDN 暫時連不上）不會讓整個安裝失敗
      .then(c=>Promise.all(SHELL.map(u=>c.add(u).catch(err=>console.warn('預先快取失敗', u, err)))))
      .then(()=>self.skipWaiting())
  );
});

self.addEventListener('activate', e=>{
  e.waitUntil(
    caches.keys()
      .then(keys=>Promise.all(keys.filter(k=>k !== CACHE).map(k=>caches.delete(k))))
      .then(()=>self.clients.claim())
  );
});

self.addEventListener('fetch', e=>{
  const req = e.request;
  if(req.method !== 'GET') return;
  const url = new URL(req.url);

  if(url.origin === self.location.origin){
    e.respondWith(
      fetch(req).then(res=>{
        if(res.ok){ const copy = res.clone(); caches.open(CACHE).then(c=>c.put(req, copy)); }
        return res;
      }).catch(async ()=>{
        const hit = await caches.match(req, {ignoreSearch: true});
        if(hit) return hit;
        if(req.mode === 'navigate') return caches.match('./index.html');
        return Response.error();
      })
    );
    return;
  }

  if(url.hostname === 'cdn.jsdelivr.net'){
    e.respondWith(
      caches.match(req.url).then(hit=>hit || fetch(req).then(res=>{
        if(res.ok || res.type === 'opaque'){ const copy = res.clone(); caches.open(CACHE).then(c=>c.put(req.url, copy)); }
        return res;
      }))
    );
  }
});
