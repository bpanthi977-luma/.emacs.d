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
const $=id=>document.getElementById(id);
let graph=null,at=null,loading=false,selectedId=null,selectedEdge=null,selectedGroup=null;
let model=null;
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
  // The view payload already leaves out "child", which repeats the spawn
  // direction; mail, supervision, and process inference stay distinct.
  return graph?graph.edges:[];
}
function fmt(iso) {
  if(!iso)return "—";
  return new Date(iso).toLocaleString(undefined,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit"});
}
function agentName(id) {return graph?.nodes[id]?.label||String(id||"?").slice(0,10);}

// ---------------------------------------------------------------------------
// What is drawn. The journal holds thousands of finished agents, and drawing
// each one made the browser crawl, so the view keeps the agents that matter
// as nodes and folds the rest into groups:
//
// - An agent is *kept* when it is active, matches the search, is selected,
//   or is an ancestor of one of those. A kept agent is never folded, so the
//   chain from a running worker up to its root coordinator is always visible.
// - The rest are *loose*. When a parent (or the top level) has GROUP_MIN or
//   more loose children, they become one group node standing for them and
//   everything under them. Clicking it opens GROUP_STEP more at a time, so
//   opening a thousand-strong group stays drawable.
// - An edge to a folded agent is drawn to its group, and parallel edges of
//   one kind between the same two nodes merge into one with a count.
const ACTIVE=new Set(["running","idle","starting"]);
const GROUP_MIN=3,GROUP_STEP=25;
const expanded=new Map(); // group key (parent id or "root") → loose children opened
function recency(a,b) {return (b.last_event_at||"").localeCompare(a.last_event_at||"")||a.id.localeCompare(b.id);}
function buildModel() {
  const nodes=graph.nodes,all=Object.values(nodes);
  const mode=$("view-filter").value,search=$("agent-search").value.trim().toLowerCase();
  const withAncestors=set=>{
    for(const id of [...set])for(let p=nodes[id]?.parent_instance_id;p&&nodes[p]&&!set.has(p);p=nodes[p].parent_instance_id)set.add(p);
    return set;
  };
  let shown;
  if(mode==="running")shown=withAncestors(new Set(all.filter(n=>ACTIVE.has(n.status)).map(n=>n.id)));
  else if(mode==="connected") {
    const connected=new Set();
    for(const n of all)if(nodes[n.parent_instance_id]) {connected.add(n.id);connected.add(n.parent_instance_id);}
    for(const e of graph.edges) {if(nodes[e.from])connected.add(e.from);if(nodes[e.to])connected.add(e.to);}
    shown=new Set(all.filter(n=>n.status!=="stopped"||connected.has(n.id)).map(n=>n.id));
  } else shown=new Set(all.map(n=>n.id));
  const keep=new Set([...shown].filter(id=>ACTIVE.has(nodes[id].status)));
  if(search) {
    const matches=[...shown].filter(id=>{const n=nodes[id];
      return `${n.label} ${n.id} ${n.runtime_type} ${n.status}`.toLowerCase().includes(search);});
    shown=withAncestors(new Set(matches));keep.clear();for(const id of matches)keep.add(id);
  }
  if(selectedId&&shown.has(selectedId))keep.add(selectedId);
  withAncestors(keep);for(const id of keep)shown.add(id);

  const children=new Map(),roots=[];
  for(const id of shown) {
    const parent=nodes[id].parent_instance_id;
    if(parent&&parent!==id&&shown.has(parent)) {if(!children.has(parent))children.set(parent,[]);children.get(parent).push(nodes[id]);}
    else roots.push(nodes[id]);
  }
  const items=[],rep=new Map(),groups=new Map(),visited=new Set();
  const hide=(id,gid)=>{ // a folded agent and its whole subtree are drawn as the group
    if(visited.has(id))return 0;visited.add(id);rep.set(id,gid);
    let count=0;for(const child of children.get(id)||[])count+=1+hide(child.id,gid);return count;
  };
  const visit=(key,list,parent)=>{
    list.sort(recency);
    const pinned=list.filter(n=>keep.has(n.id)),loose=list.filter(n=>!keep.has(n.id));
    let open=loose,folded=[];
    if(loose.length>=GROUP_MIN) {
      const opened=Math.min(loose.length,expanded.get(key)||0);
      if(loose.length-opened>=GROUP_MIN) {open=loose.slice(0,opened);folded=loose.slice(opened);}
      groups.set(key,{key,parent,total:loose.length,opened:open.length});
    }
    const grouped=groups.has(key)?key:null;
    for(const n of [...pinned,...open]) {
      if(visited.has(n.id))continue;visited.add(n.id);
      items.push({kind:"agent",id:n.id,node:n,group:keep.has(n.id)?null:grouped,origin:grouped&&`group:${key}`});
      rep.set(n.id,n.id);
      if(children.has(n.id))visit(n.id,children.get(n.id),n.id);
    }
    if(folded.length) {
      const id=`group:${key}`,statuses={};let descendants=0;
      for(const n of folded) {statuses[n.status]=(statuses[n.status]||0)+1;descendants+=hide(n.id,id);}
      items.push({kind:"group",id,key,parent,members:folded,descendants,statuses});
      Object.assign(groups.get(key),{id,members:folded});
    }
  };
  visit("root",roots,null);

  const edges=[],merged=new Map();
  for(const e of graph.edges) {
    const from=rep.get(e.from),to=rep.get(e.to);
    if(!from||!to||from===to)continue;
    if(from===e.from&&to===e.to) {edges.push({...e,key:`${e.kind}:${e.id}`});continue;}
    const key=`${e.kind}:${from}>${to}`;let edge=merged.get(key);
    if(!edge) {edge={kind:e.kind,id:key,key,from,to,count:0,status:e.status,merged:true,first_at:e.first_at,last_at:e.last_at};merged.set(key,edge);edges.push(edge);}
    edge.count++;
    if(e.first_at<edge.first_at)edge.first_at=e.first_at;if(e.last_at>edge.last_at)edge.last_at=e.last_at;
  }
  // Parentage holds the layout together even where no spawn edge was recorded.
  const relations=edges.map(e=>[e.from,e.to]);
  for(const item of items) {
    const parent=item.kind==="group"?item.parent:item.node.parent_instance_id;
    if(parent&&rep.get(parent))relations.push([rep.get(parent),item.id]);
  }
  const hidden=items.reduce((sum,i)=>sum+(i.kind==="group"?i.members.length+i.descendants:0),0);
  return {items,edges,relations,groups,rep,hidden};
}

// Force layout: the model and constants of the braindump page's d3-force
// graph (bpanthi977.com/js/graph.js), written out here because the page's CSP
// admits no script but this one. Links are springs, every pair of nodes
// repels, a collision radius keeps circles apart and a weak pull toward the
// origin keeps separate families on screen. The layout settles on its own;
// dragging pins a node and reheats it so its neighbours follow.
const physics={alpha:0.7,velocityDecay:0.25,linkStrength:0.2,linkDistance:30,
  charge:-1000,collideRadius:40,collideStrength:1,gravity:0.05,prewarm:20,
  alphaMin:0.001,dragAlpha:0.3,changeAlpha:0.3};
const ALPHA_DECAY=1-Math.pow(physics.alphaMin,1/300);
const sim={nodes:new Map(),links:[],alpha:0,alphaTarget:0,frame:null,shape:""};
function hashAngle(id) {
  let h=0;for(const c of String(id))h=(h*31+c.charCodeAt(0))|0;return (h>>>0)/4294967296*2*Math.PI;
}
function syncSimulation({items,relations}) {
  // Physics uses every relationship between drawn nodes, not only the drawn
  // lines, so toggling "All relationships" does not reshuffle.
  const present=new Set(items.map(i=>i.id)),pairs=new Map();
  for(const [a,b] of relations)if(a&&b&&a!==b&&present.has(a)&&present.has(b))pairs.set(a<b?`${a}|${b}`:`${b}|${a}`,[a,b]);
  const neighbours=new Map();
  for(const [a,b] of pairs.values()) {
    if(!neighbours.has(a))neighbours.set(a,[]);if(!neighbours.has(b))neighbours.set(b,[]);
    neighbours.get(a).push(b);neighbours.get(b).push(a);
  }
  const first=sim.nodes.size===0,next=new Map();
  for(const [index,item] of items.entries()) {
    let body=sim.nodes.get(item.id);
    if(!body) {
      // A newcomer starts where the group it was opened from stood, else
      // beside a node it relates to, else on d3's phyllotaxis spiral, so the
      // initial layout is deterministic.
      const anchor=[item.origin,...(neighbours.get(item.id)||[])].map(id=>id&&(next.get(id)||sim.nodes.get(id))).find(Boolean);
      const angle=hashAngle(item.id),radius=10*Math.sqrt(0.5+index),spiral=index*Math.PI*(3-Math.sqrt(5));
      body=anchor?{x:anchor.x+Math.cos(angle)*physics.linkDistance*2,y:anchor.y+Math.sin(angle)*physics.linkDistance*2}
        :{x:radius*Math.cos(spiral),y:radius*Math.sin(spiral)};
      Object.assign(body,{id:item.id,vx:0,vy:0,fx:null,fy:null});
    }
    next.set(item.id,body);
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
const radii=new Map(); // node id → drawn radius, so arrows stop at a group's larger rim
function targets(e,a,b) {
  const dx=b.x-a.x,dy=b.y-a.y,length=Math.max(1,Math.hypot(dx,dy));
  const ra=(radii.get(e.from)||21)+3,rb=(radii.get(e.to)||21)+4;
  return {a:{x:a.x+dx/length*ra,y:a.y+dy/length*ra},
    b:{x:b.x-dx/length*rb,y:b.y-dy/length*rb},dx,dy,length};
}
function edgePath(e,points) {
  const {a,b,dx,dy,length}=targets(e,points.get(e.from),points.get(e.to));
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
function statusSummary(statuses) {
  return Object.entries(statuses).sort((a,b)=>b[1]-a[1]).map(([s,n])=>`${n} ${s}`).join(" · ");
}
function groupLabel(item) {
  return item.parent?`children of ${short(agentName(item.parent),16)}`:"top-level agents";
}
function drawGraph() {
  canvas.replaceChildren();canvas.appendChild(shape("svg",{id:"graph-svg",role:"group",tabindex:0}));
  svg=canvas.firstChild;
  model=buildModel();syncSimulation(model);
  const points=sim.nodes,showAll=$("show-relations").checked;
  const edges=model.edges.filter(e=>showAll||["spawn","child_inferred"].includes(e.kind));
  const agents=model.items.filter(i=>i.kind==="agent").length,groups=model.items.length-agents;
  svg.setAttribute("viewBox",`0 0 ${Math.max(200,canvas.clientWidth)} ${Math.max(200,canvas.clientHeight)}`);
  svg.setAttribute("aria-label",`${agents} agents, ${groups} groups and ${edges.length} visible relationships`);
  svg.appendChild(makeDefinitions());
  const edgeLayer=shape("g",{class:"edge-layer"}),nodeLayer=shape("g",{class:"node-layer"});
  world=shape("g",{});world.append(edgeLayer,nodeLayer);svg.appendChild(world);
  nodeElements=new Map();edgeElements=[];radii.clear();
  for(const item of model.items)radii.set(item.id,item.kind==="group"?groupRadius(item):21);
  for(const e of edges) {
    const name=e.merged?`${e.kind} ×${e.count}`:e.kind;
    const group=shape("g",{class:`graph-link ${e.kind}${e.key===selectedEdge?" selected":""}`,"data-edge":e.key,
      tabindex:0,role:"button","aria-label":`${name} from ${e.from} to ${e.to}, ${e.status||"observed"}`});
    const title=shape("title",{},`${name} · ${e.status||"observed"}\n${e.from} → ${e.to}${e.subject?`\n${e.subject}`:""}`);
    const line=shape("path",{d:edgePath(e,points),class:`link-line ${e.kind}`,
      "marker-end":`url(#arrow-${e.kind})`});
    const a=points.get(e.from),b=points.get(e.to);
    const kind=shape("text",{x:(a.x+b.x)/2+8,y:(a.y+b.y)/2-12,class:"edge-label"},name);
    group.append(title,line,kind);edgeElements.push({edge:e,line,label:kind});
    const choose=()=>{selectedEdge=e.key;selectedId=null;selectedGroup=null;showDetail(e);relationships();drawGraph();};
    group.addEventListener("click",event=>{event.stopPropagation();choose();});
    group.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" ") {event.preventDefault();choose();}});
    edgeLayer.appendChild(group);
  }
  for(const item of model.items) {
    const group=item.kind==="group"?drawGroup(item):drawAgent(item);
    const point=points.get(item.id);
    group.setAttribute("transform",`translate(${point.x} ${point.y})`);
    nodeElements.set(item.id,group);nodeLayer.appendChild(group);
  }
  const empty=element("div",{id:"graph-empty"},`${model.items.length? "":"No agents match this view. Try “All agents”."}`);
  canvas.appendChild(empty);
  viewport();
  if(autoFit&&model.items.length)fitGraph(false);autoFit=false;
  $("graph-caption").textContent=
    `${agents} agents${groups?` and ${groups} groups standing for ${model.hidden} more`:""} shown of ${graph.counts.nodes} · `+
    `${edges.length} relationships drawn. ${graph.edges.length?"":"No pre-instrumentation edges can be inferred; these invocations are separate, not a failed tree."}`;
}
function drawAgent(item) {
  const node=item.node;
  const group=shape("g",{class:`agent-node ${node.status}${node.id===selectedId?" selected":""}`,
    "data-agent":node.id,tabindex:0,role:"button",
    "aria-label":`${node.label}, ${node.status}, ${node.runtime_type}`,"data-parent":node.parent_instance_id||""});
  const title=shape("title",{},`${node.label}\n${node.id}\n${node.status} · ${node.runtime_type}`);
  const ring=shape("circle",{r:23,class:"node-ring"}),circle=shape("circle",{r:21,class:`node-circle ${node.status}`});
  const type=shape("text",{x:0,y:4,class:"node-type","text-anchor":"middle"},node.runtime_type||"agent");
  const label=shape("text",{x:0,y:43,class:"node-label","text-anchor":"middle"},short(node.label,23));
  const status=shape("text",{x:0,y:58,class:"node-status","text-anchor":"middle"},node.status);
  group.append(title,ring,circle,type,label,status);
  const choose=()=>selectAgent(node.id,group);
  group.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" ") {event.preventDefault();choose();}});
  group.addEventListener("pointerdown",event=>startNodeDrag(event,item.id,choose));
  return group;
}
function groupRadius(item) {return Math.min(40,24+Math.log2(item.members.length)*2.5);}
function drawGroup(item) {
  const count=item.members.length,r=groupRadius(item);
  const group=shape("g",{class:`agent-node agent-group${item.key===selectedGroup?" selected":""}`,
    "data-group":item.key,tabindex:0,role:"button",
    "aria-label":`Group of ${count} inactive ${groupLabel(item)}; activate to open ${Math.min(count,GROUP_STEP)}`});
  const title=shape("title",{},`${count} ${groupLabel(item)}${item.descendants?` and ${item.descendants} under them`:""}\n${statusSummary(item.statuses)}\nClick to open ${Math.min(count,GROUP_STEP)}`);
  const back=shape("circle",{r,cx:7,cy:-6,class:"group-shadow"}),middle=shape("circle",{r,cx:3.5,cy:-3,class:"group-shadow"});
  const ring=shape("circle",{r:r+2,class:"node-ring"}),circle=shape("circle",{r,class:"node-circle group-circle"});
  const number=shape("text",{x:0,y:5,class:"group-count","text-anchor":"middle"},String(count));
  const label=shape("text",{x:0,y:r+22,class:"node-label","text-anchor":"middle"},groupLabel(item));
  const status=shape("text",{x:0,y:r+37,class:"node-status","text-anchor":"middle"},
    `${short(statusSummary(item.statuses),30)}${item.descendants?` · +${item.descendants} below`:""}`);
  group.append(title,back,middle,ring,circle,number,label,status);
  const choose=()=>selectGroup(item.key);
  group.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" ") {event.preventDefault();choose();openGroup(item.key);}});
  group.addEventListener("pointerdown",event=>startNodeDrag(event,item.id,choose,()=>openGroup(item.key)));
  return group;
}
function startNodeDrag(event,id,choose,click=null) {
  if(event.button!==0)return;event.stopPropagation();choose();
  pointer={kind:"node",id,startX:event.clientX,startY:event.clientY,moved:false,click};
  // Canvas persists across selections/refreshes and owns the complete drag.
  // A circular node's pointer capture must survive incident-edge changes.
  canvas.setPointerCapture(event.pointerId);
}
function selectAgent(id,group=null) {
  selectedId=id;selectedEdge=null;selectedGroup=null;showDetail(graph.nodes[id]);relationships();
  // Keep the actual pointer-owning SVG element mounted. A redraw on mousedown
  // would detach its pointer capture and make dragging unreliable.
  for(const other of canvas.querySelectorAll(".agent-node.selected"))other.classList.remove("selected");
  if(group)group.classList.add("selected");else drawGraph();
}
function selectGroup(key) {
  selectedGroup=key;selectedId=null;selectedEdge=null;showGroup(key);relationships();
  for(const other of canvas.querySelectorAll(".agent-node.selected"))other.classList.remove("selected");
  canvas.querySelector(`.agent-group[data-group="${CSS.escape(key)}"]`)?.classList.add("selected");
}
function openGroup(key,count=GROUP_STEP) {
  expanded.set(key,(expanded.get(key)||0)+count);drawGraph();showGroup(key);
}
function foldGroup(key) {
  expanded.delete(key);if(selectedId&&model?.items.find(i=>i.id===selectedId)?.group===key)selectedId=null;
  selectedGroup=key;drawGraph();showGroup(key);
}
function dragNode(id,point) {
  // Pinned to the pointer and drawn now, not on the next frame; the
  // reheated simulation moves its neighbours.
  const body=sim.nodes.get(id);if(!body)return;
  body.fx=body.x=point.x;body.fy=body.y=point.y;
  if(sim.alphaTarget!==physics.dragAlpha) {sim.alphaTarget=physics.dragAlpha;run();}
  renderPositions();
}
function releaseNode() {
  const done=pointer;pointer=null;
  if(done?.kind==="node") {
    const body=sim.nodes.get(done.id);if(body){body.fx=null;body.fy=null;}
    sim.alphaTarget=0;
    if(!done.moved&&done.click)done.click();
  }
}
function short(value,length) {return String(value||"unknown").length>length?`${String(value).slice(0,length-1)}…`:String(value||"unknown");}
function edgeByKey(key) {return model?.edges.find(e=>e.key===key)||null;}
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

