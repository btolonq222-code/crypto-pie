// 決策輔助：幣種分類與「目前 vs 目標」、再平衡設定與下單清單、資金進出事件、各幣貢獻度、觸發紀錄、提醒範本。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

/* ================= 幣種分類 ================= */
let coinCats = loadJSON('coin_cats', {}) || {}; // 使用者自訂的分類 {coinId: 'major'|'stable'|'alt'}
const catOf = id => coinCategory(id, coinCats);
const catColor = cat => cssVar('--cat-' + cat);
let pieView = localStorage.getItem('pie_view') === 'cat' ? 'cat' : 'coin';
function setPieView(v){
  pieView = v === 'cat' ? 'cat' : 'coin';
  localStorage.setItem('pie_view', pieView);
  if(lastView){ renderPieChart(lastView); renderCompare(lastView); }
}
function setCoinCat(id, cat){
  if(!COIN_CATS[cat]) return;
  if(cat === coinCategory(id)) delete coinCats[id]; else coinCats[id] = cat; // 和預設一樣就不用記
  saveJSON('coin_cats', coinCats);
  markLocalChange();
  renderAll(lastPrices);
}
function renderCatEditor(){
  if(!$('cat-wrap').open) return;
  setHtml($('cat-list'), viewCoins().map(id=>`<label>${esc(coinSymbol(id))} <select data-cat-coin="${esc(id)}" aria-label="${esc(coinSymbol(id))} 的分類">
    ${Object.entries(COIN_CATS).map(([k, l])=>`<option value="${k}"${catOf(id) === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`).join('') || '<span class="muted">還沒有幣種。</span>');
}
// 圓餅圖要畫的扇形：依幣種或依分類
function pieSlices(view){
  if(pieView === 'cat') return groupByCategory(view.rows, coinCats).filter(g=>g.vTWD > 0).map(g=>({
    label: COIN_CATS[g.cat], name: `${COIN_CATS[g.cat]}（${g.rows.filter(r=>r.vTWD > 0).map(r=>coinSymbol(r.id)).join('、')}）`, v: g.vTWD, pct: g.pct, color: catColor(g.cat)}));
  return view.rows.filter(r=>r.vTWD > 0).map(r=>({label: coinSymbol(r.id), name: coinName(r.id), v: r.vTWD, pct: r.pct, color: r.color}));
}

/* ================= 目前 vs 目標 ================= */
const COMPARE_MAX = 10;
function renderCompare(view){
  document.querySelectorAll('#pie-view button').forEach(b=>setPressed(b, b.dataset.view === pieView));
  renderCatEditor();
  const box = $('compare-card'), th = rebalCfg.th;
  const items = (pieView === 'cat' ? groupByCategory(view.rows, coinCats).map(g=>({label: COIN_CATS[g.cat], pct: g.pct, target: g.target, color: catColor(g.cat)}))
    : view.rows.filter(r=>r.vTWD > 0 || r.target > 0).map(r=>({label: coinSymbol(r.id), pct: r.pct, target: r.target, color: r.color})));
  if(!items.length || !(view.totalTWD > 0)){ setHtml(box, ''); box.hidden = true; return; }
  box.hidden = false;
  const sum = view.rows.reduce((s, r)=>s + (r.target || 0), 0), hasTarget = view.editable && Math.abs(sum - 100) <= 0.01;
  const max = Math.max(...items.map(x=>Math.max(x.pct, hasTarget ? x.target || 0 : 0))) || 1;
  const off = x => hasTarget && Math.abs(x.pct - (x.target || 0)) >= th;
  // 太多幣時只列前幾大，再加上所有超過門檻的
  const shown = items.filter((x, i)=>i < COMPARE_MAX || off(x)), rest = items.length - shown.length;
  const w = v => (v / max * 100).toFixed(2) + '%';
  const note = hasTarget ? '' : view.editable ? (sum > 0 ? `目標合計 ${+sum.toFixed(2)}%，調整成 100% 後會顯示和目標的差距。` : '在持倉表填好「目標 %」後，會顯示和目標的差距。') : '合併檢視沒有目標，切換到個別投資組合可以看和目標的差距。';
  setHtml(box, `<div class="hist-head"><b>${hasTarget ? '目前 vs 目標' : '目前占比'}</b>${hasTarget ? `<span class="muted cmp-legend"><i class="cmp-key"></i>目前 <i class="cmp-tick-key"></i>目標｜偏離 ≥ ${th}% 標示</span>` : ''}</div>
    <ul class="cmp-list">${shown.map(x=>{
      const t = x.target || 0, d = x.pct - t, bad = off(x);
      const dev = !hasTarget ? '' : bad ? `<b class="warn">${d > 0 ? '▲ 超配' : '▼ 低配'} ${Math.abs(d).toFixed(1)}%</b>` : `<span class="muted">${d > 0 ? '+' : ''}${d.toFixed(1)}%</span>`;
      return `<li class="${bad ? 'off' : ''}" title="${esc(x.label)}：目前 ${x.pct.toFixed(2)}%${hasTarget ? `，目標 ${+t.toFixed(2)}%，相差 ${(d > 0 ? '+' : '') + d.toFixed(2)}%` : ''}">
        <span class="cmp-name">${esc(x.label)}</span><span class="cmp-track" aria-hidden="true"><span class="cmp-bar" style="width:${w(x.pct)};background:${x.color}"></span>${hasTarget ? `<span class="cmp-tick" style="left:${w(t)}"></span>` : ''}</span>
        <span class="cmp-num">${x.pct.toFixed(1)}%${hasTarget ? `<span class="muted"> / ${+t.toFixed(1)}%</span>` : ''}</span><span class="cmp-dev">${dev}</span></li>`;
    }).join('')}</ul>${rest ? `<div class="muted" style="font-size:13px;">其餘 ${rest} 個幣占比較小${hasTarget ? '，都在門檻內' : ''}。</div>` : ''}${note ? `<div class="muted" style="font-size:13px;">${note}</div>` : ''}`);
}

/* ================= 再平衡設定與下單清單 ================= */
// th：偏離門檻（百分點）；min：最小交易金額（台幣）；skipStable：把穩定幣當現金，不列買賣；contrib：上次試算的再投入金額
const REBAL_DEFAULTS = {th: 5, min: 500, skipStable: false, contrib: 0};
function normalizeRebal(c){
  const o = Object.assign({}, REBAL_DEFAULTS, c && typeof c === 'object' ? c : {}), th = Number(o.th), min = Number(o.min);
  return {th: o.th !== '' && th >= 0 && th <= 50 ? th : REBAL_DEFAULTS.th, min: o.min !== '' && min >= 0 && isFinite(min) ? min : REBAL_DEFAULTS.min, skipStable: !!o.skipStable, contrib: Number(o.contrib) > 0 ? Number(o.contrib) : 0};
}
let rebalCfg = normalizeRebal(loadJSON('rebal_cfg', null));
const planOf = view => rebalancePlan(view.rows, view.totalTWD, Object.assign({isStable: id=>catOf(id) === 'stable'}, rebalCfg));
function fillRebalForm(){
  $('rebal-th').value = rebalCfg.th; $('rebal-min').value = rebalCfg.min; $('rebal-skip').checked = rebalCfg.skipStable;
}
function saveRebal(patch){
  rebalCfg = normalizeRebal(Object.assign({}, rebalCfg, patch));
  saveJSON('rebal_cfg', rebalCfg);
  markLocalChange();
}
function onRebalForm(){
  saveRebal({th: $('rebal-th').value, min: $('rebal-min').value, skipStable: $('rebal-skip').checked});
  fillRebalForm();
  if(lastView){ renderOverview(lastView); renderCompare(lastView); renderRebalance(lastView); }
}
function orderListText(view, plan){
  const line = x => `${x.act === 'buy' ? '買入' : '賣出'} ${coinSymbol(x.r.id)} ${x.qty.toLocaleString('en-US', {maximumFractionDigits: 6})}（約 NT$ ${fmtMoney(Math.abs(x.diff), 0)}，參考價 NT$ ${fmtPrice(x.r.twd, 'zh-TW')}）`;
  const by = a => plan.items.filter(x=>x.act === a).sort((x, y)=>Math.abs(y.diff) - Math.abs(x.diff)).map(line);
  return [`再平衡下單清單（${view.pf.name}）${fmtTime(Date.now())}`, ...by('sell'), ...by('buy'),
    `合計：賣出 NT$ ${fmtMoney(plan.sell, 0)}、買入 NT$ ${fmtMoney(plan.buy, 0)}${Math.abs(plan.net) >= 1 ? plan.net > 0 ? `，需要另外準備 NT$ ${fmtMoney(plan.net, 0)}` : `，會剩下 NT$ ${fmtMoney(-plan.net, 0)}` : ''}`,
    '※ 以複製當時的價格估算，未計手續費與滑價'].join('\n');
}
async function copyText(text){
  try{ await navigator.clipboard.writeText(text); return true; }
  catch(e){ // 沒有剪貼簿權限（例如直接開啟檔案）時改用選取複製
    const t = document.createElement('textarea');
    t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.appendChild(t); t.select();
    let ok = false;
    try{ ok = document.execCommand('copy'); }catch(e2){}
    t.remove();
    return ok;
  }
}
async function copyRebalance(){
  const view = lastView, plan = view && view.pf && planOf(view);
  if(!plan || !plan.items.some(x=>x.act !== 'hold')) return;
  if(!okToReveal('下單清單')) return;
  const n = plan.items.filter(x=>x.act !== 'hold').length;
  showToast(await copyText(orderListText(view, plan)) ? `已複製 ${n} 筆下單清單，可以貼到記事本或通訊軟體。` : '瀏覽器不允許複製，請改用表格手動抄寫。');
}
// 只買不賣試算：欄位空白時帶入合理的預設金額，使用者改過就不再動
const dcaMonthlyTotal = () => dcaPlans.filter(x=>x.active && portfolios.some(p=>p.id === x.pfId)).reduce((t, x)=>t + dcaPerMonth(x), 0);
let contribAuto = true; // 目前的金額是自動帶入的
function fillContribDefault(view){
  const inp = $('contrib-amt');
  if(document.activeElement === inp || !contribAuto) return;
  const d = defaultContribution(rebalCfg.contrib, view.pf ? dcaPlans.filter(x=>x.active && x.pfId === view.pf.id).reduce((t, x)=>t + dcaPerMonth(x), 0) : 0, view.totalTWD);
  inp.value = d ? d.amount : '';
  $('contrib-src').textContent = !d ? '' : {last: '（上次使用的金額）', dca: '（每月定期定額合計）', pct: '（約總值的 5%，可以自行修改）'}[d.src];
}
function onContribInput(){
  const v = parseFloat($('contrib-amt').value);
  contribAuto = false;
  $('contrib-src').textContent = '';
  saveRebal({contrib: v > 0 ? v : 0});
  renderContrib();
}

/* ================= 資金進出事件 ================= */
let flowEvents = normalizeFlowEvents(loadJSON('flow_events', []));
let jumpOk = loadJSON('jump_ok', []) || []; // 使用者確認過「是真的漲跌」的日期
let flowCause = {}; // 'pfId|coin' 或 '*' → 這次變化的原因（沒有標記的算手動修改）
function markFlowCause(kind, pfId, coin){ flowCause[pfId ? pfId + '|' + coin : '*'] = kind; }
function setFlowEvents(l){ flowEvents = l; saveJSON('flow_events', flowEvents); }
// 只看手動輸入的數量和交易筆數；由交易算出來的數量不一定已經寫回儲存內容，不能拿來比
const qtySig = l => JSON.stringify((l || []).map(p=>{
  const txs = p.txs || [], tx = new Set(txs.map(t=>t.coin));
  return [p.id, txs.length, Object.entries(p.holding || {}).filter(([id, q])=>Number(q) > 0 && !tx.has(id)).map(([id, q])=>id + ':' + Number(q)).sort()];
}).sort());
// 每次寫入歷史前執行：把上次到現在的手動數量變化記成事件
function recordFlowEvents(){
  if(qtySig(loadJSON('portfolios', null)) !== qtySig(portfolios)) return; // 別的分頁改過資料，這個分頁是舊的
  const now = holdingBase(portfolios, isTxCoin), prev = loadJSON('manual_base', null);
  if(prev){
    const coins = diffHoldings(prev, now, id=>priceOf(lastPrices, id).twd), by = {};
    for(const c of coins){ const k = flowCause[c.pf + '|' + c.id] || flowCause['*'] || 'edit'; (by[k] || (by[k] = [])).push(c); }
    if(coins.length){
      let l = normalizeFlowEvents(loadJSON('flow_events', []));
      for(const [kind, cs] of Object.entries(by)) l = addFlowEvent(l, {id: newPfId(), date: localDateStr(), at: Date.now(), kind, coins: cs});
      setFlowEvents(l);
    }
  }
  flowCause = {};
  if(!prev || JSON.stringify(prev) !== JSON.stringify(now)) saveJSON('manual_base', now);
}
// 整份資料（含歷史走勢）換掉時重新起算，不當成資金進出
function resetFlowBase(){ flowCause = {}; saveJSON('manual_base', holdingBase(portfolios, isTxCoin)); }

// 走勢圖的標註：{日期 → {tx: 交易造成的淨投入, ev: [事件]}}（台幣）
function flowMarks(){
  const m = new Map(), at = d => m.get(d) || m.set(d, {tx: 0, ev: []}).get(d);
  for(const p of portfolios) for(const s of Object.values(txStatsOf(p))) for(const [d, a] of s.flows) at(d).tx -= a;
  for(const e of flowEvents) at(e.date).ev.push(e);
  return m;
}
function onFlowClick(e){
  const b = e.target.closest('[data-flow-act]');
  if(!b) return;
  const act = b.dataset.flowAct, d = b.dataset.date;
  if(act === 'del'){
    const ev = flowEvents.find(x=>x.id === b.dataset.id);
    if(!ev || !confirm(`刪除 ${ev.date}「${FLOW_KINDS[ev.kind]}」的紀錄？\n持倉數量不會改變，只是這天的總值變化會改算成漲跌。`)) return;
    setFlowEvents(flowEvents.filter(x=>x !== ev));
  }else if(act === 'jump' || act === 'jump-all'){
    const l = histJumps.filter(x=>act === 'jump-all' || x.date === d);
    setFlowEvents(normalizeFlowEvents([...flowEvents, ...l.map(x=>({id: newPfId(), date: x.date, at: Date.now(), kind: 'guess', twd: x.twd, coins: []}))]));
  }else if(act === 'jump-ok'){ jumpOk = [...new Set([...jumpOk, d])].slice(-200); saveJSON('jump_ok', jumpOk); }
  markLocalChange();
  renderHistoryChartAndStats();
}
let histJumps = []; // 目前期間內疑似改寫過持倉的日子 [{date, prev, r, twd}]
function renderFlowList(from){
  const el = $('hist-flows'), l = flowEvents.filter(e=>e.date >= from).slice().reverse();
  $('hist-flows-wrap').hidden = !l.length;
  $('hist-flows-count').textContent = l.length ? `（${l.length}）` : '';
  setHtml(el, l.length ? `<div class="table-wrap"><table><thead><tr><th>日期</th><th>原因</th><th>變化</th><th>金額 (TWD)</th><th></th></tr></thead><tbody>${l.map(e=>`<tr><td>${e.date}</td><td>${FLOW_KINDS[e.kind]}</td>
    <td style="white-space:normal;">${e.coins.length ? e.coins.map(c=>`${esc(coinSymbol(c.id))} ${M((c.dq > 0 ? '+' : '') + fmtQty(+c.dq.toPrecision(8)))}`).join('、') : '<span class="muted">依當天跳動幅度估計</span>'}</td>
    <td>${M(fmtSigned(e.twd, 0))}</td><td><button class="btn soft" data-flow-act="del" data-id="${esc(e.id)}">刪除</button></td></tr>`).join('')}</tbody></table></div>` : '');
}

/* ================= 各幣期間貢獻度 ================= */
const CONTRIB_COINS = 20;
let contribRun = 0, contribKey = '';
async function renderCoinContrib(){
  const el = $('coin-contrib'), pts = pruneHistoryByDays(getHistory(), histView.range);
  if(!tabOn('hist')) return; // 要下載歷史價格，看得到才算
  const run = ++contribRun;
  if(pts.length < 2){ setHtml(el, '<div class="muted">需要至少兩天的歷史紀錄。</div>'); return; }
  const d0 = pts[0].date, d1 = pts[pts.length - 1].date, today = localDateStr(), twd = histView.cur === 'TWD';
  const fxs = pts.filter(h=>Number(h.twd) > 0).map(h=>[h.date, Number(h.twd) / Number(h.value)]);
  const fxAt = d => { let r = fxs.length ? fxs[0][1] : fxState.rate; for(const [x, v] of fxs){ if(x > d) break; r = v; } return r; };
  // 每個幣：期初、期末數量與期間的資金進出
  const map = new Map(), get = id => map.get(id) || map.set(id, {id, q0: 0, q1: 0, flows: []}).get(id);
  const pfIds = new Set([...portfolios.map(p=>p.id), ...flowEvents.flatMap(e=>e.coins.map(c=>c.pf))]);
  for(const pf of pfIds){
    const p = portfolios.find(x=>x.id === pf), ids = new Set([...(p ? [...p.cryptos, ...p.txs.map(t=>t.coin)] : []), ...flowEvents.flatMap(e=>e.coins.filter(c=>c.pf === pf).map(c=>c.id))]);
    for(const id of ids){
      const x = get(id), tx = p && isTxCoin(p, id), cur = p ? Number(p.holding[id]) || 0 : 0;
      x.q0 += tx ? txQtyAt(p.txs, id, d0) : manualQtyAt(flowEvents, pf, id, cur, d0);
      x.q1 += d1 === today ? cur : tx ? txQtyAt(p.txs, id, d1) : manualQtyAt(flowEvents, pf, id, cur, d1);
      if(tx) for(const [d, a] of txStatsOf(p)[id].flows) x.flows.push([d, -a]);
      else for(const e of flowEvents) for(const c of e.coins) if(c.pf === pf && c.id === id) x.flows.push([e.date, c.twd]);
    }
  }
  let items = [...map.values()].filter(x=>x.q0 > 0 || x.q1 > 0 || x.flows.some(([d])=>d > d0 && d <= d1));
  if(!items.length){ setHtml(el, '<div class="muted">這段期間沒有持倉。</div>'); return; }
  const size = x => Math.max(x.q0, x.q1) * priceOf(lastPrices, x.id).twd;
  items.sort((a, b)=>size(b) - size(a));
  const cut = items.length - CONTRIB_COINS;
  items = items.slice(0, CONTRIB_COINS);
  const key = [d0, d1, histView.cur, items.map(x=>x.id).join()].join('|');
  try{
    for(let k = 0; k < items.length; k++){
      const x = items[k];
      if(key !== contribKey) setHtml(el, `<div class="muted">下載歷史價格中…（${k + 1}/${items.length}：${esc(coinSymbol(x.id))}）</div>`);
      const h = await getUsdHistory(x.id, d0);
      if(run !== contribRun) return; // 期間或資料又變了，交給後面那次
      const live = priceOf(lastPrices, x.id).usd, u0 = priceOnDate(h, d0), u1 = d1 === today && live > 0 ? live : priceOnDate(h, d1);
      x.p0 = u0 ? u0 * (twd ? fxAt(d0) : 1) : 0; x.p1 = u1 ? u1 * (twd ? fxAt(d1) : 1) : 0;
      if(!twd) x.flows = x.flows.map(([d, v])=>[d, v / fxAt(d)]);
    }
  }catch(e){ console.warn('貢獻度計算失敗', e); if(run === contribRun) setHtml(el, '<div class="warn">抓不到歷史價格（可能被 API 限流），稍後會再試。</div>'); return; }
  contribKey = key;
  const r = coinContribution(items, d0, d1), ok = r.rows.filter(x=>x.gain !== null), bad = r.rows.filter(x=>x.gain === null), max = Math.max(...ok.map(x=>Math.abs(x.gain)), 0) || 1;
  const pct = v => v === null ? '-' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  setHtml(el, `<ul class="cmp-list div-list">${ok.map(x=>`<li title="${esc(coinSymbol(x.id))}：對整體報酬貢獻 ${pct(x.pct)}">
      <span class="cmp-name">${esc(coinSymbol(x.id))}</span><span class="div-track" aria-hidden="true"><span class="div-bar ${x.gain < 0 ? 'neg' : 'pos'}" style="width:${(Math.abs(x.gain) / max * 50).toFixed(2)}%"></span></span>
      <span class="cmp-num ${signCls(x.gain)}">${pct(x.pct)}</span><span class="cmp-dev">${M(fmtSigned(x.gain, 0))}</span></li>`).join('')}</ul>
    <div style="font-size:14px;">合計 <b class="${signCls(r.total)}">${pct(r.pct)}</b>（${histView.cur} ${M(fmtSigned(r.total, 0))}）<span class="muted">（${d0} → ${d1}）</span></div>
    <div class="muted" style="font-size:13px;">貢獻度 = 這個幣期間賺賠的金額（已扣掉買賣與改寫數量的金額）÷ 平均投入資金，代表整體報酬有多少來自它。期初用日收盤價估算，合計和上面的時間加權報酬算法不同，數字會略有出入。${bad.length ? `<br>找不到歷史價格、沒有計入：${bad.map(x=>esc(coinSymbol(x.id))).join('、')}。` : ''}${cut > 0 ? `<br>另有 ${cut} 個金額較小的幣沒有列出。` : ''}${flowEvents.some(e=>e.kind === 'guess' && e.date > d0) ? '<br>「補記的改寫」不知道是哪個幣，無法分攤到各幣。' : ''}</div>`);
}

/* ================= 最近觸發紀錄（只存這台裝置） ================= */
const LOG_KINDS = {alert: '提醒', dca: '定期定額', push: '推播', sync: '餘額同步'}, LOG_MAX = 50;
let triggerLog = loadJSON('trigger_log', []) || []; // [{ts, kind, text, mask?, src?}]；mask：隱藏金額時改顯示的文字
if(!Array.isArray(triggerLog)) triggerLog = [];
function logEvent(kind, text, {mask, src, ts} = {}){
  triggerLog = [{ts: ts || Date.now(), kind, text, ...(mask && mask !== text ? {mask} : {}), ...(src ? {src} : {})}, ...triggerLog].slice(0, LOG_MAX);
  try{ saveJSON('trigger_log', triggerLog); }catch(e){}
  renderSyncOverview();
}
// 最近一次推播結果：ok = true 已確認送達、null 已送出但瀏覽器讀不到結果、false 失敗
function notePush(ch, ok, msg){
  saveJSON('push_last', {ts: Date.now(), ch, ok, msg: msg || ''});
  if(ok === false) logEvent('push', `${ch} 推播失敗：${msg || '無法連線'}`); else renderSyncOverview();
}
function triggerLogHtml(){
  if(!triggerLog.length) return '<div class="muted" style="font-size:13px;">還沒有觸發過提醒、推播或餘額同步。</div>';
  const line = x => `<li><span class="muted">${fmtTime(x.ts)}</span> <span class="tag-chip">${LOG_KINDS[x.kind] || '其他'}${x.src ? '・' + esc(x.src) : ''}</span> ${esc(privacyOn && x.mask ? screenText(x.mask) : x.text)}</li>`;
  return `<ul class="log-list">${triggerLog.slice(0, 15).map(line).join('')}</ul>`;
}

/* ================= 提醒範本 ================= */
// 某個幣在所有投資組合合計的平均成本（台幣），沒有成本時回傳 0
function avgCostAll(id){
  let q = 0, c = 0;
  for(const p of portfolios){ const n = Number(p.holding[id]) || 0, k = Number(p.cost[id]) || 0; if(n > 0 && k > 0){ q += n; c += n * k; } }
  return q > 0 ? c / q : 0;
}
const costAlertValue = (id, buf) => { const c = avgCostAll(id); return c > 0 ? cleanNum(c * (1 - (buf || 0) / 100), 'cost') : 0; };
// 「跌破買入均價」的門檻跟著均價走：加碼或減碼後自動更新
function syncCostAlerts(){
  let changed = false;
  for(const a of priceAlerts){
    if(a.tpl !== 'cost' || !a.active) continue;
    const v = costAlertValue(a.coin, a.buf);
    if(v > 0 && Math.abs(v / a.value - 1) > 1e-4){ a.value = v; changed = true; }
  }
  if(changed) savePriceAlerts();
}
function renderAlertTemplates(){
  const held = allCoinIds().filter(id=>totalQty(id) > 0 && catOf(id) !== 'stable'), c = held.filter(id=>avgCostAll(id) > 0);
  setHtml($('tpl-cost-coin'), (c.length > 1 ? `<option value="__all">全部有成本的幣（${c.length} 個）</option>` : '') + c.map(id=>`<option value="${esc(id)}">${esc(coinSymbol(id))}</option>`).join('') || '<option value="">（還沒有填買入均價）</option>');
  setHtml($('tpl-drift-pf'), portfolios.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join(''));
  $('tpl-drift-pf').hidden = portfolios.length < 2;
}
// 同樣對象的範本提醒只留一個：已經有就更新門檻並重新啟用
function putAlert(a, same){
  if('note' in a) normalizeAlert(a);
  const old = priceAlerts.find(same);
  if(old){ delete old.done; delete old.off; if(!a.note) delete a.note; } // 沒填備註時保留原本的
  if(old) Object.assign(old, a, {active: true, triggeredAt: null, hitValue: null, armedAt: Date.now()});
  else priceAlerts.push(Object.assign({id: newPfId(), coin: null, active: true, triggeredAt: null}, a));
  return !!old;
}
function addAlertTemplate(kind){
  const st = $('tpl-status'), num = id => parseFloat($(id).value), noteEl = $(`tpl-${kind}-note`), note = noteEl.value;
  let msg = '';
  if(kind === 'cost'){
    const sel = $('tpl-cost-coin').value, buf = num('tpl-cost-buf') || 0;
    if(!sel){ st.textContent = '⚠ 還沒有任何幣填買入均價（或交易紀錄），無法使用這個範本。'; return; }
    if(!(buf >= 0 && buf < 100)){ st.textContent = '⚠ 請輸入 0 到 99 之間的百分比。'; return; }
    const ids = sel === '__all' ? [...$('tpl-cost-coin').options].map(o=>o.value).filter(v=>v !== '__all') : [sel];
    // 已經低於門檻的建立後會馬上觸發，沒有意義
    const below = ids.filter(id=>{ const t = priceOf(lastPrices, id).twd; return t > 0 && t <= costAlertValue(id, buf); }), add = ids.filter(id=>!below.includes(id));
    for(const id of add) putAlert({kind: 'coin', tpl: 'cost', buf, coin: id, op: 'below', cur: 'TWD', value: costAlertValue(id, buf), note}, a=>a.tpl === 'cost' && a.coin === id);
    msg = (add.length ? `已建立 ${add.map(coinSymbol).join('、')} 的提醒；之後加碼或減碼，門檻會跟著均價更新。` : '沒有建立提醒。') + (below.length ? `${below.map(coinSymbol).join('、')} 目前價格已經低於這個門檻，沒有建立（可以把「再低」調大一點）。` : '');
    if(!add.length){ st.textContent = '⚠ ' + msg; return; }
  }else if(kind === 'drift'){
    const v = num('tpl-drift-v'), pf = portfolios.find(p=>p.id === $('tpl-drift-pf').value) || curPf() || portfolios[0];
    if(!(v > 0 && v < 100)){ st.textContent = '⚠ 請輸入 0 到 100 之間的百分比。'; return; }
    putAlert({kind: 'drift', pf: pf.id, op: 'above', cur: '%', value: v, note}, a=>a.kind === 'drift' && a.pf === pf.id);
    const sum = Object.values(pf.target).reduce((t, x)=>t + Number(x || 0), 0);
    msg = `已建立「${pf.name}」偏離目標 ≥ ${v}% 的提醒。${Math.abs(sum - 100) > 0.01 ? '⚠ 目標 % 合計還不是 100%，填好後才會開始檢查。' : ''}`;
  }else{
    const v = num('tpl-stable-v');
    if(!(v > 0 && v < 100)){ st.textContent = '⚠ 請輸入 0 到 100 之間的百分比。'; return; }
    putAlert({kind: 'stable', op: 'below', cur: '%', value: v, note}, a=>a.kind === 'stable');
    const cur = stableShareNow();
    msg = `已建立穩定幣占比 ≤ ${v}% 的提醒。${cur !== null ? `目前是 ${cur.toFixed(1)}%${cur <= v ? '，已經低於門檻，下次更新價格就會觸發' : ''}。` : ''}${workerOn() && !(workerCfg.v >= 2) ? '你的 Cloudflare Worker 是舊版，看不懂這種提醒，在更新 Worker 之前只有網頁開著時才會檢查。' : ''}`;
  }
  savePriceAlerts();
  noteEl.value = '';
  renderAlerts();
  st.textContent = msg;
  if('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}
// 穩定幣占比；fresh：只接受這次剛抓到的價格
function stableShareNow(fresh){
  const h = {};
  for(const id of allCoinIds()) h[id] = totalQty(id);
  return stableShare(h, id=>fresh && !fresh[id] ? 0 : priceOf(lastPrices, id).twd, id=>catOf(id) === 'stable');
}

/* ================= 初始化（initApp 呼叫） ================= */
function initInsight(){
  fillRebalForm();
  renderAlertTemplates();
  $('pie-view').addEventListener('click', e=>{ const b = e.target.closest('[data-view]'); if(b) setPieView(b.dataset.view); });
  $('cat-wrap').addEventListener('toggle', renderCatEditor);
  $('cat-list').addEventListener('change', e=>{ if(e.target.dataset.catCoin) setCoinCat(e.target.dataset.catCoin, e.target.value); });
  ['rebal-th', 'rebal-min', 'rebal-skip'].forEach(id=>$(id).addEventListener('change', onRebalForm));
  $('hist-mode').addEventListener('click', e=>{ const b = e.target.closest('[data-mode]'); if(b) setHistView({mode: b.dataset.mode}); });
  ['hist-flows', 'hist-jumps'].forEach(id=>$(id).addEventListener('click', onFlowClick));
}
