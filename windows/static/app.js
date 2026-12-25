"use strict";

const CATS = [
  {k:"rail",n:"城际交通费"},{k:"hotel",n:"住宿费"},{k:"meal",n:"误餐费"},{k:"car",n:"汽车费用"},
  {k:"ent",n:"招待费"},{k:"mat",n:"项目材料"},{k:"exp",n:"快递费"},{k:"other",n:"其他费用"}
];
const CATNAME = Object.fromEntries(CATS.map(c=>[c.k,c.n]));
const HOTEL_CAP = 200;

const ST = { id:null, data:null, pending:null, picked:new Set() };
let OPTS = {};                       // 大类 → 子类，来自模板下拉列

function subSelect(cat, val, attrs){
  const list = OPTS[cat] || [];
  const opts = ['<option value="">—</option>']
    .concat(list.map(o => `<option value="${esc(o)}" ${o === val ? "selected" : ""}>${esc(o)}</option>`))
    .join("");
  return `<select class="sub" ${list.length ? "" : "disabled"} ${attrs || ""}>${opts}</select>`;
}

async function loadOptions(){
  try{
    const j = await api("/api/options");
    OPTS = j.options || {};
  }catch(e){ OPTS = {}; }
}

const $ = s => document.querySelector(s);
const num = n => (Math.round((+n||0)*100)/100).toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
const money = n => "¥" + num(n);
const esc = s => String(s==null?"":s).replace(/[&<>"']/g, c=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

async function api(path, opts){
  const r = await fetch(path, opts);
  let j = null;
  try { j = await r.json(); } catch(e){}
  if(r.status === 401 && j && j.need_pin){
    const k = prompt("请输入 6 位访问口令（电脑黑窗口里那行「访问口令」）");
    if(k) location.href = "/?k=" + encodeURIComponent(k.trim());
    throw new Error("需要访问口令");
  }
  if(!r.ok || (j && j.ok === false)){
    throw new Error((j && j.error) || ("HTTP " + r.status));
  }
  return j;
}

let toastTimer;
function toast(msg){
  const el = $("#toast"); el.textContent = msg; el.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(()=>el.classList.remove("on"), 2400);
}

/* ------------------------------------------------------------- projects */
async function loadProjects(selectId){
  const j = await api("/api/projects");
  const sel = $("#projSel");
  if(!j.projects.length){
    sel.innerHTML = '<option value="">（还没有项目）</option>';
    $("#wrap").style.display = "none";
    $("#stat").textContent = "先新建一个项目";
    ST.id = null; ST.data = null; ST.pending = null;
    return;
  }
  sel.innerHTML = j.projects.map(p =>
    `<option value="${esc(p.id)}">${esc(p.meta.name || p.id)} · ${money(p.total)}</option>`).join("");
  const target = selectId && j.projects.some(p=>p.id===selectId) ? selectId : j.projects[0].id;
  sel.value = target;
  await openProject(target);
}

async function openProject(id){
  if(!id) return;
  ST.id = id;
  ST.pending = null;
  ST.picked.clear();
  const j = await api(`/api/projects/${encodeURIComponent(id)}`);
  ST.data = j.payload;
  $("#wrap").style.display = "";
  renderPending();
  renderAll();
}

async function createProject(){
  const body = {
    name: $("#nName").value.trim(),
    cost_dept: $("#nCostDept").value.trim(),
    dept: $("#nDept").value.trim(),
    person: $("#nPerson").value.trim()
  };
  if(!body.name){ toast("项目名称必填"); return; }
  try{
    const j = await api("/api/projects", {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body)
    });
    $("#dlgNew").classList.remove("on");
    $("#nName").value = "";
    await loadProjects(j.id);
    toast("项目已建：" + j.id);
  }catch(e){ toast("建项目失败：" + e.message); }
}

/* ---------------------------------------------------------------- render */
function renderAll(){
  if(!ST.data) return;
  renderParams(); renderTrip(); renderRows(); renderSummary();
  renderProjectInvoices();
}

function renderParams(){
  const m = ST.data.meta || {};
  $("#pName").value = m.name || "";
  $("#pCostDept").value = m.cost_dept || "";
  $("#pDept").value = m.dept || "";
  $("#pPerson").value = m.person || "";
  $("#pStage").value = m.stage || "售前";
  /* 出差任务默认显示当前项目名；改过就用自己的，清空则回到跟随 */
  $("#pTask").value = m.task || m.name || "";
  $("#pTask").classList.toggle("auto", !m.task);
  $("#pTask").title = m.task ? "已自定义（清空可回到跟随项目名）" : "默认跟随项目名，可直接改";
  $("#vProject").textContent = m.name || "—";
  $("#vCostDept").textContent = m.cost_dept || "—";
  $("#vPerson").textContent = (m.person || "—") + " / " + (m.dept || "—");
  $("#vStage").textContent = m.stage || "—";
  const el = $("#delHint");
  if(el) el.textContent = "";
}

function renderTrip(){
  const t = ST.data.trip || {};
  $("#depDate").value = t.dep_date || "";
  $("#depTime").value = t.dep_time || "09:00";
  $("#arrDate").value = t.arr_date || "";
  $("#arrTime").value = t.arr_time || "18:00";
  $("#fromWhere").value = t.from_where || "";
  $("#toWhere").value = t.to_where || "";
  const s = ST.data.summary;
  const meal = s.meal || {};
  $("#kDays").textContent = (s.days || 0) + " 天";
  $("#kDep").textContent = meal.depart == null ? "手动" : "¥" + meal.depart;
  $("#kMeal").textContent = money(meal.amount || 0);
  $("#mealOverride").value = (t.meal_override === null || t.meal_override === undefined) ? "" : t.meal_override;
  $("#mealHint").textContent = meal.auto
    ? `自动：出发 ¥${meal.depart} + 中间 ${Math.max(0,(meal.days||1)-2)} 天 × 100 + 回程 ¥${meal.return}`
    : "已手动覆盖，清空即回到自动";
}

function renderRows(){
  const tb = $("#rows");
  const items = ST.data.items || [];
  const meal = (ST.data.summary || {}).meal || {};
  const rows = [];
  rows.push(`<tr class="locked">
    <td></td>
    <td class="seq">—</td>
    <td>${esc((ST.data.trip||{}).dep_date||"-")}</td>
    <td><span class="cat meal">误餐费</span></td>
    <td class="num">${num(meal.amount||0)}</td>
    <td>0</td>
    <td class="thumb"><div class="no">无</div></td>
    <td class="memo">餐补（自动计算${meal.auto?"":" · 手动覆盖"}）</td>
    <td></td></tr>`);

  if(!items.length){
    rows.push('<tr><td colspan="9" class="empty">还没有记录。粘一张截图试试。</td></tr>');
  }
  items.forEach((it, i) => {
    const thumb = it.thumb
      ? `<img src="/api/projects/${encodeURIComponent(ST.id)}/thumb/${esc(it.sha)}" data-full="/api/projects/${encodeURIComponent(ST.id)}/file/${esc(it.sha)}" alt="">`
      : '<div class="no">' + (it.ext === "pdf" ? "PDF" : "无") + '</div>';
    const picked = ST.picked.has(it.id) ? "checked" : "";
    rows.push(`<tr data-id="${it.id}">
      <td><input type="checkbox" class="pick" data-pick="${it.id}" ${picked}></td>
      <td class="seq">${i+1}</td>
      <td><input class="small" style="width:112px" type="date" value="${esc(it.date||"")}" data-f="date"></td>
      <td><div class="catwrap">
        <select data-f="cat">${CATS.map(c=>
          `<option value="${c.k}" ${c.k===it.cat?"selected":""}>${c.n}</option>`).join("")}</select>
        ${subSelect(it.cat, it.name || "", 'data-f="name"')}
      </div></td>
      <td><input class="amt" value="${(Math.round((+it.amount||0)*100)/100).toFixed(2)}" data-f="amount"></td>
      <td><input class="small" value="${it.count||0}" data-f="count"></td>
      <td class="thumb">${thumb}</td>
      <td class="memo"><input value="${esc(it.memo||"")}" data-f="memo" style="height:26px;width:100%;font-size:12px"></td>
      <td><button class="x" data-del="${it.id}">×</button></td>
    </tr>`);
  });
  tb.innerHTML = rows.join("");

  tb.querySelectorAll("[data-pick]").forEach(cb=>{
    cb.onchange = () => {
      const id = +cb.dataset.pick;
      if(cb.checked) ST.picked.add(id); else ST.picked.delete(id);
      $("#btnMerge").textContent = ST.picked.size >= 2 ? `合并所选 (${ST.picked.size})` : "合并所选";
    };
  });
  $("#btnMerge").textContent = ST.picked.size >= 2 ? `合并所选 (${ST.picked.size})` : "合并所选";

  tb.querySelectorAll("tr[data-id]").forEach(tr=>{
    const id = +tr.dataset.id;
    tr.querySelectorAll("[data-f]").forEach(el=>{
      const commit = async () => {
        const f = el.dataset.f;
        let v = el.value;
        if(f === "amount" || f === "count") v = parseFloat(v) || 0;
        const body = {[f]: v};
        if(f === "cat") body.name = "";          // 换了大类，子类清空
        try{
          const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/items/${id}`, {
            method:"PATCH", headers:{"Content-Type":"application/json"},
            body: JSON.stringify(body)
          });
          ST.data = j.payload; renderRows(); renderSummary(); renderTrip();
        }catch(e){ toast("保存失败：" + e.message); }
      };
      el.addEventListener("change", commit);
      if(el.tagName === "INPUT" && el.type === "text") el.addEventListener("blur", commit);
    });
    const del = tr.querySelector("[data-del]");
    if(del) del.onclick = async () => {
      try{
        const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/items/${id}`, {method:"DELETE"});
        ST.data = j.payload; renderAll(); toast("已删除");
      }catch(e){ toast("删除失败：" + e.message); }
    };
  });

  tb.querySelectorAll("tr[data-id]").forEach(tr=>{
    const id = tr.dataset.id;
    const row = (ST.data.items || []).find(x => String(x.id) === String(id));
    const img = tr.querySelector("td.thumb img");
    if(img && row) img.onclick = () => openItemShots(row);
  });
}

function renderSummary(){
  const s = ST.data.summary || {cats:{}, total:0, count:0};
  $("#sum").innerHTML = CATS.map(c=>{
    const v = (s.cats||{})[c.k] || {amount:0,count:0,n:0};
    const sub = c.k === "meal" ? "餐补 · 0 张"
              : c.k === "hotel" ? ((v.n||0) + " 天 / " + (v.count||0) + " 张")
              : ((v.n||0) + " 笔 / " + (v.count||0) + " 张");
    return `<div class="sumbox ${v.amount?"":"zero"}"><span>${c.n}</span><b>${num(v.amount)}</b><em>${sub}</em></div>`;
  }).join("");
  $("#total").textContent = money(s.total);
  $("#totalCount").textContent = s.count || 0;
  $("#totalRows").textContent = s.rows || 0;
  $("#sumRight").textContent = `共 ${CATS.filter(c=>((s.cats||{})[c.k]||{}).amount).length} 类 · ${s.days||0} 天`;
  $("#vTotal").textContent = money(s.total);
  $("#vRows").textContent = (s.rows || 0) + " 笔";
  $("#vInvoice").textContent = (ST.data.invoice_count || 0) + " 张";
  $("#vShot").textContent = Math.max(0, (ST.data.file_count || 0) - (ST.data.invoice_count || 0)) + " 张";
  $("#vUpper").textContent = capitalize(s.total || 0);
  const m = ST.data.meta || {};
  $("#stat").textContent = `${m.name||""} · ${money(s.total)} · ${(ST.data.items||[]).length} 条记录`;
  const fi = $("#fileInfo");
  if(fi) fi.textContent = `附件 ${ST.data.file_count||0} 个（其中发票 ${ST.data.invoice_count||0} 张）· 记录 ${(ST.data.items||[]).length} 条`;
}

function capitalize(v){
  const d=["零","壹","贰","叁","肆","伍","陆","柒","捌","玖"], u=["","拾","佰","仟"];
  const n=Math.round((+v||0)*100);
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

/* ------------------------------------------------------------- 候选笔 */
function pendingEmpty(){
  return !ST.pending || (!ST.pending.items.length && !ST.pending.files.length);
}

function renderPending(){
  const p = ST.pending;
  if(pendingEmpty()){
    $("#pv").classList.remove("on");
    $("#cands").classList.remove("on");
    $("#capWarn").classList.remove("on");
    $("#layoutTag").textContent = "原件冷存";
    $("#queueTip").textContent = "";
    $("#strip").innerHTML = "";
    return;
  }
  $("#pv").classList.add("on");
  const base = `/api/projects/${encodeURIComponent(ST.id)}`;

  /* 已上传文件排成缩略图条，每张带"识别出几笔"的角标 */
  const counts = {};
  p.items.forEach(it => { counts[it.sha] = (counts[it.sha] || 0) + 1; });
  const pdfIcon = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="90"><rect width="60" height="90" rx="6" fill="#eef2f7"/>' +
    '<rect x="12" y="26" width="36" height="38" rx="3" fill="#fff" stroke="#c7d0dd"/>' +
    '<text x="30" y="50" font-size="12" font-family="Arial" text-anchor="middle" fill="#8a94a6">PDF</text></svg>');
  $("#strip").innerHTML = p.files.map((f, idx) => {
    const n = counts[f.sha] || 0;
    const isInv = f.kind === "invoice";
    const badge = isInv ? "票" : n;
    const cls = isInv ? "inv" : (n ? "" : "zero");
    return `<div class="it">
      <img src="${f.thumb ? base + "/thumb/" + f.sha : pdfIcon}" data-full="${base}/file/${f.sha}" alt="">
      <span class="badge ${cls}">${badge}</span>
      <button class="del" data-del-file="${idx}" title="移除这张">×</button>
      <div class="nm">${esc(f.label || f.name || f.layout || "")}</div>
    </div>`;
  }).join("");
  $("#strip").querySelectorAll("img").forEach(img=>{
    img.onclick = () => openMask([img.dataset.full], 0);
  });
  $("#strip").querySelectorAll("[data-del-file]").forEach(btn=>{
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const idx = +btn.dataset.delFile;
      const gone = ST.pending.files[idx];
      try{
        await api(`/api/projects/${encodeURIComponent(ST.id)}/file/${gone.sha}`, {method:"DELETE"});
      }catch(e){
        toast(e.message);          // 已入账的删不掉，提示去流水里删
        return;
      }
      ST.pending.files.splice(idx, 1);
      ST.pending.items = ST.pending.items.filter(it => it.sha !== gone.sha);
      renderPending();
      toast("已移除这张");
    };
  });

  const nFiles = p.files.length;
  const nInv = p.files.filter(f => f.kind === "invoice").length;
  $("#pvName").textContent = nFiles > 1 ? `${nFiles} 张已上传` : (p.files[0].name || "截图");
  if(!p.items.length && nInv === nFiles){
    $("#pvSize").textContent = nInv + " 张发票已存档，不单独记一笔";
  } else {
    $("#pvSize").textContent = p.items.length
      ? `识别出 ${p.items.length} 笔，改完点"入账"${nInv ? ` · 另有 ${nInv} 张发票存档` : ""}`
      : "还没抽出金额";
  }
  const layouts = [...new Set(p.files.map(f => f.layout).filter(Boolean))];
  $("#pvLayout").textContent = layouts.join(" · ") || "已上传";
  $("#layoutTag").textContent = layouts[0] || "";

  /* 只传了发票：没有可入账的项，按钮改成"已存档"，别让人白点 */
  const btn = $("#btnCommit");
  if(!p.items.length && p.files.length){
    btn.textContent = `发票已存档（${p.files.length} 张）`;
    btn.disabled = true;
  } else {
    btn.textContent = "入账（选中项）";
    btn.disabled = false;
  }

  if(!p.items.length){ $("#cands").classList.remove("on"); return; }
  $("#cands").classList.add("on");
  const checked = p.items.filter(i=>i.on).length;
  $("#candTitle").textContent = `待确认 ${p.items.length} 笔`;
  $("#candSub").textContent = `已选 ${checked} 笔`;
  const fileOf = sha => (p.files || []).find(f => f.sha === sha) || {};
  $("#candCards").innerHTML = p.items.map((it, i)=>{
    const f = fileOf(it.sha);
    const thumb = f.thumb ? base + "/thumb/" + it.sha : pdfIcon;
    const full = it.sha ? base + "/file/" + it.sha : "";
    const tag = it.dup ? '<span class="duptag">重复?</span>'
      : (it.manual ? '<span class="duptag" style="color:#8a5a00;border-color:#f3d6a4;background:#fff6e8">手填</span>' : "");
    return `<div class="ccard ${it.on?"":"off"}" data-i="${i}">
      <div class="chd">
        <input type="checkbox" data-i="${i}" ${it.on?"checked":""}>
        <img class="cthumb" src="${thumb}" ${full?`data-full="${full}"`:""} alt="">
        <div class="cmeta">
          <b>${esc(f.name || (it.sha ? "截图" : "手填"))}</b>
          <span>${esc(f.layout || "")}</span>
        </div>
        ${tag}
        <button class="cdel" data-del="${i}" title="移除这笔">×</button>
      </div>
      <div class="crow">
        <label>日期<input class="dt" type="date" value="${esc(it.date||"")}" data-i="${i}" data-f="date"></label>
        <label>类别<select data-i="${i}" data-f="cat">${CATS.map(c=>
          `<option value="${c.k}" ${c.k===it.cat?"selected":""}>${c.n}</option>`).join("")}</select></label>
        <label>子类${subSelect(it.cat, it.name || "", `data-i="${i}" data-f="name"`)}</label>
        <label>金额<input class="amt ${(+it.amount||0)<=0?"zero":""}" value="${(+it.amount||0).toFixed(2)}" data-i="${i}" data-f="amount"></label>
        <label>张数<input class="small" value="${it.count||1}" data-i="${i}" data-f="count"></label>
        <label class="wide">摘要<input class="mm2" value="${esc(it.memo||"")}" data-i="${i}" data-f="memo" placeholder="说明"></label>
      </div>
    </div>`;
  }).join("");

  $("#candCards").querySelectorAll("img[data-full]").forEach(img=>{
    img.onclick = () => openMask([img.dataset.full], 0);
  });
  $("#candCards").querySelectorAll("[data-del]").forEach(btn=>{
    btn.onclick = () => {
      const i = +btn.dataset.del;
      const gone = p.items[i];
      p.items.splice(i, 1);
      if(gone && gone.sha){ p.files = (p.files || []).filter(f => f.sha !== gone.sha); }
      renderPending();
    };
  });

  $("#candCards").querySelectorAll("input,select").forEach(el=>{
    const i = +el.dataset.i;
    const it = p.items[i];
    if(el.type === "checkbox"){
      el.onchange = () => { it.on = el.checked; renderPending(); };
      return;
    }
    const f = el.dataset.f;
    if(f === "cat"){
      el.onchange = () => { it.cat = el.value; it.name = ""; renderPending(); };
      return;
    }
    const upd = () => {
      if(f === "amount" || f === "count") it[f] = parseFloat(el.value) || 0;
      else it[f] = el.value;
      if(el.classList.contains("amt")) el.classList.toggle("zero", (+it.amount||0) <= 0);
      checkCap();
    };
    el.addEventListener("input", upd);
    el.addEventListener("change", upd);
  });
  checkCap();
}

function checkCap(){
  const p = ST.pending; const w = $("#capWarn");
  w.classList.remove("on");
  if(!p || !p.items) return;
  const over = p.items.filter(i=>i.on && i.cat === "hotel" && (+i.amount||0) > HOTEL_CAP);
  if(over.length){
    w.classList.add("on");
    w.innerHTML = `住宿 <b>单日封顶 ¥${HOTEL_CAP}</b>：` +
      over.map(i=>`¥${num(i.amount)} → <b>¥${HOTEL_CAP}</b>`).join("、") +
      `。同日多笔会先合并再封顶，超出部分不入表。`;
  }
}

/* --------------------------------------------------------------- 上传 */
let uploading = false;

async function uploadOne(file, kind){
  const fd = new FormData();
  fd.append("file", file, file.name || "paste.png");
  fd.append("kind", kind || "shot");
  const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/upload`, {method:"POST", body: fd});
  if(!ST.pending) ST.pending = { items:[], files:[] };
  (j.items || []).forEach(it => ST.pending.items.push({
    ...it, on: !it.dup, sha: j.sha, src: j.name, kind: j.kind || kind || "shot"
  }));
  ST.pending.files.push({ sha: j.sha, name: j.name, layout: j.layout_name,
                          thumb: j.thumb, kind: j.kind || kind || "shot" });
  if(j.note) toast(j.note);
  renderPending();
}

async function uploadFiles(fileList, kind){
  const files = [...fileList].filter(Boolean);
  if(!files.length || !ST.id) { if(!ST.id) toast("先选项目"); return; }
  if(uploading){ toast("还在处理上一批，稍等"); return; }
  uploading = true;
  try{
    for(let i = 0; i < files.length; i++){
      $("#queueTip").textContent = files.length > 1 ? `识别中 ${i+1}/${files.length}…` : "识别中…";
      $("#layoutTag").textContent = "识别中…";
      try{
        await uploadOne(files[i], kind);
      }catch(e){
        toast(`第 ${i+1} 张失败：${e.message}`);
      }
    }
  } finally {
    uploading = false;
    $("#queueTip").textContent = "";
  }
  refreshProjectList();
}

async function commitPending(){
  const p = ST.pending;
  if(!p || !p.items.length){ toast("没有可入账的项"); return; }
  const picked = p.items.filter(i=>i.on);
  if(!picked.length){ toast("没有勾选任何一笔"); return; }
  const zero = picked.filter(i => (+i.amount || 0) <= 0);
  if(zero.length){
    toast(`有 ${zero.length} 笔金额还是 0，先填上再入账`);
    return;
  }
  const payload = picked.map(it=>({
    date: it.date, cat: it.cat, name: it.name || "",
    amount: (it.cat === "hotel" ? Math.min(+it.amount||0, HOTEL_CAP) : (+it.amount||0)),
    amount_ocr: it.amount, count: +it.count||1,
    memo: it.memo || "", sha: it.sha || p.sha || "", dedupe: it.dedupe || "",
    kind: it.kind || "shot"
  }));
  try{
    const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/items`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({items: payload})
    });
    ST.data = j.payload; ST.pending = null;
    renderPending(); renderAll();
    toast(j.skipped ? `已入账 ${payload.length - j.skipped} 笔，跳过 ${j.skipped} 笔重复`
                    : `已入账 ${payload.length} 笔`);
    refreshProjectList();
  }catch(e){ toast("入账失败：" + e.message); }
}

