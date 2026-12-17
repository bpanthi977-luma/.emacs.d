//! One journal line: the envelope every producer writes, validated the same
//! way for every writer so a malformed line can never become a valid event.

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{Map, Value};
use std::borrow::Borrow;
use std::fmt;
use std::ops::Deref;
use std::sync::Arc;

/// Immutable shared text.  The replay keeps many versions of each agent and
/// relationship; text in them is shared by every version that holds it,
/// and an event's time by everything the event touched.
#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Text(Arc<str>);

impl Text {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
impl Deref for Text {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}
impl AsRef<str> for Text {
    fn as_ref(&self) -> &str {
        &self.0
    }
}
impl Borrow<str> for Text {
    fn borrow(&self) -> &str {
        &self.0
    }
}
impl fmt::Display for Text {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl fmt::Debug for Text {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        fmt::Debug::fmt(&*self.0, f)
    }
}
impl From<&str> for Text {
    fn from(s: &str) -> Text {
        Text(Arc::from(s))
    }
}
impl From<String> for Text {
    fn from(s: String) -> Text {
        Text(Arc::from(s))
    }
}
impl serde::Serialize for Text {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}
impl From<&Text> for Value {
    fn from(t: &Text) -> Value {
        Value::String(t.to_string())
    }
}
impl PartialEq<str> for Text {
    fn eq(&self, other: &str) -> bool {
        &*self.0 == other
    }
}
impl PartialEq<&str> for Text {
    fn eq(&self, other: &&str) -> bool {
        &*self.0 == *other
    }
}
impl PartialEq<String> for Text {
    fn eq(&self, other: &String) -> bool {
        *self.0 == **other
    }
}

pub const SCHEMA_VERSION: i64 = 1;

/// The kinds replay knows.  An unknown kind is rejected rather than ignored,
/// so a producer typo shows up as an ingest error instead of a silent gap.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    AgentStarted,
    AgentResumed,
    AgentInferred,
    InvocationEnded,
    InvocationUnknown,
    TurnStarted,
    TurnEnded,
    ToolStarted,
    ToolEnded,
    Retry,
    Heartbeat,
    Label,
    SpawnRequested,
    SpawnRole,
    SpawnAttempted,
    SpawnFinished,
    ChildMatched,
    WaitStarted,
    WaitEnded,
    MailSent,
    MailDelivered,
    MailRead,
    MailShellDeferred,
    EventNote,
}

impl Kind {
    pub fn parse(name: &str) -> Option<Kind> {
        use Kind::*;
        Some(match name {
            "agent_started" => AgentStarted,
            "agent_resumed" => AgentResumed,
            "agent_inferred" => AgentInferred,
            "invocation_ended" => InvocationEnded,
            "invocation_unknown" => InvocationUnknown,
            "turn_started" => TurnStarted,
            "turn_ended" => TurnEnded,
            "tool_started" => ToolStarted,
            "tool_ended" => ToolEnded,
            "retry" => Retry,
            "heartbeat" => Heartbeat,
            "label" => Label,
            "spawn_requested" => SpawnRequested,
            "spawn_role" => SpawnRole,
            "spawn_attempted" => SpawnAttempted,
            "spawn_finished" => SpawnFinished,
            "child_matched" => ChildMatched,
            "wait_started" => WaitStarted,
            "wait_ended" => WaitEnded,
            "mail_sent" => MailSent,
            "mail_delivered" => MailDelivered,
            "mail_read" => MailRead,
            "mail_shell_deferred" => MailShellDeferred,
            "event_note" => EventNote,
            _ => return None,
        })
    }
    pub fn name(self) -> &'static str {
        use Kind::*;
        match self {
            AgentStarted => "agent_started",
            AgentResumed => "agent_resumed",
            AgentInferred => "agent_inferred",
            InvocationEnded => "invocation_ended",
            InvocationUnknown => "invocation_unknown",
            TurnStarted => "turn_started",
            TurnEnded => "turn_ended",
            ToolStarted => "tool_started",
            ToolEnded => "tool_ended",
            Retry => "retry",
            Heartbeat => "heartbeat",
            Label => "label",
            SpawnRequested => "spawn_requested",
            SpawnRole => "spawn_role",
            SpawnAttempted => "spawn_attempted",
            SpawnFinished => "spawn_finished",
            ChildMatched => "child_matched",
            WaitStarted => "wait_started",
            WaitEnded => "wait_ended",
            MailSent => "mail_sent",
            MailDelivered => "mail_delivered",
            MailRead => "mail_read",
            MailShellDeferred => "mail_shell_deferred",
            EventNote => "event_note",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Event {
    pub event_id: String,
    pub agent: String,
    pub seq: i64,
    pub kind: Kind,
    /// Normalized to `YYYY-MM-DDTHH:MM:SS.mmmZ`, so string order is time order.
    pub at: Text,
    /// `at` in milliseconds since the epoch.
    pub ms: i64,
    pub payload: Map<String, Value>,
    /// Hash of the line it was read from: two copies of one (agent, seq)
    /// are the same event only if their lines are identical.
    pub print: u64,
    /// Where its line starts: the outbox file's number and the byte offset.
    pub origin: (u32, u64),
}

impl Event {
    /// Replay order: time, then writer, then the writer's own sequence.  A
    /// total order, so every reader replays the same history the same way.
    pub fn key(&self) -> (i64, &str, i64) {
        (self.ms, &self.agent, self.seq)
    }
}

/// The id grammar shared with the producers and with Emacs.
pub fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..].iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// A timestamp as the producers may write it, normalized; None if unreadable.
/// Numbers below 1e11 are seconds, larger ones milliseconds.
pub fn valid_time(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => parse_time(text.trim()).map(iso),
        Value::Number(number) => {
            let n = number.as_f64()?;
            if !n.is_finite() {
                return None;
            }
            let millis = if n < 100_000_000_000.0 { n * 1000.0 } else { n };
            Utc.timestamp_millis_opt(millis as i64).single().map(iso)
        }
        _ => None,
    }
}

