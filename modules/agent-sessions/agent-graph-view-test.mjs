import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { GraphServer } from "./agent-graph-server.mjs";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT = "/tmp/agent-graph-preview.png";
const DUMP = "/tmp/agent-graph-preview-dom.html";
const TOKEN = "agent-graph-real-browser-test-token";
const HOSTILE = "<script>alert(1)</script>";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function graphEvent(id, seq, kind, at, payload = {}) {
  return {
    schema_version: 1,
    event_id: `browser-${id}-${seq}-${kind}`,
    agent_instance_id: id,
    source_seq: seq,
    occurred_at: at,
    kind,
    payload: {
      agent_instance_id: id,
      root_trace_id: "browser-trace",
      ...payload,
    },
  };
}

/** Real journal records: two explicit spawns, one mail and one wait edge. */
function fixture() {
  const epoch = Date.now() - 30_000;
  const at = (second) => new Date(epoch + second * 1000).toISOString();
  const events = [
    graphEvent("parent-browser", 1, "agent_started", at(0), {
      runtime_type: "pi",
      role: "coordinator",
      label: HOSTILE,
      cwd: "/remote/root/coordinator",
    }),
    graphEvent("parent-browser", 2, "spawn_requested", at(1), {
      child_instance_id: "child-one-browser",
      spawn_id: "browser-spawn-one",
      label: "First child",
      runtime_type: "pi",
      cwd: "/remote/root/first-child",
      spawner: "browser-test-fixture",
    }),
    graphEvent("child-one-browser", 1, "agent_started", at(2), {
      parent_instance_id: "parent-browser",
      spawn_id: "browser-spawn-one",
      runtime_type: "pi",
      role: "worker",
      label: "First child",
      cwd: "/remote/root/first-child",
    }),
    graphEvent("parent-browser", 3, "spawn_requested", at(3), {
      child_instance_id: "child-two-browser",
      spawn_id: "browser-spawn-two",
      label: "Second child",
      runtime_type: "pi",
      cwd: "/remote/root/second-child",
      spawner: "browser-test-fixture",
    }),
    graphEvent("child-two-browser", 1, "agent_started", at(4), {
      parent_instance_id: "parent-browser",
      spawn_id: "browser-spawn-two",
      runtime_type: "pi",
      role: "worker",
      label: "Second child",
      cwd: "/remote/root/second-child",
    }),
    graphEvent("parent-browser", 4, "mail_sent", at(5), {
      message_id: "browser-message-one",
      from: { agent_instance_id: "parent-browser" },
      to: { agent_instance_id: "child-one-browser" },
      subject: "A distinct communication edge",
      message_type: "status",
    }),
    graphEvent("parent-browser", 5, "wait_started", at(6), {
      wait_id: "browser-wait-one",
      target_instance_id: "child-two-browser",
      target: { kind: "agent", key: "child-two-browser" },
    }),
  ];
  return { events, at };
}

async function stopOwnedChrome(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // This is the exact PID returned by spawn; never signal a process group or
  // another Chrome instance. A hung owned process is retried with SIGKILL.
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((resolve) => child.once("exit", () => resolve(true))),
    delay(4_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

function launchChrome(args, label) {
  const child = spawn(CHROME, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-32_768);
  });
  return {
    child,
    stdout: () => stdout,
    stderr: () => `${label}: ${stderr}`,
  };
}

class Devtools {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) || []) {
        listener(message.params);
      }
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("DevTools WebSocket failed")), { once: true });
    });
    return new Devtools(socket);
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out in DevTools ${method}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Browser evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
    }
    return result.result.value;
  }

  async waitFor(expression, description, timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(`Boolean(${expression})`)) return;
      } catch (error) {
        lastError = error;
      }
      await delay(100);
    }
    let debug = "";
    try {
      debug = JSON.stringify(await this.evaluate(`({
        url: location.href,
        title: document.title,
        warning: document.getElementById('warning')?.textContent,
        summary: document.getElementById('summary')?.textContent,
        body: document.body?.innerText.slice(0, 500),
        nodes: document.querySelectorAll('.agent-node').length,
        links: document.querySelectorAll('.graph-link').length,
      })`));
    } catch (error) { debug = String(error); }
    throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError}` : ""}. Browser: ${debug}`);
  }

  close() {
    this.socket.close();
  }
}

