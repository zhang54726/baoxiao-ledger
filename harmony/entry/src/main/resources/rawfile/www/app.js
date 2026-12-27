"use strict";

/* ============================================================
   差旅报销台账 · 鸿蒙 HAP 版（原生 Core Vision 优先 / PP-OCRv5 兜底，鸿蒙版 v1.5.5）
   数据全部存在本机 IndexedDB：不上传、不联网。
   ============================================================ */

const DB_NAME = "baoxiao_v1";
const DB_VER = 3;
const APP_VERSION = "1.5.5";
const APP_BUILD = "2026-12-27-2";
const MAX_EDGE = 1800;
const JPEG_Q = 0.92;
const HOTEL_CAP = 200;
const CATS = [
  {k:"rail",n:"城际交通费"},{k:"hotel",n:"住宿费"},{k:"meal",n:"误餐费"},{k:"car",n:"汽车费用"},
  {k:"ent",n:"招待费"},{k:"mat",n:"项目材料"},{k:"exp",n:"快递费"},{k:"other",n:"其他费用"}
];
const CATNAME = Object.fromEntries(CATS.map(c=>[c.k,c.n]));
const DEP_TIERS = [[600,100],[840,80],[1440,40]];
const RET_TIERS = [[600,20],[840,60],[1440,100]];

const $ = s => document.querySelector(s);
const num = n => (Math.round((+n||0)*100)/100).toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
const money = n => "¥" + num(n);
const esc = s => String(s==null?"":s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2));
/* 金额输入允许千分位、全角/半角 ¥ 与空格 */
const numVal = v => {
  const s = String(v == null ? "" : v).replace(/[¥￥,\s]/g, "");
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
};
const safeNamePart = s => String(s == null ? "" : s).replace(/[\\/:*?"<>|]/g, "_").trim() || "项目";

/* ---------------------------------------------------------------- DB */
let db = null;
function openDB(){
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = e => {
      const d = e.target.result;
      const tx = e.target.transaction;
      if(!d.objectStoreNames.contains("projects")) d.createObjectStore("projects", {keyPath:"id"});
      if(!d.objectStoreNames.contains("items")){
        const s = d.createObjectStore("items", {keyPath:"id"});
        s.createIndex("pid", "pid");
      }
      if(!d.objectStoreNames.contains("files")) d.createObjectStore("files", {keyPath:"sha"});
      if(!d.objectStoreNames.contains("meta")) d.createObjectStore("meta", {keyPath:"key"});
      /* v1.2.0：每个项目一份文件记录，key = 项目ID|sha，项目之间彻底分开 */
      let pf;
      if(!d.objectStoreNames.contains("project_files")){
        pf = d.createObjectStore("project_files", {keyPath:"key"});
        pf.createIndex("pid", "pid");
      }else{
        pf = tx.objectStore("project_files");
      }
      if(d.objectStoreNames.contains("files")){
        const old = tx.objectStore("files");
        old.openCursor().onsuccess = ev => {
          const cur = ev.target.result;
          if(!cur) return;
          const f = cur.value || {};
          const pids = Array.isArray(f.pids) && f.pids.length ? f.pids : (f.pid ? [f.pid] : []);
          pids.forEach(pid => {
            try{ pf.put(Object.assign({}, f, {key: pid + "|" + f.sha, pid})); }catch(err){}
          });
          cur.continue();
        };
      }
    };
    r.onsuccess = e => { db = e.target.result; res(db); };
    r.onerror = e => rej(e.target.error);
  });
}
const store = (name, mode="readonly") => db.transaction(name, mode).objectStore(name);
const wrap = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbAll = name => wrap(store(name).getAll());
const dbGet = (name, key) => wrap(store(name).get(key));
const dbPut = (name, val) => wrap(store(name, "readwrite").put(val));
const dbDel = (name, key) => wrap(store(name, "readwrite").delete(key));

/* ------------------------------------------------------------- state */
const S = {
  pid: null, project: null, items: [], picked: new Set(),
  stats: { invoice: 0, shot: 0 },
  batch: { files: [], urls: [], drafts: [], invoices: [] }
};
let SUBS = {};                       // 大类 → 子类（从模板下拉列读）

/* 鸿蒙 HAP：导出统一走 ohosBaoxiao 原生桥 */
function hasHarmonyBridge(){
  return !!(window.ohosBaoxiao && typeof window.ohosBaoxiao.beginSave === "function");
}
const harmonySaveWaiters = {};
window.__ohosSaveDone = function(token, result){
  const done = harmonySaveWaiters[token];
  if(done){ delete harmonySaveWaiters[token]; done(result); }
};

/* 鸿蒙原生优先 OCR：Core Vision Kit；不可用时自动回退 PP-OCRv5 Web */
function hasHarmonyOcr(){
  const b = window.ohosBaoxiao;
  return !!(b && typeof b.beginOcr === "function" && typeof b.appendOcrChunk === "function"
    && typeof b.finishOcr === "function" && typeof b.cancelOcr === "function");
}
const harmonyOcrWaiters = {};
let nativeOcrDisabled = false, nativeOcrLastError = "";
window.__ohosOcrDone = function(token, result){
  const done = harmonyOcrWaiters[token];
  if(done){ delete harmonyOcrWaiters[token]; done(String(result == null ? "" : result)); }
};
async function recognizeNative(blob){
  if(nativeOcrDisabled || !hasHarmonyOcr()) return null;
  const bridge = window.ohosBaoxiao;
  let token = "";
  try{
    token = bridge.beginOcr("ocr.jpg");
    if(!token) throw new Error("无法创建原生 OCR 临时文件");
    const CHUNK = 256 * 1024;
    for(let off = 0; off < blob.size; off += CHUNK){
      const part = blob.slice(off, Math.min(blob.size, off + CHUNK));
      const b64 = await blobToB64(part);
      if(!bridge.appendOcrChunk(token, b64)) throw new Error("原生 OCR 分块发送失败");
    }
    const raw = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if(harmonyOcrWaiters[token]){
          delete harmonyOcrWaiters[token];
          try{ bridge.cancelOcr(token); }catch(e){}
        }
        reject(new Error("原生 OCR 超时"));
      }, 30000);
      harmonyOcrWaiters[token] = (value) => { clearTimeout(timer); resolve(value); };
      try{ bridge.finishOcr(token); }catch(err){
        delete harmonyOcrWaiters[token]; clearTimeout(timer); reject(err);
      }
    });
    token = "";
    if(raw.indexOf("__ERROR__:") === 0) throw new Error(raw.slice(10));
    const obj = JSON.parse(raw);
    const lines = [], items = [];
    for(const block of (Array.isArray(obj.blocks) ? obj.blocks : [])){
      for(const ln of (Array.isArray(block.lines) ? block.lines : [])){
        const s = String(ln && ln.value != null ? ln.value : "").trim();
        if(!s) continue;
        const pts = Array.isArray(ln.cornerPoints) ? ln.cornerPoints : [];
        const xs = pts.map(p => +p.x || 0), ys = pts.map(p => +p.y || 0);
        const x = xs.length ? Math.min(...xs) : 0, y = ys.length ? Math.min(...ys) : 0;
        const x2 = xs.length ? Math.max(...xs) : 0, y2 = ys.length ? Math.max(...ys) : 0;
        lines.push(s);
        items.push({text:s, score:1, poly: pts.map(p => [+p.x || 0, +p.y || 0]),
          x, y, x2, y2, y1:y, w:x2-x, h:y2-y, cy:(y+y2)/2});
      }
    }
    if(!lines.length && obj.value) obj.value.split(/\r?\n/).map(s => String(s).trim()).filter(Boolean).forEach(s => lines.push(s));
    if(!lines.length) throw new Error("原生 OCR 未识别到文字");
    return {lines, text: lines.join("\n"), items, rows: lines, engine: "harmony-corevision"};
  }catch(err){
    nativeOcrDisabled = true;
    nativeOcrLastError = err && err.message ? err.message : String(err);
    console.warn("原生 OCR 不可用，回退 PP-OCRv5 Web：", nativeOcrLastError);
    try{ if(token) bridge.cancelOcr(token); }catch(e){}
    return null;
  }
}
window.__ocrNativeState = function(){ return {available:hasHarmonyOcr(), disabled:nativeOcrDisabled, lastError:nativeOcrLastError}; };

async function recognizeBest(blob, maxWidth){
  const native = await recognizeNative(blob);
  if(native) return native;
  return await OCR.recognize(blob, maxWidth);
}

/* ------------------------------------------------------------- utils */
async function sha256(blob){
  const buf = await blob.arrayBuffer();
  // http:// 局域网访问时不是安全上下文，crypto.subtle 不可用，退回普通哈希（只用来去重）
  if(crypto.subtle && crypto.subtle.digest){
    try{
      const dig = await crypto.subtle.digest("SHA-256", buf);
      return [...new Uint8Array(dig)].map(b=>b.toString(16).padStart(2,"0")).join("");
    }catch(e){ /* 落到下面 */ }
  }
  const bytes = new Uint8Array(buf);
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for(let i=0;i<bytes.length;i++){
    h1 ^= bytes[i]; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + bytes[i] * (i % 251 + 1)) >>> 0;
    h2 = Math.imul(h2 ^ (h2 >>> 13), 0x5bd1e995) >>> 0;
  }
  return (h1.toString(16).padStart(8,"0") + h2.toString(16).padStart(8,"0") +
          bytes.length.toString(16).padStart(8,"0"));
}

/* 图片预览统一走 data URL：
   鸿蒙 ArkWeb 对截获虚拟 HTTPS 页面里的 blob: 预览图兼容性不稳定，
   而图片原始 Blob 的 arrayBuffer 可正常读取（OCR/导出同样依赖它）。 */
const previewCache = new Map();
const previewTokens = new Map();
function mimeFromName(name){
  const s = String(name || "").toLowerCase();
  if(/\.pdf$/.test(s)) return "application/pdf";
  if(/\.png$/.test(s)) return "image/png";
  if(/\.webp$/.test(s)) return "image/webp";
  if(/\.gif$/.test(s)) return "image/gif";
  if(/\.bmp$/.test(s)) return "image/bmp";
  if(/\.jpe?g$/.test(s)) return "image/jpeg";
  if(/\.zip$/.test(s)) return "application/zip";
  if(/\.json$/.test(s)) return "application/json";
  return "";
}
function mimeOfBlob(blob, nameOrType){
  const bt = (blob && blob.type) || "";
  if(bt && bt !== "application/octet-stream") return bt;
  const named = mimeFromName(nameOrType || "") || ((blob && blob.name) ? mimeFromName(blob.name) : "");
  return named || bt || "application/octet-stream";
}
function imageMimeOf(blob, nameOrType){
  const m = mimeOfBlob(blob, nameOrType);
  return /^image\//i.test(m) ? m : "image/jpeg";
}
async function dataUrlOfBlob(blob, nameOrType){
  const type = imageMimeOf(blob, nameOrType);
  const b64 = await blobToB64(blob);
  return `data:${type};base64,${b64}`;
}
/* 鸿蒙 ArkWeb 单独走原生托管预览：字节写入应用缓存，由原生 onInterceptRequest 以同源 https 返回，
   绕开虚拟 HTTPS 页面里 blob:/data: 图片加载不稳定的问题。其它平台/普通浏览器仍走 data URL。 */
