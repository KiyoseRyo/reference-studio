// =========================================================================
// ReferenceStudio v3.2 - ベクター手書き & PDF 書き込みエンジン
// PDF.js (表示) + 2層 SVG ベクター + One-Euro + Centripetal Catmull-Rom + pdf-lib
// =========================================================================
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const TEMPLATES = {
    grid:  { name: '5mm 方眼',     bg: '#ffffff', line: '#e2e8f0', step: 5 * 72 / 25.4 },
    lined: { name: '横罫線 (7mm)', bg: '#ffffff', line: '#cbd5e1', step: 7 * 72 / 25.4 },
    dot:   { name: 'ドット方眼',   bg: '#ffffff', line: '#cbd5e1', step: 5 * 72 / 25.4 },
    blank: { name: '無地',         bg: '#ffffff', line: null,      step: 0 }
  };

  const A4_W = 595.28;
  const A4_H = 841.89;

  function hexToRgb01(hex) {
    const clean = String(hex || '#111827').replace('#', '');
    const n = parseInt(clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean, 16);
    if (Number.isNaN(n)) return { r: 0.067, g: 0.094, b: 0.153 };
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
  }

  function distSq(ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    return dx * dx + dy * dy;
  }

  function distToSegmentSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-9) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx, cy = y1 + t * dy;
    return (px - cx) * (px - cx) + (py - cy) * (py - cy);
  }

  // ===== One-Euro 適応型 2D 手ブレ補正フィルタ =====
  class OneEuro2D {
    constructor(minCutoff = 1.15, beta = 0.045, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.reset();
    }
    reset() {
      this.xPrev = null;
      this.yPrev = null;
      this.dxPrev = 0;
      this.dyPrev = 0;
      this.tPrev = null;
    }
    _alpha(te, cutoff) {
      const r = 2 * Math.PI * cutoff * te;
      return r / (r + 1);
    }
    filter(x, y, tMs) {
      if (this.xPrev === null) {
        this.xPrev = x;
        this.yPrev = y;
        this.dxPrev = 0;
        this.dyPrev = 0;
        this.tPrev = tMs;
        return { x, y };
      }
      let dtMs = tMs - this.tPrev;
      if (!Number.isFinite(dtMs) || dtMs <= 0) dtMs = 4;
      const te = Math.max(1 / 240, Math.min(0.1, dtMs / 1000));
      this.tPrev = tMs;

      const dx = (x - this.xPrev) / te;
      const dy = (y - this.yPrev) / te;
      const ad = this._alpha(te, this.dCutoff);
      const edx = ad * dx + (1 - ad) * this.dxPrev;
      const edy = ad * dy + (1 - ad) * this.dyPrev;
      this.dxPrev = edx;
      this.dyPrev = edy;

      const speed = Math.hypot(edx, edy);
      const cutoff = this.minCutoff + this.beta * speed;
      const a = this._alpha(te, cutoff);
      const fx = a * x + (1 - a) * this.xPrev;
      const fy = a * y + (1 - a) * this.yPrev;
      this.xPrev = fx;
      this.yPrev = fy;
      return { x: fx, y: fy };
    }
  }

  // ===== Centripetal Catmull-Rom (alpha = 0.5) 適応テッセレーション =====
  function evalCentripetalSegment(p0, p1, p2, p3, steps) {
    const d01 = Math.max(1e-3, Math.hypot(p1.x - p0.x, p1.y - p0.y));
    const d12 = Math.max(1e-3, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    const d23 = Math.max(1e-3, Math.hypot(p3.x - p2.x, p3.y - p2.y));

    const t0 = 0;
    const t1 = t0 + Math.sqrt(d01);
    const t2 = t1 + Math.sqrt(d12);
    const t3 = t2 + Math.sqrt(d23);

    const out = [];
    for (let s = 1; s <= steps; s++) {
      const t = t1 + ((t2 - t1) * s) / steps;

      const a1x = ((t1 - t) / (t1 - t0)) * p0.x + ((t - t0) / (t1 - t0)) * p1.x;
      const a1y = ((t1 - t) / (t1 - t0)) * p0.y + ((t - t0) / (t1 - t0)) * p1.y;
      const a2x = ((t2 - t) / (t2 - t1)) * p1.x + ((t - t1) / (t2 - t1)) * p2.x;
      const a2y = ((t2 - t) / (t2 - t1)) * p1.y + ((t - t1) / (t2 - t1)) * p2.y;
      const a3x = ((t3 - t) / (t3 - t2)) * p2.x + ((t - t2) / (t3 - t2)) * p3.x;
      const a3y = ((t3 - t) / (t3 - t2)) * p2.y + ((t - t2) / (t3 - t2)) * p3.y;

      const b1x = ((t2 - t) / (t2 - t0)) * a1x + ((t - t0) / (t2 - t0)) * a2x;
      const b1y = ((t2 - t) / (t2 - t0)) * a1y + ((t - t0) / (t2 - t0)) * a2y;
      const b2x = ((t3 - t) / (t3 - t1)) * a2x + ((t - t1) / (t3 - t1)) * a3x;
      const b2y = ((t3 - t) / (t3 - t1)) * a2y + ((t - t1) / (t3 - t1)) * a3y;

      const cx = ((t2 - t) / (t2 - t1)) * b1x + ((t - t1) / (t2 - t1)) * b2x;
      const cy = ((t2 - t) / (t2 - t1)) * b1y + ((t - t1) / (t2 - t1)) * b2y;
      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        out.push({ x: cx, y: cy });
      }
    }
    return out;
  }

  function tessellateStrokePoints(rawPts, isHighlighter = false) {
    if (!rawPts || rawPts.length === 0) return [];
    if (rawPts.length === 1) return [{ x: rawPts[0].x, y: rawPts[0].y }];

    // 近接ノイズ点除去
    const pts = [rawPts[0]];
    const minGapSq = isHighlighter ? 0.64 : 0.09;
    for (let i = 1; i < rawPts.length; i++) {
      const p = rawPts[i];
      const prev = pts[pts.length - 1];
      if (distSq(prev.x, prev.y, p.x, p.y) >= minGapSq) pts.push(p);
    }
    const lastRaw = rawPts[rawPts.length - 1];
    if (pts.length === 1 || distSq(pts[pts.length - 1].x, pts[pts.length - 1].y, lastRaw.x, lastRaw.y) > 0.01) {
      pts.push(lastRaw);
    }
    if (pts.length === 2) return [{ x: pts[0].x, y: pts[0].y }, { x: pts[1].x, y: pts[1].y }];

    const targetStep = isHighlighter ? 2.2 : 1.15;
    const maxSteps = isHighlighter ? 10 : 14;
    const result = [{ x: pts[0].x, y: pts[0].y }];

    for (let i = 0; i < pts.length - 1; i++) {
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p0 = i > 0 ? pts[i - 1] : { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y };
      const p3 = i + 2 < pts.length ? pts[i + 2] : { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y };
      const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const steps = chord < 0.8 ? 1 : Math.max(2, Math.min(maxSteps, Math.ceil(chord / targetStep)));
      const seg = evalCentripetalSegment(p0, p1, p2, p3, steps);
      for (const sp of seg) result.push(sp);
    }
    return result;
  }

  // 独立丸端カプセル SVG パス (M x0 y0 L x1 y1 ...)
  // 急カーブ・太い蛍光ペンの WebKit 自己交差欠けを根本防止
  function buildCapsuleSvgPathD(points, isHighlighter) {
    const dense = tessellateStrokePoints(points, isHighlighter);
    if (dense.length === 0) return '';
    if (dense.length === 1) {
      const p = dense[0];
      return `M ${p.x.toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 0.01).toFixed(2)} ${p.y.toFixed(2)}`;
    }
    const parts = new Array(dense.length - 1);
    for (let i = 1; i < dense.length; i++) {
      const a = dense[i - 1], b = dense[i];
      parts[i - 1] = `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} L ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
    }
    return parts.join(' ');
  }

  // PDF 書き出し用: コンパクトな 3 次ベジェ SVG パス (M ... C ...)
  function buildCubicPdfPathD(rawPts) {
    if (!rawPts || rawPts.length === 0) return '';
    if (rawPts.length === 1) return '';
    const pts = [rawPts[0]];
    for (let i = 1; i < rawPts.length; i++) {
      const p = rawPts[i], prev = pts[pts.length - 1];
      if (distSq(prev.x, prev.y, p.x, p.y) >= 0.09) pts.push(p);
    }
    const lastRaw = rawPts[rawPts.length - 1];
    if (distSq(pts[pts.length - 1].x, pts[pts.length - 1].y, lastRaw.x, lastRaw.y) > 0.01) {
      pts.push(lastRaw);
    }
    if (pts.length === 2) {
      return `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)} L ${pts[1].x.toFixed(2)} ${pts[1].y.toFixed(2)}`;
    }
    const parts = [`M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`];
    for (let i = 0; i < pts.length - 1; i++) {
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p0 = i > 0 ? pts[i - 1] : { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y };
      const p3 = i + 2 < pts.length ? pts[i + 2] : { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y };
      const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const maxH = chord * 0.45;

      let t1x = (p2.x - p0.x) / 6, t1y = (p2.y - p0.y) / 6;
      const l1 = Math.hypot(t1x, t1y);
      if (l1 > maxH && l1 > 1e-6) { t1x *= maxH / l1; t1y *= maxH / l1; }

      let t2x = (p3.x - p1.x) / 6, t2y = (p3.y - p1.y) / 6;
      const l2 = Math.hypot(t2x, t2y);
      if (l2 > maxH && l2 > 1e-6) { t2x *= maxH / l2; t2y *= maxH / l2; }

      const c1x = p1.x + t1x, c1y = p1.y + t1y;
      const c2x = p2.x - t2x, c2y = p2.y - t2y;
      parts.push(`C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`);
    }
    return parts.join(' ');
  }

  // 部分消去: ポリラインを円 (cx, cy, r) の外側だけへ正確に分割
  function splitPolylineByCircle(points, cx, cy, r) {
    const r2 = r * r;
    if (points.length === 1) {
      return distSq(cx, cy, points[0].x, points[0].y) <= r2 ? { changed: true, fragments: [] } : { changed: false, fragments: [points] };
    }
    let changed = false;
    const fragments = [];
    let cur = distSq(cx, cy, points[0].x, points[0].y) > r2 ? [{ x: points[0].x, y: points[0].y }] : null;
    if (cur === null) changed = true;

    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const fx = a.x - cx, fy = a.y - cy;
      const dx = b.x - a.x, dy = b.y - a.y;
      const A = dx * dx + dy * dy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - r2;

      if (A < 1e-9) {
        if (C > 0) {
          if (!cur) cur = [{ x: a.x, y: a.y }];
        } else {
          changed = true;
          if (cur && cur.length >= 2) fragments.push(cur);
          cur = null;
        }
        continue;
      }

      const disc = B * B - 4 * A * C;
      if (disc <= 0) {
        if (C > 0) {
          if (!cur) cur = [{ x: a.x, y: a.y }];
          cur.push({ x: b.x, y: b.y });
        } else {
          changed = true;
          if (cur && cur.length >= 2) fragments.push(cur);
          cur = null;
        }
        continue;
      }

      const sq = Math.sqrt(disc);
      const t1 = (-B - sq) / (2 * A);
      const t2 = (-B + sq) / (2 * A);

      if (t2 <= 0 || t1 >= 1) {
        if (!cur) cur = [{ x: a.x, y: a.y }];
        cur.push({ x: b.x, y: b.y });
      } else {
        changed = true;
        if (t1 > 1e-6) {
          const tt = Math.min(1, t1);
          if (!cur) cur = [{ x: a.x, y: a.y }];
          cur.push({ x: a.x + dx * tt, y: a.y + dy * tt });
          if (cur.length >= 2) fragments.push(cur);
          cur = null;
        } else if (cur) {
          if (cur.length >= 2) fragments.push(cur);
          cur = null;
        }
        if (t2 < 1 - 1e-6) {
          const tt = Math.max(0, t2);
          cur = [{ x: a.x + dx * tt, y: a.y + dy * tt }, { x: b.x, y: b.y }];
        } else {
          cur = null;
        }
      }
    }
    if (cur && cur.length >= 2) fragments.push(cur);
    return { changed, fragments };
  }

  function computeBBox(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY };
  }

  function createSvgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
    }
    return el;
  }

  class InkDocumentEngine {
    constructor(containerEl, opts = {}) {
      this.container = containerEl;
      this.onDirtyChange = opts.onDirtyChange || (() => {});
      this.onPageChange = opts.onPageChange || (() => {});
      this.onHistoryChange = opts.onHistoryChange || (() => {});

      this.basePdfBytes = null;
      this.pdfDoc = null;
      this.pageCount = 0;
      this.pageSizes = [];
      this.scale = 1.25;

      this.tool = 'pen';
      this.color = '#111827';
      this.width = 2.0;
      this.highlighterColor = '#fde047';
      this.highlighterWidth = 10.0;
      this.eraserWidth = 16;
      this.eraserMode = 'stroke'; // 'stroke' | 'partial'
      this.pencilOnly = false;

      this.strokesByPage = new Map();
      this.undoStack = [];
      this.redoStack = [];
      this.dirty = false;
      this.pageViews = new Map();
      this.activeDraw = null;
      this.nextStrokeId = 1;
      this._rafId = 0;
    }

    setTool(t) {
      this.tool = t;
      this.hideAllEraserRings();
      this.updateCursors();
    }
    setColor(c) {
      if (this.tool === 'highlighter') this.highlighterColor = c;
      else if (this.tool === 'pen') this.color = c;
    }
    setPenColor(c) { this.color = c; }
    setHighlighterColor(c) { this.highlighterColor = c; }
    setWidth(w) {
      const val = Number(w);
      if (!Number.isFinite(val) || val <= 0) return;
      if (this.tool === 'highlighter') this.highlighterWidth = val;
      else if (this.tool === 'eraser') this.eraserWidth = val;
      else this.width = val;
    }
    setPenWidth(w) { const v = Number(w); if (v > 0) this.width = v; }
    setHighlighterWidth(w) { const v = Number(w); if (v > 0) this.highlighterWidth = v; }
    setEraserWidth(w) {
      const v = Number(w);
      if (v > 0) this.eraserWidth = v;
    }
    setEraserMode(mode) {
      this.eraserMode = mode === 'partial' ? 'partial' : 'stroke';
    }
    setPencilOnly(flag) {
      this.pencilOnly = Boolean(flag);
      this.updateCursors();
    }
    setScale(s) {
      this.scale = Math.max(0.6, Math.min(2.6, Number(s) || 1.25));
      return this.renderAllPages();
    }

    markDirty(flag = true) {
      this.dirty = flag;
      this.onDirtyChange(this.dirty);
    }

    _notifyHistory() {
      this.onHistoryChange(this.undoStack.length > 0, this.redoStack.length > 0);
    }

    hideAllEraserRings() {
      for (const pv of this.pageViews.values()) {
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
      }
    }

    _showEraserRing(pv, localX, localY) {
      if (!pv.eraserRing) return;
      const d = Math.max(4, this.eraserWidth * this.scale);
      pv.eraserRing.style.width = d.toFixed(1) + 'px';
      pv.eraserRing.style.height = d.toFixed(1) + 'px';
      pv.eraserRing.style.transform = `translate3d(${(localX - d / 2).toFixed(1)}px, ${(localY - d / 2).toFixed(1)}px, 0)`;
      pv.eraserRing.style.display = 'block';
    }

    async createBlankPdf(templateKey = 'grid', initialPages = 1) {
      if (!global.PDFLib) throw new Error('pdf-lib が読み込まれていません。');
      const { PDFDocument, rgb } = global.PDFLib;
      const doc = await PDFDocument.create();
      for (let i = 0; i < initialPages; i++) {
        this._appendTemplatePageToPdfLib(doc, rgb, templateKey);
      }
      return await doc.save();
    }

    _appendTemplatePageToPdfLib(doc, rgb, templateKey) {
      const tpl = TEMPLATES[templateKey] || TEMPLATES.grid;
      const page = doc.addPage([A4_W, A4_H]);
      page.drawRectangle({ x: 0, y: 0, width: A4_W, height: A4_H, color: rgb(1, 1, 1) });
      if (!tpl.line) return page;
      const c = hexToRgb01(tpl.line);
      const lineColor = rgb(c.r, c.g, c.b);

      if (templateKey === 'grid') {
        // A4 横幅 210mm = 42 マスにぴったり揃え、端ぎりぎりまで全面描画
        const cols = Math.round(A4_W / tpl.step); // 42
        const step = A4_W / cols;                 // 14.1733 pt
        const rows = Math.floor(A4_H / step);     // 59
        const yOffset = (A4_H - rows * step) / 2; // 約 2.83 pt (1.0 mm)

        for (let i = 0; i <= cols; i++) {
          const x = i === 0 ? 0.225 : (i === cols ? A4_W - 0.225 : i * step);
          page.drawLine({ start: { x, y: 0 }, end: { x, y: A4_H }, thickness: 0.45, color: lineColor });
        }
        for (let j = 0; j <= rows; j++) {
          const y = yOffset + j * step;
          page.drawLine({ start: { x: 0, y }, end: { x: A4_W, y }, thickness: 0.45, color: lineColor });
        }
      } else if (templateKey === 'lined') {
        const marginX = 16;
        const marginY = 24;
        for (let y = A4_H - 42; y >= marginY; y -= tpl.step) {
          page.drawLine({ start: { x: marginX, y }, end: { x: A4_W - marginX, y }, thickness: 0.55, color: lineColor });
        }
      } else if (templateKey === 'dot') {
        const cols = Math.round(A4_W / tpl.step);
        const step = A4_W / cols;
        const rows = Math.floor(A4_H / step);
        const yOffset = (A4_H - rows * step) / 2;
        for (let i = 1; i < cols; i++) {
          const x = i * step;
          for (let j = 0; j <= rows; j++) {
            const y = yOffset + j * step;
            page.drawCircle({ x, y, size: 0.72, color: lineColor });
          }
        }
      }
      return page;
    }

    async loadPdfBytes(arrayBufferOrUint8, preserveScroll = false) {
      if (!global.pdfjsLib) throw new Error('PDF.js が読み込まれていません。');
      const prevTop = preserveScroll ? this.container.scrollTop : 0;
      const prevLeft = preserveScroll ? this.container.scrollLeft : 0;
      const copyBytes = arrayBufferOrUint8 instanceof Uint8Array
        ? new Uint8Array(arrayBufferOrUint8)
        : new Uint8Array(arrayBufferOrUint8.slice(0));
      this.basePdfBytes = copyBytes;
      this.strokesByPage.clear();
      this.undoStack = [];
      this.redoStack = [];
      this.markDirty(false);
      this._notifyHistory();

      const loadingTask = global.pdfjsLib.getDocument({ data: new Uint8Array(copyBytes) });
      this.pdfDoc = await loadingTask.promise;
      this.pageCount = this.pdfDoc.numPages;
      this.pageSizes = [];
      for (let i = 1; i <= this.pageCount; i++) {
        const page = await this.pdfDoc.getPage(i);
        const vp = page.getViewport({ scale: 1.0 });
        this.pageSizes.push({ width: vp.width, height: vp.height });
      }
      await this.renderAllPages();
      if (preserveScroll) {
        this.container.scrollTop = prevTop;
        this.container.scrollLeft = prevLeft;
      }
      this.onPageChange(1, this.pageCount);
    }

    async addBlankPage(templateKey = 'grid') {
      const mergedBytes = await this.exportFlattenedPdfBytes();
      const { PDFDocument, rgb } = global.PDFLib;
      const doc = await PDFDocument.load(mergedBytes);
      this._appendTemplatePageToPdfLib(doc, rgb, templateKey);
      const nextBytes = await doc.save();
      await this.loadPdfBytes(nextBytes, false);
      this.markDirty(true);
      this.scrollToPage(this.pageCount);
    }

    scrollToPage(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (pv && pv.wrapper) pv.wrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    updateCursors() {
      const cursor = this.tool === 'pan' ? 'grab' : (this.tool === 'eraser' ? 'none' : 'crosshair');
      const touchAction = (this.tool === 'pan' || this.pencilOnly) ? 'pan-x pan-y pinch-zoom' : 'none';
      for (const pv of this.pageViews.values()) {
        if (pv.liveSvg) {
          pv.liveSvg.style.cursor = cursor;
          pv.liveSvg.style.touchAction = touchAction;
          pv.liveSvg.style.pointerEvents = this.tool === 'pan' ? 'none' : 'auto';
        }
      }
    }

    async renderAllPages() {
      if (!this.pdfDoc) return;
      this.container.innerHTML = '';
      this.pageViews.clear();
      const rawDpr = Math.min(global.devicePixelRatio || 1, 2.5);

      for (let pageNum = 1; pageNum <= this.pageCount; pageNum++) {
        const page = await this.pdfDoc.getPage(pageNum);
        const baseVp = page.getViewport({ scale: 1.0 });
        const vp = page.getViewport({ scale: this.scale });
        const maxSide = Math.max(vp.width, vp.height);
        const dpr = Math.min(rawDpr, 4096 / Math.max(1, maxSide));

        const wrapper = document.createElement('div');
        wrapper.className = 'ink-page-wrap';
        wrapper.dataset.page = String(pageNum);
        wrapper.style.width = vp.width + 'px';
        wrapper.style.height = vp.height + 'px';

        // ベース PDF レイヤー
        const pdfCanvas = document.createElement('canvas');
        pdfCanvas.className = 'ink-pdf-canvas';
        pdfCanvas.width = Math.max(1, Math.floor(vp.width * dpr));
        pdfCanvas.height = Math.max(1, Math.floor(vp.height * dpr));
        pdfCanvas.style.width = vp.width + 'px';
        pdfCanvas.style.height = vp.height + 'px';

        // 確定済み SVG ベクターレイヤー
        const inkSvg = createSvgEl('svg', {
          class: 'ink-svg',
          viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
          width: vp.width,
          height: vp.height,
          'shape-rendering': 'geometricPrecision'
        });
        const hlLayer = createSvgEl('g', { class: 'svg-hl-layer' });
        const penLayer = createSvgEl('g', { class: 'svg-pen-layer' });
        inkSvg.appendChild(hlLayer);
        inkSvg.appendChild(penLayer);

        // 描画中専用 SVG レイヤー (イベント受信)
        const liveSvg = createSvgEl('svg', {
          class: 'live-svg',
          viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
          width: vp.width,
          height: vp.height,
          'shape-rendering': 'geometricPrecision'
        });
        const liveHlLayer = createSvgEl('g', { class: 'live-hl-layer' });
        const livePenLayer = createSvgEl('g', { class: 'live-pen-layer' });
        liveSvg.appendChild(liveHlLayer);
        liveSvg.appendChild(livePenLayer);

        // 消しゴム有効範囲（赤丸）
        const eraserRing = document.createElement('div');
        eraserRing.className = 'eraser-cursor-ring';

        const badge = document.createElement('div');
        badge.className = 'ink-page-badge';
        badge.textContent = `${pageNum} / ${this.pageCount}`;

        wrapper.appendChild(pdfCanvas);
        wrapper.appendChild(inkSvg);
        wrapper.appendChild(liveSvg);
        wrapper.appendChild(eraserRing);
        wrapper.appendChild(badge);
        this.container.appendChild(wrapper);

        const pdfCtx = pdfCanvas.getContext('2d');
        pdfCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: pdfCtx, viewport: vp }).promise;

        const pv = {
          wrapper, pdfCanvas, inkSvg, hlLayer, penLayer,
          liveSvg, liveHlLayer, livePenLayer, eraserRing,
          baseW: baseVp.width, baseH: baseVp.height,
          width: vp.width, height: vp.height, pageNum
        };
        this.pageViews.set(pageNum, pv);
        this._bindPointerEvents(pv);
        this.redrawInkPage(pageNum);
      }
      this.updateCursors();
    }

    _makeStrokePathEl(s) {
      const isHl = s.tool === 'highlighter';
      const d = buildCapsuleSvgPathD(s.points, isHl);
      return createSvgEl('path', {
        d,
        fill: 'none',
        stroke: s.color,
        'stroke-width': s.width,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'stroke-opacity': '1',
        'data-sid': s.id
      });
    }

    _scheduleLiveUpdate() {
      if (this._rafId) return;
      this._rafId = global.requestAnimationFrame(() => {
        this._rafId = 0;
        const ad = this.activeDraw;
        if (!ad || ad.mode !== 'draw' || !ad.livePath) return;
        ad.livePath.setAttribute('d', buildCapsuleSvgPathD(ad.stroke.points, ad.stroke.tool === 'highlighter'));
      });
    }

    _bindPointerEvents(pv) {
      const target = pv.liveSvg;

      // iPadOS Safari: Pencil専用モード時にスタイラス接触だけスクロール抑止し、指1本スクロール・2本指ピンチを生かす
      const handleTouch = (e) => {
        if (this.tool === 'pan') return;
        if (e.touches && e.touches.length > 1) return; // 2本指ピンチズームは常に許可
        const t = e.touches && e.touches[0];
        if (!t) return;
        if (!this.pencilOnly || t.touchType === 'stylus') {
          e.preventDefault();
        }
      };
      target.addEventListener('touchstart', handleTouch, { passive: false });
      target.addEventListener('touchmove', handleTouch, { passive: false });

      const getCoords = (e) => {
        const rect = target.getBoundingClientRect();
        const lx = e.clientX - rect.left;
        const ly = e.clientY - rect.top;
        const sx = lx / (rect.width / pv.baseW);
        const sy = ly / (rect.height / pv.baseH);
        const tMs = (typeof e.timeStamp === 'number' && e.timeStamp > 0) ? e.timeStamp : performance.now();
        return { x: sx, y: sy, lx, ly, tMs };
      };

      target.addEventListener('pointerdown', (e) => {
        if (this.tool === 'pan') return;
        if (this.pencilOnly && e.pointerType === 'touch') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        try { target.setPointerCapture(e.pointerId); } catch (_) {}

        const c = getCoords(e);
        this.onPageChange(pv.pageNum, this.pageCount);

        if (this.tool === 'eraser') {
          this._showEraserRing(pv, c.lx, c.ly);
          const curList = this.strokesByPage.get(pv.pageNum) || [];
          this.activeDraw = {
            mode: 'eraser',
            pointerId: e.pointerId,
            pageNum: pv.pageNum,
            prevX: c.x,
            prevY: c.y,
            before: curList.slice(),
            changed: false
          };
          this._eraseSweep(pv.pageNum, c.x, c.y, c.x, c.y);
          return;
        }

        const isHl = this.tool === 'highlighter';
        const w = isHl ? this.highlighterWidth : this.width;
        const filter = isHl
          ? new OneEuro2D(1.0, 0.03, 1.0)
          : (w <= 2.5 ? new OneEuro2D(1.15, 0.045, 1.0) : new OneEuro2D(1.35, 0.055, 1.0));
        const fp = filter.filter(c.x, c.y, c.tMs);

        const stroke = {
          id: this.nextStrokeId++,
          tool: this.tool,
          color: isHl ? this.highlighterColor : this.color,
          width: w,
          opacity: isHl ? 0.34 : 1.0,
          points: [{ x: fp.x, y: fp.y }]
        };
        const livePath = this._makeStrokePathEl(stroke);
        (isHl ? pv.liveHlLayer : pv.livePenLayer).appendChild(livePath);

        this.activeDraw = {
          mode: 'draw',
          pointerId: e.pointerId,
          pageNum: pv.pageNum,
          stroke,
          filter,
          livePath,
          lastRaw: c
        };
      });

      target.addEventListener('pointermove', (e) => {
        const c = getCoords(e);

        // 消しゴム時のホバー追従（Apple Pencil ホバー・マウス移動）
        if (this.tool === 'eraser' && (!this.pencilOnly || e.pointerType !== 'touch')) {
          this._showEraserRing(pv, c.lx, c.ly);
        }

        const ad = this.activeDraw;
        if (!ad || ad.pointerId !== e.pointerId || ad.pageNum !== pv.pageNum) return;
        e.preventDefault();

        const rawEvents = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : [];
        const events = rawEvents && rawEvents.length ? rawEvents : [e];

        if (ad.mode === 'eraser') {
          for (const ev of events) {
            const p = getCoords(ev);
            this._eraseSweep(pv.pageNum, ad.prevX, ad.prevY, p.x, p.y);
            ad.prevX = p.x;
            ad.prevY = p.y;
          }
          return;
        }

        const arr = ad.stroke.points;
        for (const ev of events) {
          const p = getCoords(ev);
          const fp = ad.filter.filter(p.x, p.y, p.tMs);
          const prev = arr[arr.length - 1];
          if (!prev || distSq(prev.x, prev.y, fp.x, fp.y) >= 0.0625) {
            arr.push({ x: fp.x, y: fp.y });
          }
          ad.lastRaw = p;
        }
        this._scheduleLiveUpdate();
      });

      target.addEventListener('pointerenter', (e) => {
        if (this.tool === 'eraser' && (!this.pencilOnly || e.pointerType !== 'touch')) {
          const c = getCoords(e);
          this._showEraserRing(pv, c.lx, c.ly);
        }
      });

      target.addEventListener('pointerleave', () => {
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
      });

      const finish = (e) => {
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
        const ad = this.activeDraw;
        if (!ad || ad.pointerId !== e.pointerId) return;

        if (this._rafId) {
          global.cancelAnimationFrame(this._rafId);
          this._rafId = 0;
        }

        if (ad.mode === 'draw') {
          const arr = ad.stroke.points;
          if (ad.lastRaw && arr.length >= 1) {
            const prev = arr[arr.length - 1];
            const d2 = distSq(prev.x, prev.y, ad.lastRaw.x, ad.lastRaw.y);
            if (d2 >= 0.16 && d2 <= 225) {
              // 終点の自然な追従（ハネ・ハライの欠け防止）
              arr.push({ x: prev.x * 0.35 + ad.lastRaw.x * 0.65, y: prev.y * 0.35 + ad.lastRaw.y * 0.65 });
            }
          }
          if (ad.livePath && ad.livePath.parentNode) ad.livePath.parentNode.removeChild(ad.livePath);
          const list = this.strokesByPage.get(pv.pageNum) || [];
          list.push(ad.stroke);
          this.strokesByPage.set(pv.pageNum, list);

          const committedEl = this._makeStrokePathEl(ad.stroke);
          (ad.stroke.tool === 'highlighter' ? pv.hlLayer : pv.penLayer).appendChild(committedEl);

          this.undoStack.push({ type: 'add', pageNum: pv.pageNum, stroke: ad.stroke });
          this.redoStack = [];
          this.markDirty(true);
          this._notifyHistory();
        } else if (ad.mode === 'eraser' && ad.changed) {
          const after = (this.strokesByPage.get(pv.pageNum) || []).slice();
          this.undoStack.push({ type: 'replacePage', pageNum: pv.pageNum, before: ad.before, after });
          this.redoStack = [];
          this.markDirty(true);
          this._notifyHistory();
        }
        this.activeDraw = null;
      };

      target.addEventListener('pointerup', finish);
      target.addEventListener('pointercancel', finish);
    }

    _eraseSweep(pageNum, x0, y0, x1, y1) {
      const r = Math.max(2, this.eraserWidth / 2);
      const dist = Math.hypot(x1 - x0, y1 - y0);
      const stepLen = Math.max(1.5, r * 0.4);
      const steps = Math.max(1, Math.ceil(dist / stepLen));
      let anyChanged = false;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        if (this._eraseAt(pageNum, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r)) {
          anyChanged = true;
        }
      }
      if (anyChanged) {
        if (this.activeDraw) this.activeDraw.changed = true;
        this.redrawInkPage(pageNum);
      }
    }

    _eraseAt(pageNum, x, y, r) {
      const list = this.strokesByPage.get(pageNum);
      if (!list || list.length === 0) return false;
      let changed = false;

      if (this.eraserMode === 'partial') {
        const nextList = [];
        for (let i = 0; i < list.length; i++) {
          const s = list[i];
          const dense = s._dense || tessellateStrokePoints(s.points, s.tool === 'highlighter');
          s._dense = dense;
          const bb = s._bbox || computeBBox(dense);
          s._bbox = bb;
          if (x + r < bb.minX - s.width * 0.5 || x - r > bb.maxX + s.width * 0.5 ||
              y + r < bb.minY - s.width * 0.5 || y - r > bb.maxY + s.width * 0.5) {
            nextList.push(s);
            continue;
          }
          const res = splitPolylineByCircle(dense, x, y, r);
          if (!res.changed) {
            nextList.push(s);
            continue;
          }
          changed = true;
          for (const frag of res.fragments) {
            nextList.push({
              id: this.nextStrokeId++,
              tool: s.tool,
              color: s.color,
              width: s.width,
              opacity: s.opacity,
              points: frag
            });
          }
        }
        if (changed) this.strokesByPage.set(pageNum, nextList);
        return changed;
      }

      // ストローク消去（赤丸フチが線の太さを含めたインクに触れた瞬間に消去）
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        const pts = s._dense || tessellateStrokePoints(s.points, s.tool === 'highlighter');
        s._dense = pts;
        const bb = s._bbox || computeBBox(pts);
        s._bbox = bb;
        const effR = r + s.width * 0.5;
        if (x + effR < bb.minX || x - effR > bb.maxX || y + effR < bb.minY || y - effR > bb.maxY) {
          continue;
        }
        const effRSq = effR * effR;
        let hit = false;
        if (pts.length === 1) {
          hit = distSq(x, y, pts[0].x, pts[0].y) <= effRSq;
        } else {
          for (let j = 1; j < pts.length; j++) {
            if (distToSegmentSq(x, y, pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y) <= effRSq) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          list.splice(i, 1);
          changed = true;
        }
      }
      return changed;
    }

    undo() {
      const act = this.undoStack.pop();
      if (!act) return;
      if (act.type === 'add') {
        const list = this.strokesByPage.get(act.pageNum) || [];
        const idx = list.lastIndexOf(act.stroke);
        if (idx !== -1) list.splice(idx, 1);
        this.strokesByPage.set(act.pageNum, list);
      } else if (act.type === 'replacePage') {
        this.strokesByPage.set(act.pageNum, act.before.slice());
      }
      this.redoStack.push(act);
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
      this._notifyHistory();
    }

    redo() {
      const act = this.redoStack.pop();
      if (!act) return;
      if (act.type === 'add') {
        const list = this.strokesByPage.get(act.pageNum) || [];
        list.push(act.stroke);
        this.strokesByPage.set(act.pageNum, list);
      } else if (act.type === 'replacePage') {
        this.strokesByPage.set(act.pageNum, act.after.slice());
      }
      this.undoStack.push(act);
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
      this._notifyHistory();
    }

    redrawInkPage(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (!pv) return;
      pv.hlLayer.innerHTML = '';
      pv.penLayer.innerHTML = '';

      const list = this.strokesByPage.get(pageNum) || [];
      for (const s of list) {
        if (!s.points || s.points.length === 0) continue;
        const pathEl = this._makeStrokePathEl(s);
        (s.tool === 'highlighter' ? pv.hlLayer : pv.penLayer).appendChild(pathEl);
      }
    }

    async exportFlattenedPdfBytes() {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      if (!global.PDFLib) throw new Error('pdf-lib が読み込まれていません。');
      const { PDFDocument, rgb, LineCapStyle, LineJoinStyle, BlendMode } = global.PDFLib;
      const doc = await PDFDocument.load(this.basePdfBytes);
      const pages = doc.getPages();

      for (const [pageNum, strokes] of this.strokesByPage.entries()) {
        if (!strokes || strokes.length === 0) continue;
        const page = pages[pageNum - 1];
        if (!page) continue;
        const box = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) || { x: 0, y: 0, ...page.getSize() };
        const originX = box.x || 0;
        const originTopY = (box.y || 0) + (box.height || page.getSize().height);

        // 蛍光ペン → ペンの順で描画（文字がくっきり残る）
        const ordered = [
          ...strokes.filter(s => s.tool === 'highlighter'),
          ...strokes.filter(s => s.tool !== 'highlighter')
        ];

        for (const s of ordered) {
          if (!s.points || s.points.length === 0) continue;
          const c = hexToRgb01(s.color);
          const colorObj = rgb(c.r, c.g, c.b);
          const pts = s.points;

          if (pts.length === 1) {
            page.drawCircle({
              x: originX + pts[0].x,
              y: originTopY - pts[0].y,
              size: Math.max(0.3, s.width / 2),
              color: colorObj,
              opacity: s.opacity
            });
            continue;
          }

          const d = buildCubicPdfPathD(pts);
          if (!d) continue;
          const baseOpts = {
            x: originX,
            y: originTopY,
            borderColor: colorObj,
            borderWidth: s.width,
            borderOpacity: s.opacity,
            borderLineCap: LineCapStyle.Round
          };
          try {
            const richOpts = { ...baseOpts };
            if (LineJoinStyle && LineJoinStyle.Round !== undefined) richOpts.borderLineJoin = LineJoinStyle.Round;
            if (s.tool === 'highlighter' && BlendMode && BlendMode.Multiply !== undefined) richOpts.blendMode = BlendMode.Multiply;
            page.drawSvgPath(d, richOpts);
          } catch (_) {
            page.drawSvgPath(d, baseOpts);
          }
        }
      }
      return await doc.save();
    }
  }

  global.InkEngine = { TEMPLATES, InkDocumentEngine };
})(window);