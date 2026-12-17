//! The live graph checked against running processes.
//!
//! Replay knows what agents said; only the process table knows whether one
//! is still there.  The check is an overlay on the projection, never written
//! into it.  The past cannot be probed, but it can be read against what
//! came after it (`past`).

use crate::event::{Text, millis, parse_time};
use crate::project::{Graph, Node, Projection};
use chrono::{Local, NaiveDateTime, TimeZone};
use serde_json::Value;
use std::collections::HashMap;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

/// How long an agent may go without a sign of life before it reads stale.
const QUIET_MS: i64 = 120_000;

#[derive(Clone, Debug, PartialEq)]
pub struct Liveness {
    pub status: String,
    pub previous_status: Option<String>,
    pub evidence: Option<String>,
}

pub type Overlay = HashMap<String, Liveness>;

/// What a process looks like now: its start time, if it exists.
pub trait Probe {
    fn host(&self) -> Option<String>;
    /// Start time in seconds since the epoch, or None when no such process.
    fn started(&mut self, pid: u32) -> Option<u64>;
}

pub struct SystemProbe {
    system: Option<System>,
    host: Option<String>,
}

impl SystemProbe {
    pub fn new() -> SystemProbe {
        SystemProbe { system: System::new().ok(), host: System::host_name().ok() }
    }
}

impl Probe for SystemProbe {
    fn host(&self) -> Option<String> {
        self.host.clone()
    }
    fn started(&mut self, pid: u32) -> Option<u64> {
        let pid = Pid::from_u32(pid);
        let system = self.system.as_mut()?;
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
        system.process(pid).map(|p| p.start_time())
    }
}

/// `ps -o lstart=` output, as the producers record a process's start, in
/// seconds since the epoch.
pub fn lstart_seconds(text: &str) -> Option<i64> {
    let normal = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let naive = NaiveDateTime::parse_from_str(&normal, "%a %b %e %H:%M:%S %Y").ok()?;
    Local.from_local_datetime(&naive).earliest().map(|t| t.timestamp())
}

/// Which live agents are not what their journal says.  NOW is milliseconds
/// since the epoch.
pub fn reconcile(projection: &Projection, now: i64, probe: &mut dyn Probe) -> Overlay {
    let host = probe.host();
    let mut overlay = Overlay::new();
    for n in projection.nodes.values() {
        let mut live = Liveness { status: n.status.to_string(), previous_status: None, evidence: None };
        if n.status == "starting" && !n.session_started && now - millis(&n.first_seen_at) > QUIET_MS {
            live = Liveness {
                status: "stale".into(),
                previous_status: Some(n.status.to_string()),
                evidence: Some("launch_observation_stale".into()),
            };
        }
        if ["idle", "running", "error", "aborted"].contains(&n.status) {
            let process = n.process.as_ref();
            let pid = process.and_then(|p| p.get("pid")).and_then(Value::as_u64).filter(|&p| p > 0);
            let start = process.and_then(|p| p.get("start_time")).and_then(Value::as_str);
            let same_host = process.and_then(|p| p.get("hostname")).and_then(Value::as_str) == host.as_deref();
            if let (true, Some(pid), Some(start)) = (same_host, pid, start) {
                live.evidence = Some(match probe.started(pid as u32) {
                    None => "process_unavailable".into(),
                    Some(actual) if lstart_seconds(start).is_some_and(|s| (s - actual as i64).abs() <= 1) => {
                        "pid_start_match".into()
                    }
                    Some(_) => {
                        live.previous_status = Some(live.status.clone());
                        live.status = "disconnected".into();
                        "pid_start_mismatch".into()
                    }
                });
            }
            if now - millis(&last_sign(n)) > QUIET_MS && live.evidence.as_deref() != Some("pid_start_match") {
                live.previous_status = Some(live.status.clone());
                live.status = "stale".into();
            }
        }
        if live.status != n.status || live.evidence.is_some() {
            overlay.insert(n.id.to_string(), live);
        }
    }
    overlay
}

/// When the agent last showed it was there: a heartbeat, the time its
/// process was observed, or else its last event.
fn last_sign(n: &Node) -> Text {
    n.heartbeat_at
        .clone()
        .or_else(|| {
            n.process
                .as_ref()
                .and_then(|p| p.get("observed_at"))
                .and_then(Value::as_str)
                .filter(|s| parse_time(s).is_some())
                .map(Text::from)
        })
        .unwrap_or_else(|| n.last_event_at.clone())
}

