// 主程式（介面、網路、儲存）。計算核心在 calc.js，由 index.html 在 IndexedDB 讀取完成後依序載入。
/* ================= 基本設定 ================= */
const HISTORY_DAYS = 1100;               // 歷史紀錄最多保留約 3 年（可從交易紀錄回推）
const COIN_LIST_TTL = 7*24*60*60*1000;   // 幣種清單每 7 天重新下載
const FX_TTL = 10*60*1000;               // 匯率快取 10 分鐘
const FX_DEFAULT = 32.0;                 // 從未成功抓過匯率時的後備值
const PIE_COLORS = ['#4682b4','#ff9800','#4caf50','#e94e4e','#9c27b0','#ffd600','#0097a7','#ff6f00','#f06292','#607d8b','#03a9f4'];

const $ = id => document.getElementById(id);
// CoinGecko 被限流後的冷卻時間（apiFetch 用）；要在開頁就呼叫的 loadCoinList 之前宣告
let cgBlockedUntil = 0;
// accounts.js 是可選載入的（見 index.html），用之前先確認
const lockReady = () => typeof LOCK !== 'undefined'; // lock.js 載入失敗時，沒啟用上鎖的人仍可使用
const acctReady = () => typeof renderAccounts === 'function';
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
// 直接存字串的敏感設定（代理網址、RPC 網址等）；上鎖保護啟用時由 STORE 加密
const loadRaw = key => STORE.handles(key) ? STORE.get(key) : localStorage.getItem(key);
function saveRaw(key, str){ if(!str) removeJSON(key); else if(STORE.handles(key)) STORE.set(key, str); else localStorage.setItem(key, str); }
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

// 隱私模式：金額與數量顯示成 •••（價格照常顯示；百分比可以選擇是否保留）
let privacyOn = localStorage.getItem('privacy_mode') === '1';
const MASK = '•••', PUSH_MASK = '****'; // 推播與 Worker 沿用 ****
let keepPct = localStorage.getItem('privacy_pct') !== '0';
const pctHidden = () => privacyOn && !keepPct;
const screenText = s => s.split(PUSH_MASK).join(MASK), pushText = s => s.split(MASK).join(PUSH_MASK);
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
  if(typeof scheduleWorkerSync === 'function') scheduleWorkerSync(); // 背景提醒的設定也跟著更新
}

