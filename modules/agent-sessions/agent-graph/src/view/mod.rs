//! The graph window.

mod app;
mod canvas;
mod history;
pub mod model;
mod physics;
mod theme;

use std::io::BufRead;
use std::path::PathBuf;

/// Open the window on the outboxes under ROOT.  With CONTROLLED, commands
/// arrive one per line on stdin (`raise`, `quit`, `screenshot PATH` to write
/// the window as a PPM image), and stdin closing, which
/// is what happens when the Emacs that started the window goes away, closes
/// it.
pub fn run(root: PathBuf, controlled: bool) -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Agent graph")
            .with_app_id("agent-graph")
            .with_inner_size([1400.0, 900.0])
            .with_min_inner_size([640.0, 420.0]),
        ..Default::default()
    };
    eframe::run_native(
        "Agent graph",
        options,
        Box::new(move |cc| {
            let ctx = cc.egui_ctx.clone();
            let wake = ctx.clone();
            let shared = crate::live::start(root, move || wake.request_repaint());
            let wake = ctx.clone();
            let history = history::History::start(shared.clone(), move || wake.request_repaint());
            if controlled {
                listen(ctx);
            }
            Ok(Box::new(app::App::new(shared, history)))
        }),
    )
}

fn listen(ctx: egui::Context) {
    std::thread::Builder::new()
        .name("agent-graph-stdin".into())
        .spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let line = line.trim();
                if let Some(path) = line.strip_prefix("screenshot ") {
                    let path = PathBuf::from(path.trim());
                    ctx.request_screenshot(move |image| {
                        if let Err(error) = write_ppm(&path, &image) {
                            eprintln!("agent-graph: screenshot {}: {error}", path.display());
                        }
                    });
                    continue;
                }
                match line {
                    "raise" => {
                        ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
                        ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
                        ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
                    }
                    "quit" => break,
                    _ => {}
                }
            }
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
        })
        .expect("start the stdin thread");
}

fn write_ppm(path: &std::path::Path, image: &egui::ColorImage) -> std::io::Result<()> {
    use std::io::Write;
    let mut out = std::io::BufWriter::new(std::fs::File::create(path)?);
    write!(out, "P6\n{} {}\n255\n", image.width(), image.height())?;
    for pixel in image.pixels() {
        out.write_all(&[pixel.r(), pixel.g(), pixel.b()])?;
    }
    out.flush()
}
