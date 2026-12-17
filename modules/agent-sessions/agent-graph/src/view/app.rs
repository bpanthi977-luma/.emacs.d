//! The window: live topology and historical replay.
//!
//! The model (what is drawn) is rebuilt only when its source changes — a new
//! ingest, a new liveness overlay, a new moment — or when a view setting
//! does; the canvas then only paints it.  Ingestion runs on its own thread;
//! a past moment is read off the replay's versions, so it needs no thread.

use super::canvas::{Action, Canvas, Pick, short};
use super::model::{self, DrawEdge, Filter, GROUP_STEP, Item, Model, Settings, build, status_summary, visible_edges};
use super::theme::Theme;
use crate::event::{Text, parse_time};
use crate::live::Handle;
use crate::liveness::{self, Overlay};
use crate::project::Node;
use crate::store::Stamp;
use chrono::{Local, TimeZone};
use egui::{Align, Layout, RichText, Sense, Stroke, Vec2};
use std::collections::HashMap;
use std::time::Instant;

#[derive(Clone, Copy, PartialEq)]
enum PlayMode {
    /// Step through the graph-changing events, N a second.
    Event,
    /// Run a clock N times faster than real time.
    Time,
}

const EVENT_SPEEDS: [(f64, &str); 6] = [
    (1.0, "1 change/s"),
    (2.0, "2 changes/s"),
    (5.0, "5 changes/s"),
    (10.0, "10 changes/s"),
    (50.0, "50 changes/s"),
    (250.0, "250 changes/s"),
];
const TIME_SPEEDS: [(f64, &str); 5] =
    [(60.0, "1 min/s"), (600.0, "10 min/s"), (3600.0, "1 h/s"), (21600.0, "6 h/s"), (86400.0, "1 day/s")];

struct Play {
    last: Instant,
    carry: f64,
}

#[derive(Clone, Copy, PartialEq)]
enum Source {
    Live(u64),
    /// The store's revision and the moment shown.
    Past(u64, i64),
}

#[derive(Default)]
struct Panels {
    agents: usize,
    relationships: usize,
    events: usize,
    conflicts: usize,
    errors: usize,
    loaded: bool,
    detail: Vec<(&'static str, String)>,
    relations: Vec<(String, String, Option<String>)>,
    activity: Vec<(String, String)>,
    /// Labels of the agents groups are named after.
    names: HashMap<String, String>,
}

#[derive(Default)]
struct Ticks {
    key: (u64, usize),
    bins: Vec<u32>,
    low: i64,
    high: i64,
}

pub struct App {
    shared: Handle,
    settings: Settings,
    show_all: bool,
    model: Model,
    canvas: Canvas,
    built: Option<Source>,
    model_dirty: bool,
    panels_dirty: bool,
    panels: Panels,
    selected_edge: Option<String>,
    selected_group: Option<String>,
    at: Option<i64>,
    caption: Option<String>,
    play: Option<Play>,
    play_mode: PlayMode,
    event_speed: f64,
    time_speed: f64,
    jump: String,
    show_errors: bool,
    ticks: Ticks,
}

fn local(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|t| t.format("%b %-d, %H:%M:%S").to_string())
        .unwrap_or_else(|| "—".into())
}

fn local_input(ms: i64) -> String {
    Local.timestamp_millis_opt(ms).single().map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string()).unwrap_or_default()
}

fn agent_rows(n: &Node, overlay: &Overlay) -> Vec<(&'static str, String)> {
    let live = overlay.get(n.id.as_str());
    let model = n.model.as_ref().and_then(|m| {
        let id = m.get("id")?.as_str()?;
        let provider = m.get("provider").and_then(|p| p.as_str()).unwrap_or("");
        Some(format!("{provider}/{id}"))
    });
    let process = n.process.as_ref().and_then(|p| {
        let pid = p.get("pid")?.as_u64()?;
        Some(match p.get("start_time").and_then(|s| s.as_str()) {
            Some(start) => format!("{pid} · {start}"),
            None => pid.to_string(),
        })
    });
    let text = |t: &Option<Text>| t.as_ref().map(Text::to_string);
    let rows: Vec<(&'static str, Option<String>)> = vec![
        ("Status", Some(model::status(n, overlay).to_string())),
        ("Root trace", text(&n.root_trace_id)),
        ("Parent", Some(text(&n.parent_instance_id).unwrap_or_else(|| "—".into()))),
        ("Spawn", text(&n.spawn_id)),
        ("Runtime", Some(n.runtime_type.to_string())),
        ("Role", Some(n.role.to_string())),
        ("Terminal", text(&n.terminal_id)),
        ("Conversation", text(&n.session_id)),
        ("Working directory", text(&n.cwd)),
        ("Model", model),
        ("Process", process),
        ("Turns", (n.turns > 0).then(|| n.turns.to_string())),
        ("Tool calls", (n.tool_calls > 0).then(|| n.tool_calls.to_string())),
        ("First observed", Some(n.first_seen_at.to_string())),
        ("Last event", Some(n.last_event_at.to_string())),
        ("Heartbeat", text(&n.heartbeat_at)),
        ("Ended", text(&n.exit_reason)),
        ("Liveness evidence", live.and_then(|l| l.evidence.clone())),
    ];
    rows.into_iter().filter_map(|(k, v)| v.map(|v| (k, v))).collect()
}

