// 資產總覽首屏：KPI 卡、資料健康度、期初交易精靈、表格編輯鎖定與復原、設定選單、敏感欄位遮罩、同步狀態。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

/* ================= KPI 與資料健康度 ================= */
// 內容沒變就不重畫，避免每分鐘刷新時打斷鍵盤焦點
// 隱藏金額時，產生含有實際金額的檔案或文字之前先問一次
// 上鎖保護啟用時也要提醒：匯出的內容不在加密範圍內
function okToReveal(what){
  const why = [privacyOn ? '目前是「隱藏金額」模式' : '', lockReady() && STORE.locked() ? '上鎖保護不到匯出的內容' : ''].filter(Boolean).join('，而且');
  return !why || confirm(`${why}，但這份${what}會包含實際的金額與數量，而且沒有加密。要繼續嗎？`);
}
function setHtml(el, html){ if(el._html !== html){ el._html = html; el.innerHTML = html; } }
function viewChg24(view){
  const rows = view.rows.filter(r=>r.vTWD > 0 && r.chg24 !== null && r.chg24 > -100);
  if(!rows.length) return null;
  const cur = rows.reduce((s, r)=>s + r.vTWD, 0), prev = rows.reduce((s, r)=>s + r.vTWD / (1 + r.chg24 / 100), 0);
  return {diff: cur - prev, pct: prev > 0 ? (cur - prev) / prev * 100 : 0, partial: rows.length < view.rows.filter(r=>r.vTWD > 0).length};
}
// 目前檢視中偏離目標最多的幣；合併檢視時取各投資組合中最大的
function viewDrift(view){
  let best = null;
  for(const p of view.pf ? [view.pf] : portfolios){
    const d = portfolioDrift(p.id);
    if(d && (!best || d.dev > best.dev)) best = Object.assign({pf: p}, d);
  }
  return best;
}
const healthOf = view => dataHealth(view.pf ? [view.pf] : portfolios, isTxCoin, (p, id)=>!!(txStatsOf(p)[id] && txStatsOf(p)[id].oversell));
function renderOverview(view){
  const h = healthOf(view), c = viewChg24(view), d = viewDrift(view);
  const card = (label, main, sub, cls = '') => `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-main ${cls}">${main}</div><div class="kpi-sub">${sub}</div></div>`;
  setHtml($('kpi-grid'),
    card(`總值${view.pf ? '' : '（全部合併）'}`, `NT$ ${M(fmtMoney(view.totalTWD, 0))}`, `≈ US$ ${M(fmtMoney(view.totalUSD, 0))}`) +
    (c ? card('24 小時變化', fmtPct(c.pct), `${M('NT$ ' + fmtSigned(c.diff, 0))}${c.partial ? '（部分幣種）' : ''}`, signCls(c.diff)) : card('24 小時變化', '-', '還沒有漲跌資料')) +
    (d ? card('最大配置偏離', `${d.dev.toFixed(1)}%`, `${view.pf ? '' : `「${esc(d.pf.name)}」`}${esc(coinSymbol(d.id))} 偏離目標最多`, d.dev >= rebalCfg.th ? 'warn' : '')
       : card('最大配置偏離', '-', '目標合計 100% 後才會計算')) +
    (h.score === null ? card('資料完整度', '-', '還沒有持倉') : card('資料完整度', `${h.score}%`, h.items.length ? `${h.items.length} 個項目待補` : '資料齊全', h.score < 100 ? 'warn' : 'up')));
  renderHealth(h, view);
}
function renderHealth(h, view){
  const multi = !view.pf && portfolios.length > 1;
  const names = ids => ids.slice(0, 5).map(id=>esc(coinSymbol(id))).join('、') + (ids.length > 5 ? ` 等 ${ids.length} 個` : '');
  const T = {
    cost:   x=>[`${x.coins.length} 個幣缺買入均價：${names(x.coins)}`, '未實現損益、成本線與損益提醒無法計算', '填買入均價'],
    tx:     x=>[`${x.coins.length} 個幣沒有交易紀錄：${names(x.coins)}`, '年度報表、年化報酬、扣除資金進出的報酬無法計算', '一鍵建立期初交易'],
    zero:   x=>[`${x.n} 筆買入／轉入的成本是 0：${names(x.coins)}`, '損益會偏高；真的免費取得的可以改成「空投／質押收益」', '查看交易'],
    over:   x=>[`${names(x.coins)} 賣出超過當時持有`, '超出的部分以零成本計算，可以用「對帳」補上', '前往對帳'],
    target: x=>[x.sum > 0 ? `目標配置合計 ${x.sum}%，需要剛好 100%` : '還沒有設定目標配置', '再平衡建議、偏離提醒無法計算', '設定目標 %'],
    empty:  ()=>['還沒有填入持有數量', '新增幣種並填入數量後就會開始計算', '開始填寫']
  };
  const undoable = view.pf && lastOpening(view.pf);
  const list = h.items.map(x=>{
    const [title, why, btn] = T[x.key](x), pf = portfolios.find(p=>p.id === x.pfId);
    return `<li><div><b>${multi && pf ? `「${esc(pf.name)}」` : ''}${title}</b><br><span class="muted">${why}</span></div>
      <button class="btn soft" data-health="${x.key}" data-pf="${esc(x.pfId)}" data-coin="${esc((x.coins || [])[0] || '')}">${btn}</button></li>`;
  }).join('');
  setHtml($('health-card'), `<div class="hist-head"><b>資料健康度</b><span class="${h.score === 100 ? 'up' : 'muted'}">${h.score === null ? '' : `完整度 ${h.score}%`}</span></div>
    ${h.score === null ? '' : `<div class="meter" aria-hidden="true"><span style="width:${h.score}%"></span></div>`}
    ${list ? `<ul class="health-list">${list}</ul>` : '<div class="up">✓ 成本、交易紀錄和目標配置都齊全。</div>'}
    ${undoable ? `<div style="margin-top:6px;"><button class="btn soft" data-health="undo-opening">撤銷期初交易（${undoable.txs.length} 筆）</button></div>` : ''}`);
}
function onHealthClick(e){
  const b = e.target.closest('[data-health]');
  if(!b) return;
  const key = b.dataset.health, pfId = b.dataset.pf, coin = b.dataset.coin;
  if(key === 'undo-opening'){ undoOpening(); return; }
  if(pfId && activePf !== pfId) switchPortfolio(pfId);
  if(key === 'tx') openOpening();
  else if(key === 'cost') editTable(coin, 'cost');
  else if(key === 'target') editTable(null, 'target');
  else if(key === 'empty') editTable(null, 'qty');
  else if(key === 'zero' || key === 'over'){
    setTab('tx', true);
    if(key === 'over'){ openRecon(coin); return; }
    $('tx-filter').value = coin; txShowAll = true; renderTxSection();
    $('tx-list').scrollIntoView({block: 'start'});
  }
}

