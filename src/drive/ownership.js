'use strict';

/**
 * Google Drive ownership-transfer engine.
 * Extracted from the original server.js so BOTH the dashboard and the
 * automated worker share one canonical implementation.
 *
 * The Google OAuth tokens are supplied externally (the dashboard captures them
 * via the OAuth callback; the worker loads them from the persisted token store).
 */
const { google } = require('googleapis');
const logger = require('../utils/logger');
const manifest = require('./manifest');

const moduleInFlightLocks = new Set();

/**
 * Build an authorized Drive client from a token object.
 * @param {object} tokens - google OAuth2 tokens (access_token, refresh_token, ...)
 * @returns {drive_v3.Drive}
 */
function buildDriveClient(tokens) {
  if (!tokens || !tokens.access_token) return null;
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.REDIRECT_URI || 'http://localhost:5000/oauth2callback'
  );
  auth.setCredentials(tokens);
  return google.drive({ version: 'v3', auth });
}

/**
 * Build the userinfo client to resolve the currently-authenticated account email.
 */
function buildOAuth2Client(tokens) {
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.REDIRECT_URI || 'http://localhost:5000/oauth2callback'
  );
  auth.setCredentials(tokens);
  return google.oauth2({ version: 'v2', auth });
}

/**
 * Dynamically fetch Google Drive account storage quota metrics.
 */
async function getStorageQuotaInfo(drive) {
  try {
    const about = await drive.about.get({ fields: 'storageQuota,user(emailAddress)' });
    const quota = about.data.storageQuota || {};
    const usage = Number(quota.usage || 0);
    const limit = Number(quota.limit || 0);
    const usageGB = (usage / (1024 * 1024 * 1024)).toFixed(2);
    const limitGB = limit > 0 ? (limit / (1024 * 1024 * 1024)).toFixed(2) : 'Unlimited';
    const percent = limit > 0 ? ((usage / limit) * 100).toFixed(1) : 'N/A';
    return { usageGB, limitGB, percent, email: about.data.user ? about.data.user.emailAddress : null };
  } catch (e) {
    return null;
  }
}

/**
 * Transfer ownership of all of "my" files to a target email address.
 * Differentiates completed transfers ('done') from cross-domain pending requests ('pending').
 *
 * @param {object} tokens
 * @param {string} targetEmail
 * @param {object} [opts] - { batchSize?: number }
 * @returns {Promise<{transferredCount:number, pendingCount:number, skippedCount:number, targetEmail:string}>}
 */
