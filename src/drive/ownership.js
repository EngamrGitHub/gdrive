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
 * Transfer ownership of all of "my" files to a target email address.
 * Uses a robust two-step pattern:
 *   Step A: Ensures target user has writer access (with sendNotificationEmail: true).
 *   Step B: Upgrades role to 'owner' with transferOwnership: true and sendNotificationEmail: true.
 *   Step C: Handles pending ownership / external domain boundaries gracefully with pendingOwner: true.
 *
 * @param {object} tokens
 * @param {string} targetEmail
 * @param {object} [opts] - { batchSize?: number }
 * @returns {Promise<{transferredCount:number, skippedCount:number, targetEmail:string}>}
 */
async function transferOwnership(tokens, targetEmail, opts = {}) {
  const drive = buildDriveClient(tokens);
  if (!drive) throw new Error('No valid Google tokens supplied to transferOwnership');

  const cleanTargetEmail = String(targetEmail || '').trim();
  if (!cleanTargetEmail || !cleanTargetEmail.includes('@')) {
    throw new Error('Please provide a valid email address.');
  }

  const batchSize = parseInt(opts.batchSize, 10) || 100;
  let pageToken = null;
  let transferredCount = 0;
  let skippedCount = 0;

  do {
    const response = await drive.files.list({
      q: "'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.shortcut'",
      fields: 'nextPageToken, files(id, name, mimeType)',
      pageSize: batchSize,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageToken: pageToken || undefined,
    });

    const filesChunked = response.data.files || [];
    const CONCURRENCY = 5;

    for (let i = 0; i < filesChunked.length; i += CONCURRENCY) {
      const chunk = filesChunked.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (file) => {
          try {
            // STEP A: Check existing permissions for targetEmail on this file
            const permList = await drive.permissions.list({
              fileId: file.id,
              fields: 'permissions(id, role, emailAddress, pendingOwner)',
            });

            let existingPerm = (permList.data.permissions || []).find(
              (p) => p.emailAddress && p.emailAddress.toLowerCase() === cleanTargetEmail.toLowerCase()
            );

            if (!existingPerm) {
              try {
                logger.info(
                  { fileId: file.id, fileName: file.name, targetEmail: cleanTargetEmail },
                  'Step A: Granting initial writer permission with notification email...'
                );
                const createdWriter = await drive.permissions.create({
                  fileId: file.id,
                  sendNotificationEmail: true,
                  requestBody: {
                    role: 'writer',
                    type: 'user',
                    emailAddress: cleanTargetEmail,
                  },
                });
                existingPerm = createdWriter.data;
              } catch (writerErr) {
                logger.warn(
                  { fileId: file.id, fileName: file.name, err: writerErr.message },
                  'Step A Notice: Direct writer grant error...'
                );
              }
            }

            // STEP B: Attempt Direct Ownership Transfer or Pending Owner Creation
            try {
              if (existingPerm && existingPerm.id) {
                logger.info(
                  { fileId: file.id, fileName: file.name, permissionId: existingPerm.id },
                  'Step B: Updating existing permission to owner role...'
                );
                await drive.permissions.update({
                  fileId: file.id,
                  permissionId: existingPerm.id,
                  transferOwnership: true,
                  sendNotificationEmail: true,
                  requestBody: {
                    role: 'owner',
                  },
                });
              } else {
                logger.info(
                  { fileId: file.id, fileName: file.name, targetEmail: cleanTargetEmail },
                  'Step B: Creating new owner permission directly...'
                );
                await drive.permissions.create({
                  fileId: file.id,
                  transferOwnership: true,
                  sendNotificationEmail: true,
                  requestBody: {
                    role: 'owner',
                    type: 'user',
                    emailAddress: cleanTargetEmail,
                  },
                });
              }
              transferredCount++;
            } catch (ownerErr) {
              const errMsg = ownerErr.message || '';
              const isDomainErr =
                errMsg.includes('cannotTransferOwnershipToAnotherDomain') ||
                ownerErr.code === 403 ||
                errMsg.toLowerCase().includes('domain');

              if (isDomainErr || errMsg.includes('pendingOwner')) {
                logger.info(
                  { fileId: file.id, fileName: file.name, targetEmail: cleanTargetEmail },
                  'Step C: Fallback to pendingOwner request with notification email...'
                );
                await drive.permissions.create({
                  fileId: file.id,
                  pendingOwner: true,
                  sendNotificationEmail: true,
                  requestBody: {
                    role: 'writer',
                    type: 'user',
                    emailAddress: cleanTargetEmail,
                  },
                });
                transferredCount++;
              } else {
                throw ownerErr;
              }
            }
          } catch (err) {
            skippedCount++;
            logger.error(
              { fileId: file.id, fileName: file.name, targetEmail, error: err.message },
              'Error occurred during file ownership transfer execution'
            );
          }
        })
      );
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  return { transferredCount, skippedCount, targetEmail };
}

