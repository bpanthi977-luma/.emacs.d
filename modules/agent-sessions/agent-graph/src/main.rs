mod event;
mod live;
mod liveness;
mod project;
mod store;
mod text;
mod versioned;
mod view;

use std::path::PathBuf;
use std::time::Instant;

fn default_root() -> PathBuf {
    if let Some(root) = std::env::var_os("AGENT_GRAPH_OUTBOX_ROOT").filter(|r| !r.is_empty()) {
        return PathBuf::from(root);
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap_or_default();
    PathBuf::from(home).join(".pi").join("agent").join("graph-outbox")
}

fn main() {
    let mut args = std::env::args().skip(1);
    let (mut root, mut mode, mut at) = (default_root(), "gui", None);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--outbox" => root = PathBuf::from(args.next().expect("--outbox DIR")),
            "--text" => mode = "text",
            "--bench" => mode = "bench",
            "--json" => mode = "json",
            "--emacs" => mode = "emacs",
            "--at" => at = Some(args.next().expect("--at TIME")),
            other => {
                eprintln!("agent-graph: unknown argument {other}");
                std::process::exit(2);
            }
        }
    }
    match mode {
        "bench" => bench(root),
        "json" => json(root, at.as_deref()),
        "text" => {
            let (mut store, mut outbox) = (store::Store::new(), store::Outbox::new(root));
            store.scan(&mut outbox);
            print!("{}", render_text(&store, at.as_deref()));
        }
        gui => {
            if let Err(error) = view::run(root, gui == "emacs") {
                eprintln!("agent-graph: {error}");
                std::process::exit(1);
            }
        }
    }
}

fn render_text(store: &store::Store, at: Option<&str>) -> String {
    match at {
        Some(at) => {
            let at = event::valid_time(&serde_json::Value::String(at.into())).unwrap_or_else(|| {
                eprintln!("agent-graph: invalid --at {at}");
                std::process::exit(2)
            });
            let now = chrono::Utc::now().timestamp_millis();
            let live = liveness::reconcile(&store.live, now, &mut liveness::SystemProbe::new());
            let graph = store.live.at(store.count_until(&at));
            let overlay = liveness::past(graph, store.live.now(), &live, event::millis(&at));
            text::format(graph, &overlay, Some(&at))
        }
        None => {
            let now = chrono::Utc::now().timestamp_millis();
            let overlay = liveness::reconcile(&store.live, now, &mut liveness::SystemProbe::new());
            text::format(store.live.now(), &overlay, None)
        }
    }
}

fn bench(root: PathBuf) {
    let (mut store, mut outbox) = (store::Store::new(), store::Outbox::new(root));
    let files = outbox.files();
    let t = Instant::now();
    let (new, errors) = outbox.read(&files);
    let read = t.elapsed();
    let count = new.len();
    let t = Instant::now();
    store.merge(new, errors, &outbox);
    println!("read+parse {} files: {:?}; {} events; merge+replay {:?}", files.len(), read, count, t.elapsed());
    println!(
        "{} nodes, {} edges, {} changes, {} versions",
        store.live.nodes.len(),
        store.live.edges.len(),
        store.changes.len(),
        store.live.version_count()
    );
    let t = Instant::now();
    store.scan(&mut outbox);
    println!("rescan with nothing new: {:?}", t.elapsed());
    for fraction in [0.1, 0.5, 0.9, 1.0] {
        let upto = (store.events.len() as f64 * fraction) as usize;
        let t = Instant::now();
        let graph = store.live.at(upto);
        let model = view::model::build(graph, &Default::default(), &Default::default());
        let default = t.elapsed();
        let t = Instant::now();
        let all = view::model::Settings { filter: Some(view::model::Filter::All), ..Default::default() };
        let everything = view::model::build(graph, &Default::default(), &all);
        println!(
            "graph at {fraction}: default view {default:?} ({} items), all agents {:?} ({} items)",
            model.items.len(),
            t.elapsed(),
            everything.items.len()
        );
    }
    let t = Instant::now();
    let now = chrono::Utc::now().timestamp_millis();
    let overlay = liveness::reconcile(&store.live, now, &mut liveness::SystemProbe::new());
    println!("liveness: {:?} ({} overridden)", t.elapsed(), overlay.len());
    println!("errors: {}", store.errors.len());
    for e in store.errors.iter().take(5) {
        println!("  {}:{} {}", e.file.display(), e.line, e.error);
    }
}

