//! Geometry in logical pixels, independent of the session's X cursor theme.
use super::{palette, Canvas, Metrics, Rect, Text};
use std::time::Duration;

pub const HOLD: Duration = Duration::from_millis(320);
pub const FADE: Duration = Duration::from_millis(280);

// The distance to the inset kite, dilated with a round 3 px nib.
// Match the root cursor in desktop-linux.
fn distance(x: f32, y: f32) -> f32 {
    let mut d = f32::INFINITY;
    let mut inside = false;
    let mut a = (6.0, 19.0);
    for b in [(3.0, 3.0), (18.0, 11.0), (10.0, 13.0), (6.0, 19.0)] {
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let (u, v) = (x - a.0, y - a.1);
        let t = ((u * dx + v * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        d = d.min((u - t * dx).hypot(v - t * dy));
        if (a.1 > y) != (b.1 > y) && u < v * dx / dy {
            inside = !inside;
        }
        a = b;
    }
    (if inside { -d } else { d }) - 3.0
}

pub fn bounds(x: i32, y: i32, m: Metrics) -> Rect {
    let pad = m.round(9.0) as i32;
    Rect::new(x - pad, y - pad, m.round(112.0), m.round(56.0))
}

pub fn draw(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    rect: Rect,
    human: bool,
    age: Duration,
) {
    if rect.intersect(&canvas.clip).is_empty() {
        return;
    }
    let scale = m.scale as f32;
    let x = (rect.x + m.round(8.0) as i32) as f32;
    let y = (rect.y + m.round(8.0) as i32) as f32;
    let area = Rect::new(rect.x, rect.y, m.round(40.0), m.round(44.0));
    let (fill, outline) = if human {
        (palette::MARBLE, palette::SURFACE)
    } else {
        (palette::SURFACE, palette::MARBLE)
    };
    let dist = |u: f32, v: f32| distance((u - x) / scale, (v - y) / scale);
    canvas.shade(area, palette::SURFACE, 92, |u, v| {
        (1.0 - dist(u, v - 4.0 * scale).max(0.0) / 9.0)
            .max(0.0)
            .powi(2)
    });
    canvas.shade(area, outline, 255, |u, v| 0.5 - dist(u, v) * scale);
    canvas.shade(area, fill, 255, |u, v| 0.5 - (dist(u, v) + 2.1) * scale);
    if !human && age < HOLD + FADE {
        let opacity = 1.0 - age.saturating_sub(HOLD).as_secs_f32() / FADE.as_secs_f32();
        badge(
            canvas,
            text,
            m,
            (x + m.px(15.0)) as i32,
            (y + m.px(18.0)) as i32,
            opacity,
        );
    }
}

fn badge(canvas: &mut Canvas, text: &mut Text, m: Metrics, x: i32, y: i32, opacity: f32) {
    let w = m.round(77.0);
    let h = m.round(24.0);
    let area = Rect::new(x, y, w, h);
    let r = h as f32 / 2.0;
    let visible = area.intersect(&canvas.clip);
    if visible.is_empty() {
        return;
    }
    let mut pixels = vec![0; (w * h) as usize];
    let mut badge = Canvas::new(&mut pixels, w, h, Rect::new(0, 0, w, h));
    let rect = badge.clip;
    badge.fill(rect, palette::SURFACE_2);
    badge.rounded_outline(rect, r, m.px(1.0), palette::WHITE, palette::HAIRLINE_STRONG);
    badge.ring((m.px(12.0), r), m.px(2.5), m.px(3.0), palette::EMBER, 255);
    text.draw(
        &mut badge,
        "Brontes",
        m.px(21.0),
        r,
        m.px(12.0),
        palette::TEXT,
    );
    for py in visible.y..visible.bottom() {
        for px in visible.x..visible.right() {
            let coverage = (0.5
                - super::rounded_distance(area, r, px as f32 + 0.5, py as f32 + 0.5))
            .clamp(0.0, 1.0);
            let i = (py as u32 * canvas.width + px as u32) as usize;
            let source = pixels[((py - y) as u32 * w + (px - x) as u32) as usize];
            canvas.buf[i] = super::blend(
                canvas.buf[i],
                source,
                (255.0 * opacity * coverage).round() as u32,
            );
        }
    }
}

pub fn ripple(canvas: &mut Canvas, ring: crate::pulse::Ring) {
    let center = (ring.center.0 as f32, ring.center.1 as f32);
    let radius = ring.radius as f32;
    let stroke = ring.width as f32;
    canvas.ring(center, radius, stroke, palette::EMBER, ring.alpha);
    canvas.ring(
        center,
        radius - stroke,
        stroke * 0.5,
        palette::MARBLE,
        ring.alpha / 2,
    );
    canvas.ring(
        center,
        radius - stroke,
        stroke * 2.0,
        palette::EMBER,
        ring.alpha / 8,
    );
}