/* ================= 持倉表：檢視／編輯模式 ================= */
let tableEdit = false; // 每次開頁都從鎖定開始
function setTableEdit(on){
  tableEdit = !!on && !!curPf();
  renderAll(lastPrices);
}
function renderTableTools(){
  const p = curPf(), b = $('table-edit');
  if(!p) tableEdit = false;
  b.hidden = !p;
  b.textContent = tableEdit ? '🔒 完成編輯' : '✏️ 編輯持倉';
  setPressed(b, tableEdit);
  $('table-mode').textContent = !p ? '合併檢視只能查看，切換到個別投資組合才能編輯。'
    : tableEdit ? (privacyOn ? '編輯中；隱藏金額時不能修改數量與均價，請先按「顯示金額」。' : '編輯中：數量、均價、目標 % 可以修改，完成後請按「完成編輯」。') : '檢視模式（已鎖定，不會誤改）。';
  const u = $('undo-btn'), last = undoStack[undoStack.length - 1];
  u.hidden = !last;
  if(last){ u.textContent = '↶ 復原'; u.title = '復原：' + undoLabel(last); }
}
// 進入編輯模式並把焦點放到指定的幣與欄位（coin 省略時用第一列）
function editTable(coin, field){
  if(!tabOn('assets')) setTab('assets');
  if(field !== 'target' && privacyOn) togglePrivacy(); // 隱藏金額時數量、均價不能編輯
  setTableEdit(true);
  const inp = [...document.querySelectorAll(`#asset-table [data-field="${field}"]`)].find(x=>!coin || x.closest('tr').dataset.coin === coin);
  if(inp){ inp.scrollIntoView({block: 'center'}); inp.focus({preventScroll: true}); }
  else $('newCoin').focus();
}

/* ================= 復原 ================= */
// 只放記憶體（重新整理後要靠本機還原點）。每一步只還原自己改過的內容，不會蓋掉之後的其他修改。
const UNDO_MAX = 20;
let undoStack = [], undoTimer = null; // [{label, run}]；label 可以是函式（顯示當下才套用隱藏金額），run 回傳 false 表示無法復原
const undoLabel = u => typeof u.label === 'function' ? u.label() : u.label;
function pushUndo(label, run){
  const u = {label, run};
  undoStack.push(u);
  if(undoStack.length > UNDO_MAX) undoStack.shift();
  showToast(undoLabel(u), true);
  renderTableTools();
}
function clearUndo(){ undoStack = []; hideToast(); renderTableTools(); }
function showToast(text, withUndo = false){
  const el = $('undo-toast');
  el.innerHTML = `<span></span>${withUndo ? '<button class="btn" data-toast="undo">復原</button>' : ''}<button class="btn soft" data-toast="close" aria-label="關閉">✕</button>`;
  el.querySelector('span').textContent = text;
  el.hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideToast, 12000);
}
function hideToast(){ clearTimeout(undoTimer); $('undo-toast').hidden = true; }
function undoLast(){
  const u = undoStack.pop();
  if(!u) return;
  const ok = u.run() !== false;
  savePortfolios();
  renderPortfolioSelect();
  renderAll(lastPrices);
  renderAlertForm();
  renderTxSection();
  scheduleFetch();
  showToast(ok ? `已復原：${undoLabel(u)}` : `無法復原「${undoLabel(u)}」：之後的修改已經改變了這筆資料，可以改用「設定／備份」裡的本機還原點。`);
}
// 把刪掉的交易放回原本的順序（同日順序會影響計算）；期間新增或編輯過的交易保留現在的版本
function restoreTxs(p, orig, removed){
  const cur = new Map(p.txs.map(t=>[t.id, t])), rm = new Set(removed.map(t=>t.id));
  const out = orig.filter(t=>rm.has(t.id) || cur.has(t.id)).map(t=>cur.get(t.id) || t), ids = new Set(out.map(t=>t.id));
  p.txs = [...out, ...p.txs.filter(t=>!ids.has(t.id))];
  applyTxs(p);
}