function hasNativePreview(){
  const b = window.ohosBaoxiao;
  return !!(b && typeof b.beginPreview === "function" && typeof b.appendPreviewChunk === "function"
    && typeof b.cancelPreview === "function");
}
async function nativePreviewUrl(blob, key, nameOrType){
  const b = window.ohosBaoxiao;
  let token = "";
  try{
    token = b.beginPreview(imageMimeOf(blob, nameOrType));
    if(!token) return "";
    const CH = 192 * 1024;                    // 3 的整数倍，分块 base64 独立可解
    for(let off = 0; off < blob.size; off += CH){
      const b64 = await blobToB64(blob.slice(off, Math.min(blob.size, off + CH)));
      if(!b.appendPreviewChunk(token, b64)){
        try{ b.cancelPreview(token); }catch(e){}
        return "";
      }
    }
    if(key) previewTokens.set(String(key), token);
    return "https://baoxiao.local/__preview/" + token;
  }catch(err){
    console.warn("原生预览托管失败，回退 data URL", err);
    try{ if(token) b.cancelPreview(token); }catch(e){}
    return "";
  }
}
function previewUrlFor(blob, key, nameOrType){
  if(!blob) return Promise.resolve("");
  const ck = String(key || "");
  if(ck && previewCache.has(ck)) return previewCache.get(ck);
  const job = (async () => {
    if(hasNativePreview()){
      const nativeUrl = await nativePreviewUrl(blob, ck, nameOrType);
      if(nativeUrl) return nativeUrl;
    }
    return await dataUrlOfBlob(blob, nameOrType).catch(err => {
      console.warn("预览图转换失败，回退本地 URL", err);
      try{ return URL.createObjectURL(blob); }catch(e){ return ""; }
    });
  })();
  if(ck){
    previewCache.set(ck, job);
    job.then(u => { if(!u) previewCache.delete(ck); });
  }
  return job;
}
function dropPreview(key){
  if(!key) return;
  const k = String(key);
  const token = previewTokens.get(k);
  if(token){
    previewTokens.delete(k);
    try{ window.ohosBaoxiao.cancelPreview(token); }catch(e){}
  }
  previewCache.delete(k);
}
function releaseLocalUrl(url){
  if(url && /^blob:/i.test(String(url))){ try{ URL.revokeObjectURL(url); }catch(e){} }
}
function itemUsesSha(sha){
  if(!sha) return false;
  return (S.items || []).some(i => i.sha === sha || (i.shas || []).includes(sha));
}

async function decodeImage(file){
  if(window.createImageBitmap){
    try{ return await createImageBitmap(file); }catch(e){ /* 老浏览器走下面 */ }
  }
  const url = await dataUrlOfBlob(file, file.type || file.name || "image/jpeg");
  return await new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error("图片读不出来"));
    img.src = url;
  });
}

async function compress(file){
  const tryOnce = async (edge) => {
    let bmp = null;
    try{
      if(window.createImageBitmap){
        try{ bmp = await createImageBitmap(file, {resizeWidth: edge, resizeQuality: "high"}); }
        catch(e){ bmp = await createImageBitmap(file); }
      }else{
        bmp = await decodeImage(file);
      }
      const sw = bmp.width || bmp.naturalWidth, sh = bmp.height || bmp.naturalHeight;
      const scale = Math.min(1, edge / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * scale));
      const h = Math.max(1, Math.round(sh * scale));
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      cv.getContext("2d").drawImage(bmp, 0, 0, w, h);
      const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", JPEG_Q));
      if(bmp.close) bmp.close();
      return blob ? {blob, w, h} : null;
    }catch(e){
      if(bmp && bmp.close) bmp.close();
      return null;
    }
  };
  /* 先按 1800 压；失败再降 1200、900；最后用 <img> 解码兜底 */
  const tryImg = async () => {
    try{
      const img = await decodeImage(file);
      const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
      const scale = Math.min(1, 1200 / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * scale));
      const h = Math.max(1, Math.round(sh * scale));
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      cv.getContext("2d").drawImage(img, 0, 0, w, h);
      const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", JPEG_Q));
      return blob ? {blob, w, h} : null;
    }catch(e){ return null; }
  };
  return (await tryOnce(MAX_EDGE)) || (await tryOnce(1200)) || (await tryOnce(900)) || (await tryImg());
}

function toMinutes(t){ const [h,m] = (t||"09:00").split(":").map(Number); return (h||0)*60+(m||0); }
function tier(table, min){ for(const [lim,v] of table) if(min < lim) return v; return table[table.length-1][1]; }
function daysBetween(a,b){
  if(!a || !b) return 1;
  const d1 = new Date(a+"T00:00:00"), d2 = new Date(b+"T00:00:00");
  const n = Math.round((d2-d1)/86400000) + 1;
  return Number.isFinite(n) && n > 0 ? n : 1;
}

let toastTimer;
function toast(msg){
  const el = $("#toast"); el.textContent = msg; el.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(()=>el.classList.remove("on"), 2400);
}

/* ArkWeb 的自定义 Web 容器不保证 window.confirm 可用；统一用页面内确认框 */
let confirmResolver = null;
function closeUiConfirm(value){
  const dlg = $("#dlgConfirm");
  if(dlg) dlg.classList.remove("on");
  const done = confirmResolver;
  confirmResolver = null;
  if(done) done(!!value);
}
function uiConfirm(message, opts){
  return new Promise(resolve => {
    if(confirmResolver) closeUiConfirm(false);
    confirmResolver = resolve;
    const o = opts || {};
    $("#cfTitle").textContent = o.title || "确认";
    $("#cfMsg").textContent = String(message || "");
    const ok = $("#cfOk");
    ok.textContent = o.okText || "确定";
    ok.className = "btn " + (o.danger === false ? "primary" : "danger");
    $("#dlgConfirm").classList.add("on");
  });
}

/* ------------------------------------------------------------- rules */
function tripInfo(p){
  const t = (p && p.trip) || {};
  const days = daysBetween(t.dep_date, t.arr_date);
  const dep = tier(DEP_TIERS, toMinutes(t.dep_time));
  const ret = tier(RET_TIERS, toMinutes(t.arr_time || "18:00"));
  let auto = days <= 1 ? Math.max(dep, ret) : dep + (days-2)*100 + ret;
  const manual = t.meal_override;
  const amount = (manual === null || manual === undefined || manual === "") ? auto : (+manual || 0);
  return {days, dep, ret, auto, amount, isManual: !(manual === null || manual === undefined || manual === "")};
}

function hotelDays(items){
  const map = new Map();
  items.filter(i => i.cat === "hotel").forEach(i => {
    const d = i.date || "";
    const cur = map.get(d) || {date:d, raw:0, count:0, ids:[], shas:new Set()};
    cur.raw += +i.amount || 0;
    cur.count += +i.count || 0;
    cur.ids.push(i.id);
    if(i.sha) cur.shas.add(i.sha);
    map.set(d, cur);
  });
  return [...map.values()]
    .sort((a,b)=>a.date.localeCompare(b.date))
    .map(d => ({...d, raw: Math.round(d.raw*100)/100, capped: Math.round(Math.min(d.raw, HOTEL_CAP)*100)/100}));
}

function summary(p, items){
  const t = tripInfo(p);
  const cats = Object.fromEntries(CATS.map(c => [c.k, {amount:0, count:0, n:0, shots:0}]));
  const shotSets = Object.fromEntries(CATS.map(c => [c.k, new Set()]));
  items.forEach(i => {
    if(i.cat === "hotel") return;
    const key = cats[i.cat] ? i.cat : "other";
    const c = cats[key];
    c.amount += +i.amount || 0;
    c.count += +i.count || 0;
    c.n += 1;
    if(i.sha) shotSets[key].add(i.sha);
  });
  const hd = hotelDays(items);
  cats.hotel.amount = hd.reduce((s,d)=>s+d.capped,0);
  cats.hotel.count = hd.reduce((s,d)=>s+d.count,0);
  cats.hotel.n = hd.length;
  cats.hotel.shots = hd.reduce((s,d)=>s+(d.shas ? d.shas.size : 0),0);
  cats.meal.amount = t.amount;
  cats.meal.count = 0;
  cats.meal.n = t.amount ? 1 : 0;
  cats.meal.shots = 0;
  CATS.forEach(c => {
    if(c.k !== "hotel") cats[c.k].shots = shotSets[c.k].size;
    cats[c.k].amount = Math.round(cats[c.k].amount*100)/100;
  });
  const total = Math.round(CATS.reduce((s,c)=>s+cats[c.k].amount,0)*100)/100;
  const count = CATS.reduce((s,c)=>s+cats[c.k].count,0);
  /* 报销笔数 = 导出的样表里实际占用的行数：非住宿一笔一行 + 住宿按天合并 + 餐补一行 */
  const rows = items.filter(i => i.cat !== "hotel").length + hd.length + (t.amount ? 1 : 0);
  return {cats, total, count, rows, trip:t, hotelDays:hd};
}

function capitalize(v){
  const d=["零","壹","贰","叁","肆","伍","陆","柒","捌","玖"], u=["","拾","佰","仟"];
  const n = Math.round((+v||0)*100);
  const yi=Math.floor(n/1e10), wan=Math.floor(n/1e6)%10000, yuan=Math.floor(n/100)%10000;
  const jiao=Math.floor(n/10)%10, fen=n%10;
  const seg=x=>{let r="",z=false;for(let i=3;i>=0;i--){const dd=Math.floor(x/Math.pow(10,i))%10;
    if(dd===0){z=true;}else{if(z&&r)r+="零";r+=d[dd]+u[i];z=false;}}return r;};
  let s="";
  if(yi) s+=seg(yi)+"亿";
  if(wan) s+=(s&&wan<1000?"零":"")+seg(wan)+"万";
  if(yuan) s+=(s&&yuan<1000?"零":"")+seg(yuan);
  s=(s||"零")+"圆";
  if(jiao) s+=d[jiao]+"角"; else if(fen) s+="零";
  if(fen) s+=d[fen]+"分"; else if(!jiao) s+="整";
  return s;
}

/* ---------------------------------------------------------- projects */
async function loadProjects(selectId){
  const list = (await dbAll("projects")).sort((a,b)=>(a.created||0)-(b.created||0));
  const sel = $("#projSel");
  if(!list.length){
    sel.innerHTML = '<option value="">（还没有项目）</option>';
    $("#wrap").style.display = "none";
    S.pid = null; S.project = null; S.items = []; S.stats = {invoice:0, shot:0};
    return;
  }
  sel.innerHTML = list.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  const target = (selectId && list.some(p=>p.id===selectId)) ? selectId : list[0].id;
  sel.value = target;
  await openProject(target);
}

async function openProject(id){
  S.picked.clear();
  await clearBatch();
  S.pid = id;
  S.project = await dbGet("projects", id);
  const all = await wrap(store("items").index("pid").getAll(id));
  S.items = all.sort((a,b)=> (a.date||"").localeCompare(b.date||"") || (a.created||0)-(b.created||0));
  S.stats = await computeStats(id);
  $("#wrap").style.display = "";
  renderAll();
  await renderInvoices();
  await renderProjectInvoices();
  updateBarTip();
}

