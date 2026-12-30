// =========================================================================
// ReferenceStudio v4.7 - ベクター手書き & PDF 書き込みエンジン
// - Google Scholar PDF Reader風 インライン引用文献プレビュー（Apple Pencil完全透過）
// - PDF.js (表示・遅延HDダブルバッファ・テキスト選択層) + 2層 SVG ベクター
// - One-Euro 2D + Centripetal Catmull-Rom 補間
// - GoodNotes風 長押し図形スナップ（直線・平行スナップ・円/楕円・四角形・三角形）
// - SVG <g> transform 投げ縄（移動・4隅リサイズ・複製・削除・Undo対応）
// - Apple Pencil専用描画 + 指1本スクロール + 2本指ピンチズーム + 2本指タップUndo
// - ストローク消去専用消しゴム + PDFテキストハイライト/コメント
// - 再編集可能な真のベクターPDF保存（EmbeddedFiles: JSON + Clean Base PDF）
// =========================================================================
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STATE_ATTACHMENT_NAME = 'pdf_studio_pro_state.json';
  const BASE_PDF_ATTACHMENT_NAME = 'refstudio_clean_base.pdf';
  const MAX_UNDO = 35;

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

  function buildSmoothCubicPathD(rawPts, minGapSq = 0.64, maxHandleRatio = 0.33) {
    if (!rawPts || rawPts.length === 0) return '';
    if (rawPts.length === 1) {
      const p = rawPts[0];
      return `M ${p.x.toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 0.01).toFixed(2)} ${p.y.toFixed(2)}`;
    }
    const pts = [rawPts[0]];
    for (let i = 1; i < rawPts.length; i++) {
      const p = rawPts[i];
      const prev = pts[pts.length - 1];
      if (distSq(prev.x, prev.y, p.x, p.y) >= minGapSq) pts.push(p);
    }
    const lastRaw = rawPts[rawPts.length - 1];
    if (pts.length === 1 || distSq(pts[pts.length - 1].x, pts[pts.length - 1].y, lastRaw.x, lastRaw.y) > 0.01) {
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
      const maxH = chord * maxHandleRatio;

      let t1x = (p2.x - p0.x) / 6;
      let t1y = (p2.y - p0.y) / 6;
      const l1 = Math.hypot(t1x, t1y);
      if (l1 > maxH && l1 > 1e-6) { t1x *= maxH / l1; t1y *= maxH / l1; }

      let t2x = (p3.x - p1.x) / 6;
      let t2y = (p3.y - p1.y) / 6;
      const l2 = Math.hypot(t2x, t2y);
      if (l2 > maxH && l2 > 1e-6) { t2x *= maxH / l2; t2y *= maxH / l2; }

      const c1x = p1.x + t1x, c1y = p1.y + t1y;
      const c2x = p2.x - t2x, c2y = p2.y - t2y;
      parts.push(`C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`);
    }
    return parts.join(' ');
  }

  function buildCapsuleSvgPathD(points, isHighlighter) {
    return buildSmoothCubicPathD(points, isHighlighter ? 1.44 : 0.64, 0.33);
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
    if (stroke.shapeType === 'rect' || stroke.shapeType === 'ellipse' || stroke.shapeType === 'triangle') {
      return buildPolylineSvgPathD(stroke.points, true);
    }
    return buildCapsuleSvgPathD(stroke.points, stroke.tool === 'highlighter');
  }

  function buildCubicPdfPathD(rawPts) {
    if (!rawPts || rawPts.length < 2) return '';
    return buildSmoothCubicPathD(rawPts, 0.64, 0.33);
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

  function buildTrianglePoints(v0, v1, v2) {
    return [
      { x: v0.x, y: v0.y },
      { x: v1.x, y: v1.y },
      { x: v2.x, y: v2.y },
      { x: v0.x, y: v0.y }
    ];
  }

  function triangleArea2(a, b, c) {
    return Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  }

  function fitInscribedTriangle(points, cx, cy) {
    if (!points || points.length < 3) return null;
    // 1. 重心から最も遠い点を v0
    let v0 = points[0], bestD = -1;
    for (let i = 0; i < points.length; i++) {
      const d = distSq(points[i].x, points[i].y, cx, cy);
      if (d > bestD) { bestD = d; v0 = points[i]; }
    }
    // 2. v0 から最も遠い点を v1
    let v1 = points[0]; bestD = -1;
    for (let i = 0; i < points.length; i++) {
      const d = distSq(points[i].x, points[i].y, v0.x, v0.y);
      if (d > bestD) { bestD = d; v1 = points[i]; }
    }
    // 3. 三角形面積が最大になる点を v2
    let v2 = points[0], bestA = -1;
    for (let i = 0; i < points.length; i++) {
      const a = triangleArea2(v0, v1, points[i]);
      if (a > bestA) { bestA = a; v2 = points[i]; }
    }
    // 4. 2パス反復で最大面積三角形を精密化
    for (let iter = 0; iter < 2; iter++) {
      bestA = -1;
      for (let i = 0; i < points.length; i++) {
        const a = triangleArea2(points[i], v1, v2);
        if (a > bestA) { bestA = a; v0 = points[i]; }
      }
      bestA = -1;
      for (let i = 0; i < points.length; i++) {
        const a = triangleArea2(v0, points[i], v2);
        if (a > bestA) { bestA = a; v1 = points[i]; }
      }
      bestA = -1;
      for (let i = 0; i < points.length; i++) {
        const a = triangleArea2(v0, v1, points[i]);
        if (a > bestA) { bestA = a; v2 = points[i]; }
      }
    }
    return [v0, v1, v2];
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

    // 1. 閉図形判定（円/楕円・三角形・四角形：ペン専用）
    if (!isHighlighter &&
        points.length >= 6 &&
        startEndDist < Math.max(28, pathLength * 0.28) &&
        pathLength > Math.max(60, startEndDist * 2.2) &&
        bw > 16 && bh > 16) {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const rx = bw / 2;
      const ry = bh / 2;
      const scaleR = Math.max(1, (rx + ry) * 0.5);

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

      // 三角形フィット評価
      let meanTri = Infinity;
      let triVerts = null;
      const fitted = fitInscribedTriangle(points, cx, cy);
      if (fitted) {
        const [v0, v1, v2] = fitted;
        const e01 = Math.hypot(v1.x - v0.x, v1.y - v0.y);
        const e12 = Math.hypot(v2.x - v1.x, v2.y - v1.y);
        const e20 = Math.hypot(v0.x - v2.x, v0.y - v2.y);
        const triArea = triangleArea2(v0, v1, v2) * 0.5;
        const minEdge = Math.min(e01, e12, e20);
        const maxSide = Math.max(bw, bh);
        if (minEdge > maxSide * 0.28 && triArea > bw * bh * 0.16) {
          let triErrSum = 0;
          let hit0 = 0, hit1 = 0, hit2 = 0;
          const edgeHitTolSq = (scaleR * 0.25) * (scaleR * 0.25);
          for (let i = 0; i < n; i++) {
            const p = points[i];
            const d0 = distToSegmentSq(p.x, p.y, v0.x, v0.y, v1.x, v1.y);
            const d1 = distToSegmentSq(p.x, p.y, v1.x, v1.y, v2.x, v2.y);
            const d2 = distToSegmentSq(p.x, p.y, v2.x, v2.y, v0.x, v0.y);
            const dm = Math.min(d0, d1, d2);
            if (dm <= edgeHitTolSq) {
              if (dm === d0) hit0++;
              else if (dm === d1) hit1++;
              else hit2++;
            }
            triErrSum += Math.sqrt(dm) / scaleR;
          }
          if (hit0 >= 2 && hit1 >= 2 && hit2 >= 2) {
            meanTri = triErrSum / n;
            triVerts = fitted;
          }
        }
      }

      // 3候補から最小誤差の図形を選択
      const candidates = [];
      if (meanEllipse < 0.22) candidates.push({ kind: 'ellipse', err: meanEllipse });
      if (triVerts && meanTri < 0.21) candidates.push({ kind: 'triangle', err: meanTri });
      if (meanRect < 0.24) candidates.push({ kind: 'rect', err: meanRect });
      candidates.sort((a, b) => a.err - b.err);

      const best = candidates[0];
      if (best && best.kind === 'ellipse') {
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

      if (best && best.kind === 'triangle') {
        const [v0, v1, v2] = triVerts;
        const gx = (v0.x + v1.x + v2.x) / 3;
        const gy = (v0.y + v1.y + v2.y) / 3;
        return {
          shapeType: 'triangle',
          lineJoin: 'miter',
          closed: true,
          points: buildTrianglePoints(v0, v1, v2),
          label: '△ 三角形',
          meta: {
            center: { x: gx, y: gy },
            relVerts: [
              { x: v0.x - gx, y: v0.y - gy },
              { x: v1.x - gx, y: v1.y - gy },
              { x: v2.x - gx, y: v2.y - gy }
            ],
            initDist: Math.max(8, Math.hypot(last.x - gx, last.y - gy)),
            initAngle: Math.atan2(last.y - gy, last.x - gx)
          }
        };
      }

      if (best && best.kind === 'rect') {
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

  function pointInPolygon(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      const intersect = ((yi > y) !== (yj > y)) &&
        (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function onSegment(ax, ay, bx, by, px, py) {
    const eps = 1e-9;
    return px >= Math.min(ax, bx) - eps && px <= Math.max(ax, bx) + eps &&
           py >= Math.min(ay, by) - eps && py <= Math.max(ay, by) + eps;
  }

  function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    const orient = (px, py, qx, qy, rx, ry) => (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
    const o1 = orient(ax, ay, bx, by, cx, cy);
    const o2 = orient(ax, ay, bx, by, dx, dy);
    const o3 = orient(cx, cy, dx, dy, ax, ay);
    const o4 = orient(cx, cy, dx, dy, bx, by);
    const eps = 1e-9;
    if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
        ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) return true;
    if (Math.abs(o1) <= eps && onSegment(ax, ay, bx, by, cx, cy)) return true;
    if (Math.abs(o2) <= eps && onSegment(ax, ay, bx, by, dx, dy)) return true;
    if (Math.abs(o3) <= eps && onSegment(cx, cy, dx, dy, ax, ay)) return true;
    if (Math.abs(o4) <= eps && onSegment(cx, cy, dx, dy, bx, by)) return true;
    return false;
  }

  function strokeIntersectsLasso(pts, loopPts, loopBBox, closed = false) {
    if (!pts || pts.length === 0 || !loopPts || loopPts.length < 3) return false;
    if (pts.length === 1) return pointInPolygon(pts[0].x, pts[0].y, loopPts);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x >= loopBBox.minX && p.x <= loopBBox.maxX && p.y >= loopBBox.minY && p.y <= loopBBox.maxY) {
        if (pointInPolygon(p.x, p.y, loopPts)) return true;
      }
    }
    const segCount = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const aMinX = Math.min(a.x, b.x), aMaxX = Math.max(a.x, b.x);
      const aMinY = Math.min(a.y, b.y), aMaxY = Math.max(a.y, b.y);
      if (aMaxX < loopBBox.minX || aMinX > loopBBox.maxX || aMaxY < loopBBox.minY || aMinY > loopBBox.maxY) continue;
      for (let j = 0, k = loopPts.length - 1; j < loopPts.length; k = j++) {
        const c = loopPts[k];
        const d = loopPts[j];
        if (aMaxX < Math.min(c.x, d.x) || aMinX > Math.max(c.x, d.x) ||
            aMaxY < Math.min(c.y, d.y) || aMinY > Math.max(c.y, d.y)) continue;
        if (segmentsIntersect(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) return true;
      }
    }
    return false;
  }

  function cloneStroke(s) {
    return {
      id: s.id,
      tool: s.tool,
      color: s.color,
      width: s.width,
      opacity: s.opacity,
      shapeType: s.shapeType || 'free',
      lineJoin: s.lineJoin || ((s.shapeType === 'rect' || s.shapeType === 'triangle') ? 'miter' : 'round'),
      closed: Boolean(s.closed),
      points: (s.points || []).map(p => ({ x: p.x, y: p.y }))
    };
  }

  function cloneStrokeList(list) {
    return (list || []).map(cloneStroke);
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


  // =========================================================================
  // インライン引用文献パーサー (Google Scholar PDF Reader 風)
  // - 番号形式 ([1], [2, 3], [1-4]) / 著者年形式 ((Vaswani et al., 2017)) 両対応
  // - 2カラム論文の段組み順序・ぶら下げインデント・DOI/arXiv 抽出対応
  // - 文字オフセット補間で正確な破線アンダーライン矩形を算出
  // =========================================================================
  const CitationParser = (function () {
    const MAX_SCAN_PAGES = 80;
    const REF_HEADING_EN_RE = /^(?:\d+(?:\.\d+)*\.?\s*)?(?:references|bibliography|works\s+cited|literature\s+cited|cited\s+literature|reference\s+list)\s*:?$/i;
    const REF_HEADING_JA_RE = /^(?:\d+(?:\.\d+)*[\.．、]?\s*)?(?:参考文献|引用文献|参照文献)\s*[:：]?$/;
    const STOP_HEADING_RE = /^(?:[A-Z]\.|\d+(?:\.\d+)*\.?)?\s*(?:appendix|appendices|supplementary(?:\s+(?:information|materials?|data))?|acknowledg(?:e)?ments?\s+and|supporting\s+information|付録|補足資料)\b/i;

    const DOI_RE = /\b(10\.\d{4,9}\/[-._;()\/:A-Za-z0-9]+)\b/;
    const ARXIV_RE = /\barXiv\s*[:\s]\s*((?:\d{4}\.\d{4,5}|[a-z\-]+\/\d{7})(?:v\d+)?)/i;
    const YEAR_PAREN_RE = /\(((?:19|20)\d{2})([a-z])?\)/;
    const YEAR_ANY_RE = /\b((?:19|20)\d{2})([a-z])?\b/;

    const NUM_ENTRY_BRACKET_RE = /^\[(\d{1,3})\]\s*(.*)$/;
    const NUM_ENTRY_DOT_RE = /^(\d{1,3})[\.)]\s+(.*)$/;
    const NUM_ONLY_BRACKET_RE = /^\[(\d{1,3})\]$/;

    const NUM_CITE_RE = /\[(\s*\d{1,3}(?:\s*(?:[-–—−,;\s])\s*\d{1,3})*\s*)\]/g;
    const PAREN_GROUP_RE = /\(([^()]{3,200})\)/g;
    const NARRATIVE_CITE_RE = /([A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]{1,28})(?:\s+et\s+al\.?|\s+(?:and|&)\s+[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]{1,28})?\s*\(((?:19|20)\d{2}[a-z]?(?:\s*[,;]\s*(?:19|20)\d{2}[a-z]?)*)\)/g;

    const INVALID_AUTHOR_WORDS = new Set([
      'figure', 'fig', 'table', 'tab', 'section', 'sec', 'equation', 'eq', 'eqs',
      'chapter', 'appendix', 'theorem', 'lemma', 'proposition', 'definition',
      'algorithm', 'step', 'case', 'model', 'see', 'e.g', 'i.e', 'cf', 'in', 'on',
      'at', 'by', 'for', 'from', 'with', 'about', 'into', 'over', 'after', 'before',
      'since', 'during', 'between', 'under', 'until', 'while', 'when', 'where',
      'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
      'september', 'october', 'november', 'december', 'copyright', 'version', 'doi',
      'http', 'https', 'arxiv', 'page', 'pages', 'vol', 'no', 'pp'
    ]);

    function stripDiacritics(s) {
      try {
        return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      } catch (_) {
        return String(s || '');
      }
    }

    function normalizeAuthorToken(s) {
      return stripDiacritics(s).toLowerCase().replace(/[^a-z0-9\u3040-\u9fff]/g, '');
    }

    function cleanDoi(doi) {
      if (!doi) return '';
      return String(doi).replace(/[.,;:\)\]>\s]+$/, '');
    }

    function isRefHeading(text) {
      const t = String(text || '').trim();
      if (!t || t.length > 64) return false;
      return REF_HEADING_EN_RE.test(t) || REF_HEADING_JA_RE.test(t);
    }

    function isStopHeading(line) {
      const t = String(line.text || '').trim();
      if (!t || t.length > 56) return false;
      if (isRefHeading(t)) return false;
      // Only treat short heading-like lines as section stops
      if (t.endsWith('.') && t.length > 22) return false;
      return STOP_HEADING_RE.test(t) && !/\b(?:19|20)\d{2}\b/.test(t);
    }

    function extractPageLines(pageNum, textContent, baseVp) {
      const rawItems = (textContent && Array.isArray(textContent.items)) ? textContent.items : [];
      const Util = global.pdfjsLib && global.pdfjsLib.Util;
      const pageW = baseVp.width;
      const pageH = baseVp.height;
      const glyphs = [];

      for (let i = 0; i < rawItems.length; i++) {
        const it = rawItems[i];
        if (!it || typeof it.str !== 'string') continue;
        const str = it.str;
        if (!str.trim()) continue;
        const tr = it.transform;
        if (!Array.isArray(tr) || tr.length < 6) continue;

        let x, baseY, fontH, width;
        if (Util && typeof Util.transform === 'function') {
          const tx = Util.transform(baseVp.transform, tr);
          fontH = Math.hypot(tx[2], tx[3]) || Math.abs(it.height) || 9.5;
          x = tx[4];
          baseY = tx[5];
          const scX = Math.hypot(tx[0], tx[1]) || 1;
          const origSc = Math.hypot(tr[0], tr[1]) || 1;
          width = Math.abs(Number(it.width) || 0) * (scX / origSc);
        } else {
          fontH = Math.abs(it.height) || Math.hypot(tr[2], tr[3]) || 9.5;
          x = tr[4];
          baseY = pageH - tr[5];
          width = Math.abs(Number(it.width) || 0);
        }
        if (!(width > 0)) {
          width = str.length * fontH * 0.48;
        }
        if (!Number.isFinite(x) || !Number.isFinite(baseY) || !Number.isFinite(fontH)) continue;
        const top = baseY - fontH * 0.86;
        const h = Math.max(4, fontH * 1.08);
        glyphs.push({
          str,
          x,
          y: top,
          w: width,
          h,
          baselineY: baseY,
          fontSize: fontH,
          hasEOL: Boolean(it.hasEOL)
        });
      }

      if (glyphs.length === 0) return [];

      // Group glyphs by baseline Y (tolerance proportional to font size)
      glyphs.sort((a, b) => (a.baselineY - b.baselineY) || (a.x - b.x));
      const yRows = [];
      for (const g of glyphs) {
        let row = yRows.length > 0 ? yRows[yRows.length - 1] : null;
        const tol = row ? Math.max(2.6, Math.min(row.avgH, g.fontSize) * 0.42) : 0;
        if (!row || Math.abs(g.baselineY - row.baselineY) > tol) {
          row = { baselineY: g.baselineY, avgH: g.fontSize, glyphs: [g] };
          yRows.push(row);
        } else {
          const n = row.glyphs.length;
          row.baselineY = (row.baselineY * n + g.baselineY) / (n + 1);
          row.avgH = (row.avgH * n + g.fontSize) / (n + 1);
          row.glyphs.push(g);
        }
      }

      // Split each Y row by horizontal gap (keeps 2-column left/right separate)
      const lines = [];
      for (const row of yRows) {
        row.glyphs.sort((a, b) => a.x - b.x);
        const colGapThreshold = Math.max(26, row.avgH * 3.0);
        const segments = [];
        let curSeg = [row.glyphs[0]];
        for (let i = 1; i < row.glyphs.length; i++) {
          const prev = curSeg[curSeg.length - 1];
          const cur = row.glyphs[i];
          const gap = cur.x - (prev.x + prev.w);
          if (gap > colGapThreshold) {
            segments.push(curSeg);
            curSeg = [cur];
          } else {
            curSeg.push(cur);
          }
        }
        segments.push(curSeg);

        for (const seg of segments) {
          let text = '';
          const items = [];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          let sumH = 0;

          for (let i = 0; i < seg.length; i++) {
            const g = seg[i];
            if (i > 0) {
              const prev = seg[i - 1];
              const gap = g.x - (prev.x + prev.w);
              const spaceThr = Math.max(1.1, Math.min(prev.fontSize, g.fontSize) * 0.16);
              if (gap > spaceThr && !text.endsWith(' ') && !g.str.startsWith(' ')) {
                text += ' ';
              }
            }
            const cleanStr = g.str;
            const start = text.length;
            text += cleanStr;
            const end = text.length;
            items.push({ str: cleanStr, x: g.x, y: g.y, w: g.w, h: g.h, start, end });
            if (g.x < minX) minX = g.x;
            if (g.y < minY) minY = g.y;
            if (g.x + g.w > maxX) maxX = g.x + g.w;
            if (g.y + g.h > maxY) maxY = g.y + g.h;
            sumH += g.fontSize;
          }

          const trimmed = text.trim();
          if (!trimmed) continue;
          const leadSpaces = text.length - text.trimStart().length;
          const finalText = leadSpaces > 0 ? text.slice(leadSpaces).trimEnd() : text.trimEnd();
          if (leadSpaces > 0) {
            for (const it of items) {
              it.start -= leadSpaces;
              it.end -= leadSpaces;
            }
          }
          const avgFont = sumH / seg.length;
          const midX = (minX + maxX) / 2;
          const col = (maxX < pageW * 0.54 && minX < pageW * 0.45) ? 0
            : (minX > pageW * 0.46 ? 1 : (midX < pageW * 0.5 ? 0 : 1));
          const spansCenter = minX < pageW * 0.43 && maxX > pageW * 0.57;

          lines.push({
            pageNum,
            text: finalText,
            x: minX,
            y: minY,
            w: Math.max(1, maxX - minX),
            h: Math.max(4, maxY - minY),
            baselineY: row.baselineY,
            fontSize: avgFont,
            col: spansCenter ? -1 : col,
            spansCenter,
            pageW,
            pageH,
            items
          });
        }
      }

      return lines;
    }

    function orderLinesForReading(lines, pageW) {
      if (!lines || lines.length <= 1) return lines || [];
      let leftCount = 0, rightCount = 0, wideCount = 0;
      for (const ln of lines) {
        if (ln.spansCenter || ln.w > pageW * 0.62) wideCount++;
        else if (ln.col === 0) leftCount++;
        else rightCount++;
      }
      const isTwoCol = (leftCount >= 3 && rightCount >= 3 && wideCount <= Math.max(4, lines.length * 0.25));
      if (!isTwoCol) {
        return lines.slice().sort((a, b) => (a.baselineY - b.baselineY) || (a.x - b.x));
      }
      const left = [], right = [], wide = [];
      for (const ln of lines) {
        if (ln.spansCenter || ln.w > pageW * 0.62) wide.push(ln);
        else if (ln.col === 0) left.push(ln);
        else right.push(ln);
      }
      const byY = (a, b) => (a.baselineY - b.baselineY) || (a.x - b.x);
      wide.sort(byY);
      left.sort(byY);
      right.sort(byY);

      // Put wide headers/titles placed near top before columns; wide footers after
      const topWide = [], botWide = [];
      const minColY = Math.min(
        left.length ? left[0].baselineY : Infinity,
        right.length ? right[0].baselineY : Infinity
      );
      for (const w of wide) {
        if (w.baselineY <= minColY + 12) topWide.push(w);
        else botWide.push(w);
      }
      return topWide.concat(left, right, botWide);
    }

    function computeSubRects(line, mStart, mEnd) {
      const rects = [];
      for (const it of line.items) {
        if (it.end <= mStart || it.start >= mEnd) continue;
        const len = Math.max(1, it.end - it.start);
        const ovStart = Math.max(mStart, it.start);
        const ovEnd = Math.min(mEnd, it.end);
        const f0 = (ovStart - it.start) / len;
        const f1 = (ovEnd - it.start) / len;
        const rx = it.x + it.w * f0;
        const rw = Math.max(2, it.w * (f1 - f0));
        const ry = it.y;
        const rh = it.h;
        rects.push({ x: rx, y: ry, w: rw, h: rh });
      }
      if (rects.length <= 1) return rects;
      // Merge rects on same line that are adjacent
      rects.sort((a, b) => a.x - b.x);
      const merged = [Object.assign({}, rects[0])];
      for (let i = 1; i < rects.length; i++) {
        const prev = merged[merged.length - 1];
        const cur = rects[i];
        if (cur.x <= prev.x + prev.w + 4.5 && Math.abs(cur.y - prev.y) < prev.h * 0.6) {
          const right = Math.max(prev.x + prev.w, cur.x + cur.w);
          const top = Math.min(prev.y, cur.y);
          const bot = Math.max(prev.y + prev.h, cur.y + cur.h);
          prev.x = Math.min(prev.x, cur.x);
          prev.y = top;
          prev.w = right - prev.x;
          prev.h = bot - top;
        } else {
          merged.push(Object.assign({}, cur));
        }
      }
      return merged;
    }

    function isLikelyHeaderFooter(line) {
      const t = line.text.trim();
      if (!t) return true;
      if (/^\d{1,4}$/.test(t) && (line.y < line.pageH * 0.08 || line.y > line.pageH * 0.91)) return true;
      if ((line.y < line.pageH * 0.055 || line.y > line.pageH * 0.945) && line.fontSize < 9.5 && !DOI_RE.test(t) && !YEAR_PAREN_RE.test(t)) return true;
      return false;
    }

    function parseBibEntry(rawText, meta) {
      // Join hyphenated line breaks cleanly
      let clean = String(rawText || '')
        .replace(/-\s*\n\s*/g, '')
        .replace(/\s*\n\s*/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();

      const doiMatch = clean.match(DOI_RE);
      const doi = doiMatch ? cleanDoi(doiMatch[1]) : '';
      const arxivMatch = clean.match(ARXIV_RE);
      const arxiv = arxivMatch ? arxivMatch[1].replace(/[.,;\)]+$/, '') : '';

      const yp = clean.match(YEAR_PAREN_RE);
      const ya = yp ? null : clean.match(YEAR_ANY_RE);
      const year = yp ? yp[1] : (ya ? ya[1] : '');
      const yearSuffix = yp ? (yp[2] || '') : (ya ? (ya[2] || '') : '');
      const yearFull = year ? (year + yearSuffix) : '';

      let authors = '';
      let title = '';
      let venue = '';

      // Strategy 1: Quoted title (IEEE / ACM / physics style)
      const qMatch = clean.match(/[“"「『]([^”"」』]{8,280})[”"」』]/);
      if (qMatch && qMatch.index !== undefined) {
        const beforeQ = clean.slice(0, qMatch.index).trim().replace(/[,;\.\s]+$/, '');
        title = qMatch[1].trim().replace(/[,\.\s]+$/, '');
        const afterQ = clean.slice(qMatch.index + qMatch[0].length).trim().replace(/^[,;\.\s]+/, '');
        authors = beforeQ;
        venue = afterQ;
      } else if (yp && yp.index !== undefined && yp.index >= 3) {
        // Strategy 2: APA / Harvard style: Authors (2017). Title. Venue.
        authors = clean.slice(0, yp.index).trim().replace(/[,;\.\s]+$/, '');
        const afterY = clean.slice(yp.index + yp[0].length).trim().replace(/^[\.,;:\s]+/, '');
        const parts = afterY.split(/\.\s+(?=[A-Z\u3040-\u9fff])/);
        if (parts.length >= 2) {
          title = parts[0].trim();
          venue = parts.slice(1).join('. ').trim();
        } else {
          title = afterY.trim();
        }
      } else {
        // Strategy 3: Split after initial author block without lookbehind (full iOS Safari compatibility)
        const rawSegs = clean.split(/\.\s+(?=[A-Z\u3040-\u9fff])/);
        const segs = [];
        for (let si = 0; si < rawSegs.length; si++) {
          const part = rawSegs[si];
          if (segs.length > 0) {
            const prev = segs[segs.length - 1];
            if (/(?:^|[\s,\(])(?:[A-Z]|et\s+al|vol|no|pp|ed|eds|fig|eq|dr|prof|jr|sr)$/i.test(prev.trim())) {
              segs[segs.length - 1] = prev + '. ' + part;
              continue;
            }
          }
          segs.push(part);
        }
        if (segs.length >= 3) {
          authors = segs[0].trim();
          title = segs[1].trim();
          venue = segs.slice(2).join('. ').trim();
        } else if (segs.length === 2) {
          authors = segs[0].trim();
          title = segs[1].trim();
        } else {
          title = clean;
        }
      }

      // Trim trailing metadata clutter from venue
      venue = venue
        .replace(/\b(?:https?:\/\/doi\.org\/\S+|doi\s*[:\s]\s*\S+)\.?$/i, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/[,\s]+$/, '')
        .trim();

      // Determine first author surname
      let firstAuthor = '';
      if (authors) {
        const a0 = authors.replace(/^and\s+/i, '').trim();
        const commaSplit = a0.split(/,/)[0].trim();
        // Handle "A. B. Smith" vs "Smith, A. B." vs "Vaswani et al."
        const tokens = commaSplit
          .replace(/\bet\s+al\.?/i, '')
          .replace(/\band\b|&/gi, ' ')
          .trim()
          .split(/\s+/)
          .filter(t => t && !/^[A-Z]\.?$/.test(t) && !/^[A-Z]\.[A-Z]\.?$/.test(t));
        if (commaSplit.length > 0 && a0.includes(',') && tokens.length <= 2) {
          firstAuthor = tokens[tokens.length - 1] || tokens[0] || '';
        } else if (tokens.length > 0) {
          firstAuthor = tokens[tokens.length - 1];
        }
      }
      firstAuthor = firstAuthor.replace(/[.,;:()\[\]]+/g, '').trim();

      // Build formatted citation copy text
      const copyParts = [];
      if (authors) copyParts.push(authors + (yearFull ? ` (${yearFull}).` : '.'));
      else if (yearFull) copyParts.push(`(${yearFull}).`);
      if (title) copyParts.push(title.replace(/\.$/, '') + '.');
      if (venue) copyParts.push(venue.replace(/\.$/, '') + '.');
      if (doi) copyParts.push(`https://doi.org/${doi}`);
      else if (arxiv) copyParts.push(`arXiv:${arxiv}`);
      const formatted = copyParts.length ? copyParts.join(' ') : clean;

      return {
        id: meta.id,
        kind: meta.kind, // 'number' | 'authorYear'
        number: meta.number !== undefined ? meta.number : null,
        label: meta.label,
        authors: authors || '',
        firstAuthor,
        firstAuthorNorm: normalizeAuthorToken(firstAuthor),
        year,
        yearFull,
        title: title || clean.slice(0, 180),
        venue,
        doi,
        arxiv,
        raw: clean,
        formatted,
        targetPage: meta.targetPage,
        targetY: meta.targetY,
        targetRects: meta.targetRects || []
      };
    }

    function splitReferenceEntries(refLines) {
      const cleaned = refLines.filter(ln => !isLikelyHeaderFooter(ln));
      if (cleaned.length === 0) return { mode: 'none', entries: [], byNumber: new Map(), byAuthorYear: [] };

      // 1) Try bracketed numeric format: [1] ...
      const bracketStarts = [];
      for (let i = 0; i < cleaned.length; i++) {
        const t = cleaned[i].text.trim();
        const m1 = t.match(NUM_ENTRY_BRACKET_RE);
        const m0 = !m1 ? t.match(NUM_ONLY_BRACKET_RE) : null;
        if (m1) {
          const num = parseInt(m1[1], 10);
          if (num >= 1 && num <= 999) bracketStarts.push({ idx: i, num, rest: m1[2] || '' });
        } else if (m0) {
          const num = parseInt(m0[1], 10);
          if (num >= 1 && num <= 999) bracketStarts.push({ idx: i, num, rest: '' });
        }
      }

      // Filter false positives: keep strictly increasing-ish numeric sequence
      const buildNumericEntries = (starts) => {
        const validStarts = [];
        let lastNum = 0;
        for (const s of starts) {
          if (s.num === lastNum + 1 || (validStarts.length === 0 && s.num === 1) || (s.num > lastNum && s.num <= lastNum + 12)) {
            validStarts.push(s);
            lastNum = s.num;
          }
        }
        if (validStarts.length < 1) return null;
        if (starts.length >= 2 && validStarts.length < 2) return null;

        const entries = [];
        const byNumber = new Map();
        for (let i = 0; i < validStarts.length; i++) {
          const st = validStarts[i];
          const endIdx = (i + 1 < validStarts.length) ? validStarts[i + 1].idx : cleaned.length;
          const groupLines = cleaned.slice(st.idx, endIdx);
          const firstLine = groupLines[0];
          const rawJoined = [st.rest].concat(groupLines.slice(1).map(l => l.text)).filter(Boolean).join('\n');
          if (!rawJoined.trim()) continue;
          const hlLines = groupLines.slice(0, Math.min(3, groupLines.length));
          const targetRects = hlLines
            .filter(l => l.pageNum === firstLine.pageNum)
            .map(l => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
          const entry = parseBibEntry(rawJoined, {
            id: `num:${st.num}`,
            kind: 'number',
            number: st.num,
            label: `[${st.num}]`,
            targetPage: firstLine.pageNum,
            targetY: firstLine.y,
            targetRects
          });
          entries.push(entry);
          if (!byNumber.has(st.num)) byNumber.set(st.num, entry);
        }
        return entries.length > 0 ? { mode: 'number', entries, byNumber, byAuthorYear: [] } : null;
      };

      if (bracketStarts.length >= 1) {
        const res = buildNumericEntries(bracketStarts);
        if (res) return res;
      }

      // 2) Try dotted numeric format: "1. Author..."
      const dotStarts = [];
      for (let i = 0; i < cleaned.length; i++) {
        const t = cleaned[i].text.trim();
        const m = t.match(NUM_ENTRY_DOT_RE);
        if (m) {
          const num = parseInt(m[1], 10);
          if (num >= 1 && num <= 999 && m[2] && /^[A-Z\u00C0-\u024F\u3040-\u9fff"“]/.test(m[2].trim())) {
            dotStarts.push({ idx: i, num, rest: m[2] });
          }
        }
      }
      if (dotStarts.length >= 2) {
        const res = buildNumericEntries(dotStarts);
        if (res && res.entries.length >= 2) return res;
      }

      // 3) Author-year format (hanging indent + author-start heuristic)
      const colMinX = new Map();
      for (const ln of cleaned) {
        const k = `${ln.pageNum}:${ln.col}`;
        const prev = colMinX.get(k);
        if (prev === undefined || ln.x < prev) colMinX.set(k, ln.x);
      }

      // Check whether hanging indent is consistently used
      let hangingHits = 0;
      let nonHangingHits = 0;
      for (let i = 0; i < cleaned.length; i++) {
        const ln = cleaned[i];
        const minX = colMinX.get(`${ln.pageNum}:${ln.col}`) ?? ln.x;
        if (ln.x - minX >= 5) hangingHits++;
        else nonHangingHits++;
      }
      const useHanging = hangingHits >= 2 && nonHangingHits >= 2;

      const ayGroups = [];
      let curGroup = [];
      const startsAuthorEntry = (ln, prevLn) => {
        const t = ln.text.trim();
        if (!t) return false;
        const minX = colMinX.get(`${ln.pageNum}:${ln.col}`) ?? ln.x;
        const atMargin = (ln.x - minX) <= 4.5;
        const looksLikeAuthorStart = /^[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]+(?:\s+[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]+)?\s*(?:,\s*[A-Z]|\s+et\s+al|\s+(?:and|&)\s+[A-Z]|\s*\((?:19|20)\d{2})/.test(t)
          || /^[^\d\s\.,;:]{1,20}(?:\s+[^\d\s\.,;:]{1,20})?\s*[\(\（](?:19|20)\d{2}/.test(t);

        if (useHanging) {
          return atMargin && curGroup.length > 0;
        }
        if (prevLn && prevLn.pageNum === ln.pageNum && prevLn.col === ln.col) {
          const vGap = ln.baselineY - prevLn.baselineY;
          const prevEnded = /[\.。]\s*$/.test(prevLn.text.trim()) || DOI_RE.test(prevLn.text) || /arXiv:/i.test(prevLn.text);
          if (vGap > Math.max(prevLn.fontSize, ln.fontSize) * 1.55 && looksLikeAuthorStart) return true;
          if (prevEnded && looksLikeAuthorStart && curGroup.length >= 1) return true;
        } else if (prevLn && looksLikeAuthorStart && curGroup.length >= 1) {
          return true;
        }
        return false;
      };

      for (let i = 0; i < cleaned.length; i++) {
        const ln = cleaned[i];
        const prev = i > 0 ? cleaned[i - 1] : null;
        if (curGroup.length > 0 && startsAuthorEntry(ln, prev)) {
          ayGroups.push(curGroup);
          curGroup = [ln];
        } else {
          curGroup.push(ln);
        }
      }
      if (curGroup.length > 0) ayGroups.push(curGroup);

      const entries = [];
      const byAuthorYear = [];
      for (let i = 0; i < ayGroups.length; i++) {
        const grp = ayGroups[i];
        const firstLine = grp[0];
        const rawJoined = grp.map(l => l.text).join('\n');
        if (rawJoined.length < 18) continue;
        const hlLines = grp.slice(0, Math.min(3, grp.length));
        const targetRects = hlLines
          .filter(l => l.pageNum === firstLine.pageNum)
          .map(l => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
        const shortLabel = '';
        const entry = parseBibEntry(rawJoined, {
          id: `ay:${i + 1}`,
          kind: 'authorYear',
          number: null,
          label: shortLabel,
          targetPage: firstLine.pageNum,
          targetY: firstLine.y,
          targetRects
        });
        entry.label = entry.firstAuthor && entry.yearFull
          ? `${entry.firstAuthor}, ${entry.yearFull}`
          : (entry.firstAuthor || entry.yearFull || `Ref ${i + 1}`);
        entries.push(entry);
        if (entry.firstAuthorNorm && entry.year) {
          byAuthorYear.push(entry);
        }
      }

      return { mode: entries.length > 0 ? 'authorYear' : 'none', entries, byNumber: new Map(), byAuthorYear };
    }

    function expandNumberSpec(spec) {
      const nums = [];
      const seen = new Set();
      const parts = String(spec || '').split(/[,;]+/);
      for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part) continue;
        const rangeM = part.match(/^(\d{1,3})\s*[-–—−]\s*(\d{1,3})$/);
        if (rangeM) {
          const a = parseInt(rangeM[1], 10);
          const b = parseInt(rangeM[2], 10);
          if (a >= 1 && b >= a && (b - a) <= 30) {
            for (let k = a; k <= b; k++) {
              if (!seen.has(k)) { seen.add(k); nums.push(k); }
            }
          }
          continue;
        }
        // Space-separated small list inside brackets (e.g. [1 2])
        const toks = part.split(/\s+/);
        for (const tk of toks) {
          if (/^\d{1,3}$/.test(tk)) {
            const n = parseInt(tk, 10);
            if (n >= 1 && n <= 999 && !seen.has(n)) {
              seen.add(n);
              nums.push(n);
            }
          }
        }
      }
      return nums;
    }

    function findAuthorYearMatches(authorStr, yearToken, byAuthorYear) {
      const aNorm = normalizeAuthorToken(authorStr);
      if (!aNorm || aNorm.length < 2) return [];
      const ym = String(yearToken || '').match(/^((?:19|20)\d{2})([a-z])?$/i);
      if (!ym) return [];
      const yr = ym[1];
      const suf = (ym[2] || '').toLowerCase();

      const exact = [];
      const loose = [];
      for (const e of byAuthorYear) {
        if (e.year !== yr) continue;
        if (e.firstAuthorNorm === aNorm || (aNorm.length >= 4 && e.firstAuthorNorm.startsWith(aNorm)) || (e.firstAuthorNorm.length >= 4 && aNorm.startsWith(e.firstAuthorNorm))) {
          if (suf && e.yearFull.toLowerCase() === (yr + suf)) exact.push(e);
          else if (!suf) loose.push(e);
          else loose.push(e);
        } else if (e.authors && normalizeAuthorToken(e.authors).includes(aNorm) && aNorm.length >= 4) {
          // Secondary fallback when author string appears in entry authors
          if (suf && e.yearFull.toLowerCase() === (yr + suf)) exact.push(e);
        }
      }
      if (exact.length > 0) return exact.slice(0, 3);
      if (loose.length > 0) return loose.slice(0, 3);
      return [];
    }

    function rectsOverlap(a, b) {
      return a.x < b.x + b.w - 1 && a.x + a.w > b.x + 1 && a.y < b.y + b.h - 1 && a.y + a.h > b.y + 1;
    }

    async function parsePdf(pdfDoc, opts = {}) {
      const empty = { mode: 'none', entries: [], hotspotsByPage: new Map(), totalHotspots: 0, refStartPage: 0 };
      if (!pdfDoc || !pdfDoc.numPages) return empty;
      const totalPages = pdfDoc.numPages;
      const scanLimit = Math.min(totalPages, MAX_SCAN_PAGES);
      const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;

      // Determine pages to extract (if > MAX_SCAN_PAGES, scan first 55 + last 25)
      const pageNums = [];
      if (totalPages <= scanLimit) {
        for (let i = 1; i <= totalPages; i++) pageNums.push(i);
      } else {
        for (let i = 1; i <= 55; i++) pageNums.push(i);
        for (let i = Math.max(56, totalPages - 24); i <= totalPages; i++) pageNums.push(i);
      }

      const pagesLines = new Map();
      const pageWidths = new Map();
      for (let i = 0; i < pageNums.length; i++) {
        if (isCancelled()) return empty;
        const pn = pageNums[i];
        try {
          const page = await pdfDoc.getPage(pn);
          const baseVp = page.getViewport({ scale: 1.0 });
          const textContent = await page.getTextContent();
          const rawLines = extractPageLines(pn, textContent, baseVp);
          pagesLines.set(pn, orderLinesForReading(rawLines, baseVp.width));
          pageWidths.set(pn, baseVp.width);
        } catch (_) {
          pagesLines.set(pn, []);
        }
        // Yield briefly on large PDFs
        if (i > 0 && i % 10 === 0) {
          await new Promise(r => setTimeout(r, 0));
        }
      }
      if (isCancelled()) return empty;

      // Locate last plausible References / Bibliography / 参考文献 heading
      let refHeading = null;
      for (let i = pageNums.length - 1; i >= 0; i--) {
        const pn = pageNums[i];
        const lines = pagesLines.get(pn) || [];
        for (let li = lines.length - 1; li >= 0; li--) {
          if (isRefHeading(lines[li].text)) {
            refHeading = { pageNum: pn, lineIdx: li };
            break;
          }
        }
        if (refHeading) break;
      }

      if (!refHeading) return empty;

      // Collect lines inside References section
      const refLines = [];
      let stopped = false;
      for (const pn of pageNums) {
        if (pn < refHeading.pageNum) continue;
        const lines = pagesLines.get(pn) || [];
        const startIdx = (pn === refHeading.pageNum) ? (refHeading.lineIdx + 1) : 0;
        for (let li = startIdx; li < lines.length; li++) {
          const ln = lines[li];
          if (pn > refHeading.pageNum || li > refHeading.lineIdx + 2) {
            if (isStopHeading(ln)) { stopped = true; break; }
          }
          refLines.push(ln);
        }
        if (stopped) break;
      }

      const parsed = splitReferenceEntries(refLines);
      if (parsed.entries.length === 0) {
        return { mode: 'none', entries: [], hotspotsByPage: new Map(), totalHotspots: 0, refStartPage: refHeading.pageNum };
      }

      // Scan body lines (before References heading) for inline citation hotspots
      const hotspotsByPage = new Map();
      let totalHotspots = 0;

      for (const pn of pageNums) {
        if (pn > refHeading.pageNum) break;
        const lines = pagesLines.get(pn) || [];
        const limitIdx = (pn === refHeading.pageNum) ? refHeading.lineIdx : lines.length;
        const pageSpots = [];
        let spotSeq = 1;

        for (let li = 0; li < limitIdx; li++) {
          const ln = lines[li];
          if (!ln || !ln.text || isLikelyHeaderFooter(ln)) continue;
          const text = ln.text;

          // 1) Numeric citations: [1], [2, 3], [1-4]
          if (parsed.byNumber.size > 0) {
            NUM_CITE_RE.lastIndex = 0;
            let m;
            while ((m = NUM_CITE_RE.exec(text)) !== null) {
              const spec = m[1];
              // Skip isolated 4-digit year-like numbers
              const nums = expandNumberSpec(spec);
              if (nums.length === 0) continue;
              const matched = [];
              for (const n of nums) {
                const e = parsed.byNumber.get(n);
                if (e) matched.push(e);
              }
              if (matched.length === 0) continue;
              const rects = computeSubRects(ln, m.index, m.index + m[0].length);
              if (rects.length === 0) continue;
              pageSpots.push({
                id: `${pn}-${spotSeq++}`,
                pageNum: pn,
                rawText: m[0],
                entries: matched,
                rects
              });
              totalHotspots++;
            }
          }

          // 2) Parenthetical author-year citations: (Vaswani et al., 2017; Devlin et al., 2019)
          if (parsed.byAuthorYear.length > 0) {
            PAREN_GROUP_RE.lastIndex = 0;
            let pm;
            while ((pm = PAREN_GROUP_RE.exec(text)) !== null) {
              const inner = pm[1];
              if (!/(?:19|20)\d{2}/.test(inner)) continue;
              const clauses = inner.split(/\s*;\s*/);
              const matched = [];
              const seenIds = new Set();
              for (const clause of clauses) {
                const cl = clause.trim().replace(/^(?:e\.g\.|i\.e\.|cf\.|see(?:\s+also)?|for\s+example|also)\s*,?\s*/i, '');
                const cy = cl.match(/^([A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]{1,28})(?:\s+et\s+al\.?|\s+(?:and|&)\s+[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]{1,28}(?:,\s*[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’\-]{1,28})*)?[,，]?\s*((?:19|20)\d{2}[a-z]?(?:\s*,\s*(?:19|20)\d{2}[a-z]?)*)/);
                if (!cy) continue;
                const auth = cy[1];
                if (INVALID_AUTHOR_WORDS.has(auth.toLowerCase())) continue;
                const years = cy[2].split(/\s*,\s*/);
                for (const ytok of years) {
                  const hits = findAuthorYearMatches(auth, ytok.trim(), parsed.byAuthorYear);
                  for (const h of hits) {
                    if (!seenIds.has(h.id)) {
                      seenIds.add(h.id);
                      matched.push(h);
                    }
                  }
                }
              }
              if (matched.length === 0) continue;
              const rects = computeSubRects(ln, pm.index, pm.index + pm[0].length);
              if (rects.length === 0) continue;
              if (pageSpots.some(sp => sp.rects.some(r1 => rects.some(r2 => rectsOverlap(r1, r2))))) continue;
              pageSpots.push({
                id: `${pn}-${spotSeq++}`,
                pageNum: pn,
                rawText: pm[0],
                entries: matched,
                rects
              });
              totalHotspots++;
            }

            // 3) Narrative citations: Vaswani et al. (2017)
            NARRATIVE_CITE_RE.lastIndex = 0;
            let nm;
            while ((nm = NARRATIVE_CITE_RE.exec(text)) !== null) {
              const auth = nm[1];
              if (INVALID_AUTHOR_WORDS.has(auth.toLowerCase())) continue;
              const years = nm[2].split(/\s*[,;]\s*/);
              const matched = [];
              const seenIds = new Set();
              for (const ytok of years) {
                const hits = findAuthorYearMatches(auth, ytok.trim(), parsed.byAuthorYear);
                for (const h of hits) {
                  if (!seenIds.has(h.id)) {
                    seenIds.add(h.id);
                    matched.push(h);
                  }
                }
              }
              if (matched.length === 0) continue;
              const rects = computeSubRects(ln, nm.index, nm.index + nm[0].length);
              if (rects.length === 0) continue;
              if (pageSpots.some(sp => sp.rects.some(r1 => rects.some(r2 => rectsOverlap(r1, r2))))) continue;
              pageSpots.push({
                id: `${pn}-${spotSeq++}`,
                pageNum: pn,
                rawText: nm[0],
                entries: matched,
                rects
              });
              totalHotspots++;
            }
          }
        }

        if (pageSpots.length > 0) hotspotsByPage.set(pn, pageSpots);
      }

      return {
        mode: parsed.mode,
        entries: parsed.entries,
        hotspotsByPage,
        totalHotspots,
        refStartPage: refHeading.pageNum
      };
    }

    return { parsePdf, expandNumberSpec, parseBibEntry };
  })();

  class InkDocumentEngine {
    constructor(containerEl, opts = {}) {
      this.container = containerEl;
      this.onDirtyChange = opts.onDirtyChange || (() => {});
      this.onPageChange = opts.onPageChange || (() => {});
      this.onHistoryChange = opts.onHistoryChange || (() => {});
      this.onGestureFeedback = opts.onGestureFeedback || (() => {});
      this.onRestoreWarning = opts.onRestoreWarning || (() => {});
      this.onLassoChange = opts.onLassoChange || (() => {});
      this.onTextCommentClick = opts.onTextCommentClick || null;
      this.onCitationClick = opts.onCitationClick || null;
      this.onCitationsParsed = opts.onCitationsParsed || null;
      this.readOnly = Boolean(opts.readOnly);
      this.enableUndoGesture = opts.enableUndoGesture !== undefined ? Boolean(opts.enableUndoGesture) : !this.readOnly;
      this.jpFontFallbackMode = Boolean(opts.jpFontFallbackMode);
      this.citationOverlayEnabled = opts.citationOverlayEnabled !== undefined ? Boolean(opts.citationOverlayEnabled) : true;
      this._resolvedCdnBase = '';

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

      this.strokesByPage = new Map();
      this.textHighlightsByPage = new Map();
      this.undoStack = [];
      this.redoStack = [];
      this.dirty = false;
      this.stage = null;
      this.pageViews = new Map();
      this.activeDraw = null;
      this.lassoState = null;
      this.nextStrokeId = 1;
      this.nextHighlightId = 1;
      this._rafId = 0;
      this._renderToken = 0;
      this._hdTimer = null;
      this._scrollTimer = null;
      this.citationData = null;
      this._citationToken = 0;
      this._activeHotspotKey = '';
      this._jumpHighlightTimer = null;
      this._lastPenTime = 0;

      this._bindViewportGestures();
    }

    setTool(t) {
      if (this.readOnly) { this.tool = 'pan'; return; }
      if (t !== 'lasso' && this.lassoState) this.clearLasso();
      this.tool = t;
      this.hideAllEraserRings();
      this.updateCursors();
      if (t === 'text') this._ensureVisibleTextLayers();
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

    _pushUndo(act) {
      this.undoStack.push(act);
      if (this.undoStack.length > MAX_UNDO) {
        this.undoStack.splice(0, this.undoStack.length - MAX_UNDO);
      }
      this.redoStack = [];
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
        if (pv.lassoSvg) {
          pv.lassoSvg.setAttribute('width', w.toFixed(2));
          pv.lassoSvg.setAttribute('height', h.toFixed(2));
        }
        if (pv.hotspotSvg) {
          pv.hotspotSvg.setAttribute('width', w.toFixed(2));
          pv.hotspotSvg.setAttribute('height', h.toFixed(2));
        }
        if (pv.textLayer) {
          pv.textLayer.style.transform = `scale(${this.scale})`;
        }
        if (pv.commentLayer) {
          this._renderCommentPins(pv.pageNum);
        }
      }
      if (this.lassoState) {
        this._renderLassoOverlay();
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
          this._lastPenTime = performance.now();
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
          if (g.maxFingers === 1 &&
              this.citationOverlayEnabled &&
              g.active &&
              !g.hadStylus &&
              !g.isPinching &&
              !g.pinchCoolingDown &&
              elapsed <= 300 &&
              g.maxMove < 12 &&
              (performance.now() - this._lastPenTime) > 350 &&
              e.type === 'touchend' &&
              e.changedTouches && e.changedTouches.length === 1) {
            const tgt = e.target;
            const skipEl = tgt && tgt.closest && tgt.closest('button, input, select, textarea, a, .text-comment-pin');
            const sel = global.getSelection ? global.getSelection() : null;
            const hasActiveSel = (this.tool === 'text') && sel && !sel.isCollapsed && String(sel.toString() || '').trim().length > 0;
            if (!skipEl && !hasActiveSel) {
              const ct = e.changedTouches[0];
              this._tryOpenCitationAtClientPoint(ct.clientX, ct.clientY);
            }
          }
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
      el.addEventListener('click', (e) => {
        if (!this.citationOverlayEnabled || !this.citationData) return;
        if (!this.readOnly && this.tool !== 'pan' && this.tool !== 'text') return;
        if ((performance.now() - this._lastPenTime) <= 350) return;
        const tgt = e.target;
        if (tgt && tgt.closest && tgt.closest('button, input, select, textarea, a, .text-comment-pin')) return;
        const sel = global.getSelection ? global.getSelection() : null;
        if (this.tool === 'text' && sel && !sel.isCollapsed && String(sel.toString() || '').trim().length > 0) return;
        this._tryOpenCitationAtClientPoint(e.clientX, e.clientY);
      });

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
      if (this.tool === 'text') await this._ensureVisibleTextLayers();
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

    // ===== PDF.js CMap・標準フォント設定（jsDelivr → unpkg → 基本設定フォールバック） =====
    _getPdfjsCdnBases() {
      const primary = global.PDFJS_CDN_BASE || 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174';
      const fallback = global.PDFJS_CDN_FALLBACK_BASE || 'https://unpkg.com/pdfjs-dist@3.11.174';
      const list = [];
      for (const raw of [primary, fallback]) {
        const clean = String(raw || '').trim().replace(/\/+$/, '');
        if (clean && !list.includes(clean)) list.push(clean);
      }
      return list;
    }

    _destroyPdfDoc(doc) {
      if (!doc) return;
      try {
        if (typeof doc.destroy === 'function') {
          Promise.resolve(doc.destroy()).catch(() => {});
        }
      } catch (_) {}
    }

    async _resolvePdfjsCdnBase() {
      const bases = this._getPdfjsCdnBases();
      const cacheKey = bases.join('|');
      if (this._resolvedCdnBase && bases.includes(this._resolvedCdnBase)) {
        return this._resolvedCdnBase;
      }
      const shared = global.__rsPdfjsCdnCache;
      if (shared && shared.key === cacheKey && shared.base && bases.includes(shared.base)) {
        this._resolvedCdnBase = shared.base;
        return shared.base;
      }
      if (typeof global.fetch !== 'function') return '';

      for (const base of bases) {
        const ctrl = (typeof global.AbortController === 'function') ? new global.AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 1800) : null;
        try {
          const res = await global.fetch(`${base}/package.json`, {
            method: 'HEAD',
            mode: 'cors',
            cache: 'force-cache',
            signal: ctrl ? ctrl.signal : undefined
          });
          if (res && (res.ok || res.status === 405)) {
            this._resolvedCdnBase = base;
            global.__rsPdfjsCdnCache = { key: cacheKey, base };
            return base;
          }
        } catch (_) {
          // 次の CDN 候補を試す
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      return '';
    }

    async _openPdfDocument(bytes) {
      const bases = this._getPdfjsCdnBases();
      const resolved = await this._resolvePdfjsCdnBase();
      const orderedBases = resolved
        ? [resolved, ...bases.filter(b => b !== resolved)]
        : bases;
      const disableFontFace = Boolean(this.jpFontFallbackMode);
      let lastErr = null;

      for (const base of orderedBases) {
        let loadingTask = null;
        try {
          loadingTask = global.pdfjsLib.getDocument({
            data: new Uint8Array(bytes),
            cMapUrl: `${base}/cmaps/`,
            cMapPacked: true,
            standardFontDataUrl: `${base}/standard_fonts/`,
            useSystemFonts: true,
            disableFontFace
          });
          const doc = await loadingTask.promise;
          this._resolvedCdnBase = base;
          global.__rsPdfjsCdnCache = { key: bases.join('|'), base };
          return doc;
        } catch (err) {
          lastErr = err;
          try { if (loadingTask && typeof loadingTask.destroy === 'function') loadingTask.destroy(); } catch (_) {}
          console.warn(`[InkEngine] CMap/標準フォント付き読み込み失敗 (${base})。次の候補で再試行:`, err);
        }
      }

      console.warn('[InkEngine] 全CDN候補で失敗したため基本設定で再試行:', lastErr);
      const basicTask = global.pdfjsLib.getDocument({
        data: new Uint8Array(bytes),
        useSystemFonts: true,
        disableFontFace
      });
      return await basicTask.promise;
    }

    async setJpFontFallbackMode(enabled) {
      const next = Boolean(enabled);
      if (this.jpFontFallbackMode === next) return;
      this.jpFontFallbackMode = next;
      if (!this.basePdfBytes) return;

      const bytesSnap = this.basePdfBytes;
      const prevTop = this.container.scrollTop;
      const prevLeft = this.container.scrollLeft;
      const prevDoc = this.pdfDoc;
      const nextDoc = await this._openPdfDocument(bytesSnap);

      // 切替連打や別ドキュメント読込との競合を防止
      if (this.jpFontFallbackMode !== next || this.basePdfBytes !== bytesSnap) {
        this._destroyPdfDoc(nextDoc);
        return;
      }

      const sizes = [];
      for (let i = 1; i <= nextDoc.numPages; i++) {
        const page = await nextDoc.getPage(i);
        const vp = page.getViewport({ scale: 1.0 });
        sizes.push({ width: vp.width, height: vp.height });
        if (this.jpFontFallbackMode !== next || this.basePdfBytes !== bytesSnap) {
          this._destroyPdfDoc(nextDoc);
          return;
        }
      }

      this.clearLasso();
      this._renderToken++;
      this.pdfDoc = nextDoc;
      this.pageCount = nextDoc.numPages;
      this.pageSizes = sizes;
      if (prevDoc && prevDoc !== nextDoc) this._destroyPdfDoc(prevDoc);

      await this.renderAllPages();
      this.container.scrollTop = prevTop;
      this.container.scrollLeft = prevLeft;
    }

    // ===== 再編集可能PDFの読み込み＆ストローク復元 =====
    async loadPdfBytes(arrayBufferOrUint8, preserveScroll = false, opts = {}) {
      if (!global.pdfjsLib) throw new Error('PDF.js が読み込まれていません。');
      const prevTop = preserveScroll ? this.container.scrollTop : 0;
      const prevLeft = preserveScroll ? this.container.scrollLeft : 0;
      const inputBytes = arrayBufferOrUint8 instanceof Uint8Array
        ? arrayBufferOrUint8
        : new Uint8Array(arrayBufferOrUint8);

      this.hasExternalCleanBase = Boolean(opts.hasExternalCleanBase);
      this.clearLasso();
      this.strokesByPage.clear();
      this.textHighlightsByPage.clear();
      this.undoStack = [];
      this.redoStack = [];
      this.nextStrokeId = 1;
      this.nextHighlightId = 1;
      this.citationData = null;
      this._citationToken++;
      this._activeHotspotKey = '';
      if (this._jumpHighlightTimer) { clearTimeout(this._jumpHighlightTimer); this._jumpHighlightTimer = null; }

      let cleanBaseBytes = inputBytes;
      let restoredCount = 0;

      // 埋め込み編集データの抽出を試みる（参照専用ペインではスキップ可）
      if (!this.readOnly && global.PDFLib) {
        try {
          const pdfLibDoc = await global.PDFLib.PDFDocument.load(inputBytes, { ignoreEncryption: true });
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
                if (fb) baseFound = fb instanceof Uint8Array ? fb : new Uint8Array(fb);
              } catch (fbErr) {
                console.warn('[InkEngine] 原本PDFフォールバック取得失敗:', fbErr);
              }
            }

            if (baseFound && baseFound.length > 0) {
              cleanBaseBytes = baseFound;
              const pagesObj = (stateJson && stateJson.pages && typeof stateJson.pages === 'object') ? stateJson.pages : {};
              let maxId = 0;
              const usedIds = new Set();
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
                  let sid = (Number.isInteger(raw.id) && raw.id > 0 && !usedIds.has(raw.id)) ? raw.id : (++maxId);
                  while (usedIds.has(sid)) sid = ++maxId;
                  usedIds.add(sid);
                  if (sid > maxId) maxId = sid;
                  const tool = raw.tool === 'highlighter' ? 'highlighter' : 'pen';
                  const stype = raw.shapeType || 'free';
                  list.push({
                    id: sid,
                    tool,
                    color: typeof raw.color === 'string' ? raw.color : (tool === 'highlighter' ? '#fde047' : '#111827'),
                    width: Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Number(raw.width) : (tool === 'highlighter' ? 10 : 2),
                    opacity: Number.isFinite(Number(raw.opacity)) ? Number(raw.opacity) : (tool === 'highlighter' ? 0.34 : 1.0),
                    shapeType: stype,
                    lineJoin: raw.lineJoin || ((stype === 'rect' || stype === 'triangle') ? 'miter' : 'round'),
                    closed: Boolean(raw.closed || stype === 'rect' || stype === 'ellipse' || stype === 'triangle'),
                    points: pts
                  });
                  restoredCount++;
                }
                if (list.length > 0) this.strokesByPage.set(pgNum, list);
              }
              this.nextStrokeId = maxId + 1;

              // textHighlights の互換復元（オブジェクト形式 / 配列形式の両対応）
              const rawTh = stateJson && stateJson.textHighlights;
              let maxHlId = 0;
              const usedHlIds = new Set();
              const addRestoredHl = (pgNum, item) => {
                if (!Number.isInteger(pgNum) || pgNum < 1 || !item || !Array.isArray(item.rects)) return;
                const rects = [];
                for (const r of item.rects) {
                  if (!r) continue;
                  const rx = Number(r.x), ry = Number(r.y);
                  const rw = Number(r.w !== undefined ? r.w : r.width);
                  const rh = Number(r.h !== undefined ? r.h : r.height);
                  if (Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rw) && Number.isFinite(rh) && rw > 0.5 && rh > 0.5) {
                    rects.push({ x: rx, y: ry, w: rw, h: rh });
                  }
                }
                if (rects.length === 0) return;
                let hid = (Number.isInteger(item.id) && item.id > 0 && !usedHlIds.has(item.id)) ? item.id : (++maxHlId);
                while (usedHlIds.has(hid)) hid = ++maxHlId;
                usedHlIds.add(hid);
                if (hid > maxHlId) maxHlId = hid;
                const list = this.textHighlightsByPage.get(pgNum) || [];
                list.push({
                  id: hid,
                  color: typeof item.color === 'string' ? item.color : '#fde047',
                  opacity: Number.isFinite(Number(item.opacity)) ? Number(item.opacity) : 0.34,
                  text: typeof item.text === 'string' ? item.text : '',
                  comment: typeof item.comment === 'string' ? item.comment : '',
                  rects
                });
                this.textHighlightsByPage.set(pgNum, list);
              };
              if (Array.isArray(rawTh)) {
                for (const item of rawTh) {
                  const pgNum = parseInt(item && (item.pageNum !== undefined ? item.pageNum : item.page), 10);
                  addRestoredHl(pgNum, item);
                }
              } else if (rawTh && typeof rawTh === 'object') {
                for (const [pgKey, arr] of Object.entries(rawTh)) {
                  const pgNum = parseInt(pgKey, 10);
                  if (!Array.isArray(arr)) continue;
                  for (const item of arr) addRestoredHl(pgNum, item);
                }
              }
              this.nextHighlightId = maxHlId + 1;
            } else {
              console.warn('[InkEngine] 編集用状態JSONは検出されましたが、下地原本PDFが復元できませんでした。');
              this.onRestoreWarning('過去の書き込みを編集可能状態で復元できませんでした（原本PDFが見つかりません）。');
            }
          }
        } catch (err) {
          console.warn('[InkEngine] 埋め込みデータの解析をスキップしました:', err);
        }
      }

      this.basePdfBytes = (cleanBaseBytes === inputBytes) ? new Uint8Array(inputBytes) : cleanBaseBytes;
      this.markDirty(false);
      this._notifyHistory();

      const prevDoc = this.pdfDoc;
      const nextDoc = await this._openPdfDocument(this.basePdfBytes);
      this._renderToken++;
      this.pdfDoc = nextDoc;
      if (prevDoc && prevDoc !== nextDoc) this._destroyPdfDoc(prevDoc);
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
      this._scheduleCitationParse(this._renderToken);
      return { pageCount: this.pageCount, restoredCount };
    }

    // 既存ストロークを焼き込まずにクリーン原本へ白紙ページを追加
    async addBlankPage(templateKey = 'grid') {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      const { PDFDocument, rgb } = global.PDFLib;
      const doc = await PDFDocument.load(this.basePdfBytes, { ignoreEncryption: true });
      this._appendTemplatePageToPdfLib(doc, rgb, templateKey);
      this.basePdfBytes = await doc.save();
      this.hasExternalCleanBase = false;

      const prevDoc = this.pdfDoc;
      const nextDoc = await this._openPdfDocument(this.basePdfBytes);
      this._renderToken++;
      this.pdfDoc = nextDoc;
      if (prevDoc && prevDoc !== nextDoc) this._destroyPdfDoc(prevDoc);
      this.pageCount = this.pdfDoc.numPages;
      const newPage = await this.pdfDoc.getPage(this.pageCount);
      const baseVp = newPage.getViewport({ scale: 1.0 });
      this.pageSizes.push({ width: baseVp.width, height: baseVp.height });

      if (!this.stage) {
        await this.renderAllPages();
      } else {
        const pv = await this._createAndRenderPageView(this.pageCount, this._renderToken);
        if (pv) this.pageViews.set(this.pageCount, pv);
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
      const isText = !this.readOnly && this.tool === 'text';
      const isInteractiveInk = !this.readOnly && this.tool !== 'pan' && this.tool !== 'text';
      const cursor = isText ? 'text' : (this.readOnly || this.tool === 'pan' ? 'grab' : (this.tool === 'eraser' ? 'none' : 'crosshair'));
      for (const pv of this.pageViews.values()) {
        if (pv.liveSvg) {
          pv.liveSvg.style.cursor = cursor;
          pv.liveSvg.style.touchAction = 'pan-x pan-y';
          pv.liveSvg.style.pointerEvents = isInteractiveInk ? 'auto' : 'none';
        }
        if (pv.textLayer) {
          pv.textLayer.style.pointerEvents = isText ? 'auto' : 'none';
        }
      }
    }

    async _createAndRenderPageView(pageNum, token) {
      const page = await this.pdfDoc.getPage(pageNum);
      if (token !== this._renderToken) return null;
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
        height: vp.height.toFixed(2)
      });
      const textHlLayer = createSvgEl('g', { class: 'svg-text-hl-layer' });
      const hlLayer = createSvgEl('g', { class: 'svg-hl-layer' });
      const penLayer = createSvgEl('g', { class: 'svg-pen-layer' });
      inkSvg.appendChild(textHlLayer);
      inkSvg.appendChild(hlLayer);
      inkSvg.appendChild(penLayer);

      const liveSvg = createSvgEl('svg', {
        class: 'live-svg',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2)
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

      // SVG 投げ縄レイヤー（マーチングアンツ・4隅ハンドル）
      const lassoSvg = createSvgEl('svg', {
        class: 'lasso-svg',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2)
      });

      // インライン引用ホットスポット層（pointer-events: none で Apple Pencil 完全透過）
      const hotspotSvg = createSvgEl('svg', {
        class: 'ref-hotspot-layer',
        viewBox: `0 0 ${baseVp.width} ${baseVp.height}`,
        width: vp.width.toFixed(2),
        height: vp.height.toFixed(2)
      });
      if (!this.citationOverlayEnabled) hotspotSvg.style.display = 'none';

      // PDF テキスト選択レイヤー（baseスケールで構築し CSS scale で追従）
      const textLayer = document.createElement('div');
      textLayer.className = 'text-layer';
      textLayer.style.width = baseVp.width.toFixed(2) + 'px';
      textLayer.style.height = baseVp.height.toFixed(2) + 'px';
      textLayer.style.setProperty('--scale-factor', '1');
      textLayer.style.transform = `scale(${this.scale})`;

      const commentLayer = document.createElement('div');
      commentLayer.className = 'text-comment-layer';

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
      wrapper.appendChild(lassoSvg);
      wrapper.appendChild(hotspotSvg);
      wrapper.appendChild(textLayer);
      wrapper.appendChild(commentLayer);
      wrapper.appendChild(snapBadge);
      wrapper.appendChild(eraserRing);
      wrapper.appendChild(badge);
      this.stage.appendChild(wrapper);

      const pv = {
        wrapper, pdfCanvas, inkSvg, textHlLayer, hlLayer, penLayer,
        liveSvg, liveHlLayer, livePenLayer, guideSvg, lassoSvg, hotspotSvg,
        textLayer, commentLayer, snapBadge,
        eraserRing, badge,
        baseW: baseVp.width, baseH: baseVp.height,
        width: vp.width, height: vp.height, pageNum,
        renderedScale: 0,
        textLayerRendered: false,
        textLayerLoading: false
      };

      await this._renderSinglePdfCanvas(pv, this.scale, token);
      if (token !== this._renderToken) return null;

      // PDF テキストレイヤーはテキスト選択ツール選択時かつ可視ページのみ遅延生成

      if (!this.readOnly) this._bindPointerEvents(pv);
      this.pageViews.set(pageNum, pv);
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
        if (!pv || token !== this._renderToken) return;
        this.pageViews.set(pageNum, pv);
      }
      this.updateCursors();
      if (this.tool === 'text') this._ensureVisibleTextLayers();
      this._renderAllCitationHotspots();
    }

    async _ensureTextLayerForPage(pv, token = this._renderToken) {
      if (this.readOnly || this.tool !== 'text') return;
      if (!this.pdfDoc || !pv || !pv.textLayer || pv.textLayerRendered || pv.textLayerLoading) return;
      if (!global.pdfjsLib || typeof global.pdfjsLib.renderTextLayer !== 'function') return;
      pv.textLayerLoading = true;
      try {
        const page = await this.pdfDoc.getPage(pv.pageNum);
        if (token !== this._renderToken || this.tool !== 'text' || !this.pageViews.has(pv.pageNum)) return;
        const baseVp = page.getViewport({ scale: 1.0 });
        const textContent = await page.getTextContent();
        if (token !== this._renderToken || this.tool !== 'text' || !this.pageViews.has(pv.pageNum)) return;
        pv.textLayer.innerHTML = '';
        const task = global.pdfjsLib.renderTextLayer({
          textContentSource: textContent,
          container: pv.textLayer,
          viewport: baseVp,
          textDivs: []
        });
        if (task && task.promise) await task.promise;
        if (token !== this._renderToken) return;
        pv.textLayerRendered = true;
      } catch (tlErr) {
        console.warn('[InkEngine] textLayer 描画スキップ:', tlErr);
      } finally {
        pv.textLayerLoading = false;
      }
    }

    async _ensureVisibleTextLayers() {
      if (this.readOnly || this.tool !== 'text' || !this.pdfDoc || this.pageViews.size === 0) return;
      const token = this._renderToken;
      const visible = this._getVisiblePageSet(500);
      for (const pageNum of visible) {
        if (token !== this._renderToken || this.tool !== 'text') return;
        const pv = this.pageViews.get(pageNum);
        if (!pv || pv.textLayerRendered || pv.textLayerLoading) continue;
        await this._ensureTextLayerForPage(pv, token);
      }
    }

    _makeStrokePathEl(s) {
      const d = buildStrokeSvgPathD(s);
      const join = s.lineJoin || ((s.shapeType === 'rect' || s.shapeType === 'triangle') ? 'miter' : 'round');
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
        } else if (s.shapeType === 'rect' || s.shapeType === 'triangle') {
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
        const st = ad.stroke;
        const isShape = st.shapeType === 'line' || st.shapeType === 'rect' || st.shapeType === 'ellipse' || st.shapeType === 'triangle';
        const d = isShape ? buildStrokeSvgPathD(st) : buildCapsuleSvgPathD(st.points, st.tool === 'highlighter');
        ad.livePath.setAttribute('d', d);
        ad.livePath.setAttribute('stroke-linejoin', st.lineJoin || 'round');
      });
    }

    _bindPointerEvents(pv) {
      const target = pv.liveSvg;

      // Apple Pencil接触時のみスクロール抑止、指1本は常にネイティブスクロールへ透過
      const handleStylusTouch = (e) => {
        if (this.readOnly || this.tool === 'pan' || this.tool === 'text') return;
        if (hasStylusTouch(e.touches) || hasStylusTouch(e.changedTouches) || this.activeDraw) {
          e.preventDefault();
        }
      };
      target.addEventListener('touchstart', handleStylusTouch, { passive: false });
      target.addEventListener('touchmove', handleStylusTouch, { passive: false });

      const getCoords = (e, rectOverride = null) => {
        const rect = rectOverride || target.getBoundingClientRect();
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
          const badgeX = Number.isFinite(cur.lx) ? cur.lx : (cur.x * this.scale);
          const badgeY = Number.isFinite(cur.ly) ? cur.ly : (cur.y * this.scale);
          this._showSnapVisual(pv, recognized.label, badgeX, badgeY, recognized.parallelRef || null);
        }, 330);
      };

      target.addEventListener('pointerdown', (e) => {
        // 指（touch）での描画を完全ブロック：Apple Pencil（pen）およびデスクトップ確認用マウスのみ許可
        if (this.readOnly || this.tool === 'pan' || this.tool === 'text') return;
        if (e.pointerType === 'pen') this._lastPenTime = performance.now();
        if (e.pointerType === 'touch') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        target.style.touchAction = 'none';
        try { target.setPointerCapture(e.pointerId); } catch (_) {}

        const c = getCoords(e);
        this.onPageChange(pv.pageNum, this.pageCount);

        // 投げ縄ツール処理（4隅リサイズ / 選択内移動 / 新規ループ描画）
        if (this.tool === 'lasso') {
          const hit = this._hitTestLasso(pv.pageNum, c.x, c.y);
          if (hit && hit.kind === 'handle') {
            const before = cloneStrokeList(this.strokesByPage.get(pv.pageNum) || []);
            const transformGroup = this._beginLassoTransformGroup(pv);
            this.activeDraw = {
              mode: 'lasso-resize',
              pointerId: e.pointerId,
              pointerType: e.pointerType || '',
              pageNum: pv.pageNum,
              handle: hit.handle,
              anchor: hit.anchor,
              initBBox: { ...this.lassoState.bbox },
              startX: c.x,
              startY: c.y,
              sx: 1,
              sy: 1,
              before,
              transformGroup
            };
            return;
          }
          if (hit && hit.kind === 'inside') {
            const before = cloneStrokeList(this.strokesByPage.get(pv.pageNum) || []);
            const transformGroup = this._beginLassoTransformGroup(pv);
            this.activeDraw = {
              mode: 'lasso-move',
              pointerId: e.pointerId,
              pointerType: e.pointerType || '',
              pageNum: pv.pageNum,
              initBBox: { ...this.lassoState.bbox },
              startX: c.x,
              startY: c.y,
              dx: 0,
              dy: 0,
              before,
              transformGroup
            };
            return;
          }
          this.clearLasso();
          const loopPts = [{ x: c.x, y: c.y }];
          const loopEl = createSvgEl('path', {
            class: 'lasso-marching-path',
            d: buildPolylineSvgPathD(loopPts, false),
            fill: 'rgba(37, 99, 235, 0.08)',
            stroke: '#2563eb',
            'stroke-width': (1.6 / Math.max(0.5, this.scale)).toFixed(2),
            'stroke-dasharray': `${(6 / Math.max(0.5, this.scale)).toFixed(2)} ${(4 / Math.max(0.5, this.scale)).toFixed(2)}`
          });
          pv.lassoSvg.innerHTML = '';
          pv.lassoSvg.appendChild(loopEl);
          this.activeDraw = {
            mode: 'lasso-draw',
            pointerId: e.pointerId,
            pointerType: e.pointerType || '',
            pageNum: pv.pageNum,
            points: loopPts,
            loopEl
          };
          return;
        }

        if (this.tool === 'eraser') {
          this._showEraserRing(pv, c.lx, c.ly);
          const curList = this.strokesByPage.get(pv.pageNum) || [];
          this.activeDraw = {
            mode: 'eraser',
            pointerId: e.pointerId,
            pointerType: e.pointerType || '',
            pageNum: pv.pageNum,
            prevX: c.x,
            prevY: c.y,
            before: cloneStrokeList(curList),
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
          pointerType: e.pointerType || '',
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
        armHoldTimer(this.activeDraw, fp);
      });

      target.addEventListener('pointermove', (e) => {
        if (this.readOnly || e.pointerType === 'touch') return;
        const cachedRect = target.getBoundingClientRect();
        const c = getCoords(e, cachedRect);

        if (this.tool === 'eraser') {
          this._showEraserRing(pv, c.lx, c.ly);
        }

        const ad = this.activeDraw;
        if (!ad || ad.pointerId !== e.pointerId || ad.pageNum !== pv.pageNum) return;
        e.preventDefault();

        const rawEvents = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : [];
        const events = rawEvents && rawEvents.length ? rawEvents : [e];

        if (ad.mode === 'lasso-draw') {
          for (const ev of events) {
            const p = getCoords(ev, cachedRect);
            const prev = ad.points[ad.points.length - 1];
            if (!prev || distSq(prev.x, prev.y, p.x, p.y) >= 2.25) {
              ad.points.push({ x: p.x, y: p.y });
            }
          }
          if (ad.loopEl) ad.loopEl.setAttribute('d', buildPolylineSvgPathD(ad.points, false));
          return;
        }

        if (ad.mode === 'lasso-move') {
          const dx = c.x - ad.startX;
          const dy = c.y - ad.startY;
          ad.dx = dx;
          ad.dy = dy;
          if (ad.transformGroup) {
            ad.transformGroup.setAttribute('transform', `translate(${dx.toFixed(2)} ${dy.toFixed(2)})`);
          }
          if (this.lassoState) {
            const ib = ad.initBBox;
            this.lassoState.bbox = {
              minX: ib.minX + dx, minY: ib.minY + dy,
              maxX: ib.maxX + dx, maxY: ib.maxY + dy
            };
            this._renderLassoOverlay();
          }
          return;
        }

        if (ad.mode === 'lasso-resize') {
          const ib = ad.initBBox;
          const ax = ad.anchor.x, ay = ad.anchor.y;
          const origW = Math.max(8, ib.maxX - ib.minX);
          const origH = Math.max(8, ib.maxY - ib.minY);
          const curW = (ad.handle === 'nw' || ad.handle === 'sw') ? (ax - c.x) : (c.x - ax);
          const curH = (ad.handle === 'nw' || ad.handle === 'ne') ? (ay - c.y) : (c.y - ay);
          const sx = clamp(curW / origW, 0.15, 6.0);
          const sy = clamp(curH / origH, 0.15, 6.0);
          ad.sx = sx;
          ad.sy = sy;
          if (ad.transformGroup) {
            ad.transformGroup.setAttribute(
              'transform',
              `translate(${ax.toFixed(2)} ${ay.toFixed(2)}) scale(${sx.toFixed(4)} ${sy.toFixed(4)}) translate(${(-ax).toFixed(2)} ${(-ay).toFixed(2)})`
            );
          }
          if (this.lassoState) {
            const x1 = ax + (ib.minX - ax) * sx;
            const x2 = ax + (ib.maxX - ax) * sx;
            const y1 = ay + (ib.minY - ay) * sy;
            const y2 = ay + (ib.maxY - ay) * sy;
            this.lassoState.bbox = {
              minX: Math.min(x1, x2), maxX: Math.max(x1, x2),
              minY: Math.min(y1, y2), maxY: Math.max(y1, y2)
            };
            this._renderLassoOverlay();
          }
          return;
        }

        if (ad.mode === 'eraser') {
          for (const ev of events) {
            const p = getCoords(ev, cachedRect);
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
          } else if (st.shapeType === 'triangle') {
            const ctr = ad.snapMeta.center;
            const curD = Math.max(6, Math.hypot(c.x - ctr.x, c.y - ctr.y));
            const curAng = Math.atan2(c.y - ctr.y, c.x - ctr.x);
            const ratio = clamp(curD / Math.max(8, ad.snapMeta.initDist), 0.2, 6.0);
            const dAng = curAng - ad.snapMeta.initAngle;
            const cosA = Math.cos(dAng);
            const sinA = Math.sin(dAng);
            const verts = ad.snapMeta.relVerts.map(rv => ({
              x: ctr.x + (rv.x * cosA - rv.y * sinA) * ratio,
              y: ctr.y + (rv.x * sinA + rv.y * cosA) * ratio
            }));
            st.points = buildTrianglePoints(verts[0], verts[1], verts[2]);
            this._showSnapVisual(pv, '△ 三角形', c.lx, c.ly, null);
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
        const holdTol = Math.max(4, 9 / Math.max(0.25, this.scale));
        const holdTolSq = holdTol * holdTol;
        for (const ev of events) {
          const p = getCoords(ev, cachedRect);
          const fp = ad.filter.filter(p.x, p.y, p.tMs);
          const prev = arr[arr.length - 1];
          const minMoveSq = ad.stroke.tool === 'highlighter' ? 1.0 : 0.36;
          if (!prev || distSq(prev.x, prev.y, fp.x, fp.y) >= minMoveSq) {
            arr.push({ x: fp.x, y: fp.y });
          }
          ad.lastRaw = p;
          if (ad.holdAnchor && distSq(ad.holdAnchor.x, ad.holdAnchor.y, fp.x, fp.y) > holdTolSq) {
            armHoldTimer(ad, fp);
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
        if (e && e.pointerType === 'touch') return;
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
        target.style.touchAction = 'pan-x pan-y';
        this._clearSnapVisual(pv);

        const ad = this.activeDraw;
        if (!ad) return;
        if (e && typeof e.pointerId === 'number' && ad.pointerId !== e.pointerId) return;
        clearHoldTimer(ad);

        if (this._rafId) {
          global.cancelAnimationFrame(this._rafId);
          this._rafId = 0;
        }
        if (e && typeof e.pointerId === 'number') {
          try {
            if (target.hasPointerCapture && target.hasPointerCapture(e.pointerId)) {
              target.releasePointerCapture(e.pointerId);
            }
          } catch (_) {}
        }

        if (ad.mode === 'lasso-draw') {
          this._finishLassoLoop(pv, ad.points);
        } else if (ad.mode === 'lasso-move') {
          if (ad.transformGroup && ad.transformGroup.parentNode) ad.transformGroup.parentNode.removeChild(ad.transformGroup);
          const moved = Math.hypot(ad.dx || 0, ad.dy || 0) >= 0.5;
          if (moved && this.lassoState) {
            const list = this.strokesByPage.get(pv.pageNum) || [];
            for (const s of list) {
              if (!this.lassoState.selectedIds.has(s.id)) continue;
              for (const p of s.points) { p.x += ad.dx; p.y += ad.dy; }
              s._dense = null; s._bbox = null;
            }
            this.lassoState.bbox = this._computeSelectedBBox(pv.pageNum, this.lassoState.selectedIds);
            const after = cloneStrokeList(list);
            this._pushUndo({ type: 'replacePage', pageNum: pv.pageNum, before: ad.before, after });
            this.markDirty(true);
            this._notifyHistory();
          }
          this.redrawInkPage(pv.pageNum);
          this._renderLassoOverlay();
        } else if (ad.mode === 'lasso-resize') {
          if (ad.transformGroup && ad.transformGroup.parentNode) ad.transformGroup.parentNode.removeChild(ad.transformGroup);
          const resized = Math.abs((ad.sx || 1) - 1) >= 0.005 || Math.abs((ad.sy || 1) - 1) >= 0.005;
          if (resized && this.lassoState) {
            const ax = ad.anchor.x, ay = ad.anchor.y;
            const avgScale = (Math.abs(ad.sx) + Math.abs(ad.sy)) * 0.5;
            const list = this.strokesByPage.get(pv.pageNum) || [];
            for (const s of list) {
              if (!this.lassoState.selectedIds.has(s.id)) continue;
              for (const p of s.points) {
                p.x = ax + (p.x - ax) * ad.sx;
                p.y = ay + (p.y - ay) * ad.sy;
              }
              s.width = clamp(s.width * avgScale, 0.4, 60);
              s._dense = null; s._bbox = null;
            }
            this.lassoState.bbox = this._computeSelectedBBox(pv.pageNum, this.lassoState.selectedIds);
            const after = cloneStrokeList(list);
            this._pushUndo({ type: 'replacePage', pageNum: pv.pageNum, before: ad.before, after });
            this.markDirty(true);
            this._notifyHistory();
          }
          this.redrawInkPage(pv.pageNum);
          this._renderLassoOverlay();
        } else if (ad.mode === 'draw') {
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

          // 確定した1本のみ該当レイヤーへ追加（O(1)）
          if (ad.stroke.points && ad.stroke.points.length > 0) {
            const finalPath = this._makeStrokePathEl(ad.stroke);
            (ad.stroke.tool === 'highlighter' ? pv.hlLayer : pv.penLayer).appendChild(finalPath);
          }

          this._pushUndo({ type: 'add', pageNum: pv.pageNum, stroke: cloneStroke(ad.stroke) });
          this.markDirty(true);
          this._notifyHistory();
        } else if (ad.mode === 'eraser' && ad.changed) {
          const after = cloneStrokeList(this.strokesByPage.get(pv.pageNum) || []);
          this._pushUndo({ type: 'replacePage', pageNum: pv.pageNum, before: ad.before, after });
          this.markDirty(true);
          this._notifyHistory();
        }
        if (ad.pointerType === 'pen') this._lastPenTime = performance.now();
        this.activeDraw = null;
      };

      const handleTouchRelease = (e) => {
        const ad = this.activeDraw;
        if (ad && ad.pageNum === pv.pageNum && ad.pointerType !== 'touch') return;
        if (pv.eraserRing) pv.eraserRing.style.display = 'none';
        target.style.touchAction = 'pan-x pan-y';
        if (ad && ad.pageNum === pv.pageNum && ad.pointerType === 'touch' && (!e.touches || e.touches.length === 0)) {
          finish(null);
        }
      };

      target.addEventListener('pointerup', finish);
      target.addEventListener('pointercancel', finish);
      target.addEventListener('lostpointercapture', finish);
      target.addEventListener('touchend', handleTouchRelease, { passive: true });
      target.addEventListener('touchcancel', handleTouchRelease, { passive: true });
    }

    _getDensePointsForEraser(s) {
      if (s._dense) return s._dense;
      if (s.shapeType === 'line' || s.shapeType === 'rect' || s.shapeType === 'triangle') {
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

      // ストローク消去専用（線分ベース判定：見た目半径 eraserWidth/2 + 線幅/2）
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

    // ===== SVG <g> transform 投げ縄 =====
    _computeSelectedBBox(pageNum, idSet) {
      const list = this.strokesByPage.get(pageNum) || [];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let found = false;
      for (const s of list) {
        if (!idSet.has(s.id) || !s.points || s.points.length === 0) continue;
        const pad = Math.max(2, s.width * 0.5);
        for (const p of s.points) {
          if (p.x - pad < minX) minX = p.x - pad;
          if (p.y - pad < minY) minY = p.y - pad;
          if (p.x + pad > maxX) maxX = p.x + pad;
          if (p.y + pad > maxY) maxY = p.y + pad;
          found = true;
        }
      }
      if (!found) return null;
      return { minX: minX - 4, minY: minY - 4, maxX: maxX + 4, maxY: maxY + 4 };
    }

    _finishLassoLoop(pv, loopPts) {
      pv.lassoSvg.innerHTML = '';
      if (!loopPts || loopPts.length < 3) {
        this.clearLasso();
        return;
      }
      const lbb = computeBBox(loopPts);
      if (Math.max(lbb.maxX - lbb.minX, lbb.maxY - lbb.minY) < 8) {
        this.clearLasso();
        return;
      }
      const list = this.strokesByPage.get(pv.pageNum) || [];
      const selectedIds = new Set();
      for (const s of list) {
        const pts = this._getDensePointsForEraser(s);
        if (pts.length === 0) continue;
        const sbb = s._bbox || computeBBox(pts);
        s._bbox = sbb;
        if (sbb.maxX < lbb.minX || sbb.minX > lbb.maxX || sbb.maxY < lbb.minY || sbb.minY > lbb.maxY) continue;
        const isClosed = Boolean(
          s.closed || s.shapeType === 'rect' || s.shapeType === 'ellipse' || s.shapeType === 'triangle'
        );
        if (strokeIntersectsLasso(pts, loopPts, lbb, isClosed)) {
          selectedIds.add(s.id);
        }
      }
      if (selectedIds.size === 0) {
        this.clearLasso();
        return;
      }
      const bbox = this._computeSelectedBBox(pv.pageNum, selectedIds);
      this.lassoState = { pageNum: pv.pageNum, selectedIds, bbox };
      this._renderLassoOverlay();
      this.onLassoChange({ pageNum: pv.pageNum, count: selectedIds.size });
    }

    _hitTestLasso(pageNum, x, y) {
      if (!this.lassoState || this.lassoState.pageNum !== pageNum || !this.lassoState.bbox) return null;
      const b = this.lassoState.bbox;
      const hitR = 16 / Math.max(0.5, this.scale);
      const hitRSq = hitR * hitR;
      const handles = [
        { handle: 'nw', x: b.minX, y: b.minY, anchor: { x: b.maxX, y: b.maxY } },
        { handle: 'ne', x: b.maxX, y: b.minY, anchor: { x: b.minX, y: b.maxY } },
        { handle: 'se', x: b.maxX, y: b.maxY, anchor: { x: b.minX, y: b.minY } },
        { handle: 'sw', x: b.minX, y: b.maxY, anchor: { x: b.maxX, y: b.minY } }
      ];
      for (const h of handles) {
        if (distSq(x, y, h.x, h.y) <= hitRSq) {
          return { kind: 'handle', handle: h.handle, anchor: h.anchor };
        }
      }
      const pad = 6 / Math.max(0.5, this.scale);
      if (x >= b.minX - pad && x <= b.maxX + pad && y >= b.minY - pad && y <= b.maxY + pad) {
        return { kind: 'inside' };
      }
      return null;
    }

    _beginLassoTransformGroup(pv) {
      if (!this.lassoState) return null;
      const ids = this.lassoState.selectedIds;
      const gWrap = createSvgEl('g', { class: 'lasso-transform-group' });
      const gHl = createSvgEl('g', { class: 'svg-hl-layer' });
      const gPen = createSvgEl('g', { class: 'svg-pen-layer' });
      gWrap.appendChild(gHl);
      gWrap.appendChild(gPen);

      // 選択中の既存 SVG 要素を <g> 内へ移動（一時 Canvas 不使用）
      for (const layerPair of [[pv.hlLayer, gHl], [pv.penLayer, gPen]]) {
        const src = layerPair[0], dst = layerPair[1];
        const children = Array.from(src.children);
        for (const el of children) {
          const sid = Number(el.getAttribute('data-sid'));
          if (ids.has(sid)) dst.appendChild(el);
        }
      }
      pv.inkSvg.appendChild(gWrap);
      return gWrap;
    }

    _renderLassoOverlay() {
      for (const pv of this.pageViews.values()) {
        if (pv.lassoSvg) pv.lassoSvg.innerHTML = '';
      }
      if (!this.lassoState || !this.lassoState.bbox) return;
      const pv = this.pageViews.get(this.lassoState.pageNum);
      if (!pv || !pv.lassoSvg) return;
      const b = this.lassoState.bbox;
      const invS = 1 / Math.max(0.5, this.scale);
      const sw = (1.6 * invS).toFixed(2);
      const dash = `${(6 * invS).toFixed(2)} ${(4 * invS).toFixed(2)}`;
      const hr = (6.5 * invS).toFixed(2);

      pv.lassoSvg.appendChild(createSvgEl('rect', {
        class: 'lasso-marching-path',
        x: b.minX.toFixed(2),
        y: b.minY.toFixed(2),
        width: Math.max(1, b.maxX - b.minX).toFixed(2),
        height: Math.max(1, b.maxY - b.minY).toFixed(2),
        rx: (3 * invS).toFixed(2),
        fill: 'rgba(37, 99, 235, 0.06)',
        stroke: '#2563eb',
        'stroke-width': sw,
        'stroke-dasharray': dash,
        'stroke-dashoffset': '0'
      }));

      const corners = [
        [b.minX, b.minY], [b.maxX, b.minY],
        [b.maxX, b.maxY], [b.minX, b.maxY]
      ];
      for (const [cx, cy] of corners) {
        pv.lassoSvg.appendChild(createSvgEl('circle', {
          cx: cx.toFixed(2),
          cy: cy.toFixed(2),
          r: hr,
          fill: '#ffffff',
          stroke: '#2563eb',
          'stroke-width': (2 * invS).toFixed(2)
        }));
      }
    }

    clearLasso() {
      const had = Boolean(this.lassoState);
      this.lassoState = null;
      for (const pv of this.pageViews.values()) {
        if (pv.lassoSvg) pv.lassoSvg.innerHTML = '';
      }
      if (had) this.onLassoChange(null);
    }

    duplicateLassoSelection() {
      if (!this.lassoState) return false;
      const pageNum = this.lassoState.pageNum;
      const list = this.strokesByPage.get(pageNum) || [];
      const before = cloneStrokeList(list);
      const pv = this.pageViews.get(pageNum);
      const maxW = pv ? pv.baseW : A4_W;
      const maxH = pv ? pv.baseH : A4_H;
      const offset = 16;
      const newIds = new Set();
      const added = [];
      for (const s of list) {
        if (!this.lassoState.selectedIds.has(s.id)) continue;
        const copy = cloneStroke(s);
        copy.id = this.nextStrokeId++;
        copy.points = copy.points.map(p => ({
          x: clamp(p.x + offset, 2, maxW - 2),
          y: clamp(p.y + offset, 2, maxH - 2)
        }));
        added.push(copy);
        newIds.add(copy.id);
      }
      if (added.length === 0) return false;
      for (const c of added) list.push(c);
      this.strokesByPage.set(pageNum, list);
      const after = cloneStrokeList(list);
      this._pushUndo({ type: 'replacePage', pageNum, before, after });
      this.lassoState = {
        pageNum,
        selectedIds: newIds,
        bbox: this._computeSelectedBBox(pageNum, newIds)
      };
      this.redrawInkPage(pageNum);
      this._renderLassoOverlay();
      this.markDirty(true);
      this._notifyHistory();
      this.onLassoChange({ pageNum, count: newIds.size });
      return true;
    }

    deleteLassoSelection() {
      if (!this.lassoState) return false;
      const pageNum = this.lassoState.pageNum;
      const list = this.strokesByPage.get(pageNum) || [];
      const before = cloneStrokeList(list);
      const ids = this.lassoState.selectedIds;
      const nextList = list.filter(s => !ids.has(s.id));
      if (nextList.length === list.length) {
        this.clearLasso();
        return false;
      }
      this.strokesByPage.set(pageNum, nextList);
      const after = cloneStrokeList(nextList);
      this._pushUndo({ type: 'replacePage', pageNum, before, after });
      this.clearLasso();
      this.redrawInkPage(pageNum);
      this.markDirty(true);
      this._notifyHistory();
      return true;
    }

    recolorLassoSelection(newColor) {
      if (this.readOnly || !this.lassoState || !newColor) return 0;
      const col = String(newColor).trim();
      if (!col) return 0;
      const { pageNum, selectedIds } = this.lassoState;
      const list = this.strokesByPage.get(pageNum) || [];
      const changes = [];
      for (const s of list) {
        if (!selectedIds.has(s.id)) continue;
        if (String(s.color || '').toLowerCase() === col.toLowerCase()) continue;
        changes.push({ id: s.id, from: s.color, to: col });
        s.color = col;
      }
      if (changes.length === 0) return 0;
      this._pushUndo({ type: 'recolor', pageNum, changes });
      this.redrawInkPage(pageNum);
      this._renderLassoOverlay();
      this.markDirty(true);
      this._notifyHistory();
      return changes.length;
    }

    // ===== PDF テキスト選択ハイライト & コメント =====
    addTextHighlightFromSelection(color = '#fde047', comment = '') {
      const sel = global.getSelection ? global.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const selectedText = sel.toString().trim();
      if (!selectedText) return null;

      const range = sel.getRangeAt(0);
      const clientRects = Array.from(range.getClientRects());
      if (clientRects.length === 0) return null;

      const byPage = new Map();
      for (const pv of this.pageViews.values()) {
        const wr = pv.wrapper.getBoundingClientRect();
        if (wr.width < 1 || wr.height < 1) continue;
        const sx = wr.width / pv.baseW;
        const sy = wr.height / pv.baseH;
        const pageRects = [];
        for (const cr of clientRects) {
          if (cr.width < 1 || cr.height < 1) continue;
          const ix1 = Math.max(wr.left, cr.left);
          const iy1 = Math.max(wr.top, cr.top);
          const ix2 = Math.min(wr.right, cr.right);
          const iy2 = Math.min(wr.bottom, cr.bottom);
          if (ix2 - ix1 < 1 || iy2 - iy1 < 1) continue;
          pageRects.push({
            x: round2((ix1 - wr.left) / sx),
            y: round2((iy1 - wr.top) / sy),
            w: round2((ix2 - ix1) / sx),
            h: round2((iy2 - iy1) / sy)
          });
        }
        if (pageRects.length > 0) byPage.set(pv.pageNum, pageRects);
      }

      if (byPage.size === 0) return null;

      let firstCreated = null;
      for (const [pageNum, rects] of byPage.entries()) {
        const hl = {
          id: this.nextHighlightId++,
          color: color || '#fde047',
          opacity: 0.34,
          text: selectedText.slice(0, 400),
          comment: String(comment || '').trim(),
          rects
        };
        const list = this.textHighlightsByPage.get(pageNum) || [];
        list.push(hl);
        this.textHighlightsByPage.set(pageNum, list);
        this._pushUndo({ type: 'addTextHighlight', pageNum, highlight: JSON.parse(JSON.stringify(hl)) });
        this.redrawInkPage(pageNum);
        if (!firstCreated) firstCreated = hl;
      }

      try { sel.removeAllRanges(); } catch (_) {}
      this.markDirty(true);
      this._notifyHistory();
      return firstCreated;
    }

    updateTextHighlightComment(pageNum, highlightId, newComment) {
      const list = this.textHighlightsByPage.get(pageNum);
      if (!list) return false;
      const item = list.find(h => h.id === highlightId);
      if (!item) return false;
      item.comment = String(newComment || '').trim();
      this.redrawInkPage(pageNum);
      this.markDirty(true);
      return true;
    }

    deleteTextHighlight(pageNum, highlightId) {
      const list = this.textHighlightsByPage.get(pageNum);
      if (!list) return false;
      const before = JSON.parse(JSON.stringify(list));
      const next = list.filter(h => h.id !== highlightId);
      if (next.length === list.length) return false;
      this.textHighlightsByPage.set(pageNum, next);
      this._pushUndo({ type: 'replaceTextHighlights', pageNum, before, after: JSON.parse(JSON.stringify(next)) });
      this.redrawInkPage(pageNum);
      this.markDirty(true);
      this._notifyHistory();
      return true;
    }

    _renderCommentPins(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (!pv || !pv.commentLayer) return;
      pv.commentLayer.innerHTML = '';
      const list = this.textHighlightsByPage.get(pageNum) || [];
      for (const h of list) {
        if (!h.comment || !h.rects || h.rects.length === 0) continue;
        const r0 = h.rects[0];
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'text-comment-pin';
        pin.title = h.comment;
        pin.textContent = '💬';
        const px = clamp((r0.x + r0.w) * this.scale - 6, 4, Math.max(4, pv.width - 26));
        const py = clamp(r0.y * this.scale - 14, 4, Math.max(4, pv.height - 26));
        pin.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
        pin.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (typeof this.onTextCommentClick === 'function') {
            this.onTextCommentClick(pageNum, h);
          } else {
            const edited = global.prompt('コメントを編集（空にしてOKでハイライト削除可）:', h.comment);
            if (edited === null) return;
            if (edited.trim() === '') {
              if (global.confirm('このコメント付きハイライトを削除しますか？')) {
                this.deleteTextHighlight(pageNum, h.id);
              }
            } else {
              this.updateTextHighlightComment(pageNum, h.id, edited);
            }
          }
        });
        pv.commentLayer.appendChild(pin);
      }
    }

    undo() {
      this.clearLasso();
      const act = this.undoStack.pop();
      if (!act) return false;
      if (act.type === 'add') {
        const list = this.strokesByPage.get(act.pageNum) || [];
        let idx = list.findIndex(s => s.id === act.stroke.id);
        if (idx === -1) idx = list.lastIndexOf(act.stroke);
        if (idx !== -1) list.splice(idx, 1);
        this.strokesByPage.set(act.pageNum, list);
      } else if (act.type === 'replacePage') {
        this.strokesByPage.set(act.pageNum, cloneStrokeList(act.before));
      } else if (act.type === 'addTextHighlight') {
        const list = this.textHighlightsByPage.get(act.pageNum) || [];
        const idx = list.findIndex(h => h.id === act.highlight.id);
        if (idx !== -1) list.splice(idx, 1);
        this.textHighlightsByPage.set(act.pageNum, list);
      } else if (act.type === 'replaceTextHighlights') {
        this.textHighlightsByPage.set(act.pageNum, JSON.parse(JSON.stringify(act.before)));
      } else if (act.type === 'recolor') {
        const map = new Map(act.changes.map(c => [c.id, c.from]));
        const list = this.strokesByPage.get(act.pageNum) || [];
        for (const s of list) {
          if (map.has(s.id)) s.color = map.get(s.id);
        }
      }
      this.redoStack.push(act);
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
      this._notifyHistory();
      return true;
    }

    redo() {
      this.clearLasso();
      const act = this.redoStack.pop();
      if (!act) return false;
      if (act.type === 'add') {
        const list = this.strokesByPage.get(act.pageNum) || [];
        list.push(cloneStroke(act.stroke));
        this.strokesByPage.set(act.pageNum, list);
      } else if (act.type === 'replacePage') {
        this.strokesByPage.set(act.pageNum, cloneStrokeList(act.after));
      } else if (act.type === 'addTextHighlight') {
        const list = this.textHighlightsByPage.get(act.pageNum) || [];
        list.push(JSON.parse(JSON.stringify(act.highlight)));
        this.textHighlightsByPage.set(act.pageNum, list);
      } else if (act.type === 'replaceTextHighlights') {
        this.textHighlightsByPage.set(act.pageNum, JSON.parse(JSON.stringify(act.after)));
      } else if (act.type === 'recolor') {
        const map = new Map(act.changes.map(c => [c.id, c.to]));
        const list = this.strokesByPage.get(act.pageNum) || [];
        for (const s of list) {
          if (map.has(s.id)) s.color = map.get(s.id);
        }
      }
      this.undoStack.push(act);
      if (this.undoStack.length > MAX_UNDO) {
        this.undoStack.splice(0, this.undoStack.length - MAX_UNDO);
      }
      this.redrawInkPage(act.pageNum);
      this.markDirty(true);
      this._notifyHistory();
      return true;
    }

    redrawInkPage(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (!pv) return;

      if (pv.textHlLayer) {
        pv.textHlLayer.innerHTML = '';
        const thList = this.textHighlightsByPage.get(pageNum) || [];
        const thFrag = document.createDocumentFragment();
        for (const h of thList) {
          for (const r of (h.rects || [])) {
            thFrag.appendChild(createSvgEl('rect', {
              x: r.x.toFixed(2),
              y: r.y.toFixed(2),
              width: r.w.toFixed(2),
              height: r.h.toFixed(2),
              fill: h.color || '#fde047',
              'fill-opacity': String(h.opacity || 0.34),
              rx: '1.5'
            }));
          }
        }
        pv.textHlLayer.appendChild(thFrag);
      }
      this._renderCommentPins(pageNum);

      pv.hlLayer.innerHTML = '';
      pv.penLayer.innerHTML = '';
      const hlFrag = document.createDocumentFragment();
      const penFrag = document.createDocumentFragment();

      const list = this.strokesByPage.get(pageNum) || [];
      for (const s of list) {
        if (!s.points || s.points.length === 0) continue;
        const pathEl = this._makeStrokePathEl(s);
        (s.tool === 'highlighter' ? hlFrag : penFrag).appendChild(pathEl);
      }
      pv.hlLayer.appendChild(hlFrag);
      pv.penLayer.appendChild(penFrag);
    }


    // ===== インライン引用文献プレビュー API (v4.7) =====
    setCitationOverlayEnabled(enabled) {
      this.citationOverlayEnabled = Boolean(enabled);
      if (!this.citationOverlayEnabled) this._activeHotspotKey = '';
      for (const pv of this.pageViews.values()) {
        if (pv.hotspotSvg) {
          pv.hotspotSvg.style.display = this.citationOverlayEnabled ? '' : 'none';
        }
      }
      if (this.citationOverlayEnabled) {
        this._renderAllCitationHotspots();
      }
    }

    setActiveCitationHotspot(pageNum, hotspotId) {
      const next = (pageNum && hotspotId) ? `${pageNum}:${hotspotId}` : '';
      if (this._activeHotspotKey === next) return;
      const prevPage = this._activeHotspotKey ? parseInt(this._activeHotspotKey.split(':')[0], 10) : 0;
      this._activeHotspotKey = next;
      if (prevPage) this._renderCitationHotspots(prevPage);
      if (pageNum && pageNum !== prevPage) this._renderCitationHotspots(pageNum);
    }

    clearActiveCitationHotspot() {
      this.setActiveCitationHotspot(0, '');
    }

    _scheduleCitationParse(renderToken) {
      const myToken = ++this._citationToken;
      const pdfDoc = this.pdfDoc;
      if (!pdfDoc) return;
      if (typeof this.onCitationsParsed === 'function') {
        this.onCitationsParsed({ mode: 'loading', count: 0, hotspotCount: 0, refStartPage: 0 });
      }
      setTimeout(async () => {
        if (myToken !== this._citationToken || renderToken !== this._renderToken || this.pdfDoc !== pdfDoc) return;
        try {
          const data = await CitationParser.parsePdf(pdfDoc, {
            isCancelled: () => (myToken !== this._citationToken || this.pdfDoc !== pdfDoc)
          });
          if (myToken !== this._citationToken || this.pdfDoc !== pdfDoc) return;
          this.citationData = data;
          this._renderAllCitationHotspots();
          if (typeof this.onCitationsParsed === 'function') {
            this.onCitationsParsed({
              mode: data.mode,
              count: data.entries.length,
              hotspotCount: data.totalHotspots,
              refStartPage: data.refStartPage
            });
          }
        } catch (err) {
          console.warn('[InkEngine] 引用文献の解析をスキップ:', err);
          if (typeof this.onCitationsParsed === 'function') {
            this.onCitationsParsed({ mode: 'error', count: 0, hotspotCount: 0, refStartPage: 0 });
          }
        }
      }, 45);
    }

    _renderAllCitationHotspots() {
      for (const pv of this.pageViews.values()) {
        this._renderCitationHotspots(pv.pageNum);
      }
    }

    _renderCitationHotspots(pageNum) {
      const pv = this.pageViews.get(pageNum);
      if (!pv || !pv.hotspotSvg) return;
      pv.hotspotSvg.style.display = this.citationOverlayEnabled ? '' : 'none';
      pv.hotspotSvg.innerHTML = '';
      if (!this.citationOverlayEnabled || !this.citationData || !this.citationData.hotspotsByPage) return;
      const spots = this.citationData.hotspotsByPage.get(pageNum) || [];
      if (spots.length === 0) return;

      const frag = document.createDocumentFragment();
      for (const sp of spots) {
        const isActive = this._activeHotspotKey === `${pageNum}:${sp.id}`;
        const g = createSvgEl('g', {
          class: isActive ? 'ref-hotspot-group active' : 'ref-hotspot-group'
        });
        for (const r of sp.rects) {
          g.appendChild(createSvgEl('rect', {
            class: 'ref-hotspot-rect',
            x: (r.x - 1).toFixed(2),
            y: (r.y - 0.5).toFixed(2),
            width: (r.w + 2).toFixed(2),
            height: (r.h + 1).toFixed(2),
            rx: '2'
          }));
          const uy = r.y + r.h + 0.6;
          g.appendChild(createSvgEl('line', {
            class: 'ref-hotspot-line',
            x1: r.x.toFixed(2),
            y1: uy.toFixed(2),
            x2: (r.x + r.w).toFixed(2),
            y2: uy.toFixed(2)
          }));
        }
        frag.appendChild(g);
      }
      pv.hotspotSvg.appendChild(frag);
    }

    _tryOpenCitationAtClientPoint(clientX, clientY) {
      if (!this.citationData || !this.citationData.hotspotsByPage) return false;
      for (const pv of this.pageViews.values()) {
        const rect = pv.wrapper.getBoundingClientRect();
        if (clientX < rect.left - 4 || clientX > rect.right + 4 || clientY < rect.top - 4 || clientY > rect.bottom + 4) {
          continue;
        }
        const spots = this.citationData.hotspotsByPage.get(pv.pageNum);
        if (!spots || spots.length === 0) return false;
        const bx = (clientX - rect.left) / (rect.width / pv.baseW);
        const by = (clientY - rect.top) / (rect.height / pv.baseH);
        const padX = 4.0;
        const padY = 5.0;
        let hit = null;
        for (const sp of spots) {
          if (sp.rects.some(r => bx >= r.x - padX && bx <= r.x + r.w + padX && by >= r.y - padY && by <= r.y + r.h + padY)) {
            hit = sp;
            break;
          }
        }
        if (hit && typeof this.onCitationClick === 'function') {
          this.setActiveCitationHotspot(pv.pageNum, hit.id);
          this.onCitationClick({
            engine: this,
            hotspot: hit,
            pageNum: pv.pageNum,
            clientX,
            clientY
          });
          return true;
        }
        return false;
      }
      return false;
    }

    getScrollPosition() {
      return {
        scrollTop: this.container ? this.container.scrollTop : 0,
        scrollLeft: this.container ? this.container.scrollLeft : 0,
        pageNum: this._estimateCurrentPageNum()
      };
    }

    _estimateCurrentPageNum() {
      if (!this.container || this.pageViews.size === 0) return 1;
      const midY = this.container.scrollTop + this.container.clientHeight * 0.35;
      let bestPage = 1;
      let bestDist = Infinity;
      for (const pv of this.pageViews.values()) {
        const top = pv.wrapper.offsetTop;
        const bot = top + pv.wrapper.offsetHeight;
        if (midY >= top && midY <= bot) return pv.pageNum;
        const d = Math.min(Math.abs(midY - top), Math.abs(midY - bot));
        if (d < bestDist) { bestDist = d; bestPage = pv.pageNum; }
      }
      return bestPage;
    }

    restoreScrollPosition(pos) {
      if (!this.container || !pos) return;
      try {
        this.container.scrollTo({
          top: Math.max(0, Number(pos.scrollTop) || 0),
          left: Math.max(0, Number(pos.scrollLeft) || 0),
          behavior: 'smooth'
        });
      } catch (_) {
        this.container.scrollTop = Math.max(0, Number(pos.scrollTop) || 0);
        this.container.scrollLeft = Math.max(0, Number(pos.scrollLeft) || 0);
      }
    }

    scrollToCitationTarget(entry) {
      if (!entry || !entry.targetPage) return false;
      const pv = this.pageViews.get(entry.targetPage);
      if (!pv || !pv.wrapper || !this.container) return false;

      // Clear any previous jump highlights
      if (this._jumpHighlightTimer) {
        clearTimeout(this._jumpHighlightTimer);
        this._jumpHighlightTimer = null;
      }
      for (const v of this.pageViews.values()) {
        if (v.hotspotSvg) {
          v.hotspotSvg.querySelectorAll('.ref-jump-highlight').forEach(el => el.remove());
        }
      }

      const targetOffsetInPage = (Number(entry.targetY) || 0) * this.scale;
      const desiredTop = Math.max(0, pv.wrapper.offsetTop + targetOffsetInPage - Math.max(80, this.container.clientHeight * 0.22));
      try {
        this.container.scrollTo({ top: desiredTop, behavior: 'smooth' });
      } catch (_) {
        this.container.scrollTop = desiredTop;
      }

      if (pv.hotspotSvg && Array.isArray(entry.targetRects) && entry.targetRects.length > 0) {
        // Temporarily show SVG even if overlay is off so jump highlight is visible
        const prevDisp = pv.hotspotSvg.style.display;
        pv.hotspotSvg.style.display = '';
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const r of entry.targetRects) {
          if (r.x < minX) minX = r.x;
          if (r.y < minY) minY = r.y;
          if (r.x + r.w > maxX) maxX = r.x + r.w;
          if (r.y + r.h > maxY) maxY = r.y + r.h;
        }
        if (Number.isFinite(minX)) {
          const hl = createSvgEl('rect', {
            class: 'ref-jump-highlight',
            x: Math.max(0, minX - 4).toFixed(2),
            y: Math.max(0, minY - 3).toFixed(2),
            width: Math.max(12, (maxX - minX) + 8).toFixed(2),
            height: Math.max(12, (maxY - minY) + 6).toFixed(2),
            rx: '4'
          });
          pv.hotspotSvg.appendChild(hl);
          this._jumpHighlightTimer = setTimeout(() => {
            if (hl.parentNode) hl.parentNode.removeChild(hl);
            if (!this.citationOverlayEnabled && pv.hotspotSvg) {
              pv.hotspotSvg.style.display = prevDisp || 'none';
            }
            this._jumpHighlightTimer = null;
          }, 3000);
        }
      }
      this.onPageChange(entry.targetPage, this.pageCount);
      return true;
    }

    addTextHighlightFromRects(pageNum, rawRects, color = '#7dd3fc', comment = '', text = '') {
      if (this.readOnly || !pageNum || !Array.isArray(rawRects) || rawRects.length === 0) return null;
      const rects = rawRects
        .filter(r => r && Number.isFinite(Number(r.x)) && Number.isFinite(Number(r.y)) && Number(r.w) > 0.5 && Number(r.h) > 0.5)
        .map(r => ({ x: round2(Number(r.x)), y: round2(Number(r.y)), w: round2(Number(r.w)), h: round2(Number(r.h)) }));
      if (rects.length === 0) return null;
      const hl = {
        id: this.nextHighlightId++,
        color: color || '#7dd3fc',
        opacity: 0.30,
        text: String(text || '').slice(0, 400),
        comment: String(comment || '').trim(),
        rects
      };
      const list = this.textHighlightsByPage.get(pageNum) || [];
      list.push(hl);
      this.textHighlightsByPage.set(pageNum, list);
      this._pushUndo({ type: 'addTextHighlight', pageNum, highlight: JSON.parse(JSON.stringify(hl)) });
      this.redrawInkPage(pageNum);
      this.markDirty(true);
      this._notifyHistory();
      return hl;
    }

    // ===== 再編集可能ベクターPDF書き出し =====
    async exportFlattenedPdfBytes() {
      if (!this.basePdfBytes) throw new Error('PDF が読み込まれていません。');
      if (!global.PDFLib) throw new Error('pdf-lib が読み込まれていません。');
      const { PDFDocument, rgb, LineCapStyle, LineJoinStyle, BlendMode } = global.PDFLib;
      const doc = await PDFDocument.load(this.basePdfBytes, { ignoreEncryption: true });
      const pages = doc.getPages();

      const serializedPages = {};
      const serializedTextHighlights = {};

      // 1. テキストハイライトを先に焼き込み
      for (const [pageNum, thList] of this.textHighlightsByPage.entries()) {
        if (!thList || thList.length === 0) continue;
        const page = pages[pageNum - 1];
        if (!page) continue;

        serializedTextHighlights[String(pageNum)] = thList.map(h => ({
          id: h.id,
          color: h.color,
          opacity: round2(h.opacity || 0.34),
          text: h.text || '',
          comment: h.comment || '',
          rects: (h.rects || []).map(r => ({ x: round2(r.x), y: round2(r.y), w: round2(r.w), h: round2(r.h) }))
        }));

        const box = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) || { x: 0, y: 0, ...page.getSize() };
        const originX = box.x || 0;
        const originTopY = (box.y || 0) + (box.height || page.getSize().height);

        for (const h of thList) {
          const c = hexToRgb01(h.color || '#fde047');
          const colorObj = rgb(c.r, c.g, c.b);
          for (const r of (h.rects || [])) {
            const baseRectOpts = {
              x: originX + r.x,
              y: originTopY - r.y - r.h,
              width: r.w,
              height: r.h,
              color: colorObj,
              opacity: h.opacity || 0.34
            };
            try {
              const richRectOpts = { ...baseRectOpts };
              if (BlendMode && BlendMode.Multiply !== undefined) richRectOpts.blendMode = BlendMode.Multiply;
              page.drawRectangle(richRectOpts);
            } catch (_) {
              page.drawRectangle(baseRectOpts);
            }
          }
        }
      }

      // 2. 手書きストロークを焼き込み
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
          lineJoin: s.lineJoin || ((s.shapeType === 'rect' || s.shapeType === 'triangle') ? 'miter' : 'round'),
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
          } else if (s.shapeType === 'rect' || s.shapeType === 'ellipse' || s.shapeType === 'triangle') {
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
              if ((s.lineJoin === 'miter' || s.shapeType === 'rect' || s.shapeType === 'triangle') && LineJoinStyle.Miter !== undefined) {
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
            const fbOpts = { ...baseOpts };
            if (s.tool === 'highlighter' && BlendMode && BlendMode.Multiply !== undefined) {
              fbOpts.blendMode = BlendMode.Multiply;
            }
            try {
              page.drawSvgPath(d, fbOpts);
            } catch (__) {
              page.drawSvgPath(d, baseOpts);
            }
          }
        }
      }

      // 編集用ストローク＆テキストハイライトJSONを PDF 内部へ添付
      const statePayload = {
        version: 3,
        app: 'ReferenceStudio',
        updatedAt: new Date().toISOString(),
        pages: serializedPages,
        textHighlights: serializedTextHighlights
      };
      const stateBytes = new TextEncoder().encode(JSON.stringify(statePayload));
      await doc.attach(stateBytes, STATE_ATTACHMENT_NAME, {
        mimeType: 'application/json',
        description: 'ReferenceStudio editable ink state'
      });

      // 下地クリーン原本PDFを添付（外部原本がある論文PDFはサイズを問わず二重埋め込みを省略して軽量化）
      const shouldEmbedBase = !this.hasExternalCleanBase;
      if (shouldEmbedBase) {
        await doc.attach(this.basePdfBytes, BASE_PDF_ATTACHMENT_NAME, {
          mimeType: 'application/pdf',
          description: 'ReferenceStudio clean base PDF'
        });
      }

      return await doc.save();
    }
  }

  global.InkEngine = { TEMPLATES, InkDocumentEngine, CitationParser };
})(window);
