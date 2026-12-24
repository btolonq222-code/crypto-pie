// 分析分頁：風險指標、再平衡回測、目標試算（進入分頁自動計算並快取）與情境比較。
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
  if($('risk-btn').disabled) return;
  const key = analysisKey('risk');
  let done = false; // 有算出結果（抓不到價格不算）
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
      const st = riskStats(rets, rf), jumps = detectJumps(pts.map(p=>{ const b = btcUsdAt(p.date); return {date: p.date, v: p.v, fx: p.fx, btc: b ? (twd ? b * p.fx : b) : null}; }), dailyNetInflows(), twd ? undefined : (v, p)=>v / p.fx).filter(j=>!jumpOk.includes(j.date)).length;
      if(st) pf = {st, jumps, beta: beta(pairs[0], pairs[1]), dd: maxDrawdown(idx).dd, gaps, from: pts[0].date, to: pts[pts.length - 1].date};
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
      const has = v => typeof v === 'number' && isFinite(v);
      const day = Math.abs(s.vol) / Math.sqrt(365) * 100;
      if(pf.jumps) parts.push(`<div class="warn">⚠ 期間有 ${pf.jumps} 天的總值突然跳動、又沒有資金進出紀錄，下面「整體投資組合」的數字可能失真。請到「走勢」分頁確認那幾天是不是改過持倉。</div>`);
      parts.push(`<div class="sub-title">整體投資組合（${cur}，實際走勢，扣除資金進出）</div><div class="kv-grid tips">
        <div>年化報酬<b class="${signCls(s.annRet)}">${fmtPct(s.annRet * 100)}</b><small>照這段期間的速度走一整年，大約會賺或賠多少。</small></div>
        <div>年化波動度<b>${(s.vol * 100).toFixed(1)}%</b><small>價格上下跳動的程度；這個數字代表平常一天大約漲跌 ${day.toFixed(1)}%。</small></div>
        <div>Sharpe ratio<b>${fmtN(s.sharpe)}</b><small>每承擔一分波動換到多少報酬，越高越划算${has(s.sharpe) ? `；${s.sharpe < 0 ? '目前低於 0，不如放定存' : s.sharpe < 1 ? '目前不到 1，冒的風險偏多' : '目前在 1 以上，算不錯'}` : ''}。</small></div>
        <div>Sortino ratio<b>${fmtN(s.sortino)}</b><small>和 Sharpe 類似，但只把「下跌」當風險；比 Sharpe 高代表波動多半是往上漲。</small></div>
        <div>最大回撤<b class="down">${(pf.dd * 100).toFixed(1)}%</b><small>從最高點買進、在之後最低點賣出會賠多少，也就是最難熬的一段。</small></div>
        <div>Beta（相對 BTC）<b>${fmtN(pf.beta)}</b><small>BTC 漲跌 10% 時，你的組合平均跟著漲跌約 ${has(pf.beta) ? (pf.beta * 10).toFixed(1) : '-'}%。</small></div>
        <div>最好的一天<b class="up">${fmtPct(s.best * 100)}</b><small>期間內單日最大漲幅。</small></div><div>最差的一天<b class="down">${fmtPct(s.worst * 100)}</b><small>期間內單日最大跌幅，問問自己能不能承受。</small></div></div>`);
      parts.push(`
        <div class="muted" style="font-size:13px;">${pf.from} ～ ${pf.to}，${s.n} 個每日報酬${pf.gaps ? `（有 ${pf.gaps} 段日子沒有紀錄，跳過；可以在「走勢」分頁從交易紀錄回推補齊）` : ''}。</div>`);
    }else parts.push('<div class="muted">資產總值歷史紀錄太少（需要 10 天以上），整體指標先略過；可以在「走勢」分頁從交易紀錄回推。</div>');
    if(!held.length || n >= 10) done = true;
    if(n >= 10 && held.length){
      parts.push(`<div class="sub-title">各幣種（${al.dates[0]} ～ ${al.dates[al.dates.length - 1]}，${n} 天，${cur}）</div>
        <div class="table-wrap"><table><thead><tr><th>幣種</th><th>年化報酬</th><th>年化波動度</th><th>Sharpe</th><th>Sortino</th><th>最大回撤</th><th>Beta（BTC）</th><th>目前權重</th></tr></thead><tbody>
        ${coinRow('<b>目前配置（固定權重）</b>', mix, null, held.reduce((t, id)=>t + w[id], 0))}
        ${held.map(id=>coinRow(esc(coinSymbol(id)), al.rets[id], series(id), w[id])).join('')}
        ${held.includes('bitcoin') ? '' : coinRow('BTC（基準）', al.rets.bitcoin, series('bitcoin'), null)}</tbody></table></div>
        <div class="muted" style="font-size:13px;">怎麼看：同樣的年化報酬，波動度和回撤越小、Sharpe 越高越好；Beta 大於 1 的幣比 BTC 更會漲也更會跌。</div>`);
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
  }finally{ btn.disabled = false; anDone.risk = {key, ts: Date.now(), ok: done}; }
}