/* 文件归属键：每个项目一份，项目之间互不可见 */
function fileKey(pid, sha){ return (pid || "") + "|" + (sha || ""); }

/* 只统计当前项目自己的截图/发票
   截图 = 已入账记录引用的 + 本批刚上传还没入账的；删记录后不再计数 */
async function computeStats(pid){
  const all = (await dbAll("project_files")).filter(f => f.pid === pid);
  const used = new Set();
  (S.items || []).forEach(i => {
    if(i.sha) used.add(i.sha);
    (i.shas || []).forEach(s => used.add(s));
  });
  /* 未点入账的批次发票 pending=true，不计入项目已存发票统计 */
  const invoice = all.filter(f => f.kind === "invoice" && !f.pending).length;
  const shotSet = new Set(all.filter(f => f.kind !== "invoice" && used.has(f.sha)).map(f => f.sha));
  (S.batch.files || []).forEach(f => {
    if(f.kind !== "invoice" && f.sha && !used.has(f.sha)) shotSet.add(f.sha);
  });
  let shot = shotSet.size;
  /* 极老的 v1.0 文件没有归属：只按记录引用兜底 */
  if(!all.length && !shot){
    for(const f of await dbAll("files")){
      if(f.kind !== "invoice" && used.has(f.sha)) shot++;
    }
  }
  return { invoice, shot };
}

/* 升级后：把旧 files 里没有归属的文件补到当前唯一项目 */
async function migrateLegacyFiles(){
  try{
    const projects = await dbAll("projects");
    if(projects.length !== 1) return;
    const pid = projects[0].id;
    const legacy = await dbAll("files");
    let n = 0;
    for(const f of legacy){
      const pids = Array.isArray(f.pids) && f.pids.length ? f.pids : (f.pid ? [f.pid] : []);
      if(pids.length && !pids.includes(pid)) continue;
      const key = fileKey(pid, f.sha);
      if(!(await dbGet("project_files", key))){
        await dbPut("project_files", Object.assign({}, f, {key, pid}));
        n++;
      }
    }
    if(n) console.log("已迁移旧文件：" + n + " 个");
  }catch(e){ console.warn("旧文件迁移失败", e); }
}

/* 本项目全部发票：可预览、可单独删除 */
async function renderProjectInvoices(){
  const box = $("#projInvList"), cnt = $("#projInvCount");
  if(!box) return;
  const all = (await dbAll("project_files"))
    .filter(f => f.pid === S.pid && f.kind === "invoice" && !f.pending)
    .sort((a,b) => (a.created||0) - (b.created||0));
  if(cnt) cnt.textContent = all.length;
  /* 图片发票不做历史补识别：OCR 对旧图容易误标；先把之前误标成「通用 ¥xxx」的清掉 */
  for(const f of all){
    if(f.label && !/\.pdf$/i.test(f.name || "") && /^通用 ¥/.test(f.label)){
      f.label = "";
      try{ await dbPut("project_files", f); }catch(e){}
    }
  }
  if(!all.length){
    box.innerHTML = '<div class="note" style="padding:4px 2px">本项目还没有发票</div>';
    return;
  }
  /* 先立即渲染卡片（缩略图位置留空），再异步填入图片，避免预览转换期间列表空白/延迟 */
  const cards = [];
  for(const f of all){
    const isImg = f.w > 0 || /^image\//i.test((f.blob && f.blob.type) || "") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || "");
    let media = `<div class="pdf">PDF</div>`;
    if(isImg && f.blob) media = `<img data-key="${esc(f.key)}" alt="">`;
    const name = esc(f.label || f.name || "发票");
    cards.push(`<div class="inv">
      ${media}
      <div class="nm" title="${esc(f.name || "")}">${name}</div>
      <button class="del" data-delkey="${esc(f.key)}" data-delsha="${esc(f.sha || "")}" title="删除这张发票">×</button>
    </div>`);
  }
  box.innerHTML = cards.join("");
  box.querySelectorAll("img[data-key]").forEach(img => {
    const rec = all.find(x => x.key === img.dataset.key);
    if(!rec || !rec.blob) return;
    const key = img.dataset.key;
    previewUrlFor(rec.blob, rec.key, rec.name).then(u => {
      if(!u || !img.isConnected) return;
      img.src = u;
      img.dataset.u = u;
      img.onclick = () => openMask([img.src], 0, []);
    }).catch(err => console.warn("项目发票预览失败", err));
  });
  /* 只有 PDF 有可靠文本层，才做补识别；每个 key 只试一次 */
  all.filter(f => !f.label && f.blob && /\.pdf$/i.test(f.name || "") && !ocrTried.has(f.key)).forEach(f => {
    ocrTried.add(f.key);
    ocrInvoice({key: f.key, sha: f.sha, name: f.name, isPdf: true}, f.blob);
  });
  box.querySelectorAll("[data-delkey]").forEach(btn => {
    btn.onclick = async () => {
      if(!(await uiConfirm("删除这张发票？删除后导出不会再包含它。", {title:"删除发票", okText:"删除"}))) return;
      const key = btn.dataset.delkey, sha = btn.dataset.delsha;
      await dbDel("project_files", key);
      dropPreview(key);
      if(sha){ try{ await dbDel("files", sha); }catch(e){} }
      if(S.batch.invoices && S.batch.invoices.length){
        const before = S.batch.invoices.length;
        S.batch.invoices = S.batch.invoices.filter(i => i.key !== key && i.sha !== sha);
        if(S.batch.invoices.length !== before){
          renderInvoices();
          updateAddBtn();
        }
      }
      ocrTried.delete(key);
      S.stats = await computeStats(S.pid);
      await renderProjectInvoices();
      renderSum(); renderParams();
      toast("已删除发票");
    };
  });
}
function renderInvoices(){
  const box = $("#invBox"), strip = $("#invStrip"), nEl = $("#invCount");
  if(!box) return;
  const list = S.batch.invoices || [];
  if(!list.length){
    box.hidden = true;
    strip.innerHTML = "";
    if(nEl) nEl.textContent = "0";
    return;
  }
  box.hidden = false;
  if(nEl) nEl.textContent = list.length;
  strip.innerHTML = list.map((inv, i) => {
    const media = inv.url ? `<img src="${inv.url}" alt="" onerror="this.classList.add('broken')">` : `<div class="pdf">PDF</div>`;
    const label = esc(inv.label || inv.name || "发票");
    return `<div class="inv" data-i="${i}">
      ${media}
      <div class="nm" title="${esc(inv.name || "")}">${label}</div>
      <button class="del" data-inv="${i}" title="删除这张发票">×</button>
    </div>`;
  }).join("");
  strip.querySelectorAll("img").forEach(img => {
    img.onclick = () => openMask([img.src], 0, []);
  });
  strip.querySelectorAll("[data-inv]").forEach(btn => {
    btn.onclick = async () => {
      const i = +btn.dataset.inv;
      const inv = S.batch.invoices[i];
      if(!inv) return;
      if(inv.key){
        await dbDel("project_files", inv.key);
        dropPreview(inv.key);
        if(inv.sha){ try{ await dbDel("files", inv.sha); }catch(e){} }
        ocrTried.delete(inv.key);
      }
      releaseLocalUrl(inv.url);
      S.batch.invoices.splice(i, 1);
      S.stats = await computeStats(S.pid);
      renderInvoices();
      updateAddBtn();
      await renderProjectInvoices();
      renderSum(); renderParams();
      toast("已删除发票");
    };
  });
}

async function saveProject(patch){
  Object.assign(S.project, patch);
  await dbPut("projects", S.project);
  renderAll();
}

/* ------------------------------------------------------------ render */
function renderAll(){ renderParams(); renderTrip(); renderRows(); renderSum(); }

function renderParams(){
  const p = S.project || {};
  $("#pName").value = p.name || "";
  $("#pCostDept").value = p.cost_dept || "";
  $("#pDept").value = p.dept || "";
  $("#pPerson").value = p.person || "";
  $("#pStage").value = p.stage || "售前";
  $("#pTask").value = p.task || p.name || "";
  $("#pTask").classList.toggle("auto", !p.task);
  const ps = $("#pStore");
  if(ps){
    const st = S.stats || {invoice:0, shot:0};
    ps.textContent = `本项目 ${S.items.length} 条记录 · 发票 ${st.invoice} 张 · 截图 ${st.shot} 张 · 数据独立存在本机`;
  }
  $("#vProject").textContent = p.name || "—";
  $("#vCostDept").textContent = p.cost_dept || "—";
  $("#vPerson").textContent = (p.person || "—") + " / " + (p.dept || "—");
  $("#vStage").textContent = p.stage || "—";
}

function renderTrip(){
  const t = (S.project && S.project.trip) || {};
  $("#depDate").value = t.dep_date || "";
  $("#depTime").value = t.dep_time || "09:00";
  $("#arrDate").value = t.arr_date || "";
  $("#arrTime").value = t.arr_time || "18:00";
  $("#fromWhere").value = t.from_where || "";
  $("#toWhere").value = t.to_where || "";
  $("#mealOverride").value = (t.meal_override === null || t.meal_override === undefined) ? "" : t.meal_override;
  const info = tripInfo(S.project);
  $("#kDays").textContent = info.days + " 天";
  $("#kDep").textContent = "¥" + info.dep;
  $("#kMeal").textContent = money(info.amount);
  $("#mealHint").textContent = info.isManual
    ? "已手动覆盖，清空即回到自动"
    : `自动：出发 ¥${info.dep} + 中间 ${Math.max(0, info.days-2)} 天 × 100 + 回程 ¥${info.ret}`;
}

