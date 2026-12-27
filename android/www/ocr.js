/* ============================================================
   离线 OCR：PP-OCRv5 mobile（det + cls + rec，ONNX Runtime Web）
   - det：DBNet 概率图 → 连通域/凸包/最小外接矩形 → unclip → 透视矫正裁切
   - cls：文本行 0°/180° 方向分类（超过阈值才翻转）
   - rec：PP-OCRv5 mobile 识别 + CTC 贪心解码
   输入的图片先做检测缩放（最长边 960），再按检测框裁切做方向分类与识别。
   输出 items（带四点坐标）、lines（按视觉行合并，兼容原解析规则）、text。
   算法名称与后处理思路参考 PaddleOCR / PaddleOCR.js（Apache-2.0）。
   ============================================================ */
window.OCR = (function () {
  const REC_H = 48;
  const REC_BASE_W = 320;
  const REC_MAX_W = 3200;
  const DET_LIMIT = 960;
  const DET_THRESH = 0.30;
  const DET_BOX_THRESH = 0.60;
  const DET_UNCLIP = 1.5;
  const DET_MIN_SIDE = 3;
  const CLS_W = 192, CLS_H = 48, CLS_THRESH = 0.90;
  const CLS_MEAN = 0.5, CLS_STD = 0.5;
  const DET_MEAN = [0.485, 0.456, 0.406], DET_STD = [0.229, 0.224, 0.225], DET_SCALE = 1 / 255;
  const REC_MEAN = 0.5, REC_STD = 0.5, REC_SCALE = 1 / 255;
  let detSess = null, recSess = null, clsSess = null, charDict = null;
  let loading = null;

  async function fetchModel(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error("模型文件读不到：" + path);
    return new Uint8Array(await r.arrayBuffer());
  }

  async function load() {
    if (loading) return loading;
    loading = (async () => {
      if (typeof ort === "undefined") throw new Error("onnxruntime 没加载");
      ort.env.wasm.wasmPaths = "vendor/";
      ort.env.wasm.numThreads = 1;
      if (ort.env.logLevel) ort.env.logLevel = "error";
      const [detBuf, recBuf, clsBuf, dictText] = await Promise.all([
        fetchModel("models/ppocrv5_det.onnx"),
        fetchModel("models/ppocrv5_rec.onnx"),
        fetchModel("models/ppocr_cls.onnx"),
        fetch("models/ppocrv5_dict.txt").then(r => {
          if (!r.ok) throw new Error("字典文件读不到");
          return r.text();
        })
      ]);
      const opts = { executionProviders: ["wasm"] };
      detSess = await ort.InferenceSession.create(detBuf, opts);
      recSess = await ort.InferenceSession.create(recBuf, opts);
      clsSess = await ort.InferenceSession.create(clsBuf, opts);
      const dict = dictText.replace(/\r/g, "").split("\n");
      if (dict.length && dict[dict.length - 1] === "") dict.pop();
      /* PaddleOCR CTCLabelDecode：blank 占第 0 类，字符表后补一个空格 */
      charDict = dict.concat([" "]);
      return true;
    })();
    return loading;
  }

  /* ------------------------------------------------ geometry helpers */
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
  function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

  function convexHull(points) {
    if (points.length <= 2) return points.slice();
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const uniq = [];
    for (const it of p) {
      if (!uniq.length || it[0] !== uniq[uniq.length - 1][0] || it[1] !== uniq[uniq.length - 1][1]) uniq.push(it);
    }
    if (uniq.length <= 2) return uniq;
    const lower = [];
    for (const it of uniq) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], it) <= 0) lower.pop();
      lower.push(it);
    }
    const upper = [];
    for (let i = uniq.length - 1; i >= 0; i--) {
      const it = uniq[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], it) <= 0) upper.pop();
      upper.push(it);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  function orderQuad(pts) {
    const p = pts.slice().sort((a, b) => a[0] - b[0]);
    let ia, ib, ic, id;
    if (p[1][1] > p[0][1]) { ia = 0; id = 1; } else { ia = 1; id = 0; }
    if (p[3][1] > p[2][1]) { ib = 2; ic = 3; } else { ib = 3; ic = 2; }
    return [p[ia], p[ib], p[ic], p[id]];
  }

  /* 旋转矩形（中心、u/v 单位轴、宽高） */
  function rotatedCorners(cx, cy, ux, uy, vx, vy, w, h) {
    const hw = w / 2, hh = h / 2;
    return [
      [cx - ux * hw - vx * hh, cy - uy * hw - vy * hh],
      [cx + ux * hw - vx * hh, cy + uy * hw - vy * hh],
      [cx + ux * hw + vx * hh, cy + uy * hw + vy * hh],
      [cx - ux * hw + vx * hh, cy - uy * hw + vy * hh]
    ];
  }

  function minAreaRect(hull) {
    let best = null;
    for (let i = 0; i < hull.length; i++) {
      const p = hull[i], q = hull[(i + 1) % hull.length];
      const ex = q[0] - p[0], ey = q[1] - p[1];
      const len = Math.hypot(ex, ey);
      if (len < 1e-6) continue;
      const ux = ex / len, uy = ey / len, vx = -uy, vy = ux;
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (const h of hull) {
        const du = h[0] * ux + h[1] * uy, dv = h[0] * vx + h[1] * vy;
        if (du < minU) minU = du; if (du > maxU) maxU = du;
        if (dv < minV) minV = dv; if (dv > maxV) maxV = dv;
      }
      const w = maxU - minU, h = maxV - minV, area = w * h;
      if (!best || area < best.area) {
        const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
        best = {
          area, w, h, ux, uy, vx, vy,
          cx: cu * ux + cv * vx, cy: cu * uy + cv * vy
        };
      }
    }
    return best;
  }

  /* DB 后处理：概率图阈值 → 8 邻域连通域 → 凸包最小外接矩形 → unclip */
  function detectBoxes(prob, mapW, mapH, origW, origH, srcW, srcH) {
    const n = mapW * mapH;
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = prob[i] > DET_THRESH ? 1 : 0;
    const seen = new Uint8Array(n);
    const queue = new Int32Array(n);
    const boxes = [];
    const sx = origW / Math.max(1, mapW), sy = origH / Math.max(1, mapH);
    for (let idx0 = 0; idx0 < n; idx0++) {
      if (!mask[idx0] || seen[idx0]) continue;
      let head = 0, tail = 0;
      queue[tail++] = idx0; seen[idx0] = 1;
      let sum = 0, cnt = 0, minX = mapW, maxX = 0, minY = mapH, maxY = 0;
      while (head < tail) {
        const idx = queue[head++];
        const x = idx % mapW, y = (idx - x) / mapW;
        sum += prob[idx]; cnt++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        const x0 = x > 0 ? x - 1 : 0, x1 = x + 1 < mapW ? x + 1 : mapW - 1;
        const y0 = y > 0 ? y - 1 : 0, y1 = y + 1 < mapH ? y + 1 : mapH - 1;
        for (let yy = y0; yy <= y1; yy++) {
          const row = yy * mapW;
          for (let xx = x0; xx <= x1; xx++) {
            const ni = row + xx;
            if (mask[ni] && !seen[ni]) { seen[ni] = 1; queue[tail++] = ni; }
          }
        }
      }
      if (cnt < 6) continue;
      const score = sum / cnt;
      if (score < DET_BOX_THRESH) continue;
      /* 边界像素 → 凸包 → 最小外接矩形 */
      const boundary = [];
      for (let k = 0; k < tail; k++) {
        const idx = queue[k], x = idx % mapW, y = (idx - x) / mapW;
        const isEdge = x === 0 || y === 0 || x === mapW - 1 || y === mapH - 1 ||
          !mask[idx - 1] || !mask[idx + 1] || !mask[idx - mapW] || !mask[idx + mapW];
        if (isEdge) boundary.push([x + 0.5, y + 0.5]);
      }
      const hull = convexHull(boundary);
      if (hull.length < 3) continue;
      const rect = minAreaRect(hull);
      if (!rect) continue;
      const side = Math.min(rect.w, rect.h);
      if (side < DET_MIN_SIDE) continue;
      const d = rect.area * DET_UNCLIP / Math.max(1e-6, 2 * (rect.w + rect.h));
      const w2 = rect.w + 2 * d, h2 = rect.h + 2 * d;
      let corners = rotatedCorners(rect.cx, rect.cy, rect.ux, rect.uy, rect.vx, rect.vy, w2, h2);
      corners = orderQuad(corners).map(p => [clamp(p[0] * sx, 0, origW), clamp(p[1] * sy, 0, origH)]);
      const ww = Math.max(dist(corners[0], corners[1]), dist(corners[3], corners[2]));
      const hh = Math.max(dist(corners[0], corners[3]), dist(corners[1], corners[2]));
      if (Math.min(ww, hh) < DET_MIN_SIDE + 2) continue;
      if (ww < 4 || hh < 4) continue;
      const minx = Math.min(...corners.map(p => p[0])), miny = Math.min(...corners.map(p => p[1]));
      boxes.push({ poly: corners, score, x: minx, y: miny, w: ww, h: hh, cy: miny + hh / 2 });
    }
    /* 从上到下、同一视觉行从左到右 */
    boxes.sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 0; i < boxes.length - 1; i++) {
      for (let j = i; j >= 0; j--) {
        const a = boxes[j], b = boxes[j + 1];
        if (Math.abs(a.y - b.y) < Math.max(8, Math.min(a.h, b.h) * 0.5) && b.x < a.x) {
          boxes[j] = b; boxes[j + 1] = a;
        } else break;
      }
    }
    return boxes;
  }

  /* 原图像素裁剪并透视矫正为水平文本条 */
  function cropByPoly(srcCanvas, poly) {
    const p = orderQuad(poly);
    const w = Math.max(1, Math.floor(Math.max(dist(p[0], p[1]), dist(p[3], p[2]))));
    const h = Math.max(1, Math.floor(Math.max(dist(p[0], p[3]), dist(p[1], p[2]))));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    /* 源四点定义的矩形裁切：先求“目标像素 → 原图坐标”的仿射，再求逆给 canvas 使用
       （canvas 的 setTransform 是原图坐标 → 目标像素） */
    const p0 = p[0], p1 = p[1], p2 = p[2];
    const a = (p1[0] - p0[0]) / w, b = (p1[1] - p0[1]) / w;
    const c = (p2[0] - p1[0]) / h, d = (p2[1] - p1[1]) / h;
    const det = a * d - b * c;
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
    if (Math.abs(det) > 1e-6) {
      const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
      const ie = -(ia * p0[0] + ic * p0[1]);
      const iff = -(ib * p0[0] + id * p0[1]);
      ctx.setTransform(ia, ib, ic, id, ie, iff);
      ctx.imageSmoothingEnabled = true;
      try { ctx.drawImage(srcCanvas, 0, 0); } catch (e) { /* 边界异常时返回白底 */ }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (h / Math.max(1, w) >= 1.5) {
      const rot = document.createElement("canvas");
      rot.width = h; rot.height = w;
      const rc = rot.getContext("2d", { willReadFrequently: true });
      rc.translate(0, w);
      rc.rotate(-Math.PI / 2);
      rc.drawImage(cv, 0, 0);
      return rot;
    }
    return cv;
  }

  function rotate180(cv) {
    const out = document.createElement("canvas");
    out.width = cv.width; out.height = cv.height;
    const c = out.getContext("2d");
    c.translate(out.width, out.height);
    c.rotate(Math.PI);
    c.drawImage(cv, 0, 0);
    return out;
  }

  /* ------------------------------------------------ cls 0°/180° */
  async function classify(cv) {
    if (!clsSess) return 0;
    const W = CLS_W, H = CLS_H;
    const t = document.createElement("canvas"); t.width = W; t.height = H;
    const tc = t.getContext("2d", { willReadFrequently: true });
    tc.fillStyle = "#ffffff"; tc.fillRect(0, 0, W, H);
    tc.drawImage(cv, 0, 0, W, H);
    const d = tc.getImageData(0, 0, W, H).data;
    const plane = W * H, input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; p < plane; p++, i += 4) {
      input[p] = (d[i + 2] * CLS_SCALE - CLS_MEAN) / CLS_STD;       // B
      input[plane + p] = (d[i + 1] * CLS_SCALE - CLS_MEAN) / CLS_STD; // G
      input[2 * plane + p] = (d[i] * CLS_SCALE - CLS_MEAN) / CLS_STD; // R
    }
    const out = await clsSess.run({ [clsSess.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, H, W]) });
    const o = out[clsSess.outputNames[0]];
    if (!o || !o.data || o.data.length < 2) return 0;
    const a = o.data[0], b = o.data[1];
    const idx = b > a ? 1 : 0;
    const score = Math.max(a, b);
    return idx === 1 && score >= CLS_THRESH ? 1 : 0;
  }
  const CLS_SCALE = 1 / 255;

  /* ------------------------------------------------ rec */
  function prepRec(cv) {
    const srcW = Math.max(1, cv.width), srcH = Math.max(1, cv.height);
    const ratio = srcW / srcH;
    const maxWh = Math.max(REC_BASE_W / REC_H, ratio);
    const recW = clamp(Math.trunc(REC_H * maxWh), 1, REC_MAX_W);
    const resizedW = Math.min(recW, Math.ceil(REC_H * ratio));
    const t = document.createElement("canvas");
    t.width = resizedW; t.height = REC_H;
    const tc = t.getContext("2d", { willReadFrequently: true });
    tc.fillStyle = "#ffffff"; tc.fillRect(0, 0, resizedW, REC_H);
    tc.imageSmoothingEnabled = true;
    tc.drawImage(cv, 0, 0, srcW, srcH, 0, 0, resizedW, REC_H);
    const d = tc.getImageData(0, 0, resizedW, REC_H).data;
    const dstPlane = REC_H * recW;
    const input = new Float32Array(3 * dstPlane);
    /* 与 PaddleOCR.js 一致：右侧 padding 为归一化 0（等价灰度 127.5）；BGR 顺序 */
    for (let y = 0; y < REC_H; y++) {
      for (let x = 0; x < resizedW; x++) {
        const si = (y * resizedW + x) * 4, di = y * recW + x;
        input[di] = (d[si + 2] * REC_SCALE - REC_MEAN) / REC_STD;
        input[dstPlane + di] = (d[si + 1] * REC_SCALE - REC_MEAN) / REC_STD;
        input[2 * dstPlane + di] = (d[si] * REC_SCALE - REC_MEAN) / REC_STD;
      }
    }
    return new ort.Tensor("float32", input, [1, 3, REC_H, recW]);
  }

  async function recognizeCrop(cv) {
    const tensor = prepRec(cv);
    const out = await recSess.run({ [recSess.inputNames[0]]: tensor });
    const o = out[recSess.outputNames[0]];
    if (!o) return { text: "", score: 0 };
    const dims = o.dims, data = o.data;
    let T = 0, C = 0;
    if (dims.length === 3) { T = dims[1]; C = dims[2]; }
    else if (dims.length === 2) { T = dims[0]; C = dims[1]; }
    else return { text: "", score: 0 };
    let text = "", prev = -1, sum = 0, n = 0;
    for (let t = 0; t < T; t++) {
      let best = -Infinity, bi = 0;
      const base = t * C;
      for (let c = 0; c < C; c++) {
        const v = data[base + c];
        if (v > best) { best = v; bi = c; }
      }
      if (bi > 0 && bi !== prev) {
        const ch = charDict[bi - 1];
        if (ch !== undefined) { text += ch; sum += best; n++; }
      }
      prev = bi;
    }
    return { text: text.trim(), score: n ? sum / n : 0 };
  }

  /* DB 检测输入：只缩小不放大，尺寸对齐 32 */
  function prepDet(bitmap) {
    const srcW = bitmap.width, srcH = bitmap.height;
    let scale = 1;
    const maxSide = Math.max(srcW, srcH);
    if (maxSide > DET_LIMIT) scale = DET_LIMIT / maxSide;
    let dstW = Math.max(32, Math.round(srcW * scale / 32) * 32);
    let dstH = Math.max(32, Math.round(srcH * scale / 32) * 32);
    dstW = Math.max(32, Math.round(dstW / 32) * 32);
    dstH = Math.max(32, Math.round(dstH / 32) * 32);
    const cv = document.createElement("canvas"); cv.width = dstW; cv.height = dstH;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, dstW, dstH);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(bitmap, 0, 0, srcW, srcH, 0, 0, dstW, dstH);
    const d = ctx.getImageData(0, 0, dstW, dstH).data;
    const plane = dstW * dstH, input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; p < plane; p++, i += 4) {
      input[p] = (d[i + 2] * DET_SCALE - DET_MEAN[0]) / DET_STD[0];         // B
      input[plane + p] = (d[i + 1] * DET_SCALE - DET_MEAN[1]) / DET_STD[1]; // G
      input[2 * plane + p] = (d[i] * DET_SCALE - DET_MEAN[2]) / DET_STD[2]; // R
    }
    return { tensor: new ort.Tensor("float32", input, [1, 3, dstH, dstW]), dstW, dstH, srcW, srcH };
  }

  /* 把同一视觉行的检测框合并为一行文本，兼容原有 parse(text, lines) */
  function mergeRows(items) {
    if (!items.length) return [];
    const sorted = items.slice().sort((a, b) => a.cy - b.cy || a.x - b.x);
    const rows = [];
    for (const it of sorted) {
      let row = rows[rows.length - 1];
      let same = false;
      if (row) {
        const overlap = Math.min(row.y2, it.y2) - Math.max(row.y1, it.y1);
        const minH = Math.min(row.avgH, it.h);
        same = overlap > 0.35 * Math.max(1, minH) || Math.abs(row.cy - it.cy) <= Math.max(8, 0.45 * Math.min(row.avgH, it.h));
      }
      if (!same) {
        row = { items: [], y1: it.y1, y2: it.y2, cy: it.cy, avgH: it.h, text: "" };
        rows.push(row);
      }
      row.items.push(it);
      row.y1 = Math.min(row.y1, it.y1); row.y2 = Math.max(row.y2, it.y2);
      row.avgH = (row.avgH * (row.items.length - 1) + it.h) / row.items.length;
      row.cy = (row.y1 + row.y2) / 2;
    }
    for (const row of rows) {
      row.items.sort((a, b) => a.x - b.x);
      let text = "";
      let prev = null;
      for (const it of row.items) {
        if (!it.text) continue;
        if (prev) {
          const gap = it.x - prev.x2;
          if (gap > Math.max(4, Math.min(prev.h, it.h) * 0.55)) text += " ";
        }
        text += it.text;
        prev = it;
      }
      row.text = text.trim();
    }
    rows.sort((a, b) => a.cy - b.cy || a.x - b.x);
    return rows.map(r => r.text).filter(Boolean);
  }

  /* ------------------------------------------------ public recognize */
  async function recognize(blob /*, maxWidth */) {
    await load();
    let bitmap;
    try { bitmap = await createImageBitmap(blob); }
    catch (e) { throw new Error("图片读不出来"); }
    const srcW = bitmap.width || bitmap.naturalWidth, srcH = bitmap.height || bitmap.naturalHeight;
    let result = { lines: [], text: "", items: [], rows: [], width: srcW, height: srcH };
    try {
      /* 1) 检测 */
      const det = prepDet(bitmap);
      const detOutMap = await detSess.run({ [detSess.inputNames[0]]: det.tensor });
      const detOut = detOutMap[detSess.outputNames[0]];
      if (!detOut || !detOut.data) return result;
      const dims = detOut.dims;
      const mapH = dims.length >= 4 ? dims[2] : dims[1];
      const mapW = dims.length >= 4 ? dims[3] : dims[2];
      const rawBoxes = detectBoxes(detOut.data, mapW, mapH, srcW, srcH, det.dstW, det.dstH);
      if (!rawBoxes.length) return result;

      /* 原图 canvas（压缩后的截图/发票，一般最长边 ≤1800） */
      const srcCanvas = document.createElement("canvas");
      srcCanvas.width = srcW; srcCanvas.height = srcH;
      srcCanvas.getContext("2d", { willReadFrequently: true }).drawImage(bitmap, 0, 0, srcW, srcH);
      /* 限制极端情况下检测框数量，按置信度保留靠前（通常远小于 80） */
      const boxes = rawBoxes.slice(0, 100);

      /* 2) cls + rec（逐行） */
      for (const b of boxes) {
        let crop = cropByPoly(srcCanvas, b.poly);
        try {
          if (await classify(crop) === 1) crop = rotate180(crop);
        } catch (e) { /* cls 失败不影响识别 */ }
        let r = { text: "", score: 0 };
        try { r = await recognizeCrop(crop); } catch (e) { /* 单行失败不影响其他行 */ }
        if (!r.text) continue;
        const xs = b.poly.map(p => p[0]), ys = b.poly.map(p => p[1]);
        const item = {
          text: r.text, score: r.score, detScore: b.score, poly: b.poly,
          x: Math.min(...xs), y: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys),
          y1: Math.min(...ys),
          w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), cy: b.cy
        };
        result.items.push(item);
        /* 让出主线程，手机上页面不卡死 */
        await new Promise(r => setTimeout(r, 0));
      }
      result.rows = mergeRows(result.items);
      result.lines = result.rows;
      result.text = result.lines.join("\n");
      return result;
    } finally {
      try { if (bitmap && bitmap.close) bitmap.close(); } catch (e) {}
    }
  }

  /* ---------- 从文字里抽金额 / 日期 / 类别 ---------- */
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
    for (const L of LAYOUTS) if (L.words.some(w => s.includes(w))) return L;
    return { id: "generic", name: "通用" };
  }

  function lineText(line) {
    if (line && typeof line === "object") return String(line.text || "");
    return String(line == null ? "" : line);
  }

  /* 金额：按行打分，关键词 > ¥ > 负数 > 独立数字；含优惠/红包等行跳过 */
  function pickAmount(text, lines) {
    const rows = (Array.isArray(lines) && lines.length)
      ? lines.map(lineText)
      : String(text || "").split("\n");
    const BAD = /优惠|红包|立减|折扣|余额|积分|手续费|原价|节省|已省|满减/;
    let best = null;
    rows.forEach(line => {
      const low = String(line || "").replace(/\s+/g, "");
      if (!low || BAD.test(low)) return;
      const cands = [];
      /* 订单金额/商品金额只是原价参考：单独低权重保留，不能盖过实付/负数付款金额 */
      if(/订单金额|商品金额|商品总额|消费金额/.test(low)){
        const orderOnly = /(?:订单金额|商品金额|商品总额|消费金额)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2})?)/.exec(low);
        if(orderOnly) cands.push({ v: parseFloat(orderOnly[1].replace(/[,，]/g, "")), score: 1, hint: "订单金额" });
      }else{
      const cap = /[壹贰叁肆伍陆柒捌玖拾佰仟万零]{2,}[圆元]?[^\d¥￥]{0,4}[¥￥]\s*(-?\d{1,6}(?:\.\d{1,2})?)/.exec(low);
      if (cap) cands.push({ v: parseFloat(cap[1]), score: 9, hint: "价税合计" });
      const pay = /(实付|实际支付|付款金额|支付金额|应付)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2})?)/.exec(low);
      if (pay) cands.push({ v: parseFloat(pay[2].replace(/[,，]/g, "")), score: 6, hint: pay[1] });
      const key = /(合计|总计|票价|发票金额|价税合计)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2})?)/.exec(low);
      if (key) cands.push({ v: parseFloat(key[2].replace(/[,，]/g, "")), score: 5, hint: key[1] });
      const bare = /(金额)[:：]?\s*[¥￥]?\s*(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2})?)/.exec(low);
      if (bare && !/订单金额/.test(low)) cands.push({ v: parseFloat(bare[2].replace(/[,，]/g, "")), score: 4, hint: "金额" });
      let m;
      const re = /[¥￥]\s*(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2})?)/g;
      while ((m = re.exec(low))) cands.push({ v: parseFloat(m[1].replace(/[,，]/g, "")), score: 3, hint: "¥金额" });
      const neg = /(^|[^\d])-(\d{1,5}(?:[,，]\d{3})*\.\d{1,2})(?!\d)/.exec(low);
      if (neg) cands.push({ v: parseFloat(neg[2].replace(/[,，]/g, "")), score: 3, hint: "负数金额" });
      const solo = /^[¥￥]?(-?\d{1,5}(?:[,，]\d{3})*(?:\.\d{1,2}))$/.exec(low);
      if (solo) cands.push({ v: parseFloat(solo[1].replace(/[,，]/g, "")), score: 2, hint: "独立金额" });
      }
      cands.forEach(c => {
        if (!(c.v > 0 && c.v < 100000)) return;
        let score = c.score;
        if ((c.hint === "¥金额" || c.hint === "负数金额" || c.hint === "独立金额") && String(c.v).includes(".")) score += 1;
        if (!best || score > best.score || (score === best.score && c.v > best.v)) {
          best = { v: Math.round(c.v * 100) / 100, score, hint: c.hint };
        }
      });
    });
    return best ? { amount: best.v, amountHint: best.hint } : { amount: 0, amountHint: "" };
  }

  function pickDate(text) {
    const t = String(text || "");
    const m = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/.exec(t)
           || /(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/.exec(t);
    if (!m) return "";
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function extractClock(s) {
    /* 允许时间紧贴日期：OCR 可能把“20日 14:35”识别成“2014:35” */
    const re = /([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?!\d)/;
    const m = re.exec(String(s || ""));
    if (!m) return "";
    return String(+m[1]).padStart(2, "0") + ":" + m[2] + (m[3] ? ":" + m[3] : "");
  }
  /* 交易时间：优先「支付时间/交易时间…」所在行及相邻行；避免把手机状态栏时间当成交易时间 */
  function pickTime(text, lines) {
    const rows = (Array.isArray(lines) && lines.length)
      ? lines.map(lineText)
      : String(text || "").split("\n");
    const keyRe = /(?:支付|付款|交易|创建|下单|乘车|出发|行程|开票|受理|申请|完成|退款)时间|时间[:：]/;
    for (let i = 0; i < rows.length; i++) {
      if (!keyRe.test(rows[i])) continue;
      const t = extractClock(rows[i]) || extractClock(rows[i + 1] || "") || extractClock(rows[i - 1] || "");
      if (t) return t;
    }
    const dateRow = /20\d{2}\s*[年\-./]\s*\d{1,2}\s*[月\-./]\s*\d{1,2}/;
    for (const row of rows) {
      if (dateRow.test(row)) {
        const t = extractClock(row);
        if (t) return t;
      }
    }
    return extractClock(text);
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
    const time = pickTime(t, lines);
    const cat = pickCategory(t);
    const item = pickItem(t, layout);
    const memo = [item || layout.name, cat.sub || ""].filter(Boolean).join(" · ");
    return {
      amount: amt.amount,
      amountHint: amt.amountHint,
      date,
      time,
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

  return {
    load, recognize, parse,
    get ready() { return !!(detSess && recSess && clsSess); },
    get engine() { return "PP-OCRv5_mobile det+cls+rec"; }
  };
})();
