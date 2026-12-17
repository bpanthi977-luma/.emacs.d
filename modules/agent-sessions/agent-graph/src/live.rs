//! Keeping the store current while the window is open.
//!
//! A file watcher names the outboxes that changed, and only those are read,
//! from where the last read stopped.  A slow sweep of every outbox catches
//! anything the watcher missed (it is not guaranteed on every platform, and
//! an outbox created while the watcher was being set up has no event).
//! Reading happens outside the lock; only merging the new events takes it.

use crate::liveness::{Overlay, SystemProbe, reconcile};
use crate::store::{Outbox, Store};
use notify::{RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Wait this long after a change for its neighbours: agents write in bursts.
const SETTLE: Duration = Duration::from_millis(80);
const SWEEP: Duration = Duration::from_secs(30);
const LIVENESS: Duration = Duration::from_secs(2);

pub struct Shared {
    pub store: Store,
    pub overlay: Overlay,
    /// Bumped when the store or the overlay changes.
    pub revision: u64,
    pub loaded: bool,
}

pub type Handle = Arc<Mutex<Shared>>;

/// Load the outboxes under ROOT on a background thread and keep them
/// current; WAKE is called after each change so the window can redraw.
pub fn start(root: PathBuf, wake: impl Fn() + Send + 'static) -> Handle {
    let shared =
        Arc::new(Mutex::new(Shared { store: Store::new(), overlay: Overlay::new(), revision: 0, loaded: false }));
    let handle = shared.clone();
    std::thread::Builder::new()
        .name("agent-graph-ingest".into())
        .spawn(move || run(root, handle, wake))
        .expect("start the ingest thread");
    shared
}

fn run(root: PathBuf, shared: Handle, wake: impl Fn()) {
    let _ = std::fs::create_dir_all(&root);
    let mut outbox = Outbox::new(&root);
    let (tx, rx) = channel::<PathBuf>();
    // The watcher lives as long as this thread.
    let _watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if let Ok(event) = result {
            for path in event.paths {
                let _ = tx.send(path);
            }
        }
    })
    .and_then(|mut watcher| watcher.watch(&root, RecursiveMode::Recursive).map(|_| watcher))
    .map_err(|error| eprintln!("agent-graph: not watching {}: {error}; sweeping every {SWEEP:?}", root.display()))
    .ok();

    let ingest = |outbox: &mut Outbox, files: &[PathBuf]| {
        let (events, errors) = outbox.read(files);
        if events.is_empty() && errors.is_empty() {
            return false;
        }
        let mut shared = shared.lock().unwrap();
        shared.store.merge(events, errors, outbox);
        shared.revision += 1;
        true
    };
    let mut probe = SystemProbe::new();
    let check = |probe: &mut SystemProbe| {
        let mut shared = shared.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let overlay = reconcile(&shared.store.live, now, probe);
        if overlay != shared.overlay {
            shared.overlay = overlay;
            shared.revision += 1;
            return true;
        }
        false
    };

    let files = outbox.files();
    ingest(&mut outbox, &files);
    check(&mut probe);
    release_freed_memory();
    shared.lock().unwrap().loaded = true;
    shared.lock().unwrap().revision += 1;
    wake();

    let (mut next_sweep, mut next_check) = (Instant::now() + SWEEP, Instant::now() + LIVENESS);
    loop {
        let deadline = next_sweep.min(next_check);
        let mut dirty = HashSet::new();
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(path) => {
                dirty.extend(outbox.file_for(&path));
                let settle = Instant::now() + SETTLE;
                while let Ok(path) = rx.recv_timeout(settle.saturating_duration_since(Instant::now())) {
                    dirty.extend(outbox.file_for(&path));
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                // No watcher: polling is all there is.
                std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            }
        }
        let mut changed = false;
        if !dirty.is_empty() {
            let files: Vec<PathBuf> = dirty.into_iter().collect();
            changed |= ingest(&mut outbox, &files);
        }
        if Instant::now() >= next_sweep {
            let files = outbox.files();
            changed |= ingest(&mut outbox, &files);
            next_sweep = Instant::now() + SWEEP;
        }
        if Instant::now() >= next_check {
            changed |= check(&mut probe);
            next_check = Instant::now() + LIVENESS;
        }
        if changed {
            wake();
        }
    }
}

/// Hand the pages freed after the first load back to the system.  Parsing
/// every outbox holds all events at once; once they are applied only the
/// versions remain, but the allocator would otherwise keep the peak.
fn release_freed_memory() {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // A null zone means every zone; a goal of 0 means as much as possible.
        malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        malloc_trim(0);
    }
}
