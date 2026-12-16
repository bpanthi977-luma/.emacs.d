import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";

export const GRAPH_SCHEMA_VERSION = 1;
export const EVENT_KINDS = new Set([
  "agent_started", "agent_resumed", "agent_inferred", "invocation_ended", "invocation_unknown",
  "turn_started", "turn_ended", "tool_started", "tool_ended", "retry", "heartbeat", "label",
  "spawn_requested", "spawn_role", "spawn_attempted", "spawn_finished", "child_matched",
  "wait_started", "wait_ended", "mail_sent", "mail_delivered", "mail_read", "mail_shell_deferred",
  "event_note",
]);

export function text(value, fallback = null) {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}
export function validId(value) {
  return text(value) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ? value : null;
}
export function validTime(value) {
  if (typeof value === "string" && value.trim()) {
    if (Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  } else if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value < 100000000000 ? value * 1000 : value).toISOString();
  }
  return null;
}
function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
export function validateEnvelope(event) {
  const value = object(event);
  const id = validId(value.agent_instance_id);
  if (value.schema_version !== GRAPH_SCHEMA_VERSION) throw new Error("unsupported schema_version");
  if (!id) throw new Error("invalid agent_instance_id");
  if (!Number.isSafeInteger(value.source_seq) || value.source_seq <= 0) throw new Error("invalid source_seq");
  const occurredAt = validTime(value.occurred_at);
  if (!occurredAt) throw new Error("invalid occurred_at");
  if (!EVENT_KINDS.has(value.kind)) throw new Error("unsupported event kind");
  const eventId = validId(value.event_id);
  if (!eventId) throw new Error("invalid event_id");
  if (!value.payload || typeof value.payload !== "object" || Array.isArray(value.payload)) {
    throw new Error("payload must be an object");
  }
  if (value.payload.agent_instance_id && value.payload.agent_instance_id !== id) {
    throw new Error("payload/envelope identity mismatch");
  }
  return { ...value, event_id: eventId, agent_instance_id: id, occurred_at: occurredAt,
    kind: value.kind, payload: value.payload };
}

