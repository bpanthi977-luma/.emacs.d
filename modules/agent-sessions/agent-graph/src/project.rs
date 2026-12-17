//! Nodes and edges as a projection of the journal.
//!
//! The graph is what replaying the events in order produces.
//! `Projection::apply` takes one event at a time, so the live graph advances
//! by each new event instead of replaying all of history.  Every node, edge,
//! spawn and message keeps a version for each event that changed it (see
//! `versioned`), so the graph after any prefix of the replay is read off
//! those versions (`Projection::at`), never replayed again.

use crate::event::{Event, Kind, Text, truthy, valid_id};
use crate::versioned::{At, Versioned};
use serde_json::{Map, Value};
use std::ops::Deref;
use std::sync::Arc;

/// Emacs's own journal: observations about other agents, never an agent.
pub const CONTROL_PREFIX: &str = "emacs-control-";

pub fn is_control_writer(id: &str) -> bool {
    id.starts_with(CONTROL_PREFIX)
}

/// An agent.  Most events change only its status, times and counts, so
/// those are copied into each version; what an agent is (`NodeCore`) is
/// shared between versions until an event changes it.
#[derive(Clone, Debug, Default)]
pub struct Node {
    core: Arc<NodeCore>,
    pub status: &'static str,
    pub last_event_at: Text,
    pub heartbeat_at: Option<Text>,
    pub turns: u32,
    pub turn_status: Option<Text>,
    pub tool_calls: u32,
    pub retries: u32,
}

#[derive(Clone, Debug, Default)]
pub struct NodeCore {
    pub id: Text,
    pub root_trace_id: Option<Text>,
    pub parent_instance_id: Option<Text>,
    pub spawn_id: Option<Text>,
    pub runtime_type: Text,
    pub label: Text,
    pub role: Text,
    pub first_seen_at: Text,
    pub terminal_id: Option<Text>,
    pub session_id: Option<Text>,
    pub cwd: Option<Text>,
    pub process: Option<Arc<Map<String, Value>>>,
    pub model: Option<Arc<Map<String, Value>>>,
    pub explicit_spawn: bool,
    pub started_evidence: Option<Text>,
    pub agent_revision: Option<Text>,
    pub exit_reason: Option<Text>,
    pub previous_status: Option<&'static str>,
    pub session_started: bool,
    pub resume_count: u32,
    pub conflicts: Vec<Conflict>,
}

impl Deref for Node {
    type Target = NodeCore;
    fn deref(&self) -> &NodeCore {
        &self.core
    }
}

/// Set a shared field only when the value differs, so an event repeating
/// what is already known does not copy the shared part.
macro_rules! set_core {
    ($item:expr, $field:ident, $value:expr) => {{
        let value = $value;
        if $item.$field != value {
            $item.core_mut().$field = value;
        }
    }};
}

impl Node {
    fn blank(id: &Text, at: &Text) -> Node {
        Node {
            core: Arc::new(NodeCore {
                id: id.clone(),
                runtime_type: "unknown".into(),
                label: id.chars().take(10).collect::<String>().into(),
                role: "unknown".into(),
                first_seen_at: at.clone(),
                ..NodeCore::default()
            }),
            status: "unknown",
            last_event_at: at.clone(),
            ..Node::default()
        }
    }
    fn core_mut(&mut self) -> &mut NodeCore {
        Arc::make_mut(&mut self.core)
    }
    /// What the view draws of an agent; replay marks an event that changes it.
    fn look(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        (&self.status, &self.label, &self.parent_instance_id, &self.runtime_type).hash(&mut hash);
        hash.finish()
    }
}

/// A relationship: its status and last time per version, the rest shared.
#[derive(Clone, Debug, Default)]
pub struct Edge {
    core: Arc<EdgeCore>,
    pub status: &'static str,
    pub last_at: Text,
}

impl Deref for Edge {
    type Target = EdgeCore;
    fn deref(&self) -> &EdgeCore {
        &self.core
    }
}

/// Kept whole as the producer recorded it, though not every field is drawn.
#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
pub struct EdgeCore {
    pub id: Text,
    pub kind: &'static str,
    pub first_at: Text,
    pub from: Option<Text>,
    pub to: Option<Text>,
    pub parent_instance_id: Option<Text>,
    pub child_instance_id: Option<Text>,
    pub root_trace_id: Option<Text>,
    pub terminal_id: Option<Text>,
    pub runtime_type: Option<Text>,
    pub spawner: Option<Text>,
    pub tool_call_id: Option<Text>,
    pub observed_by: Option<Text>,
    pub evidence: Option<Text>,
    pub exit_code: Option<Value>,
    pub target_descriptor: Option<Arc<Map<String, Value>>>,
    pub from_kind: Option<Text>,
    pub to_kind: Option<Text>,
    pub subject: Option<Text>,
    pub message_type: Option<Text>,
}

impl Edge {
    pub fn key(&self) -> String {
        edge_key(self.kind, &self.id)
    }
    fn core_mut(&mut self) -> &mut EdgeCore {
        Arc::make_mut(&mut self.core)
    }
}

