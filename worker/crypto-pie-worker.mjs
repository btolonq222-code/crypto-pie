// 加密貨幣資產配置圓餅圖：Cloudflare Worker（背景提醒 + 交易所 API 代理）
//
// 功能
//  1. GET/POST /?url=<Binance、OKX 或 Solana 官方節點的網址>：代理（Binance 擋瀏覽器直接呼叫、Solana 官方節點拒絕瀏覽器請求）
//  2. POST /config：網頁送來提醒、持有數量、定期定額與推播設定（需要密鑰）
//     GET  /state ：網頁讀回 Worker 觸發過的提醒（需要密鑰）
//     POST /run   ：立刻檢查一次（需要密鑰，測試用）
//     POST /test  ：用 Worker 送一則測試推播（需要密鑰）
//  3. 排程（cron，預設每 5 分鐘）：抓價格（CoinGecko，被限流時改用 DefiLlama），檢查提醒、定期定額到期、每日摘要，送 Telegram／Discord
//
// 綁定（wrangler.toml 或 Cloudflare 後台設定）
//  CP_KV：KV 命名空間；CP_SECRET：密鑰（secret）；ALLOW_ORIGIN：允許的網頁來源，例如 https://你的帳號.github.io
//
// 回落提醒的最高價：Binance 公開行情 → OKX → DefiLlama；MVRV／NUPL：Coin Metrics 社群 API（免金鑰，CC BY-NC 4.0，每日更新）
//
// 免費方案的 KV 每天可寫 1000 次：狀態只在有變化時寫入（最多每小時記一次「最後檢查時間」）。

const PROXY_HEADERS = ['x-mbx-apikey', 'ok-access-key', 'ok-access-sign', 'ok-access-timestamp', 'ok-access-passphrase', 'content-type'];
const PROXY_RE = /^https:\/\/(api\.binance\.com|www\.okx\.com|api\.mainnet-beta\.solana\.com)\//; // Solana：官方節點不接受瀏覽器請求
export const CHG_REARM = 24 * 60 * 60 * 1000; // 漲跌幅提醒觸發 24 小時後重新啟用（和網頁一致）
const LAST_RUN_GAP = 60 * 60 * 1000;
const MAX_EVENTS = 30;

/* ---------------- 純函式（測試用 export） ---------------- */

