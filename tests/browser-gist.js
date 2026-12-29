// 雲端 Gist 加密的瀏覽器測試：上傳前加密、Gist 上只有密文、另一台裝置讀回一致、密碼錯誤不動資料、舊格式（未加密與 200,000 次）、換密碼、讀取失敗不覆蓋、上鎖、Worker 不經過 Gist。
//   node tests/browser-gist.js   （離線，假資料、假 GitHub 與假 Worker；SHOTS=資料夾 會存下截圖）
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');

runSuite(async ({ORIGIN, send, ev, navigate, check, assert, eqv, sleep})=>{
  const waitFor = async (expr, ms = 15000) => { for(const end = Date.now() + ms; Date.now() < end; await sleep(100)){ try{ if(await ev(expr)) return true; }catch(e){} } return false; };
  const URL_ = ORIGIN + '/index.html', GPASS = 'gist-Pass-2026-x', NEW = 'gist-New-pass-77', LPASS = 'correct-horse-9', FILE = 'crypto-pie-data.json';
  const shot = async name => { if(!process.env.SHOTS) return; await sleep(300); const r = await send('Page.captureScreenshot', {format: 'png'}); fs.writeFileSync(path.join(process.env.SHOTS, 'gist-' + name + '.png'), Buffer.from(r.result.data, 'base64')); };
  const click = sel => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const fill = (n, v) => ev(`(()=>{ const i = document.querySelector('dialog[open] [name=${n}]'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  const title = t => waitFor(`(document.querySelector('dialog[open] h3') || {}).textContent?.includes(${JSON.stringify(t)})`);
  const ok = () => click('dialog[open] [type=submit]'), cancel = () => click('dialog[open] [data-cancel]'), noDialog = async () => eqv(await ev(`!!document.querySelector('dialog[open]')`), false, '不該有對話框');
  const status = () => ev(`document.getElementById('sync-status').textContent`), idle = () => waitFor(`!syncBusy`);
  const PLAIN = ['機密組合', '0.123456', '機密備註', 'bitcoin', 'portfolios', 'holding', 'price_alerts', GPASS, NEW];
  const leak = s => PLAIN.filter(x=>s.includes(x));

  // 假 GitHub：內容由測試程式保管，換頁、換裝置時帶過去；log 記下每個請求
  let cloud = {}, log = [], scriptId = null;
  const install = async () => {
    if(scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', {identifier: scriptId});
    scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', {source: `(()=>{ if(window.__gh) return; const real = window.fetch; window.__gh = ${JSON.stringify(cloud)}; window.__log = []; window.__fail = null;
      window.fetch = async (u, o = {})=>{ u = String(u && u.url || u); const m = o.method || 'GET', R = (x, s = 200)=>new Response(JSON.stringify(x), {status: s});
        if(u.includes('worker.example')){ __log.push(['worker', u, String(o.body || '')]); return R(u.endsWith('/state') ? {fired: {}, lastRun: Date.now()} : {alerts: 2, coins: 2, v: 5}); }
        if(!u.startsWith('https://api.github.com')) return real(u, o);
        __log.push([m, u, String(o.body || '')]); if(__fail === m) return R({}, 503);
        const id = u.split('/gists/')[1], b = o.body && JSON.parse(o.body), out = i=>({id: i, owner: {login: 'demo'}, files: {'${FILE}': {content: __gh[i]}}});
        if(m === 'POST'){ const i = 'gist' + (Object.keys(__gh).length + 1); __gh[i] = b.files['${FILE}'].content; return R(out(i), 201); }
        if(!(id in __gh)) return R({}, 404); if(m === 'PATCH') __gh[id] = b.files['${FILE}'].content; return R(out(id)); }; })()`})).result.identifier;
  };
  const save = async () => { try{ const [g, l] = await ev(`[window.__gh, window.__log.splice(0)]`); if(g) cloud = g; log.push(...l); }catch(e){} };
  const reload = async () => { await save(); await install(); await navigate(URL_); await sleep(300); };
  const setCloud = async (id, txt) => ev(`void (__gh[${JSON.stringify(id)}] = ${JSON.stringify(txt)})`);
  // 換一台裝置：清空這個瀏覽器的全部儲存，再放入新的內容
  const device = async seed => {
    await save(); await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
    await ev(`new Promise((r, j)=>{ localStorage.clear(); const q = indexedDB.deleteDatabase('crypto-pie'); q.onsuccess = ()=>r(); q.onerror = q.onblocked = ()=>j(new Error('無法清空')); })`);
    await ev(`(()=>{ const now = Date.now(), p = usd=>({usd, twd: usd * 32, chg24: 0, ts: now}), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); S('last_prices', {bitcoin: p(60000), tether: p(1), solana: p(100)}); S('usd2twdCache', {rate: 32, ts: now});
      for(const [k, v] of Object.entries(${JSON.stringify(seed)})) S(k, v); })()`);
    await install(); await navigate(URL_); await sleep(300);
  };
  const A = {portfolios: [{id: 'p1', name: '機密組合', cryptos: ['bitcoin', 'tether', 'solana'], holding: {bitcoin: 0.123456, tether: 500}, cost: {bitcoin: 1000000}, target: {bitcoin: 60, tether: 40}, txs: [{id: 't1', date: '2024-01-01', coin: 'solana', type: 'buy', qty: 3, price: 3000, fee: 10}]}],
    price_alerts: [{id: 's1', kind: 'coin', coin: 'bitcoin', act: 'sell', op: 'above', cur: 'USD', value: 90000, pct: 25, note: '機密備註', active: true, triggeredAt: null}, {id: 'b1', kind: 'coin', coin: 'bitcoin', act: 'buy', op: 'below', cur: 'USD', value: 40000, pct: 50, active: true, triggeredAt: null}],
    coin_floors: {bitcoin: {mode: 'qty', qty: 0.05, at: 1}}, dca_plans: [{id: 'c1', pfId: 'p1', coin: 'bitcoin', amount: 3000, day: 5, active: false, start: '2026-01-01'}], local_updated_at: '1700000000000',
    worker_cfg: {url: 'https://worker.example.workers.dev', secret: 'worker-secret-0123456789', ok: true, v: 5}, push_cfg: {tgToken: '123456:TELEGRAM_abcdefghijk', tgChat: '42', alerts: true}};
  const B = {portfolios: [{id: 'x', name: '第二台', cryptos: ['tether'], holding: {tether: 7}, cost: {}, target: {}, txs: []}]};
  const state = () => ev(`JSON.stringify([portfolios, priceAlerts, floors, dcaPlans, execLog])`);
  const everything = () => ev(`JSON.stringify([portfolios, priceAlerts, floors, dcaPlans, execLog, getHistory(), localStorage.getItem('local_updated_at'), (loadJSON('pf_snapshots', []) || []).length])`);
  const cfg = async (gist, pass, auto = false) => { await ev(`(()=>{ if(document.getElementById('sync-panel').hidden) toggleSyncPanel(); const S = (k, v)=>{ document.getElementById(k).value = v; }; S('sync-token', 'tok'); S('sync-gist', '${gist}'); S('sync-pass', '${pass}'); document.getElementById('sync-auto').checked = ${auto}; saveSyncCfg(); })()`); await idle(); };
  const push = async () => { await ev(`syncPush(true)`); await idle(); }, pull = async () => { await ev(`syncPull(true)`); await idle(); };
  const gist = id => ev(`__gh['${id}']`);
  let want;

  await check('沒有設定 Gist 加密密碼：不上傳任何資料，並說明原因', async ()=>{
    await send('Emulation.setDeviceMetricsOverride', {width: 1200, height: 900, deviceScaleFactor: 1, mobile: false});
    await device(A); want = await state(); await ev(`toggleSettings(true)`); await cfg('', ''); assert((await status()).includes('不會上傳')); await push(); assert((await status()).includes('還沒設定 Gist 加密密碼'), await status());
    await cfg('', '', true); await idle(); eqv(await ev(`[Object.keys(__gh).length, __log.filter(x=>x[0] !== 'worker').length]`), [0, 0]);
    const t = await ev(`document.getElementById('sync-panel').innerText`); assert(t.includes('兩把不同的密碼') && t.includes('救不回來') && t.includes('另外記'), t); await ev(`document.getElementById('sync-panel').scrollIntoView()`); await shot('panel');
  });
  await check('設定密碼後上傳：直接看 Gist 內容只有密文（600,000 次、AES-GCM），每次 salt 與 IV 都不同', async ()=>{
    await cfg('', GPASS); await push(); assert((await status()).includes('已加密上傳'), await status()); const one = await gist('gist1'), o = JSON.parse(one);
    eqv(Object.keys(o), ['enc', 'v', 'kdf', 'iter', 'salt', 'iv', 'ct']); eqv([o.enc, o.v, o.kdf, o.iter], ['crypto-pie-gist', 1, 'PBKDF2-HMAC-SHA256', 600000]); eqv(leak(one), [], '明文：');
    await push(); const two = JSON.parse(await gist('gist1')); assert(two.salt !== o.salt && two.iv !== o.iv && two.ct !== o.ct); eqv(await state(), want);
    assert((await ev(`document.querySelector('.sync-overview').textContent`)).includes('已加密'));
  });
  await check('另一台裝置：密碼錯誤給通用訊息、完全不動本機資料，也不會覆蓋雲端', async ()=>{
    await device(B); await ev(`toggleSettings(true)`); const before = await everything(), c = await gist('gist1'); await cfg('gist1', 'wrong-password'); await pull();
    assert((await status()).includes('Gist 加密密碼不對，或雲端資料已損壞'), await status()); eqv(await everything(), before);
    await push(); assert(await title('要覆蓋解不開的雲端資料嗎')); await shot('replace'); await cancel(); await sleep(100); eqv(await gist('gist1'), c, '雲端：');
    await ev(`syncCfg.auto = true; syncPush(false)`); await idle(); await noDialog(); eqv(await gist('gist1'), c, '自動上傳：'); eqv(await everything(), before);
    const o = JSON.parse(c); o.ct = (o.ct[0] === 'A' ? 'B' : 'A') + o.ct.slice(1); await setCloud('gist1', JSON.stringify(o)); await cfg('gist1', GPASS); await pull(); assert((await status()).includes('或雲端資料已損壞')); eqv(await everything(), before, '竄改：'); await setCloud('gist1', c);
  });
  await check('另一台裝置：密碼正確，解密後逐項一致；重新整理後仍一致', async ()=>{
    await cfg('gist1', GPASS); await pull(); eqv(await state(), want); await reload(); eqv(await state(), want); eqv(await ev(`loadJSON('pf_snapshots', []).some(s=>s.data.portfolios[0].name === '第二台')`), true, '下載前要有還原點');
  });
  await check('讀取雲端失敗（HTTP 503）或 Gist 內容壞掉時，中止上傳，不會盲目覆蓋', async ()=>{
    const c = await gist('gist1'); await ev(`void (__fail = 'GET')`); await push(); assert((await status()).includes('HTTP 503'), await status()); await noDialog(); await ev(`void (__fail = null)`); eqv(await gist('gist1'), c);
    await setCloud('gist1', '{壞掉'); await ev(`syncPush(false)`); await idle(); eqv(await gist('gist1'), '{壞掉'); await push(); assert(await title('要覆蓋解不開')); await cancel(); eqv(await gist('gist1'), '{壞掉'); await setCloud('gist1', c); await sleep(100);
  });
  await check('換 Gist 加密密碼：確認後用新密碼重新加密，舊密碼解不開', async ()=>{
    await cfg('gist1', NEW); await push(); assert(await title('要覆蓋解不開')); await ok(); assert(await waitFor(`document.getElementById('sync-status').textContent.includes('已加密上傳')`), await status()); const c = await gist('gist1'); eqv(leak(c), []);
    eqv(await ev(`Promise.all(['${GPASS}', '${NEW}'].map(p=>LOCK.decryptGist(JSON.parse(__gh.gist1), p).then(()=>true, ()=>false)))`), [false, true]);
  });
  await check('改版前的加密格式（200,000 次）讀得到，下次上傳換成新格式', async ()=>{
    const old = await ev(`encryptJson(Object.assign(buildBackup(), {updatedAt: 1800000000000}), '${NEW}').then(o=>JSON.stringify({...o, updatedAt: 1800000000000}))`); assert(old.includes('AES-GCM-PBKDF2'));
    await setCloud('gist1', old); await pull(); assert((await status()).includes('已從雲端更新'), await status()); eqv(await state(), want); await noDialog(); await push(); eqv(JSON.parse(await gist('gist1')).enc, 'crypto-pie-gist');
  });

  const legacy = () => JSON.stringify({version: 3, ...{portfolios: A.portfolios, price_alerts: A.price_alerts, floors: A.coin_floors, dca_plans: A.dca_plans}, active_portfolio: 'p1', updatedAt: 1700000000000});
  await check('舊的未加密資料：自動同步會提示加密；不當成錯誤、不自動上傳；選「稍後再說」雲端不變', async ()=>{
    cloud = {}; await ev(`window.__gh = {}`); await device({...B, sync_cfg: {token: 'tok', gist: 'old1', pass: '', auto: false}}); await setCloud('old1', legacy()); await ev(`toggleSettings(true)`); await cfg('old1', '', true);
    assert(await title('雲端這份資料還沒加密')); await shot('plain'); assert(!/失敗/.test(await status()), await status()); await cancel(); eqv(await gist('old1'), legacy());
    await ev(`(()=>{ portfolios[0].name = '改過'; savePortfolios(); })()`); await ev(`syncPush(false)`); await idle(); assert((await status()).includes('已暫停自動上傳'), await status()); await noDialog(); eqv(await gist('old1'), legacy(), '雲端：');
    eqv(await ev(`[document.getElementById('sync-plain').hidden, document.getElementById('sync-chip').textContent, __log.filter(x=>x[0] === 'PATCH' || x[0] === 'POST').length]`), [false, '⚠ 雲端資料未加密', 0]);
  });
  await check('按「立即加密並重新上傳」：先設定密碼、失敗時雲端不變；成功後是同內容的密文，本機資料不變', async ()=>{
    await ev(`syncCfg.auto = false`); const local = await state(); await click('#sync-plain button'); await title('還沒加密'); await ok(); assert(await waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes('至少')`));
    await fill('p1', GPASS); await fill('p2', GPASS); await ev(`void (__fail = 'PATCH')`); await ok(); assert(await waitFor(`document.querySelector('dialog[open] .dlg-err').textContent.includes('503')`)); eqv(await gist('old1'), legacy()); await ev(`void (__fail = null)`);
    await ok(); assert(await title('雲端資料已加密')); assert((await ev(`document.querySelector('dialog[open]').innerText`)).includes('歷史版本')); await shot('done'); await cancel(); const c = await gist('old1'); eqv(leak(c), []);
    eqv(await ev(`LOCK.decryptGist(JSON.parse(__gh.old1), '${GPASS}').then(x=>JSON.stringify(x))`), legacy()); eqv(await state(), local); eqv(await ev(`[document.getElementById('sync-plain').hidden, syncCfg.pass]`), [true, GPASS]);
    await pull(); eqv(await state(), want); await noDialog();
  });
  await check('已設定密碼、手動下載未加密資料：可以讀取，並提示加密', async ()=>{
    await setCloud('old1', legacy()); await pull(); assert((await status()).includes('已從雲端更新')); assert(await title('還沒加密')); eqv(await ev(`!!document.querySelector('dialog[open] [name=p1]')`), false); await ok(); assert(await title('雲端資料已加密')); await cancel(); eqv(leak(await gist('old1')), []);
  });
  await check('備份檔加密和 Gist 加密互相獨立：用同一組密碼也不能互相解開', async ()=>{
    eqv(await ev(`(async()=>{ const o = {portfolios: [{id: 'a'}]}, g = await LOCK.encryptGist(o, 'same-pass'), f = await LOCK.encryptBackup(o, 'same-pass'), t = p=>p.then(()=>true, ()=>false);
      return [await t(LOCK.decryptGist(g, 'same-pass')), await t(LOCK.decryptBackup(f, 'same-pass')), await t(LOCK.decryptBackup({...g, enc: f.enc}, 'same-pass')), await t(LOCK.decryptGist({...f, enc: g.enc}, 'same-pass')), LOCK.isEncBackup(g), LOCK.isEncGist(f)]; })()`), [true, true, false, false, false, false]);
  });
  await check('Worker 提醒不經過 Gist：Gist 加密後，提醒設定仍直接送到 Worker，內容完整', async ()=>{
    await device(A); await cfg('', GPASS); await push(); assert((await status()).includes('已加密上傳')); await ev(`workerPush(true)`); assert(await waitFor(`!workerBusy`)); const w = await ev(`__log.filter(x=>x[0] === 'worker' && x[1].endsWith('/config')).pop()[2]`), o = JSON.parse(w);
    eqv(o.alerts.map(a=>[a.id, a.act, a.value, a.pct]), [['s1', 'sell', 90000, 25], ['b1', 'buy', 40000, 50]]); eqv([o.holdings.bitcoin, o.floors.bitcoin, o.push.tgChat], [0.123456, 0.05, '42']); assert(!/gist|"tok"/i.test(w) && !w.includes(GPASS), 'Worker 不該收到 Gist 設定');
  });
  await check('上鎖時：Gist 加密密碼在本機也是密文；解鎖後照常上傳，兩把密碼互不影響', async ()=>{
    await ev(`(async()=>{ const c = await LOCK.create('${LPASS}'); await STORE.lockOn(await LOCK.dataKey(c.raw), c.meta); await STORE.flush(); })()`); await ev(`void lockNow()`); await sleep(300); await save(); await install();
    assert(await waitFor(`!document.getElementById('lock-form').hidden`)); eqv(await ev(`Object.values(localStorage).some(v=>v.includes('${GPASS}'))`), false);
    await ev(`(()=>{ document.getElementById('lock-pass').value = '${LPASS}'; document.getElementById('lock-submit').click(); })()`); assert(await waitFor(`typeof initialized !== 'undefined' && initialized && !document.documentElement.classList.contains('locked')`)); eqv(await ev(`syncCfg.pass`), GPASS); eqv(await state(), want);
    if(!(await ev(`syncCfg.gist in __gh`))) await setCloud(await ev(`syncCfg.gist`), Object.values(cloud)[0]);
    await push(); assert((await status()).includes('已加密上傳'), await status()); const c = await ev(`__gh[syncCfg.gist]`); eqv(await ev(`Promise.all(['${GPASS}', '${LPASS}'].map(p=>LOCK.decryptGist(JSON.parse(__gh[syncCfg.gist]), p).then(()=>true, ()=>false)))`), [true, false]); eqv(leak(c), []);
  });
  await check('整個過程送到 GitHub 的內容都沒有明文', async ()=>{
    await save(); const sent = log.filter(x=>x[0] === 'POST' || x[0] === 'PATCH'); assert(sent.length >= 8, '上傳次數 ' + sent.length); eqv(sent.filter(x=>leak(x[2]).length).length, 0);
  });
  await check('手機寬度：設定面板與提示視窗不跑版', async ()=>{
    for(const w of [390, 320]){
      await send('Emulation.setDeviceMetricsOverride', {width: w, height: 800, deviceScaleFactor: 1, mobile: true}); await ev(`toggleSettings(true); document.getElementById('sync-panel').hidden && toggleSyncPanel(); noteSync({plain: true}); document.getElementById('sync-panel').scrollIntoView()`); await shot('phone-' + w);
      await ev(`askEncryptRemote()`); await title('還沒加密'); eqv(await ev(`(()=>{ const d = document.querySelector('dialog[open]'); return document.documentElement.scrollWidth <= innerWidth && d.scrollWidth <= d.clientWidth; })()`), true, w + 'px：'); await shot('phone-dialog-' + w); await cancel();
    }
  });
}, 'localhost');