async function refreshProjectList(){
  try{
    const j = await api("/api/projects");
    const cur = ST.id;
    $("#projSel").innerHTML = j.projects.map(p =>
      `<option value="${esc(p.id)}">${esc(p.meta.name||p.id)} · ${money(p.total)}</option>`).join("");
    $("#projSel").value = cur;
  }catch(e){}
}

/* --------------------------------------------------------------- events */
try {
$("#projSel").onchange = e => openProject(e.target.value);
$("#btnNew").onclick = () => { $("#dlgNew").classList.add("on"); $("#nName").focus(); };

async function saveBlobResponse(r, fallback){
  if(!r.ok){
    const j = await r.json().catch(()=>({}));
    throw new Error(j.error || ("HTTP " + r.status));
  }
  const blob = await r.blob();
  const cd = r.headers.get("Content-Disposition") || "";
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd) || /filename="?([^";]+)"?/.exec(cd);
  const name = m ? decodeURIComponent(m[1]) : fallback;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
  return name;
}

$("#btnPack").onclick = async () => {
  if(!ST.id) return;
  $("#btnPack").disabled = true;
  showBusy("正在打包项目数据…");
  try{
    const r = await fetch(`/api/projects/${encodeURIComponent(ST.id)}/package`, {method:"POST"});
    const name = await saveBlobResponse(r, "数据包.zip");
    toast("已导出：" + name);
  }catch(e){ toast("打包失败：" + e.message); }
  finally{ $("#btnPack").disabled = false; hideBusy(); }
};

