//! What is drawn.  The journal holds thousands of finished agents, and
//! drawing each one would bury the few that matter, so the view keeps the
//! agents that matter as nodes and folds the rest into groups:
//!
//! - An agent is *kept* when it is active, matches the search, is selected,
//!   or is an ancestor of one of those.  A kept agent is never folded, so the
//!   chain from a running worker up to its root coordinator is always visible.
//! - The rest are *loose*.  When a parent (or the top level) has `GROUP_MIN`
//!   or more loose children, they become one group node standing for them and
//!   everything under them.  Opening it shows `GROUP_STEP` more at a time.
//! - An edge to a folded agent is drawn to its group, and parallel edges of
//!   one kind between the same two nodes merge into one with a count.

use crate::liveness::Overlay;
use crate::project::{Edge, Node, Projection};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const GROUP_MIN: usize = 3;
pub const GROUP_STEP: usize = 25;
const ACTIVE: [&str; 3] = ["running", "idle", "starting"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Filter {
    /// Running and idle agents, with their parents.
    Running,
    /// Agents with a recorded relationship, and every one not stopped.
    Connected,
    All,
}

#[derive(Clone, Default)]
pub struct Settings {
    pub filter: Option<Filter>,
    pub search: String,
    pub selected: Option<String>,
    /// Group key (parent id or "root") → loose children opened.
    pub expanded: HashMap<String, usize>,
}

/// An agent as the view shows it: the status is the live one.
#[derive(Clone, Debug)]
pub struct AgentView {
    pub id: String,
    pub label: String,
    pub status: String,
    pub runtime_type: String,
    pub parent: Option<String>,
    pub last_event_at: String,
}

#[derive(Clone, Debug)]
pub enum Item {
    Agent {
        agent: AgentView,
        /// The group it was opened from, if it is a loose agent.
        group: Option<String>,
        /// Where a newcomer starts: the group node it came out of.
        origin: Option<String>,
    },
    Group {
        id: String,
        key: String,
        parent: Option<String>,
        members: Vec<AgentView>,
        descendants: usize,
        statuses: Vec<(String, usize)>,
    },
}

impl Item {
    pub fn id(&self) -> &str {
        match self {
            Item::Agent { agent, .. } => &agent.id,
            Item::Group { id, .. } => id,
        }
    }
}

#[derive(Clone, Debug)]
pub struct DrawEdge {
    pub key: String,
    pub kind: &'static str,
    pub from: String,
    pub to: String,
    pub status: String,
    /// Set when several edges merged into one between groups.
    pub count: Option<usize>,
    pub subject: Option<String>,
    pub tool_call_id: Option<String>,
    pub first_at: String,
    pub last_at: String,
}

#[derive(Clone, Debug)]
pub struct GroupInfo {
    pub parent: Option<String>,
    pub total: usize,
    pub opened: usize,
    /// Present while some members are folded.
    pub id: Option<String>,
}

#[derive(Default)]
pub struct Model {
    pub items: Vec<Item>,
    pub edges: Vec<DrawEdge>,
    /// Every relationship between drawn nodes, including parentage, which
    /// the layout's springs follow whether or not it is drawn.
    pub relations: Vec<(String, String)>,
    pub groups: BTreeMap<String, GroupInfo>,
    /// Agents folded away, counting everything under them.
    pub hidden: usize,
}

pub fn status<'a>(node: &'a Node, overlay: &'a Overlay) -> &'a str {
    overlay.get(&node.id).map(|l| l.status.as_str()).unwrap_or(&node.status)
}

fn view(node: &Node, overlay: &Overlay) -> AgentView {
    AgentView {
        id: node.id.clone(),
        label: node.label.clone(),
        status: status(node, overlay).to_string(),
        runtime_type: node.runtime_type.clone(),
        parent: node.parent_instance_id.clone(),
        last_event_at: node.last_event_at.clone(),
    }
}

/// The edges the view knows: everything but `child`, which repeats a spawn.
pub fn visible_edges(projection: &Projection) -> Vec<&Edge> {
    projection.sorted_edges().into_iter().filter(|e| e.kind != "child").collect()
}

pub fn build(projection: &Projection, overlay: &Overlay, settings: &Settings) -> Model {
    let nodes = &projection.nodes;
    let edges = visible_edges(projection);
    let active = |id: &str| ACTIVE.contains(&status(&nodes[id], overlay));
    let with_ancestors = |set: &mut HashSet<String>| {
        let start: Vec<String> = set.iter().cloned().collect();
        for id in start {
            let mut parent = nodes.get(&id).and_then(|n| n.parent_instance_id.clone());
            while let Some(p) = parent.filter(|p| nodes.contains_key(p) && !set.contains(p)) {
                parent = nodes[&p].parent_instance_id.clone();
                set.insert(p);
            }
        }
    };
    let mut shown: HashSet<String> = match settings.filter.unwrap_or(Filter::Running) {
        Filter::Running => {
            let mut set: HashSet<String> = nodes.keys().filter(|id| active(id)).cloned().collect();
            with_ancestors(&mut set);
            set
        }
        Filter::Connected => {
            let mut connected = HashSet::new();
            for n in nodes.values() {
                if let Some(parent) = n.parent_instance_id.as_ref().filter(|p| nodes.contains_key(*p)) {
                    connected.insert(n.id.clone());
                    connected.insert(parent.clone());
                }
            }
            for e in &edges {
                for end in [&e.from, &e.to].into_iter().flatten() {
                    if nodes.contains_key(end) {
                        connected.insert(end.clone());
                    }
                }
            }
            nodes
                .values()
                .filter(|n| status(n, overlay) != "stopped" || connected.contains(&n.id))
                .map(|n| n.id.clone())
                .collect()
        }
        Filter::All => nodes.keys().cloned().collect(),
    };
    let mut keep: HashSet<String> = shown.iter().filter(|id| active(id)).cloned().collect();
    let search = settings.search.trim().to_lowercase();
    if !search.is_empty() {
        let matches: HashSet<String> = shown
            .iter()
            .filter(|id| {
                let n = &nodes[id.as_str()];
                format!("{} {} {} {}", n.label, n.id, n.runtime_type, status(n, overlay))
                    .to_lowercase()
                    .contains(&search)
            })
            .cloned()
            .collect();
        shown = matches.clone();
        with_ancestors(&mut shown);
        keep = matches;
    }
    if let Some(selected) = settings.selected.as_ref().filter(|s| shown.contains(*s)) {
        keep.insert(selected.clone());
    }
    with_ancestors(&mut keep);
    shown.extend(keep.iter().cloned());

    let mut children: HashMap<String, Vec<AgentView>> = HashMap::new();
    let mut roots = Vec::new();
    for id in &shown {
        let n = &nodes[id];
        match n.parent_instance_id.as_ref().filter(|p| *p != id && shown.contains(*p)) {
            Some(parent) => children.entry(parent.clone()).or_default().push(view(n, overlay)),
            None => roots.push(view(n, overlay)),
        }
    }

    let mut builder = Builder {
        keep: &keep,
        expanded: &settings.expanded,
        children,
        items: Vec::new(),
        rep: HashMap::new(),
        groups: BTreeMap::new(),
        visited: HashSet::new(),
    };
    builder.visit("root".into(), roots, None);
    let Builder { items, rep, groups, .. } = builder;

    let mut drawn = Vec::new();
    let mut merged: HashMap<String, usize> = HashMap::new();
    for e in &edges {
        let (Some(from), Some(to)) = (e.from.as_ref().and_then(|f| rep.get(f)), e.to.as_ref().and_then(|t| rep.get(t)))
        else {
            continue;
        };
        if from == to {
            continue;
        }
        if Some(from) == e.from.as_ref() && Some(to) == e.to.as_ref() {
            drawn.push(DrawEdge {
                key: e.key(),
                kind: e.kind,
                from: from.clone(),
                to: to.clone(),
                status: e.status.clone(),
                count: None,
                subject: e.subject.clone(),
                tool_call_id: e.tool_call_id.clone(),
                first_at: e.first_at.clone(),
                last_at: e.last_at.clone(),
            });
            continue;
        }
        let key = format!("{}:{}>{}", e.kind, from, to);
        let index = *merged.entry(key.clone()).or_insert_with(|| {
            drawn.push(DrawEdge {
                key,
                kind: e.kind,
                from: from.clone(),
                to: to.clone(),
                status: e.status.clone(),
                count: Some(0),
                subject: None,
                tool_call_id: None,
                first_at: e.first_at.clone(),
                last_at: e.last_at.clone(),
            });
            drawn.len() - 1
        });
        let edge = &mut drawn[index];
        edge.count = edge.count.map(|c| c + 1);
        if e.first_at < edge.first_at {
            edge.first_at = e.first_at.clone();
        }
        if e.last_at > edge.last_at {
            edge.last_at = e.last_at.clone();
        }
    }
    // Parentage holds the layout together even where no spawn edge exists.
    let mut relations: Vec<(String, String)> = drawn.iter().map(|e| (e.from.clone(), e.to.clone())).collect();
    for item in &items {
        let parent = match item {
            Item::Group { parent, .. } => parent.clone(),
            Item::Agent { agent, .. } => agent.parent.clone(),
        };
        if let Some(rep) = parent.and_then(|p| rep.get(&p)) {
            relations.push((rep.clone(), item.id().to_string()));
        }
    }
    let hidden = items
        .iter()
        .map(|i| match i {
            Item::Group { members, descendants, .. } => members.len() + descendants,
            _ => 0,
        })
        .sum();
    Model { items, edges: drawn, relations, groups, hidden }
}

struct Builder<'a> {
    keep: &'a HashSet<String>,
    expanded: &'a HashMap<String, usize>,
    children: HashMap<String, Vec<AgentView>>,
    items: Vec<Item>,
    /// Agent id → the drawn node standing for it (itself, or its group).
    rep: HashMap<String, String>,
    groups: BTreeMap<String, GroupInfo>,
    visited: HashSet<String>,
}

