// 決策功能的瀏覽器測試：圓餅圖分組、目前 vs 目標、再平衡、走勢圖、分析頁自動計算、情境、狀態中心、餘額預覽、提醒範本。
//   node tests/browser-decision.js            （離線；歷史價格用假資料；可以和其他瀏覽器測試同時執行）
//   --part=1（資產、走勢）／--part=2（分析、同步、提醒、手機版）分開同時跑；SHOTS=資料夾 會存下截圖
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');
const PART = (process.argv.find(a=>a.startsWith('--part=')) || '').slice(7), part = n => !PART || PART === String(n);

runSuite(async ({ORIGIN, send, ev, navigate, waitFor, check, assert, eqv, sleep})=>{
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

  // 假的歷史價格、匯率與 BTC 走勢；總值在 10 天前因為改了數量跳升
  const FAKE = `(()=>{
    const wave = (id, i) => ({bitcoin: 60000, ethereum: 3000, solana: 100, pepe: 0.01}[id] || 1) * (1 + 0.05 * Math.sin(i / 7 + id.length) + 0.01 * Math.cos(i * 1.7 + id.length));
    window.__hist = 0;
    getUsdHistory = async (id, from)=>{ window.__hist++; const o = {}, end = localDateStr(); let i = 0; for(let d = from; d <= end; d = addDays(d, 1)) o[d] = STABLE_IDS.has(id) ? 1 : wave(id, i++); return o; };
    getHistFxRates = async dates=>({rates: Object.fromEntries(dates.map(d=>[d, 32.5]))});
    ensureBtcHistory = async ()=>{};
    const px = {}; for(let i = 0; i <= 60; i++) px[addDays(localDateStr(), i - 60)] = wave('bitcoin', i);
    btcHist = {ts: Date.now(), prices: px};
    fetchPrices = async ()=>{}; // 離線時不要用失敗的抓價蓋掉畫面
  })()`;
  await size(1366, 768);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  const seed = [{id: 'p1', name: '主要', cryptos: ['bitcoin', 'ethereum', 'tether', 'solana', 'pepe'], holding: {bitcoin: 0.5, ethereum: 4, tether: 2000, solana: 60, pepe: 100000},
    cost: {bitcoin: 1500000, ethereum: 100000}, target: {bitcoin: 40, ethereum: 30, tether: 20, solana: 10}, txs: []},
    {id: 'p2', name: '定投', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {}, txs: []}];
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    localStorage.clear();
    const day = i => { const d = new Date(now - i * 864e5); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
    const pfs = ${JSON.stringify(seed)}; pfs[1].txs = [{id: 't1', date: day(30), coin: 'bitcoin', type: 'buy', qty: 0.02, price: 1900000, fee: 0}, {id: 't2', date: day(5), coin: 'bitcoin', type: 'sell', qty: 0.01, price: 1950000, fee: 0}];
    S('portfolios', pfs); S('active_portfolio', 'p1');
    S('last_prices', {bitcoin: {usd: 60000, twd: 1950000, chg24: 1, ts: now}, ethereum: {usd: 3000, twd: 97500, chg24: -2, ts: now}, tether: {usd: 1, twd: 32.5, chg24: 0, ts: now}, solana: {usd: 100, twd: 3250, chg24: 3, ts: now}, pepe: {usd: 0.01, twd: 0.325, chg24: 9, ts: now}});
    S('usd2twdCache', {rate: 32.5, ts: now});
    S('dca_plans', [{id: 'd1', pfId: 'p1', coin: 'bitcoin', amount: 12000, day: 28, active: true, start: day(0)}, {id: 'd2', pfId: 'p2', coin: 'bitcoin', amount: 3000, day: 28, active: true, start: day(0)}, {id: 'd3', pfId: 'p2', coin: 'bitcoin', amount: 9000, day: 28, active: false, start: day(0)}]);
    const h = []; for(let i = 40; i >= 1; i--){ const v = (i > 10 ? 27000 : 50000) * (1 + 0.03 * Math.sin(i / 5)); h.push({date: day(i), value: v, twd: v * 32.5}); }
    S('asset_history', h); })()`);
  await navigate(ORIGIN + '/index.html');
  await ev(FAKE);
  await ev(`renderAll(lastPrices)`);

  if(part(1)){
  console.log('圓餅圖、目前 vs 目標、再平衡');
  await check('圓餅圖變大，仍在首屏內；依類別分組', async ()=>{
    const b = await ev(`(()=>{ const r = document.getElementById('pieChart').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.bottom)]; })()`);
    assert(b[0] >= 400 && b[1] <= 768, JSON.stringify(b));
    await shot('b2-1-assets');
    await ev(`document.querySelector('#pie-view [data-view="cat"]').click()`);
    eqv(await ev(`pieChart.data.labels`), ['主流幣', '穩定幣', '山寨幣']);
    eqv(await ev(`[...document.querySelectorAll('#compare-card .cmp-name')].map(x=>x.textContent)`), ['主流幣', '穩定幣', '山寨幣']);
    await shot('b2-2-category');
  });
  await check('可以自訂分類，合計跟著變，並記住', async ()=>{
    await ev(`document.getElementById('cat-wrap').open = true; renderCatEditor()`);
    await ev(`(()=>{ const s = document.querySelector('[data-cat-coin="solana"]'); s.value = 'alt'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    eqv(await ev(`[catOf('solana'), loadJSON('coin_cats'), pieSlices(lastView)[2].name.includes('SOL')]`), ['alt', {solana: 'alt'}, true]);
    await ev(`setCoinCat('solana', 'major'); document.getElementById('cat-wrap').open = false; setPieView('coin')`);
    eqv(await ev(`loadJSON('coin_cats')`), {});
  });
  await check('目前 vs 目標：超過門檻的幣有標示，門檻可調', async ()=>{
    const off = ()=>ev(`[...document.querySelectorAll('#compare-card li.off')].map(x=>x.querySelector('.cmp-name').textContent + x.querySelector('.cmp-dev').textContent.slice(0, 1))`);
    eqv(await off(), ['BTC▲', 'ETH▼', 'USDT▼']);
    await set('rebal-th', '12');
    eqv(await off(), ['BTC▲', 'USDT▼']);
    assert((await text('rebalance-body')).includes('偏離未達 12%'));
    await set('rebal-th', '5');
  });
  await check('再平衡：最小金額、略過穩定幣、複製下單清單', async ()=>{
    await shot('b2-3-rebalance', '#rebalance-wrap');
    await set('rebal-skip', true);
    assert((await text('rebalance-body')).includes('略過（穩定幣當現金）'));
    await set('rebal-skip', false); await set('rebal-min', '100000');
    assert(/金額低於 NT\$ 100,000|偏離未達/.test(await text('rebalance-body')));
    await set('rebal-min', '500');
    const t = await ev(`(async()=>{ window.__clip = ''; navigator.clipboard.writeText = async x=>{ window.__clip = x; }; await copyRebalance(); return window.__clip; })()`);
    assert(/^再平衡下單清單（主要）/.test(t) && t.includes('賣出 BTC') && t.includes('買入 USDT') && t.indexOf('賣出 BTC') < t.indexOf('買入 USDT') && t.includes('合計'), t);
    assert(await ev(`(async()=>{ navigator.clipboard.writeText = async ()=>{ throw 1; }; return typeof await copyText('x'); })()`) === 'boolean');
  });
  await check('再投入金額自動帶入；改過之後記住', async ()=>{
    eqv(await ev(`[document.getElementById('contrib-amt').value, document.getElementById('contrib-src').textContent, document.querySelectorAll('#contrib-result tbody tr').length > 0]`), ['12000', '（每月定期定額合計）', true]);
    await set('contrib-amt', '45000');
    await ev(`renderAll(lastPrices)`);
    eqv(await ev(`[document.getElementById('contrib-amt').value, rebalCfg.contrib]`), ['45000', 45000]);
  });

  console.log('走勢圖');
  await check('預設顯示扣除資金進出的報酬率；疑似改寫持倉會列出', async ()=>{
    await ev(`setHistView({range: 90}); setTab('hist')`);
    eqv(await ev(`[histView.mode, historyChart.data.datasets[0].label, histJumps.length]`), ['twr', '報酬率（已扣除資金進出）', 1]);
    const t = await text('history-stats');
    assert(t.indexOf('投資報酬') < t.indexOf('未扣除資金進出') && t.includes('僅供對照'), t);
    await shot('b2-4-hist-jump');
    const r0 = await ev(`historyChart.data.datasets[0].data.at(-1)`);
    await ev(`document.querySelector('[data-flow-act="jump"]').click()`);
    const r1 = await ev(`historyChart.data.datasets[0].data.at(-1)`);
    assert(r0 > 50 && Math.abs(r1) < 20, `${r0} → ${r1}`);
    eqv(await ev(`[histJumps.length, flowEvents[0].kind, document.getElementById('hist-jumps').hidden]`), [0, 'guess', true]);
  });
  await check('圖上標註投入、提領、改寫；數量變化自動記錄且不算漲跌', async ()=>{
    await ev(`renderAll(lastPrices, true)`); // 記錄今天、建立比對基準
    const a = await ev(`historyChart.data.datasets[0].data.at(-1)`), n = await ev(`flowEvents.length`);
    await ev(`portfolios[0].holding.ethereum = 6; savePortfolios(); renderAll(lastPrices, true)`);
    const b = await ev(`historyChart.data.datasets[0].data.at(-1)`);
    eqv(await ev(`[flowEvents.length, flowEvents.at(-1).kind, Math.round(flowEvents.at(-1).twd)]`), [n + 1, 'edit', 195000]);
    assert(Math.abs(a - b) < 3, `加碼 19.5 萬後報酬率從 ${a} 變 ${b}`);
    eqv(await ev(`historyChart.data.datasets.filter(d=>d._text).map(d=>d.label)`), ['投入（買入／轉入）', '提領（賣出／轉出）', '同步／手動改寫持倉']);
    eqv(await ev(`[document.getElementById('hist-flows-wrap').hidden, document.querySelectorAll('#hist-flows tbody tr').length]`), [false, 2]);
  });
  await check('各幣期間貢獻度', async ()=>{
    assert(await waitFor(`document.querySelectorAll('#coin-contrib li').length >= 5`), await text('coin-contrib'));
    assert((await text('coin-contrib')).includes('合計'));
    await shot('b2-5-hist-twr'); await shot('b2-6-contrib', '#history-stats');
  });
  await check('資產總值模式有標明，USD 與隱藏金額都正常', async ()=>{
    await ev(`document.querySelector('#hist-mode [data-mode="value"]').click()`);
    assert((await text('hist-mode-note')).includes('不一定是賺錢'));
    assert((await ev(`historyChart.data.datasets[0].label`)).includes('含資金進出'));
    await shot('b2-7-hist-value', '#pane-hist');
    await ev(`setHistView({cur: 'USD', mode: 'twr'}); togglePrivacy()`); await sleep(300);
    const t = await ev(`['history-stats', 'hist-flows', 'coin-contrib', 'compare-card', 'rebalance-body'].map(id=>document.getElementById(id).textContent).join(' ')`);
    assert(!/\d{2},\d{3}/.test(t.replace(/NT\$ 500/g, '')), '隱藏金額時還看得到金額：' + (t.match(/.{12}\d{2},\d{3}.{5}/) || [''])[0]);
    eqv(await ev(`getComputedStyle(document.getElementById('contrib-amt')).webkitTextSecurity`), 'disc');
    await ev(`togglePrivacy(); setHistView({cur: 'TWD'})`);
  });
  await check('重新整理後設定與事件都在', async ()=>{
    await sleep(300);
    await navigate(ORIGIN + '/index.html'); await ev(FAKE);
    eqv(await ev(`[flowEvents.length, rebalCfg.contrib, histView.mode, portfolios[0].holding.ethereum, portfolios[1].txs.length]`), [2, 45000, 'twr', 6, 2]);
  });
  await check('深色主題', async ()=>{ await ev(`setHistView({cur: 'TWD'}); toggleTheme(); setTab('assets'); scrollTo(0, 0)`); await shot('b2-8-dark'); await ev(`setTab('hist')`); await sleep(300); await shot('b2-9-dark-hist'); await ev(`toggleTheme()`); });
  }

  if(part(2)){
  console.log('分析頁');
  await check('進入分頁自動算好三項，不用按按鈕', async ()=>{
    await ev(`setTab('analysis')`);
    assert(await waitFor(`!anBusy && anDone.risk && anDone.risk.ok && anDone.bt && anDone.bt.ok`), await text('risk-out') + await text('bt-out'));
    eqv(await ev(`[+document.getElementById('goal-monthly').value, +document.getElementById('goal-start').value === Math.round(computeTotalsAll(lastPrices).twd), +document.getElementById('goal-target').value > 0, !!goalState]`), [15000, true, true, true]);
    const t = await text('risk-out');
    for(const k of ['Sharpe', 'Sortino', 'Beta', '最大回撤', '每承擔一分波動']) assert(t.includes(k), k);
    assert((await text('goal-out')).includes('隨機模擬 1000 種'));
    await shot('b2-10-analysis'); await shot('b2-11-backtest', '#bt-box'); await shot('b2-12-goal', '#goal-box');
  });
  await check('沒有變動就用快取；改參數才重算', async ()=>{
    const n = await ev(`window.__hist`);
    await ev(`setTab('assets'); setTab('analysis')`); await sleep(300);
    eqv(await ev(`window.__hist`), n);
    await set('bt-days', '180');
    assert(await waitFor(`window.__hist > ${n} && !anBusy && btState && btState.params.days === 180`));
    eqv(await ev(`JSON.parse(anDone.risk.key)[1]`), '365');
  });
  await check('自己改過的目標試算欄位不會被蓋掉，清空就恢復自動', async ()=>{
    await set('goal-monthly', '20000'); await ev(`setTab('assets'); setTab('analysis')`);
    eqv(await ev(`document.getElementById('goal-monthly').value`), '20000');
    await set('goal-monthly', '');
    eqv(await ev(`document.getElementById('goal-monthly').value`), '15000');
  });
  await check('情境：儲存、比較、載入、刪除', async ()=>{
    await ev(`window.__prompts = ['保守', '積極', '門檻 5']; document.querySelector('[data-scen="save"][data-kind="goal"]').click()`);
    await set('goal-ret', '30'); await ev(`document.querySelector('[data-scen="save"][data-kind="goal"]').click(); document.querySelector('[data-scen="save"][data-kind="bt"]').click()`);
    eqv(await ev(`[document.querySelectorAll('#goal-scen tbody tr').length, document.querySelectorAll('#bt-scen tbody tr').length, loadJSON('scenarios').length]`), [2, 1, 3]);
    await shot('b2-13-scenarios', '#goal-out');
    await ev(`document.querySelector('#goal-scen [data-scen="load"]').click()`);
    eqv(await ev(`document.getElementById('goal-ret').value`), '15');
    await ev(`document.querySelector('#goal-scen [data-scen="del"]').click()`);
    eqv(await ev(`scenarios.map(x=>x.name)`), ['積極', '門檻 5']);
  });

  console.log('同步與提醒狀態中心');
  await check('餘額預覽：查到差異只顯示預覽，確認才寫入，可復原', async ()=>{
    const before = JSON.stringify(await ev(`JSON.parse(JSON.stringify(portfolios))`)); // 前一部分可能改過數量，當場取
    await ev(`(()=>{ setTab('assets'); fetchWalletBalance = async w=>{ if(w.chain === 'eth') throw new Error('HTTP 503'); return {bitcoin: 0.4, solana: 80}; };
      wallets = [normalizeWallet({id: 'w1', chain: 'btc', addr: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', label: '冷錢包', pfId: 'p1'}), normalizeWallet({id: 'w2', chain: 'eth', addr: '0x' + 'ab'.repeat(20), label: '', pfId: 'p1'})]; acctAuto = true; return refreshAccounts(false); })()`);
    eqv(JSON.stringify(await ev(`JSON.parse(JSON.stringify(portfolios))`)), before, '自動查詢不可以改資料');
    assert(await ev(`!!document.querySelector('#alert-banner [data-acct-diff]')`), '沒有通知');
    await ev(`document.querySelector('#alert-banner [data-a="view"]').click()`);
    eqv(await ev(`[mainTab, acctPlan.items.map(x=>[x.coin, x.from, x.to, x.on])]`), ['accounts', [['bitcoin', 0.5, 0.4, false], ['solana', 60, 80, true]]]);
    await shot('b2-14-preview', '#acct-preview');
    await ev(`document.querySelector('[data-prev="ok"]').click()`);
    eqv(await ev(`[portfolios[0].holding.bitcoin, portfolios[0].holding.solana, triggerLog[0].kind]`), [0.5, 80, 'sync']);
    await ev(`undoLast()`);
    eqv(await ev(`[portfolios[0].holding.bitcoin, portfolios[0].holding.solana]`), [0.5, 60]);
  });
  await check('狀態中心：每個地址、提醒、推播、Worker 都有狀態與時間', async ()=>{
    const t = await ev(`document.querySelector('#pane-accounts .status-center').textContent`);
    for(const k of ['冷錢包', 'HTTP 503', '提醒', '推播', 'Worker', '尚未設定', '最近觸發紀錄', '套用查到的餘額', '本機還原點', '雲端同步']) assert(t.includes(k), k);
    eqv(await ev(`[...document.querySelectorAll('#pane-accounts .status-center th')].filter(x=>x.textContent.includes('錢包')).length`), 2);
    await shot('b2-15-status', '#pane-accounts');
  });
  await check('提醒範本：建立、觸發後進紀錄', async ()=>{
    await ev(`setTab('alerts')`);
    await ev(`document.getElementById('tpl-cost-coin').value = 'bitcoin'; addAlertTemplate('cost'); addAlertTemplate('drift'); document.getElementById('tpl-stable-v').value = '3'; addAlertTemplate('stable'); addAlertTemplate('stable')`);
    eqv(await ev(`priceAlerts.map(a=>[a.kind, a.value])`), [['coin', await ev(`costAlertValue('bitcoin', 0)`)], ['drift', 5], ['stable', 3]]);
    await ev(`checkAlerts(lastPrices, true)`);
    eqv(await ev(`priceAlerts.map(a=>a.active)`), [true, false, true]);
    assert((await text('alert-list')).includes('上次檢查') && (await ev(`document.querySelector('#pane-alerts .status-center').textContent`)).includes('1 個已觸發'));
    // ETH 的均價高於現價：建立後會馬上觸發，所以不建立並說明原因
    await ev(`document.getElementById('tpl-cost-coin').value = 'ethereum'; addAlertTemplate('cost')`);
    assert((await text('tpl-status')).includes('已經低於'));
    await shot('b2-16-alerts', '#pane-alerts');
  });
  await check('手機版各分頁沒有超出畫面', async ()=>{
    await size(390, 844, true); await sleep(300);
    for(const t of ['assets', 'hist', 'analysis', 'accounts', 'alerts']){
      await ev(`setTab('${t}'); scrollTo(0, 0)`); await sleep(350);
      const w = await ev(`document.documentElement.scrollWidth`);
      assert(w <= 391, `${t} 寬度 ${w}`);
      await shot('b2-m-' + t);
      if(t === 'hist'){
        await ev(`hideToast(); document.getElementById('alert-banner').innerHTML = ''`);
        await shot('b2-m-hist2', '#historyChart');
        // 切到手機尺寸後圖表要跟著重算，刻度不能只剩一兩格
        const a = await ev(`[historyChart.width, historyChart.height, historyChart.scales.y.ticks.length, historyChart.scales.y.min, historyChart.scales.y.max]`);
        assert(a[0] > 300 && a[1] > 180 && a[2] >= 4, JSON.stringify(a));
      }
    }
  });
  }
});
