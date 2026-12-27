// 瀏覽器自動測試：用無頭 Edge／Chrome 開啟頁面，透過 DevTools 協定操作並檢查結果。
//   node tests/browser-test.js            離線模式（擋掉所有外部 API，只放行 Chart.js），用預先放入的價格
//   node tests/browser-test.js --online   連網模式：另外檢查即時價格與鏈上錢包查詢
//   node tests/browser-test.js --show     顯示瀏覽器視窗（除錯用）
// 瀏覽器路徑可以用環境變數 BROWSER 指定。需要 Node 22 以上（內建 WebSocket）。沒有其他相依套件。
'use strict';
const {runSuite} = require('./browser-harness');

runSuite(async ({ORIGIN, ONLINE, send, ev, navigate, waitFor, check, assert, eqv, state})=>{
  // 測試資料：一個投資組合 + 預先放入的價格
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  await ev(`(()=>{
    const now = Date.now();
    localStorage.clear();
    localStorage.setItem('portfolios', JSON.stringify([{id: 'p1', name: '測試', cryptos: ['bitcoin', 'ethereum', 'tether'],
      holding: {bitcoin: 0.5, tether: 1000}, cost: {bitcoin: 1500000}, target: {}, txs: []}]));
    localStorage.setItem('active_portfolio', 'p1');
    localStorage.setItem('last_prices', JSON.stringify({bitcoin: {usd: 60000, twd: 1950000, chg24: 1, ts: now},
      ethereum: {usd: 3000, twd: 97500, chg24: -2, ts: now}, tether: {usd: 1, twd: 32.5, chg24: 0, ts: now}}));
    localStorage.setItem('usd2twdCache', JSON.stringify({rate: 32.5, ts: now}));
    localStorage.setItem('main_tab', 'assets');
  })()`);
  await navigate(ORIGIN + '/index.html');

  console.log('載入與基本畫面');
  await check('頁面啟動、所有程式檔都載入', async ()=>{
    eqv(await ev(`[typeof calcTxs, typeof initApp, typeof renderTaxResult, typeof runBacktest, acctReady()]`), ['function', 'function', 'function', 'function', true]);
    assert(!(await ev(`!!document.querySelector('[role=alertdialog]')`)), '出現錯誤畫面');
  });
  await check('資料搬進 IndexedDB、表格顯示 3 個幣', async ()=>{
    eqv(await ev(`localStorage.getItem('store_idb')`), '1');
    eqv(await ev(`document.querySelectorAll('#asset-table tbody tr[data-coin]').length`), 3);
  });
  await check('分頁切換與 ARIA', async ()=>{
    await ev(`setTab('tx')`);
    eqv(await ev(`[document.getElementById('tab-tx').getAttribute('aria-selected'), document.getElementById('pane-tx').hidden, document.getElementById('pane-assets').hidden]`), ['true', false, true]);
  });

  console.log('交易紀錄');
  await check('新增買入（期初持倉轉成交易）', async ()=>{
    await ev(`(()=>{ const $ = id => document.getElementById(id);
      $('tx-date').value = '2024-01-10'; $('tx-type').value = 'buy'; updateTxTypeUI(); $('tx-coin').value = 'bitcoin';
      $('tx-qty').value = '0.5'; $('tx-price').value = '1000000'; $('tx-fee').value = '100'; submitTx(); })()`);
    eqv(await ev(`[curPf().txs.length, curPf().holding.bitcoin]`), [2, 1]);
  });
  await check('幣換幣：拆成賣出與買入、共用 link', async ()=>{
    await ev(`(()=>{ const $ = id => document.getElementById(id);
      $('tx-date').value = '2024-02-01'; $('tx-type').value = 'swap'; updateTxTypeUI(); renderTxSection();
      $('tx-coin').value = 'bitcoin'; $('tx-coin2').value = 'ethereum'; $('tx-qty').value = '0.1'; $('tx-qty2').value = '2'; $('tx-price').value = '200000'; $('tx-fee').value = '';
      submitTx(); })()`);
    const r = await ev(`(()=>{ const t = curPf().txs.filter(x=>x.link); return [t.length, t[0] && t[0].link === t[1].link, t.map(x=>x.type + ':' + x.coin).sort(), curPf().holding.ethereum, curPf().holding.bitcoin]; })()`);
    eqv(r, [2, true, ['buy:ethereum', 'sell:bitcoin'], 2, 0.9]);
    assert(await ev(`document.querySelector('#tx-list').textContent.includes('兌換')`), '列表沒有兌換標記');
    eqv(await ev(`document.getElementById('tx-coin2').hidden`), false, '兌換欄位要顯示');
  });
  await check('收益：記錄市價、收益成本切換為市價', async ()=>{
    await ev(`(()=>{ const $ = id => document.getElementById(id);
      $('tx-date').value = '2024-03-01'; $('tx-type').value = 'reward'; updateTxTypeUI(); $('tx-coin').value = 'ethereum';
      $('tx-qty').value = '1'; $('tx-price').value = '90000'; submitTx(); })()`);
    eqv(await ev(`curPf().txs.find(t=>t.type === 'reward').fmv`), 90000);
    const zero = await ev(`curPf().cost.ethereum`);
    await ev(`changeRewardBasis('market')`);
    const market = await ev(`curPf().cost.ethereum`);
    assert(market > zero, `市價成本 ${market} 應大於零成本 ${zero}`);
    await ev(`changeRewardBasis('zero')`);
  });
  await check('報稅輔助列出收益所得', async ()=>{
    await ev(`document.getElementById('tx-tax-wrap').open = true; renderTax(); renderTaxResult('2024')`);
    assert(await ev(`document.getElementById('tax-result').textContent.includes('收益所得')`));
  });
  await check('刪除兌換的一筆可以兩筆一起刪', async ()=>{
    await ev(`(()=>{ const t = curPf().txs.find(x=>x.link); deleteTx('p1', t.id); })()`);
    eqv(await ev(`curPf().txs.filter(x=>x.link).length`), 0);
  });

  console.log('定期定額');
  await check('漏掉的月份顯示「補記」', async ()=>{
    await ev(`(()=>{ const d = new Date(); d.setMonth(d.getMonth() - 3); d.setDate(1);
      dcaPlans.push(normalizeDcaPlan({pfId: 'p1', coin: 'bitcoin', amount: 3000, day: 5, start: localDateStr(d), active: true})); saveDca(); renderDca(); })()`);
    assert(await ev(`!!document.querySelector('#dca-list [data-dca-act="catchup"]')`), '沒有補記按鈕');
    await ev(`skipDcaMissed(dcaPlans[0].id)`);
    assert(!(await ev(`!!document.querySelector('#dca-list [data-dca-act="catchup"]')`)), '略過後應該沒有補記');
  });

  console.log('匯入');
  await check('看不出格式的 CSV 改用欄位對應', async ()=>{
    await ev(`onImportFiles([new File(['日期,類型,幣種,數量,單價,手續費\\n2024-04-01,買入,BTC,0.01,2000000,10\\n2024-04-02,賣出,BTC,0.005,2100000,5\\n'], 'my.csv')])`);
    assert(await waitFor(`!!document.querySelector('#tx-import-panel [data-map="date"]')`), '沒有出現欄位對應');
    await ev(`(()=>{ const s = document.querySelector('#tx-import-panel [data-map="cur"]'); s.value = 'TWD'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    assert(await ev(`document.getElementById('tx-import-panel').textContent.includes('可以匯入 2 筆')`), '預覽筆數不對');
    await ev(`confirmMapping()`);
    assert(await waitFor(`!!document.querySelector('#tx-import-panel [data-imp-act="ok"]')`), '沒有進到匯入預覽');
    assert(await ev(`!!JSON.parse(localStorage.getItem('csv_maps') || '{}')['日期|類型|幣種|數量|單價|手續費']`), '欄位對應沒有記住');
    await ev(`closeImport()`);
  });

  console.log('帳戶同步與背景提醒');
  await check('鏈的選項與「所有 EVM 鏈」一次加 5 筆', async ()=>{
    await ev(`setTab('accounts')`);
    const opts = await ev(`[...document.querySelectorAll('#wallet-chain option')].map(o=>o.value)`);
    for(const c of ['btc', 'eth', 'evm', 'arb', 'base', 'bsc', 'polygon', 'sol', 'tron']) assert(opts.includes(c), '少了 ' + c);
    await ev(`(()=>{ const $ = id => document.getElementById(id); $('wallet-chain').value = 'evm'; $('wallet-addr').value = '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe'; addWallet(); })()`);
    eqv(await ev(`wallets.map(w=>w.chain)`), ['eth', 'arb', 'base', 'bsc', 'polygon']);
    assert(await ev(`document.querySelectorAll('#wallet-list [data-acct-token]').length === 5`), '每個 EVM 地址都要有「新增代幣」');
  });
  if(ONLINE){
    await check('連網：查到 EVM 錢包餘額', async ()=>{
      assert(await waitFor(`!acctBusy && wallets.every(w=>acctBal[w.id] && (acctBal[w.id].ts || acctBal[w.id].err))`, 60000), '查詢逾時');
      const errs = await ev(`wallets.filter(w=>acctBal[w.id].err && !acctBal[w.id].ts).map(w=>w.chain + ' ' + acctBal[w.id].err)`);
      eqv(errs, [], '查詢失敗：');
    });
    await check('連網：Solana（含 SPL 代幣）與 BTC xpub', async ()=>{
      await ev(`exchProxy = location.origin + '/__proxy?url={url}'`); // 透過代理查 SPL 代幣
      await ev(`(()=>{ const $ = id => document.getElementById(id);
        $('wallet-chain').value = 'sol'; $('wallet-addr').value = 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg'; addWallet(); })()`);
      assert(await waitFor(`!acctBusy`, 60000), '查詢逾時');
      await ev(`(()=>{ const $ = id => document.getElementById(id);
        $('wallet-chain').value = 'btc'; $('wallet-addr').value = 'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz'; addWallet(); })()`);
      assert(await waitFor(`!acctBusy && wallets.length === 7 && wallets.every(w=>acctBal[w.id] && (acctBal[w.id].ts || acctBal[w.id].err))`, 90000), '查詢逾時');
      const r = await ev(`(()=>{ const s = wallets.find(w=>w.chain === 'sol'), x = wallets.find(w=>w.chain === 'btc'); return [acctBal[s.id].err || '', acctBal[s.id].warn || '', 'solana' in (acctBal[s.id].ids || {}), acctBal[x.id].err || '', (acctBal[x.id].ids || {}).bitcoin > 0]; })()`);
      eqv(r, ['', '', true, '', true]);
      const spl = await ev(`Object.keys(acctBal[wallets.find(w=>w.chain === 'sol').id].ids)`);
      console.log('      （Solana 查到：' + spl.join('、') + '）');
      await ev(`exchProxy = ''`);
    });
  }
  await check('Worker 設定檢查密鑰長度', async ()=>{
    await ev(`(()=>{ document.getElementById('worker-url').value = 'https://x.workers.dev'; document.getElementById('worker-secret').value = 'short'; return saveWorkerCfg(); })()`);
    assert(await ev(`document.getElementById('worker-status').textContent.includes('密鑰太短')`));
    eqv(await ev(`workerOn()`), false);
  });

  console.log('其他');
  await check('隱私模式與深色模式切換', async ()=>{
    await ev(`setTab('assets'); togglePrivacy()`);
    assert(await ev(`document.getElementById('asset-table').textContent.includes('****')`), '金額沒有遮蔽');
    await ev(`togglePrivacy(); toggleTheme(); toggleTheme()`);
  });
  await check('備份內容不含金鑰、含設定', async ()=>{
    const b = await ev(`JSON.stringify(buildBackup())`);
    const o = JSON.parse(b);
    eqv([o.version, o.settings.reward_basis, o.wallets.length], [3, 'zero', ONLINE ? 7 : 5]);
    assert(!/tgToken|"secret"/.test(b));
  });
  if(ONLINE){
    await check('連網：抓到即時價格', async ()=>{
      await ev(`fetchPrices()`);
      assert(await waitFor(`Date.now() - (lastPrices.bitcoin && lastPrices.bitcoin.ts || 0) < 120000 && lastPrices.bitcoin.usd !== 60000`, 30000), '價格沒有更新');
    });
  }

  console.log('第三輪功能');
  await check('還原點：刪除幣種前自動建立、可以還原', async ()=>{
    await ev(`setTab('assets')`);
    const n0 = await ev(`(loadJSON('pf_snapshots', []) || []).length`);
    await ev(`removeCoinById('bitcoin')`);
    eqv(await ev(`curPf().cryptos.includes('bitcoin')`), false);
    assert(await ev(`(loadJSON('pf_snapshots', []) || []).length`) > n0, '沒有建立還原點');
    await ev(`document.getElementById('snap-wrap').open = true; renderSnapshots()`);
    await ev(`document.querySelector('#snap-list [data-snap-act="restore"]').click()`);
    assert(await waitFor(`curPf().cryptos.includes('bitcoin')`), '還原失敗');
  });
  await check('交易所金鑰：設定密碼後不留明文', async ()=>{
    await ev(`setTab('accounts')`);
    await ev(`exchKeys.push({id: 'k1', ex: 'okx', key: 'KEY12345678', secret: 'SEC-SECRET', pass: 'P', pfId: 'p1'}); saveExchKeys(); renderAccounts()`);
    await ev(`document.getElementById('exch-lock-pass').value = 'password1'; document.getElementById('exch-lock-pass2').value = 'password1'; setExchPassword()`);
    assert(await waitFor(`!!localStorage.getItem('exch_keys_enc')`), '沒有加密保存');
    eqv(await ev(`[localStorage.getItem('exch_keys'), localStorage.getItem('exch_keys_enc').includes('SEC-SECRET')]`), [null, false]);
    await ev(`lockExchKeys()`);
    assert(await ev(`document.getElementById('exch-lock').textContent.includes('已鎖定') && document.querySelectorAll('#exch-list .acct-item').length === 1`));
    await ev(`document.getElementById('exch-unlock-pass').value = 'password1'; unlockExchKeys()`);
    assert(await waitFor(`!exchLocked && exchKeys.length === 1 && exchKeys[0].secret === 'SEC-SECRET'`), '解鎖失敗');
    await ev(`exchKeys = []; saveExchKeys(); exchPassMem = ''; saveExchKeys(); renderAccounts()`);
  });
  await check('損益提醒的單位選項', async ()=>{
    await ev(`setTab('alerts'); renderAlertForm(); document.getElementById('alert-target').value = '__total'; updateAlertFormUI()`);
    eqv(await ev(`[...document.querySelectorAll('#alert-cur option')].filter(o=>!o.hidden).map(o=>o.value)`), ['TWD', 'USD', 'PCT', 'PNL']);
    await ev(`document.getElementById('alert-target').value = 'ethereum'; updateAlertFormUI()`);
    eqv(await ev(`[...document.querySelectorAll('#alert-cur option')].filter(o=>!o.hidden).map(o=>o.value)`), ['TWD', 'USD', 'PCT', 'SHARE', 'TRAIL', 'MVRV', 'NUPL']);
    await ev(`(()=>{ const $ = id => document.getElementById(id); $('alert-cur').value = 'SHARE'; updateAlertFormUI(); $('alert-op').value = 'above'; $('alert-value').value = '40'; addPriceAlert(); })()`);
    eqv(await ev(`priceAlerts[priceAlerts.length - 1].kind`), 'share');
  });
  await check('年度報表與目標試算', async ()=>{
    await ev(`setTab('tx')`);
    assert(await ev(`!document.getElementById('tx-report-wrap').hidden && [...document.querySelectorAll('#report-year option')].some(o=>o.value === '2024')`), '沒有年度選項');
    assert(await ev(`annualReportHtml('2024').includes('2024 年度加密資產報表')`));
    await ev(`setTab('analysis'); document.getElementById('goal-target').value = '5000000'; runGoal()`);
    assert(await ev(`document.getElementById('goal-out').textContent.includes('達成機率') && !document.getElementById('goalChart').hidden`), '試算沒有結果');
    assert(Number(await ev(`document.getElementById('goal-start').value`)) > 0, '起始金額沒有預設');
  });
  await check('手機版：交易明細卡片、左右滑動切換分頁', async ()=>{
    await send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 2, mobile: true});
    await send('Emulation.setTouchEmulationEnabled', {enabled: true});
    await ev(`setTab('tx'); scrollTo(0, 0)`); // 從頂端開始，滑動起點才不會落在表格裡
    eqv(await ev(`getComputedStyle(document.querySelector('.tx-table thead')).display`), 'none');
    eqv(await ev(`getComputedStyle(document.querySelector('.tx-table tr')).display`), 'block');
    await ev(`window.__touchLog = []; ['touchstart', 'touchend'].forEach(n=>document.addEventListener(n, e=>window.__touchLog.push([n, e.target.tagName, e.changedTouches[0] && Math.round(e.changedTouches[0].clientX)]), {passive: true}))`);
    // 在分頁內容區裡找一個不在表格、輸入框上的位置開始滑（上方狀態列換行時會讓分頁列位移，不能從那附近開始）
    const y = await ev(`(()=>{ for(let y = 200; y < 820; y += 20){ const el = document.elementFromPoint(330, y), e2 = document.elementFromPoint(60, y);
      if(el && e2 && el.closest('.tab-pane') && e2.closest('.tab-pane') && !el.closest('.table-wrap, canvas, iframe, input, select, textarea, .tabs, button, a') && !e2.closest('.tabs')) return y; } return 400; })()`);
    await send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: 330, y}]});
    await send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: 200, y}]});
    await send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: 60, y: y + 4}]});
    await send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    assert(await waitFor(`localStorage.getItem('main_tab') === 'hist'`, 3000), '向左滑應該到下一個分頁：' + await ev(`JSON.stringify(window.__touchLog || [])`));
    await send('Emulation.clearDeviceMetricsOverride');
    await send('Emulation.setTouchEmulationEnabled', {enabled: false});
  });

  console.log('accounts.js 載入失敗時');
  await check('其他功能照常、帳戶同步顯示說明', async ()=>{
    state.blockAccounts = true;
    await navigate(ORIGIN + '/index.html');
    eqv(await ev(`[acctReady(), typeof calcTxs, document.querySelectorAll('#asset-table tbody tr[data-coin]').length]`), [false, 'function', 3]);
    await ev(`setTab('accounts')`);
    assert(await ev(`document.getElementById('pane-accounts').textContent.includes('沒有載入成功')`), '沒有顯示說明');
    eqv(await ev(`buildBackup().wallets.length`), ONLINE ? 7 : 5, '備份仍要包含錢包');
    await ev(`autoTick()`);
    state.blockAccounts = false;
  });


});