/* ================= 分析：再平衡回測 ================= */
let btState = null, btChart = null;
const BT_STRATS = [['none', '買入持有（不再平衡）'], ['monthly', '每月再平衡'], ['quarterly', '每季再平衡'], ['yearly', '每年再平衡'], ['threshold', '偏離門檻時再平衡']];
const BT_COLORS = ['#607d8b', '#3887f7', '#4caf50', '#9c27b0', '#ff9800'];
async function runBacktest(){
  const out = $('bt-out'), btn = $('bt-btn');
  if(btn.disabled) return;
  const key = analysisKey('bt'), wMode = $('bt-weights').value;
  let done = false;
  // 沒有結果時把上一次的圖和情境收起來，才不會和文字對不上
  btState = null; $('btChart').hidden = true;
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
  if(!ids.length){ out.innerHTML = '<div class="muted">需要先有持倉與價格（或填好目標 %）。</div>'; anDone.bt = {key, ts: Date.now(), ok: false}; return; }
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
    const sum = [];
    const rows = res.map((r, i)=>{
      const st = riskStats(dailyReturns(r.values));
      const ret = r.final / r.initial - 1;
      sum.push({m: BT_STRATS[i][0], ret, dd: maxDrawdown(r.values).dd});
      const label = BT_STRATS[i][0] === 'threshold' ? `任一幣偏離超過 ${th}% 時再平衡` : BT_STRATS[i][1];
      return `<tr><td>${label}</td><td>${fmtN(r.final, 1)}</td><td>${fmtR(ret)}</td><td>${st ? fmtR(st.annRet) : '-'}</td>
        <td>${st ? (st.vol * 100).toFixed(1) + '%' : '-'}</td><td class="down">${(maxDrawdown(r.values).dd * 100).toFixed(1)}%</td>
        <td>${r.rebalances}</td><td>${fmtN(r.fees, 2)}</td></tr>`;
    }).join('');
    const wText = ids.sort((a, b)=>weights[b] - weights[a]).map(id=>`${coinSymbol(id)} ${(weights[id] * 100).toFixed(1)}%`).join('、');
    const best = sum.reduce((a, b)=>b.ret > a.ret ? b : a), calm = sum.reduce((a, b)=>b.dd > a.dd ? b : a), nm = k => BT_STRATS.find(([m])=>m === k)[1];
    out.innerHTML = `<div style="margin:6px 0;">這段期間<b>「${nm(best.m)}」表現最好</b>（${fmtR(best.ret)}），${calm.m === best.m ? '回撤也最小' : `<b>「${nm(calm.m)}」跌得最少</b>（最大回撤 ${(calm.dd * 100).toFixed(1)}%）`}。</div>
      <div style="font-size:13px;margin:6px 0;">配置：${esc(wText)}${note ? `<br><span class="muted">${note}</span>` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>策略</th><th>期末價值（期初 100）</th><th>總報酬</th><th>年化報酬</th><th>年化波動度</th><th>最大回撤</th><th>再平衡次數</th><th>手續費合計</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <div class="muted" style="font-size:13px;">${start} ～ ${res[0].dates[res[0].dates.length - 1]}，每日收盤價（以 ${cur} 計算）。再平衡 = 把漲多的賣掉一些、補進跌多的，讓比例回到原本的配置；通常能減少波動，但單邊大漲時會少賺一點。手續費以每次再平衡的買賣金額 × ${fee}% 計算；沒有計入稅、滑價與出入金。過去的結果不代表未來。</div>`;
    btState = {res, labels: BT_STRATS.map(([m, l])=>m === 'threshold' ? `偏離 ${th}%` : l),
      params: {weights: wMode, days, cur, th, fee}, out: {rows: sum, weights: wText, from: start, to: res[0].dates[res[0].dates.length - 1]}};
    done = true;
    renderBacktestChart();
  }catch(e){
    console.warn('回測失敗', e);
    out.innerHTML = '<div class="warn">回測失敗（可能被 API 限流），請稍後再試。</div>';
  }finally{ btn.disabled = false; anDone.bt = {key, ts: Date.now(), ok: done}; }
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
const goalManual = {}; // 使用者自己改過的欄位；沒改過的每次進分頁都重新帶入目前的值
// 起始金額 = 目前總值、每月投入 = 啟用中的定期定額合計、目標 = 上次存的或總值的兩倍左右
function fillGoalDefaults(){
  const t = computeTotalsAll(lastPrices), m = dcaMonthlyTotal(), saved = loadJSON('goal_cfg', null);
  if(!goalManual['goal-start']) $('goal-start').value = Math.round(t.twd) || 0;
  if(!goalManual['goal-monthly']) $('goal-monthly').value = Math.round(m);
  if(!goalManual['goal-target'] && !$('goal-target').value) $('goal-target').value = saved && saved.target > 0 ? saved.target : defaultGoalTarget(t.twd);
  $('goal-src').textContent = [goalManual['goal-start'] ? '' : '起始金額＝目前總資產', goalManual['goal-monthly'] ? '' : m > 0 ? '每月投入＝啟用中的定期定額合計' : '每月投入＝0（還沒有啟用中的定期定額）',
    goalManual['goal-target'] || (saved && saved.target > 0) ? '' : '目標先用大約總資產的兩倍'].filter(Boolean).join('；') + '。都可以直接修改。';
}
function runGoal(){
  const n = id => parseFloat($(id).value);
  const target = n('goal-target'), start = n('goal-start') || 0, monthly = n('goal-monthly') || 0, r = (n('goal-ret') || 0) / 100, sigma = (n('goal-vol') || 0) / 100;
  const years = Math.min(50, Math.max(1, Math.round(n('goal-years') || 20)));
  if(!(target > 0)){ $('goal-out').innerHTML = '<div class="warn">請輸入目標金額。</div>'; return; }
  if(!(r > -1) || !(sigma >= 0) || sigma > 3){ $('goal-out').innerHTML = '<div class="warn">報酬率或波動度不合理。</div>'; return; }
  if(goalManual['goal-target']) saveJSON('goal_cfg', {target});
  const months = years * 12, det = goalMonths(start, monthly, r, target, months);
  const mc = goalMonteCarlo({start, monthly, r, sigma, target, months, paths: 1000, seed: 42});
  const ym = m => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() + m); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const dur = m => m === 0 ? '已達成' : `${durText(m)}（約 ${ym(m)}）`;
  const probAt = y => mc.hit[Math.min(months, y * 12)];
  const marks = [1, 3, 5, 10, 15, 20, 30].filter(y=>y <= years);
  const end = mc.pctl[months];
  $('goal-out').innerHTML = `<div class="kv-grid tips" style="margin-top:8px;">
      <div>固定 ${fmtPct(r * 100)} 年報酬<b>${det === null ? `${years} 年內達不到` : dur(det)}</b><small>假設每年都剛好賺這麼多，要多久才會到目標。</small></div>
      <div>蒙地卡羅：一半機率達成的時間<b>${mc.medianHit === null ? `${years} 年內不到一半` : dur(mc.medianHit)}</b><small>電腦隨機模擬 1000 種漲跌走勢，有一半在這個時間之前達成。</small></div>
      <div>${years} 年後的中位數<b>NT$ ${M(fmtMoney(end.p50, 0))}</b><small>1000 種結果排在正中間的那個，一半比它好、一半比它差。</small></div>
      <div>${years} 年後（較差 10%～較好 10%）<b>${M(fmtMoney(end.p10, 0))} ～ ${M(fmtMoney(end.p90, 0))}</b><small>運氣差和運氣好時大概落在哪裡；差距越大，代表結果越難預料。</small></div></div>
    <div class="table-wrap"><table><thead><tr><th>到第幾年</th>${marks.map(y=>`<th>${y} 年</th>`).join('')}</tr></thead>
      <tbody><tr><td>達成機率</td>${marks.map(y=>`<td>${(probAt(y) * 100).toFixed(0)}%</td>`).join('')}</tr></tbody></table></div>
    <div class="muted" style="font-size:13px;">累計投入 NT$ ${M(fmtMoney(start + monthly * months, 0))}（起始＋每月投入 × ${months} 個月）。年報酬為「中位數」報酬；波動越大，同樣的中位數下結果分散越廣。</div>`;
  goalState = {mc, target, labels: mc.pctl.map(x=>ym(x.m)),
    params: {target, start, monthly, ret: n('goal-ret') || 0, vol: n('goal-vol') || 0, years}, out: {det, median: mc.medianHit, prob: mc.hit[months], p10: end.p10, p50: end.p50, p90: end.p90}};
  renderGoalChart();
}
const durText = m => `${Math.floor(m / 12) ? Math.floor(m / 12) + ' 年 ' : ''}${m % 12 ? m % 12 + ' 個月' : ''}`.trim() || '0 個月';
const bigMoney = v => v >= 1e8 ? fmtMoney(v / 1e8, 1) + ' 億' : v >= 1e4 ? fmtMoney(v / 1e4, 1) + ' 萬' : fmtMoney(v, 0);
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
      // 對數刻度：好壞情境可能差上百倍，用一般刻度只看得到最樂觀的那條線
      scales: {y: mc.pctl.every(x=>x.p10 > 0) ? {type: 'logarithmic', ticks: {display: !privacyOn, autoSkip: false, callback: v => /^[125]0*$/.test(String(Math.round(v))) ? bigMoney(v) : null}} : {ticks: {display: !privacyOn, callback: bigMoney}}},
      plugins: {tooltip: {callbacks: {label: ctx => `${ctx.dataset.label}：${privacyOn ? MASK : 'NT$ ' + fmtMoney(ctx.parsed.y, 0)}`}}}}
  });
}

