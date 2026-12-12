//! Floating controls and software drawing. Geist and Geist Mono use
//! assets/OFL.txt. GFS Didot uses ui/OFL-Didot.txt.
mod bust;
pub(crate) mod cursor;

use crate::fallback::Fallback;
use crate::geometry::Rect;
use std::collections::HashMap;
use std::ops::Range;
use swash::scale::{Render, ScaleContext, Source};
use swash::shape::{Direction, ShapeContext};
use swash::text::{Category, Codepoint as _, Script};
use swash::zeno::Format;
use swash::{FontRef, GlyphId};
use unicode_bidi::ParagraphBidiInfo;

const FONT: &[u8] = include_bytes!("../assets/Geist-Medium.ttf");

/// Pickforge Brand v3 (Marble and Ember / Pontilhado) design tokens as `0x00RRGGBB`.
pub mod palette {
    /// `--color-ground` (`--color-surface`), the letterbox.
    pub const SURFACE: u32 = 0x000a_0a0b;
    /// `--color-surface-1`, behind the collapsed pill.
    pub const SURFACE_1: u32 = 0x000f_0f11;
    /// `--color-surface-2`, floating pills, cards, and secondary controls.
    pub const SURFACE_2: u32 = 0x0017_171a;
    /// `--color-ink` (`--color-text`).
    pub const TEXT: u32 = 0x00f2_f2f3;
    /// `--color-muted`, secondary text such as the session id.
    pub const MUTED: u32 = 0x008b_8b93;
    /// `--color-marble`, the Brontes Eye icon and primary highlights.
    pub const MARBLE: u32 = 0x00e9_e6df;
    /// `--color-on-marble`, dark ink on marble or ember pills.
    pub const ON_MARBLE: u32 = 0x000a_0a0b;
    /// White for hairlines and hover overlays.
    pub const WHITE: u32 = 0x00ff_ffff;
    /// `--color-hairline` opacity, 0.10.
    pub const HAIRLINE: u8 = 26;
    /// Stronger structural border opacity, 0.14.
    pub const HAIRLINE_STRONG: u8 = 36;
    /// Hover fill opacity.
    pub const HOVER: u8 = 18;
    /// Pressed fill opacity.
    pub const PRESSED: u8 = 34;
    /// `--color-ember`, the forge light, click feedback and lease fuse.
    pub const EMBER: u32 = 0x00ff_7a1a;
}

/// Blends `src` over `dst` with `alpha` from 0 to 255.
pub fn blend(dst: u32, src: u32, alpha: u32) -> u32 {
    if alpha >= 255 {
        return src & 0x00ff_ffff;
    }
    if alpha == 0 {
        return dst;
    }
    let inv = 255 - alpha;
    let mix = |shift: u32| {
        let d = (dst >> shift) & 0xff;
        let s = (src >> shift) & 0xff;
        ((s * alpha + d * inv + 127) / 255) << shift
    };
    mix(16) | mix(8) | mix(0)
}

/// A pixel buffer with a clip rectangle. Every primitive stays inside it.
pub struct Canvas<'a> {
    pub buf: &'a mut [u32],
    pub width: u32,
    pub clip: Rect,
}

impl<'a> Canvas<'a> {
    pub fn new(buf: &'a mut [u32], width: u32, height: u32, clip: Rect) -> Self {
        let clip = clip.intersect(&Rect::new(0, 0, width, height));
        Self { buf, width, clip }
    }

    fn clipped(&self, rect: Rect) -> Rect {
        rect.intersect(&self.clip)
    }

    pub fn fill(&mut self, rect: Rect, color: u32) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let start = (y as u32 * self.width + r.x as u32) as usize;
            self.buf[start..start + r.w as usize].fill(color);
        }
    }

    pub fn blend_fill(&mut self, rect: Rect, color: u32, alpha: u8) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let start = (y as u32 * self.width + r.x as u32) as usize;
            for p in &mut self.buf[start..start + r.w as usize] {
                *p = blend(*p, color, alpha as u32);
            }
        }
    }

    /// Copies `pixels`, laid out with `stride`, into `rect`.
    pub fn blit(&mut self, rect: Rect, pixels: &[u32], stride: usize) {
        let r = self.clipped(rect);
        for y in r.y..r.bottom() {
            let src = (y - rect.y) as usize * stride + (r.x - rect.x) as usize;
            let dst = (y as u32 * self.width + r.x as u32) as usize;
            self.buf[dst..dst + r.w as usize].copy_from_slice(&pixels[src..src + r.w as usize]);
        }
    }

    /// Fills a pixel area by a coverage function from 0 to 1 at each
    /// pixel center.
    fn shade(&mut self, area: Rect, color: u32, alpha: u8, coverage: impl Fn(f32, f32) -> f32) {
        let r = self.clipped(area);
        for y in r.y..r.bottom() {
            for x in r.x..r.right() {
                let c = coverage(x as f32 + 0.5, y as f32 + 0.5).clamp(0.0, 1.0);
                if c > 0.0 {
                    let i = (y as u32 * self.width + x as u32) as usize;
                    self.buf[i] = blend(self.buf[i], color, (c * alpha as f32).round() as u32);
                }
            }
        }
    }

    /// An antialiased rounded rectangle.
    pub fn rounded(&mut self, rect: Rect, radius: f32, color: u32, alpha: u8) {
        self.shade(rect, color, alpha, |px, py| {
            0.5 - rounded_distance(rect, radius, px, py)
        });
    }

    /// An antialiased rounded outline of `width` pixels inside `rect`.
    pub fn rounded_outline(&mut self, rect: Rect, radius: f32, width: f32, color: u32, alpha: u8) {
        self.shade(rect, color, alpha, |px, py| {
            let d = rounded_distance(rect, radius, px, py);
            (0.5 - d).min(0.5 + d + width)
        });
    }

    /// An antialiased circle outline of `width` pixels inside `radius`.
    pub fn ring(&mut self, center: (f32, f32), radius: f32, width: f32, color: u32, alpha: u8) {
        let reach = radius + 1.0;
        let x0 = (center.0 - reach).floor() as i32;
        let y0 = (center.1 - reach).floor() as i32;
        let x1 = (center.0 + reach).ceil() as i32;
        let y1 = (center.1 + reach).ceil() as i32;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        self.shade(area, color, alpha, |px, py| {
            let d = (px - center.0).hypot(py - center.1) - radius;
            (0.5 - d).min(0.5 + d + width)
        });
    }

    /// An antialiased filled circle.
    pub fn dot(&mut self, center: (f32, f32), radius: f32, color: u32, alpha: u8) {
        let reach = radius + 1.0;
        let x0 = (center.0 - reach).floor() as i32;
        let y0 = (center.1 - reach).floor() as i32;
        let x1 = (center.0 + reach).ceil() as i32;
        let y1 = (center.1 + reach).ceil() as i32;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        self.shade(area, color, alpha, |px, py| {
            0.5 + radius - (px - center.0).hypot(py - center.1)
        });
    }

    /// An antialiased line with round caps.
    pub fn line(&mut self, from: (f32, f32), to: (f32, f32), width: f32, color: u32) {
        let pad = width.ceil() as i32 + 1;
        let x0 = from.0.min(to.0).floor() as i32 - pad;
        let y0 = from.1.min(to.1).floor() as i32 - pad;
        let x1 = from.0.max(to.0).ceil() as i32 + pad;
        let y1 = from.1.max(to.1).ceil() as i32 + pad;
        let area = Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let len2 = (dx * dx + dy * dy).max(1e-6);
        self.shade(area, color, 255, |px, py| {
            let t = (((px - from.0) * dx + (py - from.1) * dy) / len2).clamp(0.0, 1.0);
            let (cx, cy) = (from.0 + t * dx - px, from.1 + t * dy - py);
            width / 2.0 + 0.5 - (cx * cx + cy * cy).sqrt()
        });
    }

    /// Draws a coverage mask with its top-left corner at `(x, y)`.
    fn mask(&mut self, x: i32, y: i32, w: u32, h: u32, coverage: &[u8], color: u32) {
        let r = self.clipped(Rect::new(x, y, w, h));
        for py in r.y..r.bottom() {
            let row = ((py - y) as u32 * w) as usize;
            for px in r.x..r.right() {
                let c = coverage[row + (px - x) as usize] as u32;
                if c > 0 {
                    let i = (py as u32 * self.width + px as u32) as usize;
                    self.buf[i] = blend(self.buf[i], color, c);
                }
            }
        }
    }

    fn float(&mut self, rect: Rect, radius: f32, color: u32) {
        let spread = (radius * 0.45).ceil() as i32;
        let area = Rect::new(
            rect.x - spread,
            rect.y - spread,
            rect.w + 2 * spread as u32,
            rect.h + 3 * spread as u32,
        );
        self.shade(area, palette::SURFACE, 94, |x, y| {
            let d = rounded_distance(rect, radius, x, y - spread as f32 * 0.4);
            (1.0 - d.max(0.0) / spread.max(1) as f32).max(0.0).powi(2)
        });
        self.rounded(rect, radius, color, 255);
    }

    pub fn round_frame(&mut self, frame: Rect, radius: f32) {
        let reach = radius.ceil() as u32;
        for x in [frame.x, frame.right() - reach as i32] {
            for y in [frame.y, frame.bottom() - reach as i32] {
                self.shade(
                    Rect::new(x, y, reach, reach),
                    palette::SURFACE,
                    255,
                    |u, v| 0.5 + rounded_distance(frame, radius, u, v),
                );
            }
        }
    }
}

