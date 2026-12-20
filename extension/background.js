const DEFAULT_EXCLUSIONS = [
  'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'icloud.com',
  'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'capitalone.com',
  'mychart.com', 'mychart.org', '1password.com', 'lastpass.com', 'bitwarden.com'
];

function isCapturable(url, exclusions) {
  if (!url || /^(chrome|edge|brave|about|moz-extension|chrome-extension):/i.test(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return !exclusions.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch (_) {
    return false;
  }
}

function aiSafeUrl(raw) {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch (_) {
    return raw;
  }
}

async function settings() {
  const saved = await chrome.storage.local.get(['apiBase', 'token', 'excludedDomains']);
  return {
    apiBase: String(saved.apiBase || '').replace(/\/$/, ''),
    token: saved.token || '',
    exclusions: Array.isArray(saved.excludedDomains) ? saved.excludedDomains : DEFAULT_EXCLUSIONS,
  };
}

async function api(path, init = {}) {
  const { apiBase, token } = await settings();
  if (!apiBase || !token) throw new Error('Sign in to NanyNany in extension settings first.');
  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `NanyNany request failed (${response.status}).`);
  return payload;
}

async function capture(windowOnly) {
  const { exclusions } = await settings();
  const query = windowOnly ? { currentWindow: true } : {};
  const openTabs = await chrome.tabs.query(query);
  const tabs = openTabs.filter(tab => isCapturable(tab.url, exclusions)).map(tab => ({
    title: tab.title || tab.url || 'Untitled tab',
    url: tab.url,
    safeUrl: aiSafeUrl(tab.url),
    windowId: tab.windowId,
    groupId: tab.groupId,
    lastAccessed: tab.lastAccessed || null,
    tabId: tab.id,
  }));
  if (!tabs.length) throw new Error('No capturable tabs found.');

  const sessionId = crypto.randomUUID();
  const analysis = await api('/analyze-session', {
    method: 'POST',
    body: JSON.stringify({ tabs: tabs.map(({ title, safeUrl, windowId, groupId, lastAccessed }) => ({ title, url: safeUrl, windowId, groupId, lastAccessed })) }),
  });

  const capturedAt = new Date().toISOString();
  const groups = (analysis.groups || []).map(group => ({
    title: group.title,
    whatYouWereDoing: group.whatYouWereDoing || '',
    status: 'open',
    tabs: (group.tabs || []).map(analyzed => {
      const full = tabs.find(tab => tab.url === analyzed.url || tab.safeUrl === analyzed.url || tab.title === analyzed.title);
      return { title: analyzed.title || full?.title || 'Untitled tab', url: full?.url || analyzed.url };
    }),
  }));
  const resource = {
    id: `session-${sessionId}`,
    type: 'session',
    title: analysis.title || groups.map(group => group.title).slice(0, 3).join(', ') || 'Tab session',
    summary: analysis.summary || `${groups.length} things in progress across ${tabs.length} tabs`,
    whyUseful: 'Keeps the context behind your open tabs so you can close them without losing your place.',
    useWhen: 'When returning to any of these projects',
    platform: 'Chrome tabs',
    topics: groups.map(group => group.title),
    technologies: [],
    savedAt: capturedAt,
    status: 'saved',
    session: { capturedAt, source: 'chrome-tabs', tabCount: tabs.length, groups },
  };
  await api(`/resources/${encodeURIComponent(resource.id)}`, { method: 'PUT', body: JSON.stringify({ data: resource }) });
  return { resource, tabIds: tabs.map(tab => tab.tabId).filter(Number.isInteger) };
}

const QUICK_TOPICS = ['Design', 'Ideas', 'Technology', 'Research', 'Business', 'Shopping', 'Education'];

function pageTopic(value) {
  const topic = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!topic || topic.length > 60) throw new Error('Enter a category of 1 to 60 characters.');
  return topic;
}

function existingTopics(resources) {
  const names = new Map(QUICK_TOPICS.map(topic => [topic.toLowerCase(), topic]));
  for (const resource of resources) {
    if (resource?.status === 'archived' || resource?.type === 'session') continue;
    for (const raw of Array.isArray(resource?.topics) ? resource.topics : []) {
      if (typeof raw !== 'string') continue;
      const topic = raw.trim().replace(/\s+/g, ' ');
      if (topic.length && topic.length <= 60 && !names.has(topic.toLowerCase())) {
        names.set(topic.toLowerCase(), topic);
      }
    }
  }
  return [...names.values()];
}

function checkedPageUrl(raw, exclusions) {
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Open a website to save it.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !isCapturable(url.href, exclusions)) {
    throw new Error('This page is restricted or excluded from NanyNany capture.');
  }
  // The existing resource index may process the saved URL. Do not capture obvious
  // session credentials or authorization links, even if the domain is allowed.
  for (const name of url.searchParams.keys()) {
    if (/^(access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|session[_-]?id|auth[_-]?code|api[_-]?key|signature|x-amz-signature|code)$/i.test(name)) {
      throw new Error('This URL may contain a private credential. Open a public link instead.');
    }
  }
  if (/(?:^|[&#?])(?:access_token|id_token|token|password)=/i.test(url.hash)) {
    throw new Error('This URL may contain a private credential. Open a public link instead.');
  }
  return url.href;
}

async function currentPage(exclusions) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !Number.isInteger(tab.id) || tab.incognito) throw new Error('Open a regular browser tab to save a page.');
  const url = checkedPageUrl(tab.url, exclusions);
  return { tabId: tab.id, url, title: String(tab.title || new URL(url).hostname).slice(0, 500) };
}

