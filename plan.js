// 提醒計畫：備註、賣出／買回動作、底倉、執行紀錄與年度估算、回落提醒、MVRV／NUPL 指標。計算在 calc.js，initPlan 由 initApp 呼叫。

/* ================= 資料 ================= */
let floors = normalizeFloors(loadJSON('coin_floors', {}));
let execLog = (loadJSON('exec_log', []) || []);
execLog = Array.isArray(execLog) ? execLog.map(normalizeExec).filter(Boolean) : [];
function saveFloors(){ saveJSON('coin_floors', floors); markLocalChange(); }
function saveExecs(){ saveJSON('exec_log', execLog); markLocalChange(); }
// 套用備份：舊備份沒有這兩個欄位時，保留這台裝置現有的底倉與執行紀錄
function applyPlanBackup(data){
  if(data.floors && typeof data.floors === 'object'){ floors = normalizeFloors(data.floors); saveJSON('coin_floors', floors); }
  if(Array.isArray(data.exec_log)){ execLog = data.exec_log.map(normalizeExec).filter(Boolean); saveJSON('exec_log', execLog); }
  alertForm = null; floorForm = null;
}
// 持倉已經反映的執行紀錄（匯入、同步或手動改數量之後）不再另外扣
function settleExecs(){
  let ch = false;
  for(const id of new Set(execLog.filter(x=>x.pend).map(x=>x.coin))) if(settleExecList(execLog, id, totalQty(id))) ch = true;
  for(const id of CASH_IDS) if(settleStableList(execLog, id, totalQty(id))) ch = true;
  if(ch) saveExecs();
}
const effHold = id => Math.max(0, +(totalQty(id) + pendingQty(execLog, id)).toPrecision(12));
// 可用穩定幣（USDT＋USDC，視為等值美元）：持倉加上還沒反映的執行紀錄；完全沒有追蹤時是 null
const cashPart = id => totalQty(id) + pendingQty(execLog, id) + pendingStable(execLog, id);
function stableCash(){
  const ids = allCoinIds();
  if(!CASH_IDS.some(id=>ids.includes(id) || execLog.some(x=>x.stb === id && x.sPend))) return null;
  return Math.max(0, +CASH_IDS.reduce((t, id)=>t + cashPart(id), 0).toPrecision(12));
}
const planCtx = id => ({hold: effHold(id), floor: floors[id] ? floors[id].qty : 0, sold: soldStats(execLog, id).left, twd: priceOf(lastPrices, id).twd, usd: priceOf(lastPrices, id).usd, cash: stableCash()});
const alertPlanOf = a => alertPlan(a, a.coin ? planCtx(a.coin) : {});
const alertPlanText = (a, hide) => planText(alertPlanOf(a), coinSymbol(a.coin || ''), fmtTime(Date.now()), hide);

/* ================= 年度估算 ================= */
const regionOfExec = x => { const p = portfolios.find(p=>p.id === x.pf); return p ? p.region : x.region; }; // 投資組合的境內外設定改了，跟著新的算
function execTax(year = localDateStr().slice(0, 4)){
  // 記錄當時沒有均價、之後補上的：用現在的均價
  const list = execLog.map(x=>{ if(x.cost || x.side !== 'sell') return x; const p = portfolios.find(p=>p.id === x.pf), c = p ? Number(p.cost[x.coin]) || 0 : 0; return c > 0 ? Object.assign({}, x, {cost: c}) : x; });
  const r = execYear(list, year, regionOfExec), limit = Number(taxCfg.threshold) > 0 ? Number(taxCfg.threshold) : TAX_DEFAULTS.threshold;
  return Object.assign(r, {year, limit, level: r.overseas >= limit ? 2 : r.overseas >= limit * 0.8 ? 1 : 0});
}
function execTaxText(t, hide){
  if(!t.level) return '';
  return `${t.year} 年依執行紀錄估算，海外已實現獲利累計約 NT$ ${hide ? MASK : fmtMoney(t.overseas, 0)}${t.unknown ? `（另有 ${t.unknown} 筆缺均價無法計算）` : ''}，` +
    `${t.level === 2 ? '已達' : '接近'}全戶海外所得 NT$ ${fmtMoney(t.limit, 0)} 門檻，請注意最低稅負（估算僅供參考，不是正式報稅數字）`;
}
// 剛記錄一筆賣出後檢查；每個年度的「接近」「已達」各通知一次。執行紀錄只有網頁知道，所以有 Worker 時也由網頁推播
function checkExecTax(){
  const t = execTax(), last = loadJSON('exec_tax_warned', null) || {};
  if(!t.level || (last.year === t.year && last.level >= t.level)) return;
  saveJSON('exec_tax_warned', {year: t.year, level: t.level});
  const full = execTaxText(t, false), safe = execTaxText(t, true);
  addBanner('⚠ ' + (privacyOn ? safe : full));
  logEvent('alert', full, {mask: safe});
  pushRemote('稅務提醒：' + (pushMasked() ? safe : full), true);
}
function addBanner(text){
  const item = document.createElement('div');
  item.className = 'banner-item';
  item.innerHTML = `<span style="flex:1;"></span><button class="btn soft">知道了</button>`;
  item.querySelector('span').textContent = text;
  item.querySelector('button').onclick = ()=>item.remove();
  $('alert-banner').appendChild(item);
}

/* ================= 回落與指標的資料 ================= */
// Coin Metrics 社群 API 有 MVRV 的幣（CoinGecko id → 資產代號）；免金鑰、CC BY-NC 4.0（非商業使用、要標示來源）
const CM_ASSETS = {bitcoin: 'btc', ethereum: 'eth', litecoin: 'ltc', dogecoin: 'doge', cardano: 'ada', ripple: 'xrp', 'bitcoin-cash': 'bch', chainlink: 'link', uniswap: 'uni', aave: 'aave',
  stellar: 'xlm', algorand: 'algo', 'ethereum-classic': 'etc', dash: 'dash', zcash: 'zec'};
