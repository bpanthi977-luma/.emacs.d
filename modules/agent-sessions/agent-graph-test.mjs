import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GraphStore, ConflictError, readOutbox, validateEnvelope, projectEvents } from "./agent-graph.mjs";

function event(id,seq,kind,offset=0,payload={}) {
  const parents = id.startsWith("child-") ? "parent" : null;
  return {schema_version:1,event_id:randomUUID(),agent_instance_id:id,source_seq:seq,
    occurred_at:new Date(Date.parse("2025-01-01T00:00:00Z")+offset).toISOString(),
    kind,payload:{agent_instance_id:id,root_trace_id:"root",...(parents?{parent_instance_id:parents}:{}),...payload}};
}
export {event};
function temporary(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"agent-graph-store-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const outbox=path.join(dir,"outbox");fs.mkdirSync(outbox);
  return {dir,outbox,file:path.join(dir,"database.db")};
}
function store(t,opts={}) {
  const hub=temporary(t);const record=new GraphStore({file:opts.file||hub.file,outboxRoot:opts.outboxRoot||hub.outbox});
  t.after(()=>record.close());return {record,...hub};
}
function put(root,id,events) {
  const dir=path.join(root,id);fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"events.jsonl"),events.map(e=>JSON.stringify(e)).join("\n")+"\n");return dir;
}
function started(id="parent",offset=0,payload={}) {
  return event(id,1,"agent_started",offset,{runtime_type:"pi",label:id,role:payload.role||"interactive",
    process:{pid:process.pid,hostname:os.hostname(),start_time:"intentionally-stale-start"},...payload});
}

test("current and historical states are read from the same immutable journal", t=>{
  const {record}=store(t);
  record.ingest([started(),event("parent",2,"turn_started",2000),
    event("parent",3,"turn_ended",4000),event("parent",4,"invocation_ended",6000)]);
  const current=record.query({reconcile:false});
  assert.equal(current.nodes.parent.status,"stopped");
  assert.equal(current.counts.events,4);
  const running=record.query({at:"2025-01-01T00:00:02Z",reconcile:false});
  assert.equal(running.nodes.parent.status,"running");
  assert.equal(running.range.is_historical,true);
  assert.equal(running.nodes.parent.turns,1);
  assert.equal(record.query({at:"2024-12-31T23:59:59Z",reconcile:false}).counts.nodes,0);
  assert.throws(()=>record.query({at:"not-a-time"}),/Invalid at/);
});

test("parallel outbox arrival reconstructs explicit child causality, not a guessed tree", t=>{
  const {record,outbox}=store(t);
  const child="child-001";
  put(outbox,"child-001",[event(child,1,"agent_started",4000,{label:"reader",spawn_id:"spawn-001",root_trace_id:"root",parent_instance_id:"parent"})]);
  put(outbox,"parent",[started(),event("parent",2,"spawn_requested",1000,{child_instance_id:child,spawn_id:"spawn-001",spawner:"pi-subagent",label:"reader",spawn_tool_call_id:"tool-parallel"}),
    event("parent",3,"spawn_role",2000,{child_instance_id:child,spawn_id:"spawn-001",spawner:"pi-subagent",label:"reader",spawn_tool_call_id:"tool-parallel"})]);
  const result=record.scan();assert.equal(result.accepted,4);
  let graph=record.query({reconcile:false});
  assert.equal(graph.nodes[child].parent_instance_id,"parent");
  assert.equal(graph.roots[0],"parent");
  assert.ok(graph.edges.some(e=>e.kind==="spawn"&&e.to===child));
  assert.ok(graph.edges.some(e=>e.kind==="child"&&e.from==="parent"));
  graph=record.query({at:"2025-01-01T00:00:02Z",reconcile:false});
  assert.equal(graph.nodes[child].status,"starting");
  assert.ok(graph.edges.some(e=>e.kind==="child"));
  assert.equal(record.scan().accepted,0);
});

test("terminal failure without exit evidence remains unknown, not completed", t=>{
  const {record}=store(t);
  record.ingest([started("parent",0,{process:{pid:99999999,hostname:os.hostname()}}),
    event("parent",2,"heartbeat",5000,{})]);
  const graph=record.query({now:"2025-01-03T00:00:00Z"});
  assert.equal(graph.nodes.parent.status,"stale");
  assert.equal(graph.nodes.parent.exit_reason,null);
  const past=record.query({at:"2025-01-01T00:00:00Z",reconcile:false});
  assert.equal(past.nodes.parent.status,"idle");
});

