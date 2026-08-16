/**
 * El-Lwaa Law Firm - Document & Ownership Transfer Client Engine
 */

let activeMode = 'send'; // 'send' | 'copy'
let currentTheme = 'dark';

document.addEventListener('DOMContentLoaded', () => {
  checkServerStatus();
});

// 1. Theme Toggle
function toggleTheme() {
  const html = document.documentElement;
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', currentTheme);
  
  const iconContainer = document.getElementById('themeIcon');
  if (currentTheme === 'dark') {
    iconContainer.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>`;
  } else {
    iconContainer.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>`;
  }
}

// 2. Mode Switcher
function switchMode(mode) {
  activeMode = mode;
  document.querySelectorAll('.mode-card').forEach(card => card.classList.remove('active'));

  const cardSend = document.getElementById('cardSend');
  const cardCopy = document.getElementById('cardCopy');

  const title = document.getElementById('panelTitle');
  const subtitle = document.getElementById('panelSubtitle');
  const btnText = document.getElementById('executeBtnText');
  const emailGroup = document.getElementById('emailInputGroup');

  if (mode === 'send') {
    cardSend.classList.add('active');
    title.textContent = 'الخطوة 1: إرسال ومشاركة الملفات مع المستلم';
    subtitle.textContent = 'أدخل بريد المستلم للبدء في مشاركة الملفات وإرسال إشعارات التملّك فوراً.';
    btnText.textContent = 'بدء عملية الإرسال والمشاركة الآن';
    emailGroup.style.display = 'block';
  } else if (mode === 'copy') {
    cardCopy.classList.add('active');
    title.textContent = 'الخطوة 2: نقل وتملّك الملفات 100% (Claim Ownership)';
    subtitle.textContent = 'سيتم نسخ كافة الملفات والمجلدات المشاركة معك وتملكها 100% بنقرة واحدة في مساراتها ومسمياتها الأصلية.';
    btnText.textContent = 'تملّك واستنسخ جميع الملفات 100% الآن';
    emailGroup.style.display = 'none';
  }
}

// 3. Google OAuth Redirect
async function handleGoogleAuth() {
  try {
    const res = await fetch('/api/auth-url');
    const data = await res.json();

    if (data.url && data.isConfigured) {
      window.location.href = data.url;
    } else {
      appendLog('[OAuth Config] يرجى التأكد من إضافة GOOGLE_CLIENT_ID في ملف .env.', 'warning');
      alert('يرجى التحقق من إعدادات OAuth في ملف .env!');
    }
  } catch (err) {
    appendLog('[Error] تعذر الاتصال بخادم OAuth: ' + err.message, 'error');
  }
}

// 4. Check Server Status & Connected Account Email
async function checkServerStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();

    const userEmailText = document.getElementById('userEmailText');
    const statusDot = document.getElementById('statusDot');

    if (data.authenticated) {
      statusDot.className = 'status-dot success';
      userEmailText.textContent = `متصل: ${data.email || 'حساب Google Active'}`;
      appendLog(`[Status] متصل بنجاح بحساب Google Drive: (${data.email || 'OAuth Active'})`, 'success');
    } else {
      statusDot.className = 'status-dot warning';
      userEmailText.textContent = 'غير متصل (اضغط ربط حساب Google)';
      appendLog('[Status] لم يتم ربط حساب Google بعد. اضغط "ربط حساب Google" للبدء.', 'warning');
    }
  } catch (e) {
    appendLog('[System] منظومة مكتب اللواء للمحاماة تعمل وجاهزة لاستقبال الطلبات.', 'info');
  }
}

let pollTimer = null;
let lastLoggedCount = -1;
let lastLoggedFile = '';
let lastLoggedStatus = '';

