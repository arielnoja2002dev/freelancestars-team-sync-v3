const SERVER_URL = "https://freelancestars-team-sync-v3.onrender.com";
const SERVER_ORIGIN = new URL(SERVER_URL).origin;

const statusView = document.getElementById("statusView");
const loadingState = document.getElementById("loadingState");
const loadingTitle = document.getElementById("loadingTitle");
const loadingDesc = document.getElementById("loadingDesc");
const offlineState = document.getElementById("offlineState");
const panelFrame = document.getElementById("panelFrame");

let isBooting = false;
let coldStartTimer = null;
let offlineHeartbeatTimer = null;
let versionCheckTimer = null;
let loadedPanelVersion = null;
let pendingPanelVersion = null;

function showLoading() {
  panelFrame.classList.add("hidden");
  statusView.classList.remove("hidden");
  offlineState.classList.add("hidden");
  loadingState.classList.remove("hidden");
  loadingTitle.textContent = "Connecting...";
  loadingDesc.textContent = "Loading FreelanceStars Team Sync";

  if (coldStartTimer) clearTimeout(coldStartTimer);
  coldStartTimer = setTimeout(() => {
    loadingTitle.textContent = "Waking up server...";
    loadingDesc.textContent = "Free server may take ~30s on first load";
  }, 2500);
}

function stopOfflineHeartbeat() {
  if (offlineHeartbeatTimer) {
    clearInterval(offlineHeartbeatTimer);
    offlineHeartbeatTimer = null;
  }
}