async function transferOwnership(tokens, targetEmail, opts = {}, onProgress) {
  const drive = buildDriveClient(tokens);
  if (!drive) throw new Error('No valid Google tokens supplied to transferOwnership');

  const cleanTargetEmail = String(targetEmail || '').trim().toLowerCase();
  if (!cleanTargetEmail || !cleanTargetEmail.includes('@')) {
    throw new Error('Please provide a valid email address.');
  }

  const progressCb = typeof onProgress === 'function' ? onProgress : (typeof opts.onProgress === 'function' ? opts.onProgress : null);
  const batchSize = parseInt(opts.batchSize, 10) || 100;
  let pageToken = null;
  let transferredCount = 0;
  let pendingCount = 0;
  let skippedCount = 0;

  do {
    let response;
    try {
      response = await drive.files.list({
        q: "'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.shortcut'",
        fields: 'nextPageToken, files(id, name, mimeType)',
        pageSize: batchSize,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageToken: pageToken || undefined,
      });
    } catch (listErr) {
      try {
        response = await drive.files.list({
          q: "'me' in owners and trashed = false",
          fields: 'nextPageToken, files(id, name, mimeType)',
          pageSize: batchSize,
          pageToken: pageToken || undefined,
        });
      } catch (fallbackErr) {
        throw new Error('تعذر قراءة قائمة الملفات من Google Drive (Insufficient Permission). يُرجى إعادة "ربط حساب Google".');
      }
    }

    const filesChunked = response.data.files || [];
    const CONCURRENCY = 5;

    for (let i = 0; i < filesChunked.length; i += CONCURRENCY) {
      const chunk = filesChunked.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (file) => {
          const lockKey = `transfer:${file.id}`;
          const acquired = await manifest.acquireLock(lockKey);

          if (!acquired || manifest.isProcessed(file.id, 'transfer')) {
            if (acquired) manifest.releaseLock(lockKey);
            skippedCount++;
            if (progressCb) progressCb({ transferredCount, pendingCount, skippedCount, currentFileName: file.name });
            return;
          }

          try {
            let writerGranted = false;
            let finalStatus = null; // 'done' or 'pending'

            try {
              await drive.permissions.create({
                fileId: file.id,
                sendNotificationEmail: true,
                requestBody: {
                  role: 'writer',
                  type: 'user',
                  emailAddress: cleanTargetEmail,
                },
              });
              writerGranted = true;
            } catch (wErr) {
              const msg = wErr.message || '';
              if (msg.includes('alreadyExists') || wErr.code === 409 || msg.includes('duplicate')) {
                writerGranted = true;
              }
            }

            if (writerGranted) {
              try {
                const permList = await drive.permissions.list({
                  fileId: file.id,
                  fields: 'permissions(id, emailAddress, role)',
                });

                const existingPerm = (permList.data.permissions || []).find(
                  (p) => p.emailAddress && p.emailAddress.toLowerCase() === cleanTargetEmail
                );

                if (existingPerm && existingPerm.id) {
                  try {
                    await drive.permissions.update({
                      fileId: file.id,
                      permissionId: existingPerm.id,
                      transferOwnership: true,
                      sendNotificationEmail: true,
                      requestBody: { role: 'owner' },
                    });
                    finalStatus = 'done';
                  } catch (upErr) {
                    try {
                      await drive.permissions.update({
                        fileId: file.id,
                        permissionId: existingPerm.id,
                        pendingOwner: true,
                        sendNotificationEmail: true,
                        requestBody: { role: 'writer' },
                      });
                      finalStatus = 'pending';
                    } catch (_) {}
                  }
                }
              } catch (_) {}
            }

            if (finalStatus === 'done') {
              const record = manifest.recordProcessed(file.id, file.id, 'me', 'transfer', 'done');
              if (record) {
                transferredCount++;
              } else {
                skippedCount++;
              }
            } else if (finalStatus === 'pending') {
              const record = manifest.recordProcessed(file.id, file.id, 'me', 'transfer', 'pending');
              if (record) {
                pendingCount++;
              } else {
                skippedCount++;
              }
            } else {
              skippedCount++;
            }

            if (progressCb) {
              progressCb({ transferredCount, pendingCount, skippedCount, currentFileName: file.name });
            }
          } catch (err) {
            skippedCount++;
            if (progressCb) progressCb({ transferredCount, pendingCount, skippedCount, currentFileName: file.name, error: err.message });
            logger.warn({ fileId: file.id, fileName: file.name, targetEmail, error: err.message }, 'Skipped file due to permission limitation');
          } finally {
            manifest.releaseLock(lockKey);
          }
        })
      );
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  return { transferredCount, pendingCount, skippedCount, targetEmail };
}

/**
 * Accept all pending ownership transfers sent to the authenticated account.
 * Optimized parallel processing in chunks of 10 with strict pendingOwner === true check.
 * @param {object} tokens
 * @returns {Promise<{acceptedCount:number, totalChecked:number, skippedCount:number, activeEmail:string}>}
 */