/// Signed distance from a pixel center to a rounded rectangle; negative
/// inside.
fn rounded_distance(rect: Rect, radius: f32, px: f32, py: f32) -> f32 {
    let hw = rect.w as f32 / 2.0;
    let hh = rect.h as f32 / 2.0;
    let r = radius.min(hw).min(hh).max(0.0);
    let qx = (px - (rect.x as f32 + hw)).abs() - (hw - r);
    let qy = (py - (rect.y as f32 + hh)).abs() - (hh - r);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    outside + qx.max(qy).min(0.0) - r
}

/// Extra space per character in em, close to the brand's wide button
/// tracking at small sizes.
const TRACKING: f32 = 0.02;

struct Glyph {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    coverage: Vec<u8>,
}

/// A shaped glyph: its font and where it sits from the pen start.
#[derive(Debug, Clone, Copy)]
struct Placed {
    font: usize,
    id: GlyphId,
    x: f32,
    y: f32,
}

/// Text that one font shapes in one script and one direction.
#[derive(Debug, Clone, PartialEq)]
struct Run {
    range: Range<usize>,
    font: usize,
    script: Script,
}

/// Lays out and draws one line of text with a glyph cache. Font 0 is the
/// embedded font; characters it lacks come from host fonts.
pub struct Text {
    font: FontRef<'static>,
    mono: FontRef<'static>,
    didot: FontRef<'static>,
    fallback: Fallback,
    scale: ScaleContext,
    shape: ShapeContext,
    cache: HashMap<(swash::CacheKey, GlyphId, u32), Glyph>,
}

fn load_font() -> Result<FontRef<'static>, String> {
    FontRef::from_index(FONT, 0).ok_or_else(|| "embedded font: invalid font data".to_string())
}

fn rasterize(scale: &mut ScaleContext, font: FontRef<'_>, id: GlyphId, px: f32) -> Glyph {
    let mut scaler = scale.builder(font).size(px).build();
    let image = Render::new(&[Source::Outline])
        .format(Format::Alpha)
        .render(&mut scaler, id);
    match image {
        Some(image) => Glyph {
            left: image.placement.left,
            top: image.placement.top,
            width: image.placement.width,
            height: image.placement.height,
            coverage: image.data,
        },
        None => Glyph {
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            coverage: Vec::new(),
        },
    }
}

/// Marks and format characters belong to the character before them.
fn attaches(c: char) -> bool {
    matches!(
        c.category(),
        Category::Mark
            | Category::SpacingMark
            | Category::EnclosingMark
            | Category::NonspacingMark
            | Category::Format
    ) || ignorable(c)
}

/// Unicode default ignorable code points, such as variation selectors and
/// soft hyphens. Shaping drops them, so no font needs to draw them.
fn ignorable(c: char) -> bool {
    matches!(
        c,
        '\u{00ad}'
            | '\u{034f}'
            | '\u{061c}'
            | '\u{115f}'..='\u{1160}'
            | '\u{17b4}'..='\u{17b5}'
            | '\u{180b}'..='\u{180f}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fff8}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}'
    )
}

/// Splits `text` into runs by font and script. `font_of` picks the font of
/// each cluster, a character and the marks and format characters after
/// it, without ignorable code points. Characters common to scripts, such
/// as spaces and digits, take the script of their run or the run before
/// it.
fn split_runs(text: &str, mut font_of: impl FnMut(&[char]) -> usize) -> Vec<Run> {
    let mut runs: Vec<(Range<usize>, usize, Option<Script>)> = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((start, base)) = chars.next() {
        let mut cluster = vec![base];
        let mut end = start + base.len_utf8();
        while let Some((i, c)) = chars.next_if(|&(_, c)| attaches(c)) {
            cluster.push(c);
            end = i + c.len_utf8();
        }
        let script = match base.script() {
            _ if attaches(base) => None,
            Script::Common | Script::Inherited | Script::Unknown => None,
            script => Some(script),
        };
        cluster.retain(|&c| !ignorable(c));
        // A cluster of ignorable code points only draws nothing.
        let font = (!cluster.is_empty()).then(|| font_of(&cluster));
        if let Some((range, run_font, run_script)) = runs.last_mut() {
            let font_ok = font.is_none_or(|font| font == *run_font);
            let script_ok = script.is_none() || run_script.is_none() || *run_script == script;
            if font_ok && script_ok {
                range.end = end;
                *run_script = run_script.or(script);
                continue;
            }
        }
        runs.push((start..end, font.unwrap_or(0), script));
    }
    // Runs with no script of their own take the one before them, or the
    // first one when they lead.
    let first = runs.iter().find_map(|(_, _, script)| *script);
    let mut last = first.unwrap_or(Script::Latin);
    runs.into_iter()
        .map(|(range, font, script)| {
            last = script.unwrap_or(last);
            Run {
                range,
                font,
                script: last,
            }
        })
        .collect()
}

impl Text {
    pub fn new() -> Self {
        Self {
            font: load_font().expect("the embedded font is valid"),
            mono: FontRef::from_index(include_bytes!("ui/GeistMono-Medium.ttf"), 0)
                .expect("embedded Geist Mono"),
            didot: FontRef::from_index(include_bytes!("ui/GFSDidot-Regular.ttf"), 0)
                .expect("embedded GFS Didot"),
            fallback: Fallback::default(),
            scale: ScaleContext::new(),
            shape: ShapeContext::new(),
            cache: HashMap::new(),
        }
    }

    fn with_face<T>(&mut self, font: FontRef<'static>, draw: impl FnOnce(&mut Self) -> T) -> T {
        let original = std::mem::replace(&mut self.font, font);
        let result = draw(self);
        self.font = original;
        result
    }