async function startInteractiveChrome(profile, url) {
  const chrome = launchChrome([
    "--headless=new",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-renderer-backgrounding",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--window-size=1500,1000",
    "about:blank",
  ], "Interactive Chrome");
  let devtools;
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    const deadline = Date.now() + 12_000;
    for (;;) {
      if (fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n")) break;
      if (chrome.child.exitCode !== null) throw new Error(chrome.stderr());
      if (Date.now() > deadline) throw new Error(`Chrome did not expose DevTools: ${chrome.stderr()}`);
      await delay(100);
    }
    const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
    const targetResponse = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
      method: "PUT",
    });
    assert.equal(targetResponse.status, 200);
    const target = await targetResponse.json();
    devtools = await Devtools.connect(target.webSocketDebuggerUrl);
    return { chrome, devtools };
  } catch (error) {
    devtools?.close();
    await stopOwnedChrome(chrome.child);
    throw error;
  }
}

async function captureArtifacts(devtools) {
  // The one-shot Chrome dump has a macOS/rendering-lifecycle hang under this
  // machine's OS version. Capture from the SAME verified interactive Chrome
  // and stop only its direct child; never start a redundant updater/browser.
  const png = await devtools.send("Page.captureScreenshot", {
    format: "png", fromSurface: true, captureBeyondViewport: false,
  });
  fs.writeFileSync(SCREENSHOT, Buffer.from(png.data, "base64"));
  assert.ok(fs.statSync(SCREENSHOT).size > 1_000, "Chrome did not render a real screenshot");
  const dumped = await devtools.evaluate("document.documentElement.outerHTML");
  fs.writeFileSync(DUMP, dumped);
  return dumped;
}

function nearestNode(point, nodes) {
  let winner = null;
  for (const node of nodes) {
    const distance = Math.hypot(point.x - node.x, point.y - node.y);
    if (!winner || distance < winner.distance) winner = { id: node.id, distance };
  }
  return winner;
}

