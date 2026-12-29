// 加密備份的瀏覽器測試：上鎖後只有密文、匯出、設定頁匯入、解鎖畫面匯入、清空後還原、錯誤密碼與寫入失敗不改動資料、舊備份、提醒列。
//   node tests/browser-backup.js   （離線，假資料與假 Worker；SHOTS=資料夾 會存下截圖）
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');
// 2026-12 改版前的程式產生的加密備份（密碼 old-backup-pass）：之後的版本都要讀得到
const OLD = '{"enc":"crypto-pie-backup","v":1,"kdf":"PBKDF2-HMAC-SHA256","iter":600000,"salt":"s38yPf+HtHaNCgSivz+pAA==","iv":"r+J6NRwMXyOB9ebe","ct":"E0WMT0sA0DUXebwMDZv7vzl5R8H3FHDl3fwB3LCl0ZTFTLAGH+2ddY7zOWcITRdtQ4NrMpytCgvWBRvxGK16LVjGRw1JNntQUcEdYeFDNZxoixFW+tfW2bFT0nMCfzx8PALujKRTjqHIpJ6wCyHhLd04NM4UEE+I2ms026TAes0sWYn1cUJwsLXi2If/gKdp8cbkEGUPq3ev0P0eztAj+wtEP/rh97kjgK9s4c4+aAPVBXJc41ZDlcy3AuipaxUe9IR9NxfHnEn4tQ=="}';