impl App {
    pub fn new(shared: Handle) -> App {
        App {
            shared,
            settings: Settings::default(),
            show_all: true,
            model: Model::default(),
            canvas: Canvas::default(),
            built: None,
            model_dirty: true,
            panels_dirty: true,
            panels: Panels::default(),
            selected_edge: None,
            selected_group: None,
            at: None,
            caption: None,
            play: None,
            play_mode: PlayMode::Event,
            event_speed: EVENT_SPEEDS[1].0,
            time_speed: TIME_SPEEDS[1].0,
            jump: String::new(),
            show_errors: false,
            ticks: Ticks::default(),
        }
    }

    fn source(&self) -> Option<Source> {
        let revision = self.shared.lock().unwrap().revision;
        Some(match self.at {
            None => Source::Live(revision),
            Some(at) => Source::Past(revision, at),
        })
    }

    /// Rebuild the model and panels when their source or settings changed.
    fn refresh(&mut self) {
        let source = self.source();
        let source_changed = source.is_some() && source != self.built;
        if !(source_changed || self.model_dirty || self.panels_dirty) {
            return;
        }
        let shared = self.shared.lock().unwrap();
        let past;
        let (projection, overlay, upto) = match self.at {
            // The past cannot be probed; it is read against what came after.
            Some(at) => {
                let upto = shared.store.count_until_ms(at);
                let projection = shared.store.live.at(upto);
                past = liveness::past(projection, shared.store.live.now(), &shared.overlay, at);
                (projection, &past, upto)
            }
            None => (shared.store.live.now(), &shared.overlay, shared.store.events.len()),
        };
        if self.settings.selected.as_ref().is_some_and(|id| !projection.nodes.contains_key(id)) {
            self.settings.selected = None;
        }
        if source_changed || self.model_dirty {
            self.model = build(projection, overlay, &self.settings);
            self.canvas.sync(&self.model);
            if self.selected_edge.as_ref().is_some_and(|k| !self.model.edges.iter().any(|e| &e.key == k)) {
                self.selected_edge = None;
            }
            if self.selected_group.as_ref().is_some_and(|k| !self.model.groups.contains_key(k)) {
                self.selected_group = None;
            }
        }
        let p = projection;
        let mut panels = Panels {
            agents: p.nodes.len(),
            relationships: p.edges.len(),
            events: upto,
            conflicts: p.conflict_count(),
            errors: shared.store.errors.len(),
            loaded: shared.loaded,
            ..Panels::default()
        };
        if let Some(n) = self.settings.selected.as_ref().and_then(|id| p.nodes.get(id)) {
            panels.detail = agent_rows(n, overlay);
        }
        let selected = self.settings.selected.as_deref();
        let edges = visible_edges(&p);
        panels.relations = edges
            .iter()
            .filter(|e| selected.is_none_or(|s| e.from.as_deref() == Some(s) || e.to.as_deref() == Some(s)))
            .rev()
            .take(100)
            .map(|e| {
                (
                    format!("{} · {}", e.kind, e.status),
                    format!("{} → {}", e.from.as_deref().unwrap_or("?"), e.to.as_deref().unwrap_or("?")),
                    e.subject
                        .as_ref()
                        .map(Text::to_string)
                        .or_else(|| e.tool_call_id.as_ref().map(|t| format!("tool {t}"))),
                )
            })
            .collect();
        panels.activity = shared.store.events[upto.saturating_sub(100)..upto]
            .iter()
            .rev()
            .map(|e| (format!("{} · {}", e.kind.name(), e.agent), format!("{} · source sequence {}", e.at(), e.seq)))
            .collect();
        for item in &self.model.items {
            if let Item::Group { parent: Some(parent), .. } = item {
                let label = p
                    .nodes
                    .get(parent)
                    .map(|n| n.label.to_string())
                    .unwrap_or_else(|| parent.chars().take(10).collect());
                panels.names.insert(parent.clone(), label);
            }
        }
        drop(shared);
        self.panels = panels;
        if source.is_some() {
            self.built = source;
        }
        self.model_dirty = false;
        self.panels_dirty = false;
    }