/**
 * Accept all pending ownership transfers sent to the authenticated account.
 * @param {object} tokens
 * @returns {Promise<{acceptedCount:number, totalChecked:number, activeEmail:string}>}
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

  do {
    const response = await drive.files.list({
      q: 'trashed = false',
      fields: 'nextPageToken, files(id, name)',
      pageSize: 100,
      pageToken: pageToken || undefined,
    });

    for (const file of response.data.files || []) {
      totalChecked++;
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
            (p.pendingOwner || p.role === 'writer')
          ) {
            await drive.permissions.update({
              fileId: file.id,
              permissionId: p.id,
              transferOwnership: true,
              sendNotificationEmail: true,
              requestBody: { role: 'owner' },
            });
            acceptedCount++;
            break;
          }
        }
      } catch (e) {
        // Restricted files - ignore
      }
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  return { acceptedCount, totalChecked, activeEmail };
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

  const notifyProgress = () => {
    if (typeof onProgress === 'function') {
      try {
        onProgress({ copiedCount, skippedCount });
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

      // Process folders
      for (const item of folders) {
        let destSubId = folderMap.get(item.id);
        if (!destSubId) {
          const sub = await drive.files.create({
            supportsAllDrives: true,
            requestBody: { name: item.name, mimeType: 'application/vnd.google-apps.folder', parents: parentDestId ? [parentDestId] : [] },
            fields: 'id',
          });
          destSubId = sub.data.id;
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
              try {
                await drive.files.copy({
                  fileId: item.id,
                  supportsAllDrives: true,
                  requestBody: { name: item.name, parents: parentDestId ? [parentDestId] : [] },
                });
                copiedCount++;
                notifyProgress();
              } catch (e) {
                skippedCount++;
                notifyProgress();
                if (e.message && (e.message.includes('quota') || e.message.includes('storageQuotaExceeded'))) {
                  quotaExceeded = true;
                }
                logger.warn({ fileId: item.id, fileName: item.name, err: e.message }, 'Skipping file copy');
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
      let destSubId = folderMap.get(item.id);
      if (!destSubId) {
        const sub = await drive.files.create({
          supportsAllDrives: true,
          requestBody: { name: item.name, mimeType: 'application/vnd.google-apps.folder' },
          fields: 'id',
        });
        destSubId = sub.data.id;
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
            try {
              await drive.files.copy({
                fileId: item.id,
                supportsAllDrives: true,
                requestBody: { name: item.name },
              });
              copiedCount++;
              notifyProgress();
            } catch (e) {
              skippedCount++;
              notifyProgress();
              if (e.message && (e.message.includes('quota') || e.message.includes('storageQuotaExceeded'))) {
                quotaExceeded = true;
              }
              logger.warn({ fileId: item.id, fileName: item.name, err: e.message }, 'Skipping file copy');
            }
          }
        })
      );
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  let message = `تم استنسخ وتملّك (${copiedCount}) ملف ومجلد بأسماء ومسارات أصلية مباشرة 100%!`;
  if (skippedCount > 0) {
    message += ` (تم تخطي ${skippedCount} ملف بسبب حظر النسخ أو امتلاء المساحة).`;
  }

  if (quotaExceeded) {
    message = `تنبيه هام: مساحة التخزين في Google Drive للحساب (${activeEmail}) ممتلئة بالكامل (15GB Exceeded)! يُرجى تفريغ مساحة ليتمكن Google Drive من استكمال نسخ باقي الملفات.`;
  }

  return { copiedCount, folderName: 'My Drive (المسار الأصلي المباشر)', activeEmail, message };
}

module.exports = {
  buildDriveClient,
  buildOAuth2Client,
  getUserProfile,
  transferOwnership,
  acceptTransfers,
  copySharedFiles,
};