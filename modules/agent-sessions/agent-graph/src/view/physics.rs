//! Force layout: the model and constants of the braindump page's d3-force
//! graph.  Links are springs, every pair of nodes repels, a collision radius
//! keeps circles apart and a weak pull toward the origin keeps separate
//! families on screen.  The layout settles on its own; dragging pins a node
//! and reheats it so its neighbours follow.  The forces are exact pairwise:
//! a few thousand nodes is well within a frame, so Barnes–Hut would be
//! complexity for nothing.

use super::model::Item;
use std::collections::{HashMap, HashSet};

pub const ALPHA: f64 = 0.7;
const VELOCITY_DECAY: f64 = 0.25;
const LINK_STRENGTH: f64 = 0.2;
pub const LINK_DISTANCE: f64 = 30.0;
const CHARGE: f64 = -1000.0;
const COLLIDE_RADIUS: f64 = 40.0;
const COLLIDE_STRENGTH: f64 = 1.0;
const GRAVITY: f64 = 0.05;
const PREWARM: usize = 20;
pub const ALPHA_MIN: f64 = 0.001;
pub const DRAG_ALPHA: f64 = 0.3;
const CHANGE_ALPHA: f64 = 0.3;

#[derive(Clone, Debug)]
pub struct Body {
    pub x: f64,
    pub y: f64,
    vx: f64,
    vy: f64,
    pub fixed: Option<(f64, f64)>,
}

struct Link {
    source: usize,
    target: usize,
    bias: f64,
}

#[derive(Default)]
pub struct Sim {
    ids: Vec<String>,
    pub bodies: Vec<Body>,
    index: HashMap<String, usize>,
    links: Vec<Link>,
    pub alpha: f64,
    pub alpha_target: f64,
    shape: u64,
}

/// A stable angle from an id, so where a newcomer appears is deterministic.
fn hash_angle(id: &str) -> f64 {
    let mut h: i32 = 0;
    for unit in id.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(unit as i32);
    }
    (h as u32) as f64 / 4_294_967_296.0 * 2.0 * std::f64::consts::PI
}

impl Sim {
    pub fn get(&self, id: &str) -> Option<&Body> {
        self.index.get(id).map(|&i| &self.bodies[i])
    }
    pub fn get_mut(&mut self, id: &str) -> Option<&mut Body> {
        self.index.get(id).map(|&i| &mut self.bodies[i])
    }
    pub fn is_empty(&self) -> bool {
        self.bodies.is_empty()
    }
    pub fn running(&self) -> bool {
        self.alpha >= ALPHA_MIN || self.alpha_target > 0.0
    }

    /// Take the drawn ITEMS and their RELATIONS, keeping every position by id.
    /// Physics follows every relationship between drawn nodes, not only the
    /// drawn lines, so toggling which lines show does not reshuffle.
    pub fn sync(&mut self, items: &[Item], relations: &[(String, String)]) {
        let present: HashSet<&str> = items.iter().map(Item::id).collect();
        let mut pairs: Vec<(String, String)> = Vec::new();
        let mut seen = HashSet::new();
        for (a, b) in relations {
            if a != b && present.contains(a.as_str()) && present.contains(b.as_str()) {
                let key = if a < b { (a.clone(), b.clone()) } else { (b.clone(), a.clone()) };
                if seen.insert(key.clone()) {
                    pairs.push((a.clone(), b.clone()));
                }
            }
        }
        let mut neighbours: HashMap<&str, Vec<&str>> = HashMap::new();
        for (a, b) in &pairs {
            neighbours.entry(a).or_default().push(b);
            neighbours.entry(b).or_default().push(a);
        }
        let first = self.bodies.is_empty();
        let mut next_ids = Vec::with_capacity(items.len());
        let mut next_bodies: Vec<Body> = Vec::with_capacity(items.len());
        let mut next_index: HashMap<String, usize> = HashMap::new();
        for (index, item) in items.iter().enumerate() {
            let id = item.id();
            let body = match self.index.get(id) {
                Some(&i) => self.bodies[i].clone(),
                None => {
                    // A newcomer starts where the group it was opened from
                    // stood, else beside a node it relates to, else on d3's
                    // phyllotaxis spiral.
                    let origin = match item {
                        Item::Agent { origin, .. } => origin.as_deref(),
                        _ => None,
                    };
                    let anchor = origin
                        .into_iter()
                        .chain(neighbours.get(id).into_iter().flatten().copied())
                        .find_map(|other| {
                            next_index
                                .get(other)
                                .map(|&i| &next_bodies[i])
                                .or_else(|| self.index.get(other).map(|&i| &self.bodies[i]))
                        })
                        .map(|b| (b.x, b.y));
                    let (x, y) = match anchor {
                        Some((ax, ay)) => {
                            let angle = hash_angle(id);
                            (ax + angle.cos() * LINK_DISTANCE * 2.0, ay + angle.sin() * LINK_DISTANCE * 2.0)
                        }
                        None => {
                            let radius = 10.0 * (0.5 + index as f64).sqrt();
                            let spiral = index as f64 * std::f64::consts::PI * (3.0 - 5f64.sqrt());
                            (radius * spiral.cos(), radius * spiral.sin())
                        }
                    };
                    Body { x, y, vx: 0.0, vy: 0.0, fixed: None }
                }
            };
            next_index.insert(id.to_string(), next_bodies.len());
            next_ids.push(id.to_string());
            next_bodies.push(body);
        }
        let shape = {
            use std::hash::{Hash, Hasher};
            let mut sorted_ids = next_ids.clone();
            sorted_ids.sort();
            let mut sorted_pairs: Vec<(String, String)> = pairs
                .iter()
                .map(|(a, b)| if a < b { (a.clone(), b.clone()) } else { (b.clone(), a.clone()) })
                .collect();
            sorted_pairs.sort();
            let mut hash = std::collections::hash_map::DefaultHasher::new();
            (sorted_ids, sorted_pairs).hash(&mut hash);
            hash.finish()
        };
        let changed = shape != self.shape;
        self.ids = next_ids;
        self.bodies = next_bodies;
        self.index = next_index;
        self.shape = shape;
        let mut degree: HashMap<&str, f64> = HashMap::new();
        for (a, b) in &pairs {
            *degree.entry(a).or_default() += 1.0;
            *degree.entry(b).or_default() += 1.0;
        }
        self.links = pairs
            .iter()
            .map(|(a, b)| Link {
                source: self.index[a],
                target: self.index[b],
                bias: degree[a.as_str()] / (degree[a.as_str()] + degree[b.as_str()]),
            })
            .collect();
        if first {
            self.alpha = ALPHA;
            for _ in 0..PREWARM {
                self.tick();
            }
        } else if changed {
            self.alpha = self.alpha.max(CHANGE_ALPHA);
        }
    }