test("accepted exact duplicates are idempotent but source-sequence conflicts roll back", t=>{
  const {record,file}=store(t);
  const first=started();
  assert.deepEqual(record.ingest([first]),{accepted:1,duplicates:0});
  assert.deepEqual(record.ingest([first]),{accepted:0,duplicates:1});
  const changed={...first,event_id:randomUUID(),payload:{...first.payload,label:"different"}};
  assert.throws(()=>record.ingest([changed]),ConflictError);
  assert.equal(record.query({reconcile:false}).nodes.parent.label,"parent");
  const another=event("parent",2,"heartbeat",1000), conflicting={...another,kind:"turn_ended",event_id:randomUUID()};
  assert.throws(()=>record.ingest([another,conflicting]),ConflictError);
  assert.equal(record.query({reconcile:false}).counts.events,1);
  assert.equal(record.savedAck.get("parent").up_to_seq,1);
  const reopened=new GraphStore({file,outboxRoot:path.join(path.dirname(file),"no-outbox")});t.after(()=>reopened.close());
  assert.equal(reopened.ingest([first]).duplicates,1);
});

test("a collector started after an agent exited recovers its outbox and persists identity",t=>{
  const {dir,outbox,file}=store(t);
  put(outbox,"parent",[started(),event("parent",2,"turn_started",1000),event("parent",3,"invocation_ended",2000)]);
  assert.equal(fs.existsSync(path.join(outbox,"parent","ack.json")),false);
  const record=new GraphStore({file,outboxRoot:outbox});t.after(()=>record.close());
  assert.equal(record.scan().accepted,3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(outbox,"parent","ack.json"))).up_to_seq,3);
  const current=record.query({reconcile:false});
  assert.equal(current.nodes.parent.status,"stopped");
  assert.equal(current.nodes.parent.runtime_type,"pi");
  // The live process has exited: no running process participates in this scan.
  fs.unlinkSync(path.join(outbox,"parent","ack.json"));
  assert.equal(record.scan().accepted,0);
  assert.equal(record.scan().duplicates,0);
  const replay=new GraphStore({file,outboxRoot:outbox});t.after(()=>replay.close());
  assert.deepEqual(replay.query({reconcile:false}).counts,{nodes:1,edges:0,events:3});
});

test("duplicate scan tuples work even when the on-disk ack cannot be read",t=>{
  const {record,outbox}=store(t);
  const events=[started(),event("parent",2,"heartbeat",1000)];
  put(outbox,"parent",events);
  const directory=path.join(outbox,"parent");
  fs.writeFileSync(path.join(directory,"ack.json"),"{bad checkpoint");
  assert.equal(record.scan().accepted,2);
  fs.writeFileSync(path.join(directory,"ack.json"),"{still bad");
  assert.equal(record.scan().accepted,0);
  assert.deepEqual(record.ingest(events,{directory}),{accepted:0,duplicates:2});
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,"ack.json"))).up_to_seq,2);
});

test("torn tails and malformed lines are retained and surfaced, never rewritten",t=>{
  const {record,outbox}=store(t);const dir=path.join(outbox,"parent");fs.mkdirSync(dir);
  const file=path.join(dir,"events.jsonl");const first=JSON.stringify(started());
  fs.writeFileSync(file,first+"\n{broken");
  let data=readOutbox(file);assert.equal(data.events.length,1);
  assert.equal(data.errors[0].incomplete_tail,true);
  assert.equal(record.scan().accepted,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,"ack.json"))).up_to_seq,1);
  fs.appendFileSync(file,"line\n"+JSON.stringify(event("parent",2,"heartbeat",2000))+"\n");
  data=readOutbox(file);assert.equal(data.errors[0].incomplete_tail,false);
  assert.equal(record.scan().accepted,1);assert.equal(record.scan().errors.length,1);
  assert.ok(fs.readFileSync(file,"utf8").includes("brokenline"));
  assert.equal(record.db.prepare("SELECT count(*) AS n FROM graph_ingest_errors").get().n,1);
  assert.equal(record.query({reconcile:false}).counts.events,2);
});