// 使用者時區的日期與小時；tz 是和 UTC 相差的分鐘數（台灣 480）
export function localParts(now, tz = 480){
  const d = new Date(now + tz * 60000);
  return {date: d.toISOString().slice(0, 10), ym: d.toISOString().slice(0, 7), hour: d.getUTCHours()};
}
const dayNum = d => Date.parse(d + 'T00:00:00Z') / 864e5, numDay = n => new Date(n * 864e5).toISOString().slice(0, 10);
const nextYm = ym => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
// 和網頁 calc.js 的 dcaOccur 相同：每月多日、每幾週、每幾天的排程在 from ～ to 之間的扣款日
export function dcaOccur(plan, from, to){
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
export function dcaDayOf(plan, ym){ return `${ym}-${String(Math.min(28, Math.max(1, Math.round(Number(plan.day) || 1)))).padStart(2, '0')}`; }
// 和網頁 calc.js 的 dcaDue 相同：扣款日已到、還沒處理時回傳扣款日（每月一次的只看本月，其他週期是最近一期）
export function dcaDue(plan, today){
  if(!plan || !plan.active || !(plan.amount > 0)) return null;
  if(plan.freq){
    const done = plan.lastDone ? (plan.lastDone.length === 7 ? plan.lastDone + '-31' : plan.lastDone) : '';
    return dcaOccur(plan, numDay(dayNum(today) - 1100), today).filter(d=>d > done).pop() || null;
  }
  const ym = today.slice(0, 7), due = dcaDayOf(plan, ym);
  if((plan.lastDone || '') >= ym || today < due || (plan.start && due < plan.start)) return null;
  return due;
}
// 所有投資組合合計：需要每個持有的幣都有價格（complete）；chg24 需要每個幣都有 24h 漲跌
export function totals(holdings, prices){
  let usd = 0, twd = 0, prev = 0, complete = true, chgOk = true;
  for(const [id, q] of Object.entries(holdings || {})){
    if(!(q > 0)) continue;
    const p = prices[id];
    if(!p || !(p.usd > 0) || !(p.twd > 0)){ complete = false; continue; }
    usd += q * p.usd; twd += q * p.twd;
    if(typeof p.chg24 === 'number' && p.chg24 > -100) prev += q * p.usd / (1 + p.chg24 / 100); else chgOk = false;
  }
  return {usd, twd, complete, chg24: complete && chgOk && prev > 0 ? (usd / prev - 1) * 100 : null};
}
// 投資組合偏離目標最多的幣（百分點）；需要目標合計 100、持有的幣都有價格
export function driftOf(pf, prices){
  if(!pf) return null;
  const tsum = Object.values(pf.target || {}).reduce((t, v)=>t + (Number(v) || 0), 0);
  if(Math.abs(tsum - 100) > 0.01) return null;
  const ids = new Set([...Object.keys(pf.hold || {}), ...Object.keys(pf.target || {})]);
  const val = {};
  let tot = 0;
  for(const id of ids){
    const q = Number((pf.hold || {})[id]) || 0;
    if(q > 0){
      const p = prices[id];
      if(!p || !(p.twd > 0)) return null;
      val[id] = q * p.twd; tot += val[id];
    }else val[id] = 0;
  }
  if(!(tot > 0)) return null;
  let best = null;
  for(const id of ids){
    const dev = Math.abs(val[id] / tot * 100 - (Number((pf.target || {})[id]) || 0));
    if(!best || dev > best.dev) best = {dev, id};
  }
  return best;
}
const fmt = (v, d = 2) => Number(v).toLocaleString('en-US', {maximumFractionDigits: d});
const fmtPct = v => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
const symOf = (cfg, id) => (cfg.symbols && cfg.symbols[id]) || String(id || '').toUpperCase();
const ALERT_TITLE = {trail: '回落提醒', mvrv: '指標提醒', nupl: '指標提醒', drift: '配置提醒', share: '配置提醒', stable: '配置提醒', chg: '漲跌提醒', pnl: '損益提醒', total: '價格提醒', coin: '價格提醒'};

// 2：支援「穩定幣占比」提醒；3：支援推播隱藏金額（mask）與每月一次以外的定期定額。網頁依此判斷舊版 Worker 要不要改由網頁推播
// 4：備註、賣出／買回動作與底倉換算、回落提醒、MVRV／NUPL
// 5：買回可以用 USDT／USDC 金額或可用穩定幣的 %，並檢查可用穩定幣
export const WORKER_VER = 5;

/* ---------------- 提醒計畫（和網頁 calc.js 相同的一份，改的時候兩邊要一起改） ---------------- */
export function alertPlan(a, {hold = 0, floor = 0, sold = 0, twd = 0, usd = 0, cash = null} = {}){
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
export function planText(p, sym, at, hide = false){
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
export function trailState(candles, days, price, now){
  if(!(price > 0) || !Array.isArray(candles)) return null;
  const from = Math.floor(now / 864e5) * 864e5 - days * 864e5;
  let high = 0, at = 0, first = Infinity;
  for(const c of candles) if(c.t >= from && c.high > 0){ if(c.t < first) first = c.t; if(c.high > high){ high = c.high; at = c.t; } }
  if(!high) return null;
  if(price > high){ high = price; at = now; }
  return {high, at, price, drop: (1 - price / high) * 100, covered: Math.round((now - first) / 864e5)};
}

// 指標資料超過 4 天沒更新就不判斷（來源停更時不用舊值觸發）
export const IND_STALE = 4 * 24 * 60 * 60 * 1000;
const IND_TTL = 3 * 60 * 60 * 1000, TRAIL_MAX_COINS = 10;
const isInd = k => k === 'mvrv' || k === 'nupl';
const stamp = (t, tz = 480) => { const d = new Date(t + tz * 60000).toISOString(); return `${d.slice(5, 7)}/${d.slice(8, 10)} ${d.slice(11, 16)}`; };
const waiting = (a, state, now) => { const f = (state.fired || {})[a.id]; return !(f && f.at >= (a.armedAt || 0) && !(a.kind === 'chg' && now - f.at >= CHG_REARM)); };

// 推播裡的動作、備註與稅務提醒（各一行）；數量依網頁最近一次同步的持倉計算
export function planLines(a, cfg, prices, now){
  const p = alertPlan(a, {hold: (cfg.eff || {})[a.coin] || 0, floor: (cfg.floors || {})[a.coin] || 0, sold: (cfg.sold || {})[a.coin] || 0, twd: prices[a.coin] ? prices[a.coin].twd : 0,
    usd: prices[a.coin] ? prices[a.coin].usd : 0, cash: cfg.cash == null ? null : cfg.cash});
  const out = [];
  if(p) out.push(`👉 ${planText(p, symOf(cfg, a.coin), stamp(now, cfg.tz), cfg.mask)}${cfg.updatedAt ? `，持倉同步於 ${stamp(cfg.updatedAt, cfg.tz)}` : ''}`);
  if(a.note) out.push(`📝 ${a.note}`);
  if(a.act === 'sell' && cfg.tax && cfg.tax.text && cfg.tax.year === localParts(now, cfg.tz).date.slice(0, 4)) out.push(`⚠ ${cfg.tax.text}`);
  return out;
}
// 檢查一次：回傳 {messages, state}（state 是新的物件，不改動傳入的）
// highs：{幣種: 日線 [{t, high}]}（回落提醒用）；指標值放在 state.ind {資產: {v, time, at}}
export function evaluate(cfg, prices, oldState, now, highs = {}){
  const state = JSON.parse(JSON.stringify(oldState || {}));
  state.fired = state.fired || {}; state.dca = state.dca || {}; state.events = state.events || [];
  const messages = [];
  const tot = totals(cfg.holdings, prices);
  const alertIds = new Set();
  for(const a of cfg.alerts || []){
    alertIds.add(a.id);
    // 已經在這次啟用之後觸發過：不再檢查（漲跌幅提醒 24 小時後重新啟用）
    if(!waiting(a, state, now)) continue;
    let cur = null, hitCoin = null, hit = false, more = {}, text = '';
    if(a.kind === 'chg'){
      cur = a.coin ? (prices[a.coin] && typeof prices[a.coin].chg24 === 'number' ? prices[a.coin].chg24 : null) : tot.chg24;
      if(cur === null || !isFinite(cur)) continue;
      hit = a.op === 'up' ? cur >= a.value : a.op === 'down' ? -cur >= a.value : Math.abs(cur) >= a.value;
    }else if(a.kind === 'trail'){ // 從近期高點回落 %
      const t = trailState(highs[a.coin], a.days, prices[a.coin] ? prices[a.coin].usd : 0, now);
      if(!t) continue;
      cur = t.drop; hit = cur >= a.value;
      more = {high: t.high, highAt: t.at};
      text = `高點 US$ ${fmt(t.high, t.high < 1 ? 8 : 2)}（${localParts(t.at, 0).date}），目前 US$ ${fmt(t.price, t.price < 1 ? 8 : 2)}，回落 ${cur.toFixed(2)}%`;
    }else if(isInd(a.kind)){ // MVRV／NUPL（每日）
      const m = (state.ind || {})[a.cm];
      if(!m || !(m.v > 0) || !(now - Date.parse(m.time) < IND_STALE)) continue;
      cur = a.kind === 'mvrv' ? m.v : 1 - 1 / m.v;
      hit = a.op === 'above' ? cur >= a.value : cur <= a.value;
      more = {time: m.time};
      text = `目前 ${a.kind.toUpperCase()} ${cur.toFixed(3)}，資料日期 ${m.time.slice(0, 10)}，來源 Coin Metrics，${stamp(m.at, cfg.tz)} 取得`;
    }else if(a.kind === 'stable'){ // 穩定幣占總資產 %
      if(!tot.complete || !(tot.twd > 0)) continue;
      cur = (cfg.stables || []).reduce((s, id)=>s + (Number((cfg.holdings || {})[id]) || 0) * (prices[id] ? prices[id].twd : 0), 0) / tot.twd * 100;
      hit = a.op === 'above' ? cur >= a.value : cur <= a.value;
    }else if(a.kind === 'pnl' || a.kind === 'share'){
      if(!tot.complete || !(tot.twd > 0)) continue;
      if(a.kind === 'pnl'){ if(!(cfg.cost && cfg.cost.complete && cfg.cost.total > 0)) continue; cur = (tot.twd - cfg.cost.total) / cfg.cost.total * 100; }
      else { const p = prices[a.coin], q = (cfg.holdings || {})[a.coin] || 0; if(!p || !(p.twd > 0)) continue; cur = q * p.twd / tot.twd * 100; }
      hit = a.op === 'above' ? cur >= a.value : cur <= a.value;
    }else if(a.kind === 'drift'){
      const d = driftOf((cfg.pfs || []).find(p=>p.id === a.pf), prices);
      if(!d) continue;
      cur = d.dev; hitCoin = d.id; hit = cur >= a.value;
    }else{
      if(a.kind === 'total'){ if(!tot.complete || !(tot.usd > 0)) continue; cur = a.cur === 'USD' ? tot.usd : tot.twd; }
      else { const p = prices[a.coin]; if(!p) continue; cur = a.cur === 'USD' ? p.usd : p.twd; }
      if(!(cur > 0)) continue;
      hit = a.op === 'above' ? cur >= a.value : cur <= a.value;
    }
    if(!hit) continue;
    state.fired[a.id] = {at: now, value: cur, ...(hitCoin ? {hitCoin} : {}), ...more, ...(a.coin && prices[a.coin] ? {px: {usd: prices[a.coin].usd, twd: prices[a.coin].twd}} : {})};
    const detail = text || (a.kind === 'chg' || a.kind === 'pnl' ? `目前 ${fmtPct(cur)}` : a.kind === 'share' || a.kind === 'stable' ? `目前 ${cur.toFixed(2)}%` : a.kind === 'drift' ? `目前 ${symOf(cfg, hitCoin)} 偏離 ${cur.toFixed(2)}%`
      : `目前 ${a.cur === 'USD' ? 'US$' : 'NT$'} ${fmt(cur, cur < 1 ? 8 : 2)}`);
    if(cfg.alertsPush !== false) messages.push([`🔔 ${a.act === 'sell' ? '🔴賣出｜' : a.act === 'buy' ? '🟢買回｜' : ''}${ALERT_TITLE[a.kind] || '提醒'}：${a.desc || a.id}${a.hide ? '' : `（${detail}）`}`, ...planLines(a, cfg, prices, now)].join('\n')); // hide：會透露總資產或均價，只說條件
    state.events.push({at: now, type: 'alert', id: a.id, value: cur});
  }
  for(const id of Object.keys(state.fired)) if(!alertIds.has(id)) delete state.fired[id]; // 已刪除的提醒

  const L = localParts(now, cfg.tz);
  for(const plan of cfg.dca || []){
    const due = dcaDue(plan, L.date);
    const key = plan.freq ? due : L.ym;
    if(!due || state.dca[plan.id] === key) continue;
    state.dca[plan.id] = key;
    if(cfg.alertsPush !== false) messages.push(`🔔 定期定額到期：${plan.desc || symOf(cfg, plan.coin)}（${due}），記得到網頁記錄。`);
    state.events.push({at: now, type: 'dca', id: plan.id});
  }
  if(cfg.daily && cfg.daily.on && L.hour >= Number(cfg.daily.hour || 0) && state.dailyLast !== L.date && tot.complete && tot.twd > 0){
    state.dailyLast = L.date;
    const lines = [`📊 ${L.date} 資產摘要`, cfg.mask ? '總資產：****（已隱藏金額）' : `總資產：NT$ ${fmt(tot.twd, 0)}（US$ ${fmt(tot.usd, 0)}）`];
    if(tot.chg24 !== null) lines.push(`24 小時：${fmtPct(tot.chg24)}`);
    if(cfg.cost && cfg.cost.complete && cfg.cost.total > 0){
      const pnl = tot.twd - cfg.cost.total;
      lines.push(cfg.mask ? `未實現損益：${fmtPct(pnl / cfg.cost.total * 100)}` : `未實現損益：${pnl >= 0 ? '+' : ''}${fmt(pnl, 0)} TWD（${fmtPct(pnl / cfg.cost.total * 100)}）`);
    }
    const top = Object.entries(cfg.holdings || {}).filter(([id, q])=>q > 0 && prices[id])
      .map(([id, q])=>({id, v: q * prices[id].twd})).sort((a, b)=>b.v - a.v).slice(0, 5);
    lines.push('前幾大：' + top.map(x=>`${symOf(cfg, x.id)} ${(x.v / tot.twd * 100).toFixed(1)}%`).join('、'));
    messages.push(lines.join('\n'));
  }
  if(state.events.length > MAX_EVENTS) state.events = state.events.slice(-MAX_EVENTS);
  return {messages, state};
}
// 要查價格的幣：持有的幣 + 幣價／漲跌提醒的幣 + 有偏離提醒的投資組合的幣
export function priceIds(cfg){
  const s = new Set(Object.keys(cfg.holdings || {}).filter(id=>cfg.holdings[id] > 0));
  for(const a of cfg.alerts || []) if(a.coin) s.add(a.coin);
  for(const p of cfg.pfs || []) for(const id of Object.keys(p.hold || {})) s.add(id);
  return [...s].sort();
}
// CoinGecko simple/price → {id: {usd, twd, chg24}}
export function parseCgPrices(j){
  const out = {};
  for(const [id, p] of Object.entries(j || {})){
    if(!(p && p.usd > 0)) continue;
    out[id] = {usd: p.usd, twd: p.twd > 0 ? p.twd : null, chg24: typeof p.usd_24h_change === 'number' ? p.usd_24h_change : null};
  }
  return out;
}
// 檢查網頁送來的設定，只留需要的欄位
export function sanitizeConfig(c){
  if(!c || typeof c !== 'object') throw new Error('設定格式不對');
  const num = v => (isFinite(Number(v)) ? Number(v) : 0);
  const map = m => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).filter(([k, v])=>/^[a-z0-9-]{1,80}$/.test(k) && isFinite(Number(v))).map(([k, v])=>[k, Number(v)]));
  const str = (v, n = 200) => String(v == null ? '' : v).slice(0, n);
  const alerts = (Array.isArray(c.alerts) ? c.alerts : []).slice(0, 200).filter(a=>a && a.id && ['total', 'coin', 'drift', 'chg', 'pnl', 'share', 'stable', 'trail', 'mvrv', 'nupl'].includes(a.kind))
    .map(a=>({id: str(a.id, 40), kind: a.kind, coin: a.coin ? str(a.coin, 80) : null, pf: a.pf ? str(a.pf, 40) : null, op: str(a.op, 10), cur: str(a.cur, 5),
              value: num(a.value), armedAt: num(a.armedAt), desc: str(a.desc), ...(a.hide ? {hide: true} : {}),
              ...(a.note ? {note: str(a.note, 400)} : {}), ...(['sell', 'buy'].includes(a.act) ? {act: a.act, pct: Math.min(100, Math.max(0, num(a.pct))), amt: Math.max(0, num(a.amt)), ...(['USDT', 'USDC'].includes(a.unit) ? {unit: a.unit} : {}), ...(num(a.cpct) > 0 ? {cpct: Math.min(100, num(a.cpct))} : {})} : {}),
              ...(a.kind === 'trail' ? {days: Math.min(300, Math.max(1, Math.round(num(a.days)) || 90))} : {}), ...(isInd(a.kind) ? {cm: /^[a-z0-9_]{1,20}$/.test(a.cm) ? a.cm : ''} : {})}));
  const pfs = (Array.isArray(c.pfs) ? c.pfs : []).slice(0, 50).map(p=>({id: str(p.id, 40), name: str(p.name, 60), hold: map(p.hold), target: map(p.target)}));
  const dca = (Array.isArray(c.dca) ? c.dca : []).slice(0, 100).map(x=>({id: str(x.id, 40), coin: str(x.coin, 80), amount: num(x.amount), day: num(x.day),
    start: str(x.start, 10), lastDone: str(x.lastDone, 10), active: x.active !== false, desc: str(x.desc),
    ...(['month', 'week', 'day'].includes(x.freq) ? {freq: x.freq, wd: Math.min(6, Math.max(0, num(x.wd))), every: Math.min(365, Math.max(1, Math.round(num(x.every)) || 1)),
      days: (Array.isArray(x.days) ? x.days : []).slice(0, 31).map(num).filter(d=>d >= 1 && d <= 31)} : {})}));
  const push = c.push || {};
  return {alerts, pfs, dca, holdings: map(c.holdings), symbols: Object.fromEntries(Object.entries(c.symbols || {}).slice(0, 500).map(([k, v])=>[str(k, 80), str(v, 15)])),
    cost: {total: num(c.cost && c.cost.total), complete: !!(c.cost && c.cost.complete)},
    push: {tgToken: str(push.tgToken), tgChat: str(push.tgChat, 40), dcHook: str(push.dcHook, 300)},
    stables: (Array.isArray(c.stables) ? c.stables : []).slice(0, 100).map(x=>str(x, 80)),
    eff: map(c.eff), floors: map(c.floors), sold: map(c.sold), cash: c.cash == null ? null : Math.max(0, num(c.cash)), tax: c.tax && c.tax.text ? {year: str(c.tax.year, 4), text: str(c.tax.text, 300)} : null,
    alertsPush: c.alertsPush !== false, daily: {on: !!(c.daily && c.daily.on), hour: num(c.daily && c.daily.hour)},
    mask: !!c.mask, tz: Math.max(-720, Math.min(840, num(c.tz))), updatedAt: num(c.updatedAt)};
}

// DefiLlama（用 CoinGecko 的幣種 id 查）→ 同樣的格式；價格太舊或可信度太低的不採用
const LLAMA_MAX_AGE = 2 * 60 * 60 * 1000;
export function parseLlamaPrices(px, pct, twdRate, now){
  const out = {};
  for(const [k, p] of Object.entries((px && px.coins) || {})){
    if(!k.startsWith('coingecko:') || !(p && p.price > 0) || !(now - p.timestamp * 1000 < LLAMA_MAX_AGE) || p.confidence < 0.5) continue;
    const c = pct && pct.coins ? pct.coins[k] : null;
    out[k.slice(10)] = {usd: p.price, twd: twdRate > 0 ? p.price * twdRate : null, chg24: typeof c === 'number' ? c : null};
  }
  return out;
}

/* ---------------- 網路 ---------------- */

async function sendPush(push, text){
  const res = [];
  if(push.tgToken && push.tgChat){
    const r = await fetch(`https://api.telegram.org/bot${push.tgToken}/sendMessage`, {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({chat_id: push.tgChat, text: text.slice(0, 4000), disable_web_page_preview: true})}).catch(e=>({ok: false, status: e.message}));
    res.push(['Telegram', r.ok, r.ok ? '已送出' : `HTTP ${r.status}`]);
  }
  if(push.dcHook && /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//.test(push.dcHook)){
    const r = await fetch(push.dcHook, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({content: text.slice(0, 1900)})})
      .catch(e=>({ok: false, status: e.message}));
    res.push(['Discord', r.ok, r.ok ? '已送出' : `HTTP ${r.status}`]);
  }
  return res;
}
async function getJson(url, name){
  const r = await fetch(url, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(15000)});
  if(!r.ok) throw new Error(`${name} HTTP ${r.status}`);
  return r.json();
}
async function fetchTwdRate(){
  try{ const v = Number((await getJson('https://api.coinbase.com/v2/exchange-rates?currency=USD', '匯率')).data.rates.TWD); if(v > 0) return v; }catch(e){}
  const v = Number((await getJson('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json', '匯率')).usd.twd);
  if(!(v > 0)) throw new Error('匯率格式不符');
  return v;
}
async function fetchLlama(ids, now){
  const out = {}, rate = await fetchTwdRate();
  for(let i = 0; i < ids.length; i += 100){
    const q = ids.slice(i, i + 100).map(id=>'coingecko:' + encodeURIComponent(id)).join(',');
    const [px, pct] = await Promise.all([getJson('https://coins.llama.fi/prices/current/' + q, 'DefiLlama'),
      getJson(`https://coins.llama.fi/percentage/${q}?period=24h`, 'DefiLlama').catch(()=>null)]); // 沒有漲跌幅時價格照用
    Object.assign(out, parseLlamaPrices(px, pct, rate, now));
  }
  if(ids.length && !Object.keys(out).length) throw new Error('DefiLlama 沒有價格');
  return out;
}
// CoinGecko 常擋 Cloudflare 的共用 IP（HTTP 429），失敗時整批改用 DefiLlama，不混用兩邊的價格
async function fetchPrices(ids, now){
  try{ return {prices: await fetchCg(ids), src: 'CoinGecko'}; }
  catch(e){
    try{ return {prices: await fetchLlama(ids, now), src: 'DefiLlama'}; }
    catch(e2){ throw new Error(`${e.message}；備用來源：${e2.message}`); }
  }
}
// 回落提醒用的日線最高價：依序試 Binance 公開行情、OKX、DefiLlama（每天一個取樣價）；最後收盤和現價差太多的不採用（同代號的別的幣）
async function fetchHighs(id, sym, days, cur, now){
  const errs = [], s = encodeURIComponent(sym), rows = l => (Array.isArray(l) ? l : []).map(c=>({t: Number(c[0]), high: Number(c[2]), close: Number(c[4])})).sort((a, b)=>a.t - b.t);
  const src = [
    async ()=>rows(await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${s}USDT&interval=1d&limit=${days + 1}`, 'Binance')),
    async ()=>rows((await getJson(`https://www.okx.com/api/v5/market/candles?instId=${s}-USDT&bar=1Dutc&limit=${Math.min(300, days + 1)}`, 'OKX')).data),
    async ()=>{ const k = 'coingecko:' + id, j = await getJson(`https://coins.llama.fi/chart/${encodeURIComponent(k)}?start=${Math.floor(now / 1000) - days * 86400}&span=${days + 1}&period=1d`, 'DefiLlama');
      return (((j.coins || {})[k] || {}).prices || []).map(p=>({t: p.timestamp * 1000, high: p.price, close: p.price})); }
  ];
  for(const [i, get] of src.entries()){
    if(i < 2 && !sym) continue;
    try{
      const l = (await get()).filter(c=>c.t > 0 && c.high > 0);
      if(l.length && Math.abs(l[l.length - 1].close / cur - 1) <= 0.25) return l;
      errs.push('沒有可用資料');
    }catch(e){ errs.push(e.message); }
  }
  throw new Error(`${sym || id} 最高價：${errs.join('、')}`);
}
// Coin Metrics 社群 API 的 MVRV（CapMVRVCur，每日）；NUPL = 1 − 1/MVRV
export function parseMvrv(j){
  const out = {};
  for(const x of (j && Array.isArray(j.data) ? j.data : [])){ const v = Number(x.CapMVRVCur); if(v > 0 && x.time && (!out[x.asset] || x.time > out[x.asset].time)) out[x.asset] = {v, time: x.time.slice(0, 19) + 'Z'}; }
  return out;
}
async function fetchMvrv(assets){
  return parseMvrv(await getJson(`https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=${assets.join(',')}&metrics=CapMVRVCur&frequency=1d&limit_per_asset=1`, 'Coin Metrics'));
}
// 還在監控中的回落與指標提醒需要的額外資料；失敗的部分只影響那些提醒，訊息放進 err
async function fetchExtra(cfg, prices, old, now){
  const live = (cfg.alerts || []).filter(a=>waiting(a, old, now)), err = [], highs = {}, need = {};
  for(const a of live) if(a.kind === 'trail' && prices[a.coin]) need[a.coin] = Math.max(need[a.coin] || 0, a.days);
  const ids = Object.keys(need);
  if(ids.length > TRAIL_MAX_COINS) err.push(`回落提醒一次最多檢查 ${TRAIL_MAX_COINS} 個幣`);
  await Promise.all(ids.slice(0, TRAIL_MAX_COINS).map(async id=>{
    try{ highs[id] = await fetchHighs(id, (cfg.symbols || {})[id] || '', need[id], prices[id].usd, now); }catch(e){ err.push(e.message); }
  }));
  let ind = old.ind;
  const assets = [...new Set(live.filter(a=>isInd(a.kind) && a.cm).map(a=>a.cm))].sort();
  if(assets.some(x=>!(ind && ind[x] && now - ind[x].at < IND_TTL))){
    try{ const got = await fetchMvrv(assets); ind = {...ind}; for(const [k, v] of Object.entries(got)) ind[k] = {...v, at: now}; }catch(e){ err.push(e.message); }
  }
  return {highs, ind, err: err.join('；')};
}
async function fetchCg(ids){
  const out = {};
  for(let i = 0; i < ids.length; i += 200){
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.slice(i, i + 200).join(','))}&vs_currencies=usd,twd&include_24hr_change=true`;
    const r = await fetch(url, {headers: {accept: 'application/json', 'user-agent': 'crypto-pie-worker'}});
    if(!r.ok) throw new Error(`CoinGecko HTTP ${r.status}`);
    Object.assign(out, parseCgPrices(await r.json()));
  }
  return out;
}
export async function runCheck(env, now = Date.now()){
  const cfg = await env.CP_KV.get('config', 'json');
  if(!cfg) return {skipped: '還沒有設定'};
  const old = (await env.CP_KV.get('state', 'json')) || {};
  let prices = {}, src = '', error = '';
  try{ ({prices, src} = await fetchPrices(priceIds(cfg), now)); }catch(e){ error = e.message; }
  const extra = error ? {err: ''} : await fetchExtra(cfg, prices, old, now);
  const {messages, state} = error ? {messages: [], state: JSON.parse(JSON.stringify(old))} : evaluate(cfg, prices, extra.ind ? {...old, ind: extra.ind} : old, now, extra.highs);
  for(const m of messages) await sendPush(cfg.push || {}, m);
  state.lastError = error || extra.err || '';
  const changed = JSON.stringify({...state, lastRun: 0}) !== JSON.stringify({...old, lastRun: 0});
  if(changed || !old.lastRun || now - old.lastRun >= LAST_RUN_GAP){
    state.lastRun = now;
    await env.CP_KV.put('state', JSON.stringify(state));
  }
  return {sent: messages.length, error: error || extra.err, src, priced: Object.keys(prices).length, wanted: priceIds(cfg).length};
}

/* ---------------- HTTP ---------------- */

function corsHeaders(env){
  return {'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': [...PROXY_HEADERS, 'authorization'].join(', '), 'Vary': 'Origin'};
}
function authed(req, env){
  const want = `Bearer ${env.CP_SECRET || ''}`, got = req.headers.get('authorization') || '';
  if(!env.CP_SECRET || got.length !== want.length) return false;
  let d = 0; for(let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}
export default {
  async fetch(req, env){
    const cors = corsHeaders(env);
    const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {...cors, 'content-type': 'application/json; charset=utf-8'}});
    if(req.method === 'OPTIONS') return new Response(null, {headers: cors});
    const url = new URL(req.url);
    const target = url.searchParams.get('url');
    if(target !== null){ // 交易所 API 代理
      if(!PROXY_RE.test(target)) return new Response('不允許的網址', {status: 400, headers: cors});
      const h = new Headers();
      for(const k of PROXY_HEADERS){ const v = req.headers.get(k); if(v) h.set(k, v); }
      const r = await fetch(target, {method: req.method, headers: h, body: req.method === 'POST' ? await req.text() : undefined});
      const out = new Response(r.body, r);
      for(const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    }
    if(url.pathname === '/' && req.method === 'GET') return json({ok: true, app: 'crypto-pie-worker'});
    if(!authed(req, env)) return json({error: '密鑰不正確'}, 401);
    if(!env.CP_KV) return json({error: '沒有綁定 KV（CP_KV）'}, 500);
    try{
      if(url.pathname === '/config' && req.method === 'POST'){
        const cfg = sanitizeConfig(await req.json());
        await env.CP_KV.put('config', JSON.stringify(cfg));
        return json({ok: true, v: WORKER_VER, alerts: cfg.alerts.length, coins: priceIds(cfg).length});
      }
      if(url.pathname === '/state' && req.method === 'GET') return json((await env.CP_KV.get('state', 'json')) || {});
      if(url.pathname === '/run' && req.method === 'POST') return json(await runCheck(env));
      if(url.pathname === '/test' && req.method === 'POST'){
        const cfg = (await env.CP_KV.get('config', 'json')) || {};
        const res = await sendPush(cfg.push || {}, '✅ 加密貨幣資產圓餅圖：Worker 測試訊息');
        return json({ok: true, res});
      }
    }catch(e){ return json({error: e.message}, 400); }
    return json({error: '找不到'}, 404);
  },
  async scheduled(event, env, ctx){ ctx.waitUntil(runCheck(env)); }
};