impl Builder<'_> {
    /// Fold ID and its whole subtree into group GID; returns how many agents
    /// under ID that is.
    fn hide(&mut self, id: &str, gid: &str) -> usize {
        if !self.visited.insert(id.to_string()) {
            return 0;
        }
        self.rep.insert(id.to_string(), gid.to_string());
        let kids: Vec<String> =
            self.children.get(id).map(|c| c.iter().map(|a| a.id.clone()).collect()).unwrap_or_default();
        kids.iter().map(|child| 1 + self.hide(child, gid)).sum()
    }

    fn visit(&mut self, key: String, mut list: Vec<AgentView>, parent: Option<String>) {
        // Most recent first, so a group holds the ones least likely wanted.
        list.sort_by(|a, b| b.last_event_at.cmp(&a.last_event_at).then_with(|| a.id.cmp(&b.id)));
        let (pinned, loose): (Vec<AgentView>, Vec<AgentView>) =
            list.into_iter().partition(|a| self.keep.contains(&a.id));
        let (mut open, mut folded) = (loose.clone(), Vec::new());
        if loose.len() >= GROUP_MIN {
            let opened = loose.len().min(self.expanded.get(&key).copied().unwrap_or(0));
            if loose.len() - opened >= GROUP_MIN {
                folded = loose[opened..].to_vec();
                open.truncate(opened);
            }
            self.groups.insert(
                key.clone(),
                GroupInfo { parent: parent.clone(), total: loose.len(), opened: open.len(), id: None },
            );
        }
        let grouped = self.groups.contains_key(&key).then(|| key.clone());
        for agent in pinned.into_iter().chain(open) {
            if !self.visited.insert(agent.id.clone()) {
                continue;
            }
            let id = agent.id.clone();
            let kept = self.keep.contains(&id);
            self.items.push(Item::Agent {
                group: if kept { None } else { grouped.clone() },
                origin: grouped.as_ref().map(|g| format!("group:{g}")),
                agent,
            });
            self.rep.insert(id.clone(), id.clone());
            if let Some(kids) = self.children.get(&id).cloned() {
                self.visit(id.clone(), kids, Some(id));
            }
        }
        if !folded.is_empty() {
            let id = format!("group:{key}");
            let mut statuses: BTreeMap<String, usize> = BTreeMap::new();
            let mut descendants = 0;
            for agent in &folded {
                *statuses.entry(agent.status.clone()).or_default() += 1;
                descendants += self.hide(&agent.id, &id);
            }
            let mut statuses: Vec<(String, usize)> = statuses.into_iter().collect();
            statuses.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            self.groups.get_mut(&key).unwrap().id = Some(id.clone());
            self.items.push(Item::Group { id, key, parent, members: folded, descendants, statuses });
        }
    }
}