test("first observed lineage cannot be rewritten by out-of-order or malicious metadata",t=>{
  const {record}=store(t);
  const first=event("parent",1,"spawn_requested",1000,{child_instance_id:"child-123",spawn_id:"safe",
    parent_instance_id:"parent",root_trace_id:"root"});
  const repeated=event("parent",2,"spawn_requested",5000,{child_instance_id:"child-123",spawn_id:"other",
    parent_instance_id:"parent",root_trace_id:"different-root"});
  record.ingest([repeated,first]);
  assert.equal(record.db.prepare("SELECT count(*) n FROM agent_instances").get().n,2);
  assert.equal(record.db.prepare("SELECT count(*) n FROM graph_edges").get().n,2);
  assert.equal(record.rows({root:"root"}).length,2);
  const graph=record.query({reconcile:false});
  assert.equal(graph.spawns.filter(s=>s.to==="child-123").length,2); // Separate legitimate spawn IDs are edges, not rewrites.
  assert.equal(graph.edges.filter(e=>e.kind==="spawn"&&e.id==="safe"&&e.child_instance_id==="child-123").length,1);
  assert.equal(graph.nodes["child-123"].parent_instance_id,"parent");
  assert.equal(graph.nodes["child-123"].root_trace_id,"root");
  assert.equal(graph.events[0].occurred_at<=graph.events.at(-1).occurred_at,true);
});

test("mail, supervision, and launching are different relationships",t=>{
  const {record}=store(t);
  record.ingest([started(),started("child-a",1000,{parent_instance_id:"parent",spawn_id:"spawn"}),
    event("parent",2,"wait_started",2000,{wait_id:"wait-1",target_instance_id:"child-a"}),
    event("parent",3,"wait_ended",3000,{wait_id:"wait-1",target_instance_id:"child-a"}),
    event("parent",4,"mail_sent",4000,{message_id:"mail-1",from:{agent_instance_id:"parent"},to:{agent_instance_id:"child-a"},subject:"Done",message_type:"status"}),
    event("child-a",2,"mail_read",5000,{message_id:"mail-1",from:{agent_instance_id:"parent"},to:{agent_instance_id:"child-a"}})]);
  const graph=record.query({reconcile:false});
  const mail=graph.edges.find(e=>e.kind==="message"),wait=graph.edges.find(e=>e.kind==="supervision");
  assert.equal(mail.status,"read");assert.equal(mail.subject,"Done");
  assert.equal(wait.status,"returned");
  assert.equal(graph.messages[0].status,"read");
  assert.equal(graph.edges.filter(e=>e.kind==="message").length,1);
});

test("fresh DB ignores an old producer checkpoint and replays all events",t=>{
  const {record,outbox,file}=store(t);
  put(outbox,"parent",[started(),event("parent",2,"heartbeat",1000)]);
  record.scan();
  assert.equal(JSON.parse(fs.readFileSync(path.join(outbox,"parent","ack.json"))).up_to_seq,2);
  const replacement=new GraphStore({file:path.join(path.dirname(file),"fresh.db"),outboxRoot:outbox});
  t.after(()=>replacement.close());
  const result=replacement.scan();assert.equal(result.accepted,2);
  assert.equal(replacement.query({reconcile:false}).counts.events,2);
});

test("a forward arrival does not acknowledge a missing lower sequence",t=>{
  const {record,outbox}=store(t);
  const second=event("parent",2,"heartbeat",2000);
  const dir=put(outbox,"parent",[second]);
  record.ingest([second],{directory:dir});
  assert.equal(record.savedAck.get("parent").up_to_seq,0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,"ack.json"))).up_to_seq,0);
  put(outbox,"parent",[started(),second]);
  assert.equal(record.scan().accepted,1);
  assert.equal(record.savedAck.get("parent").up_to_seq,2);
  assert.deepEqual(record.rows({agent:"parent"}).map(row=>row.source_seq),[1,2]);
});

test("same-source order, not arrival order, resolves timestamp ties",t=>{
  const {record}=store(t);
  const first=event("parent",1,"turn_started",1000),second=event("parent",2,"turn_ended",1000);
  record.ingest([second,first]);
  assert.equal(record.query({reconcile:false}).nodes.parent.status,"idle");
  const {record:other}=store(t);other.ingest([first,second]);
  assert.equal(other.query({reconcile:false}).nodes.parent.status,"idle");
});

test("one conflicting outbox does not stop unrelated recovery",t=>{
  const {record,outbox}=store(t);
  const original=event("a-conflict",2,"turn_ended",0);
  record.ingest([original]);
  put(outbox,"a-conflict",[original,{...original,event_id:randomUUID(),kind:"turn_ended"}]);
  put(outbox,"b-valid",[event("b-valid",1,"agent_started",0)]);
  const scan=record.scan();
  assert.equal(scan.accepted,1,JSON.stringify(scan));assert.equal(scan.errors.length,1,JSON.stringify(scan));
  assert.equal(record.query({reconcile:false}).nodes["b-valid"].runtime_type,"pi");
  assert.doesNotThrow(()=>record.scan());
});

