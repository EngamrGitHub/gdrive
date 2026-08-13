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

    for (const file of response.data.files || []) {
      try {
        // ---------------------------------------------------------------------
        // STEP A: Check existing permissions for targetEmail on this file
        // ---------------------------------------------------------------------
        const permList = await drive.permissions.list({
          fileId: file.id,
          fields: 'permissions(id, role, emailAddress, pendingOwner)',
        });

        let existingPerm = (permList.data.permissions || []).find(
          (p) => p.emailAddress && p.emailAddress.toLowerCase() === cleanTargetEmail.toLowerCase()
        );

        // If targetEmail does not have existing access, grant 'writer' role first
        if (!existingPerm) {
          try {
            logger.info(
              { fileId: file.id, fileName: file.name, targetEmail: cleanTargetEmail },
              'Step A: Granting initial writer permission with notification email...'
            );
            const createdWriter = await drive.permissions.create({
              fileId: file.id,
              // QUERY PARAMETER 1: Explicitly force Google to dispatch invitation/notification email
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
              'Step A Notice: Direct writer grant error (proceeding to ownership step)...'
            );
          }
        }

        // ---------------------------------------------------------------------
        // STEP B: Attempt Direct Ownership Transfer or Pending Owner Creation
        // ---------------------------------------------------------------------
        try {
          if (existingPerm && existingPerm.id) {
            logger.info(
              { fileId: file.id, fileName: file.name, permissionId: existingPerm.id },
              'Step B: Updating existing permission to owner role...'
            );
            await drive.permissions.update({
              fileId: file.id,
              permissionId: existingPerm.id,
              // QUERY PARAMETER: Required by Drive API v3 when transferring ownership
              transferOwnership: true,
              // QUERY PARAMETER: Explicitly force email dispatch for transfer invite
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
              // QUERY PARAMETER: Required by Drive API v3 when assigning role: 'owner'
              transferOwnership: true,
              // QUERY PARAMETER: Explicitly force email dispatch for transfer invite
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
          // -------------------------------------------------------------------
          // STEP C: Handle Pending Owner / Domain Boundary Restrictions
          // In Google Drive API v3, external transfers or Workspace policies
          // require a pending owner state or throw cannotTransferOwnershipToAnotherDomain.
          // -------------------------------------------------------------------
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
              // QUERY PARAMETER: Signals Google Drive to initiate pending ownership request
              pendingOwner: true,
              // QUERY PARAMETER: Explicitly force email notification dispatch to target user
              sendNotificationEmail: true,
              requestBody: {
                role: 'writer',
                type: 'user',
                emailAddress: cleanTargetEmail,
              },
            });
            transferredCount++;
          } else {
            throw ownerErr; // Re-throw non-domain unexpected errors to outer catch block
          }
        }
      } catch (err) {
        skippedCount++;
        // ---------------------------------------------------------------------
        // Detailed Error Handling for Domain & Auth Restrictions
        // ---------------------------------------------------------------------
        if (err.message && err.message.includes('cannotTransferOwnershipToAnotherDomain')) {
          logger.error(
            { fileId: file.id, fileName: file.name, targetEmail, error: err.message },
            'Domain Boundary Error: Google Workspace policy prevents direct ownership transfer outside domain. Pending invite sent.'
          );
        } else if (err.code === 403 || (err.message && err.message.toLowerCase().includes('insufficient'))) {
          logger.error(
            { fileId: file.id, fileName: file.name, targetEmail, error: err.message },
            'Authorization Error (403): Insufficient privileges to alter permissions on this file.'
          );
        } else {
          logger.error(
            { fileId: file.id, fileName: file.name, targetEmail, error: err.message },
            'Error occurred during file ownership transfer execution'
          );
        }
      }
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
 * Copy all "Shared With Me" files into a dedicated folder so the account
 * becomes the 100% owner of the copies.
 * @param {object} tokens
 * @returns {Promise<{copiedCount:number, folderName:string, activeEmail:string}>}
 */
async function copySharedFiles(tokens) {
  const drive = buildDriveClient(tokens);
  if (!drive) throw new Error('No valid Google tokens supplied to copySharedFiles');

  const activeEmail = (await getUserProfile(tokens)) || 'Active User';
  const folderName = '📁 100% Owned Files';

  const folderQuery = await drive.files.list({
    q: `name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
  });

  let targetFolderId;
  if (folderQuery.data.files && folderQuery.data.files.length > 0) {
    targetFolderId = folderQuery.data.files[0].id;
  } else {
    const newFolder = await drive.files.create({
      requestBody: { name: folderName, mimeType: 'application/vnd.google-apps.folder' },
      fields: 'id',
    });
    targetFolderId = newFolder.data.id;
  }

  let pageToken = null;
  let copiedCount = 0;

  do {
    const response = await drive.files.list({
      q: "not 'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.folder' and mimeType != 'application/vnd.google-apps.shortcut'",
      fields: 'nextPageToken, files(id, name, mimeType)',
      pageSize: 100,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageToken: pageToken || undefined,
    });

    for (const file of response.data.files || []) {
      try {
        const cleanName = file.name.startsWith('100% Owned - ') ? file.name : `100% Owned - ${file.name}`;
        await drive.files.copy({
          fileId: file.id,
          requestBody: { name: cleanName, parents: [targetFolderId] },
        });
        copiedCount++;
      } catch (e) {
        logger.warn({ fileId: file.id, fileName: file.name, err: e.message }, 'Failed to copy shared file');
      }
    }
    pageToken = response.data.nextPageToken;
  } while (pageToken);

  let message = `تم نسخ (${copiedCount}) ملف من القائمة وحفظها في مجلد ${folderName} لملكيتك التامة!`;

  if (copiedCount === 0) {
    const ownedRes = await drive.files.list({
      q: "'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      fields: 'files(id)',
      pageSize: 100,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const ownedTotal = ownedRes.data.files ? ownedRes.data.files.length : 0;
    message = `الحساب الحالي (${activeEmail}) يمتلك بالفعل (${ownedTotal}) ملفات بملكية 100% كمالك أولي وأوحد، ولا توجد ملفات مشاركة خارجية جديدة لاستنساخها!`;
  }

  return { copiedCount, folderName, activeEmail, message };
}

module.exports = {
  buildDriveClient,
  buildOAuth2Client,
  getUserProfile,
  transferOwnership,
  acceptTransfers,
  copySharedFiles,
};