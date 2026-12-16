import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GraphServer, codeVersion } from "./agent-graph-server.mjs";

const TEST_TOKEN = "agent-graph-server-integration-test-token";

function pathsInTemporaryDirectory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-graph-server-test-"));
  return {
    root,
    file: path.join(root, "graph.db"),
    outboxRoot: path.join(root, "outbox"),
    transport: path.join(root, "private", "transport.json"),
  };
}

async function runningServer(t, { beforeStart } = {}) {
  const paths = pathsInTemporaryDirectory();
  const server = new GraphServer({
    ...paths,
    host: "127.0.0.1",
    port: 0,
    token: TEST_TOKEN,
  });
  let stopped = false;
  t.after(async () => {
    try {
      if (!stopped) await server.stop();
    } finally {
      fs.rmSync(paths.root, { recursive: true, force: true });
    }
  });
  if (beforeStart) await beforeStart(paths);
  const started = await server.start();
  return {
    server,
    paths,
    started,
    base: server.url(),
    token: TEST_TOKEN,
    async stop() {
      if (!stopped) {
        stopped = true;
        await server.stop();
      }
    },
  };
}

async function request(harness, route, {
  method = "GET",
  auth = true,
  body,
  json,
  headers = {},
} = {}) {
  const requestHeaders = { ...headers };
  if (auth) requestHeaders["X-Agent-Graph-Token"] = harness.token;
  let payload = body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    requestHeaders["Content-Type"] = "application/json";
  }
  const response = await fetch(`${harness.base}${route}`, {
    method,
    headers: requestHeaders,
    body: payload,
  });
  const raw = await response.text();
  let data = raw;
  if (response.headers.get("content-type")?.includes("application/json") && raw) {
    data = JSON.parse(raw);
  }
  return { response, status: response.status, headers: response.headers, body: data, raw };
}

function postEvents(harness, events, extra = {}) {
  return request(harness, "/hook/graph/event", {
    method: "POST",
    json: { schema_version: 1, events, ...extra },
  });
}

function event(agentInstanceId, sourceSeq, kind, occurredAt, payload = {}) {
  return {
    schema_version: 1,
    event_id: `${agentInstanceId}-${sourceSeq}-${kind}`,
    agent_instance_id: agentInstanceId,
    source_seq: sourceSeq,
    occurred_at: occurredAt,
    kind,
    payload: {
      agent_instance_id: agentInstanceId,
      root_trace_id: "trace-root",
      ...payload,
    },
  };
}

function journalFixture() {
  const epoch = Date.now() - 10_000;
  const at = (second) => new Date(epoch + second * 1000).toISOString();
  const events = [
    event("parent", 1, "agent_started", at(0), {
      runtime_type: "pi",
      role: "coordinator",
      label: "Parent agent",
      cwd: "/tmp/integration-fixture",
    }),
    event("parent", 2, "turn_started", at(1)),
    event("parent", 3, "turn_ended", at(2), { stop_reason: "stop" }),
    event("parent", 4, "spawn_requested", at(3), {
      child_instance_id: "child-1",
      spawn_id: "spawn-1",
      label: "Child agent",
      runtime_type: "pi",
      spawner: "test-fixture",
    }),
    event("parent", 5, "mail_sent", at(4), {
      message_id: "message-1",
      from: { agent_instance_id: "parent" },
      to: { agent_instance_id: "child-1" },
      subject: "Integration result",
      message_type: "status",
    }),
    event("child-1", 1, "agent_started", at(5), {
      parent_instance_id: "parent",
      spawn_id: "spawn-1",
      runtime_type: "pi",
      role: "worker",
      label: "Child agent",
    }),
  ];
  return { events, at };
}

async function ingestFixture(harness) {
  const fixture = journalFixture();
  const result = await postEvents(harness, fixture.events);
  assert.equal(result.status, 200);
  assert.equal(result.body.accepted, fixture.events.length);
  return fixture;
}

