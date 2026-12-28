// 純計算與解析函式：不碰 DOM、不連網，瀏覽器和測試（tests/run-tests.js）共用。
// 與 app.js 共用全域範圍（一般 <script>），由 index.html 先載入這個檔案。
"use strict";

function localDateStr(d = new Date()){
  const p = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
}

function newPfId(){ return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2,6); }

/* ================= 交易紀錄（平均成本法） ================= */
// tx: {id, date:'YYYY-MM-DD', coin, type, qty, price（每單位 TWD）, fee（TWD）, note?}
// type：buy 買入、sell 賣出、in 轉入（單價 = 每單位成本）、reward 空投/質押收益（零成本）、
//       out 轉出（依均價移除成本，不算損益）、fee 扣幣手續費（移除的成本算已實現損失）
// inc：增加持有；price/fee：表單是否需要單價、台幣手續費（不需要的一律存 0）
const TX_TYPES = {
  buy:    {label:'買入',          inc:true,  price:true,  fee:true,  cls:'up'},
  sell:   {label:'賣出',          inc:false, price:true,  fee:true,  cls:'down'},
  in:     {label:'轉入',          inc:true,  price:true,  fee:true,  cls:'up'},
  reward: {label:'空投/質押收益', inc:true,  price:false, fee:false, cls:'up'},
  out:    {label:'轉出',          inc:false, price:false, fee:false, cls:'down'},
  fee:    {label:'扣幣手續費',    inc:false, price:false, fee:false, cls:'down'}
};
const txTypeOf = t => TX_TYPES[t.type] || TX_TYPES.buy;
// 交易總額（TWD）：買入/轉入 = 數量×單價+手續費、賣出 = 數量×單價−手續費；其他類型沒有台幣金額
function txTotal(t){
  if(t.type === 'buy' || t.type === 'in') return t.qty * t.price + t.fee;
  if(t.type === 'sell') return t.qty * t.price - t.fee;
  return null;
}
function normalizeTx(t){
  if(!t || typeof t !== 'object' || !t.coin || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) return null;
  const type = TX_TYPES[t.type] ? t.type : 'buy';
  const tt = TX_TYPES[type];
  const qty = Number(t.qty), price = tt.price ? Number(t.price) : 0, fee = tt.fee ? (Number(t.fee) || 0) : 0;
  if(!(qty > 0) || !(price >= 0) || !(fee >= 0) || !isFinite(qty) || !isFinite(price) || !isFinite(fee)) return null;
  const tx = {id: t.id ? String(t.id) : newPfId(), date: t.date, coin: String(t.coin), type, qty, price, fee};
  if(t.note) tx.note = String(t.note);
  if(t.src) tx.src = String(t.src);     // 匯入來源（如 okx:訂單編號，多筆合併用 | 分隔），用來避免重複匯入
  if(t.batch) tx.batch = String(t.batch); // 匯入批次，用來整批復原
  const tag = normalizeTag(t.tag);
  if(tag) tx.tag = tag;                    // 策略標籤（例如 長期、波段）
  if(t.link) tx.link = String(t.link);     // 幣換幣：賣出與買入兩筆共用同一個 link
  // 空投/質押收益：取得當天的每單位市價（TWD，可沒有）；收益計價選「市價」時當成本，報稅時列為收益所得
  const fmv = Number(t.fmv);
  if(type === 'reward' && fmv > 0 && isFinite(fmv)) tx.fmv = fmv;
  return tx;
}
// 收益（reward）的成本：zero = 零成本（預設）、market = 取得當天市價（需要交易有 fmv）
const REWARD_BASES = {zero: '零成本', market: '取得當天市價'};
let rewardBasis = 'zero';
function setRewardBasis(b){ rewardBasis = REWARD_BASES[b] ? b : 'zero'; return rewardBasis; }
// 標籤：去掉前後空白、最多 20 字；空字串 = 沒有標籤
function normalizeTag(v){ return v === undefined || v === null ? '' : String(v).trim().slice(0, 20); }

// 成本計算方式：avg = 平均成本法（預設）、fifo = 先進先出。newTxStat 建立時決定，之後同一個狀態不會改變。
const COST_METHODS = {avg: '平均成本法', fifo: '先進先出（FIFO）'};
let costMethod = 'avg';
function setCostMethod(m){ costMethod = COST_METHODS[m] ? m : 'avg'; return costMethod; }

