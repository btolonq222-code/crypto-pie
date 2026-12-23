// 瀏覽器自動測試：用無頭 Edge／Chrome 開啟頁面，透過 DevTools 協定操作並檢查結果。
//   node tests/browser-test.js            離線模式（擋掉所有外部 API，只放行 Chart.js），用預先放入的價格
//   node tests/browser-test.js --online   連網模式：另外檢查即時價格與鏈上錢包查詢
//   node tests/browser-test.js --show     顯示瀏覽器視窗（除錯用）
// 瀏覽器路徑可以用環境變數 BROWSER 指定。需要 Node 22 以上（內建 WebSocket）。沒有其他相依套件。
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const {spawn} = require('child_process');

const ROOT = path.join(__dirname, '..');
const ONLINE = process.argv.includes('--online'), SHOW = process.argv.includes('--show');
const sleep = ms => new Promise(r=>setTimeout(r, ms));

function findBrowser(){
  const c = [process.env.BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return c.find(p=>p && fs.existsSync(p));
}

// 靜態伺服器（不需要 Python）；/__seed 是寫入測試資料用的空白頁
const TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
               '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png'};
function startServer(){
  const srv = http.createServer((req, res)=>{
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if(u === '/__seed'){ res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}); res.end('<!DOCTYPE html><title>seed</title>'); return; }
    if(u === '/__proxy'){ // 模擬 Worker 的代理：伺服器端轉送、不帶 Origin（只在 --online 用到）
      const target = new URL(req.url, 'http://x').searchParams.get('url') || '';
      if(!/^https:\/\/api\.mainnet-beta\.solana\.com\//.test(target)){ res.writeHead(400); res.end(); return; }
      let body = '';
      req.on('data', c=>body += c);
      req.on('end', async ()=>{
        try{
          const r = await fetch(target, {method: req.method, headers: {'content-type': 'application/json'}, body: req.method === 'POST' ? body : undefined});
          res.writeHead(r.status, {'content-type': 'application/json', 'access-control-allow-origin': '*'}); res.end(await r.text());
        }catch(e){ res.writeHead(502); res.end(); }
      });
      return;
    }
    const f = path.normalize(path.join(ROOT, u === '/' ? 'index.html' : u));
    if(!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()){ res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store'});
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r=>srv.listen(0, '127.0.0.1', ()=>r(srv)));
}

async function connect(browserPath, profile){
  const args = ['--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'];
  if(!SHOW) args.unshift('--headless=new', '--disable-gpu');
  if(process.env.CI) args.unshift('--no-sandbox'); // GitHub Actions 的容器沒有 sandbox 權限
  const proc = spawn(browserPath, args, {stdio: 'ignore'});
  let port = null;
  for(let i = 0; i < 80 && !port; i++){
    try{ port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); }catch(e){ await sleep(250); }
  }
  if(!port) throw new Error('瀏覽器沒有開啟 DevTools 連接埠');
  let target;
  for(let i = 0; i < 40 && !target; i++){
    try{ target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x=>x.type === 'page'); }catch(e){}
    if(!target) await sleep(250);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j)=>{ ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pend = new Map(), listeners = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if(d.id && pend.has(d.id)){ pend.get(d.id)(d); pend.delete(d.id); }
    else if(d.method) listeners.forEach(f=>f(d));
  };
  const send = (method, params = {}) => new Promise(r=>{ const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({id: i, method, params})); });
  return {proc, ws, send, on: f=>listeners.push(f)};
}