test("missing pre-start launch evidence becomes stale, never completed",t=>{
  const {record}=store(t);
  record.ingest([started(),event("parent",2,"spawn_requested",1000,{spawn_id:"launch",child_instance_id:"never-started"})]);
  const graph=record.query({now:"2025-01-03T00:00:00Z"});
  assert.equal(graph.nodes["never-started"].status,"stale");
  assert.equal(graph.nodes["never-started"].liveness_evidence,"launch_observation_stale");
});

test("rebuilding materializations is idempotent and removes stale derived rows",t=>{
  const {record}=store(t);
  record.ingest([started(),event("parent",2,"heartbeat",1000)]);
  const before=record.db.prepare("SELECT count(*) n FROM graph_events").get().n;
  record.refreshMaterialized();record.refreshMaterialized();
  const after=record.db.prepare("SELECT count(*) n FROM graph_events").get().n;
  assert.equal(after,before);
  record.db.prepare("DELETE FROM agent_instances").run();
  record.refreshMaterialized();
  assert.equal(record.db.prepare("SELECT count(*) n FROM agent_instances").get().n,1);
  assert.equal(record.query({reconcile:false}).nodes.parent.root_trace_id,"root");
});

test("event input validates common schema and origin fields",t=>{
  assert.throws(()=>validateEnvelope({schema_version:999}),/unsupported/);
  assert.throws(()=>validateEnvelope({...event("parent",1,"heartbeat"),payload:{agent_instance_id:"another"}}),/mismatch/);
  assert.throws(()=>validateEnvelope({...event("parent",1,"heartbeat"),kind:"unapproved_custom_kind"}),/unsupported/);
  assert.doesNotThrow(()=>validateEnvelope(event("parent",1,"heartbeat")));
});

function control(seq,kind,offset,payload) {
  const id="emacs-control-123-456";
  return {schema_version:1,event_id:randomUUID(),agent_instance_id:id,source_seq:seq,
    occurred_at:new Date(Date.parse("2025-01-01T00:00:00Z")+offset).toISOString(),
    kind,payload:{source:"emacs-control",...payload}};
}

test("Emacs control observations attach to their subject and never share an agent's journal", t=>{
  const {record,outbox}=store(t);
  const spawn={spawn_id:"spawn-orca",child_instance_id:"worker-pi",root_trace_id:"root",
    spawner:"emacs-agent",runtime_type:"pi",label:"Pi worker"};
  // The real Pi parent keeps writing its own sequence while Emacs records the
  // launch it observed in its own journal: the two sequences are independent.
  put(outbox,"parent",[started("parent",0,{terminal_id:"coord-term"}),
    event("parent",2,"turn_started",100),event("parent",3,"turn_ended",900)]);
  put(outbox,"emacs-control-123-456",[
    control(1,"spawn_requested",200,{subject_instance_id:"parent",parent_instance_id:"parent",...spawn}),
    control(2,"spawn_role",201,{subject_instance_id:"parent",parent_instance_id:"parent",relation:"child",...spawn}),
    control(3,"spawn_attempted",300,{subject_instance_id:"parent",parent_instance_id:"parent",
      spawn_id:"spawn-orca",child_instance_id:"worker-pi",terminal_id:"worker-term"}),
    control(4,"invocation_unknown",2000,{subject_instance_id:"worker-pi",parent_instance_id:"parent",
      reason:"terminal_buffer_closed",terminal_id:"worker-term",evidence:"emacs-terminal"})]);
  // The child is Pi, so its own producer alone writes its journal.
  put(outbox,"worker-pi",[event("worker-pi",1,"agent_started",400,{parent_instance_id:"parent",
      spawn_id:"spawn-orca",runtime_type:"pi",role:"worker"}),
    event("worker-pi",2,"invocation_ended",1500,{reason:"quit"})]);
  const scanned=record.scan();
  assert.deepEqual(scanned.errors,[]);
  const graph=record.query({reconcile:false});
  assert.equal(graph.nodes["emacs-control-123-456"],undefined,"Emacs is provenance, not an agent node");
  assert.deepEqual(Object.keys(graph.nodes).sort(),["parent","worker-pi"]);
  assert.equal(graph.nodes["worker-pi"].parent_instance_id,"parent");
  assert.equal(graph.nodes["worker-pi"].terminal_id,"worker-term");
  assert.equal(graph.nodes["worker-pi"].status,"stopped","a later terminal loss cannot reopen a reported end");
  assert.equal(graph.nodes["worker-pi"].exit_reason,"quit");
  const spawnEdge=graph.edges.find(e=>e.kind==="spawn");
  assert.equal(spawnEdge.from,"parent");assert.equal(spawnEdge.to,"worker-pi");
  assert.equal(spawnEdge.observed_by,"emacs-control");
  assert.ok(graph.edges.some(e=>e.kind==="child"&&e.from==="parent"));
  assert.deepEqual(graph.roots,["parent"]);
  // No conflicts: each writer owns a contiguous sequence of its own.
  assert.equal(record.durablePrefix("parent"),3);
  assert.equal(record.durablePrefix("emacs-control-123-456"),4);
  assert.equal(record.durablePrefix("worker-pi"),2);
  assert.equal(record.db.prepare("SELECT COUNT(*) AS n FROM graph_ingest_errors").get().n,0);
  assert.equal(record.db.prepare("SELECT COUNT(*) AS n FROM agent_instances WHERE agent_instance_id LIKE 'emacs-control-%'").get().n,0);
});