function startOfflineHeartbeat() {
  stopOfflineHeartbeat();
  offlineHeartbeatTimer = setInterval(async () => {
    if (isBooting || !panelFrame.classList.contains("hidden")) {
      stopOfflineHeartbeat();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    try {
      const res = await fetch(`${SERVER_URL}/health?t=${Date.now()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        stopOfflineHeartbeat();
        bootShell();
      }
    } catch {}
  }, 5000);
}

function stopVersionCheck() {
  if (versionCheckTimer) {
    clearInterval(versionCheckTimer);
    versionCheckTimer = null;
  }
}

function applyPendingPanelUpdateIfIdle() {
  if (!pendingPanelVersion || isBooting || panelFrame.classList.contains("hidden")) return;
  if (document.activeElement === panelFrame) return;
  const nextVersion = pendingPanelVersion;
  pendingPanelVersion = null;
  loadedPanelVersion = nextVersion;
  panelFrame.src = `${SERVER_URL}/panel?v=${encodeURIComponent(nextVersion)}`;
}

function startVersionCheck() {
  stopVersionCheck();
  versionCheckTimer = setInterval(async () => {
    if (isBooting || panelFrame.classList.contains("hidden")) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    try {
      const res = await fetch(`${SERVER_URL}/health?t=${Date.now()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data && data.panelVersion && loadedPanelVersion && data.panelVersion !== loadedPanelVersion) {
        pendingPanelVersion = data.panelVersion;
        applyPendingPanelUpdateIfIdle();
      }
    } catch {}
  }, 60000);
}

function showOffline() {
  stopVersionCheck();
  pendingPanelVersion = null;
  if (coldStartTimer) {
    clearTimeout(coldStartTimer);
    coldStartTimer = null;
  }
  panelFrame.classList.add("hidden");
  panelFrame.removeAttribute("src");
  statusView.classList.remove("hidden");
  loadingState.classList.add("hidden");
  offlineState.classList.remove("hidden");
  startOfflineHeartbeat();
}

function showPanel() {
  stopOfflineHeartbeat();
  if (coldStartTimer) {
    clearTimeout(coldStartTimer);
    coldStartTimer = null;
  }
  statusView.classList.add("hidden");
  panelFrame.classList.remove("hidden");
  startVersionCheck();
}

async function bootShell() {
  if (isBooting) return;
  isBooting = true;
  showLoading();

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    isBooting = false;
    showOffline();
    return;
  }

  try {
    const res = await fetch(`${SERVER_URL}/health?t=${Date.now()}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const healthData = await res.json().catch(() => null);
    loadedPanelVersion = healthData && healthData.panelVersion ? healthData.panelVersion : String(Date.now());
    pendingPanelVersion = null;

    const onFrameLoad = () => {
      panelFrame.removeEventListener("load", onFrameLoad);
      panelFrame.removeEventListener("error", onFrameError);
      isBooting = false;
      showPanel();
    };
    const onFrameError = () => {
      panelFrame.removeEventListener("load", onFrameLoad);
      panelFrame.removeEventListener("error", onFrameError);
      isBooting = false;
      showOffline();
    };

    panelFrame.addEventListener("load", onFrameLoad);
    panelFrame.addEventListener("error", onFrameError);
    panelFrame.src = `${SERVER_URL}/panel?v=${encodeURIComponent(loadedPanelVersion)}`;
  } catch {
    isBooting = false;
    showOffline();
  }
}

window.addEventListener("offline", () => {
  showOffline();
});

window.addEventListener("online", () => {
  if (panelFrame.classList.contains("hidden")) {
    bootShell();
  }
});

window.addEventListener("blur", () => {
  setTimeout(applyPendingPanelUpdateIfIdle, 0);
});

const ALLOWED_BRIDGE_REQUEST_TYPES = new Set([
  "TEAM_SYNC_RELOAD_EXT",
  "TEAM_SYNC_GET_STATE",
  "TEAM_SYNC_LIST_SESSIONS",
  "TEAM_SYNC_SET_SERVER_URL",
  "TEAM_SYNC_CONNECT",
  "TEAM_SYNC_DISCONNECT",
  "TEAM_SYNC_ACTION",
  "TEAM_SYNC_SYNC_NOW",
  "TEAM_SYNC_ASSIGN_TASK",
  "TEAM_SYNC_CHECK_OPEN_PAGE",
  "TEAM_SYNC_OPEN_TASK",
  "TEAM_SYNC_SCROLL_TO_TASK",
  "TEAM_SYNC_RETURN_TO_TASKS",
]);

// Bridge messages from remote panel iframe -> chrome.runtime
window.addEventListener("message", (event) => {
  if (event.origin !== SERVER_ORIGIN || event.source !== panelFrame.contentWindow) return;
  const data = event.data;
  if (!data || typeof data !== "object" || !data.__fstBridge) return;

  const { reqId, payload } = data;
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.type !== "string" ||
    !ALLOWED_BRIDGE_REQUEST_TYPES.has(payload.type)
  ) {
    if (reqId != null && panelFrame.contentWindow) {
      panelFrame.contentWindow.postMessage(
        { __fstBridgeReply: true, reqId, response: { ok: false, error: "Disallowed message type" } },
        SERVER_ORIGIN
      );
    }
    return;
  }

  try {
    chrome.runtime.sendMessage(payload, (response) => {
      const errMsg = chrome.runtime.lastError?.message || null;
      if (reqId != null && panelFrame.contentWindow) {
        panelFrame.contentWindow.postMessage(
          {
            __fstBridgeReply: true,
            reqId,
            response: errMsg ? { ok: false, error: errMsg } : response,
          },
          SERVER_ORIGIN
        );
      }
    });
  } catch {
    if (reqId != null && panelFrame.contentWindow) {
      panelFrame.contentWindow.postMessage(
        { __fstBridgeReply: true, reqId, response: undefined },
        SERVER_ORIGIN
      );
    }
  }
});

// Forward background broadcasts -> remote panel iframe
chrome.runtime.onMessage.addListener((msg) => {
  if (
    !msg ||
    (msg.type !== "TEAM_SYNC_STATE" && msg.type !== "TEAM_SYNC_OPEN_PAGE_INFO") ||
    !panelFrame.contentWindow ||
    panelFrame.classList.contains("hidden")
  ) {
    return;
  }
  panelFrame.contentWindow.postMessage(
    {
      __fstBridgeEvent: true,
      message: msg,
    },
    SERVER_ORIGIN
  );
});

bootShell();
