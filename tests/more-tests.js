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
    eq([o.enc, o.v, o.iter, o.updatedAt], ['crypto-pie-gist', 1, 600000, undefined]); ok(!enc.includes('中文'), '內容要加密');
    const dec = await run(`decodePayload(${JSON.stringify(enc)})`);
    eq([dec.data.portfolios[0].name, dec.data.updatedAt, dec.plain], ['中文', 123, false]);
    run(`syncCfg.pass = 'wrong'`);
    let msg = '';
    try{ await run(`decodePayload(${JSON.stringify(enc)})`); }catch(e){ msg = e.message; }
    ok(/Gist 加密密碼不對，或雲端資料已損壞/.test(msg), '錯誤密碼要失敗');
    run(`syncCfg.pass = ''`);
    eq(await run(`encodePayload({a: 1}).then(()=>'ok', e=>e.code)`), 'nopass', '沒設密碼時不能上傳');
    eq(await run(`decodePayload(${JSON.stringify(enc)}).then(()=>'ok', e=>e.code)`), 'nopass');
    eq(await run(`Promise.all(['{壞掉', '{"a":1}', '{"enc":"crypto-pie-backup","v":1}', '{"enc":"crypto-pie-gist","v":9}', '{"portfolios":[{"id":"p"}],"updatedAt":5}'].map(t=>{ syncCfg.pass = 'x'; return decodePayload(t).then(r=>[r.plain, r.data.updatedAt], e=>e.code); }))`), ['bad', 'bad', 'bad', 'ver', [true, 5]]);
    run(`syncCfg.pass = ''`);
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
  section('收益計價、兌換、定期定額補記');
  test('收益：零成本 vs 取得市價，不算進現金流，年度收益所得', ()=>{
    const r = run(`(()=>{
      const txs = [normalizeTx({id:'r1', date:'2024-03-01', coin:'eth', type:'reward', qty:2, fmv:1000}),
                   normalizeTx({id:'r2', date:'2024-04-01', coin:'eth', type:'reward', qty:1}),
                   normalizeTx({id:'s1', date:'2024-05-01', coin:'eth', type:'sell', qty:3, price:1500, fee:0})];
      const z = calcTxs(txs, 'avg', 'zero').eth, m = calcTxs(txs, 'avg', 'market').eth;
      return {fmv: txs[0].fmv, noFmv: 'fmv' in txs[1], zr: z.realized, mr: m.realized, flows: z.flows.length,
              inc: z.years['2024'].income, rw: z.rewards.map(x=>x.value), bad: 'fmv' in normalizeTx({date:'2024-01-01', coin:'x', type:'buy', qty:1, price:1, fmv:5})};
    })()`);
    eq([r.fmv, r.noFmv, r.zr, r.mr, r.flows, r.inc, r.rw, r.bad], [1000, false, 4500, 2500, 1, 2000, [2000, null], false]);
  });
  test('報稅輔助：收益所得依所在地加總，缺市價另計', ()=>{
    const r = run(`(()=>{
      const pf = {name:'p', region:'overseas'};
      const stats = calcTxs([normalizeTx({date:'2024-03-01', coin:'eth', type:'reward', qty:2, fmv:1000}),
                             normalizeTx({date:'2024-04-01', coin:'eth', type:'reward', qty:1})]);
      const rep = taxYearReport([{pf, stats}], '2024');
      return [rep.sum.overseas.income, rep.sum.overseas.rewards, rep.sum.overseas.noValue, rep.rewards.length, taxYears([{pf, stats}])];
    })()`);
    eq(r, [2000, 2, 1, 2, ['2024']]);
  });
  test('收益成本設定 setRewardBasis 與備份', ()=>{
    eq(run(`setRewardBasis('bad')`), 'zero');
    eq(run(`setRewardBasis('market')`), 'market');
    eq(run(`buildBackup().settings.reward_basis`), 'market');
    eq(run(`newTxStat().rb`), 'market');
    run(`setRewardBasis('zero')`);
  });
  test('兌換：link 會保留', ()=>{
    eq(run(`normalizeTx({date:'2024-01-01', coin:'x', type:'sell', qty:1, price:1, fee:0, link:'L1'}).link`), 'L1');
  });
  test('定期定額漏掉的月份', ()=>{
    const P = `{active:true, amount:100, day:5, start:'2024-01-03', lastDone:''}`;
    eq(run(`dcaMissed(${P}, '2024-04-10')`), ['2024-01-05', '2024-02-05', '2024-03-05']);
    eq(run(`dcaMissed(Object.assign(${P}, {lastDone:'2024-02'}), '2024-04-10')`), ['2024-03-05']);
    eq(run(`dcaMissed(Object.assign(${P}, {start:'2024-01-06'}), '2024-03-01')`), ['2024-02-05'], '開始日之後才算');
    eq(run(`dcaMissed(Object.assign(${P}, {lastDone:'2024-03'}), '2024-04-10')`), []);
    eq(run(`dcaMissed(Object.assign(${P}, {active:false}), '2024-04-10')`), []);
    eq(run(`dcaMissed(Object.assign(${P}, {start:'2010-01-01'}), '2024-04-10').length`), 36, '最多 36 個月');
  });
  section('通用 CSV 匯入與多鏈錢包');
  test('自訂欄位 CSV：猜欄位、類型、總額換單價、手續費、台幣', ()=>{
    const r = run(`(()=>{
      const rows = parseCSV('日期,類型,幣種,數量,成交金額,手續費\\n2024/1/2 3:04,買入,btc,0.5,"1,000,000",50\\n2024-01-03,賣出,BTC,0.1,250000,10\\n2024-01-04,入金,TWD,100,100,0\\n2024-01-05,利息,ETH,0.01,,\\n2024-01-06,其他,ETH,1,1,0\\n2024-01-02 03:04,買入,btc,0.5,1000000,50\\n2024/1/2 3:04,買入,btc,0.5,"1,000,000",50\\n');
      const h = rows[genericHeaderRow(rows)], m = guessGenericMap(h);
      const res = parseGenericCsv(h, rows.slice(1), m);
      return {m, n: res.recs.length, a: res.recs[0], sides: res.recs.map(x=>x.side), fiat: res.sk.fiat, other: res.otherTypes, srcDiff: res.recs[0].src !== res.recs[4].src};
    })()`);
    eq([r.m.date, r.m.side, r.m.sym, r.m.qty, r.m.total, r.m.fee, r.m.cur], ['日期', '類型', '幣種', '數量', '成交金額', '手續費', 'USD']);
    eq(r.n, 5); eq(r.sides, ['buy', 'sell', 'reward', 'buy', 'buy']);
    eq([r.a.time, r.a.sym, r.a.qty, r.a.priceUsd, r.a.feeUsd, r.a.twd], ['2024-01-02 03:04:00', 'BTC', 0.5, 2000000, 50, false]);
    eq(r.fiat, 1); eq(r.other, {'其他': 1}); ok(r.srcDiff, '完全相同的列也要分開');
  });
  test('自訂欄位 CSV：交易對、固定類型、以幣計手續費、Unix 時間、台幣', ()=>{
    const r = run(`(()=>{
      const h = ['ts', 'pair', 'amount', 'price', 'fee'];
      const res = parseGenericCsv(h, [['1704067200', 'ETH/TWD', '2', '2000', '0.01']], {date:'ts', pair:'pair', qty:'amount', price:'price', fee:'fee', sideFixed:'buy', feeIn:'base', cur:'TWD'});
      return res.recs[0];
    })()`);
    eq([r.sym, r.side, r.priceUsd, r.feeUsd, r.twd, r.date.length], ['ETH', 'buy', 2000, 20, true, 10]);
    let msg = ''; try{ run(`parseGenericCsv(['a'], [], {})`); }catch(e){ msg = e.message; }
    ok(/日期/.test(msg));
  });
  test('格式不明的檔案標記 unknown', ()=>{
    let e = null; try{ run(`parseOkxCsv('x.csv', 'a,b,c\\n1,2,3')`); }catch(x){ e = x; }
    ok(e && e.unknown);
  });
  test('EVM 批次查詢與解析、TRON', ()=>{
    const r = run(`(()=>{
      const addr = '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe';
      const b = evmBalanceBatch(addr, WALLET_CHAINS.bsc.tokens);
      const res = [{id:0, result:'0xde0b6b3a7640000'}, {id:1, result:'0x' + (5n * 10n**18n).toString(16)}, {id:2, error:{message:'x'}}];
      return {data: b[1].params[0].data, n: b.length, out: parseEvmBatch(res, 'bsc', WALLET_CHAINS.bsc.tokens), bad: parseEvmBatch([{id:0, error:{}}], 'bsc', []),
              tron: parseTronAccount({data:[{balance: 2500000, trc20:[{TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: '12345678'}]}]}, WALLET_CHAINS.tron.tokens),
              tron0: parseTronAccount({data:[]}, WALLET_CHAINS.tron.tokens), evmOk: walletAddrOk('evm', addr), trOk: walletAddrOk('tron', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'),
              tok: normalizeToken({addr, coin:'chainlink', dec:'18'}), tokBad: normalizeToken({addr:'0x1', coin:'x', dec:18}), u6: hexToUnits('0xf4240', 6)};
    })()`);
    eq(r.data, '0x70a08231000000000000000000000000de0b295669a9fd93d5f28d9ec85e40f4cb697bae'); eq(r.n, 8);
    eq(r.out, {binancecoin: 1, tether: 5}); eq(r.bad, null);
    eq(r.tron, {tron: 2.5, tether: 12.345678}); eq(r.tron0, {tron: 0});
    ok(r.evmOk && r.trOk); eq(r.tok, {addr: '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe', coin: 'chainlink', dec: 18, sym: ''}); eq(r.tokBad, null); eq(r.u6, 1);
  });
  test('錢包正規化保留自訂代幣（只限 EVM）', ()=>{
    const r = run(`[normalizeWallet({chain:'arb', addr:'0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe', tokens:[{addr:'0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe', coin:'x', dec:6}, {addr:'bad'}]}).tokens.length,
                    'tokens' in normalizeWallet({chain:'btc', addr:'1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', tokens:[{addr:'0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe', coin:'x', dec:6}]})]`);
    eq(r, [1, false]);
  });
  section('Cloudflare Worker');
  const W = () => import(require('url').pathToFileURL(require('path').join(__dirname, '..', 'worker', 'crypto-pie-worker.mjs')).href);
  const T0 = Date.UTC(2024, 5, 10, 1, 0, 0); // 台灣 2024-06-10 09:00
  const baseCfg = () => ({holdings: {bitcoin: 1, ethereum: 10}, symbols: {bitcoin: 'BTC', ethereum: 'ETH'}, tz: 480, alertsPush: true,
    cost: {total: 2000000, complete: true}, alerts: [], dca: [], pfs: [], daily: {on: false, hour: 21}});
  const wpx = {bitcoin: {usd: 60000, twd: 1950000, chg24: 5}, ethereum: {usd: 3000, twd: 97500, chg24: -10}};
  test('Worker：價格、總資產、漲跌提醒與重新啟用', async ()=>{
    const w = await W();
    const cfg = baseCfg();
    cfg.alerts = [{id: 'a1', kind: 'total', op: 'above', cur: 'TWD', value: 2900000, desc: '總資產 ≥ 290 萬'},
                  {id: 'a2', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 50000, desc: 'BTC ≤ 5 萬'},
                  {id: 'a3', kind: 'chg', coin: 'ethereum', op: 'down', value: 8, desc: 'ETH 跌 8%'},
                  {id: 'a4', kind: 'chg', coin: null, op: 'abs', value: 50, desc: '總資產 50%'}];
    const r1 = w.evaluate(cfg, wpx, {}, T0);
    eq(Object.keys(r1.state.fired).sort(), ['a1', 'a3']); eq(r1.messages.length, 2);
    ok(/總資產 ≥ 290 萬/.test(r1.messages[0]) && /NT\$ 2,925,000/.test(r1.messages[0]));
    const r2 = w.evaluate(cfg, wpx, r1.state, T0 + 3600e3);
    eq(r2.messages.length, 0, '觸發後不重複');
    const r3 = w.evaluate(cfg, wpx, r1.state, T0 + 25 * 3600e3);
    eq(r3.messages.length, 1, '漲跌提醒 24 小時後重新啟用'); ok(/ETH 跌 8%/.test(r3.messages[0]));
    cfg.alerts[0].armedAt = T0 + 1000;
    eq(w.evaluate(cfg, wpx, r1.state, T0 + 3600e3).messages.length, 1, '網頁重新啟用（armedAt）後可再觸發');
    cfg.alerts = [];
    eq(w.evaluate(cfg, wpx, r1.state, T0).state.fired, {}, '刪除的提醒清掉');
    const t = w.totals({bitcoin: 1, x: 1}, wpx); eq([t.complete, t.chg24], [false, null]);
  });
  test('Worker：偏離提醒、定期定額、每日摘要', async ()=>{
    const w = await W();
    const cfg = baseCfg();
    cfg.pfs = [{id: 'p', hold: {bitcoin: 1, ethereum: 10}, target: {bitcoin: 50, ethereum: 50}}];
    cfg.alerts = [{id: 'd', kind: 'drift', pf: 'p', value: 10, desc: '偏離'}];
    cfg.dca = [{id: 'x', coin: 'bitcoin', amount: 1000, day: 5, active: true, lastDone: '2024-05', desc: '每月 5 號買 BTC'},
               {id: 'y', coin: 'bitcoin', amount: 1000, day: 15, active: true, lastDone: '2024-05'}];
    cfg.daily = {on: true, hour: 9};
    const r = w.evaluate(cfg, wpx, {}, T0);
    near(r.state.fired.d.value, 1950000 / 2925000 * 100 - 50, 1e-9); ok(['bitcoin', 'ethereum'].includes(r.state.fired.d.hitCoin), '兩個幣偏離相同');
    eq(r.state.dca, {x: '2024-06'}); eq(r.state.dailyLast, '2024-06-10');
    eq(r.messages.length, 3); ok(/每月 5 號買 BTC/.test(r.messages[1])); ok(/資產摘要/.test(r.messages[2]) && /未實現損益：\+925,000/.test(r.messages[2]));
    const again = w.evaluate(cfg, wpx, r.state, T0 + 600e3);
    eq(again.messages.length, 0, '同月、同日不重複');
    eq(w.evaluate({...cfg, daily: {on: true, hour: 21}, alerts: [], dca: []}, wpx, {}, T0).messages.length, 0, '還沒到摘要時間');
    eq(w.driftOf({hold: {bitcoin: 1}, target: {bitcoin: 60}}, wpx), null, '目標沒有 100% 不檢查');
    eq(w.localParts(Date.UTC(2024, 0, 31, 17), 480), {date: '2024-02-01', ym: '2024-02', hour: 1});
  });
  test('Worker：設定清理與網頁送出的設定', async ()=>{
    const w = await W();
    const c = w.sanitizeConfig({alerts: [{id: 'a', kind: 'evil'}, {id: 'b', kind: 'coin', coin: 'bitcoin', value: '5', extra: 1}],
      holdings: {bitcoin: '1.5', 'bad key!': 2}, push: {tgToken: 'T'}, tz: 99999});
    eq(c.alerts.length, 1); eq(c.alerts[0].value, 5); ok(!('extra' in c.alerts[0]));
    eq(c.holdings, {bitcoin: 1.5}); eq(c.tz, 840); eq(c.push.tgToken, 'T');
    let msg = ''; try{ w.sanitizeConfig(null); }catch(e){ msg = e.message; } ok(msg);
    eq(w.priceIds({holdings: {b: 1, z: 0}, alerts: [{coin: 'a'}], pfs: [{hold: {c: 1}}]}), ['a', 'b', 'c']);
    // 網頁端組出的設定能通過 Worker 的檢查
    setPortfolio({id: 'p1', name: 'P', cryptos: ['bitcoin'], holding: {bitcoin: 2}, cost: {bitcoin: 100}, target: {bitcoin: 100}, txs: []});
    run(`priceAlerts = [{id:'z', kind:'drift', pf:'p1', coin:null, op:'above', cur:'%', value:5, active:true, armedAt: 7}]`);
    const pc = w.sanitizeConfig(JSON.parse(run(`JSON.stringify(buildWorkerConfig())`)));
    eq(pc.holdings, {bitcoin: 2}); eq(pc.pfs[0].target, {bitcoin: 100}); eq(pc.alerts[0].armedAt, 7); eq(pc.cost, {total: 200, complete: true});
    run(`priceAlerts = []`);
  });
  test('Worker：HTTP 端點、密鑰、代理白名單與排程', async ()=>{
    const w = await W();
    const kv = new Map();
    const env = {CP_SECRET: 's'.repeat(20), ALLOW_ORIGIN: 'https://x.github.io',
      CP_KV: {get: async (k, t)=>kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null, put: async (k, v)=>{ kv.set(k, v); }}};
    const auth = {authorization: 'Bearer ' + 's'.repeat(20)};
    const call = (path, init = {}) => w.default.fetch(new Request('https://w.dev' + path, init), env);
    eq((await call('/state')).status, 401);
    eq((await call('/state', {headers: {authorization: 'Bearer wrong'}})).status, 401);
    eq((await call('/?url=https://evil.com/x')).status, 400);
    const pre = await call('/', {method: 'OPTIONS'}); eq(pre.headers.get('access-control-allow-origin'), 'https://x.github.io');
    const cfg = {...baseCfg(), alerts: [{id: 'a', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 1, desc: 'BTC'}], push: {tgToken: '1:abc', tgChat: '5'}};
    const r = await call('/config', {method: 'POST', headers: {...auth, 'content-type': 'application/json'}, body: JSON.stringify(cfg)});
    eq((await r.json()).alerts, 1);
    const realFetch = globalThis.fetch, sent = [];
    globalThis.fetch = async (url, init)=>{
      if(String(url).includes('coingecko')) return new Response(JSON.stringify({bitcoin: {usd: 60000, twd: 1950000, usd_24h_change: 1}, ethereum: {usd: 3000, twd: 97500, usd_24h_change: 2}}));
      sent.push([String(url), init && init.body]); return new Response('{"ok":true}');
    };
    try{
      const res = await w.runCheck(env, T0);
      eq([res.sent, res.priced, res.error], [1, 2, '']);
      ok(sent.length === 1 && sent[0][0].includes('api.telegram.org/bot1:abc') && JSON.parse(sent[0][1]).chat_id === '5');
      const st = await (await call('/state', {headers: auth})).json();
      eq(st.fired.a.value, 60000); eq(st.lastRun, T0);
      const before = kv.get('state');
      await w.runCheck(env, T0 + 300e3);
      eq(kv.get('state'), before, '沒有變化時不寫 KV');
      globalThis.fetch = async ()=>new Response('x', {status: 429});
      const both = 'CoinGecko HTTP 429；備用來源：匯率 HTTP 429';
      eq((await w.runCheck(env, T0 + 600e3)).error, both);
      eq(JSON.parse(kv.get('state')).lastError, both);
      // CoinGecko 被限流時改用 DefiLlama：台幣照匯率換算，太舊的價格不採用，漲跌幅查不到仍可用
      const now = T0 + 900e3, ts = now / 1000; let fxDown = false;
      globalThis.fetch = async url=>{
        url = String(url);
        if(url.includes('api.coingecko')) return new Response('x', {status: 429});
        if(url.includes('coinbase')) return fxDown ? new Response('x', {status: 500}) : new Response('{"data":{"rates":{"TWD":"32"}}}');
        if(url.includes('jsdelivr')) return new Response('{"usd":{"twd":33}}');
        if(url.includes('/percentage/')) return fxDown ? new Response('x', {status: 500}) : new Response('{"coins":{"coingecko:bitcoin":2.5}}');
        if(url.includes('llama')) return new Response(JSON.stringify({coins: {'coingecko:bitcoin': {price: 100, timestamp: ts, confidence: 0.99}, 'coingecko:ethereum': {price: 5, timestamp: ts - 86400, confidence: 0.99}}}));
        sent.push([url]); return new Response('{"ok":true}');
      };
      const alt = await w.runCheck(env, now);
      eq([alt.src, alt.priced, alt.wanted, alt.error], ['DefiLlama', 1, 2, '']);
      eq(JSON.parse(kv.get('state')).lastError, '', '備用來源成功就清掉錯誤');
      eq(w.parseLlamaPrices({coins: {'coingecko:bitcoin': {price: 100, timestamp: ts, confidence: 0.99}}}, {coins: {'coingecko:bitcoin': 2.5}}, 32, now), {bitcoin: {usd: 100, twd: 3200, chg24: 2.5}});
      fxDown = true;
      eq((await w.runCheck(env, now)).src, 'DefiLlama', '匯率與漲跌幅各自有後備');
    }finally{ globalThis.fetch = realFetch; }
  });
  section('還原點、金鑰加密與其他（第三輪）');
  test('還原點：建立、去重、上限 10 份、還原', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {}, target: {}, txs: []});
    run(`saveJSON('pf_snapshots', [])`);
    ok(run(`takeSnapshot('一')`)); ok(!run(`takeSnapshot('二')`), '沒變不重複');
    ok(run(`takeSnapshot('手動', true)`), '手動一定建立');
    run(`portfolios[0].holding.bitcoin = 5; savePortfolios()`);
    for(let i = 0; i < 12; i++) run(`takeSnapshot('x${i}', true)`);
    eq(run(`loadJSON('pf_snapshots').length`), 10);
    run(`(()=>{ const l = loadJSON('pf_snapshots'); l[9].data.portfolios[0].holding.bitcoin = 1; saveJSON('pf_snapshots', l); applyBackupData(l[9].data, {snapReason: '還原前'}); })()`);
    eq(run(`portfolios[0].holding.bitcoin`), 1);
    eq(run(`loadJSON('pf_snapshots')[0].data.portfolios[0].holding.bitcoin`), 5, '還原前的資料保存下來');
    ok(!('asset_history' in run(`snapshotData()`)), '不含歷史走勢');
  });
  test('交易所金鑰加密保存、鎖定與解密', async ()=>{
    run(`exchKeys = [{id: 'k1', ex: 'okx', key: 'ABCDEFGH1234', secret: 'SECRET-XYZ', pass: 'P', pfId: 'p1'}]; exchPassMem = 'password1'`);
    await run(`saveExchKeys()`);
    const raw = run(`localStorage.getItem('exch_keys_enc')`);
    ok(raw && !raw.includes('SECRET-XYZ') && !raw.includes('ABCDEFGH1234'), '金鑰不能是明文');
    eq(run(`localStorage.getItem('exch_keys')`), null);
    eq(run(`JSON.parse(localStorage.getItem('exch_keys_enc')).meta`), [{id: 'k1', ex: 'okx', pfId: 'p1', hint: 'ABCD…1234'}]);
    run(`lockExchKeys()`);
    eq(run(`[exchKeys.length, exchLocked, exchSources().length]`), [0, true, 1]);
    const dec = await run(`decryptJson(exchEnc, 'password1')`);
    eq(dec[0].secret, 'SECRET-XYZ');
    let msg = ''; try{ await run(`decryptJson(exchEnc, 'wrong')`); }catch(e){ msg = e.message; }
    eq(msg, '密碼不正確');
    run(`exchKeys = []; exchLocked = false; exchPassMem = ''; exchEnc = null; removeJSON('exch_keys_enc')`);
  });
  test('損益與占比提醒（網頁與 Worker）', async ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin', 'ethereum'], holding: {bitcoin: 1, ethereum: 10}, cost: {bitcoin: 1000, ethereum: 100}, target: {}, txs: []});
    run(`lastPrices = {bitcoin: {usd: 50, twd: 1500, ts: Date.now()}, ethereum: {usd: 5, twd: 150, ts: Date.now()}}`);
    // 市值 1500 + 1500 = 3000、成本 2000 → +50%；BTC 占 50%
    run(`priceAlerts = [{id: 'p', kind: 'pnl', coin: null, op: 'above', cur: '%', value: 40, active: true},
                        {id: 'l', kind: 'pnl', coin: null, op: 'below', cur: '%', value: -10, active: true},
                        {id: 's', kind: 'share', coin: 'bitcoin', op: 'above', cur: '%', value: 60, active: true}]`);
    run(`checkAlerts(lastPrices, true)`);
    eq(run(`priceAlerts.map(a=>a.active)`), [false, true, true]);
    near(run(`priceAlerts[0].hitValue`), 50, 1e-9);
    eq(run(`alertDesc(priceAlerts[2])`).includes('占總資產 ≥ 60%'), true);
    run(`portfolios[0].cost = {bitcoin: 1000}; applyTxs(portfolios[0]); priceAlerts[1].value = 100; priceAlerts[1].op = 'below'`);
    run(`checkAlerts(lastPrices, true)`);
    ok(run(`priceAlerts[1].active`), '成本不完整時不檢查損益');
    const w = await import(require('url').pathToFileURL(require('path').join(__dirname, '..', 'worker', 'crypto-pie-worker.mjs')).href);
    const r = w.evaluate({holdings: {bitcoin: 1, ethereum: 10}, cost: {total: 2000, complete: true}, tz: 480,
      alerts: [{id: 'p', kind: 'pnl', op: 'above', value: 40, desc: 'x'}, {id: 's', kind: 'share', coin: 'ethereum', op: 'above', value: 49, desc: 'y'}]},
      {bitcoin: {usd: 50, twd: 1500}, ethereum: {usd: 5, twd: 150}}, {}, Date.now());
    eq(Object.keys(r.state.fired).sort(), ['p', 's']); ok(/損益提醒/.test(r.messages[0]) && /\+50\.00%/.test(r.messages[0]));
    eq(w.sanitizeConfig({alerts: [{id: 'a', kind: 'pnl', value: -20}]}).alerts[0].value, -20);
    run(`priceAlerts = []; lastPrices = {}`);
  });
  test('交易所預設欄位：Bybit（手續費幣種、UTC）與 MAX（台幣交易對）', ()=>{
    const r = run(`(()=>{
      const h = ['Spot Pairs', 'Order Type', 'Direction', 'Filled Value', 'Filled Price', 'Filled Quantity', 'Fees', 'Fee Currency', 'Transaction ID', 'Order No.', 'Timestamp (UTC)'];
      const rows = [['BTCUSDT', 'Market', 'BUY', '600', '60000', '0.01', '0.00001', 'BTC', 't1', 'o1', '2024-05-01 00:00:00'],
                    ['ETHUSDT', 'Limit', 'SELL', '300', '3000', '0.1', '0.3', 'USDT', 't2', 'o2', '2024-05-02 00:00:00'],
                    ['ETHBTC', 'Limit', 'SELL', '0.005', '0.05', '0.1', '0', 'BTC', 't3', 'o3', '2024-05-03 00:00:00'],
                    ['SOLUSDT', 'Limit', 'BUY', '100', '100', '1', '0.01', 'BNB', 't4', 'o4', '2024-05-04 00:00:00']];
      const m = guessGenericMap(h, rows), res = parseGenericCsv(h, rows, m);
      const mh = ['成交時間', '市場', '方向', '價格', '數量', '總額', '手續費', '手續費幣種'];
      const mr = [['2024/06/01 10:00:00', 'btctwd', 'buy', '2000000', '0.01', '20000', '20', 'twd']];
      const mm = guessGenericMap(mh, mr), mres = parseGenericCsv(mh, mr, mm);
      return {preset: m.preset, utc: m.utc, recs: res.recs.map(x=>[x.sym, x.side, x.priceUsd, +x.feeUsd.toFixed(6)]), sk: [res.sk.quote, res.sk.feeOther],
              mpreset: mm.preset, mcur: mm.cur, mrec: [mres.recs[0].sym, mres.recs[0].priceUsd, mres.recs[0].feeUsd, mres.recs[0].twd]};
    })()`);
    eq([r.preset, r.utc], ['Bybit 現貨成交紀錄', true]);
    eq(r.recs, [['BTC', 'buy', 60000, 0.6], ['ETH', 'sell', 3000, 0.3], ['SOL', 'buy', 100, 0]]);
    eq(r.sk, [1, 1], '非美元交易對略過、BNB 手續費不計');
    eq([r.mpreset, r.mcur], ['MAX 成交紀錄', 'TWD']);
    eq(r.mrec, ['BTC', 2000000, 20, true]);
  });
  test('錢包擴充：xpub、SPL 代幣解析、內建代幣', ()=>{
    const r = run(`(()=>({
      x: walletAddrOk('btc', 'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz'),
      z: walletAddrOk('btc', 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'),
      bc: parseBcInfoMulti({wallet: {final_balance: 12835640}}), bcBad: parseBcInfoMulti({}),
      spl: parseSplAccounts({result: {value: [{account: {data: {parsed: {info: {tokenAmount: {amount: '1500000', decimals: 6}}}}}}, {account: {data: {parsed: {info: {tokenAmount: {amount: '500000', decimals: 6}}}}}}]}}),
      splBad: parseSplAccounts({error: {}}),
      solTok: normalizeToken({addr: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', coin: 'usd-coin', dec: 0}, 'sol'),
      solTokBad: normalizeToken({addr: '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe', coin: 'x', dec: 0}, 'sol'),
      dupe: Object.values(WALLET_CHAINS).some(c=>c.tokens && new Set(c.tokens.map(t=>t.addr.toLowerCase())).size !== c.tokens.length),
      solWallet: normalizeWallet({chain: 'sol', addr: 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg', tokens: [{addr: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', coin: 'usd-coin', dec: 0}]}).tokens.length
    }))()`);
    eq([r.x, r.z, r.bc, r.bcBad, r.spl, r.splBad], [true, false, 0.1283564, null, 2, null]);
    ok(r.solTok && !r.solTokBad); eq(r.dupe, false, '同一條鏈的內建代幣不重複'); eq(r.solWallet, 1);
  });
  test('年度報表：投入、賣出、已實現、收益、年末持倉', ()=>{
    const r = run(`(()=>{
      const txs = [normalizeTx({date: '2023-05-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 1000, fee: 0}),
                   normalizeTx({date: '2024-02-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 2000, fee: 10}),
                   normalizeTx({date: '2024-06-01', coin: 'bitcoin', type: 'sell', qty: 1, price: 3000, fee: 30}),
                   normalizeTx({date: '2024-07-01', coin: 'ethereum', type: 'reward', qty: 2, fmv: 100}),
                   normalizeTx({date: '2025-01-05', coin: 'bitcoin', type: 'sell', qty: 1, price: 5000, fee: 0})];
      const a = annualSummary([{txs}], '2024', 'avg', 'zero');
      const b = annualSummary([{txs}], '2023', 'fifo', 'zero');
      const h = [{date: '2023-12-31', value: 1, twd: 100}, {date: '2024-01-01', value: 1, twd: 110}, {date: '2024-12-31', value: 1, twd: 150}];
      return {a, b: b.total, v: yearValuePoints(h, '2024'), none: yearValuePoints(h, '2022')};
    })()`);
    const btc = r.a.coins.find(c=>c.coin === 'bitcoin'), eth = r.a.coins.find(c=>c.coin === 'ethereum');
    eq([btc.txCount, btc.invested, btc.proceeds, btc.sells, btc.endQty, btc.endCost], [2, 2010, 3000, 1, 1, 1505]);
    eq(btc.realized, 3000 - 30 - 1505);
    eq([eth.income, eth.endQty, eth.endCost], [200, 2, 0]);
    eq([r.a.total.invested, r.a.total.income], [2010, 200]);
    eq([r.b.invested, r.b.endCost, r.b.realized], [1000, 1000, 0]);
    eq([r.v.start.date, r.v.end.date, r.v.pts.length], ['2023-12-31', '2024-12-31', 3]); eq(r.none, null);
  });
  test('年度報表 HTML', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {}, txs: [{date: '2024-02-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 2000, fee: 0}]});
    const html = run(`annualReportHtml('2024')`);
    ok(html.startsWith('<!DOCTYPE html>') && html.includes('2024 年度加密資產報表') && html.includes('2,000'));
    ok(run(`reportYears()`).includes('2024'));
  });
  test('目標試算：固定報酬與蒙地卡羅', ()=>{
    const r = run(`(()=>{
      const a = goalMonths(0, 1000, 0, 12000), b = goalMonths(20000, 0, 0, 10000), c = goalMonths(1000, 0, 0, 2000, 120);
      const d = goalMonths(1000, 0, 1, 2000); // 年報酬 100%：12 個月翻倍
      const z = goalMonteCarlo({start: 1000, monthly: 100, r: 0, sigma: 0, target: 2000, months: 24, paths: 50});
      const m1 = goalMonteCarlo({start: 1e6, monthly: 0, r: 0.1, sigma: 0.6, target: 2e6, months: 120, paths: 2000, seed: 7});
      const m2 = goalMonteCarlo({start: 1e6, monthly: 0, r: 0.1, sigma: 0.6, target: 2e6, months: 120, paths: 2000, seed: 7});
      return {a, b, c, d, zHit: z.medianHit, zEnd: z.pctl[24].p50, zSpread: z.pctl[24].p90 - z.pctl[24].p10,
              med: m1.pctl[120].p50, p10: m1.pctl[120].p10, p90: m1.pctl[120].p90, same: m1.pctl[120].p50 === m2.pctl[120].p50, mono: m1.hit.every((h, i)=>!i || h >= m1.hit[i - 1])};
    })()`);
    eq([r.a, r.b, r.c, r.d], [12, 0, null, 12]);
    eq([r.zHit, r.zEnd, r.zSpread], [10, 3400, 0], '沒有波動時等同固定試算');
    ok(r.med > 2.2e6 && r.med < 3.0e6, '10 年 10% 中位數約 2.59 倍：' + r.med);
    ok(r.p10 < r.med && r.med < r.p90 && r.same && r.mono);
  });

  section('資料健康度、期初交易、輸入正規化（第四輪）');
  test('輸入正規化與大幅修改判斷', ()=>{
    eq(run(`[cleanNum(0.1 + 0.2), cleanNum(0.30000000000000004), cleanNum(1e-8), cleanNum(1.23456789e-9), cleanNum(1234567.891234567, 'cost'), cleanNum(0.000123456789, 'cost'), cleanNum(33.333333, 'target'), cleanNum('x')]`),
      [0.3, 0.3, 1e-8, 1.23457e-9, 1234567.8912, 0.00012345679, 33.33, 0]);
    eq(run(`[isBigChange('qty', 1, 1.5), isBigChange('qty', 1, 1.51), isBigChange('qty', 1, 0.4), isBigChange('qty', 1, null), isBigChange('qty', undefined, 9), isBigChange('target', 50, 31), isBigChange('target', 50, 30)]`),
      [false, true, true, true, false, false, true]);
  });
  test('健康度：缺均價、缺交易、零成本、目標合計', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin', 'ethereum', 'tether', 'solana'], holding: {bitcoin: 1, ethereum: 2}, cost: {bitcoin: 100}, target: {bitcoin: 50},
      txs: [{date: '2024-01-01', coin: 'tether', type: 'in', qty: 5, price: 0}]});
    const h = run(`dataHealth(portfolios, isTxCoin)`);
    eq(h.items.map(x=>[x.key, x.coins || x.sum]), [['cost', ['ethereum']], ['tx', ['bitcoin', 'ethereum']], ['zero', ['tether']], ['target', 50]]);
    eq([h.done, h.total, h.score], [2, 7, 28]);
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {bitcoin: 100}, txs: [{date: '2024-01-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 5}]});
    eq(run(`[dataHealth(portfolios, isTxCoin).score, dataHealth(portfolios, isTxCoin).items.length]`), [100, 0]);
    eq(run(`dataHealth([normalizePortfolio({id: 'e'})], isTxCoin).score`), null);
  });
  test('期初交易：只處理有填成本的手動持倉，建立與撤銷後資料一致', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin', 'ethereum', 'tether'], holding: {bitcoin: 0.5, ethereum: 2, tether: 10}, cost: {ethereum: 90}, target: {bitcoin: 100},
      txs: [{date: '2024-05-01', coin: 'tether', type: 'buy', qty: 10, price: 32}]});
    const before = run(`JSON.stringify([portfolios[0].holding, portfolios[0].cost, portfolios[0].txs])`);
    const r = run(`(()=>{ const p = curPf(), t = openingTxs(p, {bitcoin: 1000, tether: 1}, '2024-01-01', 'b1', isTxCoin);
      confirmOpening(p, {date: '2024-01-01', batch: 'b1', txs: t});
      return [t.length, p.txs.length, p.holding.bitcoin, p.cost.bitcoin, p.holding.ethereum, p.target.bitcoin, loadJSON('pf_snapshots')[0].reason]; })()`);
    eq(r, [1, 2, 0.5, 1000, 2, 100, '建立期初交易前']);
    run(`var _c = globalThis.confirm; confirm = ()=>true; undoOpening(); confirm = _c;`);
    eq(JSON.parse(run(`JSON.stringify([portfolios[0].holding, portfolios[0].cost, portfolios[0].txs])`)).map(x=>JSON.stringify(Object.entries(x).sort())), JSON.parse(before).map(x=>JSON.stringify(Object.entries(x).sort())));
  });
  test('復原刪除的交易：同日順序與之後的新增都保留', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {}, txs: [
      {id: 'a', date: '2024-01-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 10}, {id: 'b', date: '2024-01-01', coin: 'bitcoin', type: 'sell', qty: 1, price: 20}]});
    run(`(()=>{ const p = curPf(), orig = p.txs, rm = [orig[0]]; p.txs = orig.filter(t=>t.id !== 'a'); applyTxs(p);
      p.txs.push(normalizeTx({id: 'c', date: '2024-02-01', coin: 'bitcoin', type: 'buy', qty: 2, price: 30})); restoreTxs(p, orig, rm); })()`);
    eq(run(`[curPf().txs.map(t=>t.id), curPf().holding.bitcoin, txStatsOf(curPf()).bitcoin.oversell]`), [['a', 'b', 'c'], 2, false]);
  });
  test('自動備份週期、自動還原點不擠掉修改前的還原點', ()=>{
    eq(run(`[autoBackupDue('daily', '2024-01-01', '2024-01-01'), autoBackupDue('daily', '2024-01-01', '2024-01-02'), autoBackupDue('weekly', '2024-01-01', '2024-01-07'), autoBackupDue('weekly', '2024-01-01', '2024-01-08'), autoBackupDue('off', null, '2024-01-08'), autoBackupDue('weekly', null, '2024-01-08')]`),
      [false, true, false, true, false, true]);
    run(`saveJSON('pf_snapshots', []); takeSnapshot('改之前', true); for(let i = 1; i <= 12; i++){ portfolios[0].holding.x = i; takeSnapshot('每日', false, true); }`);
    eq(run(`[loadJSON('pf_snapshots').filter(x=>x.auto).length, loadJSON('pf_snapshots').filter(x=>!x.auto).map(x=>x.reason)]`), [7, ['改之前']]);
  });
  test('匯率內插：中間線性、兩端沿用、沒有資料用後備值', ()=>{
    eq(run(`interpRates(['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-06', '2024-01-09'], {'2024-01-02': 30, '2024-01-06': 32}, 1)`),
      {'2024-01-01': 30, '2024-01-02': 30, '2024-01-03': 30.5, '2024-01-06': 32, '2024-01-09': 32});
    eq(run(`interpRates(['2024-01-01'], {}, 31)`), {'2024-01-01': 31});
  });

  section('分類、再平衡計畫、資金進出事件、貢獻度（第二批）');
  test('分類：預設、自訂與加總', ()=>{
    eq(run(`['bitcoin', 'tether', 'pepe', 'weth'].map(x=>coinCategory(x))`), ['major', 'stable', 'alt', 'major']);
    eq(run(`[coinCategory('pepe', {pepe: 'major'}), coinCategory('pepe', {pepe: 'x'}), coinCategory('pepe', {pepe: 'constructor'})]`), ['major', 'alt', 'alt']);
    const g = run(`groupByCategory([{id: 'bitcoin', vTWD: 50, pct: 50, target: 40}, {id: 'pepe', vTWD: 30, pct: 30, target: null}, {id: 'ethereum', vTWD: 20, pct: 20, target: 30}, {id: 'tether', vTWD: 0, pct: 0, target: 30}]).map(x=>[x.cat, x.vTWD, x.pct, x.target])`);
    eq(g, [['major', 70, 70, 70], ['stable', 0, 0, 30], ['alt', 30, 30, null]]);
  });
  const PR = `[{id: 'bitcoin', vTWD: 60000, twd: 100, target: 50}, {id: 'ethereum', vTWD: 23000, twd: 10, target: 30}, {id: 'tether', vTWD: 17000, twd: 1, target: 20}]`;
  test('再平衡：門檻、最小金額、略過穩定幣', ()=>{
    const p = c => run(`(()=>{ const p = rebalancePlan(${PR}, 100000, Object.assign({isStable: id=>id === 'tether'}, ${JSON.stringify(c)})); return [p.items.map(x=>x.act + (x.why ? ':' + x.why : '')), p.buy, p.sell, p.net]; })()`);
    eq(p({th: 5, min: 0}), [['sell', 'buy', 'hold:th'], 7000, 10000, -3000]);
    eq(p({th: 10, min: 0}), [['sell', 'hold:th', 'hold:th'], 0, 10000, -10000], '剛好等於門檻要列入');
    eq(p({th: 0, min: 5000}), [['sell', 'buy', 'hold:min'], 7000, 10000, -3000]);
    eq(p({th: 0, min: 0, skipStable: true}), [['sell', 'buy', 'hold:stable'], 7000, 10000, -3000]);
    eq(p({th: 0, min: 0}), [['sell', 'buy', 'buy'], 10000, 10000, 0], '全部調整時買賣金額相等');
    eq(run(`rebalancePlan([{id: 'a', vTWD: 0, twd: 0, target: 100}], 1, {th: 5, min: 0, isStable: ()=>false}).items[0].why`), 'price');
  });
  test('再投入與目標的預設值', ()=>{
    eq(run(`[defaultContribution(1234, 5000, 1e6), defaultContribution(0, 5000, 1e6), defaultContribution(0, 0, 1234567), defaultContribution(0, 0, 3000), defaultContribution(0, 0, 0)]`),
      [{amount: 1234, src: 'last'}, {amount: 5000, src: 'dca'}, {amount: 62000, src: 'pct'}, {amount: 1000, src: 'pct'}, null]);
    eq(run(`[0, 400000, 500000, 1234567, 6000000].map(defaultGoalTarget)`), [1000000, 1000000, 1000000, 5000000, 20000000]);
    eq(run(`[normalizeRebal({th: '', min: 'x', skipStable: 1}), normalizeRebal({th: 0, min: 0}), normalizeRebal(null)]`),
      [{th: 5, min: 500, skipStable: true, contrib: 0}, {th: 0, min: 0, skipStable: false, contrib: 0}, {th: 5, min: 500, skipStable: false, contrib: 0}]);
  });
  test('持倉比對：只記手動變化，交易造成的不算', ()=>{
    const d = (a, b) => run(`diffHoldings(${JSON.stringify(a)}, ${JSON.stringify(b)}, ()=>10).map(x=>[x.pf, x.id, x.dq, x.twd])`);
    eq(d({p: {a: [1, 0], b: [2, 0]}}, {p: {a: [3, 0], b: [2, 0], c: [1, 0]}}), [['p', 'a', 2, 20], ['p', 'c', 1, 10]]);
    eq(d({p: {a: [1, 0]}}, {}), [['p', 'a', -1, -10]], '移除幣種或投資組合');
    eq(d({p: {a: [1, 0]}}, {p: {a: [5, 1]}}), [], '改由交易紀錄計算');
    eq(d({p: {a: [5, 1]}}, {p: {a: [0, 1]}}), [], '交易賣光');
    eq(d({p: {a: [5, 1]}}, {p: {a: [4, 0]}}), [['p', 'a', -1, -10]], '撤銷交易後變回手動');
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {}, txs: [{date: '2024-01-01', coin: 'bitcoin', type: 'buy', qty: 1, price: 5}, {date: '2024-01-02', coin: 'bitcoin', type: 'sell', qty: 1, price: 5}]});
    eq(run(`holdingBase(portfolios, isTxCoin)`), {p1: {bitcoin: [0, 1]}});
  });
  test('事件合併、抵銷、還原當時數量', ()=>{
    const r = run(`(()=>{ const c = (id, dq)=>({pf: 'p', id, dq, twd: dq * 10}); let l = addFlowEvent([], {id: '1', date: '2024-01-05', at: 1, kind: 'sync', coins: [c('a', 2)]});
      l = addFlowEvent(l, {id: '2', date: '2024-01-05', at: 2, kind: 'sync', coins: [c('a', 1), c('b', 4)]}); l = addFlowEvent(l, {id: '3', date: '2024-01-03', at: 3, kind: 'edit', coins: [c('a', -1)]});
      const back = addFlowEvent(l, {id: '4', date: '2024-01-03', at: 4, kind: 'edit', coins: [c('a', 1)]});
      return [l.map(e=>[e.id, e.date, e.twd, e.coins.length]), back.length, ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'].map(d=>manualQtyAt(l, 'p', 'a', 5, d)), mergeFlowEvents(l, l).length]; })()`);
    eq(r, [[['3', '2024-01-03', -10, 1], ['1', '2024-01-05', 70, 2]], 1, [3, 2, 2, 5], 2]);
    eq(run(`normalizeFlowEvents([null, {id: 1}, {id: 'x', date: '2024-01-01', kind: 'bad', twd: 1}, {id: 'y', date: '2024-01-01', kind: 'edit', twd: 3}])`), [{id: 'y', date: '2024-01-01', at: 0, kind: 'edit', twd: 3, coins: []}]);
  });
  test('疑似改寫：和 BTC 對不上的跳動才列，記成事件後報酬不再跳階', ()=>{
    const pts = [['2024-01-01', 100, 10], ['2024-01-02', 101, 10.1], ['2024-01-03', 202, 10.1], ['2024-01-04', 141.4, 7.07], ['2024-01-05', 141.4, 9]].map(([date, v, btc])=>({date, v, btc, fx: 1}));
    const j = run(`detectJumps(${JSON.stringify(pts)}, new Map())`);
    eq(j.map(x=>x.date), ['2024-01-03'], '1/4 和 BTC 一起跌、1/5 持平都不算');
    near(j[0].est, 101);
    eq(run(`detectJumps(${JSON.stringify(pts)}, new Map([['2024-01-03', 101]])).length`), 0);
    near(run(`twrIndex(${JSON.stringify(pts)}, new Map([['2024-01-03', 101]]), true).idx[2]`), 1.01);
  });
  test('記錄歷史時自動把手動改數量記成事件，並從報酬扣除', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {}, target: {}, txs: []});
    const r = run(`(()=>{ localStorage.removeItem('manual_base'); setFlowEvents([]); lastPrices = {bitcoin: {usd: 100, twd: 3000}}; savePortfolios();
      saveJSON('asset_history', [{date: addDays(localDateStr(), -1), value: 100, twd: 3000}]);
      recordFlowEvents(); const first = flowEvents.length;
      portfolios[0].holding.bitcoin = 3; const stale = (recordFlowEvents(), flowEvents.length); // 還沒存檔（和儲存內容不同）：不處理
      savePortfolios(); markFlowCause('sync', 'p1', 'bitcoin'); recordFlowEvents(); recordFlowEvents();
      const tw = twrIndex([{date: addDays(localDateStr(), -1), v: 3000, fx: 30}, {date: localDateStr(), v: 9000, fx: 30}], dailyNetInflows(), true);
      const out = [first, stale, flowEvents.map(e=>[e.kind, e.twd, e.coins[0].dq]), tw.idx[1], 'flow_events' in snapshotData(), buildBackup().flow_events.length];
      setFlowEvents([]); return out; })()`);
    eq(r, [0, 0, [['sync', 6000, 2]], 1, false, 1]);
  });
  test('幣種貢獻度：扣除買賣金額，加總等於整體損益', ()=>{
    const r = run(`coinContribution([{id: 'a', q0: 1, q1: 2, p0: 100, p1: 150, flows: [['2024-01-01', 999], ['2024-01-06', 120]]}, {id: 'b', q0: 10, q1: 0, p0: 10, p1: 0, flows: [['2024-01-11', -90]]}, {id: 'c', q0: 1, q1: 1, p0: 0, p1: 5, flows: []}], '2024-01-01', '2024-01-11')`);
    eq(r.rows.map(x=>[x.id, x.gain]), [['a', 80], ['b', -10], ['c', null]]);
    near(r.base, 100 + 120 * 0.5 + 100); near(r.total, 70); near(r.rows[0].pct + r.rows[1].pct, r.pct, 1e-9);
    eq(run(`txQtyAt([{coin: 'a', date: '2024-01-01', type: 'buy', qty: 2, price: 1, fee: 0}, {coin: 'a', date: '2024-01-05', type: 'sell', qty: 0.5, price: 1, fee: 0}], 'a', '2024-01-04')`), 2);
  });
  test('還原點與匯入：事件、情境、設定的處理；舊備份相容', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {}, target: {}, txs: []});
    run(`setFlowEvents(normalizeFlowEvents([{id: 'e', date: '2024-01-01', at: 1, kind: 'edit', twd: 5}])); scenarios = normalizeScenarios([{id: 's', kind: 'goal', name: 'x', params: {}, out: {}}]); rebalCfg = normalizeRebal({th: 3});`);
    const b = run(`JSON.parse(JSON.stringify(buildBackup()))`);
    eq([b.flow_events.length, b.scenarios.length, b.settings.rebal.th], [1, 1, 3]);
    run(`setFlowEvents([]); scenarios = []; rebalCfg = normalizeRebal(null); applyBackupData(${JSON.stringify(b)})`);
    eq(run(`[flowEvents.length, scenarios.length, rebalCfg.th]`), [1, 1, 3]);
    delete b.flow_events; delete b.scenarios; delete b.settings.rebal; delete b.settings.coin_cats; // 第一批以前的備份
    run(`applyBackupData(${JSON.stringify(b)}, {mergeHistory: true})`);
    eq(run(`[flowEvents.length, scenarios.length, rebalCfg.th, portfolios[0].holding.bitcoin]`), [1, 1, 3, 1], '舊格式沒有的欄位保留現在的值');
    run(`setFlowEvents([]); scenarios = []; rebalCfg = normalizeRebal(null)`);
    eq(run(`[normalizeScenarios('x'), normalizeScenarios([{id: 1, kind: 'bt', params: {}, out: {}}]), normalizeScenarios(Array.from({length: 20}, (_, i)=>({id: i + 1, kind: 'goal', params: {}, out: {}}))).length]`), [[], [], 8]);
  });
  test('提醒範本：均價門檻跟著成本更新、穩定幣占比', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin', 'tether'], holding: {bitcoin: 1, tether: 100}, cost: {bitcoin: 1000}, target: {}, txs: []});
    const r = run(`(()=>{ lastPrices = {bitcoin: {usd: 40, twd: 1200, ts: Date.now()}, tether: {usd: 1, twd: 3, ts: Date.now()}}; pushCfg = Object.assign({}, pushCfg, {tgToken: '', dcHook: ''});
      priceAlerts = [{id: 'c', kind: 'coin', tpl: 'cost', buf: 10, coin: 'bitcoin', op: 'below', cur: 'TWD', value: 1, active: true}, {id: 's', kind: 'stable', op: 'below', cur: '%', value: 15, active: true}];
      checkAlerts(lastPrices, true); const a = priceAlerts.map(x=>[x.active, x.value]), share = stableShareNow();
      portfolios[0].cost.bitcoin = 2000; portfolios[0].holding.tether = 1; checkAlerts(lastPrices, true);
      const out = [a, share, priceAlerts.map(x=>[x.active, x.value]), triggerLog.length >= 2, stableShareNow({bitcoin: 1})]; priceAlerts = []; return out; })()`);
    eq(r, [[[true, 900], [true, 15]], 20, [[false, 1800], [false, 15]], true, null]);
  });
  test('套用餘額：先比對差異，來源不完整時變少的幣不預選；確認才寫入，可復原', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin', 'ethereum'], holding: {bitcoin: 2, ethereum: 1}, cost: {}, target: {}, txs: []});
    const r = run(`(()=>{ const _a = globalThis.alert; globalThis.alert = ()=>{}; lastPrices = {bitcoin: {usd: 100, twd: 3000}, ethereum: {usd: 10, twd: 300}}; wallets = [{id: 'w1', chain: 'btc', addr: 'x', pfId: 'p1'}, {id: 'w2', chain: 'eth', addr: '0x1', pfId: 'p1'}]; exchKeys = [];
      acctBal = {w1: {ts: 2, ids: {bitcoin: 0.5, ethereum: 5}}, w2: {err: 'x', errTs: 3}};
      const d = accountDiffs(null, null).map(x=>[x.coin, x.from, x.to, x.on]), before = JSON.stringify(portfolios[0].holding);
      openAcctPreview(null, null); const same = JSON.stringify(portfolios[0].holding) === before;
      const n = confirmAcctPreview(), h1 = Object.assign({}, portfolios[0].holding), snap = loadJSON('pf_snapshots')[0].reason;
      undoLast(); const h2 = Object.assign({}, portfolios[0].holding);
      openAcctPreview(null, null); portfolios[0].holding.ethereum = 7; const n2 = confirmAcctPreview(); // 預覽期間被改過
      const out = [d, same, n, h1, snap, h2, n2, portfolios[0].holding.ethereum]; wallets = []; acctBal = {}; acctPlan = null; undoStack = []; globalThis.alert = _a; return out; })()`);
    eq(r, [[['bitcoin', 2, 0.5, false], ['ethereum', 1, 5, true]], true, 1, {bitcoin: 2, ethereum: 5}, '套用帳戶餘額前', {bitcoin: 2, ethereum: 1}, 0, 7]);
  });
  test('Worker：穩定幣占比提醒；設定保留穩定幣清單', async ()=>{
    const w = await import('../worker/crypto-pie-worker.mjs'), now = Date.now();
    const cfg = w.sanitizeConfig({alerts: [{id: 's', kind: 'stable', op: 'below', cur: '%', value: 10, desc: '穩定幣'}], holdings: {bitcoin: 1, tether: 5}, stables: ['tether']});
    const px = t => ({bitcoin: {usd: 95, twd: 95}, tether: {usd: t, twd: t}});
    eq([cfg.stables, w.evaluate(cfg, px(1), {}, now).messages.length, w.evaluate(cfg, px(5), {}, now).messages.length, w.evaluate(cfg, {bitcoin: {usd: 1, twd: 1}}, {}, now).messages.length, w.WORKER_VER], [['tether'], 1, 0, 0, 5]);
  });

  section('第三批：定期定額週期、來源與篩選、疑似重複、隱私');
  test('定期定額：每月多日、月底、每週、每 2 週、每幾天的扣款日', ()=>{
    const P = (o, today) => run(`(()=>{ const p = normalizeDcaPlan(${JSON.stringify(Object.assign({pfId: 'a', coin: 'b', amount: 1000, start: '2024-01-01'}, o))}); return [dcaWhen(p), dcaDue(p, '${today}'), dcaMissed(p, '${today}'), dcaUpcoming(p, '${today}', 3)]; })()`);
    eq(P({freq: 'month', days: [26, 6, 16, 6]}, '2024-01-20'), ['每月 6、16、26 號', '2024-01-16', ['2024-01-06'], ['2024-01-26', '2024-02-06', '2024-02-16']]);
    eq(P({freq: 'month', days: [31], lastDone: '2024-01-31'}, '2024-02-29'), ['每月 31 號', '2024-02-29', [], ['2024-02-29', '2024-03-31', '2024-04-30']], '沒有 31 號用月底');
    eq(P({freq: 'week', wd: 3}, '2024-01-10'), ['每週三', '2024-01-10', ['2024-01-03'], ['2024-01-10', '2024-01-17', '2024-01-24']]);
    eq(P({freq: 'week', wd: 0, every: 2, lastDone: '2024-01-07'}, '2024-01-20'), ['每 2 週的週日', null, [], ['2024-01-21', '2024-02-04', '2024-02-18']]);
    eq(P({freq: 'day', every: 10, lastDone: '2024-01-11'}, '2024-01-22'), ['每 10 天', '2024-01-21', [], ['2024-01-31', '2024-02-10', '2024-02-20']]);
    eq(P({freq: 'day'}, '2024-01-01')[1], '2024-01-01');
    eq(P({freq: 'week', wd: 1, active: false}, '2024-01-20').slice(1, 3), [null, []]);
    eq(P({freq: 'week', wd: 1, start: '2024-02-01'}, '2024-01-20').slice(1), [null, [], ['2024-02-05', '2024-02-12', '2024-02-19']], '還沒開始');
  });
  test('定期定額：舊排程格式與行為不變；每月平均金額', ()=>{
    const old = {id: 'd', pfId: 'a', coin: 'b', amount: 100, day: 5, feePct: 0.1, tag: 'x', active: true, lastDone: '2024-01', start: '2023-01-01'};
    const same = (a, b) => eq(Object.entries(a).sort(), Object.entries(b).sort());
    same(run(`normalizeDcaPlan(${JSON.stringify(old)})`), old);
    same(run(`normalizeDcaPlan(${JSON.stringify(Object.assign({}, old, {freq: 'month', days: [5]}))})`), old); // 每月一次仍存成舊格式
    eq(run(`[dcaMark({day: 5}, '2024-03-05'), dcaMark({freq: 'day'}, '2024-03-05')]`), ['2024-03', '2024-03-05']);
    eq(run(`[{day: 1}, {freq: 'month', days: [6, 16]}, {freq: 'week', wd: 1, every: 1}, {freq: 'day', every: 1}].map(x=>Math.round(dcaPerMonth(Object.assign({amount: 1000}, x))))`), [1000, 2000, 4348, 30438]);
    eq(run(`normalizeDcaPlan({pfId: 'a', coin: 'b', amount: 1, freq: 'week', wd: 9, every: 99, lastDone: '2024-01-05'})`).lastDone, '2024-01-05');
  });
  test('Worker 的扣款日和網頁一致；新週期只通知一次；隱藏金額', async ()=>{
    const w = await import('../worker/crypto-pie-worker.mjs');
    const plans = [{day: 5}, {day: 28, lastDone: '2024-02'}, {freq: 'month', days: [1, 15, 31]}, {freq: 'week', wd: 2, every: 1}, {freq: 'week', wd: 5, every: 2, lastDone: '2024-02-02'}, {freq: 'day', every: 9}].map(o=>Object.assign({id: 'x', pfId: 'a', coin: 'bitcoin', amount: 1000, active: true, start: '2024-01-10'}, o));
    for(const o of plans){
      const p = run(`normalizeDcaPlan(${JSON.stringify(o)})`), sp = w.sanitizeConfig({dca: [p]}).dca[0];
      for(const d of ['2024-01-09', '2024-01-31', '2024-02-14', '2024-02-29', '2024-03-05', '2024-12-31']) eq(w.dcaDue(sp, d), run(`dcaDue(${JSON.stringify(p)}, '${d}')`), JSON.stringify(o) + d);
    }
    const cfg = w.sanitizeConfig({mask: true, tz: 480, holdings: {bitcoin: 1}, cost: {total: 50, complete: true}, daily: {on: true, hour: 0},
      alerts: [{id: 't', kind: 'total', op: 'above', cur: 'TWD', value: 77, desc: '總資產 ≥ NT$ ****', hide: true}],
      dca: [{id: 'w', coin: 'bitcoin', amount: 1000, active: true, freq: 'week', wd: 1, start: '2024-06-01', desc: '每週一買 BTC NT$ ****'}]});
    const T = Date.UTC(2024, 5, 10, 1), r = w.evaluate(cfg, {bitcoin: {usd: 3, twd: 98765, chg24: 1}}, {}, T), all = r.messages.join('\n');
    eq([r.messages.length, r.state.dca], [3, {w: '2024-06-10'}]);
    ok(!/98,?765|77/.test(all) && all.includes('****') && all.includes('未實現損益：+'), all);
    eq(w.evaluate(cfg, {bitcoin: {usd: 3, twd: 98765, chg24: 1}}, r.state, T + 864e5).messages.length, 1, '隔天只剩每日摘要');
  });
  test('交易來源與篩選搜尋', ()=>{
    const r = run(`(()=>{ const T = o=>({t: normalizeTx(Object.assign({date: '2024-01-05', coin: 'bitcoin', type: 'buy', qty: 1, price: 1}, o)), pf: {name: '主要'}});
      const l = [T({id: 'a', note: '冷錢包 備份', tag: '長期'}), T({id: 'b', src: 'okx-bill:1', type: 'sell', date: '2024-02-01'}), T({id: 'c', src: 'bnstmt:x', coin: 'ethereum', type: 'reward'}), T({id: 'd', note: '定期定額', date: '2024-03-01'}),
        T({id: 'e', note: '期初持倉（對帳補足）'}), T({id: 'f', src: 'csv:1', link: 'L', coin: 'ethereum'}), T({id: 'g', note: '對帳調整', type: 'out'})];
      const F = q=>filterTxs(l, q, id=>id === 'bitcoin' ? 'Bitcoin (BTC)' : 'Ethereum (ETH)').map(x=>x.t.id).join('');
      return [l.map(x=>txSource(x.t)), F({}), F({text: 'btc 長期'}), F({text: 'OKX'}), F({type: 'swap'}), F({type: 'buy', src: 'manual'}), F({from: '2024-02-01', to: '2024-02-28'}), F({pick: 'tag:長期'}), F({pick: 'ethereum'}), F({text: '沒有這個'}), F({text: '冷錢包'})]; })()`);
    eq(r, [['manual', 'okx', 'binance', 'dca', 'opening', 'csv', 'opening'], 'abcdefg', 'a', 'b', 'f', 'a', 'b', 'a', 'cf', '', 'a']);
  });
  test('匯入：疑似重複偵測（同日、同日合計、時差一天），不誤判真的不同的交易', ()=>{
    const r = run(`(()=>{ const T = o=>normalizeTx(Object.assign({coin: 'btc', type: 'buy', price: 1000}, o)), R = (src, date, qty, o)=>Object.assign({src, date, qty, coin: 'btc', side: 'buy', price: 1000}, o);
      const f = (recs, txs, srcs)=>[...findSimilarTxs(recs, txs, new Set(srcs || []))].map(([k, t])=>k + '>' + t.id);
      const m = T({id: 'm', date: '2024-01-05', qty: 1});
      return [
        f([R('okx:1', '2024-01-05', 0.999), R('okx:2', '2024-01-05', 1)], [m]),                    // 一筆現有交易只對應一次
        f([R('okx:1', '2024-01-05', 0.4), R('okx:2', '2024-01-05', 0.6)], [m]),                    // 多筆成交合計
        f([R('okx:1', '2024-01-06', 1)], [m]), f([R('okx:1', '2024-01-07', 1)], [m]),             // 前後一天、差兩天
        f([R('okx:1', '2024-01-05', 1.02), R('okx:2', '2024-01-05', 1, {side: 'sell'}), R('okx:3', '2024-01-05', 1, {price: 2000})], [m]),
        f([R('okx:2', '2024-01-05', 1)], [T({id: 'o', date: '2024-01-05', qty: 1, src: 'okx:1'})]), // 同交易所不同訂單
        f([R('csv:b', '2024-01-06', 1)], [T({id: 'c', date: '2024-01-05', qty: 1, src: 'csv:a'})], ['csv:a', 'csv:b']), // 檔案裡有它本人
        f([R('binance:1', '2024-01-05', 1)], [T({id: 'o', date: '2024-01-05', qty: 1, note: '期初持倉'})])]; })()`);
    eq(r, [['okx:1>m'], ['okx:1>m', 'okx:2>m'], ['okx:1>m'], [], [], [], [], []]);
  });
  test('隱藏金額：報表、推播、Worker 設定；舊版 Worker 由網頁代推', ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {}, cost: {}, target: {}, txs: [{id: '1', date: '2024-01-02', coin: 'bitcoin', type: 'buy', qty: 1.2345, price: 765432, fee: 0}, {id: '2', date: '2024-02-02', coin: 'bitcoin', type: 'sell', qty: 0.2, price: 865432, fee: 0}]});
    const html = run(`annualReportHtml('2024', true)`), plain = run(`annualReportHtml('2024')`);
    ok(/173,086/.test(plain) && /1\.0345/.test(plain));
    ok(!/\d{2,3},\d{3}|1\.0345/.test(html) && html.includes('•••') && html.includes('已隱藏金額'), (html.match(/.{20}\d{2,3},\d{3}/) || [''])[0]);
    const r = run(`(()=>{ const sent = [], _s = globalThis.sendPush; globalThis.sendPush = t=>{ sent.push(t); return []; };
      lastPrices = {bitcoin: {usd: 25000, twd: 812345, chg24: 1, ts: Date.now()}}; dcaPlans = [normalizeDcaPlan({id: 'd', pfId: 'p1', coin: 'bitcoin', amount: 4321, freq: 'week', wd: 1, start: '2024-01-01'})];
      priceAlerts = [{id: 't', kind: 'total', op: 'above', cur: 'TWD', value: 654321, active: true}, {id: 'c', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'TWD', value: 700000, active: true}];
      const cfg = (mask, v)=>{ pushCfg = Object.assign({}, pushCfg, {tgToken: '1:x', tgChat: '1', mask, daily: true, hour: 0, alerts: true}); workerCfg.v = v; const c = buildWorkerConfig(); return [c.mask, c.alerts.map(a=>a.id + (a.hide ? '*' : '')).join(), c.dca[0].active, c.daily.on, /4,321/.test(c.dca[0].desc)]; };
      const cfgs = [cfg('auto', 2), cfg('on', 2), cfg('on', 3)];
      notifyAlert(priceAlerts[0], 812345); notifyAlert(priceAlerts[1], 812345); localStorage.removeItem('push_daily_last'); pushDailySummary(); privacyOn = true; const auto = pushMasked({mask: 'auto'}), off = pushMasked({mask: 'off'}); privacyOn = false;
      const out = [cfgs, sent, auto, off]; globalThis.sendPush = _s; priceAlerts = []; dcaPlans = []; pushCfg = Object.assign({}, pushCfg, {tgToken: '', tgChat: '', mask: 'auto', daily: false}); workerCfg.v = 0; return out; })()`);
    eq(r[0], [[false, 't,c', false, true, true], [true, 'c', false, false, false], [true, 't*,c', true, true, false]]);
    eq([r[1].length, r[2], r[3]], [3, true, false]);
    ok(!/654,321|812,345/.test(r[1][0]) && /700,000/.test(r[1][1]) && !/\d{3},\d{3}/.test(r[1][2]) && r[1][2].includes('****'), r[1].join('\n'));
  });
  test('K 線：疊加價位換算成美元；隱藏金額時不畫均價；資料來源依序退回', async ()=>{
    setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {bitcoin: 1300000}, target: {}, txs: []});
    const r = run(`(()=>{ activePf = 'p1'; lastPrices = {bitcoin: {usd: 50000, twd: 1625000, ts: Date.now()}}; privacyOn = false;
      priceAlerts = [{id: 1, kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 60000, active: true}, {id: 2, kind: 'coin', coin: 'bitcoin', tpl: 'cost', op: 'below', cur: 'TWD', value: 1300000, active: true}, {id: 3, kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 1, active: false}];
      const f = ()=>klineLevels('bitcoin').map(x=>[x.kind, x.usd]), a = f(); privacyOn = true; const b = f(); privacyOn = false; priceAlerts = []; return [a, b]; })()`);
    eq(r, [[['avg', 40000], ['alert', 60000], ['alert', 40000]], [['alert', 60000]]]);
    const c = await run(`(async()=>{ const _a = globalThis.apiFetch, _e = globalThis.exchangeSymbol, urls = []; globalThis.exchangeSymbol = async()=>'BTC'; const bar = (v)=>[[1700000000000, v, v, v, v]];
      globalThis.apiFetch = async u=>{ urls.push(u.split('/')[2]); if(u.includes('binance')) return {ok: false, status: 400}; if(u.includes('okx')) return {ok: true, json: async()=>({data: bar('9')})}; return {ok: true, json: async()=>bar(50100)}; };
      const d = await fetchCandles('bitcoin', '1d'); globalThis.apiFetch = async()=>{ throw new Error('x'); }; let err = ''; try{ await fetchCandles('bitcoin', '1d'); }catch(e){ err = e.message; }
      globalThis.apiFetch = _a; globalThis.exchangeSymbol = _e; return [d.ex, d.candles.length, urls.length, err]; })()`);
    eq(c, ['coingecko', 1, 3, 'x'], 'OKX 價格差太多（同代號的別的幣）不採用');
  });

  section('提醒計畫：備註、底倉、執行紀錄、回落、指標');
  const seed = extra => { setPortfolio({id: 'p1', name: 'A', cryptos: ['bitcoin'], holding: {bitcoin: 1}, cost: {bitcoin: 1000000}, target: {}, txs: []});
    run(`activePf = 'p1'; privacyOn = false; lastPrices = {bitcoin: {usd: 100000, twd: 3000000, chg24: 0, ts: Date.now()}}; floors = {}; execLog = []; indCache = {}; priceAlerts = []; triggerLog = []; localStorage.removeItem('exec_tax_warned'); ${extra || ''}`); };
  const done = ()=>run(`floors = {}; execLog = []; indCache = {}; priceAlerts = []; triggerLog = []; lastPrices = {}; localStorage.removeItem('exec_tax_warned'); for(const k of Object.keys(trailMem)) delete trailMem[k]; ['coin_floors', 'exec_log', 'ind_cache', 'price_alerts'].forEach(k=>localStorage.removeItem(k))`);
  test('提醒分組：幣種順序、全域最後、段落排序、下一階；不改動提醒資料', ()=>{
    const c = (id, act, op, value, o = {}) => ({id, kind: 'coin', coin: 'bitcoin', act, op, cur: 'USD', value, active: true, ...o});
    const l = [{id: 'g', kind: 'drift', coin: null, active: true}, {id: 'e', kind: 'coin', coin: 'ethereum', op: 'above', cur: 'USD', value: 1, active: true}, c('b1', 'buy', 'below', 70000), c('s2', 'sell', 'above', 126000), {id: 't', kind: 'trail', coin: 'bitcoin', act: 'sell', op: 'above', value: 15, active: true},
      c('s1', 'sell', 'above', 3150000, {cur: 'TWD'}), c('b2', 'buy', 'below', 80000), c('n2', undefined, 'below', 60000), c('n1', undefined, 'above', 90000), c('h', 'sell', 'above', 100500, {active: false, triggeredAt: 5}), c('d', 'sell', 'above', 99000, {active: false, done: 6})];
    const s = JSON.stringify(l), J = `JSON.parse(${JSON.stringify(s)})`;
    eq(run(`groupAlerts(${J}, ['tether', 'ethereum']).map(g=>[g.key, g.items.length])`), [['ethereum', 1], ['bitcoin', 9], ['__global', 1]]);
    eq(run(`sortAlerts(${J}.filter(a=>a.coin === 'bitcoin'), 30).map(a=>a.id)`), ['d', 'h', 's1', 's2', 't', 'b2', 'b1', 'n1', 'n2'], 'TWD 3,150,000 = US$ 105,000');
    const n = run(`(()=>{ const x = ${J}, r = nextTier(x.filter(a=>a.coin === 'bitcoin' && a.id !== 'n1'), 100000, 30); return [r.a.id, +r.dist.toFixed(6), JSON.stringify(x)]; })()`);
    eq(n, ['s1', 5, s], '已觸發、已執行的不算'); eq(run(`[nextTier([], 1, 30), nextTier(${J}, 0, 30)]`), [null, null]);
    eq(run(`[{done: 1, triggeredAt: 1}, {active: true}, {triggeredAt: 1}, {}, {kind: 'chg', triggeredAt: 1}].map(a=>[alertState(a), alertPending(a)])`), [['done', false], ['on', false], ['hit', true], ['off', false], ['hit', false]]);
  });
  test('分組標題：可賣、穩定幣、已達底倉、隱藏金額', ()=>{
    seed(`portfolios[0].cryptos = ['bitcoin', 'tether']; portfolios[0].holding.tether = 5000; floors = {bitcoin: makeFloor('qty', 0.4)};
      priceAlerts = [{id: 's', kind: 'coin', coin: 'bitcoin', act: 'sell', pct: 15, op: 'above', cur: 'USD', value: 110000, active: true}, {id: 'b', kind: 'coin', coin: 'bitcoin', act: 'buy', amt: 2500, unit: 'USDT', op: 'below', cur: 'USD', value: 50000, active: true}]`);
    const t = () => run(`[groupNextText('bitcoin', priceAlerts), groupLeftText('bitcoin', priceAlerts)]`);
    eq(t(), ['下一階 ≥ US$ 110,000（距現價 +10.00%）　🔴\u00a0賣出 可賣部位的 15%', '還剩可賣 0.6 BTC｜可用穩定幣 5,000']);
    run(`priceAlerts[0].active = false; floors.bitcoin.qty = 1`); eq(t(), ['下一階 ≤ US$ 50,000（距現價 -50.00%）　🟢\u00a0買回 2,500 USDT', '還剩可賣 0 BTC（已達底倉）｜可用穩定幣 5,000']);
    run(`privacyOn = true; priceAlerts[1].tpl = 'cost'`); ok(!/50,?000|2,500|5,000|50\.00/.test(t().join()), t().join()); run(`privacyOn = false`); done();
  });
  test('編輯底倉的檢查：空白、負數、超過持倉、比例換算', ()=>{
    eq(run(`[['qty', ''], ['qty', ' '], ['qty', null], ['qty', 'abc'], ['qty', '-1'], ['qty', '0'], ['qty', '1.001'], ['pct', '101'], ['pct', '-1']].map(([m, v])=>floorEdit(m, v, 1, 5).err)`), ['empty', 'empty', 'empty', 'empty', 'neg', 'zero', 'over', 'pct', 'neg']);
    eq(run(`[floorEdit('qty', '0.5', 0, 5).err, floorEdit('qty', '1', 1, 5), floorEdit('pct', '40', 0.9, 5)]`), ['nohold', {f: {mode: 'qty', qty: 1, at: 5}, left: 0}, {f: {mode: 'pct', qty: 0.36, pct: 40, base: 0.9, at: 5}, left: 0.54}]);
  });
  test('底倉 40%、賣 15% = 0.09；比例換成固定數量；已達底倉不給負數', ()=>{
    seed(`floors = {bitcoin: makeFloor('pct', 40, 1, 5)}`);
    eq(run(`[floors.bitcoin.qty, alertPlanOf({coin: 'bitcoin', act: 'sell', pct: 15}).qty, alertPlanOf({coin: 'bitcoin', act: 'sell', pct: 15}).avail]`), [0.4, 0.09, 0.6]);
    ok(/賣出可賣部位的 15% ≈ 0.09 BTC/.test(run(`alertPlanText({coin: 'bitcoin', act: 'sell', pct: 15})`)));
    eq(run(`portfolios[0].holding.bitcoin = 0.9; [floors.bitcoin.qty, alertPlanOf({coin: 'bitcoin', act: 'sell', pct: 10}).qty]`), [0.4, 0.05], '持倉變少，底倉不變');
    for(const h of [0.4, 0.3, 0]){ const t = run(`portfolios[0].holding.bitcoin = ${h}; alertPlanText({coin: 'bitcoin', act: 'sell', pct: 15})`); ok(t.startsWith('已達底倉，不再賣出') && !/-\d|≈/.test(t), t); }
    eq(run(`floors = {}; portfolios[0].holding.bitcoin = 1; alertPlanOf({coin: 'bitcoin', act: 'sell', pct: 15}).qty`), 0.15, '沒設底倉全倉可賣');
    eq(run(`[makeFloor('pct', 101, 1), makeFloor('qty', -1, 1), makeFloor('pct', 40, 0), normalizeFloors({a: {qty: 'x'}, b: {mode: 'qty', qty: 0.5}})]`), [null, null, null, {b: {mode: 'qty', qty: 0.5, at: 0}}]);
    done();
  });
  test('標記已執行：下一階重算、不再提醒；持倉更新後不重複扣；撤銷後維持暫停', ()=>{
    seed(`floors = {bitcoin: makeFloor('pct', 40, 1, 5)}; priceAlerts = [{id: 'a', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 90000, act: 'sell', pct: 15, active: true}, {id: 'b', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 200000, act: 'sell', pct: 20, active: true}]`);
    run(`checkAlerts(lastPrices, true)`); eq(run(`[priceAlerts[0].active, priceAlerts[0].hitPx.usd]`), [false, 100000]);
    eq(run(`recordExec(priceAlerts[0], {side: 'sell', price: '100000', cur: 'USD', qty: '0.09', date: localDateStr(), pend: '1'})`), '');
    near(run(`alertPlanOf(priceAlerts[1]).qty`), 0.102, 1e-12, '(1 − 0.09 − 0.4) × 20%');
    eq(run(`[!!priceAlerts[0].done, totalQty('bitcoin'), execLog[0].twd, execLog[0].cost]`), [true, 1, 3000000, 1000000], '不改持倉');
    const n = run(`triggerLog.length`); run(`checkAlerts(lastPrices, true)`); eq(run(`[triggerLog.length, priceAlerts[0].active]`), [n, false]);
    eq(run(`(()=>{ const v = workerCfg.v; workerCfg.v = 4; const c = buildWorkerConfig(); workerCfg.v = v; return [c.alerts.map(a=>a.id).join(), c.eff.bitcoin, c.floors.bitcoin]; })()`), ['b', 0.91, 0.4]);
    run(`portfolios[0].holding.bitcoin = 0.91; settleExecs()`); near(run(`alertPlanOf(priceAlerts[1]).qty`), 0.102, 1e-12); eq(run(`!!execLog[0].pend`), false);
    run(`deleteExec(execLog[0].id)`); eq(run(`[execLog.length, 'done' in priceAlerts[0], priceAlerts[0].active, priceAlerts[0].off]`), [0, false, false, true]);
    ok(run(`recordExec(priceAlerts[0], {side: 'sell', price: '', qty: '1', date: localDateStr()})`)); eq(run(`execLog.length`), 0);
    done();
  });
  test('多筆未反映的紀錄依序比對；買回以尚未買回的數量計算', ()=>{
    eq(run(`(()=>{ const l = [{coin: 'x', side: 'sell', qty: 0.1, pend: true, base: 1}, {coin: 'x', side: 'sell', qty: 0.2, pend: true, base: 1}], out = [];
      out.push(settleExecList(l, 'x', 1), pendingQty(l, 'x').toFixed(2)); out.push(settleExecList(l, 'x', 0.9), pendingQty(l, 'x').toFixed(2)); out.push(settleExecList(l, 'x', 0.7), pendingQty(l, 'x')); return out; })()`), [false, '-0.30', true, '-0.20', true, 0]);
    seed(`execLog = [{id: 's', coin: 'bitcoin', side: 'sell', qty: 0.2, twd: 3000000, usd: 100000, date: '2024-01-01'}, {id: 's2', coin: 'bitcoin', side: 'sell', qty: 0.2, twd: 3600000, usd: 120000, date: '2024-01-02'}]`);
    eq(run(`[soldStats(execLog, 'bitcoin').avgUsd, alertPlanOf({coin: 'bitcoin', act: 'buy', pct: 25}).qty, alertPlanOf({coin: 'bitcoin', act: 'buy', amt: 30000}).qty]`), [110000, 0.1, 0.01]);
    run(`execLog.push({id: 'k', coin: 'bitcoin', side: 'buy', qty: 0.2, twd: 1, usd: 1, date: '2024-02-01'})`); eq(run(`alertPlanOf({coin: 'bitcoin', act: 'buy', pct: 25}).qty`), 0.05);
    ok(run(`alertPlanText({coin: 'bitcoin', act: 'buy', pct: 25})`).startsWith('買回') && run(`(execLog = [], alertPlanText({coin: 'bitcoin', act: 'buy', pct: 25}))`).includes('沒有'));
    done();
  });
  test('年度已實現獲利：驗算、缺均價不當 0、境內不計入海外、80 萬與 100 萬各提醒一次', ()=>{
    const x = (o)=>JSON.stringify(Object.assign({id: 'e', coin: 'bitcoin', side: 'sell', qty: 0.5, twd: 3000000, usd: 1, cost: 1000000, date: '2024-05-01', pf: 'zz', region: 'overseas'}, o));
    eq(run(`execYear([${x({})}, ${x({qty: 0.1, cost: 3500000})}, ${x({cost: null})}, ${x({region: 'domestic', qty: 0.1})}, ${x({date: '2023-05-01'})}, ${x({side: 'buy'})}], 2024)`), {n: 4, unknown: 1, overseas: 950000, domestic: 200000, total: 1150000});
    seed(`globalThis.__s = []; globalThis.__sp = sendPush; sendPush = t=>{ __s.push(t); }; Object.assign(pushCfg, {tgToken: '1:x', tgChat: '1', alerts: true}); execLog = [normalizeExec(Object.assign(${x({qty: 0.41})}, {date: localDateStr()}))]; checkExecTax(); checkExecTax()`);
    eq(run(`[__s.length, execTax().level, execTax().overseas]`), [1, 1, 820000]); ok(run(`__s[0]`).includes('820,000') && run(`__s[0]`).includes('估算'));
    run(`execLog.push(normalizeExec(Object.assign(${x({qty: 0.1})}, {date: localDateStr()}))); checkExecTax()`); ok(run(`__s.length === 2 && __s[1].includes('已達')`));
    ok(!run(`execTaxText(execTax(), true)`).includes('1,020,000'));
    run(`sendPush = __sp; Object.assign(pushCfg, {tgToken: '', tgChat: ''})`); done();
    seed(`portfolios[0].cost = {}`); eq(run(`[execProfitText(normalizeExec(${x({cost: null, pf: 'p1'})})), execTax(2024).total]`), ['｜獲利無法計算（沒有買入均價）', 0]); done();
  });
  test('備註：整理與長度；舊備份沒有新欄位時照常匯入、保留底倉與執行紀錄', ()=>{
    eq(run(`[normalizeNote(' a\\n b ' ), normalizeNote('賣'.repeat(300)).length, normalizeAlert({id: 1, note: ' ', act: 'x', pct: 500})]`), ['a b', 200, {id: 1}]);
    seed(`floors = {bitcoin: {mode: 'qty', qty: 0.5, at: 1}}; priceAlerts = [{id: 'n', kind: 'total', op: 'above', cur: 'TWD', value: 9e9, active: true, note: '看盤'}]`);
    const b = JSON.parse(run(`JSON.stringify(buildBackup())`)); eq([b.floors.bitcoin.qty, b.exec_log, b.price_alerts[0].note], [0.5, [], '看盤']);
    const old = {version: 3, portfolios: b.portfolios, active_portfolio: 'p1', price_alerts: [{id: 'o', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 5e6, active: true, triggeredAt: null}]};
    ok(run(`applyBackupData(${JSON.stringify(old)})`)); eq(run(`[floors.bitcoin.qty, priceAlerts]`), [0.5, old.price_alerts]);
    run(`floors = {}`); ok(run(`applyBackupData(${JSON.stringify(b)})`)); eq(run(`[floors.bitcoin.qty, priceAlerts[0].note, portfolios[0].holding.bitcoin]`), [0.5, '看盤', 1]);
    done();
  });
  test('推播：網頁與 Worker 都有備註、動作與數量；兩邊文字相同；隱藏金額時數量是 ****', async ()=>{
    const w = await W();
    seed(`floors = {bitcoin: {mode: 'qty', qty: 0.4, at: 1}}; globalThis.__s = []; globalThis.__sp = sendPush; sendPush = t=>{ __s.push(t); }; Object.assign(pushCfg, {tgToken: '1:x', tgChat: '1', alerts: true, mask: 'off'});
      priceAlerts = [{id: 'a', kind: 'coin', coin: 'bitcoin', op: 'above', cur: 'USD', value: 90000, act: 'sell', pct: 15, note: '賣到 <b>MAX</b>', active: true}, {id: 'b', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 100000, act: 'buy', amt: 3000, active: true}]`);
    const mk = (v, mask) => w.sanitizeConfig(JSON.parse(run(`(()=>{ const o = [workerCfg.v, pushCfg.mask]; workerCfg.v = ${v}; pushCfg.mask = '${mask}'; const c = JSON.stringify(buildWorkerConfig()); [workerCfg.v, pushCfg.mask] = o; return c; })()`)));
    const c4 = mk(4, 'off'), c3 = mk(3, 'off'), cm = mk(4, 'on'), px = {bitcoin: {usd: 100000, twd: 3000000, chg24: 0}};
    run(`checkAlerts(lastPrices, true)`); const page = run(`__s`), m = w.evaluate(c4, px, {}, T0).messages;
    for(const t of [page[0], m[0]]) ok(t.includes('🔴賣出') && t.includes('0.09 BTC') && t.includes('📝 賣到 <b>MAX</b>'), t);
    for(const t of [page[1], m[1]]) ok(t.includes('🟢買回') && t.includes('0.001 BTC'), t);
    ok(c3.alerts[0].desc.includes('備註：賣到') && !c3.alerts[0].note, '舊版 Worker：備註接在說明後面');
    const h = w.evaluate(cm, px, {}, T0).messages[0]; ok(h.includes('15%') && h.includes('****') && !h.includes('0.09') && h.includes('📝'), h);
    for(const p of [{act: 'sell', pct: 15, qty: 0.09, avail: 0.6, floor: 0.4}, {act: 'sell', atFloor: true, hold: 0.3, floor: 0.4}, {act: 'buy', pct: 5, sold: 1, qty: 0.05}, {act: 'buy', amt: 5, qty: null}]) for(const k of [true, false])
      eq(w.planText(p, 'BTC', 'T', k), run(`planText(${JSON.stringify(p)}, 'BTC', 'T', ${k})`));
    ok(w.evaluate({...c4, floors: {bitcoin: 2}}, px, {}, T0).messages[0].includes('已達底倉，不再賣出'));
    run(`sendPush = __sp; Object.assign(pushCfg, {tgToken: '', tgChat: '', mask: 'auto'})`); done();
  });
  const cashSeed = (extra = '') => seed(`Object.assign(portfolios[0], {cryptos: ['bitcoin', 'tether', 'usd-coin'], holding: {bitcoin: 1, tether: 60000, 'usd-coin': 40000}}); lastPrices.bitcoin = {usd: 50000, twd: 1600000, chg24: 0, ts: Date.now()}; ${extra}`);
  const buyTxt = o => run(`alertPlanText(${JSON.stringify({coin: 'bitcoin', act: 'buy', ...o})})`), buyPlan = o => run(`alertPlanOf(${JSON.stringify({coin: 'bitcoin', act: 'buy', ...o})})`);
  test('以金額買回：25,000 USDT 與可用穩定幣 25% 都是 0.5 顆；超過餘額時警告、數量以餘額為上限', ()=>{
    cashSeed(); eq(run(`stableCash()`), 100000);
    for(const o of [{amt: 25000, unit: 'USDT'}, {amt: 25000, unit: 'USDC'}, {cpct: 25}]){ const p = buyPlan(o), t = buyTxt(o); eq([p.need, p.qty, p.short], [25000, 0.5, false]); ok(t.includes('25,000 USD') && t.includes('≈ 0.5 BTC') && t.includes('計算於') && !t.includes('⚠'), t); }
    eq(buyPlan({cpct: 100}).qty, 2); eq(buyPlan({amt: 100000, unit: 'USDT'}).short, false, '剛好等於餘額');
    const p = buyPlan({amt: 150000, unit: 'USDT'}), t = buyTxt({amt: 150000, unit: 'USDT'}); eq([p.short, p.qty], [true, 2]); ok(t.includes('⚠') && t.includes('金額不足') && t.includes('最多買 2 BTC') && !t.includes('3 BTC'), t);
    ok(!/\d{3}|0\.5/.test(run(`alertPlanText({coin: 'bitcoin', act: 'buy', cpct: 25}, true)`).replace(/US\$ 50,000/, '').replace(/計算於.*/, '')), '隱藏金額');
    run(`Object.assign(portfolios[0].holding, {tether: 0, 'usd-coin': 0})`); for(const o of [{amt: 100, unit: 'USDT'}, {cpct: 25}]){ eq(buyPlan(o).qty, 0); ok(buyTxt(o).includes('沒有可用穩定幣')); }
    // 百分比模式：有追蹤穩定幣才檢查餘額；台幣金額（舊格式）不受影響
    run(`Object.assign(portfolios[0].holding, {tether: 1000}); execLog = [{id: 's', coin: 'bitcoin', side: 'sell', qty: 0.4, twd: 3e6, usd: 1e5, date: '2024-01-01'}]`);
    eq([buyPlan({pct: 25}).short, buyPlan({pct: 25}).qty], [true, 0.02]); ok(buyTxt({pct: 25}).includes('約需 5,000 USDT') && buyTxt({pct: 25}).includes('最多買 0.02 BTC'), buyTxt({pct: 25}));
    eq(run(`portfolios[0].cryptos = ['bitcoin']; portfolios[0].holding = {bitcoin: 1}; stableCash()`), null); eq(buyPlan({pct: 25}).qty, 0.1); eq(buyPlan({amt: 160000}).qty, 0.1);
    eq(run(`[normalizeAlert({id: 1, act: 'buy', amt: 5, unit: 'X', cpct: 200}), normalizeAlert({id: 2, act: 'buy', cpct: 25}), normalizeAlert({id: 3, act: 'buy', amt: 5})]`), [{id: 1, act: 'buy', amt: 5}, {id: 2, act: 'buy', cpct: 25}, {id: 3, act: 'buy', amt: 5}]);
    eq(run(`[readPlan({act: 'buy', mode: 'amt', amt: '9', unit: 'USDC', pct: '5'}), readPlan({act: 'buy', mode: 'amt', amt: '9', unit: 'TWD'}), !!readPlan({act: 'buy', mode: 'cpct', cpct: '101'}).err, !!readPlan({act: 'buy', mode: 'amt', amt: ''}).err]`), [{act: 'buy', amt: 9, unit: 'USDC'}, {act: 'buy', amt: 9}, true, true]);
    done();
  });
  test('執行買回與賣出：穩定幣先推算、下一階重算，餘額更新後自動對帳、不重複扣；備份保留', ()=>{
    const A = o => JSON.stringify({kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 1, active: true, ...o});
    const ex = (i, f) => run(`recordExec(priceAlerts[${i}], Object.assign(${JSON.stringify({price: '50000', cur: 'USD', pend: '1', stb: 'tether', ...f})}, {date: localDateStr()}))`);
    cashSeed(`floors = {bitcoin: makeFloor('qty', 0.4, 1, 5)}; priceAlerts = [${A({id: 'b1', act: 'buy', cpct: 25})}, ${A({id: 'b2', act: 'buy', cpct: 25})}, ${A({id: 's1', act: 'sell', pct: 50})}, ${A({id: 's2', act: 'sell', pct: 50})}]`);
    ok(run(`planLeftText(priceAlerts[2])`).includes('還剩可賣 0.6 BTC'), run(`planLeftText(priceAlerts[2])`)); ok(run(`planLeftText(priceAlerts[0])`).includes('可用穩定幣 100,000'));
    eq(ex(2, {side: 'sell', qty: '0.3'}), ''); eq(run(`[stableCash(), totalQty('tether')]`), [115000, 60000], '賣出收到 15,000，不改持倉'); ok(run(`planLeftText(priceAlerts[3])`).includes('還剩可賣 0.3 BTC'));
    eq(ex(0, {side: 'buy', qty: '0.1'}), ''); eq(run(`[stableCash(), alertPlanOf(priceAlerts[1]).need, soldStats(execLog, 'bitcoin').left]`), [110000, 27500, 0.2]);
    const bk = run(`JSON.stringify(buildBackup())`); eq(run(`execLog.map(normalizeExec)`), run(`execLog`)); ok(run(`applyBackupData(${bk})`)); eq(run(`stableCash()`), 110000, '備份還原後推算不變');
    // 只反映 BTC：穩定幣仍用推算值；再反映 USDT：合計不變
    run(`portfolios[0].holding.bitcoin = 0.8; settleExecs()`); eq(run(`[execLog.some(x=>x.pend), effHold('bitcoin'), stableCash()]`), [false, 0.8, 110000]);
    run(`portfolios[0].holding.tether = 70000; settleExecs()`); eq(run(`[execLog.some(x=>x.sPend), stableCash()]`), [false, 110000]);
    // 沒收付穩定幣的紀錄、舊的執行紀錄不影響
    eq(run(`(execLog.push(normalizeExec({id: 'o', coin: 'bitcoin', side: 'sell', qty: 1, twd: 1, usd: 1, date: '2024-01-01'})), ['stb' in execLog[2], stableCash()])`), [false, 110000]);
    done();
  });
  test('以金額買回的 Worker：文字和網頁相同；第 4 版收不到會被誤認成台幣的金額', async ()=>{
    const w = await W();
    cashSeed(`priceAlerts = [{id: 'a', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 60000, act: 'buy', amt: 25000, unit: 'USDT', active: true}, {id: 'c', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 60000, act: 'buy', cpct: 25, active: true}, {id: 'x', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 60000, act: 'buy', amt: 150000, unit: 'USDC', active: true}, {id: 't', kind: 'coin', coin: 'bitcoin', op: 'below', cur: 'USD', value: 60000, act: 'buy', amt: 160000, active: true}]`);
    const mk = v => w.sanitizeConfig(JSON.parse(run(`(()=>{ const o = [workerCfg.v, pushCfg.mask]; workerCfg.v = ${v}; pushCfg.mask = 'off'; const c = JSON.stringify(buildWorkerConfig()); [workerCfg.v, pushCfg.mask] = o; return c; })()`)));
    const px = {bitcoin: {usd: 50000, twd: 1600000, chg24: 0}}, m = w.evaluate(mk(5), px, {}, T0).messages;
    for(const t of m.slice(0, 2)) ok(t.includes('🟢買回') && t.includes('25,000 USDT ≈ 0.5 BTC') && t.includes('計算於'), t);
    ok(m[2].includes('⚠') && m[2].includes('最多買 2 BTC'), m[2]); ok(m[3].includes('NT$ 160,000 ≈ 0.1 BTC'), m[3]);
    const half = w.evaluate({...mk(5), cash: 40000}, px, {}, T0).messages[1]; ok(half.includes('10,000 USDT ≈ 0.2 BTC'), '觸發時依最新餘額重算');
    const c4 = mk(4); eq(c4.alerts.map(a=>[a.act || '', a.amt || 0]), [['', 0], ['', 0], ['', 0], ['buy', 160000]]); ok(c4.alerts[0].desc.includes('買回 25,000 USDT') && c4.alerts[1].desc.includes('25%'), c4.alerts[0].desc);
    for(const o of [{amt: 25000, unit: 'USDT'}, {cpct: 25}, {amt: 150000, unit: 'USDC'}, {pct: 10}]) for(const cash of [0, 1000, 100000]) for(const k of [true, false]){
      const a = {coin: 'bitcoin', act: 'buy', ...o}, c = {sold: 1, usd: 50000, cash}; eq(w.planText(w.alertPlan(a, c), 'BTC', 'T', k), run(`planText(alertPlan(${JSON.stringify(a)}, ${JSON.stringify(c)}), 'BTC', 'T', ${k})`)); }
    done();
  });
  test('回落提醒：假價格序列觸發後暫停，回看期間外的高點不算（網頁與 Worker）', async ()=>{
    const w = await W(), D = 864e5, bars = [[-120, 200000], [-60, 100000], [-1, 90000]].map(([d, high])=>({t: Math.floor(T0 / D) * D + d * D, high}));
    const cfg = {...baseCfg(), alerts: [{id: 't', kind: 'trail', coin: 'bitcoin', value: 15, days: 90, desc: 'BTC 回落 15%', act: 'sell', pct: 10, note: '賣下一階'}], eff: {bitcoin: 1}, floors: {bitcoin: 0.4}};
    const at = (usd, st, now = T0) => w.evaluate(cfg, {...wpx, bitcoin: {usd, twd: usd * 32, chg24: 0}}, st, now, {bitcoin: bars});
    eq(at(86000, {}).messages.length, 0, '回落 14%'); const r = at(84000, {});
    ok(r.messages.length === 1 && ['高點 US$ 100,000', '目前 US$ 84,000', '回落 16.00%', '0.06 BTC', '📝 賣下一階'].every(x=>r.messages[0].includes(x)), r.messages[0]);
    eq([r.state.fired.t.high, at(80000, r.state, T0 + 3e5).messages.length], [100000, 0], '觸發後暫停');
    eq(w.evaluate(cfg, wpx, {}, T0).messages.length, 0, '沒有最高價資料就不判斷');
    eq(w.trailState(bars, 90, 84000, T0), run(`trailState(${JSON.stringify(bars)}, 90, 84000, ${T0})`)); eq(w.trailState(bars, 90, 110000, T0).drop, 0);
    seed(`trailMem.bitcoin = {ts: Date.now(), name: 'x', err: '', candles: [{t: Date.now() - 200 * 864e5, high: 900000}, {t: Date.now() - 30 * 864e5, high: 125000}]}; priceAlerts = [normalizeAlert({id: 't', kind: 'trail', coin: 'bitcoin', op: 'above', cur: '%', value: 15, days: 90, active: true})]; checkAlerts(lastPrices, true)`);
    eq(run(`[priceAlerts[0].active, priceAlerts[0].high, Math.round(priceAlerts[0].hitValue)]`), [false, 125000, 20]); const n = run(`triggerLog.length`); run(`checkAlerts(lastPrices, true)`); eq(run(`triggerLog.length`), n);
    done();
  });
  test('MVRV／NUPL：換算、資料太舊不判斷、來源與時間、抓取失敗（網頁與 Worker）', async ()=>{
    const w = await W(), kv = new Map(), day = t => new Date(t).toISOString().slice(0, 10) + 'T00:00:00.000000000Z';
    const env = {CP_KV: {get: async k=>kv.has(k) ? JSON.parse(kv.get(k)) : null, put: async (k, v)=>{ kv.set(k, v); }}};
    const cfg = w.sanitizeConfig({...baseCfg(), push: {tgToken: '1:a', tgChat: '1'}, alerts: [{id: 'm', kind: 'mvrv', coin: 'bitcoin', cm: 'btc', op: 'above', value: 3.5, desc: 'BTC MVRV ≥ 3.5', note: '看頂'}, {id: 'n', kind: 'nupl', coin: 'bitcoin', cm: 'btc', op: 'above', value: 0.75, desc: 'NUPL'},
      {id: 't', kind: 'trail', coin: 'bitcoin', value: 10, days: 30, desc: '回落'}]});
    kv.set('config', JSON.stringify(cfg));
    const real = globalThis.fetch, sent = [], hits = []; let mode = 'ok';
    globalThis.fetch = async (u, init)=>{ u = String(u); hits.push(u.split('/')[2]);
      if(u.includes('coingecko.com')) return new Response(JSON.stringify({bitcoin: {usd: 60000, twd: 1950000}, ethereum: {usd: 3000, twd: 97500}}));
      if(u.includes('coinmetrics')) return mode === 'ok' ? new Response(JSON.stringify({data: [{asset: 'btc', time: day(T0 - 864e5), CapMVRVCur: '3.6'}]})) : new Response('', {status: 503});
      if(u.includes('binance')) return new Response('', {status: 451});
      if(u.includes('okx')) return new Response(JSON.stringify({data: [[T0 - 864e5, 1, '70000', 1, '60500']]}));
      sent.push(JSON.parse(init.body).text); return new Response('{}'); };
    try{
      mode = 'bad'; let r = await w.runCheck(env, T0); eq(r.sent, 1); ok(/Coin Metrics HTTP 503/.test(r.error) && sent[0].includes('回落 14.29%'), r.error);
      mode = 'ok'; r = await w.runCheck(env, T0 + 3e5); eq([r.sent, r.error], [1, '']);
      ok(['MVRV 3.600', '資料日期 2024-06-09', 'Coin Metrics', '📝 看頂'].every(x=>sent[1].includes(x)), sent[1]);
      const n = hits.filter(x=>x.includes('coinmetrics')).length; await w.runCheck(env, T0 + 6e5); eq(hits.filter(x=>x.includes('coinmetrics')).length, n, '3 小時內不重抓');
    }finally{ globalThis.fetch = real; }
    const ev = (v, op, value, age) => w.evaluate({...baseCfg(), alerts: [{id: 'n', kind: 'nupl', coin: 'bitcoin', cm: 'btc', op, value, desc: 'x'}]}, wpx, {ind: {btc: {v, time: new Date(T0 - age * 864e5).toISOString(), at: T0}}}, T0).messages.length;
    eq([ev(4, 'above', 0.75, 1), ev(0.8, 'below', 0, 1), ev(4, 'above', 0.75, 5)], [1, 1, 0], '太舊的資料不判斷');
    seed(`priceAlerts = [{id: 'm', kind: 'mvrv', coin: 'bitcoin', op: 'above', cur: '', value: 3.5, active: true}]; globalThis.__f = apiFetch; apiFetch = async ()=>{ throw new Error('斷線'); }`);
    await run(`ensurePlanData()`); ok(run(`planDataHtml(priceAlerts[0])`).includes('抓取失敗')); run(`checkAlerts(lastPrices, true)`); ok(run(`priceAlerts[0].active`));
    run(`indErrAt = 0; apiFetch = async ()=>({ok: true, json: async()=>({data: [{asset: 'btc', time: new Date(Date.now() - 864e5).toISOString(), CapMVRVCur: '3.6'}]})})`);
    ok(await run(`ensurePlanData()`)); const h = run(`planDataHtml(priceAlerts[0])`); ok(/MVRV 3\.600/.test(h) && /資料日期/.test(h) && /Coin Metrics/.test(h) && /取得/.test(h));
    run(`checkAlerts(lastPrices, true); apiFetch = __f`); eq(run(`priceAlerts[0].active`), false); done();
  });

  section('上鎖保護與隱藏金額');
  test('金鑰：600,000 次 PBKDF2，密碼與 PRF 都能拿回同一把；錯誤的回傳 null', async ()=>{
    eq(await run(`(async()=>{
      const c = await LOCK.create('correct-horse-9'), hex = u => [...u].join();
      const a = await LOCK.unwrapPass(c.meta, 'correct-horse-9'), b = await LOCK.unwrapPass(c.meta, 'correct-horse-8');
      const out = crypto.getRandomValues(new Uint8Array(32)), bio = await LOCK.wrapPrf(c.raw, out), bad = new Uint8Array(out); bad[0] ^= 1;
      const p = await LOCK.unwrapPrf(bio, out), q = await LOCK.unwrapPrf(bio, bad);
      return [c.meta.pass.iter, c.raw.length, hex(a) === hex(c.raw), b, hex(p) === hex(c.raw), q, JSON.stringify(c.meta).includes('correct')];
    })()`), [600000, 32, true, null, true, null, false]);
  });
  test('資料加密往返；每次亂數不同；換項目名稱、換金鑰或改一個位元都解不開', async ()=>{
    eq(await run(`(async()=>{
      const k = await LOCK.dataKey(crypto.getRandomValues(new Uint8Array(32))), k2 = await LOCK.dataKey(crypto.getRandomValues(new Uint8Array(32)));
      const s = JSON.stringify({持倉: 1.2345, x: '🔒'.repeat(50000)}), a = await LOCK.seal(k, 'portfolios', s), b = await LOCK.seal(k, 'portfolios', s);
      const bad = async f => { try{ await f(); return false; }catch(e){ return true; } }, t = LOCK.unpack(LOCK.pack(a)); t.ct[5] ^= 1;
      return [await LOCK.open(k, 'portfolios', LOCK.unpack(LOCK.pack(a))) === s, [...a.iv].join() !== [...b.iv].join(), a.iv.length, k.extractable,
        await bad(()=>LOCK.open(k, 'wallets', a)), await bad(()=>LOCK.open(k2, 'portfolios', a)), await bad(()=>LOCK.open(k, 'portfolios', t))];
    })()`), [true, true, 12, false, true, true, true]);
  });
  test('加密備份：往返、錯誤密碼、看不到內容', async ()=>{
    eq(await run(`(async()=>{
      const o = {version: 3, portfolios: [{id: 'p', name: '機密組合'}]}, e = await LOCK.encryptBackup(o, 'backup-pass'), txt = JSON.stringify(e);
      let err = ''; try{ await LOCK.decryptBackup(e, 'wrong-pass'); }catch(x){ err = x.message; }
      return [LOCK.isEncBackup(JSON.parse(txt)), LOCK.isEncBackup(o), /portfolios|機密/.test(txt), JSON.stringify(await LOCK.decryptBackup(JSON.parse(txt), 'backup-pass')) === JSON.stringify(o), /解不開/.test(err)];
    })()`), [true, false, false, true, true]);
  });
  test('加密備份：每份 salt 與 IV 不同、帶日期但不含秘密；竄改或壞檔都是同一個錯誤；雲端格式不變', async ()=>{
    const r = await run(`(async()=>{
      const a = await LOCK.encryptBackup({x: 1}, 'backup-pass'), b = await LOCK.encryptBackup({x: 1}, 'backup-pass'), errs = [];
      for(const o of [{...a, ct: 'AAAA' + a.ct.slice(4)}, {...a, ct: '@@'}, {...a, salt: undefined}]) try{ await LOCK.decryptBackup(o, 'backup-pass'); errs.push('ok'); }catch(e){ errs.push(e.message); }
      let v = ''; try{ await LOCK.decryptBackup({...a, v: 9}, 'backup-pass'); }catch(e){ v = e.message; }
      const f = buildFileBackup(true), s = JSON.stringify(f);
      return [a.v, a.iter, a.salt !== b.salt, a.iv !== b.iv, new Set(errs).size, /密碼不對，或檔案已損壞/.test(errs[0]), /版本/.test(v), f.exported_at > 0, /tgToken|exch_keys|worker_cfg|sync_cfg/.test(s), 'exported_at' in buildBackup(), 'prefs' in buildBackup()];
    })()`);
    eq(r, [1, 600000, true, true, 1, true, true, true, false, false, false]);
  });
  test('備份摘要與 30 天提醒', ()=>{
    eq(run(`[null, {}, {portfolios: []}, {portfolios: [null]}].map(backupInfo)`), [null, null, null, null]);
    eq(run(`backupInfo({exported_at: 5, portfolios: [{cryptos: ['a', 'b'], txs: [1]}, {cryptos: ['b']}], price_alerts: [1, 2], floors: {a: 1}, exec_log: [1]})`), {at: 5, pfs: 2, coins: 2, txs: 1, alerts: 2, floors: 1, execs: 1});
    eq(run(`backupInfo({cryptos: ['a'], holding: {a: 1}})`), {at: 0, pfs: 1, coins: 1, txs: 0, alerts: 0, floors: 0, execs: 0});
    eq(run(`(()=>{ const n = Date.now(); return [0, n - 30 * 864e5, n - 31 * 864e5, n].map(t=>{ const x = encBackupTip(t, n); return [/尚未匯出/.test(x.text), !!x.warn]; }); })()`), [[true, true], [false, false], [false, true], [false, false]]);
  });
  test('密碼強度與失敗等待時間遞增', ()=>{
    eq(run(`['12345', '123456', '000000', '19900101', '294716', 'Tr7!kQz9', 'purple-tiger-Lamp-42'].map(p=>LOCK.strength(p).level)`), [-1, 0, 0, 0, 1, 2, 3]);
    eq(run(`[1, 2, 3, 4, 5, 20].map(n=>LOCK.failWait(n) / 1000)`), [0, 0, 5, 10, 20, 900]);
  });
  test('每個會存資料的 key 都有分類：不是加密，就是列在公開清單', ()=>{
    const fs = require('fs'), path = require('path'), root = path.join(__dirname, '..');
    const secret = new Set([...fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/const SECRET = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/'(\w+)'/g)].map(m=>m[1]));
    const pub = new Set(['btc_history', 'fx_hist', 'cg_coins_list', 'usd2twdCache', 'table_sort', 'hist_view', 'backup_cfg', 'last_backup', 'last_enc_backup', 'alert_checked',
      'theme', 'privacy_mode', 'privacy_pct', 'local_updated_at', 'cost_method', 'reward_basis', 'active_portfolio', 'apiProvider', 'cg_coins_list_ts', 'twd_default', 'alert_cur', 'auto_backup_enabled',
      'last_auto_backup_date', 'main_tab', 'acct_auto', 'analysis_cur', 'pie_view', 'kline_mode', 'kline_int', 'kline_', 'kline_wall', 'kline_stable', 'push_daily_last', 'worker_cfg_hash', 'lock_fail', 'store_idb', 'store_pending', 'lock_on', 'binanceSymbolCache']);
    const miss = [];
    for(const f of fs.readdirSync(root).filter(f=>f.endsWith('.js') && f !== 'sw.js')) for(const m of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/(?:loadJSON|saveJSON|loadRaw|saveRaw|localStorage\.(?:getItem|setItem))\('(\w+)'/g)) if(!secret.has(m[1]) && !pub.has(m[1])) miss.push(f + ':' + m[1]);
    eq(miss, []);
    ok(['portfolios', 'price_alerts', 'exch_keys', 'push_cfg', 'worker_cfg', 'sync_cfg', 'wallets', 'coin_floors', 'exec_log'].every(k=>secret.has(k)));
  });
  test('隱藏金額顯示 •••；百分比遮蔽；推播沿用 ****', ()=>{
    eq(run(`(()=>{ const p = privacyOn; privacyOn = true; const r = [M('NT$ 123'), maskPct('獲利 +12.34%，偏離 1,234.5 個百分點，30 天'), pushText('買 ••• 個'), screenText('賣 **** 個')]; privacyOn = p; return r; })()`),
      ['•••', '獲利 •••%，偏離 ••• 個百分點，30 天', '買 **** 個', '賣 ••• 個']);
  });
};