/// The graph at a past moment, read against what came after it.
///
/// An agent that never recorded its end keeps its last status forever in
/// replay.  At a past moment it was certainly there if it showed a sign of
/// life later (in `latest`, the graph now), or if its process is still
/// running now (`live`).  Otherwise, once quiet as long as the live check
/// allows, it reads stale, as it would have then.
pub fn past(graph: Graph, latest: Graph, live: &Overlay, at: i64) -> Overlay {
    let mut overlay = Overlay::new();
    for n in graph.nodes.values() {
        if !["starting", "idle", "running", "error", "aborted"].contains(&n.status) {
            continue;
        }
        let later = latest.nodes.get(n.id.as_str()).is_some_and(|l| {
            millis(&l.last_event_at) > at || l.heartbeat_at.as_deref().is_some_and(|h| millis(h) > at)
        });
        let running_now = live.get(n.id.as_str()).and_then(|l| l.evidence.as_deref()) == Some("pid_start_match");
        if !later && !running_now && at - millis(&last_sign(n)) > QUIET_MS {
            overlay.insert(
                n.id.to_string(),
                Liveness {
                    status: "stale".into(),
                    previous_status: Some(n.status.to_string()),
                    evidence: Some("no_later_sign_of_life".into()),
                },
            );
        }
    }
    overlay
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::validate;
    use serde_json::json;

    struct Fake(HashMap<u32, u64>);
    impl Probe for Fake {
        fn host(&self) -> Option<String> {
            Some("here".into())
        }
        fn started(&mut self, pid: u32) -> Option<u64> {
            self.0.get(&pid).copied()
        }
    }
    fn started(agent: &str, at: &str, pid: u64, start: &str) -> crate::event::Event {
        validate(json!({"schema_version":1,"event_id":agent,"agent_instance_id":agent,"source_seq":1,
            "occurred_at":at,"kind":"agent_started",
            "payload":{"process":{"pid":pid,"hostname":"here","start_time":start}}}))
        .unwrap()
    }

    #[test]
    fn the_past_reads_an_agent_stale_only_if_nothing_later_shows_it_was_there() {
        let start = "Tue Dec 15 20:54:34 2026";
        let seconds = lstart_seconds(start).unwrap() as u64;
        let mut p = Projection::new();
        for (agent, pid) in [("gone", 1), ("later", 2), ("running", 3)] {
            p.apply(&started(agent, "2026-01-01T00:00:00Z", pid, start));
        }
        let mut again = started("later", "2026-01-01T05:00:00Z", 2, start);
        again.seq = 2;
        p.apply(&again);
        let live = reconcile(&p, millis("2026-01-01T06:00:00Z"), &mut Fake(HashMap::from([(3, seconds)])));

        let early = p.at(3);
        let overlay = past(early, p.now(), &live, millis("2026-01-01T00:01:00Z"));
        assert!(overlay.is_empty(), "quiet for less than the live check allows");

        let overlay = past(early, p.now(), &live, millis("2026-01-01T03:00:00Z"));
        assert_eq!(overlay["gone"].status, "stale");
        assert_eq!(overlay["gone"].previous_status.as_deref(), Some("idle"));
        assert!(!overlay.contains_key("later"), "it showed a sign of life afterwards");
        assert!(!overlay.contains_key("running"), "its process is still running now");
    }

    #[test]
    fn a_reused_pid_is_disconnected_and_a_matching_one_is_alive_however_quiet() {
        let start = "Tue Dec 15 20:54:34 2026";
        let seconds = lstart_seconds(start).unwrap() as u64;
        let mut p = Projection::new();
        p.apply(&started("same", "2026-01-01T00:00:00Z", 10, start));
        p.apply(&started("reused", "2026-01-01T00:00:00Z", 11, start));
        p.apply(&started("gone", "2026-01-01T00:00:00Z", 12, start));
        let mut probe = Fake(HashMap::from([(10, seconds), (11, seconds + 60)]));
        let now = millis("2026-01-01T01:00:00Z");
        let overlay = reconcile(&p, now, &mut probe);
        assert_eq!(overlay["same"].status, "idle");
        assert_eq!(overlay["same"].evidence.as_deref(), Some("pid_start_match"));
        assert_eq!(overlay["reused"].status, "stale", "a quiet disconnected agent then reads stale");
        assert_eq!(overlay["reused"].previous_status.as_deref(), Some("disconnected"));
        assert_eq!(overlay["gone"].status, "stale");
        assert_eq!(overlay["gone"].evidence.as_deref(), Some("process_unavailable"));
    }

    #[test]
    fn lstart_reads_space_padded_days() {
        assert!(lstart_seconds("Sat Dec  5 09:01:02 2026").is_some());
        assert!(lstart_seconds("nonsense").is_none());
    }
}