runSuite(async ({ORIGIN, send, ev, navigate, check, assert, eqv, sleep})=>{
  const waitFor = async (expr, ms = 12000) => { for(const end = Date.now() + ms; Date.now() < end; await sleep(100)){ try{ if(await ev(expr)) return true; }catch(e){} } return false; };
  const PASS = 'correct-horse-9', BPASS = 'backup-Pass-77', NEW = 'brand-new-Lock-5', URL_ = ORIGIN + '/index.html';
  const shot = async name => { if(!process.env.SHOTS) return; await sleep(300); const r = await send('Page.captureScreenshot', {format: 'png'}); fs.writeFileSync(path.join(process.env.SHOTS, 'backup-' + name + '.png'), Buffer.from(r.result.data, 'base64')); };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const click = sel => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const fill = (n, v) => ev(`(()=>{ const i = document.querySelector('dialog[open] [name=${n}]'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  const title = t => waitFor(`(document.querySelector('dialog[open] h3') || {}).textContent?.includes(${JSON.stringify(t)})`), body = () => ev(`document.querySelector('dialog[open]').innerText`);
  const err = t => waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes(${JSON.stringify(t)})`), closed = () => waitFor(`!document.querySelector('dialog[open]')`);
  const ok = () => click('dialog[open] [type=submit]'), cancel = () => click('dialog[open] [data-cancel]');
  const GATE = `!!document.getElementById('lock-form') && !document.getElementById('lock-form').hidden && document.documentElement.classList.contains('locked')`;
  const READY = `typeof initialized !== 'undefined' && initialized && !document.documentElement.classList.contains('locked')`;
  const lock = async () => { await ev(`void lockNow()`); await sleep(300); assert(await waitFor(GATE), '沒有上鎖'); };
  const unlock = async p => { await ev(`(()=>{ document.getElementById('lock-pass').value = ${JSON.stringify(p)}; document.getElementById('lock-submit').click(); })()`); };
  const ready = async () => assert(await waitFor(READY), '沒有解鎖：' + await ev(`document.getElementById('lock-msg').textContent`));
  const pick = (id, txt) => ev(`(()=>{ const d = new DataTransfer(), i = document.getElementById('${id}'); d.items.add(new File([${JSON.stringify(txt)}], 'b.json', {type: 'application/json'})); i.files = d.files; i.dispatchEvent(new Event('change', {bubbles: true})); })()`);
  // 本機儲存的全部內容；encOnly：只取密文與鎖定設定，用來比對「完全沒有改動」
  const dump = () => ev(`(async()=>{ const hex = u=>[...u].map(x=>x.toString(16).padStart(2, '0')).join(''), out = []; const db = await new Promise((r, j)=>{ const q = indexedDB.open('crypto-pie'); q.onsuccess = ()=>r(q.result); q.onerror = ()=>j(q.error); });
    for(const n of db.objectStoreNames) await new Promise(r=>{ const q = db.transaction(n).objectStore(n).openCursor(); q.onsuccess = ()=>{ const c = q.result; if(!c) return r(); const v = c.value; out.push([n, c.key, typeof v === 'string' ? v : v.ct instanceof Uint8Array ? new TextDecoder('latin1').decode(v.ct) + hex(v.ct) : JSON.stringify(v)]); c.continue(); }; }); db.close(); return {idb: out, ls: Object.entries(localStorage)}; })()`);
  const plain = async () => { const s = JSON.stringify(await dump()); return ['0.123456', '7654.321', '機密組合', '第二組合', '機密備註', '備註交易', '第一階紀錄', 'solana', 'worker-secret-0123456789', 'TELEGRAMTOKEN', 'gho_secretsync'].filter(x=>s.includes(x)); };
  const PARTS = {投資組合與交易: 'portfolios', 提醒與階梯: 'priceAlerts', 底倉: 'floors', 執行紀錄: 'execLog', 定期定額: 'dcaPlans', 設定: '[costMethod, rewardBasis, rebalCfg, coinCats, taxCfg.threshold, loadJSON("goal_cfg"), activePf, coinSymbol("weird-coin")]', 歷史: 'getHistory().filter(h=>h.date < localDateStr())'};
  const state = async () => { const o = {}; for(const [k, x] of Object.entries(PARTS)) o[k] = await ev(`JSON.stringify(${x})`); return o; };
  const same = async want => { const now = await state(); for(const k of Object.keys(PARTS)) eqv(now[k], want[k], k + '：'); };

  await size(1200, 900);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); localStorage.clear();
    S('portfolios', [{id: 'p1', name: '機密組合', cryptos: ['bitcoin', 'solana', 'tether'], holding: {bitcoin: 0.123456, tether: 7654.321}, cost: {bitcoin: 1000000}, target: {bitcoin: 60, solana: 30, tether: 10}, txs: [{id: 't1', date: '2024-01-01', coin: 'solana', type: 'buy', qty: 33, price: 3000, fee: 10, note: '備註交易'}]},
      {id: 'p2', name: '第二組合', cryptos: ['weird-coin'], holding: {'weird-coin': 5}, cost: {}, target: {}, txs: []}]); S('active_portfolio', 'p2'); S('cost_method', 'fifo');
    const p = usd=>({usd, twd: usd * 32, chg24: 0, ts: now}); S('last_prices', {bitcoin: p(60000), solana: p(100), tether: p(1), 'weird-coin': p(2)}); S('usd2twdCache', {rate: 32, ts: now});
    const A = (id, act, op, value, pct, m)=>({id, kind: 'coin', coin: 'bitcoin', act, op, cur: 'USD', value, pct, active: true, triggeredAt: null, ...m});
    S('price_alerts', [A('s0', 'sell', 'above', 70000, 10, {active: false, triggeredAt: 1, done: 2}), A('s1', 'sell', 'above', 90000, 25, {note: '機密備註'}), A('b1', 'buy', 'below', 40000, 50), {id: 'd1', kind: 'drift', pf: 'p1', coin: null, op: 'above', cur: '%', value: 5, active: true, triggeredAt: null}]);
    S('coin_floors', {bitcoin: {mode: 'pct', qty: 0.05, pct: 40, base: 0.125, at: 1}});
    S('exec_log', [{id: 'e1', aid: 's0', coin: 'bitcoin', side: 'sell', qty: 0.01, usd: 70000, twd: 2240000, cur: 'USD', date: '2026-01-02', at: now, pf: 'p1', region: 'overseas', cost: 1000000, desc: '第一階紀錄'}]);
    S('dca_plans', [{id: 'c1', pfId: 'p1', coin: 'bitcoin', amount: 3000, day: 5, active: false, start: '2026-01-01'}]);
    S('rebal_cfg', {th: 7, min: 500}); S('coin_cats', {solana: 'major'}); S('tax_cfg', {threshold: 900000}); S('goal_cfg', {target: 12345678}); S('extra_coin_info', {'weird-coin': {id: 'weird-coin', symbol: 'wrd', name: 'Weird'}});
    S('worker_cfg', {url: 'https://worker.example.workers.dev', secret: 'worker-secret-0123456789', ok: true, v: 5}); S('push_cfg', {tgToken: '123456:TELEGRAMTOKEN_abcdefghijk', tgChat: '42', alerts: true}); S('sync_cfg', {token: 'gho_secretsync', gist: '', pass: 'x', auto: false});
    const h = []; for(let i = 9; i >= 1; i--){ const d = new Date(now - i * 864e5); h.push({date: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'), value: 10000 + i, twd: (10000 + i) * 32}); } S('asset_history', h); })()`);
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `(()=>{ const real = window.fetch; window.fetch = async (u, o)=>{ u = String(u && u.url || u);
    if(u.includes('worker.example')) return new Response(JSON.stringify(u.endsWith('/state') ? {fired: {}, lastRun: Date.now()} : u.endsWith('/test') ? {res: [['Telegram', true, '已送出']]} : u.endsWith('/run') ? {priced: 3} : {alerts: 3, coins: 3, v: 5}));
    return real(u, o); }; })()`});
  await navigate(URL_); await sleep(300);
  const want = await state(); let file;

  await check('啟用上鎖中途寫入失敗：維持原狀，明文資料一項不少', async ()=>{
    await ev(`toggleSettings(true)`); assert((await ev(`document.getElementById('enc-backup-tip').textContent`)).includes('尚未匯出 ⚠'));
    await ev(`(()=>{ window.__put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function(v, k){ if(k === 'lock_meta') throw new Error('測試：寫入失敗'); return __put.call(this, v, k); }; })()`);
    const on = async () => { await click('#lock-on'); await fill('p1', PASS); await fill('p2', PASS); await ev(`document.querySelector('dialog[open] [name=ack]').checked = true`); await ok(); };
    await on(); assert(await err('啟用失敗，資料維持原狀')); eqv(await ev(`[STORE.locked(), localStorage.getItem('lock_on')]`), [false, null]); await same(want);
    await ev(`IDBObjectStore.prototype.put = __put`); await cancel(); await sleep(50); await navigate(URL_); await sleep(300); await same(want);
    await ev(`toggleSettings(true)`); await on(); assert(await waitFor(`/已啟用|快速解鎖/.test((document.querySelector('dialog[open] h3') || {}).textContent)`)); await cancel(); await sleep(100); await ev(`document.querySelector('dialog[open]')?.close()`);
  });
  await check('上鎖後直接讀本機儲存只有密文；解鎖後資料一致', async ()=>{
    await lock(); eqv(await plain(), [], '明文：'); eqv(await ev(`typeof portfolios`), 'undefined'); await unlock(PASS); await ready(); await same(want);
  });
  await check('匯出：檔名含日期、AES-GCM／600,000 次、不含秘密；設定頁顯示日期，超過 30 天提醒', async ()=>{
    await ev(`(()=>{ window.__dl = []; downloadBlob = (n, b)=>__dl.push([n, b]); toggleSettings(true); openEncExport(); })()`); assert((await body()).includes('救不回來')); await shot('export');
    await fill('p1', BPASS); await fill('p2', BPASS); await ok(); assert(await waitFor(`__dl.length === 1`)); assert(await closed());
    const [n, txt] = await ev(`__dl[0][1].text().then(t=>[__dl[0][0], t])`); file = txt; const o = JSON.parse(txt);
    eqv(n, await ev(`'crypto-pie-backup-' + localDateStr() + '.json'`)); eqv([o.enc, o.v, o.iter, o.kdf], ['crypto-pie-backup', 1, 600000, 'PBKDF2-HMAC-SHA256']); assert(!/機密|solana|holding/.test(txt));
    const inner = await ev(`LOCK.decryptBackup(JSON.parse(${JSON.stringify(txt)}), '${BPASS}').then(x=>JSON.stringify(x))`); assert(!/worker-secret|TELEGRAMTOKEN|gho_secret/.test(inner), '備份含秘密');
    const tip = () => ev(`document.getElementById('enc-backup-tip').textContent`); assert((await tip()).includes(await ev(`localDateStr().replace(/-/g, '/')`)) && !(await tip()).includes('⚠'), await tip());
    await ev(`localStorage.setItem('last_enc_backup', String(Date.now() - 31 * 864e5)); toggleSettings(false); toggleSettings(true)`); assert((await tip()).includes('31 天前') && (await tip()).includes('⚠ 已超過 30 天'), await tip()); eqv(await ev(`!!document.querySelector('dialog[open]')`), false);
  });
  await check('設定頁匯入：密碼錯不改動；先看日期與摘要；取消不改動；確認後逐項還原，Worker 設定保留且測試推播正常', async ()=>{
    await ev(`(()=>{ portfolios[0].name = '改掉'; portfolios[0].holding.bitcoin = 9; savePortfolios(); priceAlerts = priceAlerts.slice(0, 1); savePriceAlerts(); floors = {}; saveFloors(); execLog = []; saveExecs(); renderAlerts(); })()`);
    const changed = await state(); await pick('import-input', file); assert(await title('匯入加密備份')); await fill('p', 'nope'); await ok(); assert(await err('解不開')); await same(changed);
    await fill('p', BPASS); await ok(); assert(await title('匯入備份？')); const t = await body(); assert(['2 個投資組合', '4 個提醒', '1 個底倉', '1 筆執行紀錄', '會覆蓋', String(new Date().getFullYear())].every(x=>t.includes(x)) && t.includes('1 個提醒'), t); await shot('confirm');
    await cancel(); await same(changed); await pick('import-input', file); await title('匯入加密備份'); await fill('p', BPASS); await ok(); await title('匯入備份？'); await ok(); assert(await closed()); await same(want);
    const s = await ev(`testWorker().then(()=>document.getElementById('worker-status').textContent)`); assert(s.includes('Telegram 已送出'), s); eqv(await ev(`__alerts.filter(x=>x.startsWith('confirm'))`), []);
  });
  await check('解鎖畫面匯入：壞檔、密碼錯、取消、寫入失敗都不改動，原本的密碼仍能解鎖', async ()=>{
    await ev(`(()=>{ portfolios[0].name = '本機較新'; savePortfolios(); return STORE.flush(); })()`); const local = await state(); await lock(); const raw = await dump(), untouched = async m => eqv((await dump()).idb, raw.idb, m);
    await pick('lock-import-file', '{壞掉'); assert(await waitFor(`document.getElementById('lock-msg').textContent.includes('不是備份檔')`)); await pick('lock-import-file', '{"a":1}'); assert(await title('無法匯入')); await cancel();
    await pick('lock-import-file', file); assert(await title('匯入加密備份')); await fill('p', 'nope'); await ok(); assert(await err('解不開')); await untouched('密碼錯');
    await fill('p', BPASS); await ok(); assert(await title('用備份取代')); const t = await body(); assert(t.includes('2 個投資組合') && t.includes('4 個提醒') && t.includes('無法復原'), t); await shot('gate-confirm'); await ok(); assert(await err('至少')); await untouched('沒設新密碼');
    await fill('p1', NEW); await fill('p2', NEW); await ev(`(()=>{ window.__put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function(v, k){ if(k === 'lock_meta') throw new Error('測試：寫入失敗'); return __put.call(this, v, k); }; })()`);
    await ok(); assert(await err('原本的資料沒有改變')); await untouched('寫入失敗'); await ev(`IDBObjectStore.prototype.put = __put`); await cancel(); await unlock(PASS); await ready(); await same(local);
  });
  await check('解鎖畫面匯入成功：用新密碼解鎖，逐項一致且仍是密文；另一個用舊金鑰的分頁不能寫壞資料', async ()=>{
    await ev(`(()=>{ const f = document.createElement('iframe'); f.id = 'tab2'; f.src = '/index.html'; document.body.appendChild(f); })()`); const tab2 = x => `document.getElementById('tab2').contentWindow.eval(${JSON.stringify(x)})`;
    assert(await waitFor(tab2(GATE))); await ev(tab2(`document.getElementById('lock-import-file').files.length`));
    // 分頁 2 在解鎖畫面匯入；分頁 1（這一頁）還開著、拿著舊金鑰，不理會重新載入的通知並繼續寫入
    await ev(`(()=>{ const w = document.getElementById('tab2').contentWindow; const d = new w.DataTransfer(), i = w.document.getElementById('lock-import-file'); d.items.add(new w.File([${JSON.stringify(file)}], 'b.json')); i.files = d.files; i.dispatchEvent(new w.Event('change')); })()`);
    const T = (js) => ev(tab2(js)); const dl = `document.querySelector('dialog[open]')`;
    assert(await waitFor(tab2(`!!${dl} && !!${dl}.querySelector('[name=p]')`))); await T(`${dl}.querySelector('[name=p]').value = '${BPASS}'; ${dl}.querySelector('[type=submit]').click()`);
    assert(await waitFor(tab2(`!!${dl} && !!${dl}.querySelector('[name=p1]')`))); await T(`${dl}.querySelector('[name=p1]').value = '${NEW}'; ${dl}.querySelector('[name=p2]').value = '${NEW}'`);
    await ev(`window.__iv = setInterval(()=>{ priceAlerts[0].note = '舊分頁' + Math.random(); savePriceAlerts(); }, 5); void 0`); await T(`${dl}.querySelector('[type=submit]').click()`);
    assert(await waitFor(`typeof portfolios === 'undefined'`), '舊分頁沒有重新載入'); assert(await waitFor(GATE)); eqv((await dump()).idb.filter(x=>x[0] === 'enc').map(x=>x[1]), ['pending_import'], '舊分頁寫入：'); eqv(await plain(), []);
    await unlock(PASS); assert(await waitFor(`document.getElementById('lock-msg').textContent.includes('密碼不對')`)); await unlock(NEW); await ready(); assert(await title('備份已還原')); await shot('restored'); await cancel(); await same(want);
    assert(await ev(`STORE.flush()`)); eqv(await plain(), []); eqv(await ev(`[STORE.handles('pending_import') && STORE.get('pending_import'), workerCfg.url, STORE.locked()]`), [null, '', true]);
    await lock(); await unlock(NEW); await ready(); await same(want); eqv(await ev(`!!document.querySelector('dialog[open]')`), false, '只套用一次');
  });
  await check('清空資料後，用同一份備份匯入，逐項一致', async ()=>{
    await lock(); await click('#lock-forgot'); await fill('word', '清除'); await ok(); await sleep(500); await ready(); eqv(await ev(`[STORE.locked(), priceAlerts.length, Object.keys(floors).length, execLog.length, portfolios[0].name]`), [false, 0, 0, 0, '我的資產']);
    await pick('import-input', file); await title('匯入加密備份'); await fill('p', BPASS); await ok(); await title('匯入備份？'); await ok(); assert(await closed()); await same(want); await navigate(URL_); await sleep(300); await same(want);
  });
  await check('改版前匯出的加密備份仍然讀得到', async ()=>{
    await pick('import-input', OLD); await title('匯入加密備份'); await fill('p', 'old-backup-pass'); await ok(); assert(await title('匯入備份？')); assert((await body()).includes('沒有記錄（較早的備份）')); await ok(); assert(await closed()); eqv(await ev(`[portfolios[0].name, portfolios[0].holding.bitcoin]`), ['舊備份組合', 2]);
  });
  await check('手機與深色、淺色：設定提醒列、匯入視窗、解鎖畫面都不跑版', async ()=>{
    await ev(`toggleSettings(true)`); await click('#lock-on'); await fill('p1', PASS); await fill('p2', PASS); await ev(`document.querySelector('dialog[open] [name=ack]').checked = true`); await ok(); assert(await waitFor(`/已啟用|快速解鎖/.test((document.querySelector('dialog[open] h3') || {}).textContent)`)); await cancel(); await sleep(100); await ev(`document.querySelector('dialog[open]')?.close()`);
    const fit = m => ev(`(()=>{ const d = document.querySelector('dialog[open]'); return document.documentElement.scrollWidth <= innerWidth && (!d || d.scrollWidth <= d.clientWidth); })()`).then(x=>assert(x, m + ' 溢出'));
    for(const w of [390, 320]) for(const th of ['light', 'dark']){
      await size(w, 800, true); await ev(`theme !== '${th}' && toggleTheme(); toggleSettings(true); document.getElementById('enc-backup-tip').scrollIntoView({block: 'center'})`); await fit('設定'); await shot(`tip-${w}-${th}`);
      await lock(); await fit('解鎖畫面'); await shot(`gate-${w}-${th}`); await pick('lock-import-file', file); await title('匯入加密備份'); await fill('p', BPASS); await ok(); await title('用備份取代'); await fit('匯入視窗'); assert(await ev(`document.querySelector('dialog[open]').checkVisibility({visibilityProperty: true})`)); await shot(`gate-confirm-${w}-${th}`); await cancel(); await unlock(PASS); await ready();
    }
  });
}, 'localhost');