async function acceptTransfers(tokens) {
  const drive = buildDriveClient(tokens);
  const oauth2 = buildOAuth2Client(tokens);
  if (!drive) throw new Error('No valid Google tokens supplied to acceptTransfers');

  const userinfo = await oauth2.userinfo.get();
  const activeEmail = userinfo.data.email;

  let pageToken = null;
  let acceptedCount = 0;
  let totalChecked = 0;
  let skippedCount = 0;

  do {
    const response = await drive.files.list({
      q: 'trashed = false',
      fields: 'nextPageToken, files(id, name)',
      pageSize: 100,
      pageToken: pageToken || undefined,
    });

    const files = response.data.files || [];
    const CONCURRENCY = 10;

    for (let i = 0; i < files.length; i += CONCURRENCY) {
      const chunk = files.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (file) => {
          totalChecked++;
          const lockKey = `accept:${file.id}`;
          const acquired = await manifest.acquireLock(lockKey);

          if (!acquired || manifest.isProcessed(file.id, 'accept')) {
            if (acquired) manifest.releaseLock(lockKey);
            skippedCount++;
            return;
          }

          try {
            const permList = await drive.permissions.list({
              fileId: file.id,
              fields: 'permissions(id, role, emailAddress, pendingOwner)',
            });

            for (const p of permList.data.permissions || []) {
              if (
                p.emailAddress &&
                activeEmail &&
                p.emailAddress.toLowerCase() === activeEmail.toLowerCase() &&
                p.pendingOwner === true
              ) {
                await drive.permissions.update({
                  fileId: file.id,
                  permissionId: p.id,
                  transferOwnership: true,
                  sendNotificationEmail: true,
                  requestBody: { role: 'owner' },
                });
                const record = manifest.recordProcessed(file.id, file.id, 'root', 'accept', 'done');
                if (record) {
                  acceptedCount++;
                } else {
                  skippedCount++;
                }
                break;
              }
            }
          } catch (e) {
            skippedCount++;
          } finally {
            manifest.releaseLock(lockKey);
          }
        })
      );
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  return { acceptedCount, totalChecked, skippedCount, activeEmail };
}

/**
 * Get authenticated user profile email.
 * @param {object} tokens
 * @returns {Promise<string|null>}
 */
async function getUserProfile(tokens) {
  try {
    const oauth2 = buildOAuth2Client(tokens);
    const userinfo = await oauth2.userinfo.get();
    return userinfo.data.email || null;
  } catch (e) {
    return null;
  }
}

/**
 * Copy all "Shared With Me" files and folders directly into My Drive in-place,
 * preserving original names and folder structures so the account becomes 100% owner.
 * Features inter-process locking, folder double-check locking, and dynamic quota metrics.
 *
 * @param {object} tokens
 * @returns {Promise<{copiedCount:number, folderName:string, activeEmail:string, message:string}>}
 */