function sseClient(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async function nextEvent(timeoutMs = 5000) {
    for (;;) {
      const boundary = buffered.indexOf("\n\n");
      if (boundary !== -1) {
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const parsed = { event: "message", data: "" };
        const data = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) parsed.event = line.slice(6).trim();
          if (line.startsWith("data:")) data.push(line.slice(5).trim());
        }
        parsed.data = data.join("\n");
        if (parsed.event !== "message" || parsed.data) return parsed;
      }
      let timer;
      const read = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Timed out waiting for SSE event")), timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (read.done) throw new Error("SSE stream closed before the next event");
      buffered += decoder.decode(read.value, { stream: true });
    }
  };
}

test("health is public while graph APIs require authentication and supported methods", async (t) => {
  const harness = await runningServer(t);

  const health = await request(harness, "/graph/health", { auth: false });
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, {
    ok: true,
    schema_version: 1,
    file: harness.paths.file,
    outbox_root: harness.paths.outboxRoot,
    code: codeVersion(),
    code_current: true,
  });

  const unauthenticatedRead = await request(harness, "/graph/current", { auth: false });
  assert.equal(unauthenticatedRead.status, 401);
  assert.deepEqual(unauthenticatedRead.body, { error: "unauthorized" });
  const unauthenticatedWrite = await postEvents(
    { ...harness, token: "wrong-token" },
    journalFixture().events.slice(0, 1),
  );
  assert.equal(unauthenticatedWrite.status, 401);

  for (const [method, route] of [
    ["GET", "/hook/graph/event"],
    ["PUT", "/hook/graph/event"],
    ["POST", "/graph/current"],
    ["DELETE", "/graph/status"],
  ]) {
    const result = await request(harness, route, { method });
    assert.equal(result.status, 405, `${method} ${route}`);
    assert.deepEqual(result.body, { error: "method not allowed" });
  }
  const missing = await request(harness, "/graph/does-not-exist");
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "not found" });
});

test("authenticated POST ingestion accepts exact duplicates and rejects sequence conflicts", async (t) => {
  const harness = await runningServer(t);
  const first = journalFixture().events[0];

  const accepted = await postEvents(harness, [first]);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.accepted, 1);
  assert.equal(accepted.body.duplicates, 0);
  assert.equal(accepted.body.up_to_seq, 1);
  assert.deepEqual(accepted.body.acknowledgements, { parent: 1 });

  const duplicate = await postEvents(harness, [first]);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.accepted, 0);
  assert.equal(duplicate.body.duplicates, 1);
  assert.equal(duplicate.body.up_to_seq, 1);

  const changed = {
    ...first,
    event_id: "parent-1-conflicting-event",
    payload: { ...first.payload, label: "A conflicting identity" },
  };
  const conflict = await postEvents(harness, [changed]);
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /Conflicting event at parent\/1/);

  const status = await request(harness, "/graph/status");
  assert.equal(status.body.events, 1);
  const current = await request(harness, "/graph/current");
  assert.equal(current.body.nodes.parent.label, "Parent agent");
  assert.equal(current.body.counts.events, 1);
});

test("current and historical graph queries are projections of the same HTTP-ingested journal", async (t) => {
  const harness = await runningServer(t);
  const { at } = await ingestFixture(harness);

  const current = await request(harness, "/graph/current");
  assert.equal(current.status, 200);
  assert.equal(current.body.schema_version, 1);
  assert.equal(current.body.range.at, null);
  assert.equal(current.body.range.is_historical, false);
  assert.deepEqual(current.body.counts, { nodes: 2, edges: 2, events: 6 });
  assert.equal(current.body.nodes.parent.status, "idle");
  assert.equal(current.body.nodes["child-1"].parent_instance_id, "parent");
  assert.deepEqual(current.body.roots, ["parent"]);

  const running = await request(harness, `/graph/at?at=${encodeURIComponent(at(1))}`);
  assert.equal(running.status, 200);
  assert.equal(running.body.range.at, at(1));
  assert.equal(running.body.range.is_historical, true);
  assert.equal(running.body.nodes.parent.status, "running");
  assert.equal(running.body.nodes.parent.turns, 1);
  assert.equal(running.body.nodes["child-1"], undefined);
  assert.equal(running.body.counts.events, 2);

  const beforeAnyEvent = await request(
    harness,
    `/graph/current?at=${encodeURIComponent(at(-1))}`,
  );
  assert.equal(beforeAnyEvent.status, 200);
  assert.equal(beforeAnyEvent.body.counts.events, 0);
  assert.deepEqual(beforeAnyEvent.body.nodes, {});

  const invalid = await request(harness, "/graph/at?at=not-a-time");
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /Invalid at/);
});