pub fn edge_key(kind: &str, id: &str) -> String {
    format!("{kind}:{id}")
}

#[derive(Clone, Debug)]
pub struct Conflict {
    /// "node" or "edge" and its id.
    pub subject: Text,
    pub field: &'static str,
    pub kept: Text,
    pub ignored: Text,
    pub event_id: Text,
}

/// Kept whole as the producer recorded it, though not every field is drawn.
#[allow(dead_code)]
#[derive(Clone, Debug)]
pub struct Spawn {
    pub id: Text,
    pub from: Option<Text>,
    pub to: Text,
    pub tool_call_id: Option<Text>,
    pub requested_at: Text,
    pub status: &'static str,
    pub exit_code: Option<Value>,
    pub finished_at: Option<Text>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Party {
    pub kind: Text,
    pub id: Text,
    pub evidence: Option<Text>,
}

/// Kept whole as the producer recorded it, though not every field is drawn.
#[allow(dead_code)]
#[derive(Clone, Debug)]
pub struct Message {
    pub id: Text,
    pub from: Party,
    pub to: Party,
    pub subject: Option<Text>,
    pub first_event_at: Text,
    pub status: &'static str,
}

/// Fields an event sets on a node.  `None` leaves the field alone, as an
/// absent or null value did in the original replay.
#[derive(Default)]
struct NodeFields {
    root_trace_id: Option<Text>,
    parent_instance_id: Option<Text>,
    spawn_id: Option<Text>,
    terminal_id: Option<Text>,
    session_id: Option<Text>,
    runtime_type: Option<Text>,
    role: Option<Text>,
    label: Option<Text>,
    cwd: Option<Text>,
    process: Option<Arc<Map<String, Value>>>,
    model: Option<Arc<Map<String, Value>>>,
    agent_revision: Option<Text>,
    explicit_spawn: Option<bool>,
}

#[derive(Default)]
struct EdgeFields {
    from: Option<Text>,
    to: Option<Text>,
    parent_instance_id: Option<Text>,
    child_instance_id: Option<Text>,
    root_trace_id: Option<Text>,
    runtime_type: Option<Text>,
    spawner: Option<Text>,
    tool_call_id: Option<Text>,
    observed_by: Option<Text>,
    evidence: Option<Text>,
    exit_code: Option<Value>,
    status: Option<&'static str>,
    target_descriptor: Option<Arc<Map<String, Value>>>,
    from_kind: Option<Text>,
    to_kind: Option<Text>,
    subject: Option<Text>,
    message_type: Option<Text>,
}

#[derive(Clone, Default)]
pub struct Projection {
    pub nodes: Versioned<Node>,
    pub edges: Versioned<Edge>,
    pub spawns: Versioned<Spawn>,
    pub messages: Versioned<Message>,
    /// Each with the event that recorded it.
    conflicts: Vec<(u32, Conflict)>,
    /// Who held a terminal or agent session at each moment of replay.  A mail
    /// endpoint or legacy coordinator named only by terminal resolves through
    /// these, and the result is labelled with that evidence, never identity.
    terminals: Versioned<Text>,
    sessions: Versioned<Text>,
    /// How many events have been applied; the next one is event `applied`.
    pub applied: usize,
    /// The events that named an invalid id, each of which got a fresh one.
    invalid_ids: Vec<u32>,
    touched: Option<Vec<(Touched, Option<Look>)>>,
}

/// The graph as it stood after a prefix of the replay.
#[derive(Clone, Copy)]
pub struct Graph<'a> {
    pub nodes: At<'a, Node>,
    pub edges: At<'a, Edge>,
    pub spawns: At<'a, Spawn>,
    conflicts: &'a [(u32, Conflict)],
}

#[derive(Clone, PartialEq)]
enum Touched {
    Node(Text),
    Edge(String),
}

#[derive(Clone, PartialEq)]
enum Look {
    Node(u64),
    Edge(Option<Text>, Option<Text>),
}

fn text(value: Option<&Value>) -> Option<Text> {
    match value {
        Some(Value::String(s)) if !s.is_empty() => Some(s.as_str().into()),
        _ => None,
    }
}
fn text_or(value: Option<&Value>, fallback: &str) -> Text {
    text(value).unwrap_or_else(|| fallback.into())
}
fn object(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    }
}
fn valid(value: Option<&Value>) -> Option<Text> {
    match value {
        Some(Value::String(s)) if valid_id(s) => Some(s.as_str().into()),
        _ => None,
    }
}

/// What a first-writer-wins field makes of a new value.
enum Claim {
    /// No value, or a different one already held (recorded as a conflict).
    Refused,
    /// The value already held.
    Held,
    /// The first value: to be stored.
    First(Text),
}

