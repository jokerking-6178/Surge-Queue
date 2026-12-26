// ---------------------------------------------------------------
// Surge Queue — frontend logic
// Talks to two real services (no mock data, no invented endpoints):
//   Queue Engine (Go)   -> QUEUE_BASE
//   Backend (Spring Boot) -> BACKEND_BASE
//
// Update these two lines when you deploy — everything else in this
// file works unchanged against localhost or a real domain.
// ---------------------------------------------------------------
const QUEUE_BASE = '';
const BACKEND_BASE = '';

const POLL_INTERVAL_MS = 1500;
const HEARTBEAT_EVERY_N_POLLS = 4; // heartbeat roughly every ~6s

// ---- DOM refs ----
const panels = {
  landing: document.getElementById('panel-landing'),
  waiting: document.getElementById('panel-waiting'),
  admitted: document.getElementById('panel-admitted'),
  done: document.getElementById('panel-done'),
};
const tracker = document.getElementById('tracker');

const inputName = document.getElementById('input-name');
const inputEmail = document.getElementById('input-email');
const btnJoin = document.getElementById('btn-join');
const landingError = document.getElementById('landing-error');

const statPosition = document.getElementById('stat-position');
const statAhead = document.getElementById('stat-ahead');
const statEta = document.getElementById('stat-eta');
const statState = document.getElementById('stat-state');

const regName = document.getElementById('reg-name');
const regEmail = document.getElementById('reg-email');
const regDetails = document.getElementById('reg-details');
const btnRegister = document.getElementById('btn-register');
const admittedError = document.getElementById('admitted-error');

// Boarding pass elements
const bpName = document.getElementById('bp-name');
const bpEmail = document.getElementById('bp-email');
const bpConfirmation = document.getElementById('bp-confirmation');
const bpAdmittedTime = document.getElementById('bp-admitted-time');
const journeyPosition = document.getElementById('journey-position');
const journeyWaited = document.getElementById('journey-waited');
const journeyAdmitted = document.getElementById('journey-admitted');
const tokenCountdown = document.getElementById('token-countdown');
const countdownDisplay = document.getElementById('countdown-timer');
const btnCopy = document.getElementById('btn-copy');
const btnPrint = document.getElementById('btn-print');
const btnDownload = document.getElementById('btn-download');
const confettiCanvas = document.getElementById('confetti-canvas');

// ---- State ----
let userId = sessionStorage.getItem('surgeQueueUserId') || null;
let admitToken = null;
let pollTimer = null;
let pollCount = 0;
let joinPosition = null;
let joinTime = null;
let admitTime = null;
let tokenInterval = null;

// ---- Helpers ----
function showPanel(name) {
  Object.entries(panels).forEach(([key, el]) => {
    el.hidden = key !== name;
  });
  updateTracker(name);
}

function updateTracker(panelName) {
  const stepFor = { landing: 'waiting', waiting: 'waiting', admitted: 'admitted', done: 'done' };
  const activeState = stepFor[panelName] || 'waiting';
  const order = ['waiting', 'admitted', 'done'];
  const activeIndex = order.indexOf(activeState);

  [...tracker.children].forEach((li) => {
    const stepIndex = order.indexOf(li.dataset.state);
    li.classList.remove('is-active', 'is-done');
    if (stepIndex < activeIndex) li.classList.add('is-done');
    else if (stepIndex === activeIndex) li.classList.add('is-active');
  });
}

function formatEta(seconds) {
  if (seconds === undefined || seconds === null) return '\u2014';
  if (seconds <= 0) return 'any moment';
  if (seconds < 60) return `~${seconds}s`;
  const mins = Math.round(seconds / 60);
  return `~${mins} min`;
}

