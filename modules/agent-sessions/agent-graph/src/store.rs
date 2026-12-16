//! Every agent's outbox, read incrementally, and the graph they replay to.
//!
//! Each observer appends to `<root>/<instance-id>/events.jsonl` and nothing
//! else writes that file, so the files are the whole record: there is no
//! database to keep in step with them.  Reading remembers how far into each
//! file it got and reads only what was appended since; a torn final line is
//! left for the next read.  New events that come after everything already
//! replayed are applied to the live graph one by one; one that belongs
//! earlier (a late outbox) rebuilds the replay, which is the only full pass.

use crate::event::{Event, EventRef, parse_line};
use crate::project::Projection;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// One file's new events and errors, and where its next read starts.
type FileRead = (PathBuf, Tail, Vec<Event>, Vec<IngestError>);

#[derive(Clone, Debug)]
pub struct IngestError {
    pub file: PathBuf,
    pub line: usize,
    pub error: String,
}

#[derive(Clone, Default)]
struct Tail {
    /// Bytes consumed: always the end of a complete line.
    offset: u64,
    /// Lines consumed, for error locations.
    lines: usize,
}

/// The outbox directory and how far into each file has been read.  Owned
/// by whoever reads, so reading never holds up the store's readers.
pub struct Outbox {
    pub root: PathBuf,
    tails: HashMap<PathBuf, Tail>,
}

impl Outbox {
    pub fn new(root: impl Into<PathBuf>) -> Outbox {
        Outbox { root: root.into(), tails: HashMap::new() }
    }

    /// Every outbox file under the root.
    pub fn files(&self) -> Vec<PathBuf> {
        let Ok(entries) = std::fs::read_dir(&self.root) else { return Vec::new() };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
            .filter(|entry| entry.file_name().to_str().is_some_and(crate::event::valid_id))
            .map(|entry| entry.path().join("events.jsonl"))
            .collect();
        files.sort();
        files
    }

    /// The outbox file holding PATH, an event path from a file watcher.
    pub fn file_for(&self, path: &Path) -> Option<PathBuf> {
        let relative = path.strip_prefix(&self.root).ok()?;
        let agent = relative.components().next()?.as_os_str().to_str()?;
        crate::event::valid_id(agent).then(|| self.root.join(agent).join("events.jsonl"))
    }

