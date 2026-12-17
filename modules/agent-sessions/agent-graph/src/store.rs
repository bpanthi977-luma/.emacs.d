//! Every agent's outbox, read incrementally, and the graph they replay to.
//!
//! Each observer appends to `<root>/<instance-id>/events.jsonl` and nothing
//! else writes that file, so the files are the whole record: there is no
//! database to keep in step with them.  Reading remembers how far into each
//! file it got and reads only what was appended since; a torn final line is
//! left for the next read.
//!
//! Events are applied to the replay once, in order, and then only a stamp of
//! each is kept: the replay's versions hold everything the graph needs at
//! any moment.  An event that belongs before ones already applied (a late
//! outbox) rewinds the replay to its place; the events after it are read
//! back from their files by the stamps' offsets and applied again.

use crate::event::{Event, Kind, iso, parse_line};
use crate::project::Projection;
use chrono::{TimeZone, Utc};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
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
    /// Each file read gets a number, which events carry to say where their
    /// line is.
    numbers: HashMap<PathBuf, u32>,
    paths: Vec<PathBuf>,
}

impl Outbox {
    pub fn new(root: impl Into<PathBuf>) -> Outbox {
        Outbox { root: root.into(), tails: HashMap::new(), numbers: HashMap::new(), paths: Vec::new() }
    }

    fn number(&mut self, file: &Path) -> u32 {
        if let Some(&n) = self.numbers.get(file) {
            return n;
        }
        let n = self.paths.len() as u32;
        self.paths.push(file.to_path_buf());
        self.numbers.insert(file.to_path_buf(), n);
        n
    }