    fn font(&self, index: usize) -> FontRef<'static> {
        match index {
            0 => self.font,
            i => self.fallback.font(i - 1),
        }
    }

    /// The font that draws all of `cluster`: the embedded font, else the
    /// first loaded host font that has it all, else the font that draws its
    /// first character. Only loaded fonts are tried for a whole cluster, so
    /// a message of many clusters never costs one host scan per cluster.
    fn font_of(&mut self, cluster: &[char]) -> Option<usize> {
        let charmap = self.font.charmap();
        let others: Vec<char> = cluster
            .iter()
            .copied()
            .filter(|&c| charmap.map(c) == 0)
            .collect();
        if others.is_empty() {
            return Some(0);
        }
        self.fallback.find_all(&others);
        if let Some(i) = self.fallback.find_cluster(cluster) {
            return Some(i + 1);
        }
        match *cluster.first()? {
            base if charmap.map(base) != 0 => Some(0),
            base => self.fallback.find(base).map(|i| i + 1),
        }
    }

    fn glyph(&mut self, font: usize, id: GlyphId, px: f32) -> &Glyph {
        let face = self.font(font);
        let scale = &mut self.scale;
        self.cache
            .entry((face.key, id, px.to_bits()))
            .or_insert_with(|| rasterize(scale, face, id, px))
    }

    /// Shaped glyphs of `text` in visual order, and the pen position after
    /// the last one. Only the embedded font gets [`TRACKING`], which would
    /// break the joins of connected scripts.
    fn layout(&mut self, text: &str, px: f32) -> (Vec<Placed>, f32) {
        let mut glyphs = Vec::new();
        let mut pen = 0.0;
        // Text before the Hebrew block that the embedded font covers is one
        // left-to-right run.
        let simple = text
            .chars()
            .all(|c| (c as u32) < 0x0590 && (ignorable(c) || self.font.charmap().map(c) != 0));
        if simple {
            let run = Run {
                range: 0..text.len(),
                font: 0,
                script: Script::Latin,
            };
            self.shape_run(text, &run, false, px, &mut pen, &mut glyphs);
            return (glyphs, pen);
        }
        self.load_fallbacks(text);
        let bidi = ParagraphBidiInfo::new(text, None);
        let (levels, visual) = bidi.visual_runs(0..text.len());
        for range in visual {
            let rtl = levels[range.start].is_rtl();
            // Right-to-left text draws paired punctuation mirrored.
            let part: String = if rtl {
                text[range]
                    .chars()
                    .map(|c| c.mirror().unwrap_or(c))
                    .collect()
            } else {
                text[range].to_owned()
            };
            let mut runs = split_runs(&part, |cluster| self.font_of(cluster).unwrap_or(0));
            if rtl {
                runs.reverse();
            }
            for run in runs {
                self.shape_run(&part, &run, rtl, px, &mut pen, &mut glyphs);
            }
        }
        (glyphs, pen)
    }

    fn shape_run(
        &mut self,
        text: &str,
        run: &Run,
        rtl: bool,
        px: f32,
        pen: &mut f32,
        out: &mut Vec<Placed>,
    ) {
        let direction = if rtl {
            Direction::RightToLeft
        } else {
            Direction::LeftToRight
        };
        let font = self.font(run.font);
        let mut shaper = self
            .shape
            .builder(font)
            .script(run.script)
            .direction(direction)
            .size(px)
            .build();
        shaper.add_str(&text[run.range.clone()]);
        let mut clusters = Vec::new();
        shaper.shape_with(|cluster| {
            let glyphs: Vec<_> = cluster
                .glyphs
                .iter()
                .map(|g| (g.id, g.x, g.y, g.advance))
                .collect();
            clusters.push(glyphs);
        });
        // The shaper keeps logical order; right-to-left text reverses whole
        // clusters, so marks keep their place.
        if rtl {
            clusters.reverse();
        }
        let tracking = if run.font == 0 { TRACKING * px } else { 0.0 };
        // Whole-pixel cluster advances space glyphs evenly. Glyphs draw at
        // whole pixels, and a fractional pen left an empty column now and
        // then. Inside a cluster, glyphs keep their shaped places, so a mark
        // stays where the font puts it on its base. A cluster that advances
        // nothing, such as a lone mark, takes no tracking either.
        for cluster in clusters {
            let mut advance = 0.0;
            for (id, x, y, glyph_advance) in cluster {
                out.push(Placed {
                    font: run.font,
                    id,
                    x: *pen + advance + x,
                    y,
                });
                advance += glyph_advance;
            }
            if advance != 0.0 {
                *pen += (advance + tracking).round();
            }
        }
    }

    /// Looks up, with at most one scan of the host fonts, every character
    /// of `text` that the embedded font lacks, and its mirror, which a
    /// right-to-left run draws instead.
    fn load_fallbacks(&mut self, text: &str) {
        let charmap = self.font.charmap();
        let others: Vec<char> = text
            .chars()
            .flat_map(|c| [Some(c), c.mirror()])
            .flatten()
            .filter(|&c| charmap.map(c) == 0 && !ignorable(c))
            .collect();
        self.fallback.find_all(&others);
    }

    /// `text` with each run of characters that no font on the host can
    /// draw replaced by one ellipsis. A mark that the font of its cluster
    /// lacks counts as such a character, so it never draws as an empty box.
    /// The rest of its cluster goes into the ellipsis too, since a mark
    /// after it would attach to the ellipsis in a font that may lack it.
    pub fn displayable(&mut self, text: &str) -> String {
        self.load_fallbacks(text);
        let mut out = String::with_capacity(text.len());
        let mut missing = false;
        let mut chars = text.chars().peekable();
        while let Some(base) = chars.next() {
            let mut cluster = vec![base];
            while let Some(c) = chars.next_if(|&c| attaches(c)) {
                cluster.push(c);
            }
            let drawn: Vec<char> = cluster.iter().copied().filter(|&c| !ignorable(c)).collect();
            let font = (!drawn.is_empty())
                .then(|| self.font_of(&drawn))
                .flatten()
                .map(|i| self.font(i));
            let silent = |c: char| c.category() == Category::Format || ignorable(c);
            let draws = |c: char| silent(c) || font.is_some_and(|font| font.charmap().map(c) != 0);
            let kept = cluster.iter().take_while(|&&c| draws(c)).count();
            if kept > 0 {
                out.extend(&cluster[..kept]);
                missing = false;
            }
            if kept < cluster.len() && !missing {
                out.push_str(ELLIPSIS);
                missing = true;
            }
            // Characters after a lost mark that draw nothing stay, so a bidi
            // override or isolate still closes.
            out.extend(cluster[kept..].iter().filter(|&&c| silent(c)));
        }
        out
    }

    /// Advance width of `text` in pixels, with [`TRACKING`].
    pub fn width(&mut self, text: &str, px: f32) -> f32 {
        let (glyphs, pen) = self.layout(text, px);
        let trailing = match glyphs.last() {
            Some(last) if last.font == 0 => TRACKING * px,
            _ => 0.0,
        };
        (pen - trailing).max(0.0)
    }

    /// Draws `text` from `x` with its cap height centered on `center_y`.
    pub fn draw(
        &mut self,
        canvas: &mut Canvas,
        text: &str,
        x: f32,
        center_y: f32,
        px: f32,
        color: u32,
    ) {
        let cap_id = self.font.charmap().map('H');
        let cap_top = self.glyph(0, cap_id, px).top;
        let baseline = (center_y + cap_top as f32 / 2.0).round() as i32;
        for placed in self.layout(text, px).0 {
            let glyph = self.glyph(placed.font, placed.id, px);
            canvas.mask(
                (x + placed.x).round() as i32 + glyph.left,
                baseline - glyph.top - placed.y.round() as i32,
                glyph.width,
                glyph.height,
                &glyph.coverage,
                color,
            );
        }
    }

    /// Whether the host font directories were scanned, for tests.
    #[cfg(test)]
    fn scanned(&self) -> bool {
        self.fallback.scanned()
    }
}

