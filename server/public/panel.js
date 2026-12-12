(() => {
  if (typeof window.chrome !== "undefined" && window.chrome.runtime && typeof window.chrome.runtime.sendMessage === "function") {
    return;
  }
  const EXTENSION_ORIGIN = "chrome-extension://cihmehffmcmliekfeoapckgndbloniao";
  let nextReqId = 1;
  const pendingCallbacks = new Map();
  const messageListeners = new Set();

  window.addEventListener("message", (event) => {
    if (event.origin !== EXTENSION_ORIGIN || event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.__fstBridgeReply && data.reqId != null) {
      const cb = pendingCallbacks.get(data.reqId);
      if (cb) {
        pendingCallbacks.delete(data.reqId);
        cb(data.response);
      }
      return;
    }
    if (data.__fstBridgeEvent && data.message) {
      for (const listener of messageListeners) {
        try {
          listener(data.message);
        } catch {}
      }
    }
  });

  window.chrome = {
    runtime: {
      lastError: null,
      sendMessage(payload, callback) {
        const reqId = nextReqId++;
        if (typeof callback === "function") {
          pendingCallbacks.set(reqId, callback);
          setTimeout(() => {
            if (pendingCallbacks.has(reqId)) {
              pendingCallbacks.delete(reqId);
              callback(undefined);
            }
          }, 50000);
        }
        window.parent.postMessage({ __fstBridge: true, reqId, payload }, EXTENSION_ORIGIN);
      },
      onMessage: {
        addListener(fn) {
          if (typeof fn === "function") messageListeners.add(fn);
        },
        removeListener(fn) {
          messageListeners.delete(fn);
        },
      },
      reload() {
        window.parent.postMessage({ __fstBridge: true, payload: { type: "TEAM_SYNC_RELOAD_EXT" } }, EXTENSION_ORIGIN);
      },
    },
  };
})();

const els = {
  brandTitle: document.getElementById("brandTitle"),
  statusBadge: document.getElementById("statusBadge"),
  reloadExtBtn: document.getElementById("reloadExtBtn"),
  disconnectBtn: document.getElementById("disconnectBtn"),
  errorBanner: document.getElementById("errorBanner"),
  setupView: document.getElementById("setupView"),
  connectedView: document.getElementById("connectedView"),
  roleJoinBtn: document.getElementById("roleJoinBtn"),
  roleHostBtn: document.getElementById("roleHostBtn"),
  connectForm: document.getElementById("connectForm"),
  nameInput: document.getElementById("nameInput"),
  joinOnlineSection: document.getElementById("joinOnlineSection"),
  refreshSessionsBtn: document.getElementById("refreshSessionsBtn"),
  groupSearchWrap: document.getElementById("groupSearchWrap"),
  groupSearchInput: document.getElementById("groupSearchInput"),
  sessionsList: document.getElementById("sessionsList"),
  hostFormSection: document.getElementById("hostFormSection"),
  groupNameInput: document.getElementById("groupNameInput"),
  passwordInput: document.getElementById("passwordInput"),
  connectBtn: document.getElementById("connectBtn"),
  userCount: document.getElementById("userCount"),
  teamUnreadDot: document.getElementById("teamUnreadDot"),
  teamTotalDone: document.getElementById("teamTotalDone"),
  usersList: document.getElementById("usersList"),
  chatMessages: document.getElementById("chatMessages"),
  chatForm: document.getElementById("chatForm"),
  chatInput: document.getElementById("chatInput"),
  sessionIdBadge: document.getElementById("sessionIdBadge"),
  sessionGroupSummary: document.getElementById("sessionGroupSummary"),
  passwordStateTag: document.getElementById("passwordStateTag"),
  passwordForm: document.getElementById("passwordForm"),
  newPasswordInput: document.getElementById("newPasswordInput"),
  nonHostSettingNote: document.getElementById("nonHostSettingNote"),
  tabMytask: document.getElementById("tabMytask"),
  taskModeTabBtn: document.getElementById("taskModeTabBtn"),
  taskFilterBar: document.getElementById("taskFilterBar"),
  tabTeam: document.getElementById("tabTeam"),
  tabSetting: document.getElementById("tabSetting"),
  searchInput: document.getElementById("searchInput"),
  clearSearchBtn: document.getElementById("clearSearchBtn"),
  syncReloadBtn: document.getElementById("syncReloadBtn"),
  tasksContainer: document.getElementById("tasksContainer"),
  countAll: document.getElementById("countAll"),
  doneFilterBtn: document.getElementById("doneFilterBtn"),
  doneFilterLabel: document.getElementById("doneFilterLabel"),
  countDone: document.getElementById("countDone"),
  confirmModal: document.getElementById("confirmModal"),
  confirmTitle: document.getElementById("confirmTitle"),
  confirmMessage: document.getElementById("confirmMessage"),
  confirmModeToggle: document.getElementById("confirmModeToggle"),
  confirmModeDoneBtn: document.getElementById("confirmModeDoneBtn"),
  confirmModeBlockedBtn: document.getElementById("confirmModeBlockedBtn"),
  confirmChecklist: document.getElementById("confirmChecklist"),
  confirmReasonWrap: document.getElementById("confirmReasonWrap"),
  confirmReasonInput: document.getElementById("confirmReasonInput"),
  confirmCancelBtn: document.getElementById("confirmCancelBtn"),
  confirmOkBtn: document.getElementById("confirmOkBtn"),
  toast: document.getElementById("toast"),
};

let currentConfig = {
  name: "",
  groupName: "",
  serverUrl: "",
  defaultServerUrl: "",
  httpUrl: "",
  isHost: false,
};
let currentState = {
  status: "disconnected",
  sessionId: "",
  name: "",
  groupName: "",
  isHost: false,
  hasPassword: false,
  tasks: {},
  users: [],
  lastError: null,
  lastNote: null,
};
let selectedRoleIsHost = false;
let activeFilter = "all";
let doneViewMode = "my_done"; // my_done | all_done
let searchQuery = "";
let groupFilterQuery = "";
let toastTimer = null;
let pendingAccept = false;
let pendingAcceptTimer = null;

let availableSessions = [];
let sessionsLoading = false;
let sessionsError = null;
let hasLoadedSessionsOnce = false;
let promptPasswordSessionId = null;
let coldStartHintTimer = null;

function clearPendingAccept() {
  if (pendingAcceptTimer) {
    clearTimeout(pendingAcceptTimer);
    pendingAcceptTimer = null;
  }
  if (pendingAccept) {
    pendingAccept = false;
    renderTasks();
  }
}

function startPendingAccept() {
  pendingAccept = true;
  if (pendingAcceptTimer) clearTimeout(pendingAcceptTimer);
  pendingAcceptTimer = setTimeout(() => {
    pendingAcceptTimer = null;
    if (pendingAccept) {
      pendingAccept = false;
      renderTasks();
      showToast("Action timed out. Please try again.");
    }
  }, 5000);
  renderTasks();
}

function showToast(text, variant = "default") {
  if (!text) return;
  els.toast.textContent = text;
  els.toast.classList.toggle("toast-error", variant === "error");
  els.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), variant === "error" ? 3400 : 2600);
}

function updateSetupButtonState() {
  const hasName = els.nameInput.value.trim().length > 0;
  els.connectBtn.disabled = !hasName;
}

function hydrateSetupInputsFromConfig(config) {
  if (!config) return;
  if (!els.nameInput.value.trim() && config.name) {
    els.nameInput.value = String(config.name).toUpperCase();
  }
  if (!els.groupNameInput.value.trim() && config.groupName) {
    els.groupNameInput.value = String(config.groupName).toUpperCase();
  }
  updateSetupButtonState();
}