test("real Chrome renders and replays the three-agent SVG graph safely", { timeout: 90_000 }, async (t) => {
  assert.ok(fs.existsSync(CHROME), `Required Chrome binary is missing: ${CHROME}`);
  const appSource = fs.readFileSync(new URL("./graph-view/agent-graph-view.js", import.meta.url), "utf8");
  assert.match(appSource, /agent-node/, "The SVG UI implementation is not present yet");
  assert.match(appSource, /graph-link/, "The SVG edge implementation is not present yet");
  assert.doesNotMatch(appSource, /\beval\s*\(|new\s+Function\s*\(/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-graph-view-test-"));
  const interactiveProfile = path.join(root, "interactive-chrome");
  const server = new GraphServer({
    file: path.join(root, "graph.db"),
    outboxRoot: path.join(root, "outbox"),
    transport: path.join(root, "private", "transport.json"),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
  });
  let interactive;
  t.after(async () => {
    interactive?.devtools.close();
    await stopOwnedChrome(interactive?.chrome.child);
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await server.start();
  const journal = fixture();
  // Deliberately ingest fixture records directly. Do not put synthetic files in
  // this machine's real ~/.pi outbox (or rewrite remote-root event paths).
  const ingestion = server.store.ingest(journal.events);
  assert.equal(ingestion.accepted, journal.events.length);
  assert.equal(ingestion.duplicates, 0);
  const graph = server.store.query();
  assert.equal(graph.counts.nodes, 3);
  assert.equal(graph.counts.edges, 4);
  assert.ok(graph.edges.every(edge => graph.nodes[edge.from] && graph.nodes[edge.to]),
    `Every fixture edge needs two rendered endpoints: ${JSON.stringify(graph.edges)}`);
  assert.deepEqual(graph.nodes["child-one-browser"].cwd, "/remote/root/first-child");
  assert.deepEqual(graph.nodes["child-two-browser"].cwd, "/remote/root/second-child");

  const viewUrl = `${server.url()}/graph?token=${encodeURIComponent(TOKEN)}`;
  assert.equal((await fetch(`${server.url()}/graph`)).status, 401, "Tokenless public HTML must be rejected");
  const pageResponse = await fetch(viewUrl);
  assert.equal(pageResponse.status, 200);
  assert.equal(
    pageResponse.headers.get("content-security-policy"),
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  const html = await pageResponse.text();
  assert.match(html, /<meta name="agent-graph-token"/);
  assert.ok(html.includes(TOKEN), "The meta bootstrap must authenticate the tokenless static URL");
  const sessionResponse = await fetch(`${server.url()}/graph/session`, {
    headers: { "X-Agent-Graph-Token": TOKEN },
  });
  assert.equal(sessionResponse.status, 200);
  assert.match(sessionResponse.headers.get("set-cookie"), /HttpOnly/);
  assert.match(sessionResponse.headers.get("set-cookie"), /SameSite=Strict/);
  assert.match(sessionResponse.headers.get("set-cookie"), /Path=\/graph/);
  assert.equal((await sessionResponse.json()).ok, true);

  interactive = await startInteractiveChrome(interactiveProfile, viewUrl);
  const { devtools } = interactive;
  const exceptions = [];
  devtools.on("Runtime.exceptionThrown", ({ exceptionDetails }) => exceptions.push(exceptionDetails));
  await devtools.send("Runtime.enable");
  await devtools.send("Page.enable");
  await devtools.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__graphTestAlerts = 0;
      window.alert = () => { window.__graphTestAlerts += 1; };
    })();`,
  });
  await devtools.send("Page.navigate", { url: viewUrl });
  await devtools.waitFor(
    `document.querySelectorAll('#graph-canvas svg .agent-node').length === 3 && document.querySelectorAll('#graph-canvas svg .graph-link').length === 4`,
    "three current SVG nodes and four connected links",
  );

  const snapshot = await devtools.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('#graph-canvas svg .agent-node')].map(group => {
      const circle = group.querySelector('circle');
      const rect = circle.getBoundingClientRect();
      return {
        id: group.dataset.agent,
        tag: group.tagName.toLowerCase(),
        circle: Boolean(circle),
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        radius: Math.max(rect.width, rect.height) / 2,
        text: group.textContent,
      };
    });
    const links = [...document.querySelectorAll('#graph-canvas svg .graph-link')].map(group => {
      const geometry = group.querySelector(':scope > path.link-line[marker-end]');
      let start, end;
      if (geometry?.tagName.toLowerCase() === 'line') {
        const matrix = geometry.getScreenCTM();
        start = new DOMPoint(Number(geometry.getAttribute('x1')), Number(geometry.getAttribute('y1'))).matrixTransform(matrix);
        end = new DOMPoint(Number(geometry.getAttribute('x2')), Number(geometry.getAttribute('y2'))).matrixTransform(matrix);
      } else if (geometry) {
        const matrix = geometry.getScreenCTM();
        start = geometry.getPointAtLength(0).matrixTransform(matrix);
        end = geometry.getPointAtLength(geometry.getTotalLength()).matrixTransform(matrix);
      }
      return {
        edge: group.dataset.edge,
        from: group.dataset.from || group.dataset.source || null,
        to: group.dataset.to || group.dataset.target || null,
        start: start && { x: start.x, y: start.y },
        end: end && { x: end.x, y: end.y },
        text: group.textContent,
      };
    });
    return {
      nodes, links,
      scripts: [...document.scripts].map(script => ({ src: script.getAttribute('src'), text: script.textContent })),
      inlineHandlers: [...document.querySelectorAll('*')].flatMap(element =>
        [...element.attributes].filter(attribute => /^on/i.test(attribute.name)).map(attribute => attribute.name)),
      alerts: window.__graphTestAlerts,
      warning: document.getElementById('warning').textContent,
      location: { pathname: location.pathname, search: location.search, hash: location.hash },
      structure: {
        svg: Boolean(document.querySelector('#graph-canvas > svg#graph-svg')),
        labels: [...document.querySelectorAll('#graph-svg .agent-node > text.node-label')].map(text => ({
          tag: text.tagName.toLowerCase(), parent: text.parentElement.dataset.agent,
        })),
        activityIsCollapsed: !document.querySelector('details.activity').open,
        canvasHeight: document.getElementById('graph-canvas').getBoundingClientRect().height,
        activityHeight: document.querySelector('details.activity').getBoundingClientRect().height,
      },
      linksHaveMarkers: [...document.querySelectorAll('#graph-svg .graph-link')].every(group =>
        group.querySelector(':scope > path.link-line[marker-end]')),
      scrubber: { disabled: document.getElementById('scrubber').disabled, max: document.getElementById('scrubber').max },
    };
  })()`);

  assert.deepEqual(snapshot.nodes.map((node) => node.id).sort(), [
    "child-one-browser", "child-two-browser", "parent-browser",
  ]);
  for (const node of snapshot.nodes) {
    assert.equal(node.tag, "g");
    assert.equal(node.circle, true, `${node.id} must be a circular SVG node`);
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
    assert.ok(node.radius > 0);
  }
  assert.ok(snapshot.nodes.find((node) => node.id === "parent-browser").text.includes(HOSTILE));
  assert.deepEqual(snapshot.scripts, [{ src: "/graph/app.js", text: "" }]);
  assert.deepEqual(snapshot.inlineHandlers, []);
  assert.equal(snapshot.alerts, 0, "The hostile label executed script");
  assert.deepEqual(snapshot.location, { pathname: "/graph", search: "", hash: "" },
    "The one-time view token must be removed from the browser URL");
  assert.equal(snapshot.structure.svg, true, "The graph canvas must contain the public SVG structure");
  assert.deepEqual(snapshot.structure.labels.map(label => label.parent).sort(), [
    "child-one-browser", "child-two-browser", "parent-browser",
  ]);
  assert.ok(snapshot.structure.labels.every(label => label.tag === "text"));
  assert.equal(snapshot.structure.activityIsCollapsed, true, "The journal must not replace the graph as the primary view");
  assert.ok(snapshot.structure.canvasHeight > snapshot.structure.activityHeight * 5);
  assert.equal(snapshot.linksHaveMarkers, true, "Every relationship must expose its directed link-line and marker");
  assert.doesNotMatch(snapshot.warning, /could not refresh|error/i);
  // The scrubber spans the journal in wall-clock time, newest event last.
  assert.deepEqual(snapshot.scrubber, { disabled: false, max: String(Date.parse(journal.at(6))) });

  const expectedEdges = Object.fromEntries(graph.edges.map((edge) => [edge.id, edge]));
  assert.equal(Object.keys(expectedEdges).length, 4);
  const renderedEdges = new Set();
  for (const link of snapshot.links) {
    const edge = expectedEdges[link.edge] || graph.edges.find((candidate) => `${candidate.kind}:${candidate.id}` === link.edge);
    assert.ok(edge, `Unknown rendered edge ${link.edge}: ${JSON.stringify(link)}`);
    if (link.from !== null) assert.equal(link.from, edge.from);
    if (link.to !== null) assert.equal(link.to, edge.to);
    assert.ok(link.start && link.end, `Edge ${link.edge} has no inspectable geometry`);
    const start = nearestNode(link.start, snapshot.nodes);
    const end = nearestNode(link.end, snapshot.nodes);
    assert.equal(start.id, edge.from, `${link.edge} starts at ${start.id}, expected ${edge.from}`);
    assert.equal(end.id, edge.to, `${link.edge} ends at ${end.id}, expected ${edge.to}`);
    renderedEdges.add(edge.id);
  }
  assert.deepEqual([...renderedEdges].sort(), graph.edges.map((edge) => edge.id).sort());

  await devtools.evaluate(`(() => {
    const scrubber = document.getElementById('scrubber');
    scrubber.value = '0';
    scrubber.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await devtools.waitFor(
    `document.querySelectorAll('#graph-canvas svg .agent-node').length === 1 && /HISTORICAL/i.test(document.getElementById('mode').textContent)`,
    "timeline replay at the first real event",
  );
  const historical = await devtools.evaluate(`({
    agent: document.querySelector('#graph-canvas svg .agent-node')?.dataset.agent,
    at: document.getElementById('timestamp').dataset.at,
    warning: document.getElementById('warning').textContent,
  })`);
  assert.equal(historical.agent, "parent-browser");
  assert.equal(historical.at, journal.at(0));
  assert.doesNotMatch(historical.warning, /could not refresh|error/i);

  await devtools.evaluate(`document.getElementById('live').click()`);
  await devtools.waitFor(
    `document.querySelectorAll('#graph-canvas svg .agent-node').length === 3 && !/HISTORICAL/i.test(document.getElementById('mode').textContent)`,
    "return from timeline replay to current graph",
  );
  await devtools.evaluate(`document.getElementById('fit').click()`);
  await delay(100);
  const transformBeforeZoom = await devtools.evaluate(`document.querySelector('#graph-svg > g').getAttribute('transform')`);
  await devtools.evaluate(`document.getElementById('zoom-in').click()`);
  assert.notEqual(await devtools.evaluate(`document.querySelector('#graph-svg > g').getAttribute('transform')`),
    transformBeforeZoom, "Zoom must change the SVG transform");
  async function mouse(type,x,y,buttons=0) {
    await devtools.send("Input.dispatchMouseEvent",{type,x,y,button:type==="mouseMoved"?"none":"left",buttons});
  }
  async function position(id) {
    return devtools.evaluate(`(() => {const id=${JSON.stringify(id)};
      const group=[...document.querySelectorAll('.agent-node')].find(node=>node.dataset.agent===id);
      const rect=group.querySelector('circle').getBoundingClientRect();
      return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};})()`);
  }
  const beforeDrag=await position("child-one-browser");
  await mouse("mousePressed",beforeDrag.x,beforeDrag.y,1);
  await mouse("mouseMoved",beforeDrag.x+45,beforeDrag.y+20,1);
  await mouse("mouseReleased",beforeDrag.x+45,beforeDrag.y+20,0);
  const afterDrag=await position("child-one-browser");
  assert.ok(afterDrag.x>beforeDrag.x+10,"Pointer dragging must move the selected SVG node");
  const beforePan=await devtools.evaluate(`document.querySelector('#graph-svg > g').getAttribute('transform')`);
  const bounds=await devtools.evaluate(`(() => {const rect=document.getElementById('graph-canvas').getBoundingClientRect();
    return {x:rect.left,y:rect.top};})()`);
  await mouse("mousePressed",bounds.x+10,bounds.y+10,1);
  await mouse("mouseMoved",bounds.x+80,bounds.y+40,1);
  await mouse("mouseReleased",bounds.x+80,bounds.y+40,0);
  assert.notEqual(await devtools.evaluate(`document.querySelector('#graph-svg > g').getAttribute('transform')`),beforePan,
    "Background dragging must pan the graph viewport");
  await devtools.evaluate(`document.getElementById('fit').click()`);
  await delay(100);
  assert.deepEqual(exceptions, [], "The browser reported a JavaScript exception");

  const dumped = await captureArtifacts(devtools);
  assert.ok(dumped.includes("agent-node"));
  assert.ok(dumped.includes("graph-link"));
  assert.ok(dumped.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!dumped.includes("<script>alert(1)</script>"));
});

/** A running coordinator with five finished workers and one running one. */
function familyFixture() {
  const epoch = Date.now() - 60_000;
  const at = (second) => new Date(epoch + second * 1000).toISOString();
  const events = [
    graphEvent("boss", 1, "agent_started", at(0), { runtime_type: "pi", role: "coordinator", label: "Boss" }),
    graphEvent("boss", 2, "turn_started", at(1)),
  ];
  for (let i = 1; i <= 6; i++) {
    const id = `worker-${i}`;
    events.push(graphEvent("boss", 2 + i, "spawn_requested", at(2 * i), {
      child_instance_id: id, spawn_id: `spawn-${i}`, label: `Worker ${i}`, runtime_type: "pi",
    }));
    events.push(graphEvent(id, 1, "agent_started", at(2 * i + 1), {
      parent_instance_id: "boss", spawn_id: `spawn-${i}`, runtime_type: "pi", role: "worker", label: `Worker ${i}`,
    }));
    events.push(graphEvent(id, 2, "turn_started", at(2 * i + 1)));
  }
  for (let i = 1; i <= 5; i++) events.push(graphEvent(`worker-${i}`, 3, "invocation_ended", at(20 + i), { reason: "quit" }));
  // Between the last two changes, events that change nothing drawn:
  // stepping and playback pass over them.
  events.push(graphEvent("worker-6", 3, "heartbeat", at(24.5)), graphEvent("worker-6", 4, "tool_started", at(24.7)));
  return { events, at };
}

test("real Chrome folds finished siblings into a group and plays the journal back", { timeout: 90_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-graph-view-test-"));
  const server = new GraphServer({
    file: path.join(root, "graph.db"), outboxRoot: path.join(root, "outbox"),
    transport: path.join(root, "private", "transport.json"), host: "127.0.0.1", port: 0, token: TOKEN,
  });
  let interactive;
  t.after(async () => {
    interactive?.devtools.close();
    await stopOwnedChrome(interactive?.chrome.child);
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await server.start();
  const journal = familyFixture();
  assert.equal(server.store.ingest(journal.events).accepted, journal.events.length);
  const graph = server.store.query({ reconcile: false });
  assert.equal(graph.nodes.boss.status, "running");
  assert.equal(graph.nodes["worker-6"].status, "running");
  assert.equal(graph.nodes["worker-1"].status, "stopped");

  interactive = await startInteractiveChrome(path.join(root, "chrome"), `${server.url()}/graph?token=${encodeURIComponent(TOKEN)}`);
  const { devtools } = interactive;
  const exceptions = [];
  devtools.on("Runtime.exceptionThrown", ({ exceptionDetails }) => exceptions.push(exceptionDetails));
  await devtools.send("Runtime.enable");
  const drawn = `(() => ({
    agents: [...document.querySelectorAll('#graph-svg .agent-node[data-agent]')].map(n => n.dataset.agent).sort(),
    groups: [...document.querySelectorAll('#graph-svg .agent-group')].map(g => ({key: g.dataset.group, text: g.textContent})),
    links: [...document.querySelectorAll('#graph-svg .graph-link')].map(l => l.textContent),
  }))()`;

  // The default view is active agents and their ancestors only.
  await devtools.waitFor(`document.querySelectorAll('#graph-svg .agent-node').length === 2`, "the running family");
  assert.deepEqual((await devtools.evaluate(drawn)).agents, ["boss", "worker-6"]);

  // All agents: the finished workers become one group with a merged edge.
  await devtools.evaluate(`(() => {const f = document.getElementById('view-filter'); f.value = 'all'; f.dispatchEvent(new Event('change'));})()`);
  await devtools.waitFor(`document.querySelectorAll('#graph-svg .agent-group').length === 1`, "a group of finished workers");
  const folded = await devtools.evaluate(drawn);
  assert.deepEqual(folded.agents, ["boss", "worker-6"]);
  assert.equal(folded.groups[0].key, "boss");
  assert.match(folded.groups[0].text, /^5\b|\b5\b/);
  assert.ok(folded.links.some(text => /spawn ×5/.test(text)), JSON.stringify(folded.links));

  // Activating the group opens its members; Collapse groups folds them again.
  await devtools.evaluate(`document.querySelector('#graph-svg .agent-group').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))`);
  await devtools.waitFor(`document.querySelectorAll('#graph-svg .agent-node[data-agent]').length === 7`, "the opened group");
  assert.equal((await devtools.evaluate(drawn)).groups.length, 0);
  assert.match(await devtools.evaluate(`document.getElementById('detail-heading').textContent`), /Group: 5 children of Boss/);
  await devtools.evaluate(`document.getElementById('collapse-all').click()`);
  await devtools.waitFor(`document.querySelectorAll('#graph-svg .agent-group').length === 1`, "the group folded back");

  // Stepping back from the live graph lands on the newest event, then the one before it.
  await devtools.evaluate(`document.getElementById('step-back').click()`);
  await devtools.waitFor(`document.getElementById('timestamp').dataset.at === ${JSON.stringify(journal.at(25))}`, "the newest event");
  await devtools.evaluate(`document.getElementById('step-back').click()`);
  await devtools.waitFor(`document.getElementById('timestamp').dataset.at === ${JSON.stringify(journal.at(24))}`, "the change before it, past a heartbeat and a tool call");
  await devtools.waitFor(`document.querySelectorAll('#graph-svg .agent-node[data-agent]').length === 3`, "worker-5 still running then");

  // Jumping to a moment replays the graph there.
  await devtools.evaluate(`(() => {const j = document.getElementById('jump');
    const d = new Date(${JSON.stringify(journal.at(7))}), p = n => String(n).padStart(2, '0');
    j.value = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    j.dispatchEvent(new Event('change'));})()`);
  await devtools.waitFor(`/HISTORICAL/.test(document.getElementById('mode').textContent) && document.querySelectorAll('#graph-svg .agent-node[data-agent]').length === 3`,
    "boss and the first three workers at the jumped-to second");

  // Play one event at a time from there to the end of the journal.
  await devtools.evaluate(`(() => {document.getElementById('play-speed').value = '250'; document.getElementById('play').click();})()`);
  await devtools.waitFor(`document.getElementById('play').getAttribute('aria-pressed') === 'true'`, "playback started");
  await devtools.waitFor(`document.getElementById('play').getAttribute('aria-pressed') === 'false' && document.getElementById('timestamp').dataset.at === ${JSON.stringify(journal.at(25))}`,
    "playback reaching the newest event");

  await devtools.evaluate(`document.getElementById('live').click()`);
  await devtools.waitFor(`/LIVE/.test(document.getElementById('mode').textContent)`, "back to the live graph");
  assert.deepEqual(exceptions, [], "The browser reported a JavaScript exception");
});
