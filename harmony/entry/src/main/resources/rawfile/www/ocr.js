/* ============================================================
   离线 OCR：PP-OCRv4 识别模型（onnxruntime-web）
   只做"识别文字行"，不做检测框——手机截图版面规整，
   用投影切行 + 切列比跑检测模型更稳、更快、代码更少。
   ============================================================ */
window.OCR = (function () {
  const REC_H = 48;
  let sess = null, charset = null, loading = null;

  async function load() {
    if (loading) return loading;
    loading = (async () => {
      if (typeof ort === "undefined") throw new Error("onnxruntime 没加载");
      ort.env.wasm.wasmPaths = "vendor/";
      ort.env.wasm.numThreads = 1;
      if (ort.env.logLevel) ort.env.logLevel = "error";
      const resp = await fetch("models/ch_PP-OCRv4_rec_infer.onnx");
      if (!resp.ok) throw new Error("模型文件读不到");
      const buf = await resp.arrayBuffer();
      sess = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
      const meta = (sess.modelMetadata && sess.modelMetadata.customMetadata) || {};
      let raw = meta.character || "";
      /* onnxruntime-web 拿不到模型 metadata 时，读随包带的字符表 */
      if (!raw) {
        try {
          const cr = await fetch("models/rec_charset.txt");
          if (cr.ok) raw = await cr.text();
        } catch (e) { /* 忽略，下面统一报错 */ }
      }
      if (!raw) throw new Error("模型缺少字符表");
      raw = raw.replace(/\r/g, "");
      charset = ["blank", ...raw.split("\n"), " "];
      return true;
    })();
    return loading;
  }

  /* ---------- 灰度 + 大津法二值 ---------- */
  function grayOf(canvas) {
    const w = canvas.width, h = canvas.height;
    const d = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const g = new Uint8Array(w * h);
    const hist = new Uint32Array(256);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
      g[p] = v; hist[v]++;
    }
    let total = w * h, sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    const dark = new Uint8Array(w * h);
    for (let p = 0; p < g.length; p++) dark[p] = g[p] <= thr ? 1 : 0;
    return { dark, w, h };
  }

  /* ---------- 投影切行 ---------- */
  function rowsOf(dark, w, h) {
    const rows = [];
    const minInk = Math.max(2, Math.round(w * 0.004));
    for (let y = 0; y < h; y++) {
      let c = 0;
      for (let x = 0; x < w; x++) if (dark[y * w + x]) c++;
      rows.push(c);
    }
    const bands = [];
    let start = -1;
    for (let y = 0; y < h; y++) {
      const on = rows[y] >= minInk;
      if (on && start < 0) start = y;
      if (!on && start >= 0) {
        if (y - start >= 10) bands.push([start, y]);
        start = -1;
      }
    }
    if (start >= 0 && h - start >= 10) bands.push([start, h]);
    return bands;
  }

  /* ---------- 一行的列切分 ---------- */
  function cellsOf(dark, w, y0, y1) {
    const segs = [];
    let start = -1, gap = 0;
    const gapLimit = Math.max(10, Math.round(w * 0.012));
    for (let x = 0; x < w; x++) {
      let ink = 0;
      for (let y = y0; y < y1; y++) if (dark[y * w + x]) ink++;
      if (ink > 0) {
        if (start < 0) start = x;
        gap = 0;
      } else if (start >= 0) {
        gap++;
        if (gap >= gapLimit) {
          if (x - gap - start >= 6) segs.push([start, x - gap]);
          start = -1; gap = 0;
        }
      }
    }
    if (start >= 0 && w - start >= 6) segs.push([start, w]);
    return segs;
  }

  /* ---------- 单块识别 ---------- */
  async function runCell(srcCanvas, x0, y0, x1, y1) {
    const pad = 4;
    const sx = Math.max(0, x0 - pad), sy = Math.max(0, y0 - pad);
    const sw = Math.min(srcCanvas.width - sx, x1 - x0 + pad * 2);
    const sh = Math.min(srcCanvas.height - sy, y1 - y0 + pad * 2);
    if (sw < 4 || sh < 4) return null;

    const W = Math.max(16, Math.min(1200, Math.round(REC_H * sw / sh)));
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = REC_H;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, REC_H);
    ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, W, REC_H);
    const d = ctx.getImageData(0, 0, W, REC_H).data;

    const data = new Float32Array(3 * REC_H * W);
    const plane = REC_H * W;
    for (let p = 0, i = 0; p < plane; p++, i += 4) {
      data[p] = (d[i] / 255 - 0.5) / 0.5;
      data[plane + p] = (d[i + 1] / 255 - 0.5) / 0.5;
      data[plane * 2 + p] = (d[i + 2] / 255 - 0.5) / 0.5;
    }
    const tensor = new ort.Tensor("float32", data, [1, 3, REC_H, W]);
    const out = await sess.run({ [sess.inputNames[0]]: tensor });
    const o = out[sess.outputNames[0]];
    const [, T, C] = o.dims;
    const probs = o.data;

    let text = "", prev = -1, conf = 0, n = 0;
    for (let t = 0; t < T; t++) {
      let best = 0, bi = 0;
      const base = t * C;
      for (let c = 0; c < C; c++) {
        const v = probs[base + c];
        if (v > best) { best = v; bi = c; }
      }
      if (bi !== 0 && bi !== prev) {
        text += charset[bi] || "";
        conf += best; n++;
      }
      prev = bi;
    }
    return { text: text.trim(), conf: n ? conf / n : 0 };
  }

  /* ---------- 对外入口：识别一张图 ---------- */
  async function recognize(blob, maxWidth) {
    await load();
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, (maxWidth || 1400) / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.getContext("2d").drawImage(bmp, 0, 0, w, h);
    bmp.close && bmp.close();

    const { dark, w: W, h: H } = grayOf(cv);
    const bands = rowsOf(dark, W, H);
    const lines = [];
    /* 每一行先裁掉左右空白，只把有字的区域送进去：
       金额行（-68.00）因此能占满宽度，不会因为整行空白多而被缩小丢掉数字 */
    for (const [y0, y1] of bands) {
      let x0 = W, x1 = -1;
      for (let y = y0; y < y1; y++) {
        const base = y * W;
        for (let x = 0; x < W; x++) {
          if (dark[base + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
        }
      }
      if (x1 <= x0) continue;
      const pad = 8;
      x0 = Math.max(0, x0 - pad);
      x1 = Math.min(W, x1 + pad);
      try {
        const r = await runCell(cv, x0, y0, x1, y1);
        if (r && r.text && r.conf > 0.35) lines.push(r.text);
      } catch (e) { /* 单行失败不影响其它 */ }
      /* 每行让出主线程一次，识别时页面还能滚动/点按 */
      await new Promise(r => setTimeout(r, 0));
    }
    if (typeof console !== "undefined" && console.log) console.log("[OCR] " + lines.join(" | "));
    return { lines, text: lines.join("\n") };
  }

  /* ---------- 从文字里抽金额 / 日期 / 类别 ----------
     目标：支付宝、微信、美团、12306、滴滴、发票等常见付款截图的金额优先，
     宁可给多个候选按权重选，也不把“优惠/余额/订单号”当金额。
     ------------------------------------------------------- */
  const LAYOUTS = [
    { id: "rail12306", name: "铁路12306", words: ["12306", "乘车人", "车次", "票价", "铁路电子客票"] },
    { id: "alipay",    name: "支付宝",    words: ["账单详情", "交易成功", "账单分类", "付款方式"] },
    { id: "wechat",    name: "微信支付",  words: ["支付成功", "当前状态", "支付方式", "转账说明"] },
    { id: "meituan",   name: "美团/外卖", words: ["美团", "饿了么", "实付", "订单金额"] },
    { id: "didi",      name: "滴滴/网约车", words: ["滴滴", "行程", "里程", "发票金额"] },
    { id: "invoice",   name: "发票",      words: ["价税合计", "发票代码", "发票号码"] }
  ];

  const RULES = [
    { cat: "rail", sub: "高铁", words: ["高铁", "动车", "二等座", "一等座", "商务座", "铁路", "12306"] },
    { cat: "rail", sub: "火车", words: ["火车", "普快", "硬座", "硬卧", "软卧"] },
    { cat: "rail", sub: "打车费", words: ["滴滴", "打车", "网约车", "出租车", "曹操", "高德打车", "T3出行"] },
    { cat: "rail", sub: "顺风车", words: ["顺风车", "拼车"] },
    { cat: "car", sub: "汽车油费", words: ["加油", "油费", "中石化", "中石油", "壳牌"] },
    { cat: "car", sub: "高速费", words: ["高速", "ETC", "通行费"] },
    { cat: "car", sub: "维修保养费", words: ["维修", "保养", "4S", "换胎"] },
    { cat: "car", sub: "租车费", words: ["租车", "神州租车", "一嗨"] },
    { cat: "hotel", sub: "", words: ["酒店", "住宿", "宾馆", "民宿", "房费", "如家", "汉庭", "亚朵", "希尔顿", "锦江"] },
    { cat: "ent", sub: "餐费", words: ["餐饮", "饭店", "餐厅", "美团", "饿了么", "外卖", "美食", "咖啡", "奶茶", "火锅", "烧烤", "肯德基", "麦当劳", "星巴克"] },
    { cat: "ent", sub: "烟", words: ["香烟", "烟草", "烟酒"] },
    { cat: "ent", sub: "KTV", words: ["KTV", "娱乐", "酒吧"] },
    { cat: "exp", sub: "", words: ["快递", "顺丰", "中通", "圆通", "韵达", "申通", "京东物流", "邮政"] },
    { cat: "mat", sub: "", words: ["材料", "五金", "耗材", "标准件", "轴承", "螺丝", "电缆"] },
    { cat: "other", sub: "办公用品", words: ["办公", "文具", "打印", "复印"] },
    { cat: "other", sub: "培训", words: ["培训", "课程", "学费"] },
    { cat: "other", sub: "团建", words: ["团建", "聚餐", "拓展"] }
  ];

  function detectLayout(text) {
    const s = String(text || "");
    for (const L of LAYOUTS) {
      if (L.words.some(w => s.includes(w))) return L;
    }
    return { id: "generic", name: "通用" };
  }

  /* 金额：按行打分，关键词 > ¥ > 负数 > 独立数字；
     含“优惠/红包/余额/积分/手续费/原价”的整行直接跳过。 */
  function pickAmount(text, lines) {
    const rows = (Array.isArray(lines) && lines.length) ? lines : String(text || "").split("\n");
    const BAD = /优惠|红包|立减|折扣|余额|积分|手续费|原价|节省|已省|满减/;
    let best = null;
    rows.forEach(line => {
      const low = String(line || "").replace(/\s+/g, "");
      if (!low || BAD.test(low)) return;
      const cands = [];
      /* 发票：先认「壹仟叁佰圆整 ¥1300.00」这种大写金额后面的小写金额 */
      const cap = /[壹贰叁肆伍陆柒捌玖拾佰仟万零]{2,}[圆元]?[^\d¥￥]{0,4}[¥￥]\s*(-?\d{1,6}(?:\.\d{1,2})?)/.exec(low);
      if (cap) cands.push({ v: parseFloat(cap[1]), score: 9, hint: "价税合计" });
      /* 实付/付款金额最可信；订单金额是原价，权重最低 */
      const pay = /(实付|实际支付|付款金额|支付金额|应付)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:\.\d{1,2})?)/.exec(low);
      if (pay) cands.push({ v: parseFloat(pay[2]), score: 6, hint: pay[1] });
      const order = /(订单金额)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:\.\d{1,2})?)/.exec(low);
      if (order) cands.push({ v: parseFloat(order[2]), score: 3, hint: "订单金额" });
      const key = /(合计|总计|票价|发票金额|价税合计)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:\.\d{1,2})?)/.exec(low);
      if (key) cands.push({ v: parseFloat(key[2]), score: 5, hint: key[1] });
      const bare = /(金额)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:\.\d{1,2})?)/.exec(low);
      if (bare && !/订单金额/.test(low)) cands.push({ v: parseFloat(bare[2]), score: 4, hint: "金额" });
      let m;
      const re = /[¥￥]\s*(-?\d{1,5}(?:\.\d{1,2})?)/g;
      while ((m = re.exec(low))) cands.push({ v: parseFloat(m[1]), score: 3, hint: "¥金额" });
      const neg = /(^|[^\d])-(\d{1,5}\.\d{1,2})(?!\d)/.exec(low);
      if (neg) cands.push({ v: parseFloat(neg[2]), score: 3, hint: "负数金额" });
      const solo = /^[¥￥]?(-?\d{1,5}(?:\.\d{1,2}))$/.exec(low);
      if (solo) cands.push({ v: parseFloat(solo[1]), score: 2, hint: "独立金额" });

      cands.forEach(c => {
        if (!(c.v > 0 && c.v < 100000)) return;
        let score = c.score;
        if ((c.hint === "¥金额" || c.hint === "负数金额") && String(c.v).includes(".")) score += 1;
        if (!best || score > best.score || (score === best.score && c.v > best.v)) {
          best = { v: Math.round(c.v * 100) / 100, score, hint: c.hint };
        }
      });
    });
    return best ? { amount: best.v, amountHint: best.hint } : { amount: 0, amountHint: "" };
  }

  function pickDate(text) {
    const t = String(text || "");
    const m = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(t)
           || /(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/.exec(t);
    if (!m) return "";
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function pickCategory(text) {
    const s = String(text || "");
    for (const r of RULES) {
      if (r.words.some(w => s.includes(w))) return { cat: r.cat, sub: r.sub, hit: r.words.find(w => s.includes(w)) };
    }
    return { cat: "", sub: "", hit: "" };
  }

  function pickItem(text, layout) {
    const t = String(text || "");
    const pats = [
      /(?:商品|转账说明|付款说明|备注)[:：]?\s*([^\n]{2,24})/,
      /(?:商户全称|商户名称|收款方|收款单位)[:：]?\s*([^\n]{2,24})/,
      /(?:销售方|销方)[\s\S]{0,60}?名称[:：]\s*([^\n]{2,30})/,
      /(?:货物或应税劳务、服务名称|服务名称)[:：]?\s*([^\n]{2,24})/
    ];
    for (const p of pats) {
      const m = p.exec(t);
      if (m) return m[1].replace(/\s+/g, "").slice(0, 20);
    }
    return "";
  }

  function parse(text, lines) {
    const t = String(text || "");
    const layout = detectLayout(t);
    const amt = pickAmount(t, lines);
    const date = pickDate(t);
    const cat = pickCategory(t);
    const item = pickItem(t, layout);
    const memo = [item || layout.name, cat.sub || ""].filter(Boolean).join(" · ");
    return {
      amount: amt.amount,
      amountHint: amt.amountHint,
      date,
      cat: cat.cat || "other",
      catAuto: !!cat.cat,
      sub: cat.sub,
      subAuto: !!cat.sub,
      item,
      memo,
      layout: layout.id,
      layoutName: layout.name
    };
  }

  return { load, recognize, parse, get ready() { return !!sess; } };
})();