function setRole(isHost) {
  selectedRoleIsHost = isHost;
  els.roleJoinBtn.classList.toggle("active", !isHost);
  els.roleHostBtn.classList.toggle("active", isHost);
  els.roleJoinBtn.setAttribute("aria-selected", String(!isHost));
  els.roleHostBtn.setAttribute("aria-selected", String(isHost));

  els.joinOnlineSection.classList.toggle("hidden", isHost);
  els.hostFormSection.classList.toggle("hidden", !isHost);
  updateSetupButtonState();
  updateWifiIcon(currentState.status || "disconnected");

  if (!isHost && (currentState.status || "disconnected") === "disconnected") {
    fetchAvailableSessions();
  }
}

function bindUppercaseInput(inputEl) {
  inputEl.addEventListener("input", () => {
    const pos = inputEl.selectionStart;
    inputEl.value = inputEl.value.toUpperCase();
    if (pos != null) {
      inputEl.setSelectionRange(pos, pos);
    }
    updateSetupButtonState();
  });
}

bindUppercaseInput(els.nameInput);
bindUppercaseInput(els.groupNameInput);

els.roleJoinBtn.addEventListener("click", () => setRole(false));
els.roleHostBtn.addEventListener("click", () => setRole(true));

function joinSessionWith({ sessionId = "", password = "", isHost = false, groupName = "" }) {
  const name = els.nameInput.value.trim().toUpperCase();
  if (!name) {
    showToast("Please enter your nickname first.");
    els.nameInput.focus();
    return;
  }

  chrome.runtime.sendMessage({
    type: "TEAM_SYNC_CONNECT",
    config: {
      name,
      groupName,
      sessionId,
      password,
      isHost,
      serverUrl: currentConfig.serverUrl || currentConfig.defaultServerUrl,
    },
  });
}

els.connectForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!selectedRoleIsHost) return;
  const groupName = els.groupNameInput.value.trim().toUpperCase();
  const password = els.passwordInput.value;
  joinSessionWith({ password, isHost: true, groupName });
});

function renderSessionsList(showColdStartNote = false) {
  const showSearch = availableSessions.length > 2 || groupFilterQuery.length > 0;
  els.groupSearchWrap.classList.toggle("hidden", !showSearch);

  if (sessionsLoading && availableSessions.length === 0) {
    els.sessionsList.innerHTML = `
      <div class="sessions-empty">
        <div>${showColdStartNote ? "Waking up online server... (free tier may take ~30s on first load)" : "Loading available group sessions..."}</div>
      </div>`;
    return;
  }

  if (sessionsError && availableSessions.length === 0) {
    els.sessionsList.innerHTML = `
      <div class="sessions-empty">
        <div>${escapeHtml(sessionsError)}</div>
        <button id="retrySessionsBtn" class="btn btn-secondary btn-xs" type="button">Retry</button>
      </div>`;
    document.getElementById("retrySessionsBtn")?.addEventListener("click", () => {
      fetchAvailableSessions(true);
    });
    return;
  }

  const filtered = availableSessions.filter((s) => {
    if (!groupFilterQuery) return true;
    const hay = `${s.groupName || ""} ${s.hostName || ""} ${s.sessionId || ""}`.toLowerCase();
    return hay.includes(groupFilterQuery);
  });

  if (filtered.length === 0) {
    els.sessionsList.innerHTML = `
      <div class="sessions-empty">
        <div>${
          availableSessions.length === 0
            ? "No active group sessions right now. Switch to <strong>I am Host</strong> to start one."
            : "No group sessions match your search."
        }</div>
      </div>`;
    return;
  }

  els.sessionsList.innerHTML = filtered
    .map((s) => {
      const isPrompting = promptPasswordSessionId === s.sessionId;
      const lockBadge = s.hasPassword
        ? `<span class="session-lock-tag" title="Password required" aria-label="Password required">
             <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
               <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
               <path d="M7 11V7a5 5 0 0 1 10 0v4" />
             </svg>
           </span>`
        : "";
      const userLabel = `${s.userCount || 0} online`;
      const taskLabel = `${s.taskCount || 0} task${s.taskCount === 1 ? "" : "s"}`;

      return `
        <article class="session-card" data-session-id="${escapeHtml(s.sessionId)}">
          <div class="session-card-top">
            <div class="session-info">
              <div class="session-name-row">
                <span class="session-name">${escapeHtml(s.groupName || "TEAM SYNC")}</span>
                ${lockBadge}
              </div>
              <div class="session-meta">Host: ${escapeHtml(s.hostName || "Unknown")} · ${userLabel} · ${taskLabel}</div>
            </div>
            ${
              isPrompting
                ? ""
                : `<button class="btn btn-primary btn-xs" type="button" data-join-session="${escapeHtml(s.sessionId)}" data-locked="${s.hasPassword ? "1" : "0"}">Join</button>`
            }
          </div>
          ${
            isPrompting
              ? `<div class="session-password-row">
                   <input type="password" class="session-pass-input" data-pass-for="${escapeHtml(s.sessionId)}" placeholder="Enter session password" />
                   <button class="btn btn-primary btn-xs" type="button" data-confirm-join="${escapeHtml(s.sessionId)}">Go</button>
                   <button class="btn btn-ghost btn-xs" type="button" data-cancel-join="1">Cancel</button>
                 </div>`
              : ""
          }
        </article>
      `;
    })
    .join("");

  if (promptPasswordSessionId) {
    const input = els.sessionsList.querySelector(
      `input[data-pass-for="${CSS.escape(promptPasswordSessionId)}"]`
    );
    input?.focus();
  }
}

function fetchAvailableSessions(isManual = false) {
  if (sessionsLoading && !isManual) return;
  sessionsLoading = true;
  sessionsError = null;
  if (isManual) {
    els.refreshSessionsBtn?.classList.add("is-spinning");
  }
  if (coldStartHintTimer) clearTimeout(coldStartHintTimer);
  coldStartHintTimer = setTimeout(() => {
    if (sessionsLoading && (isManual || !hasLoadedSessionsOnce)) {
      renderSessionsList(true);
    }
  }, 2500);

  if (availableSessions.length === 0 && (isManual || !hasLoadedSessionsOnce)) {
    renderSessionsList(false);
  }

  chrome.runtime.sendMessage(
    {
      type: "TEAM_SYNC_LIST_SESSIONS",
      serverUrl: currentConfig.serverUrl || currentConfig.defaultServerUrl,
    },
    (res) => {
      sessionsLoading = false;
      hasLoadedSessionsOnce = true;
      if (coldStartHintTimer) {
        clearTimeout(coldStartHintTimer);
        coldStartHintTimer = null;
      }
      els.refreshSessionsBtn?.classList.remove("is-spinning");

      if (chrome.runtime.lastError || !res) {
        sessionsError = "Could not load group sessions.";
        if (isManual) showToast(sessionsError, "error");
        if (isManual || availableSessions.length === 0) renderSessionsList(false);
        return;
      }

      if (!res.ok) {
        sessionsError = res.error || "Could not reach online server.";
        if (isManual) showToast(sessionsError, "error");
        if (isManual || availableSessions.length === 0) renderSessionsList(false);
        return;
      }

      const nextSessions = Array.isArray(res.sessions) ? res.sessions : [];
      const changed = JSON.stringify(nextSessions) !== JSON.stringify(availableSessions);
      availableSessions = nextSessions;
      sessionsError = null;
      const activePassInput = document.activeElement?.classList?.contains("session-pass-input")
        ? document.activeElement
        : null;
      if (
        promptPasswordSessionId &&
        !availableSessions.some((s) => s.sessionId === promptPasswordSessionId)
      ) {
        promptPasswordSessionId = null;
        showToast("That group session has ended.", "error");
        renderSessionsList(false);
        return;
      }
      if (!activePassInput && (changed || isManual)) {
        renderSessionsList(false);
      }
    }
  );
}

