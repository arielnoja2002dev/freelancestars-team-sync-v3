const DEFAULT_SERVER_URL = "https://freelancestars-team-sync-v3.onrender.com";

let ws = null;
let reconnectTimer = null;
let keepAliveTimer = null;
let manualDisconnect = false;
let hasExplicitConnectOrDisconnect = false;
let connectAttemptId = 0;

let connectionConfig = {
  name: "",
  groupName: "",
  serverUrl: DEFAULT_SERVER_URL,
  sessionId: "",
  hostToken: "",
  password: "",
  isHost: false,
  autoConnect: false,
};

let sessionState = {
  status: "disconnected", // disconnected | connecting | connected
  sessionId: "",
  name: "",
  groupName: "",
  isHost: false,
  hasPassword: false,
  tasks: {},
  users: [],
  messages: [],
  updatedAt: null,
  lastError: null,
  lastErrorCode: null,
  lastNote: null,
};

function sanitizeConfigForStorage(cfg) {
  const { password, hostToken, ...rest } = cfg || {};
  return rest;
}

function getPublicConfig() {
  const { password, hostToken, ...rest } = connectionConfig;
  return {
    ...rest,
    defaultServerUrl: DEFAULT_SERVER_URL,
    httpUrl: normalizeHttpUrl(connectionConfig.serverUrl || DEFAULT_SERVER_URL),
  };
}

function storageGet(area, keys) {
  return new Promise((resolve) => {
    if (!area || typeof area.get !== "function") {
      resolve({});
      return;
    }
    try {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res || {});
      };
      const maybePromise = area.get(keys, done);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(done).catch(() => done({}));
      }
    } catch {
      resolve({});
    }
  });
}

function storageSet(area, items) {
  return new Promise((resolve) => {
    if (!area || typeof area.set !== "function") {
      resolve();
      return;
    }
    try {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const maybePromise = area.set(items, done);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(done).catch(done);
      }
    } catch {
      resolve();
    }
  });
}

function persistLocalConfig(cfg) {
  return storageSet(chrome.storage.local, {
    teamSyncConfig: sanitizeConfigForStorage(cfg),
  });
}

function persistSessionSecrets(password, hostToken) {
  if (!chrome.storage?.session) return Promise.resolve();
  return storageSet(chrome.storage.session, {
    teamSyncSessionPassword: typeof password === "string" ? password : "",
    teamSyncHostToken: typeof hostToken === "string" ? hostToken : "",
  });
}

function persistConfig(cfg) {
  return Promise.all([
    persistLocalConfig(cfg),
    persistSessionSecrets(cfg?.password || "", cfg?.hostToken || ""),
  ]);
}

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

const storageReady = (async () => {
  const localRes = await storageGet(chrome.storage.local, ["teamSyncConfig"]);
  const sessionRes = chrome.storage?.session
    ? await storageGet(chrome.storage.session, ["teamSyncSessionPassword", "teamSyncHostToken"])
    : {};

  if (!hasExplicitConnectOrDisconnect && localRes && localRes.teamSyncConfig) {
    const { password: _legacyPassword, hostToken: _legacyToken, host: _legacyHost, ...safeLocal } =
      localRes.teamSyncConfig;
    connectionConfig = {
      ...connectionConfig,
      ...safeLocal,
      serverUrl: safeLocal.serverUrl || DEFAULT_SERVER_URL,
    };
  }

  if (!hasExplicitConnectOrDisconnect && sessionRes) {
    if (typeof sessionRes.teamSyncSessionPassword === "string") {
      connectionConfig.password = sessionRes.teamSyncSessionPassword;
    }
    if (typeof sessionRes.teamSyncHostToken === "string") {
      connectionConfig.hostToken = sessionRes.teamSyncHostToken;
    }
  }
})();