    /// Read again the events whose lines start at ORIGINS, as `Event::origin`
    /// names them.  A line that no longer reads as an event is an error.
    pub fn reread(&self, origins: &[(u32, u64)]) -> (Vec<Event>, Vec<IngestError>) {
        let (mut found, mut errors) = (Vec::new(), Vec::new());
        let mut by_file: HashMap<u32, Vec<u64>> = HashMap::new();
        for &(file, offset) in origins {
            by_file.entry(file).or_default().push(offset);
        }
        for (number, mut offsets) in by_file {
            offsets.sort_unstable();
            let path = &self.paths[number as usize];
            let mut fail = |error: String| errors.push(IngestError { file: path.clone(), line: 0, error });
            let Ok(file) = File::open(path) else {
                fail("outbox file disappeared".into());
                continue;
            };
            let mut reader = BufReader::new(file);
            for offset in offsets {
                let mut line = Vec::new();
                if reader.seek(SeekFrom::Start(offset)).is_err() || reader.read_until(b'\n', &mut line).is_err() {
                    fail(format!("could not read back offset {offset}"));
                    continue;
                }
                let text = String::from_utf8_lossy(&line);
                match parse_line(text.trim()) {
                    Ok(mut event) => {
                        event.origin = (number, offset);
                        found.push(event);
                    }
                    Err(error) => fail(format!("read back at offset {offset}: {error}")),
                }
            }
        }
        (found, errors)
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
        let jobs: Vec<(PathBuf, u32, Tail)> =
            files.iter().map(|f| (f.clone(), self.number(f), self.tails.remove(f).unwrap_or_default())).collect();
        let threads = if jobs.len() < 64 { 1 } else { std::thread::available_parallelism().map_or(4, |n| n.get()) };
        let chunk = jobs.len().div_ceil(threads).max(1);
        let results: Vec<Vec<FileRead>> = std::thread::scope(|scope| {
            let handles: Vec<_> = jobs
                .chunks(chunk)
                .map(|part| {
                    scope.spawn(move || {
                        part.iter()
                            .map(|(file, number, tail)| {
                                let (tail, events, errors) = read_tail(file, *number, tail.clone());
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

/// What is kept of an applied event: enough to order, list and find it.
#[derive(Clone, Debug)]
pub struct Stamp {
    pub ms: i64,
    pub agent: Arc<str>,
    pub seq: i64,
    pub kind: Kind,
    /// The agent it is about: its writer, or for Emacs's observations the
    /// agent observed.
    pub subject: Arc<str>,
    origin: (u32, u64),
}

impl Stamp {
    fn key(&self) -> (i64, &str, i64) {
        (self.ms, &self.agent, self.seq)
    }
    /// When it happened, as the journals' normalized time.
    pub fn at(&self) -> String {
        Utc.timestamp_millis_opt(self.ms).single().map(iso).unwrap_or_default()
    }
}

/// Replayed history: a stamp of every accepted event and the replay.
pub struct Store {
    /// (agent, seq) → fingerprint of the copy kept.
    seen: HashMap<(Arc<str>, i64), u64>,
    /// One copy of each writer's id, shared by its stamps.
    agents: HashSet<Arc<str>>,
    /// Every accepted event, in replay order.
    pub events: Vec<Stamp>,
    /// Indices into `events` of the events that change what the view draws.
    /// Playback and stepping move through these.
    pub changes: Vec<usize>,
    /// The replay of `events`: the live graph, and through its versions the
    /// graph at any earlier moment.
    pub live: Projection,
    pub errors: Vec<IngestError>,
    /// Bumped whenever `events` changes.
    pub revision: u64,
    /// How often a late event rewound the replay.
    pub rewinds: u64,
}

impl Store {
    pub fn new() -> Store {
        Store {
            seen: HashMap::new(),
            agents: HashSet::new(),
            events: Vec::new(),
            changes: Vec::new(),
            live: Projection::new(),
            errors: Vec::new(),
            revision: 0,
            rewinds: 0,
        }
    }

    /// Accept NEW events, read from OUTBOX: drop exact duplicates, record a
    /// different event reusing an (agent, seq) as an error and keep the
    /// first, then apply them.  Returns how many were accepted.
    pub fn merge(&mut self, new: Vec<Event>, errors: Vec<IngestError>, outbox: &Outbox) -> usize {
        self.errors.extend(errors);
        let mut accepted: Vec<Event> = Vec::new();
        for event in new {
            let agent = self.agent(&event.agent);
            match self.seen.get(&(agent.clone(), event.seq)) {
                Some(&kept) if kept == event.print => {}
                Some(_) => self.errors.push(IngestError {
                    file: PathBuf::from(&event.agent),
                    line: 0,
                    error: format!("Conflicting event at {}/{}: kept the first copy", event.agent, event.seq),
                }),
                None => {
                    self.seen.insert((agent, event.seq), event.print);
                    accepted.push(event);
                }
            }
        }
        if accepted.is_empty() {
            return 0;
        }
        let count = accepted.len();
        accepted.sort_by(|a, b| a.key().cmp(&b.key()));
        let place = {
            let first = accepted[0].key();
            self.events.partition_point(|s| s.key() < first)
        };
        if place < self.events.len() {
            let origins: Vec<(u32, u64)> = self.events[place..].iter().map(|s| s.origin).collect();
            let (again, problems) = outbox.reread(&origins);
            self.errors.extend(problems);
            accepted.extend(again);
            accepted.sort_by(|a, b| a.key().cmp(&b.key()));
            self.events.truncate(place);
            self.changes.truncate(self.changes.partition_point(|&i| i < place));
            self.live.rewind(place);
            self.rewinds += 1;
        }
        for event in accepted {
            let index = self.events.len();
            if self.live.apply(&event) {
                self.changes.push(index);
            }
            let agent = self.agent(&event.agent);
            let subject = match event.payload.get("subject_instance_id").and_then(|s| s.as_str()) {
                Some(subject) => self.agent(subject),
                None => agent.clone(),
            };
            self.events.push(Stamp {
                ms: event.ms,
                agent,
                seq: event.seq,
                kind: event.kind,
                subject,
                origin: event.origin,
            });
        }
        // Lists grow by doubling; after a load, give the spare room back.
        // Not after every small batch, which would reallocate them each time.
        if count >= 10_000 {
            self.events.shrink_to_fit();
            self.changes.shrink_to_fit();
            self.live.shrink_to_fit();
        }
        self.revision += 1;
        count
    }

    fn agent(&mut self, id: &str) -> Arc<str> {
        if let Some(agent) = self.agents.get(id) {
            return agent.clone();
        }
        let agent: Arc<str> = Arc::from(id);
        self.agents.insert(agent.clone());
        agent
    }

    /// Read every file of OUTBOX from where the last read stopped.
    pub fn scan(&mut self, outbox: &mut Outbox) -> usize {
        let files = outbox.files();
        let (events, errors) = outbox.read(&files);
        self.merge(events, errors, outbox)
    }

    /// How many events happened at or before AT: the replay prefix for AT.
    pub fn count_until(&self, at: &str) -> usize {
        self.count_until_ms(crate::event::millis(at))
    }

    /// How many events happened at or before MS: the replay prefix for it.
    pub fn count_until_ms(&self, ms: i64) -> usize {
        self.events.partition_point(|e| e.ms <= ms)
    }
}

/// Read FILE from where TAIL says the last read stopped.
fn read_tail(file: &Path, number: u32, mut tail: Tail) -> (Tail, Vec<Event>, Vec<IngestError>) {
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
        let origin = (number, tail.offset);
        let parse = |text: &str| {
            parse_line(text).map(|mut event| {
                event.origin = origin;
                event
            })
        };
        let Some(end) = end else {
            // A final line without its newline is accepted only if it is
            // already a whole event; otherwise its writer is mid-append.
            if let Ok(event) = parse(text.trim()) {
                tail.offset += line.len() as u64;
                tail.lines += 1;
                found.push(event);
            }
            break;
        };
        tail.offset += line.len() as u64 + 1;
        tail.lines += 1;
        if !text.trim().is_empty() {
            match parse(text.trim()) {
                Ok(event) => found.push(event),
                Err(error) => errors.push(IngestError { file: file.to_path_buf(), line: tail.lines, error }),
            }
        }
        start = end + 1;
    }
    (tail, found, errors)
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
        // Tests run in parallel and the clock may not tell them apart.
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "agent-graph-test-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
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
        assert_eq!(store.rewinds, 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_late_outbox_rewinds_the_replay_and_reads_the_rest_back() {
        let root = temp();
        let early = line("a", 1, "2026-01-01T00:00:00Z", "agent_started", "{}");
        let late = line("a", 2, "2026-01-01T00:00:05Z", "turn_started", "{}");
        append(&root, "a", &format!("{early}\n{late}\n"));
        let (mut store, mut outbox) = (Store::new(), Outbox::new(&root));
        store.scan(&mut outbox);
        assert_eq!(store.live.nodes["a"].status, "running");
        // b's line names a time between a's two events.
        append(&root, "b", &format!("{}\n", line("b", 1, "2026-01-01T00:00:01Z", "agent_started", "{}")));
        store.scan(&mut outbox);
        assert_eq!(store.rewinds, 1);
        let order: Vec<(&str, i64)> = store.events.iter().map(|s| (&*s.agent, s.seq)).collect();
        assert_eq!(order, vec![("a", 1), ("b", 1), ("a", 2)]);
        assert_eq!(store.live.nodes["a"].status, "running", "a's later event was read back and applied again");
        assert_eq!(store.live.nodes["a"].turns, 1);
        assert_eq!(store.live.at(2).nodes.len(), 2);
        assert_eq!(store.live.at(2).nodes["a"].status, "idle");
        assert!(store.errors.is_empty(), "{:?}", store.errors);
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
    fn every_moment_reads_off_the_versions() {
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
        let at = |upto: usize| store.live.at(upto).nodes["a"].turns;
        assert_eq!(at(store.count_until("2026-01-01T00:00:01.000Z")), 0);
        assert_eq!(at(3), 2);
        assert_eq!(at(2), 1);
        assert_eq!(store.live.at(0).nodes.len(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }
}