test("the page's view, agent detail and timeline are drawn from the same journal", async (t) => {
  const harness = await runningServer(t);
  const { at } = await ingestFixture(harness);
  const full = (await request(harness, "/graph/current")).body;

  // The view drops what the page never draws: the journal beyond its last
  // rows, child edges that repeat spawns, and per-agent detail.
  const view = await request(harness, "/graph/view");
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.counts, full.counts);
  assert.deepEqual(Object.keys(view.body.nodes).sort(), Object.keys(full.nodes).sort());
  assert.deepEqual(view.body.nodes["child-1"], {
    id: "child-1", parent_instance_id: "parent", runtime_type: full.nodes["child-1"].runtime_type,
    label: full.nodes["child-1"].label, role: full.nodes["child-1"].role, status: full.nodes["child-1"].status,
    first_seen_at: full.nodes["child-1"].first_seen_at, last_event_at: full.nodes["child-1"].last_event_at,
  });
  assert.deepEqual(view.body.edges.map((edge) => edge.kind),
    full.edges.filter((edge) => edge.kind !== "child").map((edge) => edge.kind));
  assert.deepEqual(view.body.events.map((event) => event.id), full.events.map((event) => event.id));
  assert.equal(view.body.events[0].payload, undefined);
  assert.equal(view.body.spawns, undefined);

  const past = await request(harness, `/graph/view?at=${encodeURIComponent(at(1))}`);
  assert.equal(past.body.range.is_historical, true);
  assert.deepEqual(Object.keys(past.body.nodes), ["parent"]);

  const detail = await request(harness, "/graph/node?id=child-1");
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.node, full.nodes["child-1"]);
  assert.ok(detail.body.edges.length > 0);
  assert.ok(detail.body.edges.every((edge) => edge.kind !== "child" && (edge.from === "child-1" || edge.to === "child-1")));
  const before = await request(harness, `/graph/node?id=child-1&at=${encodeURIComponent(at(1))}`);
  assert.equal(before.status, 404, "an agent that had not started yet has no detail");

  const timeline = await request(harness, "/graph/timeline?bins=4");
  assert.equal(timeline.status, 200);
  assert.equal(timeline.body.total, full.counts.events);
  assert.equal(timeline.body.earliest, full.range.earliest);
  assert.equal(timeline.body.latest, full.range.latest);
  assert.equal(timeline.body.bins.length, 4);
  assert.equal(timeline.body.bins.reduce((a, b) => a + b, 0), full.counts.events);
  const window = await request(harness, `/graph/timeline?bins=2&start=${encodeURIComponent(at(0))}&end=${encodeURIComponent(at(1))}`);
  assert.equal(window.body.bins.reduce((a, b) => a + b, 0), 2);
  assert.equal((await request(harness, "/graph/timeline?start=not-a-time")).status, 400);

  // Playback and stepping read the graph-changing events alone.
  const changes = await request(harness, "/graph/events?changes=1");
  assert.equal(changes.status, 200);
  assert.equal(changes.body.events.length, timeline.body.changes);
  assert.ok(changes.body.events.every((event) => full.events.some((each) => each.id === event.event_id)));
  const newest = await request(harness, "/graph/events?changes=1&tail=1&limit=1");
  assert.deepEqual(newest.body.events, changes.body.events.slice(-1));
  assert.equal((await request(harness, "/graph/events?changes=1&kind=heartbeat")).status, 400);
});