async function postJSON(url, body, headers) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function getJSON(url) {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---- Flow: join queue ----
btnJoin.addEventListener('click', async () => {
  landingError.hidden = true;

  if (!inputName.value.trim() || !inputEmail.value.trim()) {
    landingError.textContent = 'Enter your name and email to continue.';
    landingError.hidden = false;
    return;
  }

  btnJoin.disabled = true;
  btnJoin.textContent = 'Joining\u2026';

  try {
    const result = await postJSON(`/api/queue/enter`, {});
    userId = result.user_id;
    sessionStorage.setItem('surgeQueueUserId', userId);

    // carry the name/email forward to prefill registration once admitted
    sessionStorage.setItem('surgeQueueName', inputName.value.trim());
    sessionStorage.setItem('surgeQueueEmail', inputEmail.value.trim());

    // track join position and time for journey timeline
    joinPosition = result.status?.position ?? null;
    joinTime = new Date();
    sessionStorage.setItem('surgeQueueJoinPosition', joinPosition ?? '');
    sessionStorage.setItem('surgeQueueJoinTime', joinTime.toISOString());

    applyStatus(result.status);
    showPanel('waiting');
    startPolling();
  } catch (err) {
    landingError.textContent = 'Could not reach the queue. Check your connection and try again.';
    landingError.hidden = false;
  } finally {
    btnJoin.disabled = false;
    btnJoin.textContent = 'Join the queue';
  }
});

function applyStatus(status) {
  if (!status) return;
  statPosition.textContent = status.position ?? '\u2014';
  statAhead.textContent = Math.max(0, (status.position ?? 1) - 1);
  statEta.textContent = formatEta(status.eta_seconds);
  statState.textContent = status.state || 'waiting';

  // capture initial position if not set
  if (!joinPosition && status.position) {
    joinPosition = status.position;
    sessionStorage.setItem('surgeQueueJoinPosition', joinPosition);
  }

  if (status.state === 'admitted' && status.admit_token) {
    admitToken = status.admit_token;
    admitTime = new Date();
    sessionStorage.setItem('surgeQueueAdmitTime', admitTime.toISOString());
    stopPolling();
    enterAdmittedPanel();
  }
}

function startPolling() {
  pollCount = 0;
  pollTimer = setInterval(async () => {
    if (!userId) return;
    pollCount += 1;
    try {
      const status = await getJSON(`/api/queue/status/${userId}`);
      applyStatus(status);

      if (pollCount % HEARTBEAT_EVERY_N_POLLS === 0 && status.state === 'waiting') {
        postJSON(`/api/queue/heartbeat/${userId}`, {}).catch(() => {});
      }
    } catch (err) {
      // transient network hiccups shouldn't stop the poll loop
    }
  }, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function cleanup() {
  stopPolling();
  if (tokenInterval) clearInterval(tokenInterval);
  tokenInterval = null;
}

window.addEventListener('beforeunload', cleanup);

function enterAdmittedPanel() {
  regName.value = sessionStorage.getItem('surgeQueueName') || '';
  regEmail.value = sessionStorage.getItem('surgeQueueEmail') || '';
  showPanel('admitted');
}

// ---- Flow: registration ----
btnRegister.addEventListener('click', async () => {
  admittedError.hidden = true;

  if (!regName.value.trim() || !regEmail.value.trim()) {
    admittedError.textContent = 'Enter your name and email to finish.';
    admittedError.hidden = false;
    return;
  }
  if (!admitToken) {
    admittedError.textContent = 'Your queue token expired. Refresh and rejoin the queue.';
    admittedError.hidden = false;
    return;
  }

  btnRegister.disabled = true;
  btnRegister.textContent = 'Submitting\u2026';

  try {
    const result = await postJSON(
      `${BACKEND_BASE}/api/register`,
      {
        name: regName.value.trim(),
        email: regEmail.value.trim(),
        details: regDetails.value.trim() || undefined,
      },
      { Authorization: `Bearer ${admitToken}` }
    );

    sessionStorage.removeItem('surgeQueueUserId');

    // populate boarding pass - if this fails, show simple confirmation
    try {
      populateBoardingPass(result.registration_id, regName.value.trim(), regEmail.value.trim());
      showPanel('done');
      triggerConfetti();
    } catch (boardingPassErr) {
      console.error('Boarding pass rendering failed:', boardingPassErr);
      // Fallback: show a simple inline confirmation
      const donePanel = document.getElementById('panel-done');
      donePanel.innerHTML = `
        <div class="ticket">
          <p class="ticket__status">Registration confirmed</p>
          <p class="ticket__id"></p>
          <p class="ticket__note">Save this confirmation number for your records.</p>
        </div>
      `;
      const ticketId = donePanel.querySelector('.ticket__id');
      if (ticketId) {
        ticketId.textContent = result.registration_id || '\u2014';
      }
      showPanel('done');
    }
  } catch (err) {
    if (err.status === 401) {
      admittedError.textContent = 'Your queue token was rejected. Refresh and rejoin the queue.';
    } else {
      admittedError.textContent = 'Registration didn\u2019t go through. Try again in a moment.';
    }
    admittedError.hidden = false;
  } finally {
    btnRegister.disabled = false;
    btnRegister.textContent = 'Complete registration';
  }
});

// ---- Boarding Pass Functions ----
function populateBoardingPass(confirmationId, name, email) {
  // Populate details
  bpName.textContent = name;
  bpEmail.textContent = email;
  bpConfirmation.textContent = confirmationId;

  const admittedTimeStr = admitTime ? new Date(admitTime).toLocaleTimeString() : '\u2014';
  bpAdmittedTime.textContent = admittedTimeStr;

  // Populate journey timeline
  const storedJoinPos = sessionStorage.getItem('surgeQueueJoinPosition');
  const storedJoinTime = sessionStorage.getItem('surgeQueueJoinTime');
  const storedAdmitTime = sessionStorage.getItem('surgeQueueAdmitTime');

  journeyPosition.textContent = storedJoinPos ? `#${storedJoinPos}` : '\u2014';

  if (storedJoinTime && storedAdmitTime) {
    const joinDate = new Date(storedJoinTime);
    const admitDate = new Date(storedAdmitTime);
    const waitedMs = admitDate - joinDate;
    const waitedSecs = Math.floor(waitedMs / 1000);
    journeyWaited.textContent = formatWaitTime(waitedSecs);
  } else {
    journeyWaited.textContent = '\u2014';
  }

  journeyAdmitted.textContent = admittedTimeStr;

  // Start token countdown
  startTokenCountdown();
}

function formatWaitTime(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function startTokenCountdown() {
  if (!admitToken) return;

  try {
    // Decode JWT payload (base64url)
    const parts = admitToken.split('.');
    if (parts.length !== 3) return;

    const payload = parts[1];
    // Add padding if needed
    const padded = payload + '='.repeat((4 - payload.length % 4) % 4);
    const decoded = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    const data = JSON.parse(decoded);

    if (data.exp) {
      const expDate = new Date(data.exp * 1000);
      tokenCountdown.hidden = false;
      updateCountdown(expDate);
      tokenInterval = setInterval(() => updateCountdown(expDate), 1000);
    }
  } catch (e) {
    // Silent fail if JWT decoding fails
    tokenCountdown.hidden = true;
  }
}

function updateCountdown(expDate) {
  const now = new Date();
  const diffMs = expDate - now;

  if (diffMs <= 0) {
    countdownDisplay.textContent = 'Expired';
    if (tokenInterval) clearInterval(tokenInterval);
    return;
  }

  const diffSecs = Math.floor(diffMs / 1000);
  const mins = Math.floor(diffSecs / 60);
  const secs = diffSecs % 60;
  countdownDisplay.textContent = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

// ---- Confetti Effect ----
function triggerConfetti() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const ctx = confettiCanvas.getContext('2d');
  confettiCanvas.width = window.innerWidth;
  confettiCanvas.height = window.innerHeight;

  const particles = [];
  const colors = ['#ffb020', '#35d07f', '#e7ecf2', '#ff6b6b'];

  for (let i = 0; i < 100; i++) {
    particles.push({
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
      vx: (Math.random() - 0.5) * 15,
      vy: (Math.random() - 0.5) * 15 - 5,
      color: colors[Math.floor(Math.random() * colors.length)],
      size: Math.random() * 8 + 4,
      rotation: Math.random() * 360,
      rotationSpeed: (Math.random() - 0.5) * 10,
    });
  }

  let startTime = null;
  const duration = 1800; // 1.8 seconds

  function animate(timestamp) {
    if (!startTime) startTime = timestamp;
    const elapsed = timestamp - startTime;

    if (elapsed >= duration) {
      ctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
      return;
    }

    ctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);

    particles.forEach(p => {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.3; // gravity
      p.rotation += p.rotationSpeed;

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate((p.rotation * Math.PI) / 180);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
      ctx.restore();
    });

    requestAnimationFrame(animate);
  }

  requestAnimationFrame(animate);
}

// ---- Boarding Pass Actions ----
btnCopy.addEventListener('click', async () => {
  const confirmation = bpConfirmation.textContent;
  if (!confirmation || confirmation === '\u2014') return;

  try {
    await navigator.clipboard.writeText(confirmation);
    const originalText = btnCopy.textContent;
    btnCopy.textContent = 'Copied!';
    setTimeout(() => btnCopy.textContent = originalText, 2000);
  } catch (e) {
    // Fallback for older browsers
    const textArea = document.createElement('textarea');
    textArea.value = confirmation;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    document.body.appendChild(textArea);
    textArea.select();
    try {
      document.execCommand('copy');
      const originalText = btnCopy.textContent;
      btnCopy.textContent = 'Copied!';
      setTimeout(() => btnCopy.textContent = originalText, 2000);
    } catch (err) {
      console.error('Copy failed', err);
    }
    document.body.removeChild(textArea);
  }
});

btnPrint.addEventListener('click', () => {
  window.print();
});

btnDownload.addEventListener('click', () => {
  const confirmation = bpConfirmation.textContent;
  const name = bpName.textContent;
  const email = bpEmail.textContent;
  const admitted = bpAdmittedTime.textContent;
  const position = journeyPosition.textContent;
  const waited = journeyWaited.textContent;

  const content = `SURGE QUEUE - BOARDING PASS
================================
Confirmation: ${confirmation}
Name: ${name}
Email: ${email}
Admitted: ${admitted}

JOURNEY
-------
Joined at position: ${position}
Time waited: ${waited}
Admitted at: ${admitted}

Generated: ${new Date().toLocaleString()}
`;

  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `boarding-pass-${confirmation}.txt`;
  a.click();
  URL.revokeObjectURL(url);
});

// ---- Resume mid-queue on reload ----
(async function init() {
  showPanel('landing');

  // Restore join position and time from sessionStorage
  joinPosition = sessionStorage.getItem('surgeQueueJoinPosition') || null;
  const storedJoinTime = sessionStorage.getItem('surgeQueueJoinTime');
  if (storedJoinTime) {
    joinTime = new Date(storedJoinTime);
  }

  if (userId) {
    try {
      const status = await getJSON(`/api/queue/status/${userId}`);
      showPanel('waiting');
      applyStatus(status);
      if (status.state === 'waiting') startPolling();
    } catch {
      sessionStorage.removeItem('surgeQueueUserId');
      userId = null;
    }
  }
})();
