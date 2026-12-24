// 首屏與資料安全的瀏覽器測試：KPI、資料健康度、期初交易、檢視鎖定與復原、敏感欄位、備份設定、幣別預設、舊資料相容。
//   node tests/browser-overview.js            （離線；選項同 browser-test.js，可以和它同時執行）
//   SHOTS=資料夾 node tests/browser-overview.js  另外存下各畫面的截圖
'use strict';
const fs = require('fs'), path = require('path');
const {runSuite} = require('./browser-harness');
// --part=1（首屏、編輯、期初交易）／--part=2（敏感欄位、設定、手機版）可以分開同時跑；不加就全部依序跑
const PART = (process.argv.find(a=>a.startsWith('--part=')) || '').slice(7), part = n => !PART || PART === String(n);

runSuite(async ({ORIGIN, send, ev, navigate, waitFor, check, assert, eqv, sleep})=>{
  const shot = async name => {
    if(!process.env.SHOTS) return;
    await sleep(400);
    const r = await send('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64'));
  };
  const size = (w, h, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile});
  const cell = (coin, label) => ev(`document.querySelector('#asset-table tr[data-coin="${coin}"] td[data-label^="${label}"]').textContent.trim()`);
  // 模擬使用者在表格輸入：填值後送出 change
  const type = (coin, field, v) => ev(`(()=>{ const i = document.querySelector('#asset-table tr[data-coin="${coin}"] [data-field="${field}"]'); i.focus(); i.value = '${v}'; i.dispatchEvent(new Event('change', {bubbles: true})); })()`).then(()=>sleep(80));
  // 物件的鍵順序沒有意義，比對投資組合前先排序
  const norm = v => Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k, norm(v[k])])) : v;
  const pf = (i = 0) => ev(`JSON.parse(JSON.stringify(portfolios[${i}]))`);
  const answer = v => ev(`window.confirm = m => { window.__alerts.push('confirm: ' + m); return ${v}; }`);

  // 舊版使用者的資料：手動持倉、有目標、沒有交易、均價空白；存在 localStorage、走勢曾切成 USD、停在提醒分頁
  await size(1366, 768);
  await navigate(ORIGIN + '/__seed', 'document.readyState === "complete"');
  const seed = [{id: 'p1', name: '主要', cryptos: ['bitcoin', 'ethereum', 'tether', 'solana'],
    holding: {bitcoin: 0.30000000000000004, ethereum: 2, tether: 1000}, cost: {}, target: {bitcoin: 50, ethereum: 30, tether: 10}, txs: []},
    {id: 'p2', name: '冷錢包', cryptos: ['bitcoin'], holding: {bitcoin: 0.1}, cost: {bitcoin: 1000000}, target: {bitcoin: 100}, txs: []}];
  await ev(`(()=>{ const now = Date.now(), S = (k, v)=>localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    localStorage.clear();
    S('portfolios', ${JSON.stringify(seed)}); S('active_portfolio', 'p1'); S('main_tab', 'alerts'); S('hist_view', {range: 90, cur: 'USD'});
    S('last_prices', {bitcoin: {usd: 60000, twd: 1950000, chg24: 1, ts: now}, ethereum: {usd: 3000, twd: 97500, chg24: -2, ts: now}, tether: {usd: 1, twd: 32.5, chg24: 0, ts: now}, solana: {usd: 100, twd: 3250, chg24: 3, ts: now}});
    S('usd2twdCache', {rate: 32.5, ts: now});
    const h = []; for(let i = 20; i >= 1; i--){ const d = new Date(now - i * 864e5), k = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); h.push({date: k, value: 25000 + i * 10, twd: (25000 + i * 10) * 32.5}); }
    S('asset_history', h); })()`);
  await navigate(ORIGIN + '/index.html');

  if(part(1)){
  console.log('舊資料相容與首屏');
  await check('升級後既有持倉、目標、投資組合完全不變', async ()=>{
    for(let i = 0; i < 2; i++){ const p = await pf(i); for(const k of ['id', 'name', 'cryptos', 'holding', 'cost', 'target', 'txs']) eqv(p[k], seed[i][k], k); }
    eqv(await ev(`getHistory().length`), 20);
  });
  await check('進站回到資產總覽，KPI 與圓餅圖不用捲動就看得到', async ()=>{
    eqv(await ev(`[mainTab, document.getElementById('pane-assets').hidden, document.getElementById('settings-panel').hidden]`), ['assets', false, true]);
    eqv(await ev(`[...document.querySelectorAll('.kpi-label')].map(x=>x.textContent)`), ['總值', '24 小時變化', '最大配置偏離', '資料完整度']);
    const b = await ev(`document.getElementById('pieChart').getBoundingClientRect().bottom`);
    assert(b > 100 && b <= 768, '圓餅圖底部在 ' + b);
    assert((await ev(`document.querySelector('.kpi-main').textContent`)).startsWith('NT$ 812,500'), '總值不對');
  });
  await check('走勢、提醒、分析預設 TWD，K 線標明 USDT 計價', async ()=>{
    eqv(await ev(`[histView.cur, histView.range, document.getElementById('alert-cur').value, document.getElementById('risk-cur').value, document.getElementById('bt-cur').value]`), ['TWD', 90, 'TWD', 'TWD', 'TWD']);
    assert((await ev(`document.querySelector('.kline-title').textContent`)).includes('以 USDT 計價'));
  });
  await check('資料健康度列出缺均價、缺交易、目標合計 90%', async ()=>{
    eqv(await ev(`[...document.querySelectorAll('#health-card li button')].map(b=>b.dataset.health)`), ['cost', 'tx', 'target']);
    const t = await ev(`document.getElementById('health-card').textContent`);
    assert(t.includes('3 個幣缺買入均價') && t.includes('合計 90%'), t);
    eqv(await ev(`curPf() && dataHealth([curPf()], isTxCoin).score`), 0);
  });
  await check('第一次使用自動建立一份還原點、不會下載檔案', async ()=>{
    eqv(await ev(`loadJSON('pf_snapshots').map(x=>x.reason)`), ['首次自動建立']);
    eqv(await ev(`[backupCfg.dest, backupCfg.freq, localStorage.getItem('last_backup')]`), ['snap', 'daily', null]);
  });
  await shot('1-home');

  console.log('檢視鎖定、修改確認與復原');
  await check('預設檢視模式：沒有輸入框、沒有刪除按鈕，數量沒有浮點尾數', async ()=>{
    eqv(await ev(`[document.querySelectorAll('#asset-table input').length, document.querySelectorAll('#asset-table [data-del]').length]`), [0, 0]);
    eqv(await cell('bitcoin', '持有數量'), '0.3');
  });
  await check('排序箭頭只出現在一個欄位', async ()=>{
    for(const k of ['vTWD', 'usd', 'chg24', 'pnl', 'pnlPct', 'name']){
      await ev(`setSort('${k}', 'desc')`);
      eqv(await ev(`[document.querySelectorAll('#asset-table .sort-ind').length, document.querySelectorAll('#asset-table [aria-sort]').length]`), [1, 1], k);
    }
    await ev(`setSort('vTWD', 'desc')`);
  });
  await check('編輯模式：輸入去尾數、小改不問、可以復原', async ()=>{
    await ev(`document.getElementById('table-edit').click()`);
    eqv(await ev(`document.querySelector('#asset-table tr[data-coin="bitcoin"] [data-field="qty"]').value`), '0.3');
    await ev(`window.__alerts = []`);
    await type('bitcoin', 'qty', '0.31000000000000005');
    eqv([(await pf()).holding.bitcoin, await ev(`window.__alerts.length`)], [0.31, 0]);
    await ev(`undoLast()`);
    eqv((await pf()).holding.bitcoin, seed[0].holding.bitcoin);
  });
  await check('大幅修改要確認，取消就保留原值；負數不接受', async ()=>{
    await answer(false);
    await type('ethereum', 'qty', '20');
    eqv([(await pf()).holding.ethereum, await ev(`document.querySelector('#asset-table tr[data-coin="ethereum"] [data-field="qty"]').value`)], [2, '2']);
    await type('ethereum', 'qty', '');
    eqv((await pf()).holding.ethereum, 2);
    await answer(true);
    await type('ethereum', 'qty', '-1');
    eqv((await pf()).holding.ethereum, 2);
  });
  await check('刪除要確認；復原後順序、數量、目標都回來', async ()=>{
    const before = await pf();
    await answer(false);
    await ev(`document.querySelector('#asset-table tr[data-coin="ethereum"] [data-del]').click()`);
    eqv(await pf(), before);
    await answer(true);
    await ev(`document.querySelector('#asset-table tr[data-coin="ethereum"] [data-del]').click()`);
    eqv((await pf()).cryptos.includes('ethereum'), false);
    await shot('2-undo-toast');
    await ev(`document.querySelector('[data-toast="undo"]').click()`);
    eqv(norm(await pf()), norm(before));
  });
  await check('刪除投資組合可以復原', async ()=>{
    const before = await ev(`JSON.stringify(portfolios)`);
    await ev(`switchPortfolio('p2')`);
    eqv(await ev(`tableEdit`), false, '換投資組合要回到檢視模式');
    await ev(`deletePortfolio()`);
    eqv(await ev(`portfolios.length`), 1);
    await ev(`undoLast()`);
    eqv(await ev(`JSON.stringify(portfolios)`), before);
    await ev(`switchPortfolio('p1')`);
  });
  await check('新增幣種後直接進入編輯並聚焦數量', async ()=>{
    await ev(`addCoinId('dogecoin')`);
    eqv(await ev(`[tableEdit, document.activeElement.dataset.field, document.activeElement.closest('tr').dataset.coin]`), [true, 'qty', 'dogecoin']);
    await ev(`removeCoinById('dogecoin'); setTableEdit(false)`);
  });

  console.log('期初交易');
  const manual = await pf();
  await check('一鍵前往、填均價或總成本會互相換算', async ()=>{
    await ev(`document.querySelector('[data-health="tx"]').click()`);
    const set = (coin, kind, v) => ev(`(()=>{ const i = document.querySelector('#opening-panel tr[data-coin="${coin}"] [data-open="${kind}"]'); i.value = '${v}'; i.dispatchEvent(new Event('input', {bubbles: true})); })()`);
    await set('bitcoin', 'price', 1500000); await set('ethereum', 'total', 180000);
    eqv(await ev(`['bitcoin', 'ethereum'].map((c, i)=>document.querySelector('#opening-panel tr[data-coin="' + c + '"] [data-open="' + (i ? 'price' : 'total') + '"]').value)`), ['450000', '90000']);
    await shot('3-opening-form');
  });
  await check('先預覽，還沒確認前資料不變', async ()=>{
    await ev(`document.querySelector('[data-open-act="preview"]').click()`);
    const t = await ev(`document.getElementById('opening-panel').textContent`);
    assert(t.includes('將建立 2 筆') && t.includes('略過：USDT') && t.includes('+150,000'), t);
    eqv(await pf(), manual);
    await shot('4-opening-preview');
  });
  await check('建立後未實現損益正確、持有數量與目標不變', async ()=>{
    await ev(`document.querySelector('[data-open-act="confirm"]').click()`);
    const p = await pf();
    eqv([p.txs.length, p.txs[0].note, p.holding.ethereum, p.holding.tether, p.target], [2, '期初持倉', 2, 1000, manual.target]);
    assert(Math.abs(p.holding.bitcoin - manual.holding.bitcoin) < 1e-12);
    eqv([await cell('bitcoin', '未實現'), await cell('ethereum', '未實現')], ['+135,000（+30.00%）', '+15,000（+8.33%）']);
    assert(await ev(`document.getElementById('tx-summary').textContent.includes('年化報酬')`));
    assert(await ev(`annualReportHtml(getHistory()[0].date.slice(0, 4)).includes('年度加密資產報表')`));
  });
  await check('期初日期在歷史起點，扣除資金進出的報酬不受影響', async ()=>{
    eqv(await ev(`curPf().txs.every(t=>t.date === getHistory()[0].date)`), true);
    eqv(await ev(`twrIndex(getHistory().map(h=>({date: h.date, v: h.twd, fx: 32.5})), dailyNetInflows(), true).flowDays`), 0);
  });
  await check('重新整理後仍可撤銷，恢復成原本的手動持倉', async ()=>{
    await navigate(ORIGIN + '/index.html');
    assert(await ev(`!!document.querySelector('[data-health="undo-opening"]')`), '沒有撤銷按鈕');
    await ev(`document.querySelector('[data-health="undo-opening"]').click()`);
    const p = await pf();
    for(const k of ['cryptos', 'holding', 'cost', 'target', 'txs']) eqv(p[k], manual[k], k);
  });

  }
  if(part(2)){
  console.log('敏感欄位與同步狀態');
  await check('所有敏感欄位都遮罩，且有顯示／隱藏切換', async ()=>{
    await ev(`setTab('accounts')`);
    const ids = ['sync-token', 'sync-gist', 'sync-pass', 'exch-key', 'exch-secret', 'exch-pass', 'exch-new-pass', 'sol-rpc', 'push-tg-token', 'push-dc-hook', 'worker-secret'];
    eqv(await ev(`${JSON.stringify(ids)}.filter(i=>{ const e = document.getElementById(i); return e.type !== 'password' || !e.parentNode.querySelector('.secret-btn'); })`), []);
    await ev(`document.getElementById('exch-secret').parentNode.querySelector('.secret-btn').click()`);
    eqv(await ev(`document.getElementById('exch-secret').type`), 'text');
    await ev(`setTab('alerts')`);
    eqv(await ev(`document.getElementById('exch-secret').type`), 'password', '離開分頁要重新遮罩');
  });
  await check('新增交易所 API 一定要設定加密密碼，不留明文', async ()=>{
    await ev(`setTab('accounts'); (()=>{ const $ = id => document.getElementById(id); $('exch-ex').value = 'okx'; $('exch-key').value = 'APIKEY-123456'; $('exch-secret').value = 'TOP-SECRET'; $('exch-pass').value = 'PHRASE'; })()`);
    await shot('5-accounts');
    await ev(`addExchKey()`);
    eqv(await ev(`exchKeys.length`), 0, '沒有密碼不能新增');
    await ev(`document.getElementById('exch-new-pass').value = 'my-pass-88'; document.getElementById('exch-new-pass2').value = 'my-pass-88'; addExchKey()`);
    assert(await waitFor(`!!localStorage.getItem('exch_keys_enc')`), '沒有加密保存');
    eqv(await ev(`[localStorage.getItem('exch_keys'), Object.values(localStorage).some(v=>/TOP-SECRET|PHRASE|my-pass-88|APIKEY-123456/.test(v)), document.getElementById('exch-new-pass-row').hidden]`), [null, false, true]);
    assert(await waitFor(`!acctBusy`));
  });
  await check('忘記密碼可以清除金鑰，其他資料不變', async ()=>{
    const before = await ev(`JSON.stringify(portfolios)`);
    await ev(`lockExchKeys(); resetExchKeys()`);
    eqv(await ev(`[exchLocked, exchSources().length, localStorage.getItem('exch_keys_enc'), JSON.stringify(portfolios) === ${JSON.stringify(before)}]`), [false, 0, null, true]);
  });
  await check('同步狀態顯示服務、帳號與上次成功時間；失敗會標示', async ()=>{
    await ev(`(()=>{ const real = window.fetch; window.__real = real; window.fetch = async (u, o)=>String(u).startsWith('https://api.github.com') ? new Response(JSON.stringify({id: 'abcdef123456', owner: {login: 'demo-user'}, files: {}}), {status: 200}) : real(u, o);
      syncCfg = {token: 't', gist: '', pass: 'x', auto: false}; return syncPush(true); })()`);
    let t = await ev(`document.querySelector('#pane-accounts .sync-overview').textContent`);
    assert(t.includes('demo-user') && /上次成功同步：\d/.test(t) && t.includes('本機還原點') && t.includes('備份檔'), t);
    assert(await ev(`!document.getElementById('sync-chip').hidden && document.getElementById('sync-chip').textContent.includes('已同步')`));
    await ev(`(async()=>{ window.fetch = async ()=>new Response('{}', {status: 401}); await sleep(5); await syncPush(true); await syncPull(true); window.fetch = window.__real; })()`);
    assert((await ev(`document.getElementById('sync-chip').textContent`)).includes('失敗'));
    await ev(`syncCfg = {token: '', gist: '', pass: '', auto: false}; syncInfo = {}; renderSyncOverview()`);
  });

  console.log('設定選單與備份');
  await check('自動備份：可選每日／每週／關閉與存放方式', async ()=>{
    await ev(`setTab('assets'); toggleSettings(true)`);
    await shot('6-settings');
    await ev(`window.__dl = []; downloadBlob = n => window.__dl.push(n); setBackupCfg({freq: 'off'})`);
    eqv(await ev(`[window.__dl.length, document.getElementById('backup-dest').disabled]`), [0, true]);
    await ev(`setBackupCfg({freq: 'weekly', dest: 'file'}); autoBackupIfNeeded()`);
    eqv(await ev(`[window.__dl.length, loadJSON('last_backup').kind]`), [1, '自動下載']);
    await ev(`setBackupCfg({freq: 'daily', dest: 'snap'}); toggleSettings(false)`);
    eqv(await ev(`window.__dl.length`), 1);
  });
  await check('匯出再匯入：資料一致、匯入前有還原點', async ()=>{
    const r = await ev(`(()=>{ const b = JSON.parse(JSON.stringify(buildBackup())), a = JSON.stringify(portfolios); portfolios[0].holding.tether = 5; applyBackupData(b, {snapReason: '匯入備份前'});
      return [JSON.stringify(portfolios) === a, loadJSON('pf_snapshots')[0].reason, loadJSON('pf_snapshots')[0].data.portfolios[0].holding.tether]; })()`);
    eqv(r, [true, '匯入備份前', 5]);
  });
  await check('幣別選擇會記住，不會再被改回 TWD', async ()=>{
    await ev(`setHistView({cur: 'USD'}); setAnalysisCur('USD', true)`);
    await navigate(ORIGIN + '/index.html');
    eqv(await ev(`[histView.cur, analysisCur, document.getElementById('bt-cur').value]`), ['USD', 'USD', 'USD']);
  });
  await check('合併檢視：不能編輯，KPI 與健康度涵蓋所有投資組合', async ()=>{
    await ev(`switchPortfolio('all')`);
    eqv(await ev(`[document.getElementById('table-edit').hidden, document.querySelectorAll('#asset-table input').length]`), [true, 0]);
    assert((await ev(`document.getElementById('health-card').textContent`)).includes('「冷錢包」'));
    await ev(`switchPortfolio('p1')`);
  });
  await check('隱藏金額時 KPI、健康度、復原提示都不露出金額', async ()=>{
    await ev(`togglePrivacy()`);
    const t = await ev(`document.getElementById('kpi-grid').textContent + document.getElementById('summary').textContent`);
    assert(t.includes('****') && !/812,500|25,000/.test(t), t);
    await ev(`togglePrivacy()`);
  });
  await check('手機版：沒有橫向溢出', async ()=>{
    await size(390, 844, true);
    await navigate(ORIGIN + '/index.html');
    for(const t of ['assets', 'accounts', 'alerts', 'analysis']){
      await ev(`setTab('${t}'); toggleSettings(${t === 'assets'})`);
      const w = await ev(`document.documentElement.scrollWidth`);
      assert(w <= 391, `${t} 分頁寬度 ${w}`);
    }
    await ev(`setTab('assets'); toggleSettings(false); scrollTo(0, 0)`);
    await shot('7-mobile');
    await ev(`openOpening()`);
    await shot('8-mobile-opening');
  });
  }
});
