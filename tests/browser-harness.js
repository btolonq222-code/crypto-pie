// 瀏覽器測試的共用部分：靜態伺服器、用 DevTools 協定控制無頭 Edge／Chrome、檢查函式。
// 各測試檔呼叫 runSuite(async t => {...})，每個檔案用自己的伺服器、瀏覽器與設定檔，可以同時執行。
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

// 圖表程式（jsDelivr，版本固定）：由 Node 下載一次放進暫存資料夾，之後直接回給瀏覽器，避免多個測試同時跑時 CDN 偶發失敗
const LIB_RE = /^https:\/\/cdn\.jsdelivr\.net\/npm\/(chart|lightweight-charts)/;
const libs = new Map();
function getLib(url){
  if(!libs.has(url)) libs.set(url, (async ()=>{
    const f = path.join(os.tmpdir(), 'crypto-pie-lib-' + url.replace(/[^\w.-]+/g, '_').slice(-90));
    if(fs.existsSync(f)) return fs.readFileSync(f).toString('base64');
    for(let i = 0; ; i++){
      try{
        const r = await fetch(url);
        if(!r.ok) throw new Error('HTTP ' + r.status);
        const b = Buffer.from(await r.arrayBuffer()), tmp = f + '.' + process.pid;
        fs.writeFileSync(tmp, b); fs.renameSync(tmp, f);
        return b.toString('base64');
      }catch(e){ if(i >= 3) throw e; await sleep(1000 * (i + 1)); }
    }
  })());
  return libs.get(url);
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

// host：WebAuthn 不接受 IP 位址，上鎖測試要用 localhost
async function runSuite(body, host = '127.0.0.1'){
  const browserPath = findBrowser();
  if(!browserPath){ console.error('找不到 Edge 或 Chrome，請用環境變數 BROWSER 指定瀏覽器路徑。'); process.exit(2); }
  const srv = await startServer();
  const ORIGIN = `http://${host}:${srv.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crypto-pie-bt-'));
  const cdp = await connect(browserPath, profile);
  const {send} = cdp;
  const exceptions = [], consoleErrors = [];
  const state = {blockAccounts: false};
  cdp.on(d=>{
    if(d.method === 'Runtime.exceptionThrown'){
      const e = d.params.exceptionDetails;
      exceptions.push((e.exception && e.exception.description || e.text || '').split('\n').slice(0, 3).join(' | '));
    }
    if(d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') consoleErrors.push(d.params.args.map(a=>a.value || a.description || '').join(' ').slice(0, 200));
    if(d.method === 'Fetch.requestPaused'){
      const url = d.params.request.url;
      const local = url.startsWith(ORIGIN);
      if(LIB_RE.test(url) && !state.blockLibs){
        getLib(url).then(body=>send('Fetch.fulfillRequest', {requestId: d.params.requestId, responseCode: 200, body,
          responseHeaders: [{name: 'content-type', value: 'application/javascript; charset=utf-8'}, {name: 'access-control-allow-origin', value: '*'}]}),
          ()=>send('Fetch.failRequest', {requestId: d.params.requestId, errorReason: 'Failed'}));
        return;
      }
      const allow = (local && !(state.blockAccounts && /\/accounts\.js/.test(url))) || (ONLINE && !local);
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
    await body({ORIGIN, ONLINE, send, ev, navigate, waitFor, check, assert, eqv, state, exceptions, sleep});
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
}
module.exports = {runSuite: (body, host)=>runSuite(body, host).catch(e=>{ console.error(e); process.exit(1); })};