(async()=>{
  const browserPath = findBrowser();
  if(!browserPath){ console.error('找不到 Edge 或 Chrome，請用環境變數 BROWSER 指定瀏覽器路徑。'); process.exit(2); }
  const srv = await startServer();
  const ORIGIN = `http://127.0.0.1:${srv.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crypto-pie-bt-'));
  const cdp = await connect(browserPath, profile);
  const {send} = cdp;
  const exceptions = [], consoleErrors = [];
  let blockAccounts = false;
  cdp.on(d=>{
    if(d.method === 'Runtime.exceptionThrown'){
      const e = d.params.exceptionDetails;
      exceptions.push((e.exception && e.exception.description || e.text || '').split('\n').slice(0, 3).join(' | '));
    }
    if(d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') consoleErrors.push(d.params.args.map(a=>a.value || a.description || '').join(' ').slice(0, 200));
    if(d.method === 'Fetch.requestPaused'){
      const url = d.params.request.url;
      const local = url.startsWith(ORIGIN), chartLib = /^https:\/\/cdn\.jsdelivr\.net\/npm\/chart/.test(url);
      const allow = (local && !(blockAccounts && /\/accounts\.js/.test(url))) || chartLib || (ONLINE && !local);
      send(allow ? 'Fetch.continueRequest' : 'Fetch.failRequest', allow ? {requestId: d.params.requestId} : {requestId: d.params.requestId, errorReason: 'BlockedByClient'});
    }
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setBypassServiceWorker', {bypass: true}); // service worker 的請求不經過 Fetch 攔截，測試時略過它
  await send('Fetch.enable', {patterns: [{urlPattern: '*'}]});
  // 對話框不會跳出：confirm 一律同意、alert 與 prompt 記錄下來
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `
    window.__alerts = []; window.__prompts = [];
    window.alert = m => window.__alerts.push(String(m));
    window.confirm = m => { window.__alerts.push('confirm: ' + m); return true; };
    window.prompt = m => { window.__alerts.push('prompt: ' + m); return window.__prompts.shift() ?? null; };`});

  const ev = async expr => {
    const r = await send('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true});
    if(r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    return r.result.result.value;
  };
  const navigate = async (url, wait = 'typeof initApp === "function" && document.readyState === "complete" && !!document.querySelector("#asset-table tbody tr")') => {
    await send('Page.navigate', {url});
    for(let i = 0; i < 80; i++){ try{ if(await ev(wait)) return; }catch(e){} await sleep(250); }
    throw new Error('頁面載入逾時：' + url);
  };
  const waitFor = async (expr, ms = 10000) => { for(let t = 0; t < ms; t += 200){ if(await ev(expr)) return true; await sleep(200); } return false; };

  let pass = 0, fail = 0;
  const check = async (name, fn) => {
    try{ await fn(); pass++; console.log('  ✓ ' + name); }
    catch(e){ fail++; console.log('  ✗ ' + name + '\n      ' + String(e.message || e).split('\n')[0]); }
  };
  const assert = (c, msg) => { if(!c) throw new Error(msg || '條件不成立'); };
  const eqv = (a, b, msg) => { if(JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || ''} 預期 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}`); };

  try{
    console.log(`瀏覽器：${browserPath}\n模式：${ONLINE ? '連網' : '離線（外部 API 全部擋掉）'}\n`);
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
      eqv(await ev(`[...document.querySelectorAll('#alert-cur option')].filter(o=>!o.hidden).map(o=>o.value)`), ['USD', 'TWD', 'PCT', 'PNL']);
      await ev(`document.getElementById('alert-target').value = 'ethereum'; updateAlertFormUI()`);
      eqv(await ev(`[...document.querySelectorAll('#alert-cur option')].filter(o=>!o.hidden).map(o=>o.value)`), ['USD', 'TWD', 'PCT', 'SHARE']);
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
      await ev(`setTab('tx')`);
      eqv(await ev(`getComputedStyle(document.querySelector('.tx-table thead')).display`), 'none');
      eqv(await ev(`getComputedStyle(document.querySelector('.tx-table tr')).display`), 'block');
      await ev(`window.__touchLog = []; ['touchstart', 'touchend'].forEach(n=>document.addEventListener(n, e=>window.__touchLog.push([n, e.target.tagName, e.changedTouches[0] && Math.round(e.changedTouches[0].clientX)]), {passive: true}))`);
      // 找一個不在表格、輸入框、分頁列上的位置開始滑
      const y = await ev(`(()=>{ for(let y = 200; y < 820; y += 20){ const el = document.elementFromPoint(330, y), e2 = document.elementFromPoint(60, y);
        if(el && e2 && !el.closest('.table-wrap, canvas, iframe, input, select, textarea, .tabs, button, a') && !e2.closest('.tabs')) return y; } return 400; })()`);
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
      blockAccounts = true;
      await navigate(ORIGIN + '/index.html');
      eqv(await ev(`[acctReady(), typeof calcTxs, document.querySelectorAll('#asset-table tbody tr[data-coin]').length]`), [false, 'function', 3]);
      await ev(`setTab('accounts')`);
      assert(await ev(`document.getElementById('pane-accounts').textContent.includes('沒有載入成功')`), '沒有顯示說明');
      eqv(await ev(`buildBackup().wallets.length`), ONLINE ? 7 : 5, '備份仍要包含錢包');
      await ev(`autoTick()`);
      blockAccounts = false;
    });

    await check('沒有未處理的例外', async ()=>{ eqv(exceptions, [], '例外：'); });
  }catch(e){
    fail++; console.log('  ✗ 測試中斷：' + e.message);
  }finally{
    if(consoleErrors.length) console.log(`\n（console.error ${consoleErrors.length} 則，${ONLINE ? '' : '離線模式下多半是 API 被擋，'}僅供參考）\n  ` + consoleErrors.slice(0, 8).join('\n  '));
    console.log(`\n${pass} 通過，${fail} 失敗`);
    try{ cdp.ws.close(); }catch(e){}
    cdp.proc.kill();
    srv.close();
    await sleep(500);
    try{ fs.rmSync(profile, {recursive: true, force: true}); }catch(e){}
    process.exit(fail ? 1 : 0);
  }
})().catch(e=>{ console.error(e); process.exit(1); });