/* ================= 由現有持倉建立期初交易 ================= */
// 建立的批次記在 opening_batches：[{pfId, batch, restore:{coin:{h, c}}}]，重新整理後仍可撤銷
let openingState = null; // {pfId, step: 'form'|'preview', date, vals:{coin: 每單位成本字串}, txs}
const openingCoins = p => p.cryptos.filter(id=>Number(p.holding[id]) > 0 && !isTxCoin(p, id));
function lastOpening(p){
  for(const b of (loadJSON('opening_batches', []) || []).slice().reverse()){
    if(!b || b.pfId !== p.id) continue;
    const txs = p.txs.filter(t=>t.batch === b.batch);
    if(txs.length) return {b, txs};
  }
  return null;
}
function openOpening(){
  const p = curPf();
  if(!p){ alert('請先選擇一個投資組合。'); return; }
  if(!openingCoins(p).length){ alert('目前沒有需要建立期初交易的幣種（有數量的幣都已經有交易紀錄）。'); return; }
  if(privacyOn) togglePrivacy(); // 要填金額，先顯示
  // 日期預設為歷史走勢的第一天：期初持倉算在起點之前，扣除資金進出的報酬才不會被當成當天突然投入
  const h = getHistory(), today = localDateStr();
  openingState = {pfId: p.id, step: 'form', date: h.length && h[0].date < today ? h[0].date : today,
    vals: Object.fromEntries(openingCoins(p).map(id=>[id, p.cost[id] > 0 ? String(cleanNum(p.cost[id], 'cost')) : '']))};
  if(!tabOn('assets')) setTab('assets');
  renderOpening();
  $('opening-panel').scrollIntoView({block: 'start'});
}
function closeOpening(){ openingState = null; renderOpening(); }
function renderOpening(){
  const box = $('opening-panel'), s = openingState, p = s && portfolios.find(x=>x.id === s.pfId);
  if(!p){ openingState = null; box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if(s.step === 'form'){
    const first = (getHistory()[0] || {}).date;
    box.innerHTML = `<div class="hist-head"><b>由現有持倉建立期初交易（${esc(p.name)}）</b><button class="btn soft" data-open-act="close">取消</button></div>
      <div class="muted" style="font-size:13px;">每個幣填「買入均價」或「總成本」其中一個，另一個會自動算出。數量用目前的持有數量，不會改變。留空的幣會略過，之後可以再補。</div>
      <div class="table-wrap"><table class="opening-table"><thead><tr><th>幣種</th><th>持有數量</th><th>買入均價 (TWD)</th><th>總成本 (TWD)</th><th>目前市價 (TWD)</th><th></th></tr></thead><tbody>
      ${openingCoins(p).map(id=>{
        const q = Number(p.holding[id]), v = s.vals[id] || '', px = priceOf(lastPrices, id).twd, sym = esc(coinSymbol(id));
        return `<tr data-coin="${esc(id)}"><td><b>${sym}</b></td><td>${fmtQty(q)}</td>
          <td><input type="number" min="0" step="any" data-open="price" value="${esc(v)}" aria-label="${sym} 買入均價（台幣）"></td>
          <td><input type="number" min="0" step="any" data-open="total" value="${v === '' ? '' : cleanNum(Number(v) * q, 'target')}" aria-label="${sym} 總成本（台幣）"></td>
          <td>${fmtPrice(px, 'zh-TW')}</td><td>${px ? '<button class="btn soft" data-open-act="market" title="不記得成本時可以先用目前市價，未實現損益會從 0 開始算">用市價</button>' : ''}</td></tr>`;
      }).join('')}</tbody></table></div>
      <div class="alert-form" style="margin-top:8px;"><label>期初日期 <input type="date" id="opening-date" value="${esc(s.date)}" max="${localDateStr()}"></label>
        <button class="btn" data-open-act="preview">下一步：預覽</button></div>
      <div class="muted" style="font-size:13px;">${first ? `預設是歷史走勢的第一天（${first}）。日期選在這之後，走勢圖會把期初持倉當成那天才投入的資金，扣除資金進出的報酬會失真。` : '年化報酬會從這個日期開始計算。'}</div>`;
    return;
  }
  let cost = 0, value = 0, priced = true;
  const rows = s.txs.map(t=>{
    const px = priceOf(lastPrices, t.coin).twd, c = t.qty * t.price, v = px * t.qty;
    cost += c; value += v; if(!px) priced = false;
    return `<tr><td><b>${esc(coinSymbol(t.coin))}</b>${t.price > 0 ? '' : ' <span class="warn">成本 0</span>'}</td><td>${fmtQty(t.qty)}</td><td>${t.price > 0 ? fmtPrice(t.price, 'zh-TW') : '0'}</td><td>${fmtMoney(c, 0)}</td>
      <td>${px ? fmtMoney(v, 0) : '-'}</td><td class="${px ? signCls(v - c) : ''}">${px ? fmtSigned(v - c, 0) + (c > 0 ? `（${fmtPct((v - c) / c * 100)}）` : '') : '-'}</td></tr>`;
  }).join('');
  const skipped = openingCoins(p).filter(id=>!s.txs.some(t=>t.coin === id));
  box.innerHTML = `<div class="hist-head"><b>預覽：將建立 ${s.txs.length} 筆期初買入（${esc(s.date)}）</b></div>
    <div class="table-wrap"><table><thead><tr><th>幣種</th><th>數量</th><th>均價 (TWD)</th><th>成本 (TWD)</th><th>目前市值 (TWD)</th><th>未實現損益 (TWD)</th></tr></thead><tbody>${rows}
    <tr class="tx-total"><td><b>合計</b></td><td></td><td></td><td><b>${fmtMoney(cost, 0)}</b></td><td><b>${priced ? fmtMoney(value, 0) : '-'}</b></td><td class="${priced ? signCls(value - cost) : ''}"><b>${priced ? fmtSigned(value - cost, 0) : '-'}</b></td></tr></tbody></table></div>
    ${skipped.length ? `<div class="warn" style="font-size:13px;">沒有填成本、這次略過：${skipped.map(id=>esc(coinSymbol(id))).join('、')}</div>` : ''}
    <div class="muted" style="font-size:13px;margin:6px 0;">持有數量與目標 % 不會改變。建立後，這些幣的數量與均價改由交易紀錄計算；建立前會先自動存一份還原點，也可以隨時按「撤銷期初交易」恢復成手動持倉。</div>
    <button class="btn" data-open-act="confirm">確認建立</button> <button class="btn soft" data-open-act="back">返回修改</button> <button class="btn soft" data-open-act="close">取消</button>`;
}
function onOpeningInput(e){
  const inp = e.target, s = openingState;
  if(!s) return;
  if(inp.id === 'opening-date'){ s.date = inp.value; return; }
  if(!inp.dataset.open) return;
  const tr = inp.closest('tr'), id = tr.dataset.coin, p = portfolios.find(x=>x.id === s.pfId), q = Number(p.holding[id]), v = parseFloat(inp.value);
  const other = tr.querySelector(`[data-open="${inp.dataset.open === 'price' ? 'total' : 'price'}"]`);
  if(!(v >= 0)){ s.vals[id] = inp.value.trim() === '' ? '' : inp.value; other.value = ''; return; }
  if(inp.dataset.open === 'price'){ s.vals[id] = inp.value; other.value = cleanNum(v * q, 'target'); }
  else { s.vals[id] = String(v / q); other.value = cleanNum(v / q, 'cost'); } // 保留完整精度，總成本才會剛好等於輸入值
}
function onOpeningClick(e){
  const b = e.target.closest('[data-open-act]'), s = openingState;
  if(!b || !s) return;
  const act = b.dataset.openAct, p = portfolios.find(x=>x.id === s.pfId);
  if(act === 'close' || !p){ closeOpening(); return; }
  if(act === 'back'){ s.step = 'form'; renderOpening(); return; }
  if(act === 'market'){
    const tr = b.closest('tr'), inp = tr.querySelector('[data-open="price"]');
    inp.value = cleanNum(priceOf(lastPrices, tr.dataset.coin).twd, 'cost');
    onOpeningInput({target: inp});
    return;
  }
  if(act === 'preview'){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(s.date) || s.date > localDateStr()){ alert('請選擇今天或更早的日期。'); return; }
    const prices = {};
    for(const [id, raw] of Object.entries(s.vals)){
      if(raw === '') continue;
      const v = parseFloat(raw);
      if(!(v >= 0) || !isFinite(v)){ alert(`${coinSymbol(id)} 的成本不正確，請輸入 0 以上的數字。`); return; }
      prices[id] = v;
    }
    s.batch = newPfId();
    s.txs = openingTxs(p, prices, s.date, s.batch, isTxCoin);
    if(!s.txs.length){ alert('請至少替一個幣填入買入均價或總成本。'); return; }
    s.step = 'preview';
    renderOpening();
  }else if(act === 'confirm') confirmOpening(p, s);
}
function confirmOpening(p, s){
  // 預覽期間數量可能被改過（自動查餘額、雲端同步）：不一致就回到表單重來
  if(s.txs.some(t=>isTxCoin(p, t.coin) || Number(p.holding[t.coin]) !== t.qty)){
    alert('持倉在預覽期間有變動，請重新確認一次。'); closeOpening(); openOpening(); return;
  }
  takeSnapshot('建立期初交易前');
  const restore = {};
  for(const t of s.txs) restore[t.coin] = {h: p.holding[t.coin], c: p.cost[t.coin] || 0};
  const list = (loadJSON('opening_batches', []) || []).slice(-9);
  saveJSON('opening_batches', [...list, {pfId: p.id, batch: s.batch, restore}]);
  p.txs = [...s.txs, ...p.txs]; // 排在同一天其他交易之前
  applyTxs(p);
  savePortfolios();
  const n = s.txs.length;
  closeOpening();
  afterTxChange();
  showToast(`已建立 ${n} 筆期初交易。需要時可以在「資料健康度」卡片按「撤銷期初交易」。`);
}
function afterTxChange(){
  renderAll(lastPrices);
  renderTxSection();
  renderHistoryChartAndStats();
  scheduleFetch();
}
function undoOpening(){
  const p = curPf(), o = p && lastOpening(p);
  if(!o) return;
  const ids = new Set(o.txs.map(t=>t.id));
  // 之後又記了其他交易的幣：拿掉期初會讓數量不對，保留
  const keep = [...new Set(o.txs.map(t=>t.coin))].filter(c=>p.txs.some(t=>t.coin === c && !ids.has(t.id)));
  const rm = o.txs.filter(t=>!keep.includes(t.coin));
  if(!rm.length){ alert(`這些幣在建立期初交易後又有其他交易，不能直接撤銷：${keep.map(coinSymbol).join('、')}。請到「交易紀錄」個別修改。`); return; }
  if(!confirm(`撤銷 ${rm.length} 筆期初交易，恢復成手動輸入的持倉？${keep.length ? `\n${keep.map(coinSymbol).join('、')} 之後還有其他交易，會保留。` : ''}`)) return;
  takeSnapshot('撤銷期初交易前');
  p.txs = p.txs.filter(t=>!rm.includes(t));
  for(const t of rm){
    const r = (o.b.restore || {})[t.coin] || {h: t.qty, c: t.price};
    p.holding[t.coin] = r.h;
    if(r.c > 0) p.cost[t.coin] = r.c; else delete p.cost[t.coin];
  }
  applyTxs(p);
  savePortfolios();
  afterTxChange();
  showToast(`已撤銷 ${rm.length} 筆期初交易，持倉恢復成手動輸入。`);
}

