// K 線分頁：小圖牆、自己畫的 K 線（疊加買入均價與提醒價位）、TradingView 嵌入圖。
// 與 app.js 共用全域範圍，由 index.html 在 insight.js 之後載入。
"use strict";

const KLINE_IFRAME_TIMEOUT = 8000;       // iframe 載入最多等 8 秒就換下一個
const LWC_SRC = 'https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.3/dist/lightweight-charts.standalone.production.js';
const LWC_SRI = 'sha384-stKllnUqA9AD0gsKCuUtf5XlqAW7PwIgDagoNsTWkjkBmJ/GZ/uHTgEBxdLV2VSK';
const KLINE_INTS = {'1h': '1 小時', '4h': '4 小時', '1d': '日線', '1w': '週線'};
const PRICE_SRC = {coingecko: 'CoinGecko（多家交易所的加權平均）', binance: 'Binance', okx: 'OKX'};

/* ================= 單幣 K 線 ================= */
// 每個幣種一個區塊，預設只顯示標題與按鈕；點「顯示 K 線」才下載。穩定幣放在可收合的區塊。
// 每次刷新都會呼叫，但只增刪有變動的幣種，已開啟的圖不會被重新載入。
// 目前展開的幣種；存在 localStorage，下次進入 K 線分頁自動展開（只保留仍在任一投資組合中的幣種）
let klineOpened = new Set(loadJSON('kline_opened', []).filter(c=>allCoinIds().includes(c)));
function saveKlineOpened(){ saveJSON('kline_opened', [...klineOpened]); }
let klineMode = localStorage.getItem('kline_mode') === 'tv' ? 'tv' : 'own'; // own：自己畫、可疊加均價與提醒；tv：TradingView 嵌入圖
let klineInt = KLINE_INTS[localStorage.getItem('kline_int')] ? localStorage.getItem('kline_int') : '1d';
let klineKey = null; // 目前區塊對應的設定；有變就全部重建