test("a spawn without an explicit parent is a root with only inferred coordinator ancestry", t=>{
  const graph=projectEvents([
    started("coordinator",0,{terminal_id:"coord-term"}),
    control(1,"spawn_requested",100,{parent_ref:{kind:"terminal",key:"coord-term"},
      spawn_id:"spawn-legacy",child_instance_id:"worker-claude",root_trace_id:"worker-claude",
      spawner:"emacs-agent",runtime_type:"claude",label:"Claude worker"}),
    control(2,"spawn_attempted",200,{spawn_id:"spawn-legacy",child_instance_id:"worker-claude",terminal_id:"wt"}),
    control(3,"agent_started",300,{subject_instance_id:"worker-claude",root_trace_id:"worker-claude",
      spawn_id:"spawn-legacy",runtime_type:"claude",role:"worker",terminal_id:"wt",evidence:"agent_hook"}),
  ],{reconcile:false});
  const child=graph.nodes["worker-claude"];
  assert.equal(child.parent_instance_id,null);
  assert.equal(child.explicit_spawn,false);
  assert.equal(child.runtime_type,"claude");
  assert.equal(child.session_started,true);
  assert.equal(child.started_evidence,"agent_hook");
  assert.equal(graph.edges.filter(e=>e.kind==="spawn"||e.kind==="child").length,0);
  const inferred=graph.edges.find(e=>e.kind==="child_inferred");
  assert.equal(inferred.from,"coordinator");assert.equal(inferred.evidence,"coordinator_terminal");
  assert.deepEqual(graph.roots.sort(),["coordinator","worker-claude"]);
});

test("an unresolvable legacy coordinator yields no edge and no phantom node", t=>{
  const graph=projectEvents([
    control(1,"spawn_requested",100,{parent_ref:{kind:"terminal",key:"unknown-term"},
      spawn_id:"s",child_instance_id:"worker",root_trace_id:"worker",runtime_type:"codex"}),
    control(2,"spawn_finished",200,{spawn_id:"s",child_instance_id:"worker",exit_code:1,error:"no terminal"}),
  ],{reconcile:false});
  assert.deepEqual(Object.keys(graph.nodes),["worker"]);
  assert.equal(graph.nodes.worker.status,"launch_failed");
  assert.equal(graph.edges.length,0);
});

test("control mail resolves terminal and session endpoints as evidence, not identity", t=>{
  const graph=projectEvents([
    started("sender",0,{terminal_id:"t-send",session_id:"sess-send"}),
    started("receiver",10,{terminal_id:"t-recv"}),
    control(1,"mail_sent",100,{message_id:"m1",from:{kind:"session",key:"sess-send"},
      to:{kind:"terminal",key:"t-recv"},message_type:"status",subject:"Done"}),
    control(2,"mail_read",200,{message_id:"m1",from:{kind:"session",key:"sess-send"},
      to:{kind:"terminal",key:"t-recv"}}),
    control(3,"mail_sent",300,{message_id:"m2",from:{kind:"terminal",key:"t-send"},
      to:{kind:"mailbox",key:"/tmp/box/"}}),
  ],{reconcile:false});
  const m1=graph.edges.find(e=>e.kind==="message"&&e.id==="m1");
  assert.equal(m1.from,"sender");assert.equal(m1.to,"receiver");assert.equal(m1.status,"read");
  const m2=graph.edges.find(e=>e.id==="m2");
  assert.equal(m2.from,"sender");assert.equal(m2.to_kind,"mailbox");
  assert.equal(graph.nodes["emacs-control-123-456"],undefined);
});

