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
// 內建代幣的合約都用鏈上 symbol()/decimals() 核對過；WETH、WBNB 視同原生幣
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const XPUB_RE = /^xpub[1-9A-HJ-NP-Za-km-z]{100,112}$/;
const WALLET_CHAINS = {
  btc: {label: 'Bitcoin', coin: 'bitcoin', sym: 'BTC', re: /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34}|xpub[1-9A-HJ-NP-Za-km-z]{100,112})$/},
  eth: {label: 'Ethereum', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
        rpc: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'],
        tokens: [tk('USDT', USDT, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 6), tk('USDC', USDC, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6),
                 tk('WBTC', 'wrapped-bitcoin', '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 8), tk('WETH', 'ethereum', '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18),
                 tk('DAI', 'dai', '0x6B175474E89094C44Da98b954EedeAC495271d0F', 18), tk('LINK', 'chainlink', '0x514910771AF9Ca656af840dff83E8264EcF986CA', 18),
                 tk('UNI', 'uniswap', '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', 18), tk('stETH', 'staked-ether', '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84', 18),
                 tk('SHIB', 'shiba-inu', '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE', 18), tk('PEPE', 'pepe', '0x6982508145454Ce325dDbE47a25d4ec3d2311933', 18),
                 tk('ONDO', 'ondo-finance', '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3', 18), tk('AAVE', 'aave', '0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9', 18)]},
  arb: {label: 'Arbitrum One', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
        rpc: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc'],
        tokens: [tk('USDT', USDT, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6), tk('USDC', USDC, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6),
                 tk('ARB', 'arbitrum', '0x912CE59144191C1204E64559FE8253a0e49E6548', 18), tk('WETH', 'ethereum', '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 18),
                 tk('WBTC', 'wrapped-bitcoin', '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', 8), tk('DAI', 'dai', '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', 18),
                 tk('LINK', 'chainlink', '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4', 18), tk('GMX', 'gmx', '0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a', 18)]},
  base: {label: 'Base', coin: 'ethereum', sym: 'ETH', re: EVM_RE, evm: true,
         rpc: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'],
         tokens: [tk('USDC', USDC, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6), tk('WETH', 'ethereum', '0x4200000000000000000000000000000000000006', 18),
                  tk('cbBTC', 'coinbase-wrapped-btc', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8), tk('DAI', 'dai', '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', 18),
                  tk('AERO', 'aerodrome-finance', '0x940181a94A35A4569E4529A3CDfB74e38FD98631', 18), tk('cbETH', 'coinbase-wrapped-staked-eth', '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', 18)]},
  bsc: {label: 'BNB Smart Chain', coin: 'binancecoin', sym: 'BNB', re: EVM_RE, evm: true,
        rpc: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'],
        tokens: [tk('USDT', USDT, '0x55d398326f99059fF775485246999027B3197955', 18), tk('USDC', USDC, '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18),
                 tk('ETH', 'ethereum', '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', 18), tk('BTCB', 'binance-bitcoin', '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', 18),
                 tk('CAKE', 'pancakeswap-token', '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', 18), tk('WBNB', 'binancecoin', '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', 18),
                 tk('FDUSD', 'first-digital-usd', '0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409', 18)]},
  polygon: {label: 'Polygon', coin: 'polygon-ecosystem-token', sym: 'POL', re: EVM_RE, evm: true,
            rpc: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
            tokens: [tk('USDT', USDT, '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 6), tk('USDC', USDC, '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 6),
                     tk('WETH', 'ethereum', '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', 18), tk('WBTC', 'wrapped-bitcoin', '0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6', 8),
                     tk('DAI', 'dai', '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063', 18), tk('LINK', 'chainlink', '0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39', 18),
                     tk('AAVE', 'aave', '0xD6DF932A45C0f255f85145f286eA0b292B21C90B', 18)]},
  // Solana 代幣（SPL）只能逐一用 mint 查（公開節點不開放整個錢包的查詢），所以限定常見代幣與自訂代幣
  // 官方節點會拒絕瀏覽器的請求（看 Origin），所以要用自己的 RPC（sol_rpc）或透過代理伺服器（solSplRpc）
  sol: {label: 'Solana', coin: 'solana', sym: 'SOL', re: SOL_RE, spl: true,
        tokens: [tk('USDC', USDC, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6), tk('USDT', USDT, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 6),
                 tk('JUP', 'jupiter-exchange-solana', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 6), tk('BONK', 'bonk', 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 5),
                 tk('JitoSOL', 'jito-staked-sol', 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 9), tk('mSOL', 'msol', 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', 9),
                 tk('PYTH', 'pyth-network', 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', 6), tk('WIF', 'dogwifcoin', 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', 6),
                 tk('RAY', 'raydium', '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', 6)]},
  tron: {label: 'TRON', coin: 'tron', sym: 'TRX', re: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
         tokens: [tk('USDT', USDT, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 6)]}
};
const EVM_CHAINS = Object.keys(WALLET_CHAINS).filter(k=>WALLET_CHAINS[k].evm);
function walletAddrOk(chain, addr){
  if(chain === 'evm') return EVM_RE.test(String(addr || '').trim());
  const c = WALLET_CHAINS[chain]; return !!c && c.re.test(String(addr || '').trim());
}
// 自訂代幣：{addr 合約（Solana 是 mint）, coin CoinGecko ID, dec 小數位數, sym}
function normalizeToken(t, chain = 'eth'){
  if(!t || !(chain === 'sol' ? SOL_RE : EVM_RE).test(t.addr) || !t.coin) return null;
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
// getTokenAccountsByOwner（jsonParsed）→ 數量合計（一個 mint 可能有多個帳戶）
function parseSplAccounts(j){
  if(!j || !j.result || !Array.isArray(j.result.value)) return null;
  let t = 0;
  for(const a of j.result.value){
    const ta = a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount;
    if(ta){ const v = decStrToUnits(ta.amount, Number(ta.decimals) || 0); if(v > 0) t += v; }
  }
  return t;
}
// blockchain.info multiaddr（xpub）：{wallet: {final_balance: sat}}
function parseBcInfoMulti(j){ const v = j && j.wallet && j.wallet.final_balance; return typeof v === 'number' ? v / 1e8 : null; }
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
  const ch = WALLET_CHAINS[w.chain];
  const tokens = (ch.evm || ch.spl) && Array.isArray(w.tokens) ? w.tokens.map(t=>normalizeToken(t, w.chain)).filter(Boolean) : [];
  if(tokens.length) o.tokens = tokens; // 自訂代幣（ERC-20、SPL）
  return o;
}
let wallets = (loadJSON('wallets', []) || []).map(normalizeWallet).filter(Boolean);           // 會備份、雲端同步（地址是公開資訊）
// 交易所金鑰（不備份、不同步）。設了密碼時存成 exch_keys_enc（AES-GCM，PBKDF2 20 萬次），
// 開網頁後要輸入密碼解鎖；鎖定時 exchKeys 是空的，畫面用 exchMeta（不含金鑰）顯示。
const validExchKey = k => k && k.key && k.secret && (k.ex === 'okx' || k.ex === 'binance');
let exchEnc = loadJSON('exch_keys_enc', null);
let exchKeys = exchEnc ? [] : (loadJSON('exch_keys', []) || []).filter(validExchKey);
let exchPassMem = '';              // 解鎖後留在記憶體，新增／刪除時用來重新加密
let exchLocked = !!exchEnc;
const exchMetaOf = list => list.map(k=>({id: k.id, ex: k.ex, pfId: k.pfId, hint: `${k.key.slice(0, 4)}…${k.key.slice(-4)}`}));
const exchSources = () => exchLocked ? (exchEnc && exchEnc.meta || []) : exchKeys;
async function encryptJson(obj, pass){
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, await syncKey(pass, salt), new TextEncoder().encode(JSON.stringify(obj))));
  return {enc: 'AES-GCM-PBKDF2', salt: b64(salt), iv: b64(iv), data: b64(ct)};
}
async function decryptJson(o, pass){
  let pt;
  try{ pt = await crypto.subtle.decrypt({name: 'AES-GCM', iv: unb64(o.iv)}, await syncKey(pass, unb64(o.salt)), unb64(o.data)); }
  catch(e){ throw new Error('密碼不正確'); }
  return JSON.parse(new TextDecoder().decode(pt));
}
let exchProxy = localStorage.getItem('exch_proxy') || '';
let acctBal = loadJSON('acct_balances', {}) || {}; // 來源 id → {ts, ids:{CoinGecko ID: 數量}, unk:{代號: 數量}, err}
let acctAuto = localStorage.getItem('acct_auto') === '1';
let acctBusy = false;
let acctLastAuto = Math.max(0, ...Object.values(acctBal).map(b=>b && b.ts || 0));
const ACCT_AUTO_GAP = 30*60*1000;
const ACCT_DUST_TWD = 10; // 不在投資組合裡、價值低於這個的餘額（交易所的零頭）不列出
function saveWallets(){ saveJSON('wallets', wallets); markLocalChange(); }
async function saveExchKeys(){
  if(!exchPassMem){ saveJSON('exch_keys', exchKeys); removeJSON('exch_keys_enc'); exchEnc = null; return; }
  exchEnc = Object.assign(await encryptJson(exchKeys, exchPassMem), {meta: exchMetaOf(exchKeys)});
  saveJSON('exch_keys_enc', exchEnc);
  removeJSON('exch_keys'); // 明文一律清掉
}
async function setExchPassword(){
  const p1 = readNewPass('exch-lock-pass', 'exch-lock-pass2'), prev = exchPassMem;
  if(p1 === null) return;
  exchPassMem = p1;
  try{ await saveExchKeys(); }catch(e){ exchPassMem = prev; alert('加密失敗：' + e.message); return; }
  $('exch-lock-pass').value = ''; $('exch-lock-pass2').value = '';
  renderAccounts();
  $('acct-status').textContent = '交易所金鑰已加密保存；之後每次開網頁要輸入密碼解鎖才會查詢交易所餘額。';
}
async function unlockExchKeys(){
  const pass = $('exch-unlock-pass').value;
  if(!exchEnc || !pass) return;
  try{
    exchKeys = (await decryptJson(exchEnc, pass)).filter(validExchKey);
    exchPassMem = pass; exchLocked = false;
    $('exch-unlock-pass').value = '';
    renderAccounts();
    refreshAccounts(false);
  }catch(e){ alert(e.message); }
}
function lockExchKeys(){
  if(!exchEnc) return;
  exchKeys = []; exchPassMem = ''; exchLocked = true;
  renderAccounts();
}
// 新密碼檢查：回傳密碼，不合格時提示並回傳 null
function readNewPass(id1, id2){
  const p1 = $(id1).value, p2 = $(id2).value;
  if(p1.length < 8){ alert('加密密碼至少 8 個字元。'); return null; }
  if(p1 !== p2){ alert('兩次輸入的加密密碼不一樣。'); return null; }
  return p1;
}
// 忘記密碼：金鑰無法解開，只能全部清掉重新新增（投資組合、交易與錢包不受影響）
function resetExchKeys(){
  if(!exchLocked || !confirm('忘記密碼時無法解開已保存的金鑰，只能全部清除後重新新增。\n投資組合、交易紀錄和錢包地址都不會受影響。\n\n確定要清除這台裝置上的交易所金鑰嗎？')) return;
  for(const k of exchSources()) delete acctBal[k.id];
  saveJSON('acct_balances', acctBal);
  removeJSON('exch_keys_enc'); removeJSON('exch_keys');
  exchEnc = null; exchKeys = []; exchPassMem = ''; exchLocked = false;
  renderAccounts();
}
function renderExchLock(){
  const el = $('exch-lock');
  if(!el) return;
  if(exchLocked) el.innerHTML = `<b>🔒 交易所金鑰已鎖定</b>：輸入密碼解鎖後才會查詢交易所餘額（鎖定期間仍顯示上次查到的結果）。
    <input type="password" id="exch-unlock-pass" placeholder="密碼" autocomplete="current-password" aria-label="交易所金鑰密碼"> <button class="btn" onclick="unlockExchKeys()">解鎖</button> <button class="btn soft" onclick="resetExchKeys()">忘記密碼</button>`;
  else if(exchEnc) el.innerHTML = `🔓 金鑰已加密保存，目前已解鎖。 <button class="btn soft" onclick="lockExchKeys()">鎖定</button>`;
  else if(!exchKeys.length) el.innerHTML = '';
  else el.innerHTML = `<span class="warn">⚠ 已保存的金鑰目前<b>沒有加密</b>，請設定密碼：</span>
    <input type="password" id="exch-lock-pass" placeholder="新密碼（至少 8 字元）" autocomplete="new-password" aria-label="新密碼">
    <input type="password" id="exch-lock-pass2" placeholder="再輸入一次" autocomplete="new-password" aria-label="再輸入一次密碼">
    <button class="btn soft" onclick="setExchPassword()">設定密碼</button>
    <span class="muted" style="font-size:13px;">忘記密碼只能清除金鑰重新新增。</span>`;
  enhanceSecrets(el);
  // 還沒有加密密碼時，新增表單要一起設定
  $('exch-new-pass-row').hidden = !!exchEnc || exchLocked;
}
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
  if(w.chain === 'sol'){
    const v = lamportsToSol(await postJson(['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'],
      {jsonrpc: '2.0', id: 1, method: 'getBalance', params: [w.addr]}));
    if(v === null || !(v >= 0)) throw new Error('回應格式不對');
    const out = {solana: v}, fails = [];
    let firstErr = '';
    const rpc = solSplRpc();
    if(!rpc){ out.__warn = 'SPL 代幣沒有查詢：要先設定 Solana RPC 或代理伺服器（見下方說明）'; return out; }
    const gap = solRpc ? 150 : 1000; // 官方節點每秒約只能查一次
    for(const t of [...ch.tokens, ...(w.tokens || [])]){
      const body = {jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [w.addr, {mint: t.addr}, {encoding: 'jsonParsed'}]};
      try{
        let j;
        try{ j = await postJson([rpc], body); }
        catch(e){ if(!/429/.test(e.message)) throw e; await sleep(3000); j = await postJson([rpc], body); } // 被限流：等一下再試一次
        const q = parseSplAccounts(j);
        if(q > 0) out[t.coin] = (out[t.coin] || 0) + q;
      }catch(e){ fails.push(t.sym || t.coin); if(!firstErr) firstErr = e.message; }
      await sleep(gap);
    }
    if(fails.length) out.__warn = `${fails.join('、')} 查詢失敗（${firstErr}）`;
    return out;
  }
  let v = null;
  if(w.chain === 'btc' && XPUB_RE.test(w.addr)){
    const r = await apiFetch(`https://blockchain.info/multiaddr?active=${encodeURIComponent(w.addr)}&n=0&cors=true`, {retries: 1});
    if(!r.ok) throw new Error(`blockchain.info 回應 HTTP ${r.status}`);
    v = parseBcInfoMulti(await r.json());
  }else if(w.chain === 'btc'){
    const r = await apiFetch(`https://mempool.space/api/address/${encodeURIComponent(w.addr)}`, {retries: 1});
    if(!r.ok) throw new Error(`mempool.space 回應 HTTP ${r.status}`);
    v = parseMempoolAddr(await r.json());
  }
  if(v === null || !isFinite(v) || v < 0) throw new Error('回應格式不對');
  return {[ch.coin]: v};
}
// 查 Solana 代幣用的 RPC：自己設定的優先，其次透過代理伺服器轉送官方節點
let solRpc = localStorage.getItem('sol_rpc') || '';
function solSplRpc(){ return solRpc || (exchProxy ? proxied('https://api.mainnet-beta.solana.com/') : ''); }
function saveSolRpc(){
  const v = $('sol-rpc').value.trim();
  if(v && !/^https:\/\//.test(v)){ alert('RPC 網址要用 https:// 開頭。'); return; }
  solRpc = v;
  if(v) localStorage.setItem('sol_rpc', v); else localStorage.removeItem('sol_rpc');
  $('acct-status').textContent = v ? 'Solana RPC 已儲存。' : '已清除 Solana RPC' + (exchProxy ? '，會透過代理伺服器查詢代幣。' : '。');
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
  if(!w || !(WALLET_CHAINS[w.chain].evm || WALLET_CHAINS[w.chain].spl)) return;
  const sol = w.chain === 'sol';
  const addr = (prompt(sol ? '要追蹤的 Solana 代幣 mint 地址：' : `在 ${WALLET_CHAINS[w.chain].label} 上要追蹤的代幣合約地址（0x 開頭）：`) || '').trim();
  if(!addr) return;
  if(!(sol ? SOL_RE : EVM_RE).test(addr)){ alert(sol ? 'mint 地址格式不對。' : '合約地址格式不對。'); return; }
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
  let dec = 0;
  if(!sol){ try{ dec = await fetchTokenDecimals(w.chain, addr); }catch(e){ alert('查詢代幣資訊失敗：' + e.message); return; } }
  if(!confirm(`新增代幣：${getCoinDisplayName(coin)}\n${sol ? 'mint' : '合約'} ${addr}${sol ? '' : `\n小數位數 ${dec}`}\n\n要追蹤嗎？`)) return;
  w.tokens = [...(w.tokens || []), normalizeToken({addr, coin, dec, sym: coinSymbol(coin)}, w.chain)];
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
  if(!wallets.length && !exchKeys.length){ if(manual) alert(exchLocked ? '交易所金鑰已鎖定，請先輸入密碼解鎖。' : '請先新增錢包地址或交易所 API。'); return; }
  acctBusy = true;
  acctLastAuto = Date.now();
  const btn = $('acct-refresh'), st = $('acct-status');
  btn.disabled = true;
  let errs = 0;
  try{
    for(const w of wallets){
      st.textContent = `查詢 ${w.label || shortAddr(w.addr)}…`;
      try{
        const ids = await fetchWalletBalance(w), warn = ids.__warn;
        delete ids.__warn;
        acctBal[w.id] = {ts: Date.now(), ids, ...(warn ? {warn} : {})};
      }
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
    st.textContent = `${errs ? `⚠ 有 ${errs} 個來源查詢失敗。` : ''}已更新（${fmtTime(Date.now())}）${exchLocked ? '；交易所金鑰已鎖定，沒有查詢交易所' : ''}`;
    if(acctPlan) openAcctPreview(null, null); // 預覽開著：換成最新的數量
    else if(!manual || acctAuto) noticeAcctDiffs();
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
  for(const k of exchSources()) add(k, k.label || EXCH_LABEL[k.ex]);
  return out;
}
function acctRows(p, m){
  return Object.entries(m).map(([id, x])=>{
    const cur = Number(p.holding[id]) || 0, pr = priceOf(lastPrices, id).twd;
    return {id, qty: +x.qty.toPrecision(12), cur, diff: x.qty - cur, srcs: x.srcs, tx: isTxCoin(p, id), inPf: p.cryptos.includes(id), value: pr ? x.qty * pr : null};
  }).filter(r=>r.inPf || r.value === null || r.value >= ACCT_DUST_TWD).sort((a, b)=>(b.value || 0) - (a.value || 0));
}
const sameQty = (a, b) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-8 + 1e-12;
/* ---------- 套用餘額：先預覽差異，確認後才寫入 ---------- */
let acctPlan = null; // {items: [{pfId, coin, from, to, on, srcs}]}
// 這個投資組合有沒有來源還沒查到或這次查詢失敗（數量可能偏低）
function acctGaps(pfId){
  return [...wallets, ...exchSources()].filter(s=>{
    const p = acctPfOf(s), b = acctBal[s.id];
    return p && p.id === pfId && (!b || !b.ids || b.warn || (b.err && (!b.ts || b.errTs > b.ts)));
  }).length;
}
// 和目前持有不同、可以直接改的幣（有交易紀錄的請用對帳）；pfId/coin 為 null 時列出全部
function accountDiffs(pfId, coin){
  const tot = accountTotals(), out = [];
  for(const p of portfolios){
    if(pfId && p.id !== pfId) continue;
    const gap = acctGaps(p.id) > 0;
    for(const r of acctRows(p, tot[p.id] || {})){
      if((coin && r.id !== coin) || r.tx || sameQty(r.qty, r.cur) || (!r.inPf && !(r.qty > 0))) continue;
      // 有來源沒查到時，變少的幣預設不勾，避免把漏查的當成賣掉
      out.push({pfId: p.id, coin: r.id, from: r.cur, to: r.qty, inPf: r.inPf, srcs: r.srcs, gap: gap && r.qty < r.cur, on: !(gap && r.qty < r.cur)});
    }
  }
  return out;
}
function openAcctPreview(pfId, coin){
  const items = accountDiffs(pfId, coin);
  acctPlan = items.length ? {items} : null;
  renderAcctPreview();
  if(acctPlan) $('acct-preview').scrollIntoView({block: 'nearest'});
  else $('acct-status').textContent = '查到的數量和目前持有一致，沒有需要套用的變更。';
}
function closeAcctPreview(){ acctPlan = null; renderAcctPreview(); }
function renderAcctPreview(){
  const box = $('acct-preview');
  if(acctPlan) acctPlan.items = acctPlan.items.filter(x=>portfolios.some(p=>p.id === x.pfId));
  if(!acctPlan || !acctPlan.items.length){ acctPlan = null; box.hidden = true; box.innerHTML = ''; return; }
  const l = acctPlan.items, on = l.filter(x=>x.on), val = x => (x.to - x.from) * priceOf(lastPrices, x.coin).twd, multi = portfolios.length > 1;
  const pfs = [...new Set(l.map(x=>x.pfId))].filter(id=>acctGaps(id));
  box.hidden = false;
  box.innerHTML = `<div class="hist-head"><b>套用前確認：這些幣的持有數量會改變</b><button class="btn soft" data-prev="close">取消</button></div>
    ${pfs.length ? '<div class="warn" style="font-size:13px;">⚠ 有錢包或交易所這次沒有查到，合計可能偏低；數量變少的幣預設不勾選，請確認後再套用。</div>' : ''}
    <div class="table-wrap"><table><thead><tr><th>套用</th><th>幣種</th><th>目前持有</th><th>改成</th><th>變化</th><th>約值 (TWD)</th><th>來源</th></tr></thead><tbody>
    ${l.map((x, i)=>{ const p = portfolios.find(q=>q.id === x.pfId), sym = esc(coinSymbol(x.coin)), d = x.to - x.from;
      return `<tr><td><input type="checkbox" data-prev-i="${i}"${x.on ? ' checked' : ''} aria-label="套用 ${sym}"></td><td><b>${sym}</b>${multi ? ` <span class="muted">${esc(p.name)}</span>` : ''}${x.inPf ? '' : ' <span class="tag-chip">新增</span>'}</td>
        <td>${M(fmtQty(x.from))}</td><td><b>${M(fmtQty(x.to))}</b></td><td class="${signCls(d)}">${M((d > 0 ? '+' : '') + fmtQty(+d.toPrecision(10)))}</td><td class="${signCls(d)}">${M(fmtSigned(val(x), 0))}</td>
        <td class="muted" style="white-space:normal;font-size:13px;">${x.srcs.map(esc).join('、')}${x.gap ? '<br><span class="warn">有來源沒查到</span>' : ''}</td></tr>`; }).join('')}</tbody></table></div>
    <div style="margin:6px 0;">已選 ${on.length} 個幣，總值約變化 <b class="${signCls(on.reduce((s, x)=>s + val(x), 0))}">${M(fmtSigned(on.reduce((s, x)=>s + val(x), 0), 0))} TWD</b></div>
    <button class="btn" data-prev="ok"${on.length ? '' : ' disabled'}>確認套用 ${on.length} 個幣</button> <button class="btn soft" data-prev="close">取消</button>
    <div class="muted" style="font-size:13px;margin-top:4px;">套用前會先存一份還原點，也可以按「復原」。走勢圖會把這次變化標成「帳戶同步改寫」，不算成漲跌。</div>`;
}
function onAcctPreviewChange(e){
  const i = e.target.dataset.prevI;
  if(i === undefined || !acctPlan) return;
  acctPlan.items[i].on = e.target.checked;
  renderAcctPreview();
  const again = $('acct-preview').querySelector(`[data-prev-i="${i}"]`);
  if(again) again.focus();
}
// 確認後寫入。預覽期間數量被改過的幣不套用
function confirmAcctPreview(){
  const pick = acctPlan ? acctPlan.items.filter(x=>x.on) : [], pfOf = x => portfolios.find(p=>p.id === x.pfId);
  if(!pick.length) return 0;
  if(pick.some(x=>{ const p = pfOf(x); return !p || isTxCoin(p, x.coin) || !sameQty(Number(p.holding[x.coin]) || 0, x.from); })){
    alert('預覽期間持有數量有變動，已重新比對，請再確認一次。');
    openAcctPreview(null, null);
    return 0;
  }
  takeSnapshot('套用帳戶餘額前');
  let added = false;
  const prev = pick.map(x=>({pfId: x.pfId, coin: x.coin, to: x.to, h: pfOf(x).holding[x.coin], inPf: pfOf(x).cryptos.includes(x.coin)}));
  for(const x of pick){
    const p = pfOf(x);
    if(!p.cryptos.includes(x.coin)){ p.cryptos.push(x.coin); added = true; }
    if(x.to > 0) p.holding[x.coin] = x.to; else delete p.holding[x.coin];
    markFlowCause('sync', x.pfId, x.coin);
  }
  acctPlan = null;
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
  if(added) renderAlertForm();
  scheduleFetch();
  const n = pick.length, line = (x, f) => `${coinSymbol(x.coin)} ${f(x.from)} → ${f(x.to)}`, tail = n > 6 ? ` 等 ${n} 個幣` : '';
  logEvent('sync', '套用查到的餘額：' + pick.slice(0, 6).map(x=>line(x, fmtQty)).join('、') + tail, {mask: '套用查到的餘額：' + pick.slice(0, 6).map(x=>coinSymbol(x.coin)).join('、') + tail});
  pushUndo(`套用 ${n} 個幣的帳戶餘額`, ()=>{
    // 只還原數量仍等於當時套用值的幣；之後又改過的不動
    const ok = prev.filter(x=>{ const p = pfOf(x); return p && !isTxCoin(p, x.coin) && sameQty(Number(p.holding[x.coin]) || 0, x.to); });
    if(!ok.length) return false;
    for(const x of ok){
      const p = pfOf(x);
      if(x.h === undefined) delete p.holding[x.coin]; else p.holding[x.coin] = x.h;
      if(!x.inPf) p.cryptos = p.cryptos.filter(c=>c !== x.coin);
      markFlowCause('sync', x.pfId, x.coin);
    }
    if(acctReady()) renderAccounts();
  });
  renderAccounts();
  return n;
}
// 自動查詢後有差異：只提醒，不改資料；同樣的差異只提醒一次
function noticeAcctDiffs(){
  const l = accountDiffs(null, null), old = document.querySelector('#alert-banner [data-acct-diff]');
  const sig = JSON.stringify(l.map(x=>[x.pfId, x.coin, +x.to.toPrecision(8), +x.from.toPrecision(8)]));
  if(!l.length){ if(old) old.remove(); localStorage.removeItem('acct_notified'); return; }
  $('acct-status').textContent += `；有 ${l.length} 個幣和目前持有不同，按「預覽並套用」確認後才會修改`;
  if((mainTab === 'accounts' && !document.hidden) || localStorage.getItem('acct_notified') === sig) return; // 正在看比對表就不用再跳通知
  localStorage.setItem('acct_notified', sig);
  if(old) old.remove();
  const item = document.createElement('div');
  item.className = 'banner-item';
  item.dataset.acctDiff = '1';
  item.innerHTML = '<span style="flex:1;"></span><button class="btn" data-a="view">查看差異</button><button class="btn soft" data-a="close">稍後</button>';
  item.querySelector('span').textContent = `🔄 查到的餘額有 ${l.length} 個幣和目前持有不同（${l.slice(0, 4).map(x=>coinSymbol(x.coin)).join('、')}${l.length > 4 ? '…' : ''}），還沒有修改任何資料。`;
  item.addEventListener('click', e=>{
    const a = e.target.dataset && e.target.dataset.a;
    if(!a) return;
    item.remove();
    if(a === 'view'){ setTab('accounts', true); openAcctPreview(null, null); }
  });
  $('alert-banner').appendChild(item);
}
function renderAccounts(){
  const pfOpts = portfolios.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  renderSyncOverview();
  document.querySelectorAll('.acct-pf').forEach(sel=>{
    const prev = sel.value;
    sel.innerHTML = pfOpts;
    sel.value = portfolios.some(p=>p.id === prev) ? prev : (curPf() || portfolios[0]).id;
  });
  renderAcctPreview();
  $('acct-auto').checked = acctAuto;
  if(document.activeElement !== $('exch-proxy')) $('exch-proxy').value = exchProxy;
  if(document.activeElement !== $('sol-rpc')) $('sol-rpc').value = solRpc;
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
    if(b.warn) parts.push(`<span class="warn">⚠ ${esc(b.warn)}</span>`);
    if(b.err && (!b.ts || b.errTs > b.ts)) parts.push(`<span class="warn">⚠ ${esc(b.err)}</span>`);
    return parts.join(' ');
  };
  const pfName = src => { const p = acctPfOf(src); return p ? esc(p.name) : '<span class="warn">投資組合已刪除</span>'; };
  $('wallet-list').innerHTML = wallets.map(w=>`<div class="acct-item" data-id="${esc(w.id)}">
      <div><b>${esc(w.label || WALLET_CHAINS[w.chain].label)}</b> <span class="muted">${w.label ? esc(WALLET_CHAINS[w.chain].label) + ' ' : ''}→ ${pfName(w)}</span><br>
        <code>${esc(w.addr)}</code><br>${balTxt(w, WALLET_CHAINS[w.chain].coin)}
        ${(w.tokens || []).length ? `<br><span class="muted" style="font-size:13px;">自訂代幣：${w.tokens.map((t, i)=>`${esc(t.sym || coinSymbol(t.coin))} <a href="#" data-acct-untoken="${i}" title="不再追蹤">✕</a>`).join('、')}</span>` : ''}</div>
      <div class="actions">${WALLET_CHAINS[w.chain].evm || WALLET_CHAINS[w.chain].spl ? '<button class="btn soft" data-acct-token="1">新增代幣</button>' : ''}<button class="btn danger" data-acct-del="wallet">刪除</button></div></div>`).join('');
  renderExchLock();
  $('exch-list').innerHTML = exchSources().map(k=>`<div class="acct-item" data-id="${esc(k.id)}">
      <div><b>${EXCH_LABEL[k.ex]}</b>${exchLocked ? ' 🔒' : ''} <span class="muted">API Key ${esc(k.hint || `${k.key.slice(0, 4)}…${k.key.slice(-4)}`)} → ${pfName(k)}</span><br>${balTxt(k)}</div>
      <div class="actions"><button class="btn danger" data-acct-del="exch">刪除</button></div></div>`).join('');
  const tot = accountTotals(), boxes = [];
  for(const p of portfolios){
    const m = tot[p.id];
    if(!m) continue;
    const rows = acctRows(p, m);
    if(!rows.length) continue;
    const manualDiff = rows.filter(r=>!r.tx && !sameQty(r.qty, r.cur)).length;
    boxes.push(`<div class="section-box" style="margin-top:8px;"><div class="hist-head"><b>「${esc(p.name)}」</b>
      ${manualDiff ? `<button class="btn soft" data-acct-all="${esc(p.id)}">預覽並套用（${manualDiff} 個沒有交易紀錄的幣）</button>` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>幣種</th><th>查到的餘額</th><th>目前持有</th><th>差額</th><th>來源</th><th></th></tr></thead><tbody>
      ${rows.map(r=>{
        const same = sameQty(r.qty, r.cur);
        const act = same ? '<span class="muted">一致</span>'
          : r.tx ? `<button class="btn soft" data-acct-recon="${esc(r.id)}" data-pf="${esc(p.id)}" data-qty="${r.qty}" title="這個幣有交易紀錄，用對帳補上差額">對帳</button>`
          : `<button class="btn soft" data-acct-apply="${esc(r.id)}" data-pf="${esc(p.id)}">${r.inPf ? '預覽套用' : '預覽加入'}</button>`;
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
  if(chain === 'btc' && /^[yz]pub/.test(addr)){ alert('目前只支援 xpub（傳統 1 開頭地址的帳戶）。zpub／ypub（bc1、3 開頭地址）請改成逐一輸入地址。'); return; }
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
async function addExchKey(){
  const ex = $('exch-ex').value, key = $('exch-key').value.trim(), secret = $('exch-secret').value.trim(), pass = $('exch-pass').value;
  if(exchLocked){ alert('交易所金鑰已鎖定，請先輸入密碼解鎖再新增。'); return; }
  if(!key || !secret){ alert('請填 API Key 和 Secret Key。'); return; }
  if(ex === 'okx' && !pass){ alert('OKX 的 API 需要 Passphrase（建立 API Key 時自己設定的密碼）。'); return; }
  const prev = exchPassMem, np = prev || readNewPass('exch-new-pass', 'exch-new-pass2'); // 一定要加密才能新增
  if(!np) return;
  if(!confirm('請確認這把 API Key 只有「讀取」權限，沒有開交易或提幣。\n金鑰會用你的密碼加密，存在這台裝置的瀏覽器（不會備份或同步）；之後每次開網頁要輸入密碼解鎖。要新增嗎？')) return;
  const k = {id: newPfId(), ex, key, secret, pass: ex === 'okx' ? pass : '', pfId: $('exch-pf').value};
  exchPassMem = np;
  exchKeys.push(k);
  try{ await saveExchKeys(); }
  catch(e){ exchKeys = exchKeys.filter(x=>x !== k); exchPassMem = prev; alert('加密失敗，沒有新增：' + e.message); return; }
  $('exch-new-pass').value = ''; $('exch-new-pass2').value = '';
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
    else {
      if(exchLocked){ alert('交易所金鑰已鎖定，請先輸入密碼解鎖再刪除。'); return; }
      exchKeys = exchKeys.filter(k=>k.id !== id); saveExchKeys();
    }
    delete acctBal[id];
    try{ saveJSON('acct_balances', acctBal); }catch(err){}
    renderAccounts();
    return;
  }
  const all = e.target.closest('[data-acct-all]');
  if(all){ openAcctPreview(all.dataset.acctAll, null); return; }
  const ap = e.target.closest('[data-acct-apply]');
  if(ap){ openAcctPreview(ap.dataset.pf, ap.dataset.acctApply); return; }
  const pv = e.target.closest('[data-prev]');
  if(pv){ if(pv.dataset.prev === 'ok') confirmAcctPreview(); else closeAcctPreview(); return; }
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