test("event journal queries support time windows and filters and reject invalid times", async (t) => {
  const harness = await runningServer(t);
  const { at } = await ingestFixture(harness);

  const atResult = await request(harness, `/graph/events?at=${encodeURIComponent(at(1))}`);
  assert.equal(atResult.status, 200);
  assert.equal(atResult.body.events.length, 2);
  assert.deepEqual(atResult.body.events.map((item) => item.kind), ["agent_started", "turn_started"]);
  assert.equal(atResult.body.events[0].event_id, "parent-1-agent_started");
  assert.equal(atResult.body.events[0].schema_version, 1);
  assert.equal(typeof atResult.body.events[0].recorded_at, "string");
  assert.equal(atResult.body.events[0].sequence, undefined);

  const window = new URLSearchParams({ start: at(1), end: at(3) });
  const windowResult = await request(harness, `/graph/events?${window}`);
  assert.equal(windowResult.status, 200);
  assert.deepEqual(
    windowResult.body.events.map((item) => item.kind),
    ["turn_started", "turn_ended", "spawn_requested"],
  );

  const filtered = new URLSearchParams({ kind: "agent_started", agent: "child-1", limit: "1" });
  const filteredResult = await request(harness, `/graph/events?${filtered}`);
  assert.equal(filteredResult.status, 200);
  assert.equal(filteredResult.body.events.length, 1);
  assert.equal(filteredResult.body.events[0].agent_instance_id, "child-1");

  // The timeline asks for the newest window, oldest first, not the oldest one.
  const all = (await request(harness, "/graph/events")).body.events;
  const tail = await request(harness, "/graph/events?limit=2&tail=1");
  assert.deepEqual(tail.body.events.map((item) => item.event_id),
    all.slice(-2).map((item) => item.event_id));
  const head = await request(harness, "/graph/events?limit=2");
  assert.deepEqual(head.body.events.map((item) => item.event_id),
    all.slice(0, 2).map((item) => item.event_id));

  for (const parameter of ["at", "start", "end"]) {
    const invalid = await request(harness, `/graph/events?${parameter}=definitely-invalid`);
    assert.equal(invalid.status, 400, parameter);
    assert.deepEqual(invalid.body, { error: "invalid time" });
  }
});