/* ================= 設定／備份選單 ================= */
function toggleSettings(on, focusId){
  const el = $('settings-panel'), show = on === undefined ? el.hidden : !!on;
  el.hidden = !show;
  $('settings-toggle').setAttribute('aria-expanded', show ? 'true' : 'false');
  $('settings-toggle').classList.toggle('active', show);
  if(!show){ maskSecrets(); return; }
  renderSyncOverview();
  renderEncBackupTip();
  if(focusId === 'sync' && $('sync-panel').hidden) toggleSyncPanel();
  (focusId === 'sync' ? $('sync-panel') : el).scrollIntoView({block: 'nearest'});
}

/* ================= 隱藏百分比 ================= */
// 「隱藏金額」選擇連百分比一起隱藏時，直接在畫面的文字上遮（百分比散在各功能的文字裡），
// 用 MutationObserver 跟著重畫；原文記在 pctOrig，取消時還原。網頁本身的說明文字（markStaticPct 記下的）不遮。
const PCT_RE = /[+\-−]?\d[\d,]*(?:\.\d+)?(\s*(?:%|個百分點))/g;
const maskPct = s => s.replace(PCT_RE, MASK + '$1');
const pctStatic = new WeakSet(), pctOrig = new WeakMap(), PCT_ATTRS = ['title', 'aria-label'];
let pctObs = null;
function eachPct(root, fn){
  if(root.nodeType === 3){ fn(root); return; }
  if(root.nodeType !== 1) return;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while(w.nextNode()) fn(w.currentNode);
}
const pctAttrEls = root => root.nodeType === 1 ? [root, ...root.querySelectorAll('[title*="%"], [aria-label*="%"]')] : [];
function markStaticPct(){ eachPct(document.body, n=>{ if(n.data.includes('%')) pctStatic.add(n); }); pctAttrEls(document.body).forEach(el=>pctStatic.add(el)); }
function maskPctNode(n){
  if(pctStatic.has(n) || /^(SCRIPT|STYLE|TEXTAREA|OPTION)$/.test(n.parentNode ? n.parentNode.nodeName : '')) return;
  const m = maskPct(n.data);
  if(m !== n.data){ pctOrig.set(n, {raw: n.data, m}); n.data = m; }
}
function maskPctAttrs(el){
  if(pctStatic.has(el)) return;
  for(const a of PCT_ATTRS){ const v = el.getAttribute(a), m = v && maskPct(v); if(v && m !== v){ pctOrig.set(el, Object.assign(pctOrig.get(el) || {}, {[a]: {raw: v, m}})); el.setAttribute(a, m); } }
}
function watchPct(){
  const on = pctHidden();
  if(on === !!pctObs) return;
  if(!on){
    pctObs.disconnect(); pctObs = null;
    eachPct(document.body, n=>{ const o = pctOrig.get(n); if(o && n.data === o.m) n.data = o.raw; pctOrig.delete(n); });
    document.querySelectorAll('[title], [aria-label]').forEach(el=>{ const o = pctOrig.get(el); if(o) for(const a of PCT_ATTRS) if(o[a] && el.getAttribute(a) === o[a].m) el.setAttribute(a, o[a].raw); pctOrig.delete(el); });
    return;
  }
  const scan = r => { eachPct(r, maskPctNode); pctAttrEls(r).forEach(maskPctAttrs); };
  scan(document.body);
  pctObs = new MutationObserver(l=>{ for(const m of l){ if(m.type === 'childList') m.addedNodes.forEach(scan); else if(m.type === 'attributes') maskPctAttrs(m.target); else maskPctNode(m.target); } });
  pctObs.observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: PCT_ATTRS});
}
// 圖表裡的百分比（座標軸、提示框、圓餅圖標籤）；由 drawChart 呼叫
function maskChartPct(cfg){
  const wrap = (o, k) => { const f = o && o[k]; if(typeof f === 'function') o[k] = function(...a){ const r = f.apply(this, a); return typeof r === 'string' ? maskPct(r) : Array.isArray(r) ? r.map(x=>typeof x === 'string' ? maskPct(x) : x) : r; }; };
  const op = cfg.options || {}, pl = op.plugins || {};
  for(const s of Object.values(op.scales || {})) wrap(s.ticks, 'callback');
  if(pl.tooltip && pl.tooltip.callbacks) for(const k of Object.keys(pl.tooltip.callbacks)) wrap(pl.tooltip.callbacks, k);
  wrap(pl.datalabels, 'formatter');
}