// 依日期（同日依輸入順序）逐筆計算每個幣種的持有數量、剩餘成本與已實現損益
// years：各年度的賣出統計；flows：[日期, 金額] 現金流（投入為負、取回為正），算年化報酬用
// sales：每一筆賣出／扣幣手續費的處分明細（報稅、標籤損益用）；lots：FIFO 的買入批次 {q, c}，lh 是第一個還沒用完的批次
// rewards：每筆收益 {date, txId, tag, qty, value（取得時市價總值，沒有 fmv 時為 null）}
function newTxStat(method = costMethod, rb = rewardBasis){
  return {m: method === 'fifo' ? 'fifo' : 'avg', rb: rb === 'market' ? 'market' : 'zero',
          qty:0, cost:0, realized:0, count:0, oversell:false, years:{}, flows:[], sales:[], rewards:[], lots:[], lh:0};
}
// FIFO：從最早的批次開始扣 q 單位，回傳被移走的成本
function takeLots(s, q){
  let rc = 0;
  while(q > 0 && s.lh < s.lots.length){
    const L = s.lots[s.lh];
    if(L.q <= q * (1 + 1e-12)){ rc += L.c; q -= L.q; s.lh++; }
    else{ const c = L.c * q / L.q; rc += c; L.c -= c; L.q -= q; q = 0; }
  }
  if(s.lh > 512 && s.lh * 2 > s.lots.length){ s.lots = s.lots.slice(s.lh); s.lh = 0; } // 偶爾清掉用完的批次
  return rc;
}
// 把一筆交易套用到某幣種的累計狀態（calcTxs、走勢圖、回推歷史共用）
function stepTx(s, t){
  s.count++;
  const yearOf = ()=>{ const k = t.date.slice(0, 4); return s.years[k] || (s.years[k] = {sells:0, qty:0, proceeds:0, cost:0, fee:0, feeLoss:0, realized:0, income:0}); };
  if(txTypeOf(t).inc){
    const isRw = t.type === 'reward';
    const mv = isRw && t.fmv > 0 ? t.qty * t.fmv : 0;
    // 收益：預設零成本；選「市價」時以取得時市價當成本（不是投入的現金，不算進現金流）
    const amt = isRw ? (s.rb === 'market' ? mv : 0) : t.qty * t.price + t.fee;
    s.qty += t.qty; s.cost += amt;
    if(s.m === 'fifo') s.lots.push({q: t.qty, c: amt});
    if(!isRw && amt > 0) s.flows.push([t.date, -amt]);
    if(isRw){
      s.rewards.push({date: t.date, txId: t.id, tag: t.tag || '', qty: t.qty, value: mv > 0 ? mv : null});
      if(mv > 0) yearOf().income += mv;
    }
    return;
  }
  let q = t.qty;
  if(q > s.qty * (1 + 1e-9)){ s.oversell = true; q = s.qty; } // 減少超過持有：超出部分視為零成本
  // 被移走的成本：平均成本法 = 數量 × 均價；FIFO = 最早買入的批次
  const rc = s.m === 'fifo' ? Math.min(takeLots(s, q), s.cost) : (s.qty > 0 ? q * s.cost / s.qty : 0);
  if(t.type === 'sell'){
    const r = t.qty * t.price - t.fee - rc, y = yearOf();
    s.realized += r;
    y.sells++; y.qty += t.qty; y.proceeds += t.qty * t.price; y.fee += t.fee; y.cost += rc; y.realized += r;
    s.flows.push([t.date, t.qty * t.price - t.fee]);
    s.sales.push({date: t.date, txId: t.id, tag: t.tag || '', type: 'sell', qty: t.qty, proceeds: t.qty * t.price, fee: t.fee, cost: rc, realized: r});
  }else if(t.type === 'fee'){
    const y = yearOf();
    s.realized -= rc; y.feeLoss += rc; y.realized -= rc; // 被扣掉的幣，成本直接認列為損失
    if(rc > 0) s.sales.push({date: t.date, txId: t.id, tag: t.tag || '', type: 'fee', qty: q, proceeds: 0, fee: 0, cost: rc, realized: -rc});
  }else if(rc > 0) s.flows.push([t.date, rc]); // out（轉出）：成本跟著幣一起移走、不影響損益；年化報酬視為以成本取回
  s.cost -= rc; s.qty -= q;
  if(s.qty < 1e-12){ s.qty = 0; s.cost = 0; s.lots = []; s.lh = 0; }
  else if(s.cost < 0) s.cost = 0;
}
function calcTxs(txs, method, rb){
  const by = {};
  for(const t of txs) stepTx(by[t.coin] || (by[t.coin] = newTxStat(method, rb)), t);
  return by;
}
// 年化報酬率（XIRR）：flows = [[日期, 金額]]，需要同時有正負現金流，期間至少 30 天
// 先用牛頓法（快），沒收斂再用二分搜尋（穩）
function xirr(flows){
  if(flows.length < 2) return null;
  let t0 = Infinity, tMax = -Infinity, pos = false, neg = false;
  const t = flows.map(([d, a])=>{ const ms = Date.parse(d + 'T00:00:00'); if(ms < t0) t0 = ms; if(ms > tMax) tMax = ms; if(a > 0) pos = true; if(a < 0) neg = true; return [ms, a]; });
  if((tMax - t0) / 864e5 < 30 || !pos || !neg) return null;
  const ys = t.map(([ms, a])=>[(ms - t0) / 864e5 / 365, a]);
  const npv = r => { let s = 0; for(const [y, a] of ys) s += a / Math.pow(1 + r, y); return s; };
  let r = 0.1;
  for(let i = 0; i < 50; i++){
    let f = 0, df = 0;
    for(const [y, a] of ys){ const d = Math.pow(1 + r, y); f += a / d; df -= y * a / (d * (1 + r)); }
    if(!isFinite(f) || !isFinite(df) || df === 0) break;
    const nr = r - f / df;
    if(!(nr > -0.9999) || !isFinite(nr)) break;
    if(Math.abs(nr - r) < 1e-10){ if(Math.abs(npv(nr)) < 1e-6 * ys.reduce((m, [, a])=>Math.max(m, Math.abs(a)), 0)) return nr; break; }
    r = nr;
  }
  let lo = -0.9999, hi = 1;
  while(npv(hi) > 0 && hi < 1e6) hi *= 4;
  const fl = npv(lo), fh = npv(hi);
  if(!isFinite(fl) || !isFinite(fh) || fl * fh > 0) return null;
  for(let i = 0; i < 200 && hi - lo > 1e-12; i++){
    const m = (lo + hi) / 2, fm = npv(m);
    if((fm > 0) === (fl > 0)) lo = m; else hi = m;
  }
  return (lo + hi) / 2;
}
// 對帳：要讓依交易算出的持有量等於 actual，該補什麼交易。
// 少了 → 在這個幣第一筆交易前補一筆「轉入」（有超賣時不是單純相減，用二分搜尋）；多了 → 今天補一筆「轉出」
function planRecon(txs, coin, actual, unitCost){
  const list = txs.filter(t=>t.coin === coin);
  const qtyWith = x => {
    const st = calcTxs(x > 0 ? [{date:'0000-00-00', coin, type:'in', qty:x, price:0, fee:0}, ...list] : list)[coin];
    return st ? st.qty : 0;
  };
  const base = qtyWith(0);
  if(Math.abs(actual - base) <= Math.max(actual, base) * 1e-9 + 1e-12) return null;
  if(actual < base) return {kind:'out', qty: +(base - actual).toPrecision(12), date: localDateStr(), price: 0, base};
  const outQty = list.filter(t=>!txTypeOf(t).inc).reduce((sum, t)=>sum + t.qty, 0);
  let lo = 0, hi = actual + outQty;
  for(let i = 0; i < 80; i++){ const m = (lo + hi) / 2; if(qtyWith(m) < actual) lo = m; else hi = m; }
  return {kind:'in', qty: +hi.toPrecision(12), date: list.length ? list[0].date : localDateStr(), price: unitCost > 0 ? unitCost : 0, base};
}
// 依計畫插入對帳交易（轉入排在該日期最前面，才會在第一筆交易之前）
function insertReconTx(p, coin, plan, extra){
  const tx = normalizeTx(Object.assign({date: plan.date, coin, type: plan.kind, qty: plan.qty, price: plan.price, fee: 0,
    note: plan.kind === 'in' ? '期初持倉（對帳補足）' : '對帳調整'}, extra || {}));
  if(!tx) return null;
  if(plan.kind === 'in'){
    const i = p.txs.findIndex(t=>t.date >= plan.date);
    p.txs.splice(i < 0 ? p.txs.length : i, 0, tx);
  }else p.txs.push(tx);
  return tx;
}
// 未實現損益 %（市值相對成本）
function pnlPct(value, cost){ return cost > 0 ? (value - cost) / cost * 100 : null; }
function sortTxs(txs){ return txs.sort((a,b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0); } // 穩定排序：同日保留輸入順序

const STABLE_IDS = new Set(['tether','usd-coin','dai','first-digital-usd','true-usd','paypal-usd','binance-usd','ethena-usde']);

function addDays(date, n){ const d = new Date(date + 'T00:00:00'); d.setDate(d.getDate() + n); return localDateStr(d); }

// 某天的價格；當天沒有就往前找最多 7 天
function priceOnDate(prices, date){
  if(!prices) return null;
  for(let i = 0; i < 8; i++){ const v = prices[i ? addDays(date, -i) : date]; if(v) return v; }
  return null;
}

// 只買不賣：把新資金優先補給最低於目標的幣種（水位填補法），讓投入後的配置盡量接近目標
function calcContribution(rows, total, amount){
  const T = total + amount;
  const items = rows.filter(r=>(r.target || 0) > 0 && r.twd > 0).map(r=>({r, need: T * r.target / 100 - r.vTWD}));
  if(!items.length) return null;
  const fill = lv => items.reduce((s,i)=>s + Math.max(0, i.need - lv), 0);
  // 找水位 lv，使 Σ max(0, need - lv) = amount（fill 隨 lv 遞減，用二分搜尋）
  let lo = Math.min(...items.map(i=>i.need)) - amount, hi = Math.max(...items.map(i=>i.need));
  for(let k = 0; k < 100; k++){ const mid = (lo + hi) / 2; if(fill(mid) > amount) lo = mid; else hi = mid; }
  return items.map(i=>({r: i.r, add: Math.max(0, i.need - hi)})).map(x=>({
    ...x, qty: x.add / x.r.twd, after: (x.r.vTWD + x.add) / T * 100
  }));
}

function pruneHistoryByDays(history, days){
  if(!days) return history; // 0 = 全部
  const today = new Date();
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  cutoff.setDate(cutoff.getDate() - (days - 1));
  return history.filter(h => new Date(h.date + 'T00:00:00') >= cutoff);
}
// 移除值為 0（或無效）的紀錄：多半是抓價失敗時誤存的
function removeZeroHistory(history){ return history.filter(h => Number(h.value) > 0); }
function sanitizeHistory(h){
  if(!Array.isArray(h)) return [];
  return h.filter(x=>x && /^\d{4}-\d{2}-\d{2}$/.test(x.date) && Number(x.value) > 0)
          .map(x=>{
            const e = {date:x.date, value:Number(x.value)};
            if(Number(x.twd) > 0) e.twd = Number(x.twd);
            if(x.cost !== undefined && x.cost !== null && isFinite(Number(x.cost)) && Number(x.cost) >= 0) e.cost = Number(x.cost);
            if(x.est) e.est = true; // 從交易紀錄回推的
            return e;
          })
          .sort((a,b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

// 時間加權報酬：pts = [{date, v, fx}]（v 為檢視幣別），inflows = Map(日期 → 台幣淨投入)
// 每段報酬 r = V_t /（V_{t-1} + 這段期間的淨投入）− 1，假設資金在當天開始時進出；回傳每點的累計淨值指數（起點 = 1）
function twrIndex(pts, inflows, isTWD){
  const idx = [1];
  let flowDays = 0;
  const dates = [...inflows.keys()].sort();
  let k = 0;
  while(k < dates.length && dates[k] <= (pts[0] && pts[0].date)) k++; // 起點當天以前的進出已經在期初市值裡
  for(let i = 1; i < pts.length; i++){
    let f = 0;
    while(k < dates.length && dates[k] <= pts[i].date){ const a = inflows.get(dates[k++]); if(a){ f += a; flowDays++; } }
    if(!isTWD) f /= pts[i].fx;
    const base = pts[i - 1].v + f;
    const r = base > 0 && pts[i].v > 0 ? pts[i].v / base - 1 : 0;
    idx.push(idx[i - 1] * (1 + r));
  }
  return {idx, flowDays};
}
// 最大回撤：series = 數值陣列，回傳 {dd（負數）, peak, low}（索引）
function maxDrawdown(series){
  let pk = 0, dd = 0, peak = null, low = null;
  for(let i = 0; i < series.length; i++){
    if(series[i] > series[pk]) pk = i;
    const d = series[pk] > 0 ? (series[i] - series[pk]) / series[pk] : 0;
    if(d < dd){ dd = d; peak = pk; low = i; }
  }
  return {dd, peak, low};
}

const STABLE_SYMS = new Set(['USDT','USDC','USD','DAI','FDUSD','TUSD','PYUSD','BUSD','USDG','USDE']);
const isUsdQuote = q => /^USD/.test(q) || ['DAI','FDUSD','PYUSD','TUSD','BUSD'].includes(q); // 含 USDⓈ
const FX_HIST_MIN = '2024-03-02'; // 歷史匯率資料最早的日期

function parseCSV(text){
  const rows = [];
  let row = [], f = '', q = false;
  for(let i = 0; i < text.length; i++){
    const ch = text[i];
    if(q){
      if(ch === '"'){ if(text[i+1] === '"'){ f += '"'; i++; } else q = false; }
      else f += ch;
      continue;
    }
    if(ch === '"') q = true;
    else if(ch === ','){ row.push(f); f = ''; }
    else if(ch === '\n' || ch === '\r'){
      if(ch === '\r' && text[i+1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    }
    else f += ch;
  }
  if(f !== '' || row.length){ row.push(f); rows.push(row); }
  return rows;
}

const impNum = s => { const v = parseFloat(s); return isFinite(v) ? v : 0; };
// 回傳 {format, recs:[{src, time, date, sym, side, qty, priceUsd, feeUsd, kind}], sk, otherTypes}
function parseOkxCsv(name, text){
  const rows = parseCSV(text.replace(/\ufeff/g, ''));
  let hi = -1, fmt = null;
  for(let i = 0; i < Math.min(rows.length, 10); i++){
    const r = rows[i].map(c=>c.trim());
    if(r.includes('Trade ID')) throw new Error('這是「成交明細 Trade Details」，內容不完整，請改用「委託紀錄 Order History」或「交易帳單 Trading History」');
    if(r.includes('Order ID') && r.includes('Avg. Filled Price')){ hi = i; fmt = 'order'; break; }
    if(r.includes('Order id') && r.includes('Balance Change')){ hi = i; fmt = 'bill'; break; }
    if(r.slice(0, 5).join(',').toLowerCase() === 'date,currency,amount,txid,status'){ hi = i; fmt = 'max'; break; }
    if(r.includes('Date(UTC)') && (r.includes('Pair') || r.includes('Market'))){ hi = i; fmt = 'binance'; break; }
    if(r.includes('UTC_Time') && r.includes('Operation') && r.includes('Coin') && r.includes('Change')){ hi = i; fmt = 'bnstmt'; break; }
  }
  if(hi < 0){
    const e = new Error('看不出是哪種匯出檔（支援 OKX 的 Order History、Trading History、MAX 提領紀錄與 Binance 的成交紀錄、帳戶明細）');
    e.unknown = true; // 由介面改用自訂欄位對應
    throw e;
  }
  const h = rows[hi].map(c=>c.trim());
  const col = n => { const i = h.indexOf(n); if(i < 0) throw new Error(`缺少欄位「${n}」`); return i; };
  const optCol = n => h.indexOf(n);
  const data = rows.slice(hi + 1).filter(r=>r.length >= h.length - 1 && r.some(c=>c.trim()));
  const res = fmt === 'order' ? parseOkxOrders(data, col) : fmt === 'bill' ? parseOkxBill(data, col, optCol) :
              fmt === 'binance' ? parseBinanceTrades(data, h) : fmt === 'bnstmt' ? parseBinanceStatement(data, col) : parseMaxWithdrawals(data, col);
  res.format = fmt;
  return res;
}
function parseOkxOrders(data, col){
  const iId = col('Order ID'), iTime = col('Order Time'), iInst = col('Instrument'), iSym = col('Symbol'), iSide = col('Side'),
        iType = col('Order Type'), iOA = col('Order Amount'), iFil = col('Filled Amount'), iUnit = col('Amount Unit'),
        iAvg = col('Avg. Filled Price'), iFee = col('Fee'), iFeeU = col('Fee Unit');
  const recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0};
  for(const r of data){
    const filled = impNum(r[iFil]), price = impNum(r[iAvg]);
    if(!(filled > 0)) continue; // 未成交、已取消
    if(r[iInst].trim() !== 'Spot'){ sk.swap++; continue; }
    const [base, quote] = r[iSym].trim().toUpperCase().split('-');
    const side = r[iSide].trim().toLowerCase(), time = r[iTime].trim();
    if(!base || !quote || !r[iType].trim() || (side !== 'buy' && side !== 'sell') || !(price > 0) || !/^\d{4}-\d{2}-\d{2}/.test(time)){ sk.other++; continue; }
    if(!isUsdQuote(quote)){ sk.quote++; continue; }
    const unit = r[iUnit].trim().toUpperCase(), oa = impNum(r[iOA]);
    let gross = unit === quote ? filled / price : filled;
    // 以計價幣金額下的市價單：成交數量被四捨五入到小數 4 位，用「金額 ÷ 均價」還原
    if(unit !== quote && oa > 0 && oa !== filled && Math.abs(oa / price - filled) <= 1.0001e-4) gross = oa / price;
    const fee = Math.max(0, -impNum(r[iFee])), feeU = r[iFeeU].trim().toUpperCase();
    let feeBase = 0, feeUsd = 0;
    if(fee > 0){
      if(feeU === base){ feeBase = fee; feeUsd = fee * price; }
      else if(isUsdQuote(feeU)) feeUsd = fee;
      else sk.feeOther++;
    }
    // 買入的手續費從收到的幣扣、賣出要多付出被扣的幣
    const qty = +(side === 'buy' ? gross - feeBase : gross + feeBase).toPrecision(12);
    if(!(qty > 0)){ sk.other++; continue; }
    const feeQ = fee > 0 && feeU !== base && isUsdQuote(feeU) ? fee : 0;
    const quoteAmt = side === 'buy' ? -(gross * price + feeQ) : gross * price - feeQ; // 計價幣的增減
    recs.push({src: 'okx:' + r[iId].trim(), time, date: time.slice(0, 10), sym: base, side, qty, priceUsd: price, feeUsd, kind: 'trade', ex: 'OKX', quote, quoteAmt});
  }
  return {recs, sk, otherTypes: {}};
}
function parseOkxBill(data, col, optCol){
  const iId = col('id'), iOid = col('Order id'), iTime = col('Time'), iTT = col('Trade Type'), iSym = col('Symbol'),
        iAmt = col('Amount'), iFP = col('Filled Price'), iFee = col('Fee'), iFeeU = col('Fee Unit'),
        iBC = col('Balance Change'), iBU = col('Balance Unit');
  const iFPU = optCol('Filled_price-USD'), iFeeUsd = optCol('Fee-USD');
  const groups = new Map(), recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0}, otherTypes = {}, swapOrders = new Set();
  for(const r of data){
    const tt = r[iTT].trim(), time = r[iTime].trim();
    if(!/^\d{4}-\d{2}-\d{2}/.test(time)){ sk.other++; continue; }
    if(tt === 'Spot'){
      const k = r[iOid].trim();
      if(!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }else if(tt === 'Transfer'){
      const coin = r[iBU].trim().toUpperCase(), bc = impNum(r[iBC]);
      if(!coin || !bc) continue;
      recs.push({src: 'okx-bill:' + r[iId].trim(), time, date: time.slice(0, 10), sym: coin, side: bc > 0 ? 'in' : 'out',
                 qty: Math.abs(bc), priceUsd: 0, feeUsd: 0, kind: 'transfer', ex: 'OKX'});
    }else if(/swap|futures|option|margin/i.test(tt)) swapOrders.add(r[iOid].trim());
    else if(EARN_RE.test(tt) && impNum(r[iBC]) > 0 && r[iBU].trim()){
      // 理財利息、質押收益、空投等：零成本的「空投/質押收益」
      recs.push({src: 'okx-bill:' + r[iId].trim(), time, date: time.slice(0, 10), sym: r[iBU].trim().toUpperCase(), side: 'reward',
                 qty: impNum(r[iBC]), priceUsd: 0, feeUsd: 0, kind: 'reward', ex: 'OKX', label: tt});
    }
    else otherTypes[tt || '?'] = (otherTypes[tt || '?'] || 0) + 1;
  }
  sk.swap = swapOrders.size;
  for(const [oid, rows] of groups){
    const [base, quote] = rows[0][iSym].trim().toUpperCase().split('-');
    if(!base || !quote){ sk.other++; continue; }
    if(!isUsdQuote(quote)){ sk.quote++; continue; }
    let net = 0, amt = 0, val = 0, feeUsd = 0, qnet = 0, time = rows[0][iTime].trim();
    for(const r of rows){
      const t = r[iTime].trim(); if(t < time) time = t;
      const fp = (iFPU >= 0 && impNum(r[iFPU])) || impNum(r[iFP]);
      const bu = r[iBU].trim().toUpperCase();
      if(bu === quote) qnet += impNum(r[iBC]);
      if(bu === base){
        net += impNum(r[iBC]);
        const a = Math.abs(impNum(r[iAmt]));
        amt += a; val += a * fp;
      }
      // 手續費用原始數量 × 成交價（與成交價同一基準）；其他幣付的才用 Fee-USD
      const fr = Math.max(0, -impNum(r[iFee])), fu = r[iFeeU].trim().toUpperCase();
      if(fr){
        if(fu === base) feeUsd += fr * fp;
        else if(isUsdQuote(fu)) feeUsd += fr;
        else if(iFeeUsd >= 0 && impNum(r[iFeeUsd])) feeUsd += Math.abs(impNum(r[iFeeUsd]));
        else sk.feeOther++;
      }
    }
    const qty = +Math.abs(net).toPrecision(12);
    if(!(qty > 0) || !(amt > 0) || !(val > 0)){ sk.other++; continue; }
    recs.push({src: 'okx:' + oid, time, date: time.slice(0, 10), sym: base, side: net > 0 ? 'buy' : 'sell', qty, priceUsd: val / amt, feeUsd, kind: 'trade', ex: 'OKX', quote, quoteAmt: qnet});
  }
  return {recs, sk, otherTypes};
}

// MAX 提領紀錄（Date, Currency, Amount, Txid, Status）：只有出入金、沒有買賣。
// 方向由使用者決定（預設：從 MAX 提到這個投資組合 = 轉入），台幣出金略過。
function parseMaxWithdrawals(data, col){
  const iDate = col('Date'), iCur = col('Currency'), iAmt = col('Amount'), iTx = col('Txid'), iSt = col('Status');
  const recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0};
  for(const r of data){
    const st = r[iSt].trim().toLowerCase(), cur = r[iCur].trim().toUpperCase(), qty = impNum(r[iAmt]), time = r[iDate].trim();
    if(st && st !== 'done'){ sk.other++; continue; }
    if(cur === 'TWD'){ sk.fiat++; continue; }
    if(!cur || !(qty > 0) || !/^\d{4}-\d{2}-\d{2}/.test(time)){ sk.other++; continue; }
    const txid = r[iTx].trim();
    recs.push({src: 'max:' + (txid || `${time}|${cur}|${qty}`), time: time.slice(0, 19), date: time.slice(0, 10), sym: cur,
               side: 'in', qty, priceUsd: 0, feeUsd: 0, kind: 'max', ex: 'MAX'});
  }
  return {recs, sk, otherTypes: {}};
}
// Binance 現貨成交紀錄（Trade History）：
//  新版 Date(UTC), Pair, Side, Price, Executed, Amount, Fee（數量欄位帶單位，例如 0.001BTC）
//  舊版 Date(UTC), Market, Type, Price, Amount, Total, Fee, Fee Coin
// 時間是 UTC，轉成本地時間；沒有訂單編號，用內容組出來源代碼去除重複。
const BN_QUOTES = ['FDUSD','USDT','USDC','TUSD','BUSD','DAI','USD'];
// 「0.001BTC」→ [0.001, 'BTC']；hint 是交易對拆出來的代號（處理 1INCH 這種開頭是數字的代號）
function splitUnit(v, hint){
  const x = String(v || '').trim().replace(/,/g, '');
  if(hint && x.toUpperCase().endsWith(hint)) return [parseFloat(x.slice(0, -hint.length)), hint];
  const m = x.match(/^(-?[\d.]+)\s*([A-Za-z][A-Za-z0-9]*)?$/);
  return m ? [parseFloat(m[1]), (m[2] || '').toUpperCase()] : [NaN, ''];
}
// 非美元的常見計價幣：拆得出來才會正確歸到「非美元計價」略過（舊版匯出檔的數量沒有單位可以判斷）
const BN_OTHER_QUOTES = ['BTC','ETH','BNB','EUR','TRY','BRL','JPY','GBP','AUD','TWD','XRP','DOGE','SOL'];
function splitPair(pair){
  const x = String(pair || '').toUpperCase().replace(/[-_/\s]/g, '');
  for(const q of [...BN_QUOTES, ...BN_OTHER_QUOTES]) if(x.endsWith(q) && x.length > q.length) return [x.slice(0, -q.length), q];
  return [x, ''];
}
function utcToLocal(s){
  let x = String(s).trim();
  if(/^\d{2}-\d{2}-\d{2}[ T]/.test(x)) x = '20' + x; // 兩位數年份
  const d = new Date(x.replace(' ', 'T') + 'Z');
  if(isNaN(d)) return null;
  const z = n => String(n).padStart(2, '0');
  return `${localDateStr(d)} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}
function parseBinanceTrades(data, h){
  const ix = n => h.indexOf(n);
  const iDate = ix('Date(UTC)'), iPair = ix('Pair') >= 0 ? ix('Pair') : ix('Market'), iSide = ix('Side') >= 0 ? ix('Side') : ix('Type'),
        iExec = ix('Executed'), iAmt = ix('Amount'), iTotal = ix('Total'), iFee = ix('Fee'), iFeeCoin = ix('Fee Coin');
  if(iSide < 0 || iAmt < 0 || (iExec < 0 && iTotal < 0)) throw new Error('Binance 檔案缺少必要欄位');
  const recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0}, seenKey = {};
  for(const r of data){
    const time = utcToLocal(r[iDate]), side = String(r[iSide]).trim().toLowerCase();
    let [base, quote] = splitPair(r[iPair]);
    let qty, quoteTotal;
    if(iExec >= 0){
      const [q, qu] = splitUnit(r[iExec], base), [a, au] = splitUnit(r[iAmt], quote);
      qty = q; quoteTotal = a;
      if(qu) base = qu;
      if(au) quote = au;
    }else{ qty = parseFloat(r[iAmt]); quoteTotal = parseFloat(r[iTotal]); }
    if(!time || (side !== 'buy' && side !== 'sell') || !(qty > 0) || !(quoteTotal > 0) || !base || !quote){ sk.other++; continue; }
    if(!isUsdQuote(quote)){ sk.quote++; continue; }
    let fee, feeU;
    if(iFeeCoin >= 0){ fee = parseFloat(r[iFee]); feeU = String(r[iFeeCoin]).trim().toUpperCase(); }
    else [fee, feeU] = splitUnit(r[iFee], [base, quote, 'BNB'].find(u=>String(r[iFee]).toUpperCase().trim().endsWith(u)));
    if(!(fee > 0)) fee = 0;
    const price = quoteTotal / qty;
    let feeBase = 0, feeUsd = 0, feeQ = 0;
    if(fee > 0){
      if(feeU === base){ feeBase = fee; feeUsd = fee * price; }
      else if(isUsdQuote(feeU)){ feeUsd = fee; feeQ = fee; }
      else sk.feeOther++; // 例如用 BNB 付手續費
    }
    const net = +(side === 'buy' ? qty - feeBase : qty + feeBase).toPrecision(12);
    if(!(net > 0)){ sk.other++; continue; }
    const key = [r[iDate], r[iPair], side, r[iExec >= 0 ? iExec : iAmt], quoteTotal].join('|').trim();
    seenKey[key] = (seenKey[key] || 0) + 1; // 同一秒、同內容的多筆成交
    recs.push({src: 'binance:' + key + '#' + seenKey[key], time, date: time.slice(0, 10), sym: base, side, qty: net, priceUsd: price, feeUsd,
               kind: 'trade', ex: 'Binance', quote, quoteAmt: side === 'buy' ? -(quoteTotal + feeQ) : quoteTotal - feeQ});
  }
  return {recs, sk, otherTypes: {}};
}
// 收益類（理財利息、質押、空投、返佣…）；申購、贖回只是帳戶間搬移，不算
const EARN_RE = /interest|reward|distribution|airdrop|staking|launchpool|launchpad|megadrop|hodler|rebate|commission|kickback|bonus|cashback|dividend|收益|利息|空投|質押|獎勵|返佣/i;
const EARN_INTERNAL_RE = /subscription|redemption|redeem|purchase|subscribe|transfer|申購|贖回|劃轉/i;
const FIAT_SYMS = new Set(['TWD','USD','EUR','JPY','GBP','AUD','KRW','HKD','SGD','CNY','TRY','BRL','RUB','NGN','UAH','IDR','VND','PHP','INR','ARS','MXN','ZAR','PLN','CAD','CHF']);
// Binance 帳戶明細（Transaction History）：User_ID, UTC_Time, Account, Operation, Coin, Change, Remark
// 收益 → 空投/質押收益；充值/提領 → 資金劃轉（選了才匯入）；買賣請用成交紀錄；理財申購/贖回等內部搬移略過
function parseBinanceStatement(data, col){
  const iTime = col('UTC_Time'), iAcc = col('Account'), iOp = col('Operation'), iCoin = col('Coin'), iCh = col('Change');
  const recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0, internal:0, trade:0}, otherTypes = {}, seenKey = {};
  for(const r of data){
    const op = String(r[iOp] || '').trim(), coin = String(r[iCoin] || '').trim().toUpperCase(), ch = impNum(r[iCh]);
    const time = utcToLocal(r[iTime]);
    if(!time || !coin || !ch){ sk.other++; continue; }
    let kind = null, side = null;
    if(/^(deposit|withdraw|withdrawal)$/i.test(op)){ kind = 'transfer'; side = ch > 0 ? 'in' : 'out'; }
    else if(EARN_INTERNAL_RE.test(op)){ sk.internal++; continue; }
    else if(EARN_RE.test(op)){ if(ch < 0){ sk.internal++; continue; } kind = 'reward'; side = 'reward'; }
    else if(/buy|sell|transaction|trade|fee|convert|exchange|otc|spend|revenue|sold/i.test(op)){ sk.trade++; continue; }
    else { otherTypes[op || '?'] = (otherTypes[op || '?'] || 0) + 1; continue; }
    if(FIAT_SYMS.has(coin)){ sk.fiat++; continue; }
    const key = [r[iTime], r[iAcc], op, coin, r[iCh]].map(x=>String(x).trim()).join('|');
    seenKey[key] = (seenKey[key] || 0) + 1;
    recs.push({src: 'bnstmt:' + key + '#' + seenKey[key], time, date: time.slice(0, 10), sym: coin, side, qty: Math.abs(ch),
               priceUsd: 0, feeUsd: 0, kind, ex: 'Binance', label: op});
  }
  return {recs, sk, otherTypes};
}
const IMP_FMT_LABEL = {bill: 'OKX 交易帳單', order: 'OKX 委託紀錄', max: 'MAX 提領紀錄', binance: 'Binance 成交紀錄', bnstmt: 'Binance 帳戶明細', generic: '自訂欄位 CSV'};

/* ================= 通用 CSV（自訂欄位對應） ================= */
// 欄位：date 日期時間、side 類型（或 sideFixed 固定類型）、sym 幣種代號（或 pair 交易對）、qty 數量、price 單價（或 total 總額）、fee 手續費
// cur：金額幣別 USD（含 USDT 等穩定幣）或 TWD；feeIn：手續費單位 quote（同金額幣別）或 base（以幣計）；utc：時間是 UTC
const GENERIC_FIELDS = ['date', 'side', 'sym', 'pair', 'qty', 'price', 'total', 'feeCur', 'fee'];
const GENERIC_GUESS = {
  date: /^(date|time|datetime|timestamp|created|日期|時間|成交時間|交易時間)/i,
  side: /^(side|type|direction|action|operation|類型|方向|買賣|交易類型)/i,
  sym: /^(symbol|coin|currency|asset|token|幣|幣種|代號|資產)/i,
  pair: /^(pair|market|instrument|交易對|市場)/i,
  qty: /^(qty|quantity|amount|size|volume|executed|filled|數量|成交數量)/i,
  price: /^(price|rate|avg|單價|價格|成交價|成交均價)/i,
  total: /^(total|value|cost|funds|notional|總額|金額|成交金額|總價)/i,
  feeCur: /^(fee ?(currency|coin|asset|unit)|commission ?asset|手續費(幣種|幣別|單位))/i,
  fee: /^(fee|commission|手續費)/i
};
// 常見交易所的預設欄位（依公開資料整理，沒有實際檔案驗證：套用後仍會顯示預覽讓使用者確認）
const GENERIC_PRESETS = [
  {name: 'Bybit 現貨成交紀錄', need: ['Spot Pairs', 'Direction', 'Filled Price', 'Filled Quantity'],
   map: {date: 'Timestamp (UTC)', side: 'Direction', pair: 'Spot Pairs', qty: 'Filled Quantity', price: 'Filled Price', total: 'Filled Value', fee: 'Fees', feeCur: 'Fee Currency', utc: true}},
  {name: 'Bitget 現貨成交紀錄', need: ['Trading pair', 'Direction', 'Price', 'Amount'],
   map: {date: 'Date', side: 'Direction', pair: 'Trading pair', qty: 'Amount', price: 'Price', total: 'Total', fee: 'Fee', feeCur: 'Fee coin'}},
  {name: 'Pionex 成交紀錄', need: ['symbol', 'side', 'price', 'amount'],
   map: {date: 'date(UTC+0)', side: 'side', pair: 'symbol', qty: 'amount', price: 'price', fee: 'fee', feeCur: 'fee_coin', utc: true}},
  {name: 'MAX 成交紀錄', need: ['市場', '方向', '價格', '數量'],
   map: {date: '成交時間', side: '方向', pair: '市場', qty: '數量', price: '價格', total: '總額', fee: '手續費', feeCur: '手續費幣種'}},
  {name: 'BitoPro 成交紀錄', need: ['交易對', '動作', '成交價格', '成交數量'],
   map: {date: '時間', side: '動作', pair: '交易對', qty: '成交數量', price: '成交價格', fee: '手續費', feeCur: '手續費幣種'}}
];
// 依標題猜欄位：每個欄位用第一個符合的標題
// rows（可省略）：用前幾列資料判斷交易對是不是台幣計價
function guessGenericMap(header, rows = []){
  const m = guessGenericCols(header);
  if(m.pair && rows.length){
    const i = header.indexOf(m.pair), qs = rows.slice(0, 50).map(r=>splitPair(String(r[i] || ''))[1]).filter(Boolean);
    if(qs.length && qs.filter(q=>q === 'TWD').length > qs.length / 2) m.cur = 'TWD';
  }
  return m;
}
function guessGenericCols(header){
  const hs = header.map(x=>String(x).trim()), lower = hs.map(x=>x.toLowerCase());
  const has = n => lower.includes(n.toLowerCase()), real = n => hs[lower.indexOf(n.toLowerCase())];
  const preset = GENERIC_PRESETS.find(p=>p.need.every(has));
  if(preset){
    const m = {cur: 'USD', feeIn: 'quote', utc: !!preset.map.utc, sideFixed: '', preset: preset.name};
    for(const f of GENERIC_FIELDS) if(preset.map[f] && has(preset.map[f])) m[f] = real(preset.map[f]);
    if(!m.date){ const d = hs.find(x=>GENERIC_GUESS.date.test(x)); if(d) m.date = d; } // 時間欄名稱不同時用猜的
    return m;
  }
  const m = {cur: 'USD', feeIn: 'quote', utc: false, sideFixed: ''}, used = new Set();
  for(const f of GENERIC_FIELDS){
    const h = header.find(x=>!used.has(x) && GENERIC_GUESS[f].test(String(x).trim()));
    if(h !== undefined){ m[f] = h; used.add(h); }
  }
  if(m.sym && m.pair) delete m.pair; // 兩個都猜到時用幣種欄
  if(header.some(x=>/twd|台幣|新台幣/i.test(x))) m.cur = 'TWD';
  if(header.some(x=>/utc/i.test(x))) m.utc = true;
  return m;
}
function genericSide(v){
  const x = String(v || '').trim().toLowerCase();
  if(!x) return null;
  if(/reward|earn|stak|interest|airdrop|distribution|bonus|收益|利息|空投|質押|獎勵/.test(x)) return 'reward';
  if(/withdraw|send|transfer.?out|提領|提幣|轉出|^out$/.test(x)) return 'out';
  if(/deposit|receive|transfer.?in|入金|充值|轉入|^in$/.test(x)) return 'in';
  if(/sell|^s$|ask|賣/.test(x)) return 'sell';
  if(/buy|^b$|bid|買/.test(x)) return 'buy';
  return null;
}
// 日期：2024-01-02 03:04:05、2024/1/2 3:04、Unix 秒或毫秒；utc = true 時轉成本地時間
function genericTime(v, utc){
  const x = String(v || '').trim();
  if(/^\d{10}(\d{3})?(\.\d+)?$/.test(x)){
    const d = new Date(x.length >= 13 ? Number(x) : Number(x) * 1000), z = n => String(n).padStart(2, '0');
    return isNaN(d) ? null : `${localDateStr(d)} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
  }
  const m = x.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if(!m) return null;
  const z = n => String(n || 0).padStart(2, '0');
  const s = `${m[1]}-${z(m[2])}-${z(m[3])} ${z(m[4])}:${z(m[5])}:${z(m[6])}`;
  return utc ? utcToLocal(s) : s;
}
// rows：標題列之後的資料列；header：標題；map：欄位 → 標題名稱
function parseGenericCsv(header, rows, map){
  const idx = f => map[f] ? header.indexOf(map[f]) : -1;
  const I = {}; for(const f of GENERIC_FIELDS) I[f] = idx(f);
  if(I.date < 0) throw new Error('請選擇「日期」欄位');
  if(I.qty < 0) throw new Error('請選擇「數量」欄位');
  if(I.sym < 0 && I.pair < 0) throw new Error('請選擇「幣種」或「交易對」欄位');
  if(I.side < 0 && !map.sideFixed) throw new Error('請選擇「類型」欄位，或指定全部都是同一種類型');
  const recs = [], sk = {swap:0, quote:0, other:0, feeOther:0, fiat:0}, otherTypes = {}, seen = {};
  const twd = map.cur === 'TWD';
  for(const r of rows){
    const cell = i => i >= 0 ? String(r[i] || '').trim() : '';
    const time = genericTime(cell(I.date), !!map.utc);
    const sideRaw = I.side >= 0 ? cell(I.side) : map.sideFixed;
    const side = I.side >= 0 ? genericSide(sideRaw) : map.sideFixed;
    let sym, quote = '';
    if(I.sym >= 0) sym = cell(I.sym).toUpperCase();
    else [sym, quote] = splitPair(cell(I.pair));
    sym = sym.replace(/[^A-Z0-9]/g, '');
    // 交易對的計價幣要和選的金額幣別一致（例如 ETH/BTC 不能當美元）
    if(quote && !(twd ? quote === 'TWD' : isUsdQuote(quote))){ sk.quote++; continue; }
    const qty = Math.abs(impNum(cell(I.qty).replace(/,/g, '')));
    if(!time || !sym || !(qty > 0)){ sk.other++; continue; }
    if(!side){ otherTypes[sideRaw || '(空白)'] = (otherTypes[sideRaw || '(空白)'] || 0) + 1; continue; }
    if(FIAT_SYMS.has(sym)){ sk.fiat++; continue; }
    let price = I.price >= 0 ? Math.abs(impNum(cell(I.price).replace(/,/g, ''))) : 0;
    if(!(price > 0) && I.total >= 0) price = Math.abs(impNum(cell(I.total).replace(/,/g, ''))) / qty;
    if((side === 'buy' || side === 'sell') && !(price > 0)){ sk.other++; continue; }
    let fee = I.fee >= 0 ? Math.abs(impNum(cell(I.fee).replace(/,/g, ''))) : 0;
    const fc = I.feeCur >= 0 ? cell(I.feeCur).toUpperCase() : '';
    if(fc){ // 有手續費幣種欄：以幣計就換成金額，其他幣（如 BNB、點數）不計
      if(fc === sym) fee *= price;
      else if(!(twd ? fc === 'TWD' : isUsdQuote(fc))){ if(fee > 0) sk.feeOther++; fee = 0; }
    }else if(map.feeIn === 'base') fee *= price;
    const key = r.join('\u0001'); seen[key] = (seen[key] || 0) + 1; // 完全相同的列用出現次數區分
    recs.push({src: 'csv:' + key.slice(0, 300) + '#' + seen[key], time, date: time.slice(0, 10), sym, side, qty,
               priceUsd: price, feeUsd: side === 'buy' || side === 'sell' || side === 'in' ? fee : 0, twd,
               kind: side === 'in' || side === 'out' ? 'transfer' : side === 'reward' ? 'reward' : undefined, ex: map.preset ? map.preset.split(' ')[0] : 'CSV'});
  }
  return {recs, sk, otherTypes};
}
// 找標題列：前 10 列裡第一個至少 3 個非空欄位的列
function genericHeaderRow(rows){
  for(let i = 0; i < Math.min(rows.length, 10); i++) if(rows[i].filter(c=>String(c).trim()).length >= 3) return i;
  return -1;
}

function csvCell(v){
  if(v === null || v === undefined) return '';
  if(typeof v === 'number') return isFinite(v) ? String(v) : '';
  let s = String(v);
  if(/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 避免 Excel 把文字當公式執行
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const r2 = v => v === null || v === undefined ? null : Math.round(v * 100) / 100;
const r8 = v => v === null || v === undefined ? null : +Number(v).toPrecision(12);


/* ================= 台灣報稅輔助 ================= */
// 個人出售虛擬貨幣的所得一般視為「財產交易所得」：
//  - 境外（海外交易所）→ 海外所得，全戶全年合計達 100 萬才計入基本所得額（最低稅負制），同年度的海外財產交易損失可以互抵
//  - 境內（台灣交易所）→ 併入綜合所得稅申報
// 下面只是整理數字的工具，門檻、免稅額、稅率都可以改，請以財政部最新規定為準。
const TAX_DEFAULTS = {threshold: 1000000, exemption: 7500000, rate: 0.2};
const TAX_REGIONS = {overseas: '境外（海外交易所／錢包）', domestic: '境內（台灣交易所）'};
// items = [{pf: {name, region}, stats: {幣種: txStat}}] → 指定年度的處分明細與依境內外的彙總
function taxYearReport(items, year){
  const rows = [], sum = {};
  const rewards = [];
  for(const r of Object.keys(TAX_REGIONS)) sum[r] = {count: 0, proceeds: 0, cost: 0, fee: 0, gain: 0, loss: 0, net: 0, income: 0, rewards: 0, noValue: 0};
  for(const {pf, stats} of items){
    const region = TAX_REGIONS[pf.region] ? pf.region : 'overseas';
    for(const [coin, s] of Object.entries(stats)){
      // 收益（質押、利息、空投）：取得時市價視為收益所得
      for(const x of s.rewards || []){
        if(x.date.slice(0, 4) !== String(year)) continue;
        const a = sum[region];
        a.rewards++;
        if(x.value > 0) a.income += x.value; else a.noValue++;
        rewards.push({pf: pf.name, region, coin, ...x});
      }
      for(const x of s.sales){
        if(x.date.slice(0, 4) !== String(year)) continue;
        rows.push({pf: pf.name, region, coin, ...x});
        const a = sum[region];
        a.count++; a.proceeds += x.proceeds; a.cost += x.cost; a.fee += x.fee; a.net += x.realized;
        if(x.realized >= 0) a.gain += x.realized; else a.loss -= x.realized;
      }
    }
  }
  const byDate = (a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  rows.sort(byDate); rewards.sort(byDate);
  return {rows, sum, rewards};
}
// 有處分紀錄的年度（新到舊）
function taxYears(items){
  const ys = new Set();
  for(const {stats} of items) for(const s of Object.values(stats)){
    for(const x of s.sales) ys.add(x.date.slice(0, 4));
    for(const x of s.rewards || []) ys.add(x.date.slice(0, 4));
  }
  return [...ys].sort().reverse();
}
// 最低稅負制試算：overseasNet = 全戶海外所得（虧損以 0 計）；netIncome = 綜合所得淨額；regularTax = 一般所得稅額
function amtEstimate({overseasNet = 0, netIncome = 0, regularTax = 0, threshold = TAX_DEFAULTS.threshold, exemption = TAX_DEFAULTS.exemption, rate = TAX_DEFAULTS.rate} = {}){
  const overseas = Math.max(0, overseasNet);
  const included = overseas >= threshold ? overseas : 0;
  const basic = Math.max(0, netIncome) + included;
  const basicTax = Math.max(0, (basic - exemption) * rate);
  return {overseas, included, basic, basicTax, due: Math.max(0, basicTax - Math.max(0, regularTax))};
}

/* ================= 年度報表 ================= */
// items：[{txs}]（所有投資組合）。回傳每個幣的年末數量／成本（依交易推算）、當年投入、賣出收入、已實現損益、手續費與收益所得
function annualSummary(items, year, method, rb){
  const y = String(year), start = `${y}-01-01`, end = `${y}-12-31`, coins = {};
  for(const {txs} of items){
    const full = calcTxs(txs, method, rb), endS = calcTxs(txs.filter(t=>t.date <= end), method, rb);
    for(const id of new Set([...Object.keys(full), ...Object.keys(endS)])){
      const c = coins[id] || (coins[id] = {coin: id, endQty: 0, endCost: 0, invested: 0, proceeds: 0, sells: 0, realized: 0, fee: 0, income: 0, txCount: 0});
      if(endS[id]){ c.endQty += endS[id].qty; c.endCost += endS[id].cost; }
      const s = full[id];
      if(!s) continue;
      const yr = s.years[y];
      if(yr){ c.proceeds += yr.proceeds; c.sells += yr.sells; c.realized += yr.realized; c.fee += yr.fee; c.income += yr.income || 0; }
      for(const [d, v] of s.flows) if(d >= start && d <= end && v < 0) c.invested -= v;
    }
    for(const t of txs) if(t.date >= start && t.date <= end && coins[t.coin]) coins[t.coin].txCount++;
  }
  const list = Object.values(coins).filter(c=>c.txCount || c.endQty > 1e-12).sort((a, b)=>b.endCost - a.endCost || b.invested - a.invested);
  const total = {endCost: 0, invested: 0, proceeds: 0, sells: 0, realized: 0, fee: 0, income: 0, txCount: 0};
  for(const c of list) for(const k in total) total[k] += c[k];
  return {coins: list, total};
}
// 某一年的期初／期末資產（歷史走勢）：期初用前一年最後一筆（沒有就用當年第一筆）
function yearValuePoints(history, year){
  const y = String(year);
  const prev = history.filter(h=>h.date < `${y}-01-01`), cur = history.filter(h=>h.date.slice(0, 4) === y);
  if(!cur.length) return null;
  return {start: prev.length ? prev[prev.length - 1] : cur[0], end: cur[cur.length - 1], pts: [...(prev.length ? [prev[prev.length - 1]] : []), ...cur]};
}

/* ================= 目標試算 ================= */
// 每月月底投入 monthly，年報酬 r（小數）以月複利計：回傳達到 target 需要的月數（0 = 已達成；超過 maxMonths 回傳 null）
function goalMonths(start, monthly, r, target, maxMonths = 1200){
  if(start >= target) return 0;
  const g = Math.pow(1 + r, 1 / 12);
  let v = start;
  for(let m = 1; m <= maxMonths; m++){ v = v * g + monthly; if(v >= target) return m; }
  return null;
}
function mulberry32(seed){
  return ()=>{ seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
// 蒙地卡羅：每月報酬為對數常態（中位數年報酬 r、年化波動 sigma），月底投入 monthly
// 回傳每月的 10／50／90 百分位、到第 m 個月為止達成目標的機率 hit[m]、達成時間的中位數（月，達不到一半回傳 null）
function goalMonteCarlo({start, monthly, r, sigma, target, months, paths = 1000, seed = 1}){
  const rand = mulberry32(seed), mu = Math.log(1 + r) / 12, sd = sigma / Math.sqrt(12);
  const vals = Array.from({length: months + 1}, ()=>new Float64Array(paths));
  const firstHit = new Int32Array(paths).fill(-1);
  for(let p = 0; p < paths; p++){
    let v = start;
    vals[0][p] = v;
    if(v >= target) firstHit[p] = 0;
    for(let m = 1; m <= months; m++){
      const u1 = Math.max(rand(), 1e-12), u2 = rand();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = v * Math.exp(mu + sd * z) + monthly;
      vals[m][p] = v;
      if(firstHit[p] < 0 && v >= target) firstHit[p] = m;
    }
  }
  const q = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(f * arr.length))];
  const pctl = vals.map((a, m)=>{ const s = Float64Array.from(a).sort(); return {m, p10: q(s, .1), p50: q(s, .5), p90: q(s, .9)}; });
  const hit = [];
  for(let m = 0; m <= months; m++){ let n = 0; for(let p = 0; p < paths; p++) if(firstHit[p] >= 0 && firstHit[p] <= m) n++; hit.push(n / paths); }
  const medianHit = hit.findIndex(h=>h >= .5);
  return {pctl, hit, medianHit: medianHit < 0 ? null : medianHit};
}

/* ================= 標籤（策略分類） ================= */
// items = [{txs, stats}] → [{tag, count, invested, proceeds, realized, sells}]；沒有標籤的歸在 ''
function tagReport(items){
  const by = new Map();
  const get = tag => by.get(tag) || by.set(tag, {tag, count: 0, invested: 0, proceeds: 0, realized: 0, sells: 0}).get(tag);
  for(const {txs, stats} of items){
    for(const t of txs){
      const a = get(t.tag || '');
      a.count++;
      if(t.type === 'buy' || t.type === 'in') a.invested += t.qty * t.price + t.fee;
    }
    for(const s of Object.values(stats)) for(const x of s.sales){
      const a = get(x.tag || '');
      a.realized += x.realized;
      if(x.type === 'sell'){ a.sells++; a.proceeds += x.proceeds - x.fee; }
    }
  }
  return [...by.values()].sort((a, b)=>(a.tag === '') - (b.tag === '') || b.count - a.count || a.tag.localeCompare(b.tag));
}

/* ================= 風險指標 ================= */
// 每日報酬：vals[i] / vals[i-1] − 1（前一天 ≤ 0 的略過）
function dailyReturns(vals){
  const out = [];
  for(let i = 1; i < vals.length; i++) if(vals[i - 1] > 0 && vals[i] > 0) out.push(vals[i] / vals[i - 1] - 1);
  return out;
}
const mean = a => a.length ? a.reduce((s, x)=>s + x, 0) / a.length : 0;
function stdev(a){ if(a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x)=>s + (x - m) ** 2, 0) / (a.length - 1)); }
// 年化：加密貨幣 365 天都在交易；rf = 年化無風險利率（小數）
function riskStats(rets, rf = 0, periods = 365){
  const n = rets.length;
  if(n < 2) return null;
  const m = mean(rets), sd = stdev(rets);
  const down = Math.sqrt(rets.reduce((s, x)=>s + Math.min(0, x) ** 2, 0) / n);
  const growth = rets.reduce((g, x)=>g * (1 + x), 1);
  const annRet = Math.pow(growth, periods / n) - 1;
  const vol = sd * Math.sqrt(periods);
  const excess = m * periods - rf;
  return {n, mean: m, vol, annRet, total: growth - 1,
          sharpe: vol > 0 ? excess / vol : null,
          sortino: down > 0 ? excess / (down * Math.sqrt(periods)) : null,
          best: Math.max(...rets), worst: Math.min(...rets)};
}
function correlation(a, b){
  const n = Math.min(a.length, b.length);
  if(n < 3) return null;
  const ma = mean(a.slice(0, n)), mb = mean(b.slice(0, n));
  let sab = 0, saa = 0, sbb = 0;
  for(let i = 0; i < n; i++){ const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
}
// beta：資產報酬對市場（例如 BTC）報酬的敏感度
function beta(r, rm){
  const n = Math.min(r.length, rm.length);
  if(n < 3) return null;
  const a = r.slice(0, n), b = rm.slice(0, n), ma = mean(a), mb = mean(b);
  let cov = 0, v = 0;
  for(let i = 0; i < n; i++){ cov += (a[i] - ma) * (b[i] - mb); v += (b[i] - mb) ** 2; }
  return v > 0 ? cov / v : null;
}
// px = {id: {日期: 價格}}：只取每個幣都有價格的日子，回傳 {dates, rets: {id: [每日報酬]}}
function alignedReturns(px, dates){
  const ids = Object.keys(px);
  const ok = dates.filter(d=>ids.every(id=>px[id][d] > 0));
  const rets = {};
  for(const id of ids) rets[id] = dailyReturns(ok.map(d=>px[id][d]));
  return {dates: ok, rets};
}

/* ================= 再平衡回測 ================= */
// px = {id: {日期: 價格}}、dates = 依序的日期、weights = {id: 比例（合計 1）}
// opts.mode：none 買入持有、monthly／quarterly／yearly 定期、threshold 任一幣偏離超過 opts.threshold（小數）時
// opts.feeRate：每次再平衡買賣金額的手續費率。缺價格的日子沿用前一天價格；從每個幣都有價格的第一天開始。
function backtestRebalance(px, dates, weights, opts = {}){
  const ids = Object.keys(weights).filter(id=>weights[id] > 0);
  const wsum = ids.reduce((s, id)=>s + weights[id], 0);
  if(!ids.length || !(wsum > 0)) return null;
  const w = Object.fromEntries(ids.map(id=>[id, weights[id] / wsum]));
  const start = dates.findIndex(d=>ids.every(id=>px[id] && px[id][d] > 0));
  if(start < 0) return null;
  const mode = opts.mode || 'none', feeRate = opts.feeRate || 0, th = opts.threshold || 0.05, v0 = opts.initial || 100;
  const last = {};
  for(const id of ids) last[id] = px[id][dates[start]];
  const units = {};
  for(const id of ids) units[id] = v0 * w[id] / last[id];
  const period = d => mode === 'monthly' ? d.slice(0, 7) : mode === 'quarterly' ? d.slice(0, 4) + 'Q' + Math.floor((Number(d.slice(5, 7)) - 1) / 3) : d.slice(0, 4);
  const out = [], outDates = [];
  let rebalances = 0, fees = 0, prevKey = period(dates[start]);
  for(let i = start; i < dates.length; i++){
    const d = dates[i];
    for(const id of ids){ const p = px[id][d]; if(p > 0) last[id] = p; }
    let v = ids.reduce((s, id)=>s + units[id] * last[id], 0);
    if(i > start && mode !== 'none'){
      let go = false;
      if(mode === 'threshold') go = ids.some(id=>Math.abs(units[id] * last[id] / v - w[id]) > th);
      else{ const k = period(d); go = k !== prevKey; prevKey = k; }
      if(go){
        const traded = ids.reduce((s, id)=>s + Math.abs(v * w[id] - units[id] * last[id]), 0);
        const fee = traded * feeRate;
        v -= fee; fees += fee; rebalances++;
        for(const id of ids) units[id] = v * w[id] / last[id];
      }
    }
    out.push(v); outDates.push(d);
  }
  return {dates: outDates, values: out, rebalances, fees, final: out[out.length - 1], initial: v0};
}

/* ================= 定期定額排程 ================= */
// plan = {id, pfId, coin, amount（每期台幣）, day（每月幾號，1–28）, feePct, active, lastDone:'YYYY-MM', start:'YYYY-MM-DD'}
// 其他週期另外有 freq：
//   沒有 freq            每月 day 號（舊格式，lastDone 記到月）
//   freq:'month', days   每月多個日期或 29–31 號（超過當月天數就用月底）
//   freq:'week', wd, every  每 every 週的星期 wd（0 = 週日），從開始日期之後的第一個星期 wd 起算
//   freq:'day', every    從開始日期起每 every 天
// 這三種的 lastDone 記到日（YYYY-MM-DD）。worker/crypto-pie-worker.mjs 有同一份邏輯，要一起改。
const DCA_WD = '日一二三四五六';
const dcaSimple = plan => !plan.freq;
const dcaMark = (plan, date) => dcaSimple(plan) ? date.slice(0, 7) : date; // 記到哪一期（寫進 lastDone）
const dayNum = d => Date.parse(d + 'T00:00:00Z') / 864e5;
const numDay = n => new Date(n * 864e5).toISOString().slice(0, 10);
function dcaDayOf(plan, ym){ return `${ym}-${String(Math.min(28, Math.max(1, Math.round(Number(plan.day) || 1)))).padStart(2, '0')}`; }
function nextYm(ym){ const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; }
// from ～ to（含）之間、開始日期以後的扣款日（有 freq 的排程用）
function dcaOccur(plan, from, to){
  if(plan.start && plan.start > from) from = plan.start;
  const out = [];
  if(plan.freq === 'month'){
    for(let ym = from.slice(0, 7); ym <= to.slice(0, 7); ym = nextYm(ym)){
      const last = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0)).getUTCDate();
      for(const d of new Set((plan.days || []).map(x=>Math.min(x, last)))){ const k = `${ym}-${String(d).padStart(2, '0')}`; if(k >= from && k <= to) out.push(k); }
    }
    return out.sort();
  }
  let a = dayNum(plan.start || '2024-01-01');
  const step = (plan.freq === 'week' ? 7 : 1) * Math.max(1, plan.every || 1);
  if(plan.freq === 'week') a += (((plan.wd || 0) - new Date(a * 864e5).getUTCDay()) % 7 + 7) % 7;
  const f = dayNum(from), t = dayNum(to);
  for(let n = f <= a ? a : a + Math.ceil((f - a) / step) * step; n <= t; n += step) out.push(numDay(n));
  return out;
}
// 有 freq 的排程：今天以前（含）還沒處理的扣款日，最多往回看 3 年
function dcaPending(plan, today){
  if(!plan || !plan.active || !(plan.amount > 0)) return [];
  const done = plan.lastDone ? (plan.lastDone.length === 7 ? plan.lastDone + '-31' : plan.lastDone) : '';
  const l = dcaOccur(plan, numDay(dayNum(today) - 1100), today).filter(d=>d > done);
  return done || plan.start ? l : l.slice(-1); // 不知道從哪天開始時，只看最近一期
}
// 到期、還沒處理的扣款日（每月一次的排程只看本月，其他週期是最近一期），沒有時回傳 null
function dcaDue(plan, today){
  if(!plan || !plan.active || !(plan.amount > 0)) return null;
  if(!dcaSimple(plan)) return dcaPending(plan, today).pop() || null;
  const ym = today.slice(0, 7), due = dcaDayOf(plan, ym);
  if((plan.lastDone || '') >= ym || today < due || (plan.start && due < plan.start)) return null;
  return due;
}
// 今天起（含）的下 n 個扣款日，不含已經處理的
function dcaUpcoming(plan, today, n = 3){
  if(!dcaSimple(plan)){
    const span = plan.freq === 'month' ? 31 : (plan.freq === 'week' ? 7 : 1) * Math.max(1, plan.every || 1);
    const from = plan.start > today ? plan.start : today;
    return dcaOccur(plan, from, numDay(dayNum(from) + span * (n + 2))).filter(d=>d > (plan.lastDone || '')).slice(0, n);
  }
  const out = [];
  let ym = plan.start && plan.start > today ? plan.start.slice(0, 7) : today.slice(0, 7);
  for(let i = 0; i < 60 && out.length < n; i++, ym = nextYm(ym)){
    const d = dcaDayOf(plan, ym);
    if(d >= today && (plan.lastDone || '') < ym && (!plan.start || d >= plan.start)) out.push(d);
  }
  return out;
}
// 下一次扣款日（已到期未處理時就是到期的那一天）
function dcaNext(plan, today){ return dcaDue(plan, today) || dcaUpcoming(plan, today, 1)[0] || null; }
// 更早以前還沒處理的扣款日（例如好幾個月沒開網頁）。每月一次的最多 36 個月；沒有 lastDone 也沒有 start 時無法判斷，回傳空陣列
function dcaMissed(plan, today){
  if(!plan || !plan.active || !(plan.amount > 0)) return [];
  if(!dcaSimple(plan)) return dcaPending(plan, today).slice(0, -1);
  const cur = today.slice(0, 7), out = [];
  let ym = plan.lastDone ? nextYm(plan.lastDone) : plan.start ? plan.start.slice(0, 7) : cur;
  for(let i = 0; i < 36 && ym < cur; i++, ym = nextYm(ym)){
    const d = dcaDayOf(plan, ym);
    if(!plan.start || d >= plan.start) out.push(d);
  }
  return out;
}
// 週期的文字說明：每月 5 號、每月 6、16、26 號、每週三、每 2 週的週三、每天、每 10 天
function dcaWhen(plan){
  const n = Math.max(1, plan.every || 1);
  if(plan.freq === 'month') return `每月 ${plan.days.join('、')} 號`;
  if(plan.freq === 'week') return n === 1 ? `每週${DCA_WD[plan.wd]}` : `每 ${n} 週的週${DCA_WD[plan.wd]}`;
  if(plan.freq === 'day') return n === 1 ? '每天' : `每 ${n} 天`;
  return `每月 ${plan.day} 號`;
}
// 平均每月投入多少（一年 365.25 天）
function dcaPerMonth(plan){
  const n = Math.max(1, plan.every || 1), perDay = 365.25 / 12;
  return plan.amount * (plan.freq === 'month' ? plan.days.length : plan.freq === 'week' ? perDay / 7 / n : plan.freq === 'day' ? perDay / n : 1);
}
function normalizeDcaPlan(x){
  if(!x || typeof x !== 'object' || !x.coin || !x.pfId) return null;
  const amount = Number(x.amount);
  if(!(amount > 0) || !isFinite(amount)) return null;
  const int = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || lo)));
  const plan = {id: x.id ? String(x.id) : newPfId(), pfId: String(x.pfId), coin: String(x.coin), amount,
          day: int(x.day, 1, 28), feePct: Math.min(10, Math.max(0, Number(x.feePct) || 0)),
          tag: normalizeTag(x.tag), active: x.active !== false, lastDone: '', start: /^\d{4}-\d{2}-\d{2}$/.test(x.start) ? x.start : ''};
  if(x.freq === 'week'){ plan.freq = 'week'; plan.wd = int(x.wd, 0, 6); plan.every = int(x.every, 1, 12); }
  else if(x.freq === 'day'){ plan.freq = 'day'; plan.every = int(x.every, 1, 365); }
  else if(x.freq === 'month' && Array.isArray(x.days)){
    const days = [...new Set(x.days.map(Number).filter(d=>d >= 1 && d <= 31).map(Math.round))].sort((a, b)=>a - b);
    if(days.length > 1 || days[0] > 28){ plan.freq = 'month'; plan.days = days; }
    else if(days.length) plan.day = days[0]; // 每月一次、1–28 號：維持原本的格式
  }
  if((plan.freq ? /^\d{4}-\d{2}(-\d{2})?$/ : /^\d{4}-\d{2}$/).test(x.lastDone)) plan.lastDone = x.lastDone;
  return plan;
}
// 用目前台幣價格換成數量（手續費從投入金額裡扣）
function dcaTx(plan, price, date){
  if(!(price > 0) || !(plan.amount > 0)) return null;
  const fee = plan.amount * (Number(plan.feePct) || 0) / 100;
  return {date, coin: plan.coin, type: 'buy', qty: +((plan.amount - fee) / price).toPrecision(12), price, fee: +fee.toFixed(2), note: '定期定額', tag: plan.tag || ''};
}

