//! Replaying the past off the window's thread.
//!
//! Scrubbing asks for a new moment on every pointer move.  Asks go to one
//! worker, which always takes the newest and skips the ones in between, so
//! the graph never trails the pointer by a queue of replays.  The worker
//! keeps its replay between asks: moving forward (playback, stepping,
//! scrubbing right) applies only the events in between; moving back replays
//! from the start.

use crate::live::Handle;
use crate::project::Projection;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};

pub struct Replayed {
    /// How many events of the journal it covers.
    pub upto: usize,
    pub projection: Arc<Projection>,
    /// Bumped on every new replay, so the window knows to redraw.
    pub generation: u64,
}

pub struct History {
    ask: Sender<usize>,
    pub latest: Arc<Mutex<Option<Replayed>>>,
}

impl History {
    pub fn start(shared: Handle, wake: impl Fn() + Send + 'static) -> History {
        let (ask, asks) = channel::<usize>();
        let latest: Arc<Mutex<Option<Replayed>>> = Arc::new(Mutex::new(None));
        let out = latest.clone();
        std::thread::Builder::new()
            .name("agent-graph-history".into())
            .spawn(move || {
                let (mut projection, mut upto, mut epoch, mut generation) = (Projection::new(), 0usize, u64::MAX, 0u64);
                while let Ok(mut target) = asks.recv() {
                    while let Ok(newer) = asks.try_recv() {
                        target = newer;
                    }
                    // Copy out the events needed, so the store is not held
                    // while they replay.
                    let events = {
                        let shared = shared.lock().unwrap();
                        let store = &shared.store;
                        let target = target.min(store.events.len());
                        if store.epoch != epoch || target < upto {
                            projection = Projection::new();
                            upto = 0;
                            epoch = store.epoch;
                        }
                        let slice = store.events[upto..target].to_vec();
                        upto = target;
                        slice
                    };
                    for event in &events {
                        projection.advance(event);
                    }
                    generation += 1;
                    *out.lock().unwrap() =
                        Some(Replayed { upto, projection: Arc::new(projection.clone()), generation });
                    wake();
                }
            })
            .expect("start the history thread");
        History { ask, latest }
    }

    /// Ask for the replay of the first UPTO events.
    pub fn seek(&self, upto: usize) {
        let _ = self.ask.send(upto);
    }
}
