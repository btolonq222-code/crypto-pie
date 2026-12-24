// 分析分頁：風險指標與再平衡回測。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

/* ================= 分析：風險指標 ================= */
const fmtR = v => v === null || v === undefined || !isFinite(v) ? '-' : `<span class="${signCls(v)}">${fmtPct(v * 100)}</span>`;
const fmtN = (v, d = 2) => v === null || v === undefined || !isFinite(v) ? '-' : v.toFixed(d);
// 分析的計價幣別（風險指標與回測共用，預設 TWD，記住上次的選擇）
let analysisCur = localStorage.getItem('analysis_cur') === 'USD' ? 'USD' : 'TWD';
function setAnalysisCur(c, save = false){
  analysisCur = c === 'USD' ? 'USD' : 'TWD';
  if(save) localStorage.setItem('analysis_cur', analysisCur);
  $('risk-cur').value = analysisCur; $('bt-cur').value = analysisCur;
}
// 把 USD 收盤價換成台幣：每 14 天取一次歷史匯率、中間內插。回傳 {px, fx: {日期: 匯率}, note}
// px 是 getUsdHistory 的快取，不能直接修改，所以複製一份
async function toTwdPrices(px, dates){
  const picks = dates.filter((d, i)=>i % 14 === 0 || i === dates.length - 1);
  const {rates} = await getHistFxRates(picks);
  const n = Object.keys(rates).length, fx = interpRates(dates, rates, fxState.rate), out = {};
  for(const id of Object.keys(px)){ out[id] = {}; for(const d of dates) if(px[id][d] > 0) out[id][d] = px[id][d] * fx[d]; }
  const note = !n ? '抓不到歷史匯率，這次用同一個匯率換算，沒有反映匯率變動。'
    : dates[0] < FX_HIST_MIN ? `${FX_HIST_MIN} 以前沒有歷史匯率，沿用當天的匯率。` : '';
  return {px: out, fx, note};
}
async function runRisk(){
  const days = Number($('risk-days').value) || 365, rf = (parseFloat($('risk-rf').value) || 0) / 100;
  const out = $('risk-out'), btn = $('risk-btn'), cur = analysisCur, twd = cur === 'TWD';
  const today = localDateStr(), from = addDays(today, -days), end = addDays(today, -1);
  btn.disabled = true;
  out.innerHTML = '<div class="muted">計算中…</div>';
  try{
    // 1) 整體：資產總值歷史（所選幣別），扣除資金進出（時間加權），只用相鄰兩天的報酬
    const pts = getHistory().filter(h=>h.date >= from).map(h=>{ const usd = Number(h.value), fx = Number(h.twd) > 0 ? Number(h.twd) / usd : fxState.rate; return {date: h.date, v: twd ? usd * fx : usd, fx}; });
    await ensureBtcHistory();
    let pf = null;
    if(pts.length > 10){
      const idx = twrIndex(pts, dailyNetInflows(), twd).idx;
      const rets = [], pairs = [[], []];
      let gaps = 0;
      for(let i = 1; i < pts.length; i++){
        if(addDays(pts[i - 1].date, 1) !== pts[i].date){ gaps++; continue; }
        const r = idx[i] / idx[i - 1] - 1;
        rets.push(r);
        const b0 = btcUsdAt(pts[i - 1].date), b1 = btcUsdAt(pts[i].date);
        if(b0 && b1){ pairs[0].push(r); pairs[1].push(b1 * (twd ? pts[i].fx / pts[i - 1].fx : 1) / b0 - 1); }
      }
      const st = riskStats(rets, rf);
      if(st) pf = {st, beta: beta(pairs[0], pairs[1]), dd: maxDrawdown(idx).dd, gaps, from: pts[0].date, to: pts[pts.length - 1].date};
    }
    // 2) 各幣種：目前持有、非穩定幣，依市值取前 10 名，加上 BTC 當基準
    const held = allCoinIds().filter(id=>totalQty(id) > 0 && !STABLE_IDS.has(id))
      .map(id=>({id, v: totalQty(id) * priceOf(lastPrices, id).twd})).sort((a, b)=>b.v - a.v).slice(0, 10).map(x=>x.id);
    const ids = [...new Set([...held, 'bitcoin'])];
    let px = {}, fxNote = '';
    for(let k = 0; k < ids.length; k++){
      out.innerHTML = `<div class="muted">下載歷史價格中…（${k + 1}/${ids.length}：${esc(coinSymbol(ids[k]))}）</div>`;
      px[ids[k]] = await getUsdHistory(ids[k], from);
    }
    const dates = [];
    for(let d = from; d <= end; d = addDays(d, 1)) dates.push(d);
    if(twd){ const r = await toTwdPrices(px, dates); px = r.px; px.__usd = r.fx; fxNote = r.note; } // __usd：美元本身的台幣走勢（穩定幣用）
    const al = alignedReturns(px, dates);
    // 目前配置固定權重的組合報酬；穩定幣視為美元（USD 計價時報酬為 0，台幣計價時是匯率變動）
    const totalV = allCoinIds().reduce((t, id)=>t + totalQty(id) * priceOf(lastPrices, id).twd, 0);
    const w = Object.fromEntries(held.map(id=>[id, totalV > 0 ? totalQty(id) * priceOf(lastPrices, id).twd / totalV : 0]));
    const n = al.rets.bitcoin ? al.rets.bitcoin.length : 0;
    const wStable = totalV > 0 ? allCoinIds().filter(id=>STABLE_IDS.has(id)).reduce((t, id)=>t + totalQty(id) * priceOf(lastPrices, id).twd, 0) / totalV : 0;
    const mix = Array.from({length: n}, (_, i)=>held.reduce((t, id)=>t + w[id] * al.rets[id][i], twd ? wStable * al.rets.__usd[i] : 0));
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
      parts.push(`<div class="sub-title">整體投資組合（${cur}，實際走勢，扣除資金進出）</div><div class="kv-grid">
        <div>年化報酬<b class="${signCls(s.annRet)}">${fmtPct(s.annRet * 100)}</b></div>
        <div>年化波動度<b>${(s.vol * 100).toFixed(1)}%</b></div>
        <div>Sharpe ratio<b>${fmtN(s.sharpe)}</b></div><div>Sortino ratio<b>${fmtN(s.sortino)}</b></div>
        <div>最大回撤<b class="down">${(pf.dd * 100).toFixed(1)}%</b></div><div>Beta（相對 BTC）<b>${fmtN(pf.beta)}</b></div>
        <div>最好的一天<b class="up">${fmtPct(s.best * 100)}</b></div><div>最差的一天<b class="down">${fmtPct(s.worst * 100)}</b></div></div>
        <div class="muted" style="font-size:13px;">${pf.from} ～ ${pf.to}，${s.n} 個每日報酬${pf.gaps ? `（有 ${pf.gaps} 段日子沒有紀錄，跳過；可以在「走勢」分頁從交易紀錄回推補齊）` : ''}。</div>`);
    }else parts.push('<div class="muted">資產總值歷史紀錄太少（需要 10 天以上），整體指標先略過；可以在「走勢」分頁從交易紀錄回推。</div>');
    if(n >= 10 && held.length){
      parts.push(`<div class="sub-title">各幣種（${al.dates[0]} ～ ${al.dates[al.dates.length - 1]}，${n} 天，${cur}）</div>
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
    parts.push(`<div class="muted" style="font-size:13px;margin-top:6px;">年化報酬以複利換算；波動度 = 每日報酬標準差 × √365；Sharpe =（平均每日報酬 × 365 − 無風險利率）÷ 年化波動度；Sortino 只算下跌的波動。過去的表現不代表未來。${fxNote ? '<br>' + fxNote : ''}</div>`);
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
    let px = {};
    const cur = analysisCur;
    for(let k = 0; k < ids.length; k++){
      out.innerHTML = `<div class="muted">下載歷史價格中…（${k + 1}/${ids.length}：${esc(coinSymbol(ids[k]))}）</div>`;
      px[ids[k]] = await getUsdHistory(ids[k], from);
    }
    const dates = [];
    for(let d = from; d <= end; d = addDays(d, 1)) dates.push(d);
    if(cur === 'TWD'){ const r = await toTwdPrices(px, dates); px = r.px; note += r.note; }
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
      <div class="muted" style="font-size:13px;">${start} ～ ${res[0].dates[res[0].dates.length - 1]}，每日收盤價（以 ${cur} 計算）。手續費以每次再平衡的買賣金額 × ${fee}% 計算；沒有計入稅、滑價與出入金。過去的結果不代表未來。</div>`;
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

/* ================= 目標試算 ================= */
let goalChart = null, goalState = null;
// 起始金額、每月投入的預設值
function fillGoalDefaults(){
  if(!$('goal-start').value){ const t = computeTotalsAll(lastPrices); if(t.twd > 0) $('goal-start').value = Math.round(t.twd); }
  if(!$('goal-monthly').value){ const m = dcaPlans.filter(x=>x.active && portfolios.some(p=>p.id === x.pfId)).reduce((t, x)=>t + x.amount, 0); if(m > 0) $('goal-monthly').value = Math.round(m); }
  const saved = loadJSON('goal_cfg', null);
  if(saved && !$('goal-target').value) $('goal-target').value = saved.target || '';
}
function runGoal(){
  const n = id => parseFloat($(id).value);
  const target = n('goal-target'), start = n('goal-start') || 0, monthly = n('goal-monthly') || 0, r = (n('goal-ret') || 0) / 100, sigma = (n('goal-vol') || 0) / 100;
  const years = Math.min(50, Math.max(1, Math.round(n('goal-years') || 20)));
  if(!(target > 0)){ $('goal-out').innerHTML = '<div class="warn">請輸入目標金額。</div>'; return; }
  if(!(r > -1) || !(sigma >= 0) || sigma > 3){ $('goal-out').innerHTML = '<div class="warn">報酬率或波動度不合理。</div>'; return; }
  saveJSON('goal_cfg', {target});
  const months = years * 12, det = goalMonths(start, monthly, r, target, months);
  const mc = goalMonteCarlo({start, monthly, r, sigma, target, months, paths: 1000, seed: 42});
  const ym = m => { const d = new Date(); d.setMonth(d.getMonth() + m); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const dur = m => m === 0 ? '已達成' : `${Math.floor(m / 12) ? Math.floor(m / 12) + ' 年 ' : ''}${m % 12 ? m % 12 + ' 個月' : ''}（約 ${ym(m)}）`;
  const probAt = y => mc.hit[Math.min(months, y * 12)];
  const marks = [1, 3, 5, 10, 15, 20, 30].filter(y=>y <= years);
  $('goal-out').innerHTML = `<div class="kv-grid" style="margin-top:8px;">
      <div>固定 ${fmtPct(r * 100)} 年報酬<b>${det === null ? `${years} 年內達不到` : dur(det)}</b></div>
      <div>模擬：一半機率達成的時間<b>${mc.medianHit === null ? `${years} 年內不到一半` : dur(mc.medianHit)}</b></div>
      <div>${years} 年後的中位數<b>NT$ ${M(fmtMoney(mc.pctl[months].p50, 0))}</b></div>
      <div>${years} 年後（較差 10%～較好 10%）<b>${M(fmtMoney(mc.pctl[months].p10, 0))} ～ ${M(fmtMoney(mc.pctl[months].p90, 0))}</b></div></div>
    <div class="table-wrap"><table><thead><tr><th>到第幾年</th>${marks.map(y=>`<th>${y} 年</th>`).join('')}</tr></thead>
      <tbody><tr><td>達成機率</td>${marks.map(y=>`<td>${(probAt(y) * 100).toFixed(0)}%</td>`).join('')}</tr></tbody></table></div>
    <div class="muted" style="font-size:13px;">累計投入 NT$ ${M(fmtMoney(start + monthly * months, 0))}（起始＋每月投入 × ${months} 個月）。年報酬為「中位數」報酬；波動越大，同樣的中位數下結果分散越廣。</div>`;
  goalState = {mc, target, labels: mc.pctl.map(x=>ym(x.m))};
  renderGoalChart();
}
function renderGoalChart(){
  if(!goalState) return;
  $('goalChart').hidden = false;
  const {mc, target, labels} = goalState, line = (label, data, color, extra = {}) => Object.assign({label, data, borderColor: color, borderWidth: 2, pointRadius: 0, tension: .2, fill: false}, extra);
  goalChart = drawChart(goalChart, 'goalChart', {
    type: 'line',
    data: {labels, datasets: [
      line('較好（90 百分位）', mc.pctl.map(x=>x.p90), '#4caf50', {borderWidth: 1}),
      line('中位數', mc.pctl.map(x=>x.p50), cssVar('--accent')),
      line('較差（10 百分位）', mc.pctl.map(x=>x.p10), '#e57373', {borderWidth: 1}),
      line('目標', labels.map(()=>target), cssVar('--muted'), {borderDash: [6, 4], borderWidth: 1})]},
    options: {aspectRatio: window.innerWidth < 700 ? 1.4 : 300 / 90, interaction: {mode: 'index', intersect: false},
      scales: {y: {ticks: {display: !privacyOn}}},
      plugins: {tooltip: {callbacks: {label: ctx => `${ctx.dataset.label}：${privacyOn ? MASK : 'NT$ ' + fmtMoney(ctx.parsed.y, 0)}`}}}}
  });
}
