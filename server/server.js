const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PUBLIC_DIR = path.join(__dirname, "public");

function computePanelVersion() {
  try {
    const hash = crypto.createHash("sha256");
    for (const file of ["panel.html", "panel.css", "panel.js"]) {
      const filePath = path.join(PUBLIC_DIR, file);
      if (fs.existsSync(filePath)) {
        hash.update(fs.readFileSync(filePath));
      }
    }
    return hash.digest("hex").slice(0, 12);
  } catch {
    return String(Date.now());
  }
}

const PANEL_VERSION = computePanelVersion();

const DEFAULT_PORT = Number(process.env.PORT || 4747);
const DEFAULT_ALLOWED_ORIGIN = "chrome-extension://cihmehffmcmliekfeoapckgndbloniao";
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const MAX_INCOMING_TASKS = 1000;
const MAX_STORED_TASKS = 2000;
const MAX_CHAT_MESSAGES = 100;
const MAX_CHAT_TEXT_LEN = 500;
const CHAT_RATE_LIMIT_MAX = 6;
const CHAT_RATE_LIMIT_WINDOW_MS = 5000;
const MAX_SESSIONS = 100;
const HEARTBEAT_INTERVAL_MS = 20000;
const HOST_PROBE_TIMEOUT_MS = 500;
const SESSION_IDLE_TTL_MS = 2 * 60 * 1000; // 2 minutes idle cleanup for empty rooms
const MAX_FAILED_PASSWORD_ATTEMPTS = 5;
const MAX_ROOM_CREATIONS_PER_WINDOW = 10;
const RATE_LIMIT_WINDOW_MS = 60000;

function parseAllowedOrigins(raw) {
  const allowed = new Set([DEFAULT_ALLOWED_ORIGIN]);
  if (raw && typeof raw === "string") {
    for (const entry of raw.split(",")) {
      const trimmed = entry.trim();
      if (trimmed) allowed.add(trimmed);
    }
  }
  return allowed;
}

function hashPassword(password) {
  if (!password) return null;
  const saltHex = crypto.randomBytes(16).toString("hex");
  const hashHex = crypto.scryptSync(String(password), saltHex, 64).toString("hex");
  return `scrypt$${saltHex}$${hashHex}`;
}

