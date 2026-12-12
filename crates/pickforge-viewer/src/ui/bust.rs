//! Luminance from the idle eye crop (32²) and waiting portrait (160 × 192).
//! Keep a one-bit Bayer lattice even when a small window scales the portrait.
use super::{palette, Canvas, Rect};

const BAYER: [u8; 16] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const IDLE: &[u8; 1024] = include_bytes!("idle.gray");
const WAITING: &[u8; 30720] = include_bytes!("waiting.gray");

fn rim(x: usize, y: usize, heat: f32) -> f32 {
    let depth = ((2.0 + 5.0 * heat) * 160.0 / 110.0).round() as usize;
    for n in 1..=depth {
        let (u, v) = (x + n, y + n / 2);
        if u >= 160 || v >= 192 || WAITING[v * 160 + u] < 20 {
            return 1.0 - (n - 1) as f32 / depth as f32;
        }
    }
    0.0
}

fn sample(x: usize, y: usize, waiting: bool, heat: f32) -> Option<u32> {
    let (lum, w, h) = if waiting {
        (WAITING[y * 160 + x], 160.0, 192.0)
    } else {
        (IDLE[y * 32 + x], 32.0, 32.0)
    };
    if lum < 20 {
        return None;
    }
    let (u, v) = (x as f32 / w, y as f32 / h);
    let light = if waiting {
        (1.0 + 0.75 * ((u - 0.5) * 0.342 + (v - 0.45) * 0.94)) * 1.12
    } else {
        (1.0 + 0.75 * (u + v - 0.95) * 0.707) * 1.08
    };
    let mut value = ((lum as f32 / 255.0 * light - 0.06) * 1.12).clamp(0.0, 1.0);
    let threshold = (BAYER[(x & 3) + 4 * (y & 3)] as f32 + 0.5) / 16.0;
    if waiting {
        let fire = rim(x, y, heat).max((1.0 - value) * 0.5 * heat * (v + 0.2).min(1.0));
        if fire > 0.72 || (value <= threshold && fire > threshold) {
            return Some(palette::EMBER);
        }
    } else {
        value *= ((1.0 - v) / 0.34)
            .min(u * 10.0)
            .min((1.0 - u) * 10.0)
            .min(1.0);
    }
    (value > threshold).then_some(palette::MARBLE)
}

pub(super) fn draw(canvas: &mut Canvas, rect: Rect, waiting: bool, step: u64) {
    let heat = 0.82 + 0.18 * (step as f32 * 2.6 / 8.0).sin();
    let (w, h) = if waiting { (160, 192) } else { (32, 32) };
    let clip = canvas.clipped(rect);
    for y in clip.y..clip.bottom() {
        let v = (y - rect.y) as u32 * h / rect.h;
        for x in clip.x..clip.right() {
            let u = (x - rect.x) as u32 * w / rect.w;
            if let Some(color) = sample(u as usize, v as usize, waiting, heat) {
                canvas.buf[(y as u32 * canvas.width + x as u32) as usize] = color;
            }
        }
    }
}