/// Checks that the embedded font loads and renders, for `--self-test`.
pub fn font_check() -> Result<(), String> {
    let font = load_font()?;
    let mut scale = ScaleContext::new();
    for c in ['C', 'S', 'F', '\u{d7}', '\u{2026}', '\u{e7}'] {
        let glyph = rasterize(&mut scale, font, font.charmap().map(c), 24.0);
        if glyph.width == 0 || glyph.coverage.iter().all(|&v| v == 0) {
            return Err(format!("embedded font has no glyph for {c:?}"));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Expand,
    Fullscreen,
    Collapse,
    Close,
    TakeControl,
    ReturnControl,
    /// Types the host clipboard text into the session.
    Paste,
    /// Take control in the attention banner.
    BannerTake,
    /// Hide the thumbnail to a compact restore pill and pause capture (#534).
    Hide,
    /// Restore a hidden thumbnail and resume capture (#534).
    Show,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarKind {
    Thumbnail { take: bool },
    Watch { take: bool },
    Attention { thumbnail: bool },
    Control,
}

#[derive(Debug, Clone)]
pub struct Bar {
    pub buttons: Vec<(Button, Rect)>,
    fullscreen: bool,
    plate: Option<Nameplate>,
}

/// Sizes in physical pixels for one scale factor.
#[derive(Debug, Clone, Copy)]
pub struct Metrics {
    pub scale: f64,
}

impl Metrics {
    pub fn px(&self, logical: f64) -> f32 {
        (logical * self.scale) as f32
    }

    pub fn round(&self, logical: f64) -> u32 {
        (logical * self.scale).round().max(1.0) as u32
    }

    fn font_px(&self) -> f32 {
        // Whole pixels keep glyph edges crisp.
        self.px(12.0).round().max(8.0)
    }

    /// The smaller size of the muted session id.
    fn small_font_px(&self) -> f32 {
        self.px(11.0).round().max(8.0)
    }
}

fn label(button: Button, fullscreen: bool) -> &'static str {
    match button {
        Button::Expand => "Expand",
        Button::Fullscreen if fullscreen => "Exit fullscreen",
        Button::Fullscreen => "Fullscreen",
        Button::Collapse => "Collapse",
        Button::Close => "",
        Button::TakeControl | Button::BannerTake => "Take control",
        Button::ReturnControl => "Return control",
        Button::Paste => "Paste",
        Button::Hide => "Hide",
        Button::Show => "Show",
    }
}

fn label_width(text: &mut Text, metrics: Metrics, button: Button, fullscreen: bool) -> u32 {
    let pad = metrics.px(12.0);
    (text.width(label(button, fullscreen), metrics.font_px()) + 2.0 * pad).ceil() as u32
}

#[derive(Debug, Clone)]
struct Nameplate {
    rect: Rect,
    title: String,
    detail: String,
    human: bool,
}

impl Nameplate {
    fn layout(
        area: Rect,
        heading: Option<&Heading>,
        kind: BarKind,
        m: Metrics,
        text: &mut Text,
    ) -> Option<Self> {
        let human = kind == BarKind::Control;
        let state = if matches!(kind, BarKind::Attention { .. }) {
            "needs you"
        } else {
            "watching"
        };
        let id = heading.and_then(|h| h.id.as_deref());
        let title = heading.map_or("Brontes", |h| h.main.as_str());
        let human_id = id.map_or("YOU".to_owned(), |id| format!("YOU · {id}"));
        let title = if human { &human_id } else { title };
        let detail = if human {
            "00:00".to_owned()
        } else {
            id.map_or(state.to_owned(), |id| format!("{id} · {state}"))
        };
        let inset = m.round(if human { 48.0 } else { 60.0 });
        let room = area.w.saturating_sub(inset) as f32;
        if room < m.px(32.0) {
            return None;
        }
        let font = if human { text.mono } else { text.didot };
        let (title, tw) = fit_face(
            text,
            font,
            title,
            m.px(if human { 12.0 } else { 17.0 }),
            room,
        );
        let (detail, dw) = fit_face(text, text.mono, &detail, m.px(10.0), room);
        let rect = Rect::new(area.x, area.y, tw.max(dw).ceil() as u32 + inset, area.h);
        Some(Self {
            rect,
            title,
            detail,
            human,
        })
    }

    fn draw(&self, canvas: &mut Canvas, text: &mut Text, m: Metrics, elapsed: Option<u64>) {
        let r = self.rect;
        canvas.float(r, r.h as f32 / 2.0, palette::SURFACE_2);
        let size = m.round(if self.human { 24.0 } else { 32.0 });
        let cy = r.y + r.h as i32 / 2;
        let crop = Rect::new(r.x + m.round(9.0) as i32, cy - size as i32 / 2, size, size);
        bust::draw(canvas, crop, false, 0);
        let x = crop.right() as f32 + m.px(6.0);
        let font = if self.human { text.mono } else { text.didot };
        let px = m.px(if self.human { 12.0 } else { 17.0 });
        text.with_face(font, |t| {
            t.draw(
                canvas,
                &self.title,
                x,
                cy as f32 - m.px(7.0),
                px,
                palette::TEXT,
            )
        });
        let time = elapsed.map(|s| format!("{:02}:{:02}", s / 60, s % 60));
        let detail = time.as_deref().unwrap_or(&self.detail);
        text.with_face(text.mono, |t| {
            t.draw(
                canvas,
                detail,
                x,
                cy as f32 + m.px(9.0),
                m.px(10.0),
                palette::MUTED,
            )
        });
    }
}

fn fit_face(
    text: &mut Text,
    font: FontRef<'static>,
    line: &str,
    px: f32,
    room: f32,
) -> (String, f32) {
    text.with_face(font, |t| {
        let line = fit_line(line, room, |s| t.width(s, px));
        let w = t.width(&line, px);
        (line, w)
    })
}

/// Logical height of the 48 px nameplate and its two 10 px margins.
pub const CONTROL_GUTTER: u32 = 68;

impl Bar {
    pub fn layout(
        area: Rect,
        m: Metrics,
        fullscreen: bool,
        kind: BarKind,
        heading: Option<&Heading>,
        text: &mut Text,
    ) -> Bar {
        use Button::*;
        let gap = m.round(4.0) as i32;
        let margin = m.round(10.0) as i32;
        let height = m.round(32.0);
        let bottom = (area.bottom() - margin - m.round(24.0) as i32).max(height as i32 / 2);
        let mut buttons = Vec::new();
        let (lower, upper): (&[Button], &[Button]) = match kind {
            BarKind::Thumbnail { take: true } => (&[Expand, TakeControl], &[]),
            BarKind::Thumbnail { take: false } | BarKind::Attention { thumbnail: true } => {
                (&[Expand], &[])
            }
            BarKind::Watch { take: true } => (&[TakeControl], &[Close, Collapse, Fullscreen]),
            BarKind::Watch { take: false } | BarKind::Attention { thumbnail: false } => {
                (&[], &[Close, Collapse, Fullscreen])
            }
            BarKind::Control => (&[ReturnControl, Paste, Fullscreen], &[]),
        };
        let mut row = |items: &[Button], y: i32| {
            let mut right = area.right() - margin;
            for &button in items {
                let w = match button {
                    Close => height,
                    _ => label_width(text, m, button, fullscreen),
                };
                let x = right - w as i32;
                if x < margin && !matches!(button, ReturnControl | Close) {
                    break;
                }
                buttons.push((button, Rect::new(x.max(0), y, w, height)));
                right = x - gap;
            }
            right
        };
        let right = row(lower, bottom - height as i32 / 2);
        if bottom > margin + height as i32 * 2 {
            row(upper, margin);
        }
        let space = Rect::new(
            margin,
            bottom - m.round(24.0) as i32,
            (right - margin).max(0) as u32,
            m.round(48.0),
        );
        let plate = Nameplate::layout(space, heading, kind, m, text);
        Bar {
            buttons,
            fullscreen,
            plate,
        }
    }

    pub fn hit(&self, px: f64, py: f64) -> Option<Button> {
        self.buttons
            .iter()
            .find(|(_, r)| r.contains(px, py))
            .map(|(b, _)| *b)
    }

    pub fn on_plate(&self, x: f64, y: f64) -> bool {
        self.plate.as_ref().is_some_and(|p| p.rect.contains(x, y))
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
        elapsed: Option<u64>,
    ) {
        if let Some(plate) = &self.plate {
            plate.draw(canvas, text, m, elapsed);
        }
        for &(button, r) in &self.buttons {
            draw_button(
                canvas,
                text,
                m,
                (button, r),
                self.fullscreen,
                (hover, pressed),
            );
        }
    }
}

fn draw_button(
    canvas: &mut Canvas,
    text: &mut Text,
    m: Metrics,
    (button, r): (Button, Rect),
    fullscreen: bool,
    (hover, pressed): (Option<Button>, Option<Button>),
) {
    let radius = r.h as f32 / 2.0;
    let primary = matches!(button, Button::ReturnControl | Button::BannerTake);
    let (bg, fg) = if primary {
        (palette::MARBLE, palette::ON_MARBLE)
    } else {
        (palette::SURFACE_2, palette::TEXT)
    };
    canvas.float(r, radius, bg);
    if hover == Some(button) {
        let alpha = if pressed == Some(button) {
            palette::PRESSED
        } else {
            palette::HOVER
        };
        canvas.rounded(r, radius, fg, alpha);
    }
    let cx = r.x as f32 + r.w as f32 / 2.0;
    let cy = r.y as f32 + radius;
    if button == Button::Close {
        let arm = m.px(4.5);
        canvas.line((cx - arm, cy - arm), (cx + arm, cy + arm), m.px(1.5), fg);
        canvas.line((cx - arm, cy + arm), (cx + arm, cy - arm), m.px(1.5), fg);
    } else {
        let px = if button == Button::BannerTake {
            m.px(17.0).min(r.w as f32 / 7.0)
        } else {
            m.font_px()
        };
        let label = label(button, fullscreen);
        let w = text.width(label, px);
        text.draw(canvas, label, cx - w / 2.0, cy, px, fg);
    }
}

/// The most message lines the banner shows. The last one ends with an
/// ellipsis when the message is longer.
pub const BANNER_LINES: usize = 3;
const ELLIPSIS: &str = "\u{2026}";

/// Wraps `message` into at most `max_lines` lines no wider than `max_w`
/// by `measure`. Words wider than a line break between clusters.
pub fn wrap(
    message: &str,
    max_w: f32,
    max_lines: usize,
    mut measure: impl FnMut(&str) -> f32,
) -> Vec<String> {
    let mut wrapper = Wrapper {
        lines: Vec::new(),
        line: String::new(),
        max_w,
        max_lines,
    };
    let truncated = message
        .split_whitespace()
        .any(|word| !wrapper.add_word(word, &mut measure));
    let mut lines = wrapper.finish();
    if truncated {
        ellipsize(&mut lines, max_w, &mut measure);
    }
    lines
}

struct Wrapper {
    lines: Vec<String>,
    line: String,
    max_w: f32,
    max_lines: usize,
}

impl Wrapper {
    /// Adds `word`. Returns false when no line is left for the rest.
    fn add_word(&mut self, word: &str, measure: &mut impl FnMut(&str) -> f32) -> bool {
        let mut rest = word;
        while !rest.is_empty() {
            let joined = if self.line.is_empty() {
                rest.to_owned()
            } else {
                format!("{} {rest}", self.line)
            };
            if measure(&joined) <= self.max_w {
                self.line = joined;
                return true;
            }
            if self.line.is_empty() {
                // One word wider than the line: take what fits, at least
                // one character.
                let end = fitting_prefix(rest, self.max_w, measure);
                self.line = rest[..end].to_owned();
                rest = &rest[end..];
                if rest.is_empty() {
                    return true;
                }
            }
            if !self.break_line() {
                return false;
            }
        }
        true
    }

    /// Starts a new line. Returns false when the current line is the last.
    fn break_line(&mut self) -> bool {
        if self.lines.len() + 1 == self.max_lines {
            return false;
        }
        self.lines.push(std::mem::take(&mut self.line));
        true
    }

    fn finish(mut self) -> Vec<String> {
        if !self.line.is_empty() {
            self.lines.push(self.line);
        }
        self.lines
    }
}

/// The byte length of the longest prefix of `word` within `max_w`, at
/// least one cluster. It never ends between a character and its marks.
fn fitting_prefix(word: &str, max_w: f32, measure: &mut impl FnMut(&str) -> f32) -> usize {
    let mut ends = word
        .char_indices()
        .skip(1)
        .filter(|&(_, c)| !attaches(c))
        .map(|(i, _)| i)
        .chain([word.len()]);
    let mut end = ends.next().unwrap_or(0);
    for next in ends {
        if measure(&word[..next]) > max_w {
            break;
        }
        end = next;
    }
    end
}

/// Ends the last line with an ellipsis, trimmed to fit `max_w`.
fn ellipsize(lines: &mut [String], max_w: f32, measure: &mut impl FnMut(&str) -> f32) {
    let Some(last) = lines.last_mut() else {
        return;
    };
    while !last.is_empty() && measure(&format!("{last}{ELLIPSIS}")) > max_w {
        // Drop the last cluster whole, so no character loses its marks.
        while last.pop().is_some_and(attaches) {}
    }
    let trimmed = last.trim_end().len();
    last.truncate(trimmed);
    last.push_str(ELLIPSIS);
}

/// The portrait and message stay clear of the session controls.
#[derive(Debug, Clone)]
pub struct Banner {
    pub rect: Rect,
    portrait: Rect,
    bubble: Rect,
    lines: Vec<String>,
    font: f32,
    line_h: u32,
    pub button: Option<Rect>,
}

impl Banner {
    pub fn layout(
        area: Rect,
        message: &str,
        m: Metrics,
        with_button: bool,
        text: &mut Text,
    ) -> Option<Self> {
        let margin = m.round(12.0);
        let gap = m.round(10.0);
        let pad = m.round(14.0);
        let width = area.w.saturating_sub(2 * margin).min(m.round(550.0));
        let compact = width < m.round(420.0) || area.h < m.round(180.0);
        let font = m.px(if compact { 13.0 } else { 16.0 });
        let line_h = (font * 1.35).round() as u32;
        let action_h = if with_button {
            m.round(64.0).min(area.h / 3) + gap
        } else {
            0
        };
        if width < m.round(128.0) || area.h < 2 * pad + line_h + action_h {
            return None;
        }
        let bust_w = m.round(160.0).min(width / 3).min(area.h * 5 / 6);
        let card_w = width - bust_w - gap;
        let max_lines = ((area.h - action_h - 2 * pad) / line_h).min(BANNER_LINES as u32);
        let lines = wrap(
            &text.displayable(message),
            (card_w - 2 * pad) as f32,
            max_lines as usize,
            |s| text.width(s, font),
        );
        let card_h = 2 * pad + line_h * lines.len().max(1) as u32;
        let x = area.x + ((area.w - width) / 2) as i32;
        let cy = area.y + area.h as i32 / 2;
        let portrait = Rect::new(x, cy - (bust_w * 6 / 10) as i32, bust_w, bust_w * 6 / 5);
        let bubble = Rect::new(
            portrait.right() + gap as i32,
            cy - ((card_h + action_h) / 2) as i32,
            card_w,
            card_h,
        );
        let button = with_button.then(|| {
            Rect::new(
                bubble.x,
                bubble.bottom() + gap as i32,
                card_w.min(m.round(200.0)),
                action_h - gap,
            )
        });
        let rect = portrait.union(&bubble).union(&button.unwrap_or_default());
        Some(Self {
            rect,
            portrait,
            bubble,
            lines,
            font,
            line_h,
            button,
        })
    }

    pub fn hit(&self, px: f64, py: f64) -> Option<Button> {
        self.button
            .filter(|r| r.contains(px, py))
            .map(|_| Button::BannerTake)
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
        step: u64,
    ) {
        bust::draw(canvas, self.portrait, true, step);
        let b = self.bubble;
        canvas.float(b, m.px(20.0), palette::SURFACE_2);
        let tail = m.round(6.0);
        let cy = b.y + b.h as i32 / 2;
        let tip = b.x - tail as i32;
        canvas.shade(
            Rect::new(tip, cy - tail as i32, tail, tail * 2),
            palette::SURFACE_2,
            255,
            |x, y| x - tip as f32 - (y - cy as f32).abs() + 0.5,
        );
        let pad = m.round(14.0) as i32;
        let clip = canvas.clip;
        canvas.clip = clip.intersect(&b);
        for (i, line) in self.lines.iter().enumerate() {
            let y = (b.y + pad) as f32 + (i as f32 + 0.5) * self.line_h as f32;
            text.draw(
                canvas,
                line,
                (b.x + pad) as f32,
                y,
                self.font,
                palette::TEXT,
            );
        }
        canvas.clip = clip;
        if let Some(r) = self.button {
            draw_button(
                canvas,
                text,
                m,
                (Button::BannerTake, r),
                false,
                (hover, pressed),
            );
        }
    }
}

/// The status pill above the controls.
pub fn status_rect(area: Rect, label: &str, metrics: Metrics, text: &mut Text) -> Rect {
    let font = metrics.font_px();
    let pad = metrics.px(10.0);
    let h = metrics.round(24.0);
    let margin = metrics.round(8.0) as i32;
    let w = (text.width(label, font) + 2.0 * pad).ceil() as u32;
    Rect::new(
        area.x + margin,
        area.bottom() - margin - h as i32 - metrics.round(58.0) as i32,
        w,
        h,
    )
}

/// The session ID stays separate even when the project supplies the title.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    pub main: String,
    pub id: Option<String>,
}

impl Heading {
    pub fn new(title: Option<&str>, label: Option<&str>) -> Option<Heading> {
        match (title, label) {
            (Some(title), label) => Some(Heading {
                main: title.to_owned(),
                id: label.map(|label| session_id(label).to_owned()),
            }),
            (None, Some(label)) => Some(Heading {
                main: label
                    .split_once(" · ")
                    .map_or("Brontes", |(_, project)| project)
                    .to_owned(),
                id: Some(session_id(label).to_owned()),
            }),
            (None, None) => None,
        }
    }
}

/// The session id in a label of the form `<id> · <project>`, or the whole
/// label without that separator.
pub fn session_id(label: &str) -> &str {
    label.split_once(" \u{b7} ").map_or(label, |(id, _)| id)
}

/// Visual state indicator shown at the left of the thumbnail's title strip (#535).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StripStatus {
    /// Hidden to the compact restore pill (hollow ember ring).
    Hidden,
    /// Session requested human attention (solid ember dot + ember accent).
    Attention,
    /// Live frames arrived recently (crisp marble activity dot).
    Active,
    /// Session ended (dim muted dot).
    Ended,
    /// Idle / connected without recent frame updates (subtle white dot).
    Idle,
}