function requireCaptureConnection(connection) {
  if (!connection.token || !connection.apiBase) throw new Error('Sign in to NanyNany in extension settings first.');
  const configured = new URL(connection.apiBase);
  if (configured.protocol !== 'https:' || configured.username || configured.password ||
      configured.search || configured.hash) {
    throw new Error('Use an HTTPS NanyNany server address in Settings.');
  }
}

async function captureApi(connection, path, init = {}) {
  requireCaptureConnection(connection);
  const response = await fetch(connection.apiBase + path, {
    ...init, redirect: 'error', credentials: 'omit',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + connection.token },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(response.status === 401 ? 'Session expired. Sign in again in Settings.' : 'NanyNany could not save or load this page (' + response.status + ').');
  return data;
}

async function pageCaptureInfo() {
  const connection = await settings();
  requireCaptureConnection(connection);
  return { page: await currentPage(connection.exclusions) };
}

async function pageResourceId(url, topic) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([url, topic.toLowerCase()])));
  return 'page-' + [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

let pageCaptureQueue = Promise.resolve();

async function capturePage(message) {
  const connection = await settings();
  requireCaptureConnection(connection);
  const page = await currentPage(connection.exclusions);
  if (message.tabId !== page.tabId || message.url !== page.url) {
    throw new Error('The active page changed. Reopen the extension and try again.');
  }
  let topic = pageTopic(message.topic);
  const note = String(message.note ?? '').trim().slice(0, 2000);
  // Read from the existing authenticated library; no second repository/database.
  const payload = await captureApi(connection, '/resources');
  if (!Array.isArray(payload.resources)) throw new Error('NanyNany returned an invalid library response.');
  const resources = payload.resources;
  topic = existingTopics(resources).find(name => name.toLowerCase() === topic.toLowerCase()) || topic;
  const id = await pageResourceId(page.url, topic);
  const prior = resources.find(resource => resource?.id === id || (resource?.url === page.url &&
    resource?.status !== 'archived' && Array.isArray(resource.topics) &&
    resource.topics.some(value => typeof value === 'string' && value.trim().toLowerCase() === topic.toLowerCase())));

  // Recheck account, exclusions, and tab after the library request before writing.
  const latest = await settings();
  if (connection.apiBase !== latest.apiBase || connection.token !== latest.token) {
    throw new Error('NanyNany connection changed. Reopen the extension.');
  }
  const current = await currentPage(latest.exclusions);
  if (current.tabId !== page.tabId || current.url !== page.url) {
    throw new Error('The active page changed. Reopen the extension and try again.');
  }
  if (prior) return { topic, duplicate: true };
  const resource = {
    id, type: 'website', title: page.title, url: page.url, platform: new URL(page.url).hostname,
    summary: note, whyUseful: note, useWhen: '', topics: [topic], technologies: [],
    savedAt: new Date().toISOString(), status: 'saved',
  };
  const result = await captureApi(connection, '/resources/' + encodeURIComponent(id), {
    method: 'PUT', body: JSON.stringify({ data: resource }),
  });
  if (result.ok !== true) throw new Error('NanyNany did not confirm the save.');
  return { topic, duplicate: false };
}

async function listSessions() {
  const { exclusions } = await settings();
  const payload = await api('/resources');
  const resources = Array.isArray(payload.resources) ? payload.resources : [];
  const byDate = value => String(value || '');
  const sessions = resources
    .filter(resource => resource && resource.type === 'session' && resource.session)
    .sort((a, b) => byDate(b.session.capturedAt || b.savedAt).localeCompare(byDate(a.session.capturedAt || a.savedAt)))
    .map(resource => {
      const groups = (resource.session.groups || [])
        .map(group => ({
          title: group.title || 'Tabs',
          tabs: (group.tabs || [])
            .filter(tab => isCapturable(tab && tab.url, exclusions))
            .map(tab => ({ title: tab.title || tab.url || 'Untitled tab', url: tab.url })),
        }))
        .filter(group => group.tabs.length);
      const tabCount = groups.reduce((sum, group) => sum + group.tabs.length, 0);
      return {
        id: resource.id,
        title: resource.title || 'Tab session',
        summary: resource.summary || '',
        capturedAt: resource.session.capturedAt || resource.savedAt || '',
        tabCount,
        groups,
      };
    })
    .filter(session => session.tabCount > 0);
  return { sessions, topics: existingTopics(resources) };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'page-capture-info' || message?.type === 'capture-page') {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) {
      sendResponse({ ok: false, error: 'Unauthorized capture request.' });
      return false;
    }
    const task = message.type === 'page-capture-info'
      ? pageCaptureInfo()
      : (pageCaptureQueue = pageCaptureQueue.catch(() => {}).then(() => capturePage(message)));
    task.then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'capture-session') {
    capture(Boolean(message.windowOnly)).then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'close-captured-tabs') {
    chrome.tabs.remove((message.tabIds || []).filter(Number.isInteger)).then(() => sendResponse({ ok: true })).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'list-sessions') {
    listSessions()
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message, needsSignIn: /sign in/i.test(error.message) }));
    return true;
  }
});