// ---------------------------------------------------------------------------
// The side panel.
function detailList(data) {
  const list=element("dl");
  for(const [key,value] of Object.entries(data)) {
    if(value===null||value===undefined)continue;
    list.appendChild(element("dt",{},key));list.appendChild(element("dd",{},String(value)));
  }
  return list;
}
let detailSequence=0;
function showDetail(subject) {
  const target=$("detail"),heading=$("detail-heading");
  target.replaceChildren();detailSequence++;
  if(!subject) {heading.textContent="Selection details";target.textContent="Select a node or an edge.";return;}
  const edge=subject.kind&&subject.from&&subject.to;
  if(edge) {
    heading.textContent=subject.merged?`${subject.count} ${subject.kind} relationships`:`${subject.kind} relationship`;
    target.appendChild(detailList(subject.merged?{Kind:subject.kind,Count:subject.count,From:subject.from,To:subject.to,
      "First observed":subject.first_at,"Last observed":subject.last_at}:{
      Kind:subject.kind,Status:subject.status,From:subject.from,To:subject.to,
      "Tool call":subject.tool_call_id,Subject:subject.subject,
      "First observed":subject.first_at,"Last observed":subject.last_at}));
    return;
  }
  heading.textContent=`Agent: ${subject.label}`;
  const render=n=>({
    Status:n.status,"Root trace":n.root_trace_id,"Parent":n.parent_instance_id||"—",
    Spawn:n.spawn_id,Runtime:n.runtime_type,Role:n.role,
    Terminal:n.terminal_id,Conversation:n.session_id,"Working directory":n.cwd,
    Model:n.model?.id?`${n.model.provider||""}/${n.model.id}`:undefined,
    Process:n.process?.pid?`${n.process.pid}${n.process.start_time?` · ${n.process.start_time}`:""}`:undefined,
    "First observed":n.first_seen_at,"Last event":n.last_event_at,
    Heartbeat:n.heartbeat_at,Ended:n.exit_reason,"Liveness evidence":n.liveness_evidence});
  target.appendChild(detailList(render(subject)));
  const item=model?.items.find(i=>i.id===subject.id);
  if(item?.group)target.appendChild(foldButton(item.group));
  // The view carries only what the graph draws; the rest of one agent's
  // record comes from the same replay at the same moment.
  const sequence=detailSequence;
  fetchJson(`/graph/node?id=${encodeURIComponent(subject.id)}${at?`&at=${encodeURIComponent(at)}`:""}`).then(({node})=>{
    if(sequence!==detailSequence)return;
    target.replaceChildren(detailList(render(node)));if(item?.group)target.appendChild(foldButton(item.group));
  }).catch(()=>{});
}
function foldButton(key) {
  const button=element("button",{type:"button",className:"panel-action"},"Fold this group back");
  button.addEventListener("click",()=>foldGroup(key));return button;
}
function showGroup(key) {
  const target=$("detail"),heading=$("detail-heading"),info=model?.groups.get(key);
  target.replaceChildren();detailSequence++;
  if(!info) {heading.textContent="Selection details";target.textContent="This group is no longer in view.";return;}
  const item=model.items.find(i=>i.kind==="group"&&i.key===key);
  heading.textContent=`Group: ${info.total} ${info.parent?`children of ${agentName(info.parent)}`:"top-level agents"}`;
  target.appendChild(detailList({Opened:`${info.opened} of ${info.total}`,
    Folded:item?`${item.members.length}${item.descendants?` (+${item.descendants} below them)`:""}`:"none",
    Statuses:item?statusSummary(item.statuses):undefined}));
  const actions=element("div",{className:"panel-actions"});
  const add=(text,handler)=>{const b=element("button",{type:"button",className:"panel-action"},text);b.addEventListener("click",handler);actions.appendChild(b);};
  if(item) {
    add(`Open ${Math.min(GROUP_STEP,item.members.length)} more`,()=>openGroup(key));
    if(item.members.length<=500)add("Open all",()=>openGroup(key,item.members.length));
  }
  if(info.opened)add("Fold back",()=>foldGroup(key));
  target.appendChild(actions);
  if(item) {
    // Picking a member keeps it out of the group, like any selected agent.
    const list=element("ol",{className:"group-members"});
    for(const n of item.members.slice(0,200)) {
      const b=element("button",{type:"button",className:"member"},`${short(n.label,28)} · ${n.status}`);
      b.title=`${n.id}\nlast event ${fmt(n.last_event_at)}`;
      b.addEventListener("click",()=>{selectedId=n.id;selectedGroup=null;drawGraph();showDetail(graph.nodes[n.id]);relationships();});
      const li=element("li");li.appendChild(b);list.appendChild(li);
    }
    target.appendChild(list);
    if(item.members.length>200)target.appendChild(element("p",{className:"subtle"},`…and ${item.members.length-200} more`));
  }
}
function relationships() {
  const panel=$("relationships");panel.replaceChildren();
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
  const list=$("activity");list.replaceChildren();
  for(const e of graph.events.slice(-100).reverse()) {
    const item=element("li",{},`${e.kind} · ${e.agent_instance_id}`);
    item.appendChild(element("span",{className:"event-id"},`${e.occurred_at} · source sequence ${e.source_seq}`));list.appendChild(item);
  }
}
function show(data) {
  graph=data;if(!graph.nodes[selectedId])selectedId=null;
  const historical=data.range.is_historical;
  $("mode").textContent=playing?" PLAYING":historical?" HISTORICAL":" LIVE";
  $("mode").classList.toggle("historical",historical);
  $("summary").textContent=`${data.counts.nodes} agents · ${data.counts.edges} relationships · ${data.counts.events} events`;
  drawGraph();
  if(!edgeByKey(selectedEdge))selectedEdge=null;
  if(selectedGroup&&!model.groups.has(selectedGroup))selectedGroup=null;
  // A live refresh re-renders the panel only when the subject changed in
  // it, so a refresh every three seconds does not refetch an agent's detail.
  if(selectedGroup)showGroup(selectedGroup);
  else if(selectedEdge)showDetail(edgeByKey(selectedEdge));
  else if(!selectedId)showDetail(null);
  else if(historical||!lastDetail||lastDetail.id!==selectedId||lastDetail.stamp!==graph.nodes[selectedId].last_event_at)showDetail(graph.nodes[selectedId]);
  lastDetail=selectedId?{id:selectedId,stamp:graph.nodes[selectedId].last_event_at}:null;
  relationships();activity();
  if(data.conflicts.length)alertProblem(`${data.conflicts.length} identity conflicts retained as evidence, not merged.`);
  else if(!warning.dataset.network)alertProblem("");
}
let lastDetail=null;