/// The graph as JSON, replayed up to AT or to the end, without the liveness
/// overlay: the same answer for the same journals, which is what producer
/// tests compare against.
fn json(root: PathBuf, at: Option<&str>) {
    let (mut store, mut outbox) = (store::Store::new(), store::Outbox::new(root));
    store.scan(&mut outbox);
    print_json(&store, at);
}

fn print_json(store: &store::Store, at: Option<&str>) {
    use serde_json::{Map, Value, json};
    let upto = match at {
        Some(at) => match event::valid_time(&Value::String(at.into())) {
            Some(at) => store.count_until(&at),
            None => {
                eprintln!("agent-graph: invalid --at {at}");
                std::process::exit(2)
            }
        },
        None => store.events.len(),
    };
    let p = store.live.at(upto);
    let mut nodes = Map::new();
    for n in p.nodes.values() {
        nodes.insert(
            n.id.to_string(),
            json!({
                "id": n.id, "root_trace_id": n.root_trace_id, "parent_instance_id": n.parent_instance_id,
                "spawn_id": n.spawn_id, "runtime_type": n.runtime_type, "label": n.label, "role": n.role,
                "status": n.status, "first_seen_at": n.first_seen_at, "last_event_at": n.last_event_at,
                "heartbeat_at": n.heartbeat_at, "terminal_id": n.terminal_id, "session_id": n.session_id,
                "cwd": n.cwd, "process": n.process.as_deref(), "model": n.model.as_deref(), "exit_reason": n.exit_reason,
                "explicit_spawn": n.explicit_spawn, "session_started": n.session_started,
                "started_evidence": n.started_evidence, "agent_revision": n.agent_revision,
                "resume_count": n.resume_count, "turns": n.turns, "turn_status": n.turn_status,
                "tool_calls": n.tool_calls, "retries": n.retries, "conflicts": n.conflicts.len(),
            }),
        );
    }
    let edges: Vec<Value> = p
        .sorted_edges()
        .iter()
        .map(|e| {
            json!({
                "id": e.id, "kind": e.kind, "from": e.from, "to": e.to, "status": e.status,
                "first_at": e.first_at, "last_at": e.last_at, "parent_instance_id": e.parent_instance_id,
                "child_instance_id": e.child_instance_id, "root_trace_id": e.root_trace_id,
                "terminal_id": e.terminal_id, "runtime_type": e.runtime_type, "spawner": e.spawner,
                "tool_call_id": e.tool_call_id, "observed_by": e.observed_by, "evidence": e.evidence,
                "exit_code": e.exit_code, "target_descriptor": e.target_descriptor.as_deref(), "from_kind": e.from_kind,
                "to_kind": e.to_kind, "subject": e.subject, "message_type": e.message_type,
            })
        })
        .collect();
    let mut spawns: Vec<&project::Spawn> = p.spawns.values().collect();
    spawns.sort_by(|a, b| a.requested_at.cmp(&b.requested_at).then_with(|| a.id.cmp(&b.id)));
    let spawns: Vec<Value> = spawns
        .iter()
        .map(|s| {
            json!({
                "id": s.id, "from": s.from, "to": s.to, "tool_call_id": s.tool_call_id,
                "requested_at": s.requested_at, "status": s.status, "exit_code": s.exit_code,
                "finished_at": s.finished_at,
            })
        })
        .collect();
    let conflicts: Vec<Value> = p
        .conflicts()
        .map(|c| {
            json!({
                "subject": c.subject, "field": c.field, "kept": c.kept, "ignored": c.ignored, "event_id": c.event_id,
            })
        })
        .collect();
    let errors: Vec<Value> = store
        .errors
        .iter()
        .map(|e| {
            json!({
                "file": e.file.display().to_string(), "line": e.line, "error": e.error,
            })
        })
        .collect();
    let graph = json!({
        "at": at, "counts": {"nodes": nodes.len(), "edges": edges.len(), "events": upto},
        "roots": p.roots(), "nodes": nodes, "edges": edges, "spawns": spawns,
        "conflicts": conflicts, "scan_errors": errors,
    });
    println!("{graph}");
}