function hashPasswordAsync(password) {
  if (!password) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const saltHex = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(String(password), saltHex, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${saltHex}$${derivedKey.toString("hex")}`);
    });
  });
}

function verifyPassword(password, storedHash) {
  if (!storedHash) return true;
  if (typeof password !== "string") return false;

  if (typeof storedHash === "string" && storedHash.startsWith("scrypt$")) {
    const parts = storedHash.split("$");
    if (parts.length !== 3) return false;
    const [, saltHex, expectedHex] = parts;
    if (!saltHex || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
    try {
      const expectedBuf = Buffer.from(expectedHex, "hex");
      const actualBuf = crypto.scryptSync(password, saltHex, expectedBuf.length);
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    } catch {
      return false;
    }
  }

  // Fallback for legacy unsalted 64-char hex SHA-256 hashes
  if (typeof storedHash === "string" && /^[0-9a-f]{64}$/i.test(storedHash)) {
    try {
      const expectedBuf = Buffer.from(storedHash, "hex");
      const actualBuf = crypto.createHash("sha256").update(password).digest();
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    } catch {
      return false;
    }
  }

  return false;
}

function isSafeTaskKey(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.length <= 80 &&
    key !== "__proto__" &&
    key !== "constructor" &&
    key !== "prototype"
  );
}

function cleanStr(val, maxLen = 120) {
  return val == null ? "" : String(val).trim().slice(0, maxLen);
}

function isLoopbackAddress(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isPrivateProxyAddress(addr) {
  if (!addr || typeof addr !== "string") return false;
  const lower = addr.toLowerCase();
  return (
    isLoopbackAddress(lower) ||
    lower.startsWith("10.") ||
    lower.startsWith("::ffff:10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(lower) ||
    /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(lower) ||
    lower.startsWith("192.168.") ||
    lower.startsWith("::ffff:192.168.") ||
    /^f[cd][0-9a-f]{2}:/.test(lower)
  );
}

function getClientIpKey(req) {
  const remoteAddr = req?.socket?.remoteAddress || "";
  if (isPrivateProxyAddress(remoteAddr)) {
    const xff = req?.headers?.["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const parts = xff
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
  }
  return remoteAddr || "unknown";
}

function generateSessionId(existingSessions) {
  for (let i = 0; i < 10; i += 1) {
    const candidate = crypto.randomBytes(4).toString("hex").toUpperCase();
    if (!existingSessions.has(candidate)) return candidate;
  }
  return crypto.randomBytes(6).toString("hex").toUpperCase();
}

function createTeamSyncServer(options = {}) {
  const port = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;
  const allowedOrigins = parseAllowedOrigins(
    options.allowedOrigins !== undefined ? options.allowedOrigins : process.env.ALLOWED_ORIGINS
  );
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs !== undefined
      ? Number(options.heartbeatIntervalMs)
      : HEARTBEAT_INTERVAL_MS;
  const hostProbeTimeoutMs =
    options.hostProbeTimeoutMs !== undefined
      ? Number(options.hostProbeTimeoutMs)
      : HOST_PROBE_TIMEOUT_MS;
  const sessionIdleTtlMs =
    options.sessionIdleTtlMs !== undefined
      ? Number(options.sessionIdleTtlMs)
      : SESSION_IDLE_TTL_MS;
  const maxSessions =
    options.maxSessions !== undefined ? Number(options.maxSessions) : MAX_SESSIONS;
  const maxFailedAttempts =
    options.maxFailedAttempts !== undefined
      ? Number(options.maxFailedAttempts)
      : MAX_FAILED_PASSWORD_ATTEMPTS;
  const maxRoomCreations =
    options.maxRoomCreations !== undefined
      ? Number(options.maxRoomCreations)
      : MAX_ROOM_CREATIONS_PER_WINDOW;
  const rateLimitWindowMs =
    options.rateLimitWindowMs !== undefined
      ? Number(options.rateLimitWindowMs)
      : RATE_LIMIT_WINDOW_MS;
  const requireOrigin =
    options.requireOrigin !== undefined
      ? Boolean(options.requireOrigin)
      : process.env.NODE_ENV === "production";

  const sessions = new Map(); // sessionId -> room
  const clients = new Map(); // ws -> meta
  const failedAttemptsByIp = new Map(); // ipKey -> { count, resetAt }
  const roomCreationsByIp = new Map(); // ipKey -> { count, resetAt }
  let heartbeatTimer = null;

  function runSerializedRoomHostJoin(room, fn) {
    const run = room.hostJoinQueue.then(fn, fn);
    room.hostJoinQueue = run.catch(() => {});
    return run;
  }

  function pruneExpiredIpRateLimits(now) {
    for (const [ip, entry] of failedAttemptsByIp.entries()) {
      if (!entry || now >= entry.resetAt) {
        failedAttemptsByIp.delete(ip);
      }
    }
  }

  function isPasswordRateLimited(meta) {
    const now = Date.now();
    if (meta.failedWindowResetAt && now >= meta.failedWindowResetAt) {
      meta.failedAttempts = 0;
      meta.failedWindowResetAt = 0;
    }
    if ((meta.failedAttempts || 0) >= maxFailedAttempts) {
      return true;
    }
    const ipEntry = failedAttemptsByIp.get(meta.clientIp);
    if (ipEntry) {
      if (now >= ipEntry.resetAt) {
        failedAttemptsByIp.delete(meta.clientIp);
      } else if (ipEntry.count >= maxFailedAttempts) {
        return true;
      }
    }
    return false;
  }

  function recordFailedPasswordAttempt(meta) {
    const now = Date.now();
    if (!meta.failedWindowResetAt || now >= meta.failedWindowResetAt) {
      meta.failedAttempts = 1;
      meta.failedWindowResetAt = now + rateLimitWindowMs;
    } else {
      meta.failedAttempts = (meta.failedAttempts || 0) + 1;
    }

    if (failedAttemptsByIp.size > 500) {
      pruneExpiredIpRateLimits(now);
    }

    const existing = failedAttemptsByIp.get(meta.clientIp);
    if (!existing || now >= existing.resetAt) {
      failedAttemptsByIp.set(meta.clientIp, {
        count: 1,
        resetAt: now + rateLimitWindowMs,
      });
    } else {
      existing.count += 1;
    }
  }

  function isRoomCreationRateLimited(clientIp) {
    if (maxRoomCreations <= 0) return false;
    const now = Date.now();
    const entry = roomCreationsByIp.get(clientIp);
    if (!entry) return false;
    if (now >= entry.resetAt) {
      roomCreationsByIp.delete(clientIp);
      return false;
    }
    return entry.count >= maxRoomCreations;
  }

  function recordRoomCreation(clientIp) {
    const now = Date.now();
    if (roomCreationsByIp.size > 500) {
      for (const [ip, entry] of roomCreationsByIp.entries()) {
        if (!entry || now >= entry.resetAt) {
          roomCreationsByIp.delete(ip);
        }
      }
    }
    const existing = roomCreationsByIp.get(clientIp);
    if (!existing || now >= existing.resetAt) {
      roomCreationsByIp.set(clientIp, {
        count: 1,
        resetAt: now + rateLimitWindowMs,
      });
    } else {
      existing.count += 1;
    }
  }

  function hasActiveHost(room) {
    if (!room) return false;
    for (const [ws, meta] of room.clients.entries()) {
      if (
        meta &&
        meta.authenticated &&
        meta.isHost &&
        ws.readyState === ws.OPEN &&
        meta.isAlive !== false
      ) {
        return true;
      }
    }
    return false;
  }

  function getConnectedUsers(room) {
    if (!room) return [];
    const unique = new Map();
    for (const [ws, meta] of room.clients.entries()) {
      if (!meta || !meta.authenticated || ws.readyState !== ws.OPEN) continue;
      const key = meta.name.toLowerCase();
      const existing = unique.get(key);
      unique.set(key, {
        name: meta.name,
        isHost: Boolean(meta.isHost || (existing && existing.isHost)),
        joinedAt: existing ? existing.joinedAt : meta.joinedAt,
      });
    }
    return Array.from(unique.values());
  }

  function sendJson(ws, payload) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastState(room, eventNote) {
    if (!room) return;
    room.updatedAt = new Date().toISOString();
    room.lastActivityAt = Date.now();
    const payload = {
      type: "state",
      sessionId: room.sessionId,
      groupName: room.groupName || (room.hostName ? `${room.hostName}'S GROUP` : "TEAM SYNC"),
      hasPassword: Boolean(room.passwordHash),
      tasks: room.tasks,
      users: getConnectedUsers(room),
      messages: room.messages || [],
      updatedAt: room.updatedAt,
      note: eventNote || null,
    };
    for (const [ws, meta] of room.clients.entries()) {
      if (meta && meta.authenticated) {
        sendJson(ws, payload);
      }
    }
  }

  function removeClientAndBroadcast(ws, meta, reasonPrefix = "left the session") {
    clients.delete(ws);
    if (!meta || !meta.sessionId) return;
    const room = sessions.get(meta.sessionId);
    if (!room) return;
    room.clients.delete(ws);
    room.lastActivityAt = Date.now();

    if (meta.authenticated && meta.name) {
      const lowerName = meta.name.toLowerCase();
      let stillConnected = false;
      for (const [otherWs, other] of room.clients.entries()) {
        if (
          other &&
          other.authenticated &&
          otherWs.readyState === otherWs.OPEN &&
          other.name &&
          other.name.toLowerCase() === lowerName
        ) {
          stillConnected = true;
          break;
        }
      }
      if (!stillConnected) {
        broadcastState(room, `${meta.name} ${reasonPrefix}`);
      } else {
        broadcastState(room);
      }
    }
  }

  function probeSocketAlive(targetWs, timeoutMs) {
    return new Promise((resolve) => {
      if (!targetWs || targetWs.readyState !== targetWs.OPEN) {
        resolve(false);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);

      const onPong = () => {
        const targetMeta = clients.get(targetWs);
        if (targetMeta) targetMeta.isAlive = true;
        cleanup();
        resolve(true);
      };
      const onCloseOrError = () => {
        cleanup();
        resolve(false);
      };

      function cleanup() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        targetWs.off("pong", onPong);
        targetWs.off("close", onCloseOrError);
        targetWs.off("error", onCloseOrError);
      }

      targetWs.on("pong", onPong);
      targetWs.on("close", onCloseOrError);
      targetWs.on("error", onCloseOrError);
      try {
        targetWs.ping();
      } catch {
        cleanup();
        resolve(false);
      }
    });
  }

  async function resolveActiveHostOrEvictDead(room) {
    const hostSockets = [];
    for (const [clientWs, clientMeta] of room.clients.entries()) {
      if (clientMeta && clientMeta.authenticated && clientMeta.isHost) {
        hostSockets.push([clientWs, clientMeta]);
      }
    }
    if (hostSockets.length === 0) return false;

    let anyAlive = false;
    for (const [hostWs, hostMeta] of hostSockets) {
      if (hostWs.readyState !== hostWs.OPEN) {
        removeClientAndBroadcast(hostWs, hostMeta);
        try {
          hostWs.terminate();
        } catch {}
        continue;
      }
      const alive = await probeSocketAlive(hostWs, hostProbeTimeoutMs);
      if (alive) {
        anyAlive = true;
      } else {
        removeClientAndBroadcast(hostWs, hostMeta, "disconnected");
        try {
          hostWs.terminate();
        } catch {}
      }
    }
    return anyAlive;
  }

  function mergeTasks(room, incomingList, mergeOptions = {}) {
    if (!room || !Array.isArray(incomingList)) return false;
    const allowEmptyPrune = Boolean(mergeOptions.allowEmptyPrune);
    const truncated = incomingList.length > MAX_INCOMING_TASKS;
    const boundedList = truncated ? incomingList.slice(0, MAX_INCOMING_TASKS) : incomingList;

    let changed = false;
    const now = new Date().toISOString();
    const seenIds = new Set();
    let storedCount = Object.keys(room.tasks).length;

    for (const raw of boundedList) {
      const taskId = cleanStr(raw && raw.taskId, 80);
      if (!isSafeTaskKey(taskId)) continue;
      seenIds.add(taskId);

      const existing = Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
      if (!existing) {
        if (storedCount >= MAX_STORED_TASKS) continue;
        room.tasks[taskId] = {
          taskId,
          createdAt: cleanStr(raw.createdAt, 80),
          deliveryDate: cleanStr(raw.deliveryDate, 80),
          project: cleanStr(raw.project, 120),
          type: cleanStr(raw.type, 80),
          siteStatus: cleanStr(raw.siteStatus, 40) || "open",
          hasRocket: Boolean(raw.hasRocket),
          source: "mytask",
          teamStatus: "open", // open | in_progress | done
          assignee: null,
          acceptedAt: null,
          completedBy: null,
          completedAt: null,
          firstSeenAt: now,
          lastSeenAt: now,
        };
        storedCount += 1;
        changed = true;
      } else {
        const fieldSpecs = [
          ["createdAt", 80],
          ["deliveryDate", 80],
          ["project", 120],
          ["type", 80],
        ];
        for (const [f, maxLen] of fieldSpecs) {
          if (Object.hasOwn(raw, f)) {
            const val = cleanStr(raw[f], maxLen);
            if (existing[f] !== val) {
              existing[f] = val;
              changed = true;
            }
          }
        }
        if (Object.hasOwn(raw, "siteStatus")) {
          const siteStatus = cleanStr(raw.siteStatus, 40) || "open";
          if (existing.siteStatus !== siteStatus) {
            existing.siteStatus = siteStatus;
            changed = true;
          }
        }
        if (raw.hasRocket != null && existing.hasRocket !== Boolean(raw.hasRocket)) {
          existing.hasRocket = Boolean(raw.hasRocket);
          changed = true;
        }
        if (existing.source !== "mytask") {
          existing.source = "mytask";
          changed = true;
        }
        existing.lastSeenAt = now;
      }
    }

    const canPruneOpen = !truncated && (boundedList.length > 0 || allowEmptyPrune);
    if (canPruneOpen) {
      for (const [taskId, task] of Object.entries(room.tasks)) {
        if (!seenIds.has(taskId) && task && task.teamStatus === "open") {
          delete room.tasks[taskId];
          changed = true;
        }
      }
    }

    return changed;
  }

  function pruneIdleSessions() {
    if (sessionIdleTtlMs <= 0) return;
    const now = Date.now();
    for (const [sessionId, room] of sessions.entries()) {
      const users = getConnectedUsers(room);
      if (users.length === 0 && now - room.lastActivityAt >= sessionIdleTtlMs) {
        sessions.delete(sessionId);
      }
    }
  }

  function listPublicSessions() {
    pruneIdleSessions();
    const list = [];
    for (const room of sessions.values()) {
      const users = getConnectedUsers(room);
      if (users.length === 0) continue;
      list.push({
        sessionId: room.sessionId,
        groupName: room.groupName,
        hostName: room.hostName,
        userCount: users.length,
        taskCount: Object.keys(room.tasks).length,
        hasPassword: Boolean(room.passwordHash),
        hasActiveHost: hasActiveHost(room),
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
      });
    }
    list.sort((a, b) => {
      if (b.userCount !== a.userCount) return b.userCount - a.userCount;
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });
    return list;
  }

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      if (origin && !allowedOrigins.has(origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          ok: true,
          uptime: Math.floor(process.uptime()),
          activeSessions: sessions.size,
          connectedClients: clients.size,
          panelVersion: PANEL_VERSION,
        })
      );
      return;
    }

    if (pathname === "/sessions") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          ok: true,
          sessions: listPublicSessions(),
        })
      );
      return;
    }

    const panelAssets = {
      "/panel": { file: "panel.html", type: "text/html; charset=utf-8" },
      "/panel.html": { file: "panel.html", type: "text/html; charset=utf-8" },
      "/panel.css": { file: "panel.css", type: "text/css; charset=utf-8" },
      "/panel.js": { file: "panel.js", type: "application/javascript; charset=utf-8" },
    };

    const assetSpec = panelAssets[pathname];
    if (assetSpec) {
      const filePath = path.join(PUBLIC_DIR, assetSpec.file);
      try {
        const content = fs.readFileSync(filePath);
        const frameAncestors = Array.from(allowedOrigins).join(" ");
        res.writeHead(200, {
          "Content-Type": assetSpec.type,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": `default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; object-src 'none'; base-uri 'none'; frame-ancestors ${frameAncestors}`,
        });
        res.end(content);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Panel asset not found");
      }
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        service: "FreelanceStars Team Sync Cloud Server (v3)",
        ok: true,
        activeSessions: sessions.size,
      })
    );
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    verifyClient: ({ req }, cb) => {
      const origin = req?.headers?.origin;
      if (origin === undefined) {
        if (requireOrigin) {
          cb(false, 403, "Origin header required");
          return;
        }
        cb(true);
        return;
      }
      if (!allowedOrigins.has(origin)) {
        cb(false, 403, "Forbidden origin");
        return;
      }
      cb(true);
    },
  });

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    if (heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const [ws, meta] of Array.from(clients.entries())) {
        if (!meta || ws.readyState !== ws.OPEN || meta.isAlive === false) {
          removeClientAndBroadcast(ws, meta, "disconnected");
          try {
            ws.terminate();
          } catch {}
          continue;
        }
        meta.isAlive = false;
        try {
          ws.ping();
        } catch {
          removeClientAndBroadcast(ws, meta, "disconnected");
          try {
            ws.terminate();
          } catch {}
        }
      }
      pruneIdleSessions();
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function hasDuplicateActiveName(room, name, excludeWs) {
    const targetLower = name.toLowerCase();
    for (const [otherWs, otherMeta] of room.clients.entries()) {
      if (
        otherWs !== excludeWs &&
        otherMeta &&
        otherMeta.authenticated &&
        otherWs.readyState === otherWs.OPEN &&
        otherMeta.isAlive !== false &&
        otherMeta.name &&
        otherMeta.name.toLowerCase() === targetLower
      ) {
        return true;
      }
    }
    return false;
  }

  function shutdown(exitCode) {
    stopHeartbeat();
    for (const clientWs of clients.keys()) {
      try {
        clientWs.close();
      } catch {}
    }
    server.close(() => {
      if (typeof exitCode === "number") process.exit(exitCode);
    });
    if (typeof exitCode === "number") {
      setTimeout(() => process.exit(0), 300).unref();
    }
  }

  wss.on("connection", (ws, req) => {
    const clientId = crypto.randomUUID();
    const clientIp = getClientIpKey(req);
    const origin = req?.headers?.origin;

    clients.set(ws, {
      id: clientId,
      sessionId: null,
      authenticated: false,
      isAlive: true,
      clientIp,
      origin: origin || null,
      failedAttempts: 0,
      failedWindowResetAt: 0,
      joining: false,
    });

    ws.on("pong", () => {
      const meta = clients.get(ws);
      if (meta) meta.isAlive = true;
    });

    ws.on("error", () => {});

    ws.on("message", async (raw) => {
      try {
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(ws, { type: "error", message: "Invalid JSON message." });
          return;
        }

        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
          sendJson(ws, { type: "error", message: "Invalid message object." });
          return;
        }

        const meta = clients.get(ws);
        if (!meta) return;

        if (msg.type === "ping") {
          meta.isAlive = true;
          sendJson(ws, { type: "pong" });
          return;
        }

        if (msg.type === "join") {
          if (meta.authenticated) {
            sendJson(ws, {
              type: "error",
              code: "ALREADY_JOINED",
              message: "Already joined this session.",
            });
            return;
          }
          if (meta.joining) return;

          const name = String(msg.name || "").trim().slice(0, 40);
          if (!name) {
            sendJson(ws, { type: "error", code: "NAME_REQUIRED", message: "Please enter your name." });
            return;
          }

          const isHost = Boolean(msg.isHost);
          meta.joining = true;
          try {
            if (isHost) {
              const requestedSessionId = cleanStr(msg.sessionId, 32).toUpperCase();
              const providedHostToken = cleanStr(msg.hostToken, 64);

              // Reconnect to existing room if hostToken matches
              if (requestedSessionId && providedHostToken && sessions.has(requestedSessionId)) {
                const existingRoom = sessions.get(requestedSessionId);
                if (existingRoom.hostToken === providedHostToken) {
                  await runSerializedRoomHostJoin(existingRoom, async () => {
                    if (ws.readyState !== ws.OPEN || !clients.has(ws) || meta.authenticated) return;
                    const hostStillAlive = await resolveActiveHostOrEvictDead(existingRoom);
                    if (ws.readyState !== ws.OPEN || !clients.has(ws)) return;
                    if (hostStillAlive) {
                      sendJson(ws, {
                        type: "error",
                        code: "HOST_ALREADY_ACTIVE",
                        message: "A Host is already connected to this group session.",
                      });
                      return;
                    }
                    if (hasDuplicateActiveName(existingRoom, name, ws)) {
                      sendJson(ws, {
                        type: "error",
                        code: "NAME_IN_USE",
                        message: "That nickname is already in use in this group.",
                      });
                      return;
                    }

                    meta.authenticated = true;
                    meta.sessionId = existingRoom.sessionId;
                    meta.name = name;
                    meta.isHost = true;
                    meta.isAlive = true;
                    meta.joinedAt = new Date().toISOString();
                    existingRoom.hostName = name;
                    existingRoom.clients.set(ws, meta);

                    sendJson(ws, {
                      type: "joined",
                      sessionId: existingRoom.sessionId,
                      hostToken: existingRoom.hostToken,
                      clientId,
                      name,
                      isHost: true,
                      groupName: existingRoom.groupName,
                      hasPassword: Boolean(existingRoom.passwordHash),
                    });
                    broadcastState(existingRoom, `${name} reconnected as Host`);
                  });
                  return;
                }
              }

              if (isRoomCreationRateLimited(meta.clientIp)) {
                sendJson(ws, {
                  type: "error",
                  code: "TOO_MANY_ATTEMPTS",
                  message: "Too many group sessions created. Please wait a minute and try again.",
                });
                return;
              }

              pruneIdleSessions();
              if (sessions.size >= maxSessions) {
                sendJson(ws, {
                  type: "error",
                  code: "MAX_SESSIONS_REACHED",
                  message: "Server group limit reached. Please try again shortly.",
                });
                return;
              }

              recordRoomCreation(meta.clientIp);
              const customGroup = String(msg.groupName || "").trim().slice(0, 40);
              const trimmedPass = typeof msg.password === "string" ? msg.password.trim() : "";
              const passwordHash = trimmedPass ? await hashPasswordAsync(trimmedPass) : null;
              if (ws.readyState !== ws.OPEN || !clients.has(ws) || meta.authenticated) return;

              pruneIdleSessions();
              if (sessions.size >= maxSessions) {
                sendJson(ws, {
                  type: "error",
                  code: "MAX_SESSIONS_REACHED",
                  message: "Server group limit reached. Please try again shortly.",
                });
                return;
              }

              const sessionId = generateSessionId(sessions);
              const hostToken = crypto.randomBytes(16).toString("hex");
              const nowIso = new Date().toISOString();

              const room = {
                sessionId,
                groupName: customGroup || `${name}'S GROUP`,
                hostName: name,
                hostToken,
                passwordHash,
                tasks: Object.create(null),
                messages: [],
                clients: new Map(),
                createdAt: nowIso,
                updatedAt: nowIso,
                lastActivityAt: Date.now(),
                hostJoinQueue: Promise.resolve(),
              };
              sessions.set(sessionId, room);

              meta.authenticated = true;
              meta.sessionId = sessionId;
              meta.name = name;
              meta.isHost = true;
              meta.isAlive = true;
              meta.joinedAt = nowIso;
              room.clients.set(ws, meta);

              sendJson(ws, {
                type: "joined",
                sessionId,
                hostToken,
                clientId,
                name,
                isHost: true,
                groupName: room.groupName,
                hasPassword: Boolean(room.passwordHash),
              });
              broadcastState(room, `${name} started the group`);
              return;
            }

            // Joining an existing group session as teammate
            const sessionId = cleanStr(msg.sessionId, 32).toUpperCase();
            if (!sessionId) {
              sendJson(ws, {
                type: "error",
                code: "SESSION_REQUIRED",
                message: "Please select a group session to join.",
              });
              return;
            }

            const room = sessions.get(sessionId);
            if (!room) {
              sendJson(ws, {
                type: "error",
                code: "SESSION_NOT_FOUND",
                message: "Group session not found or has ended.",
              });
              return;
            }

            if (room.passwordHash) {
              if (isPasswordRateLimited(meta)) {
                sendJson(ws, {
                  type: "error",
                  code: "TOO_MANY_ATTEMPTS",
                  message: "Too many failed password attempts. Please wait a minute and try again.",
                });
                ws.close(4008, "Too many attempts");
                return;
              }

              const providedPass = typeof msg.password === "string" ? msg.password.trim() : "";
              if (!verifyPassword(providedPass, room.passwordHash)) {
                recordFailedPasswordAttempt(meta);
                if (meta.failedAttempts >= maxFailedAttempts) {
                  sendJson(ws, {
                    type: "error",
                    code: "TOO_MANY_ATTEMPTS",
                    message: "Too many failed password attempts. Please wait a minute and try again.",
                  });
                  ws.close(4008, "Too many attempts");
                  return;
                }
                sendJson(ws, {
                  type: "error",
                  code: "INVALID_PASSWORD",
                  message: "Incorrect session password.",
                });
                return;
              }
            }

            if (hasDuplicateActiveName(room, name, ws)) {
              sendJson(ws, {
                type: "error",
                code: "NAME_IN_USE",
                message: "That nickname is already in use in this group.",
              });
              return;
            }

            meta.authenticated = true;
            meta.sessionId = sessionId;
            meta.name = name;
            meta.isHost = false;
            meta.isAlive = true;
            meta.joinedAt = new Date().toISOString();
            room.clients.set(ws, meta);

            sendJson(ws, {
              type: "joined",
              sessionId,
              clientId,
              name,
              isHost: false,
              groupName: room.groupName,
              hasPassword: Boolean(room.passwordHash),
            });
            broadcastState(room, `${name} joined the session`);
            return;
          } finally {
            meta.joining = false;
          }
        }

        if (!meta.authenticated || !meta.sessionId) {
          sendJson(ws, { type: "error", code: "NOT_JOINED", message: "Join a group session first." });
          return;
        }

        const room = sessions.get(meta.sessionId);
        if (!room) {
          sendJson(ws, {
            type: "session_ended",
            message: "This group session has ended.",
          });
          return;
        }

        room.lastActivityAt = Date.now();

        if (msg.type === "send_chat") {
          const text = cleanStr(msg.text, MAX_CHAT_TEXT_LEN);
          if (!text) return;
          const nowMs = Date.now();
          if (!Array.isArray(meta.chatTimestamps)) meta.chatTimestamps = [];
          meta.chatTimestamps = meta.chatTimestamps.filter((ts) => nowMs - ts < CHAT_RATE_LIMIT_WINDOW_MS);
          if (meta.chatTimestamps.length >= CHAT_RATE_LIMIT_MAX) {
            sendJson(ws, {
              type: "error",
              message: "Sending messages too fast. Please wait a moment.",
            });
            return;
          }
          meta.chatTimestamps.push(nowMs);
          if (!Array.isArray(room.messages)) room.messages = [];
          room.messages.push({
            id: crypto.randomUUID(),
            sender: meta.name,
            isHost: Boolean(meta.isHost),
            text,
            sentAt: new Date().toISOString(),
          });
          if (room.messages.length > MAX_CHAT_MESSAGES) {
            room.messages = room.messages.slice(-MAX_CHAT_MESSAGES);
          }
          broadcastState(room);
          return;
        }

        if (msg.type === "sync_tasks") {
          if (Array.isArray(msg.tasks) && msg.tasks.length > MAX_INCOMING_TASKS) {
            sendJson(ws, {
              type: "error",
              message: `Sync payload exceeds maximum of ${MAX_INCOMING_TASKS} tasks.`,
            });
            return;
          }
          const changed = mergeTasks(room, msg.tasks, {
            allowEmptyPrune: Boolean(msg.allowEmptyPrune),
          });
          if (changed) {
            broadcastState(room);
          }
          return;
        }

        if (msg.type === "accept_task") {
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (!task) {
            sendJson(ws, { type: "error", message: "Task not found in session." });
            return;
          }
          if (task.teamStatus === "done") {
            sendJson(ws, { type: "error", message: "Task is already marked as done." });
            return;
          }
          const myLower = meta.name.toLowerCase();
          if (
            task.teamStatus === "in_progress" &&
            task.assignee &&
            task.assignee.toLowerCase() !== myLower
          ) {
            sendJson(ws, {
              type: "error",
              message: `Task is already accepted by ${task.assignee}.`,
            });
            return;
          }

          const activeTask = Object.values(room.tasks).find(
            (t) =>
              t &&
              t.teamStatus === "in_progress" &&
              t.assignee &&
              t.assignee.trim().toLowerCase() === myLower &&
              t.taskId !== taskId
          );
          if (activeTask) {
            sendJson(ws, {
              type: "error",
              message: "Release or mark your current task done first.",
            });
            return;
          }

          task.teamStatus = "in_progress";
          task.assignee = meta.name;
          task.acceptedAt = new Date().toISOString();
          broadcastState(room, `${meta.name} accepted ${task.taskId}`);
          return;
        }

        if (msg.type === "accept_open_task") {
          const rawTask = msg.task && typeof msg.task === "object" ? msg.task : msg;
          const taskId = cleanStr(rawTask.taskId, 80);
          if (!isSafeTaskKey(taskId)) {
            sendJson(ws, { type: "error", message: "Invalid task ID." });
            return;
          }
          const existing = Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (existing && existing.teamStatus === "done") {
            sendJson(ws, { type: "error", message: "Task is already marked as done." });
            return;
          }
          const myLower = meta.name.toLowerCase();
          if (
            existing &&
            existing.teamStatus === "in_progress" &&
            existing.assignee &&
            existing.assignee.toLowerCase() !== myLower
          ) {
            sendJson(ws, {
              type: "error",
              message: `Task is already accepted by ${existing.assignee}.`,
            });
            return;
          }
          const activeOpen = Object.values(room.tasks).find(
            (t) =>
              t &&
              t.teamStatus === "in_progress" &&
              t.assignee &&
              t.assignee.trim().toLowerCase() === myLower &&
              t.taskId !== taskId
          );
          if (activeOpen) {
            sendJson(ws, {
              type: "error",
              message: "Release or finish your current task first.",
            });
            return;
          }
          if (!existing && Object.keys(room.tasks).length >= MAX_STORED_TASKS) {
            sendJson(ws, { type: "error", message: "Session task storage limit reached." });
            return;
          }
          const now = new Date().toISOString();
          room.tasks[taskId] = {
            taskId,
            createdAt: cleanStr(rawTask.createdAt, 80),
            deliveryDate: cleanStr(rawTask.deliveryDate, 80),
            project: cleanStr(rawTask.project, 120),
            type: cleanStr(rawTask.type, 80),
            siteStatus: cleanStr(rawTask.siteStatus, 40) || "open",
            hasRocket: Boolean(rawTask.hasRocket),
            source: "opentask",
            teamStatus: "in_progress",
            assignee: meta.name,
            acceptedAt: now,
            completedBy: null,
            completedAt: null,
            firstSeenAt: existing ? existing.firstSeenAt : now,
            lastSeenAt: now,
          };
          broadcastState(room, `${meta.name} opened ${taskId}`);
          return;
        }

        if (msg.type === "assign_open_task") {
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (task && task.source === "opentask" && task.teamStatus !== "done") {
            delete room.tasks[taskId];
            broadcastState(room, `${meta.name} assigned ${taskId}`);
          }
          return;
        }

        if (msg.type === "release_task") {
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (!task) return;
          if (task.teamStatus !== "in_progress") {
            sendJson(ws, {
              type: "error",
              message: "Only in-progress tasks can be released.",
            });
            return;
          }
          if (
            (!task.assignee || task.assignee.toLowerCase() !== meta.name.toLowerCase()) &&
            !meta.isHost
          ) {
            sendJson(ws, {
              type: "error",
              message: `Only ${task.assignee || "the Host"} can release this task.`,
            });
            return;
          }

          if (task.source === "opentask") {
            delete room.tasks[taskId];
          } else {
            task.teamStatus = "open";
            task.assignee = null;
            task.acceptedAt = null;
          }
          broadcastState(room, `${meta.name} released ${taskId}`);
          return;
        }

        if (msg.type === "complete_task") {
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (!task) return;
          if (task.teamStatus === "done") {
            sendJson(ws, { type: "error", message: "Task is already marked as done." });
            return;
          }
          const myLower = meta.name.toLowerCase();
          if (
            task.teamStatus === "in_progress" &&
            task.assignee &&
            task.assignee.toLowerCase() !== myLower &&
            !meta.isHost
          ) {
            sendJson(ws, {
              type: "error",
              message: `Only ${task.assignee} or the Host can mark this task done.`,
            });
            return;
          }
          if (task.teamStatus === "open") {
            const activeTask = Object.values(room.tasks).find(
              (t) =>
                t &&
                t.teamStatus === "in_progress" &&
                t.assignee &&
                t.assignee.trim().toLowerCase() === myLower &&
                t.taskId !== taskId
            );
            if (activeTask) {
              sendJson(ws, {
                type: "error",
                message: "Release or mark your current task done first.",
              });
              return;
            }
          }

          const blockedReason = cleanStr(msg.blockedReason, 200) || null;
          task.teamStatus = "done";
          if (!task.assignee) task.assignee = meta.name;
          task.completedBy = meta.name;
          task.completedAt = new Date().toISOString();
          task.blockedReason = blockedReason;
          broadcastState(
            room,
            blockedReason
              ? `${meta.name} marked ${task.taskId} blocked`
              : `${meta.name} marked ${task.taskId} done`
          );
          return;
        }

        if (msg.type === "complete_open_task") {
          const rawTask = msg.task && typeof msg.task === "object" ? msg.task : msg;
          const taskId = cleanStr(rawTask.taskId, 80);
          if (!isSafeTaskKey(taskId)) {
            sendJson(ws, { type: "error", message: "Invalid task ID." });
            return;
          }
          const existing = Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (existing && existing.teamStatus === "done") {
            sendJson(ws, { type: "error", message: "Task is already marked as done." });
            return;
          }
          const myLower = meta.name.toLowerCase();
          if (
            existing &&
            existing.teamStatus === "in_progress" &&
            existing.assignee &&
            existing.assignee.toLowerCase() !== myLower &&
            !meta.isHost
          ) {
            sendJson(ws, {
              type: "error",
              message: `Only ${existing.assignee} or the Host can mark this task done.`,
            });
            return;
          }
          if (!existing && Object.keys(room.tasks).length >= MAX_STORED_TASKS) {
            sendJson(ws, { type: "error", message: "Session task storage limit reached." });
            return;
          }
          const blockedReason = cleanStr(msg.blockedReason ?? rawTask.blockedReason, 200) || null;
          const now = new Date().toISOString();
          room.tasks[taskId] = {
            taskId,
            createdAt: cleanStr(rawTask.createdAt, 80),
            deliveryDate: cleanStr(rawTask.deliveryDate, 80),
            project: cleanStr(rawTask.project, 120),
            type: cleanStr(rawTask.type, 80),
            siteStatus: cleanStr(rawTask.siteStatus, 40) || "open",
            hasRocket: Boolean(rawTask.hasRocket),
            source: "opentask",
            teamStatus: "done",
            assignee: meta.name,
            acceptedAt: now,
            completedBy: meta.name,
            completedAt: now,
            blockedReason,
            firstSeenAt: existing ? existing.firstSeenAt : now,
            lastSeenAt: now,
          };
          broadcastState(
            room,
            blockedReason
              ? `${meta.name} marked ${taskId} blocked`
              : `${meta.name} marked ${taskId} done`
          );
          return;
        }

        if (msg.type === "redo_task") {
          if (!meta.isHost) {
            sendJson(ws, { type: "error", message: "Host permission required to reopen a completed task." });
            return;
          }
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (!task || task.teamStatus !== "done") return;
          if (task.source === "opentask") {
            delete room.tasks[taskId];
          } else {
            task.teamStatus = "open";
            task.assignee = null;
            task.acceptedAt = null;
            task.completedBy = null;
            task.completedAt = null;
            task.blockedReason = null;
          }
          broadcastState(room, `${meta.name} reopened ${taskId}`);
          return;
        }

        if (msg.type === "host_unlock_task") {
          if (!meta.isHost) {
            sendJson(ws, { type: "error", message: "Host permission required." });
            return;
          }
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          if (!task) return;
          if (task.source === "opentask") {
            delete room.tasks[taskId];
          } else {
            task.teamStatus = "open";
            task.assignee = null;
            task.acceptedAt = null;
            task.completedBy = null;
            task.completedAt = null;
            task.blockedReason = null;
          }
          broadcastState(room, `Host unlocked ${task.taskId}`);
          return;
        }

        if (msg.type === "host_reassign_task") {
          if (!meta.isHost) {
            sendJson(ws, { type: "error", message: "Host permission required." });
            return;
          }
          const taskId = cleanStr(msg.taskId, 80);
          const task =
            isSafeTaskKey(taskId) && Object.hasOwn(room.tasks, taskId) ? room.tasks[taskId] : null;
          const targetName = String(msg.targetName || "").trim().slice(0, 40);
          if (!task || !targetName) return;
          task.teamStatus = "in_progress";
          task.assignee = targetName;
          task.acceptedAt = new Date().toISOString();
          task.completedBy = null;
          task.completedAt = null;
          broadcastState(room, `Host assigned ${task.taskId} to ${targetName}`);
          return;
        }

        if (msg.type === "host_set_password") {
          if (!meta.isHost) {
            sendJson(ws, { type: "error", message: "Host permission required." });
            return;
          }
          const newPass = String(msg.password || "").trim();
          const nextPasswordHash = newPass ? await hashPasswordAsync(newPass) : null;
          if (!sessions.has(room.sessionId)) return;
          room.passwordHash = nextPasswordHash;
          broadcastState(
            room,
            newPass ? "Host enabled a session password" : "Host removed session password"
          );
          return;
        }

        if (msg.type === "host_end_session") {
          if (!meta.isHost) return;
          const roomClients = Array.from(room.clients.entries());
          sessions.delete(room.sessionId);
          for (const [clientWs, clientMeta] of roomClients) {
            if (clientMeta && clientMeta.authenticated) {
              sendJson(clientWs, {
                type: "session_ended",
                message: "Host ended the session",
              });
            }
          }
          setTimeout(() => {
            for (const [clientWs] of roomClients) {
              clients.delete(clientWs);
              try {
                clientWs.close();
              } catch {}
            }
          }, 100);
          return;
        }
      } catch (err) {
        console.error("Unhandled WebSocket message error:", err);
        sendJson(ws, { type: "error", message: "Internal server error." });
      }
    });

    ws.on("close", () => {
      const meta = clients.get(ws);
      removeClientAndBroadcast(ws, meta, "left the session");
    });
  });

  startHeartbeat();

  return {
    server,
    wss,
    sessions,
    clients,
    listPublicSessions,
    mergeTasks,
    hasActiveHost,
    startHeartbeat,
    stopHeartbeat,
    listen: (cb) => server.listen(port, "0.0.0.0", cb),
    close: () =>
      new Promise((resolve) => {
        stopHeartbeat();
        for (const clientWs of clients.keys()) {
          try {
            clientWs.terminate();
          } catch {}
        }
        clients.clear();
        sessions.clear();
        wss.close(() => {
          server.close(() => resolve());
        });
      }),
    shutdown,
  };
}

if (require.main === module) {
  const instance = createTeamSyncServer();
  const port = DEFAULT_PORT;

  instance.server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(`Port ${port} is already in use.`);
    } else {
      console.error("Server error:", err ? err.message : err);
    }
    process.exit(1);
  });

  const handleShutdown = () => instance.shutdown(0);
  process.on("SIGINT", handleShutdown);
  process.on("SIGTERM", handleShutdown);

  instance.listen(() => {
    console.log(`FreelanceStars Team Sync Cloud Server (v3) listening on port ${port}`);
  });
}

module.exports = {
  createTeamSyncServer,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  getClientIpKey,
  isPrivateProxyAddress,
  parseAllowedOrigins,
  DEFAULT_ALLOWED_ORIGIN,
  MAX_WS_PAYLOAD_BYTES,
  MAX_INCOMING_TASKS,
  MAX_STORED_TASKS,
  MAX_SESSIONS,
};
