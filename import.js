// 匯入交易所紀錄（OKX、MAX、Binance、通用 CSV）：讀檔、預覽、確認匯入、復原、歷史匯率。
// 和 calc.js、app.js 共用全域範圍（一般 <script>），由 index.html 依序載入；這裡的頂層程式只在載入時執行一次。

/* ================= 匯入 OKX 紀錄 ================= */
// 支援兩種 OKX 匯出檔：
//  - 委託紀錄 Order History（每列一筆訂單；成交數量只到小數 4 位）
//  - 交易帳單 Trading History（zip 內的 CSV；每筆成交拆成幣與計價幣兩列，精度完整，優先使用）
// 兩者的訂單編號相同，src 都記成 okx:訂單編號，用來去除重複。
let impState = null;

// 讀 zip 裡的 CSV（中央目錄 + 瀏覽器內建的 deflate-raw 解壓縮）
async function unzipCsvs(buf){
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for(let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--){
    if(dv.getUint32(i, true) === 0x06054b50){ eocd = i; break; }
  }
  if(eocd < 0) throw new Error('不是有效的 zip 檔');
  const n = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const out = [];
  for(let k = 0; k < n; k++){
    if(dv.getUint32(off, true) !== 0x02014b50) throw new Error('zip 檔損壞');
    const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nlen));
    off += 46 + nlen + elen + clen;
    if(!/\.csv$/i.test(name)) continue;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const data = u8.subarray(start, start + csize);
    let bytes;
    if(method === 0) bytes = data;
    else if(method === 8){
      if(typeof DecompressionStream === 'undefined') throw new Error('這個瀏覽器不支援解壓縮，請先把 zip 解壓縮後選 CSV 檔');
      bytes = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    }
    else throw new Error('不支援的 zip 壓縮方式');
    out.push({name: name.split('/').pop(), text: dec.decode(bytes)});
  }
  if(!out.length) throw new Error('zip 裡沒有 CSV 檔');
  return out;
}

// 歷史美元兌台幣匯率（fawazahmed0/currency-api，經 jsDelivr；只送出日期）
let fxHist = loadJSON('fx_hist', {});
async function fetchFxOn(date){
  const urls = [`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/usd.min.json`,
                `https://${date}.currency-api.pages.dev/v1/currencies/usd.min.json`];
  for(const u of urls){
    try{
      const r = await fetch(u);
      if(!r.ok) continue;
      const d = await r.json();
      const v = d && d.usd && Number(d.usd.twd);
      if(v > 20 && v < 50) return v;
    }catch(e){}
  }
  return null;
}
// 日期少時逐日抓；多時每月抓一次（15 日）以免請求太多。回傳 {rates:{date: rate}, missing}
async function getHistFxRates(dates, onProgress){
  const today = localDateStr();
  const uniq = [...new Set(dates)];
  const daily = uniq.length <= 90;
  const qOf = d => {
    let q = daily ? d : d.slice(0, 8) + '15';
    if(q < FX_HIST_MIN) q = FX_HIST_MIN;
    if(q >= today) q = 'latest';
    return q;
  };
  const need = [...new Set(uniq.map(qOf))].filter(q=>q === 'latest' || !fxHist[q]);
  const fresh = {};
  let i = 0, done = 0;
  async function worker(){
    while(i < need.length){
      const q = need[i++];
      const v = await fetchFxOn(q);
      if(v){ if(q === 'latest') fresh.latest = v; else fxHist[q] = v; }
      if(onProgress) onProgress(++done, need.length);
    }
  }
  await Promise.all(Array.from({length: Math.min(6, need.length)}, worker));
  try{ saveJSON('fx_hist', fxHist); }catch(e){}
  const rates = {};
  let missing = 0;
  for(const d of uniq){
    const q = qOf(d), v = q === 'latest' ? fresh.latest : fxHist[q];
    if(v) rates[d] = v; else missing++;
  }
  return {rates, missing};
}

