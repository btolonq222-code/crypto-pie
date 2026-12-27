// 自動化測試：node tests/run-tests.js
// 把 calc.js（計算核心）和 app.js（主程式）放進 Node 的 vm 執行（DOM、網路、計時器都是假的），測計算與解析函式。
// 不需要安裝任何套件；時區固定為台北，讓 UTC 換算的結果固定。
process.env.TZ = 'Asia/Taipei';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// 任何屬性、任何呼叫都回傳自己的假物件（給 DOM、Chart 用）
function stub(){
  const f = function(){};
  return new Proxy(f, {
    get(t, k){
      if(k === Symbol.toPrimitive) return () => '';
      if(k === 'then') return undefined;
      if(k === 'length') return 0;
      if(!(k in t)) t[k] = stub();
      return t[k];
    },
    set(t, k, v){ t[k] = v; return true; },
    apply(){ return stub(); },
    construct(){ return stub(); }
  });
}
const store = new Map();
const localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
  clear: () => store.clear()
};
const document = {
  getElementById: () => stub(),
  querySelector: () => stub(),
  querySelectorAll: () => [],
  createElement: () => stub(),
  addEventListener(){},
  documentElement: {dataset: {theme: 'light'}},
  readyState: 'loading', // 不執行 initApp
  hidden: false,
  body: stub()
};
const ctx = {
  console, document, localStorage,
  STORE: {handles: () => false, get: () => null, set(){}, remove(){}, info: async () => ({}), locked: () => false, lockMeta: () => null},
  navigator: {onLine: true},
  location: {protocol: 'file:'},
  Chart: Object.assign(stub(), {defaults: stub(), register(){}}),
  ChartDataLabels: stub(),
  fetch: () => Promise.reject(new Error('測試中不連網')),
  setTimeout: () => 0, clearTimeout(){}, setInterval: () => 0, clearInterval(){},
  addEventListener(){}, innerWidth: 1200, getComputedStyle: () => stub(),
  Blob: function(){}, URL: {createObjectURL: () => '', revokeObjectURL(){}},
  TextDecoder, TextEncoder, crypto: globalThis.crypto, btoa, atob,
  Intl, Date, Math, JSON
};
ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);
// 和 index.html 的 APP_FILES 同樣的順序
for(const f of ['lock.js', 'calc.js', 'app.js', 'import.js', 'tx-tools.js', 'analysis.js', 'overview.js', 'insight.js', 'kline.js', 'plan.js', 'accounts.js']) vm.runInContext(src(f), ctx, {filename: f});
const run = code => vm.runInContext(code, ctx);

