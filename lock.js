// 上鎖保護：本機資料加密的金鑰管理、解鎖畫面、自動上鎖與設定介面。
// 由 index.html 在讀取儲存空間之前載入（STORE.init 需要 LOCK 解鎖後才能解密）；不能依賴 calc.js、app.js 的頂層變數，
// 用到它們的函式（上鎖前的同步、設定面板）只會在主程式載入後執行。
//
// 金鑰結構：隨機的資料金鑰（DEK，AES-256）加密每一項資料；DEK 再分別被兩把金鑰包起來：
//   1. 解鎖密碼 → PBKDF2-HMAC-SHA256（600,000 次）→ AES-GCM
//   2. Passkey（Face ID 等）的 WebAuthn PRF 輸出 → HKDF-SHA256 → AES-GCM（可有可無）
// 解鎖後 DEK 只以「不可匯出」的 CryptoKey 留在記憶體；上鎖就是寫完資料後重新載入頁面，整個記憶體清掉。
const LOCK = (() => {
  const ITER = 600000, MIN_LEN = 6;
  const te = new TextEncoder(), td = new TextDecoder();
  const rand = n => crypto.getRandomValues(new Uint8Array(n));
  const to64 = b => { const u = new Uint8Array(b); let x = ''; for(let i = 0; i < u.length; i += 0x8000) x += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(x); };
  const from64 = s => Uint8Array.from(atob(s), c=>c.charCodeAt(0));
  const supported = () => !!(globalThis.crypto && crypto.subtle);

  /* ---------- 加解密 ---------- */
  async function passKey(pass, salt, iter){
    const base = await crypto.subtle.importKey('raw', te.encode(String(pass).normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter}, base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  }
  async function prfKey(out, salt){
    const base = await crypto.subtle.importKey('raw', out, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('crypto-pie lock')}, base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  }
  // aad 綁定用途與項目名稱：把一項密文搬到別的位置會解不開
  const alg = (iv, aad) => ({name: 'AES-GCM', iv, additionalData: te.encode('crypto-pie:' + aad)});
  async function sealBytes(key, aad, bytes){ const iv = rand(12); return {iv, ct: new Uint8Array(await crypto.subtle.encrypt(alg(iv, aad), key, bytes))}; }
  async function openBytes(key, aad, r){ return new Uint8Array(await crypto.subtle.decrypt(alg(r.iv, aad), key, r.ct)); }
  const seal = (key, name, str) => sealBytes(key, 'data:' + name, te.encode(str));
  const open = async (key, name, r) => td.decode(await openBytes(key, 'data:' + name, r));
  const dataKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const pack = r => ({iv: to64(r.iv), ct: to64(r.ct)});
  const unpack = r => ({iv: from64(r.iv), ct: from64(r.ct)});

  async function wrapPass(raw, pass, iter = ITER){
    const salt = rand(16);
    return {iter, salt: to64(salt), ...pack(await sealBytes(await passKey(pass, salt, iter), 'key:pass', raw))};
  }
  // 建立新的金鑰與設定；raw 只給呼叫端立刻使用
  async function create(pass){
    const raw = rand(32);
    return {raw, meta: {v: 1, kid: to64(rand(9)), pass: await wrapPass(raw, pass), bio: null, idle: 5, bg: 'now'}};
  }
  // 密碼錯誤回傳 null
  async function unwrapPass(meta, pass){
    const key = await passKey(pass, from64(meta.pass.salt), meta.pass.iter);
    try{ return await openBytes(key, 'key:pass', unpack(meta.pass)); }catch(e){ return null; }
  }
  async function wrapPrf(raw, out){ const salt = rand(16); return {hk: to64(salt), ...pack(await sealBytes(await prfKey(out, salt), 'key:prf', raw))}; }
  async function unwrapPrf(bio, out){
    try{ return await openBytes(await prfKey(out, from64(bio.hk)), 'key:prf', unpack(bio)); }catch(e){ return null; }
  }

  /* ---------- 加密備份檔 ---------- */
  // 檔案格式（v 是外層加密格式的版本，解密後的 version 是資料版本；改格式時調高 v，並保留讀舊版的程式）：
  //   {enc: 'crypto-pie-backup', v: 1, kdf, iter, salt, iv, ct}，ct = AES-256-GCM(JSON)，每次匯出都用新的 salt 與 iv
  const isEncBackup = o => !!o && o.enc === 'crypto-pie-backup';
  async function encryptBackup(obj, pass){
    const salt = rand(16);
    return {enc: 'crypto-pie-backup', v: 1, kdf: 'PBKDF2-HMAC-SHA256', iter: ITER, salt: to64(salt), ...pack(await sealBytes(await passKey(pass, salt, ITER), 'backup', te.encode(JSON.stringify(obj))))};
  }
  async function decryptBackup(o, pass){
    const it = Number(o.iter);
    if(o.v !== 1 || !(it >= 100000 && it <= 5000000)) throw new Error('不支援這個加密備份的版本');
    try{ return JSON.parse(td.decode(await openBytes(await passKey(pass, from64(o.salt), it), 'backup', unpack(o)))); }
    catch(e){ throw new Error('解不開：備份密碼不對，或檔案已損壞'); }
  }

  /* ---------- 雲端 Gist ---------- */
  // 演算法和參數與備份檔相同，但用不同的標記和 aad，兩種檔案不能互相解開；每次上傳都用新的 salt 與 IV
  const isEncGist = o => !!o && o.enc === 'crypto-pie-gist';
  async function encryptGist(obj, pass){
    const salt = rand(16);
    return {enc: 'crypto-pie-gist', v: 1, kdf: 'PBKDF2-HMAC-SHA256', iter: ITER, salt: to64(salt), ...pack(await sealBytes(await passKey(pass, salt, ITER), 'gist', te.encode(JSON.stringify(obj))))};
  }
  // 密碼不對、內容損壞或參數不合理都直接丟錯，由呼叫端換成同一個訊息
  async function decryptGist(o, pass){
    const it = Number(o.iter);
    if(!(it >= 100000 && it <= 5000000)) throw new Error('iter');
    return JSON.parse(td.decode(await openBytes(await passKey(pass, from64(o.salt), it), 'gist', unpack(o))));
  }

  /* ---------- 密碼強度與重試等待 ---------- */
  // level：-1 太短、0 很弱、1 弱、2 普通、3 強
  function strength(p){
    p = String(p || '');
    if(p.length < MIN_LEN) return {level: -1, text: `至少要 ${MIN_LEN} 位`};
    const steps = [...p].slice(1).map((c, i)=>c.charCodeAt(0) - p.charCodeAt(i));
    if(steps.every(d=>d === steps[0] && Math.abs(d) <= 1) || new Set(p).size <= 2 || /^(password|qwerty|abc123|111222|123123|112233|121212)/i.test(p) || /^(19|20)\d{6}$/.test(p))
      return {level: 0, text: '很弱：太容易猜到（連號、重複、生日或常見密碼）'};
    const set = (/\d/.test(p) ? 10 : 0) + (/[a-z]/.test(p) ? 26 : 0) + (/[A-Z]/.test(p) ? 26 : 0) + (/[^\da-zA-Z]/.test(p) ? 33 : 0);
    const bits = p.length * Math.log2(set);
    if(bits < 40) return {level: 1, text: '弱：擋得住旁人，但資料檔若被整份複製走，可以用程式試出來。建議 12 位以上、混合英文與數字'};
    if(bits < 65) return {level: 2, text: '普通：再長一點更安全'};
    return {level: 3, text: '強'};
  }
  // 連續錯 n 次後要等幾毫秒：前 2 次不用等，之後 5、10、20… 秒，最多 15 分鐘
  const failWait = n => n < 3 ? 0 : Math.min(15*60, 5 * 2 ** (n - 3)) * 1000;
  const IDLE = [1, 3, 5, 10, 15, 30, 60];
  const normOpts = m => { if(!IDLE.includes(m.idle)) m.idle = 5; if(m.bg !== 'idle') m.bg = 'now'; return m; };

  /* ---------- 生物辨識（WebAuthn 平台驗證器＋PRF） ---------- */
  function bioName(ua = navigator.userAgent || ''){
    if(/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'Face ID／Touch ID';
    if(/Android/.test(ua)) return '指紋／臉部辨識';
    if(/Macintosh/.test(ua)) return 'Touch ID';
    if(/Windows/.test(ua)) return 'Windows Hello';
    return '生物辨識';
  }
  // 這個瀏覽器有沒有平台驗證器；PRF 要實際註冊才能確定
  async function bioAvailable(){
    try{
      if(!globalThis.PublicKeyCredential || !globalThis.isSecureContext || !/^https?:$/.test(location.protocol) || !navigator.credentials) return false;
      return !!(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
    }catch(e){ return false; }
  }
  const prfOut = cred => { const x = cred.getClientExtensionResults().prf, f = x && x.results && x.results.first; return f ? new Uint8Array(f) : null; };
  async function bioGet(id, salt){
    const cred = await navigator.credentials.get({publicKey: {challenge: rand(32), timeout: 60000, userVerification: 'required',
      allowCredentials: [{type: 'public-key', id: from64(id), transports: ['internal']}], extensions: {prf: {eval: {first: from64(salt)}}}}});
    return cred ? prfOut(cred) : null;
  }
  // 註冊並包覆金鑰；裝置不支援 PRF 時丟出 err.noPrf。userId 沿用舊的，重新註冊會取代鑰匙圈裡原本那把
  async function bioRegister(raw, oldUser){
    const user = oldUser ? from64(oldUser) : rand(16), salt = rand(32);
    const cred = await navigator.credentials.create({publicKey: {
      challenge: rand(32), rp: {name: '資產圓餅圖'}, user: {id: user, name: '資產圓餅圖 上鎖', displayName: '資產圓餅圖 上鎖'},
      pubKeyCredParams: [{type: 'public-key', alg: -7}, {type: 'public-key', alg: -257}], timeout: 60000, attestation: 'none',
      authenticatorSelection: {authenticatorAttachment: 'platform', residentKey: 'required', requireResidentKey: true, userVerification: 'required'},
      extensions: {prf: {eval: {first: salt}}}}});
    const id = to64(cred.rawId), ps = to64(salt);
    // 有些平台註冊時不會直接給結果（或回報不支援、驗證時卻有），所以一律再驗證一次：同時確認解鎖時拿得到同一把金鑰
    let out = null;
    try{ out = await bioGet(id, ps); }catch(e){ if(e.name !== 'NotSupportedError') throw e; }
    if(!out){ const e = new Error('這個裝置或瀏覽器的 Passkey 不支援 PRF（用來安全保存金鑰的功能）'); e.noPrf = true; throw e; }
    const bio = {id, user: to64(user), salt: ps, name: bioName(), ...await wrapPrf(raw, out)};
    return bio;
  }
  async function bioUnlock(bio){ const out = await bioGet(bio.id, bio.salt); return out ? unwrapPrf(bio, out) : null; }
  const bioError = e => e.name === 'NotAllowedError' ? '驗證已取消或逾時' : e.name === 'InvalidStateError' ? '這個裝置已經註冊過' : e.message || String(e);

  return {ITER, MIN_LEN, IDLE, supported, seal, open, dataKey, pack, unpack, create, wrapPass, unwrapPass, wrapPrf, unwrapPrf,
          isEncBackup, encryptBackup, decryptBackup, isEncGist, encryptGist, decryptGist, strength, failWait, normOpts, bioName, bioAvailable, bioRegister, bioUnlock, bioError};
})();

/* ================= 遮罩與解鎖畫面 ================= */
const lockEl = id => document.getElementById(id);
// 蓋住整個畫面（html.locked 時 body 其他內容一律 visibility:hidden）
function lockCover(msg){
  document.documentElement.classList.add('locked');
  lockEl('lock-screen').hidden = false;
  lockEl('lock-form').hidden = true;
  lockEl('lock-msg').textContent = msg || '';
}
function lockUncover(){
  document.documentElement.classList.remove('locked');
  lockEl('lock-screen').hidden = true;
}
function lockFails(){
  try{ const f = JSON.parse(localStorage.getItem('lock_fail')) || {}; return {n: Number(f.n) || 0, until: Number(f.until) || 0}; }catch(e){ return {n: 0, until: 0}; }
}
// 顯示解鎖畫面，直到解開；回傳資料金鑰。wipe：清除本機資料；replace：用備份取代本機資料（都要使用者確認後才呼叫）
function lockGate(meta, wipe, replace){
  LOCK.normOpts(meta);
  lockCover('');
  const form = lockEl('lock-form'), inp = lockEl('lock-pass'), btn = lockEl('lock-submit'), bio = lockEl('lock-bio'), msg = lockEl('lock-msg');
  form.hidden = false;
  bio.hidden = !meta.bio;
  if(meta.bio) bio.textContent = `使用 ${meta.bio.name} 解鎖`;
  lockEl('lock-nobio').hidden = !!meta.bio;
  (meta.bio ? bio : inp).focus();
  return new Promise(resolve=>{
    let busy = false, timer = null;
    const setBusy = on => { busy = on; btn.disabled = on; bio.disabled = on; };
    const finish = async raw => {
      const key = await LOCK.dataKey(raw);
      raw.fill(0);
      clearInterval(timer);
      try{ localStorage.removeItem('lock_fail'); }catch(e){}
      inp.value = '';
      form.hidden = true;
      msg.textContent = '載入中…';
      resolve(key);
    };
    // 等待時間倒數；時鐘被往回調時不會等超過這一級的上限
    const wait = () => {
      const f = lockFails(), left = Math.min(f.until - Date.now(), LOCK.failWait(f.n));
      clearInterval(timer);
      if(left <= 0) return false;
      const end = Date.now() + left;
      btn.disabled = true;
      const tick = () => {
        const s = Math.ceil((end - Date.now()) / 1000);
        if(s <= 0){ clearInterval(timer); btn.disabled = busy; msg.textContent = '可以再試一次了。'; return; }
        msg.textContent = `已連續輸入錯誤 ${f.n} 次，請等 ${s} 秒再試。`;
      };
      tick(); timer = setInterval(tick, 500);
      return true;
    };
    form.onsubmit = async e => {
      e.preventDefault();
      if(busy || btn.disabled) return;
      if(!inp.value){ msg.textContent = '請輸入解鎖密碼。'; return; }
      setBusy(true); msg.textContent = '解鎖中…';
      try{
        const raw = await LOCK.unwrapPass(meta, inp.value);
        if(raw){ await finish(raw); return; }
        const n = lockFails().n + 1;
        localStorage.setItem('lock_fail', JSON.stringify({n, until: Date.now() + LOCK.failWait(n)}));
        inp.value = '';
        setBusy(false);
        if(!wait()) msg.textContent = '密碼不對，請再試一次。';
        inp.focus();
      }catch(err){ setBusy(false); msg.textContent = '解鎖失敗：' + err.message; }
    };
    bio.onclick = async () => {
      if(busy) return;
      setBusy(true); msg.textContent = '等待驗證…';
      try{
        const raw = await LOCK.bioUnlock(meta.bio);
        if(raw){ await finish(raw); return; }
        msg.textContent = `${meta.bio.name} 通過了，但拿不到金鑰，請改用解鎖密碼。`;
      }catch(e){ msg.textContent = `${meta.bio.name} 沒有成功（${LOCK.bioError(e)}），可以再試，或改用解鎖密碼。`; }
      setBusy(false);
      if(lockFails().until > Date.now()) wait();
    };
    lockEl('lock-import').onclick = () => lockEl('lock-import-file').click();
    lockEl('lock-import-file').onchange = async e => {
      const file = e.target.files[0];
      e.target.value = '';
      if(!file || busy) return;
      msg.textContent = '';
      let o;
      try{ o = JSON.parse(await file.text()); }catch(err){ msg.textContent = '這不是備份檔，或檔案已損壞。'; return; }
      const next = data => askImport(data, {gate: replace});
      if(LOCK.isEncBackup(o)) openEncImport(o, next, true); else next(o);
    };
    lockEl('lock-forgot').onclick = () => pageDialog({title: '忘記解鎖密碼', danger: true, onLock: true,
      body: `<p>解鎖密碼沒有存在任何地方，也沒有人能幫你找回。${meta.bio ? `先試試 ${lockEsc(meta.bio.name)}；` : ''}真的都不能用時，這台裝置上加密的資料<b>無法還原</b>，只能清除後重新設定。</p>
        <p>清除會刪掉<b>這台裝置</b>上的持倉、交易、提醒、還原點和 API 設定。有備份檔的話，請取消，改按「從備份檔還原」。清除後也可以用雲端同步下載回來（要有 GitHub token、Gist ID 和 Gist 加密密碼）；都沒有的話，持倉要重新輸入。雲端 Gist 與 Worker 的資料不會被刪。</p>
        <label>確定要清除，請輸入「清除」：<input type="text" name="word" autocomplete="off"></label>`,
      actions: [{text: '清除這台裝置的資料', cls: 'danger', run: async d => {
        if(d.querySelector('[name=word]').value.trim() !== '清除') return '請輸入「清除」兩個字。';
        await wipe();
        location.reload();
      }}]});
    wait();
  });
}

/* ================= 頁內對話框 ================= */
const lockEsc = s => String(s).replace(/[&<>"']/g, ch=>({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
// actions：[{text, cls, run(dialog)}]；run 回傳字串＝錯誤訊息（不關閉），其他值＝關閉。第一個動作是 Enter 的預設動作。
function pageDialog({title, body, actions = [], cancel = '取消', onClose, danger, onLock}){
  const d = document.createElement('dialog');
  d.className = 'page-dialog' + (danger ? ' danger' : '') + (onLock ? ' on-lock' : '');
  d.setAttribute('aria-label', title);
  d.innerHTML = `<form><h3>${lockEsc(title)}</h3><div class="dlg-body">${body}</div><p class="warn dlg-err" role="alert"></p><div class="dlg-actions">
    ${actions.map((a, i)=>`<button type="${i ? 'button' : 'submit'}" class="btn ${a.cls || (i ? 'soft' : '')}" data-i="${i}">${lockEsc(a.text)}</button>`).join('')}<button type="button" class="btn soft" data-cancel>${lockEsc(cancel)}</button></div></form>`;
  const err = d.querySelector('.dlg-err'), btns = [...d.querySelectorAll('.dlg-actions button')];
  let busy = false;
  const run = async i => {
    if(busy || !actions[i]) return;
    busy = true; btns.forEach(b=>{ b.disabled = true; }); err.textContent = '';
    let r;
    try{ r = await actions[i].run(d); }catch(e){ console.warn(e); r = e.message || String(e); }
    busy = false; btns.forEach(b=>{ b.disabled = false; });
    if(typeof r === 'string') err.textContent = r; else d.close();
  };
  d.querySelector('form').addEventListener('submit', e=>{ e.preventDefault(); run(0); });
  d.addEventListener('click', e=>{
    const b = e.target.closest('.dlg-actions button');
    if(!b || b.type === 'submit') return;
    if('cancel' in b.dataset){ if(!busy) d.close(); } else run(Number(b.dataset.i));
  });
  d.addEventListener('cancel', e=>{ if(busy) e.preventDefault(); });
  d.addEventListener('close', ()=>{ d.remove(); if(onClose && !lockBusy) onClose(); });
  if(lockBusy) return d; // 正在上鎖：不再開新的對話框
  document.body.appendChild(d);
  if(typeof enhanceSecrets === 'function') enhanceSecrets(d);
  d.showModal();
  return d;
}
const dlgVal = (d, name) => d.querySelector(`[name="${name}"]`).value;
// 新密碼欄位（含強度提示）；檢查函式回傳錯誤訊息或空字串
const newPassHtml = label => `<label>${label}（至少 ${LOCK.MIN_LEN} 位，可以是數字 PIN）<input type="password" name="p1" autocomplete="new-password" aria-label="${label}"></label>
  <div class="muted pass-hint" role="status" aria-live="polite"></div><label>再輸入一次<input type="password" name="p2" autocomplete="new-password" aria-label="再輸入一次${label}"></label>`;
function bindPassHint(d){
  d.querySelector('[name=p1]').addEventListener('input', e=>{
    const s = e.target.value ? LOCK.strength(e.target.value) : {level: 2, text: ''}, h = d.querySelector('.pass-hint');
    h.textContent = s.text ? '強度：' + s.text : ''; h.classList.toggle('warn', s.level < 2);
  });
}
const newPassError = d => LOCK.strength(dlgVal(d, 'p1')).level < 0 ? `密碼${LOCK.strength(dlgVal(d, 'p1')).text}。` : dlgVal(d, 'p1') !== dlgVal(d, 'p2') ? '兩次輸入的密碼不一樣。' : '';

/* ================= 上鎖與自動上鎖 ================= */
let lockBusy = false, lockActiveAt = Date.now(), lockHiddenAt = 0, lockGrace = 0, lockBio = null; // lockBio：這台裝置有沒有平台驗證器（null = 還沒查）
const LOCK_GRACE = 3*60*1000; // 選檔案、註冊 Passkey 時系統畫面可能讓分頁暫時隱藏，這段時間內只遮住、不上鎖
const lockSleep = ms => new Promise(r=>setTimeout(r, ms));
const lockIdleOut = () => Date.now() - lockActiveAt >= STORE.lockMeta().idle * 60000;
async function lockNow(all = false){
  if(lockBusy || !STORE.locked()) return;
  lockBusy = true;
  lockCover('上鎖中…');
  document.querySelectorAll('dialog[open]').forEach(d=>d.close());
  if(all) STORE.tell('lock'); // 手動上鎖：其他開著的分頁一起鎖
  let ok = await STORE.flush();
  // 還沒送出的提醒設定與雲端同步先送完，Worker 才會拿到最新的提醒；最多等 6 秒，沒送完的下次解鎖會補送
  try{
    if(workerTimer){ clearTimeout(workerTimer); workerTimer = null; workerPush(); }
    if(syncTimer){ clearTimeout(syncTimer); syncTimer = null; syncPush(false); }
    for(let t = 0; (workerBusy || syncBusy) && t < 6000; t += 100) await lockSleep(100);
  }catch(e){ console.warn('上鎖前同步失敗', e); }
  ok = await STORE.flush();
  if(ok){ location.reload(); return; }
  lockCover('有資料寫不進瀏覽器的儲存空間（可能空間不足），還沒有完成上鎖。');
  const b = document.createElement('div');
  b.className = 'dlg-actions';
  b.innerHTML = '<button class="btn">再試一次</button><button class="btn danger">放棄沒寫入的修改並上鎖</button>';
  b.children[0].onclick = () => { b.remove(); lockBusy = false; lockNow(); };
  b.children[1].onclick = () => location.reload();
  lockEl('lock-msg').after(b);
}
function onLockVisibility(){
  if(!STORE.locked() || lockBusy) return;
  if(document.hidden){
    lockHiddenAt = Date.now();
    lockCover('');
    if(STORE.lockMeta().bg === 'now' && Date.now() > lockGrace) lockNow();
  }else if(lockIdleOut() || (STORE.lockMeta().bg === 'now' && Date.now() - lockHiddenAt > LOCK_GRACE)) lockNow();
  else lockUncover();
}
function onLockButton(){
  if(STORE.locked()) lockNow(true);
  else { toggleSettings(true); lockEl('lock-panel').scrollIntoView({block: 'center'}); }
}

/* ================= 設定面板 ================= */
function renderLockPanel(){
  const on = STORE.locked(), m = on ? STORE.lockMeta() : null, can = LOCK.supported() && STORE.ready, name = LOCK.bioName();
  lockEl('lock-btn').title = on ? '立刻上鎖，需要重新解鎖才看得到資料' : '還沒啟用上鎖保護，按這裡前往設定';
  lockEl('lock-on').checked = on;
  lockEl('lock-on').disabled = !can;
  lockEl('lock-state').textContent = !can ? '這個瀏覽器無法使用（需要 https 與 IndexedDB）。' : on ? '已啟用，本機資料已加密。' : '未啟用，資料以未加密的方式存在這台裝置。';
  lockEl('lock-opts').hidden = !on;
  if(on){
    lockEl('lock-idle').value = m.idle;
    lockEl('lock-bg').value = m.bg;
    lockEl('lock-bio-set').textContent = m.bio ? `重新註冊 ${name}` : `設定 ${name} 解鎖`;
    lockEl('lock-bio-set').hidden = !m.bio && lockBio === false;
    lockEl('lock-bio-del').hidden = !m.bio;
    lockEl('lock-bio-state').textContent = m.bio ? `可以用 ${m.bio.name} 或解鎖密碼解鎖。` : lockBio === false ? '這個裝置或瀏覽器沒有可用的生物辨識（Face ID 等），每次用解鎖密碼解鎖。' : m.noPrf ? '這個裝置的生物辨識不支援 PRF，無法安全保存金鑰，所以每次用解鎖密碼解鎖。系統更新後可以再試。' : '目前只用解鎖密碼解鎖。';
  }
  const w = lockEl('lock-worker');
  const ok = typeof workerPushing === 'function' && workerPushing();
  w.textContent = ok ? '背景提醒由你的 Worker 檢查並推播，上鎖後照常運作。' : '⚠ 你還沒有啟用 Worker 背景提醒：上鎖後這個網頁讀不到資料，不會檢查提醒，要解鎖後才繼續。需要上鎖時也收到提醒，請到「提醒」分頁設定 Worker。';
  w.classList.toggle('warn', !ok);
  if(typeof renderBackupCfg === 'function') renderBackupCfg();
}
// 輸入目前的解鎖密碼，正確才執行 run(raw, dialog)
const withPass = async (d, run) => {
  const raw = await LOCK.unwrapPass(STORE.lockMeta(), dlgVal(d, 'cur'));
  if(!raw){ await lockSleep(800); return '解鎖密碼不對。'; }
  try{ return await run(raw); }finally{ raw.fill(0); }
};
const curPassHtml = '<label>目前的解鎖密碼<input type="password" name="cur" autocomplete="current-password" aria-label="目前的解鎖密碼"></label>';
function openLockEnable(){
  let raw = null;
  const d = pageDialog({title: '啟用上鎖保護', onClose: ()=>{ if(raw) raw.fill(0); renderLockPanel(); },
    body: `<p>設定後，這台裝置上的持倉、交易、提醒和 API 設定會加密保存，解鎖後才看得到。現有資料不會改變。</p>${newPassHtml('解鎖密碼')}
      <p class="warn"><b>忘記解鎖密碼而且生物辨識也不能用時，這台裝置的資料無法還原</b>，只能清除後重新輸入，或從備份還原。啟用後請馬上匯出一份加密備份。</p>
      <label><input type="checkbox" name="ack"> 我知道忘記密碼無法找回</label><p class="muted dlg-wait" role="status"></p>`,
    actions: [{text: '加密並啟用', run: async dd => {
      const e = newPassError(dd);
      if(e) return e;
      if(!dd.querySelector('[name=ack]').checked) return '請先勾選「我知道忘記密碼無法找回」。';
      const w = dd.querySelector('.dlg-wait');
      w.textContent = '加密中…';
      const t = setTimeout(()=>{ w.textContent = '還在等待：請關掉其他開著這個網站的分頁。'; }, 6000);
      try{
        const c = await LOCK.create(dlgVal(dd, 'p1'));
        raw = c.raw;
        await STORE.lockOn(await LOCK.dataKey(raw), c.meta);
      }catch(err){ return '啟用失敗，資料維持原狀：' + err.message; }
      finally{ clearTimeout(t); w.textContent = ''; }
      lockActiveAt = Date.now();
      const keep = raw; raw = null; // 交給下一步，用完清掉
      setTimeout(()=>lockBio ? openBioSetup(keep) : (keep.fill(0), lockEnabledDone()), 0);
    }}]});
  bindPassHint(d);
}
function lockEnabledDone(msg = ''){
  renderLockPanel();
  pageDialog({title: '上鎖保護已啟用', cancel: '完成', body: `${msg ? `<p>${lockEsc(msg)}</p>` : ''}<p>按右上角「🔒 上鎖」可以馬上鎖住。建議現在匯出一份加密備份，存到別的地方。</p>`,
    actions: [{text: '匯出加密備份', run: ()=>{ setTimeout(openEncExport, 0); }}]});
}
async function registerBio(raw){
  lockGrace = Date.now() + LOCK_GRACE;
  try{
    const m = STORE.lockMeta(), bio = await LOCK.bioRegister(raw, m.bio && m.bio.user);
    await STORE.saveMeta({bio, noPrf: false});
    return '';
  }catch(e){
    if(e.noPrf) await STORE.saveMeta({noPrf: true});
    return e.noPrf ? `${e.message}，之後請用解鎖密碼解鎖。剛才系統建立的 Passkey 用不到，可以到系統的密碼設定刪除。` : `沒有設定成功：${LOCK.bioError(e)}。`;
  }finally{ lockGrace = 0; renderLockPanel(); }
}
function openBioSetup(raw){
  const name = LOCK.bioName();
  let next = '';
  pageDialog({title: `用 ${name} 快速解鎖`, cancel: '先不要，用密碼就好', onClose: ()=>{ raw.fill(0); lockEnabledDone(next); },
    body: `<p>系統會請你驗證兩次：第一次建立 Passkey，第二次確認拿得到金鑰。解鎖密碼仍然有效，換裝置或驗證失敗時使用。</p><p class="muted">${name} 失敗時，系統可能允許改用這台裝置的螢幕密碼，所以知道螢幕密碼的人也可能解鎖。</p>`,
    actions: [{text: `設定 ${name}`, run: async ()=>{ const e = await registerBio(raw); next = e ? e : `${name} 已設定完成。`; }}]});
}
function openBioManage(){
  const name = LOCK.bioName();
  pageDialog({title: `設定 ${name} 解鎖`, body: `${curPassHtml}<p class="muted">輸入後系統會請你驗證兩次。${name} 失敗時，系統可能允許改用這台裝置的螢幕密碼。</p>`,
    actions: [{text: '下一步', run: d => withPass(d, async raw => (await registerBio(raw)) || true)}]});
}
function openBioRemove(){
  pageDialog({title: '停用生物辨識解鎖', body: '<p>之後只能用解鎖密碼解鎖，請確定你還記得密碼。系統裡的 Passkey 要到系統的密碼設定自行刪除。</p>' + curPassHtml,
    actions: [{text: '停用生物辨識', run: d => withPass(d, async ()=>{ await STORE.saveMeta({bio: null}); renderLockPanel(); })}]});
}
function openPassChange(){
  const d = pageDialog({title: '變更解鎖密碼', body: curPassHtml + newPassHtml('新的解鎖密碼'),
    actions: [{text: '變更密碼', run: dd => newPassError(dd) || withPass(dd, async raw => { await STORE.saveMeta({pass: await LOCK.wrapPass(raw, dlgVal(dd, 'p1'))}); lockEl('lock-state').textContent = '解鎖密碼已變更。'; })}]});
  bindPassHint(d);
}
function openLockDisable(){
  pageDialog({title: '停用上鎖保護', danger: true, onClose: renderLockPanel,
    body: `<p>停用後，資料會改回<b>未加密</b>的方式存在這台裝置，打開網頁就看得到。持倉、交易和提醒都會保留。</p>${curPassHtml}`,
    actions: [{text: '停用上鎖', cls: 'danger', run: d => withPass(d, async ()=>{ await STORE.lockOff(); })}]});
}
async function saveLockOpts(patch){
  try{ await STORE.saveMeta(patch); }catch(e){ lockEl('lock-state').textContent = '⚠ 設定沒有存成功：' + e.message; return; }
  renderLockPanel();
}

/* ================= 加密備份 ================= */
// data 省略時匯出目前的全部資料；上鎖啟用時，匯出未加密的檔案要另外選
function openEncExport(data, filename){
  const day = localDateStr(), full = !data;
  const d = pageDialog({title: '匯出加密備份', body: `<p>備份檔會用下面的密碼加密，匯入時要輸入同一組。<b>請把備份密碼記在別的地方</b>：忘記備份密碼，這個備份檔也救不回來。可以和解鎖密碼相同，但忘記時兩個會一起失效。</p><p class="muted">不包含交易所 API 金鑰、推播、Worker 和雲端同步的設定，還原後要重新填。</p>${newPassHtml('備份密碼')}`,
    actions: [{text: '加密並下載', run: async dd => {
      const e = newPassError(dd);
      if(e) return e;
      downloadBlob(filename ? filename + '_encrypted.json' : `crypto-pie-backup-${day}.json`, new Blob([JSON.stringify(await LOCK.encryptBackup(data || buildFileBackup(true), dlgVal(dd, 'p1')))], {type: 'application/json'}));
      if(full) noteBackup('手動匯出（加密）', true);
    }}, {text: '改成下載未加密檔…', run: ()=>{ setTimeout(()=>openPlainExport(data, filename), 0); }}]});
  bindPassHint(d);
}
function openPlainExport(data, filename){
  pageDialog({title: '匯出未加密的備份？', danger: true, body: '<p>這個檔案<b>沒有加密</b>，任何拿到檔案的人都看得到你的持倉與交易，上鎖保護不到它。</p>',
    actions: [{text: '仍要下載未加密檔', cls: 'danger', run: ()=>{
      downloadBlob((filename || 'crypto_assets_backup_' + localDateStr()) + '.json', new Blob([JSON.stringify(data || buildFileBackup(), null, 2)], {type: 'application/json'}));
      if(!data) noteBackup('手動匯出');
    }}]});
}
// 備份內容的摘要；不是備份就回傳 null。日期：exported_at（2026-12 之後的備份才有）
function backupInfo(data){
  if(!data || typeof data !== 'object') return null;
  const n = x => Array.isArray(x) ? x.length : 0, old = !n(data.portfolios) && Array.isArray(data.cryptos) && !!data.holding;
  if(!old && !(n(data.portfolios) && data.portfolios.every(p=>p && typeof p === 'object'))) return null;
  const pfs = old ? [data] : data.portfolios, at = Number(data.exported_at), coins = new Set(pfs.flatMap(p=>Array.isArray(p.cryptos) ? p.cryptos : []));
  return {at: at > 0 ? at : 0, pfs: pfs.length, coins: coins.size, txs: pfs.reduce((t, p)=>t + n(p.txs), 0), alerts: n(data.price_alerts),
    floors: data.floors && typeof data.floors === 'object' ? Object.keys(data.floors).length : 0, execs: n(data.exec_log)};
}
const backupCounts = i => `${i.pfs} 個投資組合（${i.coins} 個幣種、${i.txs} 筆交易）、${i.alerts} 個提醒、${i.floors} 個底倉、${i.execs} 筆執行紀錄`;
// 匯入前先顯示摘要，確認後才取代。gate：在解鎖畫面匯入（主程式還沒載入），傳入 STORE 的 replace
function askImport(data, {gate = null} = {}){
  const i = backupInfo(data);
  if(!i){ pageDialog({title: '無法匯入', cancel: '關閉', onLock: !!gate, body: '<p>檔案裡沒有投資組合資料，目前的資料沒有改變。</p>'}); return; }
  const date = i.at ? new Date(i.at).toLocaleString('zh-TW', {hour12: false, dateStyle: 'medium', timeStyle: 'short'}) : '沒有記錄（較早的備份）';
  const d = pageDialog({title: gate ? '用備份取代這台裝置的資料？' : '匯入備份？', danger: true, onLock: !!gate,
    body: `<p>備份日期：<b>${lockEsc(date)}</b><br>內容：${backupCounts(i)}</p>${gate ?
      `<p class="warn"><b>這台裝置上目前加密的資料（包含還原點）會全部被取代，無法復原。</b>如果還記得解鎖密碼，請先解鎖，再到「設定／備份」匯入，會保留還原點和 API 設定。</p>
       <p>交易所 API、推播、Worker 和雲端同步的設定不在備份裡，要重新填；Worker 會繼續用它上次收到的提醒運作。匯入後照樣加密保存，請設定新的解鎖密碼：</p>${newPassHtml('新的解鎖密碼')}` :
      `<p>目前：${backupCounts(backupInfo(buildBackup()))}</p><p class="warn"><b>匯入會覆蓋目前所有的投資組合、交易與提醒。</b>匯入前會自動存一份本機還原點。</p>`}`,
    actions: [{text: '覆蓋並匯入', cls: 'danger', run: async dd => {
      if(!gate){
        if(!applyBackupData(data, {snapReason: '匯入備份前'})) return '匯入失敗：備份內容不正確。';
        markLocalChange();
        return;
      }
      const e = newPassError(dd);
      if(e) return e;
      const c = await LOCK.create(dlgVal(dd, 'p1'));
      try{ await gate(await LOCK.dataKey(c.raw), c.meta, JSON.stringify(data)); }
      catch(err){ return '匯入失敗，原本的資料沒有改變：' + err.message; }
      finally{ c.raw.fill(0); }
      location.reload(); // 用新密碼解鎖後，由 applyPendingImport 套用
    }}]});
  if(gate) bindPassHint(d);
}
// 在解鎖畫面匯入的備份（已用新的金鑰加密保存）：主程式載入後套用一次
function applyPendingImport(){
  const raw = loadJSON('pending_import', null);
  if(!raw) return;
  let ok = false;
  try{ ok = applyBackupData(raw, {snapReason: ''}); }catch(e){ console.error('套用備份失敗', e); }
  if(ok) markLocalChange();
  removeJSON('pending_import');
  pageDialog({title: ok ? '備份已還原' : '備份沒有套用成功', cancel: '知道了', body: ok ? `<p>已還原 ${backupCounts(backupInfo(raw))}。</p><p>生物辨識、交易所 API、推播、Worker 和雲端同步需要的話，請到「設定／備份」和各分頁重新設定。</p>` : '<p>請到「設定／備份」按「匯入」再試一次。</p>'});
}
function openEncImport(o, then, onLock = false){
  pageDialog({title: '匯入加密備份', onLock, body: '<label>備份密碼<input type="password" name="p" autocomplete="off" aria-label="備份密碼"></label>',
    actions: [{text: '解密', run: async d => { const data = await LOCK.decryptBackup(o, dlgVal(d, 'p')); setTimeout(()=>then(data), 0); }}]});
}

function initLock(){
  lockEl('lock-on').addEventListener('change', e=>{ if(e.target.checked) openLockEnable(); else openLockDisable(); });
  lockEl('lock-idle').addEventListener('change', e=>saveLockOpts({idle: Number(e.target.value)}));
  lockEl('lock-bg').addEventListener('change', e=>saveLockOpts({bg: e.target.value}));
  const seen = () => { lockActiveAt = Date.now(); };
  for(const t of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']) document.addEventListener(t, seen, {capture: true, passive: true});
  document.addEventListener('click', e=>{ if(e.target.matches && e.target.matches('input[type="file"]')) lockGrace = Date.now() + LOCK_GRACE; }, true);
  document.addEventListener('visibilitychange', onLockVisibility);
  window.addEventListener('pageshow', e=>{ if(e.persisted) onLockVisibility(); });
  setInterval(()=>{ if(STORE.locked() && !lockBusy && lockIdleOut()) lockNow(); }, 2000);
  seen();
  renderLockPanel();
  LOCK.bioAvailable().then(v=>{ lockBio = v; renderLockPanel(); });
}