storageReady.then(() => {
  if (
    !hasExplicitConnectOrDisconnect &&
    connectionConfig.autoConnect &&
    connectionConfig.name &&
    connectionConfig.serverUrl &&
    (connectionConfig.isHost || connectionConfig.sessionId)
  ) {
    connectToServer(connectionConfig, { isRetry: true });
  }
});

function parseHostTarget(hostInput) {
  let raw = String(hostInput || "").trim();
  if (!raw) raw = DEFAULT_SERVER_URL;

  const explicitSecure = /^https:\/\//i.test(raw) || /^wss:\/\//i.test(raw);
  const explicitPlain = /^http:\/\//i.test(raw) || /^ws:\/\//i.test(raw);
  const clean = raw.replace(/^https?:\/\//i, "").replace(/^wss?:\/\//i, "").replace(/\/+$/, "");

  const isIpOrLocal =
    /^localhost(:\d+)?$/i.test(clean) ||
    /^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(clean);

  const useTls = explicitSecure || (!explicitPlain && !isIpOrLocal);
  const hostWithPort = !clean.includes(":") && isIpOrLocal ? `${clean}:4747` : clean;

  return {
    wsUrl: `${useTls ? "wss" : "ws"}://${hostWithPort}`,
    httpUrl: `${useTls ? "https" : "http"}://${hostWithPort}`,
  };
}

function normalizeWsUrl(hostInput) {
  return parseHostTarget(hostInput).wsUrl;
}

function normalizeHttpUrl(hostInput) {
  return parseHostTarget(hostInput).httpUrl;
}

function broadcastToUI() {
  const uiPayload = {
    type: "TEAM_SYNC_STATE",
    config: getPublicConfig(),
    state: sessionState,
  };
  const tabPayload = {
    type: "TEAM_SYNC_STATE",
    state: sessionState,
  };

  chrome.runtime.sendMessage(uiPayload).catch(() => {});

  chrome.tabs.query({ url: "https://*.freelancestars.org/*" }, (tabs) => {
    for (const tab of tabs || []) {
      if (tab.id != null) {
        chrome.tabs.sendMessage(tab.id, tabPayload).catch(() => {});
      }
    }
  });
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function closeSocketQuietly(socket) {
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    socket.close();
  } catch {}
}

function disconnectFromServer(isManual = true) {
  ++connectAttemptId;
  hasExplicitConnectOrDisconnect = true;
  manualDisconnect = isManual;
  clearTimers();
  if (ws) {
    if (isManual && sessionState.isHost && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "host_end_session" }));
      } catch {}
    }
    closeSocketQuietly(ws);
    ws = null;
  }
  sessionState = {
    ...sessionState,
    status: "disconnected",
    sessionId: "",
    name: "",
    groupName: "",
    isHost: false,
    hasPassword: false,
    tasks: {},
    users: [],
    messages: [],
    lastError: null,
    lastErrorCode: null,
  };
  if (isManual) {
    connectionConfig.autoConnect = false;
    connectionConfig.password = "";
    connectionConfig.sessionId = "";
    connectionConfig.hostToken = "";
    persistConfig(connectionConfig);
  }
  broadcastToUI();
}