function startJobPolling() {
  if (pollTimer) clearInterval(pollTimer);
  lastLoggedCount = -1;
  lastLoggedFile = '';
  lastLoggedStatus = '';

  pollTimer = setInterval(async () => {
    try {
      const res = await fetch('/api/job-status');
      const job = await res.json();

      const count = job.transferredCount || job.copiedCount || 0;
      document.getElementById('statProcessed').textContent = count + (job.skippedCount || 0);
      document.getElementById('statSuccess').textContent = count;
      document.getElementById('statSkipped').textContent = job.skippedCount || 0;

      if (job.running) {
        if (job.currentFileName && job.currentFileName !== lastLoggedFile) {
          lastLoggedFile = job.currentFileName;
          appendLog(`[معالجة ملف 📄] جارٍ العمل على: "${job.currentFileName}" (${count} نجاح)...`, 'info');
        } else if (count !== lastLoggedCount && count > 0) {
          lastLoggedCount = count;
          appendLog(`[Progress] تم إنجاز (${count}) ملف في الخلفية حتى الآن...`, 'info');
        }
      } else {
        clearInterval(pollTimer);
        pollTimer = null;
        document.getElementById('executeBtn').disabled = false;

        if (job.status !== lastLoggedStatus) {
          lastLoggedStatus = job.status;
          if (job.status === 'completed') {
            appendLog(`[النجاح 100%] ${job.message}`, 'success');
          } else if (job.status === 'failed') {
            appendLog(`[Error] ${job.message}`, 'error');
          }
        }
      }
    } catch (_) {}
  }, 2000);
}

// 5. Main Action Execution
async function executeCurrentAction() {
  const btn = document.getElementById('executeBtn');
  btn.disabled = true;

  const targetEmail = document.getElementById('targetEmail').value.trim();
  const batchSize = document.getElementById('batchSize').value;

  if (activeMode === 'send' && (!targetEmail || !targetEmail.includes('@'))) {
    alert('يرجى كتابة بريد إلكتروني صحيح للمستلم!');
    btn.disabled = false;
    return;
  }

  appendLog(`[Start] بدء تنفيذ عملية (${activeMode.toUpperCase()}) المستهدفة للبريد: ${targetEmail || 'الحساب الحالي'}...`, 'info');

  let endpoint = '/api/transfer-ownership';
  let payload = { targetEmail, batchSize };

  if (activeMode === 'copy') {
    endpoint = '/api/copy-shared';
    payload = {};
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const result = await res.json().catch(() => ({}));

    if (!res.ok || !result.success) {
      const errorMsg = result.message || 'فشلت العملية! يُرجى التأكد من ربط حساب Google وتحديد بريد مستلم صحيح.';
      appendLog(`[تنبيه] ${errorMsg}`, 'warning');
      alert(errorMsg);
      btn.disabled = false;
      return;
    }

    appendLog(`[Started] ${result.message}`, 'success');

    if (result.async) {
      startJobPolling();
    } else {
      const count = result.transferredCount || result.copiedCount || 0;
      document.getElementById('statProcessed').textContent = count + (result.skippedCount || 0);
      document.getElementById('statSuccess').textContent = count;
      document.getElementById('statSkipped').textContent = result.skippedCount || 0;
      btn.disabled = false;
    }
  } catch (err) {
    appendLog(`[Error] فشل الاتصال بالخادم: ${err.message}`, 'error');
    btn.disabled = false;
  }
}

// 6. Console Log Helper
function appendLog(msg, type = 'info') {
  const consoleLog = document.getElementById('consoleLog');
  const line = document.createElement('div');
  line.className = `log-line ${type}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  consoleLog.appendChild(line);
  consoleLog.scrollTop = consoleLog.scrollHeight;
}

function clearConsole() {
  document.getElementById('consoleLog').innerHTML = '<div class="log-line info">[Console] تم تفريغ السجل...</div>';
}

async function resetActiveJob() {
  try {
    const res = await fetch('/api/reset-job', { method: 'POST' });
    const data = await res.json();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    document.getElementById('executeBtn').disabled = false;
    document.getElementById('statProcessed').textContent = '0';
    document.getElementById('statSuccess').textContent = '0';
    document.getElementById('statSkipped').textContent = '0';
    appendLog('[System] تم إيقاف وإعادة ضبط كافة المهام بنجاح! يمكنك بدء عملية جديدة الآن.', 'success');
  } catch (err) {
    appendLog('[Error] تعذر إعادة ضبط المهام: ' + err.message, 'error');
  }
}