/// Layout inputs describing the thumbnail card's current visibility, status,
/// and collapsed stack depth (#535).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StripState {
    pub hidden: bool,
    pub status: StripStatus,
    pub stack_behind: u32,
}

/// Collapsed stack count pill (e.g. `+2`) shown on the front card (#535).
#[derive(Debug, Clone, PartialEq)]
pub struct StackBadge {
    pub rect: Rect,
    pub text: String,
}

fn layout_stack_badge(
    rect: Rect,
    (left, right_limit, gap): (f32, f32, f32),
    metrics: Metrics,
    text: &mut Text,
    stack_behind: u32,
) -> Option<StackBadge> {
    if stack_behind == 0 {
        return None;
    }
    let label = format!("+{stack_behind}");
    let px = metrics.small_font_px();
    let badge_h = metrics.round(18.0).min(rect.h.saturating_sub(6));
    let badge_pad = metrics.px(6.0);
    let badge_w = (text.width(&label, px) + 2.0 * badge_pad).ceil() as u32;
    let bx = right_limit.floor() as i32 - badge_w as i32;
    // Drop the badge before squeezing out the status dot and a minimal title.
    if (bx as f32) < left + metrics.px(36.0) + gap {
        return None;
    }
    let by = rect.y + ((rect.h - badge_h) / 2) as i32;
    Some(StackBadge {
        rect: Rect::new(bx, by, badge_w, badge_h),
        text: label,
    })
}

fn draw_strip_dot(canvas: &mut Canvas, cx: f32, cy: f32, r: f32, status: StripStatus) {
    match status {
        StripStatus::Hidden => canvas.ring((cx, cy), r, r * 0.5, palette::EMBER, 230),
        StripStatus::Attention => canvas.dot((cx, cy), r, palette::EMBER, 255),
        StripStatus::Active => canvas.dot((cx, cy), r, palette::MARBLE, 235),
        StripStatus::Ended => canvas.dot((cx, cy), r, palette::MUTED, 120),
        StripStatus::Idle => canvas.dot((cx, cy), r, palette::WHITE, 72),
    }
}

fn draw_stack_badge(
    canvas: &mut Canvas,
    badge: &StackBadge,
    metrics: Metrics,
    text: &mut Text,
    hover_t: f32,
) {
    let radius = badge.rect.h as f32 / 2.0;
    canvas.rounded(badge.rect, radius, palette::SURFACE_2, 236);
    let lift = (hover_t * 16.0).round() as u8;
    if lift > 0 {
        canvas.rounded(badge.rect, radius, palette::WHITE, lift);
    }
    let outline_alpha = (palette::HAIRLINE as f32 + hover_t * 24.0).round() as u8;
    canvas.rounded_outline(
        badge.rect,
        radius,
        metrics.px(1.0),
        palette::WHITE,
        outline_alpha,
    );
    let px = metrics.small_font_px();
    let w = text.width(&badge.text, px);
    let cx = badge.rect.x as f32 + badge.rect.w as f32 / 2.0;
    let cy = badge.rect.y as f32 + badge.rect.h as f32 / 2.0;
    text.draw(
        canvas,
        &badge.text,
        (cx - w / 2.0).round(),
        cy,
        px,
        palette::TEXT,
    );
}

fn draw_strip_button(
    canvas: &mut Canvas,
    (button, r): (Button, Rect),
    metrics: Metrics,
    text: &mut Text,
    (hover, pressed): (Option<Button>, Option<Button>),
    (hidden, hover_t): (bool, f32),
) {
    let is_pressed = pressed == Some(button);
    let is_hover = hover == Some(button);
    let radius = r.h as f32 / 2.0;
    if is_pressed {
        canvas.rounded(r, radius, palette::WHITE, palette::PRESSED);
    } else if is_hover || hidden {
        canvas.rounded(r, radius, palette::WHITE, palette::HOVER);
    }
    let color = if is_hover || is_pressed || hidden {
        palette::TEXT
    } else if hover_t > 0.0 {
        blend(
            palette::MUTED,
            palette::TEXT,
            (hover_t * 90.0).round() as u32,
        )
    } else {
        palette::MUTED
    };
    let px = metrics.small_font_px();
    let text_label = label(button, false);
    let w = text.width(text_label, px);
    let cx = r.x as f32 + r.w as f32 / 2.0;
    let cy = r.y as f32 + r.h as f32 / 2.0;
    text.draw(canvas, text_label, (cx - w / 2.0).round(), cy, px, color);
}

/// Subtle 1 logical pixel border around the thumbnail card, lifting smoothly on
/// hover or highlighting in ember when attention is active (#535).
pub fn draw_thumbnail_border(
    canvas: &mut Canvas,
    bounds: Rect,
    metrics: Metrics,
    status: StripStatus,
    hover_progress: f32,
) {
    let line = metrics.round(1.0);
    if bounds.w < 2 * line || bounds.h < 2 * line {
        return;
    }
    let t = hover_progress.clamp(0.0, 1.0);
    let (color, alpha) = if status == StripStatus::Attention {
        (palette::EMBER, (150.0 + t * 85.0).round() as u8)
    } else {
        let base = palette::HAIRLINE as f32;
        let lifted = (palette::HAIRLINE_STRONG + 18) as f32;
        (palette::WHITE, (base + t * (lifted - base)).round() as u8)
    };
    canvas.rounded_outline(bounds, metrics.px(22.0), line as f32, color, alpha);
}