test("the in-memory journal follows late arrivals and rows changed behind its back", t=>{
  const {record}=store(t);
  record.ingest([started(),event("parent",2,"turn_started",4000)]);
  assert.equal(record.query({at:"2025-01-01T00:00:03Z",reconcile:false}).nodes.parent.status,"idle");
  // A late outbox brings an event older than one already replayed.
  record.ingest([started("other",0),event("other",2,"turn_started",2000)]);
  const late=record.query({at:"2025-01-01T00:00:03Z",reconcile:false});
  assert.equal(late.nodes.other.status,"running");
  assert.deepEqual(record.journal().entries.map(entry=>entry.at),[...record.journal().entries.map(entry=>entry.at)].sort());
  // The same moment again is the remembered replay, until the journal changes.
  assert.equal(record.query({at:"2025-01-01T00:00:03Z",reconcile:false}),late);
  // A row removed by someone else is noticed, not replayed from memory.
  record.db.prepare("DELETE FROM graph_events WHERE agent_instance_id='other'").run();
  assert.equal(record.query({at:"2025-01-01T00:00:03Z",reconcile:false}).nodes.other,undefined);
  assert.equal(record.journal().entries.length,2);
});

test("materializing writes only the agents and edges whose state changed", t=>{
  const {record}=store(t);
  record.ingest([started(),started("child-1",1000)]);
  const stamp=()=>Object.fromEntries(record.db.prepare("SELECT agent_instance_id AS id,rowid FROM agent_instances").all().map(r=>[r.id,r.rowid]));
  const before=stamp();
  record.ingest([event("child-1",2,"turn_started",2000)]);
  const after=stamp();
  assert.equal(after.parent,before.parent,"an unchanged agent's row is left alone");
  assert.notEqual(after["child-1"],before["child-1"],"a changed agent's row is rewritten");
  assert.equal(JSON.parse(record.db.prepare("SELECT current_state_json AS s FROM agent_instances WHERE agent_instance_id='child-1'").get().s).status,"running");
});

test("only events that change what the page draws are marked as changes", t=>{
  const {record}=store(t);
  const events=[started("parent",0),
    event("parent",2,"heartbeat",1000),
    event("parent",3,"turn_started",2000),
    event("parent",4,"tool_started",3000),
    event("parent",5,"turn_started",4000), // already running
    event("parent",6,"turn_ended",5000),
    event("parent",7,"label",6000,{label:"renamed"}),
    event("parent",8,"spawn_requested",7000,{child_instance_id:"kid",spawn_id:"s1",label:"Kid"}),
    event("parent",9,"spawn_role",7500,{child_instance_id:"kid",spawn_id:"s1"}), // a child link, never drawn
    event("parent",10,"spawn_attempted",8000,{spawn_id:"s1",terminal_id:"term"}),
    event("parent",11,"invocation_ended",9000,{reason:"quit"})];
  const marked=[0,2,5,6,7,10].map(i=>events[i].event_id);
  assert.deepEqual(projectEvents(events,{reconcile:false,marks:true}).changes,marked);
  assert.equal(projectEvents(events,{reconcile:false}).changes,undefined,"marking is asked for");

  record.ingest(events);
  assert.deepEqual(record.changes().map(entry=>entry.event.event_id),marked);
  const time=offset=>new Date(Date.parse("2025-01-01T00:00:00Z")+offset).toISOString();
  assert.deepEqual(record.changedEvents({start:time(2000),limit:2}).map(e=>e.kind),["turn_started","turn_ended"]);
  assert.deepEqual(record.changedEvents({end:time(5000),tail:true,limit:1}).map(e=>e.kind),["turn_ended"]);
  const timeline=record.timeline({bins:3});
  assert.equal(timeline.total,events.length);
  assert.equal(timeline.changes,marked.length);
  assert.deepEqual(timeline.bins,[2,1,3]); // slices of 0–9 s: 0 2 | 5 | 6 7 9

  // A later heartbeat changes the journal but not the changes.
  record.ingest([event("parent",12,"heartbeat",10000)]);
  assert.deepEqual(record.changes().map(entry=>entry.event.event_id),marked);
});
