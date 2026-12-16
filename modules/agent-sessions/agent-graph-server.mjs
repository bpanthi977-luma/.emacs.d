import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { GraphStore, ConflictError, httpJson, validTime } from "./agent-graph.mjs";

const ownDir=path.dirname(fileURLToPath(import.meta.url));
/** A fingerprint of the collector's own code on disk.  Node loads modules
 * once, so a collector that outlives an edit keeps running the old code;
 * comparing the fingerprint it loaded with the files now on disk tells Emacs
 * when to restart it.  The page files are served from disk on every request
 * and need no restart, so they are not part of it. */
export function codeVersion() {
  const hash=crypto.createHash("sha256");
  for(const name of ["agent-graph-server.mjs","agent-graph.mjs"]) {
    try {hash.update(name+"\0").update(fs.readFileSync(path.join(ownDir,name)));}
    catch {hash.update(name+"\0missing");}
  }
  return hash.digest("hex").slice(0,16);
}
const loadedCode=codeVersion();
function esc(text) { return String(text).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch]); }
export function formatGraph(graph) {
  const lines=[`Agent graph — ${graph.range.at ? `at ${graph.range.at}` : "current"} — ${graph.counts.nodes} nodes, ${graph.counts.edges} relationships`, ""];
  const roots=graph.roots,visited=new Set();
  function visit(id,depth) {
    if(visited.has(id)) return;
    visited.add(id);
    const n=graph.nodes[id]; if(!n) return;
    lines.push(`${"  ".repeat(depth)}${depth?"└─ ":""}${n.label} [${n.status}] ${n.runtime_type} ${n.id}`);
    const children=Object.values(graph.nodes).filter(c=>c.parent_instance_id===id)
      .sort((a,b)=>a.first_seen_at.localeCompare(b.first_seen_at));
    for(const child of children) visit(child.id,depth+1);
  }
  for(const root of roots) visit(root,0);
  for(const id of graph.roots) if(!graph.nodes[id]) lines.push(`orphan reference: ${id}`);
  for(const n of Object.values(graph.nodes)) if(!visited.has(n.id)) visit(n.id,0);
  const other=graph.edges.filter(e=>!["child","spawn"].includes(e.kind));
  if(other.length) lines.push("", "Other relationships:");
  for(const e of other) lines.push(`  ${e.kind} ${e.from??"?"} → ${e.to??"?"} [${e.status}]${e.subject?` ${e.subject}`:""}`);
  if(graph.conflicts.length) lines.push("",`Identity conflicts retained as evidence: ${graph.conflicts.length}`);
  return lines.join("\n")+"\n";
}

// The page draws thousands of agents and replays history one frame at a
// time, so it gets the projection without what it never draws: the event
// journal (70 MB of a 90 MB answer at 110k events), `child` edges that repeat
// the spawn edges, spawn records, and per-agent detail such as the model,
// process and working directory. Detail for the one agent the page selects
// comes from /graph/node instead.
const VIEW_NODE_FIELDS=["id","parent_instance_id","runtime_type","label","role","status",
  "first_seen_at","last_event_at"];
const VIEW_EDGE_FIELDS=["id","kind","from","to","status","subject","tool_call_id","first_at","last_at"];
function pick(value,fields) {
  const out={};for(const field of fields) if(value[field]!==undefined) out[field]=value[field];return out;
}
export function viewGraph(graph,{activity=100}={}) {
  return {schema_version:graph.schema_version,range:graph.range,counts:graph.counts,conflicts:graph.conflicts,
    nodes:Object.fromEntries(Object.values(graph.nodes).map(n=>[n.id,pick(n,VIEW_NODE_FIELDS)])),
    edges:graph.edges.filter(e=>e.kind!=="child").map(e=>pick(e,VIEW_EDGE_FIELDS)),
    events:graph.events.slice(-activity).map(e=>pick(e,["id","kind","agent_instance_id","source_seq","occurred_at"]))};
}
/** One agent's full record and its relationships, from the same replay. */
export function nodeDetail(graph,id) {
  const node=graph.nodes[id];
  if(!node) return null;
  return {node,edges:graph.edges.filter(e=>e.kind!=="child"&&(e.from===id||e.to===id))};
}

