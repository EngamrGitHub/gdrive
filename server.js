'use strict';

/**
 * HTTP dashboard.
 *
 * Responsibilities:
 *   - Serve the static UI.
 *   - Handle the one-time Google OAuth flow and persist the resulting tokens
 *     to disk so the 24/7 worker can act autonomously.
 *   - Expose manual trigger endpoints (transfer / accept / copy) that reuse
 *     the SAME ownership engine as the worker.
 *   - Expose read-only record + health endpoints for monitoring.
 */
const express = require('express');
const cors = require('cors');
const path = require('path');
const { google } = require('googleapis');
require('dotenv').config();

const { config } = require('./src/config');
const logger = require('./src/utils/logger');
const { getDb, closeDb } = require('./src/db');
const records = require('./src/db/records');
const tokenStore = require('./src/drive/tokenStore');
const ownership = require('./src/drive/ownership');

const app = express();
const PORT = config.http.port;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Open DB for dashboard read/writes (migrations run automatically).
getDb();

// Google OAuth2 setup
const oauth2Client = new google.auth.OAuth2(
  config.google.clientId || 'DUMMY_CLIENT_ID',
  config.google.clientSecret || 'DUMMY_CLIENT_SECRET',
  config.google.redirectUri
);

// 1. Auth URL
app.get('/api/auth-url', (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: config.google.scopes,
    prompt: 'consent',
  });
  res.json({
    url,
    isConfigured:
      !!config.google.clientId && config.google.clientId !== 'your_google_client_id_here',
    tokensPersisted: tokenStore.hasTokens(),
  });
});

// 2. OAuth2 callback - capture + PERSIST tokens so the worker can use them.
app.get('/oauth2callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.redirect('/?error=No+code+provided');

  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    tokenStore.saveTokens(tokens); // <-- key for the 24/7 worker
    res.redirect('/?authenticated=true');
  } catch (error) {
    logger.error({ err: error.message }, 'OAuth callback error');
    res.redirect('/?error=Authentication+failed');
  }
});

// 3. Status
app.get('/api/status', async (req, res) => {
  const tokens = tokenStore.loadTokens();
  let email = null;
  if (tokens) {
    email = await ownership.getUserProfile(tokens);
  }
  res.json({
    authenticated: !!tokens,
    tokens_persisted: !!tokens,
    email: email || (tokens ? 'Authenticated User' : null),
  });
});

// 4. Health (used by Docker HEALTHCHECK + uptime monitors)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime_s: process.uptime(),
    tokens_persisted: tokenStore.hasTokens(),
    imap_configured: !!(config.imap.user && config.imap.pass),
    time: new Date().toISOString(),
  });
});

// 5. Records (read-only monitoring of the automated workflow)
app.get('/api/records', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
  const offset = parseInt(req.query.offset, 10) || 0;
  res.json({ records: records.recent(limit, offset) });
});

app.get('/api/records/stats', (req, res) => {
  const counts = records.countsByStatus();
  const summary = counts.reduce((acc, row) => {
    acc[row.status] = row.count;
    return acc;
  }, {});
  res.json(summary);
});

/**
 * Helper: load persisted tokens and build the drive client.
 * Returns null in simulation mode (no tokens yet) so the manual endpoints
 * mirror the original simulation fallback behaviour.
 */
function liveDriveTokens() {
  return tokenStore.loadTokens();
}

let activeJob = {
  running: false,
  type: null,
  status: 'idle',
  transferredCount: 0,
  copiedCount: 0,
  skippedCount: 0,
  currentFileName: '',
  message: '',
  error: null,
  folderName: 'My Drive (المسار الأصلي المباشر)',
  startedAt: null,
};

app.get('/api/job-status', (req, res) => {
  // Auto-reset stuck jobs if running longer than 10 minutes
  if (activeJob.running && activeJob.startedAt) {
    const elapsedMs = Date.now() - new Date(activeJob.startedAt).getTime();
    if (elapsedMs > 10 * 60 * 1000) {
      activeJob.running = false;
      activeJob.status = 'failed';
      activeJob.message = 'انتهت المهلة الزمنية للمعالجة الحالية. يمكنك البدء من جديد الآن.';
    }
  }
  res.json(activeJob);
});