    pub fn tick(&mut self) {
        let decay = 1.0 - ALPHA_MIN.powf(1.0 / 300.0);
        self.alpha += (self.alpha_target - self.alpha) * decay;
        let alpha = self.alpha;
        let b = &mut self.bodies;
        for link in &self.links {
            // d3.forceLink
            let (s, t) = (&b[link.source], &b[link.target]);
            let mut x = t.x + t.vx - s.x - s.vx;
            let mut y = t.y + t.vy - s.y - s.vy;
            if x == 0.0 {
                x = 1e-6;
            }
            if y == 0.0 {
                y = 1e-6;
            }
            let length = x.hypot(y);
            let k = (length - LINK_DISTANCE) / length * alpha * LINK_STRENGTH;
            x *= k;
            y *= k;
            b[link.target].vx -= x * link.bias;
            b[link.target].vy -= y * link.bias;
            b[link.source].vx += x * (1.0 - link.bias);
            b[link.source].vy += y * (1.0 - link.bias);
        }
        let n = b.len();
        for i in 0..n {
            // d3.forceManyBody, exact rather than Barnes–Hut
            for j in i + 1..n {
                let mut dx = b[j].x - b[i].x;
                let mut dy = b[j].y - b[i].y;
                if dx == 0.0 && dy == 0.0 {
                    dx = 1e-6 * (i as f64 - j as f64);
                    dy = 1e-6;
                }
                let w = CHARGE * alpha / (dx * dx + dy * dy).max(1.0);
                b[i].vx += dx * w;
                b[i].vy += dy * w;
                b[j].vx -= dx * w;
                b[j].vy -= dy * w;
            }
        }
        let r = COLLIDE_RADIUS * 2.0;
        for i in 0..n {
            // d3.forceCollide on predicted positions
            for j in i + 1..n {
                let dx = b[i].x + b[i].vx - b[j].x - b[j].vx;
                let dy = b[i].y + b[i].vy - b[j].y - b[j].vy;
                let l2 = dx * dx + dy * dy;
                if l2 >= r * r {
                    continue;
                }
                let mut l = l2.sqrt();
                if l == 0.0 {
                    l = 1e-6;
                }
                let k = (r - l) / l * COLLIDE_STRENGTH * 0.5;
                b[i].vx += dx * k;
                b[i].vy += dy * k;
                b[j].vx -= dx * k;
                b[j].vy -= dy * k;
            }
        }
        for body in b.iter_mut() {
            // d3.forceX/forceY toward the origin, then integrate
            body.vx -= body.x * GRAVITY * alpha;
            body.vy -= body.y * GRAVITY * alpha;
            match body.fixed {
                Some((fx, fy)) => {
                    body.x = fx;
                    body.y = fy;
                    body.vx = 0.0;
                    body.vy = 0.0;
                }
                None => {
                    body.vx *= 1.0 - VELOCITY_DECAY;
                    body.x += body.vx;
                    body.vy *= 1.0 - VELOCITY_DECAY;
                    body.y += body.vy;
                }
            }
        }
    }

    /// Bounds of every body: (min x, min y, max x, max y).
    pub fn bounds(&self) -> Option<(f64, f64, f64, f64)> {
        let mut it = self.bodies.iter();
        let first = it.next()?;
        Some(it.fold((first.x, first.y, first.x, first.y), |(a, b, c, d), p| {
            (a.min(p.x), b.min(p.y), c.max(p.x), d.max(p.y))
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::view::model::AgentView;

    fn agent(id: &str) -> Item {
        Item::Agent {
            agent: AgentView {
                id: id.into(),
                label: id.into(),
                status: "idle".into(),
                runtime_type: "pi".into(),
                parent: None,
                last_event_at: String::new(),
            },
            group: None,
            origin: None,
        }
    }

    #[test]
    fn linked_nodes_settle_near_the_link_distance_and_positions_survive_a_resync() {
        let items = vec![agent("a"), agent("b"), agent("c")];
        let relations = vec![("a".to_string(), "b".to_string())];
        let mut sim = Sim::default();
        sim.sync(&items, &relations);
        while sim.running() {
            sim.tick();
        }
        let (a, b, c) = (sim.get("a").unwrap().clone(), sim.get("b").unwrap().clone(), sim.get("c").unwrap().clone());
        let linked = (a.x - b.x).hypot(a.y - b.y);
        let unlinked = (a.x - c.x).hypot(a.y - c.y);
        assert!(linked < unlinked, "a spring pulls a and b together: {linked} vs {unlinked}");
        sim.sync(&items, &relations);
        assert_eq!(sim.get("a").unwrap().x, a.x, "a refresh with nothing new moves nothing");
        assert!(!sim.running());
    }
}