$("#btnDelete").onclick = async () => {
  if(!ST.id) return;
  const name = (ST.data.meta || {}).name || ST.id;
  if(!confirm(`删除项目「${name}」？\n账本、原始票据、已导出的表格会一起消失。`)) return;
  if(!confirm(`再确认一次：\n「${name}」删除后无法恢复，确定删？`)) return;
  try{
    const r = await fetch(`/api/projects/${encodeURIComponent(ST.id)}`, {method:"DELETE"});
    const j = await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    toast("已删除");
    ST.id = null; ST.data = null; ST.pending = null;
    await loadProjects();
    if(!ST.id){
      $("#wrap").style.display = "none";
      $("#stat").textContent = "还没有项目";
    }
  }catch(e){ toast("删除失败：" + e.message); }
};
$("#nCancel").onclick = () => $("#dlgNew").classList.remove("on");
$("#nOk").onclick = createProject;

["pName","pCostDept","pDept","pPerson","pTask"].forEach(id=>{
  const el = $("#"+id);
  el.addEventListener("change", async ()=>{
    const map = {pName:"name",pCostDept:"cost_dept",pDept:"dept",pPerson:"person",pTask:"task"};
    let value = el.value;
    if(id === "pTask" && value.trim() === (ST.data.meta.name || "").trim()) value = "";
    try{
      const j = await api(`/api/projects/${encodeURIComponent(ST.id)}`, {
        method:"PATCH", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({[map[id]]: value})
      });
      ST.data = j.payload; renderParams(); refreshProjectList();
    }catch(e){ toast("保存失败：" + e.message); }
  });
});
$("#pStage").onchange = async e => {
  const j = await api(`/api/projects/${encodeURIComponent(ST.id)}`, {
    method:"PATCH", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({stage: e.target.value})
  });
  ST.data = j.payload; renderParams();
};

