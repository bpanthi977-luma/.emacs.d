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
let zoom=1,panX=0,panY=0,autoFit=true,pointer=null;
let svg,world,nodeElements=new Map(),edgeElements=[];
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
// Force layout: the model and constants of the braindump page's d3-force
// graph (bpanthi977.com/js/graph.js), written out here because the page's CSP
// admits no script but this one. Links are springs, every pair of agents
// repels, a collision radius keeps circles apart and a weak pull toward the
// origin keeps separate families on screen. The layout settles on its own;
// dragging pins an agent and reheats it so its neighbours follow.
const physics={alpha:0.7,velocityDecay:0.25,linkStrength:0.2,linkDistance:30,
  charge:-1000,collideRadius:40,collideStrength:1,gravity:0.05,prewarm:20,
  alphaMin:0.001,dragAlpha:0.3,changeAlpha:0.3};
const ALPHA_DECAY=1-Math.pow(physics.alphaMin,1/300);
const sim={nodes:new Map(),links:[],alpha:0,alphaTarget:0,frame:null,shape:""};
function hashAngle(id) {
  let h=0;for(const c of String(id))h=(h*31+c.charCodeAt(0))|0;return (h>>>0)/4294967296*2*Math.PI;
}
function syncSimulation(nodes) {
  // Physics uses every recorded relationship between shown agents, not only
  // the drawn ones, so toggling "All relationships" does not reshuffle.
  const present=new Set(nodes.map(n=>n.id)),pairs=new Map();
  const relate=(a,b)=>{if(a&&b&&a!==b&&present.has(a)&&present.has(b))pairs.set(a<b?`${a}|${b}`:`${b}|${a}`,[a,b]);};
  for(const n of nodes)relate(n.parent_instance_id,n.id);
  for(const e of graph.edges)relate(e.from,e.to);
  const neighbours=new Map();
  for(const [a,b] of pairs.values()) {
    if(!neighbours.has(a))neighbours.set(a,[]);if(!neighbours.has(b))neighbours.set(b,[]);
    neighbours.get(a).push(b);neighbours.get(b).push(a);
  }
  const first=sim.nodes.size===0,next=new Map();
  for(const [index,n] of nodes.entries()) {
    let body=sim.nodes.get(n.id);
    if(!body) {
      // A newcomer starts beside an agent it relates to; otherwise on d3's
      // phyllotaxis spiral, so the initial layout is deterministic.
      const anchor=(neighbours.get(n.id)||[]).map(id=>next.get(id)||sim.nodes.get(id)).find(Boolean);
      const angle=hashAngle(n.id),radius=10*Math.sqrt(0.5+index),spiral=index*Math.PI*(3-Math.sqrt(5));
      body=anchor?{x:anchor.x+Math.cos(angle)*physics.linkDistance*2,y:anchor.y+Math.sin(angle)*physics.linkDistance*2}
        :{x:radius*Math.cos(spiral),y:radius*Math.sin(spiral)};
      Object.assign(body,{id:n.id,vx:0,vy:0,fx:null,fy:null});
    }
    next.set(n.id,body);
  }
  const shape=[...next.keys()].sort().join(",")+"#"+[...pairs.keys()].sort().join(",");
  const changed=shape!==sim.shape;
  sim.nodes=next;sim.shape=shape;
  const degree=new Map();for(const [a,b] of pairs.values()) {degree.set(a,(degree.get(a)||0)+1);degree.set(b,(degree.get(b)||0)+1);}
  sim.links=[...pairs.values()].map(([a,b])=>({source:next.get(a),target:next.get(b),
    bias:degree.get(a)/(degree.get(a)+degree.get(b))}));
  if(first) {sim.alpha=physics.alpha;for(let i=0;i<physics.prewarm;i++)tick();}
  else if(changed)sim.alpha=Math.max(sim.alpha,physics.changeAlpha);
  run();
}
function tick() {
  sim.alpha+=(sim.alphaTarget-sim.alpha)*ALPHA_DECAY;
  const alpha=sim.alpha,bodies=[...sim.nodes.values()];
  for(const {source:s,target:t,bias} of sim.links) { // d3.forceLink
    let x=t.x+t.vx-s.x-s.vx||1e-6,y=t.y+t.vy-s.y-s.vy||1e-6;
    const length=Math.hypot(x,y),k=(length-physics.linkDistance)/length*alpha*physics.linkStrength;
    x*=k;y*=k;t.vx-=x*bias;t.vy-=y*bias;s.vx+=x*(1-bias);s.vy+=y*(1-bias);
  }
  for(let i=0;i<bodies.length;i++) { // d3.forceManyBody, exact rather than Barnes–Hut
    const a=bodies[i];
    for(let j=i+1;j<bodies.length;j++) {
      const b=bodies[j];let dx=b.x-a.x,dy=b.y-a.y;
      if(!dx&&!dy) {dx=1e-6*(i-j);dy=1e-6;}
      const w=physics.charge*alpha/Math.max(1,dx*dx+dy*dy);
      a.vx+=dx*w;a.vy+=dy*w;b.vx-=dx*w;b.vy-=dy*w;
    }
  }
  const r=physics.collideRadius*2;
  for(let i=0;i<bodies.length;i++) { // d3.forceCollide on predicted positions
    const a=bodies[i];
    for(let j=i+1;j<bodies.length;j++) {
      const b=bodies[j],dx=a.x+a.vx-b.x-b.vx,dy=a.y+a.vy-b.y-b.vy,l2=dx*dx+dy*dy;
      if(l2>=r*r)continue;
      const l=Math.sqrt(l2)||1e-6,k=(r-l)/l*physics.collideStrength*0.5;
      a.vx+=dx*k;a.vy+=dy*k;b.vx-=dx*k;b.vy-=dy*k;
    }
  }
  for(const b of bodies) { // d3.forceX/forceY toward the origin, then integrate
    b.vx-=b.x*physics.gravity*alpha;b.vy-=b.y*physics.gravity*alpha;
    if(b.fx!==null) {b.x=b.fx;b.vx=0;} else {b.vx*=1-physics.velocityDecay;b.x+=b.vx;}
    if(b.fy!==null) {b.y=b.fy;b.vy=0;} else {b.vy*=1-physics.velocityDecay;b.y+=b.vy;}
  }
}
function run() {
  if(sim.frame!==null)return;
  const step=()=>{
    sim.frame=null;tick();renderPositions();
    if(sim.alpha>=physics.alphaMin||sim.alphaTarget>0)sim.frame=requestAnimationFrame(step);
  };
  if(sim.alpha>=physics.alphaMin||sim.alphaTarget>0)sim.frame=requestAnimationFrame(step);
}
function renderPositions() {
  for(const [id,group] of nodeElements) {
    const p=sim.nodes.get(id);if(p)group.setAttribute("transform",`translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
  }
  for(const {edge,line,label} of edgeElements) {
    const a=sim.nodes.get(edge.from),b=sim.nodes.get(edge.to);if(!a||!b)continue;
    line.setAttribute("d",edgePath(edge,sim.nodes));
    label.setAttribute("x",((a.x+b.x)/2+8).toFixed(1));label.setAttribute("y",((a.y+b.y)/2-12).toFixed(1));
  }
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
  if(Math.abs(bow)<1)return `M${a.x.toFixed(1)},${a.y.toFixed(1)} L${b.x.toFixed(1)},${b.y.toFixed(1)}`;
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
  // Like the braindump graph: names only once zoomed in far enough to read.
  svg.classList.toggle("zoomed-out",zoom<0.5);
}
function drawGraph() {
  canvas.replaceChildren();canvas.appendChild(shape("svg",{id:"graph-svg",role:"group",tabindex:0}));
  svg=canvas.firstChild;
  const nodes=visibleNodes();syncSimulation(nodes);
  const points=sim.nodes,edges=allEdges().filter(e=>
    points.has(e.from)&&points.has(e.to)&&(document.getElementById("show-relations").checked||["spawn","child_inferred"].includes(e.kind)));
  svg.setAttribute("viewBox",`0 0 ${Math.max(200,canvas.clientWidth)} ${Math.max(200,canvas.clientHeight)}`);
  svg.setAttribute("aria-label",`${nodes.length} agents and ${edges.length} visible relationships`);
  svg.appendChild(makeDefinitions());
  const edgeLayer=shape("g",{class:"edge-layer"}),nodeLayer=shape("g",{class:"node-layer"});
  world=shape("g",{});world.append(edgeLayer,nodeLayer);svg.appendChild(world);
  nodeElements=new Map();edgeElements=[];
  for(const [index,e] of edges.entries()) {
    const group=shape("g",{class:`graph-link ${e.kind}`,"data-edge":`${e.kind}:${e.id}`,
      tabindex:0,role:"button","aria-label":`${e.kind} from ${e.from} to ${e.to}, ${e.status||"observed"}`});
    const title=shape("title",{},`${e.kind} · ${e.status||"observed"}\n${e.from} → ${e.to}${e.subject?`\n${e.subject}`:""}`);
    const line=shape("path",{d:edgePath(e,points),class:`link-line ${e.kind}`,
      "marker-end":`url(#arrow-${e.kind})`});
    const a=points.get(e.from),b=points.get(e.to);
    const kind=shape("text",{x:(a.x+b.x)/2+8,y:(a.y+b.y)/2-12,class:"edge-label"},e.kind);
    group.append(title,line,kind);edgeElements.push({edge:e,line,label:kind});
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
    group.append(title,ring,circle,type,label,status);nodeElements.set(node.id,group);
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
    nodeLayer.appendChild(group);
  }
  const empty=element("div",{id:"graph-empty"},`${nodes.length? "":"No agents match this view. Try “All agents”."}`);
  canvas.appendChild(empty);
  viewport();
  if(autoFit&&nodes.length)fitGraph(false);autoFit=false;
  document.getElementById("graph-caption").textContent=
    `${nodes.length} shown of ${graph.counts.nodes} agents · ${edges.length} shown of ${allEdges().length} relationship types. ${graph.edges.length?"":"No pre-instrumentation edges can be inferred; these invocations are separate, not a failed tree."}`;
}
function dragAgent(id,point) {
  // Pinned to the pointer and drawn now, not on the next frame; the
  // reheated simulation moves its neighbours.
  const body=sim.nodes.get(id);if(!body)return;
  body.fx=body.x=point.x;body.fy=body.y=point.y;
  if(sim.alphaTarget!==physics.dragAlpha) {sim.alphaTarget=physics.dragAlpha;run();}
  renderPositions();
}
function releaseAgent() {
  if(pointer?.kind==="node") {
    const body=sim.nodes.get(pointer.id);if(body){body.fx=null;body.fy=null;}
    sim.alphaTarget=0;
  }
  pointer=null;
}
function short(value,length) {return String(value||"unknown").length>length?`${String(value).slice(0,length-1)}…`:String(value||"unknown");}
function edgeByKey(key) {return allEdges().find(e=>`${e.kind}:${e.id}`===key)||null;}
function screenPoint(event) {
  const rect=canvas.getBoundingClientRect();return {x:(event.clientX-rect.left-panX)/zoom,y:(event.clientY-rect.top-panY)/zoom};
}
function fitGraph(adjust=true) {
  const values=[...sim.nodes.values()];if(!values.length)return;
  const minX=Math.min(...values.map(p=>p.x))-100,maxX=Math.max(...values.map(p=>p.x))+100;
  const minY=Math.min(...values.map(p=>p.y))-100,maxY=Math.max(...values.map(p=>p.y))+100;
  const width=canvas.clientWidth,height=canvas.clientHeight;
  const next=Math.max(.02,Math.min(1.3,width/(maxX-minX),height/(maxY-minY)));
  zoom=next;panX=(width-next*(maxX-minX))/2-next*minX;panY=(height-next*(maxY-minY))/2-next*minY;viewport();
}
function zoomAt(next,x=canvas.clientWidth/2,y=canvas.clientHeight/2) {
  const old=zoom;zoom=Math.max(.02,Math.min(8,next));panX=x-(x-panX)*zoom/old;panY=y-(y-panY)*zoom/old;viewport();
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
    if(pointer.moved)dragAgent(pointer.id,screenPoint(event));
    return;
  }
  if(pointer?.kind!=="pan")return;panX+=event.clientX-pointer.x;panY+=event.clientY-pointer.y;
  pointer.x=event.clientX;pointer.y=event.clientY;viewport();
});
for(const name of ["pointerup","pointercancel"])canvas.addEventListener(name,releaseAgent);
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
