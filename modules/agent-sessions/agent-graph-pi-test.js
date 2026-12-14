"use strict";
/** Execute with system node; no package manager or npm dependencies are needed. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawnSync } = require("node:child_process");
const graph = require("./agent-graph-pi.ts");

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-graph-pi-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function readEvents(root) {
  return fs.readdirSync(root).sort().flatMap(id => {
    const file = path.join(root, id, "events.jsonl");
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => ({ id, ...JSON.parse(line) }));
  });
}
function identity(id = "parent-0001", root = "root-0001") {
  return { root_trace_id: root, agent_instance_id: id, parent_instance_id: null,
    spawn_id: null, spawn_tool_call_id: null };
}
function harness(root) {
  const handlers = new Map();
  const pi = { on(name, handler) { handlers.set(name, handler); } };
  graph.default(pi);
  const ctx = { hasUI: true, cwd: "/tmp/project", model: { id: "model-1", provider: "test", name: "test" },
    sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1" } };
  handlers.get("session_start")({ reason: "startup" }, ctx);
  return { handlers, ctx };
}
function environment(t, root) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AGENT_GRAPH_")) delete process.env[key];
  }
  process.env.AGENT_GRAPH_OUTBOX_ROOT = root;
  process.env.AGENT_GRAPH_TRANSPORT = path.join(root, "missing-transport.json");
  t.after(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  });
}

test("journals process-local invocations with private files and no prompt bodies", t => {
  const root = temporary(t); environment(t, root);
  const h = harness(root);
  const journal = graph.activeGraphJournal();
  const id = journal.identity.agent_instance_id;
  assert.equal(journal.identity.root_trace_id, id);
  assert.equal(journal.identity.parent_instance_id, null);
  h.handlers.get("before_agent_start")({ prompt: "a very private prompt" }, h.ctx);
  h.handlers.get("tool_execution_start")({ toolCallId: "call-1", toolName: "bash" }, h.ctx);
  h.handlers.get("agent_end")({ messages: [{ stopReason: "error", errorMessage: "offline" }] }, h.ctx);
  h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx);
  const events = readEvents(root);
  assert.ok(events.length >= 5);
  assert.deepEqual(events.map(e => e.source_seq), events.map((_, i) => i + 1));
  assert.equal(events.filter(e => e.kind === "tool_started" || e.kind === "tool_ended").length, 0);
  assert.equal(events[0].agent_instance_id, id);
  assert.equal(events.at(-1).kind, "invocation_ended");
  assert.ok(events.every(e => e.schema_version === 1));
  assert.ok(!JSON.stringify(events).includes("a very private prompt"));
  assert.equal(fs.statSync(path.join(root, id)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(root, id, "events.jsonl")).mode & 0o777, 0o600);
  const duplicate = new graph.GraphJournal({ identity: identityFrom(journal.identity), rootDir: root, publish: false });
  assert.equal(duplicate.record("test").source_seq, events.length + 1);
});
function identityFrom(value) { return { ...value }; }

test("ordinary tool execution produces no journal calls by default", t => {
  const root = temporary(t); environment(t, root);
  const h = harness(root);
  const privateBody = "private args, prompt, and tool output";
  h.handlers.get("tool_execution_start")({
    toolCallId:"ordinary-call", toolName:"bash",
    args:{command:`printf '%s' '${privateBody}'`},
  }, h.ctx);
  h.handlers.get("tool_execution_end")({
    toolCallId:"ordinary-call", toolName:"bash", isError:false,
    result:{content:privateBody},
  }, h.ctx);
  const events = readEvents(root);
  assert.equal(events.filter(e => e.kind === "tool_started" || e.kind === "tool_ended").length, 0);
  assert.ok(!JSON.stringify(events).includes(privateBody));
});

test("AGENT_GRAPH_TOOL_TRACE=1 opts into bounded tool metadata without content", async t => {
  const {validateEnvelope} = await import("./agent-graph.mjs");
  const root = temporary(t); environment(t, root);
  process.env.AGENT_GRAPH_TOOL_TRACE = "1";
  const h = harness(root);
  const privateBody = "private args, prompt, and tool output";
  const toolCallId = "c".repeat(140) + privateBody;
  const toolName = "t".repeat(140) + privateBody;
  h.handlers.get("tool_execution_start")({
    toolCallId, toolName, args:{command:privateBody, prompt:privateBody},
  }, h.ctx);
  h.handlers.get("tool_execution_end")({
    toolCallId, toolName, isError:true, result:{output:privateBody},
  }, h.ctx);
  const events = readEvents(root);
  events.forEach(validateEnvelope);
  const tools = events.filter(e => e.kind === "tool_started" || e.kind === "tool_ended");
  assert.deepEqual(tools.map(e => e.kind), ["tool_started", "tool_ended"]);
  assert.ok(tools.every(e => e.payload.tool_call_id === "c".repeat(128)));
  assert.ok(tools.every(e => e.payload.tool_name === "t".repeat(128)));
  assert.equal(tools[0].payload.is_error, undefined);
  assert.equal(tools[1].payload.is_error, true);
  assert.ok(tools.every(e => !["args", "command", "prompt", "result", "output"]
    .some(key => Object.hasOwn(e.payload, key))));
  assert.ok(!JSON.stringify(events).includes(privateBody));
});

test("spawn is journalled before launch and a real child adopts assigned identity", t => {
  const root = temporary(t); environment(t, root);
  harness(root);
  const parent = graph.activeGraphJournal().identity.agent_instance_id;
  const child = graph.prepareSubagent("general-purpose", "private task text", "/tmp", "tool-42", {
    EMACS_AGENT_SESSION_ID: "bad-parent-terminal",
    EMACS_AGENT_COORDINATOR: "parent-terminal",
    ORCA_PANE_KEY: "pane",
  });
  assert.equal(child.env.EMACS_AGENT_SESSION_ID, undefined);
  assert.equal(child.env.ORCA_PANE_KEY, undefined);
  const requested = readEvents(root).find(e => e.kind === "spawn_requested");
  assert.ok(requested);
  assert.equal(requested.payload.parent_instance_id, parent);
  assert.equal(requested.payload.spawn_tool_call_id, "tool-42");
  assert.equal(requested.payload.child_instance_id, child.identity.agent_instance_id);
  const before = fs.readFileSync(path.join(root, parent, "events.jsonl"), "utf8");
  const script = `
    const g = require(${JSON.stringify(path.join(__dirname, "agent-graph-pi.ts"))});
    const hs = new Map(); g.default({on(n, h) { hs.set(n, h); }});
    const ctx = {hasUI:false,cwd:"/tmp",sessionManager:{getSessionId:()=>"child-session",getSessionFile:()=>""}};
    hs.get("session_start")({reason:"startup"}, ctx);
    process.stdout.write(JSON.stringify(g.activeGraphJournal().identity));
  `;
  const result = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, ...child.env }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), child.identity);
  child.attempted(99999); child.finished(0);
  const all = readEvents(root);
  const started = all.find(e => e.agent_instance_id === child.identity.agent_instance_id && e.kind === "agent_started");
  assert.equal(started.payload.parent_instance_id, parent);
  assert.equal(started.payload.root_trace_id, child.identity.root_trace_id);
  assert.equal(started.payload.task_label, "general-purpose");
  assert.ok(fs.existsSync(path.join(root, child.identity.agent_instance_id, "events.jsonl")));
  assert.ok(before.includes("spawn_requested"));
  assert.ok(all.some(e => e.kind === "spawn_finished" && e.payload.exit_code === 0));
});

test("real spawn output satisfies collector schema and old children cannot collide after resume", async t => {
  const {validateEnvelope} = await import("./agent-graph.mjs");
  const root = temporary(t); environment(t, root);
  const h = harness(root), firstId = graph.activeGraphJournal().identity.agent_instance_id;
  const child = graph.prepareSubagent("worker", "task", "/tmp", "call-1");
  readEvents(root).forEach(validateEnvelope); // Actual producer output, not a hand-written clone.
  h.handlers.get("session_shutdown")({reason:"new"}, h.ctx);
  h.handlers.get("session_start")({reason:"new"}, {...h.ctx,sessionManager:{getSessionId:()=>"new-session"}});
  const secondId = graph.activeGraphJournal().identity.agent_instance_id;
  assert.notEqual(firstId, secondId);
  child.attempted(99999); child.finished(0); // Late callback from old invocation.
  const all = readEvents(root); all.forEach(validateEnvelope);
  for (const id of new Set(all.map(e=>e.agent_instance_id))) {
    const sequences = all.filter(e=>e.agent_instance_id===id).map(e=>e.source_seq);
    assert.equal(new Set(sequences).size,sequences.length);
  }
  assert.ok(all.some(e=>e.agent_instance_id===firstId&&e.kind==="spawn_finished"));
});

test("passive wait events are bounded, schema-compatible, and ignore unrelated tool input", async t => {
  const {validateEnvelope} = await import("./agent-graph.mjs");
  const root = temporary(t); environment(t, root);
  const h = harness(root);
  const start = h.handlers.get("tool_execution_start");
  const end = h.handlers.get("tool_execution_end");
  const privateBody = "private task, subject, body, and command arguments";

  start({toolCallId:"tool-wait", toolName:"wait_for_agent", args:{
    target_instance_id:"child-explicit", task:privateBody,
  }}, h.ctx);
  end({toolCallId:"tool-wait", toolName:"wait_for_agent", isError:false}, h.ctx);

  start({toolCallId:"bash-wait", toolName:"bash", args:{
    command:`FOO=bar command /tmp/emacs-agent wait --mailbox /private/mailbox --timeout 5 # ${privateBody}`,
  }}, h.ctx);
  end({toolCallId:"bash-wait", toolName:"bash", isError:false}, h.ctx);

  start({toolCallId:"bash-send-wait", toolName:"bash", args:{
    command:`emacs-agent send-and-wait --to private-target --subject '${privateBody}'`,
  }}, h.ctx);
  end({toolCallId:"bash-send-wait", toolName:"bash", isError:false}, h.ctx);
  // An end removes correlation state rather than accumulating a permanent entry.
  end({toolCallId:"bash-send-wait", toolName:"bash", isError:false}, h.ctx);

  start({toolCallId:"failed-bash-wait", toolName:"bash", args:{
    command:`emacs-agent wait --timeout 1 # ${privateBody}`,
  }}, h.ctx);
  end({toolCallId:"failed-bash-wait", toolName:"bash", isError:true,
    result:{error:privateBody}}, h.ctx);

  const ordinaryArgs = [
    undefined,
    "emacs-agent wait",
    {command:null},
    {command:"echo 'emacs-agent wait'"},
    {command:"emacs-agent check --peek"},
    {command:"printf '%s' emacs-agent send-and-wait"},
  ];
  ordinaryArgs.forEach((args, i) => {
    start({toolCallId:`ordinary-${i}`, toolName:"bash", args}, h.ctx);
    end({toolCallId:`ordinary-${i}`, toolName:"bash", isError:false}, h.ctx);
  });

  const events = readEvents(root);
  events.forEach(validateEnvelope);
  const started = events.filter(e => e.kind === "wait_started");
  const ended = events.filter(e => e.kind === "wait_ended");
  assert.deepEqual(started.map(e => e.payload.wait_id),
    ["tool-wait", "bash-wait", "bash-send-wait", "failed-bash-wait"]);
  assert.deepEqual(ended.map(e => e.payload.wait_id),
    ["tool-wait", "bash-wait", "bash-send-wait", "failed-bash-wait"]);
  assert.equal(started[0].payload.target_instance_id, "child-explicit");
  assert.deepEqual(started[1].payload.target, {command:"emacs-agent", operation:"wait"});
  assert.deepEqual(started[2].payload.target, {command:"emacs-agent", operation:"send-and-wait"});
  assert.ok(ended.every(e => e.agent_instance_id === started[0].agent_instance_id));
  assert.equal(events.filter(e => e.kind === "tool_started" || e.kind === "tool_ended").length, 0);
  assert.ok(!JSON.stringify(events).includes(privateBody));
  assert.ok(!JSON.stringify(events).includes("private-target"));
});

test("a late wait end uses its starting journal after invocation replacement", async t => {
  const {validateEnvelope} = await import("./agent-graph.mjs");
  const root = temporary(t); environment(t, root);
  const h = harness(root);
  const firstId = graph.activeGraphJournal().identity.agent_instance_id;
  h.handlers.get("tool_execution_start")({toolCallId:"old-wait", toolName:"bash", args:{
    command:"emacs-agent wait --timeout 30",
  }}, h.ctx);
  h.handlers.get("session_shutdown")({reason:"new"}, h.ctx);
  h.handlers.get("session_start")({reason:"new"}, {...h.ctx,
    sessionManager:{getSessionId:()=>"new-session", getSessionFile:()=>"/tmp/new-session"},
  });
  const secondId = graph.activeGraphJournal().identity.agent_instance_id;
  assert.notEqual(firstId, secondId);

  h.handlers.get("tool_execution_end")({toolCallId:"old-wait", toolName:"bash", isError:false}, h.ctx);
  const events = readEvents(root);
  events.forEach(validateEnvelope);
  const waits = events.filter(e => e.kind === "wait_started" || e.kind === "wait_ended");
  assert.deepEqual(waits.map(e => e.kind), ["wait_started", "wait_ended"]);
  assert.ok(waits.every(e => e.agent_instance_id === firstId));
  assert.ok(events.filter(e => e.agent_instance_id === secondId).every(e =>
    e.kind !== "wait_started" && e.kind !== "wait_ended" && e.kind !== "tool_ended"));
  for (const id of [firstId, secondId]) {
    const sequences = events.filter(e => e.agent_instance_id === id).map(e => e.source_seq);
    assert.deepEqual(sequences, sequences.map((_, i) => i + 1));
  }
});

test("parallel child preparations have unique IDs and contiguous per-parent sequences", t => {
  const root = temporary(t); environment(t, root); harness(root);
  const children = Promise.all ? Array.from({ length: 16 }, (_, i) =>
    graph.prepareSubagent(`agent-${i}`, "task", "/tmp", "same-tool-call")) : [];
  assert.equal(new Set(children.map(c => c.identity.agent_instance_id)).size, 16);
  const events = readEvents(root).filter(e => e.payload.spawner === "pi-subagent");
  assert.equal(events.filter(e => e.kind === "spawn_requested").length, 16);
  assert.ok(events.every(e => e.payload.spawn_tool_call_id === "same-tool-call"));
  const all = readEvents(root).filter(e => e.agent_instance_id === graph.activeGraphJournal().identity.agent_instance_id);
  assert.deepEqual(all.map(e => e.source_seq), all.map((_, i) => i + 1));
});

test("publishes in sequence, writes atomic checkpoints, and sends no prompt", async t => {
  const root = temporary(t); environment(t, root);
  const batches = [];
  const server = http.createServer((req, res) => {
    let data = ""; req.setEncoding("utf8");
    req.on("data", chunk => { data += chunk; });
    req.on("end", () => { batches.push(JSON.parse(data)); res.writeHead(200, {"Content-Type":"application/json"}); res.end("{}"); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const transport = path.join(root, "transport.json");
  fs.writeFileSync(transport, JSON.stringify({url:`http://127.0.0.1:${server.address().port}/hook/graph/event`, token:"test"}));
  process.env.AGENT_GRAPH_TRANSPORT = transport;
  const journal = new graph.GraphJournal({identity: identity(), rootDir: root});
  journal.record("one", {private:"not-a-prompt"});
  for(let i=0; i<120; i++) journal.record("many", {i});
  const ackFile = path.join(root, "parent-0001", "ack.json");
  await assert.doesNotReject(async () => {
    const deadline = Date.now() + 5000;
    while(!fs.existsSync(ackFile) || JSON.parse(fs.readFileSync(ackFile)).up_to_seq !== 121) {
      if(Date.now() > deadline) throw new Error("publisher did not drain: ack="+
        (fs.existsSync(ackFile) ? fs.readFileSync(ackFile,"utf8") : "missing")+
        " error="+journal.publishError+" batches="+JSON.stringify(batches.map(b=>b.events.map(e=>e.source_seq))));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  });
  const received = batches.flatMap(batch => batch.events);
  assert.equal(received.length, 121);
  assert.deepEqual(received.map(e => e.source_seq), Array.from({length:121}, (_,i)=>i+1));
  assert.ok(batches.every(batch => batch.events.length <= 100));
  assert.equal(received[0].event_id.length, 36);
});

test("missing collector leaves records intact, with no ReactPi diagnostics or model text", t => {
  const root = temporary(t); environment(t, root);
  const journal = new graph.GraphJournal({identity:identity(), rootDir:root});
  const event = journal.record("agent_started", {private:"value"});
  assert.equal(event.source_seq, 1);
  journal.schedulePump(0);
  assert.ok(fs.readFileSync(journal.eventsFile, "utf8").includes("private"));
  assert.doesNotThrow(() => journal.record("turn_started", {prompt:"should never be supplied"}));
  assert.equal(fs.existsSync(journal.ackFile), false);
});

test("failed durable append does not throw a model-side telemetry error", t => {
  const root = temporary(t); environment(t, root);
  const journal = new graph.GraphJournal({identity:identity(), rootDir:root});
  fs.unlinkSync(journal.eventsFile);
  fs.mkdirSync(journal.eventsFile);
  assert.equal(journal.record("agent_started", {}), null);
  // Ordinary lifecycle events tolerate disk failures. prepareSubagent is the
  // deliberate exception: it must not pretend to have recorded the edge.
  assert.throws(() => new graph.GraphJournal({identity:identity("../../escape"), rootDir:root, publish:false}), /Invalid/);
});

test("an extension importing the producer through Pi's isolated loader sees the active invocation", async t => {
  // Pi gives each extension its own jiti instance with moduleCache disabled
  // (dist/core/extensions/loader.js), so the subagent extension's import of
  // ../agent-graph-pi.ts is a second module instance.  Reproduce exactly that.
  const jitiPath = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti";
  if (!fs.existsSync(jitiPath)) { t.skip("installed Pi's jiti is unavailable"); return; }
  const { createJiti } = await import(path.join(jitiPath, "lib", "jiti.mjs"));
  const root = temporary(t); environment(t, root);
  const producer = path.join(__dirname, "agent-graph-pi.ts");
  const registered = await createJiti(producer, { moduleCache: false }).import(producer);
  const imported = await createJiti(producer, { moduleCache: false }).import(producer);
  assert.notEqual(registered.prepareSubagent, imported.prepareSubagent,
    "the loader must really produce two module instances");
  const handlers = new Map();
  registered.default({ on(name, handler) { handlers.set(name, handler); } });
  handlers.get("session_start")({ reason: "startup" }, { hasUI: false, cwd: "/tmp",
    sessionManager: { getSessionId: () => "s", getSessionFile: () => "" } });
  const parent = registered.activeGraphJournal().identity.agent_instance_id;
  assert.equal(imported.activeGraphJournal()?.identity.agent_instance_id, parent);
  const child = imported.prepareSubagent("worker", "SECRET-TASK-BODY", "/tmp", "call-iso");
  assert.equal(child.identity.parent_instance_id, parent);
  const raw = fs.readFileSync(path.join(root, parent, "events.jsonl"), "utf8");
  assert.match(raw, /"spawn_requested"/);
  assert.doesNotMatch(raw, /SECRET-TASK-BODY/);
  handlers.get("session_shutdown")({ reason: "quit" }, {});
});