async function fetchAvailableSessions(targetUrl) {
  const httpUrl = normalizeHttpUrl(targetUrl || connectionConfig.serverUrl || DEFAULT_SERVER_URL);
  try {
    const res = await fetch(`${httpUrl}/sessions?t=${Date.now()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      // Generous timeout to allow Render free tier cold-start (~30-45s)
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) {
      return { ok: false, error: `Server returned HTTP ${res.status}`, sessions: [] };
    }
    const data = await res.json();
    if (!data || !data.ok || !Array.isArray(data.sessions)) {
      return { ok: false, error: "Invalid response from server.", sessions: [] };
    }
    return { ok: true, sessions: data.sessions, httpUrl };
  } catch (err) {
    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      error: isTimeout
        ? "Server timed out waking up. Please try Refresh."
        : "Cannot reach online server. Check your internet or Server URL.",
      sessions: [],
    };
  }
}

async function connectToServer(newConfig, options = {}) {
  const { isRetry = false } = options;
  const attemptId = ++connectAttemptId;
  hasExplicitConnectOrDisconnect = true;
  await storageReady;
  if (attemptId !== connectAttemptId) return;

  connectionConfig = {
    ...connectionConfig,
    ...newConfig,
    serverUrl: (newConfig?.serverUrl || connectionConfig.serverUrl || DEFAULT_SERVER_URL).trim(),
    autoConnect: isRetry ? Boolean(connectionConfig.autoConnect) : false,
  };
  if (!isRetry && newConfig?.isHost) {
    // Fresh host session should create a new room unless retrying
    connectionConfig.sessionId = "";
    connectionConfig.hostToken = "";
  }
  persistConfig(connectionConfig);

  manualDisconnect = false;
  clearTimers();
  if (ws) {
    closeSocketQuietly(ws);
    ws = null;
  }

  const wsUrl = normalizeWsUrl(connectionConfig.serverUrl);
  sessionState = {
    ...sessionState,
    status: "connecting",
    lastError: null,
    lastErrorCode: null,
    lastNote: null,
  };
  broadcastToUI();

  let socket;
  try {
    socket = new WebSocket(wsUrl);
    ws = socket;
  } catch {
    sessionState.status = "disconnected";
    sessionState.lastErrorCode = "URL_ERROR";
    sessionState.lastError = "Please enter a valid Server URL (e.g. https://your-app.onrender.com).";
    broadcastToUI();
    return;
  }

  socket.onopen = () => {
    if (ws !== socket) return;
    sendWs({
      type: "join",
      name: connectionConfig.name,
      groupName: connectionConfig.groupName || "",
      sessionId: connectionConfig.sessionId || "",
      hostToken: connectionConfig.hostToken || "",
      password: connectionConfig.password || "",
      isHost: Boolean(connectionConfig.isHost),
    });

    keepAliveTimer = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        // Keep MV3 service worker & Render WebSocket proxy alive
        chrome.runtime.getPlatformInfo(() => {});
        sendWs({ type: "ping" });
      }
    }, 20000);
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if (msg.type === "joined") {
      connectionConfig.autoConnect = true;
      connectionConfig.sessionId = msg.sessionId || connectionConfig.sessionId;
      if (msg.hostToken) {
        connectionConfig.hostToken = msg.hostToken;
      }
      persistConfig(connectionConfig);

      sessionState.status = "connected";
      sessionState.sessionId = msg.sessionId || "";
      sessionState.name = msg.name;
      sessionState.groupName = msg.groupName || "";
      sessionState.isHost = Boolean(msg.isHost);
      sessionState.hasPassword = Boolean(msg.hasPassword);
      sessionState.lastError = null;
      sessionState.lastErrorCode = null;
      broadcastToUI();
      return;
    }

    if (msg.type === "state") {
      sessionState.status = "connected";
      if (msg.sessionId) sessionState.sessionId = msg.sessionId;
      if (msg.groupName) sessionState.groupName = msg.groupName;
      sessionState.hasPassword = Boolean(msg.hasPassword);
      sessionState.tasks = msg.tasks || {};
      sessionState.users = msg.users || [];
      sessionState.messages = Array.isArray(msg.messages) ? msg.messages : [];
      sessionState.updatedAt = msg.updatedAt || null;
      sessionState.lastNote = msg.note || null;
      sessionState.lastError = null;
      broadcastToUI();
      return;
    }

    if (msg.type === "session_ended") {
      manualDisconnect = true;
      clearTimers();
      closeSocketQuietly(socket);
      ws = null;
      connectionConfig.autoConnect = false;
      connectionConfig.sessionId = "";
      connectionConfig.hostToken = "";
      persistConfig(connectionConfig);
      sessionState = {
        ...sessionState,
        status: "disconnected",
        sessionId: "",
        name: "",
        groupName: "",
        isHost: false,
        hasPassword: false,
        tasks: {},
        users: [],
        messages: [],
        lastNote: msg.message || "Host ended the session",
        lastError: msg.message || "Host ended the session",
      };
      broadcastToUI();
      return;
    }

    if (msg.type === "error") {
      sessionState.lastError = msg.message || "Server error";
      sessionState.lastErrorCode = msg.code || null;
      if (
        msg.code === "INVALID_PASSWORD" ||
        msg.code === "NAME_REQUIRED" ||
        msg.code === "NAME_IN_USE" ||
        msg.code === "ALREADY_JOINED" ||
        msg.code === "TOO_MANY_ATTEMPTS" ||
        msg.code === "HOST_ALREADY_ACTIVE" ||
        msg.code === "SESSION_NOT_FOUND" ||
        msg.code === "SESSION_REQUIRED"
      ) {
        manualDisconnect = true;
        clearTimers();
        closeSocketQuietly(socket);
        ws = null;
        sessionState.status = "disconnected";
        connectionConfig.autoConnect = false;
        if (msg.code === "SESSION_NOT_FOUND") {
          connectionConfig.sessionId = "";
          connectionConfig.hostToken = "";
        }
        persistConfig(connectionConfig);
      }
      broadcastToUI();
    }
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    if (sessionState.status === "connecting") {
      sessionState.lastErrorCode = "URL_ERROR";
      sessionState.lastError =
        "Cannot connect to online server. If using Render free tier, wait a few seconds for it to wake up and retry.";
      broadcastToUI();
    }
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    clearTimers();
    ws = null;
    if (sessionState.status !== "disconnected") {
      sessionState.status = "disconnected";
      broadcastToUI();
    }
    if (!manualDisconnect && connectionConfig.autoConnect) {
      reconnectTimer = setTimeout(() => {
        connectToServer(connectionConfig, { isRetry: true });
      }, 3000);
    }
  };
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

async function sendTabScrapeRequest(tabId, scrapeOnly = false, targetKind = "my_tasks") {
  let resp = null;
  let error = null;
  try {
    resp = await chrome.tabs.sendMessage(tabId, {
      type: "TEAM_SYNC_REQUEST_SCRAPE",
      scrapeOnly,
      targetKind,
    });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      resp = await chrome.tabs.sendMessage(tabId, {
        type: "TEAM_SYNC_REQUEST_SCRAPE",
        scrapeOnly,
        targetKind,
      });
    } catch (err) {
      error = err?.message || "Could not reach /design_tasks tab.";
    }
  }
  return { resp, error };
}

async function requestTabResync(options = {}) {
  const targetKind = options.targetKind || "my_tasks";
  const scrapeOnly = targetKind === "open_tasks";
  const tabs = await chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*" });
  const validTabs = (tabs || []).filter((t) => t && t.id != null);
  if (validTabs.length === 0) {
    const errMsg = "No /design_tasks tab found. Open freelancestars.org/design_tasks first.";
    sessionState.lastError = errMsg;
    broadcastToUI();
    return { ok: false, count: 0, error: errMsg };
  }

  let selectedTab = null;
  try {
    const focusedActive = await chrome.tabs.query({
      url: "https://*.freelancestars.org/design_tasks*",
      active: true,
      lastFocusedWindow: true,
    });
    selectedTab = (focusedActive || []).find((t) => t && t.id != null) || null;
  } catch {}

  if (!selectedTab) {
    selectedTab = validTabs.find((t) => t.active) || null;
  }

  let lastError = null;
  if (!selectedTab && validTabs.length > 1) {
    let fallbackWithTable = null;
    for (const tab of validTabs) {
      const { resp, error } = await sendTabScrapeRequest(tab.id, true, targetKind);
      if (error) lastError = error;
      if (resp && resp.ok && Array.isArray(resp.tasks) && resp.tasks.length > 0) {
        selectedTab = tab;
        break;
      }
      if (!fallbackWithTable && resp && resp.tableFound) {
        fallbackWithTable = tab;
      }
    }
    if (!selectedTab) {
      selectedTab = fallbackWithTable || validTabs[0];
    }
  }

  if (!selectedTab) {
    selectedTab = validTabs[0];
  }

  const { resp, error } = await sendTabScrapeRequest(selectedTab.id, scrapeOnly, targetKind);
  if (error) lastError = error;

  if (resp && resp.ok) {
    if (sessionState.lastError && sessionState.lastError.includes("/design_tasks")) {
      sessionState.lastError = null;
      broadcastToUI();
    }
    return {
      ok: true,
      count: 1,
      tasks: Array.isArray(resp.tasks) ? resp.tasks : undefined,
      taskIds: Array.isArray(resp.taskIds) ? resp.taskIds : undefined,
      taskCount: typeof resp.taskCount === "number" ? resp.taskCount : undefined,
    };
  }

  return {
    ok: false,
    count: 0,
    error: resp?.error || lastError || "Could not sync My tasks from /design_tasks tab.",
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "TEAM_SYNC_RELOAD_EXT") {
    chrome.runtime.reload();
    return;
  }

  if (msg.type === "TEAM_SYNC_GET_STATE") {
    storageReady.then(() => {
      sendResponse({
        config: getPublicConfig(),
        state: sessionState,
      });
    });
    return true;
  }

  if (msg.type === "TEAM_SYNC_LIST_SESSIONS") {
    storageReady
      .then(() => fetchAvailableSessions(msg.serverUrl))
      .then((result) => sendResponse(result));
    return true;
  }

  if (msg.type === "TEAM_SYNC_SET_SERVER_URL") {
    storageReady.then(() => {
      const nextUrl = String(msg.serverUrl || "").trim() || DEFAULT_SERVER_URL;
      connectionConfig.serverUrl = nextUrl;
      persistLocalConfig(connectionConfig);
      sendResponse({ ok: true, config: getPublicConfig() });
    });
    return true;
  }

  if (msg.type === "TEAM_SYNC_CONNECT") {
    connectToServer(msg.config || {});
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "TEAM_SYNC_DISCONNECT") {
    disconnectFromServer(true);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "TEAM_SYNC_ACTION") {
    if (sessionState.status !== "connected") {
      sendResponse({ ok: false, error: "Not joined to session." });
      return true;
    }
    const sent = sendWs(msg.payload);
    if (!sent) {
      sessionState.lastError = "Not connected to online server.";
      broadcastToUI();
    }
    sendResponse({ ok: sent });
    return true;
  }

  if (msg.type === "TEAM_SYNC_SYNC_NOW") {
    requestTabResync({ targetKind: msg.targetKind || "my_tasks" }).then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === "TEAM_SYNC_CHECK_OPEN_PAGE") {
    chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*", active: true }, async (activeTabs) => {
      try {
        let target = (activeTabs || []).find((t) => t && t.id != null);
        if (!target) {
          const allTabs = await chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*" });
          target = (allTabs || []).find((t) => t && t.id != null);
        }
        if (!target || target.id == null) {
          sendResponse({ ok: false, canDirectConfirm: false });
          return;
        }
        try {
          const res = await chrome.tabs.sendMessage(target.id, { type: "TEAM_SYNC_CHECK_OPEN_PAGE" });
          sendResponse(res || { ok: false, canDirectConfirm: false });
        } catch {
          await chrome.scripting.executeScript({ target: { tabId: target.id }, files: ["content.js"] });
          const res = await chrome.tabs.sendMessage(target.id, { type: "TEAM_SYNC_CHECK_OPEN_PAGE" });
          sendResponse(res || { ok: false, canDirectConfirm: false });
        }
      } catch {
        sendResponse({ ok: false, canDirectConfirm: false });
      }
    });
    return true;
  }

  if (msg.type === "TEAM_SYNC_ASSIGN_TASK" && msg.taskId) {
    chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*", active: true }, async (activeTabs) => {
      let target = (activeTabs || []).find((t) => t && t.id != null);
      if (!target) {
        try {
          const allTabs = await chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*" });
          target = (allTabs || []).find((t) => t && t.id != null);
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || "Could not query /design_tasks tabs." });
          return;
        }
      }
      if (!target || target.id == null) {
        sendResponse({ ok: false, error: "Open freelancestars.org/design_tasks first." });
        return;
      }
      try {
        const res = await chrome.tabs.sendMessage(target.id, {
          type: "TEAM_SYNC_ASSIGN_TASK",
          taskId: msg.taskId,
        });
        sendResponse(res || { ok: true, assigned: false });
      } catch {
        try {
          await chrome.scripting.executeScript({ target: { tabId: target.id }, files: ["content.js"] });
          const res = await chrome.tabs.sendMessage(target.id, {
            type: "TEAM_SYNC_ASSIGN_TASK",
            taskId: msg.taskId,
          });
          sendResponse(res || { ok: true, assigned: false });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || "Could not reach /design_tasks tab." });
        }
      }
    });
    return true;
  }

  if ((msg.type === "TEAM_SYNC_OPEN_TASK" || msg.type === "TEAM_SYNC_SCROLL_TO_TASK") && msg.taskId) {
    chrome.tabs.query({ url: "https://*.freelancestars.org/design_tasks*" }, async (tabs) => {
      for (const tab of tabs || []) {
        if (tab.id == null) continue;
        try {
          await chrome.tabs.sendMessage(tab.id, {
            type: msg.type,
            taskId: msg.taskId,
            targetKind: msg.targetKind || "my_tasks",
          });
        } catch {
          try {
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
            await chrome.tabs.sendMessage(tab.id, {
              type: msg.type,
              taskId: msg.taskId,
              targetKind: msg.targetKind || "my_tasks",
            });
          } catch {}
        }
      }
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "TEAM_SYNC_RETURN_TO_TASKS") {
    chrome.tabs.query({ active: true, currentWindow: true }, async (activeTabs) => {
      let target = activeTabs.find(
        (t) => t.id != null && typeof t.url === "string" && /^https:\/\/([^/]+\.)?freelancestars\.org\//i.test(t.url)
      );
      if (!target) {
        const fsActiveTabs = await chrome.tabs.query({ url: "https://*.freelancestars.org/*", active: true });
        target = fsActiveTabs.find((t) => t.id != null);
      }
      if (target && target.id != null) {
        try {
          const origin = target.url ? new URL(target.url).origin : "https://www.freelancestars.org";
          await chrome.tabs.update(target.id, { url: `${origin}/design_tasks` });
        } catch {}
      }
    });
    sendResponse({ ok: true });
    return true;
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    (changeInfo.status === "complete" || changeInfo.url) &&
    tab &&
    typeof tab.url === "string" &&
    /^https:\/\/([^/]+\.)?freelancestars\.org\/design_tasks\/\d+/i.test(tab.url)
  ) {
    const checkAndNotify = () => {
      chrome.tabs
        .sendMessage(tabId, { type: "TEAM_SYNC_CHECK_OPEN_PAGE" })
        .then((res) => {
          if (res && res.ok) {
            chrome.runtime
              .sendMessage({
                type: "TEAM_SYNC_OPEN_PAGE_INFO",
                url: res.url,
                hasAssignBtn: Boolean(res.hasAssignBtn),
                canDirectConfirm: Boolean(res.canDirectConfirm),
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    };
    checkAndNotify();
    setTimeout(checkAndNotify, 900);
  }
});