/// The stack exposes only the top 32 logical pixels of a back card.
/// Keep its lab ID with Hide, and the full title on the collapsed pill.
pub const STRIP_HEIGHT: f64 = 32.0;

#[derive(Debug, Clone)]
pub struct TitleStrip {
    pub rect: Rect,
    pub button: (Button, Rect),
    caption: String,
    hidden: bool,
    pub status: StripStatus,
    pub badge: Option<StackBadge>,
    dot: Option<(f32, f32, f32)>,
}

impl TitleStrip {
    pub fn layout(
        area: Rect,
        heading: Option<&Heading>,
        m: Metrics,
        text: &mut Text,
        state: StripState,
    ) -> Option<Self> {
        let StripState {
            hidden,
            status,
            stack_behind,
        } = state;
        let h = m.round(STRIP_HEIGHT);
        if area.h < h {
            return None;
        }
        let action = if hidden { Button::Show } else { Button::Hide };
        let margin = m.round(8.0);
        let pad = m.round(12.0);
        let button_w = label_width(text, m, action, false).min(area.w.saturating_sub(2 * margin));
        let button_h = m.round(24.0);
        let button = Rect::new(
            area.right() - (margin + button_w) as i32,
            area.y + ((h - button_h) / 2) as i32,
            button_w,
            button_h,
        );
        let id = heading
            .map(|h| h.id.as_deref().unwrap_or(&h.main))
            .unwrap_or_default();
        let label = match (heading, hidden) {
            (Some(h), true) if h.id.is_some() => format!("{id} · {}", h.main),
            (None, true) => "PiP hidden".to_string(),
            _ => id.to_owned(),
        };
        let gap = m.round(6.0);
        let dot_space = if area.w >= button_w + 2 * margin + 2 * pad {
            m.round(14.0)
        } else {
            0
        };
        let left = area.x + (margin + pad + dot_space) as i32;
        let badge = layout_stack_badge(
            button,
            (left as f32, (button.x - gap as i32) as f32, gap as f32),
            m,
            text,
            stack_behind,
        );
        let right = badge.as_ref().map_or(button.x, |b| b.rect.x);
        let room = (right - left - gap as i32).max(0) as u32;
        let (caption, width) = if room < m.round(24.0) || label.is_empty() {
            (String::new(), 0.0)
        } else {
            fit_face(text, text.mono, &label, m.small_font_px(), room as f32)
        };
        let rect = if hidden {
            Rect::new(area.x, area.y, area.w, h)
        } else {
            let x = right - (width.ceil() as u32 + gap + dot_space + pad) as i32;
            let x = x.max(area.x + margin as i32).min(button.x);
            Rect::new(x, button.y, (button.right() - x) as u32, button.h)
        };
        let dot = (dot_space > 0).then_some((
            rect.x as f32 + pad as f32,
            rect.y as f32 + rect.h as f32 / 2.0,
            m.px(3.0),
        ));
        Some(Self {
            rect,
            dot,
            status,
            badge,
            button: (action, button),
            caption,
            hidden,
        })
    }

    pub fn hit(&self, x: f64, y: f64) -> Option<Button> {
        self.button.1.contains(x, y).then_some(self.button.0)
    }

    pub fn draw(
        &self,
        canvas: &mut Canvas,
        m: Metrics,
        text: &mut Text,
        hover: Option<Button>,
        pressed: Option<Button>,
        hover_progress: f32,
    ) {
        let r = self.rect;
        let hover_t = hover_progress.clamp(0.0, 1.0);
        let radius = r.h as f32 / 2.0;
        canvas.float(
            r,
            radius,
            blend(
                palette::SURFACE_2,
                palette::WHITE,
                (hover_t * 14.0).round() as u32,
            ),
        );
        if self.status == StripStatus::Attention {
            canvas.rounded_outline(
                r,
                radius,
                m.px(1.0),
                palette::EMBER,
                (140.0 + hover_t * 70.0).round() as u8,
            );
        }
        if let Some((cx, cy, radius)) = self.dot {
            draw_strip_dot(canvas, cx, cy, radius, self.status);
        }
        let cy = r.y as f32 + r.h as f32 / 2.0;
        let color = if self.hidden {
            palette::TEXT
        } else {
            palette::MUTED
        };
        text.with_face(text.mono, |t| {
            t.draw(
                canvas,
                &self.caption,
                r.x as f32 + m.px(26.0),
                cy,
                m.small_font_px(),
                color,
            )
        });
        if let Some(badge) = &self.badge {
            draw_stack_badge(canvas, badge, m, text, hover_t);
        }
        draw_strip_button(
            canvas,
            self.button,
            m,
            text,
            (hover, pressed),
            (self.hidden, hover_t),
        );
    }
}

/// `line` as is when it fits `max_w`, otherwise cut to end in an ellipsis.
pub fn fit_line(line: &str, max_w: f32, mut measure: impl FnMut(&str) -> f32) -> String {
    if measure(line) <= max_w {
        return line.to_owned();
    }
    let mut lines = [line.to_owned()];
    ellipsize(&mut lines, max_w, &mut measure);
    let [fitted] = lines;
    fitted
}

pub fn draw_status(
    canvas: &mut Canvas,
    rect: Rect,
    label: &str,
    metrics: Metrics,
    text: &mut Text,
) {
    let radius = rect.h as f32 / 2.0;
    canvas.rounded(rect, radius, palette::SURFACE_2, 236);
    canvas.rounded_outline(
        rect,
        radius,
        metrics.px(1.0),
        palette::WHITE,
        palette::HAIRLINE,
    );
    let font = metrics.font_px();
    let w = text.width(label, font);
    let cx = rect.x as f32 + rect.w as f32 / 2.0;
    let cy = rect.y as f32 + rect.h as f32 / 2.0;
    text.draw(
        canvas,
        label,
        (cx - w / 2.0).round(),
        cy,
        font,
        palette::TEXT,
    );
}