const isInd = k => k === 'mvrv' || k === 'nupl', isPlanKind = k => k === 'trail' || isInd(k);
const IND_TTL = 3*60*60*1000, IND_STALE = 4*24*60*60*1000, TRAIL_TTL = 60*60*1000, PLAN_RETRY = 5*60*1000;
let indCache = loadJSON('ind_cache', {}) || {}; // {資產: {v, time: 資料日期, at: 取得時間}}
let indErr = '', indErrAt = 0;
const trailMem = {}; // 幣種 → {ts, candles, name, err}
async function fetchMvrv(assets){
  const r = await apiFetch(`https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=${assets.join(',')}&metrics=CapMVRVCur&frequency=1d&limit_per_asset=1`, {retries: 1});
  if(!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json(), out = {};
  for(const x of Array.isArray(j.data) ? j.data : []){ const v = Number(x.CapMVRVCur); if(v > 0 && x.time) out[x.asset] = {v, time: x.time.slice(0, 19) + 'Z'}; }
  if(!Object.keys(out).length) throw new Error('沒有資料');
  return out;
}
// 需要時才抓；有抓到新資料回傳 true
async function ensurePlanData(){
  const now = Date.now(), on = priceAlerts.filter(a=>a.active && !a.done);
  let got = false;
  const jobs = [...new Set(on.filter(a=>a.kind === 'trail').map(a=>a.coin))].filter(id=>{ const c = trailMem[id]; return !c || now - c.ts > (c.err ? PLAN_RETRY : TRAIL_TTL); }).map(async id=>{
    try{
      const d = await fetchCandles(id, '1d');
      if(!d) throw new Error('找不到這個幣的日線資料');
      trailMem[id] = {ts: now, candles: d.candles, name: d.name, err: ''}; got = true;
    }catch(e){ trailMem[id] = Object.assign({candles: null}, trailMem[id], {ts: now, err: e.message}); }
  });
  const assets = [...new Set(on.filter(a=>isInd(a.kind)).map(a=>CM_ASSETS[a.coin]).filter(Boolean))].sort();
  if(assets.some(x=>!indCache[x] || now - indCache[x].at > IND_TTL) && now - indErrAt > PLAN_RETRY) jobs.push((async()=>{
    try{ for(const [k, v] of Object.entries(await fetchMvrv(assets))) indCache[k] = Object.assign(v, {at: now}); indErr = ''; indErrAt = 0; saveJSON('ind_cache', indCache); got = true; }
    catch(e){ indErr = e.message; indErrAt = now; }
  })());
  await Promise.all(jobs);
  if(jobs.length) renderAlerts();
  return got;
}
// 回落／指標提醒目前的值：{cur, hit, more}；資料不足回傳 null（不判斷）
function planKindState(a, fresh){
  if(a.kind === 'trail'){
    const c = trailMem[a.coin], p = fresh[a.coin];
    if(!c || !c.candles || !p) return null;
    const t = trailState(c.candles, a.days, Number(p.usd), Date.now());
    if(!t) return null;
    if(t.at > Math.max(...c.candles.map(x=>x.t)) && t.high === t.price) c.candles.push({t: t.at, high: t.high}); // 日線一小時才更新一次，期間的新高先記住
    return {cur: t.drop, hit: t.drop >= a.value, more: {high: t.high, highAt: t.at}, covered: t.covered};
  }
  const m = indCache[CM_ASSETS[a.coin]];
  if(!m || !(m.v > 0) || !(Date.now() - Date.parse(m.time) < IND_STALE)) return null;
  const cur = a.kind === 'mvrv' ? m.v : 1 - 1 / m.v;
  return {cur, hit: a.op === 'above' ? cur >= a.value : cur <= a.value, more: {time: m.time, gotAt: m.at}};
}
const usdText = v => `US$ ${fmtMoney(v, v < 1 ? 8 : 2)}`;
const highText = a => `高點 ${usdText(a.high)}（${new Date(a.highAt).toISOString().slice(0, 10)}）`;
// 觸發時的補充說明（和 Worker 的推播一致）
function planKindDetail(a, cur){
  if(a.kind === 'trail') return a.high ? `${highText(a)}，目前 ${usdText(a.high * (1 - cur / 100))}，回落 ${cur.toFixed(2)}%` : `回落 ${cur.toFixed(2)}%`;
  return `目前 ${a.kind.toUpperCase()} ${cur.toFixed(3)}${a.time ? `，資料日期 ${a.time.slice(0, 10)}` : ''}，來源 Coin Metrics${a.gotAt ? `，${fmtTime(a.gotAt)} 取得` : ''}`;
}
function planKindDesc(a){
  const who = getCoinDisplayName(a.coin);
  return a.kind === 'trail' ? `${who} 從近 ${a.days} 天高點回落 ≥ ${a.value}%` : `${who} ${a.kind.toUpperCase()} ${a.op === 'above' ? '≥' : '≤'} ${a.value}`;
}
// 清單上的資料來源與更新時間；抓不到時說明，不拿舊值或假資料頂替
function planDataHtml(a){
  if(!isPlanKind(a.kind) || a.done) return '';
  if(a.kind === 'trail'){
    if(!a.active) return '';
    const c = trailMem[a.coin], s = lastPrices[a.coin] ? planKindState(a, lastPrices) : null;
    const bad = c && c.err ? `<span class="warn">⚠ 最高價抓取失敗（${esc(c.err)}），稍後重試</span>` : '';
    if(!s) return bad || '等待最高價資料（下次更新價格時檢查）';
    return `${esc(highText(s.more))}，目前回落 ${s.cur.toFixed(2)}%｜來源 ${esc(c.name)} 日線，${fmtTime(c.ts)} 更新${s.covered < a.days - 1 ? `（只有 ${s.covered} 天資料）` : ''}${bad ? '｜' + bad : ''}`;
  }
  const m = indCache[CM_ASSETS[a.coin]], bad = indErr ? `<span class="warn">⚠ 抓取失敗（${esc(indErr)}），稍後重試</span>` : '';
  if(!m) return bad || '等待指標資料';
  const v = a.kind === 'mvrv' ? m.v : 1 - 1 / m.v, old = Date.now() - Date.parse(m.time) >= IND_STALE;
  return `目前 ${a.kind.toUpperCase()} ${v.toFixed(3)}｜資料日期 ${esc(m.time.slice(0, 10))}，來源 <a href="https://coinmetrics.io/" target="_blank" rel="noopener">Coin Metrics</a>（CC BY-NC 4.0），${fmtTime(m.at)} 取得` +
    `${old ? '｜<span class="warn">⚠ 資料太舊，暫不判斷</span>' : ''}${bad ? '｜' + bad : ''}`;
}

/* ================= 提醒清單：動作、備註、執行紀錄、編輯 ================= */
let alertForm = null; // 清單裡開著的表單 {id, mode: 'edit'|'exec'}；開著時不重畫清單，避免打字被打斷
const SIDE = {sell: ['🔴', '賣出'], buy: ['🟢', '買回']};
const sideChip = s => SIDE[s] ? `<span class="side-chip ${s}">${SIDE[s][0]} ${SIDE[s][1]}</span> ` : '';
const execsOf = a => execLog.filter(x=>x.aid === a.id);
function execProfitText(x){
  if(x.side !== 'sell') return '';
  const c = x.cost || (execTaxCost(x)), g = c > 0 ? (x.twd - c) * x.qty : null;
  return g === null ? '｜獲利無法計算（沒有買入均價）' : `｜估算獲利 NT$ ${M(fmtSigned(g, 0))}`;
}
function execTaxCost(x){ const p = portfolios.find(p=>p.id === x.pf); return p ? Number(p.cost[x.coin]) || 0 : 0; }
function execText(x){
  const px = x.cur === 'USD' ? usdText(x.usd) : `NT$ ${fmtMoney(x.twd, x.twd < 1 ? 8 : 2)}`;
  return `${x.date} 以 ${px} ${SIDE[x.side][1]} ${M(fmtQty(x.qty))} ${coinSymbol(x.coin)}${execProfitText(x)}`;
}
// 清單上每條賣出／買回提醒目前的額度
function planLeftText(a){
  if(a.done || !a.coin || !SIDE[a.act]) return '';
  if(a.act === 'sell'){
    const c = planCtx(a.coin), left = Math.max(0, +(c.hold - c.floor).toPrecision(12));
    return `目前還剩可賣 ${M(fmtQty(left))} ${coinSymbol(a.coin)}（持倉 ${M(fmtQty(c.hold))} − 底倉 ${M(fmtQty(c.floor))}${pendingQty(execLog, a.coin) ? '，已計入執行紀錄' : ''}）`;
  }
  const cash = stableCash();
  if(cash === null) return '目前可用穩定幣 0（持倉中沒有 USDT／USDC）';
  return `目前可用穩定幣 ${M(fmtMoney(cash))}（USDT ${M(fmtMoney(cashPart('tether')))}＋USDC ${M(fmtMoney(cashPart('usd-coin')))}${CASH_IDS.some(id=>pendingStable(execLog, id)) ? '，已計入執行紀錄' : ''}）`;
}
/* ---------- 按幣種折疊：只是顯示方式，展開狀態存在這台裝置（alert_groups_open），不進備份也不觸發同步 ---------- */
let alertOpen = new Set([].concat(loadJSON('alert_groups_open', null) || []));
const STATE_LABEL = {on: '監控中', hit: '已觸發', done: '已執行', off: '已暫停'};
const stateChip = a => `<span class="state-chip ${alertState(a)}">${STATE_LABEL[alertState(a)]}</span> `;
const alertGroupName = key => key === ALERT_GLOBAL ? '全域提醒' : coinSymbol(key);
const groupHead = key => [...document.querySelectorAll('#alert-list [data-group]')].find(b=>b.dataset.group === key);
// 標題上的動作：賣出 15%、買回 25,000 USDT…
function tierAct(a){
  if(!SIDE[a.act]) return '只提醒';
  const how = a.act === 'sell' ? (a.pct ? `可賣部位的 ${a.pct}%` : '') : a.pct ? `已賣出部位的 ${a.pct}%` : a.cpct ? `可用穩定幣的 ${a.cpct}%` : a.amt ? (a.unit ? `${M(fmtMoney(a.amt))} ${a.unit}` : `NT$ ${M(fmtMoney(a.amt))}`) : '';
  return `${SIDE[a.act].join('\u00a0')}${how ? ' ' + how : ''}`;
}
function groupNextText(key, items){
  const on = items.filter(a=>alertState(a) === 'on').length;
  if(key === ALERT_GLOBAL) return on ? `${on} 條監控中` : '沒有監控中的提醒';
  const px = priceOf(lastPrices, key).usd, n = nextTier(items, px, twdPerUsd(key));
  if(!n) return !on ? '沒有監控中的提醒' : items.some(a=>alertState(a) === 'on' && a.kind === 'coin') ? '下一階：等待價格' : `沒有監控中的價格提醒（其他類型 ${on} 條監控中）`;
  const a = n.a, hide = privacyOn && a.tpl === 'cost'; // 由均價算出的門檻，隱藏金額時不顯示
  return `下一階 ${a.op === 'above' ? '≥' : '≤'} ${a.cur === 'USD' ? 'US$' : 'NT$'} ${hide ? MASK : fmtMoney(a.value, a.value < 1 ? 8 : 2)}${hide ? '' : `（距現價 ${fmtPct(n.dist)}）`}　${tierAct(a)}`;
}
function groupLeftText(key, items){
  if(key === ALERT_GLOBAL) return '';
  const out = [];
  if(items.some(a=>a.act === 'sell')){
    const c = planCtx(key), left = Math.max(0, +(c.hold - c.floor).toPrecision(12));
    out.push(`還剩可賣 ${M(fmtQty(left))} ${coinSymbol(key)}${left > 0 ? '' : c.floor > 0 ? '（已達底倉）' : '（沒有持倉）'}`);
  }
  if(items.some(a=>a.act === 'buy')) out.push(`可用穩定幣 ${M(fmtMoney(stableCash() || 0))}`);
  return out.join('｜');
}
function groupHeadHtml({key, items}){
  const hit = items.filter(alertPending).length, left = groupLeftText(key, items);
  return `<span class="al-g-top"><span class="al-g-arrow" aria-hidden="true">▶</span><b>${esc(alertGroupName(key))}</b><span class="muted">${items.length} 條</span>${hit ? `<span class="state-chip hit">🔔 ${hit} 條已觸發待處理</span>` : ''}</span>` +
    `<span class="al-g-info">${esc(groupNextText(key, items))}</span>${left ? `<span class="al-g-info">💰 ${esc(left)}</span>` : ''}`;
}
function alertGroupHtml(g, i){
  const open = alertOpen.has(g.key), list = g.key === ALERT_GLOBAL ? g.items : sortAlerts(g.items, twdPerUsd(g.key)), secs = new Set(list.map(alertSection));
  let last = null;
  const body = list.map(a=>{
    const s = alertSection(a), t = secs.size > 1 && s !== last ? `<div class="al-sec">${['賣出（價格由低到高）', '買回（價格由高到低）', '其他提醒'][s]}</div>` : '';
    last = s;
    return t + alertItemHtml(a);
  }).join('');
  return `<div class="al-group${g.items.some(alertPending) ? ' has-hit' : ''}"><button type="button" class="al-g-head" data-group="${esc(g.key)}" aria-expanded="${open}" aria-controls="al-g-${i}">${groupHeadHtml(g)}</button><div class="al-g-body" id="al-g-${i}"${open ? '' : ' hidden'}>${body}</div></div>`;
}
// 編輯表單開著時清單不重畫，但標題（下一階、已觸發）照樣更新
function refreshGroupHeads(groups){
  $('alert-list')._html = null;
  for(const g of groups){ const b = groupHead(g.key); if(b){ setHtml(b, groupHeadHtml(g)); b.parentElement.classList.toggle('has-hit', g.items.some(alertPending)); } }
}
// 直接切換畫面、不重畫，正在輸入的表單才不會被清掉
function setAlertGroups(keys, open){
  for(const k of keys){
    if(open) alertOpen.add(k); else alertOpen.delete(k);
    const b = groupHead(k);
    if(b){ b.setAttribute('aria-expanded', String(open)); b.nextElementSibling.hidden = !open; }
  }
  $('alert-list')._html = null; // 畫面已經和上次產生的 HTML 不同，下次一定重畫
  saveJSON('alert_groups_open', [...alertOpen]);
}
const toggleAllAlertGroups = open => setAlertGroups(open ? groupAlerts(priceAlerts, []).map(g=>g.key) : [...alertOpen], open);
function alertExtraHtml(a){
  const p = a.done ? null : alertPlanOf(a), plan = p ? screenText(alertPlanText(a, privacyOn)) : '', data = planDataHtml(a), left = planLeftText(a);
  return (data ? `<div class="al-line muted">${data}</div>` : '') + (plan ? `<div class="al-line al-plan${p.short ? ' warn' : ''}">👉 ${esc(plan)}</div>` : '') + (left ? `<div class="al-line al-left">💰 ${esc(left)}</div>` : '') + (a.note ? `<div class="al-line al-note">📝 ${esc(a.note)}</div>` : '') +
    execsOf(a).map(x=>`<div class="al-line al-exec">✅ ${esc(execText(x))}${pendHtml(x)}</div>`).join('') + (alertForm && alertForm.id === a.id ? alertFormHtml(a) : '');
}
const pendWhat = x => [x.pend ? `持倉還沒反映，建議數量已先${x.side === 'sell' ? '扣掉' : '加上'}` : '', x.sPend ? `${coinSymbol(x.stb)} 餘額還沒反映，可用穩定幣已先${x.side === 'sell' ? '加上' : '扣掉'} ${M(fmtMoney(x.qty * x.usd))}` : ''].filter(Boolean).join('；');
const pendHtml = x => x.pend || x.sPend ? ` <span class="muted">（${esc(pendWhat(x))}）</span> <button class="btn soft" data-settle="${esc(x.id)}">持倉已更新</button>` : '';
function alertButtonsHtml(a){
  return (a.done ? '<button class="btn soft" data-act="undo-exec">撤銷執行</button>' : '') + (a.coin && !a.done ? '<button class="btn soft" data-act="exec">已執行</button>' : '') + '<button class="btn soft" data-act="edit">編輯</button>';
}
// 買回方式：pct 已賣出數量的 %、amt 金額、cpct 可用穩定幣的 %
const BUY_MODES = [['pct', '以百分比買回（已賣出數量的 %）'], ['amt', '以金額買回'], ['cpct', '以金額買回（可用穩定幣的 %）']];
const buyModeOf = a => a.cpct ? 'cpct' : a.amt ? 'amt' : 'pct';
const CASH_UNIT = {USDT: 'tether', USDC: 'usd-coin'};
// 執行時預選的穩定幣：提醒指定的，否則餘額較多的；舊的台幣金額不計
function defaultStable(a){
  if(CASH_IDS.includes(a.coin) || (a.act === 'buy' && a.amt && !a.unit)) return '';
  return CASH_UNIT[a.unit] || (cashPart('usd-coin') > cashPart('tether') ? 'usd-coin' : 'tether');
}
// 編輯表單只顯示目前動作與買回方式用得到的欄位
function syncEditForm(){
  const f = readAlertForm(), box = document.querySelector('#alert-list .al-form');
  if(!box || !('act' in f)) return;
  const mode = f.act === 'buy' ? f.mode : f.act === 'sell' ? 'pct' : '';
  box.querySelectorAll('[data-m]').forEach(l=>{ l.hidden = l.dataset.m === 'buy' ? f.act !== 'buy' : l.dataset.m !== mode; });
  box.querySelector('[data-pct-label]').textContent = f.act === 'buy' ? '買回已賣出部位的' : '賣出可賣部位的';
}
const numInput = (name, v, extra = '') => `<input type="number" min="0" step="any" data-f="${name}" value="${v == null || !isFinite(v) ? '' : esc(v)}" ${extra}>`;
function alertFormHtml(a){
  const bm = buyModeOf(a), hid = m => (m === 'buy' ? a.act === 'buy' : a.act === 'buy' ? m === bm : a.act === 'sell' && m === 'pct') ? '' : ' hidden';
  const opt = (v, t, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(t)}</option>`;
  const end = `<div class="alert-form"><button class="btn" data-act="form-ok">${alertForm.mode === 'edit' ? '儲存' : '確認已執行'}</button><button class="btn soft" data-act="form-cancel">取消</button></div><div class="warn al-err" role="alert"></div>`;
  if(alertForm.mode === 'edit') return `<div class="al-form">${a.coin ? `<div class="alert-form"><label>動作 <select data-f="act">${opt('', '只提醒', a.act || '')}${opt('sell', '賣出', a.act)}${opt('buy', '買回', a.act)}</select></label>
      <label data-m="buy"${hid('buy')}>買回方式 <select data-f="mode">${BUY_MODES.map(([v, t])=>opt(v, t, bm)).join('')}</select></label>
      <label data-m="pct"${hid('pct')}><span data-pct-label>${a.act === 'buy' ? '買回已賣出部位的' : '賣出可賣部位的'}</span> ${numInput('pct', a.pct, 'max="100" style="width:80px;"')} %</label>
      <label data-m="amt"${hid('amt')}>金額 ${numInput('amt', a.amt, 'style="width:110px;"')} <select data-f="unit" aria-label="買回金額的幣別">${['USDT', 'USDC'].map(u=>opt(u, u, a.amt && !a.unit ? 'TWD' : a.unit || 'USDT')).join('')}${opt('TWD', 'NT$', a.amt && !a.unit ? 'TWD' : '')}</select></label>
      <label data-m="cpct"${hid('cpct')}>可用穩定幣（USDT＋USDC）的 ${numInput('cpct', a.cpct, 'max="100" style="width:80px;"')} %</label></div>` : ''}
    <div class="alert-form"><input type="text" class="note-input" data-f="note" maxlength="${NOTE_MAX}" value="${esc(a.note || '')}" placeholder="備註：觸發時要做什麼，例：賣出可賣部分的 10%" aria-label="備註"></div>${end}</div>`;
  const side = a.act || (a.kind === 'coin' && a.op === 'below' && !a.tpl ? 'buy' : 'sell'), cur = a.cur === 'TWD' ? 'TWD' : 'USD';
  const px = a.hitPx && a.hitPx.usd > 0 && a.hitPx.twd > 0 ? a.hitPx : priceOf(lastPrices, a.coin), pfs = execPfs(a.coin);
  const p = alertPlan(a, Object.assign(planCtx(a.coin), {twd: px.twd, usd: px.usd})), stb = defaultStable(a); // 數量用預帶的價格換算，兩個數字才對得起來
  return `<div class="al-form"><div class="alert-form"><label>動作 <select data-f="side">${opt('sell', '賣出', side)}${opt('buy', '買回', side)}</select></label>
      <label>價格 ${numInput('price', cleanNum(cur === 'USD' ? px.usd : px.twd, 'cost') || null)}</label><select data-f="cur" aria-label="幣別">${opt('USD', 'USD', cur)}${opt('TWD', 'TWD', cur)}</select>
      <label>數量 ${numInput('qty', p && p.qty > 0 ? cleanNum(p.qty) : null)} ${esc(coinSymbol(a.coin))}</label><label>日期 <input type="date" data-f="date" value="${localDateStr()}" max="${localDateStr()}"></label></div>
    <div class="alert-form">${pfs.length > 1 ? `<label>投資組合 <select data-f="pf">${pfs.map(x=>opt(x.id, x.name, pfs[0].id)).join('')}</select></label>` : ''}
      <label>收到或付出 <select data-f="stb">${opt('tether', 'USDT', stb)}${opt('usd-coin', 'USDC', stb)}${opt('', '其他（不計入穩定幣）', stb)}</select></label>
      <label>持有數量與穩定幣 <select data-f="pend"><option value="1">還沒更新（之後會記交易、匯入或同步）</option><option value="">已經是成交後的數量</option></select></label></div>
    <div class="muted" style="font-size:13px;">預帶觸發當時的價格與建議數量，請改成實際成交的數字。這裡只留紀錄、用來重算後續階梯、可用穩定幣和估算獲利，不會新增交易或修改持倉；USD 用目前匯率換算台幣。</div>${end}</div>`;
}
const execPfs = id => { const h = portfolios.filter(p=>Number(p.holding[id]) > 0), c = portfolios.filter(p=>p.cryptos.includes(id)); return h.length ? h : c.length ? c : portfolios.slice(0, 1); };
function readAlertForm(){
  const o = {}; document.querySelectorAll('#alert-list .al-form [data-f]').forEach(i=>{ o[i.dataset.f] = i.value; }); return o;
}
// 動作欄位 → {act, pct} 或 {act, amt, unit?} 或 {act, cpct}；格式不對回傳 {err}
function readPlan({act, mode, pct, amt, unit, cpct}){
  const out = {}, has = v => v !== '' && v != null;
  if(!['sell', 'buy'].includes(act)) return out;
  out.act = act;
  if(act === 'buy' && mode === 'amt'){
    amt = Number(amt);
    if(!(amt > 0) || !isFinite(amt)) return {err: '請輸入大於 0 的買回金額。'};
    out.amt = amt; if(unit in CASH_UNIT) out.unit = unit; // 沒有 unit = 台幣金額
    return out;
  }
  if(act === 'buy' && mode === 'cpct'){
    cpct = Number(cpct);
    if(!(cpct > 0 && cpct <= 100)) return {err: '可用穩定幣的百分比請輸入大於 0、最多 100 的數字。'};
    out.cpct = cpct; return out;
  }
  if(has(pct)){ pct = Number(pct); if(!(pct > 0 && pct <= 100)) return {err: '百分比請輸入大於 0、最多 100 的數字（可空白）。'}; out.pct = pct; }
  return out;
}
function setAlertPlan(a, plan, note){
  for(const k of ['act', 'pct', 'amt', 'unit', 'cpct', 'note']) delete a[k];
  Object.assign(a, plan);
  note = normalizeNote(note);
  if(note) a.note = note;
}
// 標記已執行；回傳錯誤訊息或 ''
function recordExec(a, f){
  settleExecs();
  const price = Number(f.price), qty = Number(f.qty), rate = twdPerUsd(a.coin), side = f.side === 'buy' ? 'buy' : 'sell', today = localDateStr();
  if(!(price > 0)) return '請輸入實際成交價格。';
  if(!(qty > 0)) return '請輸入實際成交數量。';
  if(!/^\d{4}-\d{2}-\d{2}$/.test(f.date) || f.date > today) return '請選擇今天或更早的日期。';
  const c = planCtx(a.coin);
  if(side === 'sell' && f.pend && qty > (c.hold - c.floor) * (1 + 1e-9) && !confirm(qty > c.hold * (1 + 1e-9) ? '賣出數量超過目前持有的數量，確定要記錄嗎？' : '賣出數量超過可賣部位，會動到底倉，確定要記錄嗎？')) return '已取消，沒有記錄。';
  const stb = CASH_IDS.includes(f.stb) && f.stb !== a.coin ? f.stb : '', spent = qty * (f.cur === 'USD' ? price : price / rate);
  if(side === 'buy' && f.pend && stb && spent > (c.cash || 0) * (1 + 1e-9) && !confirm(`這筆花費約 ${fmtMoney(spent)} 美元，超過目前可用穩定幣（${M(fmtMoney(c.cash || 0))}），確定要記錄嗎？`)) return '已取消，沒有記錄。';
  const p = portfolios.find(x=>x.id === f.pf) || execPfs(a.coin)[0];
  const x = normalizeExec({id: newPfId(), aid: a.id, coin: a.coin, side, qty, twd: f.cur === 'USD' ? price * rate : price, usd: f.cur === 'USD' ? price : price / rate, cur: f.cur, date: f.date, at: Date.now(),
    cost: side === 'sell' ? Number(p.cost[a.coin]) || null : null, pf: p.id, region: p.region, desc: alertDesc(a, a.tpl === 'cost'), pend: !!f.pend, base: totalQty(a.coin),
    stb, sPend: !!f.pend && !!stb, sBase: stb ? totalQty(stb) : 0});
  if(!x) return '資料不正確，請檢查數字。';
  execLog.push(x);
  saveExecs();
  a.active = false; a.done = Date.now(); delete a.off;
  savePriceAlerts();
  if(side === 'sell') checkExecTax();
  return '';
}
// 刪除一筆執行紀錄；對應的提醒回到「已暫停」，要自己按重新啟用（off：在那之前 Worker 也不檢查）
function deleteExec(id){
  const x = execLog.find(e=>e.id === id);
  if(!x) return;
  execLog = execLog.filter(e=>e !== x);
  saveExecs();
  const a = priceAlerts.find(p=>p.id === x.aid);
  if(a && a.done && !execsOf(a).length){ delete a.done; a.active = false; a.off = true; savePriceAlerts(); }
}
function onAlertPlanClick(act, a){
  if(act === 'edit' || act === 'exec'){ alertForm = {id: a.id, mode: act}; renderAlerts(true); const i = document.querySelector(`#alert-list .al-form [data-f="${act === 'edit' ? 'note' : 'price'}"]`); if(i) i.focus(); return; }
  if(act === 'form-cancel') alertForm = null;
  else if(act === 'undo-exec'){
    if(!confirm('撤銷這個提醒的執行紀錄？提醒會維持暫停，需要時再按「重新啟用」。')) return;
    const l = execsOf(a);
    l.forEach(x=>deleteExec(x.id));
    if(!l.length){ delete a.done; a.off = true; savePriceAlerts(); }
  }else if(act === 'form-ok'){
    const f = readAlertForm();
    let err = '';
    if(alertForm.mode === 'exec') err = recordExec(a, f);
    else { const plan = readPlan(f); if(plan.err) err = plan.err; else { setAlertPlan(a, plan, f.note); savePriceAlerts(); } }
    if(err){ document.querySelector('#alert-list .al-err').textContent = err; return; }
    alertForm = null;
  }
  renderAlerts(true);
}

/* ================= 新增提醒的動作與備註欄位 ================= */
const alertFormCoin = () => { const t = $('alert-target').value; return t.startsWith('__') ? null : t; };
function readNewPlan(){ return alertFormCoin() ? readPlan({act: $('alert-act').value, mode: $('alert-mode').value, pct: $('alert-pct').value, amt: $('alert-amt').value, unit: $('alert-unit').value, cpct: $('alert-cpct').value}) : {}; }
function clearNewPlan(){ for(const id of ['alert-note', 'alert-pct', 'alert-amt', 'alert-cpct', 'alert-below']) $(id).value = ''; $('alert-act').value = ''; $('alert-mode').value = 'pct'; $('alert-unit').value = 'USDT'; updatePlanFormUI(); }
function updatePlanFormUI(){
  const coin = alertFormCoin(), act = coin ? $('alert-act').value : '', s = act === 'buy' ? soldStats(execLog, coin) : null;
  $('alert-act-row').hidden = !coin;
  const mode = act === 'buy' ? $('alert-mode').value : act ? 'pct' : '';
  $('alert-mode-row').hidden = act !== 'buy';
  $('alert-pct-row').hidden = mode !== 'pct';
  $('alert-pct-label').textContent = act === 'buy' ? '買回已賣出部位的' : '賣出可賣部位的';
  $('alert-amt-row').hidden = mode !== 'amt';
  $('alert-cpct-row').hidden = mode !== 'cpct';
  $('alert-days-row').hidden = !coin || $('alert-cur').value !== 'TRAIL';
  $('alert-below-row').hidden = !(s && s.avgUsd > 0 && ['USD', 'TWD'].includes($('alert-cur').value));
  if(s && s.avgUsd > 0) $('alert-below-avg').textContent = $('alert-cur').value === 'USD' ? usdText(s.avgUsd) : `NT$ ${fmtMoney(s.avgTwd)}`;
  const plan = readNewPlan(), p = plan.act && coin ? alertPlan(Object.assign({coin}, plan), planCtx(coin)) : null;
  $('alert-plan-preview').textContent = plan.err ? '⚠ ' + plan.err : p ? screenText(planText(p, coinSymbol(coin), fmtTime(Date.now()), privacyOn)) : '';
  $('alert-plan-preview').className = p && p.short ? 'warn' : 'muted';
}
function onAlertAct(){ if($('alert-act').value === 'buy' && $('alert-op').dataset.mode !== 'pct') $('alert-op').value = 'below'; updatePlanFormUI(); }
// 「賣出均價下方 N%」換算成門檻價格
function onAlertBelow(){
  const v = parseFloat($('alert-below').value), s = soldStats(execLog, alertFormCoin()), avg = $('alert-cur').value === 'USD' ? s.avgUsd : s.avgTwd;
  if(v >= 0 && v < 100 && avg > 0){ $('alert-value').value = cleanNum(avg * (1 - v / 100), 'cost'); $('alert-op').value = 'below'; }
}

/* ================= 底倉設定、執行紀錄 ================= */
function renderFloors(){
  const sel = $('floor-coin'), prev = sel.value, ids = [...new Set([...allCoinIds(), ...Object.keys(floors)])];
  setHtml(sel, ids.map(id=>`<option value="${esc(id)}">${esc(coinSymbol(id))}</option>`).join(''));
  if(ids.includes(prev)) sel.value = prev;
  if(floorForm && !floors[floorForm.id]) floorForm = null;
  const list = $('floor-list'), keys = Object.keys(floors);
  if(!keys.length){ setHtml(list, '<div class="muted" style="font-size:13px;">還沒有設定底倉：全部持倉都算可賣部位。</div>'); return; }
  // 每列各自更新：編輯中的那一列內容不變就不重畫，刷新價格或持倉時輸入不會被清掉
  if(list._html){ list.innerHTML = ''; list._html = null; }
  for(const el of [...list.children]) if(!floors[el.dataset.floor]) el.remove();
  for(const id of keys){
    let el = floorRow(id);
    if(!el){ el = document.createElement('div'); el.dataset.floor = id; list.appendChild(el); }
    setHtml(el, floorForm && floorForm.id === id ? floorFormHtml() : floorRowHtml(id));
  }
  if(floorForm) previewFloor();
}
let floorForm = null; // 編輯中的底倉 {id, mode, value}：開啟當時的值
const floorRow = id => [...$('floor-list').children].find(e=>e.dataset.floor === id);
function floorRowHtml(id){
  const f = floors[id], h = effHold(id), left = Math.max(0, +(h - f.qty).toPrecision(12)), s = esc(coinSymbol(id));
  return `<div class="alert-item"><div><b>${s}</b> 底倉 ${M(fmtQty(f.qty))}${f.mode === 'pct' ? `<span class="muted">（${fmtTime(f.at)} 設定：當時持倉 ${M(fmtQty(f.base))} 的 ${f.pct}%，固定不變）</span>` : ''}<br>
      <span class="${left > 0 ? 'muted' : 'warn'}" style="font-size:13px;">目前持倉 ${M(fmtQty(h))}，${left > 0 ? `可賣 ${M(fmtQty(left))}` : '已達底倉，不再賣出'}</span></div>
      <div class="actions"><button class="btn soft" data-floor-act="edit" aria-label="編輯 ${s} 底倉">編輯</button><button class="btn danger" data-floor-act="del" aria-label="刪除 ${s} 底倉">刪除</button></div></div>`;
}
// 隱藏金額時不把原本的數量帶進輸入框
function floorFormHtml(){
  const {id, mode, value} = floorForm, s = esc(coinSymbol(id)), hide = privacyOn && mode === 'qty';
  return `<div class="floor-form"><b>編輯 ${s} 底倉</b>
    <div class="alert-form"><select data-fl="mode" aria-label="${s} 底倉設定方式"><option value="qty"${mode === 'qty' ? ' selected' : ''}>固定數量</option><option value="pct"${mode === 'pct' ? ' selected' : ''}>目前持倉的 %</option></select>
      <input type="number" inputmode="decimal" min="0" step="any" data-fl="value" value="${hide ? '' : esc(value)}" placeholder="${hide ? '已隱藏，請輸入新數值' : ''}" aria-label="${s} 底倉數值"></div>
    <div class="floor-msg" role="status" aria-live="polite"></div>
    <div class="alert-form"><button class="btn" data-floor-act="save">儲存</button><button class="btn soft" data-floor-act="cancel">取消</button></div></div>`;
}
const floorField = k => floorRow(floorForm.id).querySelector(`[data-fl="${k}"]`);
const readFloorForm = () => floorEdit(floorField('mode').value, floorField('value').value, effHold(floorForm.id), Date.now());
function floorErrText(err, id){
  const max = `${M(effHold(id).toLocaleString('en-US', {maximumSignificantDigits: 12}))} ${coinSymbol(id)}`;
  return {empty: `請輸入數字，不能空白（最多 ${max}）。`, neg: '底倉不能是負數。', zero: '底倉要大於 0；不想留底倉請取消編輯後按「刪除」。', pct: '百分比最多 100。',
    nohold: '這個幣目前沒有持倉，無法修改底倉；原本的設定會保留。', over: `底倉不能超過目前持倉，最多可設 ${max}。`}[err];
}
function floorMsg(text, warn){ const m = floorRow(floorForm.id).querySelector('.floor-msg'); if(m.textContent !== text) m.textContent = text; m.classList.toggle('warn', !!warn); }
function previewFloor(){
  const id = floorForm.id, r = readFloorForm();
  if(r.err) floorMsg('⚠ ' + floorErrText(r.err, id), true);
  else floorMsg(`新底倉 ${M(fmtQty(r.f.qty))} ${coinSymbol(id)}（原本 ${M(fmtQty(floors[id].qty))}）→ 可賣 ${M(fmtQty(r.left))}（持倉 ${M(fmtQty(effHold(id)))} − 底倉 ${M(fmtQty(r.f.qty))}）`, false);
}
// 切換方式時把目前的數值換算過去，避免 40% 變成 40 顆
function switchFloorMode(){
  const mode = floorField('mode').value, i = floorField('value'), h = effHold(floorForm.id), v = Number(i.value);
  if(i.value !== '' && h > 0 && v > 0) i.value = mode === 'pct' ? cleanNum(v / h * 100) : +(h * v / 100).toPrecision(12);
  previewFloor();
}
function openFloorForm(id){
  const f = floors[id];
  settleExecs();
  floorForm = {id, mode: f.mode, value: f.mode === 'pct' ? f.pct : f.qty};
  renderFloors();
  const i = floorField('value'); i.focus(); i.select();
}
function closeFloorForm(){
  const id = floorForm.id;
  floorForm = null;
  renderFloors();
  const b = floorRow(id) && floorRow(id).querySelector('[data-floor-act="edit"]');
  if(b) b.focus({preventScroll: true});
}
function saveFloorEdit(){
  settleExecs();
  const id = floorForm.id, old = floors[id], r = readFloorForm();
  if(r.err){ floorMsg('⚠ ' + floorErrText(r.err, id), true); floorField('value').focus(); return; }
  const same = r.f.mode === old.mode && r.f.qty === old.qty && r.f.pct === old.pct;
  if(!same){ floors[id] = r.f; saveFloors(); }
  closeFloorForm();
  $('floor-status').textContent = same ? `${coinSymbol(id)} 底倉沒有變更。` : `已更新 ${coinSymbol(id)} 底倉：${M(fmtQty(old.qty))} → ${M(fmtQty(r.f.qty))}，可賣 ${M(fmtQty(r.left))}。${workerOn() ? '幾秒後自動同步到背景提醒。' : ''}`;
  if(!same) renderAlertsKeep();
}
function askDeleteFloor(id){
  const s = coinSymbol(id), h = effHold(id), left = Math.max(0, +(h - floors[id].qty).toPrecision(12));
  const del = () => { delete floors[id]; saveFloors(); $('floor-status').textContent = `已刪除 ${s} 的底倉設定。`; renderAlertsKeep(); };
  const text = `刪除後，可賣部位會從 ${M(fmtQty(left))} 變成全部持倉 ${M(fmtQty(h))} ${s}，提醒的賣出數量也會跟著變大。持倉、提醒與執行紀錄不會被刪除。`;
  if(lockReady()) pageDialog({title: `刪除 ${s} 的底倉？`, danger: true, body: `<p>${esc(text)}</p>`, actions: [{text: '刪除底倉', cls: 'danger', run: del}]});
  else if(confirm(text)) del(); // lock.js 沒載入時沒有頁內對話框
}
// 底倉改了要馬上重算清單；提醒的編輯／執行表單開著時，保留已經改過的欄位
function renderAlertsKeep(){
  if(!alertForm){ renderAlerts(); return; }
  const def = i => i.tagName === 'SELECT' ? ([...i.options].find(o=>o.defaultSelected) || i.options[0] || {}).value : i.defaultValue;
  const fields = () => [...document.querySelectorAll('#alert-list .al-form [data-f]')], kept = fields().filter(i=>i.value !== def(i)).map(i=>[i.dataset.f, i.value]);
  renderAlerts(true);
  for(const [k, v] of kept){ const i = fields().find(x=>x.dataset.f === k); if(i) i.value = v; }
  syncEditForm();
}
function saveFloorForm(){
  const id = $('floor-coin').value, mode = $('floor-mode').value, v = parseFloat($('floor-value').value), st = $('floor-status');
  if(!id) return;
  settleExecs();
  if(mode === 'pct' && !(effHold(id) > 0)){ st.textContent = '⚠ 這個幣目前沒有持倉，不能用比例設定，請改用固定數量。'; return; }
  const f = makeFloor(mode, v, effHold(id), Date.now());
  if(!f){ st.textContent = mode === 'pct' ? '⚠ 請輸入大於 0、最多 100 的百分比。' : '⚠ 請輸入大於 0 的數量。'; return; }
  floors[id] = f;
  if(floorForm && floorForm.id === id) floorForm = null;
  saveFloors();
  $('floor-value').value = '';
  st.textContent = `已設定 ${coinSymbol(id)} 底倉 ${M(fmtQty(f.qty))}。`;
  renderAlertsKeep();
}
function renderExecs(){
  const t = execTax(), box = $('exec-summary'), txt = execTaxText(t, privacyOn);
  setHtml(box, !execLog.length ? '<div class="muted" style="font-size:13px;">還沒有執行紀錄。提醒觸發後，在上面的清單按「已執行」。</div>' :
    `<div>${t.year} 年已實現獲利（估算）：<b class="${signCls(t.total)}">NT$ ${M(fmtSigned(t.total, 0))}</b>${t.domestic ? `<span class="muted">（境外 ${M(fmtSigned(t.overseas, 0))}、境內 ${M(fmtSigned(t.domestic, 0))}）</span>` : ''}<span class="muted">，${t.n} 筆賣出</span>` +
    `${t.unknown ? `<br><span class="warn">⚠ 其中 ${t.unknown} 筆沒有買入均價，無法計算，沒有算進去</span>` : ''}</div>${txt ? `<div class="warn">⚠ ${esc(txt)}</div>` : ''}
    <div class="muted" style="font-size:13px;">只計入這裡的執行紀錄（價格 × 數量 − 記錄當時的買入均價，不含手續費），僅供參考，不是正式報稅數字；完整的交易請看「交易紀錄」分頁的報稅輔助。</div>`);
  setHtml($('exec-list'), [...execLog].sort((a, b)=>a.date < b.date ? 1 : a.date > b.date ? -1 : b.at - a.at).map(x=>`<div class="alert-item"><div>${sideChip(x.side)}${esc(execText(x))}${pendHtml(x)}<br><span class="muted" style="font-size:13px;">${esc(x.desc)}</span></div>
    <div class="actions"><button class="btn danger" data-exec-del="${esc(x.id)}">刪除</button></div></div>`).join(''));
}
function renderPlanBoxes(){ renderFloors(); renderExecs(); updatePlanFormUI(); }

/* ================= 初始化（initApp 呼叫） ================= */
function initPlan(){
  $('alert-act').addEventListener('change', onAlertAct);
  ['alert-pct', 'alert-amt', 'alert-cpct'].forEach(id=>$(id).addEventListener('input', updatePlanFormUI));
  ['alert-mode', 'alert-unit'].forEach(id=>$(id).addEventListener('change', updatePlanFormUI));
  $('alert-list').addEventListener('change', e=>{ if(['act', 'mode'].includes(e.target.dataset.f)) syncEditForm(); });
  $('alert-below').addEventListener('input', onAlertBelow);
  $('floor-list').addEventListener('click', e=>{
    const act = e.target.dataset.floorAct;
    if(act === 'save') saveFloorEdit();
    else if(act === 'cancel') closeFloorForm();
    else if(act){ const id = e.target.closest('[data-floor]').dataset.floor; if(act === 'edit') openFloorForm(id); else askDeleteFloor(id); }
  });
  $('floor-list').addEventListener('input', e=>{ if(e.target.dataset.fl === 'value') previewFloor(); });
  $('floor-list').addEventListener('change', e=>{ if(e.target.dataset.fl === 'mode') switchFloorMode(); });
  $('floor-list').addEventListener('keydown', e=>{
    if(!floorForm || e.isComposing) return;
    if(e.key === 'Enter' && e.target.dataset.fl === 'value'){ e.preventDefault(); saveFloorEdit(); }
    if(e.key === 'Escape'){ e.preventDefault(); closeFloorForm(); }
  });
  $('pane-alerts').addEventListener('click', e=>{
    const s = e.target.dataset.settle, d = e.target.dataset.execDel;
    if(s){ const x = execLog.find(y=>y.id === s); if(x){ const had = x.pend, sHad = x.sPend; for(const k of ['pend', 'base', 'sPend', 'sBase']) delete x[k];
      if(had) execLog.filter(y=>y.coin === x.coin && y.pend).forEach(y=>{ y.base = totalQty(x.coin); });
      if(sHad) execLog.filter(y=>y.stb === x.stb && y.sPend).forEach(y=>{ y.sBase = totalQty(x.stb); }); saveExecs(); renderAlerts(); } }
    if(d && confirm('刪除這筆執行紀錄？對應的提醒會回到暫停狀態。')){ deleteExec(d); renderAlerts(); }
  });
  renderAlerts();
}