app.post('/api/reset-job', (req, res) => {
  activeJob = {
    running: false,
    type: null,
    status: 'idle',
    transferredCount: 0,
    copiedCount: 0,
    skippedCount: 0,
    currentFileName: '',
    message: 'تم تفريغ وإعادة ضبط المهام.',
    error: null,
    folderName: '',
    startedAt: null,
  };
  res.json({ success: true, message: 'تم إعادة ضبط حالة المهام بنجاح.' });
});

// 6. Manual: Transfer ownership of my files
app.post('/api/transfer-ownership', async (req, res) => {
  const { targetEmail, batchSize = 100, force = false } = req.body;
  if (!targetEmail || !targetEmail.includes('@')) {
    return res.status(400).json({ success: false, message: 'يرجى إدخال بريد إلكتروني صحيح للمستلم!' });
  }

  const tokens = liveDriveTokens();
  if (!tokens) {
    return res.status(401).json({
      success: false,
      message: 'لم يتم ربط حساب Google بعد! يرجى إتمام "ربط حساب Google" أولاً أعلى الصفحة للوصول لملفاتك ونقل ملكيتها.',
    });
  }

  if (activeJob.running) {
    const elapsedMs = activeJob.startedAt ? (Date.now() - new Date(activeJob.startedAt).getTime()) : 0;
    if (elapsedMs > 2 * 60 * 1000 || force) {
      // Auto-reset previous stuck job
      activeJob.running = false;
    } else {
      return res.status(409).json({
        success: false,
        running: true,
        message: 'هناك عملية سارية بالفعل في الخلفية! يُرجى الانتظار أو الضغط على "إعادة ضبط المهام" بالأسرع.',
      });
    }
  }

  activeJob = {
    running: true,
    type: 'transfer',
    status: 'running',
    transferredCount: 0,
    copiedCount: 0,
    skippedCount: 0,
    currentFileName: '',
    message: `بدأت عملية نقل الملكية لـ ${targetEmail} في خلفية Google Drive...`,
    error: null,
    folderName: '',
    startedAt: new Date().toISOString(),
  };

  ownership
    .transferOwnership(tokens, targetEmail, { batchSize }, (prog) => {
      activeJob.transferredCount = prog.transferredCount;
      activeJob.skippedCount = prog.skippedCount;
      if (prog.currentFileName) {
        activeJob.currentFileName = prog.currentFileName;
      }
    })
    .then(async (result) => {
      const activeEmail = (await ownership.getUserProfile(tokens)) || 'الحساب الحالي';
      let msg = `تم إرسال طلبات نقل الملكية لـ (${result.transferredCount}) ملف إلى البريد: ${targetEmail}`;
      if (result.transferredCount === 0) {
        if (result.skippedCount > 0) {
          msg = `تنبيه: تم تخطي (${result.skippedCount}) ملف لعدم وجود صلاحية المالك الأصلي للحساب (${activeEmail}) عليها! إذا كانت هذه الملفات مشاركة معك من حساب آخر، يُرجى استخدام "الخطوة 2: نقل وتملّك الملفات 100%" لنسخها وتملّكها بحسابك فوراً.`;
        } else {
          msg = `تنبيه: الحساب المتصل حالياً (${activeEmail}) لا يمتلك أي ملفات مباشرة في Google Drive! يُرجى استخدام "الخطوة 2: نقل وتملّك الملفات 100%" لنسخ ملفات Shared With Me.`;
        }
      }
      activeJob.running = false;
      activeJob.status = 'completed';
      activeJob.transferredCount = result.transferredCount;
      activeJob.skippedCount = result.skippedCount;
      activeJob.message = msg;
    })
    .catch((err) => {
      activeJob.running = false;
      activeJob.status = 'failed';
      activeJob.error = err.message;
      if (err.message && err.message.includes('Insufficient Permission')) {
        activeJob.message = 'تنبيه الصلاحيات: الحساب المتصل لا يمتلك صلاحية المالك الأصلي لنقل ملكية هذه الملفات. ينصح بإعادة "ربط حساب Google" أو استخدام "الخطوة 2: نقل وتملّك الملفات 100%".';
      } else {
        activeJob.message = 'خطأ في Drive API: ' + err.message;
      }
    });

  return res.json({
    success: true,
    mode: 'LIVE_OAUTH',
    async: true,
    transferredCount: 0,
    skippedCount: 0,
    targetEmail,
    message: `بدأت عملية نقل الملكية لـ (${targetEmail}) في الخلفية بنجاح!`,
  });
});