    fn name(&self, id: &str) -> String {
        self.shared
            .lock()
            .unwrap()
            .store
            .live
            .nodes
            .get(id)
            .map(|n| n.label.to_string())
            .unwrap_or_else(|| id.chars().take(10).collect())
    }

    fn describe(&self, event: &Stamp, more: usize) -> String {
        let more = if more > 0 { format!(" (+{more} more)") } else { String::new() };
        format!("{} · {}{more}", event.kind.name(), short(&self.name(&event.subject), 24))
    }

    /// Show the graph as it was at MS.
    fn set_moment(&mut self, ms: i64, caption: Option<String>) {
        self.at = Some(ms);
        self.caption = caption;
        self.jump = local_input(ms);
        self.panels_dirty = true;
    }

    fn go_live(&mut self) {
        self.play = None;
        self.at = None;
        self.caption = None;
        self.jump.clear();
        self.model_dirty = true;
    }

    /// The graph-changing events after (DIRECTION > 0) or before the moment.
    fn neighbour_change(&self, direction: i32) -> Option<Stamp> {
        let shared = self.shared.lock().unwrap();
        let store = &shared.store;
        let latest = store.events.last()?.ms;
        let at = self.at.unwrap_or(if direction > 0 { latest } else { latest + 1 });
        let position = store.changes.partition_point(|&i| store.events[i].ms <= at);
        if direction > 0 {
            store.changes.get(position).map(|&i| store.events[i].clone())
        } else {
            let before = store.changes.partition_point(|&i| store.events[i].ms < at);
            before.checked_sub(1).map(|p| store.events[store.changes[p]].clone())
        }
    }

    fn step(&mut self, direction: i32) {
        self.play = None;
        match self.neighbour_change(direction) {
            Some(event) => {
                let caption = self.describe(&event, 0);
                self.set_moment(event.ms, Some(caption));
            }
            None => self.caption = Some(if direction > 0 { "No later event" } else { "No earlier event" }.into()),
        }
    }

    fn toggle_play(&mut self) {
        if self.play.take().is_some() {
            return;
        }
        let (earliest, latest) = {
            let shared = self.shared.lock().unwrap();
            match (shared.store.events.first(), shared.store.events.last()) {
                (Some(a), Some(b)) => (a.ms, b.ms),
                _ => return,
            }
        };
        // Playing from the live graph replays from the start.
        if self.at.is_none_or(|at| at >= latest) {
            self.set_moment(earliest - 1, None);
        }
        self.play = Some(Play { last: Instant::now(), carry: 0.0 });
    }

    fn advance_play(&mut self, ctx: &egui::Context) {
        let Some(play) = &mut self.play else { return };
        let now = Instant::now();
        let elapsed = now.duration_since(play.last).as_secs_f64();
        play.last = now;
        ctx.request_repaint();
        match self.play_mode {
            PlayMode::Event => {
                play.carry += elapsed * self.event_speed;
                let take = play.carry.floor() as usize;
                if take == 0 {
                    return;
                }
                play.carry -= take as f64;
                let found = {
                    let shared = self.shared.lock().unwrap();
                    let store = &shared.store;
                    let at = self.at.unwrap_or(i64::MIN);
                    let position = store.changes.partition_point(|&i| store.events[i].ms <= at);
                    let last = (position + take - 1).min(store.changes.len().saturating_sub(1));
                    (position < store.changes.len())
                        .then(|| (store.events[store.changes[last]].clone(), last + 1 - position))
                };
                match found {
                    Some((event, taken)) => {
                        let caption = self.describe(&event, taken - 1);
                        self.set_moment(event.ms, Some(caption));
                    }
                    None => self.play = None,
                }
            }
            PlayMode::Time => {
                let latest = self.shared.lock().unwrap().store.events.last().map_or(0, |e| e.ms);
                let clock = (self.at.unwrap_or(latest) as f64 + elapsed * 1000.0 * self.time_speed) as i64;
                self.set_moment(clock.min(latest), None);
                if clock >= latest {
                    self.play = None;
                }
            }
        }
    }

