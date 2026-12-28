// 第三批功能的瀏覽器測試：交易來源與搜尋、匯入逐筆預覽與疑似重複、定期定額週期、K 線與小圖牆、隱私一致性、目錄、手機版面。
//   node tests/browser-extend.js            （離線；K 線與歷史價格用假資料；可以和其他瀏覽器測試同時執行）
//   --part=1（交易、匯入、定期定額、隱私）／--part=2（K 線、目錄、手機版）分開同時跑；SHOTS=資料夾 會存下截圖
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');
const PART = (process.argv.find(a=>a.startsWith('--part=')) || '').slice(7), part = n => !PART || PART === String(n);

runSuite(async ({ORIGIN, send, ev, navigate, waitFor, check, assert, eqv, sleep, state})=>{
  const shot = async (name, sel) => {
    if(!process.env.SHOTS) return;
    if(sel) await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({block: 'start'})`);
    await sleep(400);
    const r = await send('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64'));
  };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const text = id => ev(`document.getElementById('${id}').textContent`);
  const set = (id, v) => ev(`(()=>{ const i = document.getElementById('${id}'); if(i.type === 'checkbox') i.checked = ${JSON.stringify(v)}; else i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new Event('change', {bubbles: true})); })()`);
  const click = sel => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const FAKE = `(()=>{
    const base = {bitcoin: 60000, ethereum: 3000, pepe: 0.00001234, 'usd-coin': 1};
    const at = (id, i) => (base[id] || 1) * (id === 'usd-coin' ? 1 : 1 + 0.06 * Math.sin(i / 6 + id.length));
    getUsdHistory = async (id, from)=>{ const o = {}, end = localDateStr(); let i = 0; for(let d = from; d <= end; d = addDays(d, 1)) o[d] = at(id, i++); return o; };
    getHistFxRates = async dates=>({rates: Object.fromEntries(dates.map(d=>[d, 32.5])), missing: 0});
    getUsdToTwdRate = async ()=>32.5;
    fetchPrices = async ()=>{};
    window.__candles = [];
    fetchCandles = async (id, int, only)=>{
      window.__candles.push(id + '|' + int);
      if(window.__noCandles) throw new Error('offline');
      const step = {'1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5}[int], n = 200, end = Math.floor(Date.now() / step) * step;
      return {ex: 'binance', name: 'Binance', pair: coinSymbol(id) + '/USDT', unit: 'USDT', bar: KLINE_INTS[int], candles: Array.from({length: n}, (_, i)=>{ const a = at(id, i), b = at(id, i + 1); return {t: end - (n - 1 - i) * step, open: a, close: b, high: Math.max(a, b) * 1.01, low: Math.min(a, b) * 0.99}; })};
    };
  })()`;
  await size(1366, 768);
  let old;
  // 每一段都從同一份乾淨資料開始，不分段執行時也不會互相影響
  const start = async () => {
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`new Promise(r=>{ const q = indexedDB.deleteDatabase('crypto-pie'); q.onsuccess = q.onerror = q.onblocked = ()=>r(); })`);
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    localStorage.clear();
    const day = i => { const d = new Date(now - i * 864e5); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
    S('portfolios', [{id: 'p1', name: '主要', cryptos: ['bitcoin', 'ethereum', 'usd-coin', 'tether', 'pepe'], holding: {'usd-coin': 500, tether: 100, pepe: 5000000}, cost: {}, target: {}, txs: [
      {id: 't1', date: '2024-03-05', coin: 'bitcoin', type: 'buy', qty: 0.1, price: 1900000, fee: 0, note: '冷錢包', tag: '長期'},
      {id: 't2', date: '2024-04-05', coin: 'ethereum', type: 'buy', qty: 2, price: 100000, fee: 10, src: 'okx:123', note: 'OKX 匯入'},
      {id: 't3', date: '2024-05-05', coin: 'bitcoin', type: 'sell', qty: 0.02, price: 2100000, fee: 5},
      {id: 't4', date: '2024-06-05', coin: 'bitcoin', type: 'buy', qty: 0.01, price: 2000000, fee: 0, note: '定期定額'}]}]);
    S('active_portfolio', 'p1');
    S('last_prices', {bitcoin: {usd: 60000, twd: 1950000, chg24: 1, ts: now}, ethereum: {usd: 3000, twd: 97500, chg24: -2, ts: now}, tether: {usd: 1, twd: 32.5, chg24: 0, ts: now}, 'usd-coin': {usd: 1, twd: 32.5, chg24: 0, ts: now}, pepe: {usd: 0.00001234, twd: 0.000401, chg24: 9, ts: now}});
    S('usd2twdCache', {rate: 32.5, ts: now});
    // 舊版資料格式：每月一次的排程、已展開的 K 線
    S('dca_plans', [{id: 'd1', pfId: 'p1', coin: 'bitcoin', amount: 3000, day: 28, feePct: 0, tag: '', active: true, lastDone: day(0).slice(0, 7), start: '2024-01-01'}]);
    S('kline_opened', ['bitcoin']);
    S('price_alerts', [{id: 'a1', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 64000, active: true}]); })()`);
  old = await ev(`['portfolios', 'dca_plans', 'price_alerts'].map(k=>localStorage.getItem(k))`);
  await navigate(ORIGIN + '/index.html');
  await ev(FAKE);
  await ev(`renderAll(lastPrices)`);
  };

  if(part(1)){
  await start();
  console.log('交易紀錄');
  await check('舊資料載入後不變', async ()=>{
    const now = await ev(`[portfolios, dcaPlans, priceAlerts].map(x=>JSON.parse(JSON.stringify(x)))`), was = old.map(x=>JSON.parse(x));
    const s = l=>l.map(x=>Object.entries(x).sort()); eqv(s(now[0][0].txs), s(was[0][0].txs)); eqv(now[0][0].holding.pepe, 5000000); eqv(now[2], was[2]);
    eqv(Object.entries(now[1][0]).sort(), Object.entries(was[1][0]).sort());
  });
  await check('來源欄位與搜尋、類型、來源、日期篩選，可一次清除', async ()=>{
    await ev(`setTab('tx')`);
    const rows = ()=>ev(`[...document.querySelectorAll('#tx-list tr[data-tx]')].map(r=>r.dataset.tx).join()`);
    eqv(await ev(`[...document.querySelectorAll('#tx-list [data-label="來源"]')].map(x=>x.textContent)`), ['定期定額', '手動輸入', 'OKX 匯入', '手動輸入']);
    await set('tx-f-text', 'btc 冷錢包'); await sleep(300);
    eqv(await rows(), 't1'); assert((await text('tx-f-result')).includes('符合 1 筆'));
    await click('#tx-f-clear'); eqv(await rows(), 't4,t3,t2,t1');
    await set('tx-f-type', 'buy'); await set('tx-f-src', 'manual'); eqv(await rows(), 't1');
    await set('tx-f-type', ''); await set('tx-f-src', ''); await set('tx-f-from', '2024-04-01'); await set('tx-f-to', '2024-05-31'); eqv(await rows(), 't3,t2');
    await ev(`renderTxSection()`); eqv(await rows(), 't3,t2', '重畫後條件保留');
    await shot('b3-1-tx-filter', '#tx-filter-wrap');
    await set('tx-f-text', '找不到'); await sleep(300); assert((await text('tx-list')).includes('沒有符合條件'));
    await click('#tx-f-clear'); eqv(await ev(`document.getElementById('tx-f-clear').hidden`), true);
    assert(await ev(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('#tx-list .table-wrap').scrollWidth <= document.querySelector('#tx-list .table-wrap').clientWidth + 1`), '交易明細超出寬度');
  });
  await check('匯入：逐筆預覽，疑似重複預設不匯入，可以勾回來', async ()=>{
    const csv = 'Date,Side,Coin,Quantity,Price,Fee\n2024-03-05 10:00:00,buy,BTC,0.1,58000,1\n2024-03-08 10:00:00,buy,BTC,0.3,60000,1\n2024-03-09 11:00:00,sell,ETH,0.5,3000,0\n';
    await ev(`(async()=>{ await onImportFiles([new File([${JSON.stringify(csv)}], 'my.csv')]); })()`);
    assert(await waitFor(`!!document.querySelector('[data-imp-act="map-ok"]')`), '沒有欄位對應');
    await click('[data-imp-act="map-ok"]');
    assert(await waitFor(`!!document.querySelector('#imp-rows')`), await text('tx-import-panel'));
    eqv(await ev(`[document.getElementById('imp-rows').open, document.querySelectorAll('[data-imp-row]').length, document.querySelector('[data-imp-row]').checked, document.querySelector('[data-imp-act="ok"]').textContent]`), [true, 1, false, '確認匯入（2 筆）']);
    assert(/疑似重複：2024-03-05 買入 0\.1（手動輸入）/.test(await text('imp-rows')), await text('imp-rows'));
    await ev(`(()=>{ const c = document.querySelector('[data-imp-opt="rowsdup"]'); c.checked = false; c.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    eqv(await ev(`document.querySelectorAll('[data-imp-row]').length`), 3);
    await shot('b3-2-import', '#tx-import-panel'); await shot('b3-3-import-rows', '#imp-rows');
    const tick = (i, v)=>ev(`(()=>{ const c = document.querySelectorAll('[data-imp-row]')[${i}]; c.checked = ${v}; c.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await tick(0, true); eqv(await ev(`document.querySelector('[data-imp-act="ok"]').textContent`), '確認匯入（3 筆）');
    await tick(0, false); await tick(2, false); eqv(await ev(`document.querySelector('[data-imp-act="ok"]').textContent`), '確認匯入（1 筆）');
  });
  await check('匯入：可以回去重新設定欄位對應；匯入後可整批復原', async ()=>{
    await click('[data-imp-act="remap"]');
    assert(await waitFor(`!!document.querySelector('[data-map="qty"]')`));
    eqv(await ev(`document.querySelector('[data-map="qty"]').value`), 'Quantity');
    await click('[data-imp-act="map-ok"]');
    assert(await waitFor(`!!document.querySelector('[data-imp-act="ok"]')`));
    const before = await ev(`JSON.stringify(portfolios[0].txs)`);
    await click('[data-imp-act="ok"]');
    assert(await waitFor(`portfolios[0].txs.length === 6`), '匯入後 ' + await ev(`portfolios[0].txs.length`));
    eqv(await ev(`portfolios[0].txs.filter(t=>t.src && t.src.startsWith('csv:')).map(t=>[t.coin, t.type, t.qty])`), [['bitcoin', 'buy', 0.3], ['ethereum', 'sell', 0.5]]);
    await ev(`undoLastImport()`);
    eqv(await ev(`JSON.stringify(portfolios[0].txs)`), before);
  });

  console.log('定期定額');
  await check('舊排程顯示下次扣款日；穩定幣與每週、每月多日的排程', async ()=>{
    await ev(`document.getElementById('tx-dca-wrap').open = true`);
    const t = await text('dca-list'); assert(/每月 28 號買/.test(t) && /下次扣款 \d{4}-\d{2}-28（週.，/.test(t) && /之後 /.test(t), t);
    assert(await ev(`[...document.getElementById('dca-coin').options].some(o=>o.value === 'tether')`), '穩定幣不在清單');
    await set('dca-coin', 'usd-coin'); await set('dca-amt', '1000'); await set('dca-freq', 'week'); await set('dca-wd', '1');
    assert((await text('dca-preview')).includes('每週一') && (await text('dca-preview')).includes('平均每月約 NT$ 4,348'), await text('dca-preview'));
    eqv(await ev(`['dca-day-wrap', 'dca-wd', 'dca-every-wrap'].map(i=>document.getElementById(i).hidden)`), [true, false, true]);
    await ev(`(()=>{ const d = new Date(); d.setDate(d.getDate() - 20); /* 含今天共 21 天：不論今天星期幾都剛好 3 個週一 */ document.getElementById('dca-start').value = localDateStr(d); addDcaPlan(); })()`);
    const p = await ev(`JSON.parse(JSON.stringify(dcaPlans.at(-1)))`); eqv([p.freq, p.wd, p.every, p.coin], ['week', 1, 1, 'usd-coin']);
    assert(/漏掉 2 期/.test(await text('dca-list')) && /到期，還沒記錄/.test(await text('dca-list')), await text('dca-list'));
    await set('dca-freq', 'month'); await set('dca-day', '6、16、31'); assert((await text('dca-preview')).includes('每月 6、16、31 號'));
    await shot('b3-4-dca', '#tx-dca-wrap');
    await set('dca-day', '40'); assert((await text('dca-preview')).startsWith('⚠'));
  });
  await check('記錄每週排程：先補記漏掉的，再記這一期；手動持倉轉成期初', async ()=>{
    const id = await ev(`dcaPlans.at(-1).id`), n = await ev(`portfolios[0].txs.length`);
    await ev(`recordDca('${id}')`);
    eqv(await ev(`[portfolios[0].txs.length - ${n}, portfolios[0].txs.filter(t=>t.coin === 'usd-coin' && t.note === '定期定額').length, dcaMissed(dcaPlans.at(-1), localDateStr()).length, dcaDue(dcaPlans.at(-1), localDateStr()), dcaPlans.at(-1).lastDone.length]`), [4, 3, 0, null, 10]);
    assert(await ev(`Math.abs(portfolios[0].holding['usd-coin'] - 500 - 3 * 1000 / 32.5) < 0.01`));
    eqv(await ev(`JSON.parse(JSON.stringify(normalizeDcaPlan(loadJSON('dca_plans').at(-1)))).freq`), 'week');
  });

  console.log('隱私模式');
  await check('隱藏金額：報表預設遮蔽；取消時先警告；CSV 先警告；推播說明', async ()=>{
    await ev(`togglePrivacy(); document.getElementById('tx-report-wrap').open = true; renderReportForm(); document.getElementById('report-year').value = '2024'; window.__doc = ''; window.open = ()=>({document: {open(){}, write(h){ window.__doc = h; }, close(){}}}); window.__alerts.length = 0`);
    eqv(await ev(`document.getElementById('report-mask').checked`), true);
    await ev(`openAnnualReport()`);
    assert(await ev(`window.__doc.includes('已隱藏金額與數量') && !/\\d{2,3},\\d{3}/.test(window.__doc) && !window.__alerts.length`));
    await ev(`document.getElementById('report-mask').checked = false; openAnnualReport()`);
    assert(await ev(`window.__alerts.some(x=>x.includes('隱藏金額') && x.includes('報表')) && /\\d{2,3},\\d{3}/.test(window.__doc)`));
    await ev(`window.__alerts.length = 0; window.__c = confirm; confirm = ()=>false; window.__dl = 0; const _d = downloadBlob; downloadBlob = ()=>{ window.__dl++; }; exportCSV('txs'); const a = window.__dl; confirm = window.__c; exportCSV('txs'); window.__r = [a, window.__dl]; downloadBlob = _d`);
    eqv(await ev(`window.__r`), [0, 1]);
    await ev(`setTab('alerts')`);
    assert((await text('push-mask-note')).includes('換成 ****'));
    await set('push-mask', 'off'); assert((await text('push-mask-note')).includes('仍看得到'));
    await set('push-mask', 'auto'); await shot('b3-5-push', '#push-mask');
    await ev(`setTab('all'); allOpen || document.querySelector('[data-toc-all]').click()`); await sleep(300);
    const t0 = await ev(`document.querySelector('.container').innerText`); let t;
    assert(!/NT\$ ?\d{2,3},\d{3}|\d,\d{3},\d{3}/.test(t = t0.replace(/1,950,000|97,500|64,000|1,900,000|2,100,000|2,000,000|100,000/g, '')), '還看得到：' + (t.match(/.{0,20}(NT\$ ?\d{2,3},\d{3}|\d,\d{3},\d{3}).{0,10}/) || [''])[0]); // 幣價和成交單價本來就會顯示
    await ev(`document.querySelector('[data-toc-all]').click(); togglePrivacy(); setTab('assets')`);
  });
  }

  if(part(2)){
  await start();
  console.log('K 線');
  await check('沒進 K 線分頁時不下載；進入後自動展開上次的圖', async ()=>{
    eqv(await ev(`[window.__candles.length, document.querySelectorAll('.own-chart').length]`), [0, 0]);
    await ev(`setTab('kline')`);
    assert(await waitFor(`document.querySelectorAll('.own-chart canvas').length > 0`), await text('all-kline-blocks'));
    eqv(await ev(`window.__candles`), ['bitcoin|1d']);
  });
  await check('疊加買入均價與提醒價位，標明交易所、計價幣別、和頁首幣價的差距', async ()=>{
    const b = `document.querySelector('.kline-block[data-coin="bitcoin"]')`, t = await ev(`${b}.textContent`);
    eqv(await ev(`${b}._own.lines.length`), 2);
    assert(/買入均價 NT\$ 1,9/.test(t) && /漲到 US\$ 64,000 時提醒/.test(t) && /Binance BTC\/USDT，以 USDT 計價（日線）/.test(t) && /頁首幣價：CoinGecko.*和圖表差/.test(t), t);
    await shot('b3-6-kline', '#pane-kline'); await shot('b3-7-kline-big', '.kline-block[data-coin="bitcoin"]');
    await ev(`priceAlerts.push({id: 'a2', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'TWD', value: 1800000, active: true}); renderAll(lastPrices)`);
    eqv(await ev(`${b}._own.lines.length`), 3);
    await ev(`togglePrivacy()`); const h = await ev(`${b}.textContent + document.getElementById('kline-wall').textContent`);
    assert(!h.includes('買入均價 NT$') && !h.includes('比均價') && await ev(`${b}._own.lines.length`) === 2, h);
    await ev(`togglePrivacy()`);
  });
  await check('小圖牆：每個非穩定幣一張，可切期間，點一下開大圖', async ()=>{
    assert(await waitFor(`document.querySelectorAll('#kline-wall svg').length === 3`), await text('kline-wall'));
    eqv(await ev(`[...document.querySelectorAll('.wall-cell')].map(x=>x.dataset.wall)`), ['bitcoin', 'ethereum', 'pepe']);
    assert(/比均價/.test(await text('kline-wall')));
    const a = await text('kline-wall'); await click('#wall-range [data-days="7"]'); assert(a !== await text('kline-wall'));
    await click('.wall-cell[data-wall="pepe"]');
    assert(await waitFor(`!!document.querySelector('.kline-block[data-coin="pepe"] .own-chart canvas')`));
    assert((await ev(`document.querySelector('.kline-block[data-coin="pepe"] .kline-legend').textContent`)).includes('0.0000'), '小數位數不夠');
  });
  await check('切換週期與 TradingView；失敗可重試；深色模式', async ()=>{
    await click('#kline-int [data-int="4h"]');
    assert(await waitFor(`document.querySelectorAll('.own-chart canvas').length > 0 && document.querySelector('.kline-block[data-coin="bitcoin"] .kline-title').textContent.includes('4 小時')`));
    await ev(`toggleTheme()`); assert(await waitFor(`document.querySelectorAll('.own-chart canvas').length > 0`)); await sleep(500);
    await shot('b3-8-kline-dark', '#pane-kline'); await ev(`toggleTheme()`);
    await ev(`tvSymbolCache.bitcoin = 'BINANCE:BTCUSDT'; tvSymbolCache.pepe = 'BINANCE:PEPEUSDT'`);
    await click('#kline-mode [data-mode="tv"]');
    assert(await waitFor(`document.querySelectorAll('.kline-block iframe').length > 0`));
    eqv(await ev(`[document.querySelectorAll('.own-chart').length, document.getElementById('kline-int').hidden]`), [0, true]);
    await ev(`window.__noCandles = true`); await click('#kline-mode [data-mode="own"]');
    assert(await waitFor(`!!document.querySelector('.kline-block[data-coin="bitcoin"][data-failed]')`, 20000));
    await ev(`window.__noCandles = false`); await click('.kline-block[data-coin="bitcoin"] .kline-toggle');
    assert(await waitFor(`!!document.querySelector('.kline-block[data-coin="bitcoin"] .own-chart canvas')`));
    await click('#kline-int [data-int="1d"]');
  });
  await check('穩定幣 K 線預設收合，展開後才下載，會記住', async ()=>{
    eqv(await ev(`[document.getElementById('kline-stable').open, [...document.querySelectorAll('#stable-kline-blocks .kline-block')].map(x=>x.dataset.coin), document.getElementById('kline-stable-names').textContent]`), [false, ['usd-coin', 'tether'], 'USDC、USDT']);
    await ev(`document.getElementById('kline-stable').open = true`); await sleep(200);
    await click('.kline-block[data-coin="tether"] .kline-toggle'); await click('.kline-block[data-coin="usd-coin"] .kline-toggle');
    assert(await waitFor(`!!document.querySelector('.kline-block[data-coin="usd-coin"] .own-chart canvas')`));
    assert((await ev(`document.querySelector('.kline-block[data-coin="tether"]').textContent`)).includes('計價單位'));
    eqv(await ev(`localStorage.getItem('kline_stable')`), '1');
    await click('.kline-block[data-coin="usd-coin"] .kline-toggle'); eqv(await ev(`!!document.querySelector('.kline-block[data-coin="usd-coin"] .own-chart')`), false);
  });

  console.log('目錄');
  await check('目錄列出各分頁的項目，點了就跳過去並展開', async ()=>{
    await ev(`setTab('all')`);
    eqv(await ev(`[document.querySelectorAll('.tab-pane:not([hidden])').length, document.querySelectorAll('.toc-tab').length, document.getElementById('tab-all').textContent]`), [0, 8, '目錄']);
    await shot('b3-9-toc');
    const go = t => ev(`[...document.querySelectorAll('#toc li button')].find(b=>b.textContent.includes('${t}')).click()`);
    await go('定期定額排程');
    eqv(await ev(`[mainTab, document.getElementById('tx-dca-wrap').open]`), ['tx', true]);
    const y = await ev(`document.getElementById('tx-dca-wrap').getBoundingClientRect().top`); assert(y > 0 && y < 400, '位置 ' + y);
    await ev(`setTab('all')`); await go('風險指標'); eqv(await ev(`mainTab`), 'analysis');
    await ev(`setTab('all')`); await click('[data-toc-set="sync"]'); eqv(await ev(`document.getElementById('settings-panel').hidden`), false); await ev(`toggleSettings(false)`);
  });
  await check('可以攤開成一頁，有回目錄按鈕', async ()=>{
    await ev(`setTab('all')`); await click('[data-toc-all]');
    eqv(await ev(`[document.querySelectorAll('.tab-pane:not([hidden])').length, getComputedStyle(document.getElementById('toc-back')).display]`), [7, 'block']);
    await ev(`[...document.querySelectorAll('#toc li button')].find(b=>b.textContent.includes('小圖牆')).click()`);
    const y = await ev(`document.getElementById('wall-section').getBoundingClientRect().top`); eqv([await ev(`mainTab`), y > 0 && y < 200], ['all', true], y);
    await click('#toc-back'); assert(await ev(`document.getElementById('toc').getBoundingClientRect().top`) >= 0);
    await click('[data-toc-all]'); await ev(`setTab('assets')`);
    eqv(await ev(`getComputedStyle(document.getElementById('toc-back')).display`), 'none');
  });

  console.log('手機版');
  await check('手機 390px：各分頁沒有整頁橫向捲動、字級不小於 12px、輸入框 16px', async ()=>{
    await size(390, 844, true); await sleep(300);
    await ev(`document.querySelectorAll('.tab-pane details').forEach(d=>d.open = true)`);
    const bad = [];
    for(const t of ['assets', 'tx', 'hist', 'analysis', 'accounts', 'alerts', 'kline', 'all']){
      await ev(`setTab('${t}'); scrollTo(0, 0)`); await sleep(700);
      const r = await ev(`(()=>{ const vis = e=>e.offsetParent !== null, out = [];
        if(document.documentElement.scrollWidth > innerWidth) out.push('整頁寬 ' + document.documentElement.scrollWidth);
        for(const e of document.querySelectorAll('.container *')){ if(!vis(e) || !e.childNodes.length || e.closest('.own-chart, .sr-only')) continue;
          if([...e.childNodes].some(n=>n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 12) out.push('字太小 ' + e.className + ' ' + e.textContent.slice(0, 15)); }
        for(const e of document.querySelectorAll('.container input:not([type=checkbox]):not([type=file]), .container select')) if(vis(e) && parseFloat(getComputedStyle(e).fontSize) < 16) out.push('輸入框 ' + (e.id || e.className || e.name) + ' ' + getComputedStyle(e).fontSize);
        return [...new Set(out)]; })()`);
      if(r.length) bad.push(t + ': ' + r.join(' / '));
      await shot('b3-m-' + t);
    }
    assert(!bad.length, bad.join('\n').replace(/\n/g, ' ‖ '));
  });
  await check('手機：要橫向捲動的表格，第一欄固定、看得出可以捲', async ()=>{
    await ev(`setTab('tx')`); await sleep(200);
    const r = await ev(`[...document.querySelectorAll('#pane-tx .table-wrap')].filter(w=>w.offsetParent && w.scrollWidth > w.clientWidth + 1).map(w=>{ w.scrollLeft = 120; const c = w.querySelector('tbody td'); const ok = Math.abs(c.getBoundingClientRect().left - w.getBoundingClientRect().left) < 2; w.scrollLeft = 0; return ok; })`);
    assert(r.length && r.every(Boolean), JSON.stringify(r));
    await shot('b3-m-summary', '#tx-summary');
  });
  }
});
