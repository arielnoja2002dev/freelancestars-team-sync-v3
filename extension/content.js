(() => {
  if (window.__fstTeamSyncLoaded) {
    if (typeof window.__fstTriggerRescan === "function") {
      window.__fstTriggerRescan();
    }
    return;
  }
  window.__fstTeamSyncLoaded = true;

  let latestState = { status: "disconnected" };
  let lastScrapedHash = "";

  function normText(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  const DOC_POS_FOLLOWING = typeof Node !== "undefined" ? Node.DOCUMENT_POSITION_FOLLOWING : 4;

  function isSectionHeadingFor(el, targetLower) {
    if (!el || el.closest("nav, aside, a, button, table")) return false;
    if (el.querySelector("table")) return false;
    const txt = normText(el).toLowerCase();
    if (!txt || txt.length > 60) return false;
    return (
      txt === targetLower ||
      txt.startsWith(`${targetLower} `) ||
      txt.startsWith(`${targetLower}(`) ||
      txt.startsWith(`${targetLower}:`)
    );
  }

  function findTasksTable(rootDoc = document, targetKind = "my_tasks") {
    const tables = Array.from(rootDoc.querySelectorAll("table")).filter(
      (table) => !table.parentElement?.closest("table")
    );
    const matching = tables.filter((table) => {
      const headerEl = table.querySelector("thead") || table.rows[0];
      const headerText = normText(headerEl).toLowerCase();
      return headerText.includes("task id") && headerText.includes("status");
    });

    if (matching.length === 0) return null;

    const headingCandidates = Array.from(
      rootDoc.querySelectorAll("h1, h2, h3, h4, h5, h6, div, p, span, strong, b, label")
    );
    const sectionHeadings = [];
    for (const el of headingCandidates) {
      let kind = null;
      if (isSectionHeadingFor(el, "my tasks")) kind = "my_tasks";
      else if (
        isSectionHeadingFor(el, "open tasks") ||
        isSectionHeadingFor(el, "available tasks")
      ) {
        kind = "open_tasks";
      } else if (isSectionHeadingFor(el, "completed tasks")) {
        kind = "other";
      }
      if (!kind) continue;

      // Avoid counting both a wrapper and its inner leaf as separate headings
      const prev = sectionHeadings[sectionHeadings.length - 1];
      if (prev && prev.el.contains(el)) {
        sectionHeadings[sectionHeadings.length - 1] = { el, kind };
      } else {
        sectionHeadings.push({ el, kind });
      }
    }

    if (!sectionHeadings.some((h) => h.kind === targetKind)) return null;

    for (const table of matching) {
      let closestHeading = null;
      for (const h of sectionHeadings) {
        if ((h.el.compareDocumentPosition(table) & DOC_POS_FOLLOWING) !== 0) {
          closestHeading = h;
        }
      }
      if (closestHeading && closestHeading.kind === targetKind) {
        return table;
      }
    }

    return null;
  }

  function getColumnIndexMap(table) {
    const headerRow = table.querySelector("thead tr") || table.rows[0];
    if (!headerRow) return null;

    const cells = Array.from(headerRow.children);
    const map = {};
    cells.forEach((cell, idx) => {
      const text = normText(cell).toLowerCase();
      if (text.includes("task id")) map.taskId = idx;
      else if (text.includes("created")) map.createdAt = idx;
      else if (text.includes("delivery")) map.deliveryDate = idx;
      else if (text.includes("project")) map.project = idx;
      else if (text === "typ" || text.includes("type")) map.type = idx;
      else if (text.includes("status")) map.status = idx;
    });
    return map.taskId != null ? map : null;
  }

  function getDirectTableRows(table) {
    return Array.from(table.querySelectorAll("tr")).filter(
      (tr) =>
        tr.closest("table") === table &&
        !tr.closest("thead") &&
        Array.from(tr.children).filter((c) => c.tagName === "TD").length > 1
    );
  }

  function extractTaskId(rawText) {
    const str = String(rawText || "");
    const hasRocket = str.includes("🚀");
    const cleaned = str.replace(/🚀/g, " ").replace(/\s+/g, " ").trim();
    const digitMatch = cleaned.match(/#?((?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{3,})\b/);
    if (digitMatch) {
      return { taskId: digitMatch[1], hasRocket };
    }
    const wordMatch = cleaned.match(/\b[A-Za-z0-9_-]{6,}\b/);
    return {
      taskId: wordMatch ? wordMatch[0] : cleaned,
      hasRocket,
    };
  }

  function scrapeFromDocument(rootDoc = document, targetKind = "my_tasks") {
    const table = findTasksTable(rootDoc, targetKind);
    if (!table) return { found: false, tasks: [] };

    const colMap = getColumnIndexMap(table);
    if (!colMap) return { found: false, tasks: [] };

    const rows = getDirectTableRows(table);
    const scrapedTasks = [];

    for (const row of rows) {
      const cells = Array.from(row.children);
      const rawIdText = normText(cells[colMap.taskId]);
      const { taskId, hasRocket } = extractTaskId(rawIdText);
      if (!taskId) continue;

      scrapedTasks.push({
        taskId,
        hasRocket,
        createdAt: colMap.createdAt != null ? normText(cells[colMap.createdAt]) : "",
        deliveryDate: colMap.deliveryDate != null ? normText(cells[colMap.deliveryDate]) : "",
        project: colMap.project != null ? normText(cells[colMap.project]) : "",
        type: colMap.type != null ? normText(cells[colMap.type]) : "",
        siteStatus: colMap.status != null ? normText(cells[colMap.status]) || "open" : "open",
      });
    }

    return { found: true, tasks: scrapedTasks };
  }

  function ensureConnectedState() {
    if (latestState.status === "connected") {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "TEAM_SYNC_GET_STATE" }, (res) => {
        if (chrome.runtime.lastError) {
          resolve(false);
          return;
        }
        if (res && res.state) {
          latestState = res.state;
        }
        resolve(latestState.status === "connected");
      });
    });
  }

  async function sendScrapedTasks(scrapedTasks, force = false, allowEmptyPrune = false) {
    const isConnected = await ensureConnectedState();
    if (!isConnected) {
      return { ok: false, error: "Connect to a Team Sync session first." };
    }

    const hash = JSON.stringify(scrapedTasks);
    if (!force && hash === lastScrapedHash) {
      return { ok: true, taskCount: scrapedTasks.length, unchanged: true };
    }

    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          type: "TEAM_SYNC_ACTION",
          payload: {
            type: "sync_tasks",
            tasks: scrapedTasks,
            allowEmptyPrune: Boolean(allowEmptyPrune),
          },
        },
        (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          if (res && res.ok && latestState.status === "connected") {
            lastScrapedHash = hash;
            resolve({
              ok: true,
              taskCount: scrapedTasks.length,
              taskIds: scrapedTasks.map((t) => t.taskId),
            });
          } else {
            resolve({ ok: false, error: res?.error || "Sync failed. Check connection." });
          }
        }
      );
    });
  }

  async function hotSyncScrape(options = {}) {
    const { force = true, scrapeOnly = false, targetKind = "my_tasks" } = options;
    if (force && !scrapeOnly) {
      lastScrapedHash = "";
    }

    let result = null;
    let usedFetchResult = false;
    try {
      const fetchTarget = `${location.origin}/design_tasks`;
      const response = await fetch(fetchTarget, {
        credentials: "include",
        cache: "no-store",
      });
      if (response.ok) {
        const html = await response.text();
        const parsedDoc = new DOMParser().parseFromString(html, "text/html");
        const parsedResult = scrapeFromDocument(parsedDoc, targetKind);
        if (parsedResult.found) {
          result = parsedResult;
          usedFetchResult = true;
        }
      }
    } catch {
      // Fall back to live DOM below
    }

    if (!result) {
      result = scrapeFromDocument(document, targetKind);
      usedFetchResult = false;
    }

    const tableLabel = targetKind === "open_tasks" ? "Open tasks" : "My tasks";

    if (scrapeOnly || targetKind === "open_tasks") {
      return {
        ok: Boolean(result.found),
        tasks: result.tasks,
        taskCount: result.tasks.length,
        tableFound: Boolean(result.found),
        ...(result.found ? {} : { error: `${tableLabel} table not found on /design_tasks.` }),
      };
    }

    if (!result.found) {
      return { ok: false, error: `${tableLabel} table not found on /design_tasks.` };
    }

    const allowEmptyPrune = Boolean(
      result.found && result.tasks.length === 0 && !usedFetchResult
    );
    return sendScrapedTasks(result.tasks, force, allowEmptyPrune);
  }

  function findRowByTaskId(taskId, targetKind = "my_tasks") {
    const table = findTasksTable(document, targetKind);
    if (!table) return null;
    const colMap = getColumnIndexMap(table);
    if (!colMap) return null;

    const rows = getDirectTableRows(table);
    for (const row of rows) {
      const cells = Array.from(row.children);
      const rawIdText = normText(cells[colMap.taskId]);
      const extracted = extractTaskId(rawIdText);
      if (extracted.taskId === taskId) {
        return row;
      }
    }
    return null;
  }

  function openShowMoreForTask(taskId, targetKind = "my_tasks") {
    const row = findRowByTaskId(taskId, targetKind);
    if (!row) return false;
    const clickables = Array.from(row.querySelectorAll("a, button, [role='button'], span"));
    const showMoreEl = clickables.find(
      (el) => normText(el).toLowerCase() === "show more"
    );
    if (showMoreEl) {
      showMoreEl.click();
      return true;
    }
    return false;
  }

  function scrollToTaskRow(taskId, targetKind = "my_tasks") {
    const row = findRowByTaskId(taskId, targetKind);
    if (!row) return false;
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    const prevOutline = row.style.outline;
    row.style.outline = "2px solid #4f46e5";
    setTimeout(() => {
      row.style.outline = prevOutline;
    }, 1500);
    return true;
  }

  let lastReportedOpenPageKey = "";
  let openPageCheckTimer = null;

  function detectOpenPageCapabilities() {
    const clickables = Array.from(document.querySelectorAll("button, a, [role='button'], input[type='submit']"));
    const hasAssignBtn = clickables.some((el) => normText(el).toLowerCase().startsWith("assign task"));
    const hasVersionControls = clickables.some((el) => {
      const txt = normText(el).toLowerCase();
      return txt.startsWith("prepare new version") || txt.startsWith("finalize new version");
    });
    const hasConfirmHeading = Array.from(
      document.querySelectorAll("h1, h2, h3, h4, h5, h6, div, span, strong, b")
    ).some((el) => normText(el).toLowerCase() === "confirm task");
    return {
      ok: true,
      url: location.href,
      hasAssignBtn,
      canDirectConfirm: hasVersionControls || hasConfirmHeading,
    };
  }

  function reportOpenPageCapabilitiesIfDetailPage() {
    if (!/^\/design_tasks\/\d+/i.test(location.pathname)) {
      lastReportedOpenPageKey = "";
      return;
    }
    const info = detectOpenPageCapabilities();
    const key = `${info.url}|${info.hasAssignBtn}|${info.canDirectConfirm}`;
    if (key !== lastReportedOpenPageKey) {
      lastReportedOpenPageKey = key;
      chrome.runtime
        .sendMessage({
          type: "TEAM_SYNC_OPEN_PAGE_INFO",
          url: info.url,
          hasAssignBtn: info.hasAssignBtn,
          canDirectConfirm: info.canDirectConfirm,
        })
        .catch(() => {});
    }
  }

  function scheduleOpenPageCheck() {
    if (openPageCheckTimer) clearTimeout(openPageCheckTimer);
    openPageCheckTimer = setTimeout(reportOpenPageCapabilitiesIfDetailPage, 350);
  }

  if (typeof MutationObserver !== "undefined" && document.body) {
    const observer = new MutationObserver(() => {
      if (/^\/design_tasks\/\d+/i.test(location.pathname)) {
        scheduleOpenPageCheck();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  scheduleOpenPageCheck();

  function clickAssignTaskOnPage(taskId) {
    const clickables = Array.from(document.querySelectorAll("button, a, [role='button'], input[type='submit']"));
    const assignBtn = clickables.find((el) => {
      const txt = normText(el).toLowerCase();
      return txt.startsWith("assign task");
    });
    if (assignBtn) {
      assignBtn.click();
      return { ok: true, assigned: true };
    }
    const opened = taskId ? openShowMoreForTask(taskId, "open_tasks") : false;
    return { ok: true, assigned: false, opened };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === "TEAM_SYNC_STATE" && msg.state) {
      latestState = msg.state;
      if (latestState.status !== "connected") {
        lastScrapedHash = "";
      }
    } else if (msg.type === "TEAM_SYNC_REQUEST_SCRAPE") {
      hotSyncScrape({
        force: !msg.scrapeOnly,
        scrapeOnly: Boolean(msg.scrapeOnly),
        targetKind: msg.targetKind || "my_tasks",
      }).then((res) => sendResponse(res));
      return true;
    } else if (msg.type === "TEAM_SYNC_OPEN_TASK" && msg.taskId) {
      openShowMoreForTask(msg.taskId, msg.targetKind || "my_tasks");
    } else if (msg.type === "TEAM_SYNC_SCROLL_TO_TASK" && msg.taskId) {
      scrollToTaskRow(msg.taskId, msg.targetKind || "my_tasks");
    } else if (msg.type === "TEAM_SYNC_ASSIGN_TASK") {
      sendResponse(clickAssignTaskOnPage(msg.taskId));
      return true;
    } else if (msg.type === "TEAM_SYNC_CHECK_OPEN_PAGE") {
      sendResponse(detectOpenPageCapabilities());
      return true;
    }
  });

  window.__fstTriggerRescan = () => {
    hotSyncScrape({ force: true });
  };

  chrome.runtime.sendMessage({ type: "TEAM_SYNC_GET_STATE" }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.state) {
      latestState = res.state;
    }
  });
})();