    fn header(&mut self, ui: &mut egui::Ui, theme: &Theme) {
        ui.horizontal(|ui| {
            ui.heading("Agent graph");
            ui.label(RichText::new("Live topology and historical replay").small().color(theme.muted));
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let problems = self.panels.errors + self.panels.conflicts;
                if problems > 0
                    && ui
                        .link(RichText::new(format!("{problems} problems")).color(theme.warning))
                        .on_hover_text("Lines the outboxes could not use, and identity conflicts")
                        .clicked()
                {
                    self.show_errors = !self.show_errors;
                }
                let p = &self.panels;
                if p.loaded {
                    ui.label(format!("{} agents · {} relationships · {} events", p.agents, p.relationships, p.events));
                } else {
                    ui.spinner();
                    ui.label("Reading outboxes…");
                }
            });
        });
        if self.panels.conflicts > 0 {
            ui.label(
                RichText::new(format!(
                    "{} identity conflicts retained as evidence, not merged.",
                    self.panels.conflicts
                ))
                .small()
                .color(theme.warning),
            );
        }
    }

    fn timeline(&mut self, ui: &mut egui::Ui, theme: &Theme) {
        ui.horizontal(|ui| {
            if ui.button("⏮").on_hover_text("Previous change").clicked() {
                self.step(-1);
            }
            if ui.button(if self.play.is_some() { "⏸ Pause" } else { "▶ Play" }).clicked() {
                self.toggle_play();
            }
            if ui.button("⏭").on_hover_text("Next change").clicked() {
                self.step(1);
            }
            egui::ComboBox::from_id_salt("play-mode")
                .selected_text(match self.play_mode {
                    PlayMode::Event => "One change at a time",
                    PlayMode::Time => "Accelerated time",
                })
                .show_ui(ui, |ui| {
                    ui.selectable_value(&mut self.play_mode, PlayMode::Event, "One change at a time");
                    ui.selectable_value(&mut self.play_mode, PlayMode::Time, "Accelerated time");
                });
            let (speeds, speed): (&[(f64, &str)], &mut f64) = match self.play_mode {
                PlayMode::Event => (&EVENT_SPEEDS, &mut self.event_speed),
                PlayMode::Time => (&TIME_SPEEDS, &mut self.time_speed),
            };
            let current = speeds.iter().find(|(v, _)| v == speed).map_or("", |(_, l)| l);
            egui::ComboBox::from_id_salt("play-speed").selected_text(current).show_ui(ui, |ui| {
                for (value, label) in speeds {
                    ui.selectable_value(speed, *value, *label);
                }
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let (mode, color) = if self.play.is_some() {
                    ("PLAYING", theme.historical)
                } else if self.at.is_some() {
                    ("HISTORICAL", theme.historical)
                } else {
                    ("LIVE", theme.muted)
                };
                ui.label(RichText::new(mode).monospace().small().color(color));
                if ui.button("Current").clicked() {
                    self.go_live();
                }
                let edit = ui.add(
                    egui::TextEdit::singleline(&mut self.jump).hint_text("YYYY-MM-DD HH:MM:SS").desired_width(150.0),
                );
                if edit.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                    self.jump_to();
                }
                ui.label(RichText::new("Go to").color(theme.muted));
            });
        });
        self.scrubber(ui, theme);
    }

    fn jump_to(&mut self) {
        let Some(time) = parse_time(self.jump.trim()) else {
            self.caption = Some(format!("Not a time: {}", self.jump.trim()));
            return;
        };
        let ms = time.timestamp_millis();
        let (earliest, latest) = {
            let shared = self.shared.lock().unwrap();
            (shared.store.events.first().map(|e| e.ms), shared.store.events.last().map(|e| e.ms))
        };
        self.play = None;
        match (earliest, latest) {
            (_, Some(latest)) if ms >= latest => self.go_live(),
            (Some(earliest), _) => self.set_moment(ms.max(earliest), None),
            _ => {}
        }
    }

    /// The history as a histogram of graph changes, and the moment shown.
    fn scrubber(&mut self, ui: &mut egui::Ui, theme: &Theme) {
        let width = ui.available_width();
        let (response, painter) = ui.allocate_painter(Vec2::new(width, 34.0), Sense::click_and_drag());
        let rect = response.rect.shrink2(Vec2::new(8.0, 2.0));
        let bins = ((rect.width() / 3.0) as usize).clamp(40, 1000);
        {
            let shared = self.shared.lock().unwrap();
            let store = &shared.store;
            let key = (store.revision, bins);
            if self.ticks.key != key {
                let (low, high) = match (store.events.first(), store.events.last()) {
                    (Some(a), Some(b)) => (a.ms, b.ms.max(a.ms + 1)),
                    _ => (0, 1),
                };
                let mut counts = vec![0u32; bins];
                let span = (high - low).max(1) as f64;
                for &i in &store.changes {
                    let slot = (((store.events[i].ms - low) as f64 / span) * bins as f64) as usize;
                    counts[slot.min(bins - 1)] += 1;
                }
                self.ticks = Ticks { key, bins: counts, low, high };
            }
        }
        let (low, high) = (self.ticks.low, self.ticks.high);
        let t = &self.ticks;
        painter.rect_filled(response.rect, 4.0, theme.surface);
        let top = t.bins.iter().copied().max().unwrap_or(0).max(1) as f32;
        let bar = rect.width() / t.bins.len().max(1) as f32;
        let span = (t.high - t.low).max(1) as f32;
        let cursor_x = self.at.map(|at| rect.left() + (at - t.low) as f32 / span * rect.width());
        for (i, &count) in t.bins.iter().enumerate() {
            if count == 0 {
                continue;
            }
            // Square-root height: one quiet change stays visible beside a burst.
            let h = (0.15 + 0.85 * (count as f32 / top).sqrt()) * rect.height();
            let x = rect.left() + i as f32 * bar;
            let future = cursor_x.is_some_and(|c| x > c);
            let color = theme.tick.gamma_multiply(if future { 0.22 } else { 0.55 });
            painter.rect_filled(
                egui::Rect::from_min_size(egui::pos2(x + bar * 0.1, rect.bottom() - h), Vec2::new(bar * 0.8, h)),
                0.0,
                color,
            );
        }
        if let Some(x) = cursor_x {
            painter.line_segment(
                [egui::pos2(x, rect.top()), egui::pos2(x, rect.bottom())],
                Stroke::new(2.0, theme.historical),
            );
        }
        if let Some(pos) = response.interact_pointer_pos().filter(|_| response.is_pointer_button_down_on()) {
            let fraction = ((pos.x - rect.left()) / rect.width()).clamp(0.0, 1.0) as f64;
            let ms = low + (fraction * (high - low) as f64) as i64;
            self.play = None;
            if fraction >= 1.0 {
                self.go_live();
            } else {
                self.set_moment(ms, None);
            }
        }
        if high > 1 {
            ui.horizontal(|ui| {
                ui.label(RichText::new(local(low)).monospace().small().color(theme.muted));
                let middle = match (self.at, &self.caption) {
                    (Some(at), Some(c)) => format!("Replay at {} · {c}", local(at)),
                    (Some(at), None) => format!("Replay at {}", local(at)),
                    (None, Some(c)) => c.clone(),
                    (None, None) => format!("{} → {}", local(low), local(high)),
                };
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.label(RichText::new(local(high)).monospace().small().color(theme.muted));
                    ui.centered_and_justified(|ui| ui.label(RichText::new(middle).monospace().small()));
                });
            });
        }
    }

    fn toolbar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.label("Show");
            let before = self.settings.filter;
            let filter = self.settings.filter.get_or_insert(Filter::Running);
            egui::ComboBox::from_id_salt("filter")
                .selected_text(match filter {
                    Filter::Running => "Running & idle, with their parents",
                    Filter::Connected => "Connected & active agents",
                    Filter::All => "All agents",
                })
                .show_ui(ui, |ui| {
                    ui.selectable_value(filter, Filter::Running, "Running & idle, with their parents");
                    ui.selectable_value(filter, Filter::Connected, "Connected & active agents");
                    ui.selectable_value(filter, Filter::All, "All agents");
                });
            if self.settings.filter != before && before.is_some() {
                self.model_dirty = true;
                self.canvas.fit_pending = true;
            }
            let search = ui.add(
                egui::TextEdit::singleline(&mut self.settings.search)
                    .hint_text("Find agent or id…")
                    .desired_width(180.0),
            );
            if search.changed() {
                self.model_dirty = true;
                self.canvas.fit_pending = true;
            }
            ui.checkbox(&mut self.show_all, "All relationships");
            if ui.button("−").on_hover_text("Zoom out").clicked() {
                self.canvas.zoom_at(self.canvas.zoom / 1.3, None);
            }
            if ui.button("+").on_hover_text("Zoom in").clicked() {
                self.canvas.zoom_at(self.canvas.zoom * 1.3, None);
            }
            if ui.button("Fit").clicked() {
                self.canvas.fit();
            }
            if ui.button("Collapse groups").on_hover_text("Fold every opened group back").clicked() {
                self.settings.expanded.clear();
                self.model_dirty = true;
            }
        });
    }

    fn legend(&self, ui: &mut egui::Ui, theme: &Theme) {
        let p = &self.panels;
        let agents = self.model.items.iter().filter(|i| matches!(i, Item::Agent { .. })).count();
        let groups = self.model.items.len() - agents;
        let drawn =
            self.model.edges.iter().filter(|e| self.show_all || matches!(e.kind, "spawn" | "child_inferred")).count();
        ui.label(
            RichText::new(format!(
                "{agents} agents{} shown of {} · {drawn} relationships drawn.",
                if groups > 0 {
                    format!(" and {groups} groups standing for {} more", self.model.hidden)
                } else {
                    String::new()
                },
                p.agents
            ))
            .small()
            .color(theme.muted),
        );
        ui.horizontal_wrapped(|ui| {
            for (kind, name) in [
                ("spawn", "Spawn / child"),
                ("supervision", "Supervision"),
                ("message", "Communication"),
                ("child_inferred", "Inferred process ancestry"),
            ] {
                let (rect, _) = ui.allocate_exact_size(Vec2::new(20.0, 10.0), Sense::hover());
                ui.painter()
                    .line_segment([rect.left_center(), rect.right_center()], Stroke::new(2.0, theme.edge(kind)));
                ui.label(RichText::new(name).small().color(theme.muted));
            }
            let (rect, _) = ui.allocate_exact_size(Vec2::new(12.0, 12.0), Sense::hover());
            ui.painter().circle(rect.center(), 5.0, theme.group_fill, Stroke::new(2.0, theme.group_stroke));
            ui.label(RichText::new("Group of inactive agents (click to open)").small().color(theme.muted));
        });
    }

    fn open_group(&mut self, key: &str, count: usize) {
        *self.settings.expanded.entry(key.to_string()).or_default() += count;
        self.selected_group = Some(key.to_string());
        self.model_dirty = true;
    }

    fn fold_group(&mut self, key: &str) {
        self.settings.expanded.remove(key);
        let selected_in_group = self.settings.selected.as_ref().is_some_and(|id| {
            self.model
                .items
                .iter()
                .any(|i| matches!(i, Item::Agent { agent, group: Some(g), .. } if &agent.id == id && g == key))
        });
        if selected_in_group {
            self.settings.selected = None;
        }
        self.selected_group = Some(key.to_string());
        self.model_dirty = true;
    }

    fn side(&mut self, ui: &mut egui::Ui, theme: &Theme) {
        egui::ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
            let selected_edge: Option<DrawEdge> =
                self.selected_edge.as_ref().and_then(|k| self.model.edges.iter().find(|e| &e.key == k).cloned());
            if let Some(key) = self.selected_group.clone() {
                self.group_detail(ui, &key, theme);
            } else if let Some(edge) = selected_edge {
                ui.heading(match edge.count {
                    Some(n) => format!("{n} {} relationships", edge.kind),
                    None => format!("{} relationship", edge.kind),
                });
                let mut rows = vec![("Kind", edge.kind.to_string())];
                if let Some(n) = edge.count {
                    rows.push(("Count", n.to_string()));
                } else {
                    rows.push(("Status", edge.status.to_string()));
                }
                rows.push(("From", edge.from.clone()));
                rows.push(("To", edge.to.clone()));
                rows.extend(edge.tool_call_id.as_ref().map(|t| ("Tool call", t.to_string())));
                rows.extend(edge.subject.as_ref().map(|s| ("Subject", s.to_string())));
                rows.push(("First observed", edge.first_at.to_string()));
                rows.push(("Last observed", edge.last_at.to_string()));
                details(ui, &rows, theme);
            } else if self.settings.selected.is_some() && !self.panels.detail.is_empty() {
                let label = self
                    .settings
                    .selected
                    .as_ref()
                    .and_then(|id| self.model.items.iter().find(|i| i.id() == id))
                    .and_then(|i| match i {
                        Item::Agent { agent, .. } => Some(agent.label.clone()),
                        _ => None,
                    })
                    .unwrap_or_else(|| self.settings.selected.clone().unwrap_or_default());
                ui.heading(format!("Agent: {label}"));
                let rows = self.panels.detail.clone();
                details(ui, &rows, theme);
                let group = self.settings.selected.as_ref().and_then(|id| {
                    self.model.items.iter().find_map(|i| match i {
                        Item::Agent { agent, group: Some(g), .. } if &agent.id == id => Some(g.clone()),
                        _ => None,
                    })
                });
                if let Some(group) = group
                    && ui.button("Fold this group back").clicked()
                {
                    self.fold_group(&group);
                }
            } else {
                ui.heading("Selection details");
                ui.label(RichText::new("Select a node or an edge.").color(theme.muted));
            }
            ui.separator();
            ui.heading("Relationship details");
            if self.panels.relations.is_empty() {
                ui.label(
                    RichText::new(if self.settings.selected.is_some() {
                        "No separate relationship recorded for this agent."
                    } else {
                        "Lines show spawning, supervision, communication, and separately inferred process ancestry."
                    })
                    .small()
                    .color(theme.muted),
                );
            }
            for (kind, ends, note) in &self.panels.relations {
                ui.label(RichText::new(kind).monospace().small().color(theme.accent));
                ui.label(RichText::new(ends).small());
                if let Some(note) = note {
                    ui.label(RichText::new(note).small().color(theme.muted));
                }
                ui.add_space(4.0);
            }
            ui.separator();
            egui::CollapsingHeader::new("Event journal (most recent 100)").show(ui, |ui| {
                for (what, when) in &self.panels.activity {
                    ui.label(RichText::new(what).small());
                    ui.label(RichText::new(when).monospace().small().color(theme.muted));
                }
            });
        });
    }

    fn group_detail(&mut self, ui: &mut egui::Ui, key: &str, theme: &Theme) {
        let Some(info) = self.model.groups.get(key).cloned() else {
            ui.heading("Selection details");
            ui.label("This group is no longer in view.");
            return;
        };
        let item = self.model.items.iter().find_map(|i| match i {
            Item::Group { key: k, members, descendants, statuses, .. } if k == key => {
                Some((members.clone(), *descendants, statuses.clone()))
            }
            _ => None,
        });
        let parent = info.parent.as_ref().map(|p| self.panels.names.get(p).cloned().unwrap_or_else(|| p.clone()));
        ui.heading(match &parent {
            Some(name) => format!("Group: {} children of {name}", info.total),
            None => format!("Group: {} top-level agents", info.total),
        });
        let mut rows = vec![("Opened", format!("{} of {}", info.opened, info.total))];
        match &item {
            Some((members, descendants, statuses)) => {
                let below = if *descendants > 0 { format!(" (+{descendants} below them)") } else { String::new() };
                rows.push(("Folded", format!("{}{below}", members.len())));
                rows.push(("Statuses", status_summary(statuses)));
            }
            None => rows.push(("Folded", "none".into())),
        }
        details(ui, &rows, theme);
        ui.horizontal_wrapped(|ui| {
            if let Some((members, ..)) = &item {
                if ui.button(format!("Open {} more", GROUP_STEP.min(members.len()))).clicked() {
                    self.open_group(key, GROUP_STEP);
                }
                if members.len() <= 500 && ui.button("Open all").clicked() {
                    self.open_group(key, members.len());
                }
            }
            if info.opened > 0 && ui.button("Fold back").clicked() {
                self.fold_group(key);
            }
        });
        if let Some((members, ..)) = &item {
            // Picking a member keeps it out of the group, like any selected agent.
            for n in members.iter().take(200) {
                let text = format!("{} · {}", short(&n.label, 28), n.status);
                if ui
                    .link(RichText::new(text).small())
                    .on_hover_text(format!("{}\nlast event {}", n.id, n.last_event_at))
                    .clicked()
                {
                    self.settings.selected = Some(n.id.clone());
                    self.selected_group = None;
                    self.model_dirty = true;
                }
            }
            if members.len() > 200 {
                ui.label(RichText::new(format!("…and {} more", members.len() - 200)).small().color(theme.muted));
            }
        }
    }

    fn errors_window(&mut self, ctx: &egui::Context) {
        let mut open = self.show_errors;
        egui::Window::new("Problems").open(&mut open).default_size([640.0, 360.0]).show(ctx, |ui| {
            let shared = self.shared.lock().unwrap();
            egui::ScrollArea::vertical().show(ui, |ui| {
                let conflicts: Vec<_> = shared.store.live.now().conflicts().collect();
                if !conflicts.is_empty() {
                    ui.strong(format!("Identity conflicts ({}): the first value is kept", conflicts.len()));
                    for c in conflicts.iter().take(500) {
                        ui.label(RichText::new(format!("{} · {}", c.subject, c.field)).monospace().small());
                        ui.label(
                            RichText::new(format!("kept {} · ignored {} (event {})", c.kept, c.ignored, c.event_id))
                                .small(),
                        );
                        ui.add_space(3.0);
                    }
                    ui.separator();
                }
                ui.strong(format!("Ingest errors ({})", shared.store.errors.len()));
                for e in shared.store.errors.iter().rev().take(500) {
                    ui.label(RichText::new(format!("{}:{}", e.file.display(), e.line)).monospace().small());
                    ui.label(RichText::new(&e.error).small());
                    ui.add_space(3.0);
                }
            });
        });
        self.show_errors = open;
    }
}

