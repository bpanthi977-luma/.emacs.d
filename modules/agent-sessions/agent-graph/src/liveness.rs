//! The live graph checked against running processes.
//!
//! Replay knows what agents said; only the process table knows whether one
//! is still there.  The check is an overlay on the projection, never written
//! into it, and only the live graph gets it: the past cannot be probed.

use crate::event::{Text, millis, parse_time};
use crate::project::Projection;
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
            let heartbeat = n
                .heartbeat_at
                .clone()
                .or_else(|| {
                    process
                        .and_then(|p| p.get("observed_at"))
                        .and_then(Value::as_str)
                        .filter(|s| parse_time(s).is_some())
                        .map(Text::from)
                })
                .unwrap_or_else(|| n.last_event_at.clone());
            if now - millis(&heartbeat) > QUIET_MS && live.evidence.as_deref() != Some("pid_start_match") {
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
