// 帳戶同步（鏈上錢包、交易所唯讀 API）。這個檔案是「可選載入」：載入失敗（例如被防毒軟體誤判攔截）時
// 其他功能照常運作，只有帳戶同步分頁不能用。其他檔案引用這裡的東西前要先檢查 acctReady()。
/* ================= 交易所 API 與鏈上餘額 ================= */
const toHex = u8 => Array.from(u8, b=>b.toString(16).padStart(2, '0')).join('');
function toB64(u8){ let x = ''; for(let i = 0; i < u8.length; i++) x += String.fromCharCode(u8[i]); return btoa(x); }
async function hmacSha256(secret, msg){
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
// OKX：base64(HMAC-SHA256(timestamp + method + requestPath + body))
async function okxSign(secret, ts, method, path, body = ''){ return toB64(await hmacSha256(secret, ts + method.toUpperCase() + path + body)); }
// Binance：hex(HMAC-SHA256(query string))
async function binanceSign(secret, query){ return toHex(await hmacSha256(secret, query)); }
// 回傳 {代號: 數量}（合計各帳戶），數量 ≤ 0 的略過
function addBal(out, sym, v){ sym = String(sym || '').toUpperCase(); v = Number(v); if(sym && v > 0) out[sym] = (out[sym] || 0) + v; return out; }
// OKX：交易帳戶 /api/v5/account/balance、資金帳戶 /api/v5/asset/balances、活期簡單賺幣 /api/v5/finance/savings/balance
function parseOkxBalances({trading, funding, savings} = {}){
  const out = {};
  for(const a of (trading && trading.data) || []) for(const d of a.details || []) addBal(out, d.ccy, d.cashBal !== undefined ? d.cashBal : d.eq);
  for(const d of (funding && funding.data) || []) addBal(out, d.ccy, d.bal);
  for(const d of (savings && savings.data) || []) addBal(out, d.ccy, d.amt);
  return out;
}
// Binance：現貨 /api/v3/account（free + locked）、資金帳戶 /sapi/v1/asset/get-funding-asset、活期理財 /sapi/v1/simple-earn/flexible/position
function parseBinanceBalances({spot, funding, earn} = {}){
  const out = {};
  for(const b of (spot && spot.balances) || []) addBal(out, b.asset, Number(b.free) + Number(b.locked));
  for(const b of Array.isArray(funding) ? funding : []) addBal(out, b.asset, Number(b.free) + Number(b.locked || 0) + Number(b.freeze || 0));
  for(const r of (earn && earn.rows) || []) addBal(out, r.asset, r.totalAmount);
  // Binance 理財的代號有時是 LD 開頭（LDBTC = 活期 BTC）
  for(const k of Object.keys(out)) if(/^LD[A-Z0-9]{2,}$/.test(k) && !['LDO'].includes(k)){ addBal(out, k.slice(2), out[k]); delete out[k]; }
  return out;
}
// 鏈上餘額
// evm：用 JSON-RPC 查原生幣與 ERC-20 代幣（tokens 為內建，錢包還可以加自訂代幣）；tron：TronGrid 查 TRX 與 TRC-20
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const tk = (sym, coin, addr, dec) => ({sym, coin, addr, dec});
const USDT = 'tether', USDC = 'usd-coin';
const WALLET_CHAINS = {
  btc: {label: 'Bitcoin', coin: 'bitcoin', sym: 'BTC', re: /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/},
  eth: {label: 'Ethereum', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
        rpc: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'],
        tokens: [tk('USDT', USDT, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 6), tk('USDC', USDC, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6)]},
  arb: {label: 'Arbitrum One', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
        rpc: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc'],
        tokens: [tk('USDT', USDT, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6), tk('USDC', USDC, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6)]},
  base: {label: 'Base', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
         rpc: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'],
         tokens: [tk('USDC', USDC, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6)]},
  bsc: {label: 'BNB Smart Chain', coin: 'binancecoin', sym: 'BNB', re: EVM_RE, evm: true,
        rpc: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'],
        tokens: [tk('USDT', USDT, '0x55d398326f99059fF775485246999027B3197955', 18), tk('USDC', USDC, '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18)]},
  polygon: {label: 'Polygon', coin: 'polygon-ecosystem-token', sym: 'POL', re: EVM_RE, evm: true,
            rpc: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
            tokens: [tk('USDT', USDT, '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 6), tk('USDC', USDC, '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 6)]},
  sol: {label: 'Solana', coin: 'solana', sym: 'SOL', re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/},
  tron: {label: 'TRON', coin: 'tron', sym: 'TRX', re: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
         tokens: [tk('USDT', USDT, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 6)]}
};
const EVM_CHAINS = Object.keys(WALLET_CHAINS).filter(k=>WALLET_CHAINS[k].evm);
function walletAddrOk(chain, addr){
  if(chain === 'evm') return EVM_RE.test(String(addr || '').trim());
  const c = WALLET_CHAINS[chain]; return !!c && c.re.test(String(addr || '').trim());
}
// 自訂 ERC-20 代幣：{addr 合約, coin CoinGecko ID, dec 小數位數, sym}
function normalizeToken(t){
  if(!t || !EVM_RE.test(t.addr) || !t.coin) return null;
  const dec = Math.round(Number(t.dec));
  if(!(dec >= 0 && dec <= 36)) return null;
  return {addr: t.addr, coin: String(t.coin), dec, sym: String(t.sym || '').slice(0, 15)};
}
// 十六進位整數（wei 等最小單位）→ 數量
function hexToUnits(hex, dec){
  if(typeof hex !== 'string' || !/^0x[0-9a-f]*$/i.test(hex)) return null;
  const w = BigInt(hex === '0x' ? '0x0' : hex), unit = 10n ** BigInt(dec);
  return Number(w / unit) + Number(w % unit) / Number(unit);
}
// 十進位字串（TRC-20 的 amount）→ 數量
function decStrToUnits(str, dec){
  if(!/^\d+$/.test(String(str))) return null;
  const w = BigInt(str), unit = 10n ** BigInt(dec);
  return Number(w / unit) + Number(w % unit) / Number(unit);
}
// ERC-20 balanceOf(address) 的 calldata
const erc20BalData = addr => '0x70a08231' + addr.slice(2).toLowerCase().padStart(64, '0');
// EVM 批次 JSON-RPC：第 0 個是原生幣餘額，之後依序是各代幣的 balanceOf
function evmBalanceBatch(addr, tokens){
  return [{jsonrpc: '2.0', id: 0, method: 'eth_getBalance', params: [addr, 'latest']},
          ...tokens.map((t, i)=>({jsonrpc: '2.0', id: i + 1, method: 'eth_call', params: [{to: t.addr, data: erc20BalData(addr)}, 'latest']}))];
}
// 解析批次回應 → {CoinGecko ID: 數量}；原生幣一定列出（可能是 0），代幣只列有餘額的；原生幣查詢失敗回傳 null
function parseEvmBatch(res, chain, tokens){
  if(!Array.isArray(res)) return null;
  const by = new Map(res.map(r=>[r && r.id, r]));
  const native = by.get(0) && hexToUnits(by.get(0).result, 18);
  if(native === null || native === undefined) return null;
  const out = {[WALLET_CHAINS[chain].coin]: native};
  tokens.forEach((t, i)=>{
    const r = by.get(i + 1), v = r && !r.error ? hexToUnits(r.result, t.dec) : null;
    if(v > 0) out[t.coin] = (out[t.coin] || 0) + v;
  });
  return out;
}
// TronGrid /v1/accounts/{addr}：{data:[{balance: sun, trc20:[{合約: 數量字串}]}]}；沒啟用的帳戶 data 是空陣列
function parseTronAccount(j, tokens){
  if(!j || !Array.isArray(j.data)) return null;
  const a = j.data[0] || {}, out = {tron: (Number(a.balance) || 0) / 1e6};
  const trc = Object.assign({}, ...(a.trc20 || []));
  for(const t of tokens){ const v = trc[t.addr] !== undefined ? decStrToUnits(trc[t.addr], t.dec) : null; if(v > 0) out[t.coin] = (out[t.coin] || 0) + v; }
  return out;
}
// mempool.space /api/address/{addr}：已確認 + 未確認，單位 sat
function parseMempoolAddr(j){
  if(!j || !j.chain_stats) return null;
  const c = j.chain_stats, m = j.mempool_stats || {};
  return ((c.funded_txo_sum - c.spent_txo_sum) + ((m.funded_txo_sum || 0) - (m.spent_txo_sum || 0))) / 1e8;
}
// JSON-RPC eth_getBalance 的十六進位 wei → ETH
function weiHexToEth(hex){ return hexToUnits(hex, 18); }
// Solana getBalance：{result: {value: lamports}}
function lamportsToSol(j){ const v = j && j.result && j.result.value; return typeof v === 'number' ? v / 1e9 : null; }

/* ================= 帳戶同步 UI ================= */
// 帳戶同步：鏈上錢包地址與交易所唯讀 API 的餘額查詢、比對與套用。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

/* ================= 帳戶同步：鏈上地址、交易所唯讀 API ================= */
function normalizeWallet(w){
  if(!w || !WALLET_CHAINS[w.chain] || !walletAddrOk(w.chain, w.addr)) return null;
  const o = {id: w.id ? String(w.id) : newPfId(), chain: w.chain, addr: String(w.addr).trim(), label: String(w.label || '').slice(0, 30), pfId: String(w.pfId || '')};
  const tokens = WALLET_CHAINS[w.chain].evm && Array.isArray(w.tokens) ? w.tokens.map(normalizeToken).filter(Boolean) : [];
  if(tokens.length) o.tokens = tokens; // 自訂 ERC-20 代幣
  return o;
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
// 回傳 {CoinGecko ID: 數量}
async function fetchWalletBalance(w){
  const ch = WALLET_CHAINS[w.chain];
  if(ch.evm){
    const tokens = [...ch.tokens, ...(w.tokens || [])];
    const out = parseEvmBatch(await postJson(ch.rpc, evmBalanceBatch(w.addr, tokens)), w.chain, tokens);
    if(!out) throw new Error('回應格式不對');
    return out;
  }
  if(w.chain === 'tron'){
    const r = await apiFetch(`https://api.trongrid.io/v1/accounts/${encodeURIComponent(w.addr)}`, {retries: 1});
    if(!r.ok) throw new Error(`TronGrid 回應 HTTP ${r.status}`);
    const out = parseTronAccount(await r.json(), ch.tokens);
    if(!out) throw new Error('回應格式不對');
    return out;
  }
  let v = null;
  if(w.chain === 'btc'){
    const r = await apiFetch(`https://mempool.space/api/address/${encodeURIComponent(w.addr)}`, {retries: 1});
    if(!r.ok) throw new Error(`mempool.space 回應 HTTP ${r.status}`);
    v = parseMempoolAddr(await r.json());
  }else if(w.chain === 'sol'){
    v = lamportsToSol(await postJson(['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'],
      {jsonrpc: '2.0', id: 1, method: 'getBalance', params: [w.addr]}));
  }
  if(v === null || !isFinite(v) || v < 0) throw new Error('回應格式不對');
  return {[ch.coin]: v};
}
// 自訂代幣：查合約的 decimals()
async function fetchTokenDecimals(chain, addr){
  const j = await postJson(WALLET_CHAINS[chain].rpc, {jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{to: addr, data: '0x313ce567'}, 'latest']});
  const d = hexToUnits(j.result, 0);
  if(!(d >= 0 && d <= 36) || j.result === '0x') throw new Error('這個合約沒有回傳 decimals，可能不是這條鏈上的 ERC-20 代幣');
  return d;
}
async function addWalletToken(id){
  const w = wallets.find(x=>x.id === id);
  if(!w || !WALLET_CHAINS[w.chain].evm) return;
  const addr = (prompt(`在 ${WALLET_CHAINS[w.chain].label} 上要追蹤的代幣合約地址（0x 開頭）：`) || '').trim();
  if(!addr) return;
  if(!EVM_RE.test(addr)){ alert('合約地址格式不對。'); return; }
  if([...WALLET_CHAINS[w.chain].tokens, ...(w.tokens || [])].some(t=>t.addr.toLowerCase() === addr.toLowerCase())){ alert('這個代幣已經在追蹤了。'); return; }
  const q = (prompt('這個代幣的代號或 CoinGecko ID（例如 LINK 或 chainlink），用來對應價格：') || '').trim();
  if(!q) return;
  let coin = coinById.has(q.toLowerCase()) ? q.toLowerCase() : null;
  if(!coin){
    await coinListReady;
    const m = await resolveImportSymbols([q.toUpperCase()], acctPfOf(w) || portfolios[0]);
    coin = m[q.toUpperCase()] && m[q.toUpperCase()].id;
  }
  if(!coin){ alert(`找不到「${q}」對應的幣種，請改填 CoinGecko ID。`); return; }
  let dec;
  try{ dec = await fetchTokenDecimals(w.chain, addr); }catch(e){ alert('查詢代幣資訊失敗：' + e.message); return; }
  if(!confirm(`新增代幣：${getCoinDisplayName(coin)}\n合約 ${addr}\n小數位數 ${dec}\n\n要追蹤嗎？`)) return;
  w.tokens = [...(w.tokens || []), normalizeToken({addr, coin, dec, sym: coinSymbol(coin)})];
  saveWallets();
  renderAccounts();
  refreshAccounts(false);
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
      try{ acctBal[w.id] = {ts: Date.now(), ids: await fetchWalletBalance(w)}; }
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
  for(const w of wallets) add(w, w.label ? `${w.label}${WALLET_CHAINS[w.chain].evm && w.chain !== 'eth' ? `（${WALLET_CHAINS[w.chain].label}）` : ''}` : `${WALLET_CHAINS[w.chain].label} ${shortAddr(w.addr)}`);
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
      if(one) parts.push(Object.entries(b.ids).sort((x, y)=>(x[0] === one ? -1 : y[0] === one ? 1 : 0))
        .map(([id, q])=>`<b>${M(fmtQty(+q.toPrecision(12)))}</b> ${esc(id === one ? WALLET_CHAINS[src.chain].sym : coinSymbol(id))}`).join('、'));
      else parts.push(`${Object.keys(b.ids).length} 種幣${b.unk && Object.keys(b.unk).length ? `，${Object.keys(b.unk).length} 種無法對應（${esc(Object.keys(b.unk).slice(0, 6).join('、'))}）` : ''}`);
      parts.push(`<span class="muted">${fmtTime(b.ts)}</span>`);
    }
    if(b.err && (!b.ts || b.errTs > b.ts)) parts.push(`<span class="warn">⚠ ${esc(b.err)}</span>`);
    return parts.join(' ');
  };
  const pfName = src => { const p = acctPfOf(src); return p ? esc(p.name) : '<span class="warn">投資組合已刪除</span>'; };
  $('wallet-list').innerHTML = wallets.map(w=>`<div class="acct-item" data-id="${esc(w.id)}">
      <div><b>${esc(w.label || WALLET_CHAINS[w.chain].label)}</b> <span class="muted">${w.label ? esc(WALLET_CHAINS[w.chain].label) + ' ' : ''}→ ${pfName(w)}</span><br>
        <code>${esc(w.addr)}</code><br>${balTxt(w, WALLET_CHAINS[w.chain].coin)}
        ${(w.tokens || []).length ? `<br><span class="muted" style="font-size:13px;">自訂代幣：${w.tokens.map((t, i)=>`${esc(t.sym || coinSymbol(t.coin))} <a href="#" data-acct-untoken="${i}" title="不再追蹤">✕</a>`).join('、')}</span>` : ''}</div>
      <div class="actions">${WALLET_CHAINS[w.chain].evm ? '<button class="btn soft" data-acct-token="1">新增代幣</button>' : ''}<button class="btn danger" data-acct-del="wallet">刪除</button></div></div>`).join('');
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
  if(!walletAddrOk(chain, addr)){ alert(`這不像是 ${WALLET_CHAINS[chain] ? WALLET_CHAINS[chain].label : 'EVM'} 的地址，請再檢查一次。`); return; }
  // 「所有 EVM 鏈」：同一個地址在每條 EVM 鏈各加一筆
  const chains = (chain === 'evm' ? EVM_CHAINS : [chain]).filter(c=>!wallets.some(w=>w.chain === c && w.addr.toLowerCase() === addr.toLowerCase()));
  if(!chains.length){ alert('這個地址已經加過了。'); return; }
  for(const c of chains) wallets.push(normalizeWallet({chain: c, addr, label: $('wallet-label').value.trim(), pfId: $('wallet-pf').value}));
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
  const addTk = e.target.closest('[data-acct-token]');
  if(addTk){ addWalletToken(addTk.closest('[data-id]').dataset.id); return; }
  const unTk = e.target.closest('[data-acct-untoken]');
  if(unTk){
    e.preventDefault();
    const w = wallets.find(x=>x.id === unTk.closest('[data-id]').dataset.id), i = Number(unTk.dataset.acctUntoken);
    if(!w || !w.tokens || !w.tokens[i] || !confirm(`不再追蹤 ${w.tokens[i].sym || coinSymbol(w.tokens[i].coin)}？`)) return;
    w.tokens.splice(i, 1);
    if(!w.tokens.length) delete w.tokens;
    saveWallets();
    renderAccounts();
    return;
  }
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
