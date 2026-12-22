// 主程式（介面、網路、儲存）。計算核心在 calc.js，由 index.html 在 IndexedDB 讀取完成後依序載入。
/* ================= 基本設定 ================= */
const HISTORY_DAYS = 1100;               // 歷史紀錄最多保留約 3 年（可從交易紀錄回推）
const COIN_LIST_TTL = 7*24*60*60*1000;   // 幣種清單每 7 天重新下載
const FX_TTL = 10*60*1000;               // 匯率快取 10 分鐘
const FX_DEFAULT = 32.0;                 // 從未成功抓過匯率時的後備值
const KLINE_IFRAME_TIMEOUT = 8000;       // iframe 載入最多等 8 秒就換下一個
const PIE_COLORS = ['#4682b4','#ff9800','#4caf50','#e94e4e','#9c27b0','#ffd600','#0097a7','#ff6f00','#f06292','#607d8b','#03a9f4'];

const $ = id => document.getElementById(id);
// CoinGecko 被限流後的冷卻時間（apiFetch 用）；要在開頁就呼叫的 loadCoinList 之前宣告
let cgBlockedUntil = 0;
function esc(s){
  return String(s).replace(/[&<>"']/g, ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
// 大型資料（STORE 管的 key）在 IndexedDB，其他在 localStorage；介面都是同步的
function loadJSON(key, def){
  try{
    const v = STORE.handles(key) ? STORE.get(key) : localStorage.getItem(key);
    return v === null || v === undefined ? def : JSON.parse(v);
  }catch(e){ return def; }
}
function saveJSON(key, v){
  const str = JSON.stringify(v);
  if(STORE.handles(key)) STORE.set(key, str); else localStorage.setItem(key, str);
}
function removeJSON(key){ if(STORE.handles(key)) STORE.remove(key); else localStorage.removeItem(key); }
function fmtTime(ts){
  return new Date(ts).toLocaleString('zh-TW', {hour12:false, month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'});
}
function fmtMoney(v, d = 2){ return Number(v).toLocaleString('zh-TW', {maximumFractionDigits:d}); }
function fmtPrice(v, locale){
  if(!v) return '-';
  const d = v >= 100 ? 2 : v >= 1 ? 4 : 8;
  return v.toLocaleString(locale, {maximumFractionDigits:d});
}
function fmtSigned(v, d = 2){ return (v > 0 ? '+' : '') + fmtMoney(v, d); }
function fmtPct(v){ return (v > 0 ? '+' : '') + v.toFixed(2) + '%'; }
function signCls(v){ return v > 0 ? 'up' : v < 0 ? 'down' : ''; }
function fmtQty(v){ return Number(v).toLocaleString('en-US', {maximumFractionDigits:8}); }

// 隱私模式：金額與數量顯示成 ****（價格、百分比照常顯示）
let privacyOn = localStorage.getItem('privacy_mode') === '1';
const MASK = '****';
function M(s){ return privacyOn ? MASK : s; }

// 舊版的交易所代號快取（可能存到錯的代號），改成每次直接查幣種清單
['binanceSymbolCache','cmcSymbolCache','okxSymbolCache'].forEach(k=>localStorage.removeItem(k));

// 雲端同步設定與狀態（實作在後面「雲端同步」）
let syncCfg = Object.assign({token:'', gist:'', pass:'', auto:false}, loadJSON('sync_cfg', {}) || {});
let syncState = loadJSON('sync_state', {}) || {}; // {lastSyncAt: 上次同步時本機資料的修改時間, remoteAt: 上次看到的雲端修改時間}
let syncTimer = null, syncBusy = false, lastPullAt = 0;
// 投資組合或提醒被使用者修改：記下時間，自動同步時排程上傳
function markLocalChange(){
  localStorage.setItem('local_updated_at', String(Date.now()));
  if(syncCfg.auto && syncCfg.token){ clearTimeout(syncTimer); syncTimer = setTimeout(()=>{ syncTimer = null; syncPush(false); }, 20000); }
}

// 成本計算方式（平均成本法／FIFO），所有投資組合共用；要在讀入投資組合（applyTxs）之前設定
setCostMethod(localStorage.getItem('cost_method') || 'avg');

/* ================= 投資組合 ================= */
function cleanNumMap(m){
  const out = {};
  if(m && typeof m === 'object') for(const k of Object.keys(m)){ const v = Number(m[k]); if(isFinite(v) && v >= 0) out[k] = v; }
  return out;
}
function normalizePortfolio(p){
  p = p || {};
  const out = {
    id: p.id ? String(p.id) : newPfId(),
    name: String(p.name || '未命名'),
    cryptos: Array.isArray(p.cryptos) ? [...new Set(p.cryptos.map(String))] : [],
    holding: cleanNumMap(p.holding),
    cost: cleanNumMap(p.cost),       // 買入均價（TWD）
    target: cleanNumMap(p.target),   // 目標配置 %
    region: p.region === 'domestic' ? 'domestic' : 'overseas', // 報稅用：境外（海外交易所／錢包）或境內
    txs: Array.isArray(p.txs) ? p.txs.map(normalizeTx).filter(Boolean) : []
  };
  applyTxs(out);
  return out;
}

// 計算結果只放記憶體（WeakMap），不會跟著投資組合存進 localStorage
const txStats = new WeakMap();
function txStatsOf(p){ return txStats.get(p) || {}; }
function isTxCoin(p, id){ return !!txStatsOf(p)[id]; }
// 有交易紀錄的幣種：持有數量與均價改由交易算出，寫回 holding / cost，其他功能照常使用
function applyTxs(p){
  sortTxs(p.txs);
  const by = calcTxs(p.txs);
  for(const [id, s] of Object.entries(by)){
    if(!p.cryptos.includes(id)) p.cryptos.push(id);
    const q = +s.qty.toPrecision(12);
    if(q > 0) p.holding[id] = q; else delete p.holding[id];
    if(q > 0 && s.cost > 0) p.cost[id] = s.cost / s.qty; else delete p.cost[id];
  }
  txStats.set(p, by);
}
let portfolios = loadJSON('portfolios', null);
if(!Array.isArray(portfolios) || !portfolios.length){
  // 從舊版資料（cryptos_holding / holding）搬過來
  portfolios = [normalizePortfolio({
    id:'p1', name:'我的資產',
    cryptos: loadJSON('cryptos_holding', ["bitcoin","ethereum","tether"]),
    holding: loadJSON('holding', {})
  })];
  saveJSON('portfolios', portfolios);
}else{
  portfolios = portfolios.map(normalizePortfolio);
}
function savePortfolios(){ saveJSON('portfolios', portfolios); markLocalChange(); }

let activePf = localStorage.getItem('active_portfolio') || portfolios[0].id;
function fixActivePf(){
  if(activePf === 'all' && portfolios.length > 1) return;
  if(!portfolios.some(p=>p.id === activePf)) activePf = portfolios[0].id;
}
fixActivePf();
function curPf(){ return activePf === 'all' ? null : portfolios.find(p=>p.id === activePf); }
function allCoinIds(){ return [...new Set(portfolios.flatMap(p=>p.cryptos))]; }
function viewCoins(){ const p = curPf(); return p ? p.cryptos : allCoinIds(); }
function totalQty(id){ return portfolios.reduce((s,p)=>s + (Number(p.holding[id]) || 0), 0); }

let lastPrices = loadJSON('last_prices', {}); // {id: {usd, twd, chg24, ts}}
function saveLastPrices(){ saveJSON('last_prices', lastPrices); }

let selectedApi = localStorage.getItem('apiProvider') || 'coingecko';
if(!['coingecko','binance','okx'].includes(selectedApi)) selectedApi = 'coingecko'; // CoinMarketCap 已移除

let theme = document.documentElement.dataset.theme || 'light';
let initialized = false;

/* ================= 幣種清單 ================= */
let allCoins = [];
let coinById = new Map();
// 清單裡沒有、但從 CoinGecko 搜尋加入的新幣
let extraCoins = loadJSON('extra_coin_info', {});

function setCoinList(list){
  allCoins = list.filter(c=>c && c.id && c.symbol && c.name);
  coinById = new Map(allCoins.map(c=>[c.id, c]));
  for(const c of Object.values(extraCoins)) if(!coinById.has(c.id)) coinById.set(c.id, c);
}
function coinSymbol(id){ const c = coinById.get(id); return c ? c.symbol.toUpperCase() : (COMMON_SYMBOLS[id] || id.toUpperCase()); }
function coinName(id){ const c = coinById.get(id); return c ? c.name : id; }
function getCoinDisplayName(id){ const c = coinById.get(id); return c ? `${c.name} (${c.symbol.toUpperCase()})` : id; }

async function loadCoinList(){
  const cached = loadJSON('cg_coins_list', null);
  if(Array.isArray(cached) && cached.length){
    setCoinList(cached);
    const ts = Number(localStorage.getItem('cg_coins_list_ts')) || 0;
    if(Date.now() - ts > COIN_LIST_TTL) refreshCoinList(); // 背景更新，不必等
    return;
  }
  setCoinList([]);
  await refreshCoinList();
}
async function refreshCoinList(){
  try{
    const r = await apiFetch("https://api.coingecko.com/api/v3/coins/list?include_platform=false");
    if(!r.ok) throw new Error(`HTTP ${r.status}`);
    const list = await r.json();
    if(!Array.isArray(list) || !list.length) throw new Error('幣種清單格式不對');
    setCoinList(list);
    try{
      saveJSON('cg_coins_list', list);
      localStorage.setItem('cg_coins_list_ts', String(Date.now()));
    }catch(e){ console.warn('幣種清單太大，無法存入瀏覽器', e); }
    if(initialized){ renderAll(lastPrices); renderAlertForm(); renderAlerts(); renderTxSection(); }
  }catch(e){ console.warn('幣種清單下載失敗', e); }
}
const coinListReady = loadCoinList();

// 清單下載失敗（例如被限流）時，抓價前再試，最多每 2 分鐘一次
let lastCoinListRetry = 0;
async function retryCoinListIfMissing(){
  if(allCoins.length || Date.now() - lastCoinListRetry < 2*60*1000) return;
  lastCoinListRetry = Date.now();
  await refreshCoinList();
}
// 清單還沒載入時的後備：常見幣種的代號
const COMMON_SYMBOLS = {
  bitcoin:'BTC', ethereum:'ETH', tether:'USDT', 'usd-coin':'USDC', binancecoin:'BNB', solana:'SOL', ripple:'XRP',
  dogecoin:'DOGE', cardano:'ADA', tron:'TRX', 'avalanche-2':'AVAX', chainlink:'LINK', polkadot:'DOT', litecoin:'LTC',
  'shiba-inu':'SHIB', 'the-open-network':'TON', sui:'SUI', near:'NEAR', 'bitcoin-cash':'BCH', uniswap:'UNI'
};
// 交易所代號：直接用 CoinGecko 清單裡的 symbol
async function exchangeSymbol(id){
  await coinListReady;
  const c = coinById.get(id);
  if(c) return c.symbol.toUpperCase();
  if(COMMON_SYMBOLS[id]) return COMMON_SYMBOLS[id];
  return allCoins.length ? null : id.toUpperCase();
}

/* ================= 搜尋幣種 ================= */
function searchCoins(q, limit = 20){
  q = q.trim().toLowerCase();
  if(!q) return [];
  const scored = [];
  for(const c of coinById.values()){
    const id = c.id, sym = c.symbol.toLowerCase(), name = c.name.toLowerCase();
    let s = -1;
    if(id === q) s = 0;
    else if(sym === q) s = 1;
    else if(name === q) s = 2;
    else if(sym.startsWith(q)) s = 3;
    else if(name.startsWith(q)) s = 4;
    else if(id.startsWith(q)) s = 5;
    else if(name.includes(q) || id.includes(q)) s = 6;
    if(s >= 0) scored.push([s, c]);
  }
  scored.sort((a,b)=> a[0]-b[0] || a[1].name.length - b[1].name.length);
  return scored.slice(0, limit).map(x=>x[1]);
}
let datalistTimer = null;
function onCoinInput(){
  clearTimeout(datalistTimer);
  datalistTimer = setTimeout(()=>{
    const v = $('newCoin').value;
    if(/\[[^\]]+\]\s*$/.test(v)) return; // 已從選單選好
    const list = $('coinlist');
    list.innerHTML = '';
    if(v.trim().length < 2) return;
    for(const c of searchCoins(v, 20)){
      const o = document.createElement('option');
      o.value = `${c.name} (${c.symbol.toUpperCase()}) [${c.id}]`;
      list.appendChild(o);
    }
  }, 200);
}

async function addCoin(){
  const p = curPf();
  if(!p){ alert('合併檢視無法新增幣種，請先選擇一個投資組合。'); return; }
  const val = $('newCoin').value.trim();
  if(!val) return;
  hidePicker();
  const m = val.match(/\[([^\]]+)\]\s*$/);
  if(m && coinById.has(m[1])){ addCoinId(m[1]); return; }
  const q = val.toLowerCase();
  const exact = [...coinById.values()].filter(c=>c.id === q || c.symbol.toLowerCase() === q || c.name.toLowerCase() === q);
  if(exact.length === 1){ addCoinId(exact[0].id); return; }
  let cands = exact.length ? exact : searchCoins(val, 30);

  // 同代號或同名有很多幣：用 CoinGecko 搜尋取得市值排名，讓使用者選
  const btn = $('add-coin-btn');
  btn.disabled = true; btn.textContent = '搜尋中…';
  const ranks = {};
  try{
    const r = await apiFetch(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(val)}`);
    if(r.ok){
      const d = await r.json();
      const found = Array.isArray(d.coins) ? d.coins : [];
      for(const c of found){
        if(!c.id || !c.symbol || !c.name) continue;
        ranks[c.id] = c.market_cap_rank;
        if(!coinById.has(c.id)) coinById.set(c.id, {id:c.id, symbol:c.symbol, name:c.name});
      }
      if(!cands.length) cands = found.slice(0, 20).map(c=>coinById.get(c.id)).filter(Boolean);
    }
  }catch(e){ console.warn('CoinGecko 搜尋失敗', e); }
  finally{ btn.disabled = false; btn.textContent = '新增'; }

  if(!cands.length){ alert("找不到幣種，請重新輸入或使用自動補全選單！"); return; }
  if(cands.length === 1){ addCoinId(cands[0].id); return; }
  const rankOf = c => Number(ranks[c.id]) > 0 ? Number(ranks[c.id]) : Infinity;
  cands = cands.map((c,i)=>[c,i]).sort((a,b)=> rankOf(a[0]) - rankOf(b[0]) || a[1]-b[1]).map(x=>x[0]);
  showPicker(cands.slice(0, 15), ranks);
}
function showPicker(cands, ranks){
  const box = $('coin-picker');
  box.innerHTML = `<div class="picker-title">找到多個符合的幣種，請選擇（沒有市值排名的多半是同名小幣，請留意）：</div>` +
    cands.map(c=>`<button class="picker-item" data-id="${esc(c.id)}"><b>${esc(c.name)}</b> (${esc(c.symbol.toUpperCase())})` +
      `<span class="muted"> · ${ranks[c.id] ? '市值排名 #' + esc(ranks[c.id]) : '無市值排名'} · ID：${esc(c.id)}</span></button>`).join('') +
    `<button class="btn soft" data-cancel="1">取消</button>`;
  box.hidden = false;
}
function hidePicker(){ const box = $('coin-picker'); box.hidden = true; box.innerHTML = ''; }
function addCoinId(id){
  const p = curPf();
  if(!p) return;
  hidePicker();
  $('newCoin').value = '';
  $('coinlist').innerHTML = '';
  const c = coinById.get(id);
  if(c && !allCoins.some(x=>x.id === id)){ extraCoins[id] = {id:c.id, symbol:c.symbol, name:c.name}; saveJSON('extra_coin_info', extraCoins); }
  if(p.cryptos.includes(id)) return;
  p.cryptos.push(id);
  savePortfolios();
  renderAll(lastPrices);
  renderAlertForm();
  renderTxSection();
  fetchPrices();
}
function removeCoinById(id){
  const p = curPf();
  if(!p) return;
  const nTx = p.txs.filter(t=>t.coin === id).length;
  if(!confirm(`確定從「${p.name}」刪除 ${getCoinDisplayName(id)}？` + (nTx ? `\n這個幣種的 ${nTx} 筆交易紀錄也會一起刪除。` : ''))) return;
  p.cryptos = p.cryptos.filter(c=>c !== id);
  p.txs = p.txs.filter(t=>t.coin !== id);
  delete p.holding[id]; delete p.cost[id]; delete p.target[id];
  applyTxs(p);
  savePortfolios();
  if(!allCoinIds().includes(id)){ delete lastPrices[id]; saveLastPrices(); }
  renderAll(lastPrices);
  renderAlertForm();
  renderTxSection();
  scheduleFetch();
}
function updateField(id, field, raw){
  const p = curPf();
  if(!p) return;
  if(field !== 'target' && isTxCoin(p, id)) return; // 由交易紀錄計算，不能手動改
  const key = {qty:'holding', cost:'cost', target:'target'}[field];
  let v = parseFloat(raw);
  if(String(raw).trim() === '' || isNaN(v) || v < 0) delete p[key][id];
  else { if(field === 'target') v = Math.min(v, 100); p[key][id] = v; }
  savePortfolios();
  // 延後重畫，讓 Tab 先把焦點移到下一格（重畫時會還原焦點）
  setTimeout(()=>renderAll(lastPrices), 0);
  if(field === 'qty') scheduleFetch();
}
// 連續修改時合併成一次抓價，避免被 API 限流
let fetchTimer = null;
function scheduleFetch(){ clearTimeout(fetchTimer); fetchTimer = setTimeout(fetchPrices, 1500); }

/* ================= 投資組合操作 ================= */
function renderPortfolioSelect(){
  const sel = $('pf-select');
  sel.innerHTML = portfolios.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') +
    (portfolios.length > 1 ? `<option value="all">📊 全部合併</option>` : '');
  sel.value = activePf;
  $('pf-rename').disabled = activePf === 'all';
  $('pf-delete').disabled = activePf === 'all' || portfolios.length <= 1;
  const merged = activePf === 'all';
  $('newCoin').disabled = merged;
  $('add-coin-btn').disabled = merged;
  $('newCoin').placeholder = merged ? '合併檢視無法新增幣種，請先選擇一個投資組合'
                                    : '輸入/搜尋幣種名稱、代號或ID（如 bitcoin、BTC、以太）';
}
function switchPortfolio(id){
  activePf = id;
  fixActivePf();
  localStorage.setItem('active_portfolio', activePf);
  hidePicker();
  renderPortfolioSelect();
  renderAll(lastPrices);
  renderTxSection();
}
function addPortfolio(){
  const name = prompt('新投資組合名稱（例如：交易所、冷錢包）：', `投資組合 ${portfolios.length + 1}`);
  if(name === null) return;
  const p = normalizePortfolio({name: name.trim() || `投資組合 ${portfolios.length + 1}`});
  portfolios.push(p);
  savePortfolios();
  switchPortfolio(p.id);
}
function renamePortfolio(){
  const p = curPf();
  if(!p) return;
  const name = prompt('重新命名投資組合：', p.name);
  if(name === null || !name.trim()) return;
  p.name = name.trim();
  savePortfolios();
  renderPortfolioSelect();
  renderAll(lastPrices);
  renderTxSection();
}
function deletePortfolio(){
  const p = curPf();
  if(!p || portfolios.length <= 1) return;
  if(!confirm(`確定刪除投資組合「${p.name}」？裡面的幣種、數量、成本和交易紀錄都會刪除（歷史走勢不受影響）。`)) return;
  portfolios = portfolios.filter(x=>x !== p);
  savePortfolios();
  switchPortfolio(portfolios[0].id); // 會重畫交易紀錄
  renderAlertForm();
  scheduleFetch();
}

/* ================= API 請求（限流時自動重試） ================= */
const sleep = ms => new Promise(r=>setTimeout(r, ms));
// 遇到限流（429）、伺服器錯誤或網路錯誤時，等一下再試（指數退避，最多等 20 秒）。
// CoinGecko 被限流時記下冷卻時間，期間其他對 CoinGecko 的請求也先等一等，避免越打越久。
async function apiFetch(url, {retries = 2} = {}){
  const isCG = url.includes('api.coingecko.com');
  if(navigator.onLine === false) retries = 0;
  for(let i = 0; ; i++){
    if(isCG && cgBlockedUntil > Date.now()) await sleep(Math.min(cgBlockedUntil - Date.now(), 20000));
    let r = null, err = null;
    try{ r = await fetch(url); }catch(e){ err = e; } // 被限流時常因缺少 CORS 標頭而變成網路錯誤
    if(!(err || r.status === 429 || r.status >= 500) || i >= retries){ if(err) throw err; return r; }
    const ra = r ? Number(r.headers.get('Retry-After')) : 0;
    const wait = Math.min(ra > 0 ? ra * 1000 : 1500 * Math.pow(3, i), 20000);
    if(isCG) cgBlockedUntil = Date.now() + wait;
    await sleep(wait);
  }
}

/* ================= 歷史價格（USD 日收盤） ================= */
// 來源依序：Binance 日 K（可回溯多年）→ OKX 日 K → CoinGecko（免費版只有近 365 天）。
// 交易所代號可能撞名，拿最後一天的價格和目前價格比對，差超過 25% 就不採用。只放記憶體，6 小時內重用。
const histUsdMem = {}; // id → {from, ts, prices:{日期: usd}}
const klineDate = ms => new Date(ms).toISOString().slice(0, 10); // 交易所日 K 以 UTC 日期分日
async function fetchBinanceDaily(sym, fromMs){
  const out = {};
  let start = fromMs;
  for(let page = 0; page < 6; page++){
    const r = await apiFetch(`https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}USDT&interval=1d&startTime=${start}&limit=1000`, {retries: 1});
    if(!r.ok) break; // 400 = 沒有這個交易對
    const k = await r.json();
    if(!Array.isArray(k) || !k.length) break;
    for(const c of k){ const v = parseFloat(c[4]); if(v > 0) out[klineDate(c[0])] = v; }
    if(k.length < 1000) break;
    start = k[k.length - 1][0] + 864e5;
  }
  return Object.keys(out).length ? out : null;
}
async function fetchOkxDaily(sym, fromMs){
  const out = {};
  let after = '';
  for(let page = 0; page < 15; page++){
    const r = await apiFetch(`https://www.okx.com/api/v5/market/history-candles?instId=${encodeURIComponent(sym)}-USDT&bar=1Dutc&limit=100${after ? '&after=' + after : ''}`, {retries: 1});
    if(!r.ok) break;
    const j = await r.json();
    const d = Array.isArray(j.data) ? j.data : [];
    if(!d.length) break;
    for(const c of d){ const v = parseFloat(c[4]); if(v > 0) out[klineDate(Number(c[0]))] = v; }
    const oldest = Number(d[d.length - 1][0]);
    if(oldest <= fromMs || d.length < 100) break;
    after = String(oldest);
  }
  return Object.keys(out).length ? out : null;
}
async function fetchCgDaily(id){
  const r = await apiFetch(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=365`);
  if(!r.ok) return null;
  const j = await r.json(), out = {};
  for(const [ts, v] of (Array.isArray(j.prices) ? j.prices : [])) if(Number(v) > 0) out[localDateStr(new Date(ts))] = Number(v);
  return Object.keys(out).length ? out : null;
}
const firstKey = m => Object.keys(m).sort()[0];
// 回傳 {日期: usd}，盡量涵蓋 from ～ 今天
async function getUsdHistory(id, from){
  const c = histUsdMem[id];
  if(c && c.from <= from && Date.now() - c.ts < 6*60*60*1000) return c.prices;
  let prices = {};
  if(STABLE_IDS.has(id)){
    for(let d = from, end = localDateStr(); d <= end; d = addDays(d, 1)) prices[d] = 1; // 穩定幣視為 1 美元
  }else{
    const fromMs = Date.parse(from + 'T00:00:00Z');
    const cur = lastPrices[id] ? Number(lastPrices[id].usd) : 0;
    const sane = m => {
      if(!m) return null;
      const ks = Object.keys(m).sort();
      if(cur > 0 && Math.abs(m[ks[ks.length - 1]] / cur - 1) > 0.25) return null; // 可能是同代號的別的幣
      return m;
    };
    const sym = await exchangeSymbol(id);
    if(sym){
      prices = sane(await fetchBinanceDaily(sym, fromMs).catch(()=>null)) || {};
      const fk = firstKey(prices);
      if(!fk || fk > addDays(from, 3)){
        const okx = sane(await fetchOkxDaily(sym, fromMs).catch(()=>null));
        if(okx) prices = Object.assign({}, okx, prices);
      }
    }
    const fk = firstKey(prices);
    if(!fk || fk > addDays(from, 3)){
      const cg = await fetchCgDaily(id).catch(()=>null);
      if(cg) prices = Object.assign({}, cg, prices); // 交易所的資料較長，重疊時優先
    }
  }
  histUsdMem[id] = {from, ts: Date.now(), prices};
  return prices;
}
// items = [{coin, date}] → {'coin|date': 台幣價格 或 null}
async function histTwdPrices(items, onProgress){
  const out = {};
  if(!items.length) return out;
  const from = {};
  for(const it of items) if(!from[it.coin] || it.date < from[it.coin]) from[it.coin] = it.date;
  const usd = {}, ids = Object.keys(from);
  for(let k = 0; k < ids.length; k++){
    if(onProgress) onProgress(k + 1, ids.length);
    usd[ids[k]] = await getUsdHistory(ids[k], from[ids[k]]);
  }
  const {rates} = await getHistFxRates(items.map(i=>i.date));
  const now = await getUsdToTwdRate();
  for(const it of items){
    const u = priceOnDate(usd[it.coin], it.date);
    out[it.coin + '|' + it.date] = u ? u * (rates[it.date] || now) : null;
  }
  return out;
}

/* ================= USD→TWD 匯率 ================= */
let fxCache = loadJSON('usd2twdCache', null); // {rate, ts}
let fxState = fxCache ? {rate: fxCache.rate, ts: fxCache.ts, source:'cache'} : {rate: FX_DEFAULT, ts: null, source:'none'};
function setFx(rate, ts){
  fxCache = {rate, ts};
  saveJSON('usd2twdCache', fxCache);
  fxState = {rate, ts, source:'live'};
}
async function getUsdToTwdRate(){
  const now = Date.now();
  if(fxCache && now - fxCache.ts < FX_TTL){ fxState = {rate: fxCache.rate, ts: fxCache.ts, source:'live'}; return fxCache.rate; }
  try{
    const r = await apiFetch('https://api.coingecko.com/api/v3/exchange_rates');
    if(!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    const usd = d.rates && d.rates.usd ? Number(d.rates.usd.value) : 0;
    const twd = d.rates && d.rates.twd ? Number(d.rates.twd.value) : 0;
    const rate = usd > 0 && twd > 0 ? twd / usd : 0;
    if(rate > 10 && rate < 100){ setFx(rate, now); return rate; }
    throw new Error('匯率資料不合理');
  }catch(e){ console.warn('匯率抓取失敗', e); }
  // 失敗時沿用上次成功的匯率，從沒成功過才用預設值
  if(fxCache){ fxState = {rate: fxCache.rate, ts: fxCache.ts, source:'stale'}; return fxCache.rate; }
  fxState = {rate: FX_DEFAULT, ts: null, source:'default'};
  return FX_DEFAULT;
}
function renderFxStatus(){
  const el = $('fx-status');
  const r = fxState.rate.toFixed(2);
  if(fxState.source === 'none'){ el.className = ''; el.textContent = ''; }
  else if(fxState.source === 'live' || fxState.source === 'cache'){
    el.className = '';
    el.textContent = `匯率：1 USD ≈ ${r} TWD（${fmtTime(fxState.ts)} 更新）`;
  }else if(fxState.source === 'stale'){
    el.className = 'warn';
    el.textContent = `⚠ 最新匯率抓取失敗，沿用 ${fmtTime(fxState.ts)} 的匯率：1 USD ≈ ${r} TWD`;
  }else{
    el.className = 'warn';
    el.textContent = `⚠ 匯率抓取失敗，暫用預設值 1 USD = ${r} TWD，台幣金額可能有誤差`;
  }
}

/* ================= API 來源 ================= */
function changeApiProvider(v){
  selectedApi = v;
  localStorage.setItem('apiProvider', v);
  fetchPrices();
  renderAllKlines();
}

let tvSymbolCache = loadJSON('tvSymbolCache', {});
// 舊版會在查詢失敗時存 null，清掉這些無效紀錄
for(const k of Object.keys(tvSymbolCache)) if(tvSymbolCache[k] === null) delete tvSymbolCache[k];
saveJSON('tvSymbolCache', tvSymbolCache);

const apiProviders = {
  coingecko: {
    fetchPrice: async function(ids){
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=usd,twd&include_24hr_change=true`;
      const resp = await apiFetch(url);
      if(!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const d = await resp.json();
      const out = {};
      for(const id of ids){
        const p = d[id];
        if(p) out[id] = {usd: p.usd, twd: p.twd !== undefined ? p.twd : '-', chg24: p.usd_24h_change};
      }
      return out;
    },
    getTVSymbol: async function(coinId){
      // 快取：字串 = 交易對；{none:true, ts} = 確定查不到（24 小時內不再查）
      const cached = tvSymbolCache[coinId];
      if(typeof cached === 'string') return cached;
      if(cached && cached.none && Date.now() - cached.ts < 24*60*60*1000) return null;
      // 網路錯誤、限流、回應格式不對時直接拋出錯誤，不寫入快取，讓使用者可以重試
      const resp = await apiFetch(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(coinId)}/tickers`);
      if(!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const tickers = data.tickers;
      if(!Array.isArray(tickers)) throw new Error('回應沒有 tickers 資料');
      const EXS = ["BINANCE", "OKX", "KUCOIN", "GATEIO", "COINBASE"];
      const tvMarketName = s => s.toUpperCase() === "GATE" ? "GATEIO" : s.toUpperCase();
      for(const ex of EXS){
        const t = tickers.find(t => tvMarketName(t.market.identifier) === ex && t.target === "USDT");
        if(t){
          const symbol = `${ex}:${t.base}${t.target}`;
          tvSymbolCache[coinId] = symbol;
          saveJSON('tvSymbolCache', tvSymbolCache);
          return symbol;
        }
      }
      // 成功查詢但主流交易所沒有 USDT 交易對
      tvSymbolCache[coinId] = { none: true, ts: Date.now() };
      saveJSON('tvSymbolCache', tvSymbolCache);
      return null;
    }
  },
  binance: {
    fetchPrice: async function(ids){
      const out = {}, symOf = {};
      for(const id of ids){
        if(id === 'tether'){ out[id] = {usd:1, twd:'-', chg24:0}; continue; } // USDT 本身沒有 USDT 交易對
        const s = await exchangeSymbol(id);
        if(s) symOf[id] = s + 'USDT';
      }
      const list = [...new Set(Object.values(symOf))];
      if(!list.length) return out;
      let data = null;
      try{
        const r = await apiFetch(`https://api.binance.com/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(list))}`);
        if(r.ok) data = await r.json();
      }catch(e){}
      if(!Array.isArray(data)){
        // 只要有一個交易對不存在，整批查詢就會失敗：改成逐一並行查詢
        data = (await Promise.all(list.map(async s=>{
          try{ const r = await fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${s}`); return r.ok ? await r.json() : null; }
          catch(e){ return null; }
        }))).filter(Boolean);
      }
      const bySym = {};
      data.forEach(d=>{ bySym[d.symbol] = d; });
      for(const [id, s] of Object.entries(symOf)){
        const d = bySym[s];
        if(d) out[id] = {usd: parseFloat(d.lastPrice), twd:'-', chg24: parseFloat(d.priceChangePercent)};
      }
      return out;
    },
    getTVSymbol: async function(coinId){
      if(coinId === 'tether') return null;
      const s = await exchangeSymbol(coinId);
      return s ? `BINANCE:${s}USDT` : null;
    }
  },
  okx: {
    fetchPrice: async function(ids){
      // 一次抓全部現貨行情，再挑出需要的
      const r = await apiFetch('https://www.okx.com/api/v5/market/tickers?instType=SPOT');
      if(!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const byInst = {};
      (j.data || []).forEach(t=>{ byInst[t.instId] = t; });
      const out = {};
      for(const id of ids){
        if(id === 'tether'){ out[id] = {usd:1, twd:'-', chg24:0}; continue; }
        const s = await exchangeSymbol(id);
        const t = s && byInst[`${s}-USDT`];
        if(!t) continue;
        const last = parseFloat(t.last), open = parseFloat(t.open24h);
        out[id] = {usd: last, twd:'-', chg24: open > 0 ? (last - open) / open * 100 : null};
      }
      return out;
    },
    getTVSymbol: async function(coinId){
      if(coinId === 'tether') return null;
      const s = await exchangeSymbol(coinId);
      return s ? `OKX:${s}USDT` : null;
    }
  }
};

/* ================= 幣價拉取 + TWD換算 ================= */
async function ensureTwdFilled(priceObj){
  const ids = Object.keys(priceObj);
  const num = v => (v !== undefined && v !== null && v !== '-' && Number(v) > 0) ? Number(v) : null;
  const native = ids.filter(id=>num(priceObj[id].twd) && num(priceObj[id].usd));
  if(ids.length && native.length === ids.length){
    // 來源直接給了台幣價格（CoinGecko）：順便推算匯率，不必另外查
    const p = priceObj[native[0]];
    const rate = num(p.twd) / num(p.usd);
    if(rate > 10 && rate < 100) setFx(rate, Date.now());
    return priceObj;
  }
  const rate = await getUsdToTwdRate();
  for(const id of ids){
    const p = priceObj[id];
    if(!num(p.twd)) p.twd = num(p.usd) ? num(p.usd) * rate : 0;
  }
  return priceObj;
}

function isValidPrice(p){
  if(!p || p.usd === undefined || p.usd === '-') return false;
  const u = Number(p.usd);
  return isFinite(u) && u > 0;
}
function setPriceStatus(missing, retryIn = 0){
  const el = $('price-status');
  const time = new Date().toLocaleTimeString('zh-TW', {hour12:false}) + (navigator.onLine === false ? '（目前離線）' : '');
  // 沿用中的舊價格裡最早的時間
  const tsList = missing.map(c=>lastPrices[c] && lastPrices[c].ts).filter(Boolean);
  const since = tsList.length ? `（最舊為 ${fmtTime(Math.min(...tsList))} 的價格）` : '（尚無舊價格可用）';
  if(!missing.length){
    el.className = '';
    el.textContent = `最後更新：${time}`;
  }else if(missing.length === allCoinIds().length){
    el.className = 'warn';
    el.textContent = `⚠ ${time} 幣價抓取失敗（可能被 API 限流），目前顯示上次成功的價格${since}，${retryIn ? retryIn + ' 秒後自動重試' : '下次刷新會再試'}。`;
  }else{
    el.className = 'warn';
    el.textContent = `⚠ ${time} 以下幣種抓不到最新價格，顯示上次成功的價格${since}：${missing.map(coinSymbol).join(', ')}`;
  }
}

// 開頁時先用 localStorage 裡上次成功的價格畫畫面，最新價格抓到後再覆蓋
function renderCachedPrices(){
  renderAll(lastPrices);
  const cached = viewCoins().filter(c=>lastPrices[c]);
  const el = $('price-status');
  el.className = '';
  if(!cached.length){ el.textContent = '正在取得價格…'; return; }
  const ts = Math.min(...cached.map(c=>lastPrices[c].ts).filter(Boolean));
  el.textContent = isFinite(ts) ? `正在更新價格…（目前顯示 ${fmtTime(ts)} 的價格）` : '正在更新價格…（目前顯示上次的價格）';
}

// 同一時間只跑一個抓價；期間又被要求時，跑完再補一次
let fetching = false, fetchAgain = false;
async function fetchPrices(){
  if(fetching){ fetchAgain = true; return; }
  fetching = true;
  try{ await doFetchPrices(); }
  catch(e){ console.warn('更新價格時發生錯誤', e); }
  finally{
    fetching = false;
    if(fetchAgain){ fetchAgain = false; fetchPrices(); }
  }
}
let lastFetchAt = 0; // 最近一次嘗試抓價的時間（背景暫停後回來時判斷要不要馬上更新）
let quickRetryTimer = null, quickRetryCount = 0; // 整批抓價失敗後的快速重試
async function doFetchPrices(){
  lastFetchAt = Date.now();
  const coins = allCoinIds();
  if(!coins.length){ renderAll(lastPrices); setPriceStatus([]); resetCountdown(); return; }
  if(selectedApi !== 'coingecko') await retryCoinListIfMissing(); // 交易所來源需要清單查代號
  let raw = null;
  try{ raw = await apiProviders[selectedApi].fetchPrice(coins); }
  catch(e){ console.warn('幣價抓取失敗', e); }
  let retryIn = 0;
  if(raw){ quickRetryCount = 0; clearTimeout(quickRetryTimer); quickRetryTimer = null; }
  else if(!document.hidden && navigator.onLine !== false && quickRetryCount < 3){
    retryIn = 15 * ++quickRetryCount;
    clearTimeout(quickRetryTimer);
    quickRetryTimer = setTimeout(()=>{ quickRetryTimer = null; fetchPrices(); }, retryIn * 1000);
  }
  // 只採用有效的新價格；抓不到的幣種沿用上次成功的價格
  const fresh = {};
  coins.forEach(c=>{
    if(raw && isValidPrice(raw[c])){
      const chg = Number(raw[c].chg24);
      fresh[c] = { usd: Number(raw[c].usd), twd: raw[c].twd, chg24: raw[c].chg24 != null && isFinite(chg) ? chg : null };
    }
  });
  await ensureTwdFilled(fresh);
  const now = Date.now();
  Object.values(fresh).forEach(p=>{ p.ts = now; });
  Object.assign(lastPrices, fresh);
  saveLastPrices();
  const missing = coins.filter(c=>!fresh[c]);
  // 只有「所有有持倉的幣種」都拿到最新價格時，才寫入歷史，避免存入偏低或 0 的總值
  const complete = missing.filter(c=>totalQty(c) > 0).length === 0;
  setPriceStatus(missing, retryIn);
  renderFxStatus();
  renderAll(lastPrices, complete);
  checkAlerts(fresh, complete);
  checkDcaDue();
  resetCountdown();
}

/* ================= 計算 ================= */
function priceOf(prices, id){
  const p = prices[id] || {};
  const num = v => (v !== undefined && v !== null && v !== '-' && Number(v) > 0) ? Number(v) : 0;
  const chg = Number(p.chg24);
  return { usd: num(p.usd), twd: num(p.twd), chg24: p.chg24 != null && isFinite(chg) ? chg : null };
}
// pfArg 省略時用目前檢視；傳入某個投資組合則只算那一個（匯出 CSV 用）
function computeView(prices, pfArg){
  const p = pfArg === undefined ? curPf() : pfArg;
  const list = p ? [p] : portfolios;
  const coins = p ? p.cryptos : allCoinIds();
  const rows = coins.map((id, i)=>{
    const {usd, twd, chg24} = priceOf(prices, id);
    let qty = 0, costQty = 0, costTotal = 0, realized = 0, hasTx = false;
    list.forEach(q=>{
      const n = Number(q.holding[id]) || 0;
      const cp = Number(q.cost[id]);
      qty += n;
      if(n > 0 && cp > 0){ costQty += n; costTotal += n * cp; }
      const s = txStatsOf(q)[id];
      if(s){ hasTx = true; realized += s.realized; }
    });
    const pnl = costQty > 0 && twd ? twd * costQty - costTotal : null;
    return {
      id, usd, twd, chg24, qty, color: PIE_COLORS[i % PIE_COLORS.length],
      vUSD: usd * qty, vTWD: twd * qty,
      costQty, costTotal, avgCost: costQty > 0 ? costTotal / costQty : 0,
      pnl, pnlPct: pnl !== null && costTotal > 0 ? pnl / costTotal * 100 : null,
      realized: hasTx ? realized : null, hasTx,
      target: p && p.target[id] !== undefined ? Number(p.target[id]) : null
    };
  });
  const totalUSD = rows.reduce((s,r)=>s + r.vUSD, 0);
  const totalTWD = rows.reduce((s,r)=>s + r.vTWD, 0);
  rows.forEach(r=>{ r.pct = totalTWD > 0 ? r.vTWD / totalTWD * 100 : 0; });
  rows.sort((a,b)=>b.vTWD - a.vTWD); // 圓餅圖與再平衡用市值排序；表格另外依使用者選的欄位排序
  return {pf: p, editable: !!p, rows, totalUSD, totalTWD};
}
// 所有投資組合合計（歷史紀錄與總資產提醒都用這個）
// cost = 總投入成本（TWD）；只有每個有持倉的幣種都知道成本（有填均價或有交易紀錄）時 costComplete 才成立
function computeTotalsAll(prices){
  let usd = 0, twd = 0, cost = 0, costComplete = true;
  for(const id of allCoinIds()){
    const q = totalQty(id);
    const pr = priceOf(prices, id);
    usd += pr.usd * q; twd += pr.twd * q;
  }
  for(const p of portfolios){
    for(const id of p.cryptos){
      const n = Number(p.holding[id]) || 0;
      if(!(n > 0)) continue;
      const c = Number(p.cost[id]) || 0;
      if(c > 0) cost += n * c;
      else if(!isTxCoin(p, id)) costComplete = false; // 交易紀錄算出的 0 成本（空投）是確定的
    }
  }
  return {usd, twd, cost, costComplete};
}

/* ================= 表格 & 圖表 (TWD 計價) ================= */
let lastView = null;
function renderAll(prices, saveHist = false){
  const view = computeView(prices);
  lastView = view;
  renderTable(view);
  renderSummary(view);
  renderPieChart(view);
  renderRebalance(view);
  renderTxSummary(); // 市值、未實現損益、年化報酬跟著價格更新
  if(saveHist){ const t = computeTotalsAll(prices); saveHistory(t.usd, t.twd, t.costComplete ? t.cost : null); }
  renderAllKlines();
}

/* ---------- 表格排序 ---------- */
const SORT_KEYS = {
  vTWD:   {label:'持有價值', get:r=>r.vTWD},
  chg24:  {label:'24h 漲跌', get:r=>r.chg24},
  pnl:    {label:'未實現損益', get:r=>r.pnl},
  pnlPct: {label:'損益 %', get:r=>r.pnlPct},
  usd:    {label:'價格', get:r=>r.usd || null},
  name:   {label:'名稱', get:r=>coinName(r.id).toLowerCase(), str:true}
};
let tableSort = Object.assign({key:'vTWD', dir:'desc'}, loadJSON('table_sort', {}));
if(!SORT_KEYS[tableSort.key]) tableSort.key = 'vTWD';
if(!['asc','desc'].includes(tableSort.dir)) tableSort.dir = 'desc';
function sortRows(rows){
  const d = SORT_KEYS[tableSort.key], sgn = tableSort.dir === 'asc' ? 1 : -1;
  return rows.slice().sort((a,b)=>{
    const x = d.get(a), y = d.get(b);
    const xn = x === null || x === undefined, yn = y === null || y === undefined;
    if(xn || yn) return xn === yn ? 0 : xn ? 1 : -1; // 沒有資料的永遠排最後
    return d.str ? sgn * x.localeCompare(y, 'zh-Hant') : sgn * (x - y);
  });
}
function setSort(key, dir){
  if(!SORT_KEYS[key]) return;
  if(dir) tableSort = {key, dir};
  else if(tableSort.key === key) tableSort.dir = tableSort.dir === 'desc' ? 'asc' : 'desc';
  else tableSort = {key, dir: key === 'name' ? 'asc' : 'desc'};
  saveJSON('table_sort', tableSort);
  renderAll(lastPrices);
}
function sortInd(key){ return tableSort.key === key ? `<span class="sort-ind">${tableSort.dir === 'desc' ? ' ▼' : ' ▲'}</span>` : ''; }
function renderSortSelect(){
  // 手機版沒有表頭可以點，改用下拉選單
  const sel = $('sort-select');
  sel.innerHTML = Object.entries(SORT_KEYS).flatMap(([k, d])=>[
    `<option value="${k}:desc">${d.label}${d.str ? '（Z→A）' : '（高→低）'}</option>`,
    `<option value="${k}:asc">${d.label}${d.str ? '（A→Z）' : '（低→高）'}</option>`
  ]).join('');
  sel.value = `${tableSort.key}:${tableSort.dir}`;
}

function renderTable(view){
  const table = $('asset-table');
  const tbody = table.querySelector('tbody');
  // 記住正在編輯的欄位，重畫後還原（避免自動刷新打斷輸入）
  const ae = document.activeElement;
  let focus = null;
  if(ae && ae.dataset && ae.dataset.field && tbody.contains(ae)){
    focus = {coin: ae.closest('tr').dataset.coin, field: ae.dataset.field, value: ae.value,
             start: ae.selectionStart, end: ae.selectionEnd};
  }
  const cols = [
    {t:'幣種', s:'name'}, {t:'價格 (USD)', s:'usd'}, {t:'價格 (TWD)', s:'usd'}, {t:'24h', s:'chg24'}, {t:'持有數量'},
    {t:'持有價值 (TWD)', s:'vTWD'}, {t:'占比', s:'vTWD'}, {t:'買入均價 (TWD)'},
    {html:`<span class="sortable" data-sort="pnl" role="button" tabindex="0">未實現損益 (TWD)${sortInd('pnl')}</span> <span class="sortable" data-sort="pnlPct" role="button" tabindex="0" title="依損益百分比排序" aria-label="依損益百分比排序">%${sortInd('pnlPct')}</span>`, sort: ['pnl', 'pnlPct']}
  ];
  if(view.editable) cols.push({t:'目標 %'}, {t:''});
  // 目前排序欄位標上 aria-sort（價格 USD/TWD、持有價值/占比共用同一個排序鍵，只標第一欄）
  const ariaDone = new Set();
  const ariaSort = keys => {
    const k = keys.find(x=>x === tableSort.key);
    if(!k || ariaDone.has(k)) return '';
    ariaDone.add(k);
    return ` aria-sort="${tableSort.dir === 'desc' ? 'descending' : 'ascending'}"`;
  };
  table.querySelector('thead').innerHTML = `<tr>${cols.map(c=>c.html ? `<th${ariaSort(c.sort)}>${c.html}</th>` :
    c.s ? `<th class="sortable" data-sort="${c.s}" tabindex="0" title="點一下排序"${ariaSort([c.s])}>${c.t}${sortInd(c.s)}</th>` : `<th>${c.t}</th>`).join('')}</tr>`;
  renderSortSelect();

  if(!view.rows.length){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${cols.length}">尚未新增任何幣種，請在上方輸入框搜尋並新增。</td></tr>`;
    return;
  }
  const FIELD_LABEL = {qty: '持有數量', cost: '買入均價（台幣）', target: '目標 %'};
  let rowSym = '';
  const numInput = (field, v, cls = '') =>
    `<input type="number" min="0" step="any" class="${cls}" data-field="${field}" aria-label="${esc(rowSym + ' ' + FIELD_LABEL[field])}" value="${v !== undefined && v !== null && v !== 0 ? esc(v) : ''}">`;
  const txBadge = '<span class="tx-badge" title="由交易紀錄計算，請在下方「交易紀錄」修改">📒</span>';
  tbody.innerHTML = sortRows(view.rows).map(r=>{
    const p = view.pf;
    const fromTx = p && isTxCoin(p, r.id);
    rowSym = coinSymbol(r.id);
    // 可編輯欄位：隱私模式或由交易紀錄計算時改成純文字
    const qtyCell = !p || fromTx || privacyOn
      ? (r.qty ? M(fmtQty(r.qty)) : '-') + (fromTx ? txBadge : '')
      : numInput('qty', p.holding[r.id]);
    const costCell = !p || fromTx || privacyOn
      ? (r.avgCost ? M(fmtPrice(r.avgCost, 'zh-TW')) : '-') + (fromTx ? txBadge : '')
      : numInput('cost', p.cost[r.id]);
    const chg = r.chg24 === null ? '-' :
      `<span class="${signCls(r.chg24)}">${r.chg24 > 0 ? '▲' : r.chg24 < 0 ? '▼' : ''} ${Math.abs(r.chg24).toFixed(2)}%</span>`;
    const pnl = r.pnl === null ? '-' :
      `<span class="${signCls(r.pnl)}">${M(fmtSigned(r.pnl, 0))}${r.pnlPct !== null ? `（${fmtPct(r.pnlPct)}）` : ''}</span>`;
    return `<tr data-coin="${esc(r.id)}">
      <td class="coin-cell" data-label="幣種"><span class="coin-name">${esc(coinName(r.id))}</span><span class="coin-sym">${esc(coinSymbol(r.id))}</span></td>
      <td data-label="價格 (USD)">${fmtPrice(r.usd, 'en-US')}</td>
      <td data-label="價格 (TWD)">${fmtPrice(r.twd, 'zh-TW')}</td>
      <td data-label="24h">${chg}</td>
      <td data-label="持有數量">${qtyCell}</td>
      <td data-label="持有價值 (TWD)">${r.vTWD ? M(fmtMoney(r.vTWD)) : '-'}</td>
      <td data-label="占比">${r.pct ? r.pct.toFixed(2) + '%' : '-'}</td>
      <td data-label="買入均價 (TWD)">${costCell}</td>
      <td data-label="未實現損益 (TWD)">${pnl}</td>
      ${p ? `<td data-label="目標 %">${numInput('target', p.target[r.id], 'narrow')}</td>
             <td class="no-label"><button class="btn danger" data-del="1" aria-label="刪除 ${esc(coinSymbol(r.id))}">刪除</button></td>` : ''}
    </tr>`;
  }).join('');

  if(focus){
    const tr = [...tbody.querySelectorAll('tr')].find(tr=>tr.dataset.coin === focus.coin);
    const inp = tr && tr.querySelector(`[data-field="${focus.field}"]`);
    if(inp){
      inp.value = focus.value;
      inp.focus();
      try{ if(focus.start !== null) inp.setSelectionRange(focus.start, focus.end); }catch(e){}
    }
  }
}

function renderSummary(view){
  const lines = [];
  const scope = view.pf ? '' : '<span class="sub">（全部投資組合合併）</span>';
  lines.push(`資產總價值 (USD)：${M(fmtMoney(view.totalUSD))}${scope}`);
  lines.push(`資產總價值 (TWD)：${M(fmtMoney(view.totalTWD))}`);
  // 24 小時變化：用各幣種漲跌幅反推 24 小時前的價值
  const withChg = view.rows.filter(r=>r.vTWD > 0 && r.chg24 !== null && r.chg24 > -100);
  if(withChg.length){
    const prev = withChg.reduce((s,r)=>s + r.vTWD / (1 + r.chg24/100), 0);
    const cur = withChg.reduce((s,r)=>s + r.vTWD, 0);
    const diff = cur - prev;
    lines.push(`<span class="sub">24 小時變化：<span class="${signCls(diff)}">${M(fmtSigned(diff, 0) + ' TWD')}（${fmtPct(prev > 0 ? diff / prev * 100 : 0)}）</span></span>`);
  }
  const withCost = view.rows.filter(r=>r.pnl !== null);
  const pl = [];
  if(withCost.length){
    const cost = withCost.reduce((s,r)=>s + r.costTotal, 0);
    const pnl = withCost.reduce((s,r)=>s + r.pnl, 0);
    const partial = withCost.length < view.rows.filter(r=>r.qty > 0).length ? '（只計算有填買入均價的幣種）' : '';
    pl.push(`總成本：${M(fmtMoney(cost, 0) + ' TWD')}｜未實現損益：<span class="${signCls(pnl)}">${M(fmtSigned(pnl, 0) + ' TWD')}（${fmtPct(cost > 0 ? pnl / cost * 100 : 0)}）</span>${partial}`);
  }
  const withTx = view.rows.filter(r=>r.realized !== null);
  if(withTx.length){
    const realized = withTx.reduce((s,r)=>s + r.realized, 0);
    pl.push(`已實現損益：<span class="${signCls(realized)}">${M(fmtSigned(realized, 0) + ' TWD')}</span><span class="muted">（依交易紀錄）</span>`);
  }
  if(pl.length) lines.push(`<span class="sub">${pl.join('｜')}</span>`);
  $('summary').innerHTML = lines.join('<br>');
}

let pieChart = null;
// 主題切換時 chartEpoch + 1，讓所有圖表重建（顏色取自建立當下的 CSS 變數）
let chartEpoch = 0;
function drawChart(old, canvasId, cfg){
  const cv = $(canvasId);
  if(old && old._epoch === chartEpoch && old.canvas === cv && old.config && old.config.type === cfg.type){
    old.data = cfg.data;
    old.options = cfg.options;
    old.update('none');
    return old;
  }
  if(old) old.destroy();
  const c = new Chart(cv.getContext('2d'), cfg);
  c._epoch = chartEpoch;
  return c;
}
function renderPieChart(view){
  const rows = view.rows.filter(r=>r.vTWD > 0);
  $('pieChart').setAttribute('aria-label', rows.length ? '資產配置圓餅圖：' + rows.slice(0, 8).map(r=>`${coinSymbol(r.id)} ${r.pct.toFixed(1)}%`).join('、') : '資產配置圓餅圖（尚無資料）');
  pieChart = drawChart(pieChart, 'pieChart', {
    type: 'pie',
    data: {
      labels: rows.map(r=>coinSymbol(r.id)),
      datasets: [{ data: rows.map(r=>r.vTWD), backgroundColor: rows.map(r=>r.color), borderWidth: 1, borderColor: cssVar('--card') }]
    },
    options: {
      responsive: true,
      plugins: {
        legend: { position: 'bottom' },
        tooltip: {
          callbacks: {
            label: ctx => {
              const r = rows[ctx.dataIndex];
              return privacyOn ? `${coinName(r.id)}：${r.pct.toFixed(1)}%` : `${coinName(r.id)}：NT$ ${fmtMoney(r.vTWD, 0)}（${r.pct.toFixed(1)}%）`;
            }
          }
        },
        datalabels: {
          color: '#222', font: { weight: 'bold', size: 14 },
          formatter: (value, context) => {
            const ds = context.chart.data.datasets[0].data;
            const total = ds.reduce((s, v) => s + v, 0);
            if(!total) return '';
            const percent = value / total * 100;
            return percent >= 3 ? `${context.chart.data.labels[context.dataIndex]}\n${percent.toFixed(1)}%` : '';
          },
          align: 'center'
        }
      }
    },
    plugins: [ChartDataLabels]
  });
}

/* ================= 目標配置與再平衡 ================= */
function renderRebalance(view){
  const wrap = $('rebalance-wrap'), out = $('rebalance-body');
  // 「只買不賣試算」的輸入框是固定的 HTML，每分鐘重畫時不會打斷輸入
  $('contrib-box').hidden = true;
  if(!view.editable){ wrap.hidden = true; out.innerHTML = ''; return; }
  wrap.hidden = false;
  const rows = view.rows;
  const sum = rows.reduce((s,r)=>s + (r.target || 0), 0);
  if(!(sum > 0)){
    out.innerHTML = `<div class="section-box muted">在表格的「目標 %」欄填入各幣種的目標比例（合計 100%），這裡會算出每個幣種要買或賣多少才能回到目標配置。</div>`;
    return;
  }
  if(Math.abs(sum - 100) > 0.01){
    out.innerHTML = `<div class="section-box warn">目前目標比例合計 ${+sum.toFixed(2)}%，需要剛好 100% 才能計算再平衡。</div>`;
    return;
  }
  if(!(view.totalTWD > 0)){
    out.innerHTML = `<div class="section-box muted">需要先填入持有數量並取得價格，才能計算再平衡。</div>`;
    return;
  }
  $('contrib-box').hidden = false;
  renderContrib(view);
  const tol = view.totalTWD * 0.005; // 差距小於總值 0.5% 視為已達標
  const body = rows.filter(r=>(r.target || 0) > 0 || r.vTWD > 0).map(r=>{
    const tgt = r.target || 0;
    const diff = view.totalTWD * tgt / 100 - r.vTWD;
    let advice;
    if(Math.abs(diff) < tol) advice = '<span class="muted">維持</span>';
    else{
      const qty = r.twd ? Math.abs(diff) / r.twd : null;
      const verb = diff > 0 ? '<b class="up">買入</b>' : '<b class="down">賣出</b>';
      advice = `${verb} ${qty !== null ? M(qty.toLocaleString('en-US',{maximumFractionDigits:6})) + ' ' + esc(coinSymbol(r.id)) : ''}（約 NT$ ${M(fmtMoney(Math.abs(diff), 0))}）`;
    }
    return `<tr><td>${esc(coinSymbol(r.id))}</td><td>${r.pct.toFixed(2)}%</td><td>${tgt}%</td><td class="${signCls(r.pct - tgt)}">${(r.pct - tgt > 0 ? '+' : '') + (r.pct - tgt).toFixed(2)}%</td><td>${advice}</td></tr>`;
  }).join('');
  out.innerHTML = `<div class="section-box"><div class="table-wrap"><table>
    <thead><tr><th>幣種</th><th>目前占比</th><th>目標</th><th>偏離</th><th>建議</th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:6px;">※ 以目前價格計算，未計手續費與滑價；沒有填目標的幣種視為目標 0%。</div></div>`;
}

function renderContrib(view){
  view = view || lastView;
  const el = $('contrib-result');
  if(!view || $('contrib-box').hidden){ el.innerHTML = ''; return; }
  const amount = parseFloat($('contrib-amt').value);
  if(!(amount > 0)){ el.innerHTML = '<div class="muted" style="font-size:13px;margin-top:4px;">輸入金額後，會算出這筆錢該怎麼分配到各幣種，不用賣出任何幣就能最接近目標配置。</div>'; return; }
  const res = calcContribution(view.rows, view.totalTWD, amount);
  if(!res){ el.innerHTML = '<div class="warn">有目標比例的幣種都還沒有價格，無法試算。</div>'; return; }
  const T = view.totalTWD + amount;
  // 投入後每個幣種（含目標 0% 的）偏離目標的最大值
  const afterOf = r=>{ const x = res.find(y=>y.r === r); return (r.vTWD + (x ? x.add : 0)) / T * 100; };
  const maxDev = Math.max(...view.rows.map(r=>Math.abs(afterOf(r) - (r.target || 0))));
  const body = res.filter(x=>x.add >= 1).sort((a,b)=>b.add - a.add).map(x=>`<tr>
    <td>${esc(coinSymbol(x.r.id))}</td><td>NT$ ${M(fmtMoney(x.add, 0))}</td>
    <td>${M(x.qty.toLocaleString('en-US',{maximumFractionDigits:6}))}</td>
    <td>${x.r.pct.toFixed(2)}% → <b>${x.after.toFixed(2)}%</b></td><td>${x.r.target}%</td></tr>`).join('');
  el.innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th>幣種</th><th>投入金額</th><th>約可買數量</th><th>占比變化</th><th>目標</th></tr></thead>
    <tbody>${body || '<tr><td colspan="5" class="muted">金額太小，無法分配。</td></tr>'}</tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:6px;">投入後最大偏離約 ${maxDev.toFixed(2)}%。${maxDev > 0.5 ? '只靠買入無法完全回到目標，剩下的偏離要賣出超配的幣種才能修正。' : ''}以目前價格計算，未計手續費。</div>`;
}

/* ================= 歷史 180 天 ================= */
// 每次刷新都會讀歷史紀錄（最多約 1100 筆）；字串沒變就沿用上次解析的結果（回傳新陣列，呼叫端可以自由修改陣列）
let histMemo = {raw: undefined, val: []};
function getHistory(){
  let raw = null;
  try{ raw = STORE.handles('asset_history') ? STORE.get('asset_history') : localStorage.getItem('asset_history'); }catch(e){}
  if(raw !== histMemo.raw){
    let v = [];
    try{ v = raw ? JSON.parse(raw) : []; }catch(e){}
    histMemo = {raw, val: Array.isArray(v) ? v : []};
  }
  return histMemo.val.slice();
}
function cleanStoredHistory(){
  const history = getHistory();
  const cleaned = removeZeroHistory(history);
  if(cleaned.length !== history.length){
    saveJSON('asset_history', cleaned);
    console.info(`已清除 ${history.length - cleaned.length} 筆值為 0 的歷史紀錄`);
  }
}
// value = USD（舊欄位，保留相容），twd = 台幣，cost = 總投入成本（台幣，所有持倉都知道成本時才記錄）
function saveHistory(totalUSD, totalTWD, cost){
  if(!(totalUSD > 0)){ renderHistoryChartAndStats(); return; } // 不記錄 0
  let history = getHistory();
  const todayStr = localDateStr();
  const entry = {date: todayStr, value: totalUSD};
  if(totalTWD > 0) entry.twd = totalTWD;
  if(cost !== null && cost !== undefined && cost >= 0) entry.cost = cost;
  if(history.length && history[history.length-1].date === todayStr) history[history.length-1] = entry;
  else history.push(entry);
  history = pruneHistoryByDays(history, HISTORY_DAYS);
  saveJSON('asset_history', history);
  renderHistoryChartAndStats();
}

let histView = Object.assign({range:180, cur:'USD'}, loadJSON('hist_view', {}));
if(![7,30,90,180,365,0].includes(histView.range)) histView.range = 180;
if(!['USD','TWD'].includes(histView.cur)) histView.cur = 'USD';
function setHistView(patch){
  Object.assign(histView, patch);
  saveJSON('hist_view', histView);
  renderHistoryChartAndStats();
}

/* ---------- BTC 歷史價格（績效比較用） ---------- */
let btcHist = loadJSON('btc_history', null); // {ts, prices:{'YYYY-MM-DD': usd}}
let btcFetching = false, btcLastTry = 0;
async function ensureBtcHistory(force = false){
  const h = getHistory();
  const need = h.length ? h[0].date : addDays(localDateStr(), -180);
  const covered = btcHist && btcHist.prices && (btcHist.from || '9999') <= need;
  if(!force && covered && Date.now() - btcHist.ts < 6*60*60*1000) return;         // 6 小時更新一次
  if(btcFetching || (!force && Date.now() - btcLastTry < 10*60*1000)) return;       // 失敗後 10 分鐘內不重試
  btcFetching = true; btcLastTry = Date.now();
  try{
    const prices = await getUsdHistory('bitcoin', need);
    if(!Object.keys(prices).length) throw new Error('抓不到 BTC 歷史價格');
    btcHist = {ts: Date.now(), from: need, prices};
    saveJSON('btc_history', btcHist);
    renderHistoryChartAndStats();
  }catch(e){ console.warn('BTC 歷史價格抓取失敗', e); }
  finally{ btcFetching = false; }
}
async function rebuildHistory(){
  const btn = $('hist-rebuild-btn'), st = $('hist-rebuild-status');
  if(!portfolios.some(p=>p.txs.length)){ alert('需要先有交易紀錄，才能回推歷史走勢。'); return; }
  const today = localDateStr(), end = addDays(today, -1), minStart = addDays(today, -(HISTORY_DAYS - 1));
  let start = portfolios.flatMap(p=>p.txs).reduce((m, t)=>t.date < m ? t.date : m, today);
  if(start < minStart) start = minStart;
  if(start > end){ alert('交易紀錄都是今天的，還沒有可以回推的日子。'); return; }
  const mode = $('hist-rebuild-mode').value;
  btn.disabled = true;
  try{
    // 需要價格的幣：有交易紀錄的幣，加上沒有交易紀錄的手動持倉
    const manualOf = p => p.cryptos.filter(id=>!isTxCoin(p, id) && Number(p.holding[id]) > 0);
    const ids = [...new Set(portfolios.flatMap(p=>[...p.txs.map(t=>t.coin), ...manualOf(p)]))];
    const usd = {};
    for(let k = 0; k < ids.length; k++){
      st.textContent = `下載歷史價格中…（${k + 1}/${ids.length}：${coinSymbol(ids[k])}）`;
      usd[ids[k]] = await getUsdHistory(ids[k], start);
    }
    const noPrice = new Set(ids.filter(id=>!Object.keys(usd[id]).some(d=>d >= addDays(start, -7) && d <= end)));
    const dates = [];
    for(let d = start; d <= end; d = addDays(d, 1)) dates.push(d);
    st.textContent = '下載歷史匯率中…';
    const {rates} = await getHistFxRates(dates, (k, n)=>{ st.textContent = `下載歷史匯率中…（${k}/${n}）`; });
    const nowRate = await getUsdToTwdRate();
    st.textContent = '計算中…';
    const P = portfolios.map(p=>({p, i: 0, st: {}, manual: manualOf(p)}));
    const entries = [];
    let skipped = 0;
    for(const d of dates){
      let v = 0, cost = 0, costOk = true, ok = true;
      const add = (id, q, c) => {
        if(noPrice.has(id)) return;
        const u = priceOnDate(usd[id], d);
        if(!u){ ok = false; return; }
        v += q * u;
        if(c === null) costOk = false; else cost += c;
      };
      for(const x of P){
        while(x.i < x.p.txs.length && x.p.txs[x.i].date <= d){ const t = x.p.txs[x.i++]; stepTx(x.st[t.coin] || (x.st[t.coin] = newTxStat()), t); }
        for(const [id, s] of Object.entries(x.st)) if(s.qty > 0) add(id, s.qty, s.cost);
        for(const id of x.manual){ const q = Number(x.p.holding[id]), c = Number(x.p.cost[id]); add(id, q, c > 0 ? q * c : null); }
      }
      if(!ok || !(v > 0)){ skipped++; continue; }
      const e = {date: d, value: v, twd: v * (rates[d] || nowRate), est: true};
      if(costOk) e.cost = cost;
      entries.push(e);
    }
    const hist = getHistory(), have = new Set(hist.map(h=>h.date));
    const use = mode === 'all' ? entries : entries.filter(e=>!have.has(e.date));
    const notes = [];
    if(noPrice.size) notes.push(`找不到歷史價格、沒有計入：${[...noPrice].map(coinSymbol).join('、')}`);
    if(skipped) notes.push(`有 ${skipped} 天因為缺少價格而略過`);
    const manualAll = [...new Set(P.flatMap(x=>x.manual))];
    if(manualAll.length) notes.push(`沒有交易紀錄的 ${manualAll.map(coinSymbol).join('、')} 以目前數量計算`);
    if(!use.length){ st.textContent = '沒有需要補的日子。' + (notes.length ? notes.join('；') + '。' : ''); return; }
    const over = use.filter(e=>have.has(e.date)).length;
    if(!confirm(`回推 ${use[0].date} ～ ${use[use.length - 1].date}：新增 ${use.length - over} 天${over ? `、覆蓋 ${over} 天` : ''}。` +
                `${notes.length ? '\n\n' + notes.join('\n') : ''}\n\n確定要寫入歷史紀錄嗎？`)){ st.textContent = ''; return; }
    const map = new Map(hist.map(h=>[h.date, h]));
    for(const e of use) map.set(e.date, e);
    const merged = [...map.values()].sort((a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    try{ saveJSON('asset_history', pruneHistoryByDays(merged, HISTORY_DAYS)); }
    catch(e){ st.textContent = '瀏覽器儲存空間不足，沒有寫入。'; return; }
    st.textContent = `已回推 ${use.length} 天。` + (notes.length ? notes.join('；') + '。' : '');
    ensureBtcHistory(true);
    if(histView.range && use[0].date < addDays(today, -(histView.range - 1))) setHistView({range: 0});
    else renderHistoryChartAndStats();
  }catch(e){
    console.warn('回推歷史失敗', e);
    st.textContent = '回推失敗（可能被 API 限流），請稍後再試。';
  }finally{ btn.disabled = false; }
}
function btcUsdAt(date){
  if(date === localDateStr() && lastPrices.bitcoin && isValidPrice(lastPrices.bitcoin)) return Number(lastPrices.bitcoin.usd);
  return btcHist && btcHist.prices ? (btcHist.prices[date] || null) : null;
}

// 所有投資組合每天的淨投入（台幣，正 = 投入、負 = 取回），來自交易紀錄的現金流（買入/轉入以成本、賣出以實收、轉出以成本）
let inflowMemo = null;
function dailyNetInflows(){
  const key = portfolios.map(p=>txStats.get(p)); // applyTxs 每次都會換新的統計物件
  if(inflowMemo && inflowMemo.key.length === key.length && inflowMemo.key.every((x, i)=>x === key[i])) return inflowMemo.m;
  const m = new Map();
  for(const p of portfolios) for(const s of Object.values(txStatsOf(p)))
    for(const [d, a] of s.flows) m.set(d, (m.get(d) || 0) - a);
  inflowMemo = {key, m};
  return m;
}

let historyChart = null;
function renderHistoryChartAndStats(){
  const isTWD = histView.cur === 'TWD';
  const rangeTxt = histView.range ? `近 ${histView.range} 天` : '全部期間';
  let hasEst = false;
  let approx = false;
  const pts = pruneHistoryByDays(getHistory(), histView.range).map(h=>{
    const usd = Number(h.value);
    const fx = Number(h.twd) > 0 ? Number(h.twd) / usd : fxState.rate; // 當天的匯率
    let v = usd;
    if(isTWD){
      if(Number(h.twd) > 0) v = Number(h.twd);
      else { v = usd * fxState.rate; approx = true; }
    }
    // 成本是台幣；USD 檢視時用當天匯率換算
    const c = h.cost === undefined ? null : (isTWD ? h.cost : h.cost / fx);
    const btc = btcUsdAt(h.date);
    if(h.est) hasEst = true;
    return {date: h.date, v, c, fx, btc: btc ? (isTWD ? btc * fx : btc) : null};
  });
  // BTC 基準線：假設期初資產全部換成 BTC 之後的價值
  const base = pts.find(p=>p.btc);
  const btcLine = base ? pts.map(p=>p.btc ? base.v * p.btc / base.btc : null) : [];
  // 扣除資金進出後的淨值走勢（時間加權），從期初市值開始畫，才能和總資產、BTC 線比較
  const tw = pts.length > 1 ? twrIndex(pts, dailyNetInflows(), isTWD) : {idx: [], flowDays: 0};
  const datasets = [{
    label: `總資產 (${histView.cur})`,
    data: pts.map(p=>p.v),
    borderWidth: 2, tension: .25, pointRadius: pts.length > 60 ? 0 : 3, fill: true,
    borderColor: cssVar('--accent'), backgroundColor: 'rgba(56,135,247,0.10)'
  }];
  if(pts.some(p=>p.c !== null)) datasets.push({
    label: '投入成本', data: pts.map(p=>p.c), borderWidth: 2, borderDash: [6,4], pointRadius: 0, tension: 0,
    fill: false, spanGaps: false, borderColor: cssVar('--muted')
  });
  if(tw.flowDays) datasets.push({
    label: '扣除資金進出（時間加權）', data: tw.idx.map(x=>pts[0].v * x), borderWidth: 1.5, pointRadius: 0, tension: .25,
    fill: false, borderColor: '#4caf50'
  });
  if(base && pts.length > 1) datasets.push({
    label: '若期初全買 BTC', data: btcLine, borderWidth: 1.5, borderDash: [3,3], pointRadius: 0, tension: .25,
    fill: false, spanGaps: true, borderColor: '#f7931a'
  });
  document.querySelectorAll('#hist-range button').forEach(b=>setPressed(b, Number(b.dataset.range) === histView.range));
  document.querySelectorAll('#hist-cur button').forEach(b=>setPressed(b, b.dataset.cur === histView.cur));
  $('hist-title').textContent = `資產總值歷史走勢 (${histView.cur})${portfolios.length > 1 ? '・所有投資組合合計' : ''}`;

  historyChart = drawChart(historyChart, 'historyChart', {
    type: 'line',
    data: { labels: pts.map(p=>p.date), datasets },
    options: {
      aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90, // 手機版畫高一點，不然線圖會被壓扁
      interaction: { mode:'index', intersect:false },
      scales: { y: { beginAtZero: false, ticks: { display: !privacyOn } } },
      plugins: {
        legend: { display: datasets.length > 1, labels: { boxHeight: 2 } },
        tooltip: { callbacks: { label: ctx => `${ctx.dataset.label}：${privacyOn ? MASK : histView.cur + ' ' + fmtMoney(ctx.parsed.y)}` } }
      }
    }
  });

  const el = $('history-stats');
  if(!pts.length){ el.innerHTML = `${rangeTxt}尚無歷史紀錄（每天取得完整價格後會自動記錄一筆）。`; return; }
  let max = pts[0], min = pts[0];
  for(const p of pts){ if(p.v > max.v) max = p; if(p.v < min.v) min = p; }
  const first = pts[0], last = pts[pts.length-1];
  const diff = last.v - first.v;
  const pct = first.v > 0 ? diff / first.v * 100 : 0;
  const lines = [];
  lines.push(`${rangeTxt}：最高 <b>${M(fmtMoney(max.v))}</b>（${max.date}）｜最低 <b>${M(fmtMoney(min.v))}</b>（${min.date}）` +
    `｜期間變化 <b class="${signCls(diff)}">${M(fmtSigned(diff))}（${fmtPct(pct)}）</b>` +
    `<span class="muted">（${first.date} → ${last.date}）</span>`);

  // 績效統計
  const perf = [];
  const ddTxt = (label, m) => m.dd < 0
    ? `${label} <b class="down">${(m.dd * 100).toFixed(2)}%</b><span class="muted">（${pts[m.peak].date} → ${pts[m.low].date}）</span>`
    : `${label} <b>0%</b>`;
  if(pts.length > 1){
    // 最大回撤：從前高跌到之後最低點的最大跌幅
    perf.push(ddTxt('最大回撤', maxDrawdown(pts.map(p=>p.v))));
  }
  // 時間加權報酬：扣掉期間買入、賣出、轉入轉出的金額，只看投資本身的漲跌
  const twLine = [];
  if(tw.flowDays){
    const r = (tw.idx[tw.idx.length - 1] - 1) * 100;
    twLine.push(`扣除資金進出：報酬 <b class="${signCls(r)}">${fmtPct(r)}</b>`);
    twLine.push(ddTxt('最大回撤', maxDrawdown(tw.idx)));
  }
  // 扣除期間加減碼後的實際損益：（期末市值 − 期末成本）−（期初市值 − 期初成本）
  const fc = pts.find(p=>p.c !== null), lc = [...pts].reverse().find(p=>p.c !== null);
  if(fc && lc && fc !== lc){
    const g = (lc.v - lc.c) - (fc.v - fc.c);
    perf.push(`扣除加減碼後損益 <b class="${signCls(g)}">${M(fmtSigned(g))}</b><span class="muted">（${fc.date} → ${lc.date}）</span>`);
  }
  // 和 BTC 比較
  const lb = [...pts].reverse().find(p=>p.btc);
  if(base && lb && lb !== base){
    const bp = (lb.btc / base.btc - 1) * 100;
    const alt = base.v * lb.btc / base.btc;
    perf.push(`同期間 BTC <b class="${signCls(bp)}">${fmtPct(bp)}</b><span class="muted">（若 ${base.date} 全部換成 BTC，${lb.date} 約值 ${M(fmtMoney(alt))}）</span>`);
  }
  if(perf.length) lines.push(perf.join('｜'));
  if(twLine.length) lines.push(twLine.join('｜') + `<span class="muted">（時間加權，期間有 ${tw.flowDays} 天有資金進出）</span>`);
  const notes = [];
  if(perf.length) notes.push('期間變化與第一行的最大回撤包含期間加碼或減碼的影響；「扣除加減碼後損益」需要當天有記錄投入成本（所有持倉都有填買入均價或有交易紀錄時才會記錄）。');
  if(twLine.length) notes.push('「扣除資金進出」用交易紀錄的買入、賣出、轉入轉出金額計算（時間加權報酬），可以和同期間 BTC 直接比較；沒有交易紀錄的手動持倉如果改過數量，會被當成漲跌。零成本的轉入（未估價）也會被當成獲利。');
  else if(pts.length > 1) notes.push('有交易紀錄時，會另外顯示扣除資金進出後的報酬與回撤。');
  if(approx) notes.push('較早的紀錄沒有存台幣值，以目前匯率換算，僅供參考。');
  if(hasEst) notes.push('部分日子是從交易紀錄回推的（每日收盤價估算）。');
  if(notes.length) lines.push(`<span class="muted" style="font-size:13px;">※ ${notes.join('<br>※ ')}</span>`);
  el.innerHTML = lines.join('<br>');
}

/* ================= 價格提醒 ================= */
let priceAlerts = loadJSON('price_alerts', []);
if(!Array.isArray(priceAlerts)) priceAlerts = [];
function savePriceAlerts(){ saveJSON('price_alerts', priceAlerts); markLocalChange(); }

function renderAlertForm(){
  const sel = $('alert-target');
  const prev = sel.value;
  const totalLabel = portfolios.length > 1 ? '總資產（所有投資組合）' : '總資產';
  sel.innerHTML = `<option value="__total">${totalLabel}</option>` +
    allCoinIds().map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))} 價格</option>`).join('') +
    portfolios.map(p=>`<option value="__drift:${esc(p.id)}">${portfolios.length > 1 ? `「${esc(p.name)}」` : ''}配置偏離目標</option>`).join('');
  if([...sel.options].some(o=>o.value === prev)) sel.value = prev;
  updateAlertFormUI();
}
// 配置偏離提醒不需要 ≥/≤ 和幣別
function updateAlertFormUI(){
  const drift = $('alert-target').value.startsWith('__drift:');
  const pct = !drift && $('alert-cur').value === 'PCT';
  const op = $('alert-op'), want = pct ? 'pct' : 'abs';
  if(op.dataset.mode !== want){
    const prev = op.value;
    op.innerHTML = pct ? '<option value="up">漲幅 ≥</option><option value="down">跌幅 ≥</option><option value="abs">漲跌幅 ≥</option>'
                       : '<option value="above">≥</option><option value="below">≤</option>';
    op.dataset.mode = want;
    if([...op.options].some(o=>o.value === prev)) op.value = prev;
  }
  op.hidden = drift;
  $('alert-cur').hidden = drift;
  $('alert-value').placeholder = drift ? '偏離 %（例如 5）' : pct ? '% （例如 10）' : '數值';
}
// 所有投資組合合計的 24 小時漲跌 %：需要每個持有幣種都有最新價格與 24h 漲跌
function totalChg24(fresh){
  let now = 0, prev = 0;
  for(const id of allCoinIds()){
    const q = totalQty(id);
    if(!(q > 0)) continue;
    const p = fresh[id];
    if(!p || p.chg24 === null || p.chg24 === undefined || !(Number(p.chg24) > -100)) return null;
    const v = Number(p.usd) * q;
    now += v; prev += v / (1 + Number(p.chg24) / 100);
  }
  return prev > 0 ? (now / prev - 1) * 100 : null;
}
const CHG_REARM = 24*60*60*1000; // 漲跌幅提醒觸發後 24 小時自動重新啟用
// 投資組合中偏離目標最多的幣種；需要所有持倉都有最新價格、目標合計 100%
function portfolioDrift(pfId, fresh){
  const p = portfolios.find(x=>x.id === pfId);
  if(!p) return null;
  if(fresh && p.cryptos.some(id=>Number(p.holding[id]) > 0 && !fresh[id])) return null;
  const v = computeView(lastPrices, p);
  const sum = v.rows.reduce((t, r)=>t + (r.target || 0), 0);
  if(Math.abs(sum - 100) > 0.01 || !(v.totalTWD > 0)) return null;
  let best = null;
  for(const r of v.rows){
    const dev = Math.abs(r.pct - (r.target || 0));
    if(!best || dev > best.dev) best = {dev, id: r.id};
  }
  return best;
}
// mask：隱私模式下隱藏「總資產」提醒的金額（幣價提醒不算隱私）
function alertDesc(a, mask = false){
  if(a.kind === 'drift'){
    const p = portfolios.find(x=>x.id === a.pf);
    return `${p ? (portfolios.length > 1 ? `「${p.name}」` : '') : '（已刪除的投資組合）'}任一幣種偏離目標配置 ≥ ${a.value}%`;
  }
  if(a.kind === 'chg'){
    const who = a.coin ? getCoinDisplayName(a.coin) : '總資產';
    return `${who} 24 小時${a.op === 'up' ? '漲幅' : a.op === 'down' ? '跌幅' : '漲跌幅'} ≥ ${a.value}%`;
  }
  const who = a.kind === 'total' ? '總資產' : `${getCoinDisplayName(a.coin)} 價格`;
  return `${who} ${a.op === 'above' ? '≥' : '≤'} ${a.cur === 'USD' ? 'US$' : 'NT$'} ${mask && a.kind === 'total' ? MASK : fmtMoney(a.value, 8)}`;
}
function renderAlerts(){
  renderTabBadges();
  const el = $('alert-list');
  if(!priceAlerts.length){ el.innerHTML = ''; return; }
  el.innerHTML = '<div style="margin-top:8px;"></div>' + priceAlerts.map(a=>`
    <div class="alert-item" data-id="${esc(a.id)}">
      <div>${esc(alertDesc(a, privacyOn))}<br>
        <span class="${a.active ? 'muted' : 'warn'}" style="font-size:13px;">${a.active ? '監控中' :
          `已於 ${fmtTime(a.triggeredAt)} 觸發${a.kind === 'chg' && a.hitValue !== undefined ? `（當時 ${fmtPct(a.hitValue)}，觸發 24 小時後自動重新啟用）` : a.kind === 'drift' && a.hitValue ? `（當時 ${esc(coinSymbol(a.hitCoin || ''))} 偏離 ${a.hitValue.toFixed(2)}%）` : a.hitValue ? `（當時 ${privacyOn && a.kind === 'total' ? MASK : fmtMoney(a.hitValue, 8)}）` : ''}`}</span></div>
      <div class="actions">
        ${a.active ? '' : '<button class="btn soft" data-act="reset">重新啟用</button>'}
        <button class="btn danger" data-act="del">刪除</button>
      </div>
    </div>`).join('');
}
function addPriceAlert(){
  const target = $('alert-target').value;
  const value = parseFloat($('alert-value').value);
  if(target.startsWith('__drift:')){
    if(!(value > 0 && value < 100)){ alert('請輸入 0 到 100 之間的偏離百分比，例如 5'); return; }
    const pfId = target.slice('__drift:'.length);
    priceAlerts.push({id: Date.now().toString(36) + Math.random().toString(36).slice(2,5), kind:'drift', pf: pfId, coin:null,
                      op:'above', cur:'%', value, active:true, triggeredAt:null});
    savePriceAlerts();
    $('alert-value').value = '';
    renderAlerts();
    const pf = portfolios.find(x=>x.id === pfId);
    const sum = pf ? Object.values(pf.target).reduce((t, v)=>t + Number(v || 0), 0) : 0;
    if(Math.abs(sum - 100) > 0.01) alert('這個投資組合的「目標 %」合計還不是 100%，填好後才會開始檢查。');
    if('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    return;
  }
  if(!(value > 0)){ alert('請輸入大於 0 的數值'); return; }
  if($('alert-cur').value === 'PCT'){
    if(!(value < 1000)){ alert('請輸入合理的漲跌百分比，例如 10'); return; }
    priceAlerts.push({id: Date.now().toString(36) + Math.random().toString(36).slice(2,5), kind:'chg',
                      coin: target === '__total' ? null : target, op: $('alert-op').value, cur:'%', value, active:true, triggeredAt:null});
    savePriceAlerts();
    $('alert-value').value = '';
    renderAlerts();
    if('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    return;
  }
  priceAlerts.push({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2,5),
    kind: target === '__total' ? 'total' : 'coin',
    coin: target === '__total' ? null : target,
    op: $('alert-op').value, cur: $('alert-cur').value, value,
    active: true, triggeredAt: null
  });
  savePriceAlerts();
  $('alert-value').value = '';
  renderAlerts();
  if('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}
function checkAlerts(fresh, totalComplete){
  const tot = totalComplete ? computeTotalsAll(lastPrices) : null;
  let changed = false;
  for(const a of priceAlerts){
    if(!a.active && a.kind === 'chg' && a.triggeredAt && Date.now() - a.triggeredAt >= CHG_REARM){ a.active = true; changed = true; }
    if(!a.active) continue;
    let cur, hitCoin = null;
    if(a.kind === 'chg'){
      const c = a.coin ? (fresh[a.coin] && fresh[a.coin].chg24 !== null && fresh[a.coin].chg24 !== undefined ? Number(fresh[a.coin].chg24) : null)
                       : (totalComplete ? totalChg24(fresh) : null);
      if(c === null || !isFinite(c)) continue;
      if(a.op === 'up' ? c >= a.value : a.op === 'down' ? -c >= a.value : Math.abs(c) >= a.value){
        a.active = false; a.triggeredAt = Date.now(); a.hitValue = c;
        changed = true;
        notifyAlert(a, c);
      }
      continue;
    }
    if(a.kind === 'drift'){
      const d = portfolioDrift(a.pf, fresh);
      if(!d) continue;
      cur = d.dev; hitCoin = d.id;
    }else if(a.kind === 'total'){
      if(!tot || !(tot.usd > 0)) continue;
      cur = a.cur === 'USD' ? tot.usd : tot.twd;
    }else{
      const p = fresh[a.coin];
      if(!p) continue;
      cur = a.cur === 'USD' ? Number(p.usd) : Number(p.twd);
    }
    if(!(cur > 0)) continue;
    if(a.kind === 'drift' || a.op === 'above' ? cur >= a.value : cur <= a.value){
      a.active = false; a.triggeredAt = Date.now(); a.hitValue = cur;
      if(hitCoin) a.hitCoin = hitCoin;
      changed = true;
      notifyAlert(a, cur);
    }
  }
  if(changed){ savePriceAlerts(); renderAlerts(); }
}
function notifyAlert(a, cur){
  const msg = a.kind === 'chg' ? `${alertDesc(a)}（目前 ${fmtPct(cur)}）` : a.kind === 'drift'
    ? `${alertDesc(a)}（目前 ${coinSymbol(a.hitCoin)} 偏離 ${cur.toFixed(2)}%，可以看「目標配置與再平衡建議」）`
    : `${alertDesc(a)}（目前 ${a.cur === 'USD' ? 'US$' : 'NT$'} ${fmtMoney(cur, cur < 1 ? 8 : 2)}）`;
  if('Notification' in window && Notification.permission === 'granted'){
    try{ new Notification(a.kind === 'drift' ? '配置提醒' : a.kind === 'chg' ? '漲跌提醒' : '價格提醒', {body: msg}); }catch(e){}
  }
  const item = document.createElement('div');
  item.className = 'banner-item';
  item.innerHTML = `<span style="flex:1;"></span><button class="btn soft">知道了</button>`;
  item.querySelector('span').textContent = '🔔 ' + msg;
  item.querySelector('button').onclick = ()=>item.remove();
  $('alert-banner').appendChild(item);
  pushRemote((a.kind === 'drift' ? '配置提醒' : a.kind === 'chg' ? '漲跌提醒' : '價格提醒') + '：' + msg);
}

/* ================= 交易紀錄 UI ================= */
let txShowAll = false;
let editingTx = null; // 編輯中的交易 {pfId, txId}；null = 新增模式
const TX_PAGE = 50;
function renderTxSection(){
  const p = curPf();
  const pfs = p ? [p] : portfolios;
  // 切換投資組合、或編輯中的交易已不存在（被刪除、匯入覆蓋）：離開編輯模式
  if(editingTx && !(p && p.id === editingTx.pfId && p.txs.some(t=>t.id === editingTx.txId))) resetTxForm();
  if(impState && !impState.busy && (!p || p.id !== impState.pfId)) closeImport();
  $('tx-form').hidden = !p;
  $('tx-help').hidden = !p;
  $('tx-import-bar').hidden = !p;
  const li = loadJSON('last_import', null);
  const undoN = li && p && li.pfId === p.id ? p.txs.filter(t=>t.batch === li.batch).length : 0;
  $('tx-import-undo').hidden = !undoN;
  $('tx-import-undo').textContent = `復原上次匯入（${undoN} 筆）`;
  const zeroIns = p ? p.txs.filter(t=>t.type === 'in' && !(t.price > 0)).length : 0;
  $('tx-value-ins').hidden = !zeroIns;
  $('tx-value-ins').textContent = `替零成本轉入估價（${zeroIns} 筆）`;
  $('tx-type-help').hidden = !p;
  if(!$('tx-date').value) $('tx-date').value = localDateStr();
  // 幣種下拉（只能選目前投資組合裡的幣種）
  const coinSel = $('tx-coin'), prevCoin = coinSel.value;
  coinSel.innerHTML = p && p.cryptos.length
    ? p.cryptos.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}</option>`).join('')
    : '<option value="">（請先在上方新增幣種）</option>';
  if([...coinSel.options].some(o=>o.value === prevCoin)) coinSel.value = prevCoin;

  const all = pfs.flatMap(q=>q.txs.map(t=>({t, pf:q})));
  // 篩選下拉
  const filSel = $('tx-filter'), prevFil = filSel.value || 'all';
  const txCoins = [...new Set(all.map(x=>x.t.coin))];
  const txTags = [...new Set(all.map(x=>x.t.tag).filter(Boolean))].sort();
  filSel.innerHTML = `<option value="all">全部幣種（${all.length} 筆）</option>` +
    txCoins.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}（${all.filter(x=>x.t.coin === id).length} 筆）</option>`).join('') +
    (txTags.length ? `<optgroup label="標籤">${txTags.map(g=>`<option value="tag:${esc(g)}">🏷 ${esc(g)}（${all.filter(x=>x.t.tag === g).length} 筆）</option>`).join('')}</optgroup>` : '');
  // 標籤下拉建議：所有投資組合用過的標籤
  $('tx-tag-list').innerHTML = [...new Set(portfolios.flatMap(q=>q.txs.map(t=>t.tag)).filter(Boolean))].sort().map(g=>`<option value="${esc(g)}">`).join('');
  filSel.value = [...filSel.options].some(o=>o.value === prevFil) ? prevFil : 'all';
  $('tx-filter-wrap').hidden = !all.length;

  // 各幣種彙總、年度報表、對帳、單幣走勢
  renderTxSummary();
  renderTxYearly();
  renderTxMonthly();
  renderBenchSelect();
  renderDca();
  renderTagReport();
  renderTax();
  checkRecon();
  if(coinChartState) renderCoinChart();
  if(!all.length){ $('tx-list').innerHTML = ''; return; }

  // 明細（新到舊）
  const fil = filSel.value;
  const list = all.filter(x=>fil === 'all' || (fil.startsWith('tag:') ? x.t.tag === fil.slice(4) : x.t.coin === fil)).reverse();
  const shown = txShowAll ? list : list.slice(0, TX_PAGE);
  const merged = !p;
  $('tx-list').innerHTML = `<div class="sub-title">交易明細</div><div class="table-wrap"><table>
    <thead><tr><th>日期</th>${merged ? '<th>投資組合</th>' : ''}<th>類型</th><th>幣種</th><th>數量</th><th>單價 (TWD)</th><th>手續費</th><th>總額 (TWD)</th>${merged ? '' : '<th></th>'}</tr></thead>
    <tbody>${shown.map(({t, pf})=>{
      const tt = txTypeOf(t), total = txTotal(t);
      const priceTxt = !tt.price ? '-' : fmtPrice(t.price, 'zh-TW') === '-' ? '0' : fmtPrice(t.price, 'zh-TW');
      return `<tr data-pf="${esc(pf.id)}" data-tx="${esc(t.id)}"${editingTx && editingTx.txId === t.id ? ' class="tx-editing"' : ''}>
        <td>${esc(t.date)}</td>${merged ? `<td>${esc(pf.name)}</td>` : ''}
        <td><b class="${tt.cls}">${tt.label}</b>${t.tag ? `<span class="tag-chip">${esc(t.tag)}</span>` : ''}${t.note ? ` <span class="muted">${esc(t.note)}</span>` : ''}</td>
        <td>${esc(coinSymbol(t.coin))}</td><td>${M(fmtQty(t.qty))}</td><td>${priceTxt}</td>
        <td>${t.fee ? M(fmtMoney(t.fee)) : '-'}</td><td>${total === null ? '-' : M(fmtMoney(total, 0))}</td>
        ${merged ? '' : '<td style="white-space:nowrap;"><button class="btn soft" data-txedit="1">編輯</button> <button class="btn danger" data-txdel="1">刪除</button></td>'}</tr>`;
    }).join('')}</tbody></table></div>` +
    (list.length > TX_PAGE ? `<button class="btn soft" data-txmore="1" style="margin-top:6px;">${txShowAll ? '只顯示最近 ' + TX_PAGE + ' 筆' : `顯示全部 ${list.length} 筆`}</button>` : '') +
    (merged ? '<div class="muted" style="font-size:13px;margin-top:6px;">合併檢視只能查看，新增、編輯或刪除交易請切換到個別投資組合。</div>' : '');
}
// 各幣種彙總（含市值、未實現損益與年化報酬，價格更新時由 renderAll 重畫）
function renderTxSummary(){
  const p = curPf(), pfs = p ? [p] : portfolios;
  const sumEl = $('tx-summary');
  const txCoins = [...new Set(pfs.flatMap(q=>q.txs.map(t=>t.coin)))];
  if(!txCoins.length){
    sumEl.innerHTML = `<div class="muted" style="margin-top:8px;">${p ? '尚無交易紀錄。' : '各投資組合都還沒有交易紀錄。'}</div>`;
    return;
  }
  const today = localDateStr();
  const irrTxt = r => r === null ? '<span class="muted">-</span>' : `<span class="${signCls(r)}">${fmtPct(r * 100)}</span>`;
  let tValue = 0, tUnreal = 0, tRealized = 0, tCost = 0, allPriced = true;
  const tFlows = [];
  const sumRows = txCoins.map(id=>{
    let qty = 0, cost = 0, realized = 0, count = 0, oversell = false;
    const flows = [];
    for(const q of pfs){
      const s = txStatsOf(q)[id];
      if(!s) continue;
      qty += s.qty; cost += s.cost; realized += s.realized; count += s.count; oversell = oversell || s.oversell;
      flows.push(...s.flows);
    }
    const pr = priceOf(lastPrices, id).twd;
    const value = qty > 0 ? (pr ? qty * pr : null) : 0;
    const unreal = value === null ? null : value - cost;
    tRealized += realized; tCost += cost;
    if(value === null) allPriced = false; else { tValue += value; tUnreal += unreal; }
    tFlows.push(...flows);
    const irr = value === null ? null : xirr(value > 0 ? [...flows, [today, value]] : flows);
    return `<tr><td>${esc(coinSymbol(id))}${oversell ? ' <span class="warn" title="有賣出數量超過當時持有數量，超出的部分以零成本計算；可以按「對帳」補上">⚠</span>' : ''}</td>
      <td>${count}</td><td>${qty > 0 ? M(fmtQty(+qty.toPrecision(12))) : '0'}</td>
      <td>${qty > 0 && cost > 0 ? M(fmtPrice(cost / qty, 'zh-TW')) : '-'}</td>
      <td>${value === null ? '-' : M(fmtMoney(value, 0))}</td>
      <td class="${signCls(unreal)}">${unreal === null || !qty ? '-' : M(fmtSigned(unreal, 0))}</td>
      <td class="${signCls(realized)}">${realized ? M(fmtSigned(realized, 0)) : '0'}</td>
      <td>${irrTxt(irr)}</td>
      <td style="white-space:nowrap;">${p ? `<button class="btn soft" data-recon="${esc(id)}" title="輸入實際持有數量，自動補上差額">對帳</button> ` : ''}<button class="btn soft" data-cchart="${esc(id)}" title="持有市值與成本的變化">走勢</button></td></tr>`;
  }).join('');
  const tIrr = allPriced ? xirr(tValue > 0 ? [...tFlows, [today, tValue]] : tFlows) : null;
  const totalRow = txCoins.length > 1 ? `<tr class="tx-total"><td><b>合計</b></td><td></td><td></td><td></td>
      <td><b>${allPriced ? M(fmtMoney(tValue, 0)) : '-'}</b></td>
      <td class="${signCls(tUnreal)}"><b>${allPriced ? M(fmtSigned(tUnreal, 0)) : '-'}</b></td>
      <td class="${signCls(tRealized)}"><b>${M(fmtSigned(tRealized, 0))}</b></td><td><b>${irrTxt(tIrr)}</b></td><td></td></tr>` : '';
  sumEl.innerHTML = `<div class="sub-title">各幣種彙總${p ? '' : '（全部投資組合）'}：已實現損益合計 <span class="${signCls(tRealized)}">${M(fmtSigned(tRealized, 0) + ' TWD')}</span>${allPriced ? `｜未實現 <span class="${signCls(tUnreal)}">${M(fmtSigned(tUnreal, 0) + ' TWD')}</span>` : ''}</div>
    <div class="table-wrap"><table>
    <thead><tr><th>幣種</th><th>筆數</th><th>目前持有</th><th>均價 (TWD)</th><th>市值 (TWD)</th><th>未實現 (TWD)</th><th>已實現 (TWD)</th><th title="考慮每筆投入與取回的時間點">年化報酬</th><th></th></tr></thead>
    <tbody>${sumRows}${totalRow}</tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:4px;">年化報酬（XIRR）：買入與有成本的轉入視為投入、賣出視為取回、轉出以成本取回，加上目前市值計算；期間不到 30 天不計算。</div>`;
}

/* ---------- 年度已實現損益 ---------- */
// statsOf：預設用目前成本法的結果；比較時傳入用另一種方法算的
function yearlyRealized(pfs, statsOf = txStatsOf){
  const out = {}; // 年度 → 幣種 → 統計
  for(const q of pfs){
    for(const [id, s] of Object.entries(statsOf(q))){
      for(const [y, v] of Object.entries(s.years)){
        const yr = out[y] || (out[y] = {});
        const a = yr[id] || (yr[id] = {sells:0, qty:0, proceeds:0, cost:0, fee:0, feeLoss:0, realized:0});
        for(const k in a) a[k] += v[k];
      }
    }
  }
  return out;
}
function renderTxYearly(){
  const p = curPf(), pfs = p ? [p] : portfolios;
  const by = yearlyRealized(pfs), years = Object.keys(by).sort().reverse();
  $('tx-yearly-wrap').hidden = !years.length;
  if(!years.length){ $('tx-yearly').innerHTML = ''; return; }
  const money = v => v ? M(fmtMoney(v, 0)) : '0';
  const rows = years.map(y=>{
    const coins = Object.entries(by[y]).sort((a, b)=>b[1].realized - a[1].realized);
    const T = {sells:0, proceeds:0, cost:0, fee:0, feeLoss:0, realized:0};
    const body = coins.map(([id, a])=>{
      for(const k in T) T[k] += a[k];
      return `<tr><td>${y}</td><td>${esc(coinSymbol(id))}</td><td>${a.sells}</td><td>${a.qty ? M(fmtQty(+a.qty.toPrecision(12))) : '0'}</td>
        <td>${money(a.proceeds)}</td><td>${money(a.cost)}</td><td>${money(a.fee)}</td><td>${money(a.feeLoss)}</td>
        <td class="${signCls(a.realized)}">${M(fmtSigned(a.realized, 0))}</td></tr>`;
    }).join('');
    return body + `<tr class="tx-total"><td><b>${y}</b></td><td><b>小計</b></td><td>${T.sells}</td><td></td>
      <td>${money(T.proceeds)}</td><td>${money(T.cost)}</td><td>${money(T.fee)}</td><td>${money(T.feeLoss)}</td>
      <td class="${signCls(T.realized)}"><b>${M(fmtSigned(T.realized, 0))}</b></td></tr>`;
  }).join('');
  // 另一種成本計算方式的已實現損益（只比較，不影響其他數字）
  const other = costMethod === 'fifo' ? 'avg' : 'fifo';
  const alt = yearlyRealized(pfs, q=>calcTxs(q.txs, other));
  const cmp = years.map(y=>{
    const a = Object.values(by[y]).reduce((t, x)=>t + x.realized, 0), b = Object.values(alt[y] || {}).reduce((t, x)=>t + x.realized, 0);
    return `${y}：<span class="${signCls(b)}">${M(fmtSigned(b, 0))}</span>${Math.abs(b - a) >= 1 ? `<span class="muted">（差 ${M(fmtSigned(b - a, 0))}）</span>` : '<span class="muted">（相同）</span>'}`;
  }).join('｜');
  $('tx-yearly').innerHTML = `<div style="font-size:13px;margin:6px 0;">目前用<b>${COST_METHODS[costMethod]}</b>；若改用${COST_METHODS[other]}，各年度已實現損益為 ${cmp}</div><div class="table-wrap"><table>
    <thead><tr><th>年度</th><th>幣種</th><th>賣出次數</th><th>賣出數量</th><th>賣出收入</th><th>賣出成本</th><th>交易手續費</th><th>扣幣損失</th><th>已實現損益</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:4px;">金額為台幣。賣出成本依${COST_METHODS[costMethod]}計算；扣幣損失是以幣支付的手續費（提領費、Gas 等）被扣掉部分的成本。可以從上方「匯出 CSV」下載。</div>`;
}

/* ---------- 每月投入與損益（不含穩定幣） ---------- */
let monthlyChart = null;
function renderTxMonthly(){
  const wrap = $('tx-monthly-wrap');
  const p = curPf(), pfs = p ? [p] : portfolios;
  const has = pfs.some(q=>q.txs.some(t=>!STABLE_IDS.has(t.coin)));
  wrap.hidden = !has;
  if(monthlyChart){ monthlyChart.destroy(); monthlyChart = null; }
  if(!has || !wrap.open) return;
  const by = {};
  for(const q of pfs){
    const st = {};
    for(const t of q.txs){
      const sc = st[t.coin] || (st[t.coin] = newTxStat()), before = sc.realized;
      stepTx(sc, t);
      if(STABLE_IDS.has(t.coin)) continue;
      const k = t.date.slice(0, 7), m = by[k] || (by[k] = {buy:0, sell:0, realized:0});
      if(t.type === 'buy' || t.type === 'in') m.buy += t.qty * t.price + t.fee;
      else if(t.type === 'sell') m.sell += t.qty * t.price - t.fee;
      m.realized += sc.realized - before;
    }
  }
  const keys = Object.keys(by).sort();
  if(!keys.length){ $('tx-monthly-note').textContent = ''; return; }
  const months = [];
  let [y, mo] = keys[0].split('-').map(Number);
  const [ly, lm] = keys[keys.length - 1].split('-').map(Number);
  while(y < ly || (y === ly && mo <= lm)){ months.push(`${y}-${String(mo).padStart(2, '0')}`); if(++mo > 12){ mo = 1; y++; } }
  const rows = months.map(m=>by[m] || {buy:0, sell:0, realized:0});
  monthlyChart = new Chart($('monthlyChart').getContext('2d'), {
    type:'bar',
    data:{labels: months, datasets:[
      {type:'bar', label:'買入／轉入成本', data: rows.map(r=>r.buy), backgroundColor:'rgba(56,135,247,0.75)', stack:'flow'},
      {type:'bar', label:'賣出收入', data: rows.map(r=>-r.sell), backgroundColor:'rgba(233,78,78,0.75)', stack:'flow'},
      {type:'line', label:'已實現損益', data: rows.map(r=>r.realized), borderColor:'#4caf50', backgroundColor:'#4caf50', borderWidth:2, pointRadius:2, tension:.2}
    ]},
    options:{
      aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90,
      interaction:{mode:'index', intersect:false},
      scales:{x:{stacked:true}, y:{stacked:false, ticks:{display: !privacyOn}}},
      plugins:{tooltip:{callbacks:{label: ctx => `${ctx.dataset.label}：${privacyOn ? MASK : ctx.datasetIndex === 2 ? fmtSigned(ctx.parsed.y, 0) : 'NT$ ' + fmtMoney(Math.abs(ctx.parsed.y), 0)}`}}}
    }
  });
  const tBuy = rows.reduce((t, r)=>t + r.buy, 0), tSell = rows.reduce((t, r)=>t + r.sell, 0);
  const last12 = rows.slice(-12), avg = last12.reduce((t, r)=>t + r.buy, 0) / last12.length;
  $('tx-monthly-note').textContent = `合計投入 ${M(fmtMoney(tBuy, 0))}、賣出收入 ${M(fmtMoney(tSell, 0))}、淨投入 ${M(fmtMoney(tBuy - tSell, 0))} TWD；` +
    `近 ${last12.length} 個月平均每月投入 ${M(fmtMoney(avg, 0))} TWD。不含穩定幣；賣出顯示為負值。`;
}

/* ---------- 績效比較：同樣的錢改買別的幣 ---------- */
function renderBenchSelect(){
  const p = curPf(), pfs = p ? [p] : portfolios;
  $('tx-bench-wrap').hidden = !pfs.some(q=>q.txs.some(t=>!STABLE_IDS.has(t.coin)));
  const sel = $('bench-coin'), prev = sel.value || 'bitcoin';
  const ids = [...new Set(['bitcoin', 'ethereum', ...viewCoins().filter(id=>!STABLE_IDS.has(id))])];
  sel.innerHTML = ids.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}</option>`).join('');
  sel.value = ids.includes(prev) ? prev : 'bitcoin';
}
async function runBenchmark(){
  const p = curPf(), pfs = p ? [p] : portfolios, out = $('tx-bench'), btn = $('bench-btn'), bench = $('bench-coin').value;
  // 實際的現金流與目前市值（不含穩定幣）
  const flows = [];
  let value = 0, priced = true;
  for(const q of pfs){
    for(const [id, st] of Object.entries(txStatsOf(q))){
      if(STABLE_IDS.has(id)) continue;
      flows.push(...st.flows);
      if(st.qty > 0){ const pr = priceOf(lastPrices, id).twd; if(pr) value += st.qty * pr; else priced = false; }
    }
  }
  if(!flows.length){ out.innerHTML = '<div class="muted">沒有可以比較的投入紀錄（需要有成本的買入或轉入）。</div>'; return; }
  if(!priced){ out.innerHTML = '<div class="warn">有幣種還沒有目前價格，請等價格更新後再試。</div>'; return; }
  flows.sort((a, b)=>a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  btn.disabled = true;
  out.innerHTML = '<div class="muted">下載歷史價格中…</div>';
  try{
    const first = flows[0][0], today = localDateStr(), sym = esc(coinSymbol(bench));
    const usd = await getUsdHistory(bench, first);
    const {rates} = await getHistFxRates(flows.map(f=>f[0]));
    const now = await getUsdToTwdRate();
    const px = d => { const u = priceOnDate(usd, d); return u ? u * (rates[d] || now) : null; };
    const curPx = priceOf(lastPrices, bench).twd || (priceOnDate(usd, today) || 0) * now;
    if(!curPx || !px(first)){ out.innerHTML = `<div class="warn">找不到 ${sym} 在 ${first} 的價格（可能當時還沒上市，或被 API 限流），無法比較。</div>`; return; }
    // 依現金流在比較對象上買賣：投入就買、取回就賣（不夠賣就全部賣掉）
    const sim = list => {
      let units = 0, miss = 0, short = false;
      for(const [d, a] of list){
        const pr = px(d);
        if(!pr){ miss++; continue; }
        if(a < 0) units += -a / pr;
        else{ const u = a / pr; if(u > units * (1 + 1e-9)){ short = true; units = 0; } else units -= u; }
      }
      return {value: units * curPx, miss, short};
    };
    const invested = flows.reduce((t, [, a])=>t + (a < 0 ? -a : 0), 0), withdrawn = flows.reduce((t, [, a])=>t + (a > 0 ? a : 0), 0);
    const lumpFlows = [[first, -invested], ...flows.filter(f=>f[1] > 0)];
    const dca = sim(flows), lump = sim(lumpFlows);
    const row = (name, val, fl) => {
      const pnl = val + withdrawn - invested, irr = xirr(val > 0 ? [...fl, [today, val]] : fl);
      return `<tr><td>${name}</td><td>${M(fmtMoney(val, 0))}</td><td class="${signCls(pnl)}">${M(fmtSigned(pnl, 0))}</td>
        <td class="${signCls(pnl)}">${fmtPct(invested > 0 ? pnl / invested * 100 : 0)}</td><td>${irr === null ? '-' : `<span class="${signCls(irr)}">${fmtPct(irr * 100)}</span>`}</td></tr>`;
    };
    const notes = [`期間 ${first} ～ ${today}，總投入 ${M(fmtMoney(invested, 0))}、已取回 ${M(fmtMoney(withdrawn, 0))} TWD（不含穩定幣）。`,
      `投入＝買入與有成本的轉入，取回＝賣出與轉出（以成本計）；比較情境用 ${sym} 當天收盤價在同一天買賣。`];
    if(dca.short || lump.short) notes.push(`有幾次取回的金額超過比較情境當時的持有，以全部賣出計算。`);
    if(dca.miss || lump.miss) notes.push(`有 ${Math.max(dca.miss, lump.miss)} 筆找不到 ${sym} 當天的價格，已略過。`);
    out.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>情境</th><th>目前市值 (TWD)</th><th>總損益 (TWD)</th><th>報酬率</th><th>年化報酬</th></tr></thead>
      <tbody>${row('實際投資', value, flows)}${row(`同樣的時間與金額改買 ${sym}`, dca.value, flows)}${row(`全部金額在 ${first} 一次買 ${sym}`, lump.value, lumpFlows)}</tbody></table></div>
      <div class="muted" style="font-size:13px;margin-top:4px;">${notes.join('')}</div>`;
  }catch(e){
    console.warn('績效比較失敗', e);
    out.innerHTML = '<div class="warn">計算失敗（可能被 API 限流），請稍後再試。</div>';
  }finally{ btn.disabled = false; }
}

/* ---------- 對帳：輸入實際持有，自動補上差額 ---------- */
let reconState = null; // {pfId, coin}
function openRecon(coin){
  const p = curPf();
  if(!p) return;
  reconState = {pfId: p.id, coin};
  const box = $('tx-recon');
  box.hidden = false;
  box.innerHTML = `<div class="sub-title">對帳：${esc(getCoinDisplayName(coin))}</div>
    <div class="alert-form">實際持有 <input type="number" id="recon-qty" min="0" step="any" placeholder="實際數量">
      補入部分的每單位成本 (TWD) <input type="number" id="recon-cost" min="0" step="any" placeholder="不知道可空白（= 0）">
      <button class="btn" onclick="applyRecon()">補上差額</button> <button class="btn soft" onclick="closeRecon()">取消</button></div>
    <div id="recon-preview" style="font-size:13px;"></div>`;
  const c = Number(p.cost[coin]);
  if(c > 0) $('recon-cost').placeholder = `例如目前均價 ${+c.toPrecision(8)}`;
  updateReconPreview();
  box.scrollIntoView({behavior:'smooth', block:'nearest'});
  $('recon-qty').focus({preventScroll:true});
}
function closeRecon(){ reconState = null; const box = $('tx-recon'); box.hidden = true; box.innerHTML = ''; }
function checkRecon(){
  const s = reconState, p = curPf();
  if(!s) return;
  if(!p || p.id !== s.pfId || !p.txs.some(t=>t.coin === s.coin)) closeRecon();
  else updateReconPreview();
}
function reconDesc(plan, coin, mask){
  const q = (mask ? M(fmtQty(plan.qty)) : fmtQty(plan.qty)) + ' ' + coinSymbol(coin);
  return plan.kind === 'in'
    ? `會在 ${plan.date}（這個幣第一筆交易之前）補一筆「轉入」${q}，每單位成本 ${plan.price ? fmtPrice(plan.price, 'zh-TW') : 0} TWD。`
    : `會在今天（${plan.date}）補一筆「轉出」${q}，依目前均價移走成本，不計損益。`;
}
function updateReconPreview(){
  const s = reconState, p = curPf(), el = $('recon-preview');
  if(!s || !p || !el) return;
  const st = txStatsOf(p)[s.coin];
  const cur = st ? +st.qty.toPrecision(12) : 0;
  const actual = parseFloat($('recon-qty').value);
  let msg = `依交易計算目前持有 <b>${M(fmtQty(cur))}</b> ${esc(coinSymbol(s.coin))}。`;
  if($('recon-qty').value.trim() !== '' && actual >= 0){
    const plan = planRecon(p.txs, s.coin, actual, parseFloat($('recon-cost').value) || 0);
    msg += plan ? esc(reconDesc(plan, s.coin, true)) : '數量已經一致，不需要調整。';
  }else msg += '<span class="muted">輸入實際持有數量（例如交易所或錢包顯示的餘額），會算出要補的交易。</span>';
  el.innerHTML = msg;
}
function applyRecon(){
  const s = reconState, p = curPf();
  if(!s || !p || p.id !== s.pfId) return;
  const actual = parseFloat($('recon-qty').value);
  if(!(actual >= 0)){ alert('請輸入實際持有數量'); return; }
  const cost = parseFloat($('recon-cost').value) || 0;
  if(cost < 0){ alert('成本不能是負數'); return; }
  const plan = planRecon(p.txs, s.coin, actual, cost);
  if(!plan){ alert('數量已經一致，不需要調整。'); return; }
  if(!confirm(reconDesc(plan, s.coin, false) + '\n\n確定新增這筆交易嗎？')) return;
  insertReconTx(p, s.coin, plan);
  applyTxs(p);
  savePortfolios();
  closeRecon();
  renderAll(lastPrices);
  renderTxSection();
  scheduleFetch();
}

/* ---------- 單一幣種的損益走勢 ---------- */
let coinChart = null, coinChartState = null; // {coin, mode:'value'|'price'}
const coinHistCache = {}; // id → {ts, prices:[[日期, 台幣價格]]}
async function ensureCoinHist(id){
  const c = coinHistCache[id];
  if(c && Date.now() - c.ts < 6*60*60*1000) return c;
  try{
    const r = await apiFetch(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id)}/market_chart?vs_currency=twd&days=365`);
    if(!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const m = {};
    for(const [ts, v] of (Array.isArray(j.prices) ? j.prices : [])) if(Number(v) > 0) m[localDateStr(new Date(ts))] = Number(v);
    const prices = Object.entries(m).sort((a, b)=>a[0] < b[0] ? -1 : 1);
    if(!prices.length) throw new Error('沒有歷史價格');
    return coinHistCache[id] = {ts: Date.now(), prices};
  }catch(e){ console.warn('單幣歷史價格抓取失敗', id, e); return null; }
}
async function openCoinChart(coin){
  coinChartState = {coin, mode: coinChartState ? coinChartState.mode : 'value'};
  const wrap = $('coin-chart-wrap');
  wrap.hidden = false;
  $('coin-chart-title').textContent = `${getCoinDisplayName(coin)} 走勢`;
  $('coin-chart-note').textContent = '載入歷史價格中…';
  wrap.scrollIntoView({behavior:'smooth', block:'nearest'});
  await ensureCoinHist(coin);
  if(coinChartState && coinChartState.coin === coin) renderCoinChart();
}
function closeCoinChart(){
  coinChartState = null;
  if(coinChart){ coinChart.destroy(); coinChart = null; }
  $('coin-chart-wrap').hidden = true;
}
function renderCoinChart(){
  const s = coinChartState;
  if(!s) return;
  const p = curPf(), pfs = p ? [p] : portfolios;
  const txs = sortTxs(pfs.flatMap(q=>q.txs.filter(t=>t.coin === s.coin)));
  if(!txs.length){ closeCoinChart(); return; }
  $('coin-chart-title').textContent = `${getCoinDisplayName(s.coin)} 走勢`;
  document.querySelectorAll('#coin-chart-mode button').forEach(b=>setPressed(b, b.dataset.mode === s.mode));
  const h = coinHistCache[s.coin];
  if(coinChart){ coinChart.destroy(); coinChart = null; }
  if(!h){ $('coin-chart-note').textContent = '抓不到歷史價格（可能被 CoinGecko 限流），請稍後再按一次「走勢」。'; return; }
  // 從第一筆交易（最多到 365 天前）開始，逐日套用交易算出當天的持有量與成本
  const pts = h.prices.filter(([d])=>d >= txs[0].date);
  const st = newTxStat();
  let i = 0;
  const rows = pts.map(([d, price])=>{
    while(i < txs.length && txs[i].date <= d) stepTx(st, txs[i++]);
    return {d, price, qty: st.qty, cost: st.cost, avg: st.qty > 0 ? st.cost / st.qty : null, realized: st.realized};
  });
  const isVal = s.mode === 'value';
  const datasets = isVal ? [
    {label:'持有市值', data: rows.map(r=>r.qty * r.price), borderColor: cssVar('--accent'), backgroundColor:'rgba(56,135,247,0.10)', fill:true},
    {label:'持有成本', data: rows.map(r=>r.cost), borderColor: cssVar('--muted'), borderDash:[6,4], fill:false},
    {label:'累計已實現損益', data: rows.map(r=>r.realized), borderColor:'#4caf50', borderDash:[3,3], fill:false, hidden: !rows.some(r=>r.realized)}
  ] : [
    {label:'價格', data: rows.map(r=>r.price), borderColor: cssVar('--accent'), fill:false},
    {label:'平均成本', data: rows.map(r=>r.avg), borderColor:'#f7931a', borderDash:[6,4], fill:false, spanGaps:false}
  ];
  datasets.forEach(d=>Object.assign(d, {borderWidth:2, pointRadius:0, tension:.2}));
  const masked = ds => privacyOn && (isVal || ds.label === '平均成本');
  coinChart = new Chart($('coinChart').getContext('2d'), {
    type:'line',
    data:{labels: rows.map(r=>r.d), datasets},
    options:{
      aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90,
      interaction:{mode:'index', intersect:false},
      scales:{y:{beginAtZero:false, ticks:{display: !(privacyOn && isVal)}}},
      plugins:{tooltip:{callbacks:{label: ctx => `${ctx.dataset.label}：${masked(ctx.dataset) ? MASK : 'NT$ ' + fmtMoney(ctx.parsed.y, ctx.parsed.y < 10 ? 6 : 0)}`}}}
    }
  });
  const notes = ['價格為 CoinGecko 每日台幣收盤價（免費 API 只提供近 365 天）。'];
  if(h.prices.length && txs[0].date < h.prices[0][0]) notes.push(`第一筆交易（${txs[0].date}）早於可取得的價格，圖表從 ${h.prices[0][0]} 開始，之前的交易已計入。`);
  if(!p && portfolios.length > 1) notes.push('合併檢視：為所有投資組合的合計。');
  $('coin-chart-note').textContent = notes.join(' ');
}

async function fillTxPrice(){
  const id = $('tx-coin').value, date = $('tx-date').value;
  if(id && /^\d{4}-\d{2}-\d{2}$/.test(date) && date < localDateStr()){
    const btn = $('tx-fillprice');
    btn.disabled = true; btn.textContent = '查詢中…';
    try{
      const v = (await histTwdPrices([{coin: id, date}]))[id + '|' + date];
      if(!v){ alert(`找不到 ${date} 的價格，請手動輸入單價。`); return; }
      $('tx-price').value = +v.toPrecision(10);
    }catch(e){ alert('查詢歷史價格失敗，請稍後再試或手動輸入。'); }
    finally{ btn.disabled = false; btn.textContent = '帶入市價'; }
    return;
  }
  const pr = id ? priceOf(lastPrices, id) : null;
  if(!pr || !pr.twd){ alert('目前沒有這個幣種的價格，請手動輸入單價。'); return; }
  $('tx-price').value = +pr.twd.toPrecision(10);
}
const TX_TYPE_HELP = {
  buy:    '單價填每單位台幣價格；手續費會算進成本。',
  sell:   '賣出收入扣掉手續費，與平均成本的差額計入已實現損益。',
  in:     '從其他錢包或交易所轉入：單價填這批幣原本的每單位成本（不知道可填 0，視為零成本）。',
  reward: '空投、質押、挖礦等收益：以零成本加入持有，市值全部反映在未實現損益。',
  out:    '轉出到不追蹤的錢包、送人等：依目前均價移走對應成本，不計損益。',
  fee:    '以幣支付的手續費（提領費、Gas 等）：數量減少，被扣掉部分的成本計為已實現損失。'
};
// 依交易類型顯示/隱藏單價、手續費欄位與說明
function updateTxTypeUI(){
  const type = TX_TYPES[$('tx-type').value] ? $('tx-type').value : 'buy';
  const tt = TX_TYPES[type];
  $('tx-price').hidden = !tt.price;
  $('tx-fillprice').hidden = !tt.price;
  $('tx-fee').hidden = !tt.fee;
  $('tx-price').placeholder = type === 'in' ? '每單位成本 (TWD)' : '單價 (TWD)';
  $('tx-type-help').textContent = TX_TYPE_HELP[type];
}
function resetTxForm(){
  editingTx = null;
  $('tx-qty').value = ''; $('tx-price').value = ''; $('tx-fee').value = ''; $('tx-note').value = ''; $('tx-tag').value = '';
  $('tx-submit').textContent = '新增交易';
  $('tx-cancel').hidden = true;
  $('tx-form').classList.remove('editing');
}
function cancelTxEdit(){
  resetTxForm();
  $('tx-date').value = localDateStr();
  renderTxSection();
}
function editTx(pfId, txId){
  const p = curPf();
  const t = p && p.id === pfId && p.txs.find(x=>x.id === txId);
  if(!t) return;
  editingTx = {pfId, txId};
  $('tx-date').value = t.date;
  $('tx-type').value = t.type;
  $('tx-coin').value = t.coin;
  $('tx-qty').value = t.qty;
  $('tx-price').value = TX_TYPES[t.type].price ? t.price : '';
  $('tx-fee').value = t.fee ? t.fee : '';
  $('tx-note').value = t.note || '';
  $('tx-tag').value = t.tag || '';
  $('tx-submit').textContent = '儲存修改';
  $('tx-cancel').hidden = false;
  $('tx-form').classList.add('editing');
  updateTxTypeUI();
  renderTxSection(); // 標示編輯中的那一列
  $('tx-form').scrollIntoView({behavior:'smooth', block:'center'});
  $('tx-qty').focus({preventScroll:true});
}
// 新增或儲存編輯（editingTx 不為 null 時是編輯）
function submitTx(){
  const p = curPf();
  if(!p) return;
  const editing = editingTx && editingTx.pfId === p.id ? p.txs.find(x=>x.id === editingTx.txId) : null;
  if(editingTx && !editing){ alert('找不到要編輯的交易，可能已被刪除。'); cancelTxEdit(); return; }
  const coin = $('tx-coin').value;
  if(!coin){ alert('請先在上方新增幣種，再記錄交易。'); return; }
  const date = $('tx-date').value;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)){ alert('請選擇日期'); return; }
  const type = TX_TYPES[$('tx-type').value] ? $('tx-type').value : 'buy';
  const tt = TX_TYPES[type];
  const qty = parseFloat($('tx-qty').value);
  if(!(qty > 0)){ alert('請輸入大於 0 的數量'); return; }
  let price = 0, fee = 0;
  if(tt.price){
    const priceRaw = $('tx-price').value.trim();
    price = parseFloat(priceRaw);
    if(priceRaw === '' || !(price >= 0)){ alert(type === 'in' ? '請輸入每單位成本（台幣）；不知道可填 0。' : '請輸入單價（台幣）。'); return; }
  }
  if(tt.fee){
    const feeRaw = $('tx-fee').value.trim();
    fee = feeRaw === '' ? 0 : parseFloat(feeRaw);
    if(!(fee >= 0)){ alert('手續費不能是負數'); return; }
  }
  const note = $('tx-note').value.trim();
  const tag = normalizeTag($('tx-tag').value);
  const tx = normalizeTx({id: editing ? editing.id : undefined, date, coin, type, qty, price, fee, note, tag,
                           src: editing ? editing.src : undefined, batch: editing ? editing.batch : undefined});
  if(!tx){ alert('交易資料不正確，請檢查數量與金額。'); return; }
  const newTxs = [];
  // 第一次替這個幣記交易：原本手動輸入的持倉可以轉成一筆期初交易，避免數量被歸零
  const coinHasOtherTx = p.txs.some(x=>x.coin === coin && x !== editing);
  if(!coinHasOtherTx && !(editing && editing.coin === coin)){ const o = askOpeningTx(p, coin, date); if(o) newTxs.push(o); }
  // 編輯：在原位置替換（同日順序不變）；期初持倉要排在它前面
  let trial;
  if(editing){
    trial = [];
    for(const x of p.txs){ if(x === editing) trial.push(...newTxs, tx); else trial.push(x); }
  }else trial = [...p.txs, ...newTxs, tx];
  sortTxs(trial);
  // 這次修改造成新的「減少超過持有」才提醒（編輯買入也可能讓之後的賣出變成超賣）
  const after = calcTxs(trial), before = txStatsOf(p);
  const affected = [...new Set([coin, editing && editing.coin].filter(Boolean))];
  if(affected.some(c=>after[c] && after[c].oversell && !(before[c] && before[c].oversell)) &&
     !confirm('這樣會讓賣出/轉出/扣幣的數量超過當時的持有數量（依日期計算），超出的部分會以零成本計算。確定要儲存嗎？')) return;
  p.txs = trial;
  // 編輯時改了幣種、舊幣種已沒有任何交易：清掉由交易算出的數量與均價
  if(editing && editing.coin !== coin && !p.txs.some(x=>x.coin === editing.coin)){
    delete p.holding[editing.coin]; delete p.cost[editing.coin];
  }
  applyTxs(p);
  savePortfolios();
  const wasEditing = !!editing;
  resetTxForm();
  if(wasEditing) $('tx-date').value = localDateStr();
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}
// 幣種有手動輸入的持倉、要開始用交易紀錄時：問要不要把目前持倉轉成一筆「期初持倉」買入（回傳該交易或 null）
function askOpeningTx(p, coin, date){
  const h = Number(p.holding[coin]), c = Number(p.cost[coin]) || 0;
  if(isTxCoin(p, coin) || !(h > 0)) return null;
  if(!confirm(`「${getCoinDisplayName(coin)}」目前有手動輸入的持有數量 ${fmtQty(h)}${c ? `、買入均價 ${fmtPrice(c, 'zh-TW')} TWD` : ''}。\n` +
              `改用交易紀錄後，持有數量會完全依交易計算。\n\n按「確定」：把目前持倉轉成一筆「期初持倉」買入（日期 ${date}，排在這筆交易之前）。\n按「取消」：不轉入，只用之後記錄的交易計算。`)) return null;
  return normalizeTx({date, coin, type:'buy', qty:h, price:c, fee:0, note:'期初持倉'});
}
function deleteTx(pfId, txId){
  const p = portfolios.find(x=>x.id === pfId);
  const t = p && p.txs.find(x=>x.id === txId);
  if(!t) return;
  const tt = txTypeOf(t);
  if(!confirm(`確定刪除這筆交易？\n${t.date} ${tt.label} ${fmtQty(t.qty)} ${coinSymbol(t.coin)}${tt.price ? ` @ ${t.price} TWD` : ''}`)) return;
  p.txs = p.txs.filter(x=>x !== t);
  // 這個幣種的交易全刪光了：數量與均價也一起清掉（原本就是由交易算出來的）
  if(!p.txs.some(x=>x.coin === t.coin)){ delete p.holding[t.coin]; delete p.cost[t.coin]; }
  applyTxs(p);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  scheduleFetch();
}

/* ================= 匯入 OKX 紀錄 ================= */
// 支援兩種 OKX 匯出檔：
//  - 委託紀錄 Order History（每列一筆訂單；成交數量只到小數 4 位）
//  - 交易帳單 Trading History（zip 內的 CSV；每筆成交拆成幣與計價幣兩列，精度完整，優先使用）
// 兩者的訂單編號相同，src 都記成 okx:訂單編號，用來去除重複。
let impState = null;

// 讀 zip 裡的 CSV（中央目錄 + 瀏覽器內建的 deflate-raw 解壓縮）
async function unzipCsvs(buf){
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for(let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--){
    if(dv.getUint32(i, true) === 0x06054b50){ eocd = i; break; }
  }
  if(eocd < 0) throw new Error('不是有效的 zip 檔');
  const n = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const out = [];
  for(let k = 0; k < n; k++){
    if(dv.getUint32(off, true) !== 0x02014b50) throw new Error('zip 檔損壞');
    const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nlen));
    off += 46 + nlen + elen + clen;
    if(!/\.csv$/i.test(name)) continue;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const data = u8.subarray(start, start + csize);
    let bytes;
    if(method === 0) bytes = data;
    else if(method === 8){
      if(typeof DecompressionStream === 'undefined') throw new Error('這個瀏覽器不支援解壓縮，請先把 zip 解壓縮後選 CSV 檔');
      bytes = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    }
    else throw new Error('不支援的 zip 壓縮方式');
    out.push({name: name.split('/').pop(), text: dec.decode(bytes)});
  }
  if(!out.length) throw new Error('zip 裡沒有 CSV 檔');
  return out;
}

// 歷史美元兌台幣匯率（fawazahmed0/currency-api，經 jsDelivr；只送出日期）
let fxHist = loadJSON('fx_hist', {});
async function fetchFxOn(date){
  const urls = [`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/usd.min.json`,
                `https://${date}.currency-api.pages.dev/v1/currencies/usd.min.json`];
  for(const u of urls){
    try{
      const r = await fetch(u);
      if(!r.ok) continue;
      const d = await r.json();
      const v = d && d.usd && Number(d.usd.twd);
      if(v > 20 && v < 50) return v;
    }catch(e){}
  }
  return null;
}
// 日期少時逐日抓；多時每月抓一次（15 日）以免請求太多。回傳 {rates:{date: rate}, missing}
async function getHistFxRates(dates, onProgress){
  const today = localDateStr();
  const uniq = [...new Set(dates)];
  const daily = uniq.length <= 90;
  const qOf = d => {
    let q = daily ? d : d.slice(0, 8) + '15';
    if(q < FX_HIST_MIN) q = FX_HIST_MIN;
    if(q >= today) q = 'latest';
    return q;
  };
  const need = [...new Set(uniq.map(qOf))].filter(q=>q === 'latest' || !fxHist[q]);
  const fresh = {};
  let i = 0, done = 0;
  async function worker(){
    while(i < need.length){
      const q = need[i++];
      const v = await fetchFxOn(q);
      if(v){ if(q === 'latest') fresh.latest = v; else fxHist[q] = v; }
      if(onProgress) onProgress(++done, need.length);
    }
  }
  await Promise.all(Array.from({length: Math.min(6, need.length)}, worker));
  try{ saveJSON('fx_hist', fxHist); }catch(e){}
  const rates = {};
  let missing = 0;
  for(const d of uniq){
    const q = qOf(d), v = q === 'latest' ? fresh.latest : fxHist[q];
    if(v) rates[d] = v; else missing++;
  }
  return {rates, missing};
}

// 把交易所代號對應到 CoinGecko ID：投資組合裡已有的 → 常見幣 → CoinGecko 搜尋（取市值排名最高）
async function resolveImportSymbols(syms, p, onProgress){
  const out = {};
  const known = [...new Set([...p.cryptos, ...allCoinIds()])];
  const revCommon = Object.fromEntries(Object.entries(COMMON_SYMBOLS).map(([id, s])=>[s, id]));
  const bySym = new Map();
  const want = new Set(syms);
  for(const c of coinById.values()){
    const s = c.symbol.toUpperCase();
    if(!want.has(s)) continue;
    if(!bySym.has(s)) bySym.set(s, []);
    if(bySym.get(s).length < 15) bySym.get(s).push(c.id);
  }
  const toSearch = [];
  for(const sym of syms){
    const id = known.find(x=>coinSymbol(x) === sym) || revCommon[sym] || '';
    out[sym] = {id, cands: (bySym.get(sym) || []).slice(), ranks: {}, auto: !!id, include: !STABLE_SYMS.has(sym)};
    if(id && !out[sym].cands.includes(id)) out[sym].cands.unshift(id);
    if(!id) toSearch.push(sym);
  }
  for(let k = 0; k < toSearch.length && k < 30; k++){
    const sym = toSearch[k], o = out[sym];
    if(onProgress) onProgress(k + 1, Math.min(toSearch.length, 30));
    try{
      const r = await apiFetch(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(sym)}`, {retries: 1});
      if(r.status === 429) break; // 被限流：剩下的讓使用者自己選
      if(!r.ok) continue;
      const d = await r.json();
      for(const c of (Array.isArray(d.coins) ? d.coins : [])){
        if(!c.id || !c.symbol || !c.name || c.symbol.toUpperCase() !== sym) continue;
        o.ranks[c.id] = c.market_cap_rank;
        if(!coinById.has(c.id)) coinById.set(c.id, {id: c.id, symbol: c.symbol, name: c.name});
        if(!o.cands.includes(c.id)) o.cands.push(c.id);
      }
      const rk = id => Number(o.ranks[id]) > 0 ? Number(o.ranks[id]) : Infinity;
      o.cands.sort((a, b)=>rk(a) - rk(b));
      if(o.cands.length && rk(o.cands[0]) < Infinity) o.id = o.cands[0];
    }catch(e){ break; }
  }
  for(const o of Object.values(out)){
    if(!o.id && o.cands.length === 1) o.id = o.cands[0];
    if(!o.id) o.include = false;
  }
  return out;
}

async function onImportFiles(files){
  const p = curPf();
  if(!p) return;
  impState = {pfId: p.id, busy: '讀取檔案中…'};
  renderImportPanel();
  try{
    const texts = [];
    for(const f of files){
      if(/\.zip$/i.test(f.name)) texts.push(...await unzipCsvs(await f.arrayBuffer()));
      else texts.push({name: f.name, text: await f.text()});
    }
    const parsed = [], errors = [];
    for(const t of texts){
      try{ parsed.push({name: t.name, ...parseOkxCsv(t.name, t.text)}); }
      catch(e){ errors.push(`${t.name}：${e.message}`); }
    }
    if(!parsed.length) throw new Error(errors.join('\n') || '沒有可讀取的 CSV');
    parsed.sort((a, b)=>(a.format === 'bill' ? 0 : 1) - (b.format === 'bill' ? 0 : 1)); // 帳單精度較高，同一筆訂單優先用它
    const existing = new Set(p.txs.flatMap(t=>t.src ? t.src.split('|') : []));
    const seen = new Set(), recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0, internal:0, trade:0}, otherTypes = {};
    let dupFile = 0, dupOld = 0;
    for(const f of parsed){
      for(const k in sk) sk[k] += f.sk[k] || 0;
      for(const [k, v] of Object.entries(f.otherTypes)) otherTypes[k] = (otherTypes[k] || 0) + v;
      // 計價幣（USDT、USDC…）的增減：選了「同時記錄計價幣」才會匯入
      const quoteRecs = f.recs.filter(r=>r.quote && r.quoteAmt && STABLE_SYMS.has(r.quote)).map(r=>({src: r.src + '#q', time: r.time, date: r.date,
        sym: r.quote, side: r.quoteAmt < 0 ? 'sell' : 'buy', qty: +Math.abs(r.quoteAmt).toPrecision(12), priceUsd: 1, feeUsd: 0, kind: 'quote', ex: r.ex}));
      for(const r of [...f.recs, ...quoteRecs]){
        if(seen.has(r.src)){ dupFile++; continue; }
        seen.add(r.src);
        if(existing.has(r.src)){ if(r.kind !== 'quote') dupOld++; continue; }
        recs.push(r);
      }
    }
    recs.sort((a, b)=>a.time < b.time ? -1 : a.time > b.time ? 1 : 0);
    if(!recs.length){
      impState = null; renderImportPanel();
      alert(dupOld ? `檔案裡的 ${dupOld} 筆紀錄之前都已經匯入過了。` : '檔案裡沒有可匯入的紀錄。' + (errors.length ? '\n\n' + errors.join('\n') : ''));
      return;
    }
    impState.busy = '辨識幣種中…';
    renderImportPanel();
    await coinListReady;
    const coins = await resolveImportSymbols([...new Set(recs.map(r=>r.sym))], p, (k, n)=>{
      if(impState){ impState.busy = `辨識幣種中…（查詢 CoinGecko ${k}/${n}）`; renderImportPanel(); }
    });
    if(!impState || impState.pfId !== p.id || curPf() !== p){ closeImport(); return; } // 期間切換了投資組合
    impState = {pfId: p.id, busy: null, files: parsed.map(f=>`${f.name}（${IMP_FMT_LABEL[f.format]}）`),
                errors, recs, sk, otherTypes, dupFile, dupOld, coins,
                from: '', to: '', includeTransfer: false, includeReward: true, merge: true, fx: 'hist', maxDir: 'in', reconcile: true, valueIns: true, trackQuote: false};
    renderImportPanel();
  }catch(e){
    impState = null; renderImportPanel();
    alert('讀取失敗：' + e.message);
  }
}
function closeImport(){ impState = null; renderImportPanel(); }
function impFiltered(){
  const s = impState;
  return s.recs.filter(r=>(s.includeTransfer || r.kind !== 'transfer') && (s.includeReward || r.kind !== 'reward') && (s.trackQuote || r.kind !== 'quote') && (!s.from || r.date >= s.from) && (!s.to || r.date <= s.to))
               .map(r=>r.kind === 'max' && r.side !== s.maxDir ? Object.assign({}, r, {side: s.maxDir}) : r);
}
// 匯入時對帳：原本手動輸入持有、還沒有交易紀錄的幣，匯入後補差額讓數量維持不變
function impReconPlans(p, ids, trial){
  const before = txStatsOf(p), out = {};
  for(const id of ids){
    const h = Number(p.holding[id]);
    if(before[id] || !(h > 0)) continue;
    const plan = planRecon(trial, id, h, Number(p.cost[id]) || 0);
    if(plan) out[id] = plan;
  }
  return out;
}
// 幣種清單沒載入（例如被限流）時，投資組合裡已有的幣和常見幣也算有效
const impIdOk = id => !!id && (coinById.has(id) || allCoinIds().includes(id) || !!COMMON_SYMBOLS[id]);
const impCoinOk = o => !!(o.include && impIdOk(o.id));
function renderImportPanel(){
  const box = $('tx-import-panel'), s = impState;
  if(!s){ box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if(s.busy){ box.innerHTML = `<div class="muted">⏳ ${esc(s.busy)}</div>`; return; }
  const p = portfolios.find(x=>x.id === s.pfId);
  if(!p){ closeImport(); return; }
  const recs = impFiltered();
  const per = {};
  for(const r of recs){ const c = per[r.sym] || (per[r.sym] = {buy:0, sell:0, in:0, out:0, reward:0}); c[r.side]++; }
  const chosen = recs.filter(r=>impCoinOk(s.coins[r.sym]));
  // 預覽：持有數量與是否超賣跟匯率無關，先用目前匯率粗算
  const rate = fxState.rate || FX_DEFAULT;
  const trial = sortTxs([...p.txs, ...chosen.map(r=>({date: r.date, coin: s.coins[r.sym].id, type: r.side, qty: r.qty, price: r.priceUsd * rate, fee: r.feeUsd * rate}))]);
  const after = calcTxs(trial);
  const before = txStatsOf(p);
  const chosenIds = [...new Set(chosen.map(r=>s.coins[r.sym].id))];
  const reconAvail = chosenIds.some(id=>!before[id] && Number(p.holding[id]) > 0);
  const plans = s.reconcile ? impReconPlans(p, chosenIds, trial) : {};
  // 有對帳時，用補上期初後的結果判斷是否還有超賣
  for(const [id, plan] of Object.entries(plans)){
    if(plan.kind === 'in') after[id] = calcTxs([{date:'0000-00-00', coin:id, type:'in', qty:plan.qty, price:0, fee:0}, ...trial.filter(t=>t.coin === id)])[id];
    else after[id] = Object.assign({}, after[id], {qty: after[id].qty - plan.qty});
  }
  const cnt = sym => { const c = per[sym]; return c ? c.buy + c.sell + c.in + c.out + c.reward : 0; };
  const syms = Object.keys(s.coins).filter(sym=>s.recs.some(r=>r.sym === sym && (s.trackQuote || r.kind !== 'quote')))
                                   .sort((a, b)=>cnt(b) - cnt(a) || a.localeCompare(b));
  const rows = syms.map((sym, i)=>{
    const o = s.coins[sym], c = per[sym] || {buy:0, sell:0, in:0, out:0, reward:0}, n = cnt(sym);
    const idOk = impIdOk(o.id);
    const counts = [c.buy && `買 ${c.buy}`, c.sell && `賣 ${c.sell}`, c.in && `轉入 ${c.in}`, c.out && `轉出 ${c.out}`, c.reward && `收益 ${c.reward}`].filter(Boolean).join('／') || '0';
    const warns = [];
    if(o.include && !idOk) warns.push('<span class="warn">請選擇或填入正確的 CoinGecko ID</span>');
    if(impCoinOk(o) && n){
      const a = after[o.id], b = before[o.id];
      if(a && a.oversell && !(b && b.oversell)) warns.push('<span class="warn">⚠ 有賣出/轉出超過當時持有（紀錄不含充值或更早的買入），超出部分以零成本計算</span>');
      const plan = plans[o.id];
      if(plan) warns.push(`<span class="muted">對帳：${plan.kind === 'in' ? `在 ${plan.date} 補期初轉入 +${M(fmtQty(plan.qty))}（成本 ${plan.price ? fmtPrice(plan.price, 'zh-TW') + ' TWD' : s.valueIns ? '用當天市價' : '0'}）` : `今天補轉出 −${M(fmtQty(plan.qty))}`}，維持目前持有</span>`);
      else if(!b && Number(p.holding[o.id]) > 0 && !s.reconcile) warns.push(`<span class="warn">目前手動輸入的持有數量會改由交易計算</span>`);
      if(!o.auto) warns.push('<span class="muted">依市值排名自動選擇，請確認</span>');
    }
    if(!o.include && STABLE_SYMS.has(sym)) warns.push('<span class="muted">穩定幣預設不匯入</span>');
    const curQty = idOk && Number(p.holding[o.id]) > 0 ? M(fmtQty(p.holding[o.id])) : '0';
    const afterQty = impCoinOk(o) && after[o.id] ? M(fmtQty(+after[o.id].qty.toPrecision(10))) : '-';
    return `<tr class="${o.include && n ? '' : 'imp-off'}">
      <td><input type="checkbox" data-imp-inc="${esc(sym)}"${o.include ? ' checked' : ''}></td>
      <td><b>${esc(sym)}</b></td>
      <td><input type="text" data-imp-id="${esc(sym)}" value="${esc(o.id)}" list="imp-dl-${i}" placeholder="CoinGecko ID" spellcheck="false" autocomplete="off">
        <datalist id="imp-dl-${i}">${o.cands.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}${o.ranks[id] ? ' · #' + esc(o.ranks[id]) : ''}</option>`).join('')}</datalist>
        <div class="muted imp-name">${idOk ? esc(getCoinDisplayName(o.id)) + (o.ranks[o.id] ? ` · 市值排名 #${esc(o.ranks[o.id])}` : '') : ''}</div></td>
      <td>${counts}</td><td>${curQty}</td><td>${afterQty}</td><td>${warns.join('<br>')}</td></tr>`;
  }).join('');

  const all = s.recs.filter(r=>r.kind !== 'quote'), nTr = all.filter(r=>r.kind === 'transfer').length, nMax = all.filter(r=>r.kind === 'max').length,
        nRw = all.filter(r=>r.kind === 'reward').length, nTrade = all.length - nTr - nMax - nRw;
  const hasQuote = s.recs.some(r=>r.kind === 'quote');
  const hasIns = recs.some(r=>r.side === 'in') || Object.values(plans).some(pl=>pl.kind === 'in' && !pl.price);
  const skipped = [s.sk.fiat && `台幣 ${s.sk.fiat} 筆`, s.sk.swap && `合約 ${s.sk.swap} 筆`, s.sk.quote && `非美元計價 ${s.sk.quote} 筆`, s.sk.other && `無法辨識 ${s.sk.other} 筆`,
                   s.sk.internal && `理財申購/贖回等內部搬移 ${s.sk.internal} 筆`, s.sk.trade && `帳戶明細裡的買賣 ${s.sk.trade} 筆（請用成交紀錄匯入）`,
                   s.dupFile && `檔案間重複 ${s.dupFile} 筆`, s.dupOld && `之前已匯入 ${s.dupOld} 筆`].filter(Boolean).join('、');
  const others = Object.entries(s.otherTypes).map(([k, v])=>`${esc(k)} ${v} 筆`).join('、');
  const first = all[0].date, last = all[all.length - 1].date;
  const notes = [];
  if(nTrade){
    if(!s.trackQuote) notes.push('只會記錄買賣的那個幣；USDT、USDC 等計價幣的餘額不會跟著增減（可勾選「同時記錄計價幣」）。');
    notes.push('交易所的成交紀錄不含充值、提幣與在其他地方買的幣；出現「超過持有」提醒時，可以用對帳或補記「轉入」交易。');
  }
  if(nRw) notes.push(`理財利息、質押收益、空投等記成「空投/質押收益」，以零成本計入持有；賣出時整筆都算獲利。`);
  if(nMax) notes.push(`MAX 的紀錄只有出入金、沒有買賣；轉入${s.valueIns ? '以當天市價當成本' : '以零成本記錄'}，之後也可以編輯單價。`);
  if(nTrade && s.sk.feeOther) notes.push('Binance 用 BNB 付的手續費沒有算進成本。');
  notes.push('同一份檔案重複匯入時，已匯入過的紀錄會自動略過。');
  if(s.fx === 'hist' && (s.from || first) < FX_HIST_MIN) notes.push(`歷史匯率資料從 ${FX_HIST_MIN} 開始，更早的交易用該日匯率換算。`);
  if(s.sk.feeOther) notes.push(`有 ${s.sk.feeOther} 筆手續費以其他幣（如 OKB）支付，沒有算進成本。`);
  $('tx-import-panel').innerHTML = `<div class="sub-title">匯入交易所紀錄到「${esc(p.name)}」</div>
    <div class="muted" style="font-size:13px;">檔案：${s.files.map(esc).join('、')}</div>
    ${s.errors.length ? `<div class="warn" style="font-size:13px;">${s.errors.map(esc).join('<br>')}</div>` : ''}
    <div style="font-size:14px;margin-top:4px;">共 ${[nTrade && `${nTrade} 筆現貨成交`, nTr && `${nTr} 筆資金劃轉`, nMax && `${nMax} 筆 MAX 提領`, nRw && `${nRw} 筆收益`].filter(Boolean).join('、')}（${first} ～ ${last}）${skipped ? `；略過：${skipped}` : ''}${others ? `；未支援的類型：${others}` : ''}</div>
    <div class="imp-opts">
      <label>日期 <input type="date" data-imp-opt="from" value="${esc(s.from)}" min="${first}" max="${last}"> ～ <input type="date" data-imp-opt="to" value="${esc(s.to)}" min="${first}" max="${last}"></label>
      ${nTr ? `<label><input type="checkbox" data-imp-opt="transfer"${s.includeTransfer ? ' checked' : ''}> 包含資金劃轉（轉入以零成本計、轉出依均價移走成本）</label>` : ''}
      ${nRw ? `<label><input type="checkbox" data-imp-opt="reward"${s.includeReward ? ' checked' : ''}> 包含理財利息、質押收益與空投（零成本）</label>` : ''}
      ${nMax ? `<label>MAX 提領記成 <select data-imp-opt="maxdir">
        <option value="in"${s.maxDir === 'in' ? ' selected' : ''}>轉入（從 MAX 提到這個投資組合）</option>
        <option value="out"${s.maxDir === 'out' ? ' selected' : ''}>轉出（從這個投資組合送走）</option></select></label>` : ''}
      ${reconAvail ? `<label title="原本手動輸入持有數量、還沒有交易紀錄的幣"><input type="checkbox" data-imp-opt="reconcile"${s.reconcile ? ' checked' : ''}> 以目前持有數量對帳（少的補成最早一筆轉入，成本用表格的買入均價；多的記成今天轉出）</label>` : ''}
      ${hasQuote ? `<label><input type="checkbox" data-imp-opt="quote"${s.trackQuote ? ' checked' : ''}> 同時記錄計價幣（USDT、USDC…）的增減：買幣時減少、賣幣時增加</label>` : ''}
      ${hasIns ? `<label><input type="checkbox" data-imp-opt="valueins"${s.valueIns ? ' checked' : ''}> 成本為 0 的轉入（含對帳補的期初）用當天市價當成本（自動下載歷史價格）</label>` : ''}
      <label><input type="checkbox" data-imp-opt="merge"${s.merge ? ' checked' : ''}> 同一天、同幣種、同方向的成交合併成一筆</label>
      <label>台幣換算 <select data-imp-opt="fx">
        <option value="hist"${s.fx === 'hist' ? ' selected' : ''}>成交當天的歷史匯率（自動下載）</option>
        <option value="now"${s.fx === 'now' ? ' selected' : ''}>一律用目前匯率 ${fmtMoney(rate, 3)}</option></select></label>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>匯入</th><th>代號</th><th>對應幣種（CoinGecko ID）</th><th>筆數</th><th>目前持有</th><th>匯入後持有</th><th>提醒</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <ul class="muted" style="font-size:13px;margin:6px 0;padding-left:20px;">${notes.map(x=>`<li>${x}</li>`).join('')}</ul>
    <button class="btn" data-imp-act="ok"${chosen.length ? '' : ' disabled'}>確認匯入（${chosen.length} 筆）</button>
    <button class="btn soft" data-imp-act="cancel">取消</button>`;
}
function onImportPanelChange(e){
  const s = impState, t = e.target;
  if(!s || s.busy) return;
  if(t.dataset.impInc) s.coins[t.dataset.impInc].include = t.checked;
  else if(t.dataset.impId){
    const o = s.coins[t.dataset.impId];
    o.id = t.value.trim().toLowerCase();
    o.auto = true; // 使用者自己選的
    if(impIdOk(o.id)) o.include = true;
  }
  else if(t.dataset.impOpt){
    const k = t.dataset.impOpt;
    if(k === 'from' || k === 'to') s[k] = t.value;
    else if(k === 'transfer') s.includeTransfer = t.checked;
    else if(k === 'reward') s.includeReward = t.checked;
    else if(k === 'merge') s.merge = t.checked;
    else if(k === 'fx') s.fx = t.value;
    else if(k === 'maxdir') s.maxDir = t.value === 'out' ? 'out' : 'in';
    else if(k === 'reconcile') s.reconcile = t.checked;
    else if(k === 'valueins') s.valueIns = t.checked;
    else if(k === 'quote'){
      s.trackQuote = t.checked;
      // 打開時，把計價幣也勾選進來
      if(t.checked) for(const r of s.recs) if(r.kind === 'quote' && impIdOk(s.coins[r.sym].id)) s.coins[r.sym].include = true;
    }
  }
  else return;
  renderImportPanel();
}
async function confirmImport(){
  const s = impState;
  if(!s || s.busy) return;
  const p = portfolios.find(x=>x.id === s.pfId);
  if(!p || curPf() !== p){ closeImport(); return; }
  const filtered = impFiltered();
  const bad = Object.entries(s.coins).filter(([sym, o])=>o.include && !impCoinOk(o) && filtered.some(r=>r.sym === sym)).map(x=>x[0]);
  if(bad.length){ alert(`請先替這些代號選擇正確的幣種，或取消勾選：${bad.join('、')}`); return; }
  const recs = filtered.filter(r=>impCoinOk(s.coins[r.sym]));
  if(!recs.length) return;
  s.busy = '換算台幣匯率中…';
  renderImportPanel();
  let rates = {}, missing = 0, nowRate;
  try{
    nowRate = await getUsdToTwdRate();
    if(s.fx === 'hist'){
      const res = await getHistFxRates(recs.map(r=>r.date), (d, n)=>{ s.busy = `下載歷史匯率中…（${d}/${n}）`; renderImportPanel(); });
      rates = res.rates; missing = res.missing;
    }
  }finally{ s.busy = null; }
  if(impState !== s || curPf() !== p){ if(impState === s) closeImport(); return; }

  const batch = 'imp-' + Date.now().toString(36);
  const groups = new Map(), list = [];
  for(const r of recs){
    const id = s.coins[r.sym].id, rate = rates[r.date] || nowRate;
    const key = s.merge ? `${r.date}|${id}|${r.side}` : r.src;
    let g = groups.get(key);
    if(!g){ g = {date: r.date, coin: id, type: r.side, qty: 0, val: 0, fee: 0, srcs: [], from: r.ex || 'OKX'}; groups.set(key, g); list.push(g); }
    g.qty += r.qty; g.val += r.qty * r.priceUsd * rate; g.fee += r.feeUsd * rate; g.srcs.push(r.src);
  }
  const mkTx = g => normalizeTx({date: g.date, coin: g.coin, type: g.type, qty: +g.qty.toPrecision(12),
    price: g.val / g.qty, fee: g.fee, note: g.srcs.length > 1 ? `${g.from} 匯入（${g.srcs.length} 筆合併）` : `${g.from} 匯入`,
    src: g.srcs.join('|'), batch});
  let newTxs = list.map(mkTx).filter(Boolean);
  const ids = [...new Set(newTxs.map(t=>t.coin))];
  // 原本手動輸入持有、沒有交易紀錄的幣：記下來，復原時可以還原
  const restore = {};
  for(const id of ids) if(!isTxCoin(p, id) && Number(p.holding[id]) > 0) restore[id] = {h: Number(p.holding[id]), c: Number(p.cost[id]) || 0};
  const plans = s.reconcile ? impReconPlans(p, ids, sortTxs([...p.txs, ...newTxs])) : {};
  const planList = Object.entries(plans);
  // 成本為 0 的轉入（含對帳補的期初）：用當天市價當成本
  let valNote = '';
  const needVal = [...list.filter(g=>g.type === 'in' && !(g.val > 0)).map(g=>({coin: g.coin, date: g.date})),
                   ...planList.filter(([, pl])=>pl.kind === 'in' && !(pl.price > 0)).map(([id, pl])=>({coin: id, date: pl.date}))];
  if(s.valueIns && needVal.length){
    s.busy = '下載歷史價格中…';
    renderImportPanel();
    let px = {};
    try{ px = await histTwdPrices(needVal, (k, n)=>{ s.busy = `下載歷史價格中…（${k}/${n}）`; renderImportPanel(); }); }
    catch(e){ console.warn('歷史價格下載失敗', e); }
    finally{ s.busy = null; }
    if(impState !== s || curPf() !== p){ if(impState === s) closeImport(); return; }
    let got = 0;
    for(const g of list) if(g.type === 'in' && !(g.val > 0)){ const v = px[g.coin + '|' + g.date]; if(v){ g.val = g.qty * v; got++; } }
    for(const [id, pl] of planList) if(pl.kind === 'in' && !(pl.price > 0)){ const v = px[id + '|' + pl.date]; if(v){ pl.price = v; got++; } }
    newTxs = list.map(mkTx).filter(Boolean);
    valNote = `\n成本為 0 的轉入：${got}/${needVal.length} 筆用當天市價當成本${got < needVal.length ? '，其餘找不到價格維持 0' : ''}。`;
  }
  const reconNote = planList.length ? `\n另外會依目前持有數量補 ${planList.length} 筆對帳交易（${planList.map(([id, pl])=>`${coinSymbol(id)} ${pl.kind === 'in' ? '+' : '−'}${fmtQty(pl.qty)}`).join('、')}）。` : '';
  const fxNote = s.fx === 'hist'
    ? (missing ? `\n其中 ${missing} 天抓不到歷史匯率，改用目前匯率 ${fmtMoney(nowRate, 3)}。` : '\n台幣金額依成交當天的匯率換算。')
    : `\n台幣金額一律用目前匯率 ${fmtMoney(nowRate, 3)} 換算。`;
  if(!confirm(`要把 ${recs.length} 筆紀錄（整理成 ${newTxs.length} 筆交易）匯入「${p.name}」嗎？${fxNote}${reconNote}${valNote}\n\n匯入後可以按「復原上次匯入」整批撤銷。`)){
    renderImportPanel(); return;
  }
  const snap = JSON.stringify(p);
  const added = [...new Set(newTxs.map(t=>t.coin))].filter(id=>!p.cryptos.includes(id));
  p.txs.push(...newTxs);
  sortTxs(p.txs);
  for(const [id, plan] of planList) insertReconTx(p, id, plan, {batch});
  applyTxs(p);
  try{ savePortfolios(); }
  catch(e){
    Object.assign(p, JSON.parse(snap));
    applyTxs(p);
    alert('瀏覽器儲存空間不足，這次沒有匯入。可以縮短日期範圍、勾選「合併成一筆」或少選幾個幣種再試一次。');
    renderImportPanel();
    return;
  }
  const listed = new Set(allCoins.map(c=>c.id));
  let extraChanged = false;
  for(const id of added){
    const c = coinById.get(id);
    if(c && !listed.has(id)){ extraCoins[id] = {id: c.id, symbol: c.symbol, name: c.name}; extraChanged = true; }
  }
  if(extraChanged) try{ saveJSON('extra_coin_info', extraCoins); }catch(e){}
  try{ saveJSON('last_import', {pfId: p.id, batch, count: newTxs.length + planList.length, added, restore}); }catch(e){}
  impState = null;
  renderImportPanel();
  txShowAll = false;
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  fetchPrices();
  alert(`已匯入 ${newTxs.length} 筆交易${planList.length ? `，並補上 ${planList.length} 筆對帳交易` : ''}。`);
}
// 把成本為 0 的「轉入」改用當天市價當成本（例如 MAX 提領、資金劃轉、對帳補的期初）
async function valueZeroCostIns(){
  const p = curPf();
  if(!p) return;
  const list = p.txs.filter(t=>t.type === 'in' && !(t.price > 0));
  if(!list.length) return;
  const btn = $('tx-value-ins');
  btn.disabled = true;
  let px;
  try{ px = await histTwdPrices(list.map(t=>({coin: t.coin, date: t.date})), (k, n)=>{ btn.textContent = `查詢歷史價格中…（${k}/${n}）`; }); }
  catch(e){ alert('查詢歷史價格失敗，請稍後再試。'); return; }
  finally{ btn.disabled = false; renderTxSection(); }
  if(curPf() !== p) return;
  const ok = list.filter(t=>px[t.coin + '|' + t.date]);
  if(!ok.length){ alert('這些轉入的日期都找不到歷史價格。'); return; }
  const lines = ok.slice(0, 12).map(t=>`${t.date} ${coinSymbol(t.coin)} ${fmtQty(t.qty)} → 每單位 ${fmtPrice(px[t.coin + '|' + t.date], 'zh-TW')} TWD`);
  if(!confirm(`找到 ${ok.length} 筆零成本轉入的當天市價，要用來當成本嗎？\n\n${lines.join('\n')}${ok.length > 12 ? `\n…還有 ${ok.length - 12} 筆` : ''}` +
              `${ok.length < list.length ? `\n\n另有 ${list.length - ok.length} 筆找不到價格，維持 0。` : ''}\n\n如果某些轉入本來就是零成本（例如別人送的），請按取消，之後逐筆編輯。`)) return;
  for(const t of ok) t.price = px[t.coin + '|' + t.date];
  applyTxs(p);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
}
function undoLastImport(){
  const li = loadJSON('last_import', null), p = curPf();
  if(!li || !p || p.id !== li.pfId) return;
  const rm = p.txs.filter(t=>t.batch === li.batch);
  if(!rm.length){ removeJSON('last_import'); renderTxSection(); return; }
  if(!confirm(`確定撤銷上次匯入的 ${rm.length} 筆交易？`)) return;
  p.txs = p.txs.filter(t=>t.batch !== li.batch);
  for(const c of new Set(rm.map(t=>t.coin))){
    if(p.txs.some(t=>t.coin === c)) continue;
    delete p.holding[c]; delete p.cost[c];
    const r = (li.restore || {})[c];
    if(r){ p.holding[c] = r.h; if(r.c > 0) p.cost[c] = r.c; } // 還原匯入前手動輸入的持倉
    // 匯入時才加進來的幣種一併移除
    else if((li.added || []).includes(c)){ p.cryptos = p.cryptos.filter(x=>x !== c); delete p.target[c]; }
  }
  applyTxs(p);
  savePortfolios();
  removeJSON('last_import');
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}

/* ================= 匯出 CSV ================= */
function downloadCSV(filename, rows){
  // 加 BOM，Excel 才會用 UTF-8 讀中文
  const text = '\ufeff' + rows.map(r=>r.map(csvCell).join(',')).join('\r\n');
  downloadBlob(filename, new Blob([text], {type:'text/csv;charset=utf-8'}));
}
function exportCSV(kind){
  const d = localDateStr();
  if(kind === 'holdings'){
    const rows = [['投資組合','幣種','代號','CoinGecko ID','持有數量','價格 (USD)','價格 (TWD)','持有價值 (TWD)','占比 (%)','買入均價 (TWD)','成本 (TWD)','未實現損益 (TWD)','已實現損益 (TWD)','價格時間']];
    for(const p of portfolios){
      for(const r of computeView(lastPrices, p).rows){
        const ts = lastPrices[r.id] && lastPrices[r.id].ts;
        rows.push([p.name, coinName(r.id), coinSymbol(r.id), r.id, r8(r.qty), r8(r.usd), r8(r.twd), r2(r.vTWD), r2(r.pct),
          r.avgCost ? r8(r.avgCost) : null, r.costTotal ? r2(r.costTotal) : null, r2(r.pnl), r2(r.realized), ts ? fmtTime(ts) : '']);
      }
    }
    downloadCSV(`crypto_holdings_${d}.csv`, rows);
  }else if(kind === 'txs'){
    const rows = [['投資組合','日期','類型','幣種','代號','CoinGecko ID','數量','單價 (TWD)','手續費 (TWD)','總額 (TWD)','標籤','備註']];
    for(const p of portfolios) for(const t of p.txs){
      rows.push([p.name, t.date, txTypeOf(t).label, coinName(t.coin), coinSymbol(t.coin), t.coin, r8(t.qty),
        txTypeOf(t).price ? r8(t.price) : null, r2(t.fee), r2(txTotal(t)), t.tag || '', t.note || '']);
    }
    if(rows.length === 1){ alert('目前沒有任何交易紀錄。'); return; }
    downloadCSV(`crypto_transactions_${d}.csv`, rows);
  }else if(kind === 'yearly'){
    const rows = [['投資組合','年度','幣種','代號','CoinGecko ID','賣出次數','賣出數量','賣出收入 (TWD)','賣出成本 (TWD)','交易手續費 (TWD)','扣幣損失 (TWD)','已實現損益 (TWD)']];
    for(const p of portfolios){
      const by = yearlyRealized([p]);
      for(const y of Object.keys(by).sort()) for(const [id, a] of Object.entries(by[y])){
        rows.push([p.name, y, coinName(id), coinSymbol(id), id, a.sells, r8(a.qty), r2(a.proceeds), r2(a.cost), r2(a.fee), r2(a.feeLoss), r2(a.realized)]);
      }
    }
    if(rows.length === 1){ alert('目前沒有任何賣出或扣幣手續費的紀錄。'); return; }
    downloadCSV(`crypto_realized_by_year_${d}.csv`, rows);
  }else if(kind === 'tax'){
    if(!exportTaxCSV(null)) alert('目前沒有任何賣出或扣幣手續費的紀錄。');
  }else if(kind === 'history'){
    const h = getHistory();
    if(!h.length){ alert('目前沒有歷史紀錄。'); return; }
    downloadCSV(`crypto_history_${d}.csv`, [['日期','總值 (USD)','總值 (TWD)','投入成本 (TWD)'],
      ...h.map(x=>[x.date, r2(x.value), r2(x.twd), r2(x.cost)])]);
  }
}

/* ================= 匯出/匯入 ================= */
function downloadBlob(filename, blob){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=>URL.revokeObjectURL(url), 1000);
}
// API 金鑰、推播 token 不放進備份（也就不會上傳到雲端）
function buildBackup(){
  return { version: 3, portfolios, active_portfolio: activePf, asset_history: getHistory(), price_alerts: priceAlerts,
           dca_plans: dcaPlans, wallets, settings: {cost_method: costMethod} };
}
function downloadBackup(filename){
  downloadBlob(filename, new Blob([JSON.stringify(buildBackup(), null, 2)], {type:'application/json'}));
}
// 套用備份（匯入 JSON、雲端同步共用）；mergeHistory：歷史紀錄合併而不是取代
function applyBackupData(data, {mergeHistory = false} = {}){
  let pfs = null;
  // 成本法要在重算交易（normalizePortfolio）之前套用
  if(data && data.settings && COST_METHODS[data.settings.cost_method]){ setCostMethod(data.settings.cost_method); localStorage.setItem('cost_method', costMethod); $('cost-method').value = costMethod; }
  if(data && Array.isArray(data.portfolios) && data.portfolios.length) pfs = data.portfolios.map(normalizePortfolio);
  else if(data && data.cryptos && data.holding) pfs = [normalizePortfolio({id:'p1', name:'我的資產', cryptos:data.cryptos, holding:data.holding})]; // 舊版備份
  if(!pfs) return false;
  portfolios = pfs;
  saveJSON('portfolios', portfolios);
  activePf = data.active_portfolio || portfolios[0].id;
  fixActivePf();
  localStorage.setItem('active_portfolio', activePf);
  if(data.asset_history){
    let h = sanitizeHistory(data.asset_history);
    if(mergeHistory){
      const m = new Map(getHistory().map(x=>[x.date, x]));
      for(const x of h) if(!m.has(x.date) || !x.est || m.get(x.date).est) m.set(x.date, x); // 實際記錄優先於回推
      h = [...m.values()].sort((a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    }
    saveJSON('asset_history', pruneHistoryByDays(h, HISTORY_DAYS));
  }
  if(Array.isArray(data.price_alerts)){ priceAlerts = data.price_alerts; saveJSON('price_alerts', priceAlerts); }
  if(Array.isArray(data.dca_plans)){ dcaPlans = data.dca_plans.map(normalizeDcaPlan).filter(Boolean); saveJSON('dca_plans', dcaPlans); }
  if(Array.isArray(data.wallets)){ wallets = data.wallets.map(normalizeWallet).filter(Boolean); saveJSON('wallets', wallets); renderAccounts(); }
  renderPortfolioSelect();
  renderAll(lastPrices);
  renderHistoryChartAndStats();
  renderAlertForm(); renderAlerts();
  renderTxSection();
  fetchPrices();
  return true;
}
function exportData(){ downloadBackup('crypto_assets_backup_' + localDateStr() + '.json'); }

let autoBackupEnabled = localStorage.getItem('auto_backup_enabled') !== '0';
function setAutoBackup(on){
  autoBackupEnabled = on;
  localStorage.setItem('auto_backup_enabled', on ? '1' : '0');
  $('backup-tip').hidden = !on;
  if(on) autoBackupIfNeeded();
}
// 每日自動備份：每天（本地日期）第一次開啟頁面、或頁面跨日仍開著時，自動下載一次
function autoBackupIfNeeded(){
  if(!autoBackupEnabled) return;
  const today = localDateStr();
  if(localStorage.getItem('last_auto_backup_date') === today) return;
  if(!allCoinIds().length) return;
  downloadBackup('crypto_assets_' + today + '.json');
  localStorage.setItem('last_auto_backup_date', today);
}
function importData(e){
  const file = e.target.files[0];
  if(!file) return;
  const reader = new FileReader();
  reader.onload = function(evt){
    let data;
    try{ data = JSON.parse(evt.target.result); }catch(err){ alert("匯入格式錯誤"); return; }
    const ok = data && ((Array.isArray(data.portfolios) && data.portfolios.length) || (data.cryptos && data.holding));
    if(!ok){ alert("匯入格式錯誤"); return; }
    if(!confirm('匯入會覆蓋目前所有的投資組合資料，確定要匯入嗎？')) return;
    applyBackupData(data);
    markLocalChange();
  };
  reader.readAsText(file);
  e.target.value = '';
}

/* ================= 雲端同步（GitHub Gist） ================= */
// 資料（同匯出的備份 JSON，加上 updatedAt）存在使用者自己的私人 Gist；有設密碼時用 AES-GCM 加密。
// 衝突判斷：本機修改時間 local_updated_at 與雲端 updatedAt，對照上次同步時記下的 sync_state。
const SYNC_FILE = 'crypto-pie-data.json';
const localUpdatedAt = () => Number(localStorage.getItem('local_updated_at')) || 0;
function b64(u8){ let x = ''; for(let i = 0; i < u8.length; i += 0x8000) x += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(x); }
const unb64 = x => Uint8Array.from(atob(x), c=>c.charCodeAt(0));
async function syncKey(pass, salt){
  if(!(globalThis.crypto && crypto.subtle)) throw new Error('這個瀏覽器環境不支援加密（需要 https）');
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2', salt, iterations:200000, hash:'SHA-256'}, base, {name:'AES-GCM', length:256}, false, ['encrypt', 'decrypt']);
}
async function encodePayload(obj){
  const json = JSON.stringify(obj);
  if(!syncCfg.pass) return json;
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM', iv}, await syncKey(syncCfg.pass, salt), new TextEncoder().encode(json)));
  return JSON.stringify({enc:'AES-GCM-PBKDF2', updatedAt: obj.updatedAt, salt: b64(salt), iv: b64(iv), data: b64(ct)});
}
async function decodePayload(text){
  const o = JSON.parse(text);
  if(!o || !o.enc) return o;
  if(!syncCfg.pass) throw new Error('雲端資料有加密，請填入加密密碼');
  let pt;
  try{ pt = await crypto.subtle.decrypt({name:'AES-GCM', iv: unb64(o.iv)}, await syncKey(syncCfg.pass, unb64(o.salt)), unb64(o.data)); }
  catch(e){ throw new Error('解密失敗，加密密碼可能不對'); }
  return JSON.parse(new TextDecoder().decode(pt));
}
async function gh(method, path, body){
  const headers = {'Authorization': 'Bearer ' + syncCfg.token, 'Accept': 'application/vnd.github+json'};
  if(body) headers['Content-Type'] = 'application/json';
  const r = await fetch('https://api.github.com' + path, {method, headers, body: body ? JSON.stringify(body) : undefined});
  if(r.status === 401) throw new Error('token 無效或已過期');
  if(r.status === 404) throw new Error('找不到這個 Gist（ID 錯誤，或 token 沒有 gist 權限）');
  if(!r.ok) throw new Error(`GitHub 回應 HTTP ${r.status}`);
  return r.json();
}
async function fetchRemote(){
  const g = await gh('GET', `/gists/${encodeURIComponent(syncCfg.gist)}`);
  const f = g.files && g.files[SYNC_FILE];
  if(!f) return null;
  let text = f.content;
  if(f.truncated){ // 超過 1 MB 時 API 只給部分內容
    const r = await fetch(f.raw_url);
    if(!r.ok) throw new Error('下載完整內容失敗');
    text = await r.text();
  }
  return decodePayload(text);
}
function setSyncStatus(msg, warn){
  const el = $('sync-status');
  el.textContent = msg;
  el.className = warn ? 'warn' : 'muted';
  $('sync-toggle').title = msg;
}
function renderSyncBtn(){ $('sync-toggle').textContent = syncCfg.auto && syncCfg.token ? '☁ 自動同步中' : '☁ 雲端同步'; }
function toggleSyncPanel(){
  const el = $('sync-panel');
  el.hidden = !el.hidden;
  if(el.hidden) return;
  $('sync-token').value = syncCfg.token || '';
  $('sync-gist').value = syncCfg.gist || '';
  $('sync-pass').value = syncCfg.pass || '';
  $('sync-auto').checked = !!syncCfg.auto;
}
function saveSyncCfg(){
  const n = {token: $('sync-token').value.trim(), gist: $('sync-gist').value.trim().replace(/[#?].*$/, '').replace(/.*\//, ''),
             pass: $('sync-pass').value, auto: $('sync-auto').checked};
  if(n.gist !== syncCfg.gist || n.pass !== syncCfg.pass) syncState = {}; // 換了 Gist 或密碼：重新判斷新舊
  syncCfg = n;
  saveJSON('sync_cfg', syncCfg);
  saveJSON('sync_state', syncState);
  $('sync-gist').value = n.gist;
  renderSyncBtn();
  setSyncStatus(n.token ? '設定已儲存。' : '設定已儲存（沒有 token，不會同步）。');
  if(n.auto && n.token) n.gist ? syncPull(false) : syncPush(false);
}
async function syncPush(manual){
  if(syncBusy) return;
  if(!syncCfg.token){ if(manual) alert('請先填入 GitHub token 並按「儲存設定」。'); return; }
  syncBusy = true;
  setSyncStatus('上傳中…');
  try{
    if(syncCfg.gist){
      // 先看雲端有沒有別台裝置的新資料，避免蓋掉
      const remote = await fetchRemote().catch(e=>{ if(/解密|加密/.test(e.message)) throw e; return null; });
      const rAt = remote ? Number(remote.updatedAt) || 0 : 0;
      if(rAt > (syncState.remoteAt || 0)){
        if(!manual){ syncBusy = false; await syncPull(false); return; }
        if(!confirm(`雲端有其他裝置在 ${fmtTime(rAt)} 修改的資料，確定要用本機資料覆蓋嗎？`)){ setSyncStatus('已取消上傳。'); return; }
      }
    }
    const updatedAt = localUpdatedAt() || Date.now();
    const files = {[SYNC_FILE]: {content: await encodePayload(Object.assign(buildBackup(), {updatedAt}))}};
    if(syncCfg.gist) await gh('PATCH', `/gists/${encodeURIComponent(syncCfg.gist)}`, {files});
    else{
      const g = await gh('POST', '/gists', {description: 'crypto-pie data', public: false, files});
      syncCfg.gist = g.id;
      saveJSON('sync_cfg', syncCfg);
      $('sync-gist').value = g.id;
    }
    syncState = {lastSyncAt: updatedAt, remoteAt: updatedAt};
    saveJSON('sync_state', syncState);
    setSyncStatus(`已上傳（${fmtTime(Date.now())}）。Gist ID：${syncCfg.gist}`);
  }catch(e){ setSyncStatus('上傳失敗：' + e.message, true); }
  finally{ syncBusy = false; }
}
async function syncPull(manual){
  if(syncBusy) return;
  if(!syncCfg.token || !syncCfg.gist){ if(manual) alert('請先填入 token 和 Gist ID 並按「儲存設定」（或先在另一台裝置上傳一次）。'); return; }
  syncBusy = true;
  lastPullAt = Date.now();
  setSyncStatus('檢查雲端資料中…');
  let pushAfter = false;
  try{
    const remote = await fetchRemote();
    if(!remote){ setSyncStatus('雲端還沒有資料，可以先上傳。'); return; }
    const rAt = Number(remote.updatedAt) || 0;
    const localDirty = localUpdatedAt() > (syncState.lastSyncAt || 0);
    const remoteNew = rAt > (syncState.remoteAt || 0);
    if(!manual && !remoteNew){
      setSyncStatus(`已是最新（${fmtTime(Date.now())} 檢查）`);
      pushAfter = localDirty && syncCfg.auto;
      return;
    }
    if(manual || localDirty){
      const msg = localDirty
        ? `雲端資料（${fmtTime(rAt)} 修改）和這台裝置都有還沒同步的修改。\n\n按「確定」：用雲端資料覆蓋這台裝置。\n按「取消」：保留這台裝置的資料（之後上傳會覆蓋雲端）。`
        : `要用雲端資料（${fmtTime(rAt)} 修改）覆蓋這台裝置的資料嗎？`;
      if(!confirm(msg)){
        if(localDirty){ syncState.remoteAt = rAt; saveJSON('sync_state', syncState); pushAfter = syncCfg.auto; }
        setSyncStatus('已保留這台裝置的資料。');
        return;
      }
    }
    if(!applyBackupData(remote, {mergeHistory: true})) throw new Error('雲端資料格式不對');
    localStorage.setItem('local_updated_at', String(rAt));
    syncState = {lastSyncAt: rAt, remoteAt: rAt};
    saveJSON('sync_state', syncState);
    setSyncStatus(`已從雲端更新（資料修改於 ${fmtTime(rAt)}）`);
  }catch(e){ setSyncStatus('下載失敗：' + e.message, true); }
  finally{
    syncBusy = false;
    if(pushAfter) syncPush(false);
  }
}
// 自動同步：開頁、回到分頁、每 10 分鐘檢查雲端；切到背景時把還沒上傳的修改送出
function autoSyncTick(gap = 10*60*1000){
  if(syncCfg.auto && syncCfg.token && syncCfg.gist && Date.now() - lastPullAt > gap) syncPull(false);
}

/* ================= 自動刷新（每分鐘） ================= */
// 一個每秒跑一次的計時器負責倒數；分頁在背景時暫停（省 API 額度，避免被限流），
// 但有啟用中的價格提醒時，背景改成每 5 分鐘檢查一次，提醒才不會漏掉。
let autoupdateCountdown = 60;
let autoupdateEnable = true;
const autoupdateInterval = 60;      // 秒
const BG_INTERVAL = 5*60*1000;      // 背景且有提醒時的刷新間隔
let tickTimer = null;

function autoTick(){
  autoBackupIfNeeded();
  autoAccountsTick();
  pushDailySummary();
  autoSyncTick();
  ensureBtcHistory();
  fetchPrices();
  resetCountdown();
}
function startTicker(){
  clearInterval(tickTimer);
  tickTimer = setInterval(()=>{
    if(!autoupdateEnable) return;
    if(document.hidden){
      if(priceAlerts.some(a=>a.active || a.kind === 'chg') && Date.now() - lastFetchAt >= BG_INTERVAL) autoTick();
      return;
    }
    autoupdateCountdown -= 1;
    if(autoupdateCountdown <= 0) autoTick(); else updateCountdownUI();
  }, 1000);
}
function onVisibilityChange(){
  if(document.hidden && syncTimer){ clearTimeout(syncTimer); syncTimer = null; syncPush(false); }
  if(!document.hidden) autoSyncTick(2*60*1000);
  if(document.hidden || !autoupdateEnable) return;
  // 回到前景：價格已經過期就馬上更新，否則接著倒數剩下的秒數
  const elapsed = (Date.now() - lastFetchAt) / 1000;
  if(elapsed >= autoupdateInterval) autoTick();
  else { autoupdateCountdown = Math.max(1, Math.ceil(autoupdateInterval - elapsed)); updateCountdownUI(); autoBackupIfNeeded(); }
}
function resetCountdown(){
  autoupdateCountdown = autoupdateInterval;
  updateCountdownUI();
}
function updateCountdownUI(){
  const el = $('autoupdate-timer'); // 關閉自動刷新時這個元素不存在
  if(el) el.innerText = autoupdateCountdown;
}
function renderAutoUpdateUI(){
  const toggleBtn = $('autoupdate-toggle');
  const statusSpan = $('autoupdate-status');
  toggleBtn.innerText = autoupdateEnable ? '關閉自動刷新' : '開啟自動刷新';
  toggleBtn.classList.toggle('active', autoupdateEnable);
  statusSpan.innerHTML = autoupdateEnable
    ? `<span title="分頁在背景時暫停自動刷新；有啟用中的價格提醒時，背景改成每 5 分鐘檢查一次">自動每 1 分鐘刷新幣價（背景時暫停），倒數 <span id="autoupdate-timer">${autoupdateCountdown}</span> 秒</span>`
    : `<span class="warn">已關閉自動刷新</span>`;
}
function toggleAutoUpdate(){
  autoupdateEnable = !autoupdateEnable;
  if(autoupdateEnable) resetCountdown();
  renderAutoUpdateUI();
}
function manualRefresh(){ fetchPrices(); resetCountdown(); }

/* ================= 隱私模式 ================= */
// 切換型按鈕：外觀與 aria-pressed 一起更新
function setPressed(b, on){ b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
function applyPrivacyUI(){
  $('privacy-toggle').textContent = privacyOn ? '👁 顯示金額' : '🙈 隱藏金額';
  setPressed($('privacy-toggle'), privacyOn);
}
function togglePrivacy(){
  privacyOn = !privacyOn;
  localStorage.setItem('privacy_mode', privacyOn ? '1' : '0');
  applyPrivacyUI();
  renderAll(lastPrices);
  renderHistoryChartAndStats();
  renderAlerts();
  renderTxSection();
  renderAccounts();
  if(btState) renderBacktestChart();
}

/* ================= 深色模式 ================= */
function cssVar(name){ return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function applyChartTheme(){
  Chart.defaults.color = cssVar('--muted');
  Chart.defaults.borderColor = cssVar('--grid');
  $('theme-toggle').textContent = theme === 'dark' ? '☀️ 淺色' : '🌙 深色';
  $('theme-toggle').setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
}
function toggleTheme(){
  theme = theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('theme', theme);
  chartEpoch++;
  applyChartTheme();
  renderAll(lastPrices);          // K 線會用新主題重建
  renderHistoryChartAndStats();
  if(coinChartState) renderCoinChart();
  renderTxMonthly();
  if(btState) renderBacktestChart();
}

/* ================= K 線（依目前檢視的幣種全部顯示） ================= */
// 每個幣種一個區塊，預設只顯示標題與按鈕；點「顯示 K 線」才查交易對並載入 TradingView。
// 每次刷新都會呼叫，但只增刪有變動的幣種，已開啟的 K 線不會被重新載入。
// 目前展開的幣種；存在 localStorage，重新整理後自動展開（只保留仍在任一投資組合中的幣種）
let klineOpened = new Set(loadJSON('kline_opened', []).filter(c=>allCoinIds().includes(c)));
function saveKlineOpened(){ saveJSON('kline_opened', [...klineOpened]); }
let klineKey = null; // 目前區塊對應的 API 來源 + 主題；有變就全部重建

function renderAllKlines(){
  const block = $("all-kline-blocks");
  const coins = viewCoins();
  const all = allCoinIds();
  // 移除區塊前先放行正在等待的 iframe，避免佇列卡到逾時
  const releaseBlock = el=>{ if(el._klineDone) el._klineDone(); el.remove(); };
  const key = selectedApi + '|' + theme;
  if(klineKey !== key){ block.querySelectorAll('.kline-block').forEach(releaseBlock); klineKey = key; }
  block.querySelectorAll('.kline-block').forEach(el=>{ if(!coins.includes(el.dataset.coin)) releaseBlock(el); });
  for(const c of [...klineOpened]) if(!all.includes(c)) klineOpened.delete(c);
  saveKlineOpened();
  const existing = new Map([...block.querySelectorAll('.kline-block')].map(el=>[el.dataset.coin, el]));
  for(const cid of coins){
    const old = existing.get(cid);
    if(old){
      // 幣種清單晚到時，順便更新收起中區塊的標題
      if(!klineOpened.has(cid)) old.querySelector('.kline-title').textContent = `${getCoinDisplayName(cid)} K線`;
      continue;
    }
    const div = document.createElement('div');
    div.className = 'kline-block';
    div.dataset.coin = cid;
    div.innerHTML = `<div class="kline-head"><div class="kline-title"></div><button class="kline-toggle"></button></div><div class="kline-body"></div>`;
    div.querySelector('.kline-toggle').onclick = ()=>toggleKline(div);
    block.appendChild(div);
    if(klineOpened.has(cid)) loadKline(div); else showKlineClosed(div);
  }
}
function showKlineClosed(div){
  div.querySelector('.kline-title').textContent = `${getCoinDisplayName(div.dataset.coin)} K線`;
  if(div._klineDone) div._klineDone(); // 收起時不必再等這個 iframe，讓下一個開始載入
  div.querySelector('.kline-body').innerHTML = '';
  delete div.dataset.failed;
  const btn = div.querySelector('.kline-toggle');
  btn.disabled = false; btn.textContent = '顯示 K 線';
}
function toggleKline(div){
  const cid = div.dataset.coin;
  if(div.dataset.failed){ loadKline(div); return; } // 「重試」：維持展開，重新載入
  if(klineOpened.has(cid)){ klineOpened.delete(cid); showKlineClosed(div); }
  else { klineOpened.add(cid); loadKline(div); }
  saveKlineOpened();
}
// 依序載入：同一時間只處理一個 K 線（查交易對 + 等 iframe 載完），其餘排隊
let klineQueue = Promise.resolve();
function loadKline(div){
  const btn = div.querySelector('.kline-toggle');
  delete div.dataset.failed;
  btn.disabled = true; btn.textContent = '等待載入…';
  klineQueue = klineQueue.then(()=>runLoadKline(div)).catch(e=>console.warn('K 線載入錯誤', e));
}
async function runLoadKline(div){
  const cid = div.dataset.coin;
  const provider = selectedApi;
  const btn = div.querySelector('.kline-toggle');
  // 排隊期間若區塊被移除、或已收起，就跳過
  if(!div.isConnected || !klineOpened.has(cid)) return;
  btn.disabled = true; btn.textContent = '載入中…';
  let symbol = null, failed = false;
  try{ symbol = await apiProviders[provider].getTVSymbol(cid); }
  catch(e){ failed = true; console.warn('查詢 K 線交易對失敗', cid, e); }
  // 等待期間若區塊被移除、來源被切換或已收起，就不再處理
  if(!div.isConnected || provider !== selectedApi || !klineOpened.has(cid)) return;
  const name = getCoinDisplayName(cid);
  const body = div.querySelector('.kline-body');
  if(failed){
    // 查詢失敗：保留展開狀態（下次開頁會再試），按鈕改成「重試」
    div.dataset.failed = '1';
    div.querySelector('.kline-title').textContent = `${name} K線`;
    body.innerHTML = `<div class="no-kline">K 線交易對查詢失敗（可能是網路問題或被 API 限流），請稍後按「重試」。</div>`;
    btn.disabled = false; btn.textContent = '重試';
    return;
  }
  if(symbol){
    const tvSrc = `https://tw.tradingview.com/widgetembed/?symbol=${encodeURIComponent(symbol)}&interval=60&hidetoptoolbar=1&theme=${theme === 'dark' ? 'dark' : 'light'}&style=1&timezone=Asia/Taipei&saveimage=0&toolbarbg=f1f3f6`;
    div.querySelector('.kline-title').textContent = `${name} (${symbol}) K線`;
    body.innerHTML = `<iframe src="${esc(tvSrc)}"></iframe>`;
    btn.disabled = false; btn.textContent = '隱藏 K 線';
    // 等這個 iframe 載完（或逾時、或被收起）才輪到下一個
    await new Promise(resolve=>{
      const iframe = body.querySelector('iframe');
      const done = ()=>{ clearTimeout(timer); div._klineDone = null; resolve(); };
      const timer = setTimeout(done, KLINE_IFRAME_TIMEOUT);
      iframe.addEventListener('load', done, {once:true});
      iframe.addEventListener('error', done, {once:true});
      div._klineDone = done;
    });
    return;
  }
  div.querySelector('.kline-title').textContent = `${name} K線`;
  body.innerHTML = `<div class="no-kline">無可用K線（API主流交易所USDT對無對應）</div>`;
  btn.disabled = false; btn.textContent = '隱藏 K 線';
}

/* ================= 成本計算方式 ================= */
function changeCostMethod(m){
  setCostMethod(m);
  localStorage.setItem('cost_method', costMethod);
  portfolios.forEach(applyTxs); // 重算所有持倉的均價與已實現損益
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  renderHistoryChartAndStats();
}

/* ================= 標籤損益 ================= */
function renderTagReport(){
  const p = curPf(), pfs = p ? [p] : portfolios, wrap = $('tx-tag-wrap');
  const has = pfs.some(q=>q.txs.some(t=>t.tag));
  wrap.hidden = !has;
  if(!has){ $('tx-tags').innerHTML = ''; return; }
  const rows = tagReport(pfs.map(q=>({txs: q.txs, stats: txStatsOf(q)})));
  const money = v => v ? M(fmtMoney(v, 0)) : '0';
  $('tx-tags').innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th>標籤</th><th>交易筆數</th><th>投入（買入／轉入成本）</th><th>賣出次數</th><th>賣出淨收入</th><th>已實現損益</th></tr></thead>
    <tbody>${rows.map(r=>`<tr><td>${r.tag ? `<span class="tag-chip">${esc(r.tag)}</span>` : '<span class="muted">（未分類）</span>'}</td><td>${r.count}</td>
      <td>${money(r.invested)}</td><td>${r.sells}</td><td>${money(r.proceeds)}</td>
      <td class="${signCls(r.realized)}">${M(fmtSigned(r.realized, 0))}</td></tr>`).join('')}</tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:4px;">金額為台幣。已實現損益歸到「賣出那一筆」的標籤；成本依${COST_METHODS[costMethod]}計算，同一個投資組合裡同一幣種的持倉不分標籤。想讓長期與波段的成本完全分開，可以改用兩個投資組合。在交易明細上方的「篩選」也可以只看某個標籤。</div>`;
}

/* ================= 台灣報稅輔助 ================= */
let taxCfg = Object.assign({year: '', netIncome: '', regularTax: '', exemption: TAX_DEFAULTS.exemption, threshold: TAX_DEFAULTS.threshold}, loadJSON('tax_cfg', {}) || {});
function taxItems(){ return portfolios.map(p=>({pf: p, stats: txStatsOf(p)})); } // 報稅以人為單位：一律用所有投資組合
function taxYearPick(years){
  if(years.includes(String(taxCfg.year))) return String(taxCfg.year);
  const last = String(new Date().getFullYear() - 1); // 每年 5 月申報前一年度
  return years.includes(last) ? last : years[0];
}
function renderTax(){
  const wrap = $('tx-tax-wrap'), el = $('tx-tax');
  const items = taxItems(), years = taxYears(items);
  wrap.hidden = !years.length;
  if(!years.length){ el.innerHTML = ''; return; }
  if(!wrap.open) return; // 展開時才畫（裡面有輸入框）
  const year = taxYearPick(years);
  const num = v => v === '' || v === null || v === undefined ? '' : esc(v);
  el.innerHTML = `
    <div class="alert-form" style="margin-top:6px;">
      <label>年度 <select data-tax="year">${years.map(y=>`<option value="${y}"${y === year ? ' selected' : ''}>${y}</option>`).join('')}</select></label>
      ${portfolios.map(p=>`<label>「${esc(p.name)}」<select data-tax-region="${esc(p.id)}">${Object.entries(TAX_REGIONS).map(([k, v])=>`<option value="${k}"${p.region === k ? ' selected' : ''}>${v}</option>`).join('')}</select></label>`).join('')}
    </div>
    <div class="alert-form">
      <label>綜合所得淨額 <input type="number" data-tax="netIncome" min="0" step="any" value="${num(taxCfg.netIncome)}" placeholder="可空白" style="width:130px;"></label>
      <label>一般所得稅額 <input type="number" data-tax="regularTax" min="0" step="any" value="${num(taxCfg.regularTax)}" placeholder="可空白" style="width:120px;"></label>
      <label>基本所得免稅額 <input type="number" data-tax="exemption" min="0" step="any" value="${num(taxCfg.exemption)}" style="width:110px;"></label>
      <label>海外所得計入門檻 <input type="number" data-tax="threshold" min="0" step="any" value="${num(taxCfg.threshold)}" style="width:110px;"></label>
      <button class="btn soft" data-tax-csv="1">下載 ${year} 年明細 CSV</button>
    </div>
    <div id="tax-result"></div>`;
  renderTaxResult(year);
}
function renderTaxResult(year){
  const out = $('tax-result');
  if(!out) return;
  const {rows, sum} = taxYearReport(taxItems(), year);
  const money = v => M(fmtMoney(v, 0));
  const box = (r, label) => {
    const a = sum[r];
    if(!a.count) return '';
    return `<div class="sub-title">${label}</div><div class="kv-grid">
      <div>處分筆數<b>${a.count}</b></div><div>成交收入<b>${money(a.proceeds)}</b></div>
      <div>成本<b>${money(a.cost)}</b></div><div>交易費用<b>${money(a.fee)}</b></div>
      <div>獲利合計<b class="up">${money(a.gain)}</b></div><div>損失合計<b class="down">${money(a.loss)}</b></div>
      <div>所得淨額<b class="${signCls(a.net)}">${M(fmtSigned(a.net, 0))}</b></div></div>`;
  };
  const n = v => taxCfg[v] === '' || taxCfg[v] === null || taxCfg[v] === undefined ? null : Number(taxCfg[v]);
  const amt = amtEstimate({overseasNet: sum.overseas.net, netIncome: n('netIncome') || 0, regularTax: n('regularTax') || 0,
                           exemption: n('exemption') ?? TAX_DEFAULTS.exemption, threshold: n('threshold') ?? TAX_DEFAULTS.threshold});
  const th = n('threshold') ?? TAX_DEFAULTS.threshold;
  let amtTxt;
  if(!sum.overseas.count) amtTxt = '這個年度沒有境外的處分紀錄。';
  else if(amt.overseas < th) amtTxt = `境外所得淨額 ${money(amt.overseas)}，未達計入門檻 ${M(fmtMoney(th, 0))}（全戶合計），不必計入基本所得額。${sum.overseas.net < 0 ? '（境外處分為淨損失，以 0 計）' : ''}`;
  else if(n('netIncome') === null) amtTxt = `境外所得淨額 ${money(amt.overseas)}，已達計入門檻，要全數計入基本所得額。填入「綜合所得淨額」與「一般所得稅額」可以試算最低稅負。`;
  else amtTxt = `基本所得額 = 綜合所得淨額 ${money(n('netIncome'))} + 海外所得 ${money(amt.included)} = <b>${money(amt.basic)}</b>；` +
    `基本稅額 =（${money(amt.basic)} − 免稅額 ${M(fmtMoney(n('exemption') ?? TAX_DEFAULTS.exemption, 0))}）× 20% = <b>${money(amt.basicTax)}</b>；` +
    `${n('regularTax') === null ? '填入一般所得稅額可以算出差額。' : `比一般所得稅額 ${money(n('regularTax'))} ${amt.due > 0 ? `多 <b class="down">${money(amt.due)}</b>，差額要另外繳納` : '少，不必另外繳納'}。`}`;
  const LIMIT = 100;
  const detail = rows.slice(0, LIMIT).map(x=>`<tr><td>${x.date}</td><td>${esc(x.pf)}</td><td>${x.region === 'domestic' ? '境內' : '境外'}</td>
    <td>${esc(coinSymbol(x.coin))}</td><td>${x.type === 'fee' ? '扣幣手續費' : '賣出'}</td><td>${M(fmtQty(+x.qty.toPrecision(12)))}</td>
    <td>${money(x.proceeds)}</td><td>${money(x.cost)}</td><td>${x.fee ? money(x.fee) : '0'}</td><td class="${signCls(x.realized)}">${M(fmtSigned(x.realized, 0))}</td></tr>`).join('');
  out.innerHTML = box('overseas', '境外（海外所得，最低稅負制）') + box('domestic', '境內（併入綜合所得稅的財產交易所得）') +
    `<div class="section-box" style="margin:8px 0;"><b>最低稅負制試算：</b>${amtTxt}</div>
    <div class="table-wrap"><table>
      <thead><tr><th>日期</th><th>投資組合</th><th>所在地</th><th>幣種</th><th>類型</th><th>數量</th><th>成交收入</th><th>成本</th><th>費用</th><th>所得／損失</th></tr></thead>
      <tbody>${detail}</tbody></table></div>
    ${rows.length > LIMIT ? `<div class="muted" style="font-size:13px;">只顯示前 ${LIMIT} 筆，共 ${rows.length} 筆；完整明細請下載 CSV。</div>` : ''}
    <ul class="muted" style="font-size:13px;margin:6px 0;padding-left:20px;">
      <li>金額為台幣；成本依目前的<b>${COST_METHODS[costMethod]}</b>計算（可以在上方切換），買入手續費已含在成本裡，「費用」是賣出時的手續費。</li>
      <li>境外處分的所得屬於海外所得：全戶全年合計達門檻（預設 100 萬）才要全數計入基本所得額；同年度的海外財產交易損失可以和所得互抵。境內處分的所得要併入綜合所得稅申報。</li>
      <li>質押、理財利息、空投等收益在這裡以零成本記錄，沒有另外計算取得時的所得；以幣付的手續費（扣幣手續費）列為損失。</li>
      <li>幣換幣、穩定幣之間的轉換如果沒有記成賣出與買入，不會出現在明細裡。</li>
      <li>門檻、免稅額與稅率會調整，申報前請以財政部公告或會計師意見為準；這裡只是整理數字，不是稅務建議。</li>
    </ul>`;
}
function onTaxChange(e){
  const t = e.target;
  if(t.dataset.taxRegion){
    const p = portfolios.find(x=>x.id === t.dataset.taxRegion);
    if(p){ p.region = t.value === 'domestic' ? 'domestic' : 'overseas'; savePortfolios(); }
  }else if(t.dataset.tax){
    const k = t.dataset.tax;
    taxCfg[k] = k === 'year' ? t.value : (t.value.trim() === '' ? '' : Number(t.value));
    saveJSON('tax_cfg', taxCfg);
    if(k === 'year'){ renderTax(); return; }
  }else return;
  renderTaxResult(taxYearPick(taxYears(taxItems())));
}
// year = null：所有年度
function exportTaxCSV(year){
  const rows = [['年度','日期','投資組合','所在地','幣種','代號','CoinGecko ID','類型','數量','成交收入 (TWD)','成本 (TWD)','費用 (TWD)','所得／損失 (TWD)','標籤','成本計算方式']];
  const items = taxItems();
  for(const y of (year ? [String(year)] : taxYears(items).slice().reverse())){
    for(const x of taxYearReport(items, y).rows){
      rows.push([y, x.date, x.pf, x.region === 'domestic' ? '境內' : '境外', coinName(x.coin), coinSymbol(x.coin), x.coin, x.type === 'fee' ? '扣幣手續費' : '賣出',
        r8(x.qty), r2(x.proceeds), r2(x.cost), r2(x.fee), r2(x.realized), x.tag || '', COST_METHODS[costMethod]]);
    }
  }
  if(rows.length === 1) return false;
  downloadCSV(`crypto_tax_${year || 'all'}_${localDateStr()}.csv`, rows);
  return true;
}

/* ================= 定期定額排程 ================= */
function normalizeDcaPlan(x){
  if(!x || typeof x !== 'object' || !x.coin || !x.pfId) return null;
  const amount = Number(x.amount);
  if(!(amount > 0) || !isFinite(amount)) return null;
  return {id: x.id ? String(x.id) : newPfId(), pfId: String(x.pfId), coin: String(x.coin), amount,
          day: Math.min(28, Math.max(1, Math.round(Number(x.day) || 1))), feePct: Math.min(10, Math.max(0, Number(x.feePct) || 0)),
          tag: normalizeTag(x.tag), active: x.active !== false,
          lastDone: /^\d{4}-\d{2}$/.test(x.lastDone) ? x.lastDone : '', start: /^\d{4}-\d{2}-\d{2}$/.test(x.start) ? x.start : ''};
}
let dcaPlans = (loadJSON('dca_plans', []) || []).map(normalizeDcaPlan).filter(Boolean);
let dcaNotified = loadJSON('dca_notified', {}) || {}; // 計畫 id → 已提醒過的月份
function saveDca(){ saveJSON('dca_plans', dcaPlans); markLocalChange(); }
function dcaDesc(x){
  return `每月 ${x.day} 號買 ${coinSymbol(x.coin)} NT$ ${M(fmtMoney(x.amount, 0))}${x.feePct ? `（手續費 ${x.feePct}%）` : ''}`;
}
function renderDca(){
  const p = curPf();
  $('dca-form').hidden = !p;
  const sel = $('dca-coin'), prev = sel.value;
  sel.innerHTML = p && p.cryptos.length ? p.cryptos.filter(id=>!STABLE_IDS.has(id)).map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}</option>`).join('')
                                        : '<option value="">（請先新增幣種）</option>';
  if([...sel.options].some(o=>o.value === prev)) sel.value = prev;
  if(!$('dca-start').value) $('dca-start').value = localDateStr();
  const today = localDateStr();
  const el = $('dca-list');
  if(!dcaPlans.length){ el.innerHTML = `<div class="muted" style="font-size:13px;margin-top:6px;">${p ? '還沒有排程。' : '合併檢視只能查看，新增排程請切換到個別投資組合。'}</div>`; return; }
  el.innerHTML = dcaPlans.map(x=>{
    const pf = portfolios.find(q=>q.id === x.pfId);
    const due = pf && dcaDue(x, today), next = pf && x.active ? dcaNext(x, today) : null;
    const status = !pf ? '<span class="warn">投資組合已刪除</span>' : !x.active ? '<span class="muted">已暫停</span>'
      : due ? `<b class="warn">${due} 到期，還沒記錄</b>` : `<span class="muted">下次 ${next || '-'}${x.lastDone ? `｜已記錄到 ${x.lastDone}` : ''}</span>`;
    return `<div class="alert-item${due ? ' dca-due' : ''}" data-id="${esc(x.id)}">
      <div>${portfolios.length > 1 && pf ? `「${esc(pf.name)}」` : ''}${esc(dcaDesc(x))}${x.tag ? `<span class="tag-chip">${esc(x.tag)}</span>` : ''}<br><span style="font-size:13px;">${status}</span></div>
      <div class="actions">
        ${due ? '<button class="btn" data-dca-act="record">記錄</button><button class="btn soft" data-dca-act="skip">略過本月</button>' : ''}
        ${pf ? `<button class="btn soft" data-dca-act="toggle">${x.active ? '暫停' : '啟用'}</button>` : ''}
        <button class="btn danger" data-dca-act="del">刪除</button>
      </div></div>`;
  }).join('');
}
function addDcaPlan(){
  const p = curPf();
  if(!p) return;
  const coin = $('dca-coin').value, amount = parseFloat($('dca-amt').value), day = parseInt($('dca-day').value, 10);
  if(!coin){ alert('請先選擇幣種。'); return; }
  if(!(amount > 0)){ alert('請輸入每期金額。'); return; }
  if(!(day >= 1 && day <= 28)){ alert('扣款日請填 1 到 28 號。'); return; }
  const start = $('dca-start').value || localDateStr();
  const plan = normalizeDcaPlan({pfId: p.id, coin, amount, day, feePct: parseFloat($('dca-fee').value) || 0, tag: $('dca-tag').value, start, active: true});
  if(!plan) return;
  // 開始日期之前的月份不算到期
  if(start > dcaDayOf(plan, start.slice(0, 7))) plan.lastDone = start.slice(0, 7);
  dcaPlans.push(plan);
  saveDca();
  $('dca-amt').value = '';
  renderDca();
  checkDcaDue();
}
async function recordDca(id){
  const plan = dcaPlans.find(x=>x.id === id), p = plan && portfolios.find(x=>x.id === plan.pfId);
  if(!plan || !p) return;
  const today = localDateStr(), due = dcaDue(plan, today) || today;
  let price = null, date = today;
  if(due < today){ // 扣款日已經過了：用那天的收盤價
    try{ price = (await histTwdPrices([{coin: plan.coin, date: due}]))[plan.coin + '|' + due]; }catch(e){}
    if(price) date = due;
  }
  if(!price) price = priceOf(lastPrices, plan.coin).twd || null;
  if(!price){ alert('目前沒有這個幣的價格，請等價格更新後再試。'); return; }
  const tx = normalizeTx(dcaTx(plan, price, date));
  if(!tx) return;
  if(!confirm(`記錄到「${p.name}」：${date} 買入 ${fmtQty(tx.qty)} ${coinSymbol(plan.coin)}，單價 ${fmtPrice(price, 'zh-TW')} TWD` +
              `${tx.fee ? `、手續費 ${fmtMoney(tx.fee)} TWD` : ''}（合計 NT$ ${fmtMoney(plan.amount, 0)}）？\n\n實際成交的數量或價格不同時，之後可以在交易明細按「編輯」修改。`)) return;
  if(!p.cryptos.includes(plan.coin)) p.cryptos.push(plan.coin);
  const opening = askOpeningTx(p, plan.coin, date);
  p.txs.push(...(opening ? [opening] : []), tx);
  applyTxs(p);
  savePortfolios();
  plan.lastDone = due.slice(0, 7);
  saveDca();
  removeDcaBanner(id);
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}
function skipDca(id){
  const plan = dcaPlans.find(x=>x.id === id);
  if(!plan) return;
  plan.lastDone = (dcaDue(plan, localDateStr()) || localDateStr()).slice(0, 7);
  saveDca();
  removeDcaBanner(id);
  renderDca();
}
function removeDcaBanner(id){ document.querySelectorAll('#alert-banner [data-dca]').forEach(el=>{ if(el.dataset.dca === id) el.remove(); }); }
// 到期的排程：每個月只跳一次通知（之後在「定期定額排程」裡仍看得到）
function checkDcaDue(){
  const today = localDateStr(), ym = today.slice(0, 7);
  let changed = false;
  for(const x of dcaPlans){
    const p = portfolios.find(q=>q.id === x.pfId);
    const due = p && dcaDue(x, today);
    if(!due || dcaNotified[x.id] === ym) continue;
    dcaNotified[x.id] = ym; changed = true;
    const msg = `定期定額到期：${portfolios.length > 1 ? `「${p.name}」` : ''}${dcaDesc(x)}（${due}）`;
    const item = document.createElement('div');
    item.className = 'banner-item';
    item.dataset.dca = x.id;
    item.innerHTML = `<span style="flex:1;"></span><button class="btn" data-a="record">記錄</button><button class="btn soft" data-a="skip">略過本月</button><button class="btn soft" data-a="close">稍後</button>`;
    item.querySelector('span').textContent = '📅 ' + msg;
    item.addEventListener('click', e=>{
      const a = e.target.dataset && e.target.dataset.a;
      if(a === 'record') recordDca(x.id); else if(a === 'skip') skipDca(x.id); else if(a === 'close') item.remove();
    });
    $('alert-banner').appendChild(item);
    if('Notification' in window && Notification.permission === 'granted'){ try{ new Notification('定期定額提醒', {body: msg}); }catch(e){} }
    pushRemote(msg);
  }
  if(changed) saveJSON('dca_notified', dcaNotified);
  if(changed) renderDca();
}

/* ================= 推播（Telegram／Discord） ================= */
let pushCfg = Object.assign({tgToken: '', tgChat: '', dcHook: '', alerts: true, daily: false, hour: 21}, loadJSON('push_cfg', {}) || {});
const pushReady = (c = pushCfg) => !!((c.tgToken && c.tgChat) || c.dcHook);
function renderPushForm(){
  $('push-tg-token').value = pushCfg.tgToken || '';
  $('push-tg-chat').value = pushCfg.tgChat || '';
  $('push-dc-hook').value = pushCfg.dcHook || '';
  $('push-alerts').checked = pushCfg.alerts !== false;
  $('push-daily').checked = !!pushCfg.daily;
  $('push-hour').innerHTML = Array.from({length: 24}, (_, h)=>`<option value="${h}"${h === Number(pushCfg.hour) ? ' selected' : ''}>${String(h).padStart(2, '0')}:00 後</option>`).join('');
}
function readPushForm(){
  return {tgToken: $('push-tg-token').value.trim(), tgChat: $('push-tg-chat').value.trim(), dcHook: $('push-dc-hook').value.trim(),
          alerts: $('push-alerts').checked, daily: $('push-daily').checked, hour: Number($('push-hour').value) || 0};
}
function pushCfgError(c){
  if(c.tgToken && !/^\d+:[\w-]{20,}$/.test(c.tgToken)) return 'Telegram bot token 格式不對（應該像 123456:ABC-DEF…）';
  if(c.tgToken && !/^-?\d+$|^@\w+$/.test(c.tgChat)) return 'Telegram chat id 應該是數字（群組是負數）或 @頻道名稱';
  if(c.dcHook && !/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(c.dcHook)) return 'Discord webhook 網址格式不對';
  return '';
}
function savePushCfg(){
  const c = readPushForm(), err = pushCfgError(c);
  if(err){ $('push-status').textContent = '⚠ ' + err; return; }
  pushCfg = c;
  saveJSON('push_cfg', pushCfg);
  $('push-status').textContent = pushReady() ? '已儲存。' : '已儲存（沒有填 Telegram 或 Discord，不會推播）。';
}
// 用表單式的請求（不需要 CORS 預檢）；verify = true 時試著讀回結果，讀不到就改成不讀結果的方式再送
async function sendPush(text, c = pushCfg, verify = false){
  const res = [];
  if(c.tgToken && c.tgChat){
    const url = `https://api.telegram.org/bot${c.tgToken}/sendMessage`;
    const body = () => new URLSearchParams({chat_id: c.tgChat, text: text.slice(0, 4000), disable_web_page_preview: 'true'});
    if(verify){
      try{ const r = await fetch(url, {method: 'POST', body: body()}); const j = await r.json().catch(()=>({})); res.push(['Telegram', !!j.ok, j.ok ? '已送出' : (j.description || `HTTP ${r.status}`)]); }
      catch(e){ await fetch(url, {method: 'POST', mode: 'no-cors', body: body()}).catch(()=>{}); res.push(['Telegram', null, '已送出，但瀏覽器無法確認結果，請看看有沒有收到']); }
    }else fetch(url, {method: 'POST', mode: 'no-cors', body: body()}).catch(e=>console.warn('Telegram 推播失敗', e));
  }
  if(c.dcHook){
    const body = () => { const fd = new FormData(); fd.append('content', text.slice(0, 1900)); return fd; };
    if(verify){
      try{ const r = await fetch(c.dcHook, {method: 'POST', body: body()}); res.push(['Discord', r.ok, r.ok ? '已送出' : `HTTP ${r.status}`]); }
      catch(e){ await fetch(c.dcHook, {method: 'POST', mode: 'no-cors', body: body()}).catch(()=>{}); res.push(['Discord', null, '已送出，但瀏覽器無法確認結果，請看看有沒有收到']); }
    }else fetch(c.dcHook, {method: 'POST', mode: 'no-cors', body: body()}).catch(e=>console.warn('Discord 推播失敗', e));
  }
  return res;
}
function pushRemote(text){ if(pushCfg.alerts !== false && pushReady()) sendPush('🔔 ' + text); }
async function testPush(){
  const c = readPushForm(), err = pushCfgError(c);
  if(err){ $('push-status').textContent = '⚠ ' + err; return; }
  if(!pushReady(c)){ $('push-status').textContent = '請先填 Telegram（token 與 chat id）或 Discord webhook。'; return; }
  $('push-status').textContent = '傳送中…';
  const res = await sendPush(`✅ 加密貨幣資產圓餅圖：測試訊息（${fmtTime(Date.now())}）`, c, true);
  $('push-status').textContent = res.map(([ch, ok, msg])=>`${ch}：${ok === false ? '⚠ ' : ''}${msg}`).join('｜');
}
// 每日摘要：設定的時間之後、價格完整時送一次
function pushDailySummary(){
  if(!pushCfg.daily || !pushReady()) return;
  const today = localDateStr();
  if(localStorage.getItem('push_daily_last') === today || new Date().getHours() < Number(pushCfg.hour)) return;
  const held = allCoinIds().filter(id=>totalQty(id) > 0);
  if(!held.length || held.some(id=>!lastPrices[id] || Date.now() - (lastPrices[id].ts || 0) > 30*60*1000)) return; // 等價格齊全
  const t = computeTotalsAll(lastPrices), chg = totalChg24(lastPrices);
  const top = held.map(id=>({id, v: totalQty(id) * priceOf(lastPrices, id).twd})).sort((a, b)=>b.v - a.v).slice(0, 5);
  const lines = [`📊 ${today} 資產摘要`, `總資產：NT$ ${fmtMoney(t.twd, 0)}（US$ ${fmtMoney(t.usd, 0)}）`];
  if(chg !== null) lines.push(`24 小時：${fmtPct(chg)}`);
  if(t.costComplete && t.cost > 0) lines.push(`未實現損益：${fmtSigned(t.twd - t.cost, 0)} TWD（${fmtPct((t.twd - t.cost) / t.cost * 100)}）`);
  lines.push('前幾大：' + top.map(x=>`${coinSymbol(x.id)} ${(t.twd > 0 ? x.v / t.twd * 100 : 0).toFixed(1)}%`).join('、'));
  localStorage.setItem('push_daily_last', today);
  sendPush(lines.join('\n'));
}

/* ================= 帳戶同步：鏈上地址、交易所唯讀 API ================= */
function normalizeWallet(w){
  if(!w || !WALLET_CHAINS[w.chain] || !walletAddrOk(w.chain, w.addr)) return null;
  return {id: w.id ? String(w.id) : newPfId(), chain: w.chain, addr: String(w.addr).trim(), label: String(w.label || '').slice(0, 30), pfId: String(w.pfId || '')};
}
let wallets = (loadJSON('wallets', []) || []).map(normalizeWallet).filter(Boolean);           // 會備份、雲端同步（地址是公開資訊）
let exchKeys = (loadJSON('exch_keys', []) || []).filter(k=>k && k.key && k.secret && (k.ex === 'okx' || k.ex === 'binance')); // 不備份、不同步
let exchProxy = localStorage.getItem('exch_proxy') || '';
let acctBal = loadJSON('acct_balances', {}) || {}; // 來源 id → {ts, ids:{CoinGecko ID: 數量}, unk:{代號: 數量}, err}
let acctAuto = localStorage.getItem('acct_auto') === '1';
let acctBusy = false;
let acctLastAuto = Math.max(0, ...Object.values(acctBal).map(b=>b && b.ts || 0));
const ACCT_AUTO_GAP = 30*60*1000;
const ACCT_DUST_TWD = 10; // 不在投資組合裡、價值低於這個的餘額（交易所的零頭）不列出
function saveWallets(){ saveJSON('wallets', wallets); markLocalChange(); }
function saveExchKeys(){ saveJSON('exch_keys', exchKeys); }
const acctPfOf = src => portfolios.find(p=>p.id === src.pfId) || null;
const shortAddr = a => a.length > 16 ? a.slice(0, 8) + '…' + a.slice(-6) : a;
const EXCH_LABEL = {okx: 'OKX', binance: 'Binance'};

async function postJson(urls, body){
  let err = null;
  for(const u of urls){
    try{
      const r = await fetch(u, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      if(!r.ok){ err = new Error(`HTTP ${r.status}`); continue; }
      const j = await r.json();
      if(j && !j.error) return j;
      err = new Error(j && j.error && j.error.message || '回應格式不對');
    }catch(e){ err = e; }
  }
  throw err || new Error('查詢失敗');
}
async function fetchWalletBalance(w){
  let v = null;
  if(w.chain === 'btc'){
    const r = await apiFetch(`https://mempool.space/api/address/${encodeURIComponent(w.addr)}`, {retries: 1});
    if(!r.ok) throw new Error(`mempool.space 回應 HTTP ${r.status}`);
    v = parseMempoolAddr(await r.json());
  }else if(w.chain === 'eth'){
    v = weiHexToEth((await postJson(['https://ethereum-rpc.publicnode.com', 'https://eth.llamarpc.com'],
      {jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [w.addr, 'latest']})).result);
  }else if(w.chain === 'sol'){
    v = lamportsToSol(await postJson(['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'],
      {jsonrpc: '2.0', id: 1, method: 'getBalance', params: [w.addr]}));
  }
  if(v === null || !isFinite(v) || v < 0) throw new Error('回應格式不對');
  return v;
}
// 代理伺服器：網址裡有 {url} 就替換成編碼後的網址，否則直接接在後面
function proxied(url){ return !exchProxy ? url : exchProxy.includes('{url}') ? exchProxy.replace('{url}', encodeURIComponent(url)) : exchProxy + url; }
async function exchFetch(url, opts){
  try{ return await fetch(proxied(url), opts); }
  catch(e){ throw new Error(exchProxy ? '連不上代理伺服器或交易所' : '瀏覽器被交易所擋下（CORS），請設定代理伺服器（說明見 README）'); }
}
async function fetchOkxBalances(k){
  const call = async path => {
    const ts = new Date().toISOString();
    const r = await exchFetch('https://www.okx.com' + path, {headers: {
      'OK-ACCESS-KEY': k.key, 'OK-ACCESS-SIGN': await okxSign(k.secret, ts, 'GET', path),
      'OK-ACCESS-TIMESTAMP': ts, 'OK-ACCESS-PASSPHRASE': k.pass || ''}});
    const j = await r.json().catch(()=>null);
    if(!r.ok || !j || String(j.code) !== '0') throw new Error(j && j.msg ? `OKX：${j.msg}` : `OKX 回應 HTTP ${r.status}`);
    return j;
  };
  const trading = await call('/api/v5/account/balance');
  const funding = await call('/api/v5/asset/balances').catch(()=>null);       // 沒有權限時略過
  const savings = await call('/api/v5/finance/savings/balance').catch(()=>null);
  return parseOkxBalances({trading, funding, savings});
}
async function fetchBinanceBalances(k){
  let off = 0; // 本機時間和交易所的差距（簽章的 timestamp 要在 recvWindow 內）
  try{ const r = await fetch('https://api.binance.com/api/v3/time'); const j = await r.json(); if(j.serverTime) off = j.serverTime - Date.now(); }catch(e){}
  const call = async (method, path, params = '') => {
    const q = (params ? params + '&' : '') + `timestamp=${Date.now() + off}&recvWindow=10000`;
    const r = await exchFetch(`https://api.binance.com${path}?${q}&signature=${await binanceSign(k.secret, q)}`, {method, headers: {'X-MBX-APIKEY': k.key}});
    const j = await r.json().catch(()=>null);
    if(!r.ok || !j || (typeof j.code === 'number' && j.code < 0)) throw new Error(j && j.msg ? `Binance：${j.msg}` : `Binance 回應 HTTP ${r.status}`);
    return j;
  };
  const spot = await call('GET', '/api/v3/account', 'omitZeroBalances=true');
  const funding = await call('POST', '/sapi/v1/asset/get-funding-asset').catch(()=>null);
  const earn = await call('GET', '/sapi/v1/simple-earn/flexible/position', 'size=100').catch(()=>null);
  return parseBinanceBalances({spot, funding, earn});
}
async function refreshAccounts(manual){
  if(acctBusy) return;
  if(!wallets.length && !exchKeys.length){ if(manual) alert('請先新增錢包地址或交易所 API。'); return; }
  acctBusy = true;
  acctLastAuto = Date.now();
  const btn = $('acct-refresh'), st = $('acct-status');
  btn.disabled = true;
  let errs = 0;
  try{
    for(const w of wallets){
      st.textContent = `查詢 ${w.label || shortAddr(w.addr)}…`;
      try{ acctBal[w.id] = {ts: Date.now(), ids: {[WALLET_CHAINS[w.chain].coin]: await fetchWalletBalance(w)}}; }
      catch(e){ errs++; acctBal[w.id] = Object.assign({}, acctBal[w.id], {err: e.message, errTs: Date.now()}); }
    }
    await coinListReady;
    for(const k of exchKeys){
      st.textContent = `查詢 ${EXCH_LABEL[k.ex]}…`;
      try{
        const syms = k.ex === 'okx' ? await fetchOkxBalances(k) : await fetchBinanceBalances(k);
        const p = acctPfOf(k) || portfolios[0];
        const map = await resolveImportSymbols(Object.keys(syms), p);
        const ids = {}, unk = {};
        for(const [sym, q] of Object.entries(syms)){
          const id = map[sym] && map[sym].id;
          if(id) ids[id] = (ids[id] || 0) + q; else unk[sym] = q;
        }
        acctBal[k.id] = {ts: Date.now(), ids, unk};
      }catch(e){ errs++; acctBal[k.id] = Object.assign({}, acctBal[k.id], {err: e.message, errTs: Date.now()}); }
    }
    try{ saveJSON('acct_balances', acctBal); }catch(e){}
    st.textContent = `${errs ? `⚠ 有 ${errs} 個來源查詢失敗。` : ''}已更新（${fmtTime(Date.now())}）`;
    if(acctAuto) applyAccountBalances(null, null, true);
  }finally{
    acctBusy = false;
    btn.disabled = false;
    renderAccounts();
  }
}
function autoAccountsTick(){ if(acctAuto && (wallets.length || exchKeys.length) && Date.now() - acctLastAuto > ACCT_AUTO_GAP) refreshAccounts(false); }
// 依投資組合加總各來源的餘額：pfId → {coinId: {qty, srcs:[名稱]}}
function accountTotals(){
  const out = {};
  const add = (src, name) => {
    const p = acctPfOf(src), b = acctBal[src.id];
    if(!p || !b || !b.ids) return;
    const m = out[p.id] || (out[p.id] = {});
    for(const [id, q] of Object.entries(b.ids)){ const x = m[id] || (m[id] = {qty: 0, srcs: []}); x.qty += q; x.srcs.push(name); }
  };
  for(const w of wallets) add(w, w.label || `${WALLET_CHAINS[w.chain].sym} ${shortAddr(w.addr)}`);
  for(const k of exchKeys) add(k, k.label || EXCH_LABEL[k.ex]);
  return out;
}
function acctRows(p, m){
  return Object.entries(m).map(([id, x])=>{
    const cur = Number(p.holding[id]) || 0, pr = priceOf(lastPrices, id).twd;
    return {id, qty: +x.qty.toPrecision(12), cur, diff: x.qty - cur, srcs: x.srcs, tx: isTxCoin(p, id), inPf: p.cryptos.includes(id), value: pr ? x.qty * pr : null};
  }).filter(r=>r.inPf || r.value === null || r.value >= ACCT_DUST_TWD).sort((a, b)=>(b.value || 0) - (a.value || 0));
}
const sameQty = (a, b) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-8 + 1e-12;
// 把查到的數量套用到沒有交易紀錄的幣（有交易紀錄的請用對帳）；pfId/coin 為 null 時套用全部
function applyAccountBalances(pfId, coin, auto = false){
  const tot = accountTotals();
  let n = 0, added = false;
  for(const p of portfolios){
    if(pfId && p.id !== pfId) continue;
    for(const r of acctRows(p, tot[p.id] || {})){
      if((coin && r.id !== coin) || r.tx || sameQty(r.qty, r.cur)) continue;
      if(!r.inPf){ if(!(r.qty > 0)) continue; p.cryptos.push(r.id); added = true; }
      if(r.qty > 0) p.holding[r.id] = r.qty; else delete p.holding[r.id];
      n++;
    }
  }
  if(!n) return 0;
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  if(added) renderAlertForm();
  scheduleFetch();
  if(auto) $('acct-status').textContent += `；已自動更新 ${n} 個幣的持有數量`;
  return n;
}
function renderAccounts(){
  const pfOpts = portfolios.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  document.querySelectorAll('.acct-pf').forEach(sel=>{
    const prev = sel.value;
    sel.innerHTML = pfOpts;
    sel.value = portfolios.some(p=>p.id === prev) ? prev : (curPf() || portfolios[0]).id;
  });
  $('acct-auto').checked = acctAuto;
  if(document.activeElement !== $('exch-proxy')) $('exch-proxy').value = exchProxy;
  const balTxt = (src, one) => {
    const b = acctBal[src.id];
    if(!b) return '<span class="muted">還沒查詢</span>';
    const parts = [];
    if(b.ids){
      if(one) parts.push(`<b>${M(fmtQty(+(b.ids[one] || 0).toPrecision(12)))}</b> ${esc(WALLET_CHAINS[src.chain].sym)}`);
      else parts.push(`${Object.keys(b.ids).length} 種幣${b.unk && Object.keys(b.unk).length ? `，${Object.keys(b.unk).length} 種無法對應（${esc(Object.keys(b.unk).slice(0, 6).join('、'))}）` : ''}`);
      parts.push(`<span class="muted">${fmtTime(b.ts)}</span>`);
    }
    if(b.err && (!b.ts || b.errTs > b.ts)) parts.push(`<span class="warn">⚠ ${esc(b.err)}</span>`);
    return parts.join(' ');
  };
  const pfName = src => { const p = acctPfOf(src); return p ? esc(p.name) : '<span class="warn">投資組合已刪除</span>'; };
  $('wallet-list').innerHTML = wallets.map(w=>`<div class="acct-item" data-id="${esc(w.id)}">
      <div><b>${esc(w.label || WALLET_CHAINS[w.chain].label)}</b> <span class="muted">${w.label ? esc(WALLET_CHAINS[w.chain].label) + ' ' : ''}→ ${pfName(w)}</span><br>
        <code>${esc(w.addr)}</code><br>${balTxt(w, WALLET_CHAINS[w.chain].coin)}</div>
      <div class="actions"><button class="btn danger" data-acct-del="wallet">刪除</button></div></div>`).join('');
  $('exch-list').innerHTML = exchKeys.map(k=>`<div class="acct-item" data-id="${esc(k.id)}">
      <div><b>${EXCH_LABEL[k.ex]}</b> <span class="muted">API Key ${esc(k.key.slice(0, 4))}…${esc(k.key.slice(-4))} → ${pfName(k)}</span><br>${balTxt(k)}</div>
      <div class="actions"><button class="btn danger" data-acct-del="exch">刪除</button></div></div>`).join('');
  const tot = accountTotals(), boxes = [];
  for(const p of portfolios){
    const m = tot[p.id];
    if(!m) continue;
    const rows = acctRows(p, m);
    if(!rows.length) continue;
    const manualDiff = rows.filter(r=>!r.tx && !sameQty(r.qty, r.cur)).length;
    boxes.push(`<div class="section-box" style="margin-top:8px;"><div class="hist-head"><b>「${esc(p.name)}」</b>
      ${manualDiff ? `<button class="btn soft" data-acct-all="${esc(p.id)}">全部套用到沒有交易紀錄的幣（${manualDiff}）</button>` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>幣種</th><th>查到的餘額</th><th>目前持有</th><th>差額</th><th>來源</th><th></th></tr></thead><tbody>
      ${rows.map(r=>{
        const same = sameQty(r.qty, r.cur);
        const act = same ? '<span class="muted">一致</span>'
          : r.tx ? `<button class="btn soft" data-acct-recon="${esc(r.id)}" data-pf="${esc(p.id)}" data-qty="${r.qty}" title="這個幣有交易紀錄，用對帳補上差額">對帳</button>`
          : `<button class="btn soft" data-acct-apply="${esc(r.id)}" data-pf="${esc(p.id)}">${r.inPf ? '套用' : '加入並套用'}</button>`;
        return `<tr><td>${esc(coinSymbol(r.id))}${r.tx ? '<span class="tx-badge" title="有交易紀錄">📒</span>' : ''}</td><td>${M(fmtQty(r.qty))}</td><td>${r.inPf ? M(fmtQty(r.cur)) : '<span class="muted">不在組合中</span>'}</td>
          <td class="${same ? '' : signCls(r.diff)}">${same ? '0' : M((r.diff > 0 ? '+' : '') + fmtQty(+r.diff.toPrecision(10)))}</td>
          <td class="muted" style="white-space:normal;font-size:13px;">${r.srcs.map(esc).join('、')}</td><td>${act}</td></tr>`;
      }).join('')}</tbody></table></div></div>`);
  }
  $('acct-compare').innerHTML = boxes.length ? boxes.join('') + `<div class="muted" style="font-size:13px;margin-top:6px;">只比對有設定來源的幣；不在投資組合裡、價值低於 NT$ ${ACCT_DUST_TWD} 的零頭不列出。有交易紀錄（📒）的幣不能直接改數量，按「對帳」會帶到交易紀錄補上差額。</div>`
    : `<div class="muted" style="font-size:13px;">${wallets.length || exchKeys.length ? '按「查詢全部餘額」後，這裡會列出查到的數量和投資組合的差異。' : '新增錢包地址或交易所 API 之後，可以在這裡比對、套用實際餘額。'}</div>`;
}
function addWallet(){
  const chain = $('wallet-chain').value, addr = $('wallet-addr').value.trim();
  if(!walletAddrOk(chain, addr)){ alert(`這不像是 ${WALLET_CHAINS[chain] ? WALLET_CHAINS[chain].label : ''} 的地址，請再檢查一次。`); return; }
  if(wallets.some(w=>w.chain === chain && w.addr === addr)){ alert('這個地址已經加過了。'); return; }
  const w = normalizeWallet({chain, addr, label: $('wallet-label').value.trim(), pfId: $('wallet-pf').value});
  wallets.push(w);
  saveWallets();
  $('wallet-addr').value = ''; $('wallet-label').value = '';
  renderAccounts();
  refreshAccounts(false);
}
function addExchKey(){
  const ex = $('exch-ex').value, key = $('exch-key').value.trim(), secret = $('exch-secret').value.trim(), pass = $('exch-pass').value;
  if(!key || !secret){ alert('請填 API Key 和 Secret Key。'); return; }
  if(ex === 'okx' && !pass){ alert('OKX 的 API 需要 Passphrase（建立 API Key 時自己設定的密碼）。'); return; }
  if(!confirm('請確認這把 API Key 只有「讀取」權限，沒有開交易或提幣。\n金鑰會存在這台裝置的瀏覽器（不會備份或同步）。要新增嗎？')) return;
  exchKeys.push({id: newPfId(), ex, key, secret, pass: ex === 'okx' ? pass : '', pfId: $('exch-pf').value});
  saveExchKeys();
  $('exch-key').value = ''; $('exch-secret').value = ''; $('exch-pass').value = '';
  renderAccounts();
  refreshAccounts(false);
}
function saveExchProxy(){
  const v = $('exch-proxy').value.trim();
  if(v && !/^https:\/\//.test(v)){ alert('代理伺服器網址要用 https:// 開頭。'); return; }
  exchProxy = v;
  if(v) localStorage.setItem('exch_proxy', v); else localStorage.removeItem('exch_proxy');
  $('acct-status').textContent = v ? '代理伺服器已儲存。' : '已清除代理伺服器，交易所 API 會直接呼叫。';
}
function onAccountsClick(e){
  const del = e.target.closest('[data-acct-del]');
  if(del){
    const id = del.closest('[data-id]').dataset.id;
    if(!confirm('確定刪除？（投資組合的數量不會改變）')) return;
    if(del.dataset.acctDel === 'wallet'){ wallets = wallets.filter(w=>w.id !== id); saveWallets(); }
    else { exchKeys = exchKeys.filter(k=>k.id !== id); saveExchKeys(); }
    delete acctBal[id];
    try{ saveJSON('acct_balances', acctBal); }catch(err){}
    renderAccounts();
    return;
  }
  const all = e.target.closest('[data-acct-all]');
  if(all){ applyAccountBalances(all.dataset.acctAll, null); renderAccounts(); return; }
  const ap = e.target.closest('[data-acct-apply]');
  if(ap){ applyAccountBalances(ap.dataset.pf, ap.dataset.acctApply); renderAccounts(); return; }
  const rc = e.target.closest('[data-acct-recon]');
  if(rc){
    const pfId = rc.dataset.pf, coin = rc.dataset.acctRecon, qty = rc.dataset.qty;
    if(activePf !== pfId){ switchPortfolio(pfId); renderPortfolioSelect(); }
    setTab('tx', true);
    openRecon(coin);
    $('recon-qty').value = qty;
    updateReconPreview();
  }
}

/* ================= 分析：風險指標 ================= */
const fmtR = v => v === null || v === undefined || !isFinite(v) ? '-' : `<span class="${signCls(v)}">${fmtPct(v * 100)}</span>`;
const fmtN = (v, d = 2) => v === null || v === undefined || !isFinite(v) ? '-' : v.toFixed(d);
async function runRisk(){
  const days = Number($('risk-days').value) || 365, rf = (parseFloat($('risk-rf').value) || 0) / 100;
  const out = $('risk-out'), btn = $('risk-btn');
  const today = localDateStr(), from = addDays(today, -days), end = addDays(today, -1);
  btn.disabled = true;
  out.innerHTML = '<div class="muted">計算中…</div>';
  try{
    // 1) 整體：資產總值歷史（USD），扣除資金進出（時間加權），只用相鄰兩天的報酬
    const pts = getHistory().filter(h=>h.date >= from).map(h=>({date: h.date, v: Number(h.value), fx: Number(h.twd) > 0 ? Number(h.twd) / Number(h.value) : fxState.rate}));
    await ensureBtcHistory();
    let pf = null;
    if(pts.length > 10){
      const idx = twrIndex(pts, dailyNetInflows(), false).idx;
      const rets = [], pairs = [[], []];
      let gaps = 0;
      for(let i = 1; i < pts.length; i++){
        if(addDays(pts[i - 1].date, 1) !== pts[i].date){ gaps++; continue; }
        const r = idx[i] / idx[i - 1] - 1;
        rets.push(r);
        const b0 = btcUsdAt(pts[i - 1].date), b1 = btcUsdAt(pts[i].date);
        if(b0 && b1){ pairs[0].push(r); pairs[1].push(b1 / b0 - 1); }
      }
      const st = riskStats(rets, rf);
      if(st) pf = {st, beta: beta(pairs[0], pairs[1]), dd: maxDrawdown(idx).dd, gaps, from: pts[0].date, to: pts[pts.length - 1].date};
    }
    // 2) 各幣種：目前持有、非穩定幣，依市值取前 10 名，加上 BTC 當基準
    const held = allCoinIds().filter(id=>totalQty(id) > 0 && !STABLE_IDS.has(id))
      .map(id=>({id, v: totalQty(id) * priceOf(lastPrices, id).twd})).sort((a, b)=>b.v - a.v).slice(0, 10).map(x=>x.id);
    const ids = [...new Set([...held, 'bitcoin'])];
    const px = {};
    for(let k = 0; k < ids.length; k++){
      out.innerHTML = `<div class="muted">下載歷史價格中…（${k + 1}/${ids.length}：${esc(coinSymbol(ids[k]))}）</div>`;
      px[ids[k]] = await getUsdHistory(ids[k], from);
    }
    const dates = [];
    for(let d = from; d <= end; d = addDays(d, 1)) dates.push(d);
    const al = alignedReturns(px, dates);
    // 目前配置（含穩定幣，穩定幣報酬視為 0）固定權重的組合報酬
    const totalV = allCoinIds().reduce((t, id)=>t + totalQty(id) * priceOf(lastPrices, id).twd, 0);
    const w = Object.fromEntries(held.map(id=>[id, totalV > 0 ? totalQty(id) * priceOf(lastPrices, id).twd / totalV : 0]));
    const n = al.rets.bitcoin ? al.rets.bitcoin.length : 0;
    const mix = Array.from({length: n}, (_, i)=>held.reduce((t, id)=>t + w[id] * al.rets[id][i], 0));
    const series = id => al.dates.map(d=>px[id][d]);
    const coinRow = (label, rets, prices, weight) => {
      const st = riskStats(rets, rf);
      const dd = prices ? maxDrawdown(prices).dd : maxDrawdown(rets.reduce((a, r)=>(a.push(a[a.length - 1] * (1 + r)), a), [1])).dd;
      return `<tr><td>${label}</td><td>${st ? fmtR(st.annRet) : '-'}</td><td>${st ? fmtN(st.vol * 100, 1) + '%' : '-'}</td><td>${st ? fmtN(st.sharpe) : '-'}</td>
        <td>${st ? fmtN(st.sortino) : '-'}</td><td class="down">${(dd * 100).toFixed(1)}%</td><td>${fmtN(beta(rets, al.rets.bitcoin))}</td><td>${weight === null ? '' : (weight * 100).toFixed(1) + '%'}</td></tr>`;
    };
    const parts = [];
    if(pf){
      const s = pf.st;
      parts.push(`<div class="sub-title">整體投資組合（實際走勢，扣除資金進出）</div><div class="kv-grid">
        <div>年化報酬<b class="${signCls(s.annRet)}">${fmtPct(s.annRet * 100)}</b></div>
        <div>年化波動度<b>${(s.vol * 100).toFixed(1)}%</b></div>
        <div>Sharpe ratio<b>${fmtN(s.sharpe)}</b></div><div>Sortino ratio<b>${fmtN(s.sortino)}</b></div>
        <div>最大回撤<b class="down">${(pf.dd * 100).toFixed(1)}%</b></div><div>Beta（相對 BTC）<b>${fmtN(pf.beta)}</b></div>
        <div>最好的一天<b class="up">${fmtPct(s.best * 100)}</b></div><div>最差的一天<b class="down">${fmtPct(s.worst * 100)}</b></div></div>
        <div class="muted" style="font-size:13px;">${pf.from} ～ ${pf.to}，${s.n} 個每日報酬${pf.gaps ? `（有 ${pf.gaps} 段日子沒有紀錄，跳過；可以在「走勢」分頁從交易紀錄回推補齊）` : ''}。</div>`);
    }else parts.push('<div class="muted">資產總值歷史紀錄太少（需要 10 天以上），整體指標先略過；可以在「走勢」分頁從交易紀錄回推。</div>');
    if(n >= 10 && held.length){
      parts.push(`<div class="sub-title">各幣種（${al.dates[0]} ～ ${al.dates[al.dates.length - 1]}，${n} 天，USD）</div>
        <div class="table-wrap"><table><thead><tr><th>幣種</th><th>年化報酬</th><th>年化波動度</th><th>Sharpe</th><th>Sortino</th><th>最大回撤</th><th>Beta（BTC）</th><th>目前權重</th></tr></thead><tbody>
        ${coinRow('<b>目前配置（固定權重）</b>', mix, null, held.reduce((t, id)=>t + w[id], 0))}
        ${held.map(id=>coinRow(esc(coinSymbol(id)), al.rets[id], series(id), w[id])).join('')}
        ${held.includes('bitcoin') ? '' : coinRow('BTC（基準）', al.rets.bitcoin, series('bitcoin'), null)}</tbody></table></div>`);
      if(held.length > 1){
        const cell = c => {
          if(c === null) return '<td class="c">-</td>';
          const a = Math.min(1, Math.abs(c)) * 0.55;
          return `<td class="c" style="background:${c >= 0 ? `rgba(56,135,247,${a})` : `rgba(255,152,0,${a})`}">${c.toFixed(2)}</td>`;
        };
        parts.push(`<div class="sub-title">相關係數（每日報酬）</div><div class="table-wrap"><table class="corr"><thead><tr><th></th>${held.map(id=>`<th>${esc(coinSymbol(id))}</th>`).join('')}</tr></thead><tbody>
          ${held.map(a=>`<tr><th>${esc(coinSymbol(a))}</th>${held.map(b=>cell(a === b ? 1 : correlation(al.rets[a], al.rets[b]))).join('')}</tr>`).join('')}</tbody></table></div>
          <div class="muted" style="font-size:13px;">1 = 完全同漲同跌、0 = 沒有關係、負數 = 反向。彼此相關係數都很高時，分散投資的效果有限。</div>`);
      }
    }else if(held.length) parts.push('<div class="warn">抓不到足夠的歷史價格（可能被 API 限流），請稍後再試。</div>');
    else parts.push('<div class="muted">目前沒有持有非穩定幣的幣種。</div>');
    parts.push(`<div class="muted" style="font-size:13px;margin-top:6px;">年化報酬以複利換算；波動度 = 每日報酬標準差 × √365；Sharpe =（平均每日報酬 × 365 − 無風險利率）÷ 年化波動度；Sortino 只算下跌的波動。過去的表現不代表未來。</div>`);
    out.innerHTML = parts.join('');
  }catch(e){
    console.warn('風險指標計算失敗', e);
    out.innerHTML = '<div class="warn">計算失敗（可能被 API 限流），請稍後再試。</div>';
  }finally{ btn.disabled = false; }
}

/* ================= 分析：再平衡回測 ================= */
let btState = null, btChart = null;
const BT_STRATS = [['none', '買入持有（不再平衡）'], ['monthly', '每月再平衡'], ['quarterly', '每季再平衡'], ['yearly', '每年再平衡'], ['threshold', '偏離門檻時再平衡']];
const BT_COLORS = ['#607d8b', '#3887f7', '#4caf50', '#9c27b0', '#ff9800'];
async function runBacktest(){
  const out = $('bt-out'), btn = $('bt-btn');
  const p = curPf(), view = computeView(lastPrices);
  const mode = $('bt-weights').value, th = parseFloat($('bt-th').value) || 5, fee = parseFloat($('bt-fee').value) || 0;
  let weights = {}, note = '';
  const tsum = p ? Object.values(p.target).reduce((t, v)=>t + Number(v || 0), 0) : 0;
  if(mode === 'target' && p && Math.abs(tsum - 100) < 0.01) for(const [id, v] of Object.entries(p.target)){ if(v > 0) weights[id] = v / 100; }
  else{
    if(mode === 'target') note = p ? '這個投資組合的目標 % 合計不是 100%，改用目前占比。' : '合併檢視沒有目標 %，改用目前占比。';
    for(const r of view.rows) if(r.vTWD > 0) weights[r.id] = r.vTWD / view.totalTWD;
  }
  const ids = Object.keys(weights);
  if(!ids.length){ out.innerHTML = '<div class="muted">需要先有持倉與價格（或填好目標 %）。</div>'; return; }
  const days = Number($('bt-days').value) || 365, today = localDateStr(), from = addDays(today, -days), end = addDays(today, -1);
  btn.disabled = true;
  try{
    const px = {};
    for(let k = 0; k < ids.length; k++){
      out.innerHTML = `<div class="muted">下載歷史價格中…（${k + 1}/${ids.length}：${esc(coinSymbol(ids[k]))}）</div>`;
      px[ids[k]] = await getUsdHistory(ids[k], from);
    }
    const dates = [];
    for(let d = from; d <= end; d = addDays(d, 1)) dates.push(d);
    const missing = ids.filter(id=>!dates.some(d=>px[id][d] > 0));
    if(missing.length){
      out.innerHTML = `<div class="warn">找不到這些幣的歷史價格，無法回測：${missing.map(id=>esc(coinSymbol(id))).join('、')}（可以先把它們的目標設為 0）。</div>`;
      return;
    }
    const res = BT_STRATS.map(([m])=>backtestRebalance(px, dates, weights, {mode: m, threshold: th / 100, feeRate: fee / 100}));
    if(res.some(r=>!r) || res[0].values.length < 10){ out.innerHTML = '<div class="warn">共同有價格的期間太短，無法回測。</div>'; return; }
    const start = res[0].dates[0];
    if(start > addDays(from, 3)) note += `部分幣種較晚才有價格，回測從 ${start} 開始。`;
    const rows = res.map((r, i)=>{
      const st = riskStats(dailyReturns(r.values));
      const ret = r.final / r.initial - 1;
      const label = BT_STRATS[i][0] === 'threshold' ? `任一幣偏離超過 ${th}% 時再平衡` : BT_STRATS[i][1];
      return `<tr><td>${label}</td><td>${fmtN(r.final, 1)}</td><td>${fmtR(ret)}</td><td>${st ? fmtR(st.annRet) : '-'}</td>
        <td>${st ? (st.vol * 100).toFixed(1) + '%' : '-'}</td><td class="down">${(maxDrawdown(r.values).dd * 100).toFixed(1)}%</td>
        <td>${r.rebalances}</td><td>${fmtN(r.fees, 2)}</td></tr>`;
    }).join('');
    out.innerHTML = `<div style="font-size:13px;margin:6px 0;">配置：${ids.sort((a, b)=>weights[b] - weights[a]).map(id=>`${esc(coinSymbol(id))} ${(weights[id] * 100).toFixed(1)}%`).join('、')}${note ? `<br><span class="muted">${note}</span>` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>策略</th><th>期末價值（期初 100）</th><th>總報酬</th><th>年化報酬</th><th>年化波動度</th><th>最大回撤</th><th>再平衡次數</th><th>手續費合計</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <div class="muted" style="font-size:13px;">${start} ～ ${res[0].dates[res[0].dates.length - 1]}，每日收盤價（USD）。手續費以每次再平衡的買賣金額 × ${fee}% 計算；沒有計入稅、滑價與出入金。過去的結果不代表未來。</div>`;
    btState = {res, labels: BT_STRATS.map(([m, l])=>m === 'threshold' ? `偏離 ${th}%` : l)};
    renderBacktestChart();
  }catch(e){
    console.warn('回測失敗', e);
    out.innerHTML = '<div class="warn">回測失敗（可能被 API 限流），請稍後再試。</div>';
  }finally{ btn.disabled = false; }
}
function renderBacktestChart(){
  if(!btState) return;
  $('btChart').hidden = false;
  const r0 = btState.res[0];
  btChart = drawChart(btChart, 'btChart', {
    type: 'line',
    data: {labels: r0.dates, datasets: btState.res.map((r, i)=>({label: btState.labels[i], data: r.values, borderColor: BT_COLORS[i], borderWidth: i ? 1.5 : 2,
      borderDash: i ? [] : [6, 4], pointRadius: 0, tension: .2, fill: false}))},
    options: {aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90, interaction: {mode: 'index', intersect: false},
      plugins: {tooltip: {callbacks: {label: ctx => `${ctx.dataset.label}：${fmtMoney(ctx.parsed.y, 1)}`}}}}
  });
}

/* ================= 初始化 ================= */
function fmtBytes(n){ return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
async function renderStorageInfo(){
  const el = $('storage-info');
  try{
    const i = await STORE.info();
    el.textContent = i.idb
      ? `資料儲存：IndexedDB，交易與歷史等資料約 ${fmtBytes(i.bytes)}${i.quota ? `（瀏覽器可用空間約 ${fmtBytes(i.quota)}）` : ''}` +
        (i.failed ? '｜⚠ 有資料寫入 IndexedDB 失敗，已改存 localStorage' : '')
      : '資料儲存：localStorage（約 5 MB 上限；這個瀏覽器無法使用 IndexedDB）';
  }catch(e){ el.textContent = ''; }
}
/* ---------- 分頁 ---------- */
const TABS = ['assets', 'tx', 'hist', 'analysis', 'accounts', 'alerts', 'kline', 'all'];
let mainTab = localStorage.getItem('main_tab');
if(!TABS.includes(mainTab)) mainTab = 'assets';
function setTab(t, scroll = false){
  if(!TABS.includes(t)) return;
  mainTab = t;
  localStorage.setItem('main_tab', t);
  document.querySelectorAll('#main-tabs button').forEach(b=>{
    const on = b.dataset.tab === t;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1; // 方向鍵在分頁之間移動，Tab 鍵直接跳到內容
    if(b.dataset.tab !== 'all') b.setAttribute('aria-controls', 'pane-' + b.dataset.tab);
  });
  document.querySelectorAll('.tab-pane').forEach(p=>{ p.hidden = t !== 'all' && p.dataset.tab !== t; });
  if(t === 'accounts' || t === 'all') renderAccounts();
  if(t === 'tx' || t === 'all') renderTxMonthly(); // 隱藏時沒有畫
  if(scroll){ const nav = $('main-tabs'); if(nav.getBoundingClientRect().top < 0) nav.scrollIntoView(); }
  renderTabBadges();
}
// 有已觸發、還沒重新啟用的提醒時，在「提醒」分頁標一個點
function renderTabBadges(){
  const b = document.querySelector('#main-tabs [data-tab="alerts"]');
  if(!b) return;
  const hit = priceAlerts.some(a=>!a.active && a.triggeredAt && a.kind !== 'chg');
  b.innerHTML = '提醒' + (hit ? '<span class="tab-badge" title="有已觸發的提醒" aria-hidden="true"></span><span class="sr-only">（有已觸發的提醒）</span>' : '');
}
// 分頁的鍵盤操作：左右方向鍵、Home、End
function onTabKey(e){
  const btns = [...document.querySelectorAll('#main-tabs [role="tab"]')];
  const i = btns.indexOf(document.activeElement);
  if(i < 0) return;
  const j = e.key === 'ArrowRight' ? (i + 1) % btns.length : e.key === 'ArrowLeft' ? (i - 1 + btns.length) % btns.length
          : e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : null;
  if(j === null) return;
  e.preventDefault();
  setTab(btns[j].dataset.tab);
  btns[j].focus();
}
function initApp(){
  $('cost-method').value = costMethod;
  setTab(mainTab);
  $('main-tabs').addEventListener('click', e=>{ const b = e.target.closest('[data-tab]'); if(b) setTab(b.dataset.tab, true); });
  $('main-tabs').addEventListener('keydown', onTabKey);
  applyChartTheme();
  applyPrivacyUI();
  renderAutoUpdateUI();
  $('api-provider').value = selectedApi;
  $('auto-backup').checked = autoBackupEnabled;
  $('backup-tip').hidden = !autoBackupEnabled;
  cleanStoredHistory();
  renderPortfolioSelect();
  renderCachedPrices();
  renderFxStatus();
  renderHistoryChartAndStats();
  renderAlertForm();
  renderAlerts();
  renderTxSection();
  renderPushForm();
  initialized = true;
  fetchPrices();
  startTicker();
  autoBackupIfNeeded();
  setTimeout(ensureBtcHistory, 8000); // 晚一點再抓，避免和開頁的抓價同時打 CoinGecko 被限流
  renderSyncBtn();
  setTimeout(autoSyncTick, 1500);
  setTimeout(renderStorageInfo, 3000);

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', ()=>{ fetchPrices(); resetCountdown(); });
  window.addEventListener('offline', ()=>setPriceStatus(allCoinIds().filter(c=>lastPrices[c])));
  if('serviceWorker' in navigator && /^https?:$/.test(location.protocol)){
    navigator.serviceWorker.register('sw.js').catch(e=>console.warn('Service worker 註冊失敗', e));
  }

  // 事件
  $('newCoin').addEventListener('input', onCoinInput);
  $('newCoin').addEventListener('keydown', e=>{ if(e.key === 'Enter'){ e.preventDefault(); addCoin(); } });
  $('coin-picker').addEventListener('click', e=>{
    const item = e.target.closest('[data-id]');
    if(item) addCoinId(item.dataset.id);
    else if(e.target.closest('[data-cancel]')) hidePicker();
  });
  const assetTable = $('asset-table');
  assetTable.addEventListener('change', e=>{
    const t = e.target;
    if(!t.dataset || !t.dataset.field) return;
    updateField(t.closest('tr').dataset.coin, t.dataset.field, t.value);
  });
  assetTable.addEventListener('keydown', e=>{
    const s = e.target.closest('[data-sort]');
    if(!s || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    const k = s.dataset.sort;
    setSort(k);
    const again = assetTable.querySelector(`[data-sort="${k}"]`); // 表頭重畫過，把焦點放回同一欄
    if(again) again.focus();
  });
  assetTable.addEventListener('click', e=>{
    const s = e.target.closest('[data-sort]');
    if(s){ setSort(s.dataset.sort); return; }
    const b = e.target.closest('[data-del]');
    if(b) removeCoinById(b.closest('tr').dataset.coin);
  });
  $('sort-select').addEventListener('change', e=>{ const [k, d] = e.target.value.split(':'); setSort(k, d); });
  $('contrib-amt').addEventListener('input', ()=>renderContrib());
  $('alert-target').addEventListener('change', updateAlertFormUI);
  $('alert-cur').addEventListener('change', updateAlertFormUI);
  $('tx-filter').addEventListener('change', ()=>{ txShowAll = false; renderTxSection(); });
  $('tx-type').addEventListener('change', updateTxTypeUI);
  updateTxTypeUI();
  $('tx-note').addEventListener('keydown', e=>{ if(e.key === 'Enter'){ e.preventDefault(); submitTx(); } });
  $('tx-tag').addEventListener('keydown', e=>{ if(e.key === 'Enter'){ e.preventDefault(); submitTx(); } });
  $('tx-tax-wrap').addEventListener('toggle', renderTax);
  $('tx-tax').addEventListener('change', onTaxChange);
  $('tx-tax').addEventListener('click', e=>{ if(e.target.closest('[data-tax-csv]')) exportTaxCSV(taxYearPick(taxYears(taxItems()))); });
  $('dca-list').addEventListener('click', e=>{
    const b = e.target.closest('[data-dca-act]');
    if(!b) return;
    const id = b.closest('[data-id]').dataset.id, x = dcaPlans.find(q=>q.id === id), act = b.dataset.dcaAct;
    if(!x) return;
    if(act === 'record') recordDca(id);
    else if(act === 'skip') skipDca(id);
    else if(act === 'toggle'){ x.active = !x.active; saveDca(); renderDca(); }
    else if(act === 'del' && confirm('確定刪除這個排程？（已記錄的交易不受影響）')){ dcaPlans = dcaPlans.filter(q=>q !== x); saveDca(); removeDcaBanner(id); renderDca(); }
  });
  ['wallet-list', 'exch-list', 'acct-compare'].forEach(id=>$(id).addEventListener('click', onAccountsClick));
  $('acct-auto').addEventListener('change', e=>{
    acctAuto = e.target.checked;
    localStorage.setItem('acct_auto', acctAuto ? '1' : '0');
    if(acctAuto) refreshAccounts(false);
  });
  document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && editingTx) cancelTxEdit(); });
  $('tx-list').addEventListener('click', e=>{
    if(e.target.closest('[data-txmore]')){ txShowAll = !txShowAll; renderTxSection(); return; }
    const ed = e.target.closest('[data-txedit]');
    if(ed){ const tr = ed.closest('tr'); editTx(tr.dataset.pf, tr.dataset.tx); return; }
    const b = e.target.closest('[data-txdel]');
    if(b){ const tr = b.closest('tr'); deleteTx(tr.dataset.pf, tr.dataset.tx); }
  });
  $('tx-import-file').addEventListener('change', e=>{
    const fs = [...e.target.files];
    e.target.value = ''; // 同一個檔案可以再選一次
    if(fs.length) onImportFiles(fs);
  });
  $('tx-import-panel').addEventListener('change', onImportPanelChange);
  $('tx-summary').addEventListener('click', e=>{
    const r = e.target.closest('[data-recon]');
    if(r){ openRecon(r.dataset.recon); return; }
    const c = e.target.closest('[data-cchart]');
    if(c) openCoinChart(c.dataset.cchart);
  });
  $('tx-recon').addEventListener('input', updateReconPreview);
  $('tx-recon').addEventListener('keydown', e=>{ if(e.key === 'Enter' && e.target.tagName === 'INPUT'){ e.preventDefault(); applyRecon(); } });
  $('tx-monthly-wrap').addEventListener('toggle', renderTxMonthly);
  $('coin-chart-mode').addEventListener('click', e=>{
    const b = e.target.closest('[data-mode]');
    if(b && coinChartState){ coinChartState.mode = b.dataset.mode; renderCoinChart(); }
  });
  $('tx-import-panel').addEventListener('click', e=>{
    const b = e.target.closest('[data-imp-act]');
    if(!b) return;
    if(b.dataset.impAct === 'ok') confirmImport(); else closeImport();
  });
  $('hist-range').addEventListener('click', e=>{ const b = e.target.closest('[data-range]'); if(b) setHistView({range: Number(b.dataset.range)}); });
  $('hist-cur').addEventListener('click', e=>{ const b = e.target.closest('[data-cur]'); if(b) setHistView({cur: b.dataset.cur}); });
  $('alert-list').addEventListener('click', e=>{
    const b = e.target.closest('[data-act]');
    if(!b) return;
    const id = b.closest('.alert-item').dataset.id;
    const a = priceAlerts.find(x=>x.id === id);
    if(!a) return;
    if(b.dataset.act === 'del') priceAlerts = priceAlerts.filter(x=>x !== a);
    else { a.active = true; a.triggeredAt = null; a.hitValue = null; }
    savePriceAlerts();
    renderAlerts();
  });
}
// 主程式是讀完儲存空間後才插入的，這時 load 事件可能已經發生過
if(document.readyState === 'complete') initApp(); else window.addEventListener('load', initApp);