// 7. Manual: Accept incoming transfers
app.post('/api/accept-transfers', async (req, res) => {
  const tokens = liveDriveTokens();
  if (!tokens) {
    return res.status(401).json({
      success: false,
      message: 'لم يتم ربط حساب Google بعد! يرجى إتمام "ربط حساب Google" أولاً أعلى الصفحة.',
    });
  }

  try {
    const result = await ownership.acceptTransfers(tokens);
    return res.json({
      success: true,
      mode: 'LIVE_OAUTH',
      acceptedCount: result.acceptedCount,
      totalChecked: result.totalChecked,
      message: `تم قبول وتثبيت ملكية (${result.acceptedCount}) ملف لحسابك: ${result.activeEmail}`,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'خطأ أثناء قبول الملكيات: ' + err.message });
  }
});

// 8. Manual: Copy "Shared With Me" files
app.post('/api/copy-shared', async (req, res) => {
  const tokens = liveDriveTokens();
  if (!tokens) {
    return res.status(401).json({
      success: false,
      message: 'لم يتم ربط حساب Google بعد! يرجى إتمام "ربط حساب Google" أولاً أعلى الصفحة.',
    });
  }

  if (activeJob.running) {
    return res.status(409).json({
      success: false,
      message: 'هناك عملية نسخ سارية بالفعل في الخلفية! يُرجى الانتظار حتى تكتمل.',
    });
  }

  activeJob = {
    running: true,
    type: 'copy',
    status: 'running',
    transferredCount: 0,
    copiedCount: 0,
    skippedCount: 0,
    currentFileName: '',
    message: 'بدأت عملية تملّك واستنسخ الملفات في خلفية Google Drive...',
    error: null,
    folderName: 'My Drive (المسار الأصلي المباشر)',
    startedAt: new Date().toISOString(),
  };

  ownership
    .copySharedFiles(tokens, (prog) => {
      activeJob.copiedCount = prog.copiedCount;
      activeJob.skippedCount = prog.skippedCount;
      if (prog.currentFileName) {
        activeJob.currentFileName = prog.currentFileName;
      }
    })
    .then((result) => {
      activeJob.running = false;
      activeJob.status = 'completed';
      activeJob.copiedCount = result.copiedCount;
      activeJob.folderName = result.folderName;
      activeJob.message = result.message;
      logger.info({ result }, 'Background copySharedFiles completed');
    })
    .catch((err) => {
      activeJob.running = false;
      activeJob.status = 'failed';
      activeJob.error = err.message;
      activeJob.message = 'خطأ أثناء نسخ ملفات Shared with me: ' + err.message;
      logger.error({ err: err.message }, 'Background copySharedFiles error');
    });

  return res.json({
    success: true,
    mode: 'LIVE_OAUTH',
    async: true,
    copiedCount: 0,
    folderName: 'My Drive (المسار الأصلي المباشر)',
    message: 'بدأت عملية تملّك واستنسخ جميع الملفات بنجاح! يتم التثبيت الآن في خلفية Google Drive.',
  });
});

// Graceful shutdown
const shutdown = (signal) => {
  logger.info({ signal }, 'Dashboard shutting down');
  closeDb();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

app.listen(PORT, '0.0.0.0', () => {
  logger.info('===================================================');
  logger.info('DriveTransfer Node.js Dashboard running');
  logger.info({ url: `http://localhost:${PORT}` }, 'Dashboard URL');
  logger.info('===================================================');
});