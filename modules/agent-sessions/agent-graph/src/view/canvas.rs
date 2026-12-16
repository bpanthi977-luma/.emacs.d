//! The graph: nodes, groups and edges painted straight from the layout each
//! frame, with picking, dragging, panning and zooming.

use super::model::{DrawEdge, GROUP_STEP, Item, Model, status_summary};
use super::physics::{DRAG_ALPHA, Sim};
use super::theme::Theme;
use egui::{Align2, Color32, CursorIcon, FontId, Pos2, Rect, Sense, Shape, Stroke, Vec2};
use std::collections::HashMap;

const AGENT_RADIUS: f64 = 21.0;
/// Zoomed far out the layout is a map, not a reading surface: names would
/// only overprint each other, so they wait until the graph is zoomed in.
const READABLE_ZOOM: f32 = 0.5;

pub enum Pick {
    Agent(String),
    Group(String),
    Edge(String),
}

/// What the user did on the canvas this frame.
pub enum Action {
    Select(Pick),
    OpenGroup(String),
}

enum Pointer {
    Node { id: String, group: Option<String>, start: Pos2, moved: bool },
    Pan { last: Pos2, start: Pos2, edge: Option<String> },
}

pub struct Canvas {
    pub sim: Sim,
    pub zoom: f32,
    /// Screen offset of the world origin from the canvas's top-left corner.
    pub pan: Vec2,
    pub fit_pending: bool,
    pointer: Option<Pointer>,
    radii: HashMap<String, f64>,
    size: Vec2,
}

impl Default for Canvas {
    fn default() -> Canvas {
        Canvas {
            sim: Sim::default(),
            zoom: 1.0,
            pan: Vec2::ZERO,
            fit_pending: true,
            pointer: None,
            radii: HashMap::new(),
            size: Vec2::new(800.0, 600.0),
        }
    }
}

pub fn group_radius(members: usize) -> f64 {
    (24.0 + (members as f64).log2() * 2.5).min(40.0)
}

pub fn short(value: &str, length: usize) -> String {
    let value = if value.is_empty() { "unknown" } else { value };
    if value.chars().count() > length {
        format!("{}…", value.chars().take(length - 1).collect::<String>())
    } else {
        value.to_string()
    }
}

pub fn group_label(parent: Option<&str>, names: &dyn Fn(&str) -> String) -> String {
    match parent {
        Some(parent) => format!("children of {}", short(&names(parent), 16)),
        None => "top-level agents".into(),
    }
}

struct Geometry {
    points: Vec<Pos2>,
    label: Pos2,
}

impl Canvas {
    pub fn sync(&mut self, model: &Model) {
        self.radii.clear();
        for item in &model.items {
            let radius = match item {
                Item::Group { members, .. } => group_radius(members.len()),
                _ => AGENT_RADIUS,
            };
            self.radii.insert(item.id().to_string(), radius);
        }
        self.sim.sync(&model.items, &model.relations);
    }

    fn to_screen(&self, rect: Rect, x: f64, y: f64) -> Pos2 {
        rect.min + self.pan + Vec2::new(x as f32, y as f32) * self.zoom
    }
    fn to_world(&self, rect: Rect, p: Pos2) -> (f64, f64) {
        let v = (p - rect.min - self.pan) / self.zoom;
        (v.x as f64, v.y as f64)
    }

    pub fn fit(&mut self) {
        let Some((min_x, min_y, max_x, max_y)) = self.sim.bounds() else { return };
        let (min_x, min_y, max_x, max_y) = (min_x - 100.0, min_y - 100.0, max_x + 100.0, max_y + 100.0);
        let (w, h) = (self.size.x as f64, self.size.y as f64);
        let zoom = (w / (max_x - min_x)).min(h / (max_y - min_y)).clamp(0.02, 1.3);
        self.zoom = zoom as f32;
        self.pan = Vec2::new(
            ((w - zoom * (max_x - min_x)) / 2.0 - zoom * min_x) as f32,
            ((h - zoom * (max_y - min_y)) / 2.0 - zoom * min_y) as f32,
        );
    }