async function renderRows(){
  const tb = $("#rows");
  const sum = summary(S.project, S.items);
  const out = [];
  out.push(`<tr class="locked">
    <td></td><td class="seq">—</td>
    <td>${esc((S.project.trip||{}).dep_date || "-")}</td>
    <td><span class="cat meal">误餐费</span></td>
    <td class="num">${num(sum.trip.amount)}</td>
    <td>0</td><td class="thumb"><div class="no">无</div></td>
    <td class="memo">餐补（${sum.trip.isManual ? "手动覆盖" : "自动计算"}）</td><td></td></tr>`);

  if(!S.items.length){
    out.push('<tr><td colspan="9" class="empty">还没有记录。上面选一张截图或直接填金额。</td></tr>');
  }
  for(let i=0;i<S.items.length;i++){
    const it = S.items[i];
    let thumb = '<div class="no">无</div>';
    const sha = it.sha || (it.shas && it.shas[0]) || "";
    if(sha){
      const f = await dbGet("project_files", fileKey(S.pid, sha));
      if(f && f.blob){
        const url = await previewUrlFor(f.blob, f.key, f.name);
        if(url) thumb = `<img src="${url}" data-full="${url}" alt="">`;
      } else if(f){
        thumb = '<div class="no">PDF</div>';
      }
    }
    const checked = S.picked.has(it.id) ? "checked" : "";
    out.push(`<tr data-id="${it.id}">
      <td><input type="checkbox" data-pick="${it.id}" ${checked}></td>
      <td class="seq">${i+1}</td>
      <td><input class="small" style="width:112px" type="date" value="${esc(it.date||"")}" data-f="date"></td>
      <td><div class="catwrap">
        <select data-f="cat">${CATS.map(c=>`<option value="${c.k}" ${c.k===it.cat?"selected":""}>${c.n}</option>`).join("")}</select>
        <select data-f="name" class="sub">${subOptionsHTML(it.cat, it.name || "")}</select>
      </div></td>
      <td><input class="amt" value="${(+(+it.amount||0)).toFixed(2)}" data-f="amount"></td>
      <td><input class="small" value="${it.count||0}" data-f="count"></td>
      <td class="thumb">${thumb}</td>
      <td class="memo"><input value="${esc(it.memo||"")}" data-f="memo" style="height:26px;width:100%;font-size:12px"></td>
      <td><button class="x" data-del="${it.id}">×</button></td>
    </tr>`);
  }
  tb.innerHTML = out.join("");

  tb.querySelectorAll("[data-pick]").forEach(cb=>{
    cb.onchange = () => {
      const id = cb.dataset.pick;
      cb.checked ? S.picked.add(id) : S.picked.delete(id);
      const n = S.picked.size;
      $("#btnMerge").textContent = n >= 2 ? `合并所选 (${n})` : "合并所选";
    };
  });
  tb.querySelectorAll("tr[data-id]").forEach(tr=>{
    const id = tr.dataset.id;
    tr.querySelectorAll("[data-f]").forEach(el=>{
      const save = async () => {
        const f = el.dataset.f;
        const it = S.items.find(x=>x.id === id);
        if(!it) return;
        it[f] = (f === "amount" || f === "count") ? numVal(el.value) : el.value;
        if(f === "cat"){
          it.name = "";
          const subEl = tr.querySelector('select[data-f="name"]');
          if(subEl) subEl.innerHTML = subOptionsHTML(it.cat, "");
        }
        await dbPut("items", it);
        renderSum(); renderParams();
      };
      el.addEventListener("change", save);
      if(el.type === "text") el.addEventListener("blur", save);
    });
    const del = tr.querySelector("[data-del]");
    if(del) del.onclick = async () => {
      const it = S.items.find(x => x.id === id);
      await dbDel("items", id);
      S.items = S.items.filter(x=>x.id !== id);
      S.picked.delete(id);
      /* 这张截图没有别的记录在用，就一起删掉，避免项目里留下没主的图 */
      const shas = it ? [...new Set([it.sha, ...(it.shas || [])].filter(Boolean))] : [];
      for(const sha of shas){
        if(!S.items.some(x => x.sha === sha || (x.shas || []).includes(sha))){
          const key = fileKey(S.pid, sha);
          try{ await dbDel("project_files", key); }catch(e){}
          dropPreview(key);
        }
      }
      S.stats = await computeStats(S.pid);
      renderAll();
      toast("已删除");
    };
  });
  tb.querySelectorAll("tr[data-id]").forEach(tr=>{
    const id = tr.dataset.id;
    const it = S.items.find(x => x.id === id);
    const thumbImg = tr.querySelector("td.thumb img");
    if(thumbImg && it) thumbImg.onclick = () => openItemShots(it);
  });
  const n = S.picked.size;
  $("#btnMerge").textContent = n >= 2 ? `合并所选 (${n})` : "合并所选";
}

function renderSum(){
  const s = summary(S.project, S.items);
  const st = S.stats || {invoice:0, shot:0};
  $("#sum").innerHTML = CATS.map(c=>{
    const v = s.cats[c.k];
    const sub = c.k === "meal" ? "餐补 · 0 张截图"
              : c.k === "hotel" ? `${v.n} 天 · ${v.shots} 张截图`
              : `${v.n} 笔 · ${v.shots} 张截图`;
    return `<div class="sumbox ${v.amount?"":"zero"}"><span>${c.n}</span><b>${num(v.amount)}</b><em>${sub}</em></div>`;
  }).join("");
  $("#total").textContent = money(s.total);
  $("#totalCount").textContent = st.shot;
  $("#totalInv").textContent = st.invoice;
  $("#totalRows").textContent = s.rows;
  $("#sumRight").textContent = `共 ${CATS.filter(c=>s.cats[c.k].amount).length} 类 · ${s.trip.days} 天`;
  $("#vTotal").textContent = money(s.total);
  $("#vRows").textContent = s.rows + " 笔";
  $("#vUpper").textContent = capitalize(s.total);
  if($("#vInvoice")) $("#vInvoice").textContent = st.invoice + " 张";
  if($("#vShot")) $("#vShot").textContent = st.shot + " 张";
}

/* ------------------------------------------------------------- batch */
/* 未点入账前，发票只属于当前批次：数据库记录带 pending 标记，不出现在项目已存发票/统计/导出 */
async function commitBatchInvoices(){
  for(const inv of (S.batch.invoices || [])){
    if(!inv.key) continue;
    try{
      const rec = await dbGet("project_files", inv.key);
      if(rec && rec.pending){
        delete rec.pending;
        rec.posted = Date.now();
        await dbPut("project_files", rec);
      }
      inv.pending = false;
    }catch(e){ console.warn("发票入账提交失败", e); }
  }
}
/* 启动/切换项目时清理上次未点入账的待提交发票，避免隐藏记录占用或挡住重新上传 */
async function cleanupPendingInvoices(){
  try{
    const all = await dbAll("project_files");
    for(const f of all){
      if(f.kind === "invoice" && f.pending){
        try{ await dbDel("project_files", f.key); }catch(e){}
        dropPreview(f.key);
        if(f.sha){ try{ await dbDel("files", f.sha); }catch(e){} }
      }
    }
  }catch(e){ console.warn("清理待入账发票失败", e); }
}

async function clearBatch(purgeInvoices){
  const pid = S.pid;
  (S.batch.urls || []).forEach(u => releaseLocalUrl(u));
  for(const f of (S.batch.files || [])) releaseLocalUrl(f.url);
  /* 未入账的草稿截图：没有流水引用就清掉记录，避免遗留孤儿文件占空间/挡住重新上传 */
  const shotShas = [...new Set((S.batch.files || [])
    .filter(f => f.kind !== "invoice" && f.sha).map(f => f.sha))];
  for(const sha of shotShas){
    if(itemUsesSha(sha)) continue;
    const key = fileKey(pid, sha);
    try{
      const rec = await dbGet("project_files", key);
      if(rec && rec.kind !== "invoice"){
        await dbDel("project_files", key);
        dropPreview(key);
      }
    }catch(e){}
  }
  for(const inv of (S.batch.invoices || [])){
    releaseLocalUrl(inv.url);
    if(inv.key){
      try{
        const rec = await dbGet("project_files", inv.key);
        /* 未提交的 pending 发票在清空/切项目/退出时丢弃；已入账的不动 */
        if(purgeInvoices || (rec && rec.pending)){
          if(rec) await dbDel("project_files", inv.key);
          dropPreview(inv.key);
        }
      }catch(e){}
    }
  }
  S.batch = {files:[], urls:[], drafts:[], invoices:[]};
  const d = $("#drafts"); if(d) d.innerHTML = "";
  if(typeof updateAddBtn === "function") updateAddBtn();
  $("#queueTip") && ($("#queueTip").textContent = "");
  $("#capWarn") && $("#capWarn").classList.remove("on");
  const box = $("#invBox");
  if(box){
    box.hidden = true;
    const strip = $("#invStrip"); if(strip) strip.innerHTML = "";
    const n = $("#invCount"); if(n) n.textContent = "0";
  }
}

function subOptions(cat){ return SUBS[cat] || []; }

/* 流水里的子类下拉：当前值不在模板列表里（自定义）也保留 */
function subOptionsHTML(cat, val){
  const list = subOptions(cat);
  const opts = ['<option value="">—</option>']
    .concat(list.map(o=>`<option value="${esc(o)}" ${o===val?"selected":""}>${esc(o)}</option>`));
  if(val && list.indexOf(val) < 0){
    opts.push(`<option value="${esc(val)}" selected>${esc(val)}</option>`);
  }
  return opts.join("");
}

function subSelectHTML(cat, val, attrs){
  const list = subOptions(cat);
  const custom = val === "__custom";
  const opts = ['<option value="">—</option>']
    .concat(list.map(o=>`<option value="${esc(o)}" ${o===val?"selected":""}>${esc(o)}</option>`))
    .concat([`<option value="__custom" ${custom?"selected":""}>＋自定义</option>`]).join("");
  return `<select class="d-sub" data-f="sub" ${attrs||""}>${opts}</select>`;
}

function catOptionsHTML(val){
  return CATS.map(c=>`<option value="${c.k}" ${c.k===val?"selected":""}>${c.n}</option>`).join("");
}

function todayLocal(){
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
}

function addDraft(sha, url){
  const trip = (S.project && S.project.trip) || {};
  S.batch.drafts.push({
    id: uid(), sha: sha || "", url: url || "",
    date: trip.dep_date || todayLocal(),
    time: "",
    cat: "other", sub: "", subFree: "", amount: "", count: 1, memo: "",
    note: "", ocrDone: false
  });
}

