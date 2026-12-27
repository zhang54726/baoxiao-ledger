/* ============================================================
   差旅报销台账 · 导出模块（浏览器 / node 通用） v1.1.0
   - buildWorkbook(templateArrayBuffer, project, items, files) -> Uint8Array(xlsx)
   - buildPdf(files) -> { data, pages, count }
   依赖：全局 ExcelJS（浏览器里用 lib/exceljs.min.js，node 里 require）

   v1.1.0 计算口径：
   1) 样表按「类别顺序、一笔一行」写，不再让不同类别挤在同一行；
   2) 报销明细与样表同源：住宿按天合并封顶、餐补补一行，
      明细合计 = 样表 AI39 = 报销单 J15 = F15 大写；
   3) 写之前清空 B7:G7，模板示例行程不会残留；
   4) 截图页按 A5 竖版两行多列排版，图片等比缩放，张数少时自动放大。
   ============================================================ */
(function (root) {
  "use strict";

  const CATS = [
    { k: "rail", n: "城际交通费" }, { k: "hotel", n: "住宿费" },
    { k: "meal", n: "误餐费" }, { k: "car", n: "汽车费用" },
    { k: "ent", n: "招待费" }, { k: "mat", n: "项目材料" },
    { k: "exp", n: "快递费" }, { k: "other", n: "其他费用" }
  ];
  const CATNAME = Object.fromEntries(CATS.map(c => [c.k, c.n]));
  const HOTEL_CAP = 200;
  const MIN_ROWS = 6;
  const MAX_ROWS = 32;                  // 模板 7..38 行
  const DEP_TIERS = [[600, 100], [840, 80], [1440, 40]];
  const RET_TIERS = [[600, 20], [840, 60], [1440, 100]];

  const SAMPLE = "样表（填写部分）";
  const FORM = "出差报销单（自动生成）";
  const DETAIL = "报销明细";
  const ATTACH = "发票及截图";

  const MM2PX = 96 / 25.4;              // 96dpi
  const MM2PT = 72 / 25.4;

  /* ---------------------------------------------------------- 小工具 */
  const r2 = v => Math.round((+v || 0) * 100) / 100;
  const toMin = t => { const [h, m] = String(t || "09:00").split(":").map(Number); return (h || 0) * 60 + (m || 0); };
  const tier = (tb, min) => { for (const [lim, v] of tb) if (min < lim) return v; return tb[tb.length - 1][1]; };
  const daysBetween = (a, b) => {
    const d1 = new Date(a + "T00:00:00"), d2 = new Date(b + "T00:00:00");
    if (isNaN(d1) || isNaN(d2)) return 1;
    return Math.max(1, Math.round((d2 - d1) / 86400000) + 1);
  };
  const hhmm = v => { const [h, m] = String(v || "").split(":").map(Number); return (h || 0) * 100 + (m || 0); };
  const dateObj = s => {                    // UTC 零点，避免时区把日期推前一天
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  };
  const colLetter = s => { let n = 0; for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 64); return n; };

  function tripOf(p) {
    const t = (p && p.trip) || {};
    const days = daysBetween(t.dep_date, t.arr_date);
    const dep = tier(DEP_TIERS, toMin(t.dep_time));
    const ret = tier(RET_TIERS, toMin(t.arr_time || "18:00"));
    const auto = days <= 1 ? Math.max(dep, ret) : dep + (days - 2) * 100 + ret;
    const manual = t.meal_override;
    const isManual = !(manual === null || manual === undefined || manual === "");
    return { days, dep, ret, amount: isManual ? (+manual || 0) : auto, isManual, raw: t };
  }

  function hotelDays(items) {
    const map = new Map();
    items.filter(i => i.cat === "hotel").forEach(i => {
      const d = i.date || "";
      const cur = map.get(d) || { date: d, raw: 0, count: 0 };
      cur.raw += +i.amount || 0;
      cur.count += +i.count || 0;
      map.set(d, cur);
    });
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
      .map(d => ({ ...d, capped: r2(Math.min(d.raw, HOTEL_CAP)) }));
  }

  function capitalize(v) {
    const d = "零壹贰叁肆伍陆柒捌玖", u = ["", "拾", "佰", "仟"];
    const n = Math.round((+v || 0) * 100);
    const yi = Math.floor(n / 1e10), wan = Math.floor(n / 1e6) % 10000, yuan = Math.floor(n / 100) % 10000;
    const jiao = Math.floor(n / 10) % 10, fen = n % 10;
    const seg = x => { let r = "", z = false; for (let i = 3; i >= 0; i--) { const dd = Math.floor(x / Math.pow(10, i)) % 10; if (dd === 0) { z = true; } else { if (z && r) r += "零"; r += d[dd] + u[i]; z = false; } } return r; };
    let s = "";
    if (yi) s += seg(yi) + "亿";
    if (wan) s += (s && wan < 1000 ? "零" : "") + seg(wan) + "万";
    if (yuan) s += (s && yuan < 1000 ? "零" : "") + seg(yuan);
    s = (s || "零") + "圆";
    if (jiao) s += d[jiao] + "角"; else if (fen) s += "零";
    if (fen) s += d[fen] + "分"; else if (!jiao) s += "整";
    return s;
  }

  function kindLabel(cat, memo) {
    const j = String(memo || "");
    if (cat === "rail" || cat === "car") {
      if (j.includes("顺风车")) return "顺风车";
      if (["打车", "滴滴", "网约", "出租车"].some(w => j.includes(w))) return "打车费";
      return cat === "rail" ? "高铁" : "汽车费用";
    }
    return { exp: "快递费", ent: "招待费", mat: "项目材料", hotel: "住宿费", meal: "餐补" }[cat] || "其他费用";
  }

  /* ------------------------------------------------------ 分桶：每个分类各占自己的列，从第 7 行往下排
     同一行可以同时有城际、住宿、餐补等不同列的数据；每列内部连续，不会因别的分类插行而空。
     ---------------------------------------------------------------- */
  function buildEntries(project, items) {
    const buckets = { rail: [], hotel: [], meal: [], car: [], ent: [], mat: [], exp: [], other: [] };
    const put = (cat, e) => buckets[cat].push(e);

    items.forEach(it => {
      if (it.cat === "hotel") return;
      const cat = buckets[it.cat] ? it.cat : "other";
      put(cat, {
        cat,
        amount: r2(+it.amount || 0),
        count: Math.max(0, +it.count || 0),
        label: (it.name || "").trim() || kindLabel(cat, it.memo),
        date: it.date || ""
      });
    });

    hotelDays(items).forEach(d => put("hotel", {
      cat: "hotel", amount: d.capped, count: d.count, label: "住宿", date: d.date, nights: 1
    }));

    const trip = tripOf(project);
    if (trip.amount) put("meal", {
      cat: "meal", amount: r2(trip.amount), count: 0, label: "一日三餐",
      date: (project.trip || {}).dep_date || "", nights: trip.days, isManual: trip.isManual
    });

  const order = ["rail", "hotel", "meal", "car", "ent", "mat", "exp", "other"];
    const entries = order.flatMap(k => buckets[k]);
    return { entries, buckets, hotelDays: hotelDays(items), trip };
  }

  /* ---------------- Excel 列宽：下限保护 + 按实际显示内容扩展（不缩小模板列宽） ---------------- */
  function visualLen(s){
    let n = 0;
    for(const ch of String(s)){
      const cp = ch.codePointAt(0);
      n += cp > 0xFF ? 2 : 1;
    }
    return n;
  }
  function formatDisplay(v, fmt){
    fmt = String(fmt || "General");
    if(v instanceof Date){
      if(/[ymd]/i.test(fmt)) return "12-31-26";      // mm-dd-yy，8 个字符
      return v.toLocaleString();
    }
    if(typeof v === "number" && isFinite(v)){
      if(fmt.indexOf('##":"##') >= 0){
        const n = Math.round(v);
        return String(Math.floor(n / 100)).padStart(2,"0") + ":" + String(n % 100).padStart(2,"0");
      }
      const dec = /0\.00/.test(fmt) ? 2 : (/0\.0/.test(fmt) ? 1 : 0);
      let s = Math.abs(v).toFixed(dec);
      if(/#,##|,##/.test(fmt)){
        const parts = s.split(".");
        parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        s = parts.join(".");
      }
      return (v < 0 ? "-" : "") + s;
    }
    return String(v);
  }
  function autoFitColumns(ws, firstRow, lastRow, firstCol, lastCol, mins, cap){
    mins = mins || {};
    cap = cap || 24;
    for(let c = firstCol; c <= lastCol; c++){
      const col = ws.getColumn(c);
      if(col.hidden) continue;
      let target = Math.max(Number(col.width) || 0, +mins[c] || 0);
      for(let r = firstRow; r <= lastRow; r++){
        const cell = ws.getCell(r, c);
        const v = cell.value;
        if(v == null) continue;
        if(typeof v === "string" && v.charAt(0) === "=") continue;       // 模板/写入的公式在 Excel 里才求值
        if(typeof v === "object" && !(v instanceof Date) && v.formula) continue;
        if(typeof v === "object" && !(v instanceof Date) && v.result !== undefined) continue;
        const txt = formatDisplay(v, cell.numFmt);
        if(!txt) continue;
        const need = visualLen(txt) + 2.2;                               // 留出单元格左右内边距
        target = Math.max(target, Math.min(need, cap));
      }
      col.width = Math.ceil(target * 2) / 2;                            // 向上取 0.5 个字符宽
    }
  }

  /* ------------------------------------------------------------ Excel */
  async function buildWorkbook(tplBuffer, project, items, files) {
    const ExcelJS = root.ExcelJS;
    if (!ExcelJS) throw new Error("ExcelJS 未加载");

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(tplBuffer);
    /* 模板里已经删掉「消费截图」「表1」；这里再防一次旧模板 */
    ["消费截图", "表1"].forEach(n => {
      const s = wb.getWorksheet(n);
      if(s){ try{ wb.removeWorksheet(s.id); }catch(e){} }
    });
    const ws = wb.getWorksheet(SAMPLE);
    const form = wb.getWorksheet(FORM);
    const detail = wb.getWorksheet(DETAIL);
    const attach = wb.getWorksheet(ATTACH);
    if(detail) detail.state = "hidden";

    const built = buildEntries(project, items);
    const catOrder = ["rail", "hotel", "meal", "car", "ent", "mat", "exp", "other"];
    const used = Math.min(Math.max(...catOrder.map(k => built.buckets[k].length), 0), MAX_ROWS);
    const overflow = catOrder.reduce((n, k) => n + Math.max(0, built.buckets[k].length - MAX_ROWS), 0);
    /* 只有实际写进表格的行参与合计与明细，避免超限时报销单合计和表内合计不一致 */
    const writtenEntries = catOrder.flatMap(k => built.buckets[k].slice(0, MAX_ROWS));
    const trip = built.trip;

    /* --- 列：全展开，按内容隐藏空类别，金额列保证显示得下 --- */
    const BLOCK_COLS = {
      rail: [8, 10], hotel: [11, 14], meal: [15, 19], car: [20, 22],
      ent: [23, 25], mat: [26, 28], exp: [29, 31], other: [32, 34]
    };
    const usedCats = new Set(catOrder.filter(k => built.buckets[k].length));
    const MONEY_COLS = new Set([9, 13, 18, 21, 24, 27, 30, 33]);
    /* 模板默认列宽偏窄（日期/合计等数值列容易显示 ######）：
       先给数值/日期/金额/合计列设安全下限，写完数据后再按实际内容向上微调。 */
    const SAMPLE_MIN = {2:11, 3:8.5, 5:11, 6:8.5, 9:14, 10:9, 13:14, 14:9, 15:10, 16:9, 18:14, 19:9,
      21:14, 22:9, 24:14, 25:9, 27:14, 28:9, 30:14, 31:9, 33:14, 34:9, 35:17};
    for (let c = 1; c <= 35; c++) {
      const col = ws.getColumn(c);
      col.hidden = false;
      const min = SAMPLE_MIN[c] || (MONEY_COLS.has(c) ? 14 : 7);
      if (!col.width || col.width < min) col.width = min;
    }
    Object.keys(BLOCK_COLS).forEach(cat => {
      if (usedCats.has(cat)) return;
      const [from, to] = BLOCK_COLS[cat];
      for (let c = from; c <= to; c++) ws.getColumn(c).hidden = true;
    });

    /* --- 参数区 BA1:BB5 --- */
    const params = [
      ["项目名称", project.name || ""],
      ["费用承担部门", project.cost_dept || ""],
      ["部门", project.dept || ""],
      ["姓名", project.person || ""],
      ["售前/售中/售后", project.stage || ""]
    ];
    params.forEach(([label, val], i) => {
      ws.getCell(i + 1, 53).value = label;   // BA1..BA5
      ws.getCell(i + 1, 54).value = val;     // BB1..BB5
    });
    ws.getColumn(53).width = 15;
    ws.getColumn(54).width = 30;

    ws.getCell("D2").value = { formula: "BB1" };
    ws.getCell("D3").value = { formula: "BB2" };
    ws.getCell("B2").value = { formula: "BB3" };
    ws.getCell("B3").value = { formula: "BB4" };
    ws.getCell("O2").value = { formula: "BB5" };
    ws.getCell("G2").value = (project.task || "").trim()
      ? project.task.trim() : { formula: "BB1" };

    /* --- 解除模板数据区的错误合并 --- */
    const merges = ws.model.merges ? ws.model.merges.slice() : [];
    merges.forEach(m => {
      const mm = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(m);
      if (!mm) return;
      const r1 = +mm[2], r2 = +mm[4];
      if (r1 >= 7 && r2 <= 38 && colLetter(mm[3]) <= 34) {
        try { ws.unMergeCells(m); } catch (e) { }
      }
    });

    /* --- 清空 7~38 行（含 A 列序号和 B7:G7 示例行程） --- */
    for (let r = 7; r <= 38; r++) {
      for (let c = 1; c <= 35; c++) ws.getCell(r, c).value = null;
    }

    /* --- 行程（第 7 行） --- */
    const t = trip.raw || {};
    if (dateObj(t.dep_date)) ws.getCell("B7").value = dateObj(t.dep_date);
    if (t.dep_time) ws.getCell("C7").value = hhmm(t.dep_time);
    if (t.from_where) ws.getCell("D7").value = t.from_where;
    if (dateObj(t.arr_date)) ws.getCell("E7").value = dateObj(t.arr_date);
    if (t.arr_time) ws.getCell("F7").value = hhmm(t.arr_time);
    if (t.to_where) ws.getCell("G7").value = t.to_where;

    /* --- 一笔一行写入 --- */
    const BLOCKS = {
      rail: [8, 9, 10], car: [20, 21, 22], ent: [23, 24, 25],
      mat: [26, 27, 28], exp: [29, 30, 31], other: [32, 33, 34]
    };
    /* --- 每个分类从第 7 行开始在自己的列里往下排；同一行可以有多个分类 --- */
    for (let i = 0; i < used; i++) {
      const row = 7 + i;
      ws.getCell(row, 1).value = i + 1;
      for (const cat of catOrder) {
        const e = built.buckets[cat][i];
        if (!e) continue;
        if (cat === "hotel") {
          ws.getCell(row, 11).value = e.nights || 1;
          ws.getCell(row, 12).value = HOTEL_CAP;
          ws.getCell(row, 13).value = e.amount || null;
          ws.getCell(row, 14).value = e.count || null;
        } else if (cat === "meal") {
          ws.getCell(row, 15).value = "一日三餐";
          ws.getCell(row, 16).value = e.nights || 1;
          ws.getCell(row, 17).value = r2(e.amount / Math.max(e.nights || 1, 1));
          ws.getCell(row, 18).value = e.amount || null;
          ws.getCell(row, 19).value = 0;
        } else {
          const [nc, ac, cc] = BLOCKS[cat] || BLOCKS.other;
          ws.getCell(row, nc).value = e.label || null;
          ws.getCell(row, ac).value = e.amount || null;
          ws.getCell(row, cc).value = e.count || null;
        }
      }
      ws.getCell(row, 35).value = {
        formula: `SUM(AG${row},AD${row},AA${row},X${row},U${row},R${row},M${row},I${row})`
      };
    }

    /* 写完数据后按实际显示长度扩列；公式列（合计行/AI列）由上面的固定下限兜底 */
    autoFitColumns(ws, 7, 38, 1, 35, SAMPLE_MIN, 24);

    /* --- 行显隐：至少 6 行 --- */
    const keep = Math.max(used, MIN_ROWS);
    for (let r = 7; r <= 38; r++) ws.getRow(r).hidden = r >= 7 + keep;

    /* --- 报销单 --- */
    if (form.getCell("I12").value === 0 || form.getCell("I12").value === "0" || form.getCell("I12").value == null) {
      form.getCell("I12").value = "项目材料";
    }
    const q = "'" + SAMPLE + "'";
    [["A7", "B7"], ["C7", "C7"], ["D7", "D7"], ["E7", "E7"], ["G7", "F7"], ["H7", "G7"]].forEach(([target, ref]) => {
      form.getCell(target).value = { formula: `IF(${q}!${ref}="","",${q}!${ref})` };
    });
    form.getCell("I16").value = (project.person || "").trim() || "手填";
    form.getCell("I17").value = "";
    const total = r2(writtenEntries.reduce((s, e) => s + (e.amount || 0), 0));
    form.getCell("F15").value = capitalize(total);
    /* 报销单是合并单元格版式：只放宽日期/金额/张数列，不按单格文字拉宽，避免破坏版式 */
    [[1,11], [5,11], [10,16], [11,10]].forEach(([c, min]) => {
      const col = form.getColumn(c);
      if (!col.width || col.width < min) col.width = min;
    });

    /* --- 报销明细：与样表同一批报销行 --- */
    for (let r = 4; r <= 43; r++) for (let c = 1; c <= 7; c++) detail.getCell(r, c).value = null;
    let dr = 4;
    writtenEntries.forEach((e, idx) => {
      detail.getCell(dr, 1).value = idx + 1;
      detail.getCell(dr, 2).value = CATNAME[e.cat] || e.cat;
      let memo = e.label || "";
      if (e.cat === "hotel") memo = `${e.date || ""} 住宿`.trim();
      else if (e.cat === "meal") memo = `餐补 ${e.nights || 1} 天（${e.isManual ? "手动覆盖" : "自动计算"}）`;
      else if (e.date) memo = `${e.date} ${memo}`.trim();
      detail.getCell(dr, 3).value = memo;
      detail.getCell(dr, 4).value = e.amount || 0;
      detail.getCell(dr, 5).value = project.name || "";
      dr++;
    });
    detail.getCell(dr, 2).value = "合计";
    detail.getCell(dr, 4).value = { formula: `SUM(D4:D${dr - 1})` };
    try{
      detail.pageSetup.printArea = `A1:E${dr}`;
      detail.pageSetup.orientation = "portrait";
      detail.pageSetup.fitToPage = true;
      detail.pageSetup.fitToWidth = 1;
      detail.pageSetup.fitToHeight = 0;
    }catch(e){}
    autoFitColumns(detail, 4, dr, 1, 5, {2:12, 4:14}, 26);

    /* --- 截图页：A5 竖版，两行多列，等比缩放 --- */
    attach._media = [];
    const COLS = 12;                    // 12 个小列，每列约 11.3mm = 136mm
    const ROW_MM = 97;                  // 每页 2 行 = 194mm（A5 高 210 - 上下各 5mm）
    const LAND_ROW_MM = 61;             // 横版行程单一行的高度（12 列宽 / 2.2）
    const COL_CHARS = 5.4;

    for (let c = 1; c <= COLS; c++) attach.getColumn(c).width = COL_CHARS;
    for (let r = 1; r <= 2000; r++) attach.getRow(r).height = ROW_MM * MM2PT;

    const shots = [];
    const seen = new Set();
    (files || []).forEach(f => {
      if (!f || !f.data || f.ext === "pdf") return;
      if (f.kind === "invoice") return;       // 发票走 A5 票据 PDF
      if (seen.has(f.sha)) return;
      seen.add(f.sha);
      shots.push(f);
    });

    /* 竖图（手机截图）和横图（行程单）分开排，避免被拉变形 */
    const isPortrait = f => (+(f.h || 2400)) >= (+(f.w || 1080));
    const portraits = shots.filter(isPortrait);
    const landscapes = shots.filter(f => !isPortrait(f));

    const layouts = [];
    if (portraits.length === 1) layouts.push({ kind: "one", items: portraits });
    else if (portraits.length === 2) layouts.push({ kind: "two", items: portraits });
    else {
      for (let i = 0; i < portraits.length; i += 6) {
        layouts.push({ kind: "grid", items: portraits.slice(i, i + 6) });
      }
    }
    for (let i = 0; i < landscapes.length; i += 2) {
      layouts.push({ kind: "land", items: landscapes.slice(i, i + 2) });
    }

    let rowCursor = 0;
    layouts.forEach(L => {
      const hmm = L.kind === "land" ? LAND_ROW_MM : ROW_MM;
      attach.getRow(rowCursor + 1).height = hmm * MM2PT;
      attach.getRow(rowCursor + 2).height = hmm * MM2PT;
      L.items.forEach((f, k) => {
        let tl, br;
        if (L.kind === "one") {                      // 只有 1 张：占满整页放大
          tl = { col: 2, row: rowCursor };
          br = { col: 10, row: rowCursor + 2 };
        } else if (L.kind === "two") {               // 2 张：并排各占 4 列
          tl = { col: 2 + k * 4, row: rowCursor };
          br = { col: 6 + k * 4, row: rowCursor + 1 };
        } else if (L.kind === "grid") {              // 3 列 × 2 行，每页最多 6 张
          const r = Math.floor(k / 3), c = k % 3;
          tl = { col: c * 4, row: rowCursor + r };
          br = { col: c * 4 + 4, row: rowCursor + r + 1 };
        } else {                                     // 横图：整行 12 列
          tl = { col: 0, row: rowCursor + k };
          br = { col: COLS, row: rowCursor + k + 1 };
        }
        const id = wb.addImage({ buffer: f.data, extension: f.ext === "png" ? "png" : "jpeg" });
        /* 必须用 twoCellAnchor（tl+br）：WPS/Excel 对 oneCellAnchor 的 ext 支持不一致 */
        attach.addImage(id, { tl, br });
      });
      rowCursor += 2;
    });

    try{
      attach.pageSetup.paperSize = 11;          // A5
      attach.pageSetup.orientation = "portrait";
      attach.pageSetup.fitToPage = true;
      attach.pageSetup.fitToWidth = 1;
      attach.pageSetup.fitToHeight = 0;
      attach.pageSetup.horizontalCentered = true;
      attach.pageSetup.margins = { left: 0.2, right: 0.2, top: 0.2, bottom: 0.2, header: 0, footer: 0 };
      attach.pageSetup.printArea = `A1:L${Math.max(rowCursor, 2)}`;
    }catch(e){ }

    try{ wb.calcProperties.fullCalcOnLoad = true; }catch(e){ }

    const out = await wb.xlsx.writeBuffer();
    if (overflow) console.warn(`报销笔数超过 ${MAX_ROWS} 行，${overflow} 笔未写入`);
    return new Uint8Array(out);
  }

  /* -------------------------------------------------------------- PDF */
  async function buildPdf(files) {
    const { PDFDocument } = root.PDFLib || {};
    if (!PDFDocument) throw new Error("pdf-lib 未加载");
    const doc = await PDFDocument.create();
    const mm = v => v * 72 / 25.4;
    const M = mm(10);
    const P = [mm(148), mm(210)], L = [mm(210), mm(148)];   // A5 竖 / 横
    const seen = new Set();
    let count = 0;
    for (const f of files || []) {
      if (!f || !f.data || seen.has(f.sha)) continue;
      if (f.kind && f.kind !== "invoice") continue;   // 只放发票
      seen.add(f.sha);
      try {
        if (f.ext === "pdf") {
          const src = await PDFDocument.load(f.data, { ignoreEncryption: true });
          const pageCount = src.getPageCount();
          /* 多页 PDF：每一页都单独排一张 A5，按顺序合并 */
          for (let i = 0; i < pageCount; i++) {
            const srcPage = src.getPage(i);
            /* 先在临时文档完整走一遍嵌入+保存：pdf-lib 的实际嵌入在 save 时才发生，
               这样坏页/无内容页只会跳过该页，不会污染最终输出 PDF。 */
            try {
              const probe = await PDFDocument.create();
              await probe.embedPage(srcPage);
              await probe.save();
            } catch (e) { continue; }
            const [W, H] = srcPage.getWidth() > srcPage.getHeight() ? L : P;
            const [embedded] = await doc.embedPages([srcPage]);
            const page = doc.addPage([W, H]);
            const scale = Math.min((W - M * 2) / embedded.width, (H - M * 2) / embedded.height);
            page.drawPage(embedded, {
              x: (W - embedded.width * scale) / 2,
              y: (H - embedded.height * scale) / 2,
              xScale: scale, yScale: scale
            });
            count++;
          }
          continue;
        }
        const img = f.ext === "png" ? await doc.embedPng(f.data) : await doc.embedJpg(f.data);
        const [W, H] = img.width > img.height ? L : P;
        const page = doc.addPage([W, H]);
        const scale = Math.min((W - M * 2) / img.width, (H - M * 2) / img.height);
        const w = img.width * scale, h = img.height * scale;
        page.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
        count++;
      } catch (e) { /* 单张坏了不影响其它 */ }
    }
    if (!doc.getPageCount()) throw new Error("没有可用的发票");
    const data = await doc.save();
    return { data, pages: doc.getPageCount(), count };
  }

  root.BXExport = { buildWorkbook, buildPdf, buildEntries, tripOf, hotelDays, capitalize };
})(typeof window !== "undefined" ? window : globalThis);