// 成本計算方式（平均成本法／FIFO），所有投資組合共用；要在讀入投資組合（applyTxs）之前設定
setCostMethod(localStorage.getItem('cost_method') || 'avg');
setRewardBasis(localStorage.getItem('reward_basis') || 'zero');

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
  editTable(id, 'qty'); // 新加入的幣：直接進入編輯模式填數量
  renderAlertForm();
  renderTxSection();
  fetchPrices();
}
function removeCoinById(id){
  const p = curPf();
  if(!p) return;
  const nTx = p.txs.filter(t=>t.coin === id).length;
  if(!confirm(`確定從「${p.name}」刪除 ${getCoinDisplayName(id)}？` + (nTx ? `\n這個幣種的 ${nTx} 筆交易紀錄也會一起刪除。` : ''))) return;
  takeSnapshot(`刪除 ${coinSymbol(id)} 前`);
  const old = {idx: p.cryptos.indexOf(id), holding: p.holding[id], cost: p.cost[id], target: p.target[id], txs: p.txs, price: lastPrices[id]};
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
  const pfId = p.id;
  pushUndo(`已從「${p.name}」刪除 ${coinSymbol(id)}`, ()=>{
    const q = portfolios.find(x=>x.id === pfId);
    if(!q || q.cryptos.includes(id)) return false; // 之後又重新加入：不覆蓋
    q.cryptos.splice(Math.min(old.idx, q.cryptos.length), 0, id);
    for(const k of ['holding', 'cost', 'target']) if(old[k] !== undefined) q[k][id] = old[k];
    restoreTxs(q, old.txs, old.txs.filter(t=>t.coin === id));
    if(old.price && !lastPrices[id]){ lastPrices[id] = old.price; saveLastPrices(); }
  });
}
// 編輯模式下修改數量、均價、目標 %：去掉浮點尾數，大幅修改先確認，改完可以復原
function updateField(id, field, raw, input){
  const p = curPf();
  if(!p) return;
  if(field !== 'target' && isTxCoin(p, id)) return; // 由交易紀錄計算，不能手動改
  const key = {qty:'holding', cost:'cost', target:'target'}[field], label = {qty:'持有數量', cost:'買入均價', target:'目標 %'}[field];
  const old = p[key][id], text = String(raw).trim();
  // 延後重畫，讓 Tab 先把焦點移到下一格（重畫時會還原焦點）
  const done = v => { if(input) input.value = v ? v : ''; setTimeout(()=>renderAll(lastPrices), 0); };
  let v = text === '' ? null : parseFloat(text);
  if(v !== null && (!isFinite(v) || v < 0)){ alert(`${label}要是 0 以上的數字，已保留原本的內容。`); done(old); return; }
  if(v !== null) v = cleanNum(field === 'target' ? Math.min(v, 100) : v, field);
  if((old || 0) === (v || 0) || (old && v === cleanNum(old, field))){ done(old); return; } // 沒有實際改變
  const show = x => x ? (field === 'target' ? x + '%' : field === 'cost' ? fmtPrice(x, 'zh-TW') + ' TWD' : fmtQty(x)) : '（空白）';
  if(isBigChange(field, old, v) && !confirm(`${coinSymbol(id)} 的${label}要從 ${show(old)} 改成 ${show(v)}，變動很大，確定嗎？`)){ done(old); return; }
  if(v === null) delete p[key][id]; else p[key][id] = v;
  savePortfolios();
  done(v);
  if(field === 'qty') scheduleFetch();
  const pfId = p.id;
  pushUndo(()=>`${coinSymbol(id)} ${label}：${M(show(old))} → ${M(show(v))}`, ()=>{
    const q = portfolios.find(x=>x.id === pfId);
    if(!q || !q.cryptos.includes(id) || (field !== 'target' && isTxCoin(q, id))) return false;
    if(old === undefined) delete q[key][id]; else q[key][id] = old;
  });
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
  closeOpening();
  tableEdit = false; // 換投資組合就回到檢視模式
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
  takeSnapshot(`刪除投資組合「${p.name}」前`);
  const idx = portfolios.indexOf(p);
  portfolios = portfolios.filter(x=>x !== p);
  savePortfolios();
  switchPortfolio(portfolios[0].id); // 會重畫交易紀錄
  renderAlertForm();
  scheduleFetch();
  pushUndo(`已刪除投資組合「${p.name}」`, ()=>{
    if(portfolios.some(x=>x.id === p.id)) return false;
    portfolios.splice(Math.min(idx, portfolios.length), 0, p);
  });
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
// 來源依序：Binance 日 K（可回溯多年）→ OKX 日 K → CoinGecko（免費版只有近 365 天）。查不到的 5 分鐘後可以再試。
// 交易所代號可能撞名，拿最後一天的價格和目前價格比對，差超過 25% 就不採用。6 小時內重用。
const HIST_TTL = 6*60*60*1000, HIST_PX_MAX = 30;
const histUsdMem = loadHistPx(); // id → {from, ts, prices:{日期: usd}}
// 存一份在 IndexedDB，重新整理後 6 小時內不用重新下載；沒有 IndexedDB 時只放記憶體
function loadHistPx(){
  const out = {};
  if(STORE.handles('hist_px')) for(const [id, c] of Object.entries(loadJSON('hist_px', {}) || {})) if(c && c.prices && Date.now() - c.ts < 6*60*60*1000) out[id] = c;
  return out;
}
let histPxTimer = null;
function saveHistPx(){
  if(!STORE.handles('hist_px')) return;
  clearTimeout(histPxTimer);
  histPxTimer = setTimeout(()=>{
    const l = Object.entries(histUsdMem).filter(([id, c])=>!STABLE_IDS.has(id) && firstKey(c.prices)).sort((a, b)=>b[1].ts - a[1].ts).slice(0, HIST_PX_MAX);
    try{ saveJSON('hist_px', Object.fromEntries(l)); }catch(e){}
  }, 2000);
}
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
  if(c && c.from <= from && Date.now() - c.ts < (firstKey(c.prices) ? HIST_TTL : 5*60*1000)) return c.prices;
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
  saveHistPx();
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
  ensurePlanData().then(got=>{ if(got) checkAlerts(fresh, complete); }).catch(e=>console.warn('提醒資料', e)); // 回落的最高價與指標：另外抓，到了再檢查一次
  checkDcaDue();
  autoAnalysis(); // 分析分頁開著、又還沒算過（或持倉變了）才會計算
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
  renderTableTools();
  renderOverview(view);
  renderTable(view);
  renderSummary(view);
  renderPieChart(view);
  renderCompare(view);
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
    {t:'幣種', s:'name'}, {t:'價格 (TWD)', s:'usd'}, {t:'價格 (USD)'}, {t:'24h', s:'chg24'}, {t:'持有數量'},
    {t:'持有價值 (TWD)', s:'vTWD'}, {t:'占比'}, {t:'買入均價 (TWD)'},
    {html:`<span class="sortable" data-sort="pnl" role="button" tabindex="0">未實現損益 (TWD)${sortInd('pnl')}</span> <span class="sortable" data-sort="pnlPct" role="button" tabindex="0" title="依損益百分比排序" aria-label="依損益百分比排序">%${sortInd('pnlPct')}</span>`, sort: ['pnl', 'pnlPct']}
  ];
  const editing = view.editable && tableEdit; // 檢視模式：全部是文字，也沒有刪除按鈕
  if(view.editable) cols.push({t:'目標 %'});
  if(editing) cols.push({t:''});
  // 每個排序鍵只對應一個欄位（USD 價格、占比和旁邊的欄位順序相同，不另外排序），箭頭與 aria-sort 只會出現一個
  const ariaSort = keys => {
    if(!keys.includes(tableSort.key)) return '';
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
    `<input type="number" min="0" step="any" class="${cls}" data-field="${field}" aria-label="${esc(rowSym + ' ' + FIELD_LABEL[field])}" value="${v !== undefined && v !== null && v !== 0 ? esc(cleanNum(v, field)) : ''}">`;
  const txBadge = '<span class="tx-badge" title="由交易紀錄計算，請在下方「交易紀錄」修改">📒</span>';
  tbody.innerHTML = sortRows(view.rows).map(r=>{
    const p = view.pf;
    const fromTx = p && isTxCoin(p, r.id);
    rowSym = coinSymbol(r.id);
    // 可編輯欄位：隱私模式或由交易紀錄計算時改成純文字
    const qtyCell = !editing || fromTx || privacyOn
      ? (r.qty ? M(fmtQty(r.qty)) : '-') + (fromTx ? txBadge : '')
      : numInput('qty', p.holding[r.id]);
    const costCell = !editing || fromTx || privacyOn
      ? (r.avgCost ? M(fmtPrice(r.avgCost, 'zh-TW')) : '-') + (fromTx ? txBadge : '')
      : numInput('cost', p.cost[r.id]);
    const chg = r.chg24 === null ? '-' :
      `<span class="${signCls(r.chg24)}">${r.chg24 > 0 ? '▲' : r.chg24 < 0 ? '▼' : ''} ${Math.abs(r.chg24).toFixed(2)}%</span>`;
    const pnl = r.pnl === null ? '-' :
      `<span class="${signCls(r.pnl)}">${M(fmtSigned(r.pnl, 0))}${r.pnlPct !== null ? `（${fmtPct(r.pnlPct)}）` : ''}</span>`;
    return `<tr data-coin="${esc(r.id)}">
      <td class="coin-cell" data-label="幣種"><span class="coin-name">${esc(coinName(r.id))}</span><span class="coin-sym">${esc(coinSymbol(r.id))}</span></td>
      <td data-label="價格 (TWD)">${fmtPrice(r.twd, 'zh-TW')}</td>
      <td data-label="價格 (USD)">${fmtPrice(r.usd, 'en-US')}</td>
      <td data-label="24h">${chg}</td>
      <td data-label="持有數量">${qtyCell}</td>
      <td data-label="持有價值 (TWD)">${r.vTWD ? M(fmtMoney(r.vTWD)) : '-'}</td>
      <td data-label="占比">${r.pct ? r.pct.toFixed(2) + '%' : '-'}</td>
      <td data-label="買入均價 (TWD)">${costCell}</td>
      <td data-label="未實現損益 (TWD)">${pnl}</td>
      ${p ? `<td data-label="目標 %">${editing ? numInput('target', p.target[r.id], 'narrow') : r.target ? cleanNum(r.target, 'target') + '%' : '-'}</td>` : ''}
      ${editing ? `<td class="no-label"><button class="btn danger" data-del="1" aria-label="刪除 ${esc(coinSymbol(r.id))}">刪除</button></td>` : ''}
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
  // 總值與 24 小時變化顯示在最上方的 KPI 卡（overview.js），這裡只列成本與損益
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
  if(pctHidden()) maskChartPct(cfg);
  const cv = $(canvasId);
  if(old && old._epoch === chartEpoch && old.canvas === cv && old.config && old.config.type === cfg.type){
    const ar = old._ar;
    old._ar = cfg.options.aspectRatio;
    old.data = cfg.data;
    old.options = cfg.options;
    old.update('none');
    if(ar !== old._ar) old.resize(); // 視窗跨過手機寬度：高寬比變了要重算大小
    return old;
  }
  if(old) old.destroy();
  const c = new Chart(cv.getContext('2d'), cfg);
  c._epoch = chartEpoch;
  c._ar = cfg.options.aspectRatio;
  return c;
}
function renderPieChart(view){
  const rows = pieSlices(view); // 依幣種或依分類（insight.js）
  $('pieChart').setAttribute('aria-label', rows.length ? '資產配置圓餅圖：' + rows.slice(0, 8).map(r=>`${r.label} ${r.pct.toFixed(1)}%`).join('、') : '資產配置圓餅圖（尚無資料）');
  pieChart = drawChart(pieChart, 'pieChart', {
    type: 'pie',
    data: {
      labels: rows.map(r=>r.label),
      datasets: [{ data: rows.map(r=>r.v), backgroundColor: rows.map(r=>r.color), borderWidth: 2, borderColor: cssVar('--card') }]
    },
    options: {
      responsive: true,
      plugins: {
        legend: { position: 'bottom' },
        tooltip: {
          callbacks: {
            label: ctx => {
              const r = rows[ctx.dataIndex];
              return privacyOn ? `${r.name}：${r.pct.toFixed(1)}%` : `${r.name}：NT$ ${fmtMoney(r.v, 0)}（${r.pct.toFixed(1)}%）`;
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
            return percent >= 6 ? `${context.chart.data.labels[context.dataIndex]}\n${percent.toFixed(1)}%` : '';
          },
          align: 'end', offset: 8, textAlign: 'center' // 往外側靠，相鄰的小扇形文字才不會疊在一起；太小的看圖例
        }
      }
    },
    plugins: [ChartDataLabels]
  });
}

/* ================= 目標配置與再平衡 ================= */
function renderRebalance(view){
  const wrap = $('rebalance-wrap'), out = $('rebalance-body'), copy = $('rebal-copy');
  $('rebal-ctl').hidden = true;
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
  $('rebal-ctl').hidden = false; // 門檻等設定是固定的 HTML，重畫不會打斷輸入
  renderContrib(view);
  const plan = planOf(view), th = rebalCfg.th;
  const WHY = {ok: '維持（已在目標）', th: `維持（偏離未達 ${th}%）`, min: `維持（金額低於 NT$ ${fmtMoney(rebalCfg.min, 0)}）`, stable: '略過（穩定幣當現金）', price: '還沒有價格'};
  const n = plan.items.filter(x=>x.act !== 'hold').length;
  copy.disabled = !n;
  const body = plan.items.map(({r, tgt, dev, diff, act, why, qty})=>{
    const advice = act === 'hold' ? `<span class="muted">${WHY[why]}</span>`
      : `<b class="${act === 'buy' ? 'up' : 'down'}">${act === 'buy' ? '買入' : '賣出'}</b> ${M(qty.toLocaleString('en-US',{maximumFractionDigits:6})) + ' ' + esc(coinSymbol(r.id))}（約 NT$ ${M(fmtMoney(Math.abs(diff), 0))}）`;
    const off = Math.abs(dev) >= th && why !== 'ok';
    return `<tr><td>${esc(coinSymbol(r.id))}</td><td>${r.pct.toFixed(2)}%</td><td>${tgt}%</td><td class="${off ? 'warn' : 'muted'}">${off ? (dev > 0 ? '▲ ' : '▼ ') : ''}${(dev > 0 ? '+' : '') + dev.toFixed(2)}%</td><td>${advice}</td></tr>`;
  }).join('');
  const total = n ? `合計：賣出 NT$ ${M(fmtMoney(plan.sell, 0))}、買入 NT$ ${M(fmtMoney(plan.buy, 0))}${Math.abs(plan.net) >= 1 ? plan.net > 0 ? `，需要另外準備 NT$ ${M(fmtMoney(plan.net, 0))}（可以用現金或穩定幣，或把門檻調低讓更多幣一起調整）` : `，會剩下 NT$ ${M(fmtMoney(-plan.net, 0))}` : ''}。`
    : `所有幣種的偏離都在門檻內（或金額太小），目前不需要調整。`;
  out.innerHTML = `<div class="section-box"><div class="table-wrap"><table>
    <thead><tr><th>幣種</th><th>目前占比</th><th>目標</th><th>偏離</th><th>建議</th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <div style="margin-top:6px;">${total}</div>
    <div class="muted" style="font-size:13px;margin-top:4px;">※ 以目前價格計算，未計手續費與滑價；沒有填目標的幣種視為目標 0%。偏離達到門檻的幣才會建議買賣，並直接調整回目標比例。</div></div>`;
}

function renderContrib(view){
  view = view || lastView;
  const el = $('contrib-result');
  if(!view || $('contrib-box').hidden){ el.innerHTML = ''; return; }
  fillContribDefault(view);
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
  recordFlowEvents(); // 沒有交易紀錄的幣改過數量：記成資金進出，不算成漲跌（insight.js）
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

// mode：'twr' 扣除資金進出的報酬（預設）、'value' 資產總值（含資金進出）
let histView = Object.assign({range:180, cur:'TWD', mode:'twr'}, loadJSON('hist_view', {}));
// 舊版預設 USD，而且只要切過期間就會一起存下來：改版後第一次開頁統一改成 TWD，之後記住使用者的選擇
if(localStorage.getItem('twd_default') !== '1'){
  histView.cur = 'TWD';
  try{ saveJSON('hist_view', histView); localStorage.setItem('twd_default', '1'); }catch(e){}
}
if(![7,30,90,180,365,0].includes(histView.range)) histView.range = 180;
if(!['USD','TWD'].includes(histView.cur)) histView.cur = 'TWD';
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
    // 手動持倉照記錄過的數量變化還原當時的數量；後來移除的幣也要算
    const manualOf = p => [...new Set([...p.cryptos.filter(id=>Number(p.holding[id]) > 0), ...flowEvents.flatMap(e=>e.coins.filter(c=>c.pf === p.id).map(c=>c.id))])].filter(id=>!isTxCoin(p, id));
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
        for(const id of x.manual){ const q = manualQtyAt(flowEvents, x.p.id, id, Number(x.p.holding[id]) || 0, d), c = Number(x.p.cost[id]); if(q > 0) add(id, q, c > 0 ? q * c : null); }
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
    if(manualAll.length) notes.push(`沒有交易紀錄的 ${manualAll.map(coinSymbol).join('、')} 以目前數量計算（有記錄到的數量變化會還原）`);
    if(!use.length){ st.textContent = '沒有需要補的日子。' + (notes.length ? notes.join('；') + '。' : ''); return; }
    const over = use.filter(e=>have.has(e.date)).length;
    if(!confirm(`回推 ${use[0].date} ～ ${use[use.length - 1].date}：新增 ${use.length - over} 天${over ? `、覆蓋 ${over} 天` : ''}。` +
                `${notes.length ? '\n\n' + notes.join('\n') : ''}\n\n確定要寫入歷史紀錄嗎？`)){ st.textContent = ''; return; }
    const map = new Map(hist.map(h=>[h.date, h]));
    for(const e of use) map.set(e.date, e);
    const merged = [...map.values()].sort((a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    try{ saveJSON('asset_history', pruneHistoryByDays(merged, HISTORY_DAYS)); }
    catch(e){ st.textContent = '瀏覽器儲存空間不足，沒有寫入。'; return; }
    // 全部重算：現在有交易紀錄的幣已經由交易完整描述，補記的估計也不再需要，拿掉以免重複扣除
    if(mode === 'all' && flowEvents.length) setFlowEvents(normalizeFlowEvents(flowEvents.filter(e=>e.kind !== 'guess').map(e=>{
      const coins = e.coins.filter(c=>{ const p = portfolios.find(q=>q.id === c.pf); return !(p && isTxCoin(p, c.id)); });
      return Object.assign({}, e, {coins, twd: coins.reduce((s, c)=>s + c.twd, 0)});
    }).filter(e=>e.coins.length)));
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
  const key = [flowEvents, ...portfolios.map(p=>txStats.get(p))]; // applyTxs 每次都會換新的統計物件，事件清單每次都是新陣列
  if(inflowMemo && inflowMemo.key.length === key.length && inflowMemo.key.every((x, i)=>x === key[i])) return inflowMemo.m;
  const m = new Map();
  for(const p of portfolios) for(const s of Object.values(txStatsOf(p)))
    for(const [d, a] of s.flows) m.set(d, (m.get(d) || 0) - a);
  for(const e of flowEvents) m.set(e.date, (m.get(e.date) || 0) + e.twd); // 手動改數量、帳戶同步
  inflowMemo = {key, m};
  return m;
}

let historyChart = null;
function renderHistoryChartAndStats(){
  const isTWD = histView.cur === 'TWD', twr = histView.mode !== 'value';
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
  // 扣除資金進出後的淨值走勢（時間加權）；期初 = 1
  const tw = pts.length > 1 ? twrIndex(pts, dailyNetInflows(), isTWD) : {idx: pts.map(()=>1), flowDays: 0};
  const main = twr ? tw.idx.map(x=>(x - 1) * 100) : pts.map(p=>p.v);
  const line = (label, data, color, extra = {}) => Object.assign({label, data, borderColor: color, borderWidth: 1.5, pointRadius: 0, pointStyle: 'line', tension: .25, fill: false, spanGaps: true}, extra);
  const mainOpt = {borderWidth: 2, fill: true, backgroundColor: 'rgba(56,135,247,0.10)'};
  const datasets = [];
  if(twr){
    datasets.push(line('報酬率（已扣除資金進出）', main, cssVar('--accent'), mainOpt));
    if(base && pts.length > 1) datasets.push(line('同期間 BTC', pts.map(p=>p.btc ? (p.btc / base.btc - 1) * 100 : null), '#f7931a', {borderDash: [3,3]}));
  }else{
    datasets.push(line(`總資產（含資金進出，${histView.cur}）`, main, cssVar('--accent'), mainOpt));
    if(pts.some(p=>p.c !== null)) datasets.push(line('投入成本', pts.map(p=>p.c), cssVar('--muted'), {borderWidth: 2, borderDash: [6,4], tension: 0, spanGaps: false}));
    if(base && pts.length > 1) datasets.push(line('若期初全買 BTC', pts.map(p=>p.btc ? base.v * p.btc / base.btc : null), '#f7931a', {borderDash: [3,3]}));
  }
  // 標註資金進出：放在那天（那天沒有紀錄就放在下一個有紀錄的日子）的曲線上
  const marks = {in: new Map(), out: new Map(), ev: new Map()};
  if(pts.length > 1) for(const [d, m] of flowMarks()){
    if(d <= pts[0].date || d > pts[pts.length - 1].date) continue;
    const i = pts.findIndex(p=>p.date >= d), net = isTWD ? m.tx : m.tx / pts[i].fx;
    if(Math.abs(net) >= pts[i].v * 0.001){ const g = net > 0 ? marks.in : marks.out; g.set(i, (g.get(i) || 0) + net); }
    if(m.ev.length) marks.ev.set(i, [...(marks.ev.get(i) || []), ...m.ev]);
  }
  const amt = v => privacyOn ? MASK : `${histView.cur} ${fmtSigned(v, 0)}`;
  const addMarks = (label, map, color, style, rotation, text) => {
    if(map.size) datasets.push({label, data: pts.map((_, i)=>map.has(i) ? main[i] : null), showLine: false, pointRadius: 6, pointHoverRadius: 8, pointStyle: style, rotation,
      backgroundColor: color, borderColor: color, pointBackgroundColor: color, pointBorderColor: cssVar('--card'), pointBorderWidth: 1.5, order: -1, _text: i=>text(map.get(i))});
  };
  addMarks('投入（買入／轉入）', marks.in, cssVar('--mark-in'), 'triangle', 0, v=>`投入：${amt(v)}`);
  addMarks('提領（賣出／轉出）', marks.out, cssVar('--mark-out'), 'triangle', 180, v=>`提領：${amt(v)}`);
  addMarks('同步／手動改寫持倉', marks.ev, cssVar('--mark-ev'), 'rectRot', 0, l=>l.map(e=>{
    const pt = pts.find(p=>p.date >= e.date);
    return `${FLOW_KINDS[e.kind]}${e.coins.length ? `（${e.coins.slice(0, 4).map(c=>coinSymbol(c.id)).join('、')}${e.coins.length > 4 ? '…' : ''}）` : ''}：${amt(isTWD ? e.twd : e.twd / pt.fx)}`; }));
  document.querySelectorAll('#hist-range button').forEach(b=>setPressed(b, Number(b.dataset.range) === histView.range));
  document.querySelectorAll('#hist-cur button').forEach(b=>setPressed(b, b.dataset.cur === histView.cur));
  document.querySelectorAll('#hist-mode button').forEach(b=>setPressed(b, (b.dataset.mode === 'twr') === twr));
  $('hist-title').textContent = `${twr ? '投資報酬走勢' : '資產總值歷史走勢'} (${histView.cur})${portfolios.length > 1 ? '・所有投資組合合計' : ''}`;
  $('hist-mode-note').textContent = twr ? '已扣掉加碼、減碼和改寫持倉的影響，只看投資本身的漲跌。' : '這條線包含加碼、減碼的金額，往上跳不一定是賺錢；要看賺賠請切回「報酬率」。';

  historyChart = drawChart(historyChart, 'historyChart', {
    type: 'line',
    data: { labels: pts.map(p=>p.date), datasets },
    options: {
      aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90, // 手機版畫高一點，不然線圖會被壓扁
      interaction: { mode:'index', intersect:false },
      scales: { y: { beginAtZero: false, ticks: { display: twr || !privacyOn, callback: v => twr ? `${+v.toFixed(2)}%` : fmtMoney(v) } } },
      plugins: {
        legend: { display: datasets.length > 1, labels: { usePointStyle: true, boxHeight: 7, pointStyleWidth: 24 } },
        tooltip: { usePointStyle: true, callbacks: { label: ctx => ctx.dataset._text ? ctx.dataset._text(ctx.dataIndex)
          : `${ctx.dataset.label}：${twr ? fmtPct(ctx.parsed.y) : privacyOn ? MASK : histView.cur + ' ' + fmtMoney(ctx.parsed.y)}` } }
      }
    }
  });

  // 沒有紀錄原因、和大盤對不上的跳動：請使用者確認
  histJumps = pts.length > 1 ? detectJumps(pts, dailyNetInflows(), isTWD ? undefined : (v, p)=>v / p.fx).filter(j=>!jumpOk.includes(j.date))
    .map(j=>({date: j.date, prev: j.prev, r: j.r, twd: isTWD ? j.est : j.est * pts.find(p=>p.date === j.date).fx})) : [];
  $('hist-jumps').hidden = !histJumps.length;
  setHtml($('hist-jumps'), histJumps.length ? `<b class="warn">⚠ 有 ${histJumps.length} 天的總值突然跳動，但沒有對應的資金進出紀錄</b>
    <div class="muted" style="font-size:13px;">可能是當時改了持有數量、同步了餘額，或漏記交易；不處理的話會被算成漲跌，讓報酬率失真。</div>
    ${histJumps.slice(0, 6).map(j=>`<div class="alert-item"><div>${j.date}：和前一筆紀錄（${j.prev}）相比 <b>${fmtPct(j.r * 100)}</b><span class="muted">（估計有 ${M('NT$ ' + fmtSigned(j.twd, 0))} 不是漲跌造成）</span></div>
      <div class="actions"><button class="btn soft" data-flow-act="jump" data-date="${j.date}">是改過持倉</button><button class="btn soft" data-flow-act="jump-ok" data-date="${j.date}">是真的漲跌</button></div></div>`).join('')}
    ${histJumps.length > 1 ? `<button class="btn" data-flow-act="jump-all">全部都是改過持倉（${histJumps.length} 天）</button>` : ''}` : '');
  renderFlowList(pts.length ? pts[0].date : '');
  renderCoinContrib();

  const el = $('history-stats');
  if(!pts.length){ el.innerHTML = `${rangeTxt}尚無歷史紀錄（每天取得完整價格後會自動記錄一筆）。`; return; }
  let max = pts[0], min = pts[0];
  for(const p of pts){ if(p.v > max.v) max = p; if(p.v < min.v) min = p; }
  const first = pts[0], last = pts[pts.length-1];
  const diff = last.v - first.v;
  const pct = first.v > 0 ? diff / first.v * 100 : 0;
  const lines = [], perf = [];
  const ddTxt = m => m.dd < 0
    ? `最大回撤 <b class="down">${(m.dd * 100).toFixed(2)}%</b><span class="muted">（${pts[m.peak].date} → ${pts[m.low].date}）</span>`
    : `最大回撤 <b>0%</b>`;
  // 主要數字：扣掉期間買入、賣出、轉入轉出、改寫數量的金額，只看投資本身的漲跌（時間加權）
  if(pts.length > 1){
    const r = (tw.idx[tw.idx.length - 1] - 1) * 100;
    perf.push(`投資報酬 <b class="${signCls(r)}">${fmtPct(r)}</b>`, ddTxt(maxDrawdown(tw.idx)));
  }
  // 和 BTC 比較
  const lb = [...pts].reverse().find(p=>p.btc);
  if(base && lb && lb !== base){
    const bp = (lb.btc / base.btc - 1) * 100;
    perf.push(`同期間 BTC <b class="${signCls(bp)}">${fmtPct(bp)}</b><span class="muted" title="若 ${base.date} 全部換成 BTC，${lb.date} 的價值">（全換成 BTC 約值 ${M(fmtMoney(base.v * lb.btc / base.btc, 0))}）</span>`);
  }
  if(perf.length) lines.push(`<span class="hist-main">${rangeTxt}（已扣除資金進出）：${perf.join('｜')}</span><br><span class="muted">${first.date} → ${last.date}，${tw.flowDays ? `期間有 ${tw.flowDays} 天有資金進出` : '期間沒有資金進出紀錄'}</span>`);
  // 扣除期間加減碼後的實際損益：（期末市值 − 期末成本）−（期初市值 − 期初成本）
  const fc = pts.find(p=>p.c !== null), lc = [...pts].reverse().find(p=>p.c !== null);
  if(fc && lc && fc !== lc){
    const g = (lc.v - lc.c) - (fc.v - fc.c);
    lines.push(`扣除加減碼後損益 <b class="${signCls(g)}">${M(fmtSigned(g))}</b><span class="muted">（${fc.date} → ${lc.date}）</span>`);
  }
  // 次要數字：總值本身的變化，包含加碼、減碼
  lines.push(`<span class="hist-raw">未扣除資金進出（含加碼、減碼，僅供對照）：期間變化 ${M(fmtSigned(diff))}（${fmtPct(pct)}）｜最高 ${M(fmtMoney(max.v))}（${max.date}）｜最低 ${M(fmtMoney(min.v))}（${min.date}）` +
    `${pts.length > 1 ? `｜最大回撤 ${(maxDrawdown(pts.map(p=>p.v)).dd * 100).toFixed(2)}%` : ''}</span>`);
  const notes = [];
  if(pts.length > 1) notes.push('投資報酬用時間加權法計算，資金進出來自交易紀錄，以及沒有交易紀錄的幣被手動修改、同步餘額時的數量變化（從這版開始自動記錄）。零成本的轉入（未估價）會被當成獲利。');
  if(fc && lc && fc !== lc) notes.push('「扣除加減碼後損益」需要當天有記錄投入成本（所有持倉都有填買入均價或有交易紀錄時才會記錄）。');
  if(approx) notes.push('較早的紀錄沒有存台幣值，以目前匯率換算，僅供參考。');
  if(hasEst) notes.push('部分日子是從交易紀錄回推的（每日收盤價估算）。');
  if(notes.length) lines.push(`<span class="muted" style="font-size:13px;">※ ${notes.join('<br>※ ')}</span>`);
  el.innerHTML = lines.join('<br>');
}

/* ================= 價格提醒 ================= */
let priceAlerts = loadJSON('price_alerts', []);
priceAlerts = Array.isArray(priceAlerts) ? priceAlerts.map(normalizeAlert).filter(Boolean) : [];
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
  renderAlertTemplates();
}
const alertCurPref = () => localStorage.getItem('alert_cur') === 'USD' ? 'USD' : 'TWD';
// 配置偏離提醒不需要 ≥/≤ 和幣別
function updateAlertFormUI(){
  const drift = $('alert-target').value.startsWith('__drift:'), isTotal = $('alert-target').value === '__total';
  // 「未實現損益 %」只給總資產、「占總資產 %」只給單一幣種
  const curSel = $('alert-cur');
  for(const o of curSel.options){ o.hidden = o.value === 'PNL' ? !isTotal : o.value === 'SHARE' || o.value === 'TRAIL' ? isTotal : o.value === 'MVRV' || o.value === 'NUPL' ? !CM_ASSETS[$('alert-target').value] : false; o.disabled = o.hidden; }
  if(curSel.selectedOptions[0] && curSel.selectedOptions[0].hidden) curSel.value = alertCurPref();
  if(curSel.value === 'USD' || curSel.value === 'TWD') localStorage.setItem('alert_cur', curSel.value); // 記住上次用的幣別
  const pct = !drift && curSel.value === 'PCT';
  const op = $('alert-op'), want = pct ? 'pct' : 'abs';
  if(op.dataset.mode !== want){
    const prev = op.value;
    op.innerHTML = pct ? '<option value="up">漲幅 ≥</option><option value="down">跌幅 ≥</option><option value="abs">漲跌幅 ≥</option>'
                       : '<option value="above">≥</option><option value="below">≤</option>';
    op.dataset.mode = want;
    if([...op.options].some(o=>o.value === prev)) op.value = prev;
  }
  op.hidden = drift || curSel.value === 'TRAIL';
  $('alert-cur').hidden = drift;
  $('alert-value').placeholder = drift ? '偏離 %（例如 5）' : pct ? '% （例如 10）' : curSel.value === 'PNL' ? '%（虧損填負數，例如 -20）' : curSel.value === 'SHARE' ? '%（例如 40）' : curSel.value === 'TRAIL' ? '回落 %（例如 15）' : curSel.value === 'MVRV' ? '例如 3.5' : curSel.value === 'NUPL' ? '例如 0.75' : '數值';
  updatePlanFormUI();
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
const alertTitle = a => ({trail: '回落提醒', mvrv: '指標提醒', nupl: '指標提醒', drift: '配置提醒', share: '配置提醒', stable: '配置提醒', chg: '漲跌提醒', pnl: '損益提醒'})[a.kind] || '價格提醒';
function alertDesc(a, mask = false){
  if(isPlanKind(a.kind)) return planKindDesc(a);
  if(a.kind === 'pnl') return `總資產未實現損益 ${a.op === 'above' ? '≥' : '≤'} ${a.value}%`;
  if(a.kind === 'stable') return `穩定幣占總資產 ${a.op === 'above' ? '≥' : '≤'} ${a.value}%`;
  if(a.tpl === 'cost') return `${getCoinDisplayName(a.coin)} 價格${a.buf > 0 ? `低於買入均價 ${a.buf}%` : '跌破買入均價'}（≤ NT$ ${mask ? MASK : fmtMoney(a.value, a.value < 1 ? 8 : 2)}）`;
  if(a.kind === 'share') return `${getCoinDisplayName(a.coin)} 占總資產 ${a.op === 'above' ? '≥' : '≤'} ${a.value}%`;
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
let alertSeen = {}; // 提醒 id → 最近一次檢查 {at, cur}（只放記憶體）
function alertCurText(a, v){
  return a.kind === 'trail' ? `回落 ${v.toFixed(2)}%` : isPlanKind(a.kind) ? v.toFixed(3) : a.kind === 'chg' || a.kind === 'pnl' ? fmtPct(v) : a.kind === 'drift' || a.kind === 'share' || a.kind === 'stable' ? v.toFixed(2) + '%'
    : `${a.cur === 'USD' ? 'US$' : 'NT$'} ${privacyOn && a.kind === 'total' ? MASK : fmtMoney(v, v < 1 ? 8 : 2)}`;
}
// 清單裡的編輯／執行表單開著時不重畫清單（force 除外），免得打到一半被刷新蓋掉
function renderAlerts(force = false){
  settleExecs();
  renderTabBadges();
  const el = $('alert-list');
  renderSyncOverview();
  renderPlanBoxes();
  if(alertForm && !priceAlerts.some(a=>a.id === alertForm.id)) alertForm = null;
  const groups = groupAlerts(priceAlerts, allCoinIds());
  $('alert-group-tools').hidden = !groups.length;
  if(alertForm && !force){ refreshGroupHeads(groups); return; }
  const f = document.activeElement, key = f && el.contains(f) ? f.dataset.group : null;
  setHtml(el, groups.map(alertGroupHtml).join(''));
  if(key && !el.contains(f)){ const b = groupHead(key); if(b) b.focus({preventScroll: true}); } // 刷新後焦點留在原本的標題
}
function alertItemHtml(a){
  return `
    <div class="alert-item al-st-${alertState(a)}${a.done ? ' al-done' : ''}" data-id="${esc(a.id)}">
      <div class="al-main">${stateChip(a)}${sideChip(a.act)}${esc(alertDesc(a, privacyOn))}<br>
        <span class="${a.active || a.done ? 'muted' : 'warn'}" style="font-size:13px;">${a.done ? '已執行，不再提醒' : !a.active && !a.triggeredAt ? '已暫停' : a.active ? `監控中${alertSeen[a.id] ? `｜上次檢查 ${fmtTime(alertSeen[a.id].at)}，當時 ${alertCurText(a, alertSeen[a.id].cur)}` : ''}` :
          `已於 ${fmtTime(a.triggeredAt)} 觸發${isPlanKind(a.kind) && typeof a.hitValue === 'number' ? `（${esc(planKindDetail(a, a.hitValue))}）` : a.kind === 'chg' && a.hitValue !== undefined ? `（當時 ${fmtPct(a.hitValue)}，觸發 24 小時後自動重新啟用）` : a.kind === 'drift' && a.hitValue ? `（當時 ${esc(coinSymbol(a.hitCoin || ''))} 偏離 ${a.hitValue.toFixed(2)}%）` : (a.kind === 'pnl' || a.kind === 'share' || a.kind === 'stable') && typeof a.hitValue === 'number' ? `（當時 ${a.kind === 'pnl' ? fmtPct(a.hitValue) : a.hitValue.toFixed(2) + '%'}）` : a.hitValue ? `（當時 ${privacyOn && a.kind === 'total' ? MASK : fmtMoney(a.hitValue, 8)}）` : ''}`}</span>${alertExtraHtml(a)}</div>
      <div class="actions">
        ${alertButtonsHtml(a)}${a.active || a.done ? '' : '<button class="btn soft" data-act="reset">重新啟用</button>'}
        <button class="btn danger" data-act="del">刪除</button>
      </div>
    </div>`;
}
function addPriceAlert(){
  const target = $('alert-target').value, value = parseFloat($('alert-value').value), cur = $('alert-cur').value, coin = target.startsWith('__') ? null : target;
  const plan = readNewPlan();
  let a, after = '';
  if(target.startsWith('__drift:')){
    if(!(value > 0 && value < 100)){ alert('請輸入 0 到 100 之間的偏離百分比，例如 5'); return; }
    a = {kind: 'drift', pf: target.slice('__drift:'.length), coin: null, op: 'above', cur: '%', value};
    const pf = portfolios.find(x=>x.id === a.pf), sum = pf ? Object.values(pf.target).reduce((t, v)=>t + Number(v || 0), 0) : 0;
    if(Math.abs(sum - 100) > 0.01) after = '這個投資組合的「目標 %」合計還不是 100%，填好後才會開始檢查。';
  }else if(cur === 'PCT'){
    if(!(value > 0 && value < 1000)){ alert('請輸入合理的漲跌百分比，例如 10'); return; }
    a = {kind: 'chg', coin, op: $('alert-op').value, cur: '%', value};
  }else if(cur === 'PNL' || cur === 'SHARE'){
    const pnl = cur === 'PNL';
    if(!isFinite(value) || (!pnl && !(value > 0 && value < 100)) || (pnl && !(value > -100))){ alert(pnl ? '請輸入百分比，例如 50 或 -20' : '請輸入 0 到 100 之間的百分比，例如 40'); return; }
    a = {kind: pnl ? 'pnl' : 'share', coin: pnl ? null : coin, op: $('alert-op').value, cur: '%', value};
    if(pnl && !computeTotalsAll(lastPrices).costComplete) after = '有持倉還沒填買入均價（或沒有交易紀錄），要全部都有成本才會檢查未實現損益。';
  }else if(cur === 'TRAIL'){
    const days = parseInt($('alert-days').value, 10);
    if(!(value > 0 && value < 100)){ alert('請輸入 0 到 100 之間的回落百分比，例如 15'); return; }
    if(!(days >= 1 && days <= TRAIL_DAYS_MAX)){ alert(`回看天數請輸入 1 到 ${TRAIL_DAYS_MAX}`); return; }
    a = {kind: 'trail', coin, op: 'above', cur: '%', value, days};
  }else if(cur === 'MVRV' || cur === 'NUPL'){
    if(!isFinite(value) || (cur === 'MVRV' ? !(value > 0 && value < 100) : !(value > -20 && value < 1))){ alert(cur === 'MVRV' ? '請輸入大於 0 的 MVRV，例如 3.5' : '請輸入小於 1 的 NUPL，例如 0.75（可以是負數）'); return; }
    a = {kind: cur.toLowerCase(), coin, op: $('alert-op').value, cur: '', value};
  }else{
    if(!(value > 0)){ alert('請輸入大於 0 的數值'); return; }
    a = {kind: coin ? 'coin' : 'total', coin, op: $('alert-op').value, cur, value};
  }
  if(plan.err){ alert(plan.err); return; }
  a = Object.assign({id: Date.now().toString(36) + Math.random().toString(36).slice(2,5)}, a, {active: true, triggeredAt: null});
  setAlertPlan(a, plan, $('alert-note').value);
  priceAlerts.push(a);
  savePriceAlerts();
  $('alert-value').value = '';
  clearNewPlan();
  renderAlerts();
  $('alert-add-status').textContent = `已新增：${alertDesc(a, true)}（在下方「${alertGroupName(a.coin || ALERT_GLOBAL)}」這一組）`;
  if(isPlanKind(a.kind)) ensurePlanData();
  if(after) alert(after);
  if('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}
function checkAlerts(fresh, totalComplete){
  syncCostAlerts(); // 「跌破買入均價」的門檻跟著均價更新
  const tot = totalComplete ? computeTotalsAll(lastPrices) : null, now = Date.now(), seen = (a, cur)=>{ alertSeen[a.id] = {at: now, cur}; };
  if(priceAlerts.length) saveJSON('alert_checked', now);
  let changed = false;
  for(const a of priceAlerts){
    if(a.done) continue; // 已執行的階梯不再檢查
    if(!a.active && a.kind === 'chg' && a.triggeredAt && Date.now() - a.triggeredAt >= CHG_REARM){ a.active = true; delete a.off; changed = true; }
    if(!a.active) continue;
    let cur, hitCoin = null;
    if(isPlanKind(a.kind)){
      const s = planKindState(a, fresh);
      if(!s) continue;
      seen(a, s.cur);
      if(s.hit){
        a.active = false; a.triggeredAt = Date.now(); a.hitValue = s.cur; Object.assign(a, s.more);
        changed = true;
        notifyAlert(a, s.cur);
      }
      continue;
    }
    if(a.kind === 'chg'){
      const c = a.coin ? (fresh[a.coin] && fresh[a.coin].chg24 !== null && fresh[a.coin].chg24 !== undefined ? Number(fresh[a.coin].chg24) : null)
                       : (totalComplete ? totalChg24(fresh) : null);
      if(c === null || !isFinite(c)) continue;
      seen(a, c);
      if(a.op === 'up' ? c >= a.value : a.op === 'down' ? -c >= a.value : Math.abs(c) >= a.value){
        a.active = false; a.triggeredAt = Date.now(); a.hitValue = c;
        changed = true;
        notifyAlert(a, c);
      }
      continue;
    }
    if(a.kind === 'pnl' || a.kind === 'share' || a.kind === 'stable'){
      if(!tot || !(tot.twd > 0)) continue;
      if(a.kind === 'stable'){ cur = stableShareNow(fresh); if(cur === null) continue; }
      else if(a.kind === 'pnl'){ if(!tot.costComplete || !(tot.cost > 0)) continue; cur = pnlPct(tot.twd, tot.cost); }
      else { const p = fresh[a.coin]; if(!p) continue; cur = totalQty(a.coin) * Number(p.twd) / tot.twd * 100; }
      if(!isFinite(cur)) continue;
      seen(a, cur);
      if(a.op === 'above' ? cur >= a.value : cur <= a.value){
        a.active = false; a.triggeredAt = Date.now(); a.hitValue = cur;
        changed = true;
        notifyAlert(a, cur);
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
    seen(a, cur);
    if(a.kind === 'drift' || a.op === 'above' ? cur >= a.value : cur <= a.value){
      a.active = false; a.triggeredAt = Date.now(); a.hitValue = cur;
      if(hitCoin) a.hitCoin = hitCoin;
      changed = true;
      notifyAlert(a, cur);
    }
  }
  if(changed) savePriceAlerts();
  renderAlerts(); // 更新「上次檢查」
}
function notifyAlert(a, cur, src = '網頁', ts){
  if(src === '網頁' && a.coin && lastPrices[a.coin]) a.hitPx = {usd: Number(lastPrices[a.coin].usd), twd: Number(lastPrices[a.coin].twd)}; // 標記「已執行」時預帶
  const head = isPlanKind(a.kind) ? `${alertDesc(a)}（${planKindDetail(a, cur)}）` : a.kind === 'chg' || a.kind === 'pnl' ? `${alertDesc(a)}（目前 ${fmtPct(cur)}）` : a.kind === 'share' || a.kind === 'stable' ? `${alertDesc(a)}（目前 ${cur.toFixed(2)}%）` : a.kind === 'drift'
    ? `${alertDesc(a)}（目前 ${coinSymbol(a.hitCoin)} 偏離 ${cur.toFixed(2)}%，可以看「目標配置與再平衡建議」）`
    : `${alertDesc(a)}（目前 ${a.cur === 'USD' ? 'US$' : 'NT$'} ${fmtMoney(cur, cur < 1 ? 8 : 2)}）`;
  // 動作、備註、稅務提醒各一行；隱藏金額時數量與累計金額換成 ****
  const tax = a.act === 'sell' ? execTax() : null;
  const tail = hide => [a.act && a.coin ? '👉 ' + alertPlanText(a, hide) : '', a.note ? '📝 ' + a.note : '', tax && tax.level ? '⚠ ' + execTaxText(tax, hide) : ''].filter(Boolean).map(x=>'\n' + x).join('');
  const side = SIDE[a.act] ? `${SIDE[a.act].join('')}｜` : '';
  const secret = alertSecret(a), full = head + tail(false), safe = (secret ? alertDesc(a, true) : head) + tail(true); // 會透露總資產或均價的提醒，隱藏金額時只說條件
  const msg = privacyOn ? screenText(safe) : full;
  if('Notification' in window && Notification.permission === 'granted'){
    try{ new Notification(side + alertTitle(a), {body: msg}); }catch(e){}
  }
  addBanner('🔔 ' + side + msg);
  logEvent('alert', side + full, {mask: side + safe, src, ts});
  // 舊版 Worker 不認得「穩定幣占比」、也不會隱藏金額，改由網頁自己推播
  if(src === '網頁') pushRemote(side + alertTitle(a) + '：' + (pushMasked() ? safe : full), (a.kind === 'stable' && !(workerCfg.v >= 2)) || (isPlanKind(a.kind) && !(workerCfg.v >= 4)) || (secret && workerOldMask()));
}

/* ================= 交易紀錄 UI ================= */
let txShowAll = false;
let txQuery = {}; // 明細的搜尋條件 {text, type, src, from, to}（只放記憶體；幣種與標籤用 #tx-filter）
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
  $('tx-opening').hidden = !p || !openingCoins(p).length;
  const op = p && lastOpening(p);
  $('tx-opening-undo').hidden = !op;
  if(op) $('tx-opening-undo').textContent = `撤銷期初交易（${op.txs.length} 筆）`;
  const zeroIns = p ? p.txs.filter(t=>t.type === 'in' && !(t.price > 0)).length : 0;
  $('tx-value-ins').hidden = !zeroIns;
  $('tx-value-ins').textContent = `替零成本轉入估價（${zeroIns} 筆）`;
  const noFmv = p ? p.txs.filter(t=>t.type === 'reward' && !(t.fmv > 0)).length : 0;
  $('tx-value-rewards').hidden = !noFmv;
  $('tx-value-rewards').textContent = `替收益記錄市價（${noFmv} 筆）`;
  $('tx-type-help').hidden = !p;
  if(!$('tx-date').value) $('tx-date').value = localDateStr();
  // 幣種下拉（只能選目前投資組合裡的幣種）
  const coinSel = $('tx-coin'), prevCoin = coinSel.value;
  coinSel.innerHTML = p && p.cryptos.length
    ? p.cryptos.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}</option>`).join('')
    : '<option value="">（請先在上方新增幣種）</option>';
  if([...coinSel.options].some(o=>o.value === prevCoin)) coinSel.value = prevCoin;
  // 幣換幣的「換成」幣種
  const coin2 = $('tx-coin2'), prev2 = coin2.value;
  coin2.innerHTML = coinSel.innerHTML;
  if([...coin2.options].some(o=>o.value === prev2)) coin2.value = prev2;
  else if(coin2.options.length > 1 && coin2.value === coinSel.value) coin2.selectedIndex = 1;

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
  // 來源下拉：只列出有用到的來源
  const srcSel = $('tx-f-src'), used = {};
  for(const x of all){ const k = txSource(x.t); used[k] = (used[k] || 0) + 1; }
  if(txQuery.src && !used[txQuery.src]) txQuery.src = '';
  srcSel.innerHTML = '<option value="">全部來源</option>' + Object.keys(TX_SOURCES).filter(k=>used[k]).map(k=>`<option value="${k}">${TX_SOURCES[k]}（${used[k]} 筆）</option>`).join('');
  srcSel.value = txQuery.src || '';

  // 各幣種彙總、年度報表、對帳、單幣走勢
  renderTxSummary();
  renderTxYearly();
  renderTxMonthly();
  renderBenchSelect();
  renderDca();
  renderTagReport();
  renderTax();
  renderReportForm();
  checkRecon();
  if(coinChartState) renderCoinChart();
  renderTxList();
}
// 交易明細（新到舊），套用搜尋與篩選
function renderTxList(){
  const p = curPf(), all = (p ? [p] : portfolios).flatMap(q=>q.txs.map(t=>({t, pf:q})));
  if(!all.length){ $('tx-list').innerHTML = ''; $('tx-f-result').textContent = ''; return; }
  const list = filterTxs(all, Object.assign({pick: $('tx-filter').value}, txQuery), id=>getCoinDisplayName(id) + ' ' + coinSymbol(id)).reverse();
  const filtered = list.length !== all.length || Object.values(txQuery).some(Boolean);
  $('tx-f-clear').hidden = !filtered && $('tx-filter').value === 'all';
  const sum = k => list.filter(x=>x.t.type === k).reduce((s, x)=>s + txTotal(x.t), 0), nb = sum('buy'), ns = sum('sell');
  $('tx-f-result').textContent = !filtered ? '' : `符合 ${list.length} 筆${nb ? `｜買入合計 ${M('NT$ ' + fmtMoney(nb, 0))}` : ''}${ns ? `｜賣出合計 ${M('NT$ ' + fmtMoney(ns, 0))}` : ''}`;
  if(!list.length){ $('tx-list').innerHTML = '<div class="muted" style="margin-top:8px;">沒有符合條件的交易，可以放寬條件或按「清除條件」。</div>'; return; }
  const shown = txShowAll ? list : list.slice(0, TX_PAGE);
  const merged = !p;
  $('tx-list').innerHTML = `<div class="sub-title">交易明細</div><div class="table-wrap"><table class="tx-table">
    <thead><tr><th>日期</th>${merged ? '<th>投資組合</th>' : ''}<th>類型</th><th>幣種</th><th>數量</th><th>單價 (TWD)</th><th>手續費</th><th>總額 (TWD)</th><th>來源</th>${merged ? '' : '<th></th>'}</tr></thead>
    <tbody>${shown.map(({t, pf})=>{
      const tt = txTypeOf(t), total = txTotal(t);
      const priceTxt = t.fmv > 0 ? `<span class="muted" title="取得當天市價">${fmtPrice(t.fmv, 'zh-TW')}</span>` : !tt.price ? '-' : fmtPrice(t.price, 'zh-TW') === '-' ? '0' : fmtPrice(t.price, 'zh-TW');
      return `<tr data-pf="${esc(pf.id)}" data-tx="${esc(t.id)}"${editingTx && editingTx.txId === t.id ? ' class="tx-editing"' : ''}>
        <td data-label="日期">${esc(t.date)}</td>${merged ? `<td data-label="投資組合">${esc(pf.name)}</td>` : ''}
        <td class="tx-type-cell"><b class="${tt.cls}">${tt.label}</b>${t.link ? '<span class="tag-chip" title="幣換幣的其中一筆">兌換</span>' : ''}${t.tag ? `<span class="tag-chip">${esc(t.tag)}</span>` : ''}${t.note ? ` <span class="muted">${esc(t.note)}</span>` : ''}</td>
        <td data-label="幣種">${esc(coinSymbol(t.coin))}</td><td data-label="數量">${M(fmtQty(t.qty))}</td><td data-label="單價 (TWD)">${priceTxt}</td>
        <td data-label="手續費">${t.fee ? M(fmtMoney(t.fee)) : '-'}</td><td data-label="總額 (TWD)">${total === null ? '-' : M(fmtMoney(total, 0))}</td><td data-label="來源" class="muted tx-src">${TX_SOURCES[txSource(t)]}</td>
        ${merged ? '' : '<td class="no-label" style="white-space:nowrap;"><button class="btn soft" data-txedit="1">編輯</button> <button class="btn danger" data-txdel="1">刪除</button></td>'}</tr>`;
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
      setTxPriceFromUnit(v);
    }catch(e){ alert('查詢歷史價格失敗，請稍後再試或手動輸入。'); }
    finally{ btn.disabled = false; btn.textContent = '帶入市價'; }
    return;
  }
  const pr = id ? priceOf(lastPrices, id) : null;
  if(!pr || !pr.twd){ alert('目前沒有這個幣種的價格，請手動輸入單價。'); return; }
  setTxPriceFromUnit(pr.twd);
}
// 幣換幣的價格欄是成交總值：用付出幣種的單價 × 付出數量
function setTxPriceFromUnit(v){
  if(txFormType() !== 'swap'){ $('tx-price').value = +v.toPrecision(10); return; }
  const q = parseFloat($('tx-qty').value);
  if(!(q > 0)){ alert('請先輸入付出數量，才能算出成交總值。'); return; }
  $('tx-price').value = Math.round(v * q * 100) / 100;
}
const TX_TYPE_HELP = {
  buy:    '單價填每單位台幣價格；手續費會算進成本。',
  sell:   '賣出收入扣掉手續費，與平均成本的差額計入已實現損益。',
  in:     '從其他錢包或交易所轉入：單價填這批幣原本的每單位成本（不知道可填 0，視為零成本）。',
  reward: '空投、質押、挖礦等收益：單價可填取得當天的市價（可按「帶入市價」，也可空白）。預設以零成本加入持有；下方「收益成本」選「取得當天市價」時以市價當成本。報稅輔助會把有市價的收益列為收益所得。',
  swap:   '幣換幣：一次記成兩筆——賣出付出的幣、買入換得的幣，兩邊都用「成交總值」計價（可按「帶入市價」用付出幣種的市價估算）。手續費從賣出收入扣除。',
  out:    '轉出到不追蹤的錢包、送人等：依目前均價移走對應成本，不計損益。',
  fee:    '以幣支付的手續費（提領費、Gas 等）：數量減少，被扣掉部分的成本計為已實現損失。'
};
// 依交易類型顯示/隱藏單價、手續費欄位與說明
function txFormType(){ const v = $('tx-type').value; return v === 'swap' || TX_TYPES[v] ? v : 'buy'; }
function updateTxTypeUI(){
  const type = txFormType(), swap = type === 'swap';
  const tt = swap ? {price:true, fee:true} : TX_TYPES[type];
  const showPrice = tt.price || type === 'reward'; // 收益：價格欄是取得當天市價（可空白）
  $('tx-price').hidden = !showPrice;
  $('tx-fillprice').hidden = !showPrice;
  $('tx-fee').hidden = !tt.fee;
  $('tx-coin2').hidden = !swap;
  $('tx-qty2').hidden = !swap;
  $('tx-qty').placeholder = swap ? '付出數量' : '數量';
  $('tx-price').placeholder = swap ? '成交總值 (TWD)' : type === 'in' ? '每單位成本 (TWD)' : type === 'reward' ? '取得時單價 (TWD，可空白)' : '單價 (TWD)';
  $('tx-type-help').textContent = TX_TYPE_HELP[type];
}
function resetTxForm(){
  editingTx = null;
  $('tx-qty').value = ''; $('tx-qty2').value = ''; $('tx-price').value = ''; $('tx-fee').value = ''; $('tx-note').value = ''; $('tx-tag').value = '';
  const sw = $('tx-type').querySelector('option[value="swap"]');
  if(sw) sw.disabled = false;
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
  $('tx-price').value = TX_TYPES[t.type].price ? t.price : t.type === 'reward' && t.fmv ? t.fmv : '';
  const sw = $('tx-type').querySelector('option[value="swap"]');
  if(sw) sw.disabled = true; // 兌換只能新增；已存在的兩筆分別編輯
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
  const type = txFormType();
  if(type === 'swap'){ if(editing){ alert('編輯中不能改成兌換，請分別編輯兩筆交易。'); return; } submitSwap(p, coin, date); return; }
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
  let fmv;
  if(type === 'reward'){
    const raw = $('tx-price').value.trim();
    fmv = raw === '' ? undefined : parseFloat(raw);
    if(fmv !== undefined && !(fmv >= 0)){ alert('取得時單價不能是負數（不知道可以空白）。'); return; }
  }
  const note = $('tx-note').value.trim();
  const tag = normalizeTag($('tx-tag').value);
  const tx = normalizeTx({id: editing ? editing.id : undefined, date, coin, type, qty, price, fee, note, tag, fmv,
                           src: editing ? editing.src : undefined, batch: editing ? editing.batch : undefined,
                           link: editing ? editing.link : undefined});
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
// 幣換幣：一筆「賣出」付出的幣 + 一筆「買入」換得的幣，共用 link；兩邊都以成交總值計價
function submitSwap(p, c1, date){
  const c2 = $('tx-coin2').value;
  if(!c2 || c1 === c2){ alert('請選擇要換成的另一個幣種（付出和換得不能相同）。'); return; }
  const q1 = parseFloat($('tx-qty').value), q2 = parseFloat($('tx-qty2').value);
  if(!(q1 > 0) || !(q2 > 0)){ alert('請輸入大於 0 的付出數量與換得數量。'); return; }
  const value = parseFloat($('tx-price').value);
  if(!(value > 0)){ alert('請輸入這筆兌換的成交總值（台幣）；可以按「帶入市價」用付出幣種的市價估算。'); return; }
  const feeRaw = $('tx-fee').value.trim(), fee = feeRaw === '' ? 0 : parseFloat(feeRaw);
  if(!(fee >= 0)){ alert('手續費不能是負數'); return; }
  const note = $('tx-note').value.trim(), tag = normalizeTag($('tx-tag').value), link = newPfId();
  const sell = normalizeTx({date, coin: c1, type:'sell', qty: q1, price: value / q1, fee, note: note || `兌換成 ${coinSymbol(c2)}`, tag, link});
  const buy = normalizeTx({date, coin: c2, type:'buy', qty: q2, price: value / q2, fee: 0, note: note || `由 ${coinSymbol(c1)} 兌換`, tag, link});
  if(!sell || !buy){ alert('交易資料不正確，請檢查數量與金額。'); return; }
  const opening = [];
  for(const c of [c1, c2]) if(!p.txs.some(x=>x.coin === c)){ const o = askOpeningTx(p, c, date); if(o) opening.push(o); }
  const trial = sortTxs([...p.txs, ...opening, sell, buy]);
  const after = calcTxs(trial), before = txStatsOf(p);
  if(after[c1] && after[c1].oversell && !(before[c1] && before[c1].oversell) &&
     !confirm(`付出的 ${coinSymbol(c1)} 超過當時的持有數量（依日期計算），超出的部分會以零成本計算。確定要儲存嗎？`)) return;
  p.txs = trial;
  applyTxs(p);
  savePortfolios();
  resetTxForm();
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}
// 收益沒有取得時市價的：用當天收盤價補上（今天用即時價格）
async function valueRewards(){
  const p = curPf();
  if(!p) return;
  const list = p.txs.filter(t=>t.type === 'reward' && !(t.fmv > 0));
  if(!list.length) return;
  const btn = $('tx-value-rewards'), today = localDateStr();
  btn.disabled = true;
  let px = {};
  try{
    const past = list.filter(t=>t.date < today);
    if(past.length) px = await histTwdPrices(past.map(t=>({coin: t.coin, date: t.date})), (k, n)=>{ btn.textContent = `查詢歷史價格中…（${k}/${n}）`; });
  }catch(e){ alert('查詢歷史價格失敗，請稍後再試。'); return; }
  finally{ btn.disabled = false; renderTxSection(); }
  if(curPf() !== p) return;
  const unit = t => t.date < today ? px[t.coin + '|' + t.date] : priceOf(lastPrices, t.coin).twd;
  const ok = list.filter(t=>unit(t) > 0);
  if(!ok.length){ alert('這些收益的日期都找不到價格。'); return; }
  const lines = ok.slice(0, 12).map(t=>`${t.date} ${coinSymbol(t.coin)} ${fmtQty(t.qty)} → 每單位 ${fmtPrice(unit(t), 'zh-TW')} TWD`);
  if(!confirm(`找到 ${ok.length} 筆收益的當天市價，要記錄下來嗎？\n\n${lines.join('\n')}${ok.length > 12 ? `\n…還有 ${ok.length - 12} 筆` : ''}` +
              `${ok.length < list.length ? `\n\n另有 ${list.length - ok.length} 筆找不到價格。` : ''}\n\n記錄的市價會用在報稅輔助的收益所得；收益成本選「取得當天市價」時也會當成本。`)) return;
  for(const t of ok) t.fmv = unit(t);
  applyTxs(p);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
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
  const rm = [t];
  // 幣換幣的另一半
  const mates = t.link ? p.txs.filter(x=>x !== t && x.link === t.link) : [];
  if(mates.length && confirm(`這筆是幣換幣的其中一筆，要一起刪除另一筆嗎？\n${mates.map(x=>`${x.date} ${txTypeOf(x).label} ${fmtQty(x.qty)} ${coinSymbol(x.coin)}`).join('\n')}\n\n按「取消」只刪除這一筆。`)) rm.push(...mates);
  const orig = p.txs;
  p.txs = p.txs.filter(x=>!rm.includes(x));
  // 這個幣種的交易全刪光了：數量與均價也一起清掉（原本就是由交易算出來的）
  for(const c of new Set(rm.map(x=>x.coin))) if(!p.txs.some(x=>x.coin === c)){ delete p.holding[c]; delete p.cost[c]; }
  applyTxs(p);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  scheduleFetch();
  pushUndo(`已刪除 ${rm.length} 筆交易（${[...new Set(rm.map(x=>coinSymbol(x.coin)))].join('、')}）`, ()=>{
    const q = portfolios.find(x=>x.id === pfId);
    if(!q || rm.some(x=>!q.cryptos.includes(x.coin))) return false;
    // 刪光交易後又手動填了持倉：放回交易會蓋掉它，不復原
    if(rm.some(x=>!isTxCoin(q, x.coin) && Number(q.holding[x.coin]) > 0)) return false;
    restoreTxs(q, orig, rm);
  });
}


/* ================= 匯出 CSV ================= */
function downloadCSV(filename, rows){
  // 加 BOM，Excel 才會用 UTF-8 讀中文
  const text = '\ufeff' + rows.map(r=>r.map(csvCell).join(',')).join('\r\n');
  downloadBlob(filename, new Blob([text], {type:'text/csv;charset=utf-8'}));
}
function exportCSV(kind){
  if(!kind || !okToReveal('CSV 檔')) return;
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
    const rows = [['投資組合','日期','類型','幣種','代號','CoinGecko ID','數量','單價 (TWD)','手續費 (TWD)','總額 (TWD)','標籤','備註','來源']];
    for(const p of portfolios) for(const t of p.txs){
      rows.push([p.name, t.date, txTypeOf(t).label, coinName(t.coin), coinSymbol(t.coin), t.coin, r8(t.qty),
        txTypeOf(t).price ? r8(t.price) : null, r2(t.fee), r2(txTotal(t)), t.tag || '', t.note || '', TX_SOURCES[txSource(t)]]);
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
/* ================= 本機還原點 ================= */
// 大幅修改前自動保存投資組合、提醒、排程、錢包與設定（不含歷史走勢），存在 IndexedDB（pf_snapshots）
const SNAP_MAX = 10, SNAP_AUTO_MAX = 7; // 大幅修改前的 10 份、定期自動備份的 7 份，分開計算才不會互相擠掉
function snapshotData(){ const b = buildBackup(); delete b.asset_history; delete b.flow_events; return b; }
function takeSnapshot(reason, manual = false, auto = false){
  try{
    const list = loadJSON('pf_snapshots', []) || [];
    const data = snapshotData();
    // 和最近一份一樣就不重複保存（手動建立除外）
    if(!manual && list.length && JSON.stringify(list[0].data.portfolios) === JSON.stringify(data.portfolios)) return false;
    list.unshift({id: newPfId(), ts: Date.now(), reason: String(reason || ''), ...(auto ? {auto: true} : {}), data});
    let a = 0, n = 0;
    saveJSON('pf_snapshots', list.filter(x=>x.auto ? ++a <= SNAP_AUTO_MAX : ++n <= SNAP_MAX));
    renderSnapshots();
    renderSyncOverview();
    return true;
  }catch(e){ console.warn('建立還原點失敗', e); return false; }
}
function renderSnapshots(){
  const list = loadJSON('pf_snapshots', []) || [];
  $('snap-count').textContent = list.length ? `（${list.length}）` : '';
  if(!$('snap-wrap').open) return;
  $('snap-list').innerHTML = list.length ? list.map(x=>{
    const pfs = x.data.portfolios || [], n = pfs.reduce((t, p)=>t + (p.txs || []).length, 0);
    return `<div class="alert-item" data-snap="${esc(x.id)}"><div>${fmtTime(x.ts)}｜${esc(x.reason)}<br>
      <span class="muted" style="font-size:13px;">${pfs.length} 個投資組合、${n} 筆交易、${pfs.reduce((t, p)=>t + (p.cryptos || []).length, 0)} 個幣種</span></div>
      <div class="actions"><button class="btn soft" data-snap-act="restore">還原</button><button class="btn soft" data-snap-act="dl">下載</button><button class="btn danger" data-snap-act="del">刪除</button></div></div>`;
  }).join('') : '<div class="muted" style="font-size:13px;margin:6px 0;">還沒有還原點。</div>';
}
function onSnapClick(e){
  const b = e.target.closest('[data-snap-act]');
  if(!b) return;
  const id = b.closest('[data-snap]').dataset.snap, list = loadJSON('pf_snapshots', []) || [], x = list.find(s=>s.id === id);
  if(!x) return;
  const act = b.dataset.snapAct;
  if(act === 'dl' && lockReady() && STORE.locked()) openEncExport(x.data, `crypto_snapshot_${localDateStr(new Date(x.ts))}`);
  else if(act === 'dl') downloadBlob(`crypto_snapshot_${localDateStr(new Date(x.ts))}.json`, new Blob([JSON.stringify(x.data, null, 2)], {type: 'application/json'}));
  else if(act === 'del'){ if(confirm(`確定刪除 ${fmtTime(x.ts)}（${x.reason}）的還原點？`)){ saveJSON('pf_snapshots', list.filter(s=>s !== x)); renderSnapshots(); renderSyncOverview(); } }
  else if(act === 'restore' && confirm(`還原到 ${fmtTime(x.ts)}（${x.reason}）的資料？\n目前的投資組合、交易、提醒和排程會被取代（歷史走勢不變）；還原前會先自動保存一份目前的資料。`)){
    applyBackupData(x.data, {snapReason: '還原前'});
    markLocalChange();
    renderSnapshots();
  }
}
// API 金鑰、推播 token 不放進備份（也就不會上傳到雲端）
function buildBackup(){
  return { version: 3, portfolios, active_portfolio: activePf, asset_history: getHistory(), price_alerts: priceAlerts,
           floors, exec_log: execLog, dca_plans: dcaPlans, flow_events: flowEvents, scenarios, wallets: acctReady() ? wallets : (loadJSON('wallets', []) || []), settings: {cost_method: costMethod, reward_basis: rewardBasis, rebal: rebalCfg, coin_cats: coinCats} };
}
// 匯出成檔案時多帶日期；加密檔再加上報稅、目標、匯入欄位對應等偏好。雲端同步仍用 buildBackup，格式不變
function buildFileBackup(prefs = false){
  const p = {};
  if(prefs) for(const k of ['tax_cfg', 'goal_cfg', 'csv_maps', 'extra_coin_info']){ const v = loadJSON(k, null); if(v) p[k] = v; }
  return Object.assign(buildBackup(), {exported_at: Date.now()}, prefs ? {prefs: p} : {});
}
function applyBackupPrefs(p){
  const obj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  if(!obj(p)) return;
  if(obj(p.tax_cfg)){ for(const k of Object.keys(taxCfg)) if(['string', 'number'].includes(typeof p.tax_cfg[k])) taxCfg[k] = p.tax_cfg[k]; saveJSON('tax_cfg', taxCfg); }
  if(obj(p.goal_cfg) && Number(p.goal_cfg.target) > 0) saveJSON('goal_cfg', {target: Number(p.goal_cfg.target)});
  if(obj(p.csv_maps)) saveJSON('csv_maps', p.csv_maps);
  if(obj(p.extra_coin_info)){
    for(const c of Object.values(p.extra_coin_info)) if(obj(c) && [c.id, c.symbol, c.name].every(x=>x && typeof x === 'string')) extraCoins[c.id] = {id: c.id, symbol: c.symbol, name: c.name};
    saveJSON('extra_coin_info', extraCoins);
    setCoinList(allCoins);
  }
}
function downloadBackup(filename){
  downloadBlob(filename, new Blob([JSON.stringify(buildFileBackup(), null, 2)], {type:'application/json'}));
}
// 套用備份（匯入 JSON、雲端同步共用）；mergeHistory：歷史紀錄合併而不是取代
function applyBackupData(data, {mergeHistory = false, snapReason = '套用備份前'} = {}){
  let pfs = null;
  const valid = data && ((Array.isArray(data.portfolios) && data.portfolios.length) || (data.cryptos && data.holding));
  if(valid && snapReason) takeSnapshot(snapReason);
  // 成本法要在重算交易（normalizePortfolio）之前套用
  if(data && data.settings && COST_METHODS[data.settings.cost_method]){ setCostMethod(data.settings.cost_method); localStorage.setItem('cost_method', costMethod); $('cost-method').value = costMethod; }
  if(data && data.settings && REWARD_BASES[data.settings.reward_basis]){ setRewardBasis(data.settings.reward_basis); localStorage.setItem('reward_basis', rewardBasis); $('reward-basis').value = rewardBasis; }
  if(data && Array.isArray(data.portfolios) && data.portfolios.length) pfs = data.portfolios.map(normalizePortfolio);
  else if(data && data.cryptos && data.holding) pfs = [normalizePortfolio({id:'p1', name:'我的資產', cryptos:data.cryptos, holding:data.holding})]; // 舊版備份
  if(!pfs) return false;
  portfolios = pfs;
  applyBackupPrefs(data.prefs);
  clearUndo(); // 整份資料換掉了，之前的復原步驟不再適用
  closeOpening();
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
  // 歷史走勢一起換掉：資金進出事件跟著合併或取代；沒有帶歷史（還原點、舊備份）：數量變化記成「還原」
  if(data.asset_history){
    setFlowEvents(mergeHistory ? mergeFlowEvents(flowEvents, data.flow_events) : normalizeFlowEvents(data.flow_events));
    resetFlowBase();
  }else markFlowCause('restore');
  if(Array.isArray(data.scenarios)){ scenarios = normalizeScenarios(data.scenarios); saveJSON('scenarios', scenarios); renderScenarios(); }
  if(data.settings && data.settings.rebal){ rebalCfg = normalizeRebal(data.settings.rebal); saveJSON('rebal_cfg', rebalCfg); fillRebalForm(); }
  if(data.settings && data.settings.coin_cats && typeof data.settings.coin_cats === 'object'){ coinCats = data.settings.coin_cats; saveJSON('coin_cats', coinCats); }
  if(Array.isArray(data.price_alerts)){ priceAlerts = data.price_alerts.map(normalizeAlert).filter(Boolean); saveJSON('price_alerts', priceAlerts); }
  applyPlanBackup(data);
  if(Array.isArray(data.dca_plans)){ dcaPlans = data.dca_plans.map(normalizeDcaPlan).filter(Boolean); saveJSON('dca_plans', dcaPlans); }
  if(Array.isArray(data.wallets)){
    if(acctReady()){ wallets = data.wallets.map(normalizeWallet).filter(Boolean); saveJSON('wallets', wallets); renderAccounts(); }
    else saveJSON('wallets', data.wallets.filter(w=>w && typeof w === 'object')); // 帳戶同步沒載入：原樣保存，下次載入時再整理
  }
  renderPortfolioSelect();
  renderAll(lastPrices);
  renderHistoryChartAndStats();
  renderAlertForm(); renderAlerts();
  renderTxSection();
  fetchPrices();
  return true;
}
// 上鎖啟用時預設匯出加密檔，未加密的要另外確認
function exportData(){
  if(lockReady() && STORE.locked()){ openEncExport(); return; }
  downloadBackup('crypto_assets_backup_' + localDateStr() + '.json'); noteBackup('手動匯出');
}

// 自動備份：dest = snap（本機還原點，預設）／file（下載檔案），freq = daily／weekly／off
// 舊版只有「每日自動下載」開關（auto_backup_enabled）：原本關閉的維持關閉，其餘改成每日存本機還原點
let backupCfg = loadJSON('backup_cfg', null) || {dest: 'snap', freq: localStorage.getItem('auto_backup_enabled') === '0' ? 'off' : 'daily'};
if(!['snap', 'file'].includes(backupCfg.dest)) backupCfg.dest = 'snap';
if(!['daily', 'weekly', 'off'].includes(backupCfg.freq)) backupCfg.freq = 'daily';
function renderBackupCfg(){
  renderEncBackupTip();
  $('backup-freq').value = backupCfg.freq;
  $('backup-dest').value = backupCfg.dest;
  $('backup-dest').disabled = backupCfg.freq === 'off';
  if(backupCfg.freq !== 'off' && backupCfg.dest === 'file' && lockReady() && STORE.locked()){ $('backup-tip').textContent = '※ 上鎖保護啟用中：不會自動下載未加密的檔案，暫時改存本機還原點（已加密）。請記得偶爾按「加密匯出」。'; return; }
  const often = backupCfg.freq === 'weekly' ? '每週' : '每天';
  $('backup-tip').textContent = backupCfg.freq === 'off' ? '※ 自動備份已關閉，請記得定期按「匯出」。'
    : backupCfg.dest === 'snap' ? `※ ${often}第一次開頁時存一份本機還原點（資料有變動才存，保留最近 ${SNAP_AUTO_MAX} 份），不會下載檔案。清除瀏覽器資料時會一起消失，仍建議偶爾按「匯出」或使用雲端同步。`
    : `※ ${often}自動下載一份 crypto_assets_YYYY-MM-DD.json，請定期刪除「下載」資料夾裡的舊檔。`;
}
function setBackupCfg(patch){
  Object.assign(backupCfg, patch);
  saveJSON('backup_cfg', backupCfg);
  localStorage.removeItem('last_auto_backup_date'); // 改設定後馬上照新設定備份一次
  renderBackupCfg();
  autoBackupIfNeeded();
}
// 每天（本地日期）或每週第一次開啟頁面、或頁面跨日仍開著時執行
function autoBackupIfNeeded(){
  const today = localDateStr();
  if(!allCoinIds().length || !autoBackupDue(backupCfg.freq, localStorage.getItem('last_auto_backup_date'), today)) return;
  if(backupCfg.dest === 'file' && !(lockReady() && STORE.locked())){ downloadBackup('crypto_assets_' + today + '.json'); noteBackup('自動下載'); }
  else takeSnapshot(backupCfg.freq === 'weekly' ? '每週自動備份' : '每日自動備份', false, true);
  localStorage.setItem('last_auto_backup_date', today);
}
function importData(e){
  const file = e.target.files[0];
  if(!file) return;
  const reader = new FileReader();
  reader.onload = function(evt){
    let data;
    try{ data = JSON.parse(evt.target.result); }catch(err){ alert("匯入格式錯誤"); return; }
    if(lockReady() && LOCK.isEncBackup(data)) openEncImport(data, importBackup); else importBackup(data);
  };
  reader.readAsText(file);
  e.target.value = '';
}
function importBackup(data){
    const ok = data && ((Array.isArray(data.portfolios) && data.portfolios.length) || (data.cryptos && data.holding));
    if(!ok){ alert("匯入格式錯誤"); return; }
    if(lockReady()){ askImport(data); return; } // 頁內顯示備份日期與摘要，確認後才覆蓋
    if(!confirm('匯入會覆蓋目前所有的投資組合資料，確定要匯入嗎？')) return;
    applyBackupData(data, {snapReason: '匯入備份前'});
    markLocalChange();
}

/* ================= 雲端同步（GitHub Gist） ================= */
// 資料（同匯出的備份 JSON，加上 updatedAt）用「Gist 加密密碼」加密後，存在使用者自己的私人 Gist；沒有密碼就不上傳，雲端只會有密文。
// 目前格式見 lock.js 的 encryptGist；另外讀得懂兩種舊格式：AES-GCM-PBKDF2（200,000 次，下次上傳時換成新格式）和未加密的 JSON。
// 雲端是未加密的舊資料時：照常讀取，但提示使用者加密，使用者選擇之前不自動上傳。
// 衝突判斷：本機修改時間 local_updated_at 與雲端 updatedAt，對照上次同步時記下的 sync_state。
const SYNC_FILE = 'crypto-pie-data.json';
const localUpdatedAt = () => Number(localStorage.getItem('local_updated_at')) || 0;
function b64(u8){ let x = ''; for(let i = 0; i < u8.length; i += 0x8000) x += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(x); }
const unb64 = x => Uint8Array.from(atob(x), c=>c.charCodeAt(0));
// 交易所金鑰與舊版雲端資料用的金鑰（200,000 次）；新的雲端資料改用 LOCK.encryptGist
async function syncKey(pass, salt){
  if(!(globalThis.crypto && crypto.subtle)) throw new Error('這個瀏覽器環境不支援加密（需要 https）');
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2', salt, iterations:200000, hash:'SHA-256'}, base, {name:'AES-GCM', length:256}, false, ['encrypt', 'decrypt']);
}
// code：pass = 解不開、bad = 內容不是這個網站的資料（手動上傳時可以選擇覆蓋）；其他錯誤一律中止
const syncErr = (code, msg) => Object.assign(new Error(msg), {code});
const GIST_PASS_ERR = '解不開雲端資料：Gist 加密密碼不對，或雲端資料已損壞。這台裝置的資料沒有改變。';
function gistCryptoCheck(){
  if(!lockReady()) throw syncErr('env', '加密程式（lock.js）沒有載入，請重新整理後再試');
  if(!LOCK.supported()) throw syncErr('env', '這個瀏覽器環境不支援加密（需要 https）');
}
async function encodePayload(obj){
  if(!syncCfg.pass) throw syncErr('nopass', '還沒設定 Gist 加密密碼，沒有上傳任何資料。請填入密碼並按「儲存設定」');
  gistCryptoCheck();
  return JSON.stringify(await LOCK.encryptGist(obj, syncCfg.pass));
}
// 回傳 {data, plain}；plain：雲端這份是未加密的舊格式
async function decodePayload(text){
  let o;
  try{ o = JSON.parse(text); }catch(e){ throw syncErr('bad', '雲端內容不是有效的資料'); }
  if(!o || !o.enc){
    if(!o || !((Array.isArray(o.portfolios) && o.portfolios.length) || (o.cryptos && o.holding))) throw syncErr('bad', '雲端內容不是這個網站的資料');
    return {data: o, plain: true};
  }
  if(!syncCfg.pass) throw syncErr('nopass', '雲端資料有加密，請填入 Gist 加密密碼並按「儲存設定」');
  gistCryptoCheck();
  if(LOCK.isEncGist(o) && o.v !== 1) throw syncErr('ver', '雲端資料是較新版本的格式，請重新整理網頁後再試');
  if(!LOCK.isEncGist(o) && o.enc !== 'AES-GCM-PBKDF2') throw syncErr('bad', '雲端內容不是這個網站的同步資料');
  try{
    if(LOCK.isEncGist(o)) return {data: await LOCK.decryptGist(o, syncCfg.pass), plain: false};
    const pt = await crypto.subtle.decrypt({name:'AES-GCM', iv: unb64(o.iv)}, await syncKey(syncCfg.pass, unb64(o.salt)), unb64(o.data));
    return {data: JSON.parse(new TextDecoder().decode(pt)), plain: false};
  }catch(e){ throw syncErr('pass', GIST_PASS_ERR); }
}
async function gh(method, path, body){
  const headers = {'Authorization': 'Bearer ' + syncCfg.token, 'Accept': 'application/vnd.github+json'};
  if(body) headers['Content-Type'] = 'application/json';
  const r = await fetch('https://api.github.com' + path, {method, headers, body: body ? JSON.stringify(body) : undefined});
  if(r.status === 401) throw new Error('token 無效或已過期');
  if(r.status === 404) throw new Error('找不到這個 Gist（ID 錯誤，或 token 沒有 gist 權限）');
  if(!r.ok) throw new Error(`GitHub 回應 HTTP ${r.status}`);
  const j = await r.json();
  if(j && j.owner && j.owner.login) syncInfo.owner = String(j.owner.login); // 顯示同步到哪個帳號
  return j;
}
// 回傳 {data, plain}；雲端還沒有這個檔案時回傳 null
async function fetchRemote(){
  const g = await gh('GET', `/gists/${encodeURIComponent(syncCfg.gist)}`);
  const f = g.files && g.files[SYNC_FILE];
  let r = null;
  if(f){
    let text = f.content;
    if(f.truncated){ // 超過 1 MB 時 API 只給部分內容
      const x = await fetch(f.raw_url);
      if(!x.ok) throw new Error('下載完整內容失敗');
      text = await x.text();
    }
    r = await decodePayload(text);
  }
  const plain = !!(r && r.plain);
  if(plain !== !!syncInfo.plain) noteSync({plain});
  return r;
}
function setSyncStatus(msg, warn){
  const el = $('sync-status');
  el.textContent = msg;
  el.className = warn ? 'warn' : 'muted';
  $('sync-toggle').title = msg;
  if(/^(上傳|下載)失敗/.test(msg)) noteSync({errAt: Date.now(), err: msg});
}
function renderSyncBtn(){ $('sync-toggle').textContent = syncCfg.auto && syncCfg.token ? '☁ 自動同步中' : '☁ 雲端同步'; }
function renderSyncPassHint(){
  const v = $('sync-pass').value, s = v && lockReady() ? LOCK.strength(v) : null;
  $('sync-pass-hint').textContent = s && s.level < 3 ? '密碼強度：' + s.text : '';
  $('sync-pass-hint').className = s && s.level < 2 ? 'warn' : 'muted';
}
function toggleSyncPanel(){
  const el = $('sync-panel');
  el.hidden = !el.hidden;
  if(el.hidden) return;
  $('sync-token').value = syncCfg.token || '';
  $('sync-gist').value = syncCfg.gist || '';
  $('sync-pass').value = syncCfg.pass || '';
  $('sync-auto').checked = !!syncCfg.auto;
  renderSyncPassHint();
}
function saveSyncCfg(){
  const n = {token: $('sync-token').value.trim(), gist: $('sync-gist').value.trim().replace(/[#?].*$/, '').replace(/.*\//, ''),
             pass: $('sync-pass').value, auto: $('sync-auto').checked};
  if(n.gist !== syncCfg.gist) syncState = {}; // 換了 Gist：重新判斷新舊（只換密碼時，雲端資料的修改時間不變，不用重來）
  if(n.gist !== syncCfg.gist || n.token !== syncCfg.token){ syncInfo = {}; saveJSON('sync_info', syncInfo); } // 換了帳號或 Gist：舊的紀錄不適用
  syncCfg = n;
  syncPlainAsked = false;
  saveJSON('sync_cfg', syncCfg);
  saveJSON('sync_state', syncState);
  $('sync-gist').value = n.gist;
  renderSyncBtn();
  renderSyncOverview();
  setSyncStatus(!n.token ? '設定已儲存（沒有 token，不會同步）。' : n.pass ? '設定已儲存。' : '設定已儲存，但還沒設定 Gist 加密密碼，不會上傳。', !!n.token && !n.pass);
  if(n.auto && n.token) n.gist ? syncPull(false) : syncPush(false);
}
/* ---------- 雲端是未加密的舊資料：提示加密 ---------- */
let syncPlainAsked = false; // 自動同步時，每次開頁（或儲存設定後）只主動問一次；設定面板會一直顯示提示
const SYNC_PLAIN_PAUSED = '雲端這份資料還沒加密，已暫停自動上傳。請按「立即加密並重新上傳」。';
function askEncryptRemote(auto = false){
  if(auto && (syncPlainAsked || document.hidden || document.querySelector('dialog[open]') || document.documentElement.classList.contains('locked'))) return;
  if(!lockReady()){ setSyncStatus('加密程式（lock.js）沒有載入，請重新整理後再試。', true); return; }
  syncPlainAsked = true;
  const need = !syncCfg.pass;
  const d = pageDialog({title: '雲端這份資料還沒加密', cancel: '稍後再說',
    body: `<p>你的 Gist 裡是舊版的<b>未加密</b>資料，知道網址的人都看得到。要現在加密並重新上傳嗎？只會加密雲端那一份，內容和這台裝置的資料都不變。</p>
      <p>選「稍後再說」時雲端維持原狀，並暫停自動上傳。</p>${need ? `<p class="warn">Gist 加密密碼和網站的解鎖密碼是兩把不同的密碼。<b>忘記 Gist 加密密碼，雲端這份備份就救不回來</b>，請另外記在安全的地方。</p>${newPassHtml('Gist 加密密碼')}` : '<p class="muted">會使用你已經設定的 Gist 加密密碼。</p>'}`,
    actions: [{text: '立即加密並重新上傳', run: async dd => {
      const e = need ? newPassError(dd) : '';
      if(e) return e;
      if(syncBusy) return '正在同步，請稍候再按一次。';
      if(need){ syncCfg.pass = dlgVal(dd, 'p1'); $('sync-pass').value = syncCfg.pass; saveJSON('sync_cfg', syncCfg); renderSyncPassHint(); }
      await encryptRemote();
      setTimeout(()=>{ gistEncryptedNote(); if(syncCfg.auto) syncPull(false); }, 0);
    }}]});
  if(need) bindPassHint(d);
}
// 把雲端現有的明文換成密文（重新讀一次，避免用到舊內容）；不動本機資料。失敗時丟出錯誤，雲端維持原狀
async function encryptRemote(){
  syncBusy = true;
  try{
    const r = await fetchRemote();
    if(r && r.plain) await gh('PATCH', `/gists/${encodeURIComponent(syncCfg.gist)}`, {files: {[SYNC_FILE]: {content: await encodePayload(r.data)}}});
    setSyncStatus(`雲端資料已加密（${fmtTime(Date.now())}）。`);
    noteSync({okAt: Date.now(), kind: '加密', plain: false});
  }finally{ syncBusy = false; }
}
// Gist 會保留修改紀錄：加密之後，舊的明文版本仍然看得到，要由使用者自己刪除
function gistEncryptedNote(){
  pageDialog({title: '雲端資料已加密', cancel: '知道了',
    body: `<p>Gist 目前的內容已經是密文，其他裝置請填入同一組 Gist 加密密碼。</p>
      <p class="warn"><b>GitHub 會保留修改紀錄，之前未加密的版本仍留在<a href="https://gist.github.com/${encodeURIComponent(syncCfg.gist)}/revisions" target="_blank" rel="noopener">這個 Gist 的歷史版本</a>裡。</b></p>
      <p>要完全移除：清空「Gist ID」，按「儲存設定」再按「上傳」，會建立一個只有密文的新 Gist；把新的 Gist ID 填到其他裝置，確認都能下載後，再到 GitHub 刪除舊的 Gist。</p>`});
}
// 手動上傳，但雲端那份用目前的密碼解不開（換過密碼、忘記密碼或內容損壞）：確認後才覆蓋
function askReplaceRemote(why){
  if(!lockReady()) return;
  pageDialog({title: '要覆蓋解不開的雲端資料嗎？', danger: true,
    body: `<p>${esc(why)}</p><p><b>如果只是打錯密碼，請按「取消」</b>，改正 Gist 加密密碼後再試。</p>
      <p class="warn">如果你換了新密碼，或忘記舊密碼，可以用這台裝置的資料和目前的密碼重新加密上傳。雲端原本那一份會被取代，其他裝置還沒下載的修改會遺失。</p>`,
    actions: [{text: '用這台裝置的資料覆蓋雲端', cls: 'danger', run: ()=>{ setTimeout(()=>syncPush(true, true), 0); }}]});
}
// replace：使用者已確認要覆蓋解不開的雲端資料
async function syncPush(manual, replace = false){
  if(syncBusy) return;
  if(!syncCfg.token){ if(manual) alert('請先填入 GitHub token 並按「儲存設定」。'); return; }
  syncBusy = true;
  setSyncStatus('上傳中…');
  let after = null;
  try{
    if(!syncCfg.pass && (manual || !syncCfg.gist)) throw syncErr('nopass', '還沒設定 Gist 加密密碼，沒有上傳任何資料。請填入密碼並按「儲存設定」'); // 自動上傳先看雲端是不是未加密的舊資料，要提示而不是報錯
    let wasPlain = false;
    if(syncCfg.gist){
      // 先看雲端有沒有別台裝置的新資料，避免蓋掉；讀不到就中止，不能當成沒有資料
      let remote = null;
      try{ remote = await fetchRemote(); }
      catch(e){
        const unreadable = e.code === 'pass' || e.code === 'bad';
        if(!(unreadable && replace)){ if(unreadable && manual) after = ()=>askReplaceRemote(e.message); throw e; }
      }
      const rAt = remote ? Number(remote.data.updatedAt) || 0 : 0;
      wasPlain = !!(remote && remote.plain);
      if(rAt > (syncState.remoteAt || 0)){
        if(!manual){ after = ()=>syncPull(false); return; }
        if(!confirm(`雲端有其他裝置在 ${fmtTime(rAt)} 修改的資料，確定要用本機資料覆蓋嗎？`)){ setSyncStatus('已取消上傳。'); return; }
      }
      if(wasPlain && !manual){ setSyncStatus(SYNC_PLAIN_PAUSED, true); after = ()=>askEncryptRemote(true); return; }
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
    setSyncStatus(`已加密上傳（${fmtTime(Date.now())}）。`);
    noteSync({okAt: Date.now(), kind: '上傳', plain: false});
    if(wasPlain) after = gistEncryptedNote;
  }catch(e){ setSyncStatus('上傳失敗：' + e.message, true); }
  finally{ syncBusy = false; if(after) after(); }
}
async function syncPull(manual){
  if(syncBusy) return;
  if(!syncCfg.token || !syncCfg.gist){ if(manual) alert('請先填入 token 和 Gist ID 並按「儲存設定」（或先在另一台裝置上傳一次）。'); return; }
  syncBusy = true;
  lastPullAt = Date.now();
  setSyncStatus('檢查雲端資料中…');
  let pushAfter = false, plain = false;
  try{
    const r = await fetchRemote();
    if(!r){ setSyncStatus('雲端還沒有資料，可以先上傳。'); return; }
    const remote = r.data;
    plain = r.plain;
    const rAt = Number(remote.updatedAt) || 0;
    const localDirty = localUpdatedAt() > (syncState.lastSyncAt || 0);
    const remoteNew = rAt > (syncState.remoteAt || 0);
    if(!manual && !remoteNew){
      setSyncStatus(`已是最新（${fmtTime(Date.now())} 檢查）`);
      if(!localDirty) noteSync({okAt: Date.now(), kind: '已是最新'});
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
    if(!applyBackupData(remote, {mergeHistory: true, snapReason: '雲端同步前'})) throw new Error('雲端資料格式不對');
    localStorage.setItem('local_updated_at', String(rAt));
    syncState = {lastSyncAt: rAt, remoteAt: rAt};
    saveJSON('sync_state', syncState);
    setSyncStatus(`已從雲端更新（資料修改於 ${fmtTime(rAt)}）`);
    noteSync({okAt: Date.now(), kind: '下載'});
  }catch(e){ setSyncStatus('下載失敗：' + e.message, true); }
  finally{
    syncBusy = false;
    if(plain){ if(pushAfter) setSyncStatus(SYNC_PLAIN_PAUSED, true); askEncryptRemote(!manual); }
    else if(pushAfter) syncPush(false);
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
  if(acctReady()) autoAccountsTick();
  pushDailySummary();
  workerTick();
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
      if(priceAlerts.some(a=>!a.done && (a.active || a.kind === 'chg')) && Date.now() - lastFetchAt >= BG_INTERVAL) autoTick();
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
    ? `<span title="分頁在背景時暫停自動刷新；有啟用中的價格提醒時，背景改成每 5 分鐘檢查一次">每分鐘更新，倒數 <span id="autoupdate-timer">${autoupdateCountdown}</span> 秒</span>`
    : `<span class="warn">自動刷新已關閉</span>`;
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
  $('privacy-toggle').textContent = privacyOn ? '🙈 顯示金額' : '👁 隱藏金額';
  setPressed($('privacy-toggle'), privacyOn);
  $('report-mask').checked = privacyOn; // 報表預設跟著隱私模式
  renderPushMaskNote();
  document.body.classList.toggle('privacy', privacyOn); // 金額輸入框（.money）用樣式遮起來
  document.body.classList.toggle('privacy-pct', pctHidden());
  $('privacy-pct').checked = keepPct;
  watchPct();
}
function setKeepPct(on){
  keepPct = !!on;
  localStorage.setItem('privacy_pct', keepPct ? '1' : '0');
  if(privacyOn) refreshPrivacy(); else applyPrivacyUI();
}
function togglePrivacy(){
  privacyOn = !privacyOn;
  localStorage.setItem('privacy_mode', privacyOn ? '1' : '0');
  refreshPrivacy();
}
function refreshPrivacy(){
  applyPrivacyUI();
  hideToast(); // 提示裡可能有數量
  renderAll(lastPrices);
  renderHistoryChartAndStats();
  renderAlerts();
  renderTxSection();
  if(acctReady()) renderAccounts();
  if(btState) renderBacktestChart();
  updateDcaForm();
  scheduleWorkerSync(); // 推播要不要隱藏金額可能跟著改變
  if(goalState) runGoal(); // 重畫遮蔽／取消遮蔽的金額
  renderScenarios();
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
  if(goalState) renderGoalChart();
}

/* ================= 成本計算方式 ================= */
function changeRewardBasis(b){
  setRewardBasis(b);
  localStorage.setItem('reward_basis', rewardBasis);
  portfolios.forEach(applyTxs);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  renderHistoryChartAndStats();
}
function changeCostMethod(m){
  setCostMethod(m);
  localStorage.setItem('cost_method', costMethod);
  portfolios.forEach(applyTxs); // 重算所有持倉的均價與已實現損益
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  renderHistoryChartAndStats();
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
let allOpen = false; // 「目錄」分頁裡是否把所有內容攤開成一頁
const tabOn = t => mainTab === t || (mainTab === 'all' && allOpen); // 這個分頁的內容目前看得到
let mainTab = 'assets'; // 進站一律從資產總覽開始；main_tab 只給滑動切換判斷目前分頁
// 手機：在內容區左右滑動切換分頁（表格、圖表、輸入框、K 線裡的滑動不算）
function initSwipeTabs(){
  let sx = 0, sy = 0, ok = false;
  document.addEventListener('touchstart', e=>{
    const t = e.touches[0], el = e.target;
    ok = e.touches.length === 1 && !el.closest('.table-wrap, canvas, iframe, input, select, textarea, .tabs, .kline-block, #coin-picker');
    sx = t.clientX; sy = t.clientY;
  }, {passive: true});
  document.addEventListener('touchend', e=>{
    if(!ok) return;
    ok = false;
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if(Math.abs(dx) < 90 || Math.abs(dy) > Math.abs(dx) * 0.5) return;
    const list = TABS.filter(x=>x !== 'all'), i = list.indexOf(localStorage.getItem('main_tab') || 'assets');
    if(i < 0) return;
    const next = list[i + (dx < 0 ? 1 : -1)];
    if(next) setTab(next, true);
  }, {passive: true});
}
function setTab(t, scroll = false){
  if(!TABS.includes(t)) return;
  if(mainTab !== t) maskSecrets();
  mainTab = t;
  localStorage.setItem('main_tab', t);
  document.querySelectorAll('#main-tabs button').forEach(b=>{
    const on = b.dataset.tab === t;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1; // 方向鍵在分頁之間移動，Tab 鍵直接跳到內容
    b.setAttribute('aria-controls', b.dataset.tab === 'all' ? 'toc' : 'pane-' + b.dataset.tab);
  });
  document.querySelectorAll('.tab-pane').forEach(p=>{ p.hidden = !tabOn(p.dataset.tab); });
  $('toc').hidden = t !== 'all';
  document.body.classList.toggle('all-open', t === 'all' && allOpen); // 顯示「↑ 目錄」按鈕
  if(t === 'all') renderToc();
  if(tabOn('accounts') && acctReady()) renderAccounts();
  if(tabOn('analysis') && initialized) autoAnalysis(true); // 進入分頁就用目前參數計算
  if(tabOn('hist') && initialized) renderCoinContrib();
  if(tabOn('tx')) renderTxMonthly(); // 隱藏時沒有畫
  if(tabOn('kline') && initialized) renderAllKlines(); // K 線與小圖牆看得到才載入
  if(scroll){ const nav = $('main-tabs'); if(nav.getBoundingClientRect().top < 0) nav.scrollIntoView(); }
  const cur = document.querySelector(`#main-tabs [data-tab="${t}"]`);
  if(cur && cur.scrollIntoView) cur.scrollIntoView({block: 'nearest', inline: 'nearest'}); // 手機上分頁列可以橫向捲動
  renderTabBadges();
}
// 有已觸發、還沒重新啟用的提醒時，在「提醒」分頁標一個點
function renderTabBadges(){
  const b = document.querySelector('#main-tabs [data-tab="alerts"]');
  if(!b) return;
  const hit = priceAlerts.some(alertPending);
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
  markStaticPct(); // 要在畫出任何資料之前
  $('cost-method').value = costMethod;
  $('reward-basis').value = rewardBasis;
  setTab(mainTab);
  $('main-tabs').addEventListener('click', e=>{ const b = e.target.closest('[data-tab]'); if(b) setTab(b.dataset.tab, true); });
  $('main-tabs').addEventListener('keydown', onTabKey);
  applyChartTheme();
  applyPrivacyUI();
  renderAutoUpdateUI();
  $('api-provider').value = selectedApi;
  renderBackupCfg();
  $('alert-cur').value = alertCurPref();
  setAnalysisCur(analysisCur);
  cleanStoredHistory();
  renderPortfolioSelect();
  renderCachedPrices();
  renderFxStatus();
  renderHistoryChartAndStats();
  renderAlertForm();
  renderAlerts();
  renderTxSection();
  renderPushForm();
  renderSnapshots();
  $('snap-wrap').addEventListener('toggle', renderSnapshots);
  $('snap-list').addEventListener('click', onSnapClick);
  renderWorkerForm();
  initOverview();
  if(lockReady()) initLock(); else { $('lock-btn').hidden = true; $('lock-panel').hidden = true; }
  $('privacy-pct').addEventListener('change', e=>setKeepPct(e.target.checked));
  initInsight();
  initPlan();
  initAnalysis();
  initKline();
  if(workerOn()) setTimeout(workerTick, 3000);
  initialized = true;
  fetchPrices();
  startTicker();
  autoBackupIfNeeded();
  setTimeout(ensureBtcHistory, 8000); // 晚一點再抓，避免和開頁的抓價同時打 CoinGecko 被限流
  renderSyncBtn();
  setTimeout(autoSyncTick, 1500);
  setTimeout(renderStorageInfo, 3000);

  document.addEventListener('visibilitychange', onVisibilityChange);
  // 旋轉手機或縮放視窗跨過手機寬度時，圖表換成對應的高寬比
  window.matchMedia('(max-width:699.98px)').addEventListener('change', ()=>{
    renderHistoryChartAndStats();
    if(coinChartState) renderCoinChart();
    renderTxMonthly(); renderBacktestChart(); renderGoalChart();
  });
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
    updateField(t.closest('tr').dataset.coin, t.dataset.field, t.value, t);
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
  $('contrib-amt').addEventListener('input', onContribInput);
  $('alert-target').addEventListener('change', updateAlertFormUI);
  $('alert-cur').addEventListener('change', updateAlertFormUI);
  $('tx-filter').addEventListener('change', ()=>{ txShowAll = false; renderTxList(); });
  const onTxQuery = ()=>{ txQuery = {text: $('tx-f-text').value.trim(), type: $('tx-f-type').value, src: $('tx-f-src').value, from: $('tx-f-from').value, to: $('tx-f-to').value}; txShowAll = false; renderTxList(); };
  for(const id of ['tx-f-type', 'tx-f-src', 'tx-f-from', 'tx-f-to']) $(id).addEventListener('change', onTxQuery);
  let txTimer = null;
  $('tx-f-text').addEventListener('input', ()=>{ clearTimeout(txTimer); txTimer = setTimeout(onTxQuery, 200); });
  $('tx-f-clear').addEventListener('click', ()=>{
    for(const id of ['tx-f-text', 'tx-f-type', 'tx-f-src', 'tx-f-from', 'tx-f-to']) $(id).value = '';
    $('tx-filter').value = 'all'; onTxQuery();
  });
  for(const id of ['dca-freq', 'dca-day', 'dca-wd', 'dca-every', 'dca-amt', 'dca-start']) $(id).addEventListener('input', updateDcaForm);
  updateDcaForm();
  for(const id of ['push-mask', 'push-alerts', 'push-daily']) $(id).addEventListener('change', renderPushMaskNote);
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
    else if(act === 'catchup') recordDcaMissed(id);
    else if(act === 'skipmissed') skipDcaMissed(id);
    else if(act === 'toggle'){ x.active = !x.active; saveDca(); renderDca(); }
    else if(act === 'del' && confirm('確定刪除這個排程？（已記錄的交易不受影響）')){ dcaPlans = dcaPlans.filter(q=>q !== x); saveDca(); removeDcaBanner(id); renderDca(); }
  });
  if(acctReady()){
    ['wallet-list', 'exch-list', 'acct-compare', 'acct-preview'].forEach(id=>$(id).addEventListener('click', onAccountsClick));
    $('acct-preview').addEventListener('change', onAcctPreviewChange);
    $('acct-auto').addEventListener('change', e=>{
      acctAuto = e.target.checked;
      localStorage.setItem('acct_auto', acctAuto ? '1' : '0');
      if(acctAuto) refreshAccounts(false);
    });
  }else{
    $('pane-accounts').innerHTML = '<div class="section"><div class="section-box warn">帳戶同步功能的程式檔（accounts.js）沒有載入成功，可能是網路問題，或被防毒軟體誤判攔截（它會查詢鏈上錢包與交易所餘額）。其他功能不受影響；重新整理或把這個網站加入防毒軟體的例外後再試。</div></div>';
  }
  document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && editingTx) cancelTxEdit(); });
  initSwipeTabs();
  $('tx-list').addEventListener('click', e=>{
    if(e.target.closest('[data-txmore]')){ txShowAll = !txShowAll; renderTxList(); return; }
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
    if(b.dataset.impAct === 'ok') confirmImport(); else if(b.dataset.impAct === 'map-ok') confirmMapping(); else if(b.dataset.impAct === 'remap') remapImport(); else if(b.dataset.impAct === 'rows'){ impState.rowsN += 200; renderImportPanel(); } else closeImport();
  });
  $('hist-range').addEventListener('click', e=>{ const b = e.target.closest('[data-range]'); if(b) setHistView({range: Number(b.dataset.range)}); });
  $('hist-cur').addEventListener('click', e=>{ const b = e.target.closest('[data-cur]'); if(b) setHistView({cur: b.dataset.cur}); });
  $('alert-list').addEventListener('click', e=>{
    const g = e.target.closest('[data-group]');
    if(g){ setAlertGroups([g.dataset.group], g.getAttribute('aria-expanded') !== 'true'); return; }
    const b = e.target.closest('[data-act]');
    if(!b) return;
    const id = b.closest('.alert-item').dataset.id;
    const a = priceAlerts.find(x=>x.id === id);
    if(!a) return;
    if(b.dataset.act === 'del'){ priceAlerts = priceAlerts.filter(x=>x !== a); if(alertForm && alertForm.id === id) alertForm = null; }
    else if(b.dataset.act !== 'reset'){ onAlertPlanClick(b.dataset.act, a); return; }
    else { delete a.off; a.active = true; a.triggeredAt = null; a.hitValue = null; a.armedAt = Date.now(); } // armedAt：Worker 依此判斷重新啟用
    savePriceAlerts();
    renderAlerts();
  });
  if(lockReady()) applyPendingImport();
}