    /// Zoom to NEXT keeping the screen point AT (relative to the canvas) still.
    pub fn zoom_at(&mut self, next: f32, at: Option<Vec2>) {
        let at = at.unwrap_or(self.size / 2.0);
        let old = self.zoom;
        self.zoom = next.clamp(0.02, 8.0);
        self.pan = at - (at - self.pan) * (self.zoom / old);
    }

    fn edge_geometry(&self, edge: &DrawEdge) -> Option<Geometry> {
        let (a, b) = (self.sim.get(&edge.from)?, self.sim.get(&edge.to)?);
        let (dx, dy) = (b.x - a.x, b.y - a.y);
        let length = dx.hypot(dy).max(1.0);
        let ra = self.radii.get(&edge.from).copied().unwrap_or(AGENT_RADIUS) + 3.0;
        let rb = self.radii.get(&edge.to).copied().unwrap_or(AGENT_RADIUS) + 4.0;
        let start = (a.x + dx / length * ra, a.y + dy / length * ra);
        let end = (b.x - dx / length * rb, b.y - dy / length * rb);
        let bow = match edge.kind {
            "message" => -45.0,
            "supervision" => 35.0,
            _ => 0.0,
        };
        let world: Vec<(f64, f64)> = if bow == 0.0 {
            vec![start, end]
        } else {
            let control = ((start.0 + end.0) / 2.0 - dy / length * bow, (start.1 + end.1) / 2.0 + dx / length * bow);
            (0..=16)
                .map(|i| {
                    let t = i as f64 / 16.0;
                    let u = 1.0 - t;
                    (
                        u * u * start.0 + 2.0 * u * t * control.0 + t * t * end.0,
                        u * u * start.1 + 2.0 * u * t * control.1 + t * t * end.1,
                    )
                })
                .collect()
        };
        let label = ((a.x + b.x) / 2.0 + 8.0, (a.y + b.y) / 2.0 - 12.0);
        Some(Geometry {
            points: world.into_iter().map(|(x, y)| Pos2::new(x as f32, y as f32)).collect(),
            label: Pos2::new(label.0 as f32, label.1 as f32),
        })
    }

