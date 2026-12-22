// =========================================================================
// ReferenceStudio v3.3 - ベクター手書き & PDF 書き込みエンジン
// - PDF.js (表示・遅延HDダブルバッファ) + 2層 SVG ベクター
// - One-Euro 2D + Centripetal Catmull-Rom 補間
// - GoodNotes風 長押し図形スナップ（直線・平行スナップ・円/楕円・四角形）
// - Apple Pencil専用描画 + 指1本スクロール + 2本指ピンチズーム + 2本指タップUndo
// - 再編集可能な真のベクターPDF保存（EmbeddedFiles: JSON + Clean Base PDF）
// =========================================================================
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STATE_ATTACHMENT_NAME = 'pdf_studio_pro_state.json';
  const BASE_PDF_ATTACHMENT_NAME = 'refstudio_clean_base.pdf';
  const MAX_EMBEDDED_BASE_BYTES = 12 * 1024 * 1024; // 12MB (外部原本がある論文PDFの肥大化防止)

  const TEMPLATES = {
    grid:  { name: '5mm 方眼',     bg: '#ffffff', line: '#e2e8f0', step: 5 * 72 / 25.4 },
    lined: { name: '横罫線 (7mm)', bg: '#ffffff', line: '#cbd5e1', step: 7 * 72 / 25.4 },
    dot:   { name: 'ドット方眼',   bg: '#ffffff', line: '#cbd5e1', step: 5 * 72 / 25.4 },
    blank: { name: '無地',         bg: '#ffffff', line: null,      step: 0 }
  };

  const A4_W = 595.28;
  const A4_H = 841.89;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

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

  function base64ToUint8Array(b64) {
    const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    const bin = global.atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  // ===== PDF EmbeddedFiles 再帰抽出 (/Names & /Kids 対応) =====
  function extractEmbeddedFileBytes(pdfDoc, targetName) {
    if (!global.PDFLib || !pdfDoc) return null;
    const { PDFName, PDFDict, PDFArray, PDFHexString, PDFString, PDFRawStream, decodePDFRawStream } = global.PDFLib;

    const decodeText = (obj) => {
      if (!obj) return '';
      try {
        if (obj instanceof PDFHexString || obj instanceof PDFString) return obj.decodeText();
        if (typeof obj.decodeText === 'function') return obj.decodeText();
      } catch (_) {}
      return '';
    };

    const readStreamBytes = (raw) => {
      if (!raw) return null;
      try {
        if (typeof decodePDFRawStream === 'function') {
          return decodePDFRawStream(raw).decode();
        }
      } catch (_) {}
      try {
        if (typeof raw.getContents === 'function') return raw.getContents();
        if (raw.contents) return new Uint8Array(raw.contents);
      } catch (_) {}
      return null;
    };

    const searchNameTree = (dict) => {
      if (!dict) return null;
      const namesArr = dict.lookupMaybe(PDFName.of('Names'), PDFArray);
      if (namesArr) {
        for (let i = 0; i < namesArr.size(); i += 2) {
          const keyName = decodeText(namesArr.lookup(i)).trim();
          const spec = namesArr.lookupMaybe(i + 1, PDFDict);
          const ufName = spec ? decodeText(spec.lookup(PDFName.of('UF'))).trim() : '';
          const fName = spec ? decodeText(spec.lookup(PDFName.of('F'))).trim() : '';
          if (keyName === targetName || ufName === targetName || fName === targetName) {
            const ef = spec ? spec.lookupMaybe(PDFName.of('EF'), PDFDict) : null;
            const raw = (ef && ef.lookupMaybe(PDFName.of('F'), PDFRawStream))
                     || (ef && ef.lookupMaybe(PDFName.of('UF'), PDFRawStream))
                     || (ef && ef.lookup(PDFName.of('F')))
                     || (ef && ef.lookup(PDFName.of('UF')));
            const bytes = readStreamBytes(raw);
            if (bytes && bytes.length > 0) return new Uint8Array(bytes);
          }
        }
      }
      const kids = dict.lookupMaybe(PDFName.of('Kids'), PDFArray);
      if (kids) {
        for (let i = 0; i < kids.size(); i++) {
          const child = kids.lookupMaybe(i, PDFDict);
          const found = searchNameTree(child);
          if (found) return found;
        }
      }
      return null;
    };

    try {
      const namesDict = pdfDoc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
      const efDict = namesDict ? namesDict.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict) : null;
      return searchNameTree(efDict);
    } catch (e) {
      console.warn('[InkEngine] EmbeddedFiles 抽出エラー:', targetName, e);
      return null;
    }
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

  function subdividePolyline(pts, stepLen = 2.5) {
    if (!pts || pts.length <= 1) return pts ? pts.slice() : [];
    const out = [{ x: pts[0].x, y: pts[0].y }];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.ceil(d / stepLen));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    return out;
  }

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

  function buildPolylineSvgPathD(points, closed = false) {
    if (!points || points.length === 0) return '';
    if (points.length === 1) {
      const p = points[0];
      return `M ${p.x.toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 0.01).toFixed(2)} ${p.y.toFixed(2)}`;
    }
    const endIdx = (closed && points.length > 2 && distSq(points[0].x, points[0].y, points[points.length - 1].x, points[points.length - 1].y) < 1e-4)
      ? points.length - 1
      : points.length;
    const parts = [`M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`];
    for (let i = 1; i < endIdx; i++) {
      parts.push(`L ${points[i].x.toFixed(2)} ${points[i].y.toFixed(2)}`);
    }
    if (closed) parts.push('Z');
    return parts.join(' ');
  }

  function buildStrokeSvgPathD(stroke) {
    if (stroke.shapeType === 'line') {
      return buildPolylineSvgPathD(stroke.points, false);
    }
    if (stroke.shapeType === 'rect' || stroke.shapeType === 'ellipse') {
      return buildPolylineSvgPathD(stroke.points, true);
    }
    return buildCapsuleSvgPathD(stroke.points, stroke.tool === 'highlighter');
  }

  function buildCubicPdfPathD(rawPts) {
    if (!rawPts || rawPts.length < 2) return '';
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

  // ===== GoodNotes風 図形認識 & 平行線スナップ =====
  function buildEllipsePoints(cx, cy, rx, ry, segments = 72) {
    const pts = [];
    for (let i = 0; i <= segments; i++) {
      const ang = (i / segments) * Math.PI * 2;
      pts.push({ x: cx + Math.cos(ang) * rx, y: cy + Math.sin(ang) * ry });
    }
    return pts;
  }

  function buildRectPoints(x1, y1, x2, y2) {
    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
    return [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
      { x: minX, y: minY }
    ];
  }

  function snapLineEndpoint(anchor, target, existingSegments) {
    const dx = target.x - anchor.x;
    const dy = target.y - anchor.y;
    const len = Math.hypot(dx, dy);
    if (len < 2) return { end: { x: target.x, y: target.y }, parallelRef: null, label: '─ 直線' };

    const angle = Math.atan2(dy, dx);

    // 1. ページ内の既存直線・四角形辺に対する平行スナップ (±8.5°)
    const parallelTol = 8.5 * Math.PI / 180;
    let bestParallel = null;
    let bestDiff = parallelTol;
    if (existingSegments && existingSegments.length > 0) {
      for (const seg of existingSegments) {
        const sdx = seg.b.x - seg.a.x;
        const sdy = seg.b.y - seg.a.y;
        const sLen = Math.hypot(sdx, sdy);
        if (sLen < 12) continue;
        const segAng = Math.atan2(sdy, sdx);
        let diff = Math.abs(angle - segAng) % Math.PI;
        if (diff > Math.PI / 2) diff = Math.PI - diff;
        if (diff < bestDiff) {
          bestDiff = diff;
          bestParallel = { seg, ux: sdx / sLen, uy: sdy / sLen };
        }
      }
    }
    if (bestParallel) {
      const proj = dx * bestParallel.ux + dy * bestParallel.uy;
      return {
        end: { x: anchor.x + bestParallel.ux * proj, y: anchor.y + bestParallel.uy * proj },
        parallelRef: bestParallel.seg,
        label: '∥ 平行'
      };
    }

    // 2. 水平・垂直スナップ (±6°)
    const orthoTol = 6.0 * Math.PI / 180;
    const nearestRight = Math.round(angle / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(angle - nearestRight) <= orthoTol) {
      if (Math.abs(Math.cos(nearestRight)) > 0.5) {
        return { end: { x: target.x, y: anchor.y }, parallelRef: null, label: '─ 水平' };
      }
      return { end: { x: anchor.x, y: target.y }, parallelRef: null, label: '│ 垂直' };
    }

    // 3. 45°対角線スナップ (±3.5°)
    const diagTol = 3.5 * Math.PI / 180;
    const nearestDiag = Math.round((angle - Math.PI / 4) / (Math.PI / 2)) * (Math.PI / 2) + Math.PI / 4;
    if (Math.abs(angle - nearestDiag) <= diagTol) {
      return {
        end: { x: anchor.x + Math.cos(nearestDiag) * len, y: anchor.y + Math.sin(nearestDiag) * len },
        parallelRef: null,
        label: '╱ 45°'
      };
    }

    return { end: { x: target.x, y: target.y }, parallelRef: null, label: '─ 直線' };
  }

  function recognizeShape(points, existingSegments, isHighlighter) {
    if (!points || points.length < 2) return null;
    const first = points[0];
    const last = points[points.length - 1];
    const startEndDist = Math.hypot(last.x - first.x, last.y - first.y);

    let pathLength = 0;
    let minX = first.x, minY = first.y, maxX = first.x, maxY = first.y;
    for (let i = 1; i < points.length; i++) {
      const p = points[i], prev = points[i - 1];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      pathLength += Math.hypot(p.x - prev.x, p.y - prev.y);
    }

    const bw = maxX - minX;
    const bh = maxY - minY;
    if (Math.max(bw, bh) < 14 || pathLength < 16) return null;

    // 1. 閉図形判定（円/楕円・四角形：ペン専用）
    if (!isHighlighter &&
        points.length >= 6 &&
        startEndDist < Math.max(28, pathLength * 0.28) &&
        pathLength > Math.max(60, startEndDist * 2.2) &&
        bw > 16 && bh > 16) {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const rx = bw / 2;
      const ry = bh / 2;

      let ellipseErr = 0;
      let rectErr = 0;
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const nx = (p.x - cx) / rx;
        const ny = (p.y - cy) / ry;
        ellipseErr += Math.abs(Math.hypot(nx, ny) - 1.0);

        const dxEdge = Math.min(Math.abs(p.x - minX), Math.abs(p.x - maxX)) / rx;
        const dyEdge = Math.min(Math.abs(p.y - minY), Math.abs(p.y - maxY)) / ry;
        rectErr += Math.min(dxEdge, dyEdge);
      }
      const n = points.length;
      const meanEllipse = ellipseErr / n;
      const meanRect = rectErr / n;

      if (meanEllipse < 0.22 && meanEllipse <= meanRect) {
        const isCircle = Math.abs(rx - ry) / Math.max(rx, ry) < 0.12;
        const frx = isCircle ? (rx + ry) / 2 : rx;
        const fry = isCircle ? (rx + ry) / 2 : ry;
        return {
          shapeType: 'ellipse',
          lineJoin: 'round',
          closed: true,
          points: buildEllipsePoints(cx, cy, frx, fry, 72),
          label: isCircle ? '○ 正円' : '⬭ 楕円',
          meta: {
            center: { x: cx, y: cy },
            initRx: frx,
            initRy: fry,
            isCircle,
            initDist: Math.max(8, Math.hypot(last.x - cx, last.y - cy))
          }
        };
      }

      if (meanRect < 0.24) {
        let rMinX = minX, rMaxX = maxX, rMinY = minY, rMaxY = maxY;
        const isSquare = Math.abs(bw - bh) / Math.max(bw, bh) < 0.10;
        if (isSquare) {
          const half = (bw + bh) / 4;
          rMinX = cx - half; rMaxX = cx + half;
          rMinY = cy - half; rMaxY = cy + half;
        }
        const corners = [
          { x: rMinX, y: rMinY },
          { x: rMaxX, y: rMinY },
          { x: rMaxX, y: rMaxY },
          { x: rMinX, y: rMaxY }
        ];
        // ペン先から最も遠い角をアンカーに固定（ドラッグで自然なサイズ調整）
        let anchor = corners[0], maxD2 = -1;
        for (const c of corners) {
          const d2 = distSq(last.x, last.y, c.x, c.y);
          if (d2 > maxD2) { maxD2 = d2; anchor = c; }
        }
        return {
          shapeType: 'rect',
          lineJoin: 'miter',
          closed: true,
          points: buildRectPoints(rMinX, rMinY, rMaxX, rMaxY),
          label: isSquare ? '□ 正方形' : '▭ 四角形',
          meta: { anchor }
        };
      }
    }

    // 2. 直線判定（ペン・蛍光ペン共通）
    if (startEndDist > 14) {
      const straightness = startEndDist / Math.max(1, pathLength);
      if (straightness >= 0.78) {
        const dx = last.x - first.x, dy = last.y - first.y;
        const lenSq = dx * dx + dy * dy;
        let maxPerp = 0;
        for (let i = 0; i < points.length; i++) {
          const p = points[i];
          const t = lenSq > 1e-6 ? clamp(((p.x - first.x) * dx + (p.y - first.y) * dy) / lenSq, 0, 1) : 0;
          const d = Math.hypot(p.x - (first.x + t * dx), p.y - (first.y + t * dy));
          if (d > maxPerp) maxPerp = d;
        }
        if (maxPerp < Math.max(26, startEndDist * 0.18)) {
          const snapped = snapLineEndpoint(first, last, existingSegments);
          return {
            shapeType: 'line',
            lineJoin: 'round',
            closed: false,
            points: [{ x: first.x, y: first.y }, snapped.end],
            label: snapped.label,
            parallelRef: snapped.parallelRef,
            meta: { anchor: { x: first.x, y: first.y } }
          };
        }
      }
    }

    return null;
  }

  // ===== 部分消去: ポリラインを円 (cx, cy, r) の外側だけへ分割 =====
  function splitPolylineByCircle(points, cx, cy, r) {
    const r2 = r * r;
    if (points.length === 1) {
      return distSq(cx, cy, points[0].x, points[0].y) <= r2
        ? { changed: true, fragments: [] }
        : { changed: false, fragments: [points] };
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

  function getDirectTouches(touchList) {
    const arr = [];
    for (let i = 0; i < touchList.length; i++) {
      const t = touchList[i];
      if (t.touchType !== 'stylus') arr.push(t);
    }
    return arr;
  }

  function hasStylusTouch(touchList) {
    if (!touchList) return false;
    for (let i = 0; i < touchList.length; i++) {
      if (touchList[i].touchType === 'stylus') return true;
    }
    return false;
  }

  class InkDocumentEngine {
    constructor(containerEl, opts = {}) {
      this.container = containerEl;
      this.onDirtyChange = opts.onDirtyChange || (() => {});
      this.onPageChange = opts.onPageChange || (() => {});
      this.onHistoryChange = opts.onHistoryChange || (() => {});
      this.onGestureFeedback = opts.onGestureFeedback || (() => {});
      this.onRestoreWarning = opts.onRestoreWarning || (() => {});
      this.readOnly = Boolean(opts.readOnly);
      this.enableUndoGesture = opts.enableUndoGesture !== undefined ? Boolean(opts.enableUndoGesture) : !this.readOnly;

      this.basePdfBytes = null;
      this.hasExternalCleanBase = false;
      this.pdfDoc = null;
      this.pageCount = 0;
      this.pageSizes = [];
      this.scale = 1.25;
      this.minScale = 0.5;
      this.maxScale = 3.5;

      this.tool = this.readOnly ? 'pan' : 'pen';
      this.color = '#111827';
      this.width = 2.0;
      this.highlighterColor = '#fde047';
      this.highlighterWidth = 10.0;
      this.eraserWidth = 16;
      this.eraserMode = 'stroke'; // 'stroke' | 'partial'

      this.strokesByPage = new Map();
      this.undoStack = [];
      this.redoStack = [];
      this.dirty = false;
      this.stage = null;
      this.pageViews = new Map();
      this.activeDraw = null;
      this.nextStrokeId = 1;
      this._rafId = 0;
      this._renderToken = 0;
      this._hdTimer = null;
      this._scrollTimer = null;

      this._bindViewportGestures();
    }

    setTool(t) {
      if (this.readOnly) { this.tool = 'pan'; return; }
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
    setEraserWidth(w) { const v = Number(w); if (v > 0) this.eraserWidth = v; }
    setEraserMode(mode) { this.eraserMode = mode === 'partial' ? 'partial' : 'stroke'; }

    setScale(nextScale, focalClient = null) {
      const target = clamp(Number(nextScale) || 1.25, this.minScale, this.maxScale);
      if (Math.abs(target - this.scale) < 0.005) return Promise.resolve();
      if (!this.stage || this.pageViews.size === 0) {
        this.scale = target;
        return Promise.resolve();
      }
      const rect = this.container.getBoundingClientRect();
      const fx = focalClient ? focalClient.x : (rect.left + rect.width / 2);
      const fy = focalClient ? focalClient.y : (rect.top + rect.height / 2);
      const anchor = this._captureFocalAnchor(fx, fy);
      this._applyScaleSync(target, anchor, fx - rect.left, fy - rect.top);
      this._scheduleHdRender(120);
      return Promise.resolve();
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

    // ===== 2本指ピンチズーム & 2本指タップUndo / 3本指タップRedo =====
    _captureFocalAnchor(clientX, clientY) {
      let bestPv = null;
      let bestDist = Infinity;
      for (const pv of this.pageViews.values()) {
        const r = pv.wrapper.getBoundingClientRect();
        if (clientY >= r.top && clientY <= r.bottom) {
          bestPv = pv;
          break;
        }
        const d = clientY < r.top ? (r.top - clientY) : (clientY - r.bottom);
        if (d < bestDist) { bestDist = d; bestPv = pv; }
      }
      if (!bestPv) return null;
      const r = bestPv.wrapper.getBoundingClientRect();
      return {
        pageNum: bestPv.pageNum,
        fracX: (clientX - r.left) / Math.max(1, r.width),
        fracY: (clientY - r.top) / Math.max(1, r.height)
      };
    }

    _applyScaleSync(targetScale, anchor, relX, relY) {
      this.scale = clamp(targetScale, this.minScale, this.maxScale);
      for (const pv of this.pageViews.values()) {
        const w = pv.baseW * this.scale;
        const h = pv.baseH * this.scale;
        pv.width = w;
        pv.height = h;
        pv.wrapper.style.width = w.toFixed(2) + 'px';
        pv.wrapper.style.height = h.toFixed(2) + 'px';
        pv.pdfCanvas.style.width = w.toFixed(2) + 'px';
        pv.pdfCanvas.style.height = h.toFixed(2) + 'px';
        pv.inkSvg.setAttribute('width', w.toFixed(2));
        pv.inkSvg.setAttribute('height', h.toFixed(2));
        pv.liveSvg.setAttribute('width', w.toFixed(2));
        pv.liveSvg.setAttribute('height', h.toFixed(2));
        pv.guideSvg.setAttribute('width', w.toFixed(2));
        pv.guideSvg.setAttribute('height', h.toFixed(2));
      }
      if (this.stage) void this.stage.offsetLeft; // レイアウト即時確定
      if (anchor && this.pageViews.has(anchor.pageNum)) {
        const pv = this.pageViews.get(anchor.pageNum);
        const targetScrollLeft = pv.wrapper.offsetLeft + anchor.fracX * pv.wrapper.offsetWidth - relX;
        const targetScrollTop = pv.wrapper.offsetTop + anchor.fracY * pv.wrapper.offsetHeight - relY;
        this.container.scrollLeft = Math.max(0, targetScrollLeft);
        this.container.scrollTop = Math.max(0, targetScrollTop);
      }
    }

    _bindViewportGestures() {
      const el = this.container;
      const g = {
        active: false,
        hadStylus: false,
        maxFingers: 0,
        tapStartTime: 0,
        tapOrigins: new Map(),
        maxMove: 0,
        startDist: 0,
        maxDistDelta: 0,
        isPinching: false,
        pinchCoolingDown: false,
        startScale: 1,
        curRatio: 1,
        relMidX: 0,
        relMidY: 0,
        lastRelMidX: 0,
        lastRelMidY: 0,
        contentX: 0,
        contentY: 0,
        anchor: null
      };

      const resetGesture = () => {
        g.active = false;
        g.hadStylus = false;
        g.maxFingers = 0;
        g.tapOrigins.clear();
        g.maxMove = 0;
        g.startDist = 0;
        g.maxDistDelta = 0;
        g.isPinching = false;
        g.pinchCoolingDown = false;
        g.anchor = null;
      };

      const initPinchState = (t0, t1) => {
        if (!this.stage) return;
        const rect = el.getBoundingClientRect();
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        g.startDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        g.startScale = this.scale;
        g.curRatio = 1;
        g.relMidX = midX - rect.left;
        g.relMidY = midY - rect.top;
        g.lastRelMidX = g.relMidX;
        g.lastRelMidY = g.relMidY;
        g.contentX = el.scrollLeft + g.relMidX - this.stage.offsetLeft;
        g.contentY = el.scrollTop + g.relMidY - this.stage.offsetTop;
        g.anchor = this._captureFocalAnchor(midX, midY);
      };

      const commitPinch = () => {
        if (!g.isPinching) return;
        g.isPinching = false;
        const targetScale = clamp(g.startScale * g.curRatio, this.minScale, this.maxScale);
        if (this.stage) this.stage.style.transform = '';
        el.style.overflow = '';
        this._applyScaleSync(targetScale, g.anchor, g.lastRelMidX, g.lastRelMidY);
        this._scheduleHdRender(130);
        g.pinchCoolingDown = true;
      };

      el.addEventListener('touchstart', (e) => {
        if (hasStylusTouch(e.touches) || hasStylusTouch(e.changedTouches) || this.activeDraw) {
          g.hadStylus = true;
          if (!this.readOnly && this.tool !== 'pan') e.preventDefault();
          return;
        }
        if (g.pinchCoolingDown) {
          e.preventDefault();
          return;
        }

        const fingers = getDirectTouches(e.touches);
        if (fingers.length === 0) return;

        if (!g.active) {
          g.active = true;
          g.hadStylus = false;
          g.maxFingers = fingers.length;
          g.tapStartTime = performance.now();
          g.maxMove = 0;
          g.maxDistDelta = 0;
          g.tapOrigins.clear();
        } else {
          g.maxFingers = Math.max(g.maxFingers, fingers.length);
        }

        for (const t of fingers) {
          if (!g.tapOrigins.has(t.identifier)) {
            g.tapOrigins.set(t.identifier, { x: t.clientX, y: t.clientY });
          }
        }

        if (fingers.length === 2) {
          // 2本指着地: ピンチと2本指タップの判定準備
          initPinchState(fingers[0], fingers[1]);
        } else if (fingers.length >= 3 && g.isPinching) {
          commitPinch();
        }
      }, { passive: false });

      el.addEventListener('touchmove', (e) => {
        if (hasStylusTouch(e.touches) || this.activeDraw) {
          g.hadStylus = true;
          if (!this.readOnly && this.tool !== 'pan') e.preventDefault();
          return;
        }
        if (g.pinchCoolingDown) {
          e.preventDefault();
          return;
        }

        const fingers = getDirectTouches(e.touches);
        for (const t of fingers) {
          const orig = g.tapOrigins.get(t.identifier);
          if (orig) {
            const mv = Math.hypot(t.clientX - orig.x, t.clientY - orig.y);
            if (mv > g.maxMove) g.maxMove = mv;
          }
        }

        if (fingers.length === 2 && this.stage) {
          e.preventDefault();
          const t0 = fingers[0], t1 = fingers[1];
          const curDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
          if (!g.startDist) initPinchState(t0, t1);
          const distDelta = Math.abs(curDist - g.startDist);
          if (distDelta > g.maxDistDelta) g.maxDistDelta = distDelta;

          const rect = el.getBoundingClientRect();
          const curRelMidX = (t0.clientX + t1.clientX) / 2 - rect.left;
          const curRelMidY = (t0.clientY + t1.clientY) / 2 - rect.top;
          const midMove = Math.hypot(curRelMidX - g.relMidX, curRelMidY - g.relMidY);

          if (!g.isPinching && (distDelta >= 8 || midMove >= 10)) {
            g.isPinching = true;
            el.style.overflow = 'hidden';
          }

          if (g.isPinching) {
            const minR = this.minScale / g.startScale;
            const maxR = this.maxScale / g.startScale;
            const ratio = clamp(curDist / g.startDist, minR, maxR);
            g.curRatio = ratio;
            g.lastRelMidX = curRelMidX;
            g.lastRelMidY = curRelMidY;

            const tx = curRelMidX - g.relMidX + g.contentX * (1 - ratio);
            const ty = curRelMidY - g.relMidY + g.contentY * (1 - ratio);
            this.stage.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${ratio.toFixed(4)})`;
          }
        }
      }, { passive: false });

      const onTouchEndOrCancel = (e) => {
        const fingers = getDirectTouches(e.touches);

        if (g.isPinching && fingers.length < 2) {
          commitPinch();
        }

        if (fingers.length === 0) {
          const elapsed = performance.now() - g.tapStartTime;
          if (this.enableUndoGesture &&
              !this.readOnly &&
              g.active &&
              !g.hadStylus &&
              !g.isPinching &&
              !g.pinchCoolingDown &&
              elapsed <= 320 &&
              g.maxMove < 16 &&
              g.maxDistDelta < 16) {
            if (g.maxFingers === 2) {
              if (this.undoStack.length > 0) {
                this.undo();
                this.onGestureFeedback('undo');
              }
            } else if (g.maxFingers === 3) {
              if (this.redoStack.length > 0) {
                this.redo();
                this.onGestureFeedback('redo');
              }
            }
          }
          resetGesture();
        }
      };

      el.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
      el.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });

      // デスクトップ検証用: Ctrl / Cmd + ホイールでPDF領域のみズーム
      el.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : (1 / 1.1);
        this.setScale(this.scale * factor, { x: e.clientX, y: e.clientY });
      }, { passive: false });

      // スクロール時の現在ページ通知 + 表示領域ページの遅延HD再描画
      el.addEventListener('scroll', () => {
        if (this.pageViews.size === 0) return;
        const centerY = el.scrollTop + el.clientHeight * 0.35;
        let currentPg = 1;
        for (const pv of this.pageViews.values()) {
          const top = pv.wrapper.offsetTop;
          const bottom = top + pv.wrapper.offsetHeight;
          if (centerY >= top && centerY <= bottom) {
            currentPg = pv.pageNum;
            break;
          }
          if (top <= centerY) currentPg = pv.pageNum;
        }
        this.onPageChange(currentPg, this.pageCount);

        clearTimeout(this._scrollTimer);
        this._scrollTimer = setTimeout(() => {
          this._upgradeVisiblePagesIfNeeded();
        }, 180);
      }, { passive: true });
    }

    _getVisiblePageSet(marginPx = 500) {
      const top = this.container.scrollTop - marginPx;
      const bottom = this.container.scrollTop + this.container.clientHeight + marginPx;
      const visible = new Set();
      for (const pv of this.pageViews.values()) {
        const pt = pv.wrapper.offsetTop;
        const pb = pt + pv.wrapper.offsetHeight;
        if (pb >= top && pt <= bottom) visible.add(pv.pageNum);
      }
      if (visible.size === 0 && this.pageViews.has(1)) visible.add(1);
      return visible;
    }

    _scheduleHdRender(delayMs = 140) {
      clearTimeout(this._hdTimer);
      this._hdTimer = setTimeout(() => {
        this._rerenderPdfCanvases();
      }, delayMs);
    }

    async _renderSinglePdfCanvas(pv, targetScale, token) {
      if (!this.pdfDoc || token !== this._renderToken) return;
      const page = await this.pdfDoc.getPage(pv.pageNum);
      if (token !== this._renderToken) return;

      const vp = page.getViewport({ scale: targetScale });
      const rawDpr = Math.min(global.devicePixelRatio || 1, 2.25);
      const maxDim = this.pageCount > 12 ? 2400 : 2800;
      const maxSide = Math.max(vp.width, vp.height);
      const dpr = Math.min(rawDpr, maxDim / Math.max(1, maxSide));

      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.floor(vp.width * dpr));
      off.height = Math.max(1, Math.floor(vp.height * dpr));
      const ctx = off.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      if (token !== this._renderToken) return;

      // ダブルバッファリング: 描画完了後に一括転写（白フラッシュゼロ）
      pv.pdfCanvas.width = off.width;
      pv.pdfCanvas.height = off.height;
      pv.pdfCanvas.style.width = pv.width.toFixed(2) + 'px';
      pv.pdfCanvas.style.height = pv.height.toFixed(2) + 'px';
      const dstCtx = pv.pdfCanvas.getContext('2d');
      dstCtx.clearRect(0, 0, off.width, off.height);
      dstCtx.drawImage(off, 0, 0);
      pv.renderedScale = targetScale;
    }

    async _rerenderPdfCanvases() {
      if (!this.pdfDoc) return;
      const token = ++this._renderToken;
      const targetScale = this.scale;
      const visible = this._getVisiblePageSet(600);

      // まず画面内および近傍ページを高精細化
      for (const pageNum of visible) {
        const pv = this.pageViews.get(pageNum);
        if (!pv) continue;
        if (Math.abs((pv.renderedScale || 0) - targetScale) < 0.02) continue;
        await this._renderSinglePdfCanvas(pv, targetScale, token);
        if (token !== this._renderToken) return;
      }

      // ページ数が少ない場合は残りページも続けて更新
      if (this.pageCount <= 12) {
        for (const pv of this.pageViews.values()) {
          if (visible.has(pv.pageNum)) continue;
          if (Math.abs((pv.renderedScale || 0) - targetScale) < 0.02) continue;
          await this._renderSinglePdfCanvas(pv, targetScale, token);
          if (token !== this._renderToken) return;
        }
      }
    }

    async _upgradeVisiblePagesIfNeeded() {
      if (!this.pdfDoc) return;
      const visible = this._getVisiblePageSet(500);
      let need = false;
      for (const pageNum of visible) {
        const pv = this.pageViews.get(pageNum);
        if (pv && Math.abs((pv.renderedScale || 0) - this.scale) >= 0.02) {
          need = true;
          break;
        }
      }
      if (need) await this._rerenderPdfCanvases();
    }

    // ===== テンプレートPDF生成 =====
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
        const cols = Math.round(A4_W / tpl.step);
        const step = A4_W / cols;
        const rows = Math.floor(A4_H / step);
        const yOffset = (A4_H - rows * step) / 2;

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

    // ===== 再編集可能PDFの読み込み＆ストローク復元 =====
    async loadPdfBytes(arrayBufferOrUint8, preserveScroll = false, opts = {}) {
      if (!global.pdfjsLib) throw new Error('PDF.js が読み込まれていません。');
      const prevTop = preserveScroll ? this.container.scrollTop : 0;
      const prevLeft = preserveScroll ? this.container.scrollLeft : 0;
      const inputBytes = arrayBufferOrUint8 instanceof Uint8Array
        ? new Uint8Array(arrayBufferOrUint8)
        : new Uint8Array(arrayBufferOrUint8.slice(0));

      this.hasExternalCleanBase = Boolean(opts.hasExternalCleanBase);
      this.strokesByPage.clear();
      this.undoStack = [];
      this.redoStack = [];
      this.nextStrokeId = 1;

      let cleanBaseBytes = inputBytes;
      let restoredCount = 0;

      // 埋め込み編集データの抽出を試みる（参照専用ペインではスキップ可）
      if (!this.readOnly && global.PDFLib) {
        try {
          const pdfLibDoc = await global.PDFLib.PDFDocument.load(new Uint8Array(inputBytes), { ignoreEncryption: true });
          const stateRaw = extractEmbeddedFileBytes(pdfLibDoc, STATE_ATTACHMENT_NAME);
          if (stateRaw && stateRaw.length > 0) {
            const stateJson = JSON.parse(new TextDecoder('utf-8').decode(stateRaw));
            let baseFound = extractEmbeddedFileBytes(pdfLibDoc, BASE_PDF_ATTACHMENT_NAME);
            if (!baseFound && stateJson && typeof stateJson.cleanPdfBase64 === 'string' && stateJson.cleanPdfBase64.length > 0) {
              baseFound = base64ToUint8Array(stateJson.cleanPdfBase64);
            }
            if (!baseFound && typeof opts.getFallbackCleanPdfBytes === 'function') {
              try {
                const fb = await opts.getFallbackCleanPdfBytes();
                if (fb) baseFound = fb instanceof Uint8Array ? new Uint8Array(fb) : new Uint8Array(fb.slice(0));
              } catch (fbErr) {
                console.warn('[InkEngine] 原本PDFフォールバック取得失敗:', fbErr);
              }
            }

            if (baseFound && baseFound.length > 0) {
              cleanBaseBytes = baseFound;
              const pagesObj = (stateJson && stateJson.pages && typeof stateJson.pages === 'object') ? stateJson.pages : {};
              let maxId = 0;
              for (const [pgKey, arr] of Object.entries(pagesObj)) {
                const pgNum = parseInt(pgKey, 10);
                if (!Number.isInteger(pgNum) || pgNum < 1 || !Array.isArray(arr)) continue;
                const list = [];
                for (const raw of arr) {
                  if (!raw || !Array.isArray(raw.points) || raw.points.length === 0) continue;
                  const pts = [];
                  for (const pt of raw.points) {
                    if (pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
                      pts.push({ x: Number(pt.x), y: Number(pt.y) });
                    }
                  }
                  if (pts.length === 0) continue;
                  const sid = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : (++maxId);
                  if (sid > maxId) maxId = sid;
                  const tool = raw.tool === 'highlighter' ? 'highlighter' : 'pen';
                  list.push({
                    id: sid,
                    tool,
                    color: typeof raw.color === 'string' ? raw.color : (tool === 'highlighter' ? '#fde047' : '#111827'),
                    width: Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Number(raw.width) : (tool === 'highlighter' ? 10 : 2),
                    opacity: Number.isFinite(Number(raw.opacity)) ? Number(raw.opacity) : (tool === 'highlighter' ? 0.34 : 1.0),
                    shapeType: raw.shapeType || 'free',
                    lineJoin: raw.lineJoin || (raw.shapeType === 'rect' ? 'miter' : 'round'),
                    closed: Boolean(raw.closed || raw.shapeType === 'rect' || raw.shapeType === 'ellipse'),
                    points: pts
                  });
                  restoredCount++;
                }
                if (list.length > 0) this.strokesByPage.set(pgNum, list);
              }
              this.nextStrokeId = maxId + 1;
            } else {
              console.warn('[InkEngine] 編集用状態JSONは検出されましたが、下地原本PDFが復元できませんでした。');
              this.onRestoreWarning('過去の書き込みを編集可能状態で復元できませんでした（原本PDFが見つかりません）。');
            }
          }
        } catch (err) {
          console.warn('[InkEngine] 埋め込みデータの解析をスキップしました:', err);
        }
      }

      this.basePdfBytes = new Uint8Array(cleanBaseBytes);
      this.markDirty(false);
      this._notifyHistory();

      const loadingTask = global.pdfjsLib.getDocument({ data: new Uint8Array(this.basePdfBytes) });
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
      return { pageCount: this.pageCount, restoredCount };
    }

    // 既存ストロークを焼き込まずにクリーン原本へ白紙ページを追加
    async addBlankPage(templateKey = 'grid') {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      const { PDFDocument, rgb } = global.PDFLib;
      const doc = await PDFDocument.load(new Uint8Array(this.basePdfBytes), { ignoreEncryption: true });
      this._appendTemplatePageToPdfLib(doc, rgb, templateKey);
      this.basePdfBytes = new Uint8Array(await doc.save());

      const loadingTask = global.pdfjsLib.getDocument({ data: new Uint8Array(this.basePdfBytes) });
      this.pdfDoc = await loadingTask.promise;
      this.pageCount = this.pdfDoc.numPages;
      const newPage = await this.pdfDoc.getPage(this.pageCount);
      const baseVp = newPage.getViewport({ scale: 1.0 });
      this.pageSizes.push({ width: baseVp.width, height: baseVp.height });

      if (!this.stage) {
        await this.renderAllPages();
      } else {
        const pv = await this._createAndRenderPageView(this.pageCount, this._renderToken);
        this.pageViews.set(this.pageCount, pv);
        // すべてのページ番号バッジを更新
        for (const v of this.pageViews.values()) {
          if (v.badge) v.badge.textContent = `${v.pageNum} / ${this.pageCount}`;
        }
        this.updateCursors();
      }
      this.markDirty(true);
      this.onPageChange(this.pageCount, this.pageCount);
      this.scrollToPage(this.pageCount);
    }

    scrollToPage(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (pv && pv.wrapper) pv.wrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    updateCursors() {
      const cursor = (this.readOnly || this.tool === 'pan') ? 'grab' : (this.tool === 'eraser' ? 'none' : 'crosshair');
      for (const pv of this.pageViews.values()) {
        if (pv.liveSvg) {
          pv.liveSvg.style.cursor = cursor;
          pv.liveSvg.style.touchAction = 'pan-x pan-y';
          pv.liveSvg.style.pointerEvents = (this.readOnly || this.tool === 'pan') ? 'none' : 'auto';
        }
      }
    }

    async _createAndRenderPageView(pageNum, token) {
      const page = await this.pdfDoc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1.0 });
      const vp = page.getViewport({ scale: this.scale });

      const wrapper = document.createElement('div');
      wrapper.className = 'ink-page-wrap';
      wrapper.dataset.page = String(pageNum);
      wrapper.style.width = vp.width.toFixed(2) + 'px';
      wrapper.style.height = vp.height.toFixed(2) + 'px';

      const pdfCanvas = document.createElement('canvas');
      pdfCanvas.className = 'ink-pdf-canvas';
      pdfCanvas.style.width = vp.width.toFixed(2) + 'px';
      pdfCanvas.style.height = vp.height.toFixed(2) + 'px';

      const inkSvg = createSvgEl('svg', {
        class: 'ink-svg',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2),
        'shape-rendering': 'geometricPrecision'
      });
      const hlLayer = createSvgEl('g', { class: 'svg-hl-layer' });
      const penLayer = createSvgEl('g', { class: 'svg-pen-layer' });
      inkSvg.appendChild(hlLayer);
      inkSvg.appendChild(penLayer);

      const liveSvg = createSvgEl('svg', {
        class: 'live-svg',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2),
        'shape-rendering': 'geometricPrecision'
      });
      const liveHlLayer = createSvgEl('g', { class: 'live-hl-layer' });
      const livePenLayer = createSvgEl('g', { class: 'live-pen-layer' });
      liveSvg.appendChild(liveHlLayer);
      liveSvg.appendChild(livePenLayer);

      // 図形スナップ用ガイドレイヤー（平行線ガイドなど）
      const guideSvg = createSvgEl('svg', {
        class: 'shape-guide-svg',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2)
      });

      const snapBadge = document.createElement('div');
      snapBadge.className = 'shape-snap-badge';

      const eraserRing = document.createElement('div');
      eraserRing.className = 'eraser-cursor-ring';

      const badge = document.createElement('div');
      badge.className = 'ink-page-badge';
      badge.textContent = `${pageNum} / ${this.pageCount}`;

      wrapper.appendChild(pdfCanvas);
      wrapper.appendChild(inkSvg);
      wrapper.appendChild(liveSvg);
      wrapper.appendChild(guideSvg);
      wrapper.appendChild(snapBadge);
      wrapper.appendChild(eraserRing);
      wrapper.appendChild(badge);
      this.stage.appendChild(wrapper);

      const pv = {
        wrapper, pdfCanvas, inkSvg, hlLayer, penLayer,
        liveSvg, liveHlLayer, livePenLayer, guideSvg, snapBadge,
        eraserRing, badge,
        baseW: baseVp.width, baseH: baseVp.height,
        width: vp.width, height: vp.height, pageNum,
        renderedScale: 0
      };

      await this._renderSinglePdfCanvas(pv, this.scale, token);
      if (!this.readOnly) this._bindPointerEvents(pv);
      this.redrawInkPage(pageNum);
      return pv;
    }

    async renderAllPages() {
      if (!this.pdfDoc) return;
      const token = ++this._renderToken;
      this.container.innerHTML = '';
      this.pageViews.clear();

      this.stage = document.createElement('div');
      this.stage.className = 'ink-stage';
      this.container.appendChild(this.stage);

      for (let pageNum = 1; pageNum <= this.pageCount; pageNum++) {
        if (token !== this._renderToken) return;
        const pv = await this._createAndRenderPageView(pageNum, token);
        this.pageViews.set(pageNum, pv);
      }
      this.updateCursors();
    }

    _makeStrokePathEl(s) {
      const d = buildStrokeSvgPathD(s);
      const join = s.lineJoin || (s.shapeType === 'rect' ? 'miter' : 'round');
      return createSvgEl('path', {
        d,
        fill: 'none',
        stroke: s.color,
        'stroke-width': s.width,
        'stroke-linecap': 'round',
        'stroke-linejoin': join,
        'stroke-miterlimit': '10',
        'stroke-opacity': '1',
        'data-sid': s.id
      });
    }

    _getExistingSegments(pageNum) {
      const list = this.strokesByPage.get(pageNum) || [];
      const segs = [];
      for (const s of list) {
        if (!s.points || s.points.length < 2) continue;
        if (s.shapeType === 'line') {
          segs.push({ a: s.points[0], b: s.points[s.points.length - 1] });
        } else if (s.shapeType === 'rect') {
          for (let i = 1; i < s.points.length; i++) {
            segs.push({ a: s.points[i - 1], b: s.points[i] });
          }
        }
      }
      return segs;
    }

    _showSnapVisual(pv, label, localX, localY, parallelRef) {
      pv.guideSvg.innerHTML = '';
      if (parallelRef) {
        pv.guideSvg.appendChild(createSvgEl('line', {
          x1: parallelRef.a.x.toFixed(2),
          y1: parallelRef.a.y.toFixed(2),
          x2: parallelRef.b.x.toFixed(2),
          y2: parallelRef.b.y.toFixed(2),
          stroke: '#06b6d4',
          'stroke-width': (2.0 / Math.max(0.5, this.scale)).toFixed(2),
          'stroke-dasharray': '5 4',
          'stroke-linecap': 'round'
        }));
      }
      if (pv.snapBadge && label) {
        pv.snapBadge.textContent = label;
        const bx = clamp(localX + 12, 8, Math.max(8, pv.width - 88));
        const by = clamp(localY - 30, 8, Math.max(8, pv.height - 28));
        pv.snapBadge.style.transform = `translate3d(${bx.toFixed(1)}px, ${by.toFixed(1)}px, 0)`;
        pv.snapBadge.style.display = 'block';
      }
    }

    _clearSnapVisual(pv) {
      if (!pv) return;
      if (pv.guideSvg) pv.guideSvg.innerHTML = '';
      if (pv.snapBadge) pv.snapBadge.style.display = 'none';
    }

    _scheduleLiveUpdate() {
      if (this._rafId) return;
      this._rafId = global.requestAnimationFrame(() => {
        this._rafId = 0;
        const ad = this.activeDraw;
        if (!ad || ad.mode !== 'draw' || !ad.livePath) return;
        ad.livePath.setAttribute('d', buildStrokeSvgPathD(ad.stroke));
        ad.livePath.setAttribute('stroke-linejoin', ad.stroke.lineJoin || 'round');
      });
    }

    _bindPointerEvents(pv) {
      const target = pv.liveSvg;

      // Apple Pencil接触時のみスクロール抑止、指1本は常にネイティブスクロールへ透過
      const handleStylusTouch = (e) => {
        if (this.readOnly || this.tool === 'pan') return;
        if (hasStylusTouch(e.touches) || hasStylusTouch(e.changedTouches) || this.activeDraw) {
          e.preventDefault();
        }
      };
      target.addEventListener('touchstart', handleStylusTouch, { passive: false });
      target.addEventListener('touchmove', handleStylusTouch, { passive: false });

      const getCoords = (e) => {
        const rect = target.getBoundingClientRect();
        const lx = e.clientX - rect.left;
        const ly = e.clientY - rect.top;
        const sx = lx / (rect.width / pv.baseW);
        const sy = ly / (rect.height / pv.baseH);
        const tMs = (typeof e.timeStamp === 'number' && e.timeStamp > 0) ? e.timeStamp : performance.now();
        return { x: sx, y: sy, lx, ly, tMs };
      };

      const clearHoldTimer = (ad) => {
        if (ad && ad.holdTimer) {
          clearTimeout(ad.holdTimer);
          ad.holdTimer = null;
        }
      };

      const armHoldTimer = (ad, anchorPt) => {
        clearHoldTimer(ad);
        if (!ad || ad.mode !== 'draw' || ad.snapped) return;
        ad.holdAnchor = { x: anchorPt.x, y: anchorPt.y };
        ad.holdTimer = setTimeout(() => {
          ad.holdTimer = null;
          if (!this.activeDraw || this.activeDraw !== ad || ad.snapped) return;
          const isHl = ad.stroke.tool === 'highlighter';
          const existingSegs = this._getExistingSegments(pv.pageNum);
          const recognized = recognizeShape(ad.stroke.points, existingSegs, isHl);
          if (!recognized) return;

          ad.snapped = true;
          ad.snapMeta = recognized.meta || {};
          ad.existingSegs = existingSegs;
          ad.stroke.shapeType = recognized.shapeType;
          ad.stroke.lineJoin = recognized.lineJoin;
          ad.stroke.closed = recognized.closed;
          ad.stroke.points = recognized.points;

          ad.livePath.setAttribute('d', buildStrokeSvgPathD(ad.stroke));
          ad.livePath.setAttribute('stroke-linejoin', ad.stroke.lineJoin);
          const cur = ad.lastRaw || anchorPt;
          this._showSnapVisual(pv, recognized.label, cur.lx || (cur.x * this.scale), cur.ly || (cur.y * this.scale), recognized.parallelRef || null);
        }, 450);
      };

      target.addEventListener('pointerdown', (e) => {
        // 指（touch）での描画を完全ブロック：Apple Pencil（pen）およびデスクトップ確認用マウスのみ許可
        if (this.readOnly || this.tool === 'pan') return;
        if (e.pointerType === 'touch') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        target.style.touchAction = 'none';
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
          shapeType: 'free',
          lineJoin: 'round',
          closed: false,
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
          lastRaw: c,
          holdTimer: null,
          holdAnchor: { x: fp.x, y: fp.y },
          snapped: false,
          snapMeta: null,
          existingSegs: null
        };
        armHoldTimer(this.activeDraw, c);
      });

      target.addEventListener('pointermove', (e) => {
        if (this.readOnly || e.pointerType === 'touch') return;
        const c = getCoords(e);

        if (this.tool === 'eraser') {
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

        // 図形スナップ済み: ペンを離すまでライブでサイズ・角度を調整
        if (ad.snapped) {
          ad.lastRaw = c;
          const st = ad.stroke;
          if (st.shapeType === 'line') {
            const snapped = snapLineEndpoint(ad.snapMeta.anchor, c, ad.existingSegs);
            st.points = [ad.snapMeta.anchor, snapped.end];
            this._showSnapVisual(pv, snapped.label, c.lx, c.ly, snapped.parallelRef || null);
          } else if (st.shapeType === 'rect') {
            const a = ad.snapMeta.anchor;
            let ex = c.x, ey = c.y;
            const dx = ex - a.x, dy = ey - a.y;
            const adx = Math.abs(dx), ady = Math.abs(dy);
            const isSq = Math.max(adx, ady) > 10 && Math.abs(adx - ady) / Math.max(adx, ady) < 0.06;
            if (isSq) {
              const side = (adx + ady) / 2;
              ex = a.x + (dx >= 0 ? side : -side);
              ey = a.y + (dy >= 0 ? side : -side);
            }
            st.points = buildRectPoints(a.x, a.y, ex, ey);
            this._showSnapVisual(pv, isSq ? '□ 正方形' : '▭ 四角形', c.lx, c.ly, null);
          } else if (st.shapeType === 'ellipse') {
            const ctr = ad.snapMeta.center;
            const curD = Math.max(6, Math.hypot(c.x - ctr.x, c.y - ctr.y));
            if (ad.snapMeta.isCircle) {
              st.points = buildEllipsePoints(ctr.x, ctr.y, curD, curD, 72);
              this._showSnapVisual(pv, '○ 正円', c.lx, c.ly, null);
            } else {
              const ratio = clamp(curD / Math.max(8, ad.snapMeta.initDist), 0.2, 6.0);
              st.points = buildEllipsePoints(ctr.x, ctr.y, ad.snapMeta.initRx * ratio, ad.snapMeta.initRy * ratio, 72);
              this._showSnapVisual(pv, '⬭ 楕円', c.lx, c.ly, null);
            }
          }
          this._scheduleLiveUpdate();
          return;
        }

        const arr = ad.stroke.points;
        const holdTolSq = 5.5 * 5.5;
        for (const ev of events) {
          const p = getCoords(ev);
          const fp = ad.filter.filter(p.x, p.y, p.tMs);
          const prev = arr[arr.length - 1];
          if (!prev || distSq(prev.x, prev.y, fp.x, fp.y) >= 0.0625) {
            arr.push({ x: fp.x, y: fp.y });
          }
          ad.lastRaw = p;
          if (ad.holdAnchor && distSq(ad.holdAnchor.x, ad.holdAnchor.y, fp.x, fp.y) > holdTolSq) {
            armHoldTimer(ad, p);
          }
        }
        this._scheduleLiveUpdate();
      });

      target.addEventListener('pointerenter', (e) => {
        if (this.readOnly || e.pointerType === 'touch') return;
        if (this.tool === 'eraser') {
          const c = getCoords(e);
          this._showEraserRing(pv, c.lx, c.ly);
        }
      });

      target.addEventListener('pointerleave', () => {
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
      });

      const finish = (e) => {
        if (e.pointerType === 'touch') return;
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
        target.style.touchAction = 'pan-x pan-y';
        this._clearSnapVisual(pv);

        const ad = this.activeDraw;
        if (!ad || ad.pointerId !== e.pointerId) return;
        clearHoldTimer(ad);

        if (this._rafId) {
          global.cancelAnimationFrame(this._rafId);
          this._rafId = 0;
        }

        if (ad.mode === 'draw') {
          if (!ad.snapped) {
            const arr = ad.stroke.points;
            if (ad.lastRaw && arr.length >= 1) {
              const prev = arr[arr.length - 1];
              const d2 = distSq(prev.x, prev.y, ad.lastRaw.x, ad.lastRaw.y);
              if (d2 >= 0.16 && d2 <= 225) {
                arr.push({ x: prev.x * 0.35 + ad.lastRaw.x * 0.65, y: prev.y * 0.35 + ad.lastRaw.y * 0.65 });
              }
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

    _getDensePointsForEraser(s) {
      if (s._dense) return s._dense;
      if (s.shapeType === 'line' || s.shapeType === 'rect') {
        s._dense = subdividePolyline(s.points, 2.5);
      } else if (s.shapeType === 'ellipse') {
        s._dense = s.points.slice();
      } else {
        s._dense = tessellateStrokePoints(s.points, s.tool === 'highlighter');
      }
      return s._dense;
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
          const dense = this._getDensePointsForEraser(s);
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
              shapeType: 'free',
              lineJoin: 'round',
              closed: false,
              points: frag
            });
          }
        }
        if (changed) this.strokesByPage.set(pageNum, nextList);
        return changed;
      }

      // ストローク消去（線分ベース判定：図形スナップ後の長い辺でも確実に反応）
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        const pts = this._getDensePointsForEraser(s);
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
      if (!act) return false;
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
      return true;
    }

    redo() {
      const act = this.redoStack.pop();
      if (!act) return false;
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
      return true;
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

    // ===== 再編集可能ベクターPDF書き出し =====
    async exportFlattenedPdfBytes() {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      if (!global.PDFLib) throw new Error('pdf-lib が読み込まれていません。');
      const { PDFDocument, rgb, LineCapStyle, LineJoinStyle, BlendMode } = global.PDFLib;
      const doc = await PDFDocument.load(new Uint8Array(this.basePdfBytes), { ignoreEncryption: true });
      const pages = doc.getPages();

      const serializedPages = {};

      for (const [pageNum, strokes] of this.strokesByPage.entries()) {
        if (!strokes || strokes.length === 0) continue;
        const page = pages[pageNum - 1];
        if (!page) continue;

        // ホワイトリスト直列化（再読み込み時の確実な復元用）
        serializedPages[String(pageNum)] = strokes.map(s => ({
          id: s.id,
          tool: s.tool,
          color: s.color,
          width: round2(s.width),
          opacity: round2(s.opacity),
          shapeType: s.shapeType || 'free',
          lineJoin: s.lineJoin || (s.shapeType === 'rect' ? 'miter' : 'round'),
          closed: Boolean(s.closed),
          points: (s.points || []).map(p => ({ x: round2(p.x), y: round2(p.y) }))
        }));

        const box = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) || { x: 0, y: 0, ...page.getSize() };
        const originX = box.x || 0;
        const originTopY = (box.y || 0) + (box.height || page.getSize().height);

        // 蛍光ペン → ペンの順で描画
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

          let d = '';
          if (s.shapeType === 'line') {
            d = buildPolylineSvgPathD(pts, false);
          } else if (s.shapeType === 'rect' || s.shapeType === 'ellipse') {
            d = buildPolylineSvgPathD(pts, true);
          } else {
            d = buildCubicPdfPathD(pts);
          }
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
            if (LineJoinStyle) {
              if ((s.lineJoin === 'miter' || s.shapeType === 'rect') && LineJoinStyle.Miter !== undefined) {
                richOpts.borderLineJoin = LineJoinStyle.Miter;
              } else if (LineJoinStyle.Round !== undefined) {
                richOpts.borderLineJoin = LineJoinStyle.Round;
              }
            }
            if (s.tool === 'highlighter' && BlendMode && BlendMode.Multiply !== undefined) {
              richOpts.blendMode = BlendMode.Multiply;
            }
            page.drawSvgPath(d, richOpts);
          } catch (_) {
            page.drawSvgPath(d, baseOpts);
          }
        }
      }

      // 編集用ストロークJSONを PDF 内部へ添付
      const statePayload = {
        version: 2,
        app: 'ReferenceStudio',
        updatedAt: new Date().toISOString(),
        pages: serializedPages
      };
      const stateBytes = new TextEncoder().encode(JSON.stringify(statePayload));
      await doc.attach(stateBytes, STATE_ATTACHMENT_NAME, {
        mimeType: 'application/json',
        description: 'ReferenceStudio editable ink state'
      });

      // 下地クリーン原本PDFを添付（巨大論文PDFで外部原本がある場合のみ省略して軽量化）
      const shouldEmbedBase = !this.hasExternalCleanBase || this.basePdfBytes.byteLength <= MAX_EMBEDDED_BASE_BYTES;
      if (shouldEmbedBase) {
        await doc.attach(new Uint8Array(this.basePdfBytes), BASE_PDF_ATTACHMENT_NAME, {
          mimeType: 'application/pdf',
          description: 'ReferenceStudio clean base PDF'
        });
      }

      return await doc.save();
    }
  }

  global.InkEngine = { TEMPLATES, InkDocumentEngine };
})(window);