fn details(ui: &mut egui::Ui, rows: &[(&str, String)], theme: &Theme) {
    egui::Grid::new(ui.next_auto_id()).num_columns(2).spacing([10.0, 4.0]).show(ui, |ui| {
        for (key, value) in rows {
            ui.label(RichText::new(*key).small().color(theme.muted));
            ui.add(egui::Label::new(RichText::new(value).small()).wrap().selectable(true));
            ui.end_row();
        }
    });
}

impl eframe::App for App {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        let theme = Theme::new(ctx.global_style().visuals.dark_mode);
        self.advance_play(&ctx);
        self.refresh();

        egui::Panel::top("header").show(ui, |ui| {
            ui.add_space(4.0);
            self.header(ui, &theme);
            ui.add_space(2.0);
        });
        egui::Panel::top("timeline").show(ui, |ui| {
            ui.add_space(4.0);
            self.timeline(ui, &theme);
            ui.add_space(4.0);
        });
        egui::Panel::right("details").resizable(true).default_size(320.0).show(ui, |ui| {
            ui.add_space(6.0);
            self.side(ui, &theme);
        });
        egui::Panel::bottom("legend").show(ui, |ui| {
            ui.add_space(3.0);
            self.legend(ui, &theme);
            ui.add_space(3.0);
        });
        egui::CentralPanel::default_margins().show(ui, |ui| {
            self.toolbar(ui);
            let names = self.panels.names.clone();
            let name = move |id: &str| names.get(id).cloned().unwrap_or_else(|| id.chars().take(10).collect());
            let action = self.canvas.show(
                ui,
                &self.model,
                self.show_all,
                self.settings.selected.as_deref(),
                self.selected_edge.as_deref(),
                self.selected_group.as_deref(),
                &name,
                &theme,
            );
            match action {
                Some(Action::Select(Pick::Agent(id))) => {
                    self.settings.selected = Some(id);
                    self.selected_edge = None;
                    self.selected_group = None;
                    self.panels_dirty = true;
                }
                Some(Action::Select(Pick::Group(key))) => {
                    self.selected_group = Some(key);
                    self.settings.selected = None;
                    self.selected_edge = None;
                    self.panels_dirty = true;
                }
                Some(Action::Select(Pick::Edge(key))) => {
                    self.selected_edge = Some(key);
                    self.settings.selected = None;
                    self.selected_group = None;
                    self.panels_dirty = true;
                }
                Some(Action::OpenGroup(key)) => self.open_group(&key, GROUP_STEP),
                None => {}
            }
        });
        if self.show_errors {
            self.errors_window(&ctx);
        }
        if ctx.input(|i| i.key_pressed(egui::Key::Escape)) {
            self.settings.selected = None;
            self.selected_edge = None;
            self.selected_group = None;
            self.panels_dirty = true;
        }
    }
}