/// Identity fields are first-writer-wins: a late delivery or a status update
/// never claims a new parent.  The ignored value is kept as evidence.
fn first_writer(
    slot: &Option<Text>,
    value: Option<Text>,
    field: &'static str,
    subject: &str,
    event: &Event,
    found: &mut Vec<Conflict>,
) -> Claim {
    let Some(value) = value else { return Claim::Refused };
    match slot {
        Some(kept) if *kept != value => {
            found.push(Conflict {
                subject: subject.into(),
                field,
                kept: kept.clone(),
                ignored: value,
                event_id: event.event_id.as_str().into(),
            });
            Claim::Refused
        }
        Some(_) => Claim::Held,
        None => Claim::First(value),
    }
}

/// Apply a first-writer-wins FIELD of ITEM; true if ITEM now holds the value.
macro_rules! claim {
    ($item:expr, $field:ident, $value:expr, $subject:expr, $event:expr, $found:expr) => {
        match first_writer(&$item.$field, $value, stringify!($field), $subject, $event, $found) {
            Claim::Refused => false,
            Claim::Held => true,
            Claim::First(value) => {
                $item.core_mut().$field = Some(value);
                true
            }
        }
    };
}

const SUBJECTLESS: [Kind; 8] = [
    Kind::SpawnRequested,
    Kind::SpawnRole,
    Kind::SpawnAttempted,
    Kind::SpawnFinished,
    Kind::MailSent,
    Kind::MailDelivered,
    Kind::MailRead,
    Kind::MailShellDeferred,
];

impl Projection {
    pub fn new() -> Projection {
        Projection::default()
    }

    /// Apply one event.  Events must come in replay order.  Returns whether
    /// the event changed what the view draws: an agent appearing, or its
    /// status, label, parent or runtime changing, or a drawn relationship
    /// appearing or moving.  Heartbeats and tool counts change nothing drawn.
    pub fn apply(&mut self, event: &Event) -> bool {
        self.touched = Some(Vec::new());
        self.advance(event);
        let touched = self.touched.take().unwrap_or_default();
        touched.into_iter().any(|(key, before)| self.look(&key) != before)
    }

    /// Apply one event without noting whether it changed what is drawn.
    pub fn advance(&mut self, event: &Event) {
        let now = self.applied as u32;
        self.nodes.begin(now);
        self.edges.begin(now);
        self.spawns.begin(now);
        self.messages.begin(now);
        self.terminals.begin(now);
        self.sessions.begin(now);
        self.apply_inner(event);
        self.applied += 1;
    }