const klineBlocks = () => [...document.querySelectorAll('#all-kline-blocks .kline-block, #stable-kline-blocks .kline-block')];
const klineShown = cid => tabOn('kline') && (catOf(cid) !== 'stable' || $('kline-stable').open); // 看得到才下載
// 移除前先放行正在等待的 iframe（避免佇列卡到逾時），並釋放圖表
function clearKlineBody(div){
  if(div._klineDone) div._klineDone();
  if(div._own){ div._own.chart.remove(); div._own = null; }
  div.querySelector('.kline-body').innerHTML = '';
}
function renderAllKlines(){
  const coins = viewCoins(), all = allCoinIds();
  const homeOf = cid => $(catOf(cid) === 'stable' ? 'stable-kline-blocks' : 'all-kline-blocks');
  const release = el=>{ clearKlineBody(el); el.remove(); };
  const key = [selectedApi, theme, klineMode, klineInt].join('|');
  if(klineKey !== key){ klineBlocks().forEach(release); klineKey = key; }
  for(const el of klineBlocks()) if(!coins.includes(el.dataset.coin) || el.parentNode !== homeOf(el.dataset.coin)) release(el);
  for(const c of [...klineOpened]) if(!all.includes(c)) klineOpened.delete(c);
  saveKlineOpened();
  const existing = new Map(klineBlocks().map(el=>[el.dataset.coin, el]));
  for(const cid of coins){
    let div = existing.get(cid);
    if(!div){
      div = document.createElement('div');
      div.className = 'kline-block';
      div.dataset.coin = cid;
      div.innerHTML = `<div class="kline-head"><div class="kline-title"></div><button class="kline-toggle"></button></div><div class="kline-body"></div>`;
      div.querySelector('.kline-toggle').onclick = ()=>toggleKline(div);
      homeOf(cid).appendChild(div);
      showKlineClosed(div);
    }else if(!klineOpened.has(cid)) div.querySelector('.kline-title').textContent = klineTitle(cid); // 幣種清單晚到時更新標題
    if(klineOpened.has(cid) && !div.dataset.state && klineShown(cid)) loadKline(div);
    else if(div._own && klineShown(cid)) refreshOwnKline(div);
  }
  const st = coins.filter(c=>catOf(c) === 'stable');
  $('kline-stable').hidden = !st.length;
  $('kline-stable-names').textContent = st.map(coinSymbol).join('、');
  $('kline-empty').hidden = coins.length > 0;
  renderKlineCtl();
  renderWall();
}
function renderKlineCtl(){
  document.querySelectorAll('#kline-mode button').forEach(b=>setPressed(b, b.dataset.mode === klineMode));
  document.querySelectorAll('#kline-int button').forEach(b=>setPressed(b, b.dataset.int === klineInt));
  document.querySelectorAll('#wall-range button').forEach(b=>setPressed(b, Number(b.dataset.days) === wallDays));
  $('kline-int').hidden = klineMode !== 'own';
  $('kline-src-note').innerHTML = `K 線取自<b>單一交易所的 USDT 交易對，以 USDT 計價</b>；頁首、持倉表格用的幣價來自 <b>${esc(PRICE_SRC[selectedApi])}</b>，再換算成台幣，所以兩邊會有一點差距（每張圖下方會列出目前差多少）。` +
    (klineMode === 'own' ? '圖上會疊加買入均價和還在監控的價格提醒，台幣價位依目前匯率換成 USDT。' : 'TradingView 嵌入圖不能疊加自己的線，要看均價和提醒價位請切換到「均價／提醒線圖」。');
}
const klineTitle = cid => `${getCoinDisplayName(cid)} K 線（以 USDT 計價）`;
function showKlineClosed(div){
  clearKlineBody(div);
  div.querySelector('.kline-title').textContent = klineTitle(div.dataset.coin);
  delete div.dataset.failed; delete div.dataset.state;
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
// 依序載入：同一時間只處理一個 K 線，其餘排隊
let klineQueue = Promise.resolve();
function loadKline(div){
  const btn = div.querySelector('.kline-toggle');
  delete div.dataset.failed;
  div.dataset.state = 'loading';
  btn.disabled = true; btn.textContent = '等待載入…';
  klineQueue = klineQueue.then(()=>klineMode === 'own' ? runOwnKline(div) : runLoadKline(div)).catch(e=>{
    console.warn('K 線載入錯誤', e);
    if(div.isConnected && klineOpened.has(div.dataset.coin)) klineFail(div, 'K 線載入失敗，請稍後按「重試」。');
  });
}
// 顯示失敗：保留展開狀態（下次開頁會再試），按鈕改成「重試」
function klineFail(div, msg){
  clearKlineBody(div);
  div.dataset.failed = '1'; div.dataset.state = 'failed';
  div.querySelector('.kline-title').textContent = klineTitle(div.dataset.coin);
  div.querySelector('.kline-body').innerHTML = `<div class="no-kline">${esc(msg)}</div>`;
  const btn = div.querySelector('.kline-toggle');
  btn.disabled = false; btn.textContent = '重試';
}
function klineNone(div, msg){
  div.dataset.state = 'none';
  div.querySelector('.kline-title').textContent = klineTitle(div.dataset.coin);
  div.querySelector('.kline-body').innerHTML = `<div class="no-kline">${esc(msg)}</div>`;
  const btn = div.querySelector('.kline-toggle');
  btn.disabled = false; btn.textContent = '隱藏 K 線';
}
const NO_USDT_PAIR = 'USDT 就是 K 線的計價單位，沒有對自己的 K 線。';

/* ---------- TradingView 嵌入圖 ---------- */
async function runLoadKline(div){
  const cid = div.dataset.coin, provider = selectedApi, btn = div.querySelector('.kline-toggle');
  // 排隊期間若區塊被移除、或已收起，就跳過
  if(!div.isConnected || !klineOpened.has(cid)) return;
  btn.disabled = true; btn.textContent = '載入中…';
  if(cid === 'tether'){ klineNone(div, NO_USDT_PAIR); return; }
  let symbol = null, failed = false;
  try{ symbol = await apiProviders[provider].getTVSymbol(cid); }
  catch(e){ failed = true; console.warn('查詢 K 線交易對失敗', cid, e); }
  // 等待期間若區塊被移除、來源被切換或已收起，就不再處理
  if(!div.isConnected || provider !== selectedApi || !klineOpened.has(cid)) return;
  if(failed){ klineFail(div, 'K 線交易對查詢失敗（可能是網路問題或被 API 限流），請稍後按「重試」。'); return; }
  if(!symbol){ klineNone(div, '主流交易所沒有這個幣的 USDT 交易對，沒有 K 線可以顯示。'); return; }
  const body = div.querySelector('.kline-body');
  const tvSrc = `https://tw.tradingview.com/widgetembed/?symbol=${encodeURIComponent(symbol)}&interval=60&hidetoptoolbar=1&theme=${theme === 'dark' ? 'dark' : 'light'}&style=1&timezone=Asia/Taipei&saveimage=0&toolbarbg=f1f3f6`;
  const [ex, pair] = symbol.split(':'), quote = /USDT$/.test(pair || '') ? 'USDT' : '';
  div.querySelector('.kline-title').textContent = `${getCoinDisplayName(cid)} K 線｜${ex} ${quote ? pair.slice(0, -4) + '/' + quote : pair}${quote ? '，以 ' + quote + ' 計價' : ''}`;
  body.innerHTML = `<iframe src="${esc(tvSrc)}" title="${esc(coinSymbol(cid))} TradingView K 線"></iframe>`;
  div.dataset.state = 'open';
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
}

/* ---------- 自己畫的 K 線 ---------- */
let lwcLoading = null;
function ensureLwc(){
  if(window.LightweightCharts) return Promise.resolve();
  return lwcLoading || (lwcLoading = new Promise((res, rej)=>{
    const s = document.createElement('script');
    s.src = LWC_SRC; s.integrity = LWC_SRI; s.crossOrigin = 'anonymous';
    s.onload = res;
    s.onerror = ()=>{ lwcLoading = null; s.remove(); rej(new Error('圖表程式載入失敗')); };
    document.head.appendChild(s);
  }));
}
const toCandles = l => l.map(c=>({t: Number(c[0]), open: Number(c[1]), high: Number(c[2]), low: Number(c[3]), close: Number(c[4])})).filter(c=>c.t > 0 && c.close > 0).sort((a, b)=>a.t - b.t);
const CANDLE_SRC = {
  binance: async (sym, id, int)=>{
    const r = await apiFetch(`https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}USDT&interval=${int}&limit=500`, {retries: 1});
    if(r.status === 400) return null; // 沒有這個交易對
    if(!r.ok) throw new Error('Binance HTTP ' + r.status);
    return {ex: 'binance', name: 'Binance', pair: sym + '/USDT', unit: 'USDT', bar: KLINE_INTS[int], candles: toCandles(await r.json())};
  },
  okx: async (sym, id, int)=>{
    const r = await apiFetch(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(sym)}-USDT&bar=${{'1h': '1H', '4h': '4H', '1d': '1Dutc', '1w': '1Wutc'}[int]}&limit=300`, {retries: 1});
    if(!r.ok) throw new Error('OKX HTTP ' + r.status);
    const j = await r.json();
    return {ex: 'okx', name: 'OKX', pair: sym + '/USDT', unit: 'USDT', bar: KLINE_INTS[int], candles: toCandles(j.data || [])};
  },
  // 兩家交易所都沒有的幣：CoinGecko 的 OHLC，每根的長度由它決定
  coingecko: async (sym, id, int)=>{
    const [days, bar] = {'1h': [1, '30 分鐘'], '4h': [30, '4 小時'], '1d': [180, '4 天'], '1w': [365, '4 天']}[int];
    const r = await apiFetch(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id)}/ohlc?vs_currency=usd&days=${days}`, {retries: 1});
    if(r.status === 404) return null;
    if(!r.ok) throw new Error('CoinGecko HTTP ' + r.status);
    return {ex: 'coingecko', name: 'CoinGecko', pair: (sym || coinSymbol(id)) + '/USD（多家交易所平均）', unit: 'USD', bar, candles: toCandles(await r.json())};
  }
};
// 依序找有資料的來源；全部都沒有這個幣回傳 null，因為網路問題找不到則丟出錯誤
async function fetchCandles(id, int, only){
  const order = only ? [only] : selectedApi === 'okx' ? ['okx', 'binance', 'coingecko'] : ['binance', 'okx', 'coingecko'];
  const sym = await exchangeSymbol(id), cur = lastPrices[id] ? Number(lastPrices[id].usd) : 0;
  let err = null;
  for(const k of order){
    if(k !== 'coingecko' && !sym) continue;
    try{
      const d = await CANDLE_SRC[k](sym, id, int);
      if(!d || !d.candles.length) continue;
      if(cur > 0 && Math.abs(d.candles[d.candles.length - 1].close / cur - 1) > 0.25) continue; // 可能是同代號的別的幣
      return d;
    }catch(e){ err = e; }
  }
  if(err) throw err;
  return null;
}
// 台幣價位換成圖上的美元價位：用這個幣自己的台幣／美元價格比，和表格上的損益一致
function twdPerUsd(id){ const p = lastPrices[id], r = p ? Number(p.twd) / Number(p.usd) : 0; return r > 10 && r < 100 ? r : fxState.rate || FX_DEFAULT; }
const viewAvgCost = id => { const p = curPf(); return p ? Number(p.cost[id]) || 0 : avgCostAll(id); };
// 要疊加的價位（美元）：[{kind:'avg'|'alert', usd, label, text}]；隱藏金額時不畫均價（和由均價算出的提醒）
function klineLevels(id){
  const rate = twdPerUsd(id), out = [], avg = viewAvgCost(id), held = (curPf() ? Number(curPf().holding[id]) : totalQty(id)) > 0;
  if(avg > 0 && held && !privacyOn) out.push({kind: 'avg', usd: avg / rate, label: '均價', text: `買入均價 NT$ ${fmtPrice(avg, 'zh-TW')}`});
  for(const a of priceAlerts){
    if(a.kind !== 'coin' || a.coin !== id || !a.active || (privacyOn && a.tpl === 'cost')) continue;
    out.push({kind: 'alert', usd: a.cur === 'USD' ? a.value : a.value / rate, label: a.op === 'above' ? '提醒 ≥' : '提醒 ≤',
              text: `${a.op === 'above' ? '漲到' : '跌到'} ${a.cur === 'USD' ? 'US$' : 'NT$'} ${fmtPrice(a.value, 'zh-TW')} 時提醒`});
  }
  return out;
}
const LEVEL_COLOR = {avg: '--mark-ev', alert: '--cat-alt'};
async function runOwnKline(div){
  const cid = div.dataset.coin, key = klineKey, btn = div.querySelector('.kline-toggle');
  const gone = ()=>!div.isConnected || key !== klineKey || !klineOpened.has(cid);
  if(gone()) return;
  btn.disabled = true; btn.textContent = '載入中…';
  if(cid === 'tether'){ klineNone(div, NO_USDT_PAIR); return; }
  let d;
  try{ [d] = await Promise.all([fetchCandles(cid, klineInt), ensureLwc()]); }
  catch(e){ if(!gone()) klineFail(div, window.LightweightCharts ? 'K 線資料下載失敗（可能是網路問題或被 API 限流），請稍後按「重試」。' : '圖表程式載入失敗，請稍後按「重試」，或切換到 TradingView。'); return; }
  if(gone()) return;
  if(!d){ klineNone(div, 'Binance、OKX 和 CoinGecko 都沒有這個幣的 K 線資料。'); return; }
  const body = div.querySelector('.kline-body');
  body.innerHTML = '<div class="own-chart"></div><div class="kline-legend"></div>';
  div.querySelector('.kline-title').textContent = `${getCoinDisplayName(cid)} K 線｜${d.name} ${d.pair}，以 ${d.unit} 計價（${d.bar}）`;
  const L = window.LightweightCharts, last = d.candles[d.candles.length - 1].close;
  const prec = last >= 1000 ? 1 : last >= 10 ? 2 : last >= 0.1 ? 4 : Math.min(12, 4 - Math.floor(Math.log10(last)));
  const box = body.querySelector('.own-chart');
  const chart = L.createChart(box, {
    autoSize: true, layout: {background: {color: 'transparent'}, textColor: cssVar('--muted'), attributionLogo: true},
    grid: {vertLines: {color: cssVar('--grid')}, horzLines: {color: cssVar('--grid')}},
    rightPriceScale: {borderColor: cssVar('--line')}, timeScale: {borderColor: cssVar('--line'), timeVisible: /h$/.test(klineInt)},
    localization: {locale: 'zh-TW'}, handleScroll: {vertTouchDrag: false} // 手機上直向滑動仍然捲動頁面
  });
  const up = cssVar('--up'), down = cssVar('--down');
  const series = chart.addCandlestickSeries({upColor: up, borderUpColor: up, wickUpColor: up, downColor: down, borderDownColor: down, wickDownColor: down,
    priceFormat: {type: 'price', precision: prec, minMove: +Math.pow(10, -prec).toFixed(prec)},
    // 價位線離目前的走勢不遠時，把它包進畫面
    autoscaleInfoProvider: orig=>{
      const r = orig();
      if(!r || !r.priceRange || !div._own) return r;
      const lo = r.priceRange.minValue, hi = r.priceRange.maxValue;
      const near = div._own.levels.map(x=>x.usd).filter(v=>v > lo * 0.6 && v < hi * 1.6);
      return Object.assign({}, r, {priceRange: {minValue: Math.min(lo, ...near), maxValue: Math.max(hi, ...near)}});
    }});
  div._own = {chart, series, d, prec, ts: Date.now(), lines: [], levels: [], sig: ''};
  setOwnData(div);
  chart.timeScale().setVisibleLogicalRange({from: d.candles.length - (box.clientWidth < 500 ? 60 : 130), to: d.candles.length + 4});
  div.dataset.state = 'open';
  btn.disabled = false; btn.textContent = '隱藏 K 線';
  drawKlineLevels(div);
}
function setOwnData(div){
  const o = div._own, tz = /h$/.test(klineInt) ? -new Date().getTimezoneOffset() * 60 : 0; // 圖表以 UTC 顯示時間，盤中週期先平移成本地時間
  o.series.setData(o.d.candles.map(c=>({time: Math.floor(c.t / 1000) + tz, open: c.open, high: c.high, low: c.low, close: c.close})));
}
function drawKlineLevels(div){
  const o = div._own, cid = div.dataset.coin, levels = klineLevels(cid), last = o.d.candles[o.d.candles.length - 1].close;
  const sig = JSON.stringify(levels);
  if(sig !== o.sig){
    o.sig = sig; o.levels = levels;
    o.lines.forEach(l=>o.series.removePriceLine(l));
    o.lines = levels.map(x=>o.series.createPriceLine({price: x.usd, color: cssVar(LEVEL_COLOR[x.kind]), lineWidth: 2, lineStyle: x.kind === 'avg' ? 2 : 1, axisLabelVisible: true, title: x.label}));
    o.series.applyOptions({}); // 重新計算上下範圍
  }
  const f = v => v.toLocaleString('en-US', {maximumFractionDigits: o.prec}), px = lastPrices[cid], usd = px ? Number(px.usd) : 0;
  const items = levels.map(x=>`<li><span class="lv-key ${x.kind}"></span>${esc(x.text)}（≈ ${f(x.usd)} ${o.d.unit}）：現價${last >= x.usd ? '高' : '低'} ${Math.abs((last / x.usd - 1) * 100).toFixed(1)}%</li>`).join('');
  const same = o.d.ex === selectedApi;
  setHtml(div.querySelector('.kline-legend'), `<ul>${items || `<li class="muted">${privacyOn && viewAvgCost(cid) > 0 ? '隱藏金額中，不顯示買入均價。' : '還沒有買入均價或監控中的價格提醒。'}</li>`}</ul>
    <div class="muted">圖表：${esc(o.d.name)} ${esc(o.d.pair)}，最新 ${f(last)} ${o.d.unit}｜頁首幣價：${esc(PRICE_SRC[selectedApi])}${usd > 0 ? `，US$ ${f(usd)}（${same ? '同一個來源，更新時間不同時會差一點' : `和圖表差 ${fmtPct((usd / last - 1) * 100)}`}）` : ''}</div>`);
}
// 刷新報價時：價位線馬上更新，K 線最多每分鐘重抓一次
async function refreshOwnKline(div){
  drawKlineLevels(div);
  const o = div._own;
  if(o.busy || document.hidden || Date.now() - o.ts < 55000) return;
  o.busy = true;
  try{
    const d = await fetchCandles(div.dataset.coin, klineInt, o.d.ex);
    if(d && div._own === o){ o.d = d; setOwnData(div); drawKlineLevels(div); }
  }catch(e){ /* 下次再試，先保留現在的圖 */ }
  o.busy = false; o.ts = Date.now();
}
function setKlineOpt(k, v){
  if(k === 'mode') klineMode = v; else klineInt = v;
  localStorage.setItem('kline_' + k, v);
  renderAllKlines();
}

