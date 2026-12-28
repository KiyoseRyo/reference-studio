(function (global) {
  'use strict';

  /**
   * ReferenceStudio iPad v4.6 Offline Store (IndexedDB)
   * Stores:
   * - files       : Cached PDF binaries keyed by normalized relPath
   * - uploadQueue : Pending PDF uploads keyed by normalized relPath
   * - meta        : Vault snapshot, pendingMetaPaths, pendingDeletedMetaPaths, pendingFolders
   */

  const DB_NAME = 'RefStudioOfflineDB';
  const DB_VERSION = 1;
  const STORE_FILES = 'files';
  const STORE_QUEUE = 'uploadQueue';
  const STORE_META = 'meta';

  const DEFAULT_NOTES_META_PATH = 'notes_meta.json';
  const META_KEY_SNAPSHOT = 'vaultSnapshot';
  const META_KEY_DIRTY_PATHS = 'pendingMetaPaths';
  const META_KEY_DELETED_PATHS = 'pendingDeletedMetaPaths';
  const META_KEY_PENDING_FOLDERS = 'pendingFolders';
  const CONFLICT_MTIME_TOLERANCE_MS = 1000;

  let _dbPromise = null;
  let _flushPromise = null;

  function parseMtimeMs(val) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return Math.floor(val);
    }
    if (typeof val === 'string') {
      const s = val.trim();
      if (!s) return 0;
      if (/^\d+$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      }
      const parsed = Date.parse(s);
      return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
    }
    return 0;
  }

  function formatConflictTimestamp(date) {
    const d = date instanceof Date ? date : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return (
      String(d.getFullYear()) +
      pad(d.getMonth() + 1) +
      pad(d.getDate()) +
      '_' +
      pad(d.getHours()) +
      pad(d.getMinutes()) +
      pad(d.getSeconds())
    );
  }

  function buildConflictPath(relPath, date, suffixNum) {
    const key = normPath(relPath);
    if (!key) return '';
    const stamp = formatConflictTimestamp(date);
    const slash = key.lastIndexOf('/');
    const dir = slash === -1 ? '' : key.slice(0, slash);
    const fileName = slash === -1 ? key : key.slice(slash + 1);
    const dotMatch = fileName.match(/^(.*?)(\.[^./]+)$/);
    const stem = dotMatch ? (dotMatch[1] || 'document') : fileName;
    const ext = dotMatch ? dotMatch[2] : '.pdf';
    const seq = suffixNum && suffixNum > 1 ? `_${suffixNum}` : '';
    const conflictName = `${stem}_conflict_iPad_${stamp}${seq}${ext}`;
    return dir ? `${dir}/${conflictName}` : conflictName;
  }

  function normPath(relPath) {
    const raw = String(relPath || '').trim();
    if (!raw) return '';
    if (global.RefStudioCore && typeof global.RefStudioCore.normalizeRelPath === 'function') {
      return global.RefStudioCore.normalizeRelPath(raw);
    }
    return raw.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '').replace(/\/+/g, '/');
  }

  function normFolder(folderPath) {
    return normPath(folderPath).replace(/\/+$/, '');
  }

  function toArrayBuffer(data) {
    if (!data) return Promise.resolve(new ArrayBuffer(0));
    if (data instanceof ArrayBuffer) {
      return Promise.resolve(data.slice(0));
    }
    if (ArrayBuffer.isView(data)) {
      return Promise.resolve(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      );
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return data.arrayBuffer();
    }
    if (typeof data === 'string') {
      return Promise.resolve(new TextEncoder().encode(data).buffer);
    }
    return Promise.reject(new TypeError('OfflineStore: unsupported binary data type'));
  }

  function wrapReq(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
    });
  }

  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB is not available in this browser'));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(STORE_FILES)) {
          db.createObjectStore(STORE_FILES, { keyPath: 'relPath' });
        }
        if (!db.objectStoreNames.contains(STORE_QUEUE)) {
          db.createObjectStore(STORE_QUEUE, { keyPath: 'relPath' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          _dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        _dbPromise = null;
        reject(req.error || new Error('Failed to open OfflineDB'));
      };
    });
    return _dbPromise;
  }

  async function withStore(storeName, mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      let fnErr = null;
      tx.oncomplete = () => {
        if (fnErr) reject(fnErr);
        else resolve(result);
      };
      tx.onerror = () => reject(tx.error || fnErr || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || fnErr || new Error('IndexedDB transaction aborted'));
      try {
        Promise.resolve(fn(store, tx))
          .then((val) => { result = val; })
          .catch((err) => {
            fnErr = err;
            try { tx.abort(); } catch (_) {}
          });
      } catch (err) {
        fnErr = err;
        try { tx.abort(); } catch (_) {}
      }
    });
  }

  // ===== Meta helpers =====

  async function getMeta(key) {
    const row = await withStore(STORE_META, 'readonly', (s) => wrapReq(s.get(key)));
    return row ? row.value : undefined;
  }

  async function setMeta(key, value) {
    await withStore(STORE_META, 'readwrite', (s) => wrapReq(s.put({ key, value })));
  }

  async function deleteMeta(key) {
    await withStore(STORE_META, 'readwrite', (s) => wrapReq(s.delete(key)));
  }

  // ===== PDF Cache (STORE_FILES) =====

  async function putPdf(relPath, data, opts) {
    const key = normPath(relPath);
    if (!key) throw new Error('OfflineStore.putPdf: relPath is required');
    const options = opts || {};
    const bytes = await toArrayBuffer(data);
    let baseMtime = 0;
    if (options.baseMtime !== undefined && options.baseMtime !== null) {
      baseMtime = parseMtimeMs(options.baseMtime);
    } else if (options.preserveBaseMtime !== false) {
      const existing = await getPdf(key);
      if (existing && existing.baseMtime) {
        baseMtime = parseMtimeMs(existing.baseMtime);
      }
    }
    const record = {
      relPath: key,
      bytes,
      mimeType: options.mimeType || 'application/pdf',
      updatedAt: Number(options.updatedAt) || Date.now(),
      baseMtime,
      size: bytes.byteLength,
      source: options.source || 'cache'
    };
    await withStore(STORE_FILES, 'readwrite', (s) => wrapReq(s.put(record)));
    return {
      relPath: record.relPath,
      mimeType: record.mimeType,
      updatedAt: record.updatedAt,
      baseMtime: record.baseMtime,
      size: record.size,
      source: record.source
    };
  }

  async function getBaseMtime(relPath) {
    const row = await getPdf(relPath);
    return row ? parseMtimeMs(row.baseMtime) : 0;
  }

  async function setBaseMtime(relPath, mtime) {
    const key = normPath(relPath);
    if (!key) return false;
    const nextMtime = parseMtimeMs(mtime);
    const row = await getPdf(key);
    if (!row) return false;
    const nextRow = Object.assign({}, row, { baseMtime: nextMtime, updatedAt: Date.now() });
    await withStore(STORE_FILES, 'readwrite', (s) => wrapReq(s.put(nextRow)));
    return true;
  }

  async function getPdf(relPath) {
    const key = normPath(relPath);
    if (!key) return null;
    const row = await withStore(STORE_FILES, 'readonly', (s) => wrapReq(s.get(key)));
    return row || null;
  }

  async function getPdfBytes(relPath) {
    const row = await getPdf(relPath);
    return row && row.bytes ? new Uint8Array(row.bytes.slice(0)) : null;
  }

  async function hasPdf(relPath) {
    const key = normPath(relPath);
    if (!key) return false;
    const found = await withStore(STORE_FILES, 'readonly', (s) => wrapReq(s.getKey(key)));
    return found !== undefined;
  }

  async function deletePdf(relPath) {
    const key = normPath(relPath);
    if (!key) return;
    await withStore(STORE_FILES, 'readwrite', (s) => wrapReq(s.delete(key)));
  }

  async function getCachedKeys() {
    const keys = await withStore(STORE_FILES, 'readonly', (s) => wrapReq(s.getAllKeys()));
    return Array.isArray(keys) ? keys.map(String) : [];
  }

  async function listCachedEntries() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const entries = [];
      const tx = db.transaction(STORE_FILES, 'readonly');
      const store = tx.objectStore(STORE_FILES);
      const req = store.openCursor();
      req.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) {
          resolve(entries);
          return;
        }
        const v = cursor.value || {};
        entries.push({
          relPath: v.relPath,
          mimeType: v.mimeType || 'application/pdf',
          updatedAt: v.updatedAt || 0,
          baseMtime: parseMtimeMs(v.baseMtime),
          size: typeof v.size === 'number' ? v.size : (v.bytes ? v.bytes.byteLength : 0),
          source: v.source || 'cache'
        });
        cursor.continue();
      };
      req.onerror = () => reject(req.error || new Error('Failed to list cached entries'));
    });
  }

  async function deletePdfByPrefix(folderPrefix) {
    const prefix = normFolder(folderPrefix);
    if (!prefix) return 0;
    const keys = await getCachedKeys();
    const targets = keys.filter((k) => k === prefix || k.startsWith(prefix + '/'));
    if (targets.length === 0) return 0;
    await withStore(STORE_FILES, 'readwrite', (s) => {
      for (const k of targets) s.delete(k);
    });
    return targets.length;
  }

  async function movePdf(oldRelPath, newRelPath) {
    const oldKey = normPath(oldRelPath);
    const newKey = normPath(newRelPath);
    if (!oldKey || !newKey || oldKey === newKey) return false;
    const row = await getPdf(oldKey);
    if (!row) return false;
    const nextRow = Object.assign({}, row, { relPath: newKey, updatedAt: Date.now() });
    await withStore(STORE_FILES, 'readwrite', (s) => {
      s.put(nextRow);
      s.delete(oldKey);
    });
    return true;
  }

  async function movePdfByPrefix(oldPrefix, newPrefix) {
    const fromP = normFolder(oldPrefix);
    const toP = normFolder(newPrefix);
    if (!fromP || !toP || fromP === toP) return 0;
    const keys = await getCachedKeys();
    const targets = keys.filter((k) => k.startsWith(fromP + '/'));
    let moved = 0;
    for (const oldKey of targets) {
      const newKey = toP + oldKey.slice(fromP.length);
      if (await movePdf(oldKey, newKey)) moved++;
    }
    return moved;
  }

  // ===== Upload Queue (STORE_QUEUE) =====

  async function enqueueUpload(relPath, data, mimeType, opts) {
    const key = normPath(relPath);
    if (!key) throw new Error('OfflineStore.enqueueUpload: relPath is required');
    const options = opts || {};
    const bytes = await toArrayBuffer(data);
    let baseMtime = 0;
    if (options.baseMtime !== undefined && options.baseMtime !== null) {
      baseMtime = parseMtimeMs(options.baseMtime);
    }
    if (!baseMtime) {
      const existingQ = await getQueueItem(key);
      if (existingQ && existingQ.baseMtime) {
        baseMtime = parseMtimeMs(existingQ.baseMtime);
      }
    }
    if (!baseMtime) {
      const cached = await getPdf(key);
      if (cached && cached.baseMtime) {
        baseMtime = parseMtimeMs(cached.baseMtime);
      }
    }
    const item = {
      relPath: key,
      bytes,
      mimeType: mimeType || 'application/pdf',
      queuedAt: Date.now(),
      baseMtime,
      size: bytes.byteLength
    };
    await withStore(STORE_QUEUE, 'readwrite', (s) => wrapReq(s.put(item)));
    return {
      relPath: item.relPath,
      mimeType: item.mimeType,
      queuedAt: item.queuedAt,
      baseMtime: item.baseMtime,
      size: item.size
    };
  }

  async function getQueueItem(relPath) {
    const key = normPath(relPath);
    if (!key) return null;
    const row = await withStore(STORE_QUEUE, 'readonly', (s) => wrapReq(s.get(key)));
    return row || null;
  }

  async function getQueueKeys() {
    const keys = await withStore(STORE_QUEUE, 'readonly', (s) => wrapReq(s.getAllKeys()));
    return Array.isArray(keys) ? keys.map(String) : [];
  }

  async function getAllQueueItems() {
    const items = await withStore(STORE_QUEUE, 'readonly', (s) => wrapReq(s.getAll()));
    const list = Array.isArray(items) ? items : [];
    list.sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
    return list;
  }

  async function getQueueCount() {
    const count = await withStore(STORE_QUEUE, 'readonly', (s) => wrapReq(s.count()));
    return typeof count === 'number' ? count : 0;
  }

  async function removeQueueItem(relPath) {
    const key = normPath(relPath);
    if (!key) return;
    await withStore(STORE_QUEUE, 'readwrite', (s) => wrapReq(s.delete(key)));
  }

  async function moveQueueItem(oldRelPath, newRelPath) {
    const oldKey = normPath(oldRelPath);
    const newKey = normPath(newRelPath);
    if (!oldKey || !newKey || oldKey === newKey) return false;
    const row = await getQueueItem(oldKey);
    if (!row) return false;
    const nextRow = Object.assign({}, row, { relPath: newKey });
    await withStore(STORE_QUEUE, 'readwrite', (s) => {
      s.put(nextRow);
      s.delete(oldKey);
    });
    return true;
  }

  async function deleteQueueByPrefix(folderPrefix) {
    const prefix = normFolder(folderPrefix);
    if (!prefix) return 0;
    const keys = await getQueueKeys();
    const targets = keys.filter((k) => k === prefix || k.startsWith(prefix + '/'));
    if (targets.length === 0) return 0;
    await withStore(STORE_QUEUE, 'readwrite', (s) => {
      for (const k of targets) s.delete(k);
    });
    return targets.length;
  }

  // ===== Metadata Dirty Tracking & Deleted Paths =====

  async function markMetaDirtyPath(relPath) {
    const key = normPath(relPath);
    if (!key) return;
    const list = (await getMeta(META_KEY_DIRTY_PATHS)) || [];
    if (!list.includes(key)) {
      list.push(key);
      await setMeta(META_KEY_DIRTY_PATHS, list);
    }
    const deleted = (await getMeta(META_KEY_DELETED_PATHS)) || [];
    if (deleted.includes(key)) {
      await setMeta(META_KEY_DELETED_PATHS, deleted.filter((p) => p !== key));
    }
  }

  async function getPendingMetaPaths() {
    const list = await getMeta(META_KEY_DIRTY_PATHS);
    return Array.isArray(list) ? list : [];
  }

  async function clearPendingMetaPaths() {
    await setMeta(META_KEY_DIRTY_PATHS, []);
  }

  async function markMetaDeletedPath(relPath) {
    const key = normPath(relPath);
    if (!key) return;
    const deleted = (await getMeta(META_KEY_DELETED_PATHS)) || [];
    if (!deleted.includes(key)) {
      deleted.push(key);
      await setMeta(META_KEY_DELETED_PATHS, deleted);
    }
    const dirty = (await getMeta(META_KEY_DIRTY_PATHS)) || [];
    if (dirty.includes(key)) {
      await setMeta(META_KEY_DIRTY_PATHS, dirty.filter((p) => p !== key));
    }
  }

  async function getPendingDeletedMetaPaths() {
    const list = await getMeta(META_KEY_DELETED_PATHS);
    return Array.isArray(list) ? list : [];
  }

  async function clearPendingDeletedMetaPaths() {
    await setMeta(META_KEY_DELETED_PATHS, []);
  }

  // ===== Pending Folders (offline mkdir) =====

  async function getPendingFolders() {
    const val = await getMeta(META_KEY_PENDING_FOLDERS);
    if (!val || typeof val !== 'object') {
      return { ink: [], imported: [] };
    }
    return {
      ink: Array.isArray(val.ink) ? val.ink.slice() : [],
      imported: Array.isArray(val.imported) ? val.imported.slice() : []
    };
  }

  async function addPendingFolder(rootKind, subPath) {
    const kind = rootKind === 'imported' ? 'imported' : 'ink';
    const clean = normFolder(subPath);
    if (!clean) return;
    const current = await getPendingFolders();
    if (!current[kind].includes(clean)) {
      current[kind].push(clean);
      await setMeta(META_KEY_PENDING_FOLDERS, current);
    }
  }

  async function removePendingFolder(rootKind, subPath) {
    const kind = rootKind === 'imported' ? 'imported' : 'ink';
    const clean = normFolder(subPath);
    if (!clean) return;
    const current = await getPendingFolders();
    const next = current[kind].filter((p) => p !== clean && !p.startsWith(clean + '/'));
    if (next.length !== current[kind].length) {
      current[kind] = next;
      await setMeta(META_KEY_PENDING_FOLDERS, current);
    }
  }

  async function clearPendingFolders() {
    await setMeta(META_KEY_PENDING_FOLDERS, { ink: [], imported: [] });
  }

  // ===== Vault Snapshot =====

  async function saveAppSnapshot(appState) {
    if (!appState || typeof appState !== 'object') return;
    const snapshot = {
      savedAt: Date.now(),
      papers: Array.isArray(appState.papers) ? appState.papers : [],
      allInkFiles: Array.isArray(appState.allInkFiles) ? appState.allInkFiles : [],
      inkFolders: Array.isArray(appState.inkFolders) ? appState.inkFolders : [],
      allImportedFiles: Array.isArray(appState.allImportedFiles) ? appState.allImportedFiles : [],
      importedFolders: Array.isArray(appState.importedFolders) ? appState.importedFolders : [],
      notesMeta: appState.notesMeta || { version: 1, notes: {} },
      masterBibRel: appState.masterBibRel || ''
    };
    await setMeta(META_KEY_SNAPSHOT, snapshot);
    return snapshot.savedAt;
  }

  async function loadAppSnapshot() {
    return (await getMeta(META_KEY_SNAPSHOT)) || null;
  }

  // ===== Stats & Cleanup =====

  async function getCacheStats() {
    const [entries, queueItems, dirtyPaths, deletedPaths, pendingFolders] = await Promise.all([
      listCachedEntries(),
      getAllQueueItems(),
      getPendingMetaPaths(),
      getPendingDeletedMetaPaths(),
      getPendingFolders()
    ]);
    const totalBytes = entries.reduce((sum, e) => sum + (e.size || 0), 0);
    const queueBytes = queueItems.reduce((sum, q) => sum + (q.size || 0), 0);
    return {
      fileCount: entries.length,
      totalBytes,
      queueCount: queueItems.length,
      queueBytes,
      pendingMetaCount: dirtyPaths.length + deletedPaths.length,
      pendingFolderCount: pendingFolders.ink.length + pendingFolders.imported.length
    };
  }

  async function clearCachedFiles() {
    await withStore(STORE_FILES, 'readwrite', (s) => wrapReq(s.clear()));
  }

  async function clearAllData(opts) {
    const options = opts || {};
    const stats = await getCacheStats();
    if (!options.force && (stats.queueCount > 0 || stats.pendingMetaCount > 0)) {
      throw new Error('未同期データがあるため全消去を中止しました。先にオンラインで同期してください。');
    }
    await withStore(STORE_FILES, 'readwrite', (s) => wrapReq(s.clear()));
    await withStore(STORE_QUEUE, 'readwrite', (s) => wrapReq(s.clear()));
    await withStore(STORE_META, 'readwrite', (s) => wrapReq(s.clear()));
  }

  async function getStorageEstimate() {
    if (global.navigator && global.navigator.storage && global.navigator.storage.estimate) {
      try {
        return await global.navigator.storage.estimate();
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  async function requestPersistence() {
    if (global.navigator && global.navigator.storage && global.navigator.storage.persist) {
      try {
        return await global.navigator.storage.persist();
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  // ===== Drive Sync Merge & Conflict Avoidance Helpers (v4.6) =====

  async function downloadRemoteTextSafe(DriveSync, relPath) {
    if (!DriveSync) return null;
    if (typeof DriveSync.downloadTextByPath === 'function') {
      return await DriveSync.downloadTextByPath(relPath);
    }
    if (typeof DriveSync.findFileIdByPathNoCreate === 'function' && typeof DriveSync.downloadTextById === 'function') {
      const fid = await DriveSync.findFileIdByPathNoCreate(relPath);
      if (!fid) return null;
      return await DriveSync.downloadTextById(fid);
    }
    if (typeof DriveSync.downloadArrayBufferByPath === 'function') {
      const buf = await DriveSync.downloadArrayBufferByPath(relPath);
      if (!buf) return null;
      return new TextDecoder('utf-8').decode(new Uint8Array(buf));
    }
    return null;
  }

  async function syncNotesMetaMerged(appState, DriveSync, Core, opts) {
    const options = opts || {};
    const metaRelPath = options.metaRelPath || DEFAULT_NOTES_META_PATH;
    const dirtyPaths = await getPendingMetaPaths();
    const deletedPaths = await getPendingDeletedMetaPaths();

    if (dirtyPaths.length === 0 && deletedPaths.length === 0) {
      return { merged: false, updatedCount: 0, deletedCount: 0 };
    }
    if (!DriveSync || typeof DriveSync.isSignedIn !== 'function' || !DriveSync.isSignedIn()) {
      return { merged: false, updatedCount: 0, deletedCount: 0 };
    }

    let remoteMeta = { version: 1, notes: {} };
    try {
      const remoteText = await downloadRemoteTextSafe(DriveSync, metaRelPath);
      if (remoteText) {
        remoteMeta = Core && typeof Core.parseNotesMeta === 'function'
          ? Core.parseNotesMeta(remoteText)
          : JSON.parse(remoteText);
      }
    } catch (_) {
      remoteMeta = { version: 1, notes: {} };
    }

    const mergedNotes = Object.assign({}, (remoteMeta && remoteMeta.notes) || {});
    let updatedCount = 0;
    let deletedCount = 0;

    for (const delPath of deletedPaths) {
      if (Object.prototype.hasOwnProperty.call(mergedNotes, delPath)) {
        delete mergedNotes[delPath];
        deletedCount++;
      }
    }

    const localNotes = (appState && appState.notesMeta && appState.notesMeta.notes) || {};
    for (const p of dirtyPaths) {
      const localEntry = localNotes[p];
      const remoteEntry = mergedNotes[p];
      if (!localEntry) continue;
      const localTs = Number(localEntry.updatedAt) || 0;
      const remoteTs = remoteEntry ? (Number(remoteEntry.updatedAt) || 0) : -1;
      if (!remoteEntry || localTs >= remoteTs) {
        mergedNotes[p] = localEntry;
        updatedCount++;
      }
    }

    const nextMeta = { version: 1, notes: mergedNotes };
    const serialized = Core && typeof Core.serializeNotesMeta === 'function'
      ? Core.serializeNotesMeta(nextMeta)
      : JSON.stringify(nextMeta, null, 2);

    await DriveSync.uploadFileByPath(metaRelPath, serialized, 'application/json');

    if (appState) {
      appState.notesMeta = nextMeta;
      await saveAppSnapshot(appState);
    }
    await clearPendingMetaPaths();
    await clearPendingDeletedMetaPaths();

    return { merged: true, updatedCount, deletedCount };
  }

  async function getRemoteFileMetaSafe(DriveSync, relPath) {
    const key = normPath(relPath);
    if (!DriveSync || !key) return null;
    if (typeof DriveSync.getFileMetaByPathNoCreate === 'function') {
      const m = await DriveSync.getFileMetaByPathNoCreate(key);
      if (!m) return null;
      return {
        id: m.id || '',
        name: m.name || '',
        size: Number(m.size) || 0,
        modifiedTime: m.modifiedTime || '',
        mtime: parseMtimeMs(m.mtime || m.modifiedTime)
      };
    }
    if (typeof DriveSync.findFileIdByPathNoCreate === 'function' && typeof DriveSync.apiFetch === 'function') {
      const fid = await DriveSync.findFileIdByPathNoCreate(key);
      if (!fid) return null;
      try {
        const resp = await DriveSync.apiFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}?supportsAllDrives=true&fields=id,name,size,modifiedTime,trashed`
        );
        const meta = await resp.json();
        if (!meta || meta.trashed) return null;
        return {
          id: meta.id || fid,
          name: meta.name || '',
          size: Number(meta.size) || 0,
          modifiedTime: meta.modifiedTime || '',
          mtime: parseMtimeMs(meta.modifiedTime)
        };
      } catch (err) {
        if (err && err.status === 404) return null;
        throw err;
      }
    }
    return null;
  }

  async function resolveUniqueConflictPath(DriveSync, relPath, date) {
    const baseDate = date instanceof Date ? date : new Date();
    for (let seq = 1; seq <= 20; seq++) {
      const candidate = buildConflictPath(relPath, baseDate, seq);
      const exists = await getRemoteFileMetaSafe(DriveSync, candidate);
      if (!exists) return candidate;
    }
    const msDate = new Date(baseDate.getTime());
    const fallback = buildConflictPath(relPath, msDate, msDate.getMilliseconds() + 100);
    return fallback;
  }

  async function uploadPdfWithConflictCheck(DriveSync, relPath, data, mimeType, opts) {
    const key = normPath(relPath);
    if (!key) throw new Error('OfflineStore.uploadPdfWithConflictCheck: relPath is required');
    if (!DriveSync || typeof DriveSync.uploadFileByPath !== 'function') {
      throw new Error('DriveSync.uploadFileByPath is not available');
    }
    const options = opts || {};
    const mime = mimeType || 'application/pdf';
    const bytes = await toArrayBuffer(data);
    const toleranceMs = Number.isFinite(options.toleranceMs)
      ? Math.max(0, options.toleranceMs)
      : CONFLICT_MTIME_TOLERANCE_MS;

    let baseMtime = 0;
    if (options.baseMtime !== undefined && options.baseMtime !== null) {
      baseMtime = parseMtimeMs(options.baseMtime);
    }
    if (!baseMtime) {
      const qItem = await getQueueItem(key);
      if (qItem && qItem.baseMtime) baseMtime = parseMtimeMs(qItem.baseMtime);
    }
    if (!baseMtime) {
      const cached = await getPdf(key);
      if (cached && cached.baseMtime) baseMtime = parseMtimeMs(cached.baseMtime);
    }

    let remoteMeta = null;
    if (!options.skipConflictCheck && baseMtime > 0) {
      remoteMeta = await getRemoteFileMetaSafe(DriveSync, key);
    }

    const hasConflict = Boolean(
      !options.skipConflictCheck &&
      baseMtime > 0 &&
      remoteMeta &&
      remoteMeta.mtime > 0 &&
      remoteMeta.mtime > baseMtime + toleranceMs
    );

    if (hasConflict) {
      const conflictPath = await resolveUniqueConflictPath(DriveSync, key, options.now || new Date());
      const uploaded = await DriveSync.uploadFileByPath(conflictPath, bytes.slice(0), mime);
      const savedMtime = parseMtimeMs(uploaded && uploaded.modifiedTime) || Date.now();
      await putPdf(conflictPath, bytes.slice(0), {
        mimeType: mime,
        updatedAt: Date.now(),
        baseMtime: savedMtime,
        source: 'conflict'
      });
      if (typeof options.onConflict === 'function') {
        try {
          options.onConflict({
            originalPath: key,
            savedPath: conflictPath,
            baseMtime,
            remoteMtime: remoteMeta.mtime,
            savedMtime
          });
        } catch (_) {}
      }
      return {
        conflict: true,
        originalPath: key,
        savedPath: conflictPath,
        baseMtime,
        remoteMtime: remoteMeta.mtime,
        savedMtime,
        size: bytes.byteLength,
        uploadResult: uploaded
      };
    }

    const uploaded = await DriveSync.uploadFileByPath(key, bytes.slice(0), mime);
    const uploadedMtime = parseMtimeMs(uploaded && uploaded.modifiedTime) || Date.now();
    await putPdf(key, bytes.slice(0), {
      mimeType: mime,
      updatedAt: Date.now(),
      baseMtime: uploadedMtime,
      source: 'cache'
    });
    return {
      conflict: false,
      originalPath: key,
      savedPath: key,
      prevBaseMtime: baseMtime,
      baseMtime: uploadedMtime,
      savedMtime: uploadedMtime,
      size: bytes.byteLength,
      uploadResult: uploaded
    };
  }

  function registerConflictFileInAppState(appState, conflictPath, size, mtime) {
    if (!appState || !conflictPath) return;
    const norm = normPath(conflictPath);
    const importedRoot = normFolder(appState.importedRootDir || '05_Imported_PDFs');
    const inkRoot = '03_Handwritten_Notes';
    const fileName = norm.slice(norm.lastIndexOf('/') + 1);
    const makeRec = (rootDir) => {
      const prefix = rootDir + '/';
      const subRel = norm.startsWith(prefix) ? norm.slice(prefix.length) : norm;
      const lastSlash = subRel.lastIndexOf('/');
      const folder = lastSlash === -1 ? '' : subRel.slice(0, lastSlash);
      return {
        name: fileName,
        relPath: norm,
        folder,
        size: Number(size) || 0,
        mtime: parseMtimeMs(mtime) || Date.now(),
        offlinePending: false
      };
    };

    const upsert = (arr, rootDir) => {
      if (!Array.isArray(arr)) return;
      const rec = makeRec(rootDir);
      const idx = arr.findIndex((f) => normPath(f.relPath) === norm);
      if (idx >= 0) arr[idx] = Object.assign({}, arr[idx], rec);
      else arr.unshift(rec);
    };

    if (norm.startsWith(inkRoot + '/')) {
      upsert(appState.allInkFiles, inkRoot);
    } else if (importedRoot && norm.startsWith(importedRoot + '/')) {
      upsert(appState.allImportedFiles, importedRoot);
    }
  }

  async function flushQueue(appState, DriveSync, Core, opts) {
    if (_flushPromise) return _flushPromise;
    _flushPromise = (async () => {
      const options = opts || {};
      if (global.navigator && global.navigator.onLine === false) {
        return { uploaded: 0, conflicts: [], conflictCount: 0, failed: [], remaining: await getQueueCount(), metaMerged: false, foldersCreated: 0 };
      }
      if (!DriveSync || typeof DriveSync.isSignedIn !== 'function' || !DriveSync.isSignedIn()) {
        return { uploaded: 0, conflicts: [], conflictCount: 0, failed: [], remaining: await getQueueCount(), metaMerged: false, foldersCreated: 0 };
      }

      let foldersCreated = 0;
      const failed = [];
      if (typeof DriveSync.ensureFolderPath === 'function') {
        const pendingFolders = await getPendingFolders();
        const impRoot = (appState && appState.importedRootDir) || (DriveSync && DriveSync.importedRootDir) || '05_Imported_PDFs';
        for (const sub of pendingFolders.ink) {
          try {
            await DriveSync.ensureFolderPath(`03_Handwritten_Notes/${sub}`);
            await removePendingFolder('ink', sub);
            foldersCreated++;
          } catch (err) {
            failed.push({ relPath: `03_Handwritten_Notes/${sub}`, error: String((err && err.message) || err) });
          }
        }
        for (const sub of pendingFolders.imported) {
          try {
            await DriveSync.ensureFolderPath(`${impRoot}/${sub}`);
            await removePendingFolder('imported', sub);
            foldersCreated++;
          } catch (err) {
            failed.push({ relPath: `${impRoot}/${sub}`, error: String((err && err.message) || err) });
          }
        }
      }

      const items = await getAllQueueItems();
      let uploaded = 0;
      const conflicts = [];

      for (const item of items) {
        try {
          const res = await uploadPdfWithConflictCheck(
            DriveSync,
            item.relPath,
            item.bytes,
            item.mimeType || 'application/pdf',
            {
              baseMtime: item.baseMtime,
              toleranceMs: options.toleranceMs
            }
          );
          await removeQueueItem(item.relPath);
          if (appState) {
            const updateRec = (arr) => {
              if (!Array.isArray(arr)) return;
              const rec = arr.find((f) => normPath(f.relPath) === item.relPath);
              if (!rec) return;
              rec.offlinePending = false;
              if (res.conflict) {
                if (res.remoteMtime) rec.mtime = res.remoteMtime;
              } else {
                rec.size = res.size;
                rec.mtime = res.savedMtime;
              }
            };
            updateRec(appState.allInkFiles);
            updateRec(appState.allImportedFiles);
          }
          if (res.conflict) {
            conflicts.push({
              originalPath: res.originalPath,
              savedPath: res.savedPath,
              baseMtime: res.baseMtime,
              remoteMtime: res.remoteMtime,
              savedMtime: res.savedMtime,
              size: res.size
            });
            registerConflictFileInAppState(appState, res.savedPath, res.size, res.savedMtime);
          } else {
            uploaded++;
          }
        } catch (err) {
          failed.push({ relPath: item.relPath, error: String((err && err.message) || err) });
        }
      }

      let metaResult = { merged: false, updatedCount: 0, deletedCount: 0 };
      try {
        metaResult = await syncNotesMetaMerged(appState, DriveSync, Core, {
          metaRelPath: options.metaRelPath || DEFAULT_NOTES_META_PATH
        });
      } catch (err) {
        failed.push({ relPath: options.metaRelPath || DEFAULT_NOTES_META_PATH, error: String((err && err.message) || err) });
      }

      if (appState && (uploaded > 0 || conflicts.length > 0 || metaResult.merged || foldersCreated > 0)) {
        await saveAppSnapshot(appState);
      }

      return {
        uploaded,
        conflicts,
        conflictCount: conflicts.length,
        failed,
        remaining: await getQueueCount(),
        metaMerged: metaResult.merged,
        foldersCreated
      };
    })();
    try {
      return await _flushPromise;
    } finally {
      _flushPromise = null;
    }
  }

  global.OfflineStore = {
    DB_NAME,
    DB_VERSION,
    STORE_FILES,
    STORE_QUEUE,
    STORE_META,
    DEFAULT_NOTES_META_PATH,
    CONFLICT_MTIME_TOLERANCE_MS,
    openDB,
    // Time & conflict helpers
    parseMtimeMs,
    formatConflictTimestamp,
    buildConflictPath,
    getBaseMtime,
    setBaseMtime,
    // PDF cache
    putPdf,
    getPdf,
    getPdfBytes,
    hasPdf,
    deletePdf,
    deletePdfByPrefix,
    movePdf,
    movePdfByPrefix,
    getCachedKeys,
    listCachedEntries,
    // Upload queue
    enqueueUpload,
    getQueueItem,
    getQueueKeys,
    getAllQueueItems,
    getQueueCount,
    removeQueueItem,
    moveQueueItem,
    deleteQueueByPrefix,
    // Meta dirty / deleted tracking
    markMetaDirtyPath,
    getPendingMetaPaths,
    clearPendingMetaPaths,
    markMetaDeletedPath,
    getPendingDeletedMetaPaths,
    clearPendingDeletedMetaPaths,
    // Pending folders
    getPendingFolders,
    addPendingFolder,
    removePendingFolder,
    clearPendingFolders,
    // Snapshot
    saveAppSnapshot,
    loadAppSnapshot,
    // Stats & cleanup
    getCacheStats,
    clearCachedFiles,
    clearAllData,
    getStorageEstimate,
    requestPersistence,
    // Sync & conflict-safe upload helpers
    getRemoteFileMetaSafe,
    uploadPdfWithConflictCheck,
    registerConflictFileInAppState,
    syncNotesMetaMerged,
    flushQueue
  };
})(typeof self !== 'undefined' ? self : this);