    /// The graph after the first UPTO events (all of them, if more).
    pub fn at(&self, upto: usize) -> Graph<'_> {
        let upto = upto.min(self.applied);
        Graph {
            nodes: self.nodes.at(upto),
            edges: self.edges.at(upto),
            spawns: self.spawns.at(upto),
            conflicts: &self.conflicts[..self.conflicts.partition_point(|(at, _)| (*at as usize) < upto)],
        }
    }

    /// The graph after every event applied so far.
    pub fn now(&self) -> Graph<'_> {
        self.at(self.applied)
    }

    /// Undo every event from UPTO on, so that replay can continue from
    /// there: an event that belongs earlier than ones already applied is
    /// fitted in by rewinding to its place and applying it and the rest again.
    pub fn rewind(&mut self, upto: usize) {
        if upto >= self.applied {
            return;
        }
        self.nodes.rewind(upto);
        self.edges.rewind(upto);
        self.spawns.rewind(upto);
        self.messages.rewind(upto);
        self.terminals.rewind(upto);
        self.sessions.rewind(upto);
        self.conflicts.truncate(self.conflicts.partition_point(|(at, _)| (*at as usize) < upto));
        self.invalid_ids.truncate(self.invalid_ids.partition_point(|&at| (at as usize) < upto));
        self.applied = upto;
    }

    /// Give back the room the histories grew into, after a large batch.
    pub fn shrink_to_fit(&mut self) {
        self.nodes.shrink_to_fit();
        self.edges.shrink_to_fit();
        self.spawns.shrink_to_fit();
        self.messages.shrink_to_fit();
        self.terminals.shrink_to_fit();
        self.sessions.shrink_to_fit();
        self.conflicts.shrink_to_fit();
    }

    /// How many versions the history keeps, for measuring.
    pub fn version_count(&self) -> usize {
        self.nodes.version_count()
            + self.edges.version_count()
            + self.spawns.version_count()
            + self.messages.version_count()
            + self.terminals.version_count()
            + self.sessions.version_count()
    }

    fn look(&self, key: &Touched) -> Option<Look> {
        match key {
            Touched::Node(id) => self.nodes.get(id).map(|n| Look::Node(n.look())),
            Touched::Edge(key) => self.edges.get(key).map(|e| Look::Edge(e.from.clone(), e.to.clone())),
        }
    }

    fn touch(&mut self, key: impl FnOnce() -> Touched) {
        if self.touched.is_none() {
            return;
        }
        let key = key();
        if !self.touched.as_ref().unwrap().iter().any(|(k, _)| *k == key) {
            let before = self.look(&key);
            self.touched.as_mut().unwrap().push((key, before));
        }
    }

    /// Create or update a node; returns the id it was stored under.
    fn node(&mut self, id: &str, event: &Event, fields: NodeFields) -> Text {
        let id: Text = if valid_id(id) {
            id.into()
        } else {
            self.invalid_ids.push(self.applied as u32);
            format!("invalid-{}", self.invalid_ids.len()).into()
        };
        self.touch(|| Touched::Node(id.clone()));
        let n = self.nodes.get_or_insert_with(&id, || Node::blank(&id, &event.at));
        let mut found = Vec::new();
        let subject = format!("node:{id}");
        claim!(n, root_trace_id, fields.root_trace_id, &subject, event, &mut found);
        claim!(n, parent_instance_id, fields.parent_instance_id, &subject, event, &mut found);
        claim!(n, spawn_id, fields.spawn_id, &subject, event, &mut found);
        let terminal = fields.terminal_id.clone();
        if claim!(n, terminal_id, fields.terminal_id, &subject, event, &mut found) {
            self.terminals.insert(&terminal.unwrap(), id.clone());
        }
        let session = fields.session_id.clone();
        if claim!(n, session_id, fields.session_id, &subject, event, &mut found) {
            self.sessions.insert(&session.unwrap(), id.clone());
        }
        if let Some(v) = fields.runtime_type {
            set_core!(n, runtime_type, v);
        }
        if let Some(v) = fields.role {
            set_core!(n, role, v);
        }
        if let Some(v) = fields.label {
            set_core!(n, label, v);
        }
        if let Some(v) = fields.cwd {
            set_core!(n, cwd, Some(v));
        }
        if let Some(v) = fields.process {
            set_core!(n, process, Some(v));
        }
        if let Some(v) = fields.model {
            set_core!(n, model, Some(v));
        }
        if let Some(v) = fields.agent_revision {
            set_core!(n, agent_revision, Some(v));
        }
        if let Some(v) = fields.explicit_spawn {
            set_core!(n, explicit_spawn, v);
        }
        if event.at > n.last_event_at {
            n.last_event_at = event.at.clone();
        }
        if event.at < n.first_seen_at {
            n.core_mut().first_seen_at = event.at.clone();
        }
        if n.root_trace_id.is_none() {
            n.core_mut().root_trace_id = Some(id.clone());
        }
        if !found.is_empty() {
            n.core_mut().conflicts.extend(found.iter().cloned());
            let now = self.applied as u32;
            self.conflicts.extend(found.into_iter().map(|c| (now, c)));
        }
        id
    }

    fn edge(&mut self, kind: &'static str, id: Option<Text>, event: &Event, fields: EdgeFields) -> String {
        let id = id.unwrap_or_else(|| "null".into());
        let key = edge_key(kind, &id);
        // The view never draws the child link that mirrors a spawn.
        if kind != "child" {
            self.touch(|| Touched::Edge(key.clone()));
        }
        let e = self.edges.get_or_insert_with(&key, || Edge {
            core: Arc::new(EdgeCore { id: id.clone(), kind, first_at: event.at.clone(), ..EdgeCore::default() }),
            status: "recorded",
            last_at: event.at.clone(),
        });
        let mut found = Vec::new();
        let subject = format!("edge:{key}");
        claim!(e, from, fields.from, &subject, event, &mut found);
        claim!(e, to, fields.to, &subject, event, &mut found);
        claim!(e, child_instance_id, fields.child_instance_id, &subject, event, &mut found);
        claim!(e, parent_instance_id, fields.parent_instance_id, &subject, event, &mut found);
        claim!(e, root_trace_id, fields.root_trace_id, &subject, event, &mut found);
        macro_rules! set { ($($f:ident),*) => { $( if fields.$f.is_some() { set_core!(e, $f, fields.$f); } )* } }
        set!(
            runtime_type,
            spawner,
            tool_call_id,
            observed_by,
            evidence,
            exit_code,
            target_descriptor,
            from_kind,
            to_kind,
            subject,
            message_type
        );
        if event.at > e.last_at {
            e.last_at = event.at.clone();
        }
        e.status = match event.kind {
            Kind::SpawnRequested => "requested",
            Kind::SpawnAttempted => "attempted",
            Kind::SpawnFinished => "finished",
            Kind::MailSent => "unread",
            Kind::MailRead => "read",
            _ => fields.status.unwrap_or(e.status),
        };
        let now = self.applied as u32;
        self.conflicts.extend(found.into_iter().map(|c| (now, c)));
        key
    }

    fn resolve(&self, kind: &str, key: &str) -> Option<Text> {
        match kind {
            "terminal" => self.terminals.get(key).cloned(),
            "session" => self.sessions.get(key).cloned(),
            _ => None,
        }
    }

    fn party(&self, value: Option<&Value>) -> Party {
        let unknown = Party { kind: "unknown".into(), id: "unknown".into(), evidence: None };
        let Some(Value::Object(value)) = value else { return unknown };
        if let Some(id) = valid(value.get("agent_instance_id")) {
            return Party { kind: "agent".into(), id, evidence: None };
        }
        let terminal = text(value.get("terminal_id"));
        let kind = if terminal.is_some() { Some("terminal".into()) } else { text(value.get("kind")) };
        let key = terminal.or_else(|| text(value.get("key")));
        match (kind, key) {
            (Some(kind), Some(key)) => match self.resolve(&kind, &key) {
                Some(agent) => Party { kind: "agent".into(), id: agent, evidence: Some(kind) },
                None => Party { kind, id: key, evidence: None },
            },
            _ => unknown,
        }
    }

    fn apply_inner(&mut self, event: &Event) {
        let p = &event.payload;
        // An agent's events are about itself.  A control-plane event is about
        // the agent its subject names, or (legacy spawns, mail) about none.
        let control = is_control_writer(&event.agent);
        let id = if control { valid(p.get("subject_instance_id")) } else { Some(event.agent.as_str().into()) };
        if id.is_none() && !SUBJECTLESS.contains(&event.kind) {
            return;
        }
        let id = id.map(|id| {
            self.node(&id, event, NodeFields { root_trace_id: text(p.get("root_trace_id")), ..NodeFields::default() })
        });
        use Kind::*;
        match event.kind {
            AgentStarted | AgentResumed | AgentInferred => {
                let id = id.unwrap();
                if control {
                    let evidence = text_or(p.get("evidence"), "emacs-control");
                    let n = self.nodes.get_mut(&id).unwrap();
                    set_core!(n, started_evidence, Some(evidence));
                }
                let current_label = self.nodes[&id].label.clone();
                let label = text(p.get("task_label")).unwrap_or_else(|| text_or(p.get("label"), &current_label));
                self.node(
                    &id,
                    event,
                    NodeFields {
                        runtime_type: Some(text_or(p.get("runtime_type"), "pi")),
                        role: Some(text_or(p.get("role"), "interactive")),
                        label: Some(label),
                        terminal_id: text(p.get("terminal_id")),
                        session_id: text(p.get("session_id")),
                        cwd: text(p.get("cwd")),
                        process: Some(Arc::new(object(p.get("process")))),
                        model: Some(Arc::new(object(p.get("model")))),
                        parent_instance_id: valid(p.get("parent_instance_id")),
                        spawn_id: text(p.get("spawn_id")),
                        agent_revision: text(p.get("session_file")),
                        ..NodeFields::default()
                    },
                );
                let n = self.nodes.get_mut(&id).unwrap();
                set_core!(n, session_started, true);
                if event.kind == AgentResumed {
                    n.core_mut().resume_count += 1;
                }
                if n.status != "stopped" {
                    n.status = "idle";
                }
            }
            Heartbeat => {
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                n.heartbeat_at = Some(event.at.clone());
            }
            TurnStarted => {
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                if n.status != "stopped" {
                    n.status = "running";
                }
                n.turns += 1;
                if p.get("model").is_some_and(truthy) {
                    set_core!(n, model, Some(Arc::new(object(p.get("model")))));
                }
            }
            TurnEnded => {
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                n.turn_status = text(p.get("stop_reason"));
                match p.get("stop_reason").and_then(Value::as_str) {
                    Some("error") => n.status = "error",
                    Some("aborted") => n.status = "aborted",
                    _ if n.status != "stopped" => n.status = "idle",
                    _ => {}
                }
            }
            InvocationEnded => {
                // The first observed end wins: a later terminal close must not
                // replace the agent's own reason for having stopped.
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                if n.status != "stopped" {
                    n.status = "stopped";
                    set_core!(n, exit_reason, text(p.get("reason")));
                }
            }
            InvocationUnknown => {
                // Losing sight of a process that already reported its own end
                // is not new evidence about it.
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                if n.status != "stopped" {
                    if n.previous_status.is_none() {
                        let previous = n.status;
                        n.core_mut().previous_status = Some(previous);
                    }
                    n.status = "unknown";
                    set_core!(n, exit_reason, text(p.get("reason")));
                }
            }
            Label => {
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                if let Some(label) = text(p.get("label")) {
                    set_core!(n, label, label);
                }
            }
            SpawnRequested | SpawnRole => self.spawn_requested(event, id, control),
            SpawnAttempted => {
                let spawn_id = text(p.get("spawn_id"));
                let Some(spawn) = spawn_id.as_ref().and_then(|s| self.spawns.get_mut(s)) else { return };
                spawn.status = "attempted";
                let (to, sid) = (spawn.to.clone(), spawn.id.clone());
                let child = self.node(&to, event, NodeFields::default());
                self.node(
                    &child,
                    event,
                    NodeFields { terminal_id: text(p.get("terminal_id")), ..NodeFields::default() },
                );
                let n = self.nodes.get_mut(&child).unwrap();
                if n.process.is_none() {
                    n.core_mut().process = Some(Arc::new(object(p.get("process"))));
                }
                if self.edges.contains_key(&edge_key("spawn", &sid)) {
                    self.edge("spawn", Some(sid), event, EdgeFields::default());
                }
            }
            SpawnFinished => {
                let spawn_id = text(p.get("spawn_id"));
                let Some(spawn) = spawn_id.as_ref().and_then(|s| self.spawns.get_mut(s)) else { return };
                spawn.status = "finished";
                spawn.exit_code = p.get("exit_code").cloned();
                spawn.finished_at = Some(event.at.clone());
                let (to, sid) = (spawn.to.clone(), spawn.id.clone());
                let child = self.node(&to, event, NodeFields::default());
                let n = self.nodes.get_mut(&child).unwrap();
                if !n.session_started {
                    let failed = p.get("error").is_some_and(truthy)
                        || p.get("exit_code").is_none_or(|code| code.as_f64() != Some(0.0));
                    n.status = if failed { "launch_failed" } else { "unknown" };
                }
                if self.edges.contains_key(&edge_key("spawn", &sid)) {
                    let exit_code = p.get("exit_code").filter(|v| !v.is_null()).cloned();
                    self.edge("spawn", Some(sid), event, EdgeFields { exit_code, ..EdgeFields::default() });
                }
            }
            ChildMatched => {
                let child = text(p.get("child_instance_id"));
                self.edge(
                    "child_inferred",
                    child.clone(),
                    event,
                    EdgeFields {
                        from: id,
                        to: child,
                        evidence: Some("process-ancestry".into()),
                        ..EdgeFields::default()
                    },
                );
            }
            WaitStarted | WaitEnded => {
                let wait = p.get("wait_id").filter(|v| truthy(v)).or(p.get("target_instance_id"));
                self.edge(
                    "supervision",
                    text(wait),
                    event,
                    EdgeFields {
                        from: id,
                        to: text(p.get("target_instance_id")),
                        status: Some(if event.kind == WaitStarted { "waiting" } else { "returned" }),
                        target_descriptor: Some(Arc::new(object(p.get("target")))),
                        ..EdgeFields::default()
                    },
                );
            }
            MailSent | MailDelivered | MailRead | MailShellDeferred => self.mail(event),
            ToolStarted | ToolEnded | Retry => {
                // Counts only.  Commands, prompt bodies and token deltas do
                // not belong in identity rows or graph payloads.
                let n = self.nodes.get_mut(id.as_ref().unwrap()).unwrap();
                match event.kind {
                    ToolStarted => n.tool_calls += 1,
                    Retry => n.retries += 1,
                    _ => {}
                }
            }
            EventNote => {}
        }
    }

    fn spawn_requested(&mut self, event: &Event, id: Option<Text>, control: bool) {
        let p = &event.payload;
        let (Some(child_id), Some(spawn_id)) = (valid(p.get("child_instance_id")), text(p.get("spawn_id"))) else {
            return;
        };
        // A parent exists only when the spawner named itself.  Without one the
        // child is a root; its coordinator's terminal may still be shown as
        // inferred ancestry, distinct from a spawn edge.
        let parent_id = match &id {
            None => None,
            Some(id) if *id == child_id => self.nodes[id].parent_instance_id.clone(),
            Some(id) => Some(id.clone()),
        };
        let root =
            text(p.get("root_trace_id")).or_else(|| id.as_ref().and_then(|id| self.nodes[id].root_trace_id.clone()));
        let child = self.node(
            &child_id,
            event,
            NodeFields {
                root_trace_id: root,
                parent_instance_id: parent_id.clone(),
                runtime_type: Some(text_or(p.get("runtime_type"), "pi")),
                label: text(p.get("label")),
                spawn_id: Some(spawn_id.clone()),
                cwd: text(p.get("cwd")),
                explicit_spawn: Some(parent_id.is_some()),
                ..NodeFields::default()
            },
        );
        let n = self.nodes.get_mut(&child).unwrap();
        if event.kind == Kind::SpawnRequested && !n.session_started && n.status == "unknown" {
            n.status = "starting";
        }
        if let Some(parent) = &parent_id {
            let tail = if event.kind == Kind::SpawnRole { "child" } else { "spawn" };
            self.edge(
                tail,
                Some(spawn_id.clone()),
                event,
                EdgeFields {
                    from: Some(parent.clone()),
                    to: Some(child_id.clone()),
                    parent_instance_id: Some(parent.clone()),
                    child_instance_id: Some(child_id.clone()),
                    root_trace_id: text(p.get("root_trace_id")),
                    runtime_type: text(p.get("runtime_type")),
                    spawner: text(p.get("spawner")),
                    tool_call_id: text(p.get("spawn_tool_call_id")),
                    observed_by: control.then(|| "emacs-control".into()),
                    ..EdgeFields::default()
                },
            );
        } else if event.kind == Kind::SpawnRequested {
            let reference = object(p.get("parent_ref"));
            let ref_kind = text(reference.get("kind"));
            let inferred = match (&ref_kind, text(reference.get("key"))) {
                (Some(kind), Some(key)) => self.resolve(kind, &key),
                _ => None,
            };
            if let Some(inferred) = inferred.filter(|i| *i != child_id) {
                self.edge(
                    "child_inferred",
                    Some(spawn_id.clone()),
                    event,
                    EdgeFields {
                        from: Some(inferred),
                        to: Some(child_id.clone()),
                        evidence: Some(format!("coordinator_{}", ref_kind.unwrap_or_default()).into()),
                        spawner: text(p.get("spawner")),
                        ..EdgeFields::default()
                    },
                );
            }
        }
        if !self.spawns.contains_key(&spawn_id) {
            let spawn = Spawn {
                id: spawn_id.clone(),
                from: parent_id,
                to: child_id,
                tool_call_id: text(p.get("spawn_tool_call_id")),
                requested_at: event.at.clone(),
                status: "requested",
                exit_code: None,
                finished_at: None,
            };
            self.spawns.insert(&spawn_id, spawn);
        }
    }

    fn mail(&mut self, event: &Event) {
        let p = &event.payload;
        let Some(message_id) = text(p.get("message_id")) else { return };
        let from = self.party(p.get("from"));
        let to = self.party(p.get("to"));
        let subject = text(p.get("subject"));
        let message = self.messages.get_or_insert_with(&message_id, || Message {
            id: message_id.clone(),
            from: from.clone(),
            to: to.clone(),
            subject: subject.clone(),
            first_event_at: event.at.clone(),
            status: "unknown",
        });
        if message.status == "unknown" {
            if from.kind == "agent" {
                message.from = from.clone();
            }
            if to.kind == "agent" {
                message.to = to.clone();
            }
            if subject.is_some() {
                message.subject = subject.clone();
            }
        }
        message.status = match event.kind {
            Kind::MailRead => "read",
            Kind::MailDelivered => "delivered",
            Kind::MailShellDeferred => "deferred",
            Kind::MailSent if message.status == "unknown" => "unread",
            _ => message.status,
        };
        let status = message.status;
        let key = self.edge(
            "message",
            Some(message_id),
            event,
            EdgeFields {
                from: Some(from.id),
                to: Some(to.id),
                from_kind: Some(from.kind),
                to_kind: Some(to.kind),
                subject,
                message_type: text(p.get("message_type")),
                status: Some(status),
                ..EdgeFields::default()
            },
        );
        self.edges.get_mut(&key).unwrap().status = status;
    }
}