/* ================= 進入分頁自動計算 ================= */
// 用目前參數算一次，參數和持倉沒變時 6 小時內直接沿用；失敗的 10 分鐘內不自動重試（按「重新計算」一定會重跑）
const AN_TTL = 6*60*60*1000, AN_RETRY = 10*60*1000;
const anDone = {}; // 'risk' | 'bt' → {key, ts, ok}
let anBusy = false, anAgain = false, anTimer = null;
function analysisKey(kind){
  const v = id => $(id).value, hold = allCoinIds().map(id=>id + ':' + totalQty(id)).sort().join(), day = localDateStr();
  return kind === 'risk' ? JSON.stringify([day, v('risk-days'), v('risk-rf'), analysisCur, hold, getHistory().length, flowEvents.map(e=>e.id), jumpOk.length])
    : JSON.stringify([day, v('bt-weights'), v('bt-days'), v('bt-th'), v('bt-fee'), analysisCur, activePf, curPf() ? curPf().target : null, v('bt-weights') === 'target' ? 0 : hold]);
}
const analysisStale = kind => { const d = anDone[kind]; return !d || d.key !== analysisKey(kind) || Date.now() - d.ts > (d.ok ? AN_TTL : AN_RETRY); };
const analysisVisible = () => mainTab === 'analysis' || mainTab === 'all';
async function autoAnalysis(enter = false){
  if(!analysisVisible()) return;
  if(!allCoinIds().some(id=>totalQty(id) > 0 && priceOf(lastPrices, id).twd > 0)){ // 還沒有持倉或價格：等價格進來再算
    ['risk-out', 'bt-out', 'goal-out'].forEach(id=>{ if(!$(id).innerHTML) $(id).innerHTML = '<div class="muted">填入持倉並取得價格後會自動計算。</div>'; });
    return;
  }
  if(enter || !goalState){ fillGoalDefaults(); runGoal(); }
  if(anBusy){ anAgain = true; return; }
  anBusy = true;
  try{
    do{
      anAgain = false;
      if(analysisStale('risk')) await runRisk();
      if(analysisStale('bt')) await runBacktest();
    }while(anAgain && analysisVisible());
  }finally{ anBusy = false; }
}
function queueAnalysis(){ clearTimeout(anTimer); anTimer = setTimeout(()=>autoAnalysis(), 400); }

