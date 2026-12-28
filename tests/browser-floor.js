// 編輯底倉的瀏覽器測試：預覽、驗證、提醒數量連動、取消、執行紀錄不變、同步到 Worker、頁內刪除確認、深淺色與手機版面。
//   node tests/browser-floor.js   （離線，假資料與假 Worker；SHOTS=資料夾 會存下截圖）
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');

runSuite(async ({ORIGIN, send, ev, navigate, waitFor, check, assert, eqv, sleep})=>{
  const shot = async (name, sel) => {
    if(!process.env.SHOTS) return;
    await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({block: 'center'})`); await sleep(250);
    const r = await send('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64'));
  };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const row = (id = 'bitcoin') => ev(`floorRow('${id}').textContent.replace(/\\s+/g, ' ')`);
  const click = (act, id = 'bitcoin') => ev(`floorRow('${id}').querySelector('[data-floor-act="${act}"]').click()`);
  const put = (k, v) => ev(`(()=>{ const i = floorField('${k}'); i.value = ${JSON.stringify(v)}; for(const t of ['input', 'change']) i.dispatchEvent(new Event(t, {bubbles: true})); })()`);
  const val = k => ev(`floorField('${k}').value`), msg = () => ev(`document.querySelector('.floor-msg').textContent`);
  const item = id => ev(`document.querySelector('#alert-list [data-id="${id}"]').textContent.replace(/\\s+/g, ' ')`);
  const head = () => ev(`groupHead('bitcoin').textContent`), status = () => ev(`document.getElementById('floor-status').textContent`);
  const setFloor = async v => { await click('edit'); await put('mode', 'qty'); await put('value', v); await click('save'); };
  const rest = () => ev(`JSON.stringify([priceAlerts, execLog, portfolios[0], loadJSON('price_alerts'), loadJSON('exec_log'), loadJSON('portfolios'), floors.ethereum])`);
  const configs = () => ev(`JSON.parse(sessionStorage.w || '[]').filter(x=>x[0] === 'config').map(x=>JSON.parse(x[1]))`);

  await size(1366, 900);
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `(()=>{ const real = window.fetch; window.fetch = async (u, o)=>{ u = String(u && u.url || u);
    if(u.includes('worker.example')){ const k = u.split('/').pop(), l = JSON.parse(sessionStorage.w || '[]'); l.push([k, o && o.body || '']); sessionStorage.w = JSON.stringify(l);
      return new Response(JSON.stringify(k === 'state' ? {fired: {}, lastRun: Date.now()} : k === 'test' ? {res: [['Telegram', true, '已送出']]} : k === 'run' ? {priced: 3} : {alerts: 4, coins: 3, v: 5})); }
    return real(u, o); }; })()`});
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  const A = (id, act, op, value, more) => ({id, kind: 'coin', coin: 'bitcoin', act, op, cur: 'USD', value, active: true, triggeredAt: null, ...more});
  const alerts = [A('s0', 'sell', 'above', 80000, {pct: 10, active: false, triggeredAt: 1, done: 2}), A('s1', 'sell', 'above', 100000, {pct: 15, note: '第一階'}), A('s2', 'sell', 'above', 126000, {pct: 20}), A('b1', 'buy', 'below', 60000, {pct: 50})];
  const exec = {id: 'x0', aid: 's0', coin: 'bitcoin', side: 'sell', qty: 0.1, twd: 2560000, usd: 80000, cur: 'USD', date: '2026-01-02', at: 2, cost: 1000000, pf: 'p1', region: 'overseas', desc: '第零階', pend: true, base: 1.1, stb: 'tether', sPend: true, sBase: 50000};
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)), p = usd=>({usd, twd: usd * 32, chg24: 0, ts: now}); localStorage.clear();
    S('portfolios', [{id: 'p1', name: '主要', cryptos: ['bitcoin', 'ethereum', 'tether'], holding: {bitcoin: 1.1, ethereum: 10, tether: 50000}, cost: {bitcoin: 1000000}, target: {}, txs: []}]); S('active_portfolio', 'p1');
    S('last_prices', {bitcoin: p(90000), ethereum: p(3000), tether: p(1)}); S('usd2twdCache', {rate: 32, ts: now}); S('coin_floors', {bitcoin: {mode: 'qty', qty: 0.4, at: 1}, ethereum: {mode: 'pct', qty: 4, pct: 40, base: 10, at: 1}});
    S('exec_log', [${JSON.stringify(exec)}]); S('price_alerts', ${JSON.stringify(alerts)}); S('worker_cfg', {url: 'https://worker.example.workers.dev', secret: 'worker-secret-0123456789', ok: true, v: 5});
    S('push_cfg', {tgToken: '1:x', tgChat: '1', alerts: true, mask: 'off'}); S('alert_groups_open', ['bitcoin']); })()`);
  await navigate(ORIGIN + '/index.html');
  await ev(`fetchPrices = async ()=>{}; window.__push = []; sendPush = t=>{ __push.push(t); }; setTab('alerts')`);
  const before = await rest(), h0 = await head(), a0 = await item('s1');

  await check('已執行的 0.1 先扣掉：持倉 1、可賣 0.6，各階數量正確', async ()=>{
    assert((await row()).includes('目前持倉 1，可賣 0.6'), await row()); assert(h0.includes('還剩可賣 0.6 BTC'), h0);
    assert(a0.includes('≈ 0.09 BTC') && (await item('s2')).includes('≈ 0.12 BTC'), a0);
  });
  await check('編輯時即時預覽；刷新時輸入不被清掉、持倉變了預覽跟著變；取消不改變', async ()=>{
    await click('edit'); eqv([await val('mode'), await val('value')], ['qty', '0.4']); await put('value', '0.7');
    assert((await msg()).includes('新底倉 0.7 BTC（原本 0.4）→ 可賣 0.3'), await msg());
    await ev(`portfolios[0].holding.ethereum = 20; renderAlerts()`); eqv(await val('value'), '0.7'); assert((await row('ethereum')).includes('目前持倉 20')); await ev(`portfolios[0].holding.ethereum = 10; renderAlerts()`);
    const t = await ev(`localStorage.getItem('local_updated_at')`); await click('cancel');
    eqv(await ev(`[floors.bitcoin, loadJSON('coin_floors').bitcoin, localStorage.getItem('local_updated_at'), document.activeElement.dataset.floorAct]`), [{mode: 'qty', qty: 0.4, at: 1}, {mode: 'qty', qty: 0.4, at: 1}, t, 'edit']);
    eqv([await head(), await item('s1')], [h0, a0]);
  });
  await check('擋下空白、非數字、負數、0、超過持倉（提示最多可設多少）、超過 100%', async ()=>{
    await click('edit');
    for(const [mode, v, want] of [['qty', '', '請輸入數字'], ['qty', 'abc', '請輸入數字'], ['qty', '-1', '不能是負數'], ['qty', '0', '要大於 0'], ['qty', '1.01', '最多可設 1 BTC'], ['pct', '101', '最多 100'], ['pct', '-5', '不能是負數']]){
      await put('mode', mode); await put('value', v); await click('save'); assert((await msg()).includes(want), `${mode} ${v}：${await msg()}`);
    }
    eqv(await ev(`[floors.bitcoin.qty, loadJSON('coin_floors').bitcoin.qty]`), [0.4, 0.4]); await click('cancel');
  });
  await check('上方的設定表單也擋下空白、負數、超過持倉與沒有持倉；剛好等於持倉可以設定', async ()=>{
    const add = async (coin, mode, v) => { await ev(`(()=>{ document.getElementById('floor-coin').value = '${coin}'; document.getElementById('floor-mode').value = '${mode}'; document.getElementById('floor-value').value = '${v}'; saveFloorForm(); })()`); return status(); };
    const was = await ev(`JSON.stringify([floors, loadJSON('coin_floors')])`);
    for(const [mode, v, want] of [['qty', '', '請輸入數字'], ['qty', '-1', '不能是負數'], ['qty', '0', '要大於 0'], ['qty', '1.01', '最多可設 1 BTC'], ['pct', '101', '最多 100']]){ const t = await add('bitcoin', mode, v); assert(t.includes(want), `${mode} ${v}：${t}`); }
    await ev(`portfolios[0].holding.ethereum = 0`); assert((await add('ethereum', 'qty', '1')).includes('沒有持倉')); await ev(`portfolios[0].holding.ethereum = 10; renderAlerts()`);
    eqv(await ev(`JSON.stringify([floors, loadJSON('coin_floors')])`), was); eqv(await rest(), before);
    assert((await add('bitcoin', 'qty', '1')).includes('已設定 BTC 底倉 1')); assert((await head()).includes('已達底倉')); await add('bitcoin', 'qty', '0.4'); eqv([await head(), await item('s1')], [h0, a0]);
  });
  await check('儲存後清單各階、標題、底倉列立即更新；執行紀錄、提醒、持倉不變；不發通知', async ()=>{
    await setFloor('0.7'); assert((await row()).includes('底倉 0.7') && (await row()).includes('可賣 0.3'), await row());
    assert((await head()).includes('還剩可賣 0.3 BTC'), await head()); assert((await item('s1')).includes('≈ 0.045 BTC') && (await item('s2')).includes('≈ 0.06 BTC'), await item('s1'));
    assert((await status()).includes('0.4 → 0.7') && (await status()).includes('自動同步'), await status());
    eqv(await rest(), before); eqv(await ev(`[__push, document.querySelectorAll('#alert-banner .banner-item').length, loadJSON('coin_floors').bitcoin.qty]`), [[], 0, 0.7]);
    await setFloor('1'); assert((await head()).includes('已達底倉') && (await item('s1')).includes('已達底倉，不再賣出'), await head());
  });
  await check('自動同步到 Worker：送出新底倉，Worker 算出的數量一致；狀態中心時間更新；測試推播正常', async ()=>{
    await setFloor('0.7'); const t0 = await ev(`Date.now()`);
    assert(await waitFor(`JSON.parse(sessionStorage.w || '[]').some(x=>x[0] === 'config' && JSON.parse(x[1]).floors.bitcoin === 0.7)`, 12000), '沒有送出新底倉');
    await sleep(200); assert(await ev(`workerCfg.ok && workerCfg.lastPush >= ${t0} && document.querySelector('.status-center').textContent.includes('上次同步設定：' + fmtTime(workerCfg.lastPush))`));
    const cfg = (await configs()).pop(), w = await import('../worker/crypto-pie-worker.mjs'), px = usd => ({bitcoin: {usd, twd: usd * 32, chg24: 0}, ethereum: {usd: 3000, twd: 96000, chg24: 0}, tether: {usd: 1, twd: 32, chg24: 0}});
    eqv(w.evaluate(cfg, px(90000), {}, Date.now()).messages, [], '同步本身不觸發'); const m = w.evaluate(cfg, px(101000), {}, Date.now()).messages; assert(m.length === 1 && m[0].includes('0.045 BTC'), m.join());
    const s = await ev(`testWorker().then(()=>document.getElementById('worker-status').textContent)`); assert(s.includes('Telegram 已送出'), s);
  });
  await check('改回原值，數字全部還原；沒改就儲存不寫入', async ()=>{
    await setFloor('0.4'); eqv([await head(), await item('s1'), await rest()], [h0, a0, before]);
    const s = await ev(`JSON.stringify(floors)`); await click('edit'); await click('save'); assert((await status()).includes('沒有變更')); eqv(await ev(`JSON.stringify(floors)`), s);
  });
  await check('用 % 設定：切換時換算數值，存成固定數量，之後持倉變少也不變', async ()=>{
    await click('edit'); await put('mode', 'pct'); eqv(await val('value'), '40'); await put('mode', 'qty'); eqv(await val('value'), '0.4'); await put('mode', 'pct'); await put('value', '50'); assert((await msg()).includes('新底倉 0.5 BTC'), await msg());
    await ev(`floorField('value').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))`);
    eqv(await ev(`[floors.bitcoin.mode, floors.bitcoin.qty, floors.bitcoin.pct, floors.bitcoin.base]`), ['pct', 0.5, 50, 1]); assert((await item('s1')).includes('≈ 0.075 BTC'));
    await ev(`portfolios[0].holding.ethereum = 5; renderAlerts()`); assert((await row('ethereum')).includes('底倉 4') && (await row('ethereum')).includes('可賣 1')); await ev(`portfolios[0].holding.ethereum = 10; renderAlerts()`);
  });
  await check('提醒的編輯表單開著時改底倉：清單照樣更新，打到一半的備註還在', async ()=>{
    await ev(`document.querySelector('[data-id="s2"] [data-act="edit"]').click(); document.querySelector('.al-form [data-f="note"]').value = '打到一半'`);
    await setFloor('0.7'); assert((await item('s1')).includes('≈ 0.045 BTC') && (await item('s2')).includes('≈ 0.06 BTC'), await item('s1')); eqv(await ev(`document.querySelector('.al-form [data-f="note"]').value`), '打到一半');
    await ev(`document.querySelector('[data-act="form-cancel"]').click()`); eqv(await rest(), before);
  });
  await check('隱藏金額時，列、輸入框、預覽和刪除視窗都不露出數量', async ()=>{
    await setFloor('0.37'); await ev(`togglePrivacy()`); await click('edit'); eqv(await val('value'), ''); await put('value', '9'); const t = await row() + await ev(`document.querySelector('#floor-list').innerHTML`); assert(!/0\.37|0\.63/.test(t) && t.includes('•••'), t);
    await click('cancel'); await click('del'); assert(!/0\.\d/.test(await ev(`document.querySelector('dialog').textContent`))); await ev(`document.querySelector('dialog [data-cancel]').click(); togglePrivacy()`); await setFloor('0.7');
  });
  await check('桌面與手機、深色與淺色都不跑版，手機欄位夠大', async ()=>{
    for(const [w, h, m] of [[1366, 900, false], [390, 844, true], [320, 700, true]]) for(const th of ['light', 'dark']){
      await size(w, h, m); await ev(`theme !== '${th}' && toggleTheme()`); await shot(`floor-row-${w}-${th}`, '#floor-list'); await click('edit'); await sleep(100);
      eqv(await ev(`[document.documentElement.scrollWidth > document.documentElement.clientWidth, [...document.querySelectorAll('#floor-list *')].filter(e=>!['INPUT', 'SELECT'].includes(e.tagName) && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').length]`), [false, 0], `${w} ${th}`);
      if(m) eqv(await ev(`[...document.querySelectorAll('.floor-form input, .floor-form select, .floor-form button')].filter(e=>e.offsetHeight < 44 || (e.tagName !== 'BUTTON' && parseFloat(getComputedStyle(e).fontSize) < 16)).length`), 0);
      await shot(`floor-edit-${w}-${th}`, '.floor-form'); await click('cancel');
    }
    await ev(`theme !== 'light' && toggleTheme()`); await size(1366, 900);
  });
  await check('刪除用頁內確認，說明數量會變大；取消不刪、確認後全部可賣，其他資料完好', async ()=>{
    await ev(`__alerts.length = 0`); await click('del'); const t = await ev(`document.querySelector('dialog').textContent`); assert(t.includes('從 0.3 變成全部持倉 1 BTC') && t.includes('跟著變大'), t); await shot('floor-del', 'dialog');
    await ev(`document.querySelector('dialog [data-cancel]').click()`); eqv(await ev(`floors.bitcoin.qty`), 0.7); assert(await waitFor(`!document.querySelector('dialog')`));
    await click('del'); await ev(`document.querySelector('dialog [data-i="0"]').click()`); assert(await waitFor(`!floors.bitcoin && !document.querySelector('dialog')`));
    assert((await head()).includes('還剩可賣 1 BTC') && (await item('s1')).includes('≈ 0.15 BTC'), await head()); eqv(await ev(`[__alerts, __push, !!floorRow('bitcoin')]`), [[], [], false]); eqv(await rest(), before);
  });
  await check('重新整理後底倉、提醒、執行紀錄都還在', async ()=>{
    await navigate(ORIGIN + '/index.html'); eqv(await rest(), before); eqv(await ev(`floors`), {ethereum: {mode: 'pct', qty: 4, pct: 40, base: 10, at: 1}}); await ev(`localStorage.clear()`);
  });
});