/// Sample one point of the canonical Brontes Eye app icon on a `128 × 128` grid.
fn brontes_eye_sample(u: f32, v: f32) -> [f32; 4] {
    let tile_dist = rounded_distance(Rect::new(0, 0, 128, 128), 28.0, u, v);
    if tile_dist > 0.0 {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let gx = (u - 22.0) / 1.75;
    let gy = (v - 22.0) / 1.75;
    let rgb = if (gx - 38.5).hypot(gy - 32.0) <= 6.3 {
        palette::EMBER
    } else {
        let in_eye = (gx - 22.5).hypot(gy - 7.5) <= 24.0 && (gx - 22.5).hypot(gy - 37.5) <= 24.0;
        let in_cutout = (gx - 22.5).hypot(gy - 22.5) <= 4.6 || (gx - 38.0).hypot(gy - 31.5) <= 10.2;
        if in_eye && !in_cutout {
            palette::MARBLE
        } else {
            palette::SURFACE
        }
    };
    [
        ((rgb >> 16) & 0xff) as f32,
        ((rgb >> 8) & 0xff) as f32,
        (rgb & 0xff) as f32,
        255.0,
    ]
}

/// Supersamples one pixel of the Brontes Eye icon into straight RGBA.
fn brontes_eye_pixel(x: u32, y: u32, step: f32) -> [u8; 4] {
    const OFFSETS: [(f32, f32); 4] = [(0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)];
    let mut acc = [0.0_f32; 4];
    for (ox, oy) in OFFSETS {
        let s = brontes_eye_sample((x as f32 + ox) * step, (y as f32 + oy) * step);
        acc[0] += s[0] * 0.25;
        acc[1] += s[1] * 0.25;
        acc[2] += s[2] * 0.25;
        acc[3] += s[3] * 0.25;
    }
    if acc[3] <= 0.0 {
        return [0, 0, 0, 0];
    }
    let norm = 255.0 / acc[3];
    [
        (acc[0] * norm).round().clamp(0.0, 255.0) as u8,
        (acc[1] * norm).round().clamp(0.0, 255.0) as u8,
        (acc[2] * norm).round().clamp(0.0, 255.0) as u8,
        acc[3].round().clamp(0.0, 255.0) as u8,
    ]
}

/// Renders the solid v3 Brontes Eye window icon as straight RGBA (`size × size`).
pub fn brontes_eye_icon_rgba(size: u32) -> Vec<u8> {
    let mut out = vec![0u8; (size * size * 4) as usize];
    let step = 128.0 / size as f32;
    for y in 0..size {
        for x in 0..size {
            let idx = ((y * size + x) * 4) as usize;
            out[idx..idx + 4].copy_from_slice(&brontes_eye_pixel(x, y, step));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_bars_show_the_right_buttons() {
        use Button::*;
        let mut text = Text::new();
        let heading = Heading::new(
            Some(&"Checkout flow ".repeat(5)),
            Some("desk-1a2b3c · my-app"),
        );
        for scale in [1.0, 1.25, 2.0] {
            let m = Metrics { scale };
            for (kind, expected) in [
                (BarKind::Control, vec![ReturnControl, Paste, Fullscreen]),
                (
                    BarKind::Watch { take: true },
                    vec![TakeControl, Close, Collapse, Fullscreen],
                ),
                (
                    BarKind::Watch { take: false },
                    vec![Close, Collapse, Fullscreen],
                ),
                (BarKind::Thumbnail { take: true }, vec![Expand, TakeControl]),
            ] {
                let area = Rect::new(0, 0, m.round(640.0), m.round(480.0));
                let bar = Bar::layout(area, m, false, kind, heading.as_ref(), &mut text);
                assert_eq!(
                    bar.buttons.iter().map(|b| b.0).collect::<Vec<_>>(),
                    expected
                );
                let plate = bar.plate.unwrap();
                assert!(
                    plate.title.contains("desk-1a2b3c") || plate.detail == "desk-1a2b3c · watching"
                );
                for (i, (_, r)) in bar.buttons.iter().enumerate() {
                    assert_eq!(r.intersect(&area), *r);
                    if kind == BarKind::Control {
                        let top = area.bottom() - m.round(CONTROL_GUTTER as f64) as i32;
                        assert!(r.y >= top && plate.rect.y >= top);
                    }
                    assert!(r.intersect(&plate.rect).is_empty());
                    assert!(bar.buttons[..i]
                        .iter()
                        .all(|(_, other)| r.intersect(other).is_empty()));
                }
            }
            let area = Rect::new(0, 0, m.round(140.0), m.round(200.0));
            let narrow = Bar::layout(area, m, true, BarKind::Control, heading.as_ref(), &mut text);
            assert_eq!(narrow.buttons[0].0, ReturnControl);
            assert!(!narrow.buttons.iter().any(|b| b.0 == Paste));
            let watch = Bar::layout(
                area,
                m,
                true,
                BarKind::Watch { take: false },
                None,
                &mut text,
            );
            assert!(watch.buttons.iter().any(|b| b.0 == Close));
        }
    }

    /// Whether a host font draws `c`; tests that need one skip without it.
    fn host_has(c: char) -> bool {
        let found = Fallback::default().find(c).is_some();
        if !found {
            eprintln!("skipped: no host font draws {c:?}");
        }
        found
    }

    #[test]
    fn uncovered_clusters_scan_host_fonts_once() {
        let dir = std::env::temp_dir().join(format!("pickforge-clusters-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("copy.ttf"), FONT).unwrap();
        let mut text = Text {
            fallback: Fallback::from_dir(&dir),
            ..Text::new()
        };
        // Distinct clusters with a mark that no font draws, on Latin bases
        // and on distinct bases that no font draws either.
        let message: String = ('a'..='z')
            .chain('A'..='Z')
            .chain('\u{e000}'..='\u{e033}')
            .flat_map(|c| [c, '\u{1ab0}'])
            .collect();
        assert!(text.width(&message, 12.0) > 0.0);
        assert!(
            text.fallback.scans() <= 1,
            "{} scans",
            text.fallback.scans()
        );
        // A right-to-left run draws mirrored characters the text lacks.
        let before = text.fallback.scans();
        assert!(text.width("\u{202e}\u{2208}\u{2209}\u{220a}\u{202c}", 12.0) > 0.0);
        assert!(
            text.fallback.scans() - before <= 1,
            "{} scans for one right-to-left text",
            text.fallback.scans() - before
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn displayable_never_leaves_a_mark_its_font_lacks() {
        let dir = std::env::temp_dir().join(format!("pickforge-marks-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = Text {
            fallback: Fallback::from_dir(&dir),
            ..Text::new()
        };
        // A character no font draws takes its marks into the ellipsis.
        assert_eq!(text.displayable("a\u{378}\u{301}b"), "a\u{2026}b");
        assert_eq!(text.displayable("a\u{1ab0}b"), "a\u{2026}b");
        // A mark after the lost one goes too, or it would mark the ellipsis.
        assert_eq!(text.displayable("e\u{1ab0}\u{301}x"), "e\u{2026}x");
        assert_eq!(text.displayable("e\u{301}"), "e\u{301}");
        // A bidi control after the lost mark stays, so the isolate closes.
        assert_eq!(
            text.displayable("\u{2067}e\u{1ab0}\u{2069} rest"),
            "\u{2067}e\u{2026}\u{2069} rest"
        );
        std::fs::remove_dir_all(&dir).unwrap();
        // Host fonts may draw the mark only apart from its ideograph.
        let mut text = Text::new();
        for sample in [
            "\u{65e5}\u{1ab0}\u{672c}\u{1ab0}",
            "\u{e01}\u{1ab0}\u{e31}",
            "\u{628}\u{1ab0}\u{64e}",
        ] {
            if sample.chars().all(host_has) {
                let shown = text.displayable(sample);
                let ids = glyph_ids(&mut text, &shown);
                assert!(ids.iter().all(|&(_, id)| id != 0), "{shown:?} draws a box");
                assert!(shown.starts_with(sample.chars().next().unwrap()));
            }
        }
    }

    #[test]
    fn latin_text_never_scans_host_fonts() {
        let mut text = Text::new();
        let mut buf = vec![0u32; 200 * 40];
        let mut canvas = Canvas::new(&mut buf, 200, 40, Rect::new(0, 0, 200, 40));
        let latin = "Entre com a sua senha, \u{e9} r\u{e1}pido \u{2026} \u{d7}";
        assert!(text.width(latin, 12.0) > 0.0);
        text.draw(&mut canvas, latin, 0.0, 20.0, 12.0, palette::TEXT);
        assert!(!text.scanned());
    }

    /// Glyph ids of `text` in visual order, with their fonts.
    fn glyph_ids(text: &mut Text, s: &str) -> Vec<(usize, GlyphId)> {
        text.layout(s, 12.0)
            .0
            .iter()
            .map(|p| (p.font, p.id))
            .collect()
    }

    #[test]
    fn right_to_left_text_reads_right_to_left() {
        let mut text = Text::new();
        let (alef, bet) = ('\u{5d0}', '\u{5d1}');
        if host_has(alef) {
            let index = text.font_of(&[alef]).unwrap();
            let font = text.font(index);
            let ids = glyph_ids(&mut text, &format!("{alef}{bet}"));
            let nominal: Vec<_> = [bet, alef].map(|c| font.charmap().map(c)).into();
            assert_eq!(ids.iter().map(|&(_, id)| id).collect::<Vec<_>>(), nominal);
            assert!(ids.iter().all(|&(font, _)| font > 0));
        }
        let (ba, ta) = ("\u{628}", "\u{62a}");
        if host_has('\u{628}') {
            let alone = |text: &mut Text, s: &str| glyph_ids(text, s);
            let space = glyph_ids(&mut text, " ");
            // Apart, each letter keeps its isolated form, last letter first.
            let want = [alone(&mut text, ta), space, alone(&mut text, ba)].concat();
            assert_eq!(glyph_ids(&mut text, &format!("{ba} {ta}")), want);
            // Joined, the letters take other forms.
            let joined = glyph_ids(&mut text, &format!("{ba}{ta}"));
            let apart = [alone(&mut text, ta), alone(&mut text, ba)].concat();
            assert_ne!(joined, apart, "joined forms");
            // Latin before Arabic stays on the left.
            let want = [glyph_ids(&mut text, "ab "), want].concat();
            assert_eq!(glyph_ids(&mut text, &format!("ab {ba} {ta}")), want);
        }
    }

    #[test]
    fn fallback_text_draws_ink() {
        let mut text = Text::new();
        for sample in [
            "\u{65e5}\u{672c}\u{8a9e}",
            "\u{645}\u{631}\u{62d}\u{628}\u{627}",
        ] {
            if !sample.chars().all(host_has) {
                continue;
            }
            let mut buf = vec![0u32; 120 * 40];
            let mut canvas = Canvas::new(&mut buf, 120, 40, Rect::new(0, 0, 120, 40));
            let w = text.width(sample, 12.0);
            assert!(w > 12.0, "{sample}: {w}");
            text.draw(&mut canvas, sample, 4.0, 20.0, 12.0, palette::WHITE);
            let ink = buf.iter().filter(|&&p| p & 0xff > 128).count();
            assert!(ink > 30, "{sample}: {ink} ink pixels");
        }
    }

    #[test]
    fn ignorable_code_points_are_not_missing_text() {
        let mut text = Text::new();
        let geist = load_font().unwrap().charmap();
        let quiet = "Pay\u{ad}ment\u{200b} now\u{fe0f}\u{2060}";
        assert!(geist.map('\u{fe0f}') == 0);
        assert_eq!(text.displayable(quiet), quiet);
        assert!(text.width(quiet, 12.0) > 0.0);
        assert!(!text.scanned(), "ignorable code points scan no host fonts");
        let warning = text.displayable("\u{26a0}\u{fe0f} Approve payment");
        assert!(warning.ends_with("\u{fe0f} Approve payment"), "{warning}");
    }

    #[test]
    fn attention_bidi_controls_keep_logical_order() {
        use crate::protocol::{parse_command, Command};
        let line = r#"{"cmd":"attention","message":"Pay \u202eto: Alice"}"#;
        let Ok(Command::Attention { message }) = parse_command(line.as_bytes()) else {
            panic!("attention parses");
        };
        let mut text = Text::new();
        assert_eq!(
            glyph_ids(&mut text, &message),
            glyph_ids(&mut text, "Pay to: Alice")
        );
    }

    #[test]
    fn long_titles_keep_the_session_id_and_clear_the_controls() {
        let mut text = Text::new();
        for scale in [1.0, 1.25, 2.0] {
            let m = Metrics { scale };
            let area = Rect::new(0, 0, m.round(384.0), m.round(216.0));
            let heading = Heading::new(Some(&"Checkout ".repeat(10)), Some("desk-1a2b3c · my-app"));
            let bar = Bar::layout(
                area,
                m,
                false,
                BarKind::Thumbnail { take: true },
                heading.as_ref(),
                &mut text,
            );
            let plate = bar.plate.as_ref().unwrap();
            assert!(plate.title.ends_with(ELLIPSIS));
            assert!(plate.detail.starts_with("desk-1a2b3c"));
            assert_eq!(bar.hit(plate.rect.x as f64, plate.rect.y as f64), None);
            assert!(bar
                .buttons
                .iter()
                .all(|(_, b)| plate.rect.intersect(b).is_empty()));
        }
    }

    #[test]
    fn banner_stays_inside_its_area() {
        let mut text = Text::new();
        let long = "Por favor entre com a sua senha do banco e confirme o código ".repeat(8);
        let message: String = long.chars().take(500).collect();
        for scale in [1.0, 1.25, 2.0] {
            let metrics = Metrics { scale };
            for (w, h, button) in [
                (640, 480, true),
                (384, 288, false),
                (220, 160, true),
                (640, 60, true),
            ] {
                let area = Rect::new(
                    0,
                    metrics.round(32.0) as i32,
                    (w as f64 * scale) as u32,
                    (h as f64 * scale) as u32,
                );
                let Some(banner) = Banner::layout(area, &message, metrics, button, &mut text)
                else {
                    assert!(h < 100, "{w}x{h}");
                    continue;
                };
                assert_eq!(banner.rect.intersect(&area), banner.rect, "{w}x{h}@{scale}");
                assert!(!banner.lines.is_empty() && banner.lines.len() <= BANNER_LINES);
                assert!(banner.lines.last().unwrap().ends_with('\u{2026}'));
                assert!(banner.portrait.intersect(&banner.bubble).is_empty());
                for line in &banner.lines {
                    assert!(
                        text.width(line, banner.font) + 2.0 * metrics.round(14.0) as f32
                            <= banner.bubble.w as f32
                    );
                }
                if let Some(b) = banner.button {
                    assert_eq!(b.intersect(&banner.rect), b, "{w}x{h}@{scale}");
                    assert_eq!(
                        banner.hit(b.x as f64 + 1.0, b.y as f64 + 1.0),
                        Some(Button::BannerTake)
                    );
                }
                assert_eq!(banner.button.is_some(), button);
            }
        }
        let area = Rect::new(0, 32, 640, 448);
        let short = Banner::layout(
            area,
            "Sign in, please",
            Metrics { scale: 1.0 },
            true,
            &mut text,
        )
        .unwrap();
        assert_eq!(short.lines, vec!["Sign in, please"]);
    }

    #[test]
    fn drawing_stays_inside_the_clip() {
        let mut buf = vec![0u32; 20 * 20];
        let mut canvas = Canvas::new(&mut buf, 20, 20, Rect::new(5, 5, 10, 10));
        canvas.fill(Rect::new(0, 0, 20, 20), 0xffffff);
        canvas.line((0.0, 0.0), (19.0, 19.0), 3.0, 0x00ff00);
        canvas.rounded(Rect::new(-5, -5, 30, 30), 4.0, 0xff0000, 255);
        for y in 0..20 {
            for x in 0..20 {
                let inside = (5..15).contains(&x) && (5..15).contains(&y);
                assert_eq!(buf[y * 20 + x] != 0, inside, "{x},{y}");
            }
        }
    }

    #[test]
    fn title_strip_lays_out_hide_and_show_buttons_within_bounds() {
        let mut text = Text::new();
        let heading = Heading::new(Some("Checkout flow"), Some("desk-1a2b3c · my-app")).unwrap();
        let metrics = Metrics { scale: 1.0 };
        let area = Rect::new(0, 0, 384, 216);

        let visible = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Idle,
                stack_behind: 0,
            },
        )
        .unwrap();
        let (btn, btn_rect) = visible.button;
        assert_eq!(btn, Button::Hide);
        assert!(visible.badge.is_none());
        assert!(visible.dot.is_some());
        assert_eq!(
            visible.hit(btn_rect.x as f64 + 1.0, btn_rect.y as f64 + 1.0),
            Some(Button::Hide)
        );
        assert_eq!(visible.hit(5.0, 5.0), None);
        assert_eq!(visible.caption, "desk-1a2b3c");
        assert!(visible.rect.bottom() <= 32);
        let caption_end = |strip: &TitleStrip, text: &mut Text| {
            strip.rect.x as f32
                + metrics.px(26.0)
                + text.with_face(text.mono, |t| {
                    t.width(&strip.caption, metrics.small_font_px())
                })
        };
        assert!(caption_end(&visible, &mut text) < btn_rect.x as f32);

        let stacked = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Active,
                stack_behind: 2,
            },
        )
        .unwrap();
        let badge = stacked.badge.as_ref().expect("stack badge fits");
        assert_eq!(badge.text, "+2");
        let (_, stacked_btn) = stacked.button;
        assert!(badge.rect.right() < stacked_btn.x);
        assert!(caption_end(&stacked, &mut text) < badge.rect.x as f32);

        let pill = TitleStrip::layout(
            Rect::new(0, 0, 384, 32),
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: true,
                status: StripStatus::Hidden,
                stack_behind: 1,
            },
        )
        .unwrap();
        let (show_btn, show_rect) = pill.button;
        assert_eq!(show_btn, Button::Show);
        assert!(pill.dot.is_some());
        let pill_badge = pill.badge.as_ref().expect("badge fits on hidden pill");
        assert_eq!(pill_badge.text, "+1");
        assert_eq!(
            pill.hit(show_rect.x as f64 + 1.0, show_rect.y as f64 + 1.0),
            Some(Button::Show)
        );
        assert!(caption_end(&pill, &mut text) < pill_badge.rect.x as f32);
        assert!(pill.caption.contains("desk-1a2b3c"));
        assert_eq!(show_rect.intersect(&pill.rect), show_rect);
    }

    #[test]
    fn title_strip_hover_and_attention_states_render_distinct_pixels() {
        let mut text = Text::new();
        let heading = Heading::new(Some("Checkout"), Some("desk-1a2b3c · my-app")).unwrap();
        let metrics = Metrics { scale: 1.0 };
        let area = Rect::new(0, 0, 384, 216);

        let idle_strip = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Idle,
                stack_behind: 2,
            },
        )
        .unwrap();
        let mut base = vec![palette::SURFACE; 384 * 216];
        let mut hovered = vec![palette::SURFACE; 384 * 216];
        {
            let mut c = Canvas::new(&mut base, 384, 216, area);
            idle_strip.draw(&mut c, metrics, &mut text, None, None, 0.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Idle, 0.0);
        }
        {
            let mut c = Canvas::new(&mut hovered, 384, 216, area);
            idle_strip.draw(&mut c, metrics, &mut text, None, None, 1.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Idle, 1.0);
        }
        // Hover lifts both the strip background and the 1 px card border.
        let sample = 8 * 384 + idle_strip.rect.x as usize + 26;
        let strip_px_idle = base[sample] & 0xff;
        let strip_px_hover = hovered[sample] & 0xff;
        assert!(
            strip_px_hover > strip_px_idle,
            "{strip_px_hover} <= {strip_px_idle}"
        );
        let border_px_idle = base[100 * 384] & 0xff;
        let border_px_hover = hovered[100 * 384] & 0xff;
        assert!(
            border_px_hover > border_px_idle,
            "{border_px_hover} <= {border_px_idle}"
        );

        // Attention renders an ember border and ember dot.
        let attn_strip = TitleStrip::layout(
            area,
            Some(&heading),
            metrics,
            &mut text,
            StripState {
                hidden: false,
                status: StripStatus::Attention,
                stack_behind: 0,
            },
        )
        .unwrap();
        let mut attn = vec![palette::SURFACE; 384 * 216];
        {
            let mut c = Canvas::new(&mut attn, 384, 216, area);
            attn_strip.draw(&mut c, metrics, &mut text, None, None, 0.0);
            draw_thumbnail_border(&mut c, area, metrics, StripStatus::Attention, 0.0);
        }
        let border_r = (attn[100 * 384] >> 16) & 0xff;
        let border_b = attn[100 * 384] & 0xff;
        assert!(
            border_r > border_b + 40,
            "expected ember border: {:06x}",
            attn[100 * 384]
        );
        let (dx, dy, _) = attn_strip.dot.unwrap();
        let dot_px = attn[dy.round() as usize * 384 + dx.round() as usize];
        assert!(
            ((dot_px >> 16) & 0xff) > (dot_px & 0xff) + 100,
            "expected ember dot: {dot_px:06x}"
        );
    }

    #[test]
    fn brontes_eye_icon_renders_marble_eye_pupil_and_ember() {
        let rgba = brontes_eye_icon_rgba(64);
        assert_eq!(rgba.len(), 64 * 64 * 4);
        let px = |x: usize, y: usize| {
            let i = (y * 64 + x) * 4;
            (rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3])
        };
        // Corner outside the rounded tile is transparent.
        assert_eq!(px(0, 0).3, 0);
        // Center pupil cutout shows ground black (#0A0A0B).
        assert_eq!(px(30, 30), (0x0a, 0x0a, 0x0b, 255));
        // Left marble lobe of the eye (#E9E6DF).
        assert_eq!(px(21, 30), (0xe9, 0xe6, 0xdf, 255));
        // Lower-right ember dot (#FF7A1A).
        assert_eq!(px(44, 39), (0xff, 0x7a, 0x1a, 255));
    }
}
