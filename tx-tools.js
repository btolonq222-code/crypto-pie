// 交易工具：標籤損益、台灣報稅輔助、定期定額排程、推播（Telegram／Discord）。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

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
  const {rows, sum, rewards} = taxYearReport(taxItems(), year);
  const money = v => M(fmtMoney(v, 0));
  const box = (r, label) => {
    const a = sum[r];
    if(!a.count && !a.rewards) return '';
    return `<div class="sub-title">${label}</div><div class="kv-grid">
      <div>處分筆數<b>${a.count}</b></div><div>成交收入<b>${money(a.proceeds)}</b></div>
      <div>成本<b>${money(a.cost)}</b></div><div>交易費用<b>${money(a.fee)}</b></div>
      <div>獲利合計<b class="up">${money(a.gain)}</b></div><div>損失合計<b class="down">${money(a.loss)}</b></div>
      <div>所得淨額<b class="${signCls(a.net)}">${M(fmtSigned(a.net, 0))}</b></div>
      ${a.rewards ? `<div>收益所得（${a.rewards} 筆）<b class="up">${money(a.income)}</b></div>` : ''}</div>
      ${a.noValue ? `<div class="muted" style="font-size:13px;">有 ${a.noValue} 筆收益沒有取得時市價，未計入收益所得；可在交易紀錄按「替收益記錄市價」補上。</div>` : ''}`;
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
      <li>質押、理財利息、空投等收益以<b>取得當天市價</b>列為收益所得（屬哪一類所得依來源而定，請自行判斷）；收益的成本目前為<b>${REWARD_BASES[rewardBasis]}</b>（交易紀錄的「收益成本」可切換），選零成本時日後賣出的所得會包含這部分。以幣付的手續費（扣幣手續費）列為損失。</li>
      <li>幣換幣請用交易類型「兌換」記錄（自動拆成賣出與買入），才會出現在明細裡。</li>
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
    const rep = taxYearReport(items, y);
    for(const x of rep.rows){
      rows.push([y, x.date, x.pf, x.region === 'domestic' ? '境內' : '境外', coinName(x.coin), coinSymbol(x.coin), x.coin, x.type === 'fee' ? '扣幣手續費' : '賣出',
        r8(x.qty), r2(x.proceeds), r2(x.cost), r2(x.fee), r2(x.realized), x.tag || '', COST_METHODS[costMethod]]);
    }
    // 收益：成交收入欄填取得時市價（沒有市價則空白），所得欄同值
    for(const x of rep.rewards){
      rows.push([y, x.date, x.pf, x.region === 'domestic' ? '境內' : '境外', coinName(x.coin), coinSymbol(x.coin), x.coin, '收益',
        r8(x.qty), x.value ? r2(x.value) : null, 0, 0, x.value ? r2(x.value) : null, x.tag || '', COST_METHODS[costMethod]]);
    }
  }
  if(rows.length === 1) return false;
  downloadCSV(`crypto_tax_${year || 'all'}_${localDateStr()}.csv`, rows);
  return true;
}