els.refreshSessionsBtn.addEventListener("click", () => fetchAvailableSessions(true));

els.groupSearchInput.addEventListener("input", (e) => {
  groupFilterQuery = e.target.value.trim().toLowerCase();
  renderSessionsList(false);
});

els.sessionsList.addEventListener("click", (e) => {
  const joinBtn = e.target.closest("button[data-join-session]");
  if (joinBtn) {
    const sessionId = joinBtn.dataset.joinSession;
    const isLocked = joinBtn.dataset.locked === "1";
    if (!els.nameInput.value.trim()) {
      showToast("Please enter your nickname first.");
      els.nameInput.focus();
      return;
    }
    if (isLocked) {
      promptPasswordSessionId = sessionId;
      renderSessionsList(false);
    } else {
      joinSessionWith({ sessionId, isHost: false });
    }
    return;
  }

  const confirmBtn = e.target.closest("button[data-confirm-join]");
  if (confirmBtn) {
    const sessionId = confirmBtn.dataset.confirmJoin;
    const passInput = els.sessionsList.querySelector(
      `input[data-pass-for="${CSS.escape(sessionId)}"]`
    );
    const password = passInput ? passInput.value : "";
    joinSessionWith({ sessionId, password, isHost: false });
    return;
  }

  if (e.target.closest("button[data-cancel-join]")) {
    promptPasswordSessionId = null;
    renderSessionsList(false);
  }
});

els.sessionsList.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.classList.contains("session-pass-input")) {
    e.preventDefault();
    const sessionId = e.target.dataset.passFor;
    joinSessionWith({ sessionId, password: e.target.value, isHost: false });
  } else if (e.key === "Escape" && promptPasswordSessionId) {
    promptPasswordSessionId = null;
    renderSessionsList(false);
  }
});

let pendingConfirmAction = null;
let confirmBlockedMode = false;

function openConfirmModal({ title, message, okLabel, okVariant = "danger", checklist, allowBlocked = false, onConfirm }) {
  els.confirmTitle.textContent = title;
  els.confirmMessage.textContent = message;
  pendingConfirmAction = typeof onConfirm === "function" ? onConfirm : null;
  confirmBlockedMode = false;

  const setOkStyle = (label, variant) => {
    els.confirmOkBtn.textContent = label;
    els.confirmOkBtn.classList.remove("btn-danger", "btn-primary", "btn-success", "btn-warning");
    els.confirmOkBtn.classList.add(`btn-${variant}`);
  };

  const syncConfirmState = () => {
    if (allowBlocked && confirmBlockedMode) {
      els.confirmChecklist?.classList.add("hidden");
      els.confirmReasonWrap?.classList.remove("hidden");
      setOkStyle("Save as Blocked", "warning");
      els.confirmOkBtn.disabled = !(els.confirmReasonInput?.value || "").trim();
    } else {
      els.confirmReasonWrap?.classList.add("hidden");
      setOkStyle(okLabel || "Confirm", okVariant);
      if (Array.isArray(checklist) && checklist.length > 0 && els.confirmChecklist) {
        els.confirmChecklist.classList.remove("hidden");
        const inputs = Array.from(els.confirmChecklist.querySelectorAll(".modal-check-input"));
        els.confirmOkBtn.disabled = !inputs.every((cb) => cb.checked);
      } else {
        els.confirmChecklist?.classList.add("hidden");
        els.confirmOkBtn.disabled = false;
      }
    }
  };

  if (Array.isArray(checklist) && checklist.length > 0 && els.confirmChecklist) {
    els.confirmChecklist.innerHTML = checklist
      .map(
        (item, idx) => `
          <label class="modal-check-item">
            <input type="checkbox" class="modal-check-input" data-check-idx="${idx}" />
            <span>${escapeHtml(item)}</span>
          </label>`
      )
      .join("");
    els.confirmChecklist.querySelectorAll(".modal-check-input").forEach((cb) => {
      cb.addEventListener("change", syncConfirmState);
    });
  } else if (els.confirmChecklist) {
    els.confirmChecklist.innerHTML = "";
  }

  if (els.confirmReasonInput) {
    els.confirmReasonInput.value = "";
  }

  if (allowBlocked && els.confirmModeToggle) {
    els.confirmModeToggle.classList.remove("hidden");
    const updateModeButtons = () => {
      els.confirmModeDoneBtn?.classList.toggle("active", !confirmBlockedMode);
      els.confirmModeBlockedBtn?.classList.toggle("active", confirmBlockedMode);
      els.confirmModeDoneBtn?.setAttribute("aria-selected", String(!confirmBlockedMode));
      els.confirmModeBlockedBtn?.setAttribute("aria-selected", String(confirmBlockedMode));
      syncConfirmState();
      if (confirmBlockedMode) {
        els.confirmReasonInput?.focus();
      }
    };
    if (els.confirmModeDoneBtn) {
      els.confirmModeDoneBtn.onclick = () => {
        confirmBlockedMode = false;
        updateModeButtons();
      };
    }
    if (els.confirmModeBlockedBtn) {
      els.confirmModeBlockedBtn.onclick = () => {
        confirmBlockedMode = true;
        updateModeButtons();
      };
    }
    if (els.confirmReasonInput) {
      els.confirmReasonInput.oninput = syncConfirmState;
    }
    updateModeButtons();
  } else {
    els.confirmModeToggle?.classList.add("hidden");
    syncConfirmState();
  }

  els.confirmModal.classList.remove("hidden");
  els.confirmCancelBtn.focus();
}

function openLeaveConfirm() {
  if (currentState.isHost) {
    openConfirmModal({
      title: "End session for everyone?",
      message: "Leaving as Host will stop this group session and clear synced tasks for all teammates.",
      okLabel: "End Session",
      onConfirm: () => chrome.runtime.sendMessage({ type: "TEAM_SYNC_DISCONNECT" }),
    });
  } else {
    openConfirmModal({
      title: "Leave session?",
      message: "You will disconnect from the current group session.",
      okLabel: "Leave",
      onConfirm: () => chrome.runtime.sendMessage({ type: "TEAM_SYNC_DISCONNECT" }),
    });
  }
}

function closeLeaveConfirm() {
  pendingConfirmAction = null;
  confirmBlockedMode = false;
  if (els.confirmChecklist) {
    els.confirmChecklist.innerHTML = "";
    els.confirmChecklist.classList.add("hidden");
  }
  els.confirmModeToggle?.classList.add("hidden");
  els.confirmReasonWrap?.classList.add("hidden");
  if (els.confirmReasonInput) els.confirmReasonInput.value = "";
  els.confirmOkBtn.disabled = false;
  els.confirmModal.classList.add("hidden");
}

els.reloadExtBtn.addEventListener("click", () => {
  chrome.runtime.reload();
});

els.disconnectBtn.addEventListener("click", openLeaveConfirm);
els.confirmCancelBtn.addEventListener("click", closeLeaveConfirm);
els.confirmOkBtn.addEventListener("click", () => {
  const action = pendingConfirmAction;
  const blockedReason = confirmBlockedMode ? (els.confirmReasonInput?.value || "").trim() : "";
  closeLeaveConfirm();
  if (action) {
    action({ blockedReason });
  }
});
els.confirmModal.addEventListener("click", (e) => {
  if (e.target === els.confirmModal) closeLeaveConfirm();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.confirmModal.classList.contains("hidden")) {
    closeLeaveConfirm();
  }
});