impl<'a> Graph<'a> {
    /// Edges in a stable order: first observed, then id.
    pub fn sorted_edges(&self) -> Vec<&'a Edge> {
        let mut edges: Vec<&'a Edge> = self.edges.values().collect();
        edges.sort_by(|a, b| a.first_at.cmp(&b.first_at).then_with(|| a.id.cmp(&b.id)));
        edges
    }

    /// Agents with no parent in the graph: no parent, a self-reference, or a
    /// parent never observed.
    pub fn roots(&self) -> Vec<String> {
        let mut roots: Vec<String> = self
            .nodes
            .values()
            .filter(|n| match &n.parent_instance_id {
                None => true,
                Some(parent) => *parent == n.id || !self.nodes.contains_key(parent),
            })
            .map(|n| n.id.to_string())
            .collect();
        roots.sort();
        roots
    }

    pub fn conflicts(&self) -> impl Iterator<Item = &'a Conflict> + 'a {
        self.conflicts.iter().map(|(_, c)| c)
    }

    /// Recorded conflicts plus self-referencing parents, which are kept as
    /// evidence but would otherwise turn every traversal into a cycle.
    pub fn conflict_count(&self) -> usize {
        self.conflicts.len()
            + self.nodes.values().filter(|n| n.parent_instance_id.as_deref() == Some(n.id.as_str())).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::validate;
    use serde_json::json;

    pub fn ev(agent: &str, seq: i64, at: &str, kind: &str, payload: Value) -> Event {
        validate(json!({"schema_version":1,"event_id":format!("{agent}-{seq}"),"agent_instance_id":agent,
            "source_seq":seq,"occurred_at":at,"kind":kind,"payload":payload}))
        .unwrap()
    }
    fn replay(events: &[Event]) -> Projection {
        let mut p = Projection::new();
        for e in events {
            p.apply(e);
        }
        p
    }

    #[test]
    fn a_started_agent_is_idle_then_running_then_stopped() {
        let mut p = Projection::new();
        assert!(p.apply(&ev(
            "a",
            1,
            "2026-01-01T00:00:00Z",
            "agent_started",
            json!({"runtime_type":"pi","task_label":"coordinator","process":{"pid":1}})
        )));
        assert_eq!(p.nodes["a"].status, "idle");
        assert_eq!(p.nodes["a"].label, "coordinator");
        assert!(p.apply(&ev("a", 2, "2026-01-01T00:00:01Z", "turn_started", json!({}))));
        assert_eq!(p.nodes["a"].status, "running");
        assert!(!p.apply(&ev("a", 3, "2026-01-01T00:00:02Z", "heartbeat", json!({}))));
        assert!(!p.apply(&ev("a", 4, "2026-01-01T00:00:03Z", "tool_started", json!({}))));
        assert_eq!(p.nodes["a"].tool_calls, 1);
        p.apply(&ev("a", 5, "2026-01-01T00:00:04Z", "invocation_ended", json!({"reason":"shutdown"})));
        p.apply(&ev("a", 6, "2026-01-01T00:00:05Z", "invocation_unknown", json!({"reason":"lost"})));
        assert_eq!(p.nodes["a"].status, "stopped");
        assert_eq!(p.nodes["a"].exit_reason.as_deref(), Some("shutdown"));
    }

    #[test]
    fn a_spawn_with_a_named_parent_is_an_edge_and_a_parent() {
        let p = replay(&[
            ev("parent", 1, "2026-01-01T00:00:00Z", "agent_started", json!({})),
            ev(
                "parent",
                2,
                "2026-01-01T00:00:01Z",
                "spawn_requested",
                json!({"child_instance_id":"child","spawn_id":"s1","label":"worker"}),
            ),
            ev("parent", 3, "2026-01-01T00:00:02Z", "spawn_attempted", json!({"spawn_id":"s1","terminal_id":"t1"})),
        ]);
        assert_eq!(p.nodes["child"].parent_instance_id.as_deref(), Some("parent"));
        assert_eq!(p.nodes["child"].status, "starting");
        assert_eq!(p.nodes["child"].terminal_id.as_deref(), Some("t1"));
        let edge = &p.edges["spawn:s1"];
        assert_eq!(
            (edge.from.as_deref(), edge.to.as_deref(), edge.status.as_str()),
            (Some("parent"), Some("child"), "attempted")
        );
        assert_eq!(p.roots(), vec!["parent".to_string()]);
    }

    #[test]
    fn identity_is_first_writer_wins_and_conflicts_are_kept() {
        let p = replay(&[
            ev("a", 1, "2026-01-01T00:00:00Z", "agent_started", json!({"parent_instance_id":"p1"})),
            ev("a", 2, "2026-01-01T00:00:01Z", "agent_resumed", json!({"parent_instance_id":"p2"})),
        ]);
        assert_eq!(p.nodes["a"].parent_instance_id.as_deref(), Some("p1"));
        assert_eq!(p.nodes["a"].resume_count, 1);
        assert_eq!(p.conflicts.len(), 1);
        assert_eq!(p.conflicts[0].ignored, "p2");
    }

    #[test]
    fn control_events_apply_to_their_subject_and_never_make_a_node_of_emacs() {
        let p = replay(&[
            ev(
                "emacs-control-1-2",
                1,
                "2026-01-01T00:00:00Z",
                "agent_started",
                json!({"subject_instance_id":"w","runtime_type":"claude","terminal_id":"t9"}),
            ),
            ev("emacs-control-1-2", 2, "2026-01-01T00:00:01Z", "heartbeat", json!({})),
        ]);
        assert!(!p.nodes.contains_key("emacs-control-1-2"));
        assert_eq!(p.nodes["w"].started_evidence.as_deref(), Some("emacs-control"));
        assert_eq!(p.nodes["w"].runtime_type, "claude");
    }

    #[test]
    fn mail_resolves_terminals_to_the_agent_holding_them() {
        let p = replay(&[
            ev("a", 1, "2026-01-01T00:00:00Z", "agent_started", json!({"terminal_id":"ta"})),
            ev(
                "emacs-control-1-2",
                1,
                "2026-01-01T00:00:01Z",
                "mail_sent",
                json!({"message_id":"m1","from":{"kind":"terminal","key":"ta"},"to":{"kind":"terminal","key":"tb"},"subject":"hi"}),
            ),
            ev("emacs-control-1-2", 2, "2026-01-01T00:00:02Z", "mail_read", json!({"message_id":"m1"})),
        ]);
        let edge = &p.edges["message:m1"];
        assert_eq!(edge.from.as_deref(), Some("a"));
        assert_eq!(edge.to.as_deref(), Some("tb"));
        assert_eq!(edge.status, "read");
        assert_eq!(p.messages["m1"].from.evidence.as_deref(), Some("terminal"));
    }

    #[test]
    fn a_coordinator_without_identity_is_inferred_ancestry_not_a_parent() {
        let p = replay(&[
            ev("a", 1, "2026-01-01T00:00:00Z", "agent_started", json!({"terminal_id":"ta"})),
            ev(
                "emacs-control-1-2",
                1,
                "2026-01-01T00:00:01Z",
                "spawn_requested",
                json!({"child_instance_id":"c","spawn_id":"s","parent_ref":{"kind":"terminal","key":"ta"}}),
            ),
        ]);
        assert!(p.nodes["c"].parent_instance_id.is_none());
        assert!(!p.nodes["c"].explicit_spawn);
        assert_eq!(p.edges["child_inferred:s"].evidence.as_deref(), Some("coordinator_terminal"));
    }
}