function renderDrafts(){
  const box = $("#drafts");
  if(!box) return;
  if(!S.batch.drafts.length){ box.innerHTML = ""; updateAddBtn(); return; }
  box.innerHTML = S.batch.drafts.map((d, i)=>{
    const custom = d.sub === "__custom";
    return `
    <div class="draft" data-i="${i}">
      ${d.url ? `<img src="${d.url}" alt="" onerror="this.classList.add('broken')">` : `<div class="ph">手动</div>`}
      <div class="d-body">
        <div class="d-scrollbox">
          <div class="d-inner">
            <div class="d-row">
              <select class="d-cat" data-f="cat" data-i="${i}">${catOptionsHTML(d.cat)}</select>
              ${subSelectHTML(d.cat, d.sub, `data-i="${i}"`)}
              ${custom ? `<input class="d-subfree" data-i="${i}" placeholder="自定义子类" value="${esc(d.subFree||"")}">` : ""}
              <input class="d-date" type="date" value="${esc(d.date)}" data-f="date" data-i="${i}">
            </div>
            <div class="d-row">
              <input class="d-amt ${numVal(d.amount) > 0 ? "" : "missing"}" inputmode="decimal" placeholder="金额" value="${esc(d.amount)}" data-f="amount" data-i="${i}">
              <input class="d-memo" placeholder="说明" value="${esc(d.memo)}" data-f="memo" data-i="${i}">
            </div>
          </div>
        </div>
        <div class="d-foot">
          <span class="d-note">${d.note ? esc(d.note) : ""}</span>
          <button class="x" data-x="${i}">×</button>
        </div>
      </div>
    </div>`;
  }).join("");

  /* 自定义子类输入 */
  box.querySelectorAll(".d-subfree").forEach(el=>{
    const i = +el.dataset.i;
    el.addEventListener("input", ()=>{
      const d = S.batch.drafts[i]; if(d) d.subFree = el.value;
    });
  });

  box.querySelectorAll("[data-f]").forEach(el=>{
    const i = +el.dataset.i, f = el.dataset.f;
    el.addEventListener("input", ()=>{
      const d = S.batch.drafts[i]; if(!d) return;
      d[f] = el.value;
      if(f === "amount"){ updateAddBtn(); checkCapWarn(); }
    });
    el.addEventListener("change", ()=>{
      const d = S.batch.drafts[i]; if(!d) return;
      d[f] = el.value;
      if(f === "cat"){
        d.sub = ""; d.subFree = "";
        const subEl = box.querySelector(`select.d-sub[data-i="${i}"]`);
        if(subEl){
          const list = subOptions(el.value);
          subEl.innerHTML = ['<option value="">—</option>']
            .concat(list.map(o=>`<option value="${esc(o)}">${esc(o)}</option>`))
            .concat(['<option value="__custom">＋自定义</option>']).join("");
          subEl.value = "";
        }
        const free = box.querySelector(`.d-subfree[data-i="${i}"]`);
        if(free) free.remove();
        checkCapWarn();
        return;
      }
      if(f === "sub"){
        d.sub = el.value;
        let free = box.querySelector(`.d-subfree[data-i="${i}"]`);
        if(el.value === "__custom"){
          if(!free){
            free = document.createElement("input");
            free.className = "d-subfree";
            free.dataset.i = i;
            free.placeholder = "自定义子类";
            free.value = d.subFree || "";
            free.addEventListener("input", ()=>{ d.subFree = free.value; });
            el.insertAdjacentElement("afterend", free);
          }
        }else if(free){
          free.remove();
        }
        return;
      }
      if(f === "amount") checkCapWarn();
    });
  });
  box.querySelectorAll("[data-x]").forEach(b=>{
    b.onclick = async ()=>{
      const i = +b.dataset.x;
      const d = S.batch.drafts.splice(i, 1)[0];
      if(d && d.url) releaseLocalUrl(d.url);
      if(d && d.sha){
        const stillDraft = S.batch.drafts.some(x => x.sha === d.sha);
        if(!stillDraft && !itemUsesSha(d.sha)){
          const key = fileKey(S.pid, d.sha);
          try{
            const rec = await dbGet("project_files", key);
            if(rec && rec.kind !== "invoice"){ await dbDel("project_files", key); dropPreview(key); }
          }catch(e){}
          S.batch.files = (S.batch.files || []).filter(x => x.sha !== d.sha || x.kind === "invoice");
        }
      }
      S.stats = await computeStats(S.pid);
      renderDrafts();
      renderSum();
      renderParams();
    };
  });
  box.querySelectorAll("img").forEach(img=>{
    img.onclick = ()=> openMask([img.src], 0, []);
  });
  updateAddBtn();
  checkCapWarn();
}

function updateAddBtn(){
  const btn = $("#btnAdd");
  if(!btn) return;
  if(ocrPending > 0){
    btn.textContent = "识别中…";
    btn.classList.add("off");
    return;
  }
  const drafts = S.batch.drafts;
  const missing = drafts.filter(d => !(numVal(d.amount) > 0)).length;
  const ready = drafts.length - missing;
  const hasInv = (S.batch.invoices || []).length > 0;
  if(!drafts.length && !hasInv){
    btn.textContent = "入账";
    btn.classList.add("off");
  }else if(missing){
    btn.textContent = `入账（${missing} 笔未填金额）`;
    btn.classList.add("off");
  }else if(!drafts.length && hasInv){
    btn.textContent = "入账（结束本批）";
    btn.classList.remove("off");
  }else{
    btn.textContent = `入账（${ready} 笔）`;
    btn.classList.remove("off");
  }
}

function checkCapWarn(){
  const w = $("#capWarn");
  if(!w) return;
  const over = S.batch.drafts.filter(d=>d.cat==="hotel" && numVal(d.amount) > 200);
  if(over.length){
    w.classList.add("on");
    w.innerHTML = `住宿 <b>单日封顶 ¥200</b>：${over.map(d=>`¥${num(numVal(d.amount))} → <b>¥200</b>`).join("、")}，超出部分不入表。`;
  }else w.classList.remove("on");
}

async function addFiles(fileList, kind){
  const list = [...fileList].filter(Boolean);
  if(!list.length) return;
  const added = { shots: [], invoices: [] };
  $("#queueTip").textContent = "处理中…";
  for(const f of list){
    try{
      const ft = f.type || "";
      const fname = f.name || "";
      const isPdf = ft === "application/pdf" || /\.pdf$/i.test(fname);
      const isImg = !isPdf && (ft.startsWith("image/") || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(fname));
      if(!isPdf && !isImg) continue;
      let blob = null, w = 0, h = 0, ext = "";
      if(isPdf){
        blob = f; ext = "pdf";
      }else{
        try{
          const c = await compress(f);
          if(c){ blob = c.blob; w = c.w; h = c.h; }
        }catch(e){ console.warn("压缩失败，改用原图", e); }
        /* 压缩失败也照常生成卡片：原图直接存档，识别不了就手填 */
        if(!blob){ blob = f; w = 0; h = 0; }
        ext = "img";
      }
      /* PDF 从任意入口进来都只按发票存档，不记流水（与桌面端一致） */
      const effectiveKind = isPdf ? "invoice" : kind;
      const sha = await sha256(blob);
      const key = fileKey(S.pid, sha);
      const old = await dbGet("project_files", key);
      const fallbackType = ft || mimeFromName(fname) || ((blob && blob.type) || "image/jpeg");
      if(effectiveKind !== "invoice"){
        /* 同一张截图（同 sha）本批已有、已经入账、或主/合并截图列表里已有，直接跳过 */
        if(itemUsesSha(sha) || (S.batch.drafts || []).some(d => d.sha === sha)){
          toast("这张截图已经记过，已跳过");
          continue;
        }
        if(old && old.kind === "invoice"){
          toast("这张图已作为发票存档，不能再作为付款截图");
          continue;
        }
        if(!old){
          await dbPut("project_files", {key, pid: S.pid, sha,
            name: fname || "截图.jpg", kind: "shot", blob, w, h, created: Date.now()});
        }
        const url = await previewUrlFor(blob, key, fallbackType);
        S.batch.files.push({sha, name: fname || "", kind: "shot", url});
        addDraft(sha, url);
        added.shots.push(sha);
      }else{
        /* 同一张发票本批已有、或本项目在“本次上传之前”已经存过，才跳过；
           不能把刚创建的 rec 当成历史记录，否则新发票永远提示“已经存过”。 */
        if((S.batch.invoices || []).some(i => i.sha === sha)){
          toast("这张发票本批已经存过");
          continue;
        }
        if(old){
          if(old.kind === "invoice"){
            /* 兼容旧版缺陷/重复选择留下的“已存但不在本批”发票：
               不弹死路提示，直接把它重新加入本批条并出现在项目发票列表里；
               项目里仍只有一份记录，不会重复计数。 */
            const oldType = mimeOfBlob(old.blob, old.name || "");
            const oldIsPdf = oldType.includes("pdf") || /\.pdf$/i.test(old.name || "");
            const oldUrl = oldIsPdf ? "" : await previewUrlFor(old.blob, key, old.name || oldType);
            const oldInv = {key, sha, name: old.name || "发票", url: oldUrl, isPdf: oldIsPdf, label: old.label || ""};
            S.batch.files.push({sha, name: oldInv.name, kind: "invoice", url: oldUrl});
            S.batch.invoices.push(oldInv);
            added.invoices.push(oldInv);
            if(oldIsPdf) ocrTried.add(key);
            if(!old.label) ocrInvoice(oldInv, old.blob);
            toast("这张发票已在项目中，已加入本批列表");
            continue;
          }
          if(itemUsesSha(sha)){
            toast("这张图已作为付款截图入账，不能再作为发票存档");
            continue;
          }
          /* 未入账的旧截图记录转为发票存档，避免无主记录把发票误判为重复 */
          await dbDel("project_files", key);
          dropPreview(key);
        }
        const recName = fname || (ext === "pdf" ? "发票.pdf" : "发票图片.jpg");
        await dbPut("project_files", {key, pid: S.pid, sha, name: recName,
          kind: "invoice", blob, w, h, pending: true, created: Date.now()});
        renderProjectInvoices();                      // 未点入账前，本项目已存发票也立刻刷新显示
        const url = ext === "img" ? await previewUrlFor(blob, key, fallbackType) : "";
        S.batch.files.push({sha, name: recName, kind: "invoice", url});
        const inv = {key, sha, name: recName, url, isPdf: ext === "pdf"};
        S.batch.invoices.push(inv);
        added.invoices.push(inv);
        if(ext === "pdf") ocrTried.add(key);           // 新上传的 PDF 已在本批排队识别，项目列表不要重复排队
        ocrInvoice(inv, blob);                        // 图片 OCR / PDF 文本层：识别概要+金额，改预览名
        toast(isPdf && kind !== "invoice"
          ? "PDF 已按发票存档，不单独记一笔"
          : "发票已存档：只留影像，不进流水、不计金额");
      }
    }catch(err){ console.error(err); toast("处理失败：" + err.message); }
  }
  $("#queueTip").textContent = "";
  S.stats = await computeStats(S.pid);
  renderDrafts();
  await renderInvoices();
  renderSum();
  renderParams();
  await renderProjectInvoices();
  if(added.invoices.length){
    $("#queueTip").textContent = `发票已存档 ${added.invoices.length} 张 · 不记账`;
    toast(`发票已存档 ${added.invoices.length} 张（不单独记一笔）`);
  }
  if(added.shots.length) await autoFill(added.shots);
}

/* 识别只用来"填初值"：只跑本批新截图，识别不出来就在卡片里提示手填 */
/* OCR 串行队列：截图和发票排队识别，不会互相跳过，也不会因为一个在跑就丢掉另一个 */
let ocrChain = Promise.resolve();
let ocrPending = 0;
const ocrTried = new Set();      // 已尝试补识别名称的发票 key，防止无限重试
function updateOcrBanner(){
  const el = $("#ocrBanner");
  if(el) el.hidden = ocrPending <= 0;
}
function queueOcr(task){
  ocrPending++;
  updateOcrBanner();
  updateAddBtn();
  ocrChain = ocrChain.then(task).catch(e => console.warn("OCR 队列", e)).then(() => {
    ocrPending--;
    updateOcrBanner();
    updateAddBtn();
  });
  return ocrChain;
}

/* PDF 文本层提取：电子发票一般有文本，不用再 OCR */
async function pdfText(blob){
  if(!window.pdfjsLib) return "";
  try{
    pdfjsLib.GlobalWorkerOptions.workerSrc = "lib/pdf.worker.min.js";
    const buf = await blob.arrayBuffer();
    const doc = await pdfjsLib.getDocument({data: buf}).promise;
    const n = Math.min(doc.numPages, 20);
    const parts = [];
    for(let i = 1; i <= n; i++){
      try{
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        parts.push(tc.items.map(x => x.str || "").join(" "));
      }catch(e){ console.warn("PDF 第 " + i + " 页文本提取失败", e); }
    }
    return parts.join("\n");
  }catch(e){ console.warn("PDF 文本提取失败", e); return ""; }
}