/* ================= 情境：儲存與比較 ================= */
// [{id, kind:'goal'|'bt', name, ts, params, out}]，每種最多 SCEN_MAX 組，會放進備份與雲端同步
const SCEN_MAX = 8;
function normalizeScenarios(l){
  const n = {};
  return (Array.isArray(l) ? l : []).filter(x=>x && x.id && (x.kind === 'goal' || x.kind === 'bt') && x.params && typeof x.params === 'object' && x.out && typeof x.out === 'object'
    && (n[x.kind] = (n[x.kind] || 0) + 1) <= SCEN_MAX && (x.kind === 'goal' || Array.isArray(x.out.rows)))
    .map(x=>({id: String(x.id), kind: x.kind, name: String(x.name || '情境').slice(0, 30), ts: Number(x.ts) || 0, params: x.params, out: x.out}));
}
let scenarios = normalizeScenarios(loadJSON('scenarios', []));
function saveScenarios(){ saveJSON('scenarios', scenarios); markLocalChange(); renderScenarios(); }
function addScenario(kind){
  const st = kind === 'goal' ? goalState : btState;
  if(!st || !st.params){ alert('請等計算完成後再儲存。'); return; }
  const mine = scenarios.filter(x=>x.kind === kind);
  if(mine.length >= SCEN_MAX){ alert(`最多儲存 ${SCEN_MAX} 組，請先刪除不需要的。`); return; }
  const name = prompt('幫這組情境取個名字：', `情境 ${String.fromCharCode(65 + mine.length)}`);
  if(name === null) return;
  scenarios.push({id: newPfId(), kind, name: name.trim().slice(0, 30) || '未命名', ts: Date.now(), params: JSON.parse(JSON.stringify(st.params)), out: JSON.parse(JSON.stringify(st.out))});
  saveScenarios();
}
function renderScenarios(){
  const act = x => `<button class="btn soft" data-scen="load" data-id="${esc(x.id)}">載入</button> <button class="btn danger" data-scen="del" data-id="${esc(x.id)}">刪除</button>`;
  const num = v => typeof v === 'number' && isFinite(v) ? v : 0, m = v => M(fmtMoney(num(v), 0));
  const goal = scenarios.filter(x=>x.kind === 'goal'), bt = scenarios.filter(x=>x.kind === 'bt');
  setHtml($('goal-scen'), goal.length ? `<div class="sub-title">已儲存的情境（${goal.length}）</div><div class="table-wrap"><table><thead><tr><th>名稱</th><th>目標</th><th>起始／每月投入</th><th>年報酬／波動</th><th>固定報酬達成</th><th>一半機率達成</th><th>期限內達成機率</th><th>期末中位數</th><th></th></tr></thead><tbody>
    ${goal.map(({name, params: p, out: o, ...x})=>{ const y = num(p.years); return `<tr><td><b>${esc(name)}</b></td><td>${m(p.target)}</td><td>${m(p.start)}／${m(p.monthly)}</td><td>${num(p.ret)}%／${num(p.vol)}%</td>
      <td>${o.det === null ? `${y} 年內達不到` : durText(num(o.det))}</td><td>${o.median === null ? `${y} 年內不到一半` : durText(num(o.median))}</td><td><b>${(num(o.prob) * 100).toFixed(0)}%</b><span class="muted">（${y} 年）</span></td><td>${m(o.p50)}</td><td>${act(x)}</td></tr>`; }).join('')}</tbody></table></div>` : '');
  const cell = (o, k) => { const r = o.rows.find(q=>q.m === k); return r ? `${fmtR(num(r.ret))}<br><span class="muted">回撤 ${(num(r.dd) * 100).toFixed(1)}%</span>` : '-'; };
  setHtml($('bt-scen'), bt.length ? `<div class="sub-title">已儲存的情境（${bt.length}）</div><div class="table-wrap"><table><thead><tr><th>名稱</th><th>期間與設定</th><th>配置</th>${BT_STRATS.map(([k, l])=>`<th>${k === 'none' ? '買入持有' : k === 'threshold' ? '偏離門檻' : l.replace('再平衡', '')}</th>`).join('')}<th></th></tr></thead><tbody>
    ${bt.map(({name, params: p, out: o, ...x})=>`<tr><td><b>${esc(name)}</b></td><td>${esc(o.from)} ～ ${esc(o.to)}<br><span class="muted">${esc(p.cur)}，門檻 ${num(p.th)}%，手續費 ${num(p.fee)}%</span></td><td style="white-space:normal;">${esc(o.weights)}</td>${BT_STRATS.map(([k])=>`<td>${cell(o, k)}</td>`).join('')}<td>${act(x)}</td></tr>`).join('')}</tbody></table></div>
    <div class="muted" style="font-size:13px;">數字是儲存當時的結果；按「載入」會套用同樣的設定，用現在的配置與價格重新計算。</div>` : '');
}
function onScenClick(e){
  const b = e.target.closest('[data-scen]');
  if(!b) return;
  if(b.dataset.scen === 'save'){ addScenario(b.dataset.kind); return; }
  const x = scenarios.find(s=>s.id === b.dataset.id);
  if(!x) return;
  if(b.dataset.scen === 'del'){ if(confirm(`刪除情境「${x.name}」？`)){ scenarios = scenarios.filter(s=>s !== x); saveScenarios(); } return; }
  const p = x.params;
  if(x.kind === 'goal'){
    for(const k of ['target', 'start', 'monthly', 'ret', 'vol', 'years']){ $('goal-' + k).value = p[k]; goalManual['goal-' + k] = true; }
    fillGoalDefaults();
    runGoal();
  }else{
    $('bt-weights').value = p.weights; $('bt-days').value = p.days; $('bt-th').value = p.th; $('bt-fee').value = p.fee;
    setAnalysisCur(p.cur, true);
    queueAnalysis();
  }
}
function initAnalysis(){
  renderScenarios();
  ['risk-days', 'risk-rf', 'risk-cur', 'bt-weights', 'bt-days', 'bt-cur', 'bt-th', 'bt-fee'].forEach(id=>$(id).addEventListener('change', queueAnalysis));
  ['goal-target', 'goal-start', 'goal-monthly', 'goal-ret', 'goal-vol', 'goal-years'].forEach(id=>$(id).addEventListener('change', ()=>{
    goalManual[id] = $(id).value !== ''; // 清空就回到自動帶入
    fillGoalDefaults();
    runGoal();
  }));
  ['goal-box', 'bt-box'].forEach(id=>$(id).addEventListener('click', onScenClick));
}