/* ================= 敏感欄位：遮罩＋顯示切換 ================= */
function enhanceSecrets(root = document){
  root.querySelectorAll('input[type="password"]').forEach(inp=>{
    if(inp.dataset.secret) return;
    inp.dataset.secret = '1';
    const w = document.createElement('span'), b = document.createElement('button');
    w.className = 'secret-wrap';
    inp.parentNode.insertBefore(w, inp);
    b.type = 'button'; b.className = 'btn soft secret-btn';
    b.onclick = ()=>setSecretShown(inp, b, inp.type === 'password');
    w.append(inp, b);
    setSecretShown(inp, b, false);
  });
}
function setSecretShown(inp, b, on){
  inp.type = on ? 'text' : 'password';
  b.textContent = on ? '隱藏' : '顯示';
  b.setAttribute('aria-label', `${on ? '隱藏' : '顯示'} ${inp.getAttribute('aria-label') || inp.placeholder || '內容'}`);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
}
// 切換分頁、關閉設定、頁面切到背景時全部重新遮起來
function maskSecrets(){ document.querySelectorAll('.secret-wrap').forEach(w=>setSecretShown(w.querySelector('input'), w.querySelector('.secret-btn'), false)); }

/* ================= 同步與備份狀態 ================= */
// 最近一次成功／失敗（只存這台裝置）：{owner: GitHub 帳號, okAt, kind, errAt, err}
let syncInfo = loadJSON('sync_info', {}) || {};
function noteSync(patch){ syncInfo = Object.assign(syncInfo, patch); saveJSON('sync_info', syncInfo); renderSyncOverview(); }
function noteBackup(kind, enc = false){ saveJSON('last_backup', {ts: Date.now(), kind}); if(enc) saveJSON('last_enc_backup', Date.now()); renderSyncOverview(); renderEncBackupTip(); }
// 設定頁的一行提醒：從未匯出加密備份，或超過 30 天
const ENC_BACKUP_DAYS = 30;
function encBackupTip(ts, now){
  if(!(ts > 0)) return {text: '上次匯出加密備份：尚未匯出', warn: '建議按「加密匯出」存一份到別的地方。'};
  const days = Math.max(0, Math.floor((now - ts) / 864e5));
  return {text: `上次匯出加密備份：${localDateStr(new Date(ts)).replace(/-/g, '/')}（${days ? `${days} 天前` : '不到 1 天'}）`, warn: now - ts > ENC_BACKUP_DAYS * 864e5 ? `已超過 ${ENC_BACKUP_DAYS} 天，建議再匯出一份。` : ''};
}
function renderEncBackupTip(){
  const old = loadJSON('last_backup', null), ts = Number(loadJSON('last_enc_backup', 0)) || (old && old.kind === '手動匯出（加密）' ? old.ts : 0), t = encBackupTip(ts, Date.now()); // 舊版只記在 last_backup
  setHtml($('enc-backup-tip'), `${t.text}${t.warn ? ` <span class="warn">⚠ ${t.warn}</span>` : ''}`);
}
// .sync-overview：設定選單裡的精簡版（錢包合併成一列）；.status-center：每個錢包、交易所、提醒、推播、Worker 各一列，加上最近觸發紀錄
function renderSyncOverview(){
  const rows = [], full = [], when = ts => ts ? fmtTime(ts) : '尚未成功過';
  const failed = syncInfo.errAt && syncInfo.errAt > (syncInfo.okAt || 0);
  rows.push(['雲端同步', !syncCfg.token ? '<span class="muted">尚未設定</span>'
    : `GitHub Gist，帳號 <b>${syncInfo.owner ? esc(syncInfo.owner) : '（同步一次後顯示）'}</b>，Gist ID ${syncCfg.gist ? esc(syncCfg.gist.slice(0, 6)) + '…' : '（上傳後建立）'}，${syncCfg.auto ? '自動' : '手動'}、${syncInfo.plain ? '<span class="warn">雲端資料未加密</span>' : syncCfg.pass ? '已加密' : '<span class="warn">未設定 Gist 加密密碼，不會上傳</span>'}`,
    syncCfg.token ? `上次成功同步：${when(syncInfo.okAt)}${syncInfo.okAt && syncInfo.kind ? `（${esc(syncInfo.kind)}）` : ''}${failed ? `<br><span class="warn">⚠ ${fmtTime(syncInfo.errAt)} 失敗：${esc(syncInfo.err || '')}</span>` : ''}` : '-', !syncCfg.token ? 'off' : failed ? 'bad' : syncInfo.okAt ? 'ok' : 'wait']);
  if(!acctReady()) full.push(...rows);
  if(acctReady()){
    const last = b => `上次成功查詢：${b && b.ts ? fmtTime(b.ts) : '尚未成功過'}${b && b.err && (!b.ts || b.errTs > b.ts) ? `<br><span class="warn">⚠ ${esc(b.err)}</span>` : ''}`;
    for(const k of exchSources()) rows.push(['交易所', `${EXCH_LABEL[k.ex]}，API Key ${esc(k.hint || exchMetaOf([k])[0].hint)}${exchLocked ? '（🔒 已鎖定，解鎖後才會查詢）' : exchEnc ? '' : ' <span class="warn">未加密</span>'}`, last(acctBal[k.id]), acctBal[k.id] && acctBal[k.id].err && (!acctBal[k.id].ts || acctBal[k.id].errTs > acctBal[k.id].ts) ? 'bad' : exchLocked ? 'wait' : acctBal[k.id] ? 'ok' : 'wait']);
    full.push(...rows);
    for(const w of wallets){
      const b = acctBal[w.id], bad = b && b.err && (!b.ts || b.errTs > b.ts), p = acctPfOf(w);
      full.push(['錢包', `${w.label ? `<b>${esc(w.label)}</b>，` : ''}${esc(WALLET_CHAINS[w.chain].label)} <code title="${esc(w.addr)}">${esc(shortAddr(w.addr))}</code> → ${p ? esc(p.name) : '<span class="warn">投資組合已刪除</span>'}${b && b.warn ? `<br><span class="warn">⚠ ${esc(b.warn)}</span>` : ''}`, last(b), bad ? 'bad' : b && b.ts ? 'ok' : 'wait']);
    }
    if(!wallets.length) full.push(['錢包', '<span class="muted">尚未新增地址</span>', '-', 'off']);
    if(!exchSources().length) full.push(['交易所', '<span class="muted">尚未新增 API</span>', '-', 'off']);
    if(wallets.length){
      const ts = wallets.map(w=>acctBal[w.id] && acctBal[w.id].ts || 0), bad = wallets.filter(w=>{ const b = acctBal[w.id]; return b && b.err && (!b.ts || b.errTs > b.ts); }).length;
      rows.push(['鏈上錢包', `${wallets.length} 個地址（明細見「帳戶同步」分頁）`, `上次成功查詢：${when(Math.max(...ts))}${bad ? `<br><span class="warn">⚠ ${bad} 個地址查詢失敗</span>` : ''}`]);
    }
  }
  const on = priceAlerts.filter(a=>a.active).length, hit = priceAlerts.filter(a=>!a.active && !a.done && a.triggeredAt).length, chk = Number(loadJSON('alert_checked', 0)) || 0;
  full.push(['提醒', !priceAlerts.length ? '<span class="muted">尚未建立，可以用「提醒」分頁的常用範本</span>' : `${on} 個監控中${hit ? `、<span class="warn">${hit} 個已觸發</span>（重新啟用後才會再檢查）` : ''}`,
    priceAlerts.length ? `上次檢查：${chk ? fmtTime(chk) : '還沒檢查'}` : '-', !priceAlerts.length ? 'off' : on ? 'ok' : 'wait']);
  const pl = loadJSON('push_last', null), chs = [pushCfg.tgToken && pushCfg.tgChat ? 'Telegram' : '', pushCfg.dcHook ? 'Discord' : ''].filter(Boolean);
  full.push(['推播', chs.length ? `${chs.join('、')}：${pushCfg.alerts !== false ? '提醒' : '<span class="warn">提醒推播已關閉</span>'}${pushCfg.daily ? `、每日摘要（${String(pushCfg.hour).padStart(2, '0')}:00 後）` : ''}${workerPushing() ? '，由 Worker 送出' : ''}` : '<span class="muted">尚未設定 Telegram 或 Discord</span>',
    pl ? `上次推播：${fmtTime(pl.ts)}（${esc(pl.ch)}，${pl.ok === false ? `<span class="warn">失敗：${esc(pl.msg || '')}</span>` : pl.ok ? '已送達' : '已送出，瀏覽器無法確認是否送達'}）` : chs.length ? '網頁還沒有推播過' : '-', !chs.length ? 'off' : pl && pl.ok === false ? 'bad' : 'ok']);
  const we = workerCfg.err || workerCfg.pullErr || workerCfg.lastError;
  full.push(['Worker', !workerOn() ? '<span class="muted">尚未設定（網頁關掉時不會檢查提醒）</span>' : `${workerCfg.ok ? '已啟用，每 5 分鐘在背景檢查' : '<span class="warn">還沒同步成功</span>'}${workerCfg.ok && !(workerCfg.v >= 2) ? '<br><span class="warn">Worker 是舊版：不支援「穩定幣占比」提醒（改由網頁檢查），更新方式見 README</span>' : ''}`,
    workerOn() ? `上次同步設定：${when(workerCfg.lastPush)}<br>上次檢查：${workerCfg.lastRun ? `${fmtTime(workerCfg.lastRun)}（最多每小時回報一次）` : '還沒有紀錄'}${we ? `<br><span class="warn">⚠ ${esc(we)}</span>` : ''}` : '-', !workerOn() ? 'off' : !workerCfg.ok || we ? 'bad' : 'ok']);
  const snap = (loadJSON('pf_snapshots', []) || [])[0], bk = loadJSON('last_backup', null);
  const common = rows.length;
  rows.push(['本機還原點', '存在這個瀏覽器裡', `最近一份：${snap ? `${fmtTime(snap.ts)}（${esc(snap.reason)}）` : '還沒有'}`, snap ? 'ok' : 'wait']);
  rows.push(['備份檔', '下載到這台裝置', `上次備份：${bk ? `${fmtTime(bk.ts)}（${esc(bk.kind)}）` : '還沒有紀錄，建議按「匯出」存一份'}`, bk ? 'ok' : 'wait']);
  full.push(...rows.slice(common));
  const ICON = {ok: ['✓', 'up', '正常'], bad: ['⚠', 'warn', '有問題'], wait: ['…', 'muted', '等待中'], off: ['–', 'muted', '未設定']};
  const icon = k => { const [i, c, t] = ICON[k] || ICON.ok; return `<span class="st-icon ${c}" title="${t}" role="img" aria-label="${t}">${i}</span>`; };
  const html = `<table class="sync-table"><tbody>${full.map(r=>`<tr><th scope="row">${icon(r[3])} ${r[0]}</th><td>${r[1]}</td><td>${r[2]}</td></tr>`).join('')}</tbody></table>
    <div class="sub-title">最近觸發紀錄</div>${triggerLogHtml()}`;
  document.querySelectorAll('.status-center').forEach(el=>setHtml(el, html));
  document.querySelectorAll('.sync-overview').forEach(el=>setHtml(el, `<table class="sync-table"><tbody>${rows.map(r=>`<tr><th scope="row">${r[0]}</th><td>${r[1]}</td><td>${r[2]}</td></tr>`).join('')}</tbody></table>`));
  const chip = $('sync-chip');
  chip.hidden = !syncCfg.token;
  $('sync-plain').hidden = !(syncCfg.token && syncCfg.gist && syncInfo.plain);
  chip.textContent = failed ? '⚠ 雲端同步失敗' : syncInfo.plain ? '⚠ 雲端資料未加密' : syncInfo.okAt ? `☁ 已同步 ${fmtTime(syncInfo.okAt)}` : '☁ 尚未同步';
  chip.classList.toggle('warn', !!(failed || syncInfo.plain));
}

