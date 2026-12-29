// 上鎖保護的瀏覽器測試：啟用與加密、Face ID（用 Chrome 的虛擬驗證器跑真正的 WebAuthn PRF）、錯誤密碼、自動上鎖、
// 隱藏金額、加密備份、停用與清除、多分頁、舊版網頁保護、Worker 同步。
//   node tests/browser-lock.js          SHOTS=資料夾 另外存截圖
//   --part=1（啟用、上鎖、自動上鎖、Worker）／--part=2（隱藏金額、備份、管理、停用、清除）可以分開同時跑；不加就依序全部跑
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');

const PART = (process.argv.find(a=>a.startsWith('--part=')) || '').slice(7), part = n => !PART || PART === String(n);

runSuite(async ({ORIGIN, send, ev, navigate, check, assert, eqv, sleep})=>{
  // 上鎖會重新載入頁面：載入途中的錯誤（元素還不存在、執行環境被換掉）當成條件還沒成立
  const waitFor = async (expr, ms = 10000) => { for(const end = Date.now() + ms; Date.now() < end; await sleep(100)){ try{ if(await ev(expr)) return true; }catch(e){} } return false; };
  const PASS = 'correct-horse-9', URL_ = ORIGIN + '/index.html';
  const shot = async name => { if(!process.env.SHOTS) return; await sleep(400); const r = await send('Page.captureScreenshot', {format: 'png'}); fs.writeFileSync(path.join(process.env.SHOTS, 'lock-' + name + '.png'), Buffer.from(r.result.data, 'base64')); };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const click = sel => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const fill = (sel, v) => ev(`(()=>{ const i = document.querySelector(${JSON.stringify(sel)}); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  const dlgErr = () => ev(`(document.querySelector('dialog[open] .dlg-err') || {}).textContent || ''`);
  const dlgTitle = t => waitFor(`!!document.querySelector('dialog[open] h3') && document.querySelector('dialog[open] h3').textContent.includes(${JSON.stringify(t)})`);
  const ok = () => click('dialog[open] [type=submit]'), cancel = () => click('dialog[open] [data-cancel]');
  const GATE = `!!document.getElementById('lock-form') && !document.getElementById('lock-form').hidden && document.documentElement.classList.contains('locked')`;
  const READY = `typeof initialized !== 'undefined' && initialized && !document.documentElement.classList.contains('locked')`;
  const gate = async () => assert(await waitFor(GATE, 15000), '沒有出現解鎖畫面');
  const ready = async () => assert(await waitFor(READY, 15000), '沒有解鎖完成：' + await ev(`document.getElementById('lock-msg').textContent`));
  const unlock = async (p = PASS) => { await fill('#lock-pass', p); await click('#lock-submit'); };
  // 頁面上看得到的文字（鎖定時應該只有鎖定卡片）
  const visible = () => ev(`(()=>{ const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), out = []; while(w.nextNode()){ const n = w.currentNode, p = n.parentElement; if(!/SCRIPT|STYLE/.test(p.tagName) && n.data.trim() && p.checkVisibility({visibilityProperty: true})) out.push(n.data.trim()); } return out.join('|'); })()`);
  // localStorage 與 IndexedDB 的全部內容（密文轉成 latin1 一起找）
  const dump = () => ev(`(async()=>{ let s = JSON.stringify(Object.entries(localStorage)); const db = await new Promise((r, j)=>{ const q = indexedDB.open('crypto-pie'); q.onsuccess = ()=>r(q.result); q.onerror = ()=>j(q.error); });
    const keys = {}; for(const n of db.objectStoreNames) await new Promise(r=>{ keys[n] = []; const q = db.transaction(n).objectStore(n).openCursor(); q.onsuccess = ()=>{ const c = q.result; if(!c) return r(); keys[n].push(c.key); const v = c.value; s += c.key + (typeof v === 'string' ? v : v.ct instanceof Uint8Array ? new TextDecoder('latin1').decode(v.ct) : JSON.stringify(v)); c.continue(); }; }); db.close(); return {s, keys, ls: Object.keys(localStorage)}; })()`);
  const SECRETS = ['0.123456', '機密組合', '機密備註', 'solana', 'worker-secret-0123456789', '123456:TELEGRAMTOKEN', 'gho_secretsync', 'my-rpc-key', '備註交易'];
  const state = () => ev(`JSON.stringify([portfolios, priceAlerts, floors, execLog, dcaPlans, workerCfg.url, workerCfg.secret, pushCfg, syncCfg, solRpc, getHistory().filter(h=>h.date < localDateStr())])`);
  const hide = on => ev(`(()=>{ Object.defineProperty(document, 'hidden', {configurable: true, get: ()=>${on}}); document.dispatchEvent(new Event('visibilitychange')); })()`);

  await size(1200, 900);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    S('portfolios', [{id: 'p1', name: '機密組合', cryptos: ['bitcoin', 'solana', 'tether'], holding: {bitcoin: 0.123456, tether: 1000}, cost: {bitcoin: 1000000}, target: {bitcoin: 60, solana: 30, tether: 10},
      txs: [{id: 't1', date: '2024-01-01', coin: 'solana', type: 'buy', qty: 33, price: 3000, fee: 10, note: '備註交易'}]}]);
    S('last_prices', {bitcoin: {usd: 60000, twd: 1950000, chg24: 1, ts: now}, solana: {usd: 100, twd: 3250, chg24: 3, ts: now}, tether: {usd: 1, twd: 32.5, chg24: 0, ts: now}});
    S('usd2twdCache', {rate: 32.5, ts: now});
    S('price_alerts', [{id: 'a1', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 90000, active: true, triggeredAt: null, note: '機密備註', act: 'sell', pct: 25}]);
    S('coin_floors', {bitcoin: {mode: 'qty', qty: 0.05, at: 1}});
    S('exec_log', [{id: 'e1', alert: 'a1', coin: 'bitcoin', side: 'sell', qty: 0.01, usd: 60000, twd: 1950000, at: now, pf: 'p1', base: 0.123456, cost: 1000000}]);
    S('worker_cfg', {url: 'https://worker.example.workers.dev', secret: 'worker-secret-0123456789', ok: true, v: 5});
    S('push_cfg', {tgToken: '123456:TELEGRAMTOKEN_abcdefghijk', tgChat: '42', alerts: true});
    S('sync_cfg', {token: 'gho_secretsync', gist: '', pass: 'x', auto: false}); S('sol_rpc', 'https://rpc.example/my-rpc-key'); S('extra_coin_info', {}); S('holding', {solana: 1});
    const h = []; for(let i = 20; i >= 1; i--){ const d = new Date(now - i * 864e5), k = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); h.push({date: k, value: 10000 + i * 37, twd: (10000 + i * 37) * 32.5}); }
    S('asset_history', h); })()`);
  // 假的 Worker／Telegram：記下送出的內容（存 sessionStorage，重新載入後還在）
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `(()=>{ const real = window.fetch; window.fetch = async (u, o)=>{ u = String(u && u.url || u);
    if(u.includes('worker.example')){ const l = JSON.parse(sessionStorage.w || '[]'); l.push([u.split('/').pop(), o && o.body || '']); sessionStorage.w = JSON.stringify(l); return new Response(JSON.stringify(u.endsWith('/state') ? {fired: {}, lastRun: Date.now()} : u.endsWith('/test') ? {res: [['Telegram', true, '已送出']]} : u.endsWith('/run') ? {priced: 3} : {alerts: 1, coins: 3, v: 5})); }
    if(u.includes('api.telegram.org')){ sessionStorage.tg = String(o.body); return new Response('{"ok":true}'); }
    return real(u, o); }; })()`});
  await navigate(URL_);
  await sleep(500);
  const before = await state();
  let cfgBefore;

  if(part(1)) console.log('沒有啟用時');
  if(part(1))
  await check('照舊以明文存取、沒有鎖定畫面，按「上鎖」帶到設定；沒有生物辨識時說明只用密碼', async ()=>{
    eqv(await ev(`[STORE.locked(), document.getElementById('lock-screen').hidden, document.getElementById('settings-panel').hidden]`), [false, true, true]);
    await click('#lock-btn');
    eqv(await ev(`[document.getElementById('settings-panel').hidden, document.getElementById('lock-on').checked]`), [false, false]);
    cfgBefore = await ev(`JSON.stringify(buildWorkerConfig())`);
    assert((await dump()).s.includes('機密組合'));
  });

  console.log('啟用');
  const auth = async prf => (await send('WebAuthn.addVirtualAuthenticator', {options: {protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: prf, isUserVerified: true, automaticPresenceSimulation: true}})).result.authenticatorId;
  await send('WebAuthn.enable');
  let authId = await auth(true);
  if(part(1)) await check('密碼太短、兩次不同、沒勾選都不能啟用；有強度提示', async ()=>{
    await navigate(URL_); await sleep(300);
    await click('#lock-btn'); await click('#lock-on');
    await fill('dialog[open] [name=p1]', '12345'); await ok(); assert((await dlgErr()).includes('至少要 6 位'));
    await fill('dialog[open] [name=p1]', '123456'); assert((await ev(`document.querySelector('.pass-hint').textContent`)).includes('很弱'));
    await fill('dialog[open] [name=p1]', PASS); await fill('dialog[open] [name=p2]', 'x'); await ok(); assert((await dlgErr()).includes('不一樣'));
    await fill('dialog[open] [name=p2]', PASS); await ok(); assert((await dlgErr()).includes('請先勾選'));
    await shot('enable');
    await cancel(); await sleep(50);
    eqv(await ev(`[document.getElementById('lock-on').checked, STORE.locked()]`), [false, false]);
  });
  if(!part(1)){ await navigate(URL_); await sleep(300); await ev(`toggleSettings(true)`); }
  await check('設定密碼並註冊生物辨識；全部資料變成密文、沒有明文殘留', async ()=>{
    await click('#lock-on');
    await fill('dialog[open] [name=p1]', PASS); await fill('dialog[open] [name=p2]', PASS); await ev(`document.querySelector('dialog[open] [name=ack]').checked = true`); await ok();
    assert(await dlgTitle('快速解鎖'), '沒有進到生物辨識步驟：' + await dlgErr());
    await ok();
    assert(await dlgTitle('已啟用'), await dlgErr());
    assert((await ev(`document.querySelector('dialog[open]').textContent`)).includes('已設定完成'));
    await cancel();
    eqv(await ev(`[STORE.locked(), !!STORE.lockMeta().bio, STORE.lockMeta().idle, STORE.lockMeta().bg, STORE.lockMeta().pass.iter]`), [true, true, 5, 'now', 600000]);
    assert(await ev(`STORE.flush()`));
    const d = await dump();
    eqv(SECRETS.filter(x=>d.s.includes(x)), [], '明文殘留：'); assert(!d.s.includes(PASS), '密碼外洩');
    eqv(d.keys.kv.filter(k=>!['lock_meta', 'cg_coins_list', 'btc_history', 'fx_hist'].includes(k)), [], 'kv 殘留：');
    eqv(await state(), before, '資料改變：');
    await shot('settings');
  });
  if(part(1)){
  await check('啟用後的修改也是加密寫入', async ()=>{
    await ev(`(()=>{ priceAlerts[0].note = '新的機密備註'; savePriceAlerts(); exchProxy = 'x'; saveRaw('exch_proxy', 'https://proxy.example/zzz'); })()`);
    assert(await ev(`STORE.flush()`));
    const d = await dump();
    assert(!d.s.includes('新的機密備註') && !d.s.includes('proxy.example'), '寫入明文'); assert(d.keys.enc.includes('exch_proxy'));
    await ev(`(()=>{ priceAlerts[0].note = '機密備註'; savePriceAlerts(); exchProxy = ''; saveRaw('exch_proxy', ''); })()`);
  });

  console.log('上鎖與解鎖');
  await check('手動上鎖：立刻蓋住，重新載入後記憶體沒有資料；標題與畫面沒有數字', async ()=>{
    eqv(await ev(`(()=>{ onLockButton(); return [document.documentElement.classList.contains('locked'), getComputedStyle(document.querySelector('.container')).visibility]; })()`), [true, 'hidden']);
    assert(await waitFor(`typeof portfolios === 'undefined'`, 15000), '沒有清掉記憶體'); await gate();
    const t = await visible();
    assert(/已上鎖/.test(t) && !/\d/.test(t) && !/BTC|SOL|機密/.test(t), t);
    eqv(await ev(`[typeof portfolios, /\\d/.test(document.title), document.querySelectorAll('#asset-table tbody tr').length, STORE.ready]`), ['undefined', false, 0, false]);
    await shot('gate');
  });
  await check('重新整理後仍然上鎖；鎖定時儲存空間只有密文', async ()=>{
    await navigate(URL_, GATE);
    const d = await dump(); eqv(SECRETS.filter(x=>d.s.includes(x)), [], '明文：');
    eqv(await ev(`typeof portfolios`), 'undefined');
  });
  await check('生物辨識解鎖（WebAuthn PRF），資料完整', async ()=>{
    await click('#lock-bio'); await ready();
    eqv(await state(), before);
    assert((await ev(`document.getElementById('kpi-grid').textContent`)).includes('NT$'));
  });
  await check('錯誤密碼：不解鎖，第 3 次起要等，重新整理也不能跳過；等完可以用正確密碼解鎖', async ()=>{
    await ev(`void lockNow()`); await sleep(300); await gate();
    for(let i = 1; i <= 3; i++){ await unlock('wrong-pass-' + i); assert(await waitFor(`JSON.parse(localStorage.lock_fail || '{}').n === ${i}`)); await waitFor(`document.getElementById('lock-pass').value === ''`); }
    assert(await waitFor(`/請等 \\d+ 秒/.test(document.getElementById('lock-msg').textContent)`)); eqv(await ev(`[document.getElementById('lock-submit').disabled, typeof portfolios]`), [true, 'undefined']);
    await ev(`localStorage.setItem('lock_fail', JSON.stringify({n: 4, until: Date.now() + 10000}))`); // 第 4 次：等 10 秒，讓慢的機器也來得及檢查
    await navigate(URL_, GATE);
    eqv(await ev(`document.getElementById('lock-submit').disabled`), true);
    assert(await waitFor(`!document.getElementById('lock-submit').disabled`, 14000));
    await unlock(); await ready();
    eqv(await state(), before); eqv(await ev(`localStorage.getItem('lock_fail')`), null);
  });

  console.log('自動上鎖');
  await check('切到背景立即遮住並上鎖', async ()=>{
    await hide(true); eqv(await ev(`document.documentElement.classList.contains('locked')`), true);
    assert(await waitFor(`typeof portfolios === 'undefined'`, 15000)); await gate(); await unlock(); await ready();
  });
  await check('正在選檔案時切到背景只遮住，回來可以繼續', async ()=>{
    await ev(`(()=>{ const i = document.getElementById('import-input'); i.addEventListener('click', e=>e.preventDefault(), {once: true}); i.click(); })()`);
    await hide(true); eqv(await ev(`document.documentElement.classList.contains('locked')`), true); await sleep(500);
    await hide(false); eqv(await ev(`[typeof portfolios, document.documentElement.classList.contains('locked')]`), ['object', false]);
  });
  await check('改成閒置才上鎖：背景只遮住；閒置時間到自動上鎖', async ()=>{
    await ev(`saveLockOpts({bg: 'idle', idle: 1})`); eqv(await ev(`[STORE.lockMeta().bg, STORE.lockMeta().idle]`), ['idle', 1]);
    await hide(true); await sleep(400); eqv(await ev(`[typeof portfolios, document.documentElement.classList.contains('locked')]`), ['object', true]);
    await hide(false); eqv(await ev(`document.documentElement.classList.contains('locked')`), false);
    await ev(`lockActiveAt = Date.now() - 61000`);
    assert(await waitFor(`typeof portfolios === 'undefined'`, 15000), '閒置沒有上鎖'); await gate(); await unlock(); await ready();
    eqv(await ev(`[STORE.lockMeta().bg, STORE.lockMeta().idle]`), ['idle', 1], '設定沒有保存');
    await ev(`saveLockOpts({bg: 'now', idle: 5})`);
  });

  console.log('Worker 與推播');
  await check('送到 Worker 的內容和啟用前相同；上鎖前會先送出剛改的提醒；測試推播正常', async ()=>{
    eqv(JSON.parse(await ev(`JSON.stringify(buildWorkerConfig())`)), JSON.parse(cfgBefore));
    await ev(`(()=>{ sessionStorage.w = '[]'; priceAlerts[0].value = 91000; savePriceAlerts(); onLockButton(); })()`);
    await sleep(300); await gate();
    const sent = await ev(`sessionStorage.w`); assert(sent.includes('config') && sent.includes('91000'), '上鎖前沒有送出提醒：' + sent.slice(0, 200));
    await click('#lock-bio'); await ready();
    await ev(`(()=>{ priceAlerts[0].value = 90000; savePriceAlerts(); })()`);
    const st = await ev(`testWorker().then(()=>document.getElementById('worker-status').textContent)`); assert(st.includes('Telegram 已送出'), st);
    await ev(`testPush()`); assert((await ev(`sessionStorage.tg || ''`)).includes('chat_id=42'), 'Telegram 測試訊息');
    eqv(await state(), before);
  });

  }
  if(!part(2)) return;
  console.log('隱藏金額');
  await check('金額與數量顯示 •••，狀態記住；百分比預設保留', async ()=>{
    await click('#privacy-toggle');
    let t = await ev(`document.getElementById('pane-assets').innerText`); assert(t.includes('•••') && /\d%/.test(t) && !/0\.123456|240,739/.test(t), t.slice(0, 300));
    await navigate(URL_, GATE); await unlock(); await ready();
    eqv(await ev(`privacyOn`), true);
  });
  await check('選擇連百分比一起隱藏：資料裡的百分比全部遮住，重畫也一樣；關掉後還原', async ()=>{
    await click('#privacy-pct'); await sleep(100);
    const left = `(()=>{ const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), out = []; while(w.nextNode()){ const n = w.currentNode; if(!pctStatic.has(n) && !/SCRIPT|STYLE|OPTION/.test(n.parentNode.tagName) && (/\\d\\s*%/.test(n.data) || (/^\\s*%/.test(n.data) && n.previousSibling && /\\d\\s*$/.test(n.previousSibling.textContent)))) out.push(n.data.trim()); } return out; })()`;
    eqv(await ev(left), []);
    for(const x of ['tx', 'hist', 'analysis', 'alerts', 'assets']){ await ev(`setTab('${x}')`); await ev(`renderAll(lastPrices)`); await sleep(200); eqv(await ev(left), [], x + '：'); }
    assert((await ev(`pieChart.config._config.options.plugins.datalabels.formatter(pieChart.data.datasets[0].data[0], {chart: {data: pieChart.data}, dataIndex: 0})`)).endsWith('•••%'), '圓餅圖標籤');
    await shot('hidden');
    await click('#privacy-pct'); assert(/\d%/.test(await ev(`document.getElementById('pane-assets').innerText`)), '百分比沒有還原');
    await click('#privacy-pct'); await click('#privacy-toggle');
    const t = await ev(`document.getElementById('pane-assets').innerText`); assert(!t.includes('•••') && /\d%/.test(t), '關掉隱藏後沒有還原');
    await click('#privacy-pct');
  });

  console.log('備份與管理');
  await check('匯出預設加密，內容解得開；未加密要另外確認；加密備份可以匯入', async ()=>{
    await ev(`(()=>{ window.__dl = []; window.downloadBlob = (n, b)=>window.__dl.push([n, b]); })()`);
    await ev(`exportData()`); await fill('dialog[open] [name=p1]', 'backup-pass'); await fill('dialog[open] [name=p2]', 'backup-pass'); await ok();
    assert(await waitFor(`window.__dl.length === 1`));
    const [n, txt] = await ev(`window.__dl[0][1].text().then(t=>[window.__dl[0][0], t])`); assert(/^crypto-pie-backup-\d{4}-\d\d-\d\d\.json$/.test(n) && !/機密|solana/.test(txt));
    eqv(await ev(`LOCK.decryptBackup(JSON.parse(${JSON.stringify(txt)}), 'backup-pass').then(o=>o.portfolios[0].name)`), '機密組合');
    await ev(`exportData()`); await click('dialog[open] [data-i="1"]'); assert(await dlgTitle('未加密')); eqv(await ev(`window.__dl.length`), 1); await cancel();
    await ev(`(()=>{ portfolios[0].name = '改掉'; importData({target: {files: [new Blob([${JSON.stringify(txt)}])], value: ''}}); })()`);
    assert(await dlgTitle('匯入加密備份')); await fill('dialog[open] [name=p]', 'nope'); await ok(); assert(await waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes('解不開')`));
    await fill('dialog[open] [name=p]', 'backup-pass'); await ok(); assert(await dlgTitle('匯入備份？')); await ok(); assert(await waitFor(`portfolios[0].name === '機密組合'`)); eqv(await state(), before);
  });
  await check('變更密碼：舊的失效、新的有效，生物辨識照常', async ()=>{
    await ev(`openPassChange()`); await fill('dialog[open] [name=cur]', 'wrong'); await fill('dialog[open] [name=p1]', '294716'); await fill('dialog[open] [name=p2]', '294716'); await ok();
    assert(await waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes('不對')`));
    await fill('dialog[open] [name=cur]', PASS); await ok(); assert(await waitFor(`!document.querySelector('dialog[open]')`));
    await ev(`void lockNow()`); await sleep(300); await gate();
    await unlock(); assert(await waitFor(`document.getElementById('lock-msg').textContent.includes('密碼不對')`));
    await unlock('294716'); await ready(); await ev(`void lockNow()`); await sleep(300); await gate(); await click('#lock-bio'); await ready();
  });
  await check('IndexedDB 寫入失敗：密文改存 localStorage，重新載入後仍是最新資料', async ()=>{
    await ev(`(()=>{ const real = IDBDatabase.prototype.transaction; IDBDatabase.prototype.transaction = function(s, m){ if(m === 'readwrite') throw new Error('測試：寫入失敗'); return real.call(this, s, m); }; priceAlerts[0].note = '斷線時的機密'; savePriceAlerts(); })()`);
    assert(await ev(`STORE.flush()`)); const ls = await ev(`JSON.stringify(Object.entries(localStorage))`); assert(ls.includes('cpenc:price_alerts') && !ls.includes('斷線時的機密'));
    await navigate(URL_, GATE); await unlock('294716'); await ready();
    eqv(await ev(`[priceAlerts[0].note, localStorage.getItem('cpenc:price_alerts')]`), ['斷線時的機密', null]);
    await ev(`(()=>{ priceAlerts[0].note = '機密備註'; savePriceAlerts(); return STORE.flush(); })()`);
  });
  await check('舊版網頁打不開加密後的資料庫（不會用空資料覆蓋）', async ()=>{
    eqv(await ev(`new Promise(r=>{ const q = indexedDB.open('crypto-pie', 1); q.onsuccess = ()=>r('opened'); q.onerror = ()=>r(q.error.name); })`), 'VersionError');
  });
  await check('手機版與深色模式：鎖定畫面、設定都沒有橫向溢出', async ()=>{
    await size(390, 844, true); await ev(`toggleTheme()`); await ev(`toggleSettings(true)`); await ev(`document.getElementById('lock-panel').scrollIntoView()`);
    assert(await ev(`document.documentElement.scrollWidth <= innerWidth`), '設定溢出'); await shot('mobile-settings');
    await ev(`openLockDisable()`); assert(await ev(`document.querySelector('dialog[open]').getBoundingClientRect().right <= innerWidth`)); await shot('mobile-dialog'); await cancel();
    await ev(`void lockNow()`); await sleep(300); await gate(); assert(await ev(`document.documentElement.scrollWidth <= innerWidth`)); await shot('mobile-gate');
    await click('#lock-forgot'); assert(await ev(`document.querySelector('dialog[open]').checkVisibility({visibilityProperty: true})`), '忘記密碼視窗看不到'); await shot('mobile-forgot'); await cancel();
    await click('#lock-bio'); await ready(); await ev(`toggleTheme()`); await size(1200, 900);
  });
  // 會用完虛擬驗證器的重試次數，所以放在最後一個需要生物辨識的測試之後
  await check('生物辨識失敗：說明原因，仍可用密碼', async ()=>{
    await send('WebAuthn.setUserVerified', {authenticatorId: authId, isUserVerified: false});
    await ev(`void lockNow()`); await sleep(300); await gate();
    await click('#lock-bio'); assert(await waitFor(`document.getElementById('lock-msg').textContent.includes('改用解鎖密碼')`, 65000));
    await unlock('294716'); await ready();
  });
  await check('停用要輸入正確密碼；停用後資料完整回到原本的位置', async ()=>{
    await ev(`toggleSettings(true)`); await click('#lock-on'); assert(await dlgTitle('停用')); await fill('dialog[open] [name=cur]', 'wrong'); await ok();
    assert(await waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes('不對')`)); eqv(await ev(`STORE.locked()`), true);
    await fill('dialog[open] [name=cur]', '294716'); await ok(); assert(await waitFor(`!STORE.locked() && !document.querySelector('dialog[open]')`));
    await navigate(URL_); await sleep(300);
    eqv(await state(), before); const d = await dump(); eqv([d.keys.enc.length, d.keys.kv.includes('portfolios'), d.keys.kv.includes('lock_meta'), d.ls.includes('price_alerts'), d.ls.includes('lock_on')], [0, true, false, true, false]);
    eqv(await ev(`window.__alerts.filter(x=>x.startsWith('confirm'))`), []);
  });
  await check('裝置不支援 PRF：退回密碼並說明；其他開著的分頁跟著上鎖', async ()=>{
    await send('WebAuthn.removeVirtualAuthenticator', {authenticatorId: authId}); authId = await auth(false);
    await navigate(URL_); await sleep(300);
    // 用同網域的 iframe 當作另一個開著的分頁
    await ev(`(()=>{ const f = document.createElement('iframe'); f.id = 'tab2'; f.src = '/index.html'; document.body.appendChild(f); })()`);
    const tab2 = x => `document.getElementById('tab2').contentWindow.eval(${JSON.stringify(x)})`;
    assert(await waitFor(tab2(READY), 15000), '第二個分頁沒有載入');
    await click('#lock-btn'); await click('#lock-on');
    await fill('dialog[open] [name=p1]', PASS); await fill('dialog[open] [name=p2]', PASS); await ev(`document.querySelector('dialog[open] [name=ack]').checked = true`); await ok();
    assert(await dlgTitle('快速解鎖')); await ok(); assert(await dlgTitle('已啟用')); assert((await ev(`document.querySelector('dialog[open]').textContent`)).includes('不支援 PRF')); await cancel();
    assert((await ev(`document.getElementById('lock-bio-state').textContent`)).includes('每次用解鎖密碼'));
    assert(await waitFor(tab2(GATE + ` && typeof portfolios === 'undefined'`), 15000), '第二個分頁沒有上鎖');
    const d2 = await dump(); eqv(SECRETS.filter(x=>d2.s.includes(x)), [], '第二個分頁寫回明文：');
    await ev(`void lockNow()`); await sleep(300); await gate(); eqv(await ev(`[document.getElementById('lock-bio').hidden, document.getElementById('lock-nobio').hidden]`), [true, false]);
  });
  await check('忘記密碼：要輸入「清除」才會清掉；清除後是全新狀態', async ()=>{
    await click('#lock-forgot'); await ok(); assert((await dlgErr()).includes('清除')); assert((await dump()).keys.enc.includes('portfolios'));
    await fill('dialog[open] [name=word]', '清除'); await ok(); await sleep(500); await ready();
    eqv(await ev(`[STORE.locked(), portfolios[0].name, priceAlerts.length, workerCfg.url]`), [false, '我的資產', 0, '']);
  });
}, 'localhost');