    fn pick_item<'a>(&self, model: &'a Model, rect: Rect, at: Pos2) -> Option<&'a Item> {
        let (x, y) = self.to_world(rect, at);
        model.items.iter().rev().find(|item| {
            let id = item.id();
            let r = self.radii.get(id).copied().unwrap_or(AGENT_RADIUS) + 2.0;
            self.sim.get(id).is_some_and(|b| (b.x - x).hypot(b.y - y) <= r)
        })
    }

    fn pick_edge(&self, edges: &[&DrawEdge], rect: Rect, at: Pos2) -> Option<String> {
        let (x, y) = self.to_world(rect, at);
        let p = Pos2::new(x as f32, y as f32);
        let reach = 6.0 / self.zoom;
        edges
            .iter()
            .filter_map(|e| {
                let g = self.edge_geometry(e)?;
                let d = g.points.windows(2).map(|w| distance_to_segment(p, w[0], w[1])).fold(f32::INFINITY, f32::min);
                (d <= reach).then(|| (d, e.key.clone()))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0))
            .map(|(_, key)| key)
    }

    /// Draw MODEL and handle the pointer; returns what the user picked.
    #[allow(clippy::too_many_arguments)]
    pub fn show(
        &mut self,
        ui: &mut egui::Ui,
        model: &Model,
        show_all: bool,
        selected: Option<&str>,
        selected_edge: Option<&str>,
        selected_group: Option<&str>,
        names: &dyn Fn(&str) -> String,
        theme: &Theme,
    ) -> Option<Action> {
        let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click_and_drag());
        let rect = response.rect;
        self.size = rect.size();
        painter.rect_filled(rect, 6.0, theme.surface);
        let painter = painter.with_clip_rect(rect);
        if self.fit_pending && !self.sim.is_empty() {
            self.fit();
            self.fit_pending = false;
        }
        let edges: Vec<&DrawEdge> =
            model.edges.iter().filter(|e| show_all || matches!(e.kind, "spawn" | "child_inferred")).collect();

        // Pointer.
        let mut action = None;
        let (pressed, down, released, pointer_pos, scroll, pinch) = ui.input(|i| {
            (
                i.pointer.primary_pressed(),
                i.pointer.primary_down(),
                i.pointer.primary_released(),
                i.pointer.interact_pos().or(i.pointer.hover_pos()),
                i.smooth_scroll_delta.y,
                i.zoom_delta(),
            )
        });
        if pressed
            && response.hovered()
            && let Some(at) = pointer_pos
        {
            if let Some(item) = self.pick_item(model, rect, at) {
                let (pick, group) = match item {
                    Item::Agent { agent, .. } => (Pick::Agent(agent.id.clone()), None),
                    Item::Group { key, .. } => (Pick::Group(key.clone()), Some(key.clone())),
                };
                action = Some(Action::Select(pick));
                self.pointer = Some(Pointer::Node { id: item.id().to_string(), group, start: at, moved: false });
            } else {
                let edge = self.pick_edge(&edges, rect, at);
                self.pointer = Some(Pointer::Pan { last: at, start: at, edge });
            }
        }
        if down && let Some(at) = pointer_pos {
            let world = self.to_world(rect, at);
            match &mut self.pointer {
                Some(Pointer::Node { id, start, moved, .. }) => {
                    if (at - *start).length() > 3.0 {
                        *moved = true;
                    }
                    if *moved {
                        // Pinned to the pointer; the reheated layout moves
                        // its neighbours.
                        let id = id.clone();
                        if let Some(body) = self.sim.get_mut(&id) {
                            body.fixed = Some(world);
                            body.x = world.0;
                            body.y = world.1;
                        }
                        self.sim.alpha_target = DRAG_ALPHA;
                    }
                }
                Some(Pointer::Pan { last, .. }) => {
                    self.pan += at - *last;
                    *last = at;
                }
                None => {}
            }
        }
        if released || (!down && self.pointer.is_some()) {
            match self.pointer.take() {
                Some(Pointer::Node { id, group, moved, .. }) => {
                    if let Some(body) = self.sim.get_mut(&id) {
                        body.fixed = None;
                    }
                    self.sim.alpha_target = 0.0;
                    if let (false, Some(key)) = (moved, group) {
                        action = Some(Action::OpenGroup(key));
                    }
                }
                Some(Pointer::Pan { start, last, edge: Some(edge) }) if (last - start).length() <= 3.0 => {
                    action = Some(Action::Select(Pick::Edge(edge)));
                }
                _ => {}
            }
        }
        if response.hovered() {
            let factor = (scroll * 0.002).exp() * pinch;
            if (factor - 1.0).abs() > 1e-4 {
                let at = pointer_pos.map(|p| p - rect.min);
                self.zoom_at(self.zoom * factor, at);
            }
        }

        // Physics: one tick per frame while the layout is still moving.
        if self.sim.running() {
            self.sim.tick();
            ui.ctx().request_repaint();
        }

        // Edges.
        let readable = self.zoom >= READABLE_ZOOM;
        let hovered_edge = match (&self.pointer, pointer_pos) {
            (None, Some(at)) if response.hovered() => self.pick_edge(&edges, rect, at),
            _ => None,
        };
        for edge in &edges {
            let Some(g) = self.edge_geometry(edge) else { continue };
            let points: Vec<Pos2> = g.points.iter().map(|p| self.to_screen(rect, p.x as f64, p.y as f64)).collect();
            let color = theme.edge(edge.kind);
            let emphasis = selected_edge == Some(edge.key.as_str()) || hovered_edge.as_deref() == Some(&edge.key);
            let width = if emphasis { 3.0 } else { 1.8 } * self.zoom.clamp(0.4, 1.5);
            let stroke = Stroke::new(width, color);
            let dash = match edge.kind {
                "message" => Some((5.0, 3.0)),
                "supervision" => Some((8.0, 3.0)),
                "child_inferred" => Some((2.0, 5.0)),
                _ => None,
            };
            match dash {
                Some((on, off)) => painter.extend(Shape::dashed_line(
                    &points,
                    stroke,
                    on * self.zoom.max(0.3),
                    off * self.zoom.max(0.3),
                )),
                None => {
                    painter.add(Shape::line(points.clone(), stroke));
                }
            }
            if let [.., before, tip] = points[..] {
                let dir = (tip - before).normalized();
                let size = 10.8 * self.zoom.clamp(0.3, 1.5);
                let base = tip - dir * size;
                let side = Vec2::new(-dir.y, dir.x) * size * 0.5;
                painter.add(Shape::convex_polygon(vec![tip, base + side, base - side], color, Stroke::NONE));
            }
            if readable {
                let name = match edge.count {
                    Some(n) => format!("{} ×{n}", edge.kind),
                    None => edge.kind.to_string(),
                };
                let at = self.to_screen(rect, g.label.x as f64, g.label.y as f64);
                outlined(
                    &painter,
                    at,
                    Align2::LEFT_BOTTOM,
                    &name,
                    FontId::monospace(10.0 * self.zoom),
                    theme.muted,
                    theme.surface,
                );
            }
        }

        // Nodes.
        let mut hovered_item = None;
        if let (None, Some(at)) = (&self.pointer, pointer_pos)
            && response.hovered()
        {
            hovered_item = self.pick_item(model, rect, at);
        }
        for item in &model.items {
            let Some(body) = self.sim.get(item.id()) else { continue };
            let center = self.to_screen(rect, body.x, body.y);
            if !rect.expand(60.0 * self.zoom).contains(center) {
                continue;
            }
            let z = self.zoom;
            match item {
                Item::Agent { agent, .. } => {
                    let chosen = selected == Some(agent.id.as_str());
                    let ring = if chosen {
                        Stroke::new(3.0 * z.max(0.5), theme.accent)
                    } else {
                        Stroke::new(1.0, theme.surface)
                    };
                    painter.circle(center, 23.0 * z, theme.surface, ring);
                    let (fill, outline, dashed) = theme.status(&agent.status);
                    painter.circle_filled(center, 21.0 * z, fill);
                    if dashed {
                        painter.extend(dashed_circle(
                            center,
                            21.0 * z,
                            Stroke::new(2.0 * z, outline),
                            3.0 * z,
                            2.0 * z,
                        ));
                    } else {
                        painter.circle_stroke(center, 21.0 * z, Stroke::new(2.0 * z, outline));
                    }
                    if readable {
                        let kind = if agent.runtime_type.is_empty() { "agent" } else { &agent.runtime_type };
                        painter.text(
                            center + Vec2::new(0.0, 4.0 * z) - Vec2::new(0.0, 5.0 * z),
                            Align2::CENTER_CENTER,
                            kind,
                            FontId::monospace(11.0 * z),
                            theme.node_type,
                        );
                        outlined(
                            &painter,
                            center + Vec2::new(0.0, 43.0 * z) - Vec2::new(0.0, 6.0 * z),
                            Align2::CENTER_CENTER,
                            &short(&agent.label, 23),
                            FontId::proportional(12.0 * z),
                            theme.text,
                            theme.surface,
                        );
                        outlined(
                            &painter,
                            center + Vec2::new(0.0, 58.0 * z) - Vec2::new(0.0, 5.0 * z),
                            Align2::CENTER_CENTER,
                            &agent.status,
                            FontId::monospace(10.0 * z),
                            theme.muted,
                            theme.surface,
                        );
                    }
                }
                Item::Group { key, parent, members, descendants, statuses, .. } => {
                    let r = group_radius(members.len()) as f32 * z;
                    let chosen = selected_group == Some(key.as_str());
                    painter.circle(
                        center + Vec2::new(7.0, -6.0) * z,
                        r,
                        theme.group_shadow,
                        Stroke::new(1.5 * z, theme.group_shadow_stroke),
                    );
                    painter.circle(
                        center + Vec2::new(3.5, -3.0) * z,
                        r,
                        theme.group_shadow,
                        Stroke::new(1.5 * z, theme.group_shadow_stroke),
                    );
                    let ring = if chosen {
                        Stroke::new(3.0 * z.max(0.5), theme.accent)
                    } else {
                        Stroke::new(1.0, theme.surface)
                    };
                    painter.circle(center, r + 2.0 * z, theme.surface, ring);
                    let hover = hovered_item.is_some_and(|h| h.id() == item.id());
                    let outline = if hover { theme.accent } else { theme.group_stroke };
                    painter.circle(center, r, theme.group_fill, Stroke::new(2.0 * z, outline));
                    // A group's count is what makes it a group, so it shows at
                    // any zoom.
                    painter.text(
                        center,
                        Align2::CENTER_CENTER,
                        members.len().to_string(),
                        FontId::monospace((13.0 * z).max(9.0)),
                        theme.group_count,
                    );
                    if readable {
                        outlined(
                            &painter,
                            center + Vec2::new(0.0, r + 16.0 * z),
                            Align2::CENTER_CENTER,
                            &group_label(parent.as_deref(), names),
                            FontId::proportional(12.0 * z),
                            theme.text,
                            theme.surface,
                        );
                        let below = if *descendants > 0 { format!(" · +{descendants} below") } else { String::new() };
                        outlined(
                            &painter,
                            center + Vec2::new(0.0, r + 32.0 * z),
                            Align2::CENTER_CENTER,
                            &format!("{}{below}", short(&status_summary(statuses), 30)),
                            FontId::monospace(10.0 * z),
                            theme.muted,
                            theme.surface,
                        );
                    }
                }
            }
        }

        // Hover help.
        if let Some(item) = hovered_item {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            let tip = match item {
                Item::Agent { agent, .. } => {
                    format!("{}\n{}\n{} · {}", agent.label, agent.id, agent.status, agent.runtime_type)
                }
                Item::Group { parent, members, descendants, statuses, .. } => format!(
                    "{} {}{}\n{}\nClick to open {}",
                    members.len(),
                    group_label(parent.as_deref(), names),
                    if *descendants > 0 { format!(" and {descendants} under them") } else { String::new() },
                    status_summary(statuses),
                    members.len().min(GROUP_STEP)
                ),
            };
            response.clone().on_hover_text_at_pointer(tip);
        } else if let Some(key) = hovered_edge.and_then(|k| edges.iter().find(|e| e.key == k).copied()) {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            let name = match key.count {
                Some(n) => format!("{} ×{n}", key.kind),
                None => key.kind.to_string(),
            };
            let tip = format!(
                "{name} · {}\n{} → {}{}",
                key.status,
                key.from,
                key.to,
                key.subject.as_ref().map(|s| format!("\n{s}")).unwrap_or_default()
            );
            response.clone().on_hover_text_at_pointer(tip);
        } else if matches!(self.pointer, Some(Pointer::Pan { .. })) {
            ui.ctx().set_cursor_icon(CursorIcon::Grabbing);
        } else if response.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::Grab);
        }
        if model.items.is_empty() {
            painter.text(
                rect.center(),
                Align2::CENTER_CENTER,
                "No agents match this view. Try “All agents”.",
                FontId::proportional(14.0),
                theme.muted,
            );
        }
        action
    }
}

fn distance_to_segment(p: Pos2, a: Pos2, b: Pos2) -> f32 {
    let ab = b - a;
    let t = ((p - a).dot(ab) / ab.length_sq().max(1e-6)).clamp(0.0, 1.0);
    (p - (a + ab * t)).length()
}

fn dashed_circle(center: Pos2, radius: f32, stroke: Stroke, on: f32, off: f32) -> Vec<Shape> {
    let steps = 48;
    let points: Vec<Pos2> = (0..=steps)
        .map(|i| {
            let a = i as f32 / steps as f32 * std::f32::consts::TAU;
            center + Vec2::new(a.cos(), a.sin()) * radius
        })
        .collect();
    Shape::dashed_line(&points, stroke, on, off)
}

/// Text with a halo in the background colour, so it reads over lines.
fn outlined(painter: &egui::Painter, at: Pos2, align: Align2, text: &str, font: FontId, color: Color32, halo: Color32) {
    for offset in [Vec2::new(-1.0, 0.0), Vec2::new(1.0, 0.0), Vec2::new(0.0, -1.0), Vec2::new(0.0, 1.0)] {
        painter.text(at + offset, align, text, font.clone(), halo);
    }
    painter.text(at, align, text, font, color);
}