/* 发票图片/PDF：识别消费概要 + 金额，改成预览名称（识别不出来就保留文件名） */
function ocrInvoice(inv, blob){
  if(!window.OCR && !window.pdfjsLib) return Promise.resolve();
  return queueOcr(async () => {
    let text = "";
    let rows = null;
    if(inv.isPdf){
      text = await pdfText(blob);
    }else if(window.OCR){
      const r = await recognizeBest(blob, 1400);
      text = r.text;
      rows = r.lines;
    }
    if(!text) return;
    const p = OCR.parse(text, (rows && rows.length) ? rows : text.split("\n"));
    const fromName = (inv.name || "").replace(/\.pdf$/i, "").split("_").filter(Boolean);
    const nameGuess = fromName.length >= 3 ? fromName[2] : "";
    const name = (p.item || nameGuess || p.layoutName || "发票").slice(0, 16);
    inv.label = p.amount ? `${name} ¥${p.amount.toFixed(2)}` : name;
    try{
      const rec = await dbGet("project_files", inv.key);
      if(rec){ rec.label = inv.label; await dbPut("project_files", rec); }
    }catch(e){}
    if((S.batch.invoices || []).includes(inv)) renderInvoices();
    await renderProjectInvoices();
  });
}

function autoFill(shas){
  const targets = (Array.isArray(shas) ? shas : [])
    .map(sha => S.batch.drafts.find(d => d.sha === sha))
    .filter(d => d && !d.ocrDone && !(numVal(d.amount) > 0));
  if(!targets.length || !window.OCR) return Promise.resolve();
  return queueOcr(async () => {
    for(const draft of targets){
      draft.ocrDone = true;
      try{
        $("#queueTip").textContent = "识别中…";
        const rec = await dbGet("project_files", fileKey(S.pid, draft.sha));
        if(!rec || !rec.blob) continue;
        const r = await recognizeBest(rec.blob);
        if(!r.lines.length){ draft.note = "没读到文字，手填即可"; renderDrafts(); continue; }
        const p = OCR.parse(r.text, r.lines);
        if(p.amount) draft.amount = p.amount.toFixed(2);
        if(p.date) draft.date = p.date;
        if(p.time) draft.time = p.time;
        if(p.catAuto){
          draft.cat = p.cat;
          const list = subOptions(p.cat);
          if(p.sub && list.indexOf(p.sub) >= 0){ draft.sub = p.sub; draft.subFree = ""; }
          else if(p.sub){ draft.sub = "__custom"; draft.subFree = p.sub; }
          else { draft.sub = ""; draft.subFree = ""; }
        }
        if(!draft.memo){
          const guess = r.lines.find(t => !/^\d+$/.test(t) && t.length >= 2 && t.length <= 24);
          draft.memo = p.item || p.memo || guess || "";
        }
        draft.note = p.amount
          ? `已识别 ¥${p.amount.toFixed(2)}（${p.layoutName || "通用"}${p.amountHint ? " · " + p.amountHint : ""}），核对一下`
          : "没找到金额，手填即可";
      }catch(err){
        console.warn(err);
        draft.note = "识别不可用，手填即可";
      }
      renderDrafts();
      await new Promise(r => setTimeout(r, 30));   // 让出主线程，页面不卡
    }
    $("#queueTip").textContent = "";
    renderDrafts();
  });
}

/* ------------------------------------------------------------ events */
$("#projSel").onchange = e => openProject(e.target.value);

$("#barTip").onclick = () => {
  toast("导出时会打开鸿蒙系统保存界面，可自行选择位置");
};

$("#btnProjInv").onclick = () => {
  const l = $("#projInvList");
  if(l) l.hidden = !l.hidden;
};

$("#btnNew").onclick = () => { $("#dlgNew").classList.add("on"); $("#nName").focus(); };
$("#nCancel").onclick = () => $("#dlgNew").classList.remove("on");

let aboutTimer = null;
function showAbout(first){
  $("#dlgAbout").classList.add("on");
    const tip = $("#aboutFirstTip");
  if(tip) tip.hidden = !first;
  const btn = $("#aboutClose");
  if(aboutTimer){ clearInterval(aboutTimer); aboutTimer = null; }
  if(first){
    let n = 10;
    btn.disabled = true;
    btn.textContent = `请先阅读（${n} 秒后可关闭）`;
    aboutTimer = setInterval(() => {
      n--;
      if(n <= 0){
        clearInterval(aboutTimer); aboutTimer = null;
        btn.disabled = false; btn.textContent = "知道了";
      }else{
        btn.textContent = `请先阅读（${n} 秒后可关闭）`;
      }
    }, 1000);
  }else{
    btn.disabled = false;
    btn.textContent = "知道了";
  }
}
function closeAbout(){
  $("#dlgAbout").classList.remove("on");
  if(aboutTimer){ clearInterval(aboutTimer); aboutTimer = null; }
}
$("#btnAbout").onclick = () => showAbout(false);
$("#aboutClose").onclick = () => { if(!$("#aboutClose").disabled) closeAbout(); };
document.querySelectorAll(".ab-tab").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".ab-tab").forEach(b => b.classList.toggle("on", b === btn));
    const tab = btn.dataset.tab;
    $("#paneGuide").hidden = tab !== "guide";
    $("#paneLog").hidden = tab !== "log";
  };
});

$("#nOk").onclick = async () => {
  const name = $("#nName").value.trim();
  if(!name){ toast("项目名称必填"); return; }
  const p = {
    id: uid(), name,
    cost_dept: $("#nCostDept").value.trim(),
    dept: $("#nDept").value.trim(),
    person: $("#nPerson").value.trim(),
    stage: "售前", task: "",
    trip: {dep_date:"", dep_time:"09:00", arr_date:"", arr_time:"18:00",
           from_where:"", to_where:"", meal_override:null},
    created: Date.now()
  };
  await dbPut("projects", p);
  $("#dlgNew").classList.remove("on");
  $("#nName").value = "";
  await loadProjects(p.id);
  toast("项目已建");
};

["pName","pCostDept","pDept","pPerson"].forEach(id=>{
  $("#" + id).addEventListener("change", e=>{
    const map = {pName:"name", pCostDept:"cost_dept", pDept:"dept", pPerson:"person"};
    saveProject({[map[id]]: e.target.value});
  });
});
$("#pStage").onchange = e => saveProject({stage: e.target.value});
$("#pTask").onchange = e => {
  const v = e.target.value.trim();
  saveProject({task: v === (S.project.name || "").trim() ? "" : v});
};

[["depDate","dep_date"],["depTime","dep_time"],["arrDate","arr_date"],["arrTime","arr_time"],
 ["fromWhere","from_where"],["toWhere","to_where"],["mealOverride","meal_override"]].forEach(([id,key])=>{
  $("#" + id).addEventListener("change", e=>{
    const t = Object.assign({}, S.project.trip || {});
    let v = e.target.value;
    if(key === "meal_override") v = (v === "" ? null : numVal(v));
    t[key] = v;
    saveProject({trip: t});
  });
});

$("#drop").onclick = () => $("#file").click();
$("#btnPick").onclick = () => $("#file").click();
$("#btnInvoicePdf").onclick = () => $("#invoicePdf").click();
$("#btnInvoiceImg").onclick = () => $("#invoiceImg").click();
$("#btnCamera").onclick = () => $("#camera").click();
$("#file").onchange = e => { addFiles(e.target.files, "shot"); e.target.value=""; };
$("#invoicePdf").onchange = e => { addFiles(e.target.files, "invoice"); e.target.value=""; };
$("#invoiceImg").onchange = e => { addFiles(e.target.files, "invoice"); e.target.value=""; };
$("#camera").onchange = e => { addFiles(e.target.files, "shot"); e.target.value=""; };
["dragenter","dragover"].forEach(ev=>$("#drop").addEventListener(ev,e=>{e.preventDefault();$("#drop").classList.add("over");}));
["dragleave","drop"].forEach(ev=>$("#drop").addEventListener(ev,e=>{e.preventDefault();$("#drop").classList.remove("over");}));
$("#drop").addEventListener("drop", e=>{ addFiles(e.dataTransfer.files, "shot"); });
document.addEventListener("paste", e=>{
  const files = [];
  for(const it of (e.clipboardData||{}).items||[]) if(it.type.startsWith("image/")) files.push(it.getAsFile());
  if(files.length){ addFiles(files, "shot"); e.preventDefault(); }
});

$("#btnClear").onclick = async () => {
  await clearBatch(true);
  S.stats = await computeStats(S.pid);
  renderDrafts();
  renderSum();
  renderParams();
  await renderProjectInvoices();
  toast("已清空本批（含本批发票）");
};
/* 大图预览：合并后的多张截图可以左右翻页 */
let maskList = [], maskIdx = 0, maskUrls = [];
function openMask(urls, idx, owned){
  maskList = (urls || []).filter(Boolean);
  if(!maskList.length) return;
  maskIdx = Math.max(0, Math.min(idx || 0, maskList.length - 1));
  maskUrls = owned || [];
  showMask();
  $("#mask").classList.add("on");
}
function showMask(){
  const img = $("#maskImg");
  if(img) img.src = maskList[maskIdx] || "";
  const n = maskList.length;
  const cnt = $("#maskCount");
  if(cnt) cnt.textContent = n > 1 ? `${maskIdx + 1} / ${n}` : "";
  const prev = $("#maskPrev"), next = $("#maskNext");
  if(prev) prev.style.display = n > 1 ? "" : "none";
  if(next) next.style.display = n > 1 ? "" : "none";
}
function maskStep(d){
  if(maskList.length < 2) return;
  maskIdx = (maskIdx + d + maskList.length) % maskList.length;
  showMask();
}
function closeMask(){
  $("#mask").classList.remove("on");
  maskUrls.forEach(u => releaseLocalUrl(u));
  maskUrls = [];
  maskList = [];
}
async function openItemShots(it){
  const shas = [...new Set([it.sha, ...(it.shas || [])].filter(Boolean))];
  const urls = [];
  for(const sha of shas){
    const f = await dbGet("project_files", fileKey(S.pid, sha));
    if(f && f.blob){
      const u = await previewUrlFor(f.blob, f.key, f.name);
      if(u) urls.push(u);
    }
  }
  if(urls.length) openMask(urls, 0, urls);
}

$("#mask").onclick = e => { if(e.target.id === "mask") closeMask(); };
$("#maskPrev").onclick = e => { e.stopPropagation(); maskStep(-1); };
$("#maskNext").onclick = e => { e.stopPropagation(); maskStep(1); };
let maskTouchX = null;
$("#mask").addEventListener("touchstart", e => { maskTouchX = e.touches[0].clientX; }, {passive:true});
$("#mask").addEventListener("touchend", e => {
  if(maskTouchX == null) return;
  const dx = e.changedTouches[0].clientX - maskTouchX;
  if(Math.abs(dx) > 50) maskStep(dx > 0 ? -1 : 1);
  maskTouchX = null;
}, {passive:true});