/** Read without silently converting a broken boundary into a valid event. */
export function readOutbox(file) {
  let input;
  try { input = fs.readFileSync(file, "utf8"); } catch (error) { return { events: [], errors: [String(error)] }; }
  const finalLineComplete = input.endsWith("\n");
  const lines = input.split("\n");
  const events = [], errors = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try { events.push(validateEnvelope(JSON.parse(line))); }
    catch (error) {
      errors.push({ line: i + 1, error: String(error),
        incomplete_tail: i === lines.length - 1 && !finalLineComplete });
    }
  }
  events.sort((a, b) => a.source_seq - b.source_seq);
  return { events, errors };
}
export function readAck(directory) {
  try {
    const ack = JSON.parse(fs.readFileSync(path.join(directory, "ack.json"), "utf8"));
    if (Number.isSafeInteger(ack.up_to_seq) && ack.up_to_seq >= 0) return ack.up_to_seq;
  } catch { /* No checkpoint means the collector is still authoritative. */ }
  return 0;
}
function writeAck(directory, sequence) {
  if (!directory || sequence < 0) return;
  try {
    fs.mkdirSync(directory, {recursive:true,mode:0o700});
    const target = path.join(directory, "ack.json");
    const temporary = path.join(directory, `.ack.${process.pid}.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify({up_to_seq:sequence,acknowledged_at:new Date().toISOString()}) + "\n",
        {mode:0o600});
      fs.renameSync(temporary, target);
    } finally { try { fs.unlinkSync(temporary); } catch { /* Already renamed. */ } }
  } catch { /* The SQL cursor still prevents an unbounded duplicate backlog. */ }
}

function blankNode(id, event) {
  return { id, root_trace_id:null, parent_instance_id:null, spawn_id:null,
    runtime_type:"unknown", label:id.slice(0,10), role:"unknown", status:"unknown",
    first_seen_at:event.occurred_at, last_event_at:event.occurred_at, heartbeat_at:null,
    terminal_id:null, session_id:null, cwd:null, process:null, model:null, exit_reason:null,
    explicit_spawn:false, session_started:false, conflicts:[] };
}
function edgeKey(kind,id) { return `${kind}:${id}`; }
/** Emacs's own journal: observations about other agents, never an agent. */
export const CONTROL_PREFIX = "emacs-control-";
export function isControlWriter(id) { return typeof id === "string" && id.startsWith(CONTROL_PREFIX); }
export function projectEvents(events, options = {}) {
  const at = options.at ? validTime(options.at) : null;
  if (options.at && !at) throw new Error(`Invalid --at timestamp: ${options.at}`);
  const reconciling = options.reconcile !== false && !at;
  const nodes = new Map(), edges = new Map(), spawns = new Map(), messages = new Map();
  const conflicts = [];
  // Who held a terminal or agent session at each moment of replay.  A mail
  // endpoint or legacy coordinator named only by terminal resolves through
  // these, and the result is labelled with that evidence, never as identity.
  const terminals = new Map(), sessions = new Map();
  const now = options.now || new Date().toISOString();
  const ordered = events.filter(e => !at || e.occurred_at <= at).map((e, index) => ({e,index}))
    .sort((a,b) => a.e.occurred_at.localeCompare(b.e.occurred_at) ||
      (a.e.agent_instance_id===b.e.agent_instance_id ? a.e.source_seq-b.e.source_seq : 0) ||
      a.e.agent_instance_id.localeCompare(b.e.agent_instance_id) || a.index-b.index);
  // With options.marks, note which events change what the page draws: an
  // agent appearing, or its status, label, parent or runtime changing; or a
  // drawn relationship appearing.  Every node and edge an event touches goes
  // through node() or edge(), which remember how it looked before; once the
  // event is applied, a different look marks it.  Heartbeats, tool counts
  // and repeated turns leave everything as it was.
  const marking = Boolean(options.marks), changes = [];
  let touched = null, marked = null;
  const nodeLook = n => n && `${n.status}\0${n.label}\0${n.parent_instance_id}\0${n.runtime_type}`;
  const edgeLook = e => e && `${e.from}\0${e.to}`;
  function settle() {
    if (!touched) return;
    for (const [key,before] of touched) {
      const after = key.startsWith("n:") ? nodeLook(nodes.get(key.slice(2))) : edgeLook(edges.get(key.slice(2)));
      if (after !== before) { changes.push(marked.event_id); break; }
    }
    touched = null;
  }
  function node(id, event, fields = {}) {
    if (!validId(id)) id = `invalid-${randomUUID()}`;
    let n = nodes.get(id);
    if (touched && !touched.has(`n:${id}`)) touched.set(`n:${id}`,nodeLook(n));
    if (!n) { n = blankNode(id,event); nodes.set(id,n); }
    for (const [key,value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      // Identity is first-writer-wins; build up from an actually present absent
      // field, never let late delivery or a status update claim a new parent.
      if (["parent_instance_id","root_trace_id","spawn_id","terminal_id","session_id"].includes(key)) {
        if (n[key] && n[key] !== value) {
          const problem = {node:id,field:key,kept:n[key],ignored:value,event_id:event.event_id};
          n.conflicts.push(problem); conflicts.push(problem); continue;
        }
      }
      n[key] = value;
      if (key === "terminal_id") terminals.set(value,id);
      if (key === "session_id") sessions.set(value,id);
    }
    n.last_event_at = n.last_event_at > event.occurred_at ? n.last_event_at : event.occurred_at;
    n.first_seen_at = n.first_seen_at < event.occurred_at ? n.first_seen_at : event.occurred_at;
    n.root_trace_id ||= id;
    return n;
  }
  function edge(kind,id,event,fields = {}) {
    let e = edges.get(edgeKey(kind,id));
    // The page never draws the child link that mirrors a spawn.
    if (touched && kind !== "child" && !touched.has(`e:${edgeKey(kind,id)}`)) touched.set(`e:${edgeKey(kind,id)}`,edgeLook(e));
    if (!e) {
      e = {id,kind,first_at:event.occurred_at,last_at:event.occurred_at,status:"recorded"};
      edges.set(edgeKey(kind,id),e);
    }
    for (const [key,value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      if (["from","to","child_instance_id","parent_instance_id","root_trace_id","terminal_id"].includes(key) &&
          e[key] && e[key] !== value) {
        conflicts.push({edge:`${kind}:${id}`,field:key,kept:e[key],ignored:value,event_id:event.event_id});
        continue;
      }
      e[key] = value;
    }
    e.last_at = e.last_at > event.occurred_at ? e.last_at : event.occurred_at;
    e.status = ({"spawn_requested":"requested","spawn_attempted":"attempted","spawn_finished":"finished",
      "mail_sent":"unread","mail_read":"read"})[event.kind] || fields.status || e.status;
    return e;
  }
  function resolve(kind,key) {
    return kind === "terminal" ? terminals.get(key) : kind === "session" ? sessions.get(key) : undefined;
  }
  function party(value,event) {
    if (!value || typeof value !== "object") return {kind:"unknown",id:"unknown"};
    if (validId(value.agent_instance_id)) return {kind:"agent",id:value.agent_instance_id};
    const terminal = text(value.terminal_id);
    const kind = terminal ? "terminal" : text(value.kind), key = terminal || text(value.key);
    if (kind && key) {
      const agent = resolve(kind,key);
      return agent ? {kind:"agent",id:agent,evidence:kind} : {kind:String(kind),id:String(key)};
    }
    return {kind:"unknown",id:"unknown"};
  }
  const SUBJECTLESS = new Set(["spawn_requested","spawn_role","spawn_attempted","spawn_finished",
    "mail_sent","mail_delivered","mail_read","mail_shell_deferred"]);
  for (const {e:event,index} of ordered) {
    settle();
    if (marking) { touched = new Map(); marked = event; }
    const p = event.payload;
    // An agent's events are about itself.  A control-plane event is about the
    // agent its subject names, or (legacy spawns, mail) about no agent at all.
    const control = isControlWriter(event.agent_instance_id);
    const id = control ? validId(p.subject_instance_id) : event.agent_instance_id;
    if (!id && !SUBJECTLESS.has(event.kind)) continue;
    const n = id ? node(id,event, text(p.root_trace_id) ? {root_trace_id:p.root_trace_id} : {}) : null;
    if (["agent_started","agent_resumed","agent_inferred"].includes(event.kind)) {
      if (control) n.started_evidence = text(p.evidence,"emacs-control");
      node(id,event,{runtime_type:text(p.runtime_type,"pi"),role:text(p.role,"interactive"),
        label:text(p.task_label,text(p.label,n.label)),terminal_id:text(p.terminal_id),
        session_id:text(p.session_id),cwd:text(p.cwd),process:object(p.process),model:object(p.model),
        parent_instance_id:validId(p.parent_instance_id),spawn_id:text(p.spawn_id),
        agent_revision:text(p.session_file)} );
      n.session_started = true;
      if (event.kind === "agent_resumed") n.resume_count = (n.resume_count || 0) + 1;
      if (n.status !== "stopped") n.status = "idle";
    } else if (event.kind === "heartbeat") {
      n.heartbeat_at = event.occurred_at;
      if (!["stopped","unknown"].includes(n.status)) n.status ||= "idle";
    } else if (event.kind === "turn_started") {
      if (n.status !== "stopped") n.status = "running"; n.turns = (n.turns||0)+1;
      if (p.model) n.model = object(p.model);
    } else if (event.kind === "turn_ended") {
      n.turn_status = text(p.stop_reason) ? String(p.stop_reason) : undefined;
      if (["error","aborted"].includes(p.stop_reason)) n.status = p.stop_reason;
      else if (n.status !== "stopped") n.status = "idle";
    } else if (event.kind === "invocation_ended") {
      // The first observed end wins: a later terminal close must not replace
      // the agent's own reason for having stopped.
      if (n.status !== "stopped") { n.status = "stopped"; n.exit_reason = text(p.reason); }
    } else if (event.kind === "invocation_unknown") {
      // Losing sight of a process that already reported its own end is not
      // new evidence about it.
      if (n.status !== "stopped") {
        n.previous_status ||= n.status; n.status = "unknown"; n.exit_reason = text(p.reason);
      }
    } else if (event.kind === "label") {
      n.label = text(p.label,n.label);
    } else {

      if (["spawn_requested","spawn_role"].includes(event.kind)) {
        const childId = validId(p.child_instance_id);
        const spawnId = text(p.spawn_id);
        if (childId && spawnId) {
          // A parent exists only when the spawner named itself.  Without one
          // the child is a root; its coordinator's terminal may still be shown
          // as inferred ancestry, distinct from a spawn edge.
          const parentId = !id ? null : id === childId ? n.parent_instance_id : id;
          const child = node(childId,event,{root_trace_id:text(p.root_trace_id)||n?.root_trace_id,
            parent_instance_id:parentId,
            runtime_type:text(p.runtime_type,"pi"),label:text(p.label),
            spawn_id:spawnId,cwd:text(p.cwd),explicit_spawn:Boolean(parentId)});
          if (event.kind === "spawn_requested" && !child.session_started && child.status === "unknown") child.status = "starting";
          if (parentId) {
            const tail = event.kind === "spawn_role" ? "child" : "spawn";
            edge(tail,spawnId,event,{from:parentId,to:childId,parent_instance_id:parentId,child_instance_id:childId,
              root_trace_id:text(p.root_trace_id),runtime_type:text(p.runtime_type),
              spawner:text(p.spawner),tool_call_id:text(p.spawn_tool_call_id),
              observed_by:control?"emacs-control":undefined});
          } else if (event.kind === "spawn_requested") {
            const ref = object(p.parent_ref), inferred = resolve(text(ref.kind),text(ref.key));
            if (inferred && inferred !== childId) edge("child_inferred",spawnId,event,{from:inferred,to:childId,
              evidence:`coordinator_${ref.kind}`,spawner:text(p.spawner)});
          }
          const state = {id:spawnId,from:parentId,to:childId,tool_call_id:text(p.spawn_tool_call_id),
            requested_at:event.occurred_at,status:"requested"};
          if (!spawns.has(spawnId)) spawns.set(spawnId,state);
        }
      } else if (event.kind === "spawn_attempted") {
        const spawn = spawns.get(text(p.spawn_id));
        if (spawn) spawn.status = "attempted";
        if (spawn && spawn.to) {
          const child = node(spawn.to,event);
          node(spawn.to,event,{terminal_id:text(p.terminal_id)});
          child.process ||= object(p.process);
          if (edges.has(edgeKey("spawn",spawn.id))) edge("spawn",spawn.id,event,{});
        }
      } else if (event.kind === "spawn_finished") {
        const spawn = spawns.get(text(p.spawn_id));
        if (spawn) {
          spawn.status = "finished"; spawn.exit_code = p.exit_code; spawn.finished_at = event.occurred_at;
          if (spawn.to) {
            const child = node(spawn.to,event);
            if (!child.session_started) child.status = p.error || p.exit_code !== 0 ? "launch_failed" : "unknown";
          }
          if (edges.has(edgeKey("spawn",spawn.id))) edge("spawn",spawn.id,event,{exit_code:p.exit_code});
        }
      } else if (event.kind === "child_matched") {
        edge("child_inferred",text(p.child_instance_id),event,{from:id,to:text(p.child_instance_id),
          evidence:"process-ancestry"});
      } else if (["wait_started","wait_ended"].includes(event.kind)) {
        edge("supervision",text(p.wait_id||p.target_instance_id),event,{from:id,
          to:text(p.target_instance_id),status:event.kind === "wait_started" ? "waiting" : "returned",
          target_descriptor:object(p.target)});
      } else if (["mail_sent","mail_delivered","mail_read","mail_shell_deferred"].includes(event.kind)) {
        const messageId = text(p.message_id);
        if (messageId) {
          const from = party(p.from,event), to = party(p.to,event);
          let message = messages.get(messageId);
          if (!message) message = {id:messageId,from,to,subject:text(p.subject),
            first_event_at:event.occurred_at,status:"unknown"};
          if (message.status === "unknown") {
            if (from.kind === "agent") message.from = from;
            if (to.kind === "agent") message.to = to;
            if (message.status === "unknown" || !message.subject) message.subject = text(p.subject,message.subject);
          }
          message.status = event.kind === "mail_read" ? "read" :
            event.kind === "mail_delivered" ? "delivered" :
            event.kind === "mail_shell_deferred" ? "deferred" :
            event.kind === "mail_sent" && message.status === "unknown" ? "unread" : message.status;
          const mEdge = edge("message",messageId,event,{from:from.id,to:to.id,
            from_kind:from.kind,to_kind:to.kind,subject:text(p.subject),message_type:text(p.message_type),
            status:message.status});
          mEdge.status = message.status;
          messages.set(messageId,message);
        }
      } else if (["tool_started","tool_ended","retry"].includes(event.kind)) {
        // Counts only. Commands, prompt bodies and token deltas do not belong
        // in identity/journal rows or graph payloads.
        if (event.kind === "tool_started") n.tool_calls = (n.tool_calls||0)+1;
        if (event.kind === "retry") n.retries = (n.retries||0)+1;
      }
    }
  }
  settle();
  for (const n of nodes.values()) {
    if (at && n.heartbeat_at && n.heartbeat_at > at) n.heartbeat_at = null;
    if (reconciling && n.status==="starting" && !n.session_started) {
      if(Date.parse(now)-Date.parse(n.first_seen_at)>120000) {
        n.previous_status=n.status;n.status="stale";n.liveness_evidence="launch_observation_stale";
      }
    }
    if (reconciling && ["idle","running","error","aborted"].includes(n.status)) {
      const pid = n.process?.pid;
      const host = n.process?.hostname;
      const start = n.process?.start_time;
      if (host === os.hostname() && Number.isInteger(pid) && pid > 0 && typeof start === "string") {
        const result = spawnSync("ps",["-o","lstart=","-p",String(pid)],{encoding:"utf8",timeout:1000});
        if (result.status === 0 && result.stdout.trim() !== start.trim()) {
          n.previous_status=n.status; n.status="disconnected"; n.liveness_evidence="pid_start_mismatch";
        } else n.liveness_evidence = result.status === 0 ? "pid_start_match" : "process_unavailable";
      }
      const heartbeat = n.heartbeat_at || n.process?.observed_at || n.last_event_at;
      if (Date.parse(now)-Date.parse(heartbeat) > 120000 && n.liveness_evidence !== "pid_start_match") {
        n.previous_status=n.status; n.status="stale";
      }
    }
  }
  for (const n of nodes.values()) if (n.parent_instance_id === n.id) {
    // Preserve the self-reference as raw evidence/conflict but prevent it from
    // turning every downstream traversal into a recursive tree cycle.
    conflicts.push({node:n.id,field:"parent_instance_id",self_reference:true});
  }
  const roots = [...nodes.values()].filter(n => !n.parent_instance_id ||
    n.parent_instance_id===n.id || !nodes.has(n.parent_instance_id)).map(n=>n.id).sort();
  const selected = ordered.map(({e,index}) => ({id:e.event_id,kind:e.kind,
    agent_instance_id:e.agent_instance_id,source_seq:e.source_seq,occurred_at:e.occurred_at,
    recorded_at:e.recorded_at,payload:e.payload,journal_index:index}));
  const range = {earliest:selected.length?selected.map(e=>e.occurred_at).sort()[0]:null,
    latest:selected.length?selected.map(e=>e.occurred_at).sort().at(-1):null,
    at,now,is_historical:Boolean(at)};
  return {schema_version:GRAPH_SCHEMA_VERSION,range,nodes:Object.fromEntries([...nodes.values()].map(n=>[n.id,n])),
    edges:[...edges.values()].sort((a,b)=>a.first_at.localeCompare(b.first_at)||a.id.localeCompare(b.id)),
    roots,spawns:[...spawns.values()],messages:[...messages.values()],events:selected,
    conflicts,counts:{nodes:nodes.size,edges:edges.size,events:selected.length},
    ...(marking ? {changes} : {})};
}

export const GRAPH_TABLES = [
  `CREATE TABLE IF NOT EXISTS graph_events (
       sequence INTEGER PRIMARY KEY AUTOINCREMENT,
       event_id TEXT NOT NULL UNIQUE,
       agent_instance_id TEXT NOT NULL,
       source_seq INTEGER NOT NULL,
       schema_version INTEGER NOT NULL,
       kind TEXT NOT NULL,
       occurred_at TEXT NOT NULL,
       recorded_at TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       UNIQUE(agent_instance_id, source_seq))`,
  `CREATE INDEX IF NOT EXISTS graph_journal_time ON graph_events(occurred_at, sequence)`,
  `CREATE INDEX IF NOT EXISTS graph_journal_agent ON graph_events(agent_instance_id, source_seq)`,
  `CREATE TABLE IF NOT EXISTS graph_outbox_acks (
       agent_instance_id TEXT PRIMARY KEY,
       up_to_seq INTEGER NOT NULL,
       acknowledged_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS agent_instances (
       agent_instance_id TEXT PRIMARY KEY,
       root_trace_id TEXT NOT NULL,
       parent_instance_id TEXT,
       runtime_type TEXT,
       label TEXT,
       current_state_json TEXT NOT NULL,
       first_seen_at TEXT NOT NULL,
       last_event_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS agent_instance_trace ON agent_instances(root_trace_id,first_seen_at)`,
  `CREATE TABLE IF NOT EXISTS graph_edges (
       edge_kind TEXT NOT NULL,
       edge_id TEXT NOT NULL,
       first_at TEXT NOT NULL,
       last_at TEXT NOT NULL,
       state_json TEXT NOT NULL,
       PRIMARY KEY(edge_kind,edge_id))`,
  `CREATE INDEX IF NOT EXISTS graph_edge_time ON graph_edges(edge_kind,first_at)`,
  `CREATE TABLE IF NOT EXISTS graph_ingest_errors (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       file_path TEXT NOT NULL, line_number INTEGER, error TEXT NOT NULL,
       observed_at TEXT NOT NULL, UNIQUE(file_path,line_number,error))`,
];
export class ConflictError extends Error {
  constructor(id,sourceSeq) {
    super(`Conflicting event at ${id}/${sourceSeq}`);
    this.agent_instance_id=id;this.source_seq=sourceSeq;
  }
}

export class GraphStore extends EventEmitter {
  constructor({file,outboxRoot,rootDir,directory}) {
    super();
    this.file = file;
    this.outboxRoot = outboxRoot || process.env.AGENT_GRAPH_OUTBOX_ROOT ||
      path.join(os.homedir(),".pi/agent/graph-outbox");
    this.rootDir = rootDir || directory || path.dirname(file);
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;${GRAPH_TABLES.join(";")};`);
    this.insert = this.db.prepare(`INSERT INTO graph_events
      (event_id,agent_instance_id,source_seq,schema_version,kind,occurred_at,recorded_at,payload_json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(agent_instance_id,source_seq) DO NOTHING`);
    this.compare = this.db.prepare(`SELECT event_id,source_seq,schema_version,kind,occurred_at,payload_json
      FROM graph_events WHERE agent_instance_id=? AND source_seq=?`);
    this.ack = this.db.prepare(`INSERT INTO graph_outbox_acks VALUES(?,?,?)
      ON CONFLICT(agent_instance_id) DO UPDATE SET up_to_seq=MAX(up_to_seq,excluded.up_to_seq),
      acknowledged_at=excluded.acknowledged_at`);
    this.savedAck = this.db.prepare("SELECT up_to_seq FROM graph_outbox_acks WHERE agent_instance_id=?");
    // Older drafts accidentally used a maximum, not a prefix. Repair it
    // before accepting input so a forward pointer hides no retained event.
    for(const row of this.db.prepare("SELECT agent_instance_id FROM graph_outbox_acks").all()) {
      const prefix=this.durablePrefix(row.agent_instance_id,0);
      this.db.prepare("UPDATE graph_outbox_acks SET up_to_seq=? WHERE agent_instance_id=?")
        .run(prefix,row.agent_instance_id);
    }
    this.scanning = false;
    this.version = 0;
  }
  close() { this.db.close(); this.removeAllListeners(); }
  durablePrefix(id,saved = this.savedAck.get(id)?.up_to_seq||0) {
    // The SQL checkpoint is already within this transaction. Advance by one
    // while the expected source_seq exists; holes provision no acknowledgement.
    const rows=this.db.prepare(`SELECT source_seq FROM graph_events
      WHERE agent_instance_id=? AND source_seq>? ORDER BY source_seq`).all(id,saved);
    let prefix=saved;
    for(const row of rows) {if(row.source_seq!==prefix+1)break;prefix++;}
    return prefix;
  }
  ingest(events,{directory,directories} = {}) {
    const ordered = [...events].sort((a,b)=>a.agent_instance_id.localeCompare(b.agent_instance_id)||a.source_seq-b.source_seq);
    let accepted=0,duplicates=0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const candidate of ordered) {
        const event=validateEnvelope(candidate), before = this.compare.get(event.agent_instance_id,event.source_seq);
        if (before) {
          const expected = {event_id:event.event_id,source_seq:event.source_seq,
            schema_version:event.schema_version,kind:event.kind,occurred_at:event.occurred_at,
            payload_json:JSON.stringify(event.payload)};
          if (Object.keys(expected).some(key=>before[key]!==expected[key])) {
            throw new ConflictError(event.agent_instance_id,event.source_seq);
          }
          duplicates++;
        } else {
          const time = new Date().toISOString();
          this.insert.run(event.event_id,event.agent_instance_id,event.source_seq,event.schema_version,
            event.kind,event.occurred_at,time,JSON.stringify(event.payload));
          accepted++;
        }
      }
      const byId = new Map();
      for (const event of ordered) {
        const high = Math.max(byId.get(event.agent_instance_id)||0,event.source_seq);
        byId.set(event.agent_instance_id,high);
      }
      const stamp = new Date().toISOString();
      for (const [id] of byId) this.ack.run(id,this.durablePrefix(id),stamp);
      // Transaction ownership is separate from which rows to project.
      // Materialize the FULL journal inside this existing transaction.
      this.refreshMaterialized(null,true);
      this.db.exec("COMMIT");
    } catch(error) { this.db.exec("ROLLBACK"); throw error; }
    for (const [id] of this.savedSequences(ordered)) {
      const prefix=this.savedAck.get(id)?.up_to_seq||0;
      const target=directories?.get(id)||directory;
      if (target && (!fs.existsSync(path.join(target,"ack.json")) ||
          readAck(target)!==prefix)) writeAck(target,prefix);
    }
    if (accepted) {
      this.version++;
      // Listeners only learn that the graph changed; one that wants it
      // queries. Projecting here would cost a whole replay per ingest.
      this.emit("change",{accepted,duplicates});
    }
    return {accepted,duplicates};
  }
  savedSequences(events) {
    const result=new Map();
    for(const e of events) result.set(e.agent_instance_id,Math.max(result.get(e.agent_instance_id)||0,e.source_seq));
    return result;
  }
  scan() {
    if (this.scanning) return {accepted:0,duplicates:0,skipped:"already-running",errors:[]};
    let entries=[];
    try { entries = fs.existsSync(this.outboxRoot) ?
      fs.readdirSync(this.outboxRoot,{withFileTypes:true}).filter(d=>d.isDirectory()&&validId(d.name)) : []; }
    catch(error) { return {accepted:0,duplicates:0,errors:[String(error)]}; }
    let accepted=0,duplicates=0,pending=[];
    const errors=[],directories=new Map();
    this.scanning=true;
    try {
      for (const entry of entries) {
        const directory=path.join(this.outboxRoot,entry.name);
        const saved=this.savedAck.get(entry.name)?.up_to_seq||0;
        // ack.json is not database-scoped. Only this DB's contiguous durable
        // prefix can skip any event retained in an outbox. Directory read
        // order carries no causality; replay derives roots and children.
        const input = readOutbox(path.join(directory,"events.jsonl"));
        for(const issue of input.errors) {
          const reason = `${entry.name}:${issue.line ?? "file"} ${issue.error}`;
          errors.push(reason);
          if (!issue.incomplete_tail) {
            this.recordScanError(path.join(directory,"events.jsonl"),issue.line,String(issue.error));
          }
        }
        directories.set(entry.name,directory);
        const own=input.events.filter(event=>event.source_seq>saved);
        pending.push(...own);
      }
      const group=new Map();
      for(const event of pending) {
        if(!group.has(event.agent_instance_id))group.set(event.agent_instance_id,[]);
        group.get(event.agent_instance_id).push(event);
      }
      const batches=[...group.values()];
      // One recovery transaction replaces hundreds of full rebuilds. The
      // conflict-aware path also retains a diagnostic sole bad duplicate.
      if(batches.length) {
        const result=this.ingestMany(batches,directories);
        accepted=result.accepted;duplicates=result.duplicates;errors.push(...result.errors);
      }
    } finally { this.scanning=false; }
    return {accepted,duplicates,errors};
  }
  recordScanError(file,line,error) {
    this.db.prepare(`INSERT INTO graph_ingest_errors
      (file_path,line_number,error,observed_at) VALUES(?,?,?,?)
      ON CONFLICT(file_path,line_number,error) DO NOTHING`)
      .run(file,line ?? 0,error,new Date().toISOString());
  }
  ingestMany(batches,directories) {
    // The standard transactional operation consumes each batch in one window;
    // the caller's grouping does not weaken uniqueness, checkpoint or lineage
    // rules. Conflict quarantine is the same without additional wizardry.
    let accepted=0,duplicates=0;const errors=[];
    try {
      const result=this.ingest(batches.flat(),{directories});
      return {accepted:result.accepted,duplicates:result.duplicates,errors};
    } catch(error) {
      if(!(error instanceof ConflictError))throw error;
      const id=error.agent_instance_id;
      const reason=`${id}: ingestion failed: ${String(error)}`;errors.push(reason);
      const dir=directories.get(id);if(dir)this.recordScanError(path.join(dir,"events.jsonl"),error.source_seq||0,reason);
      const remaining=batches.filter(batch=>batch[0].agent_instance_id!==id);
      if(remaining.length) {
        const result=this.ingestMany(remaining,directories);
        accepted=result.accepted;duplicates=result.duplicates;errors.push(...result.errors);
      }
    }
    return {accepted,duplicates,errors};
  }
  refreshMaterialized(events=undefined,insideTransaction=false) {
    const ownTransaction=!insideTransaction && events===undefined;
    if(ownTransaction) this.db.exec("BEGIN IMMEDIATE");
    try {
      // null means load the journal inside the caller's transaction, not no
      // events. Only an explicitly supplied empty array means project zero.
      const journal=events==null ? this.journal() : null;
      const projection = projectEvents(journal ? journal.entries.map(entry=>entry.event)
        : events.map(row=>this.publicEvent(row)),{reconcile:false,marks:Boolean(journal)});
      // The same replay says which events changed the graph; keep that for
      // the timeline rather than replaying again when it is asked for.
      if(journal) this.rememberChanges(journal,projection.changes);
      // Every ingest lands here, so rewriting all 9.5k agents and 16k edges
      // each time blocked the collector for a second. Only rows whose state
      // changed are written, compared against what the tables hold, so a
      // table edited behind our back is still repaired.
      const sync=(table,keyOf,rows,write,remove)=>{
        const stored=new Map(this.db.prepare(table).all().map(row=>[row.key,row.data]));
        for(const row of rows) {
          const key=keyOf(row),data=JSON.stringify(row);
          if(stored.get(key)!==data) write(row,data);
          stored.delete(key);
        }
        for(const key of stored.keys()) remove(key);
      };
      const putNode=this.db.prepare(`INSERT OR REPLACE INTO agent_instances VALUES(?,?,?,?,?,?,?,?)`);
      const dropNode=this.db.prepare("DELETE FROM agent_instances WHERE agent_instance_id=?");
      sync("SELECT agent_instance_id AS key,current_state_json AS data FROM agent_instances",
        node=>node.id,Object.values(projection.nodes),
        (node,data)=>putNode.run(node.id,node.root_trace_id,node.parent_instance_id,node.runtime_type,node.label,
          data,node.first_seen_at,node.last_event_at),
        key=>dropNode.run(key));
      const putEdge=this.db.prepare("INSERT OR REPLACE INTO graph_edges VALUES(?,?,?,?,?)");
      const dropEdge=this.db.prepare("DELETE FROM graph_edges WHERE edge_kind||char(0)||edge_id=?");
      sync("SELECT edge_kind||char(0)||edge_id AS key,state_json AS data FROM graph_edges",
        edge=>`${edge.kind}\0${edge.id}`,projection.edges,
        (edge,data)=>putEdge.run(edge.kind,edge.id,edge.first_at,edge.last_at,data),
        key=>dropEdge.run(key));
      if(ownTransaction) this.db.exec("COMMIT");
    } catch(error) { if(ownTransaction) this.db.exec("ROLLBACK"); throw error; }
  }
  /** The parsed journal in replay order, kept in memory between queries.
   *
   * Every query replays the journal from the start, and reading and parsing
   * 110k rows from SQLite took longer than the replay itself. So the parsed
   * events stay here and a query reads only rows added since. The cache is
   * checked against the table's newest sequence and row count, so rows added
   * or removed by anyone else, or a rolled-back ingest, start it over. */
  journal() {
    const head=this.db.prepare("SELECT coalesce(max(sequence),0) AS last,count(*) AS count FROM graph_events").get();
    let cache=this.journalCache;
    if(cache&&cache.last===head.last&&cache.count===head.count) return cache;
    if(!cache||head.last<cache.last||head.count<cache.count) cache={entries:[],last:0,count:0};
    const rows=this.db.prepare("SELECT * FROM graph_events WHERE sequence>? ORDER BY sequence").all(cache.last);
    let entries=cache.entries.concat(rows.map(row=>({at:row.occurred_at,sequence:row.sequence,event:this.publicEvent(row)})));
    if(entries.length!==head.count) // a row disappeared below the newest: read it all again
      entries=this.db.prepare("SELECT * FROM graph_events").all()
        .map(row=>({at:row.occurred_at,sequence:row.sequence,event:this.publicEvent(row)}));
    // Replay order is time, then arrival; a late outbox brings old times.
    const before=(a,b)=>a.at<b.at||a.at===b.at&&a.sequence<b.sequence;
    if(entries.some((entry,i)=>i&&before(entry,entries[i-1]))) entries.sort((a,b)=>before(a,b)?-1:before(b,a)?1:0);
    this.journalCache={entries,last:head.last,count:head.count,stamp:(this.journalCache?.stamp||0)+1};
    this.projections=new Map();
    return this.journalCache;
  }
  rememberChanges(journal,ids) {
    const changed=new Set(ids);
    this.changeCache={stamp:journal.stamp,entries:journal.entries.filter(entry=>changed.has(entry.event.event_id))};
  }
  /** The journal entries that change what the page draws, in replay order.
   * Playback and stepping move through these: a heartbeat or a tool call
   * would be a frame where nothing moves. */
  changes() {
    const journal=this.journal();
    if(this.changeCache?.stamp!==journal.stamp)
      this.rememberChanges(journal,projectEvents(journal.entries.map(entry=>entry.event),{reconcile:false,marks:true}).changes);
    return this.changeCache.entries;
  }
  /** The graph-changing events in [start, end], oldest first; with tail, the
   * newest `limit' of them. */
  changedEvents({start=null,end=null,limit=1000,tail=false}={}) {
    const entries=this.changes(),bound=limit===Infinity?Infinity:Math.min(Math.max(Number(limit)||1000,1),10000);
    const first=(time,inclusive)=>{let low=0,high=entries.length;
      while(low<high) {const mid=(low+high)>>1;if(entries[mid].at<time||!inclusive&&entries[mid].at===time)low=mid+1;else high=mid;}
      return low;};
    const from=start?first(start,true):0,to=end?first(end,false):entries.length;
    const slice=tail?entries.slice(Math.max(from,to-bound),to):entries.slice(from,Math.min(to,from+bound));
    return slice.map(entry=>entry.event);
  }
  /** How many graph-changing events fell in each of `bins' equal slices of
   * [start, end] (default: the whole journal), for the timeline's tick
   * marks.  earliest, latest and total still describe every event. */
  timeline({start=null,end=null,bins=200}={}) {
    const bounds=this.db.prepare("SELECT min(occurred_at) AS earliest,max(occurred_at) AS latest,count(*) AS total FROM graph_events").get();
    const count=Math.min(Math.max(Math.floor(Number(bins))||200,1),2000);
    const from=start||bounds.earliest,to=end||bounds.latest;
    const result={earliest:bounds.earliest,latest:bounds.latest,total:bounds.total,changes:0,start:from,end:to,bins:new Array(count).fill(0)};
    if(!from||!to) return result;
    const low=Date.parse(from),span=Math.max(1,Date.parse(to)-low);
    for(const event of this.changedEvents({start:from,end:to,limit:Infinity})) {
      result.changes++;
      result.bins[Math.min(count-1,Math.floor((Date.parse(event.occurred_at)-low)/span*count))]++;
    }
    return result;
  }
  publicEvent(row) {
    return {event_id:row.event_id,agent_instance_id:row.agent_instance_id,source_seq:row.source_seq,
      schema_version:row.schema_version,kind:row.kind,occurred_at:row.occurred_at,
      recorded_at:row.recorded_at,payload:JSON.parse(row.payload_json)};
  }
  rows({at,start,end,kind,agent,root,limit=1000,before=null,tail=false}={}) {
    const clauses=[],params=[];
    if(at) {const time=validTime(at);if(!time)throw new Error("Invalid at timestamp");clauses.push("occurred_at<=?");params.push(time);}
    if(start) {clauses.push("occurred_at>=?");params.push(validTime(start));params[params.length-1] ||= start;}
    if(end) {clauses.push("occurred_at<=?");params.push(validTime(end) || end);}
    if(kind) {clauses.push("kind=?");params.push(kind);}
    if(agent) {clauses.push("agent_instance_id=?");params.push(agent);}
    if(root) {clauses.push("agent_instance_id IN (SELECT agent_instance_id FROM agent_instances WHERE root_trace_id=?)");params.push(root);}
    if(before) {clauses.push("sequence<?");params.push(before);}
    clauses.push("1=1");
    const bound=Math.min(Math.max(Number(limit)||1000,1),10000000);
    // tail: the newest `limit' matches, still returned oldest first.  A
    // timeline needs the recent end of a journal longer than its window.
    if(tail) return this.db.prepare(`SELECT * FROM graph_events WHERE ${clauses.join(" AND ")}
      ORDER BY occurred_at DESC,sequence DESC LIMIT ?`).all(...params,bound).reverse();
    return this.db.prepare(`SELECT * FROM graph_events WHERE ${clauses.join(" AND ")}
      ORDER BY occurred_at,sequence LIMIT ?`).all(...params,bound);
  }
  query(options={}) {
    if(options.at && !validTime(options.at)) throw new Error(`Invalid at: ${options.at}`);
    if(options.kind||options.agent||options.limit) {
      const rows=this.rows({at:options.at,kind:options.kind,agent:options.agent,limit:options.limit||10000000});
      return projectEvents(rows.map(row=>this.publicEvent(row)),{at:options.at,reconcile:options.reconcile});
    }
    // Scrubbing and playback ask for the same few moments again and again,
    // and an agent's detail is asked for at the moment just drawn, so recent
    // replays are kept until the journal changes. The live graph is checked
    // against running processes, so it is kept only for a second.
    const at=options.at?validTime(options.at):null,journal=this.journal();
    const live=!at&&options.reconcile!==false;
    const key=`${at}|${options.reconcile!==false}`,hit=this.projections.get(key);
    if(hit&&(!live||Date.now()-hit.made<1000)) {
      this.projections.delete(key);this.projections.set(key,hit);return hit.graph;
    }
    let end=journal.entries.length;
    if(at) {let low=0;while(low<end) {const mid=(low+end)>>1;if(journal.entries[mid].at<=at)low=mid+1;else end=mid;}}
    const graph=projectEvents(journal.entries.slice(0,end).map(entry=>entry.event),{at:options.at,reconcile:options.reconcile});
    this.projections.set(key,{graph,made:Date.now()});
    while(this.projections.size>6) this.projections.delete(this.projections.keys().next().value);
    return graph;
  }
}

/** A small read-only, token-protected HTTP view of the collector. */
export async function httpJson(request,limit=2_000_000) {
  let body=""; request.setEncoding("utf8");
  for await(const chunk of request) {
    body+=chunk;
    if(body.length>limit) {const error=new Error("request too large");error.code="too_large";throw error;}
  }
  if(!body) return {};
  return JSON.parse(body);
}