// ---------- 小型測試框架（支援 async 測試，依序執行） ----------
let pass = 0, fail = 0;
const queue = [];
function test(name, fn){ queue.push([name, fn]); }
function section(title){ queue.push([null, title]); }
function eq(a, b, msg){
  if(JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || ''} 預期 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}`);
}
function near(a, b, tol = 1e-6, msg){
  if(!(Math.abs(a - b) <= tol)) throw new Error(`${msg || ''} 預期約 ${b}，實際 ${a}`);
}
function ok(v, msg){ if(!v) throw new Error(msg || '條件不成立'); }

// 設定一個測試用的投資組合
function setPortfolio(p){
  run(`portfolios = [normalizePortfolio(${JSON.stringify(p)})]; activePf = portfolios[0].id;`);
}

section('交易計算');
test('平均成本法：買兩次、賣一次', ()=>{
  const r = run(`calcTxs([
    {date:'2024-01-01', coin:'bitcoin', type:'buy', qty:1, price:100, fee:0},
    {date:'2024-02-01', coin:'bitcoin', type:'buy', qty:1, price:200, fee:10},
    {date:'2024-03-01', coin:'bitcoin', type:'sell', qty:1, price:300, fee:5}
  ]).bitcoin`);
  near(r.qty, 1); near(r.cost, 155); near(r.realized, 300 - 5 - 155);
  eq(r.years['2024'].sells, 1);
});
test('空投/質押收益是零成本、賣出整筆算獲利', ()=>{
  const r = run(`calcTxs([normalizeTx({date:'2024-01-01', coin:'ethereum', type:'reward', qty:2, price:999, fee:9}),
                          normalizeTx({date:'2024-02-01', coin:'ethereum', type:'sell', qty:1, price:50, fee:0})]).ethereum`);
  near(r.qty, 1); near(r.cost, 0); near(r.realized, 50);
});
test('超賣：超出部分視為零成本並標記', ()=>{
  const r = run(`calcTxs([{date:'2024-01-01', coin:'x', type:'buy', qty:1, price:10, fee:0},
                          {date:'2024-01-02', coin:'x', type:'sell', qty:3, price:20, fee:0}]).x`);
  ok(r.oversell); near(r.qty, 0); near(r.realized, 60 - 10);
});
test('扣幣手續費：成本認列為已實現損失', ()=>{
  const r = run(`calcTxs([{date:'2024-01-01', coin:'x', type:'buy', qty:10, price:10, fee:0},
                          {date:'2024-01-02', coin:'x', type:'fee', qty:1, price:0, fee:0}]).x`);
  near(r.qty, 9); near(r.cost, 90); near(r.realized, -10);
});
test('XIRR：一年 10%', ()=>{
  near(run(`xirr([['2023-01-01', -100], ['2024-01-01', 110]])`), 0.1 * 365 / 365, 2e-3);
});
test('XIRR：期間不足 30 天回傳 null', ()=>{
  eq(run(`xirr([['2024-01-01', -100], ['2024-01-10', 110]])`), null);
});
test('對帳：少了補轉入、多了補轉出', ()=>{
  const txs = `[{date:'2024-01-01', coin:'x', type:'buy', qty:1, price:10, fee:0}]`;
  const a = run(`planRecon(${txs}, 'x', 3, 0)`);
  eq(a.kind, 'in'); near(a.qty, 2, 1e-9);
  const b = run(`planRecon(${txs}, 'x', 0.4, 0)`);
  eq(b.kind, 'out'); near(b.qty, 0.6, 1e-9);
  eq(run(`planRecon(${txs}, 'x', 1, 0)`), null);
});
test('對帳：有超賣時用二分搜尋算期初', ()=>{
  const p = run(`planRecon([{date:'2024-01-01', coin:'x', type:'sell', qty:2, price:10, fee:0},
                            {date:'2024-01-02', coin:'x', type:'buy', qty:1, price:10, fee:0}], 'x', 2, 0)`);
  // 不補時：賣 2（超賣歸零）再買 1 = 1；要剩 2，期初必須 3（不是 2 − 1 = 1）
  eq(p.kind, 'in'); near(p.qty, 3, 1e-6);
});
test('normalizeTx：不需要單價的類型強制為 0', ()=>{
  const t = run(`normalizeTx({date:'2024-01-01', coin:'x', type:'out', qty:1, price:5, fee:1})`);
  eq([t.price, t.fee], [0, 0]);
  eq(run(`normalizeTx({date:'2024/01/01', coin:'x', type:'buy', qty:1, price:1})`), null);
});

section('報酬與回撤');
test('時間加權報酬：扣除期間投入的資金', ()=>{
  // 第 2 天投入 100：220 /（100 + 100）= +10%；第 3 天 230/220
  const r = run(`twrIndex([{date:'2024-01-01', v:100, fx:30}, {date:'2024-01-02', v:220, fx:30}, {date:'2024-01-03', v:230, fx:30}],
                          new Map([['2024-01-02', 100]]), true)`);
  near(r.idx[2], 1.1 * 230 / 220); eq(r.flowDays, 1);
});
test('時間加權報酬：起點當天以前的進出不算、USD 檢視用當天匯率換算', ()=>{
  const r = run(`twrIndex([{date:'2024-01-05', v:100, fx:30}, {date:'2024-01-08', v:110, fx:30}],
                          new Map([['2024-01-01', 999], ['2024-01-06', -300]]), false)`);
  // 取回 300 TWD = 10 USD：110 /（100 − 10）
  near(r.idx[1], 110 / 90);
});
test('dailyNetInflows：買入是投入、賣出是取回', ()=>{
  setPortfolio({id:'t', name:'t', cryptos:['bitcoin'], holding:{}, cost:{}, target:{}, txs:[
    {date:'2024-01-01', coin:'bitcoin', type:'buy', qty:1, price:100, fee:1},
    {date:'2024-01-03', coin:'bitcoin', type:'sell', qty:0.5, price:300, fee:0}]});
  const m = run(`[...dailyNetInflows()]`);
  eq(m, [['2024-01-01', 101], ['2024-01-03', -150]]);
});
test('最大回撤', ()=>{
  const r = run(`maxDrawdown([100, 120, 60, 90, 130, 117])`);
  near(r.dd, -0.5); eq([r.peak, r.low], [1, 2]);
  eq(run(`maxDrawdown([1, 2, 3]).dd`), 0);
});

section('提醒');
test('總資產 24h 漲跌 %', ()=>{
  setPortfolio({id:'t', name:'t', cryptos:['bitcoin', 'ethereum'], holding:{bitcoin:1, ethereum:10}, cost:{}, target:{}, txs:[]});
  // BTC 現在 110（+10%，昨天 100）、ETH 現在 9 × 10 = 90（−10%，昨天 100）→ 200 / 200 = 0%
  near(run(`totalChg24({bitcoin:{usd:110, chg24:10}, ethereum:{usd:9, chg24:-10}})`), 0, 1e-9);
  eq(run(`totalChg24({bitcoin:{usd:110, chg24:10}})`), null, '缺價格時');
});
test('漲跌幅提醒：觸發、24 小時後自動重新啟用', ()=>{
  run(`priceAlerts = [{id:'a', kind:'chg', coin:'bitcoin', op:'down', cur:'%', value:10, active:true, triggeredAt:null}]`);
  run(`checkAlerts({bitcoin:{usd:1, twd:30, chg24:-5}}, true)`);
  ok(run(`priceAlerts[0].active`), '跌 5% 不該觸發');
  run(`checkAlerts({bitcoin:{usd:1, twd:30, chg24:-12}}, true)`);
  ok(!run(`priceAlerts[0].active`), '跌 12% 應該觸發');
  near(run(`priceAlerts[0].hitValue`), -12);
  run(`priceAlerts[0].triggeredAt = Date.now() - 25*60*60*1000`);
  run(`checkAlerts({bitcoin:{usd:1, twd:30, chg24:-1}}, true)`);
  ok(run(`priceAlerts[0].active`), '24 小時後應重新啟用');
});
test('漲跌幅提醒：漲跌幅（雙向）', ()=>{
  run(`priceAlerts = [{id:'b', kind:'chg', coin:null, op:'abs', cur:'%', value:5, active:true, triggeredAt:null}]`);
  setPortfolio({id:'t', name:'t', cryptos:['bitcoin'], holding:{bitcoin:1}, cost:{}, target:{}, txs:[]});
  run(`checkAlerts({bitcoin:{usd:1, twd:30, chg24:6}}, false)`);
  ok(run(`priceAlerts[0].active`), '總資產價格不完整時不檢查');
  run(`checkAlerts({bitcoin:{usd:1, twd:30, chg24:-6}}, true)`);
  ok(!run(`priceAlerts[0].active`));
});
test('價格提醒（≥）', ()=>{
  run(`priceAlerts = [{id:'c', kind:'coin', coin:'bitcoin', op:'above', cur:'USD', value:100, active:true, triggeredAt:null}]`);
  run(`checkAlerts({bitcoin:{usd:99, twd:3000, chg24:0}}, true)`);
  ok(run(`priceAlerts[0].active`));
  run(`checkAlerts({bitcoin:{usd:101, twd:3000, chg24:0}}, true)`);
  ok(!run(`priceAlerts[0].active`));
});

section('匯入解析');
const parse = (text) => run(`parseOkxCsv('t.csv', ${JSON.stringify(text)})`);
test('OKX 委託紀錄：市價單以金額還原數量、手續費扣幣', ()=>{
  const csv = '\ufeffOrder ID,Order Time,Instrument,Symbol,Side,Order Type,Order Amount,Filled Amount,Amount Unit,Avg. Filled Price,Fee,Fee Unit\n' +
    '1,2024-05-01 10:00:00,Spot,BTC-USDT,buy,market,100,0.0016,BTC,62500,-0.0000016,BTC\n' +
    '2,2024-05-02 10:00:00,Swap,BTC-USDT-SWAP,buy,limit,1,1,BTC,60000,0,USDT\n' +
    '3,2024-05-03 10:00:00,Spot,ETH-USDT,sell,limit,1,1,ETH,3000,-3,USDT\n';
  const r = parse(csv);
  eq(r.format, 'order'); eq(r.recs.length, 2); eq(r.sk.swap, 1);
  near(r.recs[0].qty, 0.0016 - 0.0000016, 1e-12);
  near(r.recs[1].feeUsd, 3); near(r.recs[1].quoteAmt, 2997);
});
test('OKX 交易帳單：成交依訂單合併、理財收益記成收益', ()=>{
  const csv = 'id,Order id,Time,Trade Type,Symbol,Amount,Filled Price,Fee,Fee Unit,Balance Change,Balance Unit\n' +
    'a1,o1,2024-05-01 10:00:00,Spot,BTC-USDT,0.5,60000,-0.0005,BTC,0.4995,BTC\n' +
    'a2,o1,2024-05-01 10:00:00,Spot,BTC-USDT,0.5,60000,0,USDT,-30000,USDT\n' +
    'a3,,2024-05-02 08:00:00,Simple Earn interest,,0,0,0,,0.01,ETH\n' +
    'a4,,2024-05-03 08:00:00,Something odd,,0,0,0,,1,ETH\n';
  const r = parse(csv);
  eq(r.format, 'bill');
  const trade = r.recs.find(x=>x.kind === 'trade'), rw = r.recs.find(x=>x.kind === 'reward');
  near(trade.qty, 0.4995); eq(trade.side, 'buy'); near(trade.priceUsd, 60000);
  eq([rw.sym, rw.side, rw.qty], ['ETH', 'reward', 0.01]);
  eq(r.otherTypes, {'Something odd': 1});
});
test('Binance 成交紀錄：UTC 轉台北時間、單位拆分', ()=>{
  const csv = 'Date(UTC),Pair,Side,Price,Executed,Amount,Fee\n' +
    '2024-05-01 20:00:00,1INCHUSDT,BUY,0.5,100.01INCH,50.0USDT,0.11INCH\n' +
    '2024-05-01 20:00:00,ETHBTC,SELL,0.05,1ETH,0.05BTC,0.0001BTC\n';
  const r = parse(csv);
  eq(r.format, 'binance'); eq(r.recs.length, 1); eq(r.sk.quote, 1);
  eq(r.recs[0].sym, '1INCH'); eq(r.recs[0].date, '2024-05-02'); near(r.recs[0].qty, 99.9);
});
test('Binance 帳戶明細：收益、充值、內部搬移、兩位數年份', ()=>{
  const csv = 'User_ID,UTC_Time,Account,Operation,Coin,Change,Remark\n' +
    '1,24-05-01 20:00:00,Earn,Simple Earn Flexible Interest,USDT,0.5,\n' +
    '1,24-05-01 20:00:00,Earn,Simple Earn Flexible Interest,USDT,0.5,\n' +
    '1,2024-05-02 01:00:00,Spot,Simple Earn Flexible Subscription,USDT,-100,\n' +
    '1,2024-05-02 01:00:00,Spot,Deposit,BTC,0.1,\n' +
    '1,2024-05-02 01:00:00,Spot,Withdraw,ETH,-1,\n' +
    '1,2024-05-02 01:00:00,Spot,Transaction Buy,BTC,0.1,\n' +
    '1,2024-05-02 01:00:00,Spot,Deposit,TWD,1000,\n' +
    '1,2024-05-02 01:00:00,Spot,Mystery,BTC,1,\n';
  const r = parse(csv);
  eq(r.format, 'bnstmt');
  const rw = r.recs.filter(x=>x.kind === 'reward');
  eq(rw.length, 2); ok(rw[0].src !== rw[1].src, '同內容兩筆要有不同的來源代碼');
  eq(rw[0].date, '2024-05-02');
  eq(r.recs.filter(x=>x.kind === 'transfer').map(x=>[x.sym, x.side, x.qty]), [['BTC', 'in', 0.1], ['ETH', 'out', 1]]);
  eq([r.sk.internal, r.sk.trade, r.sk.fiat], [1, 1, 1]);
  eq(r.otherTypes, {Mystery: 1});
});
test('MAX 提領紀錄：略過台幣與未完成', ()=>{
  const r = parse('Date,Currency,Amount,Txid,Status\n2024-05-01 10:00:00,btc,0.1,abc,done\n2024-05-01,twd,100,,done\n2024-05-02,eth,1,x,pending\n');
  eq(r.format, 'max'); eq(r.recs.length, 1); eq(r.recs[0].sym, 'BTC'); eq([r.sk.fiat, r.sk.other], [1, 1]);
});
test('成交明細 Trade Details 會被拒絕', ()=>{
  let msg = '';
  try{ parse('Trade ID,Order ID\n1,2\n'); }catch(e){ msg = e.message; }
  ok(/成交明細/.test(msg));
});

section('其他');
test('CSV 防公式注入', ()=>{
  eq(run(`csvCell('=SUM(A1)')`), "'=SUM(A1)");
  eq(run(`csvCell('a,b')`), '"a,b"');
  eq(run(`csvCell(-5)`), '-5');
});
test('歷史紀錄清理：去掉 0、保留回推標記、依日期排序', ()=>{
  const h = run(`sanitizeHistory([{date:'2024-01-02', value:2, est:true}, {date:'2024-01-01', value:1, twd:30}, {date:'2024-01-03', value:0}, {date:'bad', value:1}])`);
  eq(h, [{date:'2024-01-01', value:1, twd:30}, {date:'2024-01-02', value:2, est:true}]);
});
test('定期定額分配：資金先補最缺的幣', ()=>{
  const r = run(`calcContribution([{id:'a', target:50, twd:1, vTWD:100}, {id:'b', target:50, twd:1, vTWD:0}], 100, 100)`);
  near(r.find(x=>x.r.id === 'b').add, 100, 1e-6); near(r.find(x=>x.r.id === 'a').add, 0, 1e-6);
});
test('CSV 解析：引號、逗號、換行', ()=>{
  eq(run(`parseCSV('a,"b,""c""",d\\r\\n1,"x\\ny",3')`), [['a', 'b,"c"', 'd'], ['1', 'x\ny', '3']]);
});

require('./more-tests.js')({test, section, run, eq, near, ok, setPortfolio});

let finished = false;
process.on('exit', ()=>{ if(!finished){ console.log('\n✗ 測試沒有跑完：有一項在等待永遠不會完成的工作'); process.exitCode = 1; } });
(async()=>{
  for(const [name, fn] of queue){
    if(name === null){ console.log(fn); continue; }
    try{ await fn(); pass++; console.log('  ✓ ' + name); }
    catch(e){ fail++; console.log('  ✗ ' + name + '\n      ' + (e && e.message || e)); }
  }
  console.log(`\n${pass} 通過，${fail} 失敗`);
  finished = true;
  process.exit(fail ? 1 : 0);
})();