/* ================= 小圖牆 ================= */
let wallDays = [7, 30, 90].includes(Number(localStorage.getItem('kline_wall'))) ? Number(localStorage.getItem('kline_wall')) : 30;
let wallRun = 0;
const wallPx = {}; // id → {日期: usd} 或 null（查不到）
const wallCoins = () => viewCoins().filter(c=>catOf(c) !== 'stable');
// 純 SVG 小折線：vals 收盤價，levels 價位；超出範圍太多的價位不畫
function sparkSvg(vals, levels){
  const W = 200, H = 60;
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const lv = levels.filter(x=>x.usd > lo * 0.7 && x.usd < hi * 1.4);
  lo = Math.min(lo, ...lv.map(x=>x.usd)); hi = Math.max(hi, ...lv.map(x=>x.usd));
  const y = v => (hi > lo ? H - 4 - (v - lo) / (hi - lo) * (H - 8) : H / 2).toFixed(1), n = vals.length;
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    lv.map(x=>`<line class="lv-${x.kind}" x1="0" x2="${W}" y1="${y(x.usd)}" y2="${y(x.usd)}"/>`).join('') +
    `<polyline points="${vals.map((v, i)=>`${(n > 1 ? i / (n - 1) * W : W).toFixed(1)},${y(v)}`).join(' ')}"/></svg>`;
}
function wallCell(id){
  const m = wallPx[id], p = lastPrices[id], cur = p ? Number(p.usd) : 0, from = addDays(localDateStr(), -wallDays);
  const ds = m ? Object.keys(m).filter(d=>d >= from).sort() : [], vals = ds.map(d=>m[d]);
  if(vals.length && cur > 0) vals.push(cur);
  const chg = vals.length > 1 ? (vals[vals.length - 1] / vals[0] - 1) * 100 : null, levels = klineLevels(id), avg = levels.find(x=>x.kind === 'avg');
  const sub = avg && cur > 0 ? `比均價${cur >= avg.usd ? '高' : '低'} ${Math.abs((cur / avg.usd - 1) * 100).toFixed(1)}%` : '';
  return `<button class="wall-cell" data-wall="${esc(id)}" title="${esc(getCoinDisplayName(id))}：看大張 K 線">
    <span class="wall-top"><b>${esc(coinSymbol(id))}</b><span class="${signCls(chg)}">${chg === null ? '' : fmtPct(chg)}</span></span>
    ${vals.length > 1 ? sparkSvg(vals, levels) : `<span class="wall-none muted">${m === undefined ? '載入中…' : '沒有歷史價格'}</span>`}
    <span class="wall-sub muted"><span>${p && Number(p.twd) > 0 ? 'NT$ ' + fmtPrice(Number(p.twd), 'zh-TW') : ''}</span><span>${sub}</span></span></button>`;
}
function drawWall(){ setHtml($('kline-wall'), wallCoins().map(wallCell).join('')); }
async function renderWall(){
  $('wall-section').hidden = !wallCoins().length;
  if(!tabOn('kline')) return;
  drawWall();
  const run = ++wallRun, from = addDays(localDateStr(), -90); // 一次抓 90 天，切換期間不用重抓
  for(const id of wallCoins()){
    let m = null;
    try{ m = await getUsdHistory(id, from); }catch(e){}
    if(run !== wallRun) return;
    const v = m && firstKey(m) ? m : null;
    if(wallPx[id] !== v){ wallPx[id] = v; drawWall(); }
  }
}
function openFromWall(id){
  const div = klineBlocks().find(x=>x.dataset.coin === id);
  if(!div) return;
  if(!klineOpened.has(id)) toggleKline(div);
  div.scrollIntoView({behavior: 'smooth', block: 'start'});
}

function initKline(){
  $('kline-mode').addEventListener('click', e=>{ const b = e.target.closest('[data-mode]'); if(b) setKlineOpt('mode', b.dataset.mode); });
  $('kline-int').addEventListener('click', e=>{ const b = e.target.closest('[data-int]'); if(b) setKlineOpt('int', b.dataset.int); });
  $('wall-range').addEventListener('click', e=>{
    const b = e.target.closest('[data-days]');
    if(!b) return;
    wallDays = Number(b.dataset.days); localStorage.setItem('kline_wall', wallDays);
    renderKlineCtl(); drawWall();
  });
  $('kline-wall').addEventListener('click', e=>{ const b = e.target.closest('[data-wall]'); if(b) openFromWall(b.dataset.wall); });
  $('kline-stable').open = localStorage.getItem('kline_stable') === '1';
  $('kline-stable').addEventListener('toggle', ()=>{ localStorage.setItem('kline_stable', $('kline-stable').open ? '1' : '0'); renderAllKlines(); });
}
