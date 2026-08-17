'use strict';
const fs = require('fs');
const path = require('path');

const MANIFEST_PATH = path.join(__dirname, '..', '..', 'data', 'manifest.json');
const LOCKS_DIR = path.join(__dirname, '..', '..', 'data', 'locks');

class LocalManifest {
  constructor() {
    this.entries = new Map(); // key: `${operationType}:${sourceFileId}` -> record
    this.folderMappings = new Map(); // key: sourceFolderId -> destinationFolderId
    this.init();
  }

  init() {
    try {
      const dir = path.dirname(MANIFEST_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!fs.existsSync(LOCKS_DIR)) {
        fs.mkdirSync(LOCKS_DIR, { recursive: true });
      }
      if (fs.existsSync(MANIFEST_PATH)) {
        const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data.records)) {
          for (const rec of data.records) {
            if (rec && rec.sourceFileId && rec.operationType) {
              const key = `${rec.operationType}:${rec.sourceFileId}`;
              this.entries.set(key, rec);
            }
          }
        }
        if (data.folderMappings && typeof data.folderMappings === 'object') {
          for (const [sId, dId] of Object.entries(data.folderMappings)) {
            if (sId && dId) {
              this.folderMappings.set(sId, dId);
            }
          }
        }
      } else {
        this.save();
      }
    } catch (err) {
      console.error('[Manifest] Error initializing local manifest:', err.message);
    }
  }

  /**
   * Inter-process File Lock: Prevents duplicate execution across different Node.js processes.
   */
  async acquireLock(lockKey, ttlMs = 15000) {
    const safeKey = String(lockKey).replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockFile = path.join(LOCKS_DIR, `${safeKey}.lock`);
    const startTime = Date.now();

    while (Date.now() - startTime < 3000) {
      try {
        if (fs.existsSync(lockFile)) {
          const stats = fs.statSync(lockFile);
          if (Date.now() - stats.mtimeMs > ttlMs) {
            fs.unlinkSync(lockFile); // Stale lock cleanup
          }
        }
        fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
        return true;
      } catch (e) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return false;
  }

  /**
   * Release Inter-process File Lock.
   */
  releaseLock(lockKey) {
    try {
      const safeKey = String(lockKey).replace(/[^a-zA-Z0-9_-]/g, '_');
      const lockFile = path.join(LOCKS_DIR, `${safeKey}.lock`);
      if (fs.existsSync(lockFile)) {
        fs.unlinkSync(lockFile);
      }
    } catch (_) {}
  }

  /**
   * Atomic save: Writes to temporary file then renames atomically to prevent corruption.
   * Returns true on success, false if disk write fails.
   */
  save() {
    try {
      const records = Array.from(this.entries.values());
      const folderMappings = Object.fromEntries(this.folderMappings.entries());
      const payload = {
        updatedAt: new Date().toISOString(),
        totalRecords: records.length,
        totalFolders: this.folderMappings.size,
        folderMappings,
        records,
      };
      const tmpPath = MANIFEST_PATH + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, MANIFEST_PATH);
      return true;
    } catch (err) {
      console.error('[Manifest] Error saving manifest atomically:', err.message);
      return false;
    }
  }

  /**
   * Check if a file/folder was already processed successfully for a specific operation.
   * @param {string} sourceFileId
   * @param {'copy'|'transfer'|'accept'} operationType
   * @returns {boolean}
   */
  isProcessed(sourceFileId, operationType) {
    if (!sourceFileId || !operationType) return false;
    const key = `${operationType}:${sourceFileId}`;
    const rec = this.entries.get(key);
    return Boolean(rec && rec.status === 'done');
  }

  /**
   * Get recorded destination item ID for a processed source file.
   */
  getDestinationFileId(sourceFileId, operationType) {
    if (!sourceFileId || !operationType) return null;
    const key = `${operationType}:${sourceFileId}`;
    const rec = this.entries.get(key);
    return rec ? rec.destinationFileId : null;
  }

  /**
   * Record a completed file/folder operation in local manifest.
   * Strictly requires a real destinationFileId for 'copy' operations before marking status 'done'.
   * Rolls back to previousRecord if disk save fails.
   */
  recordProcessed(sourceFileId, destinationFileId, destinationParentFolderId, operationType, status = 'done') {
    if (!sourceFileId || !operationType) return null;

    let finalDestId = null;
    if (operationType === 'copy') {
      if (status === 'done' && (!destinationFileId || typeof destinationFileId !== 'string')) {
        console.warn(`[Manifest] Cannot mark copy operation 'done' for ${sourceFileId} without a real destinationFileId`);
        return null;
      }
      finalDestId = destinationFileId;
    } else if (operationType === 'transfer' || operationType === 'accept') {
      finalDestId = destinationFileId || sourceFileId;
    }

    const key = `${operationType}:${sourceFileId}`;
    const previousRecord = this.entries.get(key);
    const record = {
      sourceFileId,
      destinationFileId: finalDestId,
      destinationParentFolderId: destinationParentFolderId || 'root',
      status,
      operationType,
      timestamp: new Date().toISOString(),
    };

    this.entries.set(key, record);
    const saveSuccess = this.save();
    if (!saveSuccess) {
      if (previousRecord) {
        this.entries.set(key, previousRecord);
      } else {
        this.entries.delete(key);
      }
      return null;
    }
    return record;
  }

  /**
   * Retrieve stored destination folder ID bound to a source folder ID.
   */
  getDestinationFolderId(sourceFolderId) {
    if (!sourceFolderId) return null;
    return this.folderMappings.get(sourceFolderId) || null;
  }

  /**
   * Bind source folder ID to destination folder ID for permanent path consistency.
   * IMMUTABLE: If a mapping already exists for sourceFolderId, existing destination folder ID is preserved!
   * Rolls back on disk save failure.
   */
  recordFolderMapping(sourceFolderId, destinationFolderId) {
    if (!sourceFolderId || !destinationFolderId) return null;
    if (this.folderMappings.has(sourceFolderId)) {
      return this.folderMappings.get(sourceFolderId);
    }
    this.folderMappings.set(sourceFolderId, destinationFolderId);
    const saveSuccess = this.save();
    if (!saveSuccess) {
      this.folderMappings.delete(sourceFolderId);
      return null;
    }
    return destinationFolderId;
  }
}

const manifestInstance = new LocalManifest();
module.exports = manifestInstance;