els.passwordForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const password = els.newPasswordInput.value.trim();
  sendAction({ type: "host_set_password", password }, (ok) => {
    if (ok) {
      els.newPasswordInput.value = "";
      showToast(password ? "Session password updated." : "Session password removed.");
    }
  });
});

let activeConnectedTab = "mytask";
let taskViewMode = "mytask"; // mytask | opentask
let openTasksList = [];
let openTasksLoading = false;
let openTasksError = null;
let didAutoSyncOnConnect = false;
let lastSeenChatId = null;
let hasUnreadChat = false;
let openPageCanDirectConfirm = false;
let lastOpenPageCheckAt = 0;

function setConnectedTab(tab) {
  if (tab === "mytask" && activeConnectedTab === "mytask") {
    taskViewMode = taskViewMode === "mytask" ? "opentask" : "mytask";
    if (els.taskModeTabBtn) {
      els.taskModeTabBtn.textContent = taskViewMode === "opentask" ? "OpenTask" : "MyTask";
    }
    renderTasks();
    if (taskViewMode === "opentask") {
      fetchOpenTasks(false);
    } else {
      triggerSyncFromTab(false);
    }
    return;
  }

  activeConnectedTab = tab;
  document.querySelectorAll(".nav-tabs-3 .role-tab").forEach((btn) => {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  });
  els.tabMytask.classList.toggle("hidden", tab !== "mytask");
  els.tabTeam.classList.toggle("hidden", tab !== "team");
  els.tabSetting.classList.toggle("hidden", tab !== "setting");
  if (tab === "team") {
    hasUnreadChat = false;
    els.teamUnreadDot?.classList.add("hidden");
    const msgs = currentState.messages || [];
    if (msgs.length > 0) {
      lastSeenChatId = msgs[msgs.length - 1].id;
    }
    if (els.chatMessages) {
      els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
    }
    els.chatInput?.focus();
  } else if (tab === "mytask") {
    renderTasks();
    if (taskViewMode === "opentask") {
      fetchOpenTasks(false);
    } else {
      triggerSyncFromTab(false);
    }
  }
}

document.querySelectorAll(".nav-tabs-3 .role-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    setConnectedTab(btn.dataset.tab || "mytask");
  });
});

