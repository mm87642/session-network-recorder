const $ = (id) => document.getElementById(id);
let state = null;
let timer = null;
let tabId = null;   // the tab the popup was opened on

async function call(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res?.ok) throw new Error(res?.error || 'The recorder did not answer.');
  return res.result;
}

function showError(text) {
  $('error').textContent = text || '';
  $('error').hidden = !text;
}

const two = (n) => String(n).padStart(2, '0');
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return `${h ? `${two(h)}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

function render() {
  $('idle').hidden = state.recording;
  $('active').hidden = !state.recording;
  if (timer) { clearInterval(timer); timer = null; }
  if (state.recording) {
    const tick = () => { $('elapsed').textContent = clock(Date.now() - state.startedAt); };
    tick();
    $('count').textContent = state.count;
    timer = setInterval(async () => {
      tick();
      try { state = await call({ type: 'getState', tabId }); } catch { return; }
      if (!state.recording) render(); else { $('count').textContent = state.count; renderTab(); }
    }, 1000);
    renderTab();
  } else {
    $('bodies').value = state.settings.bodies;
    $('reloadOnStart').checked = state.settings.reloadOnStart;
    $('followNewTabs').checked = state.settings.followNewTabs;
  }
}

function renderTab() {
  const others = state.tabs > 1 ? ` (${state.tabs} tabs in this recording)` : '';
  $('tabNote').textContent = state.tabInRecording ? `This tab is being recorded${others}.` : `This tab is not being recorded${others}.`;
  $('addTab').hidden = state.tabInRecording;
}

function viewerUrl(sessionId) {
  return chrome.runtime.getURL(`viewer/viewer.html${sessionId ? `?session=${sessionId}` : ''}`);
}

$('start').addEventListener('click', async () => {
  showError('');
  $('start').disabled = true;
  try {
    if (tabId == null) throw new Error('No active tab to record.');
    state = await call({
      type: 'start', tabId,
      settings: { bodies: $('bodies').value, reloadOnStart: $('reloadOnStart').checked, followNewTabs: $('followNewTabs').checked },
    });
    render();
  } catch (e) {
    showError(e.message);
  } finally {
    $('start').disabled = false;
  }
});

$('stop').addEventListener('click', async () => {
  showError('');
  $('stop').disabled = true;
  try {
    const result = await call({ type: 'stop' });
    await chrome.tabs.create({ url: viewerUrl(result.sessionId) });
    window.close();
  } catch (e) {
    showError(e.message);
    $('stop').disabled = false;
  }
});

$('addTab').addEventListener('click', async () => {
  showError('');
  $('addTab').disabled = true;
  try { state = await call({ type: 'addTab', tabId }); renderTab(); } catch (e) { showError(e.message); }
  $('addTab').disabled = false;
});

$('markerForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    state = { ...state, ...(await call({ type: 'marker', label: $('markerLabel').value.trim() })), tabInRecording: state.tabInRecording };
    $('markerLabel').value = '';
    $('markerLabel').placeholder = `Marker ${state.markers} added`;
  } catch (e) { showError(e.message); }
});

$('openViewer').addEventListener('click', (ev) => { ev.preventDefault(); chrome.tabs.create({ url: viewerUrl(state?.lastSessionId) }); });
$('openSettings').addEventListener('click', (ev) => { ev.preventDefault(); chrome.runtime.openOptionsPage(); });

const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
tabId = activeTab?.id ?? null;
call({ type: 'getState', tabId }).then((s) => { state = s; render(); }, (e) => showError(e.message));
