const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { PassThrough } = require("node:stream");
const WebSocket = require("ws");

const {
  createTeamSyncServer,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  getClientIpKey,
  isPrivateProxyAddress,
  DEFAULT_ALLOWED_ORIGIN,
  MAX_WS_PAYLOAD_BYTES,
  MAX_INCOMING_TASKS,
  MAX_STORED_TASKS,
} = require("./server");

async function startTestServer(opts = {}) {
  const instance = createTeamSyncServer({
    port: 0,
    hostProbeTimeoutMs: opts.hostProbeTimeoutMs ?? 120,
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 0,
    ...opts,
  });
  await new Promise((resolve) => instance.listen(resolve));
  const port = instance.server.address().port;
  return {
    instance,
    port,
    cleanup: async () => {
      await instance.close();
    },
  };
}

function connectWs(port, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: options.headers || {},
      autoPong: options.autoPong !== undefined ? options.autoPong : true,
    });
    const queue = [];
    const waiters = [];

    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8"));
      if (waiters.length > 0) {
        const w = waiters.shift();
        w(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.nextMessage = (timeoutMs = 2000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error("Timed out waiting for WS message"));
        }, timeoutMs);
        function onMsg(msg) {
          clearTimeout(timer);
          res(msg);
        }
        waiters.push(onMsg);
      });
    };

    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (_req, res) => {
      reject(Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.on("error", (err) => {
      if (ws.readyState !== ws.OPEN) reject(err);
    });
  });
}

