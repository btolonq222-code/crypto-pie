// 第二批測試：成本法、報稅、標籤、風險、回測、定期定額、交易所與鏈上餘額、同步加密等。
// 由 run-tests.js 載入（共用同一個 vm 環境與測試框架）。
const nodeCrypto = require('crypto');

module.exports = ({test, section, run, eq, near, ok, setPortfolio})=>{
  const txs = list => JSON.stringify(list);

  section('成本計算方式（FIFO）與處分明細');
  test('FIFO：先賣最早買的批次', ()=>{
    const r = run(`calcTxs(${txs([
      {id:'a', date:'2024-01-01', coin:'x', type:'buy', qty:1, price:100, fee:0},
      {id:'b', date:'2024-02-01', coin:'x', type:'buy', qty:1, price:200, fee:0},
      {id:'c', date:'2024-03-01', coin:'x', type:'sell', qty:1, price:300, fee:0}])}, 'fifo').x`);
    near(r.realized, 200); near(r.cost, 200); near(r.qty, 1);
    const a = run(`calcTxs(${txs([
      {date:'2024-01-01', coin:'x', type:'buy', qty:1, price:100, fee:0},
      {date:'2024-02-01', coin:'x', type:'buy', qty:1, price:200, fee:0},
      {date:'2024-03-01', coin:'x', type:'sell', qty:1, price:300, fee:0}])}, 'avg').x`);
    near(a.realized, 150, 1e-9, '平均成本法');
  });
  test('FIFO：跨批次賣出、手續費算進批次成本', ()=>{
    const r = run(`calcTxs(${txs([
      {date:'2024-01-01', coin:'x', type:'buy', qty:2, price:100, fee:10},
      {date:'2024-01-02', coin:'x', type:'buy', qty:2, price:200, fee:0},
      {date:'2024-01-03', coin:'x', type:'sell', qty:3, price:300, fee:9}])}, 'fifo').x`);
    // 賣 3：第一批 2 單位（成本 210）+ 第二批 1 單位（成本 200）
    near(r.realized, 900 - 9 - 410); near(r.cost, 200); near(r.qty, 1);
  });
  test('FIFO：超賣時超出部分零成本、清空後重新開始', ()=>{
    const r = run(`calcTxs(${txs([
      {date:'2024-01-01', coin:'x', type:'buy', qty:1, price:100, fee:0},
      {date:'2024-01-02', coin:'x', type:'sell', qty:2, price:50, fee:0},
      {date:'2024-01-03', coin:'x', type:'buy', qty:1, price:70, fee:0}])}, 'fifo').x`);
    ok(r.oversell); near(r.realized, 100 - 100); near(r.cost, 70); near(r.qty, 1);
  });
  test('FIFO：轉出與扣幣手續費依批次移走成本', ()=>{
    const r = run(`calcTxs(${txs([
      {date:'2024-01-01', coin:'x', type:'buy', qty:1, price:100, fee:0},
      {date:'2024-01-02', coin:'x', type:'buy', qty:1, price:300, fee:0},
      {date:'2024-01-03', coin:'x', type:'fee', qty:0.5, price:0, fee:0},
      {date:'2024-01-04', coin:'x', type:'out', qty:0.5, price:0, fee:0}])}, 'fifo').x`);
    near(r.realized, -50); near(r.cost, 300); eq(r.sales.length, 1); eq(r.sales[0].type, 'fee');
  });
  test('處分明細記下交易 id 與標籤', ()=>{
    const s = run(`calcTxs([normalizeTx({id:'b1', date:'2024-01-01', coin:'x', type:'buy', qty:2, price:10, fee:0}),
                            normalizeTx({id:'s1', date:'2024-06-01', coin:'x', type:'sell', qty:1, price:30, fee:1, tag:' 波段 '})]).x.sales`);
    eq(s.length, 1); eq([s[0].txId, s[0].tag, s[0].type], ['s1', '波段', 'sell']); near(s[0].realized, 30 - 1 - 10);
  });
  test('setCostMethod：不認得的方法退回平均成本法；calcTxs 的參數不影響全域設定', ()=>{
    eq(run(`setCostMethod('xyz')`), 'avg');
    run(`calcTxs([], 'fifo')`);
    eq(run(`costMethod`), 'avg');
    eq(run(`newTxStat().m`), 'avg');
  });
  test('normalizeTx：保留標籤（最多 20 字）、空白標籤不存', ()=>{
    eq(run(`normalizeTx({date:'2024-01-01', coin:'x', type:'buy', qty:1, price:1, tag:'${'長'.repeat(25)}'}).tag.length`), 20);
    eq(run(`'tag' in normalizeTx({date:'2024-01-01', coin:'x', type:'buy', qty:1, price:1, tag:'   '})`), false);
  });
  test('XIRR：不規則現金流（牛頓法結果代回 NPV ≈ 0）', ()=>{
    const flows = [['2022-01-15', -1000], ['2022-07-01', -500], ['2023-03-10', 300], ['2024-02-01', -200], ['2024-12-31', 1900]];
    const r = run(`xirr(${JSON.stringify(flows)})`);
    const t0 = Date.parse('2022-01-15T00:00:00');
    const npv = flows.reduce((s, [d, a])=>s + a / Math.pow(1 + r, (Date.parse(d + 'T00:00:00') - t0) / 864e5 / 365), 0);
    near(npv, 0, 1e-4);
    eq(run(`xirr([['2024-01-01', -100], ['2024-06-01', -100]])`), null, '只有投入');
  });
  test('XIRR：大量現金流不會因為展開運算子爆掉', ()=>{
    const r = run(`(function(){ const f = []; for(let i = 0; i < 200000; i++) f.push(['2020-01-01', -1]); f.push(['2021-01-01', 220000]); return xirr(f); })()`);
    near(r, 0.1, 1e-3);
  });

  section('對帳邊界');
  test('實際為 0：全部轉出', ()=>{
    const p = run(`planRecon([{date:'2024-01-01', coin:'x', type:'buy', qty:2, price:10, fee:0}], 'x', 0, 0)`);
    eq([p.kind, p.qty], ['out', 2]);
  });
  test('沒有交易：補一筆今天的轉入', ()=>{
    const p = run(`planRecon([], 'x', 1.5, 42)`);
    eq([p.kind, p.qty, p.price, p.date], ['in', 1.5, 42, run(`localDateStr()`)]);
  });
  test('只有轉出（全部超賣）：期初要補足', ()=>{
    const p = run(`planRecon([{date:'2024-05-01', coin:'x', type:'out', qty:3, price:0, fee:0}], 'x', 1, 0)`);
    eq(p.kind, 'in'); near(p.qty, 4, 1e-6); eq(p.date, '2024-05-01');
  });
  test('別的幣不影響', ()=>{
    eq(run(`planRecon([{date:'2024-01-01', coin:'y', type:'buy', qty:2, price:10, fee:0}], 'x', 0, 0)`), null);
  });

  section('只買不賣試算');
  test('金額足夠時，分配總和等於投入金額、投入後剛好達標', ()=>{
    const r = run(`calcContribution([{id:'a', target:60, twd:1, vTWD:500}, {id:'b', target:40, twd:2, vTWD:500}], 1000, 1000)`);
    near(r.reduce((s, x)=>s + x.add, 0), 1000, 1e-6);
    near(r.find(x=>x.r.id === 'a').after, 60, 1e-6);
    near(r.find(x=>x.r.id === 'b').qty, 150, 1e-6); // b 要從 500 補到 800：300 TWD ÷ 2
  });
  test('只有沒有價格的目標幣：回傳 null', ()=>{
    eq(run(`calcContribution([{id:'a', target:100, twd:0, vTWD:0}], 0, 100)`), null);
  });

  section('台灣報稅輔助');
  const taxItems = `[{pf:{name:'海外', region:'overseas'}, stats: calcTxs(${txs([
      {date:'2024-01-01', coin:'x', type:'buy', qty:10, price:100, fee:0},
      {date:'2024-05-01', coin:'x', type:'sell', qty:5, price:300, fee:10},
      {date:'2024-06-01', coin:'x', type:'sell', qty:5, price:50, fee:0},
      {date:'2025-01-02', coin:'y', type:'buy', qty:1, price:100, fee:0},
      {date:'2025-03-01', coin:'y', type:'sell', qty:1, price:90, fee:0}])})},
    {pf:{name:'國內', region:'domestic'}, stats: calcTxs(${txs([
      {date:'2024-02-01', coin:'z', type:'buy', qty:1, price:100, fee:0},
      {date:'2024-08-01', coin:'z', type:'sell', qty:1, price:150, fee:0}])})}]`;
  test('依年度與境內外彙總，損益互抵', ()=>{
    const r = run(`taxYearReport(${taxItems}, 2024)`);
    eq(r.rows.length, 3);
    eq(r.rows.map(x=>x.date), ['2024-05-01', '2024-06-01', '2024-08-01']);
    near(r.sum.overseas.gain, 1500 - 10 - 500); near(r.sum.overseas.loss, 250); near(r.sum.overseas.net, 990 - 250);
    near(r.sum.domestic.net, 50); eq(r.sum.domestic.count, 1);
    eq(run(`taxYears(${taxItems})`), ['2025', '2024']);
  });
  test('最低稅負：未達 100 萬不計入；達到全數計入', ()=>{
    const a = run(`amtEstimate({overseasNet: 999999, netIncome: 9000000, regularTax: 0})`);
    eq(a.included, 0); near(a.basicTax, (9000000 - 7500000) * 0.2);
    const b = run(`amtEstimate({overseasNet: 2000000, netIncome: 7000000, regularTax: 100000})`);
    eq(b.included, 2000000); near(b.basicTax, 300000); near(b.due, 200000);
    eq(run(`amtEstimate({overseasNet: -50000}).overseas`), 0, '淨損失以 0 計');
  });

  section('標籤損益');
  test('投入依交易的標籤、已實現依賣出那一筆的標籤', ()=>{
    const r = run(`(function(){ const t = [
      normalizeTx({date:'2024-01-01', coin:'x', type:'buy', qty:2, price:100, fee:0, tag:'長期'}),
      normalizeTx({date:'2024-02-01', coin:'x', type:'buy', qty:2, price:200, fee:0, tag:'波段'}),
      normalizeTx({date:'2024-03-01', coin:'x', type:'sell', qty:1, price:400, fee:4, tag:'波段'}),
      normalizeTx({date:'2024-04-01', coin:'x', type:'reward', qty:1, price:0, fee:0})];
      return tagReport([{txs: t, stats: calcTxs(t)}]); })()`);
    eq(r.map(x=>x.tag), ['波段', '長期', '']);
    const w = r[0];
    eq([w.count, w.sells], [2, 1]); near(w.invested, 400); near(w.proceeds, 396); near(w.realized, 400 - 4 - 150);
    near(r[1].invested, 200); near(r[1].realized, 0);
  });

  section('風險指標');
  test('每日報酬、波動度、Sharpe', ()=>{
    const d = run(`dailyReturns([100, 110, 0, 99, 99])`);
    eq(d.length, 2); near(d[0], 0.1); near(d[1], 0);
    const s = run(`riskStats([0.01, -0.01, 0.01, -0.01], 0)`);
    near(s.mean, 0); near(s.vol, Math.sqrt(4 / 3 * 0.0001) * Math.sqrt(365));
    near(s.sharpe, 0); ok(s.sortino !== null && s.sortino <= 0);
    near(s.total, 1.01 * 0.99 * 1.01 * 0.99 - 1);
    eq(run(`riskStats([0.01], 0)`), null);
    eq(run(`riskStats([0.01, 0.01, 0.01], 0).sharpe`), null, '沒有波動');
  });
  test('相關係數與 beta', ()=>{
    near(run(`correlation([1, 2, 3, 4], [2, 4, 6, 8])`), 1);
    near(run(`correlation([1, 2, 3, 4], [4, 3, 2, 1])`), -1);
    eq(run(`correlation([1, 1, 1], [1, 2, 3])`), null);
    near(run(`beta([0.02, -0.04, 0.06], [0.01, -0.02, 0.03])`), 2);
  });
  test('alignedReturns：只用每個幣都有價格的日子', ()=>{
    const r = run(`alignedReturns({a:{'d1':1,'d2':2,'d3':4,'d4':8}, b:{'d1':1,'d3':3,'d4':3}}, ['d1','d2','d3','d4'])`);
    eq(r.dates, ['d1', 'd3', 'd4']); eq(r.rets.a, [3, 1]); eq(r.rets.b, [2, 0]);
  });

  section('再平衡回測');
  const px = `{a:{'2024-01-30':1,'2024-01-31':1,'2024-02-01':1}, b:{'2024-01-30':1,'2024-01-31':2,'2024-02-01':1}}`;
  const dates = `['2024-01-30','2024-01-31','2024-02-01']`;
  test('買入持有', ()=>{
    const r = run(`backtestRebalance(${px}, ${dates}, {a:0.5, b:0.5}, {mode:'none'})`);
    eq(r.values, [100, 150, 100]); eq(r.rebalances, 0);
  });
  test('偏離門檻再平衡（含手續費）', ()=>{
    const r = run(`backtestRebalance(${px}, ${dates}, {a:1, b:1}, {mode:'threshold', threshold:0.05})`);
    eq(r.values, [100, 150, 112.5]); eq(r.rebalances, 2, '第 2 天偏離後再平衡、第 3 天又偏離');
    const f = run(`backtestRebalance(${px}, ${dates}, {a:0.5, b:0.5}, {mode:'threshold', threshold:0.05, feeRate:0.01})`);
    near(f.values[1], 149.5); eq(f.rebalances, 2); ok(f.fees > 0.5 && f.final < 112.5, '每次再平衡都扣手續費');
  });
  test('每月再平衡：跨月才觸發', ()=>{
    const r = run(`backtestRebalance(${px}, ${dates}, {a:0.5, b:0.5}, {mode:'monthly'})`);
    eq(r.rebalances, 1); eq(r.values, [100, 150, 100]); // 2/1 用當天價格再平衡，不改變當天的總值
  });
  test('缺價格沿用前一天、從都有價格的那天開始', ()=>{
    const r = run(`backtestRebalance({a:{'d1':1,'d2':1,'d3':2}, b:{'d2':1,'d4':2}}, ['d1','d2','d3','d4'], {a:0.5, b:0.5})`);
    eq(r.dates, ['d2', 'd3', 'd4']); eq(r.values, [100, 150, 200]);
    eq(run(`backtestRebalance({a:{}}, ['d1'], {a:1})`), null);
  });

  section('定期定額排程');
  const plan = o => JSON.stringify(Object.assign({id:'p', pfId:'x', coin:'bitcoin', amount:1000, day:10, feePct:0.5, active:true, lastDone:'', start:''}, o));
  test('扣款日前不到期、當天與之後到期、處理過就不再到期', ()=>{
    eq(run(`dcaDue(${plan()}, '2024-05-09')`), null);
    eq(run(`dcaDue(${plan()}, '2024-05-10')`), '2024-05-10');
    eq(run(`dcaDue(${plan()}, '2024-05-31')`), '2024-05-10');
    eq(run(`dcaDue(${plan({lastDone:'2024-05'})}, '2024-05-31')`), null);
    eq(run(`dcaDue(${plan({active:false})}, '2024-05-31')`), null);
    eq(run(`dcaDue(${plan({start:'2024-05-20'})}, '2024-05-25')`), null, '開始日期之後才算');
    eq(run(`dcaDue(${plan({day:31})}, '2024-02-28')`), '2024-02-28', '最多 28 號');
  });
  test('下一次扣款日', ()=>{
    eq(run(`dcaNext(${plan()}, '2024-05-01')`), '2024-05-10');
    eq(run(`dcaNext(${plan({lastDone:'2024-05'})}, '2024-05-20')`), '2024-06-10');
    eq(run(`dcaNext(${plan({lastDone:'2024-12'})}, '2024-12-20')`), '2025-01-10');
    eq(run(`dcaNext(${plan({start:'2024-08-15'})}, '2024-05-01')`), '2024-09-10');
  });
  test('換成交易：手續費從金額扣、數量 = 剩下金額 ÷ 價格', ()=>{
    const t = run(`dcaTx(${plan()}, 2000, '2024-05-10')`);
    eq([t.type, t.fee, t.date, t.note], ['buy', 5, '2024-05-10', '定期定額']); near(t.qty, 995 / 2000);
    eq(run(`dcaTx(${plan()}, 0, '2024-05-10')`), null);
  });

  section('交易所 API 與鏈上餘額');
  test('OKX 簽章與 Node crypto 一致', async ()=>{
    const ts = '2024-01-01T00:00:00.000Z', path = '/api/v5/account/balance';
    const want = nodeCrypto.createHmac('sha256', 'sec').update(ts + 'GET' + path).digest('base64');
    eq(await run(`okxSign('sec', '${ts}', 'get', '${path}')`), want);
  });
  test('Binance 簽章與 Node crypto 一致', async ()=>{
    const q = 'omitZeroBalances=true&timestamp=1700000000000&recvWindow=10000';
    eq(await run(`binanceSign('k', '${q}')`), nodeCrypto.createHmac('sha256', 'k').update(q).digest('hex'));
  });
  test('OKX 餘額：交易、資金、賺幣帳戶合計', ()=>{
    const r = run(`parseOkxBalances({trading:{data:[{details:[{ccy:'BTC', cashBal:'0.5'}, {ccy:'USDT', cashBal:'0'}]}]},
      funding:{data:[{ccy:'btc', bal:'0.25'}, {ccy:'ETH', bal:'2'}]}, savings:{data:[{ccy:'USDT', amt:'100'}]}})`);
    eq(r, {BTC: 0.75, ETH: 2, USDT: 100});
  });
  test('Binance 餘額：現貨 free+locked、資金帳戶、活期理財、LD 前綴', ()=>{
    const r = run(`parseBinanceBalances({spot:{balances:[{asset:'BTC', free:'0.1', locked:'0.05'}, {asset:'LDETH', free:'1', locked:'0'}, {asset:'LDO', free:'3', locked:'0'}]},
      funding:[{asset:'USDT', free:'10', locked:'0', freeze:'1'}], earn:{rows:[{asset:'ETH', totalAmount:'0.5'}]}})`);
    near(r.BTC, 0.15); near(r.ETH, 1.5); eq(r.LDO, 3); eq(r.USDT, 11); eq('LDETH' in r, false);
  });
  test('鏈上餘額換算', ()=>{
    eq(run(`parseMempoolAddr({chain_stats:{funded_txo_sum:300000000, spent_txo_sum:100000000}, mempool_stats:{funded_txo_sum:50000000, spent_txo_sum:0}})`), 2.5);
    eq(run(`weiHexToEth('0xde0b6b3a7640000')`), 1);
    near(run(`weiHexToEth('0x1bc16d674ec80000a')`), 32.000000000000000010, 1e-9);
    eq(run(`weiHexToEth('0x')`), 0); eq(run(`weiHexToEth(123)`), null);
    eq(run(`lamportsToSol({result:{value:1500000000}})`), 1.5); eq(run(`lamportsToSol({error:{}})`), null);
  });
  test('錢包地址格式', ()=>{
    ok(run(`walletAddrOk('btc', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')`));
    ok(run(`walletAddrOk('btc', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')`));
    ok(!run(`walletAddrOk('btc', '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe')`));
    ok(run(`walletAddrOk('eth', '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe')`));
    ok(!run(`walletAddrOk('eth', '0x123')`));
    ok(run(`walletAddrOk('sol', 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg')`));
    ok(!run(`walletAddrOk('doge', 'D')`));
  });

  section('匯入解析（補充）');
  test('Binance 舊版成交紀錄（Market／Type／Total／Fee Coin）', ()=>{
    const csv = 'Date(UTC),Market,Type,Price,Amount,Total,Fee,Fee Coin\n' +
      '2024-03-01 00:30:00,BTCUSDT,BUY,60000,0.01,600,0.00001,BTC\n' +
      '2024-03-02 00:30:00,ETHUSDT,SELL,3000,1,3000,3,USDT\n' +
      '2024-03-03 00:30:00,BNBBTC,BUY,0.01,1,0.01,0.001,BNB\n';
    const r = run(`parseOkxCsv('t.csv', ${JSON.stringify(csv)})`);
    eq(r.format, 'binance'); eq(r.recs.length, 2); eq(r.sk.quote, 1);
    eq([r.recs[0].sym, r.recs[0].date, r.recs[0].side], ['BTC', '2024-03-01', 'buy']);
    near(r.recs[0].qty, 0.00999); near(r.recs[0].feeUsd, 0.6);
    near(r.recs[1].quoteAmt, 2997); ok(r.recs[0].src !== r.recs[1].src);
  });

  section('同步、備份與快取');
  test('雲端同步加密：正確密碼可以解開、錯誤密碼失敗', async ()=>{
    run(`syncCfg.pass = 'correct horse'`);
    const enc = await run(`encodePayload({updatedAt: 123, portfolios: [{id:'p', name:'中文'}]})`);
    const o = JSON.parse(enc);
    eq([o.enc, o.updatedAt], ['AES-GCM-PBKDF2', 123]); ok(!enc.includes('中文'), '內容要加密');
    const dec = await run(`decodePayload(${JSON.stringify(enc)})`);
    eq(dec.portfolios[0].name, '中文');
    run(`syncCfg.pass = 'wrong'`);
    let msg = '';
    try{ await run(`decodePayload(${JSON.stringify(enc)})`); }catch(e){ msg = e.message; }
    ok(/解密失敗/.test(msg), '錯誤密碼要失敗');
    run(`syncCfg.pass = ''`);
    eq(await run(`encodePayload({a: 1})`), '{"a":1}', '沒設密碼時不加密');
  });
  test('備份不含 API 金鑰與推播 token；含排程、錢包與成本法', ()=>{
    run(`exchKeys = [{id:'k', ex:'okx', key:'K', secret:'S', pass:'P'}]; pushCfg.tgToken = 'T'`);
    const b = run(`JSON.stringify(buildBackup())`);
    ok(!/"secret"|"S"|tgToken/.test(b));
    const o = JSON.parse(b);
    ok(Array.isArray(o.dca_plans) && Array.isArray(o.wallets)); eq(o.settings.cost_method, 'avg');
  });
  test('淨投入快取：交易改變後重新計算', ()=>{
    setPortfolio({id:'t', name:'t', cryptos:['bitcoin'], holding:{}, cost:{}, target:{}, txs:[{date:'2024-01-01', coin:'bitcoin', type:'buy', qty:1, price:100, fee:0}]});
    eq(run(`dailyNetInflows().get('2024-01-01')`), 100);
    ok(run(`dailyNetInflows() === dailyNetInflows()`), '沒變時沿用');
    run(`portfolios[0].txs.push(normalizeTx({date:'2024-01-02', coin:'bitcoin', type:'buy', qty:1, price:50, fee:0})); applyTxs(portfolios[0])`);
    eq(run(`dailyNetInflows().get('2024-01-02')`), 50);
  });
  test('定期定額排程資料正規化', ()=>{
    eq(run(`normalizeDcaPlan({pfId:'a', coin:'b', amount:0})`), null);
    const x = run(`normalizeDcaPlan({pfId:'a', coin:'b', amount:'100', day:40, feePct:-1, lastDone:'bad'})`);
    eq([x.amount, x.day, x.feePct, x.lastDone, x.active], [100, 28, 0, '', true]);
  });
};