/* ================= 資料健康度、期初交易、輸入正規化 ================= */
// 手動輸入的數字去掉浮點尾數（0.1 + 0.2 → 0.3）：數量最多 8 位小數、均價 4 位（小於 1 時 8 位有效數字）、目標 2 位
// 極小的數量（< 0.000001）改保留 6 位有效數字，避免被捨成 0
function cleanNum(v, field = 'qty'){
  v = Number(v);
  if(!isFinite(v)) return 0;
  if(field === 'target') return +v.toFixed(2);
  if(field === 'cost') return Math.abs(v) >= 1 ? +v.toFixed(4) : +v.toPrecision(8);
  return Math.abs(v) < 1e-6 ? +v.toPrecision(6) : +v.toFixed(8);
}
// 大幅修改（要再確認一次）：數量、均價變動超過 50% 或清空；目標 % 變動 20 個百分點以上
function isBigChange(field, old, v){
  const a = Number(old) || 0, b = Number(v) || 0;
  if(!(a > 0) || a === b) return false;
  if(field === 'target') return Math.abs(a - b) >= 20;
  return b < a * 0.5 || b > a * 1.5;
}
// 資料健康度：pfs = 投資組合陣列，isTx(p, id) = 這個幣有沒有交易紀錄，isOver(p, id) = 有沒有賣超
// 每個持有中的幣檢查「知道成本」與「有交易紀錄」，每個有持倉的投資組合檢查「目標合計 100%」
// 回傳 {score: 0～100（沒有持倉時 null）, done, total, items:[{key, pfId, coins?, n?, sum?}]}
function dataHealth(pfs, isTx, isOver = () => false){
  let done = 0, total = 0;
  const items = [];
  for(const p of pfs){
    const held = p.cryptos.filter(id=>Number(p.holding[id]) > 0);
    if(!held.length){ items.push({key: 'empty', pfId: p.id}); continue; }
    const zeroTxs = p.txs.filter(t=>(t.type === 'buy' || t.type === 'in') && !(t.price > 0));
    const zero = new Set(zeroTxs.map(t=>t.coin));
    const noCost = held.filter(id=>!isTx(p, id) && !(Number(p.cost[id]) > 0));
    const noTx = held.filter(id=>!isTx(p, id));
    const zeroHeld = held.filter(id=>isTx(p, id) && zero.has(id));
    const over = p.cryptos.filter(id=>isOver(p, id));
    const sum = p.cryptos.reduce((s, id)=>s + (Number(p.target[id]) || 0), 0);
    const targetOk = Math.abs(sum - 100) <= 0.01;
    total += held.length * 2 + 1;
    done += held.length * 2 - noCost.length - zeroHeld.length - noTx.length + (targetOk ? 1 : 0);
    if(noCost.length) items.push({key: 'cost', pfId: p.id, coins: noCost});
    if(noTx.length) items.push({key: 'tx', pfId: p.id, coins: noTx});
    if(zeroHeld.length) items.push({key: 'zero', pfId: p.id, coins: zeroHeld, n: zeroTxs.filter(t=>zeroHeld.includes(t.coin)).length});
    if(over.length) items.push({key: 'over', pfId: p.id, coins: over});
    if(!targetOk) items.push({key: 'target', pfId: p.id, sum: +sum.toFixed(2)});
  }
  return {score: total ? Math.floor(done / total * 100) : null, done, total, items};
}
// 由現有持倉建立期初交易：prices = {coinId: 每單位成本（TWD）}，沒有在 prices 裡的幣略過；只處理有數量、還沒有交易紀錄的幣
function openingTxs(p, prices, date, batch, isTx){
  const out = [];
  for(const id of p.cryptos){
    const qty = Number(p.holding[id]);
    if(!(qty > 0) || isTx(p, id) || prices[id] === undefined || prices[id] === null) continue;
    const t = normalizeTx({date, coin: id, type: 'buy', qty, price: prices[id], fee: 0, note: '期初持倉', batch});
    if(t) out.push(t);
  }
  return out;
}
// 自動備份今天要不要做：freq = daily／weekly／off，last = 上次的日期
function autoBackupDue(freq, last, today){
  if(freq !== 'daily' && freq !== 'weekly') return false;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(last || '') || last > today) return true;
  return freq === 'daily' ? last !== today : addDays(last, 7) <= today;
}
// 匯率只取樣幾天，中間用線性內插補成每天一個值（逐日抓太多請求，直接沿用又會在換月時跳一階）
// knots = {日期: 匯率}；最早一點之前、最晚一點之後沿用端點；沒有任何資料時全部用 fallback
function interpRates(dates, knots, fallback){
  const ks = Object.keys(knots).filter(d=>knots[d] > 0).sort(), out = {};
  const day = d => Date.parse(d + 'T00:00:00Z') / 864e5;
  let k = 0;
  for(const d of dates.slice().sort()){
    if(!ks.length){ out[d] = fallback; continue; }
    while(k < ks.length - 1 && ks[k + 1] <= d) k++;
    const a = ks[k], b = ks[k + 1];
    out[d] = d <= a || !b ? knots[a] : knots[a] + (knots[b] - knots[a]) * (day(d) - day(a)) / (day(b) - day(a));
  }
  return out;
}