$("#btnAdd").onclick = async () => {
  if(!S.pid){ toast("先建项目"); return; }
  if(ocrPending > 0){ toast("还在识别，识别完再入账"); return; }
  const drafts = S.batch.drafts;
  const missing = drafts.filter(d => !(numVal(d.amount) > 0));
  if(missing.length){
    toast(`有 ${missing.length} 笔未填金额`);
    renderDrafts();
    const first = document.querySelector(".d-amt.missing");
    if(first){ first.scrollIntoView({block: "center"}); try{ first.focus(); }catch(e){} }
    return;
  }
  if(!drafts.length){
    /* 只上传了发票：已经存档，点入账就当“结束本批”，不再要求金额 */
    if(S.batch.invoices.length){
      const n = S.batch.invoices.length;
      await commitBatchInvoices();                 // 点击入账：本批发票此时才进入项目已存发票
      await clearBatch();
      S.stats = await computeStats(S.pid);
      renderSum(); renderParams(); renderDrafts();
      await renderProjectInvoices();
      toast(`发票已存档 ${n} 张（不单独记账）`);
      return;
    }
    toast("金额还没填"); return;
  }
  const today = todayLocal();
  let skipped = 0;
  for(const d of drafts){
    const amount = Math.round(numVal(d.amount) * 100) / 100;
    const day = d.date || today;
    /* 去重必须带交易时间：同天同额但时间不同是两笔；没有时间的记录不按同额拦截 */
    const dup = d.time ? S.items.find(i => i.date === day && i.cat === d.cat && i.time === d.time &&
      Math.abs((+i.amount || 0) - amount) < 0.005) : null;
    if(dup){ skipped++; continue; }
    const it = {
      id: uid(), pid: S.pid,
      date: day,
      time: d.time || "",
      cat: d.cat,
      name: d.sub === "__custom" ? (d.subFree || "").trim() : (d.sub || ""),
      amount: d.cat === "hotel" ? Math.min(amount, HOTEL_CAP) : amount,
      count: Math.max(1, parseInt(d.count) || 1),
      memo: (d.memo || "").trim(),
      sha: d.sha || "",
      kind: "shot",
      created: Date.now()
    };
    await dbPut("items", it);
    S.items.push(it);
  }
  S.items.sort((a,b)=> (a.date||"").localeCompare(b.date||"") || (a.created||0)-(b.created||0));
  await commitBatchInvoices();                    // 与截图一起提交的发票，在入账时转为项目已存发票
  await clearBatch();
  S.stats = await computeStats(S.pid);
  renderAll();
  await renderProjectInvoices();
  toast(skipped ? `已入账 ${drafts.length - skipped} 笔，跳过 ${skipped} 笔疑似重复` : `已入账 ${drafts.length} 笔`);
};

$("#btnManual").onclick = () => {
  if(!S.pid){ toast("先建项目"); return; }
  addDraft("", "");
  renderDrafts();
};

$("#btnMerge").onclick = async () => {
  const ids = [...S.picked];
  if(ids.length < 2){ toast("先勾选两笔以上"); return; }
  if(!(await uiConfirm(`把选中的 ${ids.length} 笔并成一笔？金额相加、张数相加。`, {title:"合并所选", okText:"合并"}))) return;
  const picked = S.items.filter(i=>ids.includes(i.id));
  const keep = picked[0];
  keep.amount = Math.round(picked.reduce((s,i)=>s + (+i.amount||0), 0) * 100) / 100;
  keep.count = picked.reduce((s,i)=>s + (+i.count||0), 0);
  keep.memo = [...new Set(picked.map(i=>(i.memo||"").trim()).filter(Boolean))].join(" / ").slice(0,80);
  /* 合并后保留所有截图，预览、流水缩略图、表格截图页都不丢 */
  const shas = [...new Set(picked.flatMap(i => [i.sha, ...(i.shas || [])]).filter(Boolean))];
  keep.sha = shas[0] || "";
  keep.shas = shas;
  await dbPut("items", keep);
  for(const i of picked.slice(1)){ await dbDel("items", i.id); }
  S.items = S.items.filter(i=>!ids.includes(i.id) || i.id === keep.id);
  S.picked.clear();
  S.stats = await computeStats(S.pid);
  renderAll();
  toast(`已合并 ${ids.length} 笔`);
};

/* ------------------------------------------------------ 导出 Excel / A5 */
/* ------------------------------------------------------ 保存（鸿蒙原生桥） */
function showSaved(where){
  const el = $("#barTip");
  if(!el) return;
  let full = String(where || "");
  try{ full = decodeURIComponent(full); }catch(e){}
  full = full.replace(/^已保存到：/, "");
  el.textContent = `已保存：${full.split(/[\\\\/]/).pop() || full}`;
  el.title = full;
}

function updateBarTip(){
  const el = $("#barTip"); if(!el) return;
  el.textContent = hasHarmonyBridge() ? "导出：系统文件保存" : "数据只存在本机（需在鸿蒙应用中导出）";
}

async function saveBlobHarmony(blob, filename){
  if(!hasHarmonyBridge()) throw new Error("鸿蒙保存桥未就绪");
  const bridge = window.ohosBaoxiao;
  const token = bridge.beginSave(filename);
  if(!token) throw new Error("无法创建临时导出文件");
  try{
    const CHUNK = 256 * 1024;
    if(blob.size === 0){
      if(!bridge.appendChunk(token, "")) throw new Error("写入临时导出文件失败");
    }else{
      for(let off = 0; off < blob.size; off += CHUNK){
        const part = blob.slice(off, Math.min(blob.size, off + CHUNK));
        const b64 = await blobToB64(part);
        if(!bridge.appendChunk(token, b64)) throw new Error("写入临时导出文件失败");
      }
    }
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if(harmonySaveWaiters[token]){
          delete harmonySaveWaiters[token];
          try{ bridge.cancelSave(token); }catch(e){}
        }
        reject(new Error("保存超时"));
      }, 600000);
      harmonySaveWaiters[token] = (value) => {
        clearTimeout(timer);
        resolve(String(value || ""));
      };
      try{
        bridge.finishSave(token, filename);
      }catch(err){
        delete harmonySaveWaiters[token];
        clearTimeout(timer);
        reject(err);
      }
    });
    if(result === "__CANCEL__") return "已取消";
    if(result.indexOf("__ERROR__:") === 0) throw new Error(result.slice(10));
    let shown = result;
    try{ shown = decodeURIComponent(shown); }catch(e){}
    return "已保存到：" + shown;
  }catch(err){
    try{ bridge.cancelSave(token); }catch(e){}
    throw err;
  }
}

async function saveBlob(blob, filename){
  return await saveBlobHarmony(blob, filename);
}

async function storageFilesForExport(){
  const used = new Set();
  S.items.forEach(i => {
    if(i.sha) used.add(i.sha);
    (i.shas || []).forEach(s => used.add(s));
  });
  return (await dbAll("project_files"))
    .filter(f => f.pid === S.pid && f.blob && !f.pending && (f.kind === "invoice" || used.has(f.sha)))
    .sort((a,b)=>(a.created||0)-(b.created||0));
}

async function collectFiles(){
  // 入过账的截图 + 所有发票，按上传先后
  const all = await storageFilesForExport();
  const out = [];
  for(const f of all){
    const buf = new Uint8Array(await f.blob.arrayBuffer());
    const type = mimeOfBlob(f.blob, f.name);
    const isPdf = type.includes("pdf") || /\.pdf$/i.test(f.name || "");
    /* 压缩后统一存成 JPEG，扩展名要看 blob.type，不能只看文件名 */
    const isPng = type.includes("png");
    out.push({sha:f.sha, kind:f.kind || "shot",
              ext: isPdf ? "pdf" : (isPng ? "png" : "jpeg"),
              data: buf, w: f.w || 0, h: f.h || 0});
  }
  return out;
}

let exporting = false;
$("#btnXlsx").onclick = async () => {
  if(!S.project){ toast("先选项目"); return; }
  if(!S.items.length){ toast("还没有记录"); return; }
  if(exporting) return;
  const builtForCheck = BXExport.buildEntries(S.project, S.items);
  const counts = Object.keys(builtForCheck.buckets).map(k => builtForCheck.buckets[k].length);
  const overCount = counts.reduce((s, n) => s + Math.max(0, n - 32), 0);
  if(overCount > 0) toast(`有类别超过 32 行，${overCount} 笔超出部分不会写入表格`);
  exporting = true;
  try{
    showBusy("正在生成 Excel 台账…");
    const tpl = await (await fetch("template/template.xlsx")).arrayBuffer();
    const files = await collectFiles();
    const out = await BXExport.buildWorkbook(tpl, S.project, S.items, files);
    const name = `${safeNamePart(S.project.name)}_台账_${todayLocal()}.xlsx`;
    const where = await saveBlob(new Blob([out], {type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}), name);
    if(where === "已取消"){ toast("已取消导出"); return; }
    showSaved(where);
    toast("Excel 已导出");
  }catch(err){
    console.error(err);
    toast("导出失败：" + err.message);
  }finally{ exporting = false; hideBusy(); }
};

$("#btnPdf").onclick = async () => {
  if(!S.project){ toast("先选项目"); return; }
  if(exporting) return;
  exporting = true;
  try{
    const files = await collectFiles();
    const invs = files.filter(f => f.kind === "invoice");
    if(!invs.length){ toast("还没有上传发票"); return; }
    showBusy(`正在合成 ${invs.length} 张发票…`);
    const res = await BXExport.buildPdf(files);
    const name = `${safeNamePart(S.project.name)}_票据A5_${todayLocal()}.pdf`;
    const where = await saveBlob(new Blob([res.data], {type:"application/pdf"}), name);
    if(where === "已取消"){ toast("已取消导出"); return; }
    showSaved(where);
    toast(`已导出：${res.count} 张发票 / ${res.pages} 页`);
  }catch(err){
    console.error(err);
    toast("导出失败：" + err.message);
  }finally{ exporting = false; hideBusy(); }
};

/* ------------------------------------------------------ export/import */
async function blobToB64(blob){
  /* 直接读 arrayBuffer，不依赖 FileReader 对特殊来源 File 的兼容性 */
  try{
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    /* 小分块调用 fromCharCode，兼容 ArkWeb 较小的函数参数上限 */
    const CH = 4096;
    let bin = "";
    for(let i = 0; i < bytes.length; i += CH){
      const chunk = bytes.subarray(i, Math.min(bytes.length, i + CH));
      for(let j = 0; j < chunk.length; j++) bin += String.fromCharCode(chunk[j]);
    }
    return btoa(bin);
  }catch(err){
    console.warn("arrayBuffer/base64 失败，尝试 FileReader", err);
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => { const s = String(fr.result || ""); const i = s.indexOf(","); res(i >= 0 ? s.slice(i + 1) : ""); };
      fr.onerror = () => rej(fr.error || err);
      fr.readAsDataURL(blob);
    });
  }
}
function b64ToBlob(b64, type="image/jpeg"){
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], {type});
}

