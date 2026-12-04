const DEFAULT_SETTINGS = { bodies: 'api', maxBodyKB: 1024, followNewTabs: true, reloadOnStart: false };
const $ = (id) => document.getElementById(id);

function say(text, cls = '') {
  $('status').textContent = text;
  $('status').className = cls;
}

$('save').addEventListener('click', async () => {
  try {
    await chrome.storage.local.set({ settings: {
      bodies: $('bodies').value,
      maxBodyKB: Math.min(20480, Math.max(16, Number($('maxBodyKB').value) || DEFAULT_SETTINGS.maxBodyKB)),
      followNewTabs: $('followNewTabs').checked, reloadOnStart: $('reloadOnStart').checked,
    } });
    say('Saved.', 'ok');
  } catch (e) { say(e.message, 'error'); }
});

const stored = await chrome.storage.local.get('settings');
const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
$('bodies').value = settings.bodies;
$('maxBodyKB').value = settings.maxBodyKB;
$('followNewTabs').checked = settings.followNewTabs;
$('reloadOnStart').checked = settings.reloadOnStart;