/* ================= 定期定額排程 ================= */
let dcaPlans = (loadJSON('dca_plans', []) || []).map(normalizeDcaPlan).filter(Boolean);
let dcaNotified = loadJSON('dca_notified', {}) || {}; // 計畫 id → 已提醒過的月份（或扣款日）
function saveDca(){ saveJSON('dca_plans', dcaPlans); markLocalChange(); }
function dcaDesc(x, mask = privacyOn){
  return `${dcaWhen(x)}買 ${coinSymbol(x.coin)} NT$ ${mask ? MASK : fmtMoney(x.amount, 0)}${x.feePct ? `（手續費 ${x.feePct}%）` : ''}`;
}
function renderDca(){
  const p = curPf();
  $('dca-form').hidden = !p;
  const sel = $('dca-coin'), prev = sel.value;
  sel.innerHTML = p && p.cryptos.length ? p.cryptos.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}</option>`).join('')
                                        : '<option value="">（請先新增幣種）</option>';
  if([...sel.options].some(o=>o.value === prev)) sel.value = prev;
  if(!$('dca-start').value) $('dca-start').value = localDateStr();
  const today = localDateStr();
  const el = $('dca-list');
  if(!dcaPlans.length){ el.innerHTML = `<div class="muted" style="font-size:13px;margin-top:6px;">${p ? '還沒有排程。' : '合併檢視只能查看，新增排程請切換到個別投資組合。'}</div>`; return; }
  el.innerHTML = dcaPlans.map(x=>{
    const pf = portfolios.find(q=>q.id === x.pfId);
    const due = pf && dcaDue(x, today), next = pf && x.active ? dcaNext(x, today) : null;
    const missed = pf ? dcaMissed(x, today) : [];
    const missTxt = missed.length ? `<b class="warn">漏掉 ${missed.length} 期（${missed[0]}${missed.length > 1 ? ' ～ ' + missed[missed.length - 1] : ''}）</b>｜` : '';
    const days = next ? Math.round(dayNum(next) - dayNum(today)) : 0, after = pf && x.active ? dcaUpcoming(x, today, 4).filter(d=>d !== next && d !== due).slice(0, 2) : [];
    const status = !pf ? '<span class="warn">投資組合已刪除</span>' : !x.active ? '<span class="muted">已暫停</span>'
      : missTxt + (due ? `<b class="warn">${due} 到期，還沒記錄</b>` : '')
      + `<span class="muted">${due ? '｜' : next ? `下次扣款 <b>${next}</b>（週${DCA_WD[new Date(next + 'T00:00:00').getDay()]}，${days === 0 ? '今天' : days === 1 ? '明天' : `還有 ${days} 天`}）${after.length ? '，' : ''}` : ''}${after.length ? `之後 ${after.join('、')}` : ''}${x.lastDone ? `｜已處理到 ${x.lastDone}` : ''}</span>`;
    return `<div class="alert-item${due || missed.length ? ' dca-due' : ''}" data-id="${esc(x.id)}">
      <div>${portfolios.length > 1 && pf ? `「${esc(pf.name)}」` : ''}${esc(dcaDesc(x))}${x.tag ? `<span class="tag-chip">${esc(x.tag)}</span>` : ''}<br><span style="font-size:13px;">${status}</span></div>
      <div class="actions">
        ${missed.length ? `<button class="btn" data-dca-act="catchup">補記 ${missed.length} 期</button><button class="btn soft" data-dca-act="skipmissed">略過漏掉的</button>` : ''}
        ${due ? '<button class="btn" data-dca-act="record">記錄</button><button class="btn soft" data-dca-act="skip">略過這期</button>' : ''}
        ${pf ? `<button class="btn soft" data-dca-act="toggle">${x.active ? '暫停' : '啟用'}</button>` : ''}
        <button class="btn danger" data-dca-act="del">刪除</button>
      </div></div>`;
  }).join('');
}
// 表單的週期設定 → 排程欄位；填錯時回傳 {err}
function readDcaFreq(){
  const f = $('dca-freq').value, every = parseInt($('dca-every').value, 10);
  if(f === 'week' || f === 'week2') return {freq: 'week', every: f === 'week2' ? 2 : 1, wd: Number($('dca-wd').value)};
  if(f === 'day') return {freq: 'day', every: 1};
  if(f === 'dayn') return every >= 2 && every <= 365 ? {freq: 'day', every} : {err: '間隔天數請填 2 到 365。'};
  const days = $('dca-day').value.split(/[^0-9]+/).filter(Boolean).map(Number);
  if(!days.length || days.some(d=>!(d >= 1 && d <= 31))) return {err: '扣款日請填 1 到 31 號，多個日期用逗號分開（例如 6,16,26）。'};
  return {freq: 'month', days};
}
function updateDcaForm(){
  const f = $('dca-freq').value;
  $('dca-day-wrap').hidden = f !== 'month';
  $('dca-wd').hidden = f !== 'week' && f !== 'week2';
  $('dca-every-wrap').hidden = f !== 'dayn';
  const q = readDcaFreq(), el = $('dca-preview');
  if(q.err){ el.textContent = '⚠ ' + q.err; return; }
  const today = localDateStr(), amount = parseFloat($('dca-amt').value);
  const plan = normalizeDcaPlan(Object.assign({pfId: 'x', coin: 'x', amount: amount > 0 ? amount : 1, start: $('dca-start').value || today, active: true}, q));
  const next = dcaUpcoming(plan, today, 3);
  el.textContent = `${dcaWhen(plan)}：接下來的扣款日 ${next.join('、')}` + (amount > 0 && !dcaSimple(plan) ? `；平均每月約 NT$ ${M(fmtMoney(dcaPerMonth(plan), 0))}` : '') + (plan.freq === 'month' && plan.days.some(d=>d > 28) ? '（當月沒有這一天時用月底）' : '');
}
function addDcaPlan(){
  const p = curPf();
  if(!p) return;
  const coin = $('dca-coin').value, amount = parseFloat($('dca-amt').value), q = readDcaFreq();
  if(!coin){ alert('請先選擇幣種。'); return; }
  if(!(amount > 0)){ alert('請輸入每期金額。'); return; }
  if(q.err){ alert(q.err); return; }
  const start = $('dca-start').value || localDateStr();
  const plan = normalizeDcaPlan(Object.assign({pfId: p.id, coin, amount, feePct: parseFloat($('dca-fee').value) || 0, tag: $('dca-tag').value, start, active: true}, q));
  if(!plan) return;
  // 開始日期之前的月份不算到期
  if(dcaSimple(plan) && start > dcaDayOf(plan, start.slice(0, 7))) plan.lastDone = start.slice(0, 7);
  dcaPlans.push(plan);
  saveDca();
  $('dca-amt').value = '';
  renderDca();
  checkDcaDue();
}
async function recordDca(id){
  const plan = dcaPlans.find(x=>x.id === id), p = plan && portfolios.find(x=>x.id === plan.pfId);
  if(!plan || !p) return;
  // 先處理漏掉的扣款日，否則記錄最近一期後就不會再提醒
  const missed = dcaMissed(plan, localDateStr());
  if(missed.length){
    if(confirm(`這個排程之前還有 ${missed.length} 期沒有記錄（${missed[0]} 起），要先用各扣款日的收盤價補記嗎？\n\n按「取消」：略過那幾期，只記錄最近一期。`)){
      if(!(await recordDcaMissed(id, true))) return;
    }
  }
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
  plan.lastDone = dcaMark(plan, due);
  saveDca();
  removeDcaBanner(id);
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}
// 補記漏掉的月份：每個扣款日用當天收盤價各記一筆買入
async function recordDcaMissed(id, quiet = false){
  const plan = dcaPlans.find(x=>x.id === id), p = plan && portfolios.find(x=>x.id === plan.pfId);
  if(!plan || !p) return false;
  const dates = dcaMissed(plan, localDateStr());
  if(!dates.length) return true;
  let px;
  try{ px = await histTwdPrices(dates.map(date=>({coin: plan.coin, date}))); }
  catch(e){ alert('查詢歷史價格失敗，請稍後再試。'); return false; }
  const txs = dates.map(d=>px[plan.coin + '|' + d] ? normalizeTx(dcaTx(plan, px[plan.coin + '|' + d], d)) : null);
  const ok = txs.filter(Boolean), miss = dates.filter((d, i)=>!txs[i]);
  if(!ok.length){ alert(`這些扣款日（${dates[0]} 起）都找不到 ${coinSymbol(plan.coin)} 的歷史價格，請手動記錄或略過。`); return false; }
  const lines = ok.slice(0, 12).map(t=>`${t.date} 買入 ${fmtQty(t.qty)} ${coinSymbol(plan.coin)} @ ${fmtPrice(t.price, 'zh-TW')} TWD`);
  if(!confirm(`補記到「${p.name}」${ok.length} 筆定期定額（每筆 NT$ ${fmtMoney(plan.amount, 0)}）：\n\n${lines.join('\n')}${ok.length > 12 ? `\n…還有 ${ok.length - 12} 筆` : ''}` +
              `${miss.length ? `\n\n${miss.join('、')} 找不到價格，會被略過。` : ''}\n\n價格為各扣款日的收盤價；實際成交不同時可以之後再編輯。`)) return false;
  if(!p.cryptos.includes(plan.coin)) p.cryptos.push(plan.coin);
  const opening = askOpeningTx(p, plan.coin, ok[0].date);
  p.txs.push(...(opening ? [opening] : []), ...ok);
  applyTxs(p);
  savePortfolios();
  plan.lastDone = dcaMark(plan, dates[dates.length - 1]);
  saveDca();
  if(!quiet){ removeDcaBanner(id); renderAll(lastPrices); renderTxSection(); renderAlertForm(); scheduleFetch(); }
  return true;
}
function skipDcaMissed(id){
  const plan = dcaPlans.find(x=>x.id === id);
  const dates = plan ? dcaMissed(plan, localDateStr()) : [];
  if(!dates.length || !confirm(`略過 ${dates.length} 期沒記錄的定期定額（${dates[0]} 起）？之後不會再提醒這幾期。`)) return;
  plan.lastDone = dcaMark(plan, dates[dates.length - 1]);
  saveDca();
  if(!dcaDue(plan, localDateStr())) removeDcaBanner(id);
  renderDca();
}
function skipDca(id){
  const plan = dcaPlans.find(x=>x.id === id);
  if(!plan) return;
  const missed = dcaMissed(plan, localDateStr());
  if(missed.length && !confirm(`略過這期也會一起略過之前沒記錄的 ${missed.length} 期（${missed[0]} 起）。確定嗎？\n\n要補記請按「取消」，再按「補記」。`)) return;
  plan.lastDone = dcaMark(plan, dcaDue(plan, localDateStr()) || localDateStr());
  saveDca();
  removeDcaBanner(id);
  renderDca();
}
function removeDcaBanner(id){ document.querySelectorAll('#alert-banner [data-dca]').forEach(el=>{ if(el.dataset.dca === id) el.remove(); }); }
// 到期的排程：每一期只跳一次通知（之後在「定期定額排程」裡仍看得到）
function checkDcaDue(){
  const today = localDateStr();
  let changed = false;
  for(const x of dcaPlans){
    const p = portfolios.find(q=>q.id === x.pfId);
    const due = p && dcaDue(x, today), missed = p ? dcaMissed(x, today) : [];
    const key = dcaSimple(x) ? today.slice(0, 7) : due;
    if((!due && !missed.length) || dcaNotified[x.id] === key) continue;
    dcaNotified[x.id] = key; changed = true;
    const text = mask => { const name = `${portfolios.length > 1 ? `「${p.name}」` : ''}${dcaDesc(x, mask)}`;
      return due ? `定期定額到期：${name}（${due}）${missed.length ? `，另有 ${missed.length} 期沒記錄` : ''}` : `定期定額有 ${missed.length} 期沒記錄：${name}（${missed[0]} 起）`; };
    const msg = text(privacyOn);
    removeDcaBanner(x.id); // 上一期的通知還沒關掉時換成新的
    const item = document.createElement('div');
    item.className = 'banner-item';
    item.dataset.dca = x.id;
    item.innerHTML = `<span style="flex:1;"></span>${due ? '<button class="btn" data-a="record">記錄</button><button class="btn soft" data-a="skip">略過這期</button>'
      : '<button class="btn" data-a="catchup">補記</button><button class="btn soft" data-a="skipmissed">略過</button>'}<button class="btn soft" data-a="close">稍後</button>`;
    item.querySelector('span').textContent = '📅 ' + msg;
    item.addEventListener('click', e=>{
      const a = e.target.dataset && e.target.dataset.a;
      if(a === 'record') recordDca(x.id); else if(a === 'skip') skipDca(x.id);
      else if(a === 'catchup') recordDcaMissed(x.id); else if(a === 'skipmissed') skipDcaMissed(x.id);
      else if(a === 'close') item.remove();
    });
    $('alert-banner').appendChild(item);
    if('Notification' in window && Notification.permission === 'granted'){ try{ new Notification('定期定額提醒', {body: msg}); }catch(e){} }
    logEvent('dca', text(false), {mask: text(true)});
    pushRemote(text(pushMasked()), !dcaSimple(x) && !(workerCfg.v >= 3)); // 舊版 Worker 只認得每月一次的排程
  }
  if(changed) saveJSON('dca_notified', dcaNotified);
  if(changed) renderDca();
}

/* ================= 推播（Telegram／Discord） ================= */
let pushCfg = Object.assign({tgToken: '', tgChat: '', dcHook: '', alerts: true, daily: false, hour: 21, mask: 'auto'}, loadJSON('push_cfg', {}) || {});
// 推播要不要把總資產、成本、投入金額換成 ****：auto = 跟著「隱藏金額」
const pushMasked = (c = pushCfg) => c.mask === 'on' || (c.mask !== 'off' && privacyOn);
const pushReady = (c = pushCfg) => !!((c.tgToken && c.tgChat) || c.dcHook);
function renderPushForm(){
  $('push-tg-token').value = pushCfg.tgToken || '';
  $('push-tg-chat').value = pushCfg.tgChat || '';
  $('push-dc-hook').value = pushCfg.dcHook || '';
  $('push-alerts').checked = pushCfg.alerts !== false;
  $('push-daily').checked = !!pushCfg.daily;
  $('push-mask').value = ['on', 'off'].includes(pushCfg.mask) ? pushCfg.mask : 'auto';
  renderPushMaskNote();
  $('push-hour').innerHTML = Array.from({length: 24}, (_, h)=>`<option value="${h}"${h === Number(pushCfg.hour) ? ' selected' : ''}>${String(h).padStart(2, '0')}:00 後</option>`).join('');
}
function renderPushMaskNote(){
  const c = readPushForm(), hide = pushMasked(c);
  $('push-mask-note').textContent = hide ? '目前推播會把總資產、損益、均價和定期定額的金額換成 ****，只留百分比。' : `目前推播會包含金額${privacyOn ? '（網頁雖然隱藏了金額，手機通知仍看得到）' : ''}。`;
  $('push-mask-note').classList.toggle('warn', !hide && privacyOn);
}
function readPushForm(){
  return {tgToken: $('push-tg-token').value.trim(), tgChat: $('push-tg-chat').value.trim(), dcHook: $('push-dc-hook').value.trim(),
          alerts: $('push-alerts').checked, daily: $('push-daily').checked, hour: Number($('push-hour').value) || 0, mask: $('push-mask').value || 'auto'};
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
  scheduleWorkerSync();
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
    }else fetch(url, {method: 'POST', mode: 'no-cors', body: body()}).then(()=>notePush('Telegram', null), e=>notePush('Telegram', false, e.message));
  }
  if(c.dcHook){
    const body = () => { const fd = new FormData(); fd.append('content', text.slice(0, 1900)); return fd; };
    if(verify){
      try{ const r = await fetch(c.dcHook, {method: 'POST', body: body()}); res.push(['Discord', r.ok, r.ok ? '已送出' : `HTTP ${r.status}`]); }
      catch(e){ await fetch(c.dcHook, {method: 'POST', mode: 'no-cors', body: body()}).catch(()=>{}); res.push(['Discord', null, '已送出，但瀏覽器無法確認結果，請看看有沒有收到']); }
    }else fetch(c.dcHook, {method: 'POST', mode: 'no-cors', body: body()}).then(()=>notePush('Discord', null), e=>notePush('Discord', false, e.message));
  }
  for(const [ch, ok, msg] of res) notePush(ch, ok, ok === false ? msg : '');
  return res;
}
// Worker 啟用時由它推播；force：Worker 不支援的提醒（舊版 Worker）仍由網頁推播
function pushRemote(text, force = false){ if(pushCfg.alerts !== false && pushReady() && (force || !workerPushing())) sendPush('🔔 ' + pushText(text)); }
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
  if(!pushCfg.daily || !pushReady() || (workerPushing() && !workerOldMask())) return;
  const today = localDateStr();
  if(localStorage.getItem('push_daily_last') === today || new Date().getHours() < Number(pushCfg.hour)) return;
  const held = allCoinIds().filter(id=>totalQty(id) > 0);
  if(!held.length || held.some(id=>!lastPrices[id] || Date.now() - (lastPrices[id].ts || 0) > 30*60*1000)) return; // 等價格齊全
  const t = computeTotalsAll(lastPrices), chg = totalChg24(lastPrices);
  const top = held.map(id=>({id, v: totalQty(id) * priceOf(lastPrices, id).twd})).sort((a, b)=>b.v - a.v).slice(0, 5);
  const hide = pushMasked();
  const lines = [`📊 ${today} 資產摘要`, hide ? `總資產：${MASK}（已隱藏金額）` : `總資產：NT$ ${fmtMoney(t.twd, 0)}（US$ ${fmtMoney(t.usd, 0)}）`];
  if(chg !== null) lines.push(`24 小時：${fmtPct(chg)}`);
  if(t.costComplete && t.cost > 0) lines.push(`未實現損益：${hide ? '' : fmtSigned(t.twd - t.cost, 0) + ' TWD（'}${fmtPct((t.twd - t.cost) / t.cost * 100)}${hide ? '' : '）'}`);
  lines.push('前幾大：' + top.map(x=>`${coinSymbol(x.id)} ${(t.twd > 0 ? x.v / t.twd * 100 : 0).toFixed(1)}%`).join('、'));
  localStorage.setItem('push_daily_last', today);
  logEvent('push', '已送出每日資產摘要');
  sendPush(pushText(lines.join('\n')));
}

/* ================= 背景提醒（Cloudflare Worker） ================= */
// 網頁把提醒、持有數量、定期定額與推播設定送到使用者自己的 Worker（POST /config），
// Worker 每 5 分鐘檢查並推播；網頁讀回 /state 把 Worker 觸發的提醒標成已觸發。
// Worker 設定好且同步成功時，網頁不再自己推播提醒、定期定額和每日摘要（避免重複），網頁內的通知照常。
let workerCfg = Object.assign({url: '', secret: '', ok: false, lastPush: 0, lastPull: 0}, loadJSON('worker_cfg', {}) || {});
let workerTimer = null, workerBusy = false;
const workerOn = () => !!(workerCfg.url && workerCfg.secret);
const workerPushing = () => workerOn() && workerCfg.ok; // Worker 負責推播
// 舊版 Worker 不會隱藏金額：要隱藏時，會帶出金額的部分（總資產、均價提醒與每日摘要）改由網頁推播
const workerOldMask = () => pushMasked() && !(workerCfg.v >= 3);
const alertSecret = a => a.kind === 'total' || a.tpl === 'cost';
function saveWorkerState(){ saveJSON('worker_cfg', workerCfg); if(initialized && lockReady()) renderLockPanel(); }
async function workerCall(path, body){
  const r = await fetch(workerCfg.url.replace(/\/+$/, '') + path, {method: body === undefined ? 'GET' : 'POST',
    headers: Object.assign({Authorization: 'Bearer ' + workerCfg.secret}, body === undefined ? {} : {'Content-Type': 'application/json'}),
    body: body === undefined ? undefined : JSON.stringify(body)});
  const j = await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
// 舊版 Worker（v3 以前）不認得備註與動作：先接在條件說明後面，推播照樣看得到（換算數量要更新 Worker 才有）
// v4 會把買回金額當成台幣：USDT／USDC 金額與可用穩定幣 % 也接在說明後面，不送動作欄位
const isCashBuy = a => a.act === 'buy' && !!(a.cpct || (a.amt && a.unit));
function workerDesc(a, hide, v4, v5){
  const act = a.act === 'sell' ? '賣出' + (a.pct ? `可賣部位的 ${a.pct}%` : '') : a.act === 'buy' ? '買回' + (a.pct ? `已賣出部位的 ${a.pct}%` : a.cpct ? `，用可用穩定幣的 ${a.cpct}%` : a.amt && !hide ? (a.unit ? ` ${fmtMoney(a.amt)} ${a.unit}` : ` NT$ ${fmtMoney(a.amt)}`) : '') : '';
  return alertDesc(a, hide) + (v4 ? (isCashBuy(a) && !v5 ? '｜' + act : '') : (act ? '｜' + act : '') + (a.note ? '｜備註：' + a.note : ''));
}
function buildWorkerConfig(){
  const holdings = {}, hide = pushMasked(), v3 = workerCfg.v >= 3, v4 = workerCfg.v >= 4, v5 = workerCfg.v >= 5;
  const planCoins = [...new Set(priceAlerts.filter(a=>a.act && a.coin && !a.done).map(a=>a.coin))], pick = f => Object.fromEntries(planCoins.map(id=>[id, f(planCtx(id))])), tax = execTax();
  for(const id of allCoinIds()){ const q = totalQty(id); if(q > 0) holdings[id] = q; }
  const driftPfs = new Set(priceAlerts.filter(a=>a.kind === 'drift').map(a=>a.pf));
  const pfs = portfolios.filter(p=>driftPfs.has(p.id)).map(p=>({id: p.id, name: p.name, hold: cleanNumMap(p.holding), target: cleanNumMap(p.target)}));
  const t = computeTotalsAll(lastPrices);
  const ids = new Set([...Object.keys(holdings), ...priceAlerts.map(a=>a.coin).filter(Boolean), ...pfs.flatMap(p=>Object.keys(p.hold)), ...dcaPlans.map(x=>x.coin)]);
  return {
    mask: hide,
    alerts: priceAlerts.filter(a=>!a.done && !a.off && (v4 || !isPlanKind(a.kind)) && !(workerOldMask() && alertSecret(a))).map(a=>({id: a.id, kind: a.kind, coin: a.coin || null, pf: a.pf || null, op: a.op, cur: a.cur, value: a.value, armedAt: a.armedAt || 0, desc: pushText(workerDesc(a, hide, v4, v5)), hide: hide && alertSecret(a),
      ...(v4 ? {note: a.note || '', act: isCashBuy(a) && !v5 ? '' : a.act || '', pct: a.pct || 0, amt: a.amt || 0, ...(v5 && isCashBuy(a) ? {unit: a.unit || '', cpct: a.cpct || 0} : {}), days: a.days || 0, cm: isInd(a.kind) ? CM_ASSETS[a.coin] || '' : ''} : {})})),
    ...(v4 ? {eff: pick(c=>c.hold), floors: pick(c=>c.floor), sold: pick(c=>c.sold), tax: tax.level ? {year: tax.year, text: pushText(execTaxText(tax, hide))} : null} : {}),
    ...(v5 && planCoins.length ? {cash: stableCash()} : {}),
    pfs, holdings, symbols: Object.fromEntries([...ids].map(id=>[id, coinSymbol(id)])),
    cost: {total: Math.round(t.cost), complete: t.costComplete}, stables: Object.keys(holdings).filter(id=>catOf(id) === 'stable'),
    dca: dcaPlans.filter(x=>portfolios.some(p=>p.id === x.pfId)).map(x=>{
      const pf = portfolios.find(p=>p.id === x.pfId);
      return {id: x.id, coin: x.coin, amount: x.amount, day: x.day, start: x.start, lastDone: x.lastDone, active: x.active && (dcaSimple(x) || v3),
              ...(dcaSimple(x) ? {} : {freq: x.freq, days: x.days, wd: x.wd, every: x.every}),
              desc: `${portfolios.length > 1 ? `「${pf.name}」` : ''}${pushText(dcaDesc(x, hide))}`};
    }),
    push: {tgToken: pushCfg.tgToken, tgChat: pushCfg.tgChat, dcHook: pushCfg.dcHook},
    alertsPush: pushCfg.alerts !== false, daily: {on: !!pushCfg.daily && !workerOldMask(), hour: Number(pushCfg.hour) || 0},
    tz: -new Date().getTimezoneOffset()
  };
}
function strHash(s){ let h = 5381; for(let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) | 0; return String(h >>> 0); }
// 設定有變才上傳（KV 寫入次數有限）
async function workerPush(force = false){
  if(!workerOn() || workerBusy) return;
  const cfg = buildWorkerConfig(), hash = strHash(workerCfg.url + JSON.stringify(cfg));
  if(!force && workerCfg.ok && hash === localStorage.getItem('worker_cfg_hash')) return;
  workerBusy = true;
  try{
    cfg.updatedAt = Date.now();
    const r = await workerCall('/config', cfg);
    localStorage.setItem('worker_cfg_hash', hash);
    if([4, 5].some(v=>!(workerCfg.v >= v) && Number(r.v) >= v)) scheduleWorkerSync(); // 剛更新成新版：用新格式再送一次
    workerCfg.ok = true; workerCfg.lastPush = Date.now(); workerCfg.err = ''; workerCfg.v = Number(r.v) || 1; // v2 起支援穩定幣占比提醒
    renderWorkerStatus(`已同步：${r.alerts} 個提醒、${r.coins} 個幣種（${fmtTime(Date.now())}）`);
  }catch(e){
    workerCfg.ok = false; workerCfg.err = e.message;
    renderWorkerStatus('⚠ 同步到 Worker 失敗：' + e.message + '（網頁會改回自己推播）');
  }finally{ workerBusy = false; saveWorkerState(); renderSyncOverview(); }
}
function scheduleWorkerSync(){
  if(!workerOn()) return;
  clearTimeout(workerTimer);
  workerTimer = setTimeout(()=>{ workerTimer = null; workerPush(); }, 5000);
}
// 讀回 Worker 觸發的提醒
async function workerPull(){
  if(!workerOn()) return;
  let st;
  try{ st = await workerCall('/state'); }catch(e){ renderWorkerStatus('⚠ 讀取 Worker 狀態失敗：' + e.message); workerCfg.pullErr = e.message; saveWorkerState(); renderSyncOverview(); return; }
  workerCfg.lastPull = Date.now(); workerCfg.pullErr = ''; workerCfg.lastRun = st.lastRun || 0; workerCfg.lastError = st.lastError || '';
  saveWorkerState();
  let changed = false;
  for(const [id, f] of Object.entries(st.fired || {})){
    const a = priceAlerts.find(x=>x.id === id);
    if(!a || a.done || a.off || !(f.at >= (a.armedAt || 0))) continue;
    if(a.triggeredAt && a.triggeredAt >= f.at - 10*60*1000) continue; // 網頁自己已經觸發過
    if(a.kind === 'chg' && Date.now() - f.at >= CHG_REARM) continue;
    a.active = false; a.triggeredAt = f.at; a.hitValue = f.value;
    if(f.hitCoin) a.hitCoin = f.hitCoin;
    for(const [k, v] of [['hitPx', f.px], ['high', f.high], ['highAt', f.highAt], ['time', f.time]]) if(v) a[k] = v;
    changed = true;
    notifyAlert(a, f.value, 'Worker', f.at);
  }
  if(changed){ savePriceAlerts(); renderAlerts(); }
  renderWorkerStatus();
  renderSyncOverview();
}
function workerTick(){
  if(!workerOn()) return;
  if(Date.now() - (workerCfg.lastPull || 0) >= 10*60*1000) workerPull();
  workerPush(); // 只有設定變了才會真的上傳
}
function renderWorkerForm(){
  $('worker-url').value = workerCfg.url || '';
  $('worker-secret').value = workerCfg.secret || '';
  renderWorkerStatus();
}
function renderWorkerStatus(msg){
  const el = $('worker-status');
  if(!el) return;
  if(msg){ el.textContent = msg; return; }
  if(!workerOn()){ el.textContent = '未設定：提醒只在網頁開著時檢查。'; return; }
  const parts = [workerCfg.ok ? '✅ 已啟用：由 Worker 負責推播提醒、定期定額與每日摘要。' : `⚠ 還沒同步成功${workerCfg.err ? '（' + workerCfg.err + '）' : ''}，網頁會自己推播。`];
  if(workerCfg.lastRun) parts.push(`Worker 上次檢查：${fmtTime(workerCfg.lastRun)}`);
  if(workerCfg.ok && !(workerCfg.v >= 3) && (pushMasked() || dcaPlans.some(x=>x.active && !dcaSimple(x)))) parts.push('⚠ Worker 是舊版，不支援「推播隱藏金額」和每月一次以外的定期定額；相關通知先由網頁推播（網頁要開著）。更新步驟見 README');
  if(workerCfg.ok && !(workerCfg.v >= 4)) parts.push('⚠ Worker 是舊版：備註照常推播，但不會換算賣出數量，也不檢查回落、MVRV／NUPL 提醒（網頁開著時由網頁檢查）。更新步驟見 README');
  else if(workerCfg.ok && !(workerCfg.v >= 5) && priceAlerts.some(a=>a.act === 'buy' && !a.done)) parts.push('⚠ Worker 是舊版：以 USDT／USDC 金額買回的提醒照常推播，但不會換算數量，也不會檢查可用穩定幣夠不夠。更新步驟見 README');
  if(workerCfg.lastError) parts.push(`⚠ Worker 錯誤：${workerCfg.lastError}`);
  el.textContent = parts.join('｜');
}
async function saveWorkerCfg(){
  const url = $('worker-url').value.trim(), secret = $('worker-secret').value.trim();
  if(url && !/^https:\/\/[^\s/]+/.test(url)){ renderWorkerStatus('⚠ Worker 網址要用 https:// 開頭。'); return; }
  if(url && secret.length < 16){ renderWorkerStatus('⚠ 密鑰太短，請用至少 16 個字元的隨機字串（和 CP_SECRET 相同）。'); return; }
  workerCfg = Object.assign(workerCfg, {url, secret, ok: false, err: ''});
  saveWorkerState();
  localStorage.removeItem('worker_cfg_hash');
  if(!workerOn()){ renderWorkerStatus(); return; }
  renderWorkerStatus('同步中…');
  await workerPush(true);
  if(workerCfg.ok) await workerPull();
  if(workerCfg.ok && !pushReady()) renderWorkerStatus('⚠ 已同步，但還沒設定 Telegram 或 Discord，Worker 檢查到也無法通知。請在上方填好推播設定並儲存。');
}
async function testWorker(){
  if(!workerOn()){ renderWorkerStatus('請先填寫並儲存 Worker 網址與密鑰。'); return; }
  renderWorkerStatus('測試中…');
  try{
    await workerPush(true);
    if(!workerCfg.ok) return;
    const t = await workerCall('/test', {});
    const run = await workerCall('/run', {});
    renderWorkerStatus(`推播：${(t.res || []).map(([ch, ok, m])=>`${ch} ${ok ? '' : '⚠ '}${m}`).join('、') || '沒有設定推播'}｜檢查：查到 ${run.priced || 0} 個幣的價格${run.error ? '，⚠ ' + run.error : ''}${run.sent ? `，送出 ${run.sent} 則提醒` : ''}`);
    workerPull();
  }catch(e){ renderWorkerStatus('⚠ 測試失敗：' + e.message); }
}
// Worker 同時可以當 Binance 的代理伺服器
function useWorkerAsProxy(){
  if(!workerCfg.url){ renderWorkerStatus('請先填寫 Worker 網址。'); return; }
  const v = workerCfg.url.replace(/\/+$/, '') + '/?url={url}';
  saveRaw('exch_proxy', v);
  if(acctReady()){ exchProxy = v; renderAccounts(); }
  renderWorkerStatus('已把 Worker 設為交易所 API 的代理伺服器：' + v);
}

/* ================= 年度報表 ================= */
function reportYears(){
  const ys = new Set(taxYears(taxItems()));
  for(const p of portfolios) for(const t of p.txs) ys.add(t.date.slice(0, 4));
  for(const h of getHistory()) ys.add(h.date.slice(0, 4));
  return [...ys].sort().reverse();
}
function renderReportForm(){
  const ys = reportYears(), sel = $('report-year'), prev = sel.value;
  $('tx-report-wrap').hidden = !ys.length;
  sel.innerHTML = ys.map(y=>`<option value="${y}">${y}</option>`).join('');
  if(ys.includes(prev)) sel.value = prev;
}
// 報表 HTML（獨立頁面，含列印樣式）
function annualReportHtml(year, mask = false){
  const y = String(year), money = v => mask ? MASK : fmtMoney(v, 0), signed = v => mask ? MASK : fmtSigned(v, 0);
  const sum = annualSummary(portfolios.map(p=>({txs: p.txs})), y, costMethod, rewardBasis);
  const tax = taxYearReport(taxItems(), y);
  const hist = getHistory(), vp = yearValuePoints(hist, y), rate = fxState.rate || FX_DEFAULT;
  const twdOf = h => h.twd > 0 ? h.twd : h.value * rate;
  let perf = '<p class="muted">這一年沒有資產走勢紀錄。</p>';
  if(vp){
    const pts = vp.pts.map(h=>({date: h.date, v: twdOf(h)}));
    const tw = pts.length > 1 ? twrIndex(pts, dailyNetInflows(), true) : {idx: [1]};
    const twr = (tw.idx[tw.idx.length - 1] - 1) * 100, dd = maxDrawdown(pts.map(p=>p.v));
    const net = [...dailyNetInflows()].filter(([d])=>d > vp.start.date && d <= vp.end.date).reduce((t, [, v])=>t + v, 0);
    const v0 = twdOf(vp.start), v1 = twdOf(vp.end);
    perf = `<table><tr><th>期初資產（${vp.start.date}）</th><td>NT$ ${money(v0)}</td></tr><tr><th>期末資產（${vp.end.date}）</th><td>NT$ ${money(v1)}</td></tr>
      <tr><th>資產變化</th><td>${signed(v1 - v0)}（${fmtPct(v0 > 0 ? (v1 / v0 - 1) * 100 : 0)}）</td></tr>
      <tr><th>淨投入（交易紀錄的買入、轉入減賣出、轉出）</th><td>${signed(net)}</td></tr>
      <tr><th>扣除資金進出的報酬（時間加權）</th><td>${fmtPct(twr)}</td></tr>
      <tr><th>期間最大回撤</th><td>${fmtPct(dd.dd * 100)}</td></tr></table>
      ${hist.some(h=>h.date.slice(0, 4) === y && h.est) ? '<p class="muted">部分日子是從交易紀錄回推的估計值。</p>' : ''}`;
  }
  const T = sum.total;
  const coinRows = sum.coins.map(c=>`<tr><td>${esc(coinSymbol(c.coin))}</td><td>${c.txCount}</td><td>${money(c.invested)}</td><td>${money(c.proceeds)}</td>
    <td class="${c.realized > 0 ? 'up' : c.realized < 0 ? 'down' : ''}">${signed(c.realized)}</td><td>${money(c.income)}</td><td>${mask ? MASK : fmtQty(+c.endQty.toPrecision(10))}</td><td>${money(c.endCost)}</td></tr>`).join('');
  const reg = r => tax.sum[r];
  const taxRow = (r, label) => reg(r).count || reg(r).rewards ? `<tr><th>${label}</th><td>${reg(r).count} 筆</td><td>${money(reg(r).proceeds)}</td><td>${money(reg(r).cost)}</td><td>${signed(reg(r).net)}</td><td>${money(reg(r).income)}${reg(r).noValue ? `（${reg(r).noValue} 筆無市價）` : ''}</td></tr>` : '';
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${y} 年度加密資產報表</title>
<style>body{font-family:system-ui,"Microsoft JhengHei",sans-serif;margin:24px;color:#222;font-size:14px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:22px 0 8px;border-bottom:1px solid #ccc;padding-bottom:4px}
table{border-collapse:collapse;width:100%;margin:6px 0}th,td{border:1px solid #ddd;padding:5px 8px;text-align:right}th:first-child,td:first-child{text-align:left}th{background:#f4f4f4}
.muted{color:#777;font-size:12px}.up{color:#0a7d32}.down{color:#c62828}.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px}.kv div{border:1px solid #ddd;padding:8px;border-radius:6px}.kv b{display:block;font-size:17px;margin-top:2px}
.noprint{margin-bottom:14px}@media print{.noprint{display:none}body{margin:0}h2{break-after:avoid}tr{break-inside:avoid}}</style></head><body>
<div class="noprint"><button onclick="print()">列印／另存為 PDF</button></div>
<h1>${y} 年度加密資產報表</h1><div class="muted">產生於 ${fmtTime(Date.now())}｜${portfolios.length} 個投資組合合計｜成本計算：${COST_METHODS[costMethod]}｜收益成本：${REWARD_BASES[rewardBasis]}｜金額單位：新台幣${mask ? '｜已隱藏金額與數量，只保留百分比' : ''}</div>
<h2>摘要</h2><div class="kv"><div>當年投入<b>NT$ ${money(T.invested)}</b></div><div>賣出收入<b>NT$ ${money(T.proceeds)}</b></div>
<div>已實現損益<b class="${T.realized >= 0 ? 'up' : 'down'}">${signed(T.realized)}</b></div><div>收益所得（有市價的）<b>NT$ ${money(T.income)}</b></div>
<div>交易手續費（賣出）<b>NT$ ${money(T.fee)}</b></div><div>年末持倉成本<b>NT$ ${money(T.endCost)}</b></div></div>
<h2>資產與績效</h2>${perf}
<h2>各幣種</h2><table><thead><tr><th>幣種</th><th>交易筆數</th><th>投入</th><th>賣出收入</th><th>已實現損益</th><th>收益所得</th><th>年末數量</th><th>年末成本</th></tr></thead><tbody>${coinRows || '<tr><td colspan="8">這一年沒有交易紀錄。</td></tr>'}</tbody></table>
<p class="muted">年末數量與成本依交易紀錄推算；沒有交易紀錄、只有手動輸入持倉的幣不在表內。</p>
<h2>報稅參考</h2><table><thead><tr><th>所在地</th><th>處分</th><th>成交收入</th><th>成本</th><th>所得淨額</th><th>收益所得</th></tr></thead><tbody>
${taxRow('overseas', '境外（海外所得）') + taxRow('domestic', '境內') || '<tr><td colspan="6">這一年沒有處分或收益紀錄。</td></tr>'}</tbody></table>
<p class="muted">只是整理數字，不是稅務建議；申報前請以財政部公告或會計師意見為準。明細可在「台灣報稅輔助」下載 CSV。</p>
</body></html>`;
}
function openAnnualReport(){
  const y = $('report-year').value, mask = $('report-mask').checked;
  if(!y) return;
  if(!mask && !okToReveal('報表')) return;
  const w = window.open('', '_blank');
  if(!w){ downloadBlob(`crypto_report_${y}.html`, new Blob([annualReportHtml(y, mask)], {type: 'text/html'})); return; } // 被擋彈出視窗時改成下載
  w.document.open(); w.document.write(annualReportHtml(y, mask)); w.document.close();
}
