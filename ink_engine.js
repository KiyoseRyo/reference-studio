// =========================================================================
// ReferenceStudio v3.1 - ベクター手書き & PDF 書き込みエンジン (iPad Apple Pencil 最適化)
// PDF.js (表示) + HTML5 Canvas (60fps ベクター描画 + Palm Rejection) + pdf-lib (PDF 書き出し)
// =========================================================================
(function (global) {
  'use strict';

  const TEMPLATES = {
    grid: { name: '5mm 方眼', bg: '#ffffff', line: '#e2e8f0', step: 14.17 },
    lined: { name: '横罫線 (7mm)', bg: '#ffffff', line: '#cbd5e1', step: 19.84 },
    dot: { name: 'ドット方眼', bg: '#ffffff', line: '#cbd5e1', step: 14.17 },
    blank: { name: '無地', bg: '#ffffff', line: null, step: 0 }
  };

  const A4_W = 595.28;
  const A4_H = 841.89;

  function hexToRgb01(hex) {
    const clean = String(hex || '#111827').replace('#', '');
    const n = parseInt(clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean, 16);
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
  }

  function distToSegmentSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    if (dx === 0 && dy === 0) return (px - x1) ** 2 + (py - y1) ** 2;
    let t = ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy);
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx, cy = y1 + t * dy;
    return (px - cx) ** 2 + (py - cy) ** 2;
  }

  class InkDocumentEngine {
    constructor(containerEl, opts = {}) {
      this.container = containerEl;
      this.onDirtyChange = opts.onDirtyChange || (() => {});
      this.onPageChange = opts.onPageChange || (() => {});

      this.basePdfBytes = null;
      this.pdfDoc = null;
      this.pageCount = 0;
      this.pageSizes = [];
      this.scale = 1.25;

      this.tool = 'pen';
      this.color = '#111827';
      this.width = 2.2;
      this.highlighterColor = '#fde047';
      this.highlighterWidth = 14;
      this.pencilOnly = false;
      this.smoothing = true;

      this.strokesByPage = new Map();
      this.undoStack = [];
      this.redoStack = [];
      this.dirty = false;
      this.pageViews = new Map();
      this.activeDraw = null;
    }

    setTool(t) { this.tool = t; this.updateCursors(); }
    setColor(c) {
      if (this.tool === 'highlighter') this.highlighterColor = c;
      else this.color = c;
    }
    setWidth(w) {
      if (this.tool === 'highlighter') this.highlighterWidth = w;
      else this.width = w;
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
      const margin = 24;
      if (templateKey === 'grid') {
        for (let x = margin; x <= A4_W - margin; x += tpl.step) {
          page.drawLine({ start: { x, y: margin }, end: { x, y: A4_H - margin }, thickness: 0.45, color: lineColor });
        }
        for (let y = margin; y <= A4_H - margin; y += tpl.step) {
          page.drawLine({ start: { x: margin, y }, end: { x: A4_W - margin, y }, thickness: 0.45, color: lineColor });
        }
      } else if (templateKey === 'lined') {
        for (let y = A4_H - 54; y >= margin; y -= tpl.step) {
          page.drawLine({ start: { x: margin, y }, end: { x: A4_W - margin, y }, thickness: 0.55, color: lineColor });
        }
      } else if (templateKey === 'dot') {
        for (let x = margin; x <= A4_W - margin; x += tpl.step) {
          for (let y = margin; y <= A4_H - margin; y += tpl.step) {
            page.drawCircle({ x, y, size: 0.75, color: lineColor });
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
      const cursor = this.tool === 'pan' ? 'grab' : (this.tool === 'eraser' ? 'cell' : 'crosshair');
      // Pencil専用モードが ON のときは指でのスクロール/ピンチを許可しつつ、スタイラス入力のみ描画する
      const touchAction = (this.tool === 'pan' || this.pencilOnly) ? 'pan-x pan-y pinch-zoom' : 'none';
      for (const pv of this.pageViews.values()) {
        if (pv.inkCanvas) {
          pv.inkCanvas.style.cursor = cursor;
          pv.inkCanvas.style.touchAction = touchAction;
        }
      }
    }

    async renderAllPages() {
      if (!this.pdfDoc) return;
      this.container.innerHTML = '';
      this.pageViews.clear();
      const dpr = Math.min(global.devicePixelRatio || 1, 2);

      for (let pageNum = 1; pageNum <= this.pageCount; pageNum++) {
        const page = await this.pdfDoc.getPage(pageNum);
        const vp = page.getViewport({ scale: this.scale });

        const wrapper = document.createElement('div');
        wrapper.className = 'ink-page-wrap';
        wrapper.dataset.page = String(pageNum);
        wrapper.style.width = vp.width + 'px';
        wrapper.style.height = vp.height + 'px';

        const pdfCanvas = document.createElement('canvas');
        pdfCanvas.className = 'ink-pdf-canvas';
        pdfCanvas.width = Math.floor(vp.width * dpr);
        pdfCanvas.height = Math.floor(vp.height * dpr);
        pdfCanvas.style.width = vp.width + 'px';
        pdfCanvas.style.height = vp.height + 'px';

        const inkCanvas = document.createElement('canvas');
        inkCanvas.className = 'ink-draw-canvas';
        inkCanvas.width = Math.floor(vp.width * dpr);
        inkCanvas.height = Math.floor(vp.height * dpr);
        inkCanvas.style.width = vp.width + 'px';
        inkCanvas.style.height = vp.height + 'px';

        const badge = document.createElement('div');
        badge.className = 'ink-page-badge';
        badge.textContent = `${pageNum} / ${this.pageCount}`;

        wrapper.appendChild(pdfCanvas);
        wrapper.appendChild(inkCanvas);
        wrapper.appendChild(badge);
        this.container.appendChild(wrapper);

        const pdfCtx = pdfCanvas.getContext('2d');
        pdfCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: pdfCtx, viewport: vp }).promise;

        const pv = { wrapper, pdfCanvas, inkCanvas, width: vp.width, height: vp.height, dpr, pageNum };
        this.pageViews.set(pageNum, pv);
        this._bindPointerEvents(pv);
        this.redrawInkPage(pageNum);
      }
      this.updateCursors();
    }

    _bindPointerEvents(pv) {
      const canvas = pv.inkCanvas;

      // iPadOS Safari: Pencil専用モード時にスタイラス接触だけスクロール抑止し、指スクロールを生かす
      const handleTouch = (e) => {
        if (this.tool === 'pan') return;
        const t = e.touches && e.touches[0];
        if (!t) return;
        if (!this.pencilOnly || t.touchType === 'stylus') {
          e.preventDefault();
        }
      };
      canvas.addEventListener('touchstart', handleTouch, { passive: false });
      canvas.addEventListener('touchmove', handleTouch, { passive: false });

      const getPdfPt = (e) => {
        const rect = canvas.getBoundingClientRect();
        const sx = (e.clientX - rect.left) / this.scale;
        const sy = (e.clientY - rect.top) / this.scale;
        const p = (e.pointerType === 'pen' && e.pressure > 0) ? e.pressure : 0.5;
        return { x: sx, y: sy, p };
      };

      canvas.addEventListener('pointerdown', (e) => {
        if (this.tool === 'pan') return;
        if (this.pencilOnly && e.pointerType === 'touch') return;
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        e.preventDefault();
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}

        const pt = getPdfPt(e);
        this.onPageChange(pv.pageNum, this.pageCount);

        if (this.tool === 'eraser') {
          this.activeDraw = { mode: 'eraser', pointerId: e.pointerId, pageNum: pv.pageNum, removed: [] };
          this._eraseAt(pv.pageNum, pt.x, pt.y);
          return;
        }

        const stroke = {
          tool: this.tool,
          color: this.tool === 'highlighter' ? this.highlighterColor : this.color,
          width: this.tool === 'highlighter' ? this.highlighterWidth : this.width,
          opacity: this.tool === 'highlighter' ? 0.34 : 1.0,
          points: [pt]
        };
        if (!this.strokesByPage.has(pv.pageNum)) this.strokesByPage.set(pv.pageNum, []);
        this.strokesByPage.get(pv.pageNum).push(stroke);
        this.activeDraw = { mode: 'draw', pointerId: e.pointerId, pageNum: pv.pageNum, stroke };
        this.redrawInkPage(pv.pageNum);
      });

      canvas.addEventListener('pointermove', (e) => {
        if (!this.activeDraw || this.activeDraw.pointerId !== e.pointerId || this.activeDraw.pageNum !== pv.pageNum) return;
        e.preventDefault();
        const events = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : [e];
        const pts = events.length ? events.map(getPdfPt) : [getPdfPt(e)];

        if (this.activeDraw.mode === 'eraser') {
          for (const pt of pts) this._eraseAt(pv.pageNum, pt.x, pt.y);
          return;
        }

        const arr = this.activeDraw.stroke.points;
        for (const pt of pts) {
          const prev = arr[arr.length - 1];
          if (!prev || ((pt.x - prev.x) ** 2 + (pt.y - prev.y) ** 2) >= 0.35) arr.push(pt);
        }
        this.redrawInkPage(pv.pageNum);
      });

      const finish = (e) => {
        if (!this.activeDraw || this.activeDraw.pointerId !== e.pointerId) return;
        if (this.activeDraw.mode === 'draw') {
          this.undoStack.push({ type: 'add', pageNum: pv.pageNum, stroke: this.activeDraw.stroke });
          this.redoStack = [];
          this.markDirty(true);
        } else if (this.activeDraw.mode === 'eraser' && this.activeDraw.removed.length > 0) {
          this.undoStack.push({ type: 'erase', pageNum: pv.pageNum, removed: this.activeDraw.removed });
          this.redoStack = [];
          this.markDirty(true);
        }
        this.activeDraw = null;
      };

      canvas.addEventListener('pointerup', finish);
      canvas.addEventListener('pointercancel', finish);
    }

    _eraseAt(pageNum, x, y) {
      const list = this.strokesByPage.get(pageNum);
      if (!list || list.length === 0) return;
      const rSq = 12 * 12;
      let changed = false;
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        let hit = false;
        const pts = s.points;
        if (pts.length === 1) {
          hit = ((x - pts[0].x) ** 2 + (y - pts[0].y) ** 2) <= rSq;
        } else {
          for (let j = 1; j < pts.length; j++) {
            if (distToSegmentSq(x, y, pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y) <= rSq) { hit = true; break; }
          }
        }
        if (hit) {
          this.activeDraw.removed.push({ index: i, stroke: s });
          list.splice(i, 1);
          changed = true;
        }
      }
      if (changed) this.redrawInkPage(pageNum);
    }

    undo() {
      const act = this.undoStack.pop();
      if (!act) return;
      const list = this.strokesByPage.get(act.pageNum) || [];
      if (act.type === 'add') {
        const idx = list.lastIndexOf(act.stroke);
        if (idx !== -1) list.splice(idx, 1);
      } else if (act.type === 'erase') {
        for (let i = act.removed.length - 1; i >= 0; i--) {
          list.splice(act.removed[i].index, 0, act.removed[i].stroke);
        }
      }
      this.strokesByPage.set(act.pageNum, list);
      this.redoStack.push(act);
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
    }

    redo() {
      const act = this.redoStack.pop();
      if (!act) return;
      const list = this.strokesByPage.get(act.pageNum) || [];
      if (act.type === 'add') {
        list.push(act.stroke);
      } else if (act.type === 'erase') {
        for (const rem of act.removed) {
          const idx = list.indexOf(rem.stroke);
          if (idx !== -1) list.splice(idx, 1);
        }
      }
      this.strokesByPage.set(act.pageNum, list);
      this.undoStack.push(act);
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
    }

    redrawInkPage(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (!pv) return;
      const ctx = pv.inkCanvas.getContext('2d');
      ctx.setTransform(pv.dpr, 0, 0, pv.dpr, 0, 0);
      ctx.clearRect(0, 0, pv.width, pv.height);

      const list = this.strokesByPage.get(pageNum) || [];
      for (const s of list) {
        if (!s.points || s.points.length === 0) continue;
        ctx.save();
        ctx.globalAlpha = s.opacity;
        ctx.strokeStyle = s.color;
        ctx.fillStyle = s.color;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = s.width * this.scale;
        if (s.tool === 'highlighter') ctx.globalCompositeOperation = 'multiply';

        const pts = s.points;
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0].x * this.scale, pts[0].y * this.scale, (s.width * this.scale) / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(pts[0].x * this.scale, pts[0].y * this.scale);
          for (let i = 1; i < pts.length - 1; i++) {
            const mx = ((pts[i].x + pts[i + 1].x) / 2) * this.scale;
            const my = ((pts[i].y + pts[i + 1].y) / 2) * this.scale;
            ctx.quadraticCurveTo(pts[i].x * this.scale, pts[i].y * this.scale, mx, my);
          }
          const last = pts[pts.length - 1];
          ctx.lineTo(last.x * this.scale, last.y * this.scale);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    async exportFlattenedPdfBytes() {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      if (!global.PDFLib) throw new Error('pdf-lib が読み込まれていません。');
      const { PDFDocument, rgb, LineCapStyle } = global.PDFLib;
      const doc = await PDFDocument.load(this.basePdfBytes);
      const pages = doc.getPages();

      for (const [pageNum, strokes] of this.strokesByPage.entries()) {
        if (!strokes || strokes.length === 0) continue;
        const page = pages[pageNum - 1];
        if (!page) continue;
        const box = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) || { x: 0, y: 0, ...page.getSize() };
        const originX = box.x || 0;
        const originTopY = (box.y || 0) + (box.height || page.getSize().height);

        for (const s of strokes) {
          if (!s.points || s.points.length === 0) continue;
          const c = hexToRgb01(s.color);
          const colorObj = rgb(c.r, c.g, c.b);
          const pts = s.points;

          if (pts.length === 1) {
            page.drawCircle({
              x: originX + pts[0].x,
              y: originTopY - pts[0].y,
              size: Math.max(0.5, s.width / 2),
              color: colorObj,
              opacity: s.opacity
            });
          } else {
            const parts = [`M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`];
            for (let i = 1; i < pts.length - 1; i++) {
              const mx = (pts[i].x + pts[i + 1].x) / 2;
              const my = (pts[i].y + pts[i + 1].y) / 2;
              parts.push(`Q ${pts[i].x.toFixed(2)} ${pts[i].y.toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`);
            }
            const last = pts[pts.length - 1];
            parts.push(`L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`);
            page.drawSvgPath(parts.join(' '), {
              x: originX,
              y: originTopY,
              borderColor: colorObj,
              borderWidth: s.width,
              borderOpacity: s.opacity,
              borderLineCap: LineCapStyle.Round
            });
          }
        }
      }
      return await doc.save();
    }
  }

  global.InkEngine = { TEMPLATES, InkDocumentEngine };
})(window);
