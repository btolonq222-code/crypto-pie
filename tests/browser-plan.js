// 提醒計畫的瀏覽器測試：備註、底倉、賣出／買回階梯、執行紀錄與年度估算、回落與指標提醒、深淺色與手機版面。
//   node tests/browser-plan.js   （離線，行情用假資料；可以和其他瀏覽器測試同時執行；SHOTS=資料夾 會存下截圖）
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');

runSuite(async ({ORIGIN, send, ev, navigate, check, assert, eqv, sleep})=>{
  const shot = async (name, sel = '#pane-alerts') => {
    if(!process.env.SHOTS) return;
    await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({block: 'start'})`); await sleep(300);
    const r = await send('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64'));
  };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const set = (id, v) => ev(`(()=>{ const i = document.getElementById('${id}'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new Event('change', {bubbles: true})); })()`);
  const text = id => ev(`document.getElementById('${id}').textContent`);
  const item = id => ev(`document.querySelector('#alert-list [data-id="${id}"]').textContent.replace(/\\s+/g, ' ')`);
  const act = (id, a) => ev(`document.querySelector('#alert-list [data-id="${id}"] [data-act="${a}"]').click()`);
  const field = (f, v) => ev(`document.querySelector('#alert-list .al-form [data-f="${f}"]').value = ${JSON.stringify(v)}`);
  const lastId = () => ev(`priceAlerts[priceAlerts.length - 1].id`);
  const add = async (cur, op, value, more = {}) => {
    await set('alert-target', 'bitcoin'); await set('alert-cur', cur); if(op) await set('alert-op', op);
    for(const [k, v] of Object.entries(more)) await set('alert-' + k, v);
    await set('alert-value', String(value)); await ev(`addPriceAlert()`); return lastId();
  };
  const price = usd => ev(`(()=>{ const p = {usd: ${usd}, twd: ${usd} * 32, chg24: 0, ts: Date.now()}; lastPrices.bitcoin = p; checkAlerts({bitcoin: p}, true); })()`);
  await size(1366, 900);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); localStorage.clear();
    S('portfolios', [{id: 'p1', name: '主要', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {bitcoin: 1000000}, target: {}, txs: []}]); S('active_portfolio', 'p1');
    S('last_prices', {bitcoin: {usd: 90000, twd: 2880000, chg24: 0, ts: now}}); S('usd2twdCache', {rate: 32, ts: now});
    S('price_alerts', [{id: 'old', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 500000, active: true, triggeredAt: null}]); })()`);
  const before = await ev(`['portfolios', 'price_alerts'].map(k=>localStorage.getItem(k))`);
  await navigate(ORIGIN + '/index.html');
  await ev(`fetchPrices = async ()=>{}; fetchCandles = async ()=>({name: '測試', candles: [{t: Date.now() - 20 * 864e5, high: 125000, close: 1}]});
    fetchMvrv = async ()=>{ if(window.__bad) throw new Error('HTTP 503'); return {btc: {v: 3.6, time: new Date(Date.now() - 864e5).toISOString()}}; };
    window.__push = []; sendPush = t=>{ __push.push(t); }; Object.assign(pushCfg, {tgToken: '1:x', tgChat: '1', alerts: true}); setTab('alerts')`);

  await check('舊提醒與持倉沒有被改動，沒有備註時不顯示空白行', async ()=>{
    eqv(await ev(`[priceAlerts, portfolios[0].holding]`), [JSON.parse(before[1]), JSON.parse(before[0])[0].holding]);
    assert(!(await ev(`!!document.querySelector('#alert-list .al-line')`)));
  });
  let a, b;
  await check('底倉用 % 設定，換算成固定數量；新增賣出階梯時預覽數量', async ()=>{
    await set('floor-mode', 'pct'); await set('floor-value', '40'); await ev(`saveFloorForm()`);
    assert((await text('floor-list')).includes('底倉 0.4'), await text('floor-list'));
    await set('alert-target', 'bitcoin'); await set('alert-act', 'sell'); await set('alert-pct', '15');
    assert((await text('alert-plan-preview')).includes('≈ 0.09 BTC'), await text('alert-plan-preview'));
  });
  await check('備註跳脫 HTML、可以編輯，重新整理後還在', async ()=>{
    a = await add('USD', 'above', 100000, {act: 'sell', pct: '15', note: '<img src=x onerror="window.__xss=1">第一階'});
    b = await add('USD', 'above', 126000, {act: 'sell', pct: '20'});
    assert((await item(a)).includes('<img src=x') && !(await ev(`!!document.querySelector('#alert-list img') || !!window.__xss`)));
    await act(a, 'edit'); await field('note', '賣第一階 "15%"');
    await price(91000); eqv(await ev(`document.querySelector('.al-form [data-f="note"]').value`), '賣第一階 "15%"', '刷新時不蓋掉輸入');
    await shot('edit', '#alert-list'); await act(a, 'form-ok');
    assert((await item(a)).includes('📝 賣第一階 "15%"') && (await item(a)).includes('0.09 BTC'), await item(a));
    eqv(await ev(`JSON.parse(localStorage.getItem('price_alerts')).find(x=>x.id === '${a}').note`), '賣第一階 "15%"');
  });
  await check('觸發後推播有備註與數量；標記已執行後下一階重算、不再提醒', async ()=>{
    await price(101000);
    const p = await ev(`__push`); assert(p.length === 1 && ['🔴賣出', '📝 賣第一階', '0.09 BTC'].every(x=>p[0].includes(x)), p.join());
    await act(a, 'exec'); eqv(await ev(`['price', 'qty'].map(f=>document.querySelector('.al-form [data-f="' + f + '"]').value)`), ['101000', '0.09']);
    await shot('exec', '#alert-list'); await field('price', '100000'); await act(a, 'form-ok');
    const t = await item(a); assert(t.includes('已執行，不再提醒') && t.includes('估算獲利 NT$ +198,000'), t); // (3,200,000 − 1,000,000) × 0.09
    assert((await item(b)).includes('≈ 0.102 BTC'), await item(b));
    await price(102000); eqv(await ev(`__push.length`), 1);
    assert((await text('exec-summary')).includes('198,000'));
  });
  await check('買回：依賣出均價帶入門檻，和賣出分得出來', async ()=>{
    await set('alert-target', 'bitcoin'); await set('alert-cur', 'USD'); await set('alert-act', 'buy'); await set('alert-below', '30');
    eqv(await ev(`[document.getElementById('alert-value').value, document.getElementById('alert-op').value]`), ['70000', 'below']);
    const c = await add('USD', 'below', 70000, {act: 'buy', pct: '25', note: '分批買回'});
    const t = await item(c); assert(t.includes('🟢 買回') && t.includes('≈ 0.0225 BTC') && (await item(b)).includes('🔴 賣出'), t);
  });
  await check('回落與 MVRV 提醒：觸發後暫停；抓取失敗時說明', async ()=>{
    const t = await add('TRAIL', '', 15, {days: '90', note: '移動停利'}); await sleep(200); await price(110000);
    assert((await item(t)).includes('高點 US$ 125,000'), await item(t));
    await price(105000); const s = await item(t); assert(s.includes('回落 16.00%') && s.includes('重新啟用'), s);
    const n = await ev(`__push.length`); await price(104000); eqv(await ev(`__push.length`), n);
    await ev(`window.__bad = true`); const m = await add('MVRV', 'above', 3.5, {note: '看頂'}); await sleep(200); assert((await item(m)).includes('抓取失敗'), await item(m));
    await ev(`window.__bad = false; indErrAt = 0; ensurePlanData()`); assert((await item(m)).includes('MVRV 3.600') && (await item(m)).includes('Coin Metrics'));
    await price(104000); assert((await ev(`__push[__push.length - 1]`)).includes('📝 看頂'));
  });
  await check('已達底倉的顯示；三個範本都有備註欄', async ()=>{
    await ev(`portfolios[0].holding.bitcoin = 0.4; renderAlerts()`); assert((await item(b)).includes('已達底倉，不再賣出'), await item(b));
    await ev(`portfolios[0].holding.bitcoin = 1; renderAlerts()`);
    for(const [k, note] of [['cost', '停損'], ['drift', '再平衡'], ['stable', '補現金']]){ await set(`tpl-${k}-note`, note); await ev(`addAlertTemplate('${k}')`); }
    eqv(await ev(`priceAlerts.slice(-3).map(x=>x.note)`), ['停損', '再平衡', '補現金']);
  });
  let d;
  await check('以金額買回：預覽、清單額度、超過餘額警告、編輯切換、執行後重算', async ()=>{
    await ev(`window.__keep = JSON.stringify([portfolios[0].cryptos, portfolios[0].holding, execLog]); execLog = []; portfolios[0].cryptos = ['bitcoin', 'tether']; portfolios[0].holding = {bitcoin: 1, tether: 100000}; renderAlertForm(); renderAlerts()`); await price(50000);
    await set('alert-target', 'bitcoin'); await set('alert-act', 'buy'); await set('alert-mode', 'amt');
    eqv(await ev(`['mode', 'pct', 'amt', 'cpct'].map(x=>document.getElementById('alert-' + x + '-row').hidden)`), [false, true, false, true]);
    const pv = () => text('alert-plan-preview');
    await set('alert-amt', '25000'); assert((await pv()).includes('25,000 USDT ≈ 0.5 BTC'), await pv());
    await set('alert-amt', '150000'); assert((await pv()).includes('⚠') && (await pv()).includes('最多買 2 BTC') && (await ev(`document.getElementById('alert-plan-preview').className`)) === 'warn', await pv());
    await set('alert-mode', 'cpct'); await set('alert-cpct', '25'); assert((await pv()).includes('25,000 USDT ≈ 0.5 BTC'), await pv());
    d = await add('USD', 'below', 1000, {act: 'buy', mode: 'amt', amt: '150000'}); const e = await add('USD', 'below', 1000, {act: 'buy', mode: 'cpct', cpct: '25'});
    assert((await item(d)).includes('目前可用穩定幣 100,000') && (await item(d)).includes('金額不足') && (await item(b)).includes('目前還剩可賣 0.6 BTC'), await item(b));
    await shot('cash-short', '#alert-list'); await act(d, 'edit');
    const vis = () => ev(`[...document.querySelectorAll('.al-form [data-m]')].filter(x=>!x.hidden).map(x=>x.dataset.m).join()`), pick = (f, v) => ev(`(()=>{ const i = document.querySelector('.al-form [data-f="${f}"]'); i.value = '${v}'; i.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    eqv(await vis(), 'buy,amt'); await pick('mode', 'cpct'); eqv(await vis(), 'buy,cpct'); await pick('act', 'sell'); eqv(await vis(), 'pct'); await pick('act', 'buy'); await pick('mode', 'amt');
    await field('amt', '25000'); await act(d, 'form-ok'); assert((await item(d)).includes('25,000 USDT ≈ 0.5 BTC'), await item(d));
    await act(d, 'exec'); eqv(await ev(`['price', 'qty', 'stb'].map(f=>document.querySelector('.al-form [data-f="' + f + '"]').value)`), ['50000', '0.5', 'tether']); await act(d, 'form-ok');
    assert((await item(e)).includes('目前可用穩定幣 75,000') && (await item(e)).includes('18,750 USDT ≈ 0.375 BTC') && (await item(d)).includes('餘額還沒反映'), await item(e));
    await ev(`portfolios[0].holding = {bitcoin: 1.5, tether: 75000}; renderAlerts()`); assert((await item(e)).includes('目前可用穩定幣 75,000') && !(await item(d)).includes('還沒反映'), await item(d));
    await act(b, 'exec'); await field('qty', '0.22'); await act(b, 'form-ok'); assert((await item(b)).includes('已執行'));
    await act(b, 'undo-exec'); assert((await item(b)).includes('還剩可賣 1.1 BTC'), await item(b)); await act(d, 'undo-exec');
  });
  await check('深色、淺色與手機寬度不跑版', async ()=>{
    for(const [w, h, m] of [[1366, 900, false], [390, 844, true]]) for(const th of ['light', 'dark']){
      await size(w, h, m); await ev(`theme !== '${th}' && toggleTheme(); document.getElementById('alert-banner').innerHTML = ''`); await sleep(200);
      if(m) await act(b, 'edit');
      eqv(await ev(`document.documentElement.scrollWidth > innerWidth`), false, `${w} ${th}`);
      const small = await ev(`[...document.querySelectorAll('#pane-alerts input, #pane-alerts select')].filter(e=>e.offsetParent && e.type !== 'checkbox' && parseFloat(getComputedStyle(e).fontSize) < 16).length`); if(m) eqv(small, 0);
      await shot(`list-${w}-${th}`, '#alert-target'); if(m) await act(b, 'form-cancel');
      for(const mode of ['edit', 'exec']){ await act(d, mode); eqv(await ev(`document.documentElement.scrollWidth > innerWidth`), false, `買回 ${mode} ${w}`); await shot(`buy-${mode}-${w}-${th}`, `#alert-list [data-id="${d}"]`); await act(d, 'form-cancel'); }
      await set('alert-target', 'bitcoin'); await set('alert-act', 'buy'); await set('alert-mode', 'amt'); await set('alert-amt', '150000'); eqv(await ev(`document.documentElement.scrollWidth > innerWidth`), false, `新增 ${w}`); await shot(`new-${w}-${th}`, '#alert-target');
      await shot(`floor-${w}-${th}`, '#floor-coin');
    }
  });
  await check('刪除測試提醒、執行紀錄與底倉後，原本的資料完好', async ()=>{
    await ev(`[portfolios[0].cryptos, portfolios[0].holding, execLog] = JSON.parse(__keep); renderAlerts()`);
    for(const id of await ev(`priceAlerts.map(x=>x.id).filter(x=>x !== 'old')`)) await act(id, 'del');
    await ev(`document.querySelectorAll('[data-exec-del]').forEach(x=>x.click()); document.querySelector('[data-floor-act="del"]').click(); document.querySelector('dialog [data-i="0"]').click()`); await sleep(100);
    eqv(await ev(`[floors, execLog]`), [{}, []]);
    await navigate(ORIGIN + '/index.html');
    const now = await ev(`[portfolios[0].holding, portfolios[0].cost, priceAlerts]`), was = [JSON.parse(before[0])[0].holding, JSON.parse(before[0])[0].cost, JSON.parse(before[1])];
    eqv(now, was);
  });
});
