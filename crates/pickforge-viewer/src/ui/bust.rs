//! Luminance from the idle eye crop (32²) and waiting portrait (160 × 192).
//! Keep a one-bit Bayer lattice even when a small window scales the portrait.
use super::{palette, Canvas, Rect};

const BAYER: [[u8; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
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

/// Map a destination pixel center to its two source neighbors and weight.
fn axis(pixel: i32, size: u32, source: usize) -> (usize, usize, f32) {
    let at =
        ((pixel as f32 + 0.5) * source as f32 / size as f32 - 0.5).clamp(0.0, (source - 1) as f32);
    let lo = at as usize;
    (lo, (lo + 1).min(source - 1), at.fract())
}

fn bilinear(
    (x0, x1, dx): (usize, usize, f32),
    (y0, y1, dy): (usize, usize, f32),
    read: impl Fn(usize, usize) -> f32,
) -> f32 {
    let row = |y| read(x0, y) * (1.0 - dx) + read(x1, y) * dx;
    row(y0) * (1.0 - dy) + row(y1) * dy
}

fn sample(x: i32, y: i32, rect: Rect, waiting: bool, heat: f32) -> Option<u32> {
    let (source, w, h): (&[u8], _, _) = if waiting {
        (WAITING, 160, 192)
    } else {
        (IDLE, 32, 32)
    };
    let sx = axis(x - rect.x, rect.w, w);
    let sy = axis(y - rect.y, rect.h, h);
    let lum = bilinear(sx, sy, |i, j| source[j * w + i] as f32);
    if lum < 20.0 {
        return None;
    }
    let u = (sx.0 as f32 + sx.2) / w as f32;
    let v = (sy.0 as f32 + sy.2) / h as f32;
    let light = if waiting {
        (1.0 + 0.75 * ((u - 0.5) * 0.342 + (v - 0.45) * 0.94)) * 1.12
    } else {
        (1.0 + 0.75 * (u + v - 0.95) * 0.707) * 1.08
    };
    let mut value = ((lum / 255.0 * light - 0.06) * 1.12).clamp(0.0, 1.0);
    let threshold = (BAYER[y as usize & 3][x as usize & 3] as f32 + 0.5) / 16.0;
    if waiting {
        let fire = bilinear(sx, sy, |i, j| rim(i, j, heat))
            .max((1.0 - value) * 0.5 * heat * (v + 0.2).min(1.0));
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
    let clip = canvas.clipped(rect);
    for y in clip.y..clip.bottom() {
        for x in clip.x..clip.right() {
            if let Some(color) = sample(x, y, rect, waiting, heat) {
                canvas.buf[(y as u32 * canvas.width + x as u32) as usize] = color;
            }
        }
    }
}
