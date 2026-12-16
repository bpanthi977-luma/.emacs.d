"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Run as `node -e 'require("./agent-graph-subagent-test.js")'`.  The launcher
// intentionally resolves a normal `pi` executable when argv[1] is not a script.
assert.equal(process.argv[1], undefined,
  "This test uses node -e so the native launcher invokes its pi test fixture");

function loadExtensions(extDir) {
  fs.cpSync(path.join(os.homedir(), ".pi/agent/extensions/subagent"),
    path.join(extDir, "subagent"), {recursive:true});
  fs.copyFileSync(path.join(__dirname, "agent-graph-pi.ts"),
    path.join(extDir, "agent-graph-pi.ts"));
  return { graph:require(path.join(extDir, "agent-graph-pi.ts")),
    subagent:require(path.join(extDir, "subagent", "index.ts")) };
}

test("real subagent single, parallel and chain launches preserve causality", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-subagent-integration-"));
  const extDir = path.join(root, "extensions"); fs.mkdirSync(extDir);
  // The app has a real local node_modules directory; only the package itself
  // is symlinked. Creating scope directories through a dependency-directory
  // symlink would mutate the global Pi installation.
  // Place the copy beside the package-resolution fixture, while production
  // ~/.pi remains untouched other than the installed extension being tested.
  const packageRoot = path.join(root, "app"); fs.mkdirSync(packageRoot);
  fs.renameSync(extDir, path.join(packageRoot, "extensions"));
  const dependencies = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules";
  const modules = path.join(packageRoot, "node_modules"); fs.mkdirSync(modules);
  // Link individual dependencies, rather than linking the entire directory
  // and then writing the package itself through that external symlink.
  for (const entry of fs.readdirSync(dependencies)) {
    if (entry==="@earendil-works" || entry.startsWith(".") ||
        !fs.existsSync(path.join(dependencies,entry))) continue;
    if (entry.startsWith("@")) {
      const namespace=path.join(modules,entry); fs.mkdirSync(namespace);
      for (const packageName of fs.readdirSync(path.join(dependencies,entry))) {
        if (!fs.existsSync(path.join(dependencies,entry,packageName))) continue;
        fs.symlinkSync(path.join(dependencies,entry,packageName),path.join(namespace,packageName),"dir");
      }
    } else fs.symlinkSync(path.join(dependencies,entry),path.join(modules,entry),"dir");
  }
  const scope = path.join(modules,"@earendil-works"); fs.mkdirSync(scope);
  for (const entry of fs.readdirSync(path.join(dependencies,"@earendil-works"))) {
    if (entry!=="pi-coding-agent")
      fs.symlinkSync(path.join(dependencies,"@earendil-works",entry),path.join(scope,entry),"dir");
  }
  fs.symlinkSync("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
    path.join(scope, "pi-coding-agent"), "dir");
  const {graph, subagent} = loadExtensions(path.join(packageRoot, "extensions"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const saved = {...process.env};
  t.after(() => { for(const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env,saved); });
  for(const key of Object.keys(process.env)) if(key.startsWith("AGENT_GRAPH_")) delete process.env[key];
  process.env.AGENT_GRAPH_OUTBOX_ROOT = path.join(root,"outbox");
  process.env.EMACS_AGENT_SESSION_ID = "parent-terminal";
  process.env.EMACS_AGENT_COORDINATOR = "parent-coordinator";
  process.env.ORCA_PANE_KEY = "parent-pane";
  const hooks = new Map(); graph.default({on(n,h) {hooks.set(n,h);}});
  const startContext = {hasUI:true,cwd:"/tmp",sessionManager:{getSessionId:()=>"parent-session",getSessionFile:()=>"/tmp/no-file"}};
  hooks.get("session_start")({reason:"startup"},startContext);
  const parentId = graph.activeGraphJournal().identity.agent_instance_id;
  const captures = path.join(root,"captures"); fs.mkdirSync(captures);
  const fixture = path.join(root,"pi-child.js");
  fs.writeFileSync(fixture, `const fs=require("node:fs"), path=require("node:path");
    const g=require(${JSON.stringify(path.join(packageRoot,"extensions","agent-graph-pi.ts"))});
    const hooks=new Map(); g.default({on(n,h){hooks.set(n,h);}});
    fs.writeFileSync(path.join(${JSON.stringify(captures)}, process.env.AGENT_GRAPH_INSTANCE_ID + ".json"),
      JSON.stringify({id:process.env.AGENT_GRAPH_INSTANCE_ID,parent:process.env.AGENT_GRAPH_PARENT_INSTANCE_ID,
        terminal:process.env.EMACS_AGENT_SESSION_ID||null,pane:process.env.ORCA_PANE_KEY||null,
        coordinator:process.env.EMACS_AGENT_COORDINATOR||null,args:process.argv.slice(2)}));
    const ctx={hasUI:false,cwd:"/tmp",sessionManager:{getSessionId:()=>"child-"+process.pid,getSessionFile:()=>""}};
    hooks.get("session_start")({reason:"startup"},ctx);
    console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"fixture completed"}],stopReason:"stop",usage:{}}}));
    hooks.get("session_shutdown")({reason:"quit"},ctx);`);
  const bin = path.join(root,"bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,"pi"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`,{mode:0o755});
  process.env.PATH = `${bin}:${saved.PATH}`;
  let definition;
  subagent.default({registerTool(value) { definition=value; }});
  const ctx={cwd:"/tmp",model:null,thinkingLevel:null,hasUI:false,isProjectTrusted:()=>true};
  function read() {
    return fs.readdirSync(process.env.AGENT_GRAPH_OUTBOX_ROOT).flatMap(id =>
      fs.readFileSync(path.join(process.env.AGENT_GRAPH_OUTBOX_ROOT,id,"events.jsonl"),"utf8")
        .split("\n").filter(Boolean).map(JSON.parse)).map(e=>({directory:e.agent_instance_id,...e}));
  }
  const parallel = await definition.execute("parallel-tool",{tasks:[
    {agent:"general-purpose",task:"parallel one"}, {agent:"general-purpose",task:"parallel two"},
  ]},undefined,undefined,ctx);
  assert.match(parallel.content[0].text,/2\/2 succeeded/,parallel.content[0].text);
  await definition.execute("chain-tool",{chain:[
    {agent:"general-purpose",task:"first chain link"},
    {agent:"general-purpose",task:"previous output: {previous}"},
  ]},undefined,undefined,ctx);
  const single = await definition.execute("single-tool",{agent:"general-purpose",task:"single"},undefined,undefined,ctx);
  assert.match(single.content[0].text,/fixture completed/);
  const events = read();
  const requests = events.filter(e=>e.kind==="spawn_requested");
  const starts = events.filter(e=>e.kind==="agent_started");
  assert.equal(requests.length,5);
  assert.equal(starts.length,6); // This process plus five independently-launched children.
  for(const child of requests) {
    const childEvents = starts.filter(e=>e.agent_instance_id===child.payload.child_instance_id);
    assert.equal(childEvents.length,1);
    assert.equal(childEvents[0].payload.root_trace_id,child.payload.root_trace_id);
    assert.equal(childEvents[0].payload.parent_instance_id,parentId);
    const capture = JSON.parse(fs.readFileSync(path.join(captures,child.payload.child_instance_id+".json"),"utf8"));
    assert.equal(capture.terminal,null); assert.equal(capture.pane,null);
    assert.equal(capture.coordinator,null);
    assert.equal(capture.parent,parentId);
  }
  const chainRoots = requests.filter(e=>e.payload.spawn_tool_call_id==="chain-tool");
  assert.ok(chainRoots[0].source_seq<chainRoots[1].source_seq);
  assert.equal(events.filter(e=>e.kind==="invocation_ended").length,5);
  assert.equal(events.filter(e=>e.kind==="spawn_finished").length,5);
  assert.ok(events.every(e=>e.schema_version===1));
  const reader = path.join(__dirname,"agent-graph","target","release","agent-graph");
  if (!fs.existsSync(reader)) return t.skip("agent-graph not built");
  const run = spawnSync(reader,["--json","--outbox",path.join(root,"outbox")],{encoding:"utf8"});
  assert.equal(run.status,0,run.stderr);
  const projected = JSON.parse(run.stdout);
  assert.deepEqual(projected.scan_errors,[]);
  assert.equal(projected.counts.nodes,6);
  assert.equal(projected.edges.filter(e=>e.kind==="spawn").length,5);
  assert.equal(projected.roots.length,1);
  assert.equal(projected.roots[0],parentId);
});