pub fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    if text.is_empty() {
        return None;
    }
    if let Ok(time) = DateTime::parse_from_rfc3339(text) {
        return Some(time.with_timezone(&Utc));
    }
    // A date-time without an offset is local time; a bare date is UTC.
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(text, format) {
            return Local.from_local_datetime(&naive).earliest().map(|t| t.with_timezone(&Utc));
        }
    }
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|naive| Utc.from_utc_datetime(&naive))
}

pub fn millis(at: &str) -> i64 {
    parse_time(at).map(|t| t.timestamp_millis()).unwrap_or(0)
}

fn safe_integer(value: &Value) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    if let Some(n) = value.as_i64() {
        return (n.unsigned_abs() as f64 <= MAX).then_some(n);
    }
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= MAX).then_some(n as i64)
}

/// Validate one parsed line.  Errors use the producers' wording.
pub fn validate(value: Value) -> Result<Event, String> {
    let Value::Object(mut object) = value else {
        return Err("unsupported schema_version".into());
    };
    if object.get("schema_version").and_then(safe_integer) != Some(SCHEMA_VERSION) {
        return Err("unsupported schema_version".into());
    }
    let agent = match object.get("agent_instance_id") {
        Some(Value::String(id)) if valid_id(id) => id.clone(),
        _ => return Err("invalid agent_instance_id".into()),
    };
    let seq = match object.get("source_seq").and_then(safe_integer) {
        Some(n) if n > 0 => n,
        _ => return Err("invalid source_seq".into()),
    };
    let at = object.get("occurred_at").and_then(valid_time).ok_or_else(|| "invalid occurred_at".to_string())?;
    let kind = object
        .get("kind")
        .and_then(Value::as_str)
        .and_then(Kind::parse)
        .ok_or_else(|| "unsupported event kind".to_string())?;
    let event_id = match object.get("event_id") {
        Some(Value::String(id)) if valid_id(id) => id.clone(),
        _ => return Err("invalid event_id".into()),
    };
    let payload = match object.remove("payload") {
        Some(Value::Object(payload)) => payload,
        _ => return Err("payload must be an object".into()),
    };
    if let Some(claimed) = payload.get("agent_instance_id")
        && truthy(claimed)
        && claimed.as_str() != Some(agent.as_str())
    {
        return Err("payload/envelope identity mismatch".into());
    }
    let ms = millis(&at);
    let at = Text::from(at);
    Ok(Event { event_id, agent, seq, kind, at, ms, payload, print: 0, origin: (0, 0) })
}

pub fn parse_line(line: &str) -> Result<Event, String> {
    use std::hash::{Hash, Hasher};
    let value: Value = serde_json::from_str(line).map_err(|e| format!("SyntaxError: {e}"))?;
    let mut event = validate(value)?;
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    line.hash(&mut hash);
    event.print = hash.finish();
    Ok(event)
}

/// JavaScript truthiness, for the few rules that were written with it.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn times_normalize_to_millisecond_utc() {
        assert_eq!(valid_time(&json!("2026-12-16T04:54:39.5+01:00")).unwrap(), "2026-12-16T03:54:39.500Z");
        assert_eq!(valid_time(&json!(1_700_000_000)).unwrap(), "2023-11-14T22:13:20.000Z");
        assert_eq!(valid_time(&json!(1_700_000_000_123i64)).unwrap(), "2023-11-14T22:13:20.123Z");
        assert!(valid_time(&json!("never")).is_none());
        assert!(valid_time(&json!(null)).is_none());
    }

    #[test]
    fn ids_follow_the_shared_grammar() {
        assert!(valid_id("a9692cec-9d94-4862-a8fb-63005079117f"));
        assert!(valid_id("emacs-control-123-456"));
        assert!(!valid_id("-leading"));
        assert!(!valid_id("has space"));
        assert!(!valid_id(&"a".repeat(129)));
    }

    #[test]
    fn envelope_errors_name_the_field() {
        let good = json!({"schema_version":1,"event_id":"e1","agent_instance_id":"a","source_seq":1,
            "occurred_at":"2026-01-01T00:00:00Z","kind":"heartbeat","payload":{}});
        assert!(validate(good.clone()).is_ok());
        let mut bad = good.clone();
        bad["kind"] = json!("nope");
        assert_eq!(validate(bad).unwrap_err(), "unsupported event kind");
        let mut bad = good.clone();
        bad["source_seq"] = json!(0);
        assert_eq!(validate(bad).unwrap_err(), "invalid source_seq");
        let mut bad = good;
        bad["payload"] = json!({"agent_instance_id":"other"});
        assert_eq!(validate(bad).unwrap_err(), "payload/envelope identity mismatch");
    }
}