$("#btnPack").onclick = async () => {
  if(!S.project){ toast("先选项目"); return; }
  if(!window.JSZip){ toast("打包组件未加载，请重开应用"); return; }
  const items = S.items;
  const mine = await storageFilesForExport();
  const stem = safeNamePart(S.project.name);
  const meta = {
    format: "baoxiao-pack", version: 1,
    exported_at: new Date().toISOString(),
    project: S.project, items, files: []
  };
  const zip = new JSZip();
  for(const f of mine){
    if(!f.blob) continue;
    const type = mimeOfBlob(f.blob, f.name);
    const ext = type.includes("pdf") ? "pdf" : (type.includes("png") ? "png" : "jpg");
    const path = `images/${f.sha}.${ext}`;
    zip.file(path, f.blob);
    meta.files.push({sha: f.sha, name: f.name, kind: f.kind, type, label: f.label || "",
      w: f.w || 0, h: f.h || 0, path});
  }
  zip.file("data.json", JSON.stringify(meta, null, 2));
  /* 合并后的 Excel 台账 + A5 票据 PDF 也一起打进去 */
  let wbOk = false, pdfOk = false;
  showBusy("正在生成台账 Excel…");
  try{
    const forExport = await collectFiles();
    const tpl = await (await fetch("template/template.xlsx")).arrayBuffer();
    const wbData = await BXExport.buildWorkbook(tpl, S.project, S.items, forExport);
    zip.file(`${stem}_台账.xlsx`, wbData);
    wbOk = true;
    if(forExport.some(f => f.kind === "invoice")){
      showBusy("正在生成票据 A5 PDF…");
      const pdfRes = await BXExport.buildPdf(forExport);
      zip.file(`${stem}_票据A5.pdf`, pdfRes.data);
      pdfOk = true;
    }
  }catch(err){
    console.warn("数据包内台账/票据生成失败", err);
  }
  let where = "";
  try{
    showBusy("正在压缩并写入数据包…");
    const blob = await zip.generateAsync({type:"blob", compression:"DEFLATE",
      compressionOptions:{level:6}});
    const name = `${stem}.zip`;
    where = await saveBlob(blob, name);
  }catch(err){
    console.error(err);
    toast("导出失败：" + err.message);
    return;
  }finally{
    hideBusy();
  }
  if(where === "已取消"){ toast("已取消导出"); return; }
  showSaved(where);
  toast(`已导出数据包：${items.length} 条记录、${meta.files.length} 个文件` +
    (wbOk ? "、台账 Excel" : "") + (pdfOk ? "、票据 A5 PDF" : ""));
};

/* 只导出 JSON（图片以 base64 内嵌，体积大） */
$("#btnPackJson").onclick = async () => {
  if(!S.project){ toast("先选项目"); return; }
  const items = S.items;
  const mine = await storageFilesForExport();
  const stem = safeNamePart(S.project.name);
  const files = [];
  for(const f of mine){
    if(!f.blob) continue;
    const type = mimeOfBlob(f.blob, f.name);
    files.push({sha:f.sha, name:f.name, kind:f.kind, type, label:f.label || "",
      w:f.w || 0, h:f.h || 0, data: await blobToB64(f.blob)});
  }
  const pack = {
    format: "baoxiao-pack", version: 1,
    exported_at: new Date().toISOString(),
    project: S.project, items, files
  };
  const blob = new Blob([JSON.stringify(pack)], {type:"application/json"});
  const name = `${stem}.json`;
  try{
    const where = await saveBlob(blob, name);
    if(where === "已取消"){ toast("已取消导出"); return; }
    showSaved(where);
    toast(`已导出 JSON：${items.length} 条记录、${files.length} 个文件`);
  }catch(err){
    console.error(err);
    toast("导出失败：" + err.message);
  }
};

$("#btnImport").onclick = () => $("#importFile").click();
$("#importFile").onchange = async e => {
  const f = e.target.files[0];
  e.target.value = "";
  if(!f) return;
  try{
    let pack;
    if(/\.zip$/i.test(f.name || "") || f.type === "application/zip"){
      if(!window.JSZip) throw new Error("打包组件未加载");
      const zip = await JSZip.loadAsync(await f.arrayBuffer());
      const df = zip.file("data.json");
      if(!df) throw new Error("zip 里没有 data.json");
      pack = JSON.parse(await df.async("string"));
      for(const meta of (pack.files || [])){
        if(meta.path && zip.file(meta.path)){
          meta.data = await zip.file(meta.path).async("base64");
        }
      }
    }else{
      pack = JSON.parse(await f.text());
    }
    if(pack.format !== "baoxiao-pack") throw new Error("不是本工具导出的数据包");
    const p = pack.project;
    p.id = uid();
    p.name = (p.name || "导入项目") + "（导入）";
    await dbPut("projects", p);
    for(const fl of pack.files || []){
      if(!fl || !fl.sha || fl.data == null) continue;
      const key = fileKey(p.id, fl.sha);
      if(!(await dbGet("project_files", key))){
        const typ = (typeof fl.type === "string" && fl.type)
          ? fl.type
          : (mimeFromName(fl.name || "") || mimeFromName(fl.path || "")
             || (fl.kind === "invoice" ? "application/pdf" : "image/jpeg"));
        await dbPut("project_files", {key, pid: p.id, sha: fl.sha, name: fl.name,
          kind: fl.kind, label: fl.label || "", w: fl.w || 0, h: fl.h || 0,
          blob: b64ToBlob(fl.data, typ), created: Date.now()});
      }
    }
    for(const it of pack.items || []){
      await dbPut("items", {...it, id: uid(), pid: p.id});
    }
    await loadProjects(p.id);
    toast(`已导入 ${(pack.items||[]).length} 条记录`);
  }catch(err){ toast("导入失败：" + err.message); }
};

$("#btnDelete").onclick = async () => {
  if(!S.project) return;
  if(!(await uiConfirm(`删除项目「${S.project.name}」？记录和图片都会从本机删除。`, {title:"删除项目", okText:"继续"}))) return;
  if(!(await uiConfirm("再确认一次：删除后无法恢复。", {title:"再次确认", okText:"删除项目"}))) return;
  await clearBatch(true);
  const id = S.pid;
  for(const it of S.items) await dbDel("items", it.id);
  const files = (await dbAll("project_files")).filter(f => f.pid === id);
  for(const f of files){
    await dbDel("project_files", f.key);
    dropPreview(f.key);
  }
  await dbDel("projects", id);
  S.pid = null; S.project = null; S.items = []; S.stats = {invoice:0, shot:0};
  await loadProjects();
  toast("已删除");
};

/* --------------------------------------------------------------- boot */
async function loadSubs(){
  try{
    const buf = await (await fetch("template/template.xlsx")).arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet("样表（填写部分）");
    const col = idx => {
      const out = [];
      for(let r = 7; r <= 40; r++){
        const v = ws.getCell(r, idx).value;
        if(typeof v === "string" && v.trim() && !out.includes(v.trim())) out.push(v.trim());
      }
      return out;
    };
    SUBS = {
      rail: col(48), car: col(50), ent: col(51), other: col(52), meal: col(46),
      hotel: [], mat: [], exp: []
    };
  }catch(err){
    console.warn("子类读取失败", err);
    SUBS = { rail: ["火车", "高铁", "打车费", "顺风车"],
             car: ["汽车油费", "维修保养费", "高速费", "租车费"],
             ent: ["餐费", "烟", "KTV"], other: ["团建", "培训", "办公用品"],
             meal: ["早餐", "午餐", "早午餐/早晚餐", "一日三餐"],
             hotel: [], mat: [], exp: [] };
  }
}

(async function boot(){
  try{
    await openDB();
    await migrateLegacyFiles();
    await cleanupPendingInvoices();
    await loadSubs();
    await loadProjects();
    renderDrafts();
    updateBarTip();
    /* 第一次安装或每次升级后，主动弹出使用说明，10 秒后才能关闭 */
    try{
      /* 每次发版/重新打包用独立的 build 标记；同版本号重装新包也能重新弹出一次使用说明 */
      const tag = APP_VERSION + "|" + APP_BUILD;
      const seen = localStorage.getItem("bx_seen_build");
      if(seen !== tag){
        localStorage.setItem("bx_seen_build", tag);
        localStorage.setItem("bx_seen_version", APP_VERSION);
        showAbout(true);
      }
    }catch(e){}
  }catch(err){
    console.error(err);
    document.body.insertAdjacentHTML("afterbegin",
      `<div style="padding:14px;background:#fff3f3;color:#a11;font-size:13px">
        初始化失败：${esc(err.message)}（可能是浏览器隐私模式不支持本地存储）</div>`);
  }
})();

/* ------------------------------------------------------------ 处理中遮罩 */
function showBusy(text){
  const box = $("#busy");
  if(!box) return;
  const t = $("#busyText");
  if(t) t.textContent = text || "处理中…";
  box.hidden = false;
}
function hideBusy(){
  const box = $("#busy");
  if(box) box.hidden = true;
}

/* ------------------------------------------------------------ 弹窗关闭按钮 */
const cfOk = $("#cfOk"), cfCancel = $("#cfCancel");
if(cfOk) cfOk.onclick = () => closeUiConfirm(true);
if(cfCancel) cfCancel.onclick = () => closeUiConfirm(false);
const newX = $("#newCloseX");
if(newX) newX.onclick = () => $("#dlgNew").classList.remove("on");
const maskX = $("#maskClose");
if(maskX) maskX.onclick = () => closeMask();

/* ------------------------------------------------------------ 鸿蒙返回键
   首次启动/升级的使用说明倒计时期间：返回不关闭
   其它弹窗 / 大图预览：返回关闭
   导出处理中：返回不中断、不退出
   主界面：2 秒内连按两次返回才主动调用原生退出

   原生 WebBackRouter 只负责把返回事件转进来，不再根据 JS 回调的返回值直接退出；
   退出动作只由本页第二次返回时显式调用 ohosBaoxiao.exitApp() 触发。 */
let backArmed = false, backTimer = null;
function disarmBack(){
  backArmed = false;
  if(backTimer){ clearTimeout(backTimer); backTimer = null; }
}
function requestNativeExit(){
  const bridge = window.ohosBaoxiao;
  if(bridge && typeof bridge.exitApp === "function"){
    try{ bridge.exitApp(); return true; }catch(e){ console.warn("退出桥调用失败", e); }
  }
  return false;
}
window.__handleBack = function(){
  const cfEl = $("#dlgConfirm");
  if(cfEl && cfEl.classList.contains("on")){
    closeUiConfirm(false);
    disarmBack();
    return true;
  }
  const maskEl = $("#mask");
  if(maskEl && maskEl.classList.contains("on")){ closeMask(); disarmBack(); return true; }
  const abEl = $("#dlgAbout");
  if(abEl && abEl.classList.contains("on")){
    return true;   // 使用说明只能点「知道了」关闭，返回键不关
  }
  const nwEl = $("#dlgNew");
  if(nwEl && nwEl.classList.contains("on")){
    nwEl.classList.remove("on");
    disarmBack();
    return true;
  }
  const busyEl = $("#busy");
  if(busyEl && !busyEl.hidden) return true;          // 导出处理中：忽略返回，避免中断/退出
  if(backArmed){
    disarmBack();
    requestNativeExit();                             // 第二次返回：由页面显式请求原生退出
    return false;
  }
  backArmed = true;
  toast("再按一次返回退出");
  backTimer = setTimeout(() => { backArmed = false; backTimer = null; }, 2000);
  return true;
};