async function copySharedFiles(tokens, onProgress) {
  const drive = buildDriveClient(tokens);
  if (!drive) throw new Error('No valid Google tokens supplied to copySharedFiles');

  const activeEmail = (await getUserProfile(tokens)) || 'Active User';

  let copiedCount = 0;
  let skippedCount = 0;
  let quotaExceeded = false;

  const notifyProgress = (fileName) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress({ copiedCount, skippedCount, currentFileName: fileName });
      } catch (_) {}
    }
  };

  const processedFiles = new Set();
  const folderMap = new Map(); // sharedFolderId -> destinationFolderId

  async function copyItemsInFolder(parentSharedId, parentDestId) {
    let pageToken = null;
    do {
      const res = await drive.files.list({
        q: `'${parentSharedId}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType)',
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageToken: pageToken || undefined,
      });

      const items = res.data.files || [];
      const folders = items.filter((i) => i.mimeType === 'application/vnd.google-apps.folder');
      const files = items.filter(
        (i) => i.mimeType !== 'application/vnd.google-apps.folder' && i.mimeType !== 'application/vnd.google-apps.shortcut'
      );

      // Process folders with Manifest folder mapping & inter-process lock + double check
      for (const item of folders) {
        let destSubId = manifest.getDestinationFolderId(item.id) || folderMap.get(item.id);
        if (!destSubId) {
          const folderLockKey = `folder:${item.id}`;
          await manifest.acquireLock(folderLockKey);
          try {
            // Double check after lock acquisition
            destSubId = manifest.getDestinationFolderId(item.id) || folderMap.get(item.id);
            if (!destSubId) {
              const sub = await drive.files.create({
                supportsAllDrives: true,
                requestBody: {
                  name: item.name,
                  mimeType: 'application/vnd.google-apps.folder',
                  parents: parentDestId ? [parentDestId] : ['root'],
                },
                fields: 'id',
              });
              destSubId = sub.data.id;
              const mappedId = manifest.recordFolderMapping(item.id, destSubId);
              if (mappedId) {
                folderMap.set(item.id, mappedId);
                manifest.recordProcessed(item.id, mappedId, parentDestId || 'root', 'copy', 'done');
              } else {
                throw new Error(`Failed to persist folder mapping for ${item.id}`);
              }
            } else {
              folderMap.set(item.id, destSubId);
            }
          } finally {
            manifest.releaseLock(folderLockKey);
          }
        } else {
          folderMap.set(item.id, destSubId);
        }
        await copyItemsInFolder(item.id, destSubId);
      }

      // Process files in parallel chunks of 10
      const CONCURRENCY = 10;
      for (let i = 0; i < files.length; i += CONCURRENCY) {
        const chunk = files.slice(i, i + CONCURRENCY);
        await Promise.all(
          chunk.map(async (item) => {
            if (!processedFiles.has(item.id)) {
              processedFiles.add(item.id);

              const lockKey = `copy:${item.id}`;
              const acquired = await manifest.acquireLock(lockKey);
              if (!acquired || manifest.isProcessed(item.id, 'copy')) {
                if (acquired) manifest.releaseLock(lockKey);
                skippedCount++;
                notifyProgress(item.name);
                return;
              }

              try {
                const copiedFile = await drive.files.copy({
                  fileId: item.id,
                  supportsAllDrives: true,
                  requestBody: { name: item.name, parents: parentDestId ? [parentDestId] : ['root'] },
                });
                if (copiedFile.data && copiedFile.data.id) {
                  const record = manifest.recordProcessed(item.id, copiedFile.data.id, parentDestId || 'root', 'copy', 'done');
                  if (record) {
                    copiedCount++;
                  } else {
                    skippedCount++;
                  }
                } else {
                  skippedCount++;
                }
                notifyProgress(item.name);
              } catch (e) {
                skippedCount++;
                notifyProgress(item.name);
                if (e.message && (e.message.includes('quota') || e.message.includes('storageQuotaExceeded'))) {
                  quotaExceeded = true;
                }
                logger.warn({ fileId: item.id, fileName: item.name, err: e.message }, 'Skipping file copy');
              } finally {
                manifest.releaseLock(lockKey);
              }
            }
          })
        );
      }
      pageToken = res.data.nextPageToken;
    } while (pageToken);
  }

  // Discover all top-level shared files & folders (sharedWithMe = true or not 'me' in owners)
  let pageToken = null;
  do {
    const response = await drive.files.list({
      q: "(sharedWithMe = true or not 'me' in owners) and trashed = false",
      fields: 'nextPageToken, files(id, name, mimeType)',
      pageSize: 100,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageToken: pageToken || undefined,
    });

    const items = response.data.files || [];
    const folders = items.filter((i) => i.mimeType === 'application/vnd.google-apps.folder');
    const files = items.filter(
      (i) => i.mimeType !== 'application/vnd.google-apps.folder' && i.mimeType !== 'application/vnd.google-apps.shortcut'
    );

    for (const item of folders) {
      let destSubId = manifest.getDestinationFolderId(item.id) || folderMap.get(item.id);
      if (!destSubId) {
        const folderLockKey = `folder:${item.id}`;
        await manifest.acquireLock(folderLockKey);
        try {
          destSubId = manifest.getDestinationFolderId(item.id) || folderMap.get(item.id);
          if (!destSubId) {
            const sub = await drive.files.create({
              supportsAllDrives: true,
              requestBody: { name: item.name, mimeType: 'application/vnd.google-apps.folder', parents: ['root'] },
              fields: 'id',
            });
            destSubId = sub.data.id;
            const mappedId = manifest.recordFolderMapping(item.id, destSubId);
            if (mappedId) {
              folderMap.set(item.id, mappedId);
              manifest.recordProcessed(item.id, mappedId, 'root', 'copy', 'done');
            } else {
              throw new Error(`Failed to persist folder mapping for ${item.id}`);
            }
          } else {
            folderMap.set(item.id, destSubId);
          }
        } finally {
          manifest.releaseLock(folderLockKey);
        }
      } else {
        folderMap.set(item.id, destSubId);
      }
      await copyItemsInFolder(item.id, destSubId);
    }

    const CONCURRENCY = 10;
    for (let i = 0; i < files.length; i += CONCURRENCY) {
      const chunk = files.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (item) => {
          if (!processedFiles.has(item.id)) {
            processedFiles.add(item.id);

            const lockKey = `copy:${item.id}`;
            const acquired = await manifest.acquireLock(lockKey);
            if (!acquired || manifest.isProcessed(item.id, 'copy')) {
              if (acquired) manifest.releaseLock(lockKey);
              skippedCount++;
              notifyProgress(item.name);
              return;
            }

            try {
              const copiedFile = await drive.files.copy({
                fileId: item.id,
                supportsAllDrives: true,
                requestBody: { name: item.name, parents: ['root'] },
              });
              if (copiedFile.data && copiedFile.data.id) {
                const record = manifest.recordProcessed(item.id, copiedFile.data.id, 'root', 'copy', 'done');
                if (record) {
                  copiedCount++;
                } else {
                  skippedCount++;
                }
              } else {
                skippedCount++;
              }
              notifyProgress(item.name);
            } catch (e) {
              skippedCount++;
              notifyProgress(item.name);
              if (e.message && (e.message.includes('quota') || e.message.includes('storageQuotaExceeded'))) {
                quotaExceeded = true;
              }
              logger.warn({ fileId: item.id, fileName: item.name, err: e.message }, 'Skipping file copy');
            } finally {
              manifest.releaseLock(lockKey);
            }
          }
        })
      );
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  let message = `تم إنشاء نسخ جديدة بنجاح لـ (${copiedCount}) عنصر وحفظها مباشرة في My Drive.`;
  if (skippedCount > 0) {
    message += ` (تم استثناء ${skippedCount} عنصر بسبب قيود الصلاحيات أو سبق نسخها).`;
  }

  if (quotaExceeded) {
    const quotaInfo = await getStorageQuotaInfo(drive);
    if (quotaInfo && quotaInfo.limitGB !== 'Unlimited') {
      message = `تنبيه: مساحة التخزين في Google Drive للحساب (${quotaInfo.email || activeEmail}) بلغت (${quotaInfo.usageGB}GB / ${quotaInfo.limitGB}GB - ${quotaInfo.percent}%). يُرجى تفريغ مساحة لاستكمال النسخ.`;
    } else {
      message = `تنبيه: امتلات مساحة التخزين المتاحة في Google Drive للحساب (${activeEmail})! يُرجى تفريغ مساحة لاستكمال باقي الملفات.`;
    }
  }

  return { copiedCount, folderName: 'My Drive (المسار الأصلي المباشر)', activeEmail, message };
}

/**
 * Query actual existing file and folder names in a destination Google Drive folder.
 * Returns Map(name -> { id, mimeType, isFolder })
 */
async function getExistingNamesInFolder(drive, parentDestId) {
  const key = parentDestId || 'root';
  const map = new Map();
  if (!drive || !drive.files) return map;

  try {
    let pageToken = null;
    do {
      const res = await drive.files.list({
        q: `'${key}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType)',
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageToken: pageToken || undefined,
      });
      for (const f of res.data.files || []) {
        map.set(f.name, {
          id: f.id,
          mimeType: f.mimeType,
          isFolder: f.mimeType === 'application/vnd.google-apps.folder',
        });
      }
      pageToken = res.data.nextPageToken;
    } while (pageToken);
  } catch (e) {
    logger.warn({ parentDestId: key, err: e.message }, 'Failed to query existing names in folder');
  }
  return map;
}

module.exports = {
  buildDriveClient,
  buildOAuth2Client,
  getUserProfile,
  transferOwnership,
  acceptTransfers,
  copySharedFiles,
  getExistingNamesInFolder,
};