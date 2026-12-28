// =========================================================================
// ReferenceStudio v4.6 - Google Drive API v3 同期モジュール (iPad / Web 版)
// PC版と同じ 01_Original_PDFs/__reference.bib + my_library.bib + notes_meta.json 構成に対応
// =========================================================================
(function (global) {
  'use strict';

  const SCOPE = 'https://www.googleapis.com/auth/drive';
  const LS_CLIENT_ID = 'refstudio_v3_google_client_id';
  const LS_ROOT_NAME = 'refstudio_v3_drive_root_name';
  const LS_MASTER_BIB = 'refstudio_v3_master_bib_name';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';

  function getDefaultClientId() {
    const cfg = global.REFSTUDIO_CONFIG || {};
    return (cfg.GOOGLE_CLIENT_ID || '').trim() || (localStorage.getItem(LS_CLIENT_ID) || '').trim();
  }

  function getDefaultRootFolder() {
    const cfg = global.REFSTUDIO_CONFIG || {};
    return (localStorage.getItem(LS_ROOT_NAME) || '').trim() || (cfg.DRIVE_ROOT_FOLDER || 'ReferenceStudio').trim();
  }

  function getDefaultMasterBib() {
    const cfg = global.REFSTUDIO_CONFIG || {};
    return (localStorage.getItem(LS_MASTER_BIB) || '').trim() || (cfg.MASTER_BIB_NAME || '__reference.bib').trim();
  }

  function getDefaultImportedRoot() {
    const cfg = global.REFSTUDIO_CONFIG || {};
    return String(cfg.IMPORTED_PDFS_DIR || '05_Imported_PDFs')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '') || '05_Imported_PDFs';
  }

  const DriveSync = {
    accessToken: '',
    tokenExpiry: 0,
    tokenClient: null,
    clientId: getDefaultClientId(),
    rootFolderName: getDefaultRootFolder(),
    masterBibName: getDefaultMasterBib(),
    importedRootDir: getDefaultImportedRoot(),
    rootFolderId: '',
    folderIdCache: new Map(),
    fileIdCache: new Map(),

    setSettings(clientId, rootFolderName, masterBibName) {
      if (typeof clientId === 'string') {
        this.clientId = clientId.trim();
        localStorage.setItem(LS_CLIENT_ID, this.clientId);
      }
      if (typeof rootFolderName === 'string' && rootFolderName.trim()) {
        this.rootFolderName = rootFolderName.trim();
        localStorage.setItem(LS_ROOT_NAME, this.rootFolderName);
      }
      if (typeof masterBibName === 'string' && masterBibName.trim()) {
        this.masterBibName = masterBibName.trim();
        localStorage.setItem(LS_MASTER_BIB, this.masterBibName);
      }
      this.tokenClient = null;
      this.rootFolderId = '';
      this.folderIdCache.clear();
      this.fileIdCache.clear();
    },

    isSignedIn() {
      return Boolean(this.accessToken && Date.now() < this.tokenExpiry - 30000);
    },

    initTokenClientIfReady() {
      if (this.tokenClient || !this.clientId) return Boolean(this.tokenClient);
      if (global.google && global.google.accounts && global.google.accounts.oauth2) {
        this.tokenClient = global.google.accounts.oauth2.initTokenClient({
          client_id: this.clientId,
          scope: SCOPE,
          callback: () => {}
        });
        return true;
      }
      return false;
    },

    signIn(interactive = true) {
      if (!this.clientId) {
        return Promise.reject(new Error('Google OAuth Client ID が設定されていません。右上の ⚙ 設定または config.js に入力してください。'));
      }
      if (!global.google || !global.google.accounts || !global.google.accounts.oauth2) {
        return Promise.reject(new Error('Google 認証スクリプトの読み込みが完了していません。数秒待ってからもう一度お試しください。'));
      }
      return new Promise((resolve, reject) => {
        try {
          if (!this.tokenClient) {
            this.tokenClient = global.google.accounts.oauth2.initTokenClient({
              client_id: this.clientId,
              scope: SCOPE,
              callback: () => {}
            });
          }
          this.tokenClient.callback = (resp) => {
            if (resp && resp.error) {
              reject(new Error('Google 認証エラー: ' + (resp.error_description || resp.error)));
              return;
            }
            this.accessToken = resp.access_token;
            this.tokenExpiry = Date.now() + (Number(resp.expires_in) || 3500) * 1000;
            resolve(this.accessToken);
          };
          this.tokenClient.error_callback = (err) => {
            reject(new Error('Google ログイン画面が開けませんでした（ポップアップ設定を確認してください）: ' + (err && err.type ? err.type : 'unknown')));
          };
          this.tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
        } catch (err) {
          reject(err);
        }
      });
    },

    signOut() {
      if (this.accessToken && global.google && global.google.accounts && global.google.accounts.oauth2) {
        try { global.google.accounts.oauth2.revoke(this.accessToken, () => {}); } catch (_) {}
      }
      this.accessToken = '';
      this.tokenExpiry = 0;
      this.rootFolderId = '';
      this.folderIdCache.clear();
      this.fileIdCache.clear();
    },

    async ensureToken() {
      if (this.isSignedIn()) return this.accessToken;
      return await this.signIn(true);
    },

    async apiFetch(url, options = {}) {
      const token = await this.ensureToken();
      const headers = Object.assign({ Authorization: 'Bearer ' + token }, options.headers || {});
      const resp = await fetch(url, Object.assign({}, options, { headers }));
      if (resp.status === 401) {
        this.accessToken = '';
        const token2 = await this.signIn(true);
        headers.Authorization = 'Bearer ' + token2;
        const resp2 = await fetch(url, Object.assign({}, options, { headers }));
        if (!resp2.ok) {
          const err = new Error(`Drive API HTTP ${resp2.status}: ${await resp2.text()}`);
          err.status = resp2.status;
          throw err;
        }
        return resp2;
      }
      if (!resp.ok) {
        const err = new Error(`Drive API HTTP ${resp.status}: ${await resp.text()}`);
        err.status = resp.status;
        throw err;
      }
      return resp;
    },

    async listQuery(q, fields = 'nextPageToken, files(id, name, mimeType, size, modifiedTime, parents)') {
      const files = [];
      let pageToken = '';
      do {
        const params = new URLSearchParams({
          q, spaces: 'drive', pageSize: '1000', fields,
          includeItemsFromAllDrives: 'true', supportsAllDrives: 'true'
        });
        if (pageToken) params.set('pageToken', pageToken);
        const resp = await this.apiFetch('https://www.googleapis.com/drive/v3/files?' + params.toString());
        const data = await resp.json();
        if (Array.isArray(data.files)) files.push(...data.files);
        pageToken = data.nextPageToken || '';
      } while (pageToken);
      return files;
    },

    escapeQ(str) { return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'"); },

    async ensureRootFolder() {
      if (this.rootFolderId) return this.rootFolderId;
      const escaped = this.escapeQ(this.rootFolderName);
      // まずマイドライブ直下を優先検索し、見つからなければ全体から検索
      let hits = await this.listQuery(`'root' in parents and name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
      if (hits.length === 0) {
        hits = await this.listQuery(`name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
      }
      if (hits.length === 0) {
        throw new Error(`Google Drive に「${this.rootFolderName}」フォルダが見つかりません。設定のフォルダ名を確認してください。`);
      }
      this.rootFolderId = hits[0].id;
      this.folderIdCache.set('', this.rootFolderId);
      return this.rootFolderId;
    },

    async ensureFolderPath(relFolderPath) {
      const rootId = await this.ensureRootFolder();
      const clean = String(relFolderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!clean) return rootId;
      if (this.folderIdCache.has(clean)) return this.folderIdCache.get(clean);
      const parts = clean.split('/').filter(Boolean);
      let parentId = rootId;
      let acc = '';
      for (const part of parts) {
        acc = acc ? (acc + '/' + part) : part;
        if (this.folderIdCache.has(acc)) {
          parentId = this.folderIdCache.get(acc);
          continue;
        }
        const q = `'${parentId}' in parents and name='${this.escapeQ(part)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
        const hits = await this.listQuery(q);
        if (hits.length > 0) {
          parentId = hits[0].id;
        } else {
          const resp = await this.apiFetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: part, mimeType: FOLDER_MIME, parents: [parentId] })
          });
          const created = await resp.json();
          parentId = created.id;
        }
        this.folderIdCache.set(acc, parentId);
      }
      return parentId;
    },

    async listChildren(folderId) {
      return await this.listQuery(`'${folderId}' in parents and trashed=false`);
    },

    async downloadTextById(fileId) {
      const resp = await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
      return await resp.text();
    },

    async downloadArrayBufferById(fileId) {
      const resp = await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
      return await resp.arrayBuffer();
    },

    async downloadTextByPath(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!norm) return '';
      const cachedId = this.fileIdCache.get(norm);
      if (cachedId) {
        try {
          return await this.downloadTextById(cachedId);
        } catch (err) {
          if (err && err.status === 404) {
            this.fileIdCache.delete(norm);
          } else {
            throw err;
          }
        }
      }
      const fileId = await this.findFileIdByPathNoCreate(norm);
      if (!fileId) return '';
      return await this.downloadTextById(fileId);
    },

    async getFileMetaByPathNoCreate(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!norm) return null;
      const expectedName = norm.slice(norm.lastIndexOf('/') + 1);
      const fetchMeta = async (id) => {
        const resp = await this.apiFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime,trashed`
        );
        const meta = await resp.json();
        if (!meta || meta.trashed || (expectedName && meta.name && meta.name !== expectedName)) {
          return null;
        }
        return {
          id: meta.id,
          name: meta.name || expectedName,
          mimeType: meta.mimeType || '',
          size: Number(meta.size) || 0,
          modifiedTime: meta.modifiedTime || '',
          mtime: meta.modifiedTime ? (Date.parse(meta.modifiedTime) || 0) : 0
        };
      };

      const cachedId = this.fileIdCache.get(norm);
      if (cachedId) {
        try {
          const m = await fetchMeta(cachedId);
          if (m) return m;
          this.fileIdCache.delete(norm);
        } catch (err) {
          if (err && err.status === 404) {
            this.fileIdCache.delete(norm);
          } else {
            throw err;
          }
        }
      }

      const fileId = await this.findFileIdByPathNoCreate(norm);
      if (!fileId) return null;
      try {
        const m = await fetchMeta(fileId);
        if (!m) {
          this.fileIdCache.delete(norm);
          return null;
        }
        return m;
      } catch (err) {
        if (err && err.status === 404) {
          this.fileIdCache.delete(norm);
          return null;
        }
        throw err;
      }
    },

    async downloadArrayBufferByPath(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      const cachedId = this.fileIdCache.get(norm);
      if (cachedId) {
        try {
          return await this.downloadArrayBufferById(cachedId);
        } catch (err) {
          if (err && err.status === 404) {
            this.fileIdCache.delete(norm);
          } else {
            throw err;
          }
        }
      }
      const fileId = await this.findFileIdByPath(norm);
      if (!fileId) throw new Error('ファイルが見つかりません: ' + norm);
      return await this.downloadArrayBufferById(fileId);
    },

    async findFileIdByPath(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (this.fileIdCache.has(norm)) return this.fileIdCache.get(norm);
      const idx = norm.lastIndexOf('/');
      const dir = idx === -1 ? '' : norm.slice(0, idx);
      const name = idx === -1 ? norm : norm.slice(idx + 1);
      const parentId = await this.ensureFolderPath(dir);
      const q = `'${parentId}' in parents and name='${this.escapeQ(name)}' and trashed=false`;
      const hits = await this.listQuery(q);
      if (hits.length === 0) return '';
      this.fileIdCache.set(norm, hits[0].id);
      return hits[0].id;
    },

    async findFileIdByPathNoCreate(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!norm) return '';
      if (this.fileIdCache.has(norm)) return this.fileIdCache.get(norm);
      const parts = norm.split('/').filter(Boolean);
      const fileName = parts.pop();
      if (!fileName) return '';

      let parentId = this.rootFolderId || '';
      if (!parentId) {
        const escaped = this.escapeQ(this.rootFolderName);
        let rootHits = await this.listQuery(`'root' in parents and name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
        if (rootHits.length === 0) {
          rootHits = await this.listQuery(`name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
        }
        if (rootHits.length === 0) return '';
        parentId = rootHits[0].id;
        this.rootFolderId = parentId;
        this.folderIdCache.set('', parentId);
      }

      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        if (this.folderIdCache.has(acc)) {
          parentId = this.folderIdCache.get(acc);
          continue;
        }
        const q = `'${parentId}' in parents and name='${this.escapeQ(part)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
        const hits = await this.listQuery(q);
        if (hits.length === 0) return '';
        parentId = hits[0].id;
        this.folderIdCache.set(acc, parentId);
      }

      const qFile = `'${parentId}' in parents and name='${this.escapeQ(fileName)}' and trashed=false`;
      const fileHits = await this.listQuery(qFile);
      if (fileHits.length === 0) return '';
      this.fileIdCache.set(norm, fileHits[0].id);
      return fileHits[0].id;
    },

    async _findRootFolderIdNoCreate() {
      if (this.rootFolderId) return this.rootFolderId;
      const escaped = this.escapeQ(this.rootFolderName);
      let rootHits = await this.listQuery(`'root' in parents and name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
      if (rootHits.length === 0) {
        rootHits = await this.listQuery(`name='${escaped}' and mimeType='${FOLDER_MIME}' and trashed=false`);
      }
      if (rootHits.length === 0) return '';
      this.rootFolderId = rootHits[0].id;
      this.folderIdCache.set('', this.rootFolderId);
      return this.rootFolderId;
    },

    async findFolderIdByPathNoCreate(relFolderPath) {
      const norm = String(relFolderPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      const rootId = await this._findRootFolderIdNoCreate();
      if (!rootId) return '';
      if (!norm) return rootId;
      if (this.folderIdCache.has(norm)) return this.folderIdCache.get(norm);
      const parts = norm.split('/').filter(Boolean);
      let parentId = rootId;
      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        if (this.folderIdCache.has(acc)) {
          parentId = this.folderIdCache.get(acc);
          continue;
        }
        const q = `'${parentId}' in parents and name='${this.escapeQ(part)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
        const hits = await this.listQuery(q);
        if (hits.length === 0) return '';
        parentId = hits[0].id;
        this.folderIdCache.set(acc, parentId);
      }
      return parentId;
    },

    async trashFileByPath(relPath, fileIdHint) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!norm) throw new Error('削除対象パスが空です');
      const triedIds = new Set();
      let fileId = (fileIdHint && String(fileIdHint).trim()) || this.fileIdCache.get(norm) || '';
      if (!fileId) fileId = await this.findFileIdByPathNoCreate(norm);
      if (!fileId) {
        this.fileIdCache.delete(norm);
        return { trashed: true, alreadyGone: true, path: norm, fileId: '' };
      }

      const doPatch = async (id) => {
        await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name,trashed`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trashed: true })
        });
      };

      try {
        triedIds.add(fileId);
        await doPatch(fileId);
      } catch (err) {
        if (err && err.status === 404) {
          this.fileIdCache.delete(norm);
          const freshId = await this.findFileIdByPathNoCreate(norm);
          if (freshId && !triedIds.has(freshId)) {
            try {
              await doPatch(freshId);
              this.fileIdCache.delete(norm);
              return { trashed: true, alreadyGone: false, path: norm, fileId: freshId };
            } catch (err2) {
              if (err2 && err2.status === 404) {
                this.fileIdCache.delete(norm);
                return { trashed: true, alreadyGone: true, path: norm, fileId: '' };
              }
              throw err2;
            }
          }
          return { trashed: true, alreadyGone: true, path: norm, fileId: '' };
        }
        throw err;
      }

      this.fileIdCache.delete(norm);
      return { trashed: true, alreadyGone: false, path: norm, fileId };
    },

    async renameFolderByPath(oldFolderSub, newName, rootDir = '03_Handwritten_Notes') {
      const cleanRoot = String(rootDir || '03_Handwritten_Notes').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || '03_Handwritten_Notes';
      const cleanSub = String(oldFolderSub || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleanSub) throw new Error('ルートフォルダ自体は名前変更できません');

      const cleanNewName = String(newName || '').trim();
      if (!cleanNewName) throw new Error('新しいフォルダ名を入力してください');
      if (cleanNewName === '.' || cleanNewName === '..') throw new Error('このフォルダ名は使用できません');
      if (/[\\/:*?"<>|\x00-\x1f]/.test(cleanNewName)) {
        throw new Error('フォルダ名に使えない文字（\\ / : * ? " < > | など）が含まれています');
      }

      const lastSlash = cleanSub.lastIndexOf('/');
      const parentSub = lastSlash === -1 ? '' : cleanSub.slice(0, lastSlash);
      const oldName = lastSlash === -1 ? cleanSub : cleanSub.slice(lastSlash + 1);
      const oldRel = `${cleanRoot}/${cleanSub}`;
      if (cleanNewName === oldName) {
        return { oldSub: cleanSub, newSub: cleanSub, oldPath: oldRel, newPath: oldRel, unchanged: true };
      }

      const parentRel = parentSub ? `${cleanRoot}/${parentSub}` : cleanRoot;
      const newSub = parentSub ? `${parentSub}/${cleanNewName}` : cleanNewName;
      const newRel = `${cleanRoot}/${newSub}`;

      const parentId = await this.findFolderIdByPathNoCreate(parentRel);
      if (!parentId) throw new Error('親フォルダが見つかりません: ' + parentRel);
      const folderId = await this.findFolderIdByPathNoCreate(oldRel);
      if (!folderId) throw new Error('リネーム対象のフォルダが見つかりません: ' + oldRel);

      const siblings = await this.listQuery(`'${parentId}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`);
      const dup = siblings.find(it => it.id !== folderId && String(it.name || '').toLowerCase() === cleanNewName.toLowerCase());
      if (dup) {
        throw new Error(`同名のフォルダ「${dup.name}」が既に存在します`);
      }

      await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?supportsAllDrives=true&fields=id,name,parents`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: cleanNewName })
      });

      const oldPrefix = oldRel + '/';
      const folderUpdates = [];
      for (const [k, v] of this.folderIdCache.entries()) {
        if (k === oldRel || k.startsWith(oldPrefix)) {
          folderUpdates.push([k, newRel + k.slice(oldRel.length), v]);
        }
      }
      for (const [oldK] of folderUpdates) this.folderIdCache.delete(oldK);
      for (const [, newK, v] of folderUpdates) this.folderIdCache.set(newK, v);

      const fileUpdates = [];
      for (const [k, v] of this.fileIdCache.entries()) {
        if (k.startsWith(oldPrefix)) {
          fileUpdates.push([k, newRel + k.slice(oldRel.length), v]);
        }
      }
      for (const [oldK] of fileUpdates) this.fileIdCache.delete(oldK);
      for (const [, newK, v] of fileUpdates) this.fileIdCache.set(newK, v);

      return { oldSub: cleanSub, newSub, oldPath: oldRel, newPath: newRel, folderId, unchanged: false };
    },

    async trashFolderByPath(folderSub, rootDir = '03_Handwritten_Notes') {
      const cleanRoot = String(rootDir || '03_Handwritten_Notes').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || '03_Handwritten_Notes';
      const cleanSub = String(folderSub || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleanSub) throw new Error('ルートフォルダ自体は削除できません');
      const targetRel = `${cleanRoot}/${cleanSub}`;
      const targetPrefix = targetRel + '/';

      const purgeCaches = () => {
        for (const k of Array.from(this.folderIdCache.keys())) {
          if (k === targetRel || k.startsWith(targetPrefix)) this.folderIdCache.delete(k);
        }
        for (const k of Array.from(this.fileIdCache.keys())) {
          if (k.startsWith(targetPrefix)) this.fileIdCache.delete(k);
        }
      };

      const doPatch = async (id) => {
        await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name,trashed`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trashed: true })
        });
      };

      let folderId = await this.findFolderIdByPathNoCreate(targetRel);
      if (!folderId) {
        purgeCaches();
        return { trashed: true, alreadyGone: true, path: targetRel, folderId: '' };
      }

      try {
        await doPatch(folderId);
      } catch (err) {
        if (err && err.status === 404) {
          this.folderIdCache.delete(targetRel);
          const freshId = await this.findFolderIdByPathNoCreate(targetRel);
          if (freshId && freshId !== folderId) {
            try {
              await doPatch(freshId);
              purgeCaches();
              return { trashed: true, alreadyGone: false, path: targetRel, folderId: freshId };
            } catch (err2) {
              if (err2 && err2.status === 404) {
                purgeCaches();
                return { trashed: true, alreadyGone: true, path: targetRel, folderId: '' };
              }
              throw err2;
            }
          }
          purgeCaches();
          return { trashed: true, alreadyGone: true, path: targetRel, folderId: '' };
        }
        throw err;
      }

      purgeCaches();
      return { trashed: true, alreadyGone: false, path: targetRel, folderId };
    },

    async uploadFileByPath(relPath, blobOrBytes, mimeType) {
      const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const idx = norm.lastIndexOf('/');
      const dir = idx === -1 ? '' : norm.slice(0, idx);
      const name = idx === -1 ? norm : norm.slice(idx + 1);
      const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: mimeType || 'application/octet-stream' });

      let existingId = this.fileIdCache.get(norm) || '';
      if (!existingId) existingId = await this.findFileIdByPath(norm);

      if (existingId) {
        try {
          const resp = await this.apiFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=media&supportsAllDrives=true&fields=id,name,modifiedTime,size`, {
            method: 'PATCH',
            headers: { 'Content-Type': mimeType || blob.type || 'application/octet-stream' },
            body: blob
          });
          const updated = await resp.json();
          this.fileIdCache.set(norm, updated.id);
          return updated;
        } catch (err) {
          if (err && err.status === 404) {
            this.fileIdCache.delete(norm);
          } else {
            throw err;
          }
        }
      }

      const parentId = await this.ensureFolderPath(dir);
      const boundary = '-------RefStudioBoundary' + Date.now();
      const metadata = JSON.stringify({ name, parents: [parentId], mimeType: mimeType || blob.type || 'application/octet-stream' });
      const bodyBlob = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: ${mimeType || blob.type || 'application/octet-stream'}\r\n\r\n`,
        blob,
        `\r\n--${boundary}--`
      ]);
      const resp = await this.apiFetch(`https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: bodyBlob
      });
      const created = await resp.json();
      this.fileIdCache.set(norm, created.id);
      return created;
    },

    async moveFileByPath(srcRelPath, dstFolderSub, newName, rootDir = '03_Handwritten_Notes') {
      const norm = String(srcRelPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      const fileId = await this.findFileIdByPath(norm);
      if (!fileId) throw new Error('移動元ファイルが見つかりません: ' + norm);

      const oldIdx = norm.lastIndexOf('/');
      const oldDir = oldIdx === -1 ? '' : norm.slice(0, oldIdx);
      const oldName = oldIdx === -1 ? norm : norm.slice(oldIdx + 1);
      const oldParentId = await this.ensureFolderPath(oldDir);

      const cleanRoot = String(rootDir || '03_Handwritten_Notes').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || '03_Handwritten_Notes';
      const cleanSub = String(dstFolderSub || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      const targetDir = cleanSub ? `${cleanRoot}/${cleanSub}` : cleanRoot;
      const newParentId = await this.ensureFolderPath(targetDir);
      const finalName = (newName && newName.trim())
        ? (newName.trim().toLowerCase().endsWith('.pdf') ? newName.trim() : newName.trim() + '.pdf')
        : oldName;

      const params = new URLSearchParams({ fields: 'id,name,parents' });
      if (oldParentId !== newParentId) {
        params.set('addParents', newParentId);
        params.set('removeParents', oldParentId);
      }
      await this.apiFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: finalName })
      });
      const nextRel = `${targetDir}/${finalName}`;
      this.fileIdCache.delete(norm);
      this.fileIdCache.set(nextRel, fileId);
      return { oldPath: norm, newPath: nextRel };
    },

    _pickMasterBib(origBibFiles, rootBibFiles) {
      const searchOrder = [];
      if (this.masterBibName) searchOrder.push(this.masterBibName);
      for (const fb of ['__reference.bib', 'reference.bib', 'references.bib']) {
        if (!searchOrder.includes(fb)) searchOrder.push(fb);
      }
      const findIn = (list, names) => {
        for (const name of names) {
          const hit = list.find(it => it.name.toLowerCase() === name.toLowerCase());
          if (hit) return hit;
        }
        return null;
      };
      // 1. 01_Original_PDFs 内の優先候補
      let hit = findIn(origBibFiles, searchOrder);
      if (hit) return { item: hit, relPath: `01_Original_PDFs/${hit.name}` };
      // 2. 01_Original_PDFs 内の任意の .bib
      if (origBibFiles.length > 0) {
        const sorted = origBibFiles.slice().sort((a, b) => a.name.localeCompare(b.name, 'en'));
        return { item: sorted[0], relPath: `01_Original_PDFs/${sorted[0].name}` };
      }
      // 3. ルート直下のフォールバック（my_library.bib 以外）
      const rootOthers = rootBibFiles.filter(it => it.name.toLowerCase() !== 'my_library.bib');
      hit = findIn(rootOthers, [...searchOrder, 'library.bib']);
      if (hit) return { item: hit, relPath: hit.name };
      if (rootOthers.length > 0) {
        return { item: rootOthers[0], relPath: rootOthers[0].name };
      }
      return { item: null, relPath: '' };
    },

    async scanVault(onProgress) {
      const log = (msg) => { if (typeof onProgress === 'function') onProgress(msg); };
      this.folderIdCache.clear();
      this.fileIdCache.clear();

      log('ルートフォルダ確認中...');
      const rootId = await this.ensureRootFolder();
      const rootChildren = await this.listChildren(rootId);

      let myLibFile = null;
      let notesMetaFile = null;
      const rootBibFiles = [];
      const subDirIds = {};

      for (const item of rootChildren) {
        if (item.mimeType === FOLDER_MIME) {
          this.folderIdCache.set(item.name, item.id);
          subDirIds[item.name] = item.id;
        } else {
          this.fileIdCache.set(item.name, item.id);
          const low = item.name.toLowerCase();
          if (low === 'my_library.bib') myLibFile = item;
          if (low.endsWith('.bib')) rootBibFiles.push(item);
          if (low === 'notes_meta.json') notesMetaFile = item;
        }
      }

      const scanOrigFolder = async () => {
        const fid = subDirIds['01_Original_PDFs'];
        if (!fid) return { pdfs: [], bibs: [] };
        const items = await this.listChildren(fid);
        const pdfs = [];
        const bibs = [];
        for (const it of items) {
          if (it.mimeType === FOLDER_MIME) continue;
          const low = it.name.toLowerCase();
          const relPath = `01_Original_PDFs/${it.name}`;
          this.fileIdCache.set(relPath, it.id);
          if (low.endsWith('.pdf')) {
            pdfs.push({
              id: it.id, name: it.name, relPath,
              size: Number(it.size) || 0,
              mtime: it.modifiedTime ? Date.parse(it.modifiedTime) : 0
            });
          } else if (low.endsWith('.bib')) {
            bibs.push(it);
          }
        }
        pdfs.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
        return { pdfs, bibs };
      };

      const scanFlat = async (folderName, exts) => {
        const fid = subDirIds[folderName];
        if (!fid) return [];
        const items = await this.listChildren(fid);
        const out = [];
        for (const it of items) {
          if (it.mimeType === FOLDER_MIME) continue;
          const low = it.name.toLowerCase();
          if (exts.length && !exts.some(e => low.endsWith(e))) continue;
          const relPath = `${folderName}/${it.name}`;
          this.fileIdCache.set(relPath, it.id);
          out.push({
            id: it.id, name: it.name, relPath,
            size: Number(it.size) || 0,
            mtime: it.modifiedTime ? Date.parse(it.modifiedTime) : 0
          });
        }
        out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
        return out;
      };

      const scanDirRecursive = async (rootName) => {
        const dirId = subDirIds[rootName];
        if (!dirId) return { files: [], folders: [] };
        const files = [];
        const folders = [];
        const walk = async (folderId, subPrefix) => {
          const items = await this.listChildren(folderId);
          for (const it of items) {
            if (it.mimeType === FOLDER_MIME) {
              const nextSub = subPrefix ? `${subPrefix}/${it.name}` : it.name;
              this.folderIdCache.set(`${rootName}/${nextSub}`, it.id);
              folders.push(nextSub);
              await walk(it.id, nextSub);
            } else if (it.name.toLowerCase().endsWith('.pdf')) {
              const relPath = subPrefix ? `${rootName}/${subPrefix}/${it.name}` : `${rootName}/${it.name}`;
              this.fileIdCache.set(relPath, it.id);
              files.push({
                id: it.id, name: it.name, relPath, folder: subPrefix,
                size: Number(it.size) || 0,
                mtime: it.modifiedTime ? Date.parse(it.modifiedTime) : 0
              });
            }
          }
        };
        await walk(dirId, '');
        files.sort((a, b) => a.relPath.localeCompare(b.relPath, 'ja'));
        folders.sort((a, b) => a.localeCompare(b, 'ja'));
        return { files, folders };
      };

      const importedRootName = getDefaultImportedRoot();
      this.importedRootDir = importedRootName;
      log('PDF・手書きノート・取り込みPDF階層をスキャン中...');
      const [origRes, annot, md, inkRes, importedRes] = await Promise.all([
        scanOrigFolder(),
        scanFlat('02_Annotated_PDFs', ['.pdf']),
        scanFlat('04_Markdown_Notes', ['.md', '.markdown']),
        scanDirRecursive('03_Handwritten_Notes'),
        scanDirRecursive(importedRootName)
      ]);

      const masterPick = this._pickMasterBib(origRes.bibs, rootBibFiles);
      log('書誌データ・ノート情報を読込中...');
      const [masterBibText, myLibText, notesMetaText] = await Promise.all([
        masterPick.item ? this.downloadTextById(masterPick.item.id) : Promise.resolve(''),
        myLibFile ? this.downloadTextById(myLibFile.id) : Promise.resolve(''),
        notesMetaFile ? this.downloadTextById(notesMetaFile.id) : Promise.resolve('')
      ]);

      return {
        masterBibRel: masterPick.relPath,
        masterBibText,
        myLibExists: Boolean(myLibFile),
        myLibText,
        notesMetaText,
        folders: {
          orig: origRes.pdfs,
          annot,
          ink: inkRes.files,
          imported: importedRes.files,
          md
        },
        inkFolders: inkRes.folders,
        importedFolders: importedRes.folders,
        importedRootDir: importedRootName
      };
    }
  };

  global.DriveSync = DriveSync;
})(window);