function httpRequest(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function joinAsHost(port, { name = "HOST", groupName = "GROUP A", password = "", headers = {} } = {}) {
  const ws = await connectWs(port, {
    headers: { Host: `127.0.0.1:${port}`, Origin: DEFAULT_ALLOWED_ORIGIN, ...headers },
  });
  ws.send(JSON.stringify({ type: "join", name, groupName, password, isHost: true }));
  const joined = await ws.nextMessage();
  const stateMsg = await ws.nextMessage();
  return { ws, joined, stateMsg };
}

test("SEC-C1 & SEC-H4: WebSocket Origin validation rejects disallowed origins with 403 and allows extension origin", async () => {
  const srv = await startTestServer();
  try {
    await assert.rejects(
      () => connectWs(srv.port, { headers: { Origin: "https://evil.example.com" } }),
      (err) => err.statusCode === 403
    );

    const ws = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN },
    });
    ws.send(JSON.stringify({ type: "ping" }));
    const msg = await ws.nextMessage();
    assert.equal(msg.type, "pong");
    ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("SEC-H4: HTTP CORS never returns wildcard and /health + /sessions work with query params", async () => {
  const srv = await startTestServer();
  try {
    const evilHealth = await httpRequest(srv.port, "/health?t=123", {
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(evilHealth.statusCode, 200);
    assert.equal(evilHealth.headers["access-control-allow-origin"], undefined);

    const evilOpts = await httpRequest(srv.port, "/sessions", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(evilOpts.statusCode, 403);

    const okHealth = await httpRequest(srv.port, "/health?t=456", {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN },
    });
    assert.equal(okHealth.statusCode, 200);
    assert.equal(okHealth.headers["access-control-allow-origin"], DEFAULT_ALLOWED_ORIGIN);
    const parsed = JSON.parse(okHealth.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.activeSessions, 0);
    assert.ok(typeof parsed.panelVersion === "string" && parsed.panelVersion.length > 0);

    const panelHtml = await httpRequest(srv.port, "/panel");
    assert.equal(panelHtml.statusCode, 200);
    assert.match(panelHtml.headers["content-type"], /text\/html/);
    assert.equal(panelHtml.headers["x-content-type-options"], "nosniff");
    const csp = panelHtml.headers["content-security-policy"];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
    assert.match(csp, /font-src https:\/\/fonts\.gstatic\.com/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /frame-ancestors/);

    const panelJs = await httpRequest(srv.port, "/panel.js");
    assert.equal(panelJs.statusCode, 200);
    assert.match(panelJs.headers["content-type"], /javascript/);

    const panelCss = await httpRequest(srv.port, "/panel.css");
    assert.equal(panelCss.statusCode, 200);
    assert.match(panelCss.headers["content-type"], /text\/css/);
  } finally {
    await srv.cleanup();
  }
});

test("SEC-H4: WebSocket maxPayload rejects frames over 1 MiB", async () => {
  const srv = await startTestServer();
  try {
    const ws = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    const closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
    const big = JSON.stringify({ type: "ping", pad: "x".repeat(MAX_WS_PAYLOAD_BYTES + 1024) });
    ws.send(big);
    const code = await closed;
    assert.equal(code, 1009);
  } finally {
    await srv.cleanup();
  }
});

test("V2 Multi-Room: Multiple hosts can create separate groups behind reverse proxy and appear in GET /sessions", async () => {
  const srv = await startTestServer();
  try {
    // Simulate Render proxy headers (X-Forwarded-For + remote Host header)
    const hostA = await joinAsHost(srv.port, {
      name: "ARIEL",
      groupName: "TEAM ALPHA",
      password: "secret",
      headers: { Host: "freelancestars-team-sync-v2.onrender.com", "X-Forwarded-For": "203.0.113.10" },
    });
    assert.equal(hostA.joined.type, "joined");
    assert.equal(hostA.joined.isHost, true);
    assert.ok(hostA.joined.sessionId);
    assert.ok(hostA.joined.hostToken);

    const hostB = await joinAsHost(srv.port, {
      name: "MARIA",
      groupName: "TEAM BETA",
      password: "",
      headers: { Host: "freelancestars-team-sync-v2.onrender.com", "X-Forwarded-For": "203.0.113.20" },
    });
    assert.equal(hostB.joined.type, "joined");
    assert.notEqual(hostB.joined.sessionId, hostA.joined.sessionId);

    const res = await httpRequest(srv.port, "/sessions", {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN },
    });
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.ok, true);
    assert.equal(data.sessions.length, 2);

    const alpha = data.sessions.find((s) => s.sessionId === hostA.joined.sessionId);
    const beta = data.sessions.find((s) => s.sessionId === hostB.joined.sessionId);
    assert.equal(alpha.groupName, "TEAM ALPHA");
    assert.equal(alpha.hostName, "ARIEL");
    assert.equal(alpha.hasPassword, true);
    assert.equal(alpha.userCount, 1);

    assert.equal(beta.groupName, "TEAM BETA");
    assert.equal(beta.hostName, "MARIA");
    assert.equal(beta.hasPassword, false);
    assert.equal(beta.userCount, 1);

    // Tasks in Group A are completely isolated from Group B
    hostA.ws.send(JSON.stringify({ type: "sync_tasks", tasks: [{ taskId: "A-101", project: "Alpha" }] }));
    const alphaState = await hostA.ws.nextMessage();
    assert.ok(alphaState.tasks["A-101"]);
    assert.equal(srv.instance.sessions.get(hostB.joined.sessionId).tasks["A-101"], undefined);

    // Ending Group A does not affect Group B or shut down the server
    hostA.ws.send(JSON.stringify({ type: "host_end_session" }));
    const ended = await hostA.ws.nextMessage();
    assert.equal(ended.type, "session_ended");

    await new Promise((r) => setTimeout(r, 150));
    const resAfter = await httpRequest(srv.port, "/sessions");
    const dataAfter = JSON.parse(resAfter.body);
    assert.equal(dataAfter.sessions.length, 1);
    assert.equal(dataAfter.sessions[0].sessionId, hostB.joined.sessionId);

    hostB.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const resEmpty = await httpRequest(srv.port, "/sessions");
    const dataEmpty = JSON.parse(resEmpty.body);
    assert.equal(dataEmpty.sessions.length, 0);
  } finally {
    await srv.cleanup();
  }
});

test("V2 Join Validation: Missing or invalid sessionId returns SESSION_REQUIRED / SESSION_NOT_FOUND", async () => {
  const srv = await startTestServer();
  try {
    const ws = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    ws.send(JSON.stringify({ type: "join", name: "BOB", isHost: false }));
    const err1 = await ws.nextMessage();
    assert.equal(err1.code, "SESSION_REQUIRED");

    ws.send(JSON.stringify({ type: "join", name: "BOB", sessionId: "NONEXIST", isHost: false }));
    const err2 = await ws.nextMessage();
    assert.equal(err2.code, "SESSION_NOT_FOUND");
    ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("SEC-H3: scrypt password hashing + legacy SHA-256 verification + ALREADY_JOINED + X-Forwarded-For rate limit", async () => {
  const h = hashPassword("secret-pass");
  assert.ok(h.startsWith("scrypt$"));
  assert.equal(verifyPassword("secret-pass", h), true);
  assert.equal(verifyPassword("wrong-pass", h), false);

  const legacySha = require("crypto").createHash("sha256").update("legacy123").digest("hex");
  assert.equal(verifyPassword("legacy123", legacySha), true);
  assert.equal(verifyPassword("nope", legacySha), false);

  const srv = await startTestServer({ maxFailedAttempts: 3, rateLimitWindowMs: 60000 });
  try {
    const host = await joinAsHost(srv.port, { name: "HOST", password: "correct" });
    const sessionId = host.joined.sessionId;

    const ws1 = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN, "X-Forwarded-For": "203.0.113.55" },
    });
    for (let i = 0; i < 2; i += 1) {
      ws1.send(JSON.stringify({ type: "join", name: "BOB", sessionId, password: "bad", isHost: false }));
      const err = await ws1.nextMessage();
      assert.equal(err.code, "INVALID_PASSWORD");
    }
    ws1.send(JSON.stringify({ type: "join", name: "BOB", sessionId, password: "bad", isHost: false }));
    const thirdErr = await ws1.nextMessage();
    assert.equal(thirdErr.code, "TOO_MANY_ATTEMPTS");

    const ws2 = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN, "X-Forwarded-For": "203.0.113.55" },
    });
    ws2.send(JSON.stringify({ type: "join", name: "BOB2", sessionId, password: "correct", isHost: false }));
    const rateLimited = await ws2.nextMessage();
    assert.equal(rateLimited.code, "TOO_MANY_ATTEMPTS");

    const wsOk = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN, "X-Forwarded-For": "203.0.113.99" },
    });
    wsOk.send(JSON.stringify({ type: "join", name: "ALICE", sessionId, password: "correct", isHost: false }));
    const joined = await wsOk.nextMessage();
    assert.equal(joined.type, "joined");
    await wsOk.nextMessage(); // state

    wsOk.send(JSON.stringify({ type: "join", name: "ALICE", sessionId, password: "correct", isHost: false }));
    const already = await wsOk.nextMessage();
    assert.equal(already.code, "ALREADY_JOINED");

    ws1.close();
    ws2.close();
    wsOk.close();
    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("SEC-H6: Duplicate active nicknames are rejected case-insensitively with NAME_IN_USE within same group", async () => {
  const srv = await startTestServer();
  try {
    const host = await joinAsHost(srv.port, { name: "HOST" });
    const sessionId = host.joined.sessionId;

    const alice = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    alice.send(JSON.stringify({ type: "join", name: "Alice", sessionId, isHost: false }));
    assert.equal((await alice.nextMessage()).type, "joined");
    await alice.nextMessage();

    const dup = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    dup.send(JSON.stringify({ type: "join", name: "aLiCe", sessionId, isHost: false }));
    const err = await dup.nextMessage();
    assert.equal(err.code, "NAME_IN_USE");

    dup.close();
    alice.close();
    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("REL-C1 & SEC-H4: mergeTasks preserves open tasks on empty sync unless allowEmptyPrune=true, and enforces caps", async () => {
  const srv = await startTestServer();
  try {
    const host = await joinAsHost(srv.port, { name: "HOST" });
    const room = srv.instance.sessions.get(host.joined.sessionId);

    host.ws.send(
      JSON.stringify({
        type: "sync_tasks",
        tasks: [
          { taskId: "T-1", project: "Alpha", siteStatus: "open" },
          { taskId: "T-2", project: "Beta", siteStatus: "open" },
        ],
      })
    );
    await host.ws.nextMessage();

    host.ws.send(JSON.stringify({ type: "sync_tasks", tasks: [] }));
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(room.tasks["T-1"]);
    assert.ok(room.tasks["T-2"]);

    host.ws.send(JSON.stringify({ type: "sync_tasks", tasks: [], allowEmptyPrune: true }));
    await host.ws.nextMessage();
    assert.equal(room.tasks["T-1"], undefined);
    assert.equal(room.tasks["T-2"], undefined);

    const tooMany = Array.from({ length: MAX_INCOMING_TASKS + 1 }, (_, i) => ({ taskId: `X-${i}` }));
    host.ws.send(JSON.stringify({ type: "sync_tasks", tasks: tooMany }));
    const capErr = await host.ws.nextMessage();
    assert.equal(capErr.type, "error");
    assert.match(capErr.message, /exceeds maximum/i);

    const batch1 = Array.from({ length: MAX_INCOMING_TASKS }, (_, i) => ({ taskId: `B1-${i}` }));
    const batch2 = Array.from({ length: MAX_INCOMING_TASKS }, (_, i) => ({ taskId: `B2-${i}` }));
    srv.instance.mergeTasks(room, batch1);
    for (const t of Object.values(room.tasks)) t.teamStatus = "in_progress";
    srv.instance.mergeTasks(room, batch2);
    for (const t of Object.values(room.tasks)) t.teamStatus = "in_progress";
    const batch3 = Array.from({ length: 100 }, (_, i) => ({ taskId: `B3-${i}` }));
    srv.instance.mergeTasks(room, batch3);
    assert.equal(Object.keys(room.tasks).length, MAX_STORED_TASKS);

    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("REL-H5: Task state machine enforces release_task and complete_task invariants", async () => {
  const srv = await startTestServer();
  try {
    const host = await joinAsHost(srv.port, { name: "HOST" });
    const sessionId = host.joined.sessionId;
    host.ws.send(
      JSON.stringify({
        type: "sync_tasks",
        tasks: [
          { taskId: "T-10", project: "Logo" },
          { taskId: "T-11", project: "Banner" },
        ],
      })
    );
    await host.ws.nextMessage();

    const alice = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    alice.send(JSON.stringify({ type: "join", name: "ALICE", sessionId, isHost: false }));
    await alice.nextMessage();
    await alice.nextMessage();

    const bob = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    bob.send(JSON.stringify({ type: "join", name: "BOB", sessionId, isHost: false }));
    await bob.nextMessage();
    await bob.nextMessage();
    await alice.nextMessage();

    alice.send(JSON.stringify({ type: "release_task", taskId: "T-10" }));
    assert.match((await alice.nextMessage()).message, /Only in-progress tasks/i);

    alice.send(JSON.stringify({ type: "accept_task", taskId: "T-10" }));
    await alice.nextMessage();
    await bob.nextMessage();

    bob.send(JSON.stringify({ type: "release_task", taskId: "T-10" }));
    assert.match((await bob.nextMessage()).message, /Only ALICE can release/i);

    bob.send(JSON.stringify({ type: "complete_task", taskId: "T-10" }));
    assert.match((await bob.nextMessage()).message, /Only ALICE or the Host/i);

    bob.send(JSON.stringify({ type: "accept_task", taskId: "T-11" }));
    await bob.nextMessage();
    await alice.nextMessage();

    bob.send(JSON.stringify({ type: "complete_task", taskId: "T-10" }));
    assert.match((await bob.nextMessage()).message, /Only ALICE or the Host/i);

    bob.send(JSON.stringify({ type: "release_task", taskId: "T-11" }));
    await bob.nextMessage();
    await alice.nextMessage();

    alice.send(JSON.stringify({ type: "complete_task", taskId: "T-10" }));
    await alice.nextMessage();
    await bob.nextMessage();

    alice.send(JSON.stringify({ type: "complete_task", taskId: "T-10", blockedReason: "Missing SVG" }));
    assert.match((await alice.nextMessage()).message, /already marked as done/i);

    // Blocked reason on complete_open_task + cleared on redo_task
    bob.send(
      JSON.stringify({
        type: "complete_open_task",
        task: { taskId: "OPEN-77", project: "Missing Asset" },
        blockedReason: "SVG file missing in task",
      })
    );
    const blockedState = await bob.nextMessage();
    await alice.nextMessage();
    assert.equal(blockedState.tasks["OPEN-77"].teamStatus, "done");
    assert.equal(blockedState.tasks["OPEN-77"].blockedReason, "SVG file missing in task");

    // OpenTask team locking: accept_open_task locks for team, release_task unlocks, assign_open_task clears
    bob.send(
      JSON.stringify({
        type: "accept_open_task",
        task: { taskId: "OPEN-55", project: "Open Flyer", type: "New" },
      })
    );
    const openAcceptState = await bob.nextMessage();
    await alice.nextMessage();
    assert.equal(openAcceptState.tasks["OPEN-55"].source, "opentask");
    assert.equal(openAcceptState.tasks["OPEN-55"].teamStatus, "in_progress");
    assert.equal(openAcceptState.tasks["OPEN-55"].assignee, "BOB");

    alice.send(
      JSON.stringify({
        type: "accept_open_task",
        task: { taskId: "OPEN-55" },
      })
    );
    assert.match((await alice.nextMessage()).message, /already accepted by BOB/i);

    alice.send(
      JSON.stringify({
        type: "complete_open_task",
        task: { taskId: "OPEN-55" },
      })
    );
    assert.match((await alice.nextMessage()).message, /Only BOB or the Host/i);

    bob.send(JSON.stringify({ type: "release_task", taskId: "OPEN-55" }));
    const openReleased = await bob.nextMessage();
    await alice.nextMessage();
    assert.equal(openReleased.tasks["OPEN-55"], undefined);

    // OpenTask completion + Redo removes opentask from room.tasks
    bob.send(
      JSON.stringify({
        type: "complete_open_task",
        task: { taskId: "OPEN-99", project: "Open Logo", type: "New" },
      })
    );
    const openDoneState = await bob.nextMessage();
    await alice.nextMessage();
    assert.equal(openDoneState.tasks["OPEN-99"].source, "opentask");
    assert.equal(openDoneState.tasks["OPEN-99"].teamStatus, "done");

    // Non-host cannot redo_task; Host can redo_task
    bob.send(JSON.stringify({ type: "redo_task", taskId: "OPEN-99" }));
    assert.match((await bob.nextMessage()).message, /Host permission required/i);

    await host.ws.nextMessage(); // bob joined / prior state
    host.ws.send(JSON.stringify({ type: "redo_task", taskId: "OPEN-99" }));
    let openRedoState;
    for (let i = 0; i < 10; i += 1) {
      const m = await host.ws.nextMessage();
      if (m.type === "state" && !m.tasks["OPEN-99"]) {
        openRedoState = m;
        break;
      }
    }
    assert.ok(openRedoState);
    assert.equal(openRedoState.tasks["OPEN-99"], undefined);

    alice.close();
    bob.close();
    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V3 Team Chat: send_chat broadcasts within room, enforces length/rate limit, and isolates rooms", async () => {
  const srv = await startTestServer();
  try {
    const hostA = await joinAsHost(srv.port, { name: "HOSTA", groupName: "ROOM A" });
    const hostB = await joinAsHost(srv.port, { name: "HOSTB", groupName: "ROOM B" });

    const alice = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    alice.send(JSON.stringify({ type: "join", name: "ALICE", sessionId: hostA.joined.sessionId, isHost: false }));
    await alice.nextMessage();
    await alice.nextMessage();
    await hostA.ws.nextMessage(); // alice joined state

    alice.send(JSON.stringify({ type: "send_chat", text: "Hello team A!" }));
    const aliceState = await alice.nextMessage();
    const hostAState = await hostA.ws.nextMessage();
    assert.equal(aliceState.messages.length, 1);
    assert.equal(aliceState.messages[0].sender, "ALICE");
    assert.equal(aliceState.messages[0].text, "Hello team A!");
    assert.equal(hostAState.messages.length, 1);
    assert.equal(srv.instance.sessions.get(hostB.joined.sessionId).messages.length, 0);

    // Rate limit (6 per 5s -> 7th fails)
    for (let i = 0; i < 5; i += 1) {
      alice.send(JSON.stringify({ type: "send_chat", text: `msg ${i}` }));
      await alice.nextMessage();
    }
    alice.send(JSON.stringify({ type: "send_chat", text: "too fast" }));
    const rateErr = await alice.nextMessage();
    assert.equal(rateErr.type, "error");
    assert.match(rateErr.message, /too fast/i);

    alice.close();
    hostA.ws.close();
    hostB.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V2 Host Reconnect: Host can reconnect to existing group using sessionId + hostToken and evict dead socket", async () => {
  const srv = await startTestServer({ hostProbeTimeoutMs: 100 });
  try {
    const deadHost = await joinAsHost(srv.port, { name: "HOST", groupName: "MY GROUP" });
    const { sessionId, hostToken } = deadHost.joined;
    deadHost.ws._socket.pause();
    deadHost.ws.on("ping", () => {});

    // Replacing dead host with valid hostToken succeeds
    const liveHost = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN },
      autoPong: true,
    });
    liveHost.send(
      JSON.stringify({
        type: "join",
        name: "HOST",
        sessionId,
        hostToken,
        isHost: true,
      })
    );
    const joined = await liveHost.nextMessage();
    assert.equal(joined.type, "joined");
    assert.equal(joined.sessionId, sessionId);

    // Concurrent reconnect while liveHost is responsive fails with HOST_ALREADY_ACTIVE
    const challenger = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    challenger.send(
      JSON.stringify({
        type: "join",
        name: "HOST2",
        sessionId,
        hostToken,
        isHost: true,
      })
    );
    const err = await challenger.nextMessage();
    assert.equal(err.code, "HOST_ALREADY_ACTIVE");

    challenger.close();
    liveHost.close();
    deadHost.ws.terminate();
  } finally {
    await srv.cleanup();
  }
});

test("REL-H1: Heartbeat terminates sockets that fail to respond to ping", async () => {
  const srv = await startTestServer({ heartbeatIntervalMs: 60 });
  try {
    const ws = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN },
      autoPong: false,
    });
    const closed = new Promise((resolve) => ws.once("close", () => resolve(true)));
    const wasClosed = await Promise.race([
      closed,
      new Promise((resolve) => setTimeout(() => resolve(false), 1200)),
    ]);
    assert.equal(wasClosed, true);
  } finally {
    await srv.cleanup();
  }
});

test("Regression: non-object JSON frames (null, [], 123) return error without unhandled rejection", async () => {
  const srv = await startTestServer();
  try {
    const ws = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    for (const bad of ["null", "[]", "123", '"str"']) {
      ws.send(bad);
      const err = await ws.nextMessage();
      assert.equal(err.type, "error");
      assert.match(err.message, /Invalid message object/i);
    }
    ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V3 Security: requireOrigin rejects missing Origin header with 403", async () => {
  const srv = await startTestServer({ requireOrigin: true });
  try {
    await assert.rejects(
      () => connectWs(srv.port, { headers: {} }),
      (err) => err.statusCode === 403
    );

    const ws = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    ws.send(JSON.stringify({ type: "ping" }));
    assert.equal((await ws.nextMessage()).type, "pong");
    ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V3 Security: Room creation rate limit per IP + hashPasswordAsync + isPrivateProxyAddress", async () => {
  assert.equal(isPrivateProxyAddress("192.168.1.10"), true);
  assert.equal(isPrivateProxyAddress("::ffff:192.168.0.1"), true);
  assert.equal(isPrivateProxyAddress("fc00::1"), true);
  assert.equal(isPrivateProxyAddress("fd12:3456:789a::1"), true);
  assert.equal(isPrivateProxyAddress("8.8.8.8"), false);

  assert.equal(
    getClientIpKey({ socket: { remoteAddress: "192.168.1.5" }, headers: { "x-forwarded-for": "198.51.100.7" } }),
    "198.51.100.7"
  );
  assert.equal(
    getClientIpKey({ socket: { remoteAddress: "fd00::1" }, headers: { "x-forwarded-for": "198.51.100.8" } }),
    "198.51.100.8"
  );

  const asyncHash = await hashPasswordAsync("async-secret");
  assert.ok(asyncHash.startsWith("scrypt$"));
  assert.equal(verifyPassword("async-secret", asyncHash), true);
  assert.equal(verifyPassword("wrong", asyncHash), false);

  const srv = await startTestServer({ maxRoomCreations: 2, rateLimitWindowMs: 60000 });
  try {
    const h1 = await joinAsHost(srv.port, {
      name: "HOST1",
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    const h2 = await joinAsHost(srv.port, {
      name: "HOST2",
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });

    const ws3 = await connectWs(srv.port, {
      headers: { Origin: DEFAULT_ALLOWED_ORIGIN, "X-Forwarded-For": "203.0.113.10" },
    });
    ws3.send(JSON.stringify({ type: "join", name: "HOST3", isHost: true }));
    const limited = await ws3.nextMessage();
    assert.equal(limited.code, "TOO_MANY_ATTEMPTS");

    const hOther = await joinAsHost(srv.port, {
      name: "HOST4",
      headers: { "X-Forwarded-For": "203.0.113.11" },
    });
    assert.equal(hOther.joined.type, "joined");

    ws3.close();
    h1.ws.close();
    h2.ws.close();
    hOther.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V3 Correctness: mergeTasks ignores lastSeenAt-only updates, accept_open_task checks all in_progress, host_unlock_task deletes opentask", async () => {
  const srv = await startTestServer();
  try {
    const host = await joinAsHost(srv.port, { name: "HOST" });
    const sessionId = host.joined.sessionId;
    const room = srv.instance.sessions.get(sessionId);

    host.ws.send(
      JSON.stringify({
        type: "sync_tasks",
        tasks: [{ taskId: "M-1", project: "Logo", siteStatus: "open" }],
      })
    );
    await host.ws.nextMessage();

    await new Promise((r) => setTimeout(r, 20));
    const changed = srv.instance.mergeTasks(room, [{ taskId: "M-1", project: "Logo", siteStatus: "open" }]);
    assert.equal(changed, false);

    const alice = await connectWs(srv.port, { headers: { Origin: DEFAULT_ALLOWED_ORIGIN } });
    alice.send(JSON.stringify({ type: "join", name: "ALICE", sessionId, isHost: false }));
    await alice.nextMessage();
    await alice.nextMessage();
    await host.ws.nextMessage();

    // Alice accepts MyTask M-1 -> cannot also accept OpenTask OPEN-1
    alice.send(JSON.stringify({ type: "accept_task", taskId: "M-1" }));
    await alice.nextMessage();
    await host.ws.nextMessage();

    alice.send(JSON.stringify({ type: "accept_open_task", task: { taskId: "OPEN-1", project: "Flyer" } }));
    const openBlocked = await alice.nextMessage();
    assert.equal(openBlocked.type, "error");
    assert.match(openBlocked.message, /Release or finish your current task first/i);

    // Host accepts OPEN-2 and then host_unlock_task deletes opentask entry
    host.ws.send(JSON.stringify({ type: "accept_open_task", task: { taskId: "OPEN-2", project: "Card" } }));
    await host.ws.nextMessage();
    await alice.nextMessage();
    assert.ok(room.tasks["OPEN-2"]);

    host.ws.send(JSON.stringify({ type: "host_unlock_task", taskId: "OPEN-2" }));
    const unlockedOpenState = await host.ws.nextMessage();
    await alice.nextMessage();
    assert.equal(unlockedOpenState.tasks["OPEN-2"], undefined);

    // host_unlock_task resets mytask entry back to open
    host.ws.send(JSON.stringify({ type: "host_unlock_task", taskId: "M-1" }));
    const unlockedMyState = await host.ws.nextMessage();
    await alice.nextMessage();
    assert.equal(unlockedMyState.tasks["M-1"].teamStatus, "open");
    assert.equal(unlockedMyState.tasks["M-1"].assignee, null);

    alice.close();
    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test("V3 CSP: Panel assets serve strict CSP and contain no inline styles or event handlers", async () => {
  const fs = require("fs");
  const path = require("path");
  const srv = await startTestServer();
  try {
    for (const assetPath of ["/panel", "/panel.html", "/panel.css", "/panel.js"]) {
      const res = await httpRequest(srv.port, assetPath);
      assert.equal(res.statusCode, 200, `Expected 200 for ${assetPath}`);
      const csp = res.headers["content-security-policy"] || "";
      assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
      assert.match(csp, /script-src 'self'/);
    }

    const panelHtml = fs.readFileSync(path.join(__dirname, "public", "panel.html"), "utf8");
    const panelJs = fs.readFileSync(path.join(__dirname, "public", "panel.js"), "utf8");
    const panelCss = fs.readFileSync(path.join(__dirname, "public", "panel.css"), "utf8");

    assert.equal(/\bstyle\s*=/i.test(panelHtml), false, "panel.html must not contain inline style=");
    assert.equal(/\bstyle\s*=|\.style\./i.test(panelJs), false, "panel.js must not contain inline style= or .style.");
    assert.equal(/\bon[a-z]+\s*=/i.test(panelHtml), false, "panel.html must not contain inline event handlers");

    for (const selector of [
      ".filter-bar .search-wrap",
      ".filter-tabs",
      ".filter-chip-icon",
      ".empty-state-actions",
      ".session-info-box",
      ".session-info-row",
      ".field-hint-flush",
    ]) {
      assert.ok(panelCss.includes(selector), `panel.css missing ${selector}`);
    }
  } finally {
    await srv.cleanup();
  }
});

test("V3 Concurrency: host_set_password skips mutation and broadcast if session ends mid-hash", async () => {
  const srv = await startTestServer();
  try {
    const host = await joinAsHost(srv.port, { name: "HOST" });
    const sessionId = host.joined.sessionId;

    const received = [];
    host.ws.on("message", (buf) => {
      try {
        received.push(JSON.parse(buf.toString()));
      } catch {}
    });

    host.ws.send(JSON.stringify({ type: "host_set_password", password: "race-password-123" }));
    host.ws.send(JSON.stringify({ type: "host_end_session" }));

    await new Promise((r) => setTimeout(r, 250));

    assert.equal(srv.instance.sessions.has(sessionId), false);
    const endedIdx = received.findIndex((m) => m.type === "session_ended");
    assert.ok(endedIdx !== -1, "Expected session_ended message");
    const stateAfterEnd = received.slice(endedIdx + 1).filter((m) => m.type === "state");
    assert.equal(stateAfterEnd.length, 0, "No state broadcast should occur after session_ended");

    host.ws.close();
  } finally {
    await srv.cleanup();
  }
});