    /// Read everything appended to FILES since the last read.  Returns the
    /// new events and bad lines, for `Store::merge`.  Many files are read
    /// on several threads: the first read of a long history is mostly JSON.
    pub fn read(&mut self, files: &[PathBuf]) -> (Vec<Event>, Vec<IngestError>) {
        let jobs: Vec<(PathBuf, Tail)> =
            files.iter().map(|f| (f.clone(), self.tails.remove(f).unwrap_or_default())).collect();
        let threads = if jobs.len() < 64 { 1 } else { std::thread::available_parallelism().map_or(4, |n| n.get()) };
        let chunk = jobs.len().div_ceil(threads).max(1);
        let results: Vec<Vec<FileRead>> = std::thread::scope(|scope| {
            let handles: Vec<_> = jobs
                .chunks(chunk)
                .map(|part| {
                    scope.spawn(move || {
                        part.iter()
                            .map(|(file, tail)| {
                                let (tail, events, errors) = read_tail(file, tail.clone());
                                (file.clone(), tail, events, errors)
                            })
                            .collect()
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        let (mut found, mut problems) = (Vec::new(), Vec::new());
        for (file, tail, events, errors) in results.into_iter().flatten() {
            self.tails.insert(file, tail);
            found.extend(events);
            problems.extend(errors);
        }
        (found, problems)
    }
}

/// Replayed history: every accepted event and the live graph.
pub struct Store {
    /// (agent, seq) → fingerprint of the copy kept.
    seen: HashMap<(String, i64), u64>,
    /// Every accepted event, in replay order.
    pub events: Vec<EventRef>,
    /// Indices into `events` of the events that change what the view draws.
    /// Playback and stepping move through these.
    pub changes: Vec<usize>,
    pub live: Projection,
    pub errors: Vec<IngestError>,
    /// Bumped whenever `events` changes.
    pub revision: u64,
    /// Bumped when `events` was reordered rather than appended to, so anyone
    /// holding an index into it must start over.
    pub epoch: u64,
    pub rebuilds: u64,
}

impl Store {
    pub fn new() -> Store {
        Store {
            seen: HashMap::new(),
            events: Vec::new(),
            changes: Vec::new(),
            live: Projection::new(),
            errors: Vec::new(),
            revision: 0,
            epoch: 0,
            rebuilds: 0,
        }
    }

    /// Accept NEW events: drop exact duplicates, record a different event
    /// reusing an (agent, seq) as an error and keep the first, then advance
    /// the live graph.  Returns how many were accepted.
    pub fn merge(&mut self, new: Vec<Event>, errors: Vec<IngestError>) -> usize {
        self.errors.extend(errors);
        let mut accepted: Vec<EventRef> = Vec::new();
        for event in new {
            let print = event.print;
            match self.seen.get(&(event.agent.clone(), event.seq)) {
                Some(&kept) if kept == print => {}
                Some(_) => self.errors.push(IngestError {
                    file: PathBuf::from(&event.agent),
                    line: 0,
                    error: format!("Conflicting event at {}/{}: kept the first copy", event.agent, event.seq),
                }),
                None => {
                    self.seen.insert((event.agent.clone(), event.seq), print);
                    accepted.push(Arc::new(event));
                }
            }
        }
        if accepted.is_empty() {
            return 0;
        }
        accepted.sort_by(|a, b| a.key().cmp(&b.key()));
        let count = accepted.len();
        let in_order = self.events.last().is_none_or(|last| last.key() < accepted[0].key());
        if in_order {
            for event in accepted {
                let index = self.events.len();
                if self.live.apply(&event) {
                    self.changes.push(index);
                }
                self.events.push(event);
            }
        } else {
            self.events.extend(accepted);
            self.events.sort_by(|a, b| a.key().cmp(&b.key()));
            self.rebuild();
        }
        self.revision += 1;
        count
    }

    fn rebuild(&mut self) {
        self.live = Projection::new();
        self.changes.clear();
        for (index, event) in self.events.iter().enumerate() {
            if self.live.apply(event) {
                self.changes.push(index);
            }
        }
        self.epoch += 1;
        self.rebuilds += 1;
    }

    /// Read every file of OUTBOX from where the last read stopped.
    pub fn scan(&mut self, outbox: &mut Outbox) -> usize {
        let files = outbox.files();
        let (events, errors) = outbox.read(&files);
        self.merge(events, errors)
    }

    /// How many events happened at or before AT: the replay prefix for AT.
    pub fn count_until(&self, at: &str) -> usize {
        self.events.partition_point(|e| e.at.as_str() <= at)
    }

    /// How many events happened at or before MS: the replay prefix for it.
    pub fn count_until_ms(&self, ms: i64) -> usize {
        self.events.partition_point(|e| e.ms <= ms)
    }
}

/// Read FILE from where TAIL says the last read stopped.
fn read_tail(file: &Path, mut tail: Tail) -> (Tail, Vec<Event>, Vec<IngestError>) {
    let (mut found, mut errors) = (Vec::new(), Vec::new());
    let Ok(mut handle) = File::open(file) else { return (tail, found, errors) };
    let Ok(length) = handle.metadata().map(|m| m.len()) else { return (tail, found, errors) };
    if length < tail.offset {
        // Rewritten under us: read it again; duplicates are dropped on merge.
        tail = Tail::default();
    }
    if length == tail.offset {
        return (tail, found, errors);
    }
    let mut bytes = Vec::with_capacity((length - tail.offset) as usize);
    if handle.seek(SeekFrom::Start(tail.offset)).is_err() || handle.read_to_end(&mut bytes).is_err() {
        return (tail, found, errors);
    }
    let mut start = 0;
    while start < bytes.len() {
        let end = bytes[start..].iter().position(|&b| b == b'\n').map(|i| start + i);
        let line = &bytes[start..end.unwrap_or(bytes.len())];
        let text = String::from_utf8_lossy(line);
        let Some(end) = end else {
            // A final line without its newline is accepted only if it is
            // already a whole event; otherwise its writer is mid-append.
            if let Ok(event) = parse_line(text.trim()) {
                tail.offset += line.len() as u64;
                tail.lines += 1;
                found.push(event);
            }
            break;
        };
        tail.offset += line.len() as u64 + 1;
        tail.lines += 1;
        if !text.trim().is_empty() {
            match parse_line(text.trim()) {
                Ok(event) => found.push(event),
                Err(error) => errors.push(IngestError { file: file.to_path_buf(), line: tail.lines, error }),
            }
        }
        start = end + 1;
    }
    (tail, found, errors)
}

/// The graph replayed up to a moment, advanced forward incrementally so
/// playback, stepping and scrubbing forward cost only the events in between.
#[derive(Clone, Default)]
pub struct Cursor {
    pub projection: Projection,
    pub upto: usize,
    pub epoch: u64,
}

impl Cursor {
    /// Move to the replay of the first UPTO events of STORE.
    pub fn seek(&mut self, store: &Store, upto: usize) {
        let upto = upto.min(store.events.len());
        if self.epoch != store.epoch || upto < self.upto {
            *self = Cursor { epoch: store.epoch, ..Cursor::default() };
        }
        for event in &store.events[self.upto..upto] {
            self.projection.advance(event);
        }
        self.upto = upto;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn line(agent: &str, seq: i64, at: &str, kind: &str, payload: &str) -> String {
        format!(
            r#"{{"schema_version":1,"event_id":"{agent}-{seq}","agent_instance_id":"{agent}","source_seq":{seq},"occurred_at":"{at}","kind":"{kind}","payload":{payload}}}"#
        )
    }
    fn append(root: &Path, agent: &str, text: &str) {
        let dir = root.join(agent);
        std::fs::create_dir_all(&dir).unwrap();
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("events.jsonl")).unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }
    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "agent-graph-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_appended_lines_are_read_and_a_torn_tail_waits() {
        let root = temp();
        append(&root, "a", &format!("{}\n", line("a", 1, "2026-01-01T00:00:00Z", "agent_started", "{}")));
        let (mut store, mut outbox) = (Store::new(), Outbox::new(&root));
        assert_eq!(store.scan(&mut outbox), 1);
        let second = line("a", 2, "2026-01-01T00:00:01Z", "turn_started", "{}");
        append(&root, "a", &second[..20]);
        assert_eq!(store.scan(&mut outbox), 0, "half a line is not an event");
        append(&root, "a", &format!("{}\n", &second[20..]));
        assert_eq!(store.scan(&mut outbox), 1);
        assert_eq!(store.live.nodes["a"].status, "running");
        assert!(store.errors.is_empty());
        assert_eq!(store.rebuilds, 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_late_outbox_rebuilds_the_replay_in_time_order() {
        let root = temp();
        append(&root, "a", &format!("{}\n", line("a", 1, "2026-01-01T00:00:05Z", "agent_started", "{}")));
        let (mut store, mut outbox) = (Store::new(), Outbox::new(&root));
        store.scan(&mut outbox);
        append(&root, "b", &format!("{}\n", line("b", 1, "2026-01-01T00:00:01Z", "agent_started", "{}")));
        store.scan(&mut outbox);
        assert_eq!(store.rebuilds, 1);
        assert_eq!(store.events[0].agent, "b");
        assert_eq!(store.live.nodes.len(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn duplicates_are_dropped_and_conflicts_keep_the_first_copy() {
        let root = temp();
        let first = line("a", 1, "2026-01-01T00:00:00Z", "agent_started", r#"{"task_label":"one"}"#);
        let clash = line("a", 1, "2026-01-01T00:00:00Z", "agent_started", r#"{"task_label":"two"}"#);
        append(&root, "a", &format!("{first}\n{first}\n{clash}\nnot json\n"));
        let (mut store, mut outbox) = (Store::new(), Outbox::new(&root));
        assert_eq!(store.scan(&mut outbox), 1);
        assert_eq!(store.live.nodes["a"].label, "one");
        assert_eq!(store.errors.len(), 2, "{:?}", store.errors);
        assert_eq!(store.errors[0].line, 4);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_cursor_moves_forward_incrementally_and_back_by_replaying() {
        let root = temp();
        let lines: String = (1..=3)
            .map(|i| {
                format!(
                    "{}\n",
                    line(
                        "a",
                        i,
                        &format!("2026-01-01T00:00:0{i}Z"),
                        if i == 1 { "agent_started" } else { "turn_started" },
                        "{}"
                    )
                )
            })
            .collect();
        append(&root, "a", &lines);
        let (mut store, mut outbox) = (Store::new(), Outbox::new(&root));
        store.scan(&mut outbox);
        let mut cursor = Cursor::default();
        cursor.seek(&store, store.count_until("2026-01-01T00:00:01.000Z"));
        assert_eq!(cursor.projection.nodes["a"].turns, 0);
        cursor.seek(&store, 3);
        assert_eq!(cursor.projection.nodes["a"].turns, 2);
        cursor.seek(&store, 2);
        assert_eq!(cursor.projection.nodes["a"].turns, 1);
        std::fs::remove_dir_all(root).unwrap();
    }
}
