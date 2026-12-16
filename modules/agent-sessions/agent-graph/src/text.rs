//! The graph as indented text: each root and everything it started.

use crate::liveness::Overlay;
use crate::project::{Node, Projection};
use std::collections::{HashMap, HashSet};

pub fn status<'a>(node: &'a Node, overlay: &'a Overlay) -> &'a str {
    overlay.get(&node.id).map(|l| l.status.as_str()).unwrap_or(&node.status)
}

pub fn format(projection: &Projection, overlay: &Overlay, at: Option<&str>) -> String {
    let p = projection;
    let mut lines = vec![
        format!(
            "Agent graph — {} — {} nodes, {} relationships",
            at.map(|a| format!("at {a}")).unwrap_or_else(|| "current".into()),
            p.nodes.len(),
            p.edges.len()
        ),
        String::new(),
    ];
    let mut children: HashMap<&str, Vec<&Node>> = HashMap::new();
    for n in p.nodes.values() {
        if let Some(parent) = &n.parent_instance_id {
            children.entry(parent.as_str()).or_default().push(n);
        }
    }
    for list in children.values_mut() {
        list.sort_by(|a, b| a.first_seen_at.cmp(&b.first_seen_at).then_with(|| a.id.cmp(&b.id)));
    }
    let mut visited = HashSet::new();
    fn visit<'a>(
        id: &'a str,
        depth: usize,
        p: &'a Projection,
        overlay: &Overlay,
        children: &HashMap<&str, Vec<&'a Node>>,
        visited: &mut HashSet<&'a str>,
        lines: &mut Vec<String>,
    ) {
        if !visited.insert(id) {
            return;
        }
        let Some(n) = p.nodes.get(id) else { return };
        lines.push(format!(
            "{}{}{} [{}] {} {}",
            "  ".repeat(depth),
            if depth > 0 { "└─ " } else { "" },
            n.label,
            status(n, overlay),
            n.runtime_type,
            n.id
        ));
        for child in children.get(id).into_iter().flatten() {
            visit(&child.id, depth + 1, p, overlay, children, visited, lines);
        }
    }
    let roots = p.roots();
    for root in &roots {
        visit(root, 0, p, overlay, &children, &mut visited, &mut lines);
    }
    // Agents only reachable through a parent cycle.
    let mut rest: Vec<&Node> = p.nodes.values().filter(|n| !visited.contains(n.id.as_str())).collect();
    rest.sort_by(|a, b| a.first_seen_at.cmp(&b.first_seen_at).then_with(|| a.id.cmp(&b.id)));
    for n in rest {
        visit(&n.id, 0, p, overlay, &children, &mut visited, &mut lines);
    }
    let other: Vec<_> = p.sorted_edges().into_iter().filter(|e| !["child", "spawn"].contains(&e.kind)).collect();
    if !other.is_empty() {
        lines.push(String::new());
        lines.push("Other relationships:".into());
    }
    for e in other {
        lines.push(format!(
            "  {} {} → {} [{}]{}",
            e.kind,
            e.from.as_deref().unwrap_or("?"),
            e.to.as_deref().unwrap_or("?"),
            e.status,
            e.subject.as_ref().map(|s| format!(" {s}")).unwrap_or_default()
        ));
    }
    let conflicts = p.conflict_count();
    if conflicts > 0 {
        lines.push(String::new());
        lines.push(format!("Identity conflicts retained as evidence: {conflicts}"));
    }
    lines.join("\n") + "\n"
}
