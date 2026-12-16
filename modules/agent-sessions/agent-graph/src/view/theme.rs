//! Colours, light and dark, from the page this view replaced.

use egui::Color32;

pub struct Theme {
    pub surface: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub accent: Color32,
    pub historical: Color32,
    pub tick: Color32,
    pub node_type: Color32,
    pub group_fill: Color32,
    pub group_stroke: Color32,
    pub group_shadow: Color32,
    pub group_shadow_stroke: Color32,
    pub group_count: Color32,
    pub warning: Color32,
    spawn: Color32,
    message: Color32,
    supervision: Color32,
    inferred: Color32,
    dark: bool,
}

fn hex(rgb: u32) -> Color32 {
    Color32::from_rgb((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8)
}

impl Theme {
    pub fn new(dark: bool) -> Theme {
        if dark {
            Theme {
                surface: hex(0x202b24),
                text: hex(0xe1e9e0),
                muted: hex(0xa7b6a9),
                accent: hex(0x86ceef),
                historical: hex(0xe08a4f),
                tick: hex(0x86ceef),
                node_type: hex(0x163a2d),
                group_fill: hex(0x56635b),
                group_stroke: hex(0x93a198),
                group_shadow: hex(0x3d4a42),
                group_shadow_stroke: hex(0x6f7d74),
                group_count: hex(0xeef3ee),
                warning: hex(0xdcb461),
                spawn: hex(0x77bed0),
                message: hex(0xbd94d2),
                supervision: hex(0xdcb461),
                inferred: hex(0xa2b1a7),
                dark,
            }
        } else {
            Theme {
                surface: hex(0xffffff),
                text: hex(0x242a25),
                muted: hex(0x647266),
                accent: hex(0x24678a),
                historical: hex(0xbd5c1d),
                tick: hex(0x24678a),
                node_type: hex(0x163a2d),
                group_fill: hex(0xc9d2cd),
                group_stroke: hex(0x7d8a82),
                group_shadow: hex(0xdfe5e1),
                group_shadow_stroke: hex(0x9aa69f),
                group_count: hex(0x1f2d25),
                warning: hex(0x8d5420),
                spawn: hex(0x377e95),
                message: hex(0x9160b1),
                supervision: hex(0xa77422),
                inferred: hex(0x7a8580),
                dark,
            }
        }
    }

    pub fn edge(&self, kind: &str) -> Color32 {
        match kind {
            "message" => self.message,
            "supervision" => self.supervision,
            "child_inferred" => self.inferred,
            _ => self.spawn,
        }
    }

    /// Fill, outline and whether the outline is dashed (uncertain states).
    pub fn status(&self, status: &str) -> (Color32, Color32, bool) {
        let (fill, stroke, dashed) = match status {
            "running" => (0x5aace2, 0x276e9b, false),
            "idle" => (0x83ce8c, 0x397b46, false),
            "stopped" => (0xb2bbb6, 0x778179, false),
            "stale" | "disconnected" | "unknown" => (0xebcd83, 0x9d722d, true),
            "error" | "aborted" | "launch_failed" => (0xe89185, 0x9a4e41, false),
            _ => (0xa5b1ad, 0x728077, false),
        };
        let (fill, stroke) = (hex(fill), hex(stroke));
        if self.dark {
            let dim = |c: u8| (c as f32 * 0.84) as u8;
            (Color32::from_rgb(dim(fill.r()), dim(fill.g()), dim(fill.b())), stroke, dashed)
        } else {
            (fill, stroke, dashed)
        }
    }
}