/// "3 idle · 1 running", most common first.
pub fn status_summary(statuses: &[(String, usize)]) -> String {
    statuses.iter().map(|(s, n)| format!("{n} {s}")).collect::<Vec<_>>().join(" · ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::validate;
    use serde_json::json;

    fn replay(lines: &[(&str, i64, &str, serde_json::Value)]) -> Projection {
        let mut p = Projection::new();
        for (i, (agent, seq, kind, payload)) in lines.iter().enumerate() {
            p.apply(
                &validate(json!({"schema_version":1,"event_id":format!("{agent}-{seq}"),
                "agent_instance_id":agent,"source_seq":seq,
                "occurred_at":format!("2026-01-01T00:{:02}:00Z", i),"kind":kind,"payload":payload}))
                .unwrap(),
            );
        }
        p
    }

    fn coordinator_with_finished_workers(n: usize) -> Projection {
        let mut lines = vec![("boss", 1, "agent_started", json!({}))];
        let names: Vec<String> = (0..n).map(|i| format!("w{i}")).collect();
        for (i, name) in names.iter().enumerate() {
            lines.push((
                "boss",
                2 + i as i64,
                "spawn_requested",
                json!({"child_instance_id":name,"spawn_id":format!("s{i}")}),
            ));
        }
        let mut p = replay(&lines);
        for name in &names {
            p.nodes.get_mut(name).unwrap().status = "stopped".into();
        }
        p
    }

    #[test]
    fn finished_children_fold_into_one_group_and_their_edges_merge() {
        let p = coordinator_with_finished_workers(5);
        let all = Settings { filter: Some(Filter::All), ..Settings::default() };
        let model = build(&p, &Overlay::new(), &all);
        let ids: Vec<&str> = model.items.iter().map(Item::id).collect();
        assert_eq!(ids, vec!["boss", "group:boss"]);
        assert_eq!(model.hidden, 5);
        assert_eq!(model.edges.len(), 1);
        assert_eq!(model.edges[0].count, Some(5));
        assert_eq!(model.edges[0].key, "spawn:boss>group:boss");
    }

    #[test]
    fn opening_a_group_shows_members_and_keeps_the_rest_folded() {
        let p = coordinator_with_finished_workers(30);
        let settings = Settings {
            filter: Some(Filter::All),
            expanded: HashMap::from([("boss".into(), GROUP_STEP)]),
            ..Settings::default()
        };
        let model = build(&p, &Overlay::new(), &settings);
        assert_eq!(model.items.len(), 1 + GROUP_STEP + 1);
        assert_eq!(model.groups["boss"].opened, GROUP_STEP);
        assert_eq!(model.hidden, 5);
    }

    #[test]
    fn the_default_view_shows_only_active_agents_and_their_parents() {
        let p = coordinator_with_finished_workers(5);
        let model = build(&p, &Overlay::new(), &Settings::default());
        let ids: Vec<&str> = model.items.iter().map(Item::id).collect();
        assert_eq!(ids, vec!["boss"]);
    }

    #[test]
    fn a_search_keeps_the_match_and_its_ancestors() {
        let p = coordinator_with_finished_workers(5);
        let settings = Settings { filter: Some(Filter::All), search: "w3".into(), ..Settings::default() };
        let model = build(&p, &Overlay::new(), &settings);
        let ids: Vec<&str> = model.items.iter().map(Item::id).collect();
        assert_eq!(ids, vec!["boss", "w3"]);
    }
}
