/**
 * ReferenceStudio Core v4.6 (core.js)
 * PC版 (pc.html) ・ iPad版 (ipad.html) 共通のデータ管理ロジック
 * - 2層 .bib パーサー＆シリアライザー（原本読取専用 + my_library.bib 自動管理）
 * - JabRef file フィールド解析＆正規化ファイルマッチング
 * - 独立ノート検出・[[Wikiリンク]]抽出・Markdown簡易レンダラー
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RefStudioCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STATUS_META = {
    unread:  { key: 'unread',  label: '未読',     icon: '🆕', color: '#475569', bg: '#f1f5f9', border: '#cbd5e1' },
    toread:  { key: 'toread',  label: '要読',     icon: '🔖', color: '#be123c', bg: '#fff1f2', border: '#fecdd3' },
    reading: { key: 'reading', label: '精読中',   icon: '📖', color: '#1d4ed8', bg: '#dbeafe', border: '#bfdbfe' },
    skimmed: { key: 'skimmed', label: 'ざっと見', icon: '👀', color: '#b45309', bg: '#fef3c7', border: '#fde68a' },
    read:    { key: 'read',    label: '読了',     icon: '✅', color: '#15803d', bg: '#dcfce7', border: '#bbf7d0' }
  };

  const STATUS_ORDER = ['unread', 'toread', 'reading', 'skimmed', 'read'];

  const MONTH_MAP = {
    jan: 'Jan', feb: 'Feb', mar: 'Mar', apr: 'Apr', may: 'May', jun: 'Jun',
    jul: 'Jul', aug: 'Aug', sep: 'Sep', oct: 'Oct', nov: 'Nov', dec: 'Dec'
  };

  /**
   * 堅牢な BibTeX パーサー
   * - 波括弧なしの値（month = Oct, year = 2026 など）対応
   * - ネストされた波括弧 { ... { ... } ... } 対応
   * - 引用符 "..." と # 連結対応
   * - @Comment / @Preamble / @String 対応
   */
  function parseBibTeX(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];
    const text = rawText.replace(/^\uFEFF/, ''); // BOM除去
    const len = text.length;
    const entries = [];
    const stringMacros = Object.assign({}, MONTH_MAP);
    let i = 0;

    function skipWSAndComments() {
      while (i < len) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
          i++;
        } else if (ch === '%') {
          while (i < len && text[i] !== '\n') i++;
        } else {
          break;
        }
      }
    }

    function readBraced() {
      // text[i] === '{'
      i++;
      let depth = 1;
      let start = i;
      while (i < len && depth > 0) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
      return text.slice(start, depth === 0 ? i - 1 : i);
    }

    function readQuoted() {
      // text[i] === '"'
      i++;
      let depth = 0;
      let start = i;
      while (i < len) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}' && depth > 0) depth--;
        else if (ch === '"' && depth === 0) {
          const val = text.slice(start, i);
          i++;
          return val;
        }
        i++;
      }
      return text.slice(start, i);
    }

    function readBareToken() {
      let start = i;
      while (i < len && !/[\s,={}()#%"']/.test(text[i])) {
        i++;
      }
      return text.slice(start, i);
    }

    function readValue() {
      const parts = [];
      while (i < len) {
        skipWSAndComments();
        if (i >= len) break;
        const ch = text[i];
        if (ch === '{') {
          parts.push(readBraced());
        } else if (ch === '"') {
          parts.push(readQuoted());
        } else {
          const tok = readBareToken();
          if (!tok) break;
          const lower = tok.toLowerCase();
          if (Object.prototype.hasOwnProperty.call(stringMacros, lower)) {
            parts.push(stringMacros[lower]);
          } else {
            parts.push(tok);
          }
        }
        skipWSAndComments();
        if (i < len && text[i] === '#') {
          i++;
          continue;
        }
        break;
      }
      return parts.join('');
    }

    while (i < len) {
      const atIdx = text.indexOf('@', i);
      if (atIdx === -1) break;
      i = atIdx + 1;

      // エントリ種別を読む
      let typeStart = i;
      while (i < len && /[A-Za-z0-9_-]/.test(text[i])) i++;
      const entryTypeRaw = text.slice(typeStart, i).trim();
      const entryTypeLower = entryTypeRaw.toLowerCase();

      skipWSAndComments();
      if (i >= len || (text[i] !== '{' && text[i] !== '(')) {
        continue;
      }
      const openDelim = text[i];
      const closeDelim = openDelim === '{' ? '}' : ')';
      i++; // skip '{' or '('

      // @Comment / @Preamble はバランスをとって読み飛ばす
      if (entryTypeLower === 'comment' || entryTypeLower === 'preamble') {
        let depth = 1;
        while (i < len && depth > 0) {
          const ch = text[i];
          if (ch === '\\' && i + 1 < len) { i += 2; continue; }
          if (ch === openDelim) depth++;
          else if (ch === closeDelim) depth--;
          i++;
        }
        continue;
      }

      // @String{key = value}
      if (entryTypeLower === 'string') {
        skipWSAndComments();
        const k = readBareToken().toLowerCase();
        skipWSAndComments();
        if (i < len && text[i] === '=') {
          i++;
          const v = readValue();
          if (k) stringMacros[k] = v;
        }
        while (i < len && text[i] !== closeDelim) i++;
        if (i < len) i++;
        continue;
      }

      // 引用キーを読む
      skipWSAndComments();
      let keyStart = i;
      while (i < len && text[i] !== ',' && text[i] !== closeDelim && !/\s/.test(text[i])) {
        i++;
      }
      const key = text.slice(keyStart, i).trim();
      skipWSAndComments();
      if (i < len && text[i] === ',') i++;

      const fields = {};
      while (i < len) {
        skipWSAndComments();
        if (i >= len) break;
        if (text[i] === closeDelim) {
          i++;
          break;
        }
        // フィールド名を読む
        let fStart = i;
        while (i < len && /[A-Za-z0-9_:-]/.test(text[i])) i++;
        const fieldName = text.slice(fStart, i).trim().toLowerCase();
        skipWSAndComments();

        if (!fieldName) {
          // 予期しない文字をスキップして無限ループ防止
          i++;
          continue;
        }

        if (i < len && text[i] === '=') {
          i++;
          const fieldVal = readValue();
          fields[fieldName] = fieldVal.trim();
        }
        skipWSAndComments();
        if (i < len && text[i] === ',') {
          i++;
        }
      }

      if (key) {
        entries.push({
          entryType: entryTypeRaw || 'Article',
          key: key,
          fields: fields
        });
      }
    }

    return entries;
  }

  /**
   * 表示用に BibTeX の波括弧や代表的な TeX アクセントを整形
   */
  function cleanBibValue(str) {
    if (!str) return '';
    let s = String(str).replace(/\s+/g, ' ').trim();
    const texMap = [
      [/\{\\"a\}|\\"{a}|\\"a/g, 'ä'], [/\{\\"o\}|\\"{o}|\\"o/g, 'ö'], [/\{\\"u\}|\\"{u}|\\"u/g, 'ü'],
      [/\{\\"A\}|\\"{A}|\\"A/g, 'Ä'], [/\{\\"O\}|\\"{O}|\\"O/g, 'Ö'], [/\{\\"U\}|\\"{U}|\\"U/g, 'Ü'],
      [/\{\\'e\}|\\'{e}|\\'e/g, 'é'], [/\{\\'a\}|\\'{a}|\\'a/g, 'á'], [/\{\\'o\}|\\'{o}|\\'o/g, 'ó'],
      [/\{\\`e\}|\\`{e}|\\`e/g, 'è'], [/\{\\~n\}|\\~{n}|\\~n/g, 'ñ'], [/\{\\c\{c\}\}|\\c\{c\}/g, 'ç'],
      [/\\&/g, '&'], [/\\%/g, '%'], [/\\_/g, '_'], [/---/g, '—'], [/--/g, '–']
    ];
    for (const [re, rep] of texMap) {
      s = s.replace(re, rep);
    }
    // 装飾用の波括弧を除去
    s = s.replace(/[{}]/g, '');
    return s.trim();
  }

  /**
   * 著者文字列を短縮表示用に整形（例: "Aoki, Kazuo et al."）
   */
  function formatAuthorsShort(authorStr) {
    if (!authorStr) return '';
    const cleaned = cleanBibValue(authorStr);
    const list = cleaned.split(/\s+and\s+/i).map(s => s.trim()).filter(Boolean);
    if (list.length === 0) return '';
    if (list.length === 1) return list[0];
    if (list.length === 2) return list[0] + ' & ' + list[1];
    return list[0] + ' et al.';
  }

  /**
   * JabRef の file フィールドを解析してファイル名リストを抽出
   * 例: ":Hu2026 - Accelerating...pdf:PDF;desc:path/to/b.pdf:PDF"
   */
  function parseJabRefFileField(fileStr) {
    if (!fileStr || typeof fileStr !== 'string') return [];

    // エスケープされていない区切り文字で分割するヘルパー
    function splitUnescaped(str, sep) {
      const out = [];
      let cur = '';
      for (let i = 0; i < str.length; i++) {
        if (str[i] === '\\' && i + 1 < str.length) {
          cur += str[i] + str[i + 1];
          i++;
        } else if (str[i] === sep) {
          out.push(cur);
          cur = '';
        } else {
          cur += str[i];
        }
      }
      out.push(cur);
      return out;
    }

    function unescapeJabRef(str) {
      return str
        .replace(/\\:/g, ':')
        .replace(/\\;/g, ';')
        .replace(/\\\\/g, '/')
        .replace(/\\/g, '/')
        .trim();
    }

    const items = splitUnescaped(fileStr, ';');
    const pdfs = [];
    const others = [];

    for (const rawItem of items) {
      const trimmed = rawItem.trim();
      if (!trimmed) continue;
      const parts = splitUnescaped(trimmed, ':');
      let rawPath = '';
      let fileType = '';

      if (parts.length >= 3) {
        // description : path : type
        rawPath = parts.slice(1, parts.length - 1).join(':');
        fileType = parts[parts.length - 1].trim().toLowerCase();
      } else if (parts.length === 2) {
        rawPath = parts[0] || parts[1];
      } else {
        rawPath = parts[0];
      }

      const cleaned = unescapeJabRef(rawPath)
        .replace(/^\.?\//, '')
        .replace(/^01_Original_PDFs\//i, '');

      if (!cleaned) continue;
      if (fileType === 'pdf' || /\.pdf$/i.test(cleaned)) {
        pdfs.push(cleaned);
      } else {
        others.push(cleaned);
      }
    }

    return pdfs.length > 0 ? pdfs : others;
  }

  /**
   * ファイル名照合用の正規化（大文字小文字・NFC・記号・連続空白の揺れを吸収）
   */
  function normalizeFilename(name) {
    if (!name) return '';
    let s = String(name);
    // パス区切りがあればベース名のみ
    s = s.replace(/\\/g, '/').split('/').pop() || '';
    if (s.normalize) s = s.normalize('NFC');
    return s
      .toLowerCase()
      .replace(/\.[^.]+$/, '') // 拡張子除去
      .replace(/[\s_\-:：,，.。()\[\]{}'"`]+/g, ' ')
      .trim();
  }

  function getBaseName(relPath) {
    if (!relPath) return '';
    return String(relPath).replace(/\\/g, '/').split('/').pop() || '';
  }

  /**
   * 独自タグの正規化（前後の空白・先頭の#・連続スラッシュを整形）
   * 例: " #手法 / DSMC / " -> "手法/DSMC"
   */
  function normalizeTag(raw) {
    if (!raw) return '';
    const cleaned = String(raw).trim().replace(/^#+/, '').trim();
    if (!cleaned) return '';
    return cleaned
      .split('/')
      .map(seg => seg.trim())
      .filter(Boolean)
      .join('/');
  }

  function parseTagList(str) {
    if (!str) return [];
    const seen = new Set();
    const out = [];
    String(str)
      .split(/[,;、]+/)
      .map(s => normalizeTag(s))
      .filter(Boolean)
      .forEach(tag => {
        if (!seen.has(tag)) {
          seen.add(tag);
          out.push(tag);
        }
      });
    return out;
  }

  /**
   * 階層タグ対応の判定: paperTags が filterTag 自体、または filterTag/... 配下を持つか
   */
  function tagMatchesFilter(paperTags, filterTag) {
    if (!filterTag || !Array.isArray(paperTags) || paperTags.length === 0) return false;
    const prefix = filterTag + '/';
    for (const t of paperTags) {
      if (t === filterTag || t.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * すべての実タグと使用論文数を集計
   */
  function getAllTagStats(papers) {
    const counts = new Map();
    for (const p of (papers || [])) {
      for (const t of (p.tags || [])) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'ja'));
  }

  /**
   * スラッシュ区切りの階層タグツリーを構築（親ノードは重複排除済みの配下論文数を保持）
   */
  function buildTagTree(papers) {
    const nodeMap = new Map();
    const roots = [];

    function ensureNode(fullPath, name, depth, parent) {
      let node = nodeMap.get(fullPath);
      if (!node) {
        node = {
          name,
          fullPath,
          depth,
          directPaperKeys: new Set(),
          totalPaperKeys: new Set(),
          children: []
        };
        nodeMap.set(fullPath, node);
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
      return node;
    }

    for (const p of (papers || [])) {
      for (const rawTag of (p.tags || [])) {
        const tag = normalizeTag(rawTag);
        if (!tag) continue;
        const parts = tag.split('/');
        let parent = null;
        let curPath = '';
        for (let idx = 0; idx < parts.length; idx++) {
          curPath = idx === 0 ? parts[idx] : (curPath + '/' + parts[idx]);
          const node = ensureNode(curPath, parts[idx], idx, parent);
          node.totalPaperKeys.add(p.key);
          if (idx === parts.length - 1) {
            node.directPaperKeys.add(p.key);
          }
          parent = node;
        }
      }
    }

    function finalize(list) {
      list.sort((a, b) => b.totalPaperKeys.size - a.totalPaperKeys.size || a.name.localeCompare(b.name, 'ja'));
      return list.map(n => ({
        name: n.name,
        fullPath: n.fullPath,
        depth: n.depth,
        directCount: n.directPaperKeys.size,
        totalCount: n.totalPaperKeys.size,
        children: finalize(n.children)
      }));
    }

    return finalize(roots);
  }

  /**
   * 子タグを持つ親階層（プレフィックス）の一覧と配下論文数を取得
   */
  function getTagPrefixes(papers) {
    const tree = buildTagTree(papers);
    const prefixes = [];
    function walk(nodes) {
      for (const n of nodes) {
        if (n.children && n.children.length > 0) {
          prefixes.push({
            prefix: n.fullPath,
            count: n.totalCount,
            childCount: n.children.length
          });
          walk(n.children);
        }
      }
    }
    walk(tree);
    prefixes.sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix, 'ja'));
    return prefixes;
  }

  /**
   * my_library.bib 内の @Comment{refstudio-meta: {...}} を安全に解析
   */
  function parseRefStudioMeta(rawText) {
    const def = { version: 2, pinned: [] };
    if (!rawText || typeof rawText !== 'string') return def;
    const m = rawText.match(/@comment\s*\{\s*refstudio-meta\s*:/i);
    if (!m) return def;

    const startIdx = m.index + m[0].length;
    const len = rawText.length;
    let i = startIdx;
    while (i < len && /\s/.test(rawText[i])) i++;
    if (i >= len || rawText[i] !== '{') return def;

    const jsonStart = i;
    let depth = 0;
    let inStr = false;
    while (i < len) {
      const ch = rawText[i];
      if (inStr) {
        if (ch === '\\' && i + 1 < len) { i += 2; continue; }
        if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const jsonStr = rawText.slice(jsonStart, i + 1);
            try {
              const parsed = JSON.parse(jsonStr);
              if (parsed && typeof parsed === 'object') {
                const pinnedRaw = Array.isArray(parsed.pinned) ? parsed.pinned : [];
                const seen = new Set();
                const pinned = [];
                for (const item of pinnedRaw) {
                  const norm = normalizeTag(item);
                  if (norm && !seen.has(norm)) {
                    seen.add(norm);
                    pinned.push(norm);
                  }
                }
                return Object.assign({}, parsed, { version: 2, pinned });
              }
            } catch (e) {
              return def;
            }
            break;
          }
        }
      }
      i++;
    }
    return def;
  }

  /**
   * タグのリネーム／統合（includeChildren=true の場合は親階層プレフィックス配下も一括置換）
   */
  function renameOrMergeTag(papers, oldTagRaw, newTagRaw, includeChildren, meta) {
    const oldTag = normalizeTag(oldTagRaw);
    const newTag = normalizeTag(newTagRaw);
    if (!oldTag || !newTag || oldTag === newTag) return { affectedPapers: 0 };

    const oldPrefix = oldTag + '/';
    let affectedPapers = 0;

    function transform(tag) {
      if (tag === oldTag) return newTag;
      if (includeChildren && tag.startsWith(oldPrefix)) {
        return normalizeTag(newTag + '/' + tag.slice(oldPrefix.length));
      }
      return tag;
    }

    for (const p of (papers || [])) {
      if (!Array.isArray(p.tags) || p.tags.length === 0) continue;
      let changed = false;
      const next = [];
      const seen = new Set();
      for (const t of p.tags) {
        const mapped = transform(t);
        if (mapped !== t) changed = true;
        if (mapped && !seen.has(mapped)) {
          seen.add(mapped);
          next.push(mapped);
        }
      }
      if (changed) {
        p.tags = next;
        affectedPapers++;
      }
    }

    if (meta && Array.isArray(meta.pinned)) {
      const nextPinned = [];
      const seenP = new Set();
      for (const pt of meta.pinned) {
        const mapped = transform(pt);
        if (mapped && !seenP.has(mapped)) {
          seenP.add(mapped);
          nextPinned.push(mapped);
        }
      }
      meta.pinned = nextPinned;
    }

    return { affectedPapers };
  }

  /**
   * タグの一括削除（includeChildren=true の場合は配下タグも削除）
   */
  function deleteTag(papers, targetTagRaw, includeChildren, meta) {
    const targetTag = normalizeTag(targetTagRaw);
    if (!targetTag) return { affectedPapers: 0 };

    const prefix = targetTag + '/';
    let affectedPapers = 0;

    function shouldRemove(tag) {
      if (tag === targetTag) return true;
      if (includeChildren && tag.startsWith(prefix)) return true;
      return false;
    }

    for (const p of (papers || [])) {
      if (!Array.isArray(p.tags) || p.tags.length === 0) continue;
      const filtered = p.tags.filter(t => !shouldRemove(t));
      if (filtered.length !== p.tags.length) {
        p.tags = filtered;
        affectedPapers++;
      }
    }

    if (meta && Array.isArray(meta.pinned)) {
      meta.pinned = meta.pinned.filter(pt => !shouldRemove(pt));
    }

    return { affectedPapers };
  }

  /**
   * 選択中の複数論文に対してタグを一括追加・一括削除
   */
  function batchUpdatePaperTags(papers, keySet, tagsInput, action) {
    const targets = Array.isArray(tagsInput)
      ? tagsInput.map(normalizeTag).filter(Boolean)
      : parseTagList(tagsInput);
    if (!targets.length || !keySet || keySet.size === 0) {
      return { affectedPapers: 0, tags: targets };
    }

    let affectedPapers = 0;
    for (const p of (papers || [])) {
      if (!keySet.has(p.key)) continue;
      if (!Array.isArray(p.tags)) p.tags = [];
      let changed = false;
      if (action === 'add') {
        for (const t of targets) {
          if (!p.tags.includes(t)) {
            p.tags.push(t);
            changed = true;
          }
        }
      } else if (action === 'remove') {
        const before = p.tags.length;
        p.tags = p.tags.filter(t => !targets.includes(t));
        if (p.tags.length !== before) changed = true;
      }
      if (changed) affectedPapers++;
    }

    return { affectedPapers, tags: targets };
  }

  /**
   * 選択中の複数論文に対して読書ステータスを一括変更
   */
  function batchUpdatePaperStatus(papers, keySet, nextStatus) {
    if (!keySet || keySet.size === 0) {
      return { affectedPapers: 0, status: '' };
    }
    const raw = String(nextStatus || '').trim();
    if (!raw) {
      return { affectedPapers: 0, status: '' };
    }
    const status = normalizeStatus(raw);
    if (!Object.prototype.hasOwnProperty.call(STATUS_META, status)) {
      return { affectedPapers: 0, status: '' };
    }
    // 未認識文字列を誤って unread へ丸め込まない
    const low = raw.toLowerCase();
    const isKnownAlias = Object.prototype.hasOwnProperty.call(STATUS_META, low) ||
      ['未読', '要読', 'to_read', 'to-read', '精読中', '積読', '積読中', 'ざっと見', 'ザッと見', 'skim', '読了', 'done'].includes(low);
    if (!isKnownAlias) {
      return { affectedPapers: 0, status: '' };
    }

    let affectedPapers = 0;
    for (const p of (papers || [])) {
      if (!keySet.has(p.key)) continue;
      if (p.readstatus !== status) {
        p.readstatus = status;
        affectedPapers++;
      }
    }
    return { affectedPapers, status };
  }

  function normalizeStatus(val) {
    const v = String(val || '').toLowerCase().trim();
    if (Object.prototype.hasOwnProperty.call(STATUS_META, v)) return v;
    if (v === '未読') return 'unread';
    if (v === '要読' || v === 'to_read' || v === 'to-read') return 'toread';
    if (v === '精読中' || v === '積読' || v === '積読中') return 'reading';
    if (v === 'ざっと見' || v === 'ザッと見' || v === 'skim') return 'skimmed';
    if (v === '読了' || v === 'done') return 'read';
    return 'unread';
  }

  function parseAddedDateToTs(val) {
    const s = String(val || '').trim();
    if (!s) return 0;
    // YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD (+ optional time)
    let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const y = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10) - 1;
      const d = parseInt(m[3], 10);
      const hh = m[4] ? parseInt(m[4], 10) : 0;
      const mm = m[5] ? parseInt(m[5], 10) : 0;
      const ss = m[6] ? parseInt(m[6], 10) : 0;
      const ts = new Date(y, mo, d, hh, mm, ss).getTime();
      return isNaN(ts) ? 0 : ts;
    }
    // YYYYMMDD
    m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) {
      const ts = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)).getTime();
      return isNaN(ts) ? 0 : ts;
    }
    // YYYY-MM
    m = s.match(/^(\d{4})[-\/.](\d{1,2})$/);
    if (m) {
      const ts = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, 1).getTime();
      return isNaN(ts) ? 0 : ts;
    }
    const parsed = Date.parse(s);
    return isNaN(parsed) ? 0 : parsed;
  }

  function formatTsToDate(ts) {
    if (!ts || typeof ts !== 'number' || ts <= 0) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseBool(val) {
    if (typeof val === 'boolean') return val;
    const v = String(val || '').toLowerCase().trim();
    return v === 'true' || v === '1' || v === 'yes';
  }

  /**
   * ファイル一覧から候補を検索するヘルパー
   */
  function matchFileInFolder(files, explicitRelPath, candidates, key, suffixPatterns) {
    if (!Array.isArray(files) || files.length === 0) return null;

    const byRelLower = new Map();
    const byNameLower = new Map();
    const byNorm = new Map();

    for (const f of files) {
      const rel = (f.relPath || f.name || '').replace(/\\/g, '/');
      const base = getBaseName(rel);
      byRelLower.set(rel.toLowerCase(), f);
      byNameLower.set(base.toLowerCase(), f);
      const norm = normalizeFilename(base);
      if (norm && !byNorm.has(norm)) byNorm.set(norm, f);
    }

    // 1. my_library.bib の明示パス（完全一致・ファイル名一致・正規化一致）
    if (explicitRelPath) {
      const cleanRel = explicitRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
      const base = getBaseName(cleanRel);
      if (byRelLower.has(cleanRel.toLowerCase())) return byRelLower.get(cleanRel.toLowerCase());
      if (byNameLower.has(base.toLowerCase())) return byNameLower.get(base.toLowerCase());
      const norm = normalizeFilename(base);
      if (norm && byNorm.has(norm)) return byNorm.get(norm);
    }

    // 2. JabRef file フィールド等の候補リスト
    if (Array.isArray(candidates)) {
      for (const c of candidates) {
        const base = getBaseName(c);
        if (byNameLower.has(base.toLowerCase())) return byNameLower.get(base.toLowerCase());
        const norm = normalizeFilename(base);
        if (norm && byNorm.has(norm)) return byNorm.get(norm);
      }
    }

    // 3. 引用キー由来の命名規則マッチ
    if (key && Array.isArray(suffixPatterns)) {
      const keyLower = key.toLowerCase();
      for (const pat of suffixPatterns) {
        const target = pat.replace('{key}', keyLower);
        if (byNameLower.has(target)) return byNameLower.get(target);
      }
      // 前方一致（例: "Hu2026 - Title.pdf" や "Hu2026_something.pdf"）
      const keyNorm = normalizeFilename(key);
      for (const f of files) {
        const base = getBaseName(f.relPath || f.name).toLowerCase();
        if (
          base.startsWith(keyLower + ' - ') ||
          base.startsWith(keyLower + '_') ||
          base.startsWith(keyLower + ' ') ||
          normalizeFilename(base) === keyNorm
        ) {
          return f;
        }
      }
    }

    return null;
  }

  /**
   * 2層 .bib（原本読取専用 + my_library.bib）と 4 フォルダ実ファイルを統合
   */
  function mergeLibraries(masterEntries, myEntries, folderFiles) {
    const folders = Object.assign({ orig: [], annot: [], ink: [], md: [] }, folderFiles || {});
    const masterMap = new Map();
    const myMap = new Map();

    for (const e of (masterEntries || [])) {
      masterMap.set(e.key, e);
    }
    for (const e of (myEntries || [])) {
      myMap.set(e.key, e);
    }

    const allKeys = [];
    const seenKeys = new Set();
    for (const e of (masterEntries || [])) {
      if (!seenKeys.has(e.key)) { seenKeys.add(e.key); allKeys.push(e.key); }
    }
    for (const e of (myEntries || [])) {
      if (!seenKeys.has(e.key)) { seenKeys.add(e.key); allKeys.push(e.key); }
    }

    const usedOrig = new Set();
    const usedAnnot = new Set();
    const usedInk = new Set();
    const usedMd = new Set();

    const papers = [];

    for (const key of allKeys) {
      const m = masterMap.get(key);
      const my = myMap.get(key);
      const mf = m ? m.fields : {};
      const myf = my ? my.fields : {};
      const isOrphaned = !m;

      // 書誌情報：原本があれば常に原本優先（JabRefの修正を自動反映）
      const entryType = (m && m.entryType) || (my && my.entryType) || 'Article';
      const title = cleanBibValue(mf.title || myf.title || key);
      const author = cleanBibValue(mf.author || myf.author || '');
      const year = cleanBibValue(mf.year || myf.year || '');
      const journal = cleanBibValue(mf.journal || myf.journal || '');
      const booktitle = cleanBibValue(mf.booktitle || myf.booktitle || '');
      const venue = journal || booktitle || cleanBibValue(mf.publisher || myf.publisher || '');
      const publisher = cleanBibValue(mf.publisher || myf.publisher || '');
      const volume = cleanBibValue(mf.volume || myf.volume || '');
      const number = cleanBibValue(mf.number || myf.number || '');
      const pages = cleanBibValue(mf.pages || myf.pages || '');
      const doi = cleanBibValue(mf.doi || myf.doi || '');
      const url = cleanBibValue(mf.url || myf.url || '');
      const eprint = cleanBibValue(mf.eprint || myf.eprint || '');

      // 管理情報：my_library.bib のみから取得（JabRef の groups は絶対に取り込まない）
      const readstatus = normalizeStatus(myf.readstatus);
      const important = parseBool(myf.important);
      const ratingNum = parseInt(myf.rating || '0', 10);
      const rating = isNaN(ratingNum) ? 0 : Math.max(0, Math.min(5, ratingNum));
      const tags = parseTagList(myf.tags || myf.keywords || '');
      const summary = myf.summary ? String(myf.summary).trim() : '';
      const related = parseTagList(myf.related || '');

      // 4点セットファイルの実体照合（追加日の原本PDF優先判定より先に実行）
      const jabrefOrigCandidates = parseJabRefFileField(mf.file || '');
      const origMatch = matchFileInFolder(folders.orig, myf.file_orig, jabrefOrigCandidates, key, ['{key}.pdf']);
      const annotMatch = matchFileInFolder(folders.annot, myf.file_annot, [], key, ['{key}_annotated.pdf', '{key}.pdf']);
      // 論文専用ノートは 03_Handwritten_Notes/_Papers/ を優先し、旧直下配置も後方互換で認識
      const inkDedicatedPool = (folders.ink || []).filter(f => isPaperDedicatedNote(f.relPath));
      const inkRootPool = (folders.ink || []).filter(f => getNoteFolderPath(f.relPath) === '');
      const inkMatch = matchFileInFolder(inkDedicatedPool, myf.file_ink, [], key, ['{key}_note.pdf', '{key}.pdf'])
        || matchFileInFolder(inkRootPool, myf.file_ink, [], key, ['{key}_note.pdf', '{key}.pdf'])
        || (myf.file_ink ? matchFileInFolder(folders.ink, myf.file_ink, [], key, ['{key}_note.pdf', '{key}.pdf']) : null);
      const mdMatch = matchFileInFolder(folders.md, myf.file_md, [], key, ['{key}.md']);

      if (origMatch) usedOrig.add(origMatch.relPath);
      if (annotMatch) usedAnnot.add(annotMatch.relPath);
      if (inkMatch) usedInk.add(inkMatch.relPath);
      if (mdMatch) usedMd.add(mdMatch.relPath);

      // 追加日の解決（原本PDF優先）:
      // 1) my_library.bib の added
      // 2) 原本 .bib の creationdate / timestamp
      // 3) 原本 PDF の mtime（未紐づけ時のみ MD → 書込版PDF → 手書きノート の順でフォールバック）
      const origMtime = (origMatch && typeof origMatch.mtime === 'number') ? origMatch.mtime : 0;
      const mdMtime = (mdMatch && typeof mdMatch.mtime === 'number') ? mdMatch.mtime : 0;
      const annotMtime = (annotMatch && typeof annotMatch.mtime === 'number') ? annotMatch.mtime : 0;
      const inkMtime = (inkMatch && typeof inkMatch.mtime === 'number') ? inkMatch.mtime : 0;

      const addedRaw = myf.added || mf.creationdate || mf.timestamp || '';
      const addedRawTs = parseAddedDateToTs(addedRaw);
      // my_library.bib に保存する added は明示値・JabRef値のみ保持し、ファイルmtimeは焼き込まない
      const added = myf.added
        ? String(myf.added).trim()
        : (addedRawTs ? formatTsToDate(addedRawTs) : '');

      let addedTs = addedRawTs;
      let addedSource = addedRawTs ? (myf.added ? 'library' : (mf.creationdate ? 'creationdate' : 'timestamp')) : '';
      if (!addedTs) {
        if (origMtime > 0) { addedTs = origMtime; addedSource = 'orig_pdf'; }
        else if (mdMtime > 0) { addedTs = mdMtime; addedSource = 'md'; }
        else if (annotMtime > 0) { addedTs = annotMtime; addedSource = 'annot_pdf'; }
        else if (inkMtime > 0) { addedTs = inkMtime; addedSource = 'ink_pdf'; }
      }
      const addedDisplay = addedTs ? formatTsToDate(addedTs) : '';

      papers.push({
        key,
        entryType,
        title,
        author,
        authorShort: formatAuthorsShort(author),
        year,
        journal,
        booktitle,
        venue,
        publisher,
        volume,
        number,
        pages,
        doi,
        url,
        eprint,
        readstatus,
        important,
        rating,
        tags,
        summary,
        related,
        added,
        addedTs,
        addedDisplay,
        addedSource,
        origMtime,
        orphaned: isOrphaned,
        jabrefFileHint: jabrefOrigCandidates[0] || '',
        files: {
          orig: origMatch ? origMatch.relPath : (myf.file_orig || ''),
          annot: annotMatch ? annotMatch.relPath : '',
          ink: inkMatch ? inkMatch.relPath : '',
          md: mdMatch ? mdMatch.relPath : ''
        },
        exists: {
          orig: Boolean(origMatch),
          annot: Boolean(annotMatch),
          ink: Boolean(inkMatch),
          md: Boolean(mdMatch)
        }
      });
    }

    // 独立ノート（論文に紐づいていないファイル）
    const standaloneInk = folders.ink.filter(f => !usedInk.has(f.relPath));
    const standaloneMd = folders.md.filter(f => !usedMd.has(f.relPath));
    const unmatchedOrig = folders.orig.filter(f => !usedOrig.has(f.relPath));

    return {
      papers,
      standaloneInk,
      standaloneMd,
      unmatchedOrig
    };
  }

  /**
   * my_library.bib を安全に書き出すシリアライザー
   */
  function serializeMyLibraryBib(papers, meta) {
    function esc(v) {
      return String(v == null ? '' : v)
        .replace(/\r\n/g, ' ')
        .replace(/\n/g, ' ')
        .trim();
    }

    const blocks = [];
    blocks.push('% ReferenceStudio managed library file (my_library.bib)');
    blocks.push('% Do not edit master references here; bibliographic info syncs from 01_Original_PDFs.');

    if (meta && typeof meta === 'object') {
      const pinned = Array.isArray(meta.pinned)
        ? Array.from(new Set(meta.pinned.map(normalizeTag).filter(Boolean)))
        : [];
      const outMeta = Object.assign({}, meta, { version: 2, pinned });
      // ピン留めまたは追加メタがある場合のみ @Comment を出力
      const hasExtraKeys = Object.keys(outMeta).some(k => k !== 'version' && k !== 'pinned');
      if (pinned.length > 0 || hasExtraKeys) {
        blocks.push('@Comment{refstudio-meta: ' + JSON.stringify(outMeta) + '}');
      }
    }
    blocks.push('');

    for (const p of (papers || [])) {
      const lines = [];
      const add = (name, val) => {
        if (val === undefined || val === null || val === '') return;
        const pad = name.length < 12 ? ' '.repeat(12 - name.length) : ' ';
        lines.push(`  ${name}${pad}= {${esc(val)}}`);
      };

      add('title', p.title);
      add('author', p.author);
      add('year', p.year);
      if (p.journal) add('journal', p.journal);
      if (p.booktitle) add('booktitle', p.booktitle);
      if (p.publisher && !p.journal && !p.booktitle) add('publisher', p.publisher);
      if (p.doi) add('doi', p.doi);
      if (p.url) add('url', p.url);

      // 管理情報
      add('readstatus', p.readstatus || 'unread');
      add('important', p.important ? 'true' : 'false');
      if (p.rating > 0) add('rating', String(p.rating));
      if (p.tags && p.tags.length > 0) add('tags', p.tags.join(', '));
      if (p.summary) add('summary', p.summary);
      if (p.related && p.related.length > 0) add('related', p.related.join(', '));
      if (p.added) add('added', p.added);

      // ファイル紐づけ（実在するファイルまたは明示指定を保持）
      if (p.files && p.files.orig) add('file_orig', p.files.orig);
      if (p.files && p.files.annot && p.exists && p.exists.annot) add('file_annot', p.files.annot);
      if (p.files && p.files.ink && p.exists && p.exists.ink) add('file_ink', p.files.ink);
      if (p.files && p.files.md && p.exists && p.exists.md) add('file_md', p.files.md);
      if (p.orphaned) add('orphaned', 'true');

      blocks.push(`@${p.entryType || 'Article'}{${p.key},\n${lines.join(',\n')}\n}`);
    }

    return blocks.join('\n\n') + '\n';
  }

  /**
   * Markdown テキストから [[target]] / [[target|label]] を抽出
   */
  function extractWikiLinks(mdText) {
    if (!mdText) return [];
    const links = [];
    const seen = new Set();
    const re = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    let m;
    while ((m = re.exec(mdText)) !== null) {
      const target = m[1].trim().replace(/\.md$/i, '');
      if (target && !seen.has(target)) {
        seen.add(target);
        links.push(target);
      }
    }
    return links;
  }

  /**
   * 全Markdownノートのリンク情報から被リンクマップを構築
   * mdEntries: [{ id, title, relPath, isPaper, paperKey, links: [target, ...] }]
   */
  function buildBacklinksMap(mdEntries) {
    const backlinks = new Map(); // targetLower -> Array<sourceEntry>
    for (const src of (mdEntries || [])) {
      for (const target of (src.links || [])) {
        const tKey = target.toLowerCase();
        if (!backlinks.has(tKey)) backlinks.set(tKey, []);
        const list = backlinks.get(tKey);
        if (!list.some(x => x.relPath === src.relPath)) {
          list.push(src);
        }
      }
    }
    return backlinks;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 軽量・オフライン完結の Markdown レンダラー（[[Wikiリンク]]・YAML Frontmatter対応）
   */
  function renderMarkdown(mdText, knownTargetsLowerSet) {
    if (!mdText) return '';
    let src = String(mdText).replace(/\r\n/g, '\n');
    let frontmatterHtml = '';

    // YAML Frontmatter をカード化して分離
    const fmMatch = src.match(/^---\n([\s\S]*?)\n---\n?/);
    if (fmMatch) {
      const fmLines = fmMatch[1].split('\n').filter(l => l.trim());
      if (fmLines.length > 0) {
        const items = fmLines.map(l => {
          const idx = l.indexOf(':');
          if (idx === -1) return `<span>${escapeHtml(l)}</span>`;
          const k = l.slice(0, idx).trim();
          const v = l.slice(idx + 1).trim();
          return `<span class="md-fm-item"><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</span>`;
        }).join('');
        frontmatterHtml = `<div class="md-frontmatter">${items}</div>`;
      }
      src = src.slice(fmMatch[0].length);
    }

    // コードブロックを一時退避
    const codeBlocks = [];
    src = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, function (_, lang, code) {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre class="md-pre"><code class="lang-${escapeHtml(lang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    function renderInline(line) {
      let s = escapeHtml(line);
      // インラインコード
      s = s.replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>');
      // 数式表示（軽量スタイル）
      s = s.replace(/\$\$([^$]+)\$\$/g, '<span class="md-math-block">$1</span>');
      s = s.replace(/\$([^$\n]+)\$/g, '<span class="md-math">$1</span>');
      // Wikiリンク [[target|alias]] or [[target]]
      s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, function (_, target, alias) {
        const cleanTarget = target.trim().replace(/\.md$/i, '');
        const label = (alias || cleanTarget).trim();
        const exists = knownTargetsLowerSet && knownTargetsLowerSet.has(cleanTarget.toLowerCase());
        const cls = exists ? 'wiki-link exists' : 'wiki-link missing';
        return `<a href="#" class="${cls}" data-wikilink="${escapeHtml(cleanTarget)}">${escapeHtml(label)}</a>`;
      });
      // Markdownリンク [label](url)
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      // 太字・斜体・打消し
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      return s;
    }

    const lines = src.split('\n');
    const html = [];
    let inUl = false;
    let inOl = false;
    let inQuote = false;
    let inTable = false;

    function closeLists() {
      if (inUl) { html.push('</ul>'); inUl = false; }
      if (inOl) { html.push('</ol>'); inOl = false; }
      if (inQuote) { html.push('</blockquote>'); inQuote = false; }
      if (inTable) { html.push('</tbody></table>'); inTable = false; }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        closeLists();
        continue;
      }

      if (/^\u0000CODEBLOCK_\d+\u0000$/.test(trimmed)) {
        closeLists();
        html.push(trimmed);
        continue;
      }

      // 水平線
      if (/^([-*_])\1{2,}$/.test(trimmed)) {
        closeLists();
        html.push('<hr>');
        continue;
      }

      // 見出し
      const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        html.push(`<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`);
        continue;
      }

      // テーブル
      if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
        if (!inTable) {
          closeLists();
          const nextLine = (lines[i + 1] || '').trim();
          const isHeaderSep = /^\|[\s:|-]+\|$/.test(nextLine);
          const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
          html.push('<table class="md-table">');
          if (isHeaderSep) {
            html.push('<thead><tr>' + cells.map(c => `<th>${renderInline(c)}</th>`).join('') + '</tr></thead><tbody>');
            i++; // 区切り行をスキップ
          } else {
            html.push('<tbody><tr>' + cells.map(c => `<td>${renderInline(c)}</td>`).join('') + '</tr>');
          }
          inTable = true;
        } else {
          const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
          html.push('<tr>' + cells.map(c => `<td>${renderInline(c)}</td>`).join('') + '</tr>');
        }
        continue;
      } else if (inTable) {
        html.push('</tbody></table>');
        inTable = false;
      }

      // 引用
      if (trimmed.startsWith('>')) {
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (inOl) { html.push('</ol>'); inOl = false; }
        if (!inQuote) { html.push('<blockquote>'); inQuote = true; }
        html.push(`<p>${renderInline(trimmed.replace(/^>\s?/, ''))}</p>`);
        continue;
      } else if (inQuote) {
        html.push('</blockquote>');
        inQuote = false;
      }

      // 箇条書き（チェックボックス対応）
      const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
      if (ulMatch) {
        if (inOl) { html.push('</ol>'); inOl = false; }
        if (!inUl) { html.push('<ul>'); inUl = true; }
        let content = ulMatch[1];
        if (/^\[x\]\s+/i.test(content)) {
          content = '☑ ' + content.replace(/^\[x\]\s+/i, '');
        } else if (/^\[\s\]\s+/.test(content)) {
          content = '☐ ' + content.replace(/^\[\s\]\s+/, '');
        }
        html.push(`<li>${renderInline(content)}</li>`);
        continue;
      }

      // 番号付きリスト
      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (!inOl) { html.push('<ol>'); inOl = true; }
        html.push(`<li>${renderInline(olMatch[1])}</li>`);
        continue;
      }

      closeLists();
      html.push(`<p>${renderInline(trimmed)}</p>`);
    }

    closeLists();
    let result = frontmatterHtml + html.join('\n');
    result = result.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '');
    return result;
  }

  /**
   * 論文用 Markdown テンプレート生成
   */
  function generatePaperMarkdownTemplate(paper) {
    const today = new Date().toISOString().slice(0, 10);
    const lines = [
      '---',
      `citekey: ${paper.key}`,
      `title: "${(paper.title || '').replace(/"/g, '\\"')}"`,
      `author: "${(paper.author || '').replace(/"/g, '\\"')}"`,
      `year: ${paper.year || ''}`,
      paper.venue ? `venue: "${paper.venue.replace(/"/g, '\\"')}"` : null,
      paper.doi ? `doi: ${paper.doi}` : null,
      `updated: ${today}`,
      '---',
      '',
      `# ${paper.title || paper.key}`,
      '',
      `- **引用キー**: \`${paper.key}\` (\`\\cite{${paper.key}}\`)`,
      paper.author ? `- **著者**: ${paper.author}` : null,
      paper.year || paper.venue ? `- **出典**: ${[paper.venue, paper.year].filter(Boolean).join(', ')}` : null,
      paper.doi ? `- **DOI**: https://doi.org/${paper.doi}` : null,
      '',
      '## 概要・一言まとめ',
      paper.summary ? paper.summary : '- ',
      '',
      '## 背景・課題',
      '- ',
      '',
      '## 手法・重要ポイント',
      '- ',
      '',
      '## 結果・考察',
      '- ',
      '',
      '## 自分の研究との関連・メモ',
      '- ',
      '',
      '## 関連論文・リンク',
      '- [[]]',
      ''
    ];
    return lines.filter(l => l !== null).join('\n');
  }

  /**
   * 独立 Markdown ノートテンプレート生成
   */
  function generateStandaloneMarkdownTemplate(name) {
    const today = new Date().toISOString().slice(0, 10);
    return [
      '---',
      `title: "${name.replace(/"/g, '\\"')}"`,
      `created: ${today}`,
      'type: standalone-note',
      '---',
      '',
      `# ${name}`,
      '',
      '## メモ',
      '- ',
      '',
      '## 関連論文',
      '- [[]]',
      ''
    ].join('\n');
  }


  // =========================================================================
  // 8. 手書きノート・取り込みPDF階層管理 & notes_meta.json（参考文献多対多紐づけ）
  // =========================================================================
  const INK_ROOT_DIR = '03_Handwritten_Notes';
  const PAPER_NOTES_SUBDIR = '_Papers';
  const IMPORTED_ROOT_DIR = '05_Imported_PDFs';

  function normalizeRelPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function getRelFolderPath(relPath, rootDir) {
    const norm = normalizeRelPath(relPath);
    const root = normalizeRelPath(rootDir || INK_ROOT_DIR);
    const prefix = root ? root + '/' : '';
    const inner = (prefix && norm.startsWith(prefix)) ? norm.slice(prefix.length) : norm;
    const slash = inner.lastIndexOf('/');
    return slash === -1 ? '' : inner.slice(0, slash);
  }

  function isImportedPdfPath(relPath, rootDir) {
    const norm = normalizeRelPath(relPath);
    const root = normalizeRelPath(rootDir || IMPORTED_ROOT_DIR);
    return Boolean(root && norm.startsWith(root + '/'));
  }

  function getNoteFolderPath(relPath) {
    return getRelFolderPath(relPath, INK_ROOT_DIR);
  }

  function getImportedFolderPath(relPath, rootDir) {
    return getRelFolderPath(relPath, rootDir || IMPORTED_ROOT_DIR);
  }

  function getPdfFolderPath(relPath, importedRootDir) {
    if (isImportedPdfPath(relPath, importedRootDir)) {
      return getImportedFolderPath(relPath, importedRootDir);
    }
    return getNoteFolderPath(relPath);
  }

  function isPaperDedicatedNote(relPath) {
    if (isImportedPdfPath(relPath)) return false;
    const folder = getNoteFolderPath(relPath);
    return folder === PAPER_NOTES_SUBDIR || folder.startsWith(PAPER_NOTES_SUBDIR + '/');
  }

  function getDefaultPaperNoteRelPath(paperKey) {
    return `${INK_ROOT_DIR}/${PAPER_NOTES_SUBDIR}/${paperKey}_note.pdf`;
  }

  function normalizeNoteEntry(raw) {
    const obj = (raw && typeof raw === 'object') ? raw : {};
    const refsRaw = Array.isArray(obj.refs) ? obj.refs : [];
    const seenKeys = new Set();
    const refs = [];
    for (const r of refsRaw) {
      if (!r) continue;
      const key = typeof r === 'string' ? r.trim() : String(r.key || '').trim();
      if (!key || seenKeys.has(key.toLowerCase())) continue;
      seenKeys.add(key.toLowerCase());
      const pagesRaw = (typeof r === 'object' && Array.isArray(r.pages)) ? r.pages : [];
      const pages = Array.from(new Set(
        pagesRaw.map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n > 0)
      )).sort((a, b) => a - b);
      refs.push({
        key,
        pages,
        note: typeof r === 'object' && r.note ? String(r.note).trim() : ''
      });
    }
    const tagsRaw = Array.isArray(obj.tags) ? obj.tags : parseTagList(obj.tags || '');
    const tags = Array.from(new Set(tagsRaw.map(normalizeTag).filter(Boolean)));
    const kind = (obj.kind === 'imported' || obj.kind === 'note') ? obj.kind : '';
    const out = {
      title: obj.title ? String(obj.title).trim() : '',
      starred: Boolean(obj.starred),
      tags,
      refs,
      template: obj.template ? String(obj.template).trim() : '',
      updatedAt: Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0
    };
    if (kind) out.kind = kind;
    return out;
  }

  function parseNotesMeta(rawTextOrObj) {
    const empty = { version: 1, notes: {} };
    if (!rawTextOrObj) return empty;
    let parsed = rawTextOrObj;
    if (typeof rawTextOrObj === 'string') {
      const trimmed = rawTextOrObj.trim();
      if (!trimmed) return empty;
      try { parsed = JSON.parse(trimmed); } catch (e) { return empty; }
    }
    if (!parsed || typeof parsed !== 'object') return empty;
    const rawNotes = (parsed.notes && typeof parsed.notes === 'object') ? parsed.notes : {};
    const notes = {};
    for (const [k, v] of Object.entries(rawNotes)) {
      const normKey = normalizeRelPath(k);
      if (!normKey) continue;
      notes[normKey] = normalizeNoteEntry(v);
    }
    return { version: 1, notes };
  }

  function serializeNotesMeta(meta) {
    return JSON.stringify(parseNotesMeta(meta), null, 2) + '\n';
  }

  function getNoteMeta(notesMeta, relPath) {
    const norm = normalizeRelPath(relPath);
    if (!notesMeta || !notesMeta.notes || !notesMeta.notes[norm]) {
      return normalizeNoteEntry({});
    }
    return normalizeNoteEntry(notesMeta.notes[norm]);
  }

  function upsertNoteMeta(notesMeta, relPath, patch) {
    if (!notesMeta || typeof notesMeta !== 'object') return normalizeNoteEntry(patch);
    if (!notesMeta.notes || typeof notesMeta.notes !== 'object') notesMeta.notes = {};
    const norm = normalizeRelPath(relPath);
    const cur = getNoteMeta(notesMeta, norm);
    const merged = normalizeNoteEntry(Object.assign({}, cur, patch || {}, { updatedAt: Date.now() }));
    notesMeta.notes[norm] = merged;
    return merged;
  }

  function addNoteReference(notesMeta, relPath, paperKey, pageNum, noteText) {
    const key = String(paperKey || '').trim();
    if (!key) return null;
    const cur = getNoteMeta(notesMeta, relPath);
    const idx = cur.refs.findIndex(r => r.key.toLowerCase() === key.toLowerCase());
    const pNum = parseInt(pageNum, 10);
    if (idx === -1) {
      cur.refs.push({
        key,
        pages: Number.isFinite(pNum) && pNum > 0 ? [pNum] : [],
        note: noteText ? String(noteText).trim() : ''
      });
    } else {
      const target = cur.refs[idx];
      if (Number.isFinite(pNum) && pNum > 0 && !target.pages.includes(pNum)) {
        target.pages.push(pNum);
        target.pages.sort((a, b) => a - b);
      }
      if (noteText && String(noteText).trim()) {
        target.note = String(noteText).trim();
      }
    }
    return upsertNoteMeta(notesMeta, relPath, { refs: cur.refs });
  }

  function removeNoteReference(notesMeta, relPath, paperKey) {
    const low = String(paperKey || '').trim().toLowerCase();
    const cur = getNoteMeta(notesMeta, relPath);
    const nextRefs = cur.refs.filter(r => r.key.toLowerCase() !== low);
    return upsertNoteMeta(notesMeta, relPath, { refs: nextRefs });
  }

  function moveNoteMetaPath(notesMeta, oldRelPath, newRelPath) {
    if (!notesMeta || !notesMeta.notes) return false;
    const oldNorm = normalizeRelPath(oldRelPath);
    const newNorm = normalizeRelPath(newRelPath);
    if (!oldNorm || !newNorm || oldNorm === newNorm) return false;
    if (notesMeta.notes[oldNorm]) {
      notesMeta.notes[newNorm] = Object.assign({}, notesMeta.notes[oldNorm], { updatedAt: Date.now() });
      delete notesMeta.notes[oldNorm];
      return true;
    }
    return false;
  }

  function renameNoteFolderMeta(notesMeta, oldFolderSub, newFolderSub, rootDir) {
    if (!notesMeta || !notesMeta.notes) return 0;
    const oldSub = normalizeRelPath(oldFolderSub);
    const newSub = normalizeRelPath(newFolderSub);
    if (!oldSub || !newSub || oldSub === newSub) return 0;
    const root = normalizeRelPath(rootDir || INK_ROOT_DIR);
    const oldPrefix = `${root}/${oldSub}/`;
    const newPrefix = `${root}/${newSub}/`;
    let moved = 0;
    for (const key of Object.keys(notesMeta.notes)) {
      if (key.startsWith(oldPrefix)) {
        const nextKey = newPrefix + key.slice(oldPrefix.length);
        notesMeta.notes[nextKey] = Object.assign({}, notesMeta.notes[key], { updatedAt: Date.now() });
        delete notesMeta.notes[key];
        moved++;
      }
    }
    return moved;
  }

  function deleteNoteMetaPath(notesMeta, relPath) {
    if (!notesMeta || !notesMeta.notes) return false;
    const norm = normalizeRelPath(relPath);
    if (!norm || !Object.prototype.hasOwnProperty.call(notesMeta.notes, norm)) return false;
    delete notesMeta.notes[norm];
    return true;
  }

  function deleteNoteFolderMeta(notesMeta, folderSub, rootDir) {
    if (!notesMeta || !notesMeta.notes) return 0;
    const sub = normalizeRelPath(folderSub);
    if (!sub) return 0;
    const root = normalizeRelPath(rootDir || INK_ROOT_DIR);
    const prefix = `${root}/${sub}/`;
    let removed = 0;
    for (const key of Object.keys(notesMeta.notes)) {
      if (key.startsWith(prefix)) {
        delete notesMeta.notes[key];
        removed++;
      }
    }
    return removed;
  }

  function buildFolderTree(files, extraFolders, opts) {
    const options = (opts && typeof opts === 'object') ? opts : {};
    const rootDir = normalizeRelPath(options.rootDir || INK_ROOT_DIR);
    const excludeSubdirs = Array.isArray(options.excludeSubdirs)
      ? options.excludeSubdirs.map(normalizeRelPath).filter(Boolean)
      : [];
    const isExcluded = (cleanPath) => excludeSubdirs.some(ex => cleanPath === ex || cleanPath.startsWith(ex + '/'));

    const nodeMap = new Map();
    const roots = [];

    function ensure(folderPath) {
      const clean = normalizeRelPath(folderPath);
      if (!clean || isExcluded(clean)) return null;
      if (nodeMap.has(clean)) return nodeMap.get(clean);
      const parts = clean.split('/');
      let cur = '';
      let parent = null;
      for (let i = 0; i < parts.length; i++) {
        cur = i === 0 ? parts[i] : (cur + '/' + parts[i]);
        let n = nodeMap.get(cur);
        if (!n) {
          n = { name: parts[i], path: cur, depth: i, directCount: 0, totalCount: 0, children: [] };
          nodeMap.set(cur, n);
          if (parent) parent.children.push(n);
          else roots.push(n);
        }
        parent = n;
      }
      return parent;
    }

    const prefix = rootDir ? rootDir + '/' : '';
    for (const rawFolder of (extraFolders || [])) {
      const fNorm = normalizeRelPath(rawFolder);
      const sub = (prefix && fNorm.startsWith(prefix)) ? fNorm.slice(prefix.length) : fNorm;
      if (sub) ensure(sub);
    }

    for (const item of (files || [])) {
      const folder = getRelFolderPath(item.relPath, rootDir);
      if (!folder || isExcluded(folder)) continue;
      const leaf = ensure(folder);
      if (leaf) {
        leaf.directCount++;
        const parts = folder.split('/');
        let cur = '';
        for (let i = 0; i < parts.length; i++) {
          cur = i === 0 ? parts[i] : (cur + '/' + parts[i]);
          const anc = nodeMap.get(cur);
          if (anc) anc.totalCount++;
        }
      }
    }

    function sortNodes(list) {
      list.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
      for (const n of list) sortNodes(n.children);
      return list;
    }
    return sortNodes(roots);
  }

  function buildNoteFolderTree(inkFiles, extraFolders) {
    return buildFolderTree(inkFiles, extraFolders, {
      rootDir: INK_ROOT_DIR,
      excludeSubdirs: [PAPER_NOTES_SUBDIR]
    });
  }

  function buildImportedFolderTree(importedFiles, extraFolders, rootDir) {
    return buildFolderTree(importedFiles, extraFolders, {
      rootDir: rootDir || IMPORTED_ROOT_DIR,
      excludeSubdirs: []
    });
  }

  function getPaperHandwrittenBacklinks(paperKey, inkFiles, notesMeta, dedicatedRelPath) {
    const keyLow = String(paperKey || '').trim().toLowerCase();
    if (!keyLow) return [];
    const byRel = new Map();
    for (const f of (inkFiles || [])) {
      byRel.set(normalizeRelPath(f.relPath), f);
    }

    const result = [];
    const seen = new Set();

    if (dedicatedRelPath) {
      const dNorm = normalizeRelPath(dedicatedRelPath);
      const fileObj = byRel.get(dNorm);
      if (fileObj) {
        const meta = getNoteMeta(notesMeta, dNorm);
        seen.add(dNorm);
        result.push({
          relPath: dNorm,
          name: fileObj.name,
          title: meta.title || fileObj.name.replace(/\.pdf$/i, ''),
          folder: getNoteFolderPath(dNorm),
          isDedicated: true,
          pages: [],
          note: '',
          mtime: fileObj.mtime || 0
        });
      }
    }

    const notesObj = (notesMeta && notesMeta.notes) ? notesMeta.notes : {};
    for (const [rel, rawMeta] of Object.entries(notesObj)) {
      const norm = normalizeRelPath(rel);
      if (seen.has(norm)) continue;
      const fileObj = byRel.get(norm);
      if (!fileObj) continue;
      const meta = normalizeNoteEntry(rawMeta);
      const ref = meta.refs.find(r => r.key.toLowerCase() === keyLow);
      if (ref) {
        seen.add(norm);
        result.push({
          relPath: norm,
          name: fileObj.name,
          title: meta.title || fileObj.name.replace(/\.pdf$/i, ''),
          folder: getNoteFolderPath(norm),
          isDedicated: isPaperDedicatedNote(norm),
          pages: ref.pages || [],
          note: ref.note || '',
          mtime: fileObj.mtime || 0
        });
      }
    }

    result.sort((a, b) => (b.isDedicated - a.isDedicated) || ((b.mtime || 0) - (a.mtime || 0)));
    return result;
  }

  function getPaperImportedBacklinks(paperKey, importedFiles, notesMeta, rootDir) {
    const keyLow = String(paperKey || '').trim().toLowerCase();
    if (!keyLow) return [];
    const cleanRoot = normalizeRelPath(rootDir || IMPORTED_ROOT_DIR);
    const byRel = new Map();
    for (const f of (importedFiles || [])) {
      byRel.set(normalizeRelPath(f.relPath), f);
    }

    const result = [];
    const seen = new Set();
    const notesObj = (notesMeta && notesMeta.notes) ? notesMeta.notes : {};
    for (const [rel, rawMeta] of Object.entries(notesObj)) {
      const norm = normalizeRelPath(rel);
      if (seen.has(norm)) continue;
      if (!isImportedPdfPath(norm, cleanRoot)) continue;
      const fileObj = byRel.get(norm);
      if (!fileObj) continue;
      const meta = normalizeNoteEntry(rawMeta);
      const ref = meta.refs.find(r => r.key.toLowerCase() === keyLow);
      if (ref) {
        seen.add(norm);
        result.push({
          relPath: norm,
          name: fileObj.name,
          title: meta.title || fileObj.name.replace(/\.pdf$/i, ''),
          folder: getImportedFolderPath(norm, cleanRoot),
          pages: ref.pages || [],
          note: ref.note || '',
          mtime: fileObj.mtime || 0
        });
      }
    }

    result.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    return result;
  }

  return {
    STATUS_META,
    STATUS_ORDER,
    parseBibTeX,
    cleanBibValue,
    formatAuthorsShort,
    parseJabRefFileField,
    normalizeFilename,
    getBaseName,
    normalizeTag,
    parseTagList,
    tagMatchesFilter,
    getAllTagStats,
    buildTagTree,
    getTagPrefixes,
    parseRefStudioMeta,
    renameOrMergeTag,
    deleteTag,
    batchUpdatePaperTags,
    batchUpdatePaperStatus,
    normalizeStatus,
    mergeLibraries,
    serializeMyLibraryBib,
    extractWikiLinks,
    buildBacklinksMap,
    renderMarkdown,
    generatePaperMarkdownTemplate,
    generateStandaloneMarkdownTemplate,
    INK_ROOT_DIR,
    PAPER_NOTES_SUBDIR,
    IMPORTED_ROOT_DIR,
    normalizeRelPath,
    getRelFolderPath,
    isImportedPdfPath,
    getNoteFolderPath,
    getImportedFolderPath,
    getPdfFolderPath,
    isPaperDedicatedNote,
    getDefaultPaperNoteRelPath,
    parseNotesMeta,
    serializeNotesMeta,
    getNoteMeta,
    upsertNoteMeta,
    addNoteReference,
    removeNoteReference,
    moveNoteMetaPath,
    renameNoteFolderMeta,
    deleteNoteMetaPath,
    deleteNoteFolderMeta,
    buildFolderTree,
    buildNoteFolderTree,
    buildImportedFolderTree,
    getPaperHandwrittenBacklinks,
    getPaperImportedBacklinks
  };
});
