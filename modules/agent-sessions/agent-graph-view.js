"use strict";
// Bootstrap via the initial view credential, then retain no token-bearing URL.
// All later reads use an in-memory header or an HttpOnly SameSite cookie.
if(new URL(location.href).searchParams.has("token"))
  history.replaceState({},"","/graph");
// Read-only, dependency-free interactive SVG graph. Agent-controlled strings
// only enter text nodes or attributes; no inline handlers, innerHTML, or eval.
const token=document.querySelector('meta[name="agent-graph-token"]').content;
const headers={"X-Agent-Graph-Token":token};
const canvas=document.getElementById("graph-canvas");
const timeline=document.getElementById("scrubber");
const warning=document.getElementById("warning");
const NS="http://www.w3.org/2000/svg";
let graph=null,at=null,loading=false,selectedId=null,selectedEdge=null;
let allEvents=[],historySequence=0,historyTimer=null;
let zoom=1,panX=0,panY=0,autoFit=true,positionCache=new Map(),pointer=null,frame=0;
let svg,world;
function element(tag,attributes={},text) {
  const el=document.createElement(tag);
  for(const [key,value] of Object.entries(attributes)) {
    if(key.startsWith("data-"))el.setAttribute(key,String(value));else el[key]=value;
  }
  if(text!==undefined)el.textContent=text;
  return el;
}
function shape(tag,attributes={},text) {
  const el=document.createElementNS(NS,tag);
  for(const [key,value] of Object.entries(attributes))el.setAttribute(key,String(value));
  if(text!==undefined)el.textContent=text;
  return el;
}
async function fetchJson(url,options={}) {
  const response=await fetch(url,{...options,headers:{...headers,...options.headers}});
  if(!response.ok)throw new Error(`${response.status}: ${(await response.json()).error || "request failed"}`);
  return response.json();
}
function alertProblem(problem) {
  warning.hidden=!problem;warning.textContent=problem||"";
}
function allEdges() {
  if(!graph)return [];
  // "child" duplicates the explicit spawn direction visually, but remains in
  // the inspector/API. Mail, supervision, and process inference stay distinct.
  return graph.edges.filter(e=>e.kind!=="child");
}
function visibleNodes() {
  if(!graph)return [];
  const mode=document.getElementById("view-filter").value;
  const search=document.getElementById("agent-search").value.trim().toLowerCase();
  const connected=new Set();
  for(const n of Object.values(graph.nodes))if(graph.nodes[n.parent_instance_id]) {
    connected.add(n.id);connected.add(n.parent_instance_id);
  }
  for(const e of graph.edges) {if(graph.nodes[e.from])connected.add(e.from);if(graph.nodes[e.to])connected.add(e.to);}
  return Object.values(graph.nodes).filter(n=>{
    if(mode==="running"&&!["running","idle","starting"].includes(n.status))return false;
    if(mode==="connected"&&n.status==="stopped"&&!connected.has(n.id))return false;
    return !search||`${n.label} ${n.id} ${n.runtime_type} ${n.status}`.toLowerCase().includes(search);
  }).sort((a,b)=>a.first_seen_at.localeCompare(b.first_seen_at)||a.id.localeCompare(b.id));
}
function layout(nodes) {
  const present=new Set(nodes.map(n=>n.id)),positions=new Map();
  const families=new Map(),children=new Map(),related=new Set();
  for(const n of nodes) {
    const key=n.root_trace_id||"unassigned";
    if(!families.has(key))families.set(key,[]);families.get(key).push(n);
    if(present.has(n.parent_instance_id)&&n.id!==n.parent_instance_id) {
      if(!children.has(n.parent_instance_id))children.set(n.parent_instance_id,[]);
      children.get(n.parent_instance_id).push(n);related.add(n.id);related.add(n.parent_instance_id);
    }
  }
  for(const e of allEdges())if(present.has(e.from)&&present.has(e.to)) {
    related.add(e.from);related.add(e.to);
  }
  let leaf=0,treeX=100,maxDepth=0;
  function place(node,depth,visited) {
    let result=positions.get(node.id);if(result)return result;
    result={x:treeX+depth*235,y:leaf};positions.set(node.id,result);
    if(visited.has(node.id))return result.y;
    const next=new Set([...visited,node.id]);const kids=children.get(node.id)||[];
    const y=kids.length?kids.map(kid=>place(kid,depth+1,next)).reduce((a,b)=>a+b,0)/kids.length:leaf++;
    result.y=y;maxDepth=Math.max(maxDepth,depth);return y;
  }
  const treeFamilies=[];
  for(const group of families.values())if(group.some(n=>related.has(n.id)))treeFamilies.push(group);
  // Earliest-created traces stay in the same place as later events arrive.
  treeFamilies.sort((a,b)=>a[0].first_seen_at.localeCompare(b[0].first_seen_at)||a[0].id.localeCompare(b[0].id));
  for(const group of treeFamilies) {
    const roots=group.filter(n=>!present.has(n.parent_instance_id));
    for(const node of [...roots,...group])place(node,0,new Set());
    treeX+=(maxDepth+2)*235;maxDepth=0;leaf+=1.5;
  }
  const isolated=nodes.filter(n=>!related.has(n.id));
  const width=Math.max(350,canvas.clientWidth-treeX-150);
  const columns=Math.max(2,Math.min(7,Math.floor(width/165)));
  for(const [index,node] of isolated.entries())positions.set(node.id,
    {x:treeX+(index%columns)*165,y:Math.floor(index/columns)});
  for(const [id,point] of positions) {
    const saved=positionCache.get(id);
    if(saved)positions.set(id,saved);else positions.set(id,{x:point.x+65,y:point.y*150+85});
  }
  positionCache=positions;
  return positions;
}
function targets(a,b) {
  const dx=b.x-a.x,dy=b.y-a.y,length=Math.max(1,Math.hypot(dx,dy));
  return {a:{x:a.x+dx/length*24,y:a.y+dy/length*24},
    b:{x:b.x-dx/length*25,y:b.y-dy/length*25},dx,dy,length};
}
function edgePath(e,points) {
  const {a,b,dx,dy,length}=targets(points.get(e.from),points.get(e.to));
  const bow=e.kind==="message"?-45:e.kind==="supervision"?35:0;
  const cx=(a.x+b.x)/2-dy/length*bow,cy=(a.y+b.y)/2+dx/length*bow;
  if(Math.abs(bow)<1) { // Symmetric tree bends, not plain list connectors.
    const side=Math.max(35,Math.abs(b.x-a.x)*.45);
    return `M${a.x},${a.y} C${a.x+side},${a.y} ${b.x-side},${b.y} ${b.x},${b.y}`;
  }
  return `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`;
}
function makeDefinitions() {
  const defs=shape("defs");
  for(const kind of ["spawn","supervision","message","child_inferred"]) {
    const marker=shape("marker",{id:`arrow-${kind}`,viewBox:"0 0 10 10",refX:9,refY:5,
      markerWidth:6,markerHeight:6,orient:"auto-start-reverse"});
    marker.appendChild(shape("path",{d:"M0,0 L10,5 L0,10 z",class:`arrow ${kind}`}));defs.appendChild(marker);
  }
  return defs;
}
function viewport() {
  if(!world)return;
  world.setAttribute("transform",`translate(${panX.toFixed(2)} ${panY.toFixed(2)}) scale(${zoom})`);
}
function drawGraph() {
  canvas.replaceChildren();canvas.appendChild(shape("svg",{id:"graph-svg",role:"group",tabindex:0}));
  svg=canvas.firstChild;
  const nodes=visibleNodes(),points=layout(nodes),edges=allEdges().filter(e=>
    points.has(e.from)&&points.has(e.to)&&(document.getElementById("show-relations").checked||["spawn","child_inferred"].includes(e.kind)));
  svg.setAttribute("viewBox",`0 0 ${Math.max(200,canvas.clientWidth)} ${Math.max(200,canvas.clientHeight)}`);
  svg.setAttribute("aria-label",`${nodes.length} agents and ${edges.length} visible relationships`);
  svg.appendChild(makeDefinitions());
  const edgeLayer=shape("g",{class:"edge-layer"}),nodeLayer=shape("g",{class:"node-layer"});
  world=shape("g",{});world.append(edgeLayer,nodeLayer);svg.appendChild(world);
  for(const [index,e] of edges.entries()) {
    const group=shape("g",{class:`graph-link ${e.kind}`,"data-edge":`${e.kind}:${e.id}`,
      tabindex:0,role:"button","aria-label":`${e.kind} from ${e.from} to ${e.to}, ${e.status||"observed"}`});
    const title=shape("title",{},`${e.kind} · ${e.status||"observed"}\n${e.from} → ${e.to}${e.subject?`\n${e.subject}`:""}`);
    const line=shape("path",{d:edgePath(e,points),class:`link-line ${e.kind}`,
      "marker-end":`url(#arrow-${e.kind})`});
    const a=points.get(e.from),b=points.get(e.to);
    const kind=shape("text",{x:(a.x+b.x)/2+8,y:(a.y+b.y)/2-12,class:"edge-label"},e.kind);
    group.append(title,line,kind);
    const choose=()=>{selectedEdge=group.getAttribute("data-edge");showDetail(edgeByKey(selectedEdge));drawGraph();};
    group.addEventListener("click",event=>{event.stopPropagation();choose();});
    group.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" ") {event.preventDefault();choose();}});
    edgeLayer.appendChild(group);
  }
  for(const node of nodes) {
    const point=points.get(node.id);
    const group=shape("g",{class:`agent-node ${node.status}${node.id===selectedId?" selected":""}`,
      transform:`translate(${point.x} ${point.y})`,"data-agent":node.id,tabindex:0,role:"button",
      "aria-label":`${node.label}, ${node.status}, ${node.runtime_type}`,"data-parent":node.parent_instance_id||""});
    const title=shape("title",{},`${node.label}\n${node.id}\n${node.status} · ${node.runtime_type}`);
    const ring=shape("circle",{r:23,class:"node-ring"}),circle=shape("circle",{r:21,class:`node-circle ${node.status}`});
    const type=shape("text",{x:0,y:4,class:"node-type","text-anchor":"middle"},node.runtime_type||"agent");
    const label=shape("text",{x:0,y:43,class:"node-label","text-anchor":"middle"},short(node.label,23));
    const status=shape("text",{x:0,y:58,class:"node-status","text-anchor":"middle"},node.status);
    group.append(title,ring,circle,type,label,status);
    const choose=()=>{
      selectedId=node.id;selectedEdge=null;showDetail(node);relationships();
      // Keep the actual pointer-owning SVG element mounted. A redraw on mousedown
      // would detach its pointer capture and make dragging unreliable.
      for(const other of nodeLayer.querySelectorAll(".agent-node.selected"))other.classList.remove("selected");
      group.classList.add("selected");
    };
    group.addEventListener("keydown",event=>{
      if(event.key==="Enter"||event.key===" ") {event.preventDefault();choose();}
    });
    group.addEventListener("pointerdown",event=>{
      if(event.button!==0)return;event.stopPropagation();choose();
      pointer={kind:"node",id:node.id,startX:event.clientX,startY:event.clientY,moved:false};
      // Canvas persists across selections/refreshes and owns the complete drag.
      // A circular node's pointer capture must survive incident-edge changes.
      canvas.setPointerCapture(event.pointerId);
    });
    group.addEventListener("pointerup",()=>{pointer=null;});
    group.addEventListener("pointercancel",()=>{pointer=null;});
    nodeLayer.appendChild(group);
  }
  const empty=element("div",{id:"graph-empty"},`${nodes.length? "":"No agents match this view. Try “All agents”."}`);
  canvas.appendChild(empty);
  viewport();
  if(autoFit&&nodes.length)fitGraph(false);autoFit=false;
  document.getElementById("graph-caption").textContent=
    `${nodes.length} shown of ${graph.counts.nodes} agents · ${edges.length} shown of ${allEdges().length} relationship types. ${graph.edges.length?"":"No pre-instrumentation edges can be inferred; these invocations are separate, not a failed tree."}`;
}
function moveAgent(id,point) {
  positionCache.set(id,point);
  const group=[...svg.querySelectorAll(".agent-node")].find(node=>node.dataset.agent===id);
  if(group)group.setAttribute("transform",`translate(${point.x} ${point.y})`);
  const edgeLayer=svg.querySelector(".edge-layer");
  for(const element of edgeLayer.children) {
    const edge=edgeByKey(element.getAttribute("data-edge"));
    if(edge?.from!==id&&edge?.to!==id)continue;
    element.querySelector(".link-line")?.setAttribute("d",edgePath(edge,positionCache));
    const a=positionCache.get(edge.from),b=positionCache.get(edge.to),label=element.querySelector(".edge-label");
    if(label){label.setAttribute("x",(a.x+b.x)/2+8);label.setAttribute("y",(a.y+b.y)/2-12);}
  }
}
function short(value,length) {return String(value||"unknown").length>length?`${String(value).slice(0,length-1)}…`:String(value||"unknown");}
function edgeByKey(key) {return allEdges().find(e=>`${e.kind}:${e.id}`===key)||null;}
function screenPoint(event) {
  const rect=canvas.getBoundingClientRect();return {x:(event.clientX-rect.left-panX)/zoom,y:(event.clientY-rect.top-panY)/zoom};
}
function fitGraph(adjust=true) {
  const values=[...positionCache.values()];if(!values.length)return;
  const minX=Math.min(...values.map(p=>p.x))-100,maxX=Math.max(...values.map(p=>p.x))+100;
  const minY=Math.min(...values.map(p=>p.y))-100,maxY=Math.max(...values.map(p=>p.y))+100;
  const width=canvas.clientWidth,height=canvas.clientHeight;
  const next=Math.max(.1,Math.min(1.3,width/(maxX-minX),height/(maxY-minY)));
  zoom=next;panX=(width-next*(maxX-minX))/2-next*minX;panY=(height-next*(maxY-minY))/2-next*minY;viewport();
}
function zoomAt(next,x=canvas.clientWidth/2,y=canvas.clientHeight/2) {
  const old=zoom;zoom=Math.max(.1,Math.min(4,next));panX=x-(x-panX)*zoom/old;panY=y-(y-panY)*zoom/old;viewport();
}
function showDetail(subject) {
  const target=document.getElementById("detail"),heading=document.getElementById("detail-heading");
  target.replaceChildren();
  if(!subject) {heading.textContent="Selection details";target.textContent="Select a node or an edge.";return;}
  const edge=subject.kind&&subject.from&&subject.to;
  heading.textContent=edge?`${subject.kind} relationship`:`Agent: ${subject.label}`;
  const data=edge?{
    Kind:subject.kind,Status:subject.status,From:subject.from,To:subject.to,
    "Tool call":subject.tool_call_id,Subject:subject.subject,
    "First observed":subject.first_at,"Last observed":subject.last_at}: {
    Status:subject.status,"Root trace":subject.root_trace_id,"Parent":subject.parent_instance_id||"—",
    Spawn:subject.spawn_id||"—",Runtime:subject.runtime_type,Role:subject.role,
    Terminal:subject.terminal_id||"—",Conversation:subject.session_id||"—",
    "Working directory":subject.cwd||"—",
    Model:subject.model?.id?`${subject.model.provider||""}/${subject.model.id}`:"—",
    Process:subject.process?.pid?`${subject.process.pid}${subject.process.start_time?` · ${subject.process.start_time}`:""}`:"—",
    "First observed":subject.first_seen_at,"Last event":subject.last_event_at,
    Heartbeat:subject.heartbeat_at||"—",Ended:subject.exit_reason||"—",
    "Liveness evidence":subject.liveness_evidence||"not checked at this time"};
  const list=element("dl");
  for(const [key,value] of Object.entries(data)) {
    if(value===null||value===undefined)continue;
    list.appendChild(element("dt",{},key));list.appendChild(element("dd",{},String(value)));
  }
  target.appendChild(list);
}
function relationships() {
  const panel=document.getElementById("relationships");panel.replaceChildren();
  const edges=allEdges().filter(e=>!selectedId||e.from===selectedId||e.to===selectedId).slice(-100).reverse();
  if(!edges.length) {panel.textContent=selectedId?"No separate relationship recorded for this agent.":"Lines show spawning, supervision, communication, and separately inferred process ancestry.";return;}
  for(const e of edges) {
    const row=element("div",{className:"edge-row"});
    row.appendChild(element("span",{className:"edge-kind"},`${e.kind} · ${e.status||"observed"}`));
    row.appendChild(document.createTextNode(` ${e.from||"?"} → ${e.to||"?"}`));
    if(e.subject||e.tool_call_id)row.appendChild(element("small",{},e.subject||`tool ${e.tool_call_id}`));
    panel.appendChild(row);
  }
}
function activity() {
  const list=document.getElementById("activity");list.replaceChildren();
  for(const e of graph.events.slice(-100).reverse()) {
    const item=element("li",{},`${e.kind} · ${e.agent_instance_id}`);
    item.appendChild(element("span",{className:"event-id"},`${e.occurred_at} · source sequence ${e.source_seq}`));list.appendChild(item);
  }
}
function show(data) {
  graph=data;if(!graph.nodes[selectedId])selectedId=null;
  if(!edgeByKey(selectedEdge))selectedEdge=null;
  const historical=data.range.is_historical;
  document.getElementById("mode").textContent=historical?" HISTORICAL":" LIVE";
  document.getElementById("mode").classList.toggle("historical",historical);
  document.getElementById("summary").textContent=`${data.counts.nodes} agents · ${data.counts.edges} relationships · ${data.counts.events} events`;
  showDetail(selectedEdge?edgeByKey(selectedEdge):graph.nodes[selectedId]);relationships();activity();drawGraph();
  if(data.conflicts.length)alertProblem(`${data.conflicts.length} identity conflicts retained as evidence, not merged.`);
  else if(!warning.dataset.network)alertProblem("");
  if(data.range.at!==null)document.getElementById("timestamp").textContent=`Replay at ${data.range.at}`;
}
async function loadEvents() {
  // The newest window: a journal longer than 10000 events must still reach now.
  const data=await fetchJson("/graph/events?limit=10000&tail=1");allEvents=data.events;
  timeline.disabled=!allEvents.length;timeline.max=String(Math.max(0,allEvents.length-1));
  if(at===null)timeline.value=String(Math.max(0,allEvents.length-1));
}
async function refresh() {
  if(loading||pointer?.kind==="node")return;loading=true;
  try {
    const value=await fetchJson(at?`/graph/at?at=${encodeURIComponent(at)}`:"/graph/current");
    if(!at)await loadEvents();
    show(value);if(allEvents.length&&!at)document.getElementById("timestamp").textContent=`${allEvents[0].occurred_at} → ${allEvents.at(-1).occurred_at}`;
    delete warning.dataset.network;
  } catch(error) {warning.dataset.network="1";alertProblem(`Could not refresh: ${error.message}. Last successful graph retained; outboxes keep recording.`);}
  finally {loading=false;}
}
async function historical() {
  const sequence=++historySequence;
  try {const value=await fetchJson(`/graph/at?at=${encodeURIComponent(at)}`);if(sequence===historySequence)show(value);}
  catch(error){if(sequence===historySequence)alertProblem(error.message);}
}
document.getElementById("refresh").addEventListener("click",refresh);
document.getElementById("live").addEventListener("click",()=>{at=null;autoFit=false;refresh();});
timeline.addEventListener("input",()=>{
  const event=allEvents[Number(timeline.value)];if(!event)return;
  at=event.occurred_at;document.getElementById("timestamp").textContent=`Loading ${at}…`;
  clearTimeout(historyTimer);historyTimer=setTimeout(historical,100);
});
for(const [id,fit] of [["zoom-in",()=>zoomAt(zoom*1.3)],["zoom-out",()=>zoomAt(zoom/1.3)],["fit",()=>fitGraph()]])
  document.getElementById(id).addEventListener("click",fit);