test("materialized instances and edges, text rendering, and status reflect ingestion", async (t) => {
  const harness = await runningServer(t);
  await ingestFixture(harness);

  // Fetch all views before checking the projection so a materialization defect
  // does not prevent the independently generated text and status checks.
  const instances = await request(harness, "/graph/instances");
  const spawnEdges = await request(harness, "/graph/edges?kind=spawn");
  const messageEdges = await request(harness, "/graph/edges?kind=message");
  assert.equal(instances.status, 200);
  assert.equal(spawnEdges.status, 200);
  assert.equal(messageEdges.status, 200);

  const text = await request(harness, "/graph/text");
  assert.equal(text.status, 200);
  assert.match(text.body.text, /^Agent graph — current — 2 nodes, 2 relationships\n/);
  assert.match(text.body.text, /Parent agent \[idle\] pi parent/);
  assert.match(text.body.text, /└─ Child agent \[idle\] pi child-1/);
  assert.match(text.body.text, /Other relationships:\n  message parent → child-1 \[unread\] Integration result/);

  const status = await request(harness, "/graph/status");
  assert.equal(status.status, 200);
  assert.equal(status.body.pid, process.pid);
  assert.equal(status.body.database, harness.paths.file);
  assert.equal(status.body.revision, 1);
  assert.equal(status.body.events, 6);
  assert.equal(status.body.ingest_errors, 0);
  assert.equal(typeof status.body.started_at, "string");
  assert.deepEqual(status.body.last_scan, { accepted: 0, duplicates: 0, errors: [] });

  const materialized = {
    instances: instances.body.data.map((item) => ({
      id: item.id,
      parent_instance_id: item.parent_instance_id,
      root_trace_id: item.root_trace_id,
      runtime_type: item.runtime_type,
      label: item.label,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    spawn_edges: spawnEdges.body.data.map((item) => ({ id: item.id, from: item.from, to: item.to })),
    message_edges: messageEdges.body.data.map((item) => ({ subject: item.subject, status: item.status })),
    status_instances: status.body.instances,
  };
  assert.deepEqual(materialized, {
    instances: [
      {
        id: "child-1",
        parent_instance_id: "parent",
        root_trace_id: "trace-root",
        runtime_type: "pi",
        label: "Child agent",
      },
      {
        id: "parent",
        parent_instance_id: null,
        root_trace_id: "trace-root",
        runtime_type: "pi",
        label: "Parent agent",
      },
    ],
    spawn_edges: [{ id: "spawn-1", from: "parent", to: "child-1" }],
    message_edges: [{ subject: "Integration result", status: "unread" }],
    status_instances: 2,
  });
});

test("malformed, oversized, and invalid request envelopes are rejected without ingestion", async (t) => {
  const harness = await runningServer(t);
  const valid = journalFixture().events[0];

  const malformed = await request(harness, "/hook/graph/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"schema_version":1,"events":[',
  });
  assert.equal(malformed.status, 400);

  const oversizedBody = JSON.stringify({
    schema_version: 1,
    events: [valid],
    padding: "x".repeat(2_000_100),
  });
  assert.ok(Buffer.byteLength(oversizedBody) > 2_000_000);
  const oversized = await request(harness, "/hook/graph/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: oversizedBody,
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.body, { error: "request too large" });

  for (const events of [undefined, [], "not-an-array", Array.from({ length: 1001 }, () => valid)]) {
    const invalid = await request(harness, "/hook/graph/event", {
      method: "POST",
      json: { schema_version: 1, events },
    });
    assert.equal(invalid.status, 422);
    assert.deepEqual(invalid.body, { error: "events must contain 1..1000 objects" });
  }

  const unsupported = await postEvents(harness, [valid], { schema_version: 2 });
  assert.equal(unsupported.status, 422);
  assert.deepEqual(unsupported.body, { error: "unsupported schema_version" });

  const status = await request(harness, "/graph/status");
  assert.equal(status.body.events, 0);
  assert.equal(status.body.instances, 0);
});

test("static graph UI has a restrictive CSP and never embeds the bearer token in app JS", async (t) => {
  const harness = await runningServer(t);

  const denied = await request(harness, "/graph", { auth: false });
  assert.equal(denied.status, 401);
  assert.equal(denied.raw.includes(harness.token), false);
  assert.match(denied.raw, /M-x bp\/agent-graph-view/, "the 401 page says how to sign in");
  const html = await request(harness, "/graph");
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type"), /^text\/html; charset=utf-8/);
  const csp = html.headers.get("content-security-policy");
  assert.equal(
    csp,
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  assert.match(html.raw, /<meta name="agent-graph-token" content="[^"]+">/);
  assert.ok(html.raw.includes(harness.token));
  assert.equal(html.raw.includes("__GRAPH_TOKEN__"), false);

  const javascript = await request(harness, "/graph/app.js", { auth: false });
  assert.equal(javascript.status, 200);
  assert.match(javascript.headers.get("content-type"), /^text\/javascript; charset=utf-8/);
  assert.equal(javascript.raw.includes(harness.token), false);
  assert.doesNotMatch(javascript.raw, /EventSource\([^\n]*(token|access_token)/i);
  assert.match(javascript.raw, /fetchJson\("\/graph\/session"\)/);

  const stylesheet = await request(harness, "/graph/app.css", { auth: false });
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get("content-type"), /^text\/css; charset=utf-8/);
  assert.equal(stylesheet.raw.includes(harness.token), false);
});

test("an authenticated session cookie opens SSE and receives ready and graph revisions", async (t) => {
  const harness = await runningServer(t);

  const denied = await request(harness, "/graph/subscribe", { auth: false });
  assert.equal(denied.status, 401);

  const session = await request(harness, "/graph/session");
  assert.equal(session.status, 200);
  assert.deepEqual(session.body, { ok: true });
  const setCookie = session.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, /Path=\/graph/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";", 1)[0];
  assert.ok(cookie.startsWith("agent_graph_session="));

  const controller = new AbortController();
  t.after(() => controller.abort());
  const streamResponse = await fetch(`${harness.base}/graph/subscribe`, {
    headers: { Cookie: cookie },
    signal: controller.signal,
  });
  assert.equal(streamResponse.status, 200);
  assert.match(streamResponse.headers.get("content-type"), /^text\/event-stream/);
  assert.equal(streamResponse.headers.get("x-accel-buffering"), "no");
  const nextEvent = sseClient(streamResponse);

  const ready = await nextEvent();
  assert.equal(ready.event, "ready");
  assert.deepEqual(JSON.parse(ready.data), { revision: 0 });

  const changed = nextEvent();
  const fixture = journalFixture();
  const posted = await postEvents(harness, fixture.events.slice(0, 1));
  assert.equal(posted.status, 200);
  const graph = await changed;
  assert.equal(graph.event, "graph");
  assert.deepEqual(JSON.parse(graph.data), { revision: 1 });

  controller.abort();
});

test("startup recovers durable events from a closed agent outbox and shutdown preserves them", async (t) => {
  const paths = pathsInTemporaryDirectory();
  let active = null;
  t.after(async () => {
    try {
      if (active) await active.stop();
    } finally {
      fs.rmSync(paths.root, { recursive: true, force: true });
    }
  });

  const fixture = journalFixture();
  const closedAgentEvents = [
    fixture.events[0],
    event("parent", 2, "invocation_ended", fixture.at(1), { reason: "process-exited" }),
  ];
  const agentOutbox = path.join(paths.outboxRoot, "parent");
  fs.mkdirSync(agentOutbox, { recursive: true });
  const durableJournal = path.join(agentOutbox, "events.jsonl");
  fs.writeFileSync(
    durableJournal,
    `${closedAgentEvents.map((item) => JSON.stringify(item)).join("\n")}\n`,
  );
  assert.equal(fs.existsSync(path.join(agentOutbox, "ack.json")), false);

  active = new GraphServer({ ...paths, host: "127.0.0.1", port: 0, token: TEST_TOKEN });
  const firstStart = await active.start();
  assert.equal(firstStart.accepted, 2);
  assert.equal(firstStart.duplicates, 0);
  const harness = { base: active.url(), token: TEST_TOKEN };
  const current = await request(harness, "/graph/current");
  assert.equal(current.body.counts.events, 2);
  assert.equal(current.body.nodes.parent.status, "stopped");
  assert.equal(current.body.nodes.parent.exit_reason, "process-exited");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentOutbox, "ack.json"), "utf8")).up_to_seq, 2);
  assert.ok(fs.readFileSync(durableJournal, "utf8").includes("process-exited"));

  await active.stop();
  active = null;
  assert.equal(fs.existsSync(paths.file), true);
  assert.ok(fs.readFileSync(durableJournal, "utf8").includes("process-exited"));

  active = new GraphServer({ ...paths, host: "127.0.0.1", port: 0, token: TEST_TOKEN });
  const secondStart = await active.start();
  assert.equal(secondStart.accepted, 0);
  assert.equal(secondStart.duplicates, 0);
  const restarted = { base: active.url(), token: TEST_TOKEN };
  const status = await request(restarted, "/graph/status");
  assert.equal(status.body.events, 2);
  assert.equal(status.body.instances, 1);
});

test("a restarted collector reuses only a private, well-formed previous token", async (t) => {
  const { previousToken } = await import("./agent-graph-server.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-graph-token-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "transport.json");
  const token = "a".repeat(64);
  assert.equal(previousToken(file), null, "no transport yet");
  fs.writeFileSync(file, JSON.stringify({ token }), { mode: 0o600 });
  assert.equal(previousToken(file), token);
  fs.chmodSync(file, 0o644);
  assert.equal(previousToken(file), null, "a file others can read is not trusted");
  fs.writeFileSync(file, JSON.stringify({ token: "short" }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  assert.equal(previousToken(file), null, "a malformed token is not reused");
});