/** The same Executor used in tests and by the Emacs lifecycle bridge. */
export class GraphServer {
  constructor(options={}) {
    this.file=options.file || process.env.AGENT_GRAPH_DB || path.join(os.homedir(),".emacs.d/agent-sessions.db");
    this.outboxRoot=options.outboxRoot || process.env.AGENT_GRAPH_OUTBOX_ROOT || path.join(os.homedir(),".pi/agent/graph-outbox");
    this.transport=options.transport || process.env.AGENT_GRAPH_TRANSPORT || path.join(os.homedir(),".pi/agent/graph-transport.json");
    this.host=options.host || "127.0.0.1";
    this.port=options.port ?? 38765;
    this.token=options.token || crypto.randomBytes(32).toString("hex");
    this.store=new GraphStore({file:this.file,outboxRoot:this.outboxRoot});
    this.listeners=new Set();this.scanTimer=null;this.watchTimer=null;this.heartbeatTimer=null;
    this.lastScan={accepted:0,duplicates:0,errors:[]};this.startedAt=new Date().toISOString();
    this.server=http.createServer((req,res)=>{void this.handle(req,res).catch(error=>{
      if(res.headersSent || res.destroyed) return;
      const code=error instanceof ConflictError?409:error.message.includes("Invalid")||error instanceof SyntaxError?400:500;
      if(error.code==="too_large") return this.respond(res,413,{error:"request too large"});
      this.respond(res,code,{error:error.message});
    });});
    this.store.on("change",()=>this.notify());
  }
  url() { return `http://${this.host}:${this.server.address().port}`; }
  async start() {
    fs.mkdirSync(this.outboxRoot,{recursive:true,mode:0o700});
    fs.mkdirSync(path.dirname(this.transport),{recursive:true,mode:0o700});
    this.lastScan=this.store.scan();
    this.store.refreshMaterialized();
    await new Promise((resolve,reject)=>{this.server.once("error",reject);this.server.listen(this.port,this.host,resolve);});
    this.writeTransport();
    try {
      this.watcher=fs.watch(this.outboxRoot,{persistent:false,recursive:true},()=>this.scheduleScan());
    } catch { /* Polling below is the portable fallback, not the source of truth. */ }
    this.heartbeatTimer=setInterval(()=>{this.scheduleScan();this.notify();},15000);
    this.heartbeatTimer.unref();
    this.watcher?.unref?.();
    return {transport:this.transport,url:this.url(),...this.lastScan};
  }
  writeTransport() {
    const target=this.transport,temporary=target+"."+process.pid+".tmp";
    try {fs.chmodSync(path.dirname(target),0o700);} catch {}
    const data={url:this.url()+"/hook/graph/event",token:this.token,
      view_url:this.url()+"/graph?token="+encodeURIComponent(this.token),pid:process.pid};
    fs.writeFileSync(temporary,JSON.stringify(data,null,2)+"\n",{mode:0o600});
    fs.renameSync(temporary,target);
    try {fs.chmodSync(target,0o600);} catch {}
  }
  async stop() {
    clearTimeout(this.scanTimer);clearTimeout(this.watchTimer);clearInterval(this.heartbeatTimer);this.watcher?.close();
    for(const response of this.listeners) response.end();this.listeners.clear();
    await new Promise(resolve=>this.server.close(resolve));
    this.store.close();
  }
  scheduleScan() {
    if(this.scanTimer) return;
    this.scanTimer=setTimeout(()=>{
      clearTimeout(this.scanTimer);this.scanTimer=null;
      try { this.lastScan=this.store.scan(); } catch(error) { this.lastScan={accepted:0,duplicates:0,errors:[String(error)]}; }
      // If a file changed while scan was in flight, refresh the retained tail.
      if(this.store.scanning) setTimeout(()=>this.scheduleScan(),50).unref();
    },0);this.scanTimer.unref();
  }
  notify() {
    const content=`event: graph\ndata: ${JSON.stringify({revision:this.store.version})}\n\n`;
    for(const response of this.listeners) {try{response.write(content);}catch{this.listeners.delete(response);}}
  }
  validSecret(given) {
    const expected=Buffer.from(this.token),actual=Buffer.from(typeof given==="string"?given:"");
    return expected.length===actual.length && crypto.timingSafeEqual(expected,actual);
  }
  secret(request) {
    const cookie=String(request.headers.cookie||"").split(";").map(part=>part.trim())
      .find(part=>part.startsWith("agent_graph_session="));
    const given=request.headers["x-agent-graph-token"] ||
      (request.headers.authorization?.startsWith("Bearer ")?request.headers.authorization.slice(7):"") ||
      (cookie?decodeURIComponent(cookie.slice("agent_graph_session=".length)):"");
    return this.validSecret(given);
  }
  headers(extra={}) {
    return {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
      "X-Content-Type-Options":"nosniff",...extra};
  }
  respond(response,status,body,headers={}) {response.writeHead(status,this.headers(headers));response.end(JSON.stringify(body));}
  query(request) {return new URL(request.url,this.url()).searchParams;}
  async handle(request,response) {
    const pathname=new URL(request.url,this.url()).pathname;
    if(pathname==="/graph/health") return this.respond(response,200,{ok:true,schema_version:1,
      file:this.file,outbox_root:this.outboxRoot,code:loadedCode,code_current:codeVersion()===loadedCode});
    if(pathname==="/favicon.ico") {response.writeHead(204);return response.end();}
    if(pathname==="/graph/app.js" || pathname==="/graph/app.css") {
      const file=pathname.endsWith("app.js")?"agent-graph-view.js":"agent-graph-view.css";
      response.writeHead(200,this.headers({"Content-Type":file.endsWith(".js")?"text/javascript; charset=utf-8":"text/css; charset=utf-8"}));
      return response.end(fs.readFileSync(path.join(ownDir,"graph-view",file)));
    }
    if(pathname==="/graph" || pathname==="/graph/") {
      // Do not expose the credential in a public HTML response. The one-time
      // view URL supplies it; the JS immediately removes it and upgrades to
      // a same-site HttpOnly cookie. Subsequent reloads authenticate by it.
      if(!this.secret(request) && !this.validSecret(this.query(request).get("token"))) {
        // A person lands here from a bare URL or a browser that was never
        // signed in to this token.  Say how to get in.
        response.writeHead(401,{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store",
          "X-Content-Type-Options":"nosniff"});
        return response.end("Unauthorized. Open the graph from Emacs with M-x bp/agent-graph-view: it "+
          "opens a one-time link that signs this browser in.\n");
      }
      if(request.method!=="GET") return this.respond(response,405,{error:"method not allowed"});
      const html=fs.readFileSync(path.join(ownDir,"graph-view","agent-graph-view.html"),"utf8")
        .replace("__GRAPH_TOKEN__",esc(this.token));
      response.writeHead(200,this.headers({"Content-Type":"text/html; charset=utf-8",
        "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"}));
      return response.end(html);
    }
    if(!this.secret(request)) return this.respond(response,401,{error:"unauthorized"});
    if(request.method!=="POST" && request.method!=="GET") return this.respond(response,405,{error:"method not allowed"});
    if(pathname==="/graph/session") {
      return this.respond(response,200,{ok:true},{"Set-Cookie":
        `agent_graph_session=${this.token}; Path=/graph; HttpOnly; SameSite=Strict`});
    }
    if(pathname==="/hook/graph/event") {
      if(request.method!=="POST") return this.respond(response,405,{error:"method not allowed"});
      const body=await httpJson(request);
      if(!Array.isArray(body.events) || !body.events.length || body.events.length>1000)
        return this.respond(response,422,{error:"events must contain 1..1000 objects"});
      if(body.schema_version && body.schema_version!==1) return this.respond(response,422,{error:"unsupported schema_version"});
      const result=this.store.ingest(body.events);
      const acknowledgements={};
      for(const event of body.events) {
        const id=event?.agent_instance_id;
        if(typeof id==="string") acknowledgements[id]=this.store.savedAck.get(id)?.up_to_seq||undefined;
      }
      return this.respond(response,200,{...result,acknowledgements,up_to_seq:Object.keys(acknowledgements).length===1?Object.values(acknowledgements)[0]:undefined});
    }
    if(request.method!=="GET") return this.respond(response,405,{error:"method not allowed"});
    if(pathname==="/graph/current" || pathname==="/graph/at") {
      const at=this.query(request).get("at");return this.respond(response,200,this.store.query({at}));
    }
    if(pathname==="/graph/view") {
      const at=this.query(request).get("at");return this.respond(response,200,viewGraph(this.store.query({at})));
    }
    if(pathname==="/graph/node") {
      const q=this.query(request),detail=nodeDetail(this.store.query({at:q.get("at")}),q.get("id"));
      return detail?this.respond(response,200,detail):this.respond(response,404,{error:"no such agent at that time"});
    }
    if(pathname==="/graph/timeline") {
      const q=this.query(request),start=q.get("start"),end=q.get("end");
      if(start&&!validTime(start) || end&&!validTime(end)) return this.respond(response,400,{error:"invalid time"});
      return this.respond(response,200,this.store.timeline({start:validTime(start),end:validTime(end),bins:q.get("bins")}));
    }
    if(pathname==="/graph/text") return this.respond(response,200,{text:formatGraph(this.store.query({at:this.query(request).get("at")}))});
    if(pathname==="/graph/events") {
      const q=this.query(request),at=q.get("at"),start=q.get("start"),end=q.get("end");
      if(at&&!validTime(at) || start&&!validTime(start) || end&&!validTime(end)) return this.respond(response,400,{error:"invalid time"});
      // changes=1: only the events that change the graph, for playback and
      // stepping.  It takes a time window, a limit and tail, nothing else.
      if(q.get("changes")==="1") {
        if(q.get("kind")||q.get("agent")||q.get("before")) return this.respond(response,400,{error:"changes takes only start, end, at, limit and tail"});
        const until=[validTime(end),validTime(at)].filter(Boolean).sort()[0]||null;
        return this.respond(response,200,{events:this.store.changedEvents({start:validTime(start),end:until,
          limit:q.get("limit")||1000,tail:q.get("tail")==="1"})});
      }
      return this.respond(response,200,{events:this.store.rows({at,start,end,kind:q.get("kind"),
        agent:q.get("agent"),before:q.get("before")?Number(q.get("before")):null,limit:q.get("limit")||1000,
        tail:q.get("tail")==="1"})
        .map(row=>this.store.publicEvent(row))});
    }
    if(pathname==="/graph/instances" || pathname==="/graph/edges") {
      const rows=pathname.endsWith("instances")?this.store.db.prepare("SELECT current_state_json AS data FROM agent_instances ORDER BY first_seen_at").all()
        :this.store.db.prepare("SELECT state_json AS data FROM graph_edges ORDER BY first_at").all();
      const kind=this.query(request).get("kind");
      const data=rows.map(r=>JSON.parse(r.data)).filter(v=>!kind||v.kind===kind);
      return this.respond(response,200,{data});
    }
    if(pathname==="/graph/status") {
      return this.respond(response,200,{started_at:this.startedAt,pid:process.pid,revision:this.store.version,
        database:this.file,events:this.store.db.prepare("SELECT count(*) n FROM graph_events").get().n,
        instances:this.store.db.prepare("SELECT count(*) n FROM agent_instances").get().n,
        ingest_errors:this.store.db.prepare("SELECT count(*) n FROM graph_ingest_errors").get().n,
        last_scan:this.lastScan});
    }
    if(pathname==="/graph/subscribe") {
      response.writeHead(200,this.headers({"Content-Type":"text/event-stream","Connection":"keep-alive","X-Accel-Buffering":"no"}));
      response.write(`event: ready\ndata: ${JSON.stringify({revision:this.store.version})}\n\n`);
      this.listeners.add(response);
      const heartbeat=setInterval(()=>{try{response.write(": heartbeat\n\n");}catch{}},15000);
      request.on("close",()=>{clearInterval(heartbeat);this.listeners.delete(response);response.end();});
      return;
    }
    return this.respond(response,404,{error:"not found"});
  }
}