/* ================= 幣種分類、再平衡計畫、再投入預設值 ================= */
const COIN_CATS = {major: '主流幣', stable: '穩定幣', alt: '山寨幣'};
// 主流幣：市值長期在前段的公鏈幣，加上它們的包裝／質押版本
const MAJOR_IDS = new Set(['bitcoin', 'ethereum', 'binancecoin', 'solana', 'ripple', 'wrapped-bitcoin', 'weth', 'staked-ether', 'wrapped-steth', 'coinbase-wrapped-btc', 'wbnb', 'wrapped-solana']);
// over：使用者自訂的分類 {coinId: 'major'|'stable'|'alt'}
function coinCategory(id, over){
  if(over && Object.prototype.hasOwnProperty.call(COIN_CATS, over[id])) return over[id];
  return STABLE_IDS.has(id) ? 'stable' : MAJOR_IDS.has(id) ? 'major' : 'alt';
}
// 依分類加總：固定順序，沒有持有也沒有目標的分類不列；target 為 null 表示這一類都沒填目標
function groupByCategory(rows, over){
  return Object.keys(COIN_CATS).map(cat=>{
    const l = rows.filter(r=>coinCategory(r.id, over) === cat);
    const t = l.filter(r=>r.target !== null && r.target !== undefined);
    return {cat, rows: l, vTWD: l.reduce((s, r)=>s + r.vTWD, 0), pct: l.reduce((s, r)=>s + r.pct, 0), target: t.length ? t.reduce((s, r)=>s + r.target, 0) : null};
  }).filter(g=>g.vTWD > 0 || g.target > 0);
}
// 再平衡計畫。cfg：{th: 偏離門檻（百分點）, min: 最小交易金額（台幣）, skipStable, isStable(id)}
// 回傳每個幣的動作與不動作的原因（ok 已在目標、th 未達門檻、min 金額太小、stable 略過穩定幣、price 沒有價格）
function rebalancePlan(rows, total, cfg){
  const items = rows.filter(r=>(r.target || 0) > 0 || r.vTWD > 0).map(r=>{
    const tgt = r.target || 0, diff = total * tgt / 100 - r.vTWD, dev = r.vTWD / total * 100 - tgt;
    const why = Math.abs(dev) < 0.005 ? 'ok' : cfg.skipStable && cfg.isStable(r.id) ? 'stable' : Math.abs(dev) < cfg.th - 1e-9 ? 'th'
      : Math.abs(diff) < cfg.min ? 'min' : !(r.twd > 0) ? 'price' : '';
    return {r, tgt, dev, diff, why, act: why ? 'hold' : diff > 0 ? 'buy' : 'sell', qty: r.twd > 0 ? Math.abs(diff) / r.twd : null};
  });
  const sum = a => items.filter(x=>x.act === a).reduce((s, x)=>s + Math.abs(x.diff), 0);
  const buy = sum('buy'), sell = sum('sell');
  return {items, buy, sell, net: buy - sell};
}
// 四捨五入成好讀的金額（保留兩位有效數字）
function niceAmount(v){
  if(!(v > 0)) return 0;
  const m = Math.pow(10, Math.max(0, Math.floor(Math.log10(v)) - 1));
  return Math.round(v / m) * m;
}
// 只買不賣試算的預設金額：上次用過的 → 每月定期定額合計 → 總值的 5%
function defaultContribution(last, dcaMonthly, total){
  if(last > 0) return {amount: last, src: 'last'};
  if(dcaMonthly > 0) return {amount: Math.round(dcaMonthly), src: 'dca'};
  const v = niceAmount(total * 0.05);
  return v > 0 ? {amount: Math.max(1000, v), src: 'pct'} : null;
}
// 目標試算的預設目標：大於目前總值兩倍的第一個 1／2／5 × 10^n
function defaultGoalTarget(total){
  if(!(total > 0)) return 1000000;
  const x = total * 2, m = Math.pow(10, Math.floor(Math.log10(x)));
  return [1, 2, 5, 10].map(k=>k * m).find(v=>v >= x);
}