["depDate","depTime","arrDate","arrTime","fromWhere","toWhere","mealOverride"].forEach(id=>{
  $("#"+id).addEventListener("change", async ()=>{
    const map = {depDate:"dep_date",depTime:"dep_time",arrDate:"arr_date",arrTime:"arr_time",
                 fromWhere:"from_where",toWhere:"to_where",mealOverride:"meal_override"};
    const v = $("#"+id).value;
    const body = {};
    body[map[id]] = (id === "mealOverride" && v === "") ? null : v;
    try{
      const t = ST.data.trip;
      const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/trip/${t.id}`, {
        method:"PUT", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body)
      });
      ST.data = j.payload; renderAll();
    }catch(e){ toast("保存失败：" + e.message); }
  });
});

$("#drop").onclick = () => $("#file").click();
$("#btnPick").onclick = () => $("#file").click();
$("#btnInvoice").onclick = () => $("#invoice").click();
$("#btnCamera").onclick = () => $("#camera").click();
$("#file").onchange = e => { uploadFiles(e.target.files, "shot"); e.target.value = ""; };
$("#invoice").onchange = e => { uploadFiles(e.target.files, "invoice"); e.target.value = ""; };
$("#camera").onchange = e => { uploadFiles(e.target.files, "shot"); e.target.value = ""; };
["dragenter","dragover"].forEach(ev=>$("#drop").addEventListener(ev, e=>{e.preventDefault();$("#drop").classList.add("over");}));
["dragleave","drop"].forEach(ev=>$("#drop").addEventListener(ev, e=>{e.preventDefault();$("#drop").classList.remove("over");}));
$("#drop").addEventListener("drop", e=>{ uploadFiles(e.dataTransfer.files); });
document.addEventListener("paste", e=>{
  const files = [];
  for(const it of (e.clipboardData || {}).items || []){
    if(it.kind === "file" && it.type.startsWith("image/")) files.push(it.getAsFile());
  }
  if(files.length){ uploadFiles(files); e.preventDefault(); }
});
$("#pvClear").onclick = () => { ST.pending = null; renderPending(); };
$("#mask").onclick = () => $("#mask").classList.remove("on");
$("#btnCommit").onclick = commitPending;

$("#btnMerge").onclick = async () => {
  const ids = [...ST.picked];
  if(ids.length < 2){ toast("先在流水里勾选两笔以上，再点合并"); return; }
  if(!confirm(`把选中的 ${ids.length} 笔并成一笔？\n金额相加、张数相加，说明拼在一起。`)) return;
  try{
    const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/merge`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ids})
    });
    ST.data = j.payload; ST.picked.clear(); renderAll();
    toast(`已合并 ${ids.length} 笔`);
  }catch(e){ toast("合并失败：" + e.message); }
};