// ---------------------------------------------------------------------------
// Time. The scrubber spans the journal in wall-clock time, with a tick
// histogram of when events happened above it. `at' is null for the live
// graph, else the ISO moment the graph is replayed at.
const ticks=$("ticks");
const span={earliest:null,latest:null,fetchedAt:0};
// One replay request at a time. Scrubbing asks for a new moment on every
// mouse move, and sending each one queued replays on the collector faster
// than it answers, so the graph trailed the thumb by seconds. While a
// request is out, later asks only note that the moment moved; when it
// returns, it is drawn and one more request fetches wherever `at' is by then.
let viewLoad=null,viewAgain=false;
function loadView() {
  if(viewLoad) {viewAgain=true;return viewLoad;}
  viewLoad=(async()=>{
    try {
      do {
        viewAgain=false;const moment=at;
        const value=await fetchJson(moment?`/graph/view?at=${encodeURIComponent(moment)}`:"/graph/view");
        show(value); // even a moment already passed: the nearest frame beats none while dragging
      } while(viewAgain);
    } finally {viewLoad=null;}
    return true;
  })();
  return viewLoad;
}
async function loadTimeline() {
  const width=ticks.clientWidth||600,bins=Math.max(40,Math.min(1000,Math.floor(width/3)));
  const data=await fetchJson(`/graph/timeline?bins=${bins}`);
  span.earliest=data.earliest;span.latest=data.latest;span.fetchedAt=Date.now();
  timeline.disabled=!data.total;
  if(!data.total)return;
  const low=Date.parse(data.earliest),high=Date.parse(data.latest);
  timeline.min=String(low);timeline.max=String(Math.max(high,low+1));
  timeline.value=String(at?Date.parse(at):high);
  $("range-start").textContent=fmt(data.earliest);$("range-end").textContent=fmt(data.latest);
  $("jump").min=localInput(low);$("jump").max=localInput(high);
  const top=Math.max(...data.bins);
  ticks.setAttribute("viewBox",`0 0 ${data.bins.length} 1`);ticks.replaceChildren();
  for(const [i,count] of data.bins.entries()) {
    if(!count)continue;
    // Square-root height: one quiet event stays visible beside a burst.
    const h=0.15+0.85*Math.sqrt(count/top);
    const bar=shape("rect",{x:i+0.1,y:1-h,width:0.8,height:h,class:"tick"});
    bar.appendChild(shape("title",{},`${count} ${count===1?"change":"changes"}`));ticks.appendChild(bar);
  }
  ticks.dataset.low=String(low);ticks.dataset.high=String(high);ticks.dataset.bins=String(data.bins.length);
  ticks.appendChild(shape("line",{x1:0,x2:0,y1:0,y2:1,class:"tick-cursor"}));
  markMoment();
  if(!at)$("timestamp").textContent=`${fmt(data.earliest)} → ${fmt(data.latest)}`;
}
function markMoment() {
  // Bars after the replayed moment fade, and a line marks the moment itself.
  const cursor=ticks.querySelector(".tick-cursor");if(!cursor)return;
  const low=Number(ticks.dataset.low),high=Number(ticks.dataset.high),bins=Number(ticks.dataset.bins);
  cursor.style.display=at?"":"none";
  const x=at?(Date.parse(at)-low)/Math.max(1,high-low)*bins:bins;
  cursor.setAttribute("x1",x);cursor.setAttribute("x2",x);
  for(const bar of ticks.querySelectorAll(".tick"))bar.classList.toggle("future",Number(bar.getAttribute("x"))>x);
}
function localInput(ms) {
  const d=new Date(ms),pad=n=>String(n).padStart(2,"0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function setMoment(ms,caption="") {
  at=new Date(ms).toISOString();
  timeline.value=String(ms);$("jump").value=localInput(ms);
  markMoment();
  const stamp=$("timestamp");stamp.textContent=`Replay at ${fmt(at)}${caption?` · ${caption}`:""}`;stamp.dataset.at=at;
}
async function goLive() {
  stopPlaying();at=null;autoFit=false;delete $("timestamp").dataset.at;$("jump").value="";markMoment();
  await refresh();
}
async function refresh() {
  if(loading||at||pointer?.kind==="node")return;loading=true;
  try {
    await loadView();
    if(!span.latest||graph.range.latest>span.latest&&Date.now()-span.fetchedAt>10000||!timeline.max||timeline.disabled)await loadTimeline();
    else {timeline.value=timeline.max;$("timestamp").textContent=`${fmt(span.earliest)} → ${fmt(span.latest)}`;}
    delete warning.dataset.network;
  } catch(error) {warning.dataset.network="1";alertProblem(`Could not refresh: ${error.message}. Last successful graph retained; outboxes keep recording.`);}
  finally {loading=false;}
}
async function historical() {
  try {await loadView();} catch(error) {alertProblem(error.message);}
}
// Stepping and playback move only through events that change the graph;
// heartbeats and tool calls would be frames where nothing moves.
async function nextEvents(fromIso,limit=200) {
  const {events}=await fetchJson(`/graph/events?changes=1&start=${encodeURIComponent(fromIso)}&limit=${limit}`);
  const from=Date.parse(fromIso);return events.filter(e=>Date.parse(e.occurred_at)>from);
}
async function previousEvent(fromIso) {
  const {events}=await fetchJson(`/graph/events?changes=1&end=${encodeURIComponent(fromIso)}&tail=1&limit=50`);
  const from=Date.parse(fromIso);return events.filter(e=>Date.parse(e.occurred_at)<from).at(-1)||null;
}
function describeEvent(e,more=0) {
  const subject=e.payload?.subject_instance_id||e.agent_instance_id;
  return `${e.kind} · ${short(agentName(subject),24)}${more?` (+${more} more)`:""}`;
}
async function step(direction) {
  stopPlaying();
  try {
    const event=direction>0?(await nextEvents(at||span.latest||new Date().toISOString(),50))[0]
      :await previousEvent(at||new Date(Date.parse(span.latest||Date.now())+1).toISOString());
    if(!event) {$("timestamp").textContent=direction>0?"No later event":"No earlier event";return;}
    setMoment(Date.parse(event.occurred_at),describeEvent(event));await historical();
    setMoment(Date.parse(event.occurred_at),describeEvent(event)); // name the agent the replay now knows
  } catch(error) {alertProblem(error.message);}
}

// Playback. One change at a time steps through the graph-changing events
// at N a second; accelerated time runs a clock N times faster than real time. A
// frame waits for the previous replay to arrive, so a slow replay lowers the
// frame rate instead of queueing requests. When frames fall behind the
// requested event rate, a frame takes several events at once and says so.
const SPEEDS={event:[[1,"1 change/s"],[2,"2 changes/s"],[5,"5 changes/s"],[10,"10 changes/s"],[50,"50 changes/s"],[250,"250 changes/s"]],
  time:[[60,"1 min/s"],[600,"10 min/s"],[3600,"1 h/s"],[21600,"6 h/s"],[86400,"1 day/s"]]};
let playing=null;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function fillSpeeds() {
  const select=$("play-speed"),options=SPEEDS[$("play-mode").value];
  select.replaceChildren(...options.map(([value,label])=>element("option",{value:String(value)},label)));
  select.value=String(options[1][0]);
}
function stopPlaying() {
  if(!playing)return;playing=null;
  const button=$("play");button.textContent="▶ Play";button.setAttribute("aria-pressed","false");
  if(at)$("mode").textContent=" HISTORICAL";
}
async function play() {
  if(playing) {stopPlaying();return;}
  if(!span.earliest)return;
  const run=playing={};
  const button=$("play");button.textContent="⏸ Pause";button.setAttribute("aria-pressed","true");
  $("mode").textContent=" PLAYING";
  // Playing from the live graph replays from the start.
  if(!at||Date.parse(at)>=Date.parse(span.latest))setMoment(Date.parse(span.earliest)-1);
  let queue=[],last=performance.now(),clock=Date.parse(at);
  try {
    while(playing===run) {
      const mode=$("play-mode").value,speed=Number($("play-speed").value),now=performance.now();
      const elapsed=Math.max(now-last,1);last=now;
      if(mode==="event") {
        const take=Math.max(1,Math.round(elapsed*speed/1000));
        if(queue.length<take)queue.push(...await nextEvents(queue.at(-1)?.occurred_at||at,Math.max(200,take*2)));
        if(!queue.length)break;
        const batch=queue.splice(0,take),event=batch.at(-1);
        clock=Date.parse(event.occurred_at);
        setMoment(clock,describeEvent(event,batch.length-1));
        await historical();
        if(playing!==run)break;
        setMoment(clock,describeEvent(event,batch.length-1));
        await sleep(Math.max(0,1000/speed-(performance.now()-now)));
      } else {
        queue=[];clock=Math.min(clock+elapsed*speed,Date.parse(span.latest));
        setMoment(clock);await historical();
        if(clock>=Date.parse(span.latest))break;
        await sleep(Math.max(0,150-(performance.now()-now)));
      }
    }
  } catch(error) {alertProblem(error.message);}
  if(playing===run)stopPlaying();
}

// ---------------------------------------------------------------------------
// Controls.
$("refresh").addEventListener("click",()=>at?historical():refresh());
$("live").addEventListener("click",goLive);
timeline.addEventListener("input",()=>{stopPlaying();setMoment(Number(timeline.value));historical();});
$("jump").addEventListener("change",()=>{
  const ms=new Date($("jump").value).getTime();if(!Number.isFinite(ms))return;
  stopPlaying();
  if(span.latest&&ms>=Date.parse(span.latest)) {goLive();return;}
  setMoment(Math.max(ms,Date.parse(span.earliest||ms)));historical();
});
$("step-back").addEventListener("click",()=>step(-1));
$("step-forward").addEventListener("click",()=>step(1));
$("play").addEventListener("click",play);
$("play-mode").addEventListener("change",fillSpeeds);
fillSpeeds();
for(const [id,fit] of [["zoom-in",()=>zoomAt(zoom*1.3)],["zoom-out",()=>zoomAt(zoom/1.3)],["fit",()=>fitGraph()]])
  $(id).addEventListener("click",fit);
$("collapse-all").addEventListener("click",()=>{expanded.clear();if(graph)drawGraph();if(selectedGroup)showGroup(selectedGroup);});
for(const id of ["view-filter","show-relations"])$(id).addEventListener("change",()=>{autoFit=id==="view-filter";if(graph)drawGraph();});
$("agent-search").addEventListener("input",()=>{autoFit=true;if(graph)drawGraph();});
$("expand").addEventListener("click",()=>{
  const expandedView=document.body.classList.toggle("graph-expanded");
  const button=$("expand");button.textContent=expandedView?"Narrow":"Expand";button.setAttribute("aria-pressed",String(expandedView));
  requestAnimationFrame(()=>{if(graph)drawGraph();fitGraph();});
});
canvas.addEventListener("pointerdown",event=>{if(event.button!==0)return;pointer={kind:"pan",x:event.clientX,y:event.clientY};canvas.setPointerCapture(event.pointerId);});
canvas.addEventListener("pointermove",event=>{
  if(pointer?.kind==="node") {
    if(Math.hypot(event.clientX-pointer.startX,event.clientY-pointer.startY)>3)pointer.moved=true;
    if(pointer.moved)dragNode(pointer.id,screenPoint(event));
    return;
  }
  if(pointer?.kind!=="pan")return;panX+=event.clientX-pointer.x;panY+=event.clientY-pointer.y;
  pointer.x=event.clientX;pointer.y=event.clientY;viewport();
});
canvas.addEventListener("pointerup",releaseNode);
canvas.addEventListener("pointercancel",()=>{if(pointer)pointer.moved=true;releaseNode();});
canvas.addEventListener("wheel",event=>{event.preventDefault();const rect=canvas.getBoundingClientRect();zoomAt(zoom*(event.deltaY>0?.9:1.1),event.clientX-rect.left,event.clientY-rect.top);},{passive:false});
$("status-link").addEventListener("click",event=>{event.preventDefault();window.open("/graph/status","_blank","noopener,noreferrer");});
let stream,subscribed=false;
async function subscribe() {
  // No token-bearing SSE URL: a loopback-only HttpOnly SameSite cookie.
  if(!subscribed) {try {await fetchJson("/graph/session");subscribed=true;} catch {setTimeout(subscribe,3000);return;}}
  try {stream=new EventSource("/graph/subscribe");
    stream.addEventListener("graph",()=>{if(!at)setTimeout(refresh,250);});
    stream.onerror=()=>{stream.close();setTimeout(subscribe,10000);};
  } catch {/* Normal recovery polling continues. */}
}
window.addEventListener("resize",()=>{if(graph){drawGraph();fitGraph();}if(span.latest)loadTimeline().catch(()=>{});});
refresh();subscribe();setInterval(()=>{if(!at)refresh();},3000);