document.querySelectorAll(".filter-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    if (!chip.dataset.filter) return;
    const filterKey = chip.dataset.filter;
    if (filterKey === "done_toggle") {
      if (activeFilter === "all") {
        activeFilter = doneViewMode;
      } else {
        if (doneViewMode === "my_done") doneViewMode = "all_done";
        else if (doneViewMode === "all_done") doneViewMode = "blocked";
        else doneViewMode = "my_done";
        activeFilter = doneViewMode;
      }
      if (els.doneFilterLabel) {
        if (doneViewMode === "all_done") {
          els.doneFilterLabel.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>`;
        } else if (doneViewMode === "blocked") {
          els.doneFilterLabel.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="4.93" y1="4.93" x2="19.07" y2="19.07" /></svg>`;
        } else {
          els.doneFilterLabel.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>`;
        }
      }
      if (els.doneFilterBtn) {
        const labelText =
          doneViewMode === "all_done"
            ? "Team Done (click again for Blocked)"
            : doneViewMode === "blocked"
              ? "Blocked / Can't Finish (click again for My Done)"
              : "My Done (click again for Team Done)";
        els.doneFilterBtn.title = labelText;
        els.doneFilterBtn.setAttribute("aria-label", labelText);
      }
    } else {
      activeFilter = "all";
    }

    document.querySelectorAll(".filter-chip").forEach((c) => {
      const isSelected =
        activeFilter === "all" ? c.dataset.filter === "all" : c.dataset.filter === "done_toggle";
      c.classList.toggle("active", isSelected);
      c.setAttribute("aria-selected", String(isSelected));
    });
    renderTasks();
  });
});

document.querySelector(".filter-bar")?.addEventListener("wheel", (e) => {
  if (e.deltaY !== 0) {
    e.currentTarget.scrollLeft += e.deltaY;
    e.preventDefault();
  }
}, { passive: false });

function compareTasksNewestFirst(a, b) {
  const aSeen = Date.parse(a.firstSeenAt || "") || 0;
  const bSeen = Date.parse(b.firstSeenAt || "") || 0;
  if (aSeen !== bSeen) return bSeen - aSeen;
  const aCreated = a.createdAt || "";
  const bCreated = b.createdAt || "";
  const aCreatedMs = Date.parse(aCreated);
  const bCreatedMs = Date.parse(bCreated);
  if (!Number.isNaN(aCreatedMs) && !Number.isNaN(bCreatedMs) && aCreatedMs !== bCreatedMs) {
    return bCreatedMs - aCreatedMs;
  }
  if (aCreated !== bCreated) return bCreated.localeCompare(aCreated);
  return (a.taskId || "").localeCompare(b.taskId || "");
}

els.searchInput.addEventListener("input", (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
  els.clearSearchBtn.classList.toggle("hidden", !e.target.value);
  renderTasks();
});

els.clearSearchBtn.addEventListener("click", () => {
  els.searchInput.value = "";
  searchQuery = "";
  els.clearSearchBtn.classList.add("hidden");
  renderTasks();
  els.searchInput.focus();
});

let isSyncing = false;

function sendSyncMessage(targetKind) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "TEAM_SYNC_SYNC_NOW", targetKind }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false, error: "Sync failed." });
      }
    });
  });
}

function formatSyncToast(myCount, openCount) {
  const parts = [];
  if (typeof myCount === "number") parts.push(`${myCount} MyTask`);
  if (typeof openCount === "number") parts.push(`${openCount} OpenTask`);
  return parts.length > 0 ? `Synced ${parts.join(" · ")}` : "Tasks synced";
}

function fetchOpenTasks(isManual = false) {
  if (openTasksLoading) return;
  openTasksLoading = true;
  openTasksError = null;
  if (isManual) {
    els.syncReloadBtn?.classList.add("is-spinning");
    if (els.syncReloadBtn) els.syncReloadBtn.disabled = true;
  }
  if (openTasksList.length === 0) {
    renderTasks();
  }

  const tasksToRun = isManual
    ? Promise.all([sendSyncMessage("open_tasks"), sendSyncMessage("my_tasks")])
    : sendSyncMessage("open_tasks").then((openRes) => [openRes, null]);

  tasksToRun.then(([res, myRes]) => {
    openTasksLoading = false;
    els.syncReloadBtn?.classList.remove("is-spinning");
    if (els.syncReloadBtn) els.syncReloadBtn.disabled = false;

    if (!res || !res.ok) {
      openTasksError = res?.error || "Open freelancestars.org/design_tasks to load Open tasks.";
      if (isManual) showToast(openTasksError, "error");
      renderTasks();
      return;
    }

    openTasksList = Array.isArray(res.tasks) ? res.tasks : [];
    openTasksError = null;
    if (isManual) {
      const myCount =
        myRes && myRes.ok && typeof myRes.taskCount === "number"
          ? myRes.taskCount
          : Object.keys(currentState.tasks || {}).length;
      showToast(formatSyncToast(myCount, openTasksList.length));
    }
    renderTasks();
  });
}

function triggerSyncFromTab(isManual = true) {
  if (taskViewMode === "opentask") {
    fetchOpenTasks(isManual);
    return;
  }
  if (isSyncing) return;
  isSyncing = true;
  if (isManual) {
    els.syncReloadBtn?.classList.add("is-spinning");
    if (els.syncReloadBtn) els.syncReloadBtn.disabled = true;
  }

  Promise.all([sendSyncMessage("my_tasks"), sendSyncMessage("open_tasks")]).then(([myRes, openRes]) => {
    isSyncing = false;
    els.syncReloadBtn?.classList.remove("is-spinning");
    if (els.syncReloadBtn) els.syncReloadBtn.disabled = false;

    if (openRes && openRes.ok && Array.isArray(openRes.tasks)) {
      openTasksList = openRes.tasks;
      openTasksError = null;
    }

    if (myRes && myRes.ok) {
      if (isManual) {
        const myCount = typeof myRes.taskCount === "number" ? myRes.taskCount : undefined;
        const openCount =
          openRes && openRes.ok && typeof openRes.taskCount === "number" ? openRes.taskCount : undefined;
        showToast(formatSyncToast(myCount, openCount));
      }
    } else if (isManual) {
      showToast(myRes?.error || "Open freelancestars.org/design_tasks to sync.", "error");
    }
  });
}

els.syncReloadBtn.addEventListener("click", () => triggerSyncFromTab(true));

function sendAction(payload, callback) {
  chrome.runtime.sendMessage({ type: "TEAM_SYNC_ACTION", payload }, (res) => {
    const runtimeErr = chrome.runtime.lastError?.message;
    if (runtimeErr || !res || !res.ok) {
      const errMsg = runtimeErr || res?.error || "Action failed. Check connection.";
      clearPendingAccept();
      showToast(errMsg);
      if (typeof callback === "function") {
        callback(false, errMsg);
      }
      return;
    }
    if (typeof callback === "function") {
      callback(true, null);
    }
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderUsers() {
  const users = currentState.users || [];
  const allTasks = Object.values(currentState.tasks || {});
  const doneCounts = new Map();
  let totalDone = 0;

  for (const t of allTasks) {
    if (t.teamStatus === "done") {
      totalDone++;
      const owner = (t.completedBy || t.assignee || "").trim().toLowerCase();
      if (owner) {
        doneCounts.set(owner, (doneCounts.get(owner) || 0) + 1);
      }
    }
  }

  els.userCount.textContent = String(users.length);
  els.teamTotalDone.textContent = `Overall Task Finish: ${totalDone}`;
  els.usersList.innerHTML = users
    .map((u) => {
      const initial = (u.name || "?").trim().charAt(0).toUpperCase();
      const userDone = doneCounts.get((u.name || "").trim().toLowerCase()) || 0;
      const hostTag = u.isHost ? `<span class="mini-tag">Host</span>` : "";
      return `
        <div class="user-pill">
          <span class="user-left">
            <span class="user-avatar">${escapeHtml(initial)}</span>
            <span class="user-name">${escapeHtml(u.name)}</span>
          </span>
          <span class="user-done-count">${userDone} Task Completed</span>
          <span class="user-role">${hostTag}</span>
        </div>`;
    })
    .join("");
}

function formatChatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderChatMessages() {
  if (!els.chatMessages) return;
  const msgs = Array.isArray(currentState.messages) ? currentState.messages : [];
  const myLower = (currentState.name || "").trim().toLowerCase();

  if (msgs.length === 0) {
    els.chatMessages.innerHTML = `<div class="chat-empty">No messages yet. Say hello to your team!</div>`;
    hasUnreadChat = false;
    els.teamUnreadDot?.classList.add("hidden");
    return;
  }

  const latest = msgs[msgs.length - 1];
  if (activeConnectedTab === "team") {
    lastSeenChatId = latest.id;
    hasUnreadChat = false;
  } else if (latest && latest.id !== lastSeenChatId) {
    const isFromMe = (latest.sender || "").trim().toLowerCase() === myLower;
    if (!isFromMe) {
      hasUnreadChat = true;
    } else {
      lastSeenChatId = latest.id;
    }
  }
  els.teamUnreadDot?.classList.toggle("hidden", !hasUnreadChat);

  const wasNearBottom =
    els.chatMessages.scrollHeight - els.chatMessages.scrollTop - els.chatMessages.clientHeight < 48;

  els.chatMessages.innerHTML = msgs
    .map((m) => {
      const isMine = (m.sender || "").trim().toLowerCase() === myLower;
      const hostTag = m.isHost ? `<span class="mini-tag">Host</span>` : "";
      const timeLabel = formatChatTime(m.sentAt);
      return `
        <div class="chat-msg ${isMine ? "chat-msg-mine" : "chat-msg-other"}">
          <div class="chat-msg-meta">
            <span class="chat-msg-sender">${escapeHtml(m.sender || "Unknown")}</span>
            ${hostTag}
            <span>${escapeHtml(timeLabel)}</span>
          </div>
          <div class="chat-msg-text">${escapeHtml(m.text || "")}</div>
        </div>`;
    })
    .join("");

  if (wasNearBottom || activeConnectedTab === "team") {
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  }
}

els.chatForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = (els.chatInput?.value || "").trim();
  if (!text) return;
  sendAction({ type: "send_chat", text }, (ok) => {
    if (ok && els.chatInput) {
      els.chatInput.value = "";
      els.chatInput.focus();
    }
  });
});

function hasCurrentUserActiveTask() {
  const myName = (currentState.name || "").trim().toLowerCase();
  if (!myName) return false;
  return Object.values(currentState.tasks || {}).some(
    (t) =>
      t &&
      t.teamStatus === "in_progress" &&
      t.assignee &&
      t.assignee.trim().toLowerCase() === myName
  );
}

function hasCurrentUserActiveOpenTask() {
  const myName = (currentState.name || "").trim().toLowerCase();
  if (!myName) return false;
  return Object.values(currentState.tasks || {}).some(
    (t) =>
      t &&
      t.source === "opentask" &&
      t.teamStatus === "in_progress" &&
      t.assignee &&
      t.assignee.trim().toLowerCase() === myName
  );
}

function renderOpenTasks() {
  const allServerTasks = Object.values(currentState.tasks || {});
  const myName = (currentState.name || "").trim().toLowerCase();
  let myDoneCount = 0;
  let allDoneCount = 0;
  let blockedCount = 0;
  const doneTaskIds = new Set();
  for (const t of allServerTasks) {
    if (t && t.teamStatus === "done") {
      doneTaskIds.add(t.taskId);
      if (t.blockedReason) {
        blockedCount++;
      } else {
        allDoneCount++;
        const doneOwner = (t.completedBy || t.assignee || "").trim().toLowerCase();
        if (doneOwner === myName) myDoneCount++;
      }
    }
  }

  const activeOpenList = openTasksList.filter((t) => t && !doneTaskIds.has(t.taskId));
  els.countAll.textContent = String(activeOpenList.length);
  if (els.countDone) {
    els.countDone.textContent = String(
      doneViewMode === "all_done" ? allDoneCount : doneViewMode === "blocked" ? blockedCount : myDoneCount
    );
  }

  if (openTasksLoading && openTasksList.length === 0) {
    els.tasksContainer.innerHTML = `
      <div class="empty-state">
        <div>Loading Open tasks from <strong>freelancestars.org/design_tasks</strong>...</div>
      </div>`;
    return;
  }

  if (openTasksError && openTasksList.length === 0) {
    els.tasksContainer.innerHTML = `
      <div class="empty-state">
        <div>${escapeHtml(openTasksError)}</div>
      </div>`;
    return;
  }

  const filtered = activeOpenList.filter((t) => {
    if (!searchQuery) return true;
    const hay = `${t.taskId || ""} ${t.project || ""} ${t.type || ""}`.toLowerCase();
    return hay.includes(searchQuery);
  });

  if (filtered.length === 0) {
    if (activeOpenList.length === 0) {
      els.tasksContainer.innerHTML = `
        <div class="empty-state">
          <div>No Open tasks found on <strong>freelancestars.org/design_tasks</strong>.</div>
        </div>`;
    } else {
      els.tasksContainer.innerHTML = `
        <div class="empty-state">
          <div>No Open tasks match your search.</div>
          <div class="task-actions empty-state-actions">
            <button class="empty-link-btn" id="emptyOpenClearFilterBtn" type="button">Show All Tasks</button>
          </div>
        </div>`;
      document.getElementById("emptyOpenClearFilterBtn")?.addEventListener("click", () => {
        activeFilter = "all";
        searchQuery = "";
        els.searchInput.value = "";
        els.clearSearchBtn.classList.add("hidden");
        document.querySelectorAll(".filter-chip").forEach((c) => {
          const isSelected = c.dataset.filter === "all";
          c.classList.toggle("active", isSelected);
          c.setAttribute("aria-selected", String(isSelected));
        });
        renderTasks();
      });
    }
    return;
  }

  const hasActiveOpen = hasCurrentUserActiveOpenTask();
  if (hasActiveOpen && !openPageCanDirectConfirm && Date.now() - lastOpenPageCheckAt > 1500) {
    lastOpenPageCheckAt = Date.now();
    chrome.runtime.sendMessage({ type: "TEAM_SYNC_CHECK_OPEN_PAGE" }, (res) => {
      if (res && res.ok && Boolean(res.canDirectConfirm) !== openPageCanDirectConfirm) {
        openPageCanDirectConfirm = Boolean(res.canDirectConfirm);
        if (taskViewMode === "opentask") renderTasks();
      }
    });
  }
  els.tasksContainer.innerHTML = filtered
    .map((t) => {
      const serverTask = currentState.tasks && currentState.tasks[t.taskId];
      const isEditing = serverTask && serverTask.teamStatus === "in_progress";
      const isMine = isEditing && serverTask.assignee && serverTask.assignee.toLowerCase() === myName;

      let badgeHtml = `<span class="task-badge badge-open">${escapeHtml(t.siteStatus || "Open")}</span>`;
      if (isEditing) {
        badgeHtml = `<span class="task-badge badge-progress">Editing: ${escapeHtml(serverTask.assignee || "Someone")}</span>`;
      }

      const buttons = [];
      if (!isEditing) {
        const disabledAttr = hasActiveOpen || pendingAccept
          ? ` disabled title="Release or assign your current Open task first"`
          : "";
        buttons.push(`<button class="btn btn-primary btn-xs" data-act="open_more_open" data-id="${escapeHtml(t.taskId)}"${disabledAttr}>Show More</button>`);
      } else if (isMine || currentState.isHost) {
        buttons.push(`<button class="btn btn-primary btn-xs" data-act="assign_open" data-id="${escapeHtml(t.taskId)}">Assign Task</button>`);
        if (openPageCanDirectConfirm) {
          buttons.push(`<button class="btn btn-success btn-xs" data-act="complete_open" data-id="${escapeHtml(t.taskId)}">Mark as Done</button>`);
        }
        buttons.push(`<button class="btn btn-secondary btn-xs" data-act="release" data-id="${escapeHtml(t.taskId)}">Release</button>`);
      }
      buttons.push(`<button class="btn btn-secondary btn-xs" data-act="copy_id" data-id="${escapeHtml(t.taskId)}">Copy ID</button>`);

      const metaParts = [t.project, t.type, t.deliveryDate ? `Due ${t.deliveryDate}` : ""].filter(Boolean);
      return `
        <article class="task-card">
          <div class="task-top">
            <button type="button" class="task-id-btn" data-act="goto_open" data-id="${escapeHtml(t.taskId)}" title="Jump to task in Open tasks">${t.hasRocket ? "🚀 " : ""}${escapeHtml(t.taskId)}</button>
            ${badgeHtml}
          </div>
          <div class="task-meta">${escapeHtml(metaParts.join(" · "))}</div>
          <div class="task-actions">${buttons.join("")}</div>
        </article>
      `;
    })
    .join("");
}

function renderTasks() {
  if (els.taskFilterBar) {
    els.taskFilterBar.classList.remove("hidden");
  }
  if (taskViewMode === "opentask" && activeFilter === "all") {
    renderOpenTasks();
    return;
  }

  const allTasks = Object.values(currentState.tasks || {}).sort(compareTasksNewestFirst);
  const myName = (currentState.name || "").trim().toLowerCase();
  const hasActiveTask = hasCurrentUserActiveTask();

  let activeCount = 0;
  let myDoneCount = 0;
  let allDoneCount = 0;
  let blockedCount = 0;

  for (const t of allTasks) {
    if (t.teamStatus === "done") {
      if (t.blockedReason) {
        blockedCount++;
      } else {
        allDoneCount++;
        const doneOwner = (t.completedBy || t.assignee || "").trim().toLowerCase();
        if (doneOwner === myName) myDoneCount++;
      }
    } else if (t.source !== "opentask") {
      activeCount++;
    }
  }

  if (taskViewMode === "opentask") {
    const doneIds = new Set(allTasks.filter((t) => t.teamStatus === "done").map((t) => t.taskId));
    els.countAll.textContent = String(openTasksList.filter((t) => t && !doneIds.has(t.taskId)).length);
  } else {
    els.countAll.textContent = String(activeCount);
  }
  if (els.countDone) {
    els.countDone.textContent = String(
      doneViewMode === "all_done" ? allDoneCount : doneViewMode === "blocked" ? blockedCount : myDoneCount
    );
  }

  const filtered = allTasks.filter((t) => {
    if (activeFilter === "my_done") {
      const doneOwner = (t.completedBy || t.assignee || "").trim().toLowerCase();
      if (t.teamStatus !== "done" || Boolean(t.blockedReason) || doneOwner !== myName) return false;
    } else if (activeFilter === "all_done") {
      if (t.teamStatus !== "done" || Boolean(t.blockedReason)) return false;
    } else if (activeFilter === "blocked") {
      if (t.teamStatus !== "done" || !t.blockedReason) return false;
    } else {
      if (t.teamStatus === "done" || t.source === "opentask") return false;
    }

    if (searchQuery) {
      const hay = `${t.taskId} ${t.project} ${t.type} ${t.assignee || ""}`.toLowerCase();
      if (!hay.includes(searchQuery)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    if (allTasks.length === 0 || (activeFilter === "all" && !searchQuery)) {
      els.tasksContainer.innerHTML = `
        <div class="empty-state">
          <div>No tasks synced yet. Open <strong>freelancestars.org/design_tasks</strong> to sync automatically or use the refresh button above.</div>
        </div>`;
    } else {
      els.tasksContainer.innerHTML = `
        <div class="empty-state">
          <div>No tasks match your current filter or search.</div>
          <div class="task-actions empty-state-actions">
            <button class="empty-link-btn" id="emptyClearFilterBtn" type="button">Show All Tasks</button>
          </div>
        </div>`;
      document.getElementById("emptyClearFilterBtn")?.addEventListener("click", () => {
        activeFilter = "all";
        searchQuery = "";
        els.searchInput.value = "";
        els.clearSearchBtn.classList.add("hidden");
        document.querySelectorAll(".filter-chip").forEach((c) => {
          const isSelected = c.dataset.filter === "all";
          c.classList.toggle("active", isSelected);
          c.setAttribute("aria-selected", String(isSelected));
        });
        renderTasks();
      });
    }
    return;
  }

  els.tasksContainer.innerHTML = filtered
    .map((t) => {
      const isMine = t.assignee && t.assignee.toLowerCase() === myName;
      let badgeHtml = `<span class="task-badge badge-open">Open</span>`;
      if (t.teamStatus === "in_progress") {
        badgeHtml = `<span class="task-badge badge-progress">Editing: ${escapeHtml(t.assignee || "Someone")}</span>`;
      } else if (t.teamStatus === "done") {
        const sourceLabel = t.source === "opentask" ? "OpenTask" : "MyTask";
        const ownerLabel = t.completedBy || t.assignee || "Team";
        if (t.blockedReason) {
          badgeHtml = `<span class="task-badge badge-blocked">Blocked · ${sourceLabel} · ${escapeHtml(ownerLabel)}</span>`;
        } else {
          badgeHtml = `<span class="task-badge badge-done">${sourceLabel} · ${escapeHtml(ownerLabel)}</span>`;
        }
      }

      const buttons = [];
      if (t.teamStatus === "open") {
        const acceptDisabledAttr = hasActiveTask || pendingAccept
          ? ` disabled title="Release or finish your current task first"`
          : "";
        buttons.push(`<button class="btn btn-primary btn-xs" data-act="accept" data-id="${escapeHtml(t.taskId)}"${acceptDisabledAttr}>Show More</button>`);
      } else if (t.teamStatus === "in_progress" && (isMine || currentState.isHost)) {
        buttons.push(`<button class="btn btn-success btn-xs" data-act="complete" data-id="${escapeHtml(t.taskId)}">Mark as Done</button>`);
        buttons.push(`<button class="btn btn-secondary btn-xs" data-act="release" data-id="${escapeHtml(t.taskId)}">Release</button>`);
      }

      if (
        currentState.isHost &&
        t.teamStatus === "done" &&
        (activeFilter === "my_done" || activeFilter === "all_done" || activeFilter === "blocked")
      ) {
        buttons.push(`<button class="btn btn-secondary btn-xs" data-act="redo" data-id="${escapeHtml(t.taskId)}">Redo Task</button>`);
      }
      buttons.push(`<button class="btn btn-secondary btn-xs" data-act="copy_id" data-id="${escapeHtml(t.taskId)}">Copy ID</button>`);

      const metaParts = [t.project, t.type, t.deliveryDate ? `Due ${t.deliveryDate}` : ""].filter(Boolean);
      const blockedNoteHtml =
        t.teamStatus === "done" && t.blockedReason
          ? `<div class="task-blocked-note">${escapeHtml(t.blockedReason)}</div>`
          : "";

      return `
        <article class="task-card">
          <div class="task-top">
            <button type="button" class="task-id-btn" data-act="goto" data-id="${escapeHtml(t.taskId)}" title="Jump to task in page">${t.hasRocket ? "🚀 " : ""}${escapeHtml(t.taskId)}</button>
            ${badgeHtml}
          </div>
          <div class="task-meta">${escapeHtml(metaParts.join(" · "))}</div>
          ${blockedNoteHtml}
          ${buttons.length ? `<div class="task-actions">${buttons.join("")}</div>` : ""}
        </article>
      `;
    })
    .join("");
}

els.tasksContainer.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn || btn.disabled) return;
  const act = btn.dataset.act;
  const taskId = btn.dataset.id;
  if (!taskId) return;

  if (act === "goto") {
    const targetTask = currentState.tasks && currentState.tasks[taskId];
    const targetKind = targetTask && targetTask.source === "opentask" ? "open_tasks" : "my_tasks";
    chrome.runtime.sendMessage({ type: "TEAM_SYNC_SCROLL_TO_TASK", taskId, targetKind });
  } else if (act === "goto_open") {
    chrome.runtime.sendMessage({ type: "TEAM_SYNC_SCROLL_TO_TASK", taskId, targetKind: "open_tasks" });
  } else if (act === "open_more_open") {
    if (hasCurrentUserActiveOpenTask() || pendingAccept) {
      showToast("Release or assign your current Open task first.");
      return;
    }
    openPageCanDirectConfirm = false;
    const openTaskObj = openTasksList.find((t) => t && t.taskId === taskId) || { taskId };
    startPendingAccept();
    sendAction({ type: "accept_open_task", task: openTaskObj }, (ok) => {
      if (ok) {
        chrome.runtime.sendMessage({ type: "TEAM_SYNC_OPEN_TASK", taskId, targetKind: "open_tasks" });
      }
    });
  } else if (act === "complete_open") {
    const serverTask = currentState.tasks && currentState.tasks[taskId];
    const isEditing = serverTask && serverTask.teamStatus === "in_progress";
    const myLower = (currentState.name || "").trim().toLowerCase();
    const isMine = isEditing && serverTask.assignee && serverTask.assignee.toLowerCase() === myLower;
    if (isEditing && !isMine && !currentState.isHost) {
      showToast(`Only ${serverTask.assignee || "the Host"} can mark this task done.`, "error");
      return;
    }
    const openTaskObj = openTasksList.find((t) => t && t.taskId === taskId) || { taskId };
    openConfirmModal({
      title: "Mark task as Done?",
      message: `Before marking ${taskId} as done, verify completion or log why it cannot be finished:`,
      okLabel: "Mark as Done",
      okVariant: "success",
      allowBlocked: true,
      checklist: [
        "Finalized new version (no *_prepared.svg left)",
        "Confirmed task on FreelanceStars (selected version & submitted)",
      ],
      onConfirm: ({ blockedReason } = {}) => {
        sendAction({ type: "complete_open_task", task: openTaskObj, blockedReason }, (ok) => {
          if (ok) {
            chrome.runtime.sendMessage({ type: "TEAM_SYNC_RETURN_TO_TASKS" });
          }
        });
      },
    });
  } else if (act === "assign_open") {
    const serverTask = currentState.tasks && currentState.tasks[taskId];
    const isEditing = serverTask && serverTask.teamStatus === "in_progress";
    const myLower = (currentState.name || "").trim().toLowerCase();
    const isMine = isEditing && serverTask.assignee && serverTask.assignee.toLowerCase() === myLower;
    if (!isEditing && (hasCurrentUserActiveOpenTask() || pendingAccept)) {
      showToast("Release or assign your current Open task first.");
      return;
    }
    if (isEditing && !isMine && !currentState.isHost) {
      showToast(`Locked by ${serverTask.assignee || "another teammate"}.`, "error");
      return;
    }
    openConfirmModal({
      title: "Assign task to you?",
      message: `Assign ${taskId} to your MyTask list?`,
      okLabel: "Assign Task",
      okVariant: "success",
      onConfirm: () => {
        chrome.runtime.sendMessage({ type: "TEAM_SYNC_ASSIGN_TASK", taskId }, (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) {
            showToast(res?.error || "Open freelancestars.org/design_tasks to assign.", "error");
            return;
          }
          if (res.assigned) {
            sendAction({ type: "assign_open_task", taskId }, () => {
              taskViewMode = "mytask";
              if (els.taskModeTabBtn) els.taskModeTabBtn.textContent = "MyTask";
              renderTasks();
              showToast("Task assigned! Syncing MyTask...");
              setTimeout(() => triggerSyncFromTab(false), 900);
            });
          } else {
            const openTaskObj = openTasksList.find((t) => t && t.taskId === taskId) || { taskId };
            if (!isEditing) {
              sendAction({ type: "accept_open_task", task: openTaskObj });
            }
            showToast("Opened task — click Assign Task again to assign it to you.");
          }
        });
      },
    });
  } else if (act === "accept") {
    if (hasCurrentUserActiveTask() || pendingAccept) {
      showToast("Release or finish your current task first.");
      return;
    }
    startPendingAccept();
    sendSyncMessage("my_tasks").then((syncRes) => {
      if (syncRes && syncRes.ok && Array.isArray(syncRes.taskIds) && !syncRes.taskIds.includes(taskId)) {
        clearPendingAccept();
        return;
      }
      sendAction({ type: "accept_task", taskId }, (ok) => {
        if (ok) {
          chrome.runtime.sendMessage({ type: "TEAM_SYNC_OPEN_TASK", taskId });
        }
      });
    });
  } else if (act === "release") {
    const targetTask = currentState.tasks && currentState.tasks[taskId];
    const myLower = (currentState.name || "").trim().toLowerCase();
    const assigneeLower = (targetTask?.assignee || "").trim().toLowerCase();
    const isTeammateTask = currentState.isHost && assigneeLower && assigneeLower !== myLower;
    const doRelease = () => {
      sendAction({ type: "release_task", taskId }, (ok) => {
        if (ok) {
          chrome.runtime.sendMessage({ type: "TEAM_SYNC_RETURN_TO_TASKS" });
        }
      });
    };
    if (isTeammateTask) {
      openConfirmModal({
        title: "Release teammate's task?",
        message: `Release ${taskId} from ${targetTask.assignee}? This will unlock it for everyone.`,
        okLabel: "Release",
        onConfirm: doRelease,
      });
    } else {
      doRelease();
    }
  } else if (act === "complete") {
    const targetTask = currentState.tasks && currentState.tasks[taskId];
    if (targetTask && targetTask.teamStatus === "open" && (hasCurrentUserActiveTask() || pendingAccept)) {
      return;
    }
    openConfirmModal({
      title: "Mark task as Done?",
      message: `Before marking ${taskId} as done, verify completion or log why it cannot be finished:`,
      okLabel: "Mark as Done",
      okVariant: "success",
      allowBlocked: true,
      checklist: [
        "Finalized new version (no *_prepared.svg left)",
        "Confirmed task on FreelanceStars (selected version & submitted)",
      ],
      onConfirm: ({ blockedReason } = {}) => {
        sendAction({ type: "complete_task", taskId, blockedReason }, (ok) => {
          if (ok) {
            chrome.runtime.sendMessage({ type: "TEAM_SYNC_RETURN_TO_TASKS" });
          }
        });
      },
    });
  } else if (act === "unlock") sendAction({ type: "host_unlock_task", taskId });
  else if (act === "redo") {
    if (!currentState.isHost) {
      showToast("Only the Host can reopen a completed task.", "error");
      return;
    }
    openConfirmModal({
      title: "Reopen completed task?",
      message: `Move ${taskId} back to Open so it can be worked on again?`,
      okLabel: "Redo Task",
      okVariant: "danger",
      onConfirm: () => sendAction({ type: "redo_task", taskId }),
    });
  }
  else if (act === "copy_id") {
    navigator.clipboard
      .writeText(taskId)
      .then(() => showToast(`Copied ${taskId}`))
      .catch(() => showToast("Could not access clipboard."));
  }
});

els.tasksContainer.addEventListener(
  "wheel",
  (e) => {
    const actionsRow = e.target.closest(".task-actions");
    if (actionsRow && actionsRow.scrollWidth > actionsRow.clientWidth && e.deltaY !== 0) {
      actionsRow.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  },
  { passive: false }
);

function updateWifiIcon(status) {
  if (status === "connected") {
    els.statusBadge.className = "status-icon status-connected";
    els.statusBadge.title = "Connected";
    els.statusBadge.setAttribute("aria-label", "Connected");
  } else if (status === "connecting") {
    els.statusBadge.className = "status-icon status-connecting";
    els.statusBadge.title = "Connecting...";
    els.statusBadge.setAttribute("aria-label", "Connecting...");
  } else {
    els.statusBadge.className = "status-icon status-disconnected";
    els.statusBadge.title = "Offline";
    els.statusBadge.setAttribute("aria-label", "Offline");
  }
}

function renderAll(showNoteToast = false, showErrorToast = false) {
  const status = currentState.status || "disconnected";
  updateWifiIcon(status);
  els.brandTitle.textContent =
    status === "connected" && currentState.groupName ? currentState.groupName : "Team Sync";

  els.reloadExtBtn.classList.toggle("hidden", status === "connected");
  els.disconnectBtn.classList.toggle("hidden", status !== "connected");
  els.setupView.classList.toggle("hidden", status === "connected");
  els.connectedView.classList.toggle("hidden", status !== "connected");

  els.errorBanner.classList.add("hidden");
  if (showErrorToast && currentState.lastError) {
    showToast(currentState.lastError, "error");
  }

  if (status === "connected") {
    els.sessionIdBadge.textContent = currentState.sessionId ? `#${currentState.sessionId}` : "";
    els.sessionGroupSummary.textContent = currentState.groupName
      ? `Connected to ${currentState.groupName} (${currentState.isHost ? "Host" : "Member"})`
      : "";
    els.passwordStateTag.classList.toggle("hidden", !currentState.hasPassword);
    els.passwordForm.classList.toggle("hidden", !currentState.isHost);
    els.nonHostSettingNote.classList.toggle("hidden", Boolean(currentState.isHost));
    renderUsers();
    renderChatMessages();
    renderTasks();
    if (!didAutoSyncOnConnect) {
      didAutoSyncOnConnect = true;
      triggerSyncFromTab(false);
    }
    if (showNoteToast && currentState.lastNote) {
      showToast(currentState.lastNote);
    }
  } else {
    didAutoSyncOnConnect = false;
    lastSeenChatId = null;
    hasUnreadChat = false;
    openPageCanDirectConfirm = false;
    els.teamUnreadDot?.classList.add("hidden");
    openTasksList = [];
    openTasksError = null;
    taskViewMode = "mytask";
    activeFilter = "all";
    doneViewMode = "my_done";
    searchQuery = "";
    if (els.taskModeTabBtn) els.taskModeTabBtn.textContent = "MyTask";
    if (els.searchInput) els.searchInput.value = "";
    if (els.clearSearchBtn) els.clearSearchBtn.classList.add("hidden");
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "TEAM_SYNC_OPEN_PAGE_INFO") {
    openPageCanDirectConfirm = Boolean(msg.canDirectConfirm);
    if (taskViewMode === "opentask") {
      renderTasks();
    }
    return;
  }
  if (msg.type !== "TEAM_SYNC_STATE") return;
  const prevNote = currentState.lastNote;
  const prevError = currentState.lastError;
  currentConfig = msg.config || currentConfig;
  currentState = msg.state || currentState;
  if (pendingAcceptTimer) {
    clearTimeout(pendingAcceptTimer);
    pendingAcceptTimer = null;
  }
  pendingAccept = false;
  renderAll(
    Boolean(currentState.lastNote && currentState.lastNote !== prevNote),
    Boolean(currentState.lastError && currentState.lastError !== prevError)
  );
});

chrome.runtime.sendMessage({ type: "TEAM_SYNC_GET_STATE" }, (res) => {
  if (chrome.runtime.lastError || !res) return;
  currentConfig = res.config || currentConfig;
  currentState = res.state || currentState;
  hydrateSetupInputsFromConfig(currentConfig);
  setRole(Boolean(currentConfig.isHost));
  renderAll(false);
});

setInterval(() => {
  if ((currentState.status || "disconnected") === "disconnected" && !selectedRoleIsHost) {
    fetchAvailableSessions(false);
  }
}, 8000);