$("#btnManual").onclick = async () => {
  const body = { items: [{ date: (ST.data.trip||{}).dep_date || new Date().toISOString().slice(0,10),
                           cat: "other", amount: 0, count: 1, memo: "手工补录" }] };
  try{
    const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/items`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body)
    });
    ST.data = j.payload; renderAll(); toast("已加一行，改金额即可");
  }catch(e){ toast("失败：" + e.message); }
};

$("#btnBuild").onclick = async () => {
  if(!ST.id) return;
  $("#btnBuild").disabled = true;
  showBusy("正在生成 Excel 台账…");
  try{
    const j = await api(`/api/projects/${encodeURIComponent(ST.id)}/build`, {method:"POST"});
    toast("已生成：" + j.name);
    window.open(`/api/projects/${encodeURIComponent(ST.id)}/download/${encodeURIComponent(j.name)}`, "_self");
  }catch(e){ toast("生成失败：" + e.message); }
  finally{ $("#btnBuild").disabled = false; hideBusy(); }
};

$("#btnPdf").onclick = async () => {
  if(!ST.id) return;
  showBusy("正在合成 A5 票据…");
  try{
    const r = await fetch(`/api/projects/${encodeURIComponent(ST.id)}/pdf`, {method:"POST"});
    const name = await saveBlobResponse(r, "票据A5.pdf");
    toast("已导出：" + name);
  }catch(e){ toast("导出失败：" + e.message); }
  finally{ hideBusy(); }
};

$("#btnExport").onclick = async () => {
  if(!ST.id) return;
  $("#btnExport").disabled = true;
  showBusy("正在生成台账和票据 A5…");
  try{
    const r = await fetch(`/api/projects/${encodeURIComponent(ST.id)}/export`, {method:"POST"});
    if(!r.ok){ const j = await r.json().catch(()=>({})); throw new Error(j.error || ("HTTP " + r.status)); }
    const blob = await r.blob();
    const cd = r.headers.get("Content-Disposition") || "";
    const m = /filename\*=UTF-8''([^;]+)/.exec(cd) || /filename="?([^";]+)"?/.exec(cd);
    const name = m ? decodeURIComponent(m[1]) : "报销包.zip";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
    toast("已导出：" + name);
  }catch(e){ toast("导出失败：" + e.message); }
  finally{ $("#btnExport").disabled = false; hideBusy(); }
};

} catch (err) {
  console.error("事件绑定失败", err);
  const el = document.getElementById("stat");
  if (el) el.textContent = "界面初始化异常：" + err.message;
}

/* ---------------------------------------------------------------- 分栏拖拽 */
(function(){
  const sp = document.getElementById("splitter");
  if(!sp) return;
  const saved = localStorage.getItem("leftW");
  if(saved) document.documentElement.style.setProperty("--left", saved + "px");
  let dragging = false;
  sp.addEventListener("mousedown", e => {
    dragging = true; sp.classList.add("on");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });
  window.addEventListener("mousemove", e => {
    if(!dragging) return;
    const wrap = document.querySelector(".wrap");
    const rect = wrap.getBoundingClientRect();
    let left = e.clientX - rect.left;
    left = Math.max(320, Math.min(left, rect.width - 380));
    document.documentElement.style.setProperty("--left", left + "px");
  });
  window.addEventListener("mouseup", () => {
    if(!dragging) return;
    dragging = false; sp.classList.remove("on");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const v = getComputedStyle(document.documentElement).getPropertyValue("--left").trim();
    if(v) localStorage.setItem("leftW", parseInt(v, 10));
  });
  sp.addEventListener("dblclick", () => {          // 双击复位
    document.documentElement.style.setProperty("--left", "420px");
    localStorage.removeItem("leftW");
  });
})();

/* ---------------------------------------------------------------- boot */
loadOptions()
  .then(() => loadProjects())
  .catch(e => {
    $("#stat").textContent = "加载失败：" + e.message;
    toast("加载失败：" + e.message);
  });

/* 手机扫码地址（电脑上才有意义，手机端这块被 CSS 隐藏） */
api("/api/net").then(j => {
  const el = $("#lanUrl");
  if(el) el.textContent = `http://${j.ip}:${j.port}`;
  /* 服务启动后第一次打开页面才自动弹并倒计时；之后手动点「使用说明」不强制 */
  if(j.first){ try{ showAbout(true); }catch(e){} }
}).catch(()=>{});

