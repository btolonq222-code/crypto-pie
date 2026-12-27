// 提醒清單按幣種折疊的瀏覽器測試：分組、標題、排序、狀態標示、記住展開、舊備份、深淺色與手機版面。
//   node tests/browser-alerts.js   （離線，假資料放在拋棄式的瀏覽器設定檔；SHOTS=資料夾 會存下截圖）
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');

runSuite(async ({ORIGIN, send, ev, navigate, check, assert, eqv, sleep})=>{
  const shot = async name => {
    if(!process.env.SHOTS) return;
    await ev(`document.getElementById('alert-group-tools').scrollIntoView({block: 'start'}); scrollBy(0, -70)`); await sleep(250);
    const r = await send('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64'));
  };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const head = k => ev(`groupHead('${k}').textContent`), toggle = k => ev(`groupHead('${k}').click()`);
  const opened = () => ev(`[...document.querySelectorAll('#alert-list [data-group]')].filter(b=>b.getAttribute('aria-expanded') === 'true' && b.nextElementSibling.offsetHeight > 0).map(b=>b.dataset.group)`);
  const shown = () => ev(`[...document.querySelectorAll('#alert-list .al-g-body')].filter(b=>b.offsetHeight > 0).length`);
  const ids = k => ev(`[...groupHead('${k}').nextElementSibling.querySelectorAll('.alert-item')].map(x=>x.dataset.id)`);
  const allBtn = t => ev(`[...document.querySelectorAll('#alert-group-tools button')].find(b=>b.textContent === '${t}').click()`);
  const load = async () => { await navigate(ORIGIN + '/index.html'); await ev(`fetchPrices = async ()=>{}; window.__push = []; sendPush = t=>{ __push.push(t); }; setTab('alerts')`); };
  const A = (id, coin, act, op, value, more = {}) => ({id, kind: 'coin', coin, op, cur: 'USD', value, active: true, triggeredAt: null, ...(act ? {act} : {}), ...more});
  const alerts = [ // 故意打亂順序
    A('btc-s3', 'bitcoin', 'sell', 'above', 150000, {pct: 25}), A('ada-1', 'cardano', '', 'above', 2), A('btc-b1', 'bitcoin', 'buy', 'below', 60000, {amt: 25000, unit: 'USDT'}),
    {id: 'drift', kind: 'drift', pf: 'p1', coin: null, op: 'above', cur: '%', value: 5, active: true, triggeredAt: null}, A('btc-s1', 'bitcoin', 'sell', 'above', 100000, {pct: 15, note: '第一階'}),
    A('eth-s1', 'ethereum', 'sell', 'above', 4000, {pct: 10, active: false, triggeredAt: Date.now() - 6e4, hitValue: 4001}), A('btc-b2', 'bitcoin', 'buy', 'below', 70000, {cpct: 20}), A('sui-1', 'sui', 'sell', 'above', 5, {active: false}),
    {id: 'stable', kind: 'stable', coin: null, op: 'below', cur: '%', value: 10, active: true, triggeredAt: null}, A('btc-s2', 'bitcoin', 'sell', 'above', 126000, {pct: 20}),
    A('eth-s0', 'ethereum', 'sell', 'above', 3500, {pct: 10, active: false, triggeredAt: 1, done: 2}), A('night-1', 'midnight-3', 'buy', 'below', 0.04, {pct: 50})];
  await size(1366, 900);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); localStorage.clear();
    S('portfolios', [{id: 'p1', name: '主要', cryptos: ['bitcoin', 'ethereum', 'sui', 'cardano', 'midnight-3', 'tether'], holding: {bitcoin: 1, ethereum: 10, sui: 1000, cardano: 5000, 'midnight-3': 9000, tether: 80000}, cost: {bitcoin: 1000000}, target: {}, txs: []}]); S('active_portfolio', 'p1');
    const p = (usd)=>({usd, twd: usd * 32, chg24: 0, ts: now}); S('last_prices', {bitcoin: p(90000), ethereum: p(3000), sui: p(3), cardano: p(0.8), 'midnight-3': p(0.05), tether: p(1)}); S('usd2twdCache', {rate: 32, ts: now});
    S('coin_floors', {bitcoin: {mode: 'qty', qty: 0.4, at: 1}}); S('price_alerts', ${JSON.stringify(alerts)}); })()`);
  await load();
  const data = () => ev(`JSON.stringify([priceAlerts, floors, execLog, portfolios[0].holding, portfolios[0].cost, portfolios[0].txs, loadJSON('price_alerts')])`);
  const before = await data();

  await check('多幣種分組、全域提醒獨立在最後、預設全部折疊', async ()=>{
    eqv(await ev(`[...document.querySelectorAll('#alert-list [data-group]')].map(b=>b.dataset.group)`), ['bitcoin', 'ethereum', 'sui', 'cardano', 'midnight-3', '__global']);
    eqv(await shown(), 0); eqv(await ids('__global'), ['drift', 'stable']); assert((await head('__global')).includes('全域提醒2 條'));
    eqv(await ev(`document.querySelectorAll('#alert-list .alert-item').length`), alerts.length, '每條提醒剛好出現一次'); await shot('collapsed-1366-light');
  });
  await check('標題：條數、下一階價格與動作、還剩可賣、可用穩定幣', async ()=>{
    const h = await head('bitcoin'); assert(['BTC', '5 條', '下一階 ≥ US$ 100,000（距現價 +11.11%）', '賣出 可賣部位的 15%', '還剩可賣 0.6 BTC', '可用穩定幣 80,000'].every(x=>h.includes(x)), h);
    const n = await head('midnight-3'); assert(n.includes('下一階 ≤ US$ 0.04（距現價 -20.00%）') && n.includes('買回') && !n.includes('可賣 '), n);
  });
  await check('組內排序：賣出由低到高、買回由高到低；狀態標籤不同', async ()=>{
    eqv(await ids('bitcoin'), ['btc-s1', 'btc-s2', 'btc-s3', 'btc-b2', 'btc-b1']); eqv(await ids('ethereum'), ['eth-s0', 'eth-s1']);
    const st = id => ev(`(()=>{ const c = document.querySelector('[data-id="${id}"] .state-chip'), s = getComputedStyle(c); return [c.textContent, s.color + s.backgroundColor + s.borderStyle]; })()`);
    const l = await Promise.all(['btc-s1', 'eth-s1', 'eth-s0', 'sui-1'].map(st)); eqv(l.map(x=>x[0]), ['監控中', '已觸發', '已執行', '已暫停']); eqv(new Set(l.map(x=>x[1])).size, 4);
  });
  await check('折疊時看得出已觸發未處理；新觸發後標題更新、下一階往後移，推播照舊', async ()=>{
    assert((await head('ethereum')).includes('1 條已觸發待處理') && !(await head('bitcoin')).includes('待處理') && !(await head('sui')).includes('待處理'));
    await ev(`(()=>{ const p = {usd: 101000, twd: 101000 * 32, chg24: 0, ts: Date.now()}; Object.assign(pushCfg, {tgToken: '1:x', tgChat: '1', alerts: true}); lastPrices.bitcoin = p; checkAlerts({bitcoin: p}, true); })()`);
    const h = await head('bitcoin'); assert(h.includes('1 條已觸發待處理') && h.includes('下一階 ≥ US$ 126,000'), h); eqv(await shown(), 0);
    const p = await ev(`__push`); assert(p.length === 1 && p[0].includes('📝 第一階') && p[0].includes('0.09 BTC'), p.join());
    await ev(`Object.assign(pushCfg, {tgToken: '', tgChat: ''}); lastPrices.bitcoin = {usd: 90000, twd: 2880000, chg24: 0, ts: Date.now()}; priceAlerts = JSON.parse(${JSON.stringify(before)})[0]; savePriceAlerts(); renderAlerts()`);
  });
  await check('展開狀態重新整理後還在，價格刷新也不變；鍵盤焦點保留；不改動提醒資料', async ()=>{
    await toggle('bitcoin'); await toggle('__global'); eqv(await opened(), ['bitcoin', '__global']);
    await ev(`groupHead('bitcoin').focus(); lastPrices.bitcoin.usd = 91000; renderAlerts()`); eqv(await ev(`document.activeElement.dataset.group`), 'bitcoin'); eqv(await opened(), ['bitcoin', '__global']);
    await load(); eqv(await opened(), ['bitcoin', '__global']); await toggle('__global'); await load(); eqv(await opened(), ['bitcoin']);
    eqv(await data(), before); await ev(`toggleTheme()`); await toggle('ethereum'); await shot('open-1366-dark'); await toggle('ethereum'); await ev(`toggleTheme()`);
  });
  await check('編輯到一半折疊再展開，輸入還在；期間標題照樣更新', async ()=>{
    await ev(`document.querySelector('[data-id="btc-s2"] [data-act="edit"]').click(); document.querySelector('.al-form [data-f="note"]').value = '打到一半'`);
    await toggle('bitcoin'); await ev(`lastPrices.bitcoin = {usd: 120000, twd: 3840000, chg24: 0, ts: Date.now()}; renderAlerts()`); assert((await head('bitcoin')).includes('下一階 ≥ US$ 126,000'), await head('bitcoin'));
    await toggle('bitcoin'); eqv(await ev(`document.querySelector('.al-form [data-f="note"]').value`), '打到一半');
    await ev(`document.querySelector('[data-act="form-cancel"]').click(); lastPrices.bitcoin = {usd: 90000, twd: 2880000, chg24: 0, ts: Date.now()}; renderAlerts()`); assert((await head('bitcoin')).includes('US$ 100,000'));
  });
  await check('全部展開、全部折疊，重新整理後維持', async ()=>{
    await allBtn('全部展開'); eqv(await shown(), 6); await load(); eqv(await shown(), 6);
    await allBtn('全部折疊'); eqv(await shown(), 0); await load(); eqv(await shown(), 0); eqv(await data(), before);
  });
  await check('新增提醒會說明放在哪一組；刪除最後一條後該組消失', async ()=>{
    await ev(`document.getElementById('alert-target').value = 'tether'; document.getElementById('alert-target').dispatchEvent(new Event('change', {bubbles: true})); document.getElementById('alert-cur').value = 'USD'; document.getElementById('alert-value').value = '2'; addPriceAlert()`);
    assert((await ev(`document.getElementById('alert-add-status').textContent`)).includes('「USDT」')); eqv((await ids('tether')).length, 1);
    await ev(`groupHead('tether').nextElementSibling.querySelector('[data-act="del"]').click()`); eqv(await ev(`!!groupHead('tether')`), false); eqv(await data(), before);
  });
  await check('桌面與手機、深色與淺色都不跑版', async ()=>{
    for(const [w, h, m] of [[1366, 900, false], [390, 844, true], [320, 700, true]]) for(const th of ['light', 'dark']){
      await size(w, h, m); await ev(`theme !== '${th}' && toggleTheme()`);
      for(const t of ['全部折疊', '全部展開']){
        await allBtn(t); await sleep(100); eqv(await ev(`[document.documentElement.scrollWidth > document.documentElement.clientWidth, [...document.querySelectorAll('.al-g-head, .al-g-body, .al-g-body .alert-item')].filter(e=>e.scrollWidth > e.clientWidth + 1).length]`), [false, 0], `${w} ${th} ${t}`);
        await shot(`${t === '全部折疊' ? 'collapsed' : 'open'}-${w}-${th}`);
      }
    }
    await ev(`theme !== 'light' && toggleTheme()`); await size(1366, 900); await allBtn('全部折疊');
  });
  await check('匯入舊備份（沒有動作、備註、底倉欄位）後分組正常，展開狀態與底倉保留', async ()=>{
    await toggle('bitcoin');
    await ev(`(()=>{ const d = JSON.parse(JSON.stringify(buildBackup())); delete d.floors; delete d.exec_log; delete d.asset_history;
      d.price_alerts = [{id: 'o1', kind: 'coin', coin: 'ethereum', op: 'below', cur: 'TWD', value: 64000, active: true, triggeredAt: null}, {id: 'o2', kind: 'total', coin: null, op: 'above', cur: 'TWD', value: 9e6, active: true, triggeredAt: null}, {id: 'o3', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 95000, active: true, triggeredAt: null}, {id: 'o4', kind: 'coin', coin: 'dogecoin', op: 'above', cur: 'USD', value: 1, active: true, triggeredAt: null}];
      window.__old = JSON.stringify(d.price_alerts); applyBackupData(d); })()`);
    eqv(await ev(`[...document.querySelectorAll('#alert-list [data-group]')].map(b=>b.dataset.group)`), ['bitcoin', 'ethereum', 'dogecoin', '__global']); eqv(await opened(), ['bitcoin']);
    assert((await head('ethereum')).includes('下一階 ≤ NT$ 64,000（距現價 -33.33%）') && (await head('ethereum')).includes('只提醒') && (await head('dogecoin')).includes('等待價格'), await head('ethereum'));
    eqv(await ev(`[JSON.stringify(priceAlerts) === __old, floors.bitcoin.qty]`), [true, 0.4]);
  });
  await check('展開狀態不進備份、不觸發同步；測試資料清掉後清單是空的', async ()=>{
    const t = await ev(`localStorage.getItem('local_updated_at')`); await toggle('ethereum'); eqv(await ev(`[localStorage.getItem('local_updated_at'), JSON.stringify(buildBackup()).includes('alert_groups_open')]`), [t, false]);
    for(const id of await ev(`priceAlerts.map(a=>a.id)`)) await ev(`document.querySelector('[data-id="${id}"] [data-act="del"]').click()`);
    eqv(await ev(`[priceAlerts.length, document.getElementById('alert-list').innerHTML, document.getElementById('alert-group-tools').hidden]`), [0, '', true]);
    await ev(`localStorage.clear()`);
  });
});