async function existingHealthy(transport,file,outboxRoot) {
  try {
    const old=JSON.parse(fs.readFileSync(transport,"utf8"));
    const base=new URL(old.url).origin;
    const response=await fetch(base+"/graph/health",{headers:{"X-Agent-Graph-Token":old.token},signal:AbortSignal.timeout(1000)});
    if(!response.ok) return false;
    const health=await response.json();
    return health.file===file && health.outbox_root===outboxRoot;
  } catch {return false;}
}
/** The previous collector's token, if its transport file is still private.
 * Reusing it keeps a signed-in browser's cookie valid across a restart; a
 * readable-by-others or malformed file is never trusted. */
export function previousToken(transport) {
  try {
    const stat=fs.statSync(transport);
    if((stat.mode&0o077)!==0 || (process.getuid && stat.uid!==process.getuid())) return null;
    const token=JSON.parse(fs.readFileSync(transport,"utf8")).token;
    return typeof token==="string" && /^[0-9a-f]{64}$/.test(token) ? token : null;
  } catch { return null; }
}
export async function main(options={}) {
  const file=options.file || process.env.AGENT_GRAPH_DB || path.join(os.homedir(),".emacs.d/agent-sessions.db");
  const outboxRoot=options.outboxRoot || process.env.AGENT_GRAPH_OUTBOX_ROOT || path.join(os.homedir(),".pi/agent/graph-outbox");
  const transport=options.transport || process.env.AGENT_GRAPH_TRANSPORT || path.join(os.homedir(),".pi/agent/graph-transport.json");
  if(!options.fresh && await existingHealthy(transport,file,outboxRoot)) {
    process.stdout.write(JSON.stringify({reused:true,transport})+"\n");return null;
  }
  const server=new GraphServer({...options,token:options.token||previousToken(transport)||undefined});
  const result=await server.start();process.stdout.write(JSON.stringify({reused:false,...result})+"\n");
  const stop=()=>{void server.stop().finally(()=>process.exit(0));};
  process.once("SIGTERM",stop);process.once("SIGINT",stop);
  return server;
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  main().catch(error=>{process.stderr.write(String(error)+"\n");process.exitCode=1;});
}