/* ================= 初始化（initApp 呼叫） ================= */
/* ================= 目錄（原本的「全部」分頁） ================= */
// 依畫面上的標題產生：各分頁的 h4、[data-toc] 和可展開區塊；目前隱藏的項目不列
const tocLabel = el => el.dataset.toc || [...(el.tagName === 'DETAILS' ? el.querySelector('summary') : el).childNodes].filter(n=>n.nodeType === 3).map(n=>n.textContent).join('').trim();
function tocItems(tab){
  const pane = $('pane-' + tab);
  return [...pane.querySelectorAll('h4, [data-toc], details')].filter(el=>{
    for(let x = el; x && x !== pane; x = x.parentElement) if(x.hidden) return false;
    return !!tocLabel(el);
  });
}
function renderToc(){
  const tabs = TABS.filter(t=>t !== 'all');
  $('toc').innerHTML = `<div class="hist-head"><h4>目錄</h4><button class="btn soft" data-toc-all aria-pressed="${allOpen}">${allOpen ? '收起，只看目錄' : '把所有內容攤開成一頁'}</button></div>
    <div class="toc-grid">${tabs.map(t=>`<div class="section-box"><button class="toc-tab" data-toc-tab="${t}">${esc(document.querySelector(`#main-tabs [data-tab="${t}"]`).firstChild.textContent)}</button>
      <ul>${tocItems(t).map((el, i)=>`<li><button data-toc-tab="${t}" data-toc-i="${i}">${esc(tocLabel(el))}</button></li>`).join('')}</ul></div>`).join('')}
      <div class="section-box"><button class="toc-tab" data-toc-set="1">設定／備份</button><ul><li><button data-toc-set="1">價格來源、投資組合、匯入匯出、自動備份</button></li><li><button data-toc-set="sync">雲端同步</button></li></ul></div></div>`;
}
function onTocClick(e){
  const b = e.target.closest('button');
  if(!b) return;
  if('tocAll' in b.dataset){ allOpen = !allOpen; setTab('all'); return; }
  if(b.dataset.tocSet){ toggleSettings(true, b.dataset.tocSet === 'sync' ? 'sync' : undefined); $('settings-panel').scrollIntoView({block: 'start'}); return; }
  const tab = b.dataset.tocTab, el = b.dataset.tocI === undefined ? null : tocItems(tab)[b.dataset.tocI];
  if(!allOpen) setTab(tab, true);
  for(let x = el; x; x = x.parentElement) if(x.tagName === 'DETAILS') x.open = true;
  const to = el || $('pane-' + tab);
  to.scrollIntoView({block: 'start'});
  $('pane-' + tab).focus({preventScroll: true});
}

function initOverview(){
  $('toc').addEventListener('click', onTocClick);
  $('toc-back').addEventListener('click', ()=>$('toc').scrollIntoView({block: 'start'}));
  $('health-card').addEventListener('click', onHealthClick);
  $('opening-panel').addEventListener('input', onOpeningInput);
  $('opening-panel').addEventListener('click', onOpeningClick);
  $('undo-toast').addEventListener('click', e=>{ const b = e.target.closest('[data-toast]'); if(b) b.dataset.toast === 'undo' ? undoLast() : hideToast(); });
  document.addEventListener('visibilitychange', ()=>{ if(document.hidden) maskSecrets(); });
  enhanceSecrets();
  // 第一次使用（或還沒有任何還原點）：先存一份目前的資料
  if(allCoinIds().length && !(loadJSON('pf_snapshots', []) || []).length) takeSnapshot('首次自動建立');
  renderSyncOverview();
}