/* ================= 資金進出事件（手動改數量、帳戶同步、還原） ================= */
// 沒有交易紀錄的幣改了數量，總值會跳一階。每次記錄歷史時和上次的數量比對，把差額記成事件：
// {id, date, at, kind:'sync'|'edit'|'restore'|'guess', twd, coins:[{pf, id, dq, twd}]}
const FLOW_KINDS = {sync: '帳戶同步改寫', edit: '手動修改持倉', restore: '還原／匯入', guess: '補記的改寫'};
const FLOW_MAX = 1000;
// 目前數量：{pfId: {coin: [數量, 是否由交易紀錄計算(0/1)]}}
function holdingBase(portfolios, isTx){
  const out = {};
  for(const p of portfolios){
    const m = out[p.id] = {};
    for(const id of p.cryptos){ const q = Number(p.holding[id]) || 0, t = isTx(p, id) ? 1 : 0; if(q > 0 || t) m[id] = [q, t]; } // 賣光的交易幣也要記，才不會被當成手動移除
  }
  return out;
}
// 兩次之間不是由交易紀錄造成的數量變化。現在由交易紀錄計算的幣不算（交易本身已有現金流）
function diffHoldings(prev, now, priceOf){
  const out = [];
  for(const pf of new Set([...Object.keys(prev), ...Object.keys(now)])){
    const a = prev[pf] || {}, b = now[pf] || {};
    for(const id of new Set([...Object.keys(a), ...Object.keys(b)])){
      if(b[id] && b[id][1]) continue;
      const q0 = a[id] ? a[id][0] : 0, q1 = b[id] ? b[id][0] : 0, dq = q1 - q0;
      if(Math.abs(dq) <= Math.max(q0, q1) * 1e-8) continue;
      const px = priceOf(id);
      if(px > 0) out.push({pf, id, dq, twd: dq * px});
    }
  }
  return out;
}
// 加進事件清單（回傳新陣列）：同一天同一種原因合併成一筆，加加減減回到原點就拿掉
function addFlowEvent(list, {id, date, at, kind, coins}){
  const old = list.find(e=>e.date === date && e.kind === kind && kind !== 'guess');
  const m = new Map((old ? old.coins : []).map(c=>[c.pf + '|' + c.id, Object.assign({}, c)]));
  for(const c of coins){
    const k = c.pf + '|' + c.id, x = m.get(k);
    if(x){ x.dq += c.dq; x.twd += c.twd; if(Math.abs(x.dq) <= Math.abs(c.dq) * 1e-8) m.delete(k); }
    else m.set(k, Object.assign({}, c));
  }
  const rest = list.filter(e=>e !== old), cs = [...m.values()];
  if(!cs.length) return rest;
  return [...rest, {id: old ? old.id : id, date, at, kind, twd: cs.reduce((s, c)=>s + c.twd, 0), coins: cs}]
    .sort((a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0).slice(-FLOW_MAX);
}
function normalizeFlowEvents(l){
  return (Array.isArray(l) ? l : []).filter(e=>e && e.id && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && FLOW_KINDS[e.kind] && typeof e.twd === 'number' && isFinite(e.twd))
    .map(e=>({id: String(e.id), date: e.date, at: Number(e.at) || 0, kind: e.kind, twd: e.twd,
      coins: (Array.isArray(e.coins) ? e.coins : []).filter(c=>c && c.id && isFinite(c.dq) && isFinite(c.twd)).map(c=>({pf: String(c.pf), id: String(c.id), dq: Number(c.dq), twd: Number(c.twd)}))}))
    .sort((a, b)=>a.date < b.date ? -1 : a.date > b.date ? 1 : 0).slice(-FLOW_MAX);
}
// 兩台裝置的事件以 id 合併，同一筆取較新的
function mergeFlowEvents(a, b){
  const m = new Map();
  for(const e of [...normalizeFlowEvents(a), ...normalizeFlowEvents(b)]) if(!m.has(e.id) || e.at > m.get(e.id).at) m.set(e.id, e);
  return normalizeFlowEvents([...m.values()]);
}
// 沒有交易紀錄的幣在某一天結束時的數量 = 目前數量 − 之後各事件的變化
function manualQtyAt(events, pf, coin, cur, date){
  let q = cur;
  for(const e of events) if(e.date > date) for(const c of e.coins) if(c.pf === pf && c.id === coin) q -= c.dq;
  return q > cur * 1e-9 ? q : 0;
}
// 有交易紀錄的幣在某一天結束時的數量
function txQtyAt(txs, coin, date){
  const s = newTxStat('avg');
  for(const t of txs) if(t.coin === coin && t.date <= date) stepTx(s, t);
  return s.qty;
}
// 總值在一段期間內突然跳動、又沒有資金進出紀錄，而且和 BTC 走勢對不上：疑似當時改過持倉
// pts：[{date, v, btc}]，回傳 [{date, prev, r, est: 估計的改寫金額（和 v 同幣別）}]
function detectJumps(pts, inflows, toCur = v=>v, lim = 0.2){
  const out = [], fl = [...inflows].sort((a, b)=>a[0] < b[0] ? -1 : 1);
  for(let i = 1; i < pts.length; i++){
    const a = pts[i - 1], b = pts[i];
    const f = fl.reduce((s, [d, v])=>d > a.date && d <= b.date ? s + toCur(v, b) : s, 0), base = a.v + f;
    if(!(base > 0)) continue;
    const r = b.v / base - 1, m = a.btc && b.btc ? b.btc / a.btc - 1 : 0;
    const days = Math.max(1, Math.round((Date.parse(b.date) - Date.parse(a.date)) / 864e5)), l = lim * Math.sqrt(Math.min(days, 9));
    if(Math.abs(r) > l && Math.abs(r - m) > l) out.push({date: b.date, prev: a.date, r, est: b.v - base * (1 + m)});
  }
  return out;
}
// 各幣期間貢獻：損益 = 期末市值 − 期初市值 − 期間淨投入；貢獻度 = 損益 ÷ 平均投入資金（Modified Dietz）
// items：[{id, q0, q1, p0, p1, flows:[[日期, 淨投入]]}]；缺價格的幣 gain 為 null
function coinContribution(items, d0, d1){
  const day = d => Date.parse(d) / 864e5, span = Math.max(1, day(d1) - day(d0));
  const rows = items.map(x=>{
    const fl = x.flows.filter(([d])=>d > d0 && d <= d1), net = fl.reduce((s, [, v])=>s + v, 0);
    if((x.q0 > 0 && !(x.p0 > 0)) || (x.q1 > 0 && !(x.p1 > 0))) return {id: x.id, gain: null};
    const v0 = x.q0 > 0 ? x.q0 * x.p0 : 0, v1 = x.q1 > 0 ? x.q1 * x.p1 : 0;
    return {id: x.id, v0, v1, net, gain: v1 - v0 - net, avg: v0 + fl.reduce((s, [d, v])=>s + v * (day(d1) - day(d)) / span, 0)};
  }).filter(r=>r.gain === null || r.v0 > 0 || r.v1 > 0 || r.net);
  const ok = rows.filter(r=>r.gain !== null), base = ok.reduce((s, r)=>s + r.avg, 0), total = ok.reduce((s, r)=>s + r.gain, 0);
  for(const r of ok) r.pct = base > 0 ? r.gain / base * 100 : null;
  return {rows: rows.sort((a, b)=>(b.gain === null ? -Infinity : b.gain) - (a.gain === null ? -Infinity : a.gain)), base, total, pct: base > 0 ? total / base * 100 : null};
}
// 穩定幣占總值的百分比；有持有的幣缺價格時回傳 null
function stableShare(holdings, twdOf, isStable){
  let st = 0, tot = 0;
  for(const [id, q] of Object.entries(holdings)){
    if(!(q > 0)) continue;
    const v = q * twdOf(id);
    if(!(v > 0)) return null;
    tot += v; if(isStable(id)) st += v;
  }
  return tot > 0 ? st / tot * 100 : null;
}

/* ================= 交易來源、篩選與疑似重複 ================= */
// 來源由匯入代碼（src）或系統自動加的備註推得，不另外存欄位
const TX_SOURCES = {manual: '手動輸入', okx: 'OKX 匯入', max: 'MAX 匯入', binance: 'Binance 匯入', csv: 'CSV 匯入', dca: '定期定額', opening: '期初／對帳'};
function srcFamily(src){
  const k = String(src || '').split(':')[0];
  return {okx: 'okx', 'okx-bill': 'okx', max: 'max', binance: 'binance', bnstmt: 'binance', csv: 'csv'}[k] || '';
}
function txSource(t){
  const f = srcFamily(t.src);
  if(f) return f;
  const n = t.note || '';
  return n.startsWith('期初持倉') || n === '對帳調整' ? 'opening' : n === '定期定額' ? 'dca' : 'manual';
}
// list = [{t, pf}]；q = {pick:'all'|幣種ID|'tag:標籤', type, src, from, to, text}
// text 可以打多個詞（空白分開），全部都要符合；nameOf(coin) 回傳幣種的名稱與代號
function filterTxs(list, q, nameOf = id=>id){
  const words = String(q.text || '').toLowerCase().split(/\s+/).filter(Boolean), pick = q.pick || 'all';
  return list.filter(({t, pf})=>{
    if(pick !== 'all' && (pick.startsWith('tag:') ? t.tag !== pick.slice(4) : t.coin !== pick)) return false;
    if(q.type === 'swap' ? !t.link : q.type && t.type !== q.type) return false;
    if(q.src && txSource(t) !== q.src) return false;
    if((q.from && t.date < q.from) || (q.to && t.date > q.to)) return false;
    if(!words.length) return true;
    const hay = [t.date, txTypeOf(t).label, t.link ? '兌換' : '', nameOf(t.coin), t.coin, t.note, t.tag, TX_SOURCES[txSource(t)], pf && pf.name].filter(Boolean).join(' ').toLowerCase();
    return words.every(w=>hay.includes(w));
  });
}
// 匯入前找出可能已經記過的紀錄（例如之前手動輸入、或用另一種檔案匯入）
// recs = [{src, date, coin, side, qty, price（TWD，可為 0）}]，txs = 現有交易，fileSrcs = 檔案裡所有紀錄的 src
// 同幣種、同類型、數量差 0.5% 以內、單價差 10% 以內：先比同一天，再比「同一天多筆合計」，最後比前後一天（時區差異）
// 每筆現有交易最多對應一次。回傳 Map：src → 對應到的交易
function findSimilarTxs(recs, txs, fileSrcs = new Set()){
  const out = new Map(), used = new Set();
  const near = (a, b, r) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * r;
  const pool = new Map(); // 幣種|類型 → 交易
  for(const t of txs){
    if(txSource(t) === 'opening') continue;
    if(t.src && t.src.split('|').some(x=>fileSrcs.has(x))) continue; // 檔案裡已經有它本人
    const k = t.coin + '|' + t.type;
    if(pool.has(k)) pool.get(k).push(t); else pool.set(k, [t]);
  }
  // 同一家交易所、不同訂單編號：一定是不同的交易（自訂 CSV 沒有編號，仍要比）
  const other = (r, t) => { const f = srcFamily(r.src); return f === 'csv' || !f || f !== srcFamily(t.src); };
  const match = (r, qty, price, ok) => (pool.get(r.coin + '|' + r.side) || []).find(t=>!used.has(t) && ok(t) && other(r, t) && near(t.qty, qty, 0.005) && (!(price > 0) || !(t.price > 0) || near(t.price, price, 0.1)));
  const left = () => recs.filter(r=>!out.has(r.src));
  for(const r of recs){ const t = match(r, r.qty, r.price, x=>x.date === r.date); if(t){ out.set(r.src, t); used.add(t); } }
  const groups = {};
  for(const r of left()) (groups[r.date + '|' + r.coin + '|' + r.side] = groups[r.date + '|' + r.coin + '|' + r.side] || []).push(r);
  for(const g of Object.values(groups)){
    if(g.length < 2) continue;
    const qty = g.reduce((s, r)=>s + r.qty, 0), val = g.reduce((s, r)=>s + r.qty * r.price, 0);
    const t = match(g[0], qty, val / qty, x=>x.date === g[0].date);
    if(t){ used.add(t); g.forEach(r=>out.set(r.src, t)); }
  }
  for(const r of left()){ const t = match(r, r.qty, r.price, x=>Math.abs(dayNum(x.date) - dayNum(r.date)) === 1); if(t){ out.set(r.src, t); used.add(t); } }
  return out;
}

/* ================= 提醒計畫：備註、底倉、賣出／買回、執行紀錄、回落 ================= */
const NOTE_MAX = 200, TRAIL_DAYS_MAX = 300;
const normalizeNote = s => [...String(s == null ? '' : s).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()].slice(0, NOTE_MAX).join('');
// 只整理新增的欄位（備註、動作、百分比…），其他欄位原樣保留；沒有這些欄位的舊提醒不會被改動
function normalizeAlert(a){
  if(!a || typeof a !== 'object') return null;
  if('note' in a){ a.note = normalizeNote(a.note); if(!a.note) delete a.note; }
  if('act' in a && !['sell', 'buy'].includes(a.act)) delete a.act;
  for(const k of ['pct', 'amt']) if(k in a){ a[k] = Number(a[k]); if(!(a[k] > 0) || !isFinite(a[k]) || (k === 'pct' && a[k] > 100)) delete a[k]; }
  if('cpct' in a){ a.cpct = Number(a.cpct); if(!(a.cpct > 0 && a.cpct <= 100)) delete a.cpct; }
  if('unit' in a && !(['USDT', 'USDC'].includes(a.unit) && a.amt > 0)) delete a.unit;
  if(a.kind === 'trail') a.days = Math.min(TRAIL_DAYS_MAX, Math.max(1, Math.round(Number(a.days)) || 90));
  return a;
}
// 底倉 {幣種: {mode:'qty'|'pct', qty, pct?, base?, at}}：比例在設定當下就換算成固定數量 qty，之後不跟著持倉縮水
function normalizeFloors(m){
  const out = {};
  if(m && typeof m === 'object' && !Array.isArray(m)) for(const [id, f] of Object.entries(m)){
    const qty = Number(f && f.qty);
    if(!(qty > 0) || !isFinite(qty)) continue;
    const pct = Number(f.pct), base = Number(f.base);
    out[id] = f.mode === 'pct' && pct > 0 && pct <= 100 ? {mode: 'pct', qty, pct, base: base > 0 ? base : 0, at: Number(f.at) || 0} : {mode: 'qty', qty, at: Number(f.at) || 0};
  }
  return out;
}
function makeFloor(mode, v, hold, at){
  v = Number(v);
  if(!(v > 0) || !isFinite(v)) return null;
  if(mode !== 'pct') return {mode: 'qty', qty: v, at};
  return v <= 100 && hold > 0 ? {mode: 'pct', qty: +(hold * v / 100).toPrecision(12), pct: v, base: hold, at} : null;
}
// 編輯底倉：檢查輸入（字串）並換算；回傳 {f, left} 或 {err}。err：empty 空白或非數字、neg 負數、zero、pct 超過 100、nohold 沒有持倉、over 超過持倉
function floorEdit(mode, raw, hold, at){
  const s = String(raw == null ? '' : raw).trim(), v = Number(s);
  if(!s || !isFinite(v)) return {err: 'empty'};
  if(v < 0) return {err: 'neg'};
  if(v === 0) return {err: 'zero'};
  if(mode === 'pct' && v > 100) return {err: 'pct'};
  if(!(hold > 0)) return {err: 'nohold'};
  const f = makeFloor(mode, v, hold, at);
  if(!f) return {err: 'zero'};
  if(f.qty > hold * (1 + 1e-9)) return {err: 'over'};
  return {f, left: Math.max(0, +(hold - f.qty).toPrecision(12))};
}
const CASH_IDS = ['tether', 'usd-coin']; // 可用穩定幣：USDT、USDC，都視為 1 美元
// stb = 收到（賣出）或付出（買回）的穩定幣，數量是 qty × usd；sPend／sBase 和 pend／base 相同，但記的是穩定幣那一邊
// 執行紀錄：cost = 記錄當下的買入均價（台幣，null = 沒有均價）；pend = 持倉還沒反映這筆，base = 記錄當下的持倉數量
function normalizeExec(x){
  if(!x || typeof x !== 'object' || !x.coin) return null;
  const qty = Number(x.qty), twd = Number(x.twd), usd = Number(x.usd), cost = Number(x.cost);
  if(!(qty > 0) || !(twd > 0) || !isFinite(qty) || !isFinite(twd) || !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) return null;
  return {id: String(x.id), aid: x.aid ? String(x.aid) : '', coin: String(x.coin), side: x.side === 'buy' ? 'buy' : 'sell', qty, twd, usd: usd > 0 && isFinite(usd) ? usd : 0,
    cur: x.cur === 'USD' ? 'USD' : 'TWD', date: x.date, at: Number(x.at) || 0, cost: x.cost != null && cost > 0 && isFinite(cost) ? cost : null, pf: x.pf ? String(x.pf) : '',
    region: x.region === 'domestic' ? 'domestic' : 'overseas', desc: String(x.desc || '').slice(0, 200), ...(x.pend ? {pend: true, base: Number(x.base) || 0} : {}),
    ...(CASH_IDS.includes(x.stb) && usd > 0 && isFinite(usd) ? {stb: x.stb, ...(x.sPend ? {sPend: true, sBase: Number(x.sBase) || 0} : {})} : {})};
}
const execDelta = x => x.side === 'buy' ? x.qty : -x.qty;
// 持倉數量已經反映了哪些執行紀錄（匯入交易、同步餘額或手動修改之後）：依序比對，容許 2% 差異（手續費）。回傳有沒有變動
function settleExecList(list, coin, raw){
  const p = list.filter(x=>x.coin === coin && x.pend);
  if(!p.length) return false;
  const d = raw - p[0].base;
  for(let k = p.length; k > 0; k--){
    const part = p.slice(0, k), s = part.reduce((t, x)=>t + execDelta(x), 0), tol = part[k - 1].qty * 0.02;
    const oneWay = part.every(x=>x.side === part[0].side);
    if(Math.abs(d - s) > tol && !(oneWay && Math.sign(d) === Math.sign(s) && Math.abs(d) >= Math.abs(s))) continue;
    part.forEach(x=>{ delete x.pend; delete x.base; });
    p.slice(k).forEach(x=>{ x.base = raw; });
    return true;
  }
  return false;
}
const pendingQty = (list, coin) => list.reduce((t, x)=>x.coin === coin && x.pend ? t + execDelta(x) : t, 0);
// 穩定幣那一邊：賣出收到（+）、買回付出（−），對帳規則和幣的數量相同
const stableDelta = x => x.side === 'buy' ? -x.qty * x.usd : x.qty * x.usd;
const pendingStable = (list, id) => list.reduce((t, x)=>x.stb === id && x.sPend ? t + stableDelta(x) : t, 0);
function settleStableList(list, id, raw){
  const src = list.filter(x=>x.stb === id && x.sPend), legs = src.map(x=>({coin: id, side: x.side === 'buy' ? 'sell' : 'buy', qty: x.qty * x.usd, pend: true, base: x.sBase}));
  if(!settleExecList(legs, id, raw)) return false;
  src.forEach((x, i)=>{ if(legs[i].pend) x.sBase = legs[i].base; else { delete x.sPend; delete x.sBase; } });
  return true;
}
// 已賣出、還沒買回的數量與賣出均價
function soldStats(list, coin){
  let q = 0, usd = 0, twd = 0, back = 0;
  for(const x of list) if(x.coin === coin){ if(x.side === 'buy') back += x.qty; else { q += x.qty; usd += x.qty * x.usd; twd += x.qty * x.twd; } }
  return {sold: q, left: Math.max(0, +(q - back).toPrecision(12)), avgUsd: q > 0 ? usd / q : 0, avgTwd: q > 0 ? twd / q : 0};
}
// 年度已實現獲利（台幣）；沒有均價的不用 0 成本，另外計數。regionOf(x) 可覆寫境內外
function execYear(list, year, regionOf = x=>x.region){
  const r = {n: 0, unknown: 0, overseas: 0, domestic: 0, total: 0};
  for(const x of list){
    if(x.side !== 'sell' || x.date.slice(0, 4) !== String(year)) continue;
    r.n++;
    if(!(x.cost > 0)){ r.unknown++; continue; }
    const g = (x.twd - x.cost) * x.qty;
    r.total += g; r[regionOf(x) === 'domestic' ? 'domestic' : 'overseas'] += g;
  }
  return r;
}
// 提醒的動作換算成數量。hold 已扣掉還沒反映的執行紀錄；沒有動作回傳 null
// 買回：pct = 已賣出數量的 %；amt + unit = 花多少 USDT／USDC（視為等值美元）；cpct = 可用穩定幣的 %；amt 沒有 unit = 台幣金額（舊格式）
// cash = 可用穩定幣（USDT＋USDC），null = 不知道；超過時 short，數量以餘額為上限
function alertPlan(a, {hold = 0, floor = 0, sold = 0, twd = 0, usd = 0, cash = null} = {}){
  if(!a || !a.coin || !['sell', 'buy'].includes(a.act)) return null;
  const q = v => +v.toPrecision(12);
  if(a.act === 'sell'){
    const avail = hold - floor;
    if(avail <= Math.max(hold, floor) * 1e-9) return {act: 'sell', atFloor: true, hold, floor, avail: 0, qty: 0};
    return {act: 'sell', hold, floor, avail: q(avail), pct: a.pct || null, qty: a.pct > 0 ? q(avail * a.pct / 100) : null};
  }
  const have = Math.max(0, Number(cash) || 0), over = v => v > have * (1 + 1e-9);
  if(a.pct > 0){
    const full = sold > 0 ? q(sold * a.pct / 100) : 0, p = {act: 'buy', pct: a.pct, sold, none: !(sold > 0), qty: full};
    return cash !== null && usd > 0 && over(full * usd) ? Object.assign(p, {short: true, need: q(full * usd), cash: have, qty: q(have / usd)}) : p;
  }
  if(a.cpct > 0 || (a.amt > 0 && a.unit)){
    const need = a.cpct > 0 ? q(have * a.cpct / 100) : a.amt, short = !(have > 0) || over(need);
    return {act: 'buy', cpct: a.cpct || null, need, unit: a.unit || 'USDT', cash: have, short, px: usd, qty: usd > 0 ? q((short ? have : need) / usd) : null};
  }
  return {act: 'buy', amt: a.amt || null, qty: a.amt > 0 && twd > 0 ? q(a.amt / twd) : null};
}
// 動作的說明文字；Worker 有同樣的一份，改的時候兩邊要一起改（測試會比對）。at = 計算時間的文字，hide = 隱藏數量與金額
function planText(p, sym, at, hide = false){
  if(!p) return '';
  const n = v => hide ? '****' : `${Number(v).toLocaleString('en-US', {maximumFractionDigits: 8})}`;
  if(p.act === 'sell'){
    if(p.atFloor) return `已達底倉，不再賣出（持倉 ${n(p.hold)}、底倉 ${n(p.floor)} ${sym}；${at} 計算）`;
    const tail = `可賣 ${n(p.avail)}、底倉 ${n(p.floor)}；依持倉計算於 ${at}`;
    return p.pct ? `賣出可賣部位的 ${p.pct}% ≈ ${n(p.qty)} ${sym}（${tail}）` : `賣出（未設定百分比；${tail}）`;
  }
  const most = p.short ? `⚠ 可用穩定幣只有 ${n(p.cash)}，金額不足${p.qty > 0 ? `，最多買 ${n(p.qty)} ${sym}` : ''}（計算於 ${at}）` : '';
  if(p.unit){
    if(!(p.cash > 0)) return `${p.cpct ? `用可用穩定幣的 ${p.cpct}% 買回` : `買回 ${n(p.need)} ${p.unit}`}：⚠ 目前沒有可用穩定幣（USDT＋USDC），無法買回（計算於 ${at}）`;
    const what = p.cpct ? `用可用穩定幣的 ${p.cpct}% 買回：${n(p.need)} ${p.unit}` : `買回 ${n(p.need)} ${p.unit}`;
    return p.short ? `${what}：${most}` : `${what}${p.qty === null ? '' : ` ≈ ${n(p.qty)} ${sym}`}（${p.px > 0 ? `以 US$ ${Number(p.px).toLocaleString('en-US', {maximumFractionDigits: 8})} 計算，` : ''}可用穩定幣 ${n(p.cash)}；計算於 ${at}）`;
  }
  if(p.short) return `買回已賣出部位的 ${p.pct}%，約需 ${n(p.need)} USDT：${most}`;
  if(p.pct) return p.none ? `買回已賣出部位的 ${p.pct}%：目前沒有還沒買回的賣出紀錄` : `買回已賣出部位的 ${p.pct}% ≈ ${n(p.qty)} ${sym}（尚未買回 ${n(p.sold)}；計算於 ${at}）`;
  if(p.amt) return `買回 NT$ ${n(p.amt)}${p.qty === null ? '' : ` ≈ ${n(p.qty)} ${sym}`}（依市價計算於 ${at}）`;
  return '買回（未設定百分比或金額）';
}
// 從回看期間的最高價回落多少 %。candles = [{t: 毫秒, high}]（日線），現價也算進高點；沒有資料回傳 null。Worker 有同樣的一份
function trailState(candles, days, price, now){
  if(!(price > 0) || !Array.isArray(candles)) return null;
  const from = Math.floor(now / 864e5) * 864e5 - days * 864e5;
  let high = 0, at = 0, first = Infinity;
  for(const c of candles) if(c.t >= from && c.high > 0){ if(c.t < first) first = c.t; if(c.high > high){ high = c.high; at = c.t; } }
  if(!high) return null;
  if(price > high){ high = price; at = now; }
  return {high, at, price, drop: (1 - price / high) * 100, covered: Math.round((now - first) / 864e5)};
}

/* ================= 提醒清單的分組與排序（只影響顯示，不改提醒） ================= */
const ALERT_GLOBAL = '__global'; // 沒有指定幣種的提醒：配置偏離、穩定幣比例、總資產、總損益…
const alertState = a => a.done ? 'done' : a.active ? 'on' : a.triggeredAt ? 'hit' : 'off';
// 已觸發、還沒處理；漲跌幅提醒會自己重新啟用，不算（和分頁標籤的紅點一致）
const alertPending = a => alertState(a) === 'hit' && a.kind !== 'chg';
// 清單段落：0 賣出、1 買回、2 其他
const alertSection = a => a.act === 'sell' ? 0 : a.act === 'buy' ? 1 : 2;
// 門檻換成美元，TWD 與 USD 的提醒才能一起排；不是價格的提醒（回落、MVRV、占比…）回傳 null
const alertUsd = (a, rate) => a.kind === 'coin' && a.value > 0 ? (a.cur === 'USD' ? Number(a.value) : Number(a.value) / rate) : null;
// 賣出由低到高、買回由高到低；其他：≥ 由低到高，再來 ≤ 由高到低。不是價格的排在同一段最後，維持建立順序
function sortAlerts(list, rate){
  const key = a => { const s = alertSection(a), v = alertUsd(a, rate), down = s === 1 || (s === 2 && a.op === 'below'); return [s, v === null ? 1 : 0, v !== null && s === 2 && down ? 1 : 0, v === null ? 0 : down ? -v : v]; };
  return list.map((a, i)=>({a, k: [...key(a), i]})).sort((x, y)=>{ for(let i = 0; i < x.k.length; i++) if(x.k[i] !== y.k[i]) return x.k[i] - y.k[i]; return 0; }).map(x=>x.a);
}
// 依幣種分組：照 order（持倉順序）排，其他幣接在後面，全域提醒放最後
function groupAlerts(list, order){
  const m = new Map();
  for(const a of list){ const k = a.coin || ALERT_GLOBAL; if(!m.has(k)) m.set(k, []); m.get(k).push(a); }
  const rank = k => k === ALERT_GLOBAL ? Infinity : order.includes(k) ? order.indexOf(k) : order.length;
  return [...m].map(([key, items])=>({key, items})).sort((x, y)=>rank(x.key) === rank(y.key) ? 0 : rank(x.key) - rank(y.key));
}
// 下一階：監控中的價格提醒裡離現價最近的 {a, dist: 距現價 %}；沒有回傳 null
function nextTier(list, usd, rate){
  let best = null;
  if(usd > 0) for(const a of list){
    const v = alertState(a) === 'on' ? alertUsd(a, rate) : null;
    if(v === null) continue;
    const dist = (v / usd - 1) * 100;
    if(!best || Math.abs(dist) < Math.abs(best.dist)) best = {a, dist};
  }
  return best;
}