/* PWA：注册 service worker，装到主屏后可以全屏启动 */
if("serviceWorker" in navigator){
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(()=>{});
  });
}

/* ---------------------------------------------------------------- 使用说明 */
let aboutTimer = null;
function showAbout(first){
  const dlg = $("#dlgAbout"); if(!dlg) return;
  dlg.classList.add("on");
  const tip = $("#aboutFirstTip"); if(tip) tip.hidden = !first;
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
  const dlg = $("#dlgAbout"); if(dlg) dlg.classList.remove("on");
  if(aboutTimer){ clearInterval(aboutTimer); aboutTimer = null; }
}
const aboutBtn = $("#btnAbout");
if(aboutBtn) aboutBtn.onclick = () => showAbout(false);
const aboutCloseBtn = $("#aboutClose");
if(aboutCloseBtn) aboutCloseBtn.onclick = () => { if(!aboutCloseBtn.disabled) closeAbout(); };
document.querySelectorAll(".ab-tab").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".ab-tab").forEach(b => b.classList.toggle("on", b === btn));
    const tab = btn.dataset.tab;
    const g = $("#paneGuide"), l = $("#paneLog");
    if(g) g.hidden = tab !== "guide";
    if(l) l.hidden = tab !== "log";
  };
});

/* ------------------------------------------------------------ 项目已存发票 */
function renderProjectInvoices(){
  const box = $("#projInvList"), cnt = $("#projInvCount");
  if(!box) return;
  const base = `/api/projects/${encodeURIComponent(ST.id)}`;
  const files = ((ST.data && ST.data.files) || []).filter(f => f.kind === "invoice");
  if(cnt) cnt.textContent = files.length;
  const pdfIcon = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="90"><rect width="60" height="90" rx="6" fill="#eef2f7"/>' +
    '<text x="30" y="50" font-size="12" font-family="Arial" text-anchor="middle" fill="#8a94a6">PDF</text></svg>');
  box.innerHTML = files.map(f => `<div class="it">
      <img src="${f.thumb ? base + "/thumb/" + f.sha : pdfIcon}" data-full="${base}/file/${f.sha}" alt="">
      <button class="del" data-del-inv="${f.sha}" title="删除这张发票">×</button>
      <div class="nm">${esc(f.label || f.name || "发票")}</div>
    </div>`).join("") || '<div class="note" style="padding:4px 2px">本项目还没有发票</div>';
  box.querySelectorAll("img").forEach(img => {
    img.onclick = () => openMask([img.dataset.full], 0);
  });
  box.querySelectorAll("[data-del-inv]").forEach(btn => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      if(!confirm("删除这张发票？删除后导出不会再包含它。")) return;
      try{
        await api(`/api/projects/${encodeURIComponent(ST.id)}/file/${btn.dataset.delInv}`, {method:"DELETE"});
        await openProject(ST.id);
        toast("已删除发票");
      }catch(e){ toast(e.message); }
    };
  });
}