// 把交易所代號對應到 CoinGecko ID：投資組合裡已有的 → 常見幣 → CoinGecko 搜尋（取市值排名最高）
async function resolveImportSymbols(syms, p, onProgress){
  const out = {};
  const known = [...new Set([...p.cryptos, ...allCoinIds()])];
  const revCommon = Object.fromEntries(Object.entries(COMMON_SYMBOLS).map(([id, s])=>[s, id]));
  const bySym = new Map();
  const want = new Set(syms);
  for(const c of coinById.values()){
    const s = c.symbol.toUpperCase();
    if(!want.has(s)) continue;
    if(!bySym.has(s)) bySym.set(s, []);
    if(bySym.get(s).length < 15) bySym.get(s).push(c.id);
  }
  const toSearch = [];
  for(const sym of syms){
    const id = known.find(x=>coinSymbol(x) === sym) || revCommon[sym] || '';
    out[sym] = {id, cands: (bySym.get(sym) || []).slice(), ranks: {}, auto: !!id, include: !STABLE_SYMS.has(sym)};
    if(id && !out[sym].cands.includes(id)) out[sym].cands.unshift(id);
    if(!id) toSearch.push(sym);
  }
  for(let k = 0; k < toSearch.length && k < 30; k++){
    const sym = toSearch[k], o = out[sym];
    if(onProgress) onProgress(k + 1, Math.min(toSearch.length, 30));
    try{
      const r = await apiFetch(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(sym)}`, {retries: 1});
      if(r.status === 429) break; // 被限流：剩下的讓使用者自己選
      if(!r.ok) continue;
      const d = await r.json();
      for(const c of (Array.isArray(d.coins) ? d.coins : [])){
        if(!c.id || !c.symbol || !c.name || c.symbol.toUpperCase() !== sym) continue;
        o.ranks[c.id] = c.market_cap_rank;
        if(!coinById.has(c.id)) coinById.set(c.id, {id: c.id, symbol: c.symbol, name: c.name});
        if(!o.cands.includes(c.id)) o.cands.push(c.id);
      }
      const rk = id => Number(o.ranks[id]) > 0 ? Number(o.ranks[id]) : Infinity;
      o.cands.sort((a, b)=>rk(a) - rk(b));
      if(o.cands.length && rk(o.cands[0]) < Infinity) o.id = o.cands[0];
    }catch(e){ break; }
  }
  for(const o of Object.values(out)){
    if(!o.id && o.cands.length === 1) o.id = o.cands[0];
    if(!o.id) o.include = false;
  }
  return out;
}

async function onImportFiles(files){
  const p = curPf();
  if(!p) return;
  impState = {pfId: p.id, busy: '讀取檔案中…'};
  renderImportPanel();
  try{
    const texts = [];
    for(const f of files){
      if(/\.zip$/i.test(f.name)) texts.push(...await unzipCsvs(await f.arrayBuffer()));
      else texts.push({name: f.name, text: await f.text()});
    }
    const parsed = [], errors = [], unknown = [];
    for(const t of texts){
      try{ parsed.push({name: t.name, ...parseOkxCsv(t.name, t.text)}); }
      catch(e){
        if(!e.unknown){ errors.push(`${t.name}：${e.message}`); continue; }
        // 看不出格式：用記住的欄位對應，沒有就請使用者指定
        const g = genericTable(t.text), saved = g && csvMaps()[g.sig];
        if(!g) errors.push(`${t.name}：${e.message}`);
        else if(saved){ try{ parsed.push({name: t.name, ...parseGenericCsv(g.header, g.rows, saved), format: 'generic', table: g}); }catch(err){ unknown.push({name: t.name, ...g}); } }
        else unknown.push({name: t.name, ...g});
      }
    }
    if(unknown.length && !parsed.length){
      const u = unknown[0];
      impState = {pfId: p.id, busy: null, mapping: {name: u.name, header: u.header, rows: u.rows, sig: u.sig, m: guessGenericMap(u.header, u.rows),
                  others: unknown.slice(1).filter(x=>x.sig === u.sig)}, errors: [...errors, ...unknown.slice(1).filter(x=>x.sig !== u.sig).map(x=>`${x.name}：格式不同，請另外匯入`)]};
      renderImportPanel();
      return;
    }
    for(const u of unknown) errors.push(`${u.name}：看不出格式，請單獨匯入這個檔案以指定欄位`);
    await continueImport(p, parsed, errors);
  }catch(e){
    impState = null; renderImportPanel();
    alert('讀取失敗：' + e.message);
  }
}
// 解析好的檔案 → 去除重複、辨識幣種 → 預覽面板
async function continueImport(p, parsed, errors){
  const files0 = parsed;
  try{
    if(!parsed.length) throw new Error(errors.join('\n') || '沒有可讀取的 CSV');
    parsed.sort((a, b)=>(a.format === 'bill' ? 0 : 1) - (b.format === 'bill' ? 0 : 1)); // 帳單精度較高，同一筆訂單優先用它
    const existing = new Set(p.txs.flatMap(t=>t.src ? t.src.split('|') : []));
    const seen = new Set(), recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0, internal:0, trade:0}, otherTypes = {};
    let dupFile = 0, dupOld = 0;
    for(const f of parsed){
      for(const k in sk) sk[k] += f.sk[k] || 0;
      for(const [k, v] of Object.entries(f.otherTypes)) otherTypes[k] = (otherTypes[k] || 0) + v;
      // 計價幣（USDT、USDC…）的增減：選了「同時記錄計價幣」才會匯入
      const quoteRecs = f.recs.filter(r=>r.quote && r.quoteAmt && STABLE_SYMS.has(r.quote)).map(r=>({src: r.src + '#q', time: r.time, date: r.date,
        sym: r.quote, side: r.quoteAmt < 0 ? 'sell' : 'buy', qty: +Math.abs(r.quoteAmt).toPrecision(12), priceUsd: 1, feeUsd: 0, kind: 'quote', ex: r.ex}));
      for(const r of [...f.recs, ...quoteRecs]){
        if(seen.has(r.src)){ dupFile++; continue; }
        seen.add(r.src);
        if(existing.has(r.src)){ if(r.kind !== 'quote') dupOld++; continue; }
        recs.push(r);
      }
    }
    recs.sort((a, b)=>a.time < b.time ? -1 : a.time > b.time ? 1 : 0);
    if(!recs.length){
      impState = null; renderImportPanel();
      alert(dupOld ? `檔案裡的 ${dupOld} 筆紀錄之前都已經匯入過了。` : '檔案裡沒有可匯入的紀錄。' + (errors.length ? '\n\n' + errors.join('\n') : ''));
      return;
    }
    impState.busy = '辨識幣種中…';
    renderImportPanel();
    await coinListReady;
    const coins = await resolveImportSymbols([...new Set(recs.map(r=>r.sym))], p, (k, n)=>{
      if(impState){ impState.busy = `辨識幣種中…（查詢 CoinGecko ${k}/${n}）`; renderImportPanel(); }
    });
    if(!impState || impState.pfId !== p.id || curPf() !== p){ closeImport(); return; } // 期間切換了投資組合
    impState = {pfId: p.id, busy: null, files: parsed.map(f=>`${f.name}（${IMP_FMT_LABEL[f.format]}）`),
                errors, recs, sk, otherTypes, dupFile, dupOld, coins,
                parsed: files0, fileSrcs: seen, rowSet: {}, rowsN: 50, rowsDup: null, from: '', to: '', includeTransfer: false, includeReward: true, merge: true, fx: 'hist', maxDir: 'in', reconcile: true, valueIns: true, trackQuote: false};
    renderImportPanel();
  }catch(e){
    impState = null; renderImportPanel();
    alert('讀取失敗：' + e.message);
  }
}
function closeImport(){ impState = null; renderImportPanel(); }

/* ---- 通用 CSV：欄位對應 ---- */
const csvMaps = () => loadJSON('csv_maps', {}) || {}; // 標題簽名 → 欄位對應
function genericTable(text){
  const all = parseCSV(text.replace(/\ufeff/g, ''));
  const hi = genericHeaderRow(all);
  if(hi < 0) return null;
  const header = all[hi].map(c=>String(c).trim());
  const rows = all.slice(hi + 1).filter(r=>r.some(c=>String(c).trim()));
  return {header, rows, sig: header.join('|').toLowerCase()};
}
function renderMappingPanel(s){
  const g = s.mapping, m = g.m, p = portfolios.find(x=>x.id === s.pfId);
  const LABEL = {date: '日期時間 *', side: '類型（買/賣…）', sym: '幣種代號', pair: '或 交易對（如 BTC/USDT）', qty: '數量 *', price: '單價', total: '或 總額', fee: '手續費'};
  const opt = f => `<option value="">（無）</option>` + g.header.map(h=>`<option value="${esc(h)}"${m[f] === h ? ' selected' : ''}>${esc(h)}</option>`).join('');
  let prev = '', err = '';
  try{
    const r = parseGenericCsv(g.header, g.rows, m);
    const nSkip = r.sk.other + r.sk.fiat + Object.values(r.otherTypes).reduce((a, b)=>a + b, 0);
    prev = `<div style="font-size:14px;margin-top:6px;">可以匯入 <b>${r.recs.length}</b> 筆${nSkip ? `，略過 ${nSkip} 筆` : ''}${Object.keys(r.otherTypes).length ? `（看不出類型：${Object.entries(r.otherTypes).slice(0, 6).map(([k, v])=>`${esc(k)} ${v}`).join('、')}）` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>時間</th><th>類型</th><th>幣種</th><th>數量</th><th>單價 (${m.cur === 'TWD' ? 'TWD' : 'USD'})</th><th>手續費</th></tr></thead><tbody>
      ${r.recs.slice(0, 5).map(x=>`<tr><td>${esc(x.time)}</td><td>${TX_TYPES[x.side].label}</td><td>${esc(x.sym)}</td><td>${M(fmtQty(x.qty))}</td><td>${x.priceUsd ? fmtPrice(x.priceUsd, 'zh-TW') : '-'}</td><td>${x.feeUsd ? M(fmtMoney(x.feeUsd)) : '-'}</td></tr>`).join('')}
      </tbody></table></div>`;
  }catch(e){ err = e.message; }
  $('tx-import-panel').innerHTML = `<div class="sub-title">自訂欄位匯入到「${esc(p ? p.name : '')}」</div>
    ${m.preset ? `<div style="font-size:13px;">已套用「<b>${esc(m.preset)}</b>」的預設欄位（依公開資料整理，請確認下方預覽是否正確）。</div>` : ''}
    <div class="muted" style="font-size:13px;">「${esc(g.name)}」不是內建支援的格式（${g.rows.length} 列${g.others.length ? `，另有 ${g.others.length} 個同格式檔案` : ''}）。請指定每個欄位對應哪一欄；設定會依標題記住，下次同格式的檔案直接套用。</div>
    ${s.errors && s.errors.length ? `<div class="warn" style="font-size:13px;">${s.errors.map(esc).join('<br>')}</div>` : ''}
    <div class="imp-opts kv-grid">
      ${GENERIC_FIELDS.map(f=>`<label>${LABEL[f]} <select data-map="${f}">${opt(f)}</select></label>`).join('')}
      <label>沒有類型欄時全部是 <select data-map="sideFixed"><option value="">（用類型欄）</option>${['buy', 'sell', 'in', 'out', 'reward'].map(k=>`<option value="${k}"${m.sideFixed === k ? ' selected' : ''}>${TX_TYPES[k].label}</option>`).join('')}</select></label>
      <label>金額幣別 <select data-map="cur"><option value="USD"${m.cur !== 'TWD' ? ' selected' : ''}>美元／USDT 等穩定幣</option><option value="TWD"${m.cur === 'TWD' ? ' selected' : ''}>新台幣</option></select></label>
      <label>手續費單位 <select data-map="feeIn"><option value="quote"${m.feeIn !== 'base' ? ' selected' : ''}>同金額幣別</option><option value="base"${m.feeIn === 'base' ? ' selected' : ''}>以交易的幣計</option></select></label>
      <label><input type="checkbox" data-map="utc"${m.utc ? ' checked' : ''}> 時間是 UTC（轉成台灣時間）</label>
    </div>
    ${err ? `<div class="warn" style="font-size:13px;margin-top:6px;">${esc(err)}</div>` : prev}
    <div style="margin-top:8px;"><button class="btn" data-imp-act="map-ok"${err ? ' disabled' : ''}>下一步</button> <button class="btn soft" data-imp-act="cancel">取消</button></div>`;
}
function onMappingChange(t){
  const m = impState.mapping.m, f = t.dataset.map;
  if(f === 'utc') m.utc = t.checked;
  else if(t.value) m[f] = t.value; else delete m[f];
  if(f === 'sideFixed' && !t.value) m.sideFixed = '';
  renderImportPanel();
}
async function confirmMapping(){
  const s = impState, p = s && portfolios.find(x=>x.id === s.pfId);
  if(!s || !s.mapping || !p) return;
  const g = s.mapping, parsed = [...(g.base || [])], errors = [...(s.errors || [])];
  for(const f of [g, ...g.others]){
    try{ parsed.push({name: f.name, ...parseGenericCsv(g.header, f.rows, g.m), format: 'generic', table: {header: g.header, rows: f.rows, sig: g.sig}}); }catch(e){ errors.push(`${f.name}：${e.message}`); }
  }
  const maps = csvMaps(); maps[g.sig] = g.m;
  try{ saveJSON('csv_maps', maps); }catch(e){}
  impState = {pfId: p.id, busy: '整理中…'};
  renderImportPanel();
  await continueImport(p, parsed, errors);
}
// 從預覽回到欄位對應（記住的對應不對時重新設定）；其他檔案維持原本的解析結果
function remapImport(){
  const s = impState, first = s && s.parsed && s.parsed.find(f=>f.table);
  if(!first) return;
  const sig = first.table.sig, same = s.parsed.filter(f=>f.table && f.table.sig === sig), map = csvMaps()[sig];
  impState = {pfId: s.pfId, busy: null, errors: s.errors, mapping: {name: first.name, ...first.table, m: Object.assign({}, map || guessGenericMap(first.table.header, first.table.rows)),
    others: same.slice(1).map(f=>({name: f.name, rows: f.table.rows})), base: s.parsed.filter(f=>!same.includes(f))}};
  renderImportPanel();
}
// 實際要匯入的紀錄：篩掉疑似重複（可以逐筆勾回來）與使用者取消勾選的
// 回傳 {base: 篩選前, dup: Map(src → 對應到的現有交易), recs: 要匯入的, on(r)}
function impChosen(){
  const s = impState, p = portfolios.find(x=>x.id === s.pfId), base = impFiltered(), rate = fxState.rate || FX_DEFAULT;
  const dup = findSimilarTxs(base.filter(r=>r.kind !== 'quote' && impCoinOk(s.coins[r.sym])).map(r=>({src: r.src, date: r.date, coin: s.coins[r.sym].id, side: r.side, qty: r.qty, price: r.priceUsd * (r.twd ? 1 : rate)})), p.txs, s.fileSrcs);
  // 計價幣（#q）跟著它的成交一起
  const on = r => { const k = r.src.replace(/#q$/, ''); return k in s.rowSet ? s.rowSet[k] : !dup.has(k); };
  return {base, dup, on, recs: base.filter(on)};
}
function impFiltered(){
  const s = impState;
  return s.recs.filter(r=>(s.includeTransfer || r.kind !== 'transfer') && (s.includeReward || r.kind !== 'reward') && (s.trackQuote || r.kind !== 'quote') && (!s.from || r.date >= s.from) && (!s.to || r.date <= s.to))
               .map(r=>r.kind === 'max' && r.side !== s.maxDir ? Object.assign({}, r, {side: s.maxDir}) : r);
}
// 匯入時對帳：原本手動輸入持有、還沒有交易紀錄的幣，匯入後補差額讓數量維持不變
function impReconPlans(p, ids, trial){
  const before = txStatsOf(p), out = {};
  for(const id of ids){
    const h = Number(p.holding[id]);
    if(before[id] || !(h > 0)) continue;
    const plan = planRecon(trial, id, h, Number(p.cost[id]) || 0);
    if(plan) out[id] = plan;
  }
  return out;
}
// 幣種清單沒載入（例如被限流）時，投資組合裡已有的幣和常見幣也算有效
const impIdOk = id => !!id && (coinById.has(id) || allCoinIds().includes(id) || !!COMMON_SYMBOLS[id]);
const impCoinOk = o => !!(o.include && impIdOk(o.id));
function renderImportPanel(){
  const box = $('tx-import-panel'), s = impState;
  if(!s){ box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if(s.busy){ box.innerHTML = `<div class="muted">⏳ ${esc(s.busy)}</div>`; return; }
  if(s.mapping){ renderMappingPanel(s); return; }
  const p = portfolios.find(x=>x.id === s.pfId);
  if(!p){ closeImport(); return; }
  const oldRows = box.querySelector('#imp-rows');
  if(oldRows) s.rowsOpen = oldRows.open;
  const pick = impChosen(), recs = pick.recs;
  if(s.rowsOpen === undefined) s.rowsOpen = pick.dup.size > 0; // 有疑似重複時直接展開給使用者看
  if(s.rowsDup === null) s.rowsDup = pick.dup.size > 0;
  if(!pick.dup.size) s.rowsDup = false;
  const per = {};
  for(const r of recs){ const c = per[r.sym] || (per[r.sym] = {buy:0, sell:0, in:0, out:0, reward:0}); c[r.side]++; }
  const chosen = recs.filter(r=>impCoinOk(s.coins[r.sym]));
  // 預覽：持有數量與是否超賣跟匯率無關，先用目前匯率粗算
  const rate = fxState.rate || FX_DEFAULT;
  const trial = sortTxs([...p.txs, ...chosen.map(r=>({date: r.date, coin: s.coins[r.sym].id, type: r.side, qty: r.qty, price: r.priceUsd * (r.twd ? 1 : rate), fee: r.feeUsd * (r.twd ? 1 : rate)}))]);
  const after = calcTxs(trial);
  const before = txStatsOf(p);
  const chosenIds = [...new Set(chosen.map(r=>s.coins[r.sym].id))];
  const reconAvail = chosenIds.some(id=>!before[id] && Number(p.holding[id]) > 0);
  const plans = s.reconcile ? impReconPlans(p, chosenIds, trial) : {};
  // 有對帳時，用補上期初後的結果判斷是否還有超賣
  for(const [id, plan] of Object.entries(plans)){
    if(plan.kind === 'in') after[id] = calcTxs([{date:'0000-00-00', coin:id, type:'in', qty:plan.qty, price:0, fee:0}, ...trial.filter(t=>t.coin === id)])[id];
    else after[id] = Object.assign({}, after[id], {qty: after[id].qty - plan.qty});
  }
  const cnt = sym => { const c = per[sym]; return c ? c.buy + c.sell + c.in + c.out + c.reward : 0; };
  const syms = Object.keys(s.coins).filter(sym=>s.recs.some(r=>r.sym === sym && (s.trackQuote || r.kind !== 'quote')))
                                   .sort((a, b)=>cnt(b) - cnt(a) || a.localeCompare(b));
  const rows = syms.map((sym, i)=>{
    const o = s.coins[sym], c = per[sym] || {buy:0, sell:0, in:0, out:0, reward:0}, n = cnt(sym);
    const idOk = impIdOk(o.id);
    const counts = [c.buy && `買 ${c.buy}`, c.sell && `賣 ${c.sell}`, c.in && `轉入 ${c.in}`, c.out && `轉出 ${c.out}`, c.reward && `收益 ${c.reward}`].filter(Boolean).join('／') || '0';
    const warns = [];
    if(o.include && !idOk) warns.push('<span class="warn">請選擇或填入正確的 CoinGecko ID</span>');
    if(impCoinOk(o) && n){
      const a = after[o.id], b = before[o.id];
      if(a && a.oversell && !(b && b.oversell)) warns.push('<span class="warn">⚠ 有賣出/轉出超過當時持有（紀錄不含充值或更早的買入），超出部分以零成本計算</span>');
      const plan = plans[o.id];
      if(plan) warns.push(`<span class="muted">對帳：${plan.kind === 'in' ? `在 ${plan.date} 補期初轉入 +${M(fmtQty(plan.qty))}（成本 ${plan.price ? fmtPrice(plan.price, 'zh-TW') + ' TWD' : s.valueIns ? '用當天市價' : '0'}）` : `今天補轉出 −${M(fmtQty(plan.qty))}`}，維持目前持有</span>`);
      else if(!b && Number(p.holding[o.id]) > 0 && !s.reconcile) warns.push(`<span class="warn">目前手動輸入的持有數量會改由交易計算</span>`);
      if(!o.auto) warns.push('<span class="muted">依市值排名自動選擇，請確認</span>');
    }
    if(!o.include && STABLE_SYMS.has(sym)) warns.push('<span class="muted">穩定幣預設不匯入</span>');
    const curQty = idOk && Number(p.holding[o.id]) > 0 ? M(fmtQty(p.holding[o.id])) : '0';
    const afterQty = impCoinOk(o) && after[o.id] ? M(fmtQty(+after[o.id].qty.toPrecision(10))) : '-';
    return `<tr class="${o.include && n ? '' : 'imp-off'}">
      <td><input type="checkbox" data-imp-inc="${esc(sym)}"${o.include ? ' checked' : ''}></td>
      <td><b>${esc(sym)}</b></td>
      <td><input type="text" data-imp-id="${esc(sym)}" value="${esc(o.id)}" list="imp-dl-${i}" placeholder="CoinGecko ID" spellcheck="false" autocomplete="off">
        <datalist id="imp-dl-${i}">${o.cands.map(id=>`<option value="${esc(id)}">${esc(getCoinDisplayName(id))}${o.ranks[id] ? ' · #' + esc(o.ranks[id]) : ''}</option>`).join('')}</datalist>
        <div class="muted imp-name">${idOk ? esc(getCoinDisplayName(o.id)) + (o.ranks[o.id] ? ` · 市值排名 #${esc(o.ranks[o.id])}` : '') : ''}</div></td>
      <td>${counts}</td><td>${curQty}</td><td>${afterQty}</td><td>${warns.join('<br>')}</td></tr>`;
  }).join('');

  const all = s.recs.filter(r=>r.kind !== 'quote'), nTr = all.filter(r=>r.kind === 'transfer').length, nMax = all.filter(r=>r.kind === 'max').length,
        nRw = all.filter(r=>r.kind === 'reward').length, nTrade = all.length - nTr - nMax - nRw;
  const hasQuote = s.recs.some(r=>r.kind === 'quote');
  const hasIns = recs.some(r=>r.side === 'in') || Object.values(plans).some(pl=>pl.kind === 'in' && !pl.price);
  const skipped = [s.sk.fiat && `台幣 ${s.sk.fiat} 筆`, s.sk.swap && `合約 ${s.sk.swap} 筆`, s.sk.quote && `非美元計價 ${s.sk.quote} 筆`, s.sk.other && `無法辨識 ${s.sk.other} 筆`,
                   s.sk.internal && `理財申購/贖回等內部搬移 ${s.sk.internal} 筆`, s.sk.trade && `帳戶明細裡的買賣 ${s.sk.trade} 筆（請用成交紀錄匯入）`,
                   s.dupFile && `檔案間重複 ${s.dupFile} 筆`, s.dupOld && `之前已匯入 ${s.dupOld} 筆`].filter(Boolean).join('、');
  const others = Object.entries(s.otherTypes).map(([k, v])=>`${esc(k)} ${v} 筆`).join('、');
  // 逐筆預覽
  const allRows = pick.base.filter(r=>r.kind !== 'quote' && impCoinOk(s.coins[r.sym])), rowList = allRows.filter(r=>!s.rowsDup || pick.dup.has(r.src));
  const nDupSkip = [...pick.dup.keys()].filter(k=>!(s.rowSet[k])).length;
  const rowsHtml = !allRows.length ? '' : `<details id="imp-rows" class="tx-details"${s.rowsOpen ? ' open' : ''}><summary>逐筆預覽（${allRows.length} 筆${pick.dup.size ? `，疑似重複 ${pick.dup.size} 筆` : ''}）</summary>
    ${pick.dup.size ? `<div class="warn" style="font-size:13px;">有 ${pick.dup.size} 筆和已經記錄的交易很像（同幣種、同類型、日期相差不超過一天、數量幾乎一樣），${nDupSkip ? `其中 ${nDupSkip} 筆預設不匯入；確定是不同的交易請勾選` : '已全部勾選匯入'}。</div>
    <label style="font-size:14px;"><input type="checkbox" data-imp-opt="rowsdup"${s.rowsDup ? ' checked' : ''}> 只看疑似重複的</label>` : ''}
    <div class="table-wrap"><table class="tx-table"><thead><tr><th>匯入</th><th>時間</th><th>類型</th><th>幣種</th><th>數量</th><th>單價</th><th>手續費</th><th>狀態</th></tr></thead><tbody>
    ${rowList.slice(0, s.rowsN).map(r=>{
      const d = pick.dup.get(r.src), on = pick.on(r), cur = r.twd ? 'NT$ ' : 'US$ ';
      return `<tr class="${on ? '' : 'imp-off'}"><td class="no-label imp-row-c"><input type="checkbox" data-imp-row="${s.recs.indexOf(r)}"${on ? ' checked' : ''} aria-label="匯入 ${esc(r.time)} ${esc(r.sym)}"></td><td data-label="時間">${esc(r.time)}</td><td data-label="類型">${TX_TYPES[r.side].label}</td><td data-label="幣種">${esc(r.sym)}</td>
        <td data-label="數量">${M(fmtQty(r.qty))}</td><td data-label="單價">${r.priceUsd ? cur + fmtPrice(r.priceUsd, 'zh-TW') : '-'}</td><td data-label="手續費">${r.feeUsd ? M(cur + fmtMoney(r.feeUsd, 4)) : '-'}</td>
        <td data-label="狀態" class="imp-state">${d ? `<span class="warn">疑似重複：${esc(d.date)} ${txTypeOf(d).label} ${M(fmtQty(d.qty))}（${TX_SOURCES[txSource(d)]}）</span>` : on ? '新紀錄' : '不匯入'}</td></tr>`; }).join('')}
    </tbody></table></div>${rowList.length > s.rowsN ? `<button class="btn soft" data-imp-act="rows">再顯示 200 筆（還有 ${rowList.length - s.rowsN} 筆）</button>` : ''}</details>`;
  const first = all[0].date, last = all[all.length - 1].date;
  const notes = [];
  if(nTrade){
    if(!s.trackQuote) notes.push('只會記錄買賣的那個幣；USDT、USDC 等計價幣的餘額不會跟著增減（可勾選「同時記錄計價幣」）。');
    notes.push('交易所的成交紀錄不含充值、提幣與在其他地方買的幣；出現「超過持有」提醒時，可以用對帳或補記「轉入」交易。');
  }
  if(nRw) notes.push(`理財利息、質押收益、空投等記成「空投/質押收益」，以零成本計入持有；賣出時整筆都算獲利。`);
  if(nMax) notes.push(`MAX 的紀錄只有出入金、沒有買賣；轉入${s.valueIns ? '以當天市價當成本' : '以零成本記錄'}，之後也可以編輯單價。`);
  if(nTrade && s.sk.feeOther) notes.push('Binance 用 BNB 付的手續費沒有算進成本。');
  notes.push('同一份檔案重複匯入時，已匯入過的紀錄會自動略過。');
  if(s.fx === 'hist' && (s.from || first) < FX_HIST_MIN) notes.push(`歷史匯率資料從 ${FX_HIST_MIN} 開始，更早的交易用該日匯率換算。`);
  if(s.sk.feeOther) notes.push(`有 ${s.sk.feeOther} 筆手續費以其他幣（如 OKB）支付，沒有算進成本。`);
  $('tx-import-panel').innerHTML = `<div class="sub-title">匯入交易所紀錄到「${esc(p.name)}」</div>
    <div class="muted" style="font-size:13px;">檔案：${s.files.map(esc).join('、')}</div>
    ${s.errors.length ? `<div class="warn" style="font-size:13px;">${s.errors.map(esc).join('<br>')}</div>` : ''}
    <div style="font-size:14px;margin-top:4px;">共 ${[nTrade && `${nTrade} 筆現貨成交`, nTr && `${nTr} 筆資金劃轉`, nMax && `${nMax} 筆 MAX 提領`, nRw && `${nRw} 筆收益`].filter(Boolean).join('、')}（${first} ～ ${last}）${skipped ? `；略過：${skipped}` : ''}${others ? `；未支援的類型：${others}` : ''}</div>
    <div class="imp-opts">
      <label>日期 <input type="date" data-imp-opt="from" value="${esc(s.from)}" min="${first}" max="${last}"> ～ <input type="date" data-imp-opt="to" value="${esc(s.to)}" min="${first}" max="${last}"></label>
      ${nTr ? `<label><input type="checkbox" data-imp-opt="transfer"${s.includeTransfer ? ' checked' : ''}> 包含資金劃轉（轉入以零成本計、轉出依均價移走成本）</label>` : ''}
      ${nRw ? `<label><input type="checkbox" data-imp-opt="reward"${s.includeReward ? ' checked' : ''}> 包含理財利息、質押收益與空投（零成本）</label>` : ''}
      ${nMax ? `<label>MAX 提領記成 <select data-imp-opt="maxdir">
        <option value="in"${s.maxDir === 'in' ? ' selected' : ''}>轉入（從 MAX 提到這個投資組合）</option>
        <option value="out"${s.maxDir === 'out' ? ' selected' : ''}>轉出（從這個投資組合送走）</option></select></label>` : ''}
      ${reconAvail ? `<label title="原本手動輸入持有數量、還沒有交易紀錄的幣"><input type="checkbox" data-imp-opt="reconcile"${s.reconcile ? ' checked' : ''}> 以目前持有數量對帳（少的補成最早一筆轉入，成本用表格的買入均價；多的記成今天轉出）</label>` : ''}
      ${hasQuote ? `<label><input type="checkbox" data-imp-opt="quote"${s.trackQuote ? ' checked' : ''}> 同時記錄計價幣（USDT、USDC…）的增減：買幣時減少、賣幣時增加</label>` : ''}
      ${hasIns ? `<label><input type="checkbox" data-imp-opt="valueins"${s.valueIns ? ' checked' : ''}> 成本為 0 的轉入（含對帳補的期初）用當天市價當成本（自動下載歷史價格）</label>` : ''}
      <label><input type="checkbox" data-imp-opt="merge"${s.merge ? ' checked' : ''}> 同一天、同幣種、同方向的成交合併成一筆</label>
      <label>台幣換算 <select data-imp-opt="fx">
        <option value="hist"${s.fx === 'hist' ? ' selected' : ''}>成交當天的歷史匯率（自動下載）</option>
        <option value="now"${s.fx === 'now' ? ' selected' : ''}>一律用目前匯率 ${fmtMoney(rate, 3)}</option></select></label>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>匯入</th><th>代號</th><th>對應幣種（CoinGecko ID）</th><th>筆數</th><th>目前持有</th><th>匯入後持有</th><th>提醒</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    ${rowsHtml}
    <ul class="muted" style="font-size:13px;margin:6px 0;padding-left:20px;">${notes.map(x=>`<li>${x}</li>`).join('')}</ul>
    <button class="btn" data-imp-act="ok"${chosen.length ? '' : ' disabled'}>確認匯入（${chosen.length} 筆）</button>
    ${s.parsed.some(f=>f.table) ? '<button class="btn soft" data-imp-act="remap">重新設定欄位對應</button>' : ''}
    <button class="btn soft" data-imp-act="cancel">取消</button>`;
}
function onImportPanelChange(e){
  const s = impState, t = e.target;
  if(!s || s.busy) return;
  if(s.mapping){ if(t.dataset.map) onMappingChange(t); return; }
  if(t.dataset.impInc) s.coins[t.dataset.impInc].include = t.checked;
  else if(t.dataset.impId){
    const o = s.coins[t.dataset.impId];
    o.id = t.value.trim().toLowerCase();
    o.auto = true; // 使用者自己選的
    if(impIdOk(o.id)) o.include = true;
  }
  else if(t.dataset.impRow) s.rowSet[s.recs[t.dataset.impRow].src] = t.checked;
  else if(t.dataset.impOpt){
    const k = t.dataset.impOpt;
    if(k === 'rowsdup') s.rowsDup = t.checked;
    if(k === 'from' || k === 'to') s[k] = t.value;
    else if(k === 'transfer') s.includeTransfer = t.checked;
    else if(k === 'reward') s.includeReward = t.checked;
    else if(k === 'merge') s.merge = t.checked;
    else if(k === 'fx') s.fx = t.value;
    else if(k === 'maxdir') s.maxDir = t.value === 'out' ? 'out' : 'in';
    else if(k === 'reconcile') s.reconcile = t.checked;
    else if(k === 'valueins') s.valueIns = t.checked;
    else if(k === 'quote'){
      s.trackQuote = t.checked;
      // 打開時，把計價幣也勾選進來
      if(t.checked) for(const r of s.recs) if(r.kind === 'quote' && impIdOk(s.coins[r.sym].id)) s.coins[r.sym].include = true;
    }
  }
  else return;
  renderImportPanel();
}
async function confirmImport(){
  const s = impState;
  if(!s || s.busy) return;
  const p = portfolios.find(x=>x.id === s.pfId);
  if(!p || curPf() !== p){ closeImport(); return; }
  const filtered = impChosen().recs;
  const bad = Object.entries(s.coins).filter(([sym, o])=>o.include && !impCoinOk(o) && filtered.some(r=>r.sym === sym)).map(x=>x[0]);
  if(bad.length){ alert(`請先替這些代號選擇正確的幣種，或取消勾選：${bad.join('、')}`); return; }
  const recs = filtered.filter(r=>impCoinOk(s.coins[r.sym]));
  if(!recs.length) return;
  s.busy = '換算台幣匯率中…';
  renderImportPanel();
  let rates = {}, missing = 0, nowRate;
  try{
    nowRate = await getUsdToTwdRate();
    if(s.fx === 'hist'){
      const res = await getHistFxRates(recs.filter(r=>!r.twd).map(r=>r.date), (d, n)=>{ s.busy = `下載歷史匯率中…（${d}/${n}）`; renderImportPanel(); });
      rates = res.rates; missing = res.missing;
    }
  }finally{ s.busy = null; }
  if(impState !== s || curPf() !== p){ if(impState === s) closeImport(); return; }

  const batch = 'imp-' + Date.now().toString(36);
  const groups = new Map(), list = [];
  for(const r of recs){
    const id = s.coins[r.sym].id, rate = r.twd ? 1 : rates[r.date] || nowRate; // 自訂 CSV 可能直接是台幣
    const key = s.merge ? `${r.date}|${id}|${r.side}` : r.src;
    let g = groups.get(key);
    if(!g){ g = {date: r.date, coin: id, type: r.side, qty: 0, val: 0, fee: 0, srcs: [], from: r.ex || 'OKX'}; groups.set(key, g); list.push(g); }
    g.qty += r.qty; g.val += r.qty * r.priceUsd * rate; g.fee += r.feeUsd * rate; g.srcs.push(r.src);
  }
  const mkTx = g => normalizeTx({date: g.date, coin: g.coin, type: g.type, qty: +g.qty.toPrecision(12),
    price: g.val / g.qty, fee: g.fee, fmv: g.type === 'reward' && g.val > 0 ? g.val / g.qty : undefined, note: g.srcs.length > 1 ? `${g.from} 匯入（${g.srcs.length} 筆合併）` : `${g.from} 匯入`,
    src: g.srcs.join('|'), batch});
  let newTxs = list.map(mkTx).filter(Boolean);
  const ids = [...new Set(newTxs.map(t=>t.coin))];
  // 原本手動輸入持有、沒有交易紀錄的幣：記下來，復原時可以還原
  const restore = {};
  for(const id of ids) if(!isTxCoin(p, id) && Number(p.holding[id]) > 0) restore[id] = {h: Number(p.holding[id]), c: Number(p.cost[id]) || 0};
  const plans = s.reconcile ? impReconPlans(p, ids, sortTxs([...p.txs, ...newTxs])) : {};
  const planList = Object.entries(plans);
  // 成本為 0 的轉入（含對帳補的期初）：用當天市價當成本
  let valNote = '';
  const needVal = [...list.filter(g=>g.type === 'in' && !(g.val > 0)).map(g=>({coin: g.coin, date: g.date})),
                   ...planList.filter(([, pl])=>pl.kind === 'in' && !(pl.price > 0)).map(([id, pl])=>({coin: id, date: pl.date}))];
  if(s.valueIns && needVal.length){
    s.busy = '下載歷史價格中…';
    renderImportPanel();
    let px = {};
    try{ px = await histTwdPrices(needVal, (k, n)=>{ s.busy = `下載歷史價格中…（${k}/${n}）`; renderImportPanel(); }); }
    catch(e){ console.warn('歷史價格下載失敗', e); }
    finally{ s.busy = null; }
    if(impState !== s || curPf() !== p){ if(impState === s) closeImport(); return; }
    let got = 0;
    for(const g of list) if(g.type === 'in' && !(g.val > 0)){ const v = px[g.coin + '|' + g.date]; if(v){ g.val = g.qty * v; got++; } }
    for(const [id, pl] of planList) if(pl.kind === 'in' && !(pl.price > 0)){ const v = px[id + '|' + pl.date]; if(v){ pl.price = v; got++; } }
    newTxs = list.map(mkTx).filter(Boolean);
    valNote = `\n成本為 0 的轉入：${got}/${needVal.length} 筆用當天市價當成本${got < needVal.length ? '，其餘找不到價格維持 0' : ''}。`;
  }
  const reconNote = planList.length ? `\n另外會依目前持有數量補 ${planList.length} 筆對帳交易（${planList.map(([id, pl])=>`${coinSymbol(id)} ${pl.kind === 'in' ? '+' : '−'}${fmtQty(pl.qty)}`).join('、')}）。` : '';
  const fxNote = s.fx === 'hist'
    ? (missing ? `\n其中 ${missing} 天抓不到歷史匯率，改用目前匯率 ${fmtMoney(nowRate, 3)}。` : '\n台幣金額依成交當天的匯率換算。')
    : `\n台幣金額一律用目前匯率 ${fmtMoney(nowRate, 3)} 換算。`;
  if(!confirm(`要把 ${recs.length} 筆紀錄（整理成 ${newTxs.length} 筆交易）匯入「${p.name}」嗎？${fxNote}${reconNote}${valNote}\n\n匯入後可以按「復原上次匯入」整批撤銷。`)){
    renderImportPanel(); return;
  }
  takeSnapshot(`匯入到「${p.name}」前`);
  const snap = JSON.stringify(p);
  const added = [...new Set(newTxs.map(t=>t.coin))].filter(id=>!p.cryptos.includes(id));
  p.txs.push(...newTxs);
  sortTxs(p.txs);
  for(const [id, plan] of planList) insertReconTx(p, id, plan, {batch});
  applyTxs(p);
  try{ savePortfolios(); }
  catch(e){
    Object.assign(p, JSON.parse(snap));
    applyTxs(p);
    alert('瀏覽器儲存空間不足，這次沒有匯入。可以縮短日期範圍、勾選「合併成一筆」或少選幾個幣種再試一次。');
    renderImportPanel();
    return;
  }
  const listed = new Set(allCoins.map(c=>c.id));
  let extraChanged = false;
  for(const id of added){
    const c = coinById.get(id);
    if(c && !listed.has(id)){ extraCoins[id] = {id: c.id, symbol: c.symbol, name: c.name}; extraChanged = true; }
  }
  if(extraChanged) try{ saveJSON('extra_coin_info', extraCoins); }catch(e){}
  try{ saveJSON('last_import', {pfId: p.id, batch, count: newTxs.length + planList.length, added, restore}); }catch(e){}
  impState = null;
  renderImportPanel();
  txShowAll = false;
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  fetchPrices();
  alert(`已匯入 ${newTxs.length} 筆交易${planList.length ? `，並補上 ${planList.length} 筆對帳交易` : ''}。`);
}
// 把成本為 0 的「轉入」改用當天市價當成本（例如 MAX 提領、資金劃轉、對帳補的期初）
async function valueZeroCostIns(){
  const p = curPf();
  if(!p) return;
  const list = p.txs.filter(t=>t.type === 'in' && !(t.price > 0));
  if(!list.length) return;
  const btn = $('tx-value-ins');
  btn.disabled = true;
  let px;
  try{ px = await histTwdPrices(list.map(t=>({coin: t.coin, date: t.date})), (k, n)=>{ btn.textContent = `查詢歷史價格中…（${k}/${n}）`; }); }
  catch(e){ alert('查詢歷史價格失敗，請稍後再試。'); return; }
  finally{ btn.disabled = false; renderTxSection(); }
  if(curPf() !== p) return;
  const ok = list.filter(t=>px[t.coin + '|' + t.date]);
  if(!ok.length){ alert('這些轉入的日期都找不到歷史價格。'); return; }
  const lines = ok.slice(0, 12).map(t=>`${t.date} ${coinSymbol(t.coin)} ${fmtQty(t.qty)} → 每單位 ${fmtPrice(px[t.coin + '|' + t.date], 'zh-TW')} TWD`);
  if(!confirm(`找到 ${ok.length} 筆零成本轉入的當天市價，要用來當成本嗎？\n\n${lines.join('\n')}${ok.length > 12 ? `\n…還有 ${ok.length - 12} 筆` : ''}` +
              `${ok.length < list.length ? `\n\n另有 ${list.length - ok.length} 筆找不到價格，維持 0。` : ''}\n\n如果某些轉入本來就是零成本（例如別人送的），請按取消，之後逐筆編輯。`)) return;
  for(const t of ok) t.price = px[t.coin + '|' + t.date];
  applyTxs(p);
  savePortfolios();
  renderAll(lastPrices);
  renderTxSection();
}
function undoLastImport(){
  const li = loadJSON('last_import', null), p = curPf();
  if(!li || !p || p.id !== li.pfId) return;
  const rm = p.txs.filter(t=>t.batch === li.batch);
  if(!rm.length){ removeJSON('last_import'); renderTxSection(); return; }
  if(!confirm(`確定撤銷上次匯入的 ${rm.length} 筆交易？`)) return;
  takeSnapshot('撤銷匯入前');
  p.txs = p.txs.filter(t=>t.batch !== li.batch);
  for(const c of new Set(rm.map(t=>t.coin))){
    if(p.txs.some(t=>t.coin === c)) continue;
    delete p.holding[c]; delete p.cost[c];
    const r = (li.restore || {})[c];
    if(r){ p.holding[c] = r.h; if(r.c > 0) p.cost[c] = r.c; } // 還原匯入前手動輸入的持倉
    // 匯入時才加進來的幣種一併移除
    else if((li.added || []).includes(c)){ p.cryptos = p.cryptos.filter(x=>x !== c); delete p.target[c]; }
  }
  applyTxs(p);
  savePortfolios();
  removeJSON('last_import');
  renderAll(lastPrices);
  renderTxSection();
  renderAlertForm();
  scheduleFetch();
}