for(const id of ["view-filter","show-relations"])document.getElementById(id).addEventListener("change",()=>{autoFit=id==="view-filter";if(graph)drawGraph();});
document.getElementById("agent-search").addEventListener("input",()=>{autoFit=true;if(graph)drawGraph();});
document.getElementById("expand").addEventListener("click",()=>{
  const expanded=document.body.classList.toggle("graph-expanded");
  const button=document.getElementById("expand");button.textContent=expanded?"Narrow":"Expand";button.setAttribute("aria-pressed",String(expanded));
  requestAnimationFrame(()=>{if(graph)drawGraph();fitGraph();});
});
canvas.addEventListener("pointerdown",event=>{if(event.button!==0)return;pointer={kind:"pan",x:event.clientX,y:event.clientY};canvas.setPointerCapture(event.pointerId);});
canvas.addEventListener("pointermove",event=>{
  if(pointer?.kind==="node") {
    if(Math.hypot(event.clientX-pointer.startX,event.clientY-pointer.startY)>3)pointer.moved=true;
    if(pointer.moved)moveAgent(pointer.id,screenPoint(event));
    return;
  }
  if(pointer?.kind!=="pan")return;panX+=event.clientX-pointer.x;panY+=event.clientY-pointer.y;
  pointer.x=event.clientX;pointer.y=event.clientY;viewport();
});
for(const name of ["pointerup","pointercancel"])canvas.addEventListener(name,()=>{pointer=null;});
canvas.addEventListener("wheel",event=>{event.preventDefault();const rect=canvas.getBoundingClientRect();zoomAt(zoom*(event.deltaY>0?.9:1.1),event.clientX-rect.left,event.clientY-rect.top);},{passive:false});
document.getElementById("status-link").addEventListener("click",event=>{event.preventDefault();window.open("/graph/status","_blank","noopener,noreferrer");});
let stream,subscribed=false;
async function subscribe() {
  // No token-bearing SSE URL: a loopback-only HttpOnly SameSite cookie.
  if(!subscribed) {try {await fetchJson("/graph/session");subscribed=true;} catch {setTimeout(subscribe,3000);return;}}
  try {stream=new EventSource("/graph/subscribe");
    stream.addEventListener("graph",()=>{if(!at)setTimeout(refresh,250);});
    stream.onerror=()=>{stream.close();setTimeout(subscribe,10000);};
  } catch {/* Normal recovery polling continues. */}
}
window.addEventListener("resize",()=>{if(graph){drawGraph();fitGraph();}});
refresh();subscribe();setInterval(()=>{if(!at)refresh();},3000);