/* ------------------------------------------------------------ 处理中遮罩 */
function showBusy(text){
  const box = $("#busy"); if(!box) return;
  const t = $("#busyText"); if(t) t.textContent = text || "处理中…";
  box.hidden = false;
}
function hideBusy(){
  const box = $("#busy"); if(box) box.hidden = true;
}

/* ------------------------------------------------------------ 关闭按钮 / JSON */
const newX = $("#newCloseX");
if(newX) newX.onclick = () => $("#dlgNew").classList.remove("on");
const maskX = $("#maskClose");
if(maskX) maskX.onclick = () => closeMask();
const jsonBtn = $("#btnJson");
if(jsonBtn) jsonBtn.onclick = () => {
  if(!ST.id) return;
  window.open(`/api/projects/${encodeURIComponent(ST.id)}/json`, "_self");
};

/* ------------------------------------------------------------ 大图翻页 */
let maskList = [], maskIdx = 0;
function openMask(urls, idx){
  maskList = (urls || []).filter(Boolean);
  if(!maskList.length) return;
  maskIdx = Math.max(0, Math.min(idx || 0, maskList.length - 1));
  showMask();
  $("#mask").classList.add("on");
}
function showMask(){
  const img = $("#maskImg"); if(img) img.src = maskList[maskIdx] || "";
  const n = maskList.length;
  const cnt = $("#maskCount"); if(cnt) cnt.textContent = n > 1 ? `${maskIdx + 1} / ${n}` : "";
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
  maskList = [];
}
function openItemShots(it){
  const base = `/api/projects/${encodeURIComponent(ST.id)}`;
  const shas = [...new Set([it.sha, ...(it.shas || [])].filter(Boolean))];
  if(!shas.length) return;
  openMask(shas.map(s => `${base}/file/${s}`), 0);
}
const mPrev = $("#maskPrev");
if(mPrev) mPrev.onclick = e => { e.stopPropagation(); maskStep(-1); };
const mNext = $("#maskNext");
if(mNext) mNext.onclick = e => { e.stopPropagation(); maskStep(1); };


/* ------------------------------------------------------------ 网页心跳：关掉页面后服务端自动退出 */
(function(){
  const beat = () => { fetch("/api/ping").catch(()=>{}); };
  beat();
  setInterval(beat, 15000);
})();
