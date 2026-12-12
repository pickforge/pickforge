//! Windowed smoke tests through the real binary, on two Xvfb servers.

#![cfg(target_os = "linux")]

mod common;
#[path = "common/viewer.rs"]
mod viewer;

use common::{near, wait_until, xvfb_ready, Painter, Xvfb};
use pickforge_viewer::capture::Frame;
use std::thread;
use std::time::{Duration, Instant};
use viewer::*;

#[test]
fn watches_a_session_then_shows_session_end() {
    if !xvfb_ready("watches_a_session") {
        return;
    }
    let mut session = Xvfb::start("640x480x24");
    let host = Xvfb::start("1280x1024x24");
    let painter = paint_session(&session);
    let class = "pickforge-viewer-smoke";
    let mut viewer = Viewer::spawn(&session, host.display, class, "self", "1");

    let ready = viewer.expect("ready");
    assert_eq!(ready["backend"], "x11");
    assert_eq!(ready["pid"], viewer.child.id());
    assert_eq!(ready["scale"], 1.0);
    assert_eq!(ready["version"], env!("CARGO_PKG_VERSION"));

    let mut screen = Screen::new(host.display);
    let thumb = screen.wait_size(class, 384, 288);
    let shot = screen.shot();
    assert_near(&shot, thumb, 300, 60, BLUE, "top half");
    assert_near(&shot, thumb, 300, 230, YELLOW, "bottom half");
    assert_near(&shot, thumb, 48, 48, WHITE, "white square");
    save(&shot, thumb, "thumbnail.png");

    // Drawing in the session reaches the window.
    painter.fill(400, 300, 100, 100, RED);
    assert!(
        wait_until(WAIT, || near(at(&screen.shot(), thumb, 270, 210), RED, 12)),
        "live update"
    );

    // A click expands the window to the session size.
    screen.click(thumb.x + 300, thumb.y + 100);
    assert_eq!(viewer.expect("mode")["mode"], "expanded");
    let expanded = screen.wait_size(class, 640, 480);
    let shot = screen.wait_color(expanded, 200, 10, BLUE);
    assert_near(&shot, expanded, 320, 100, BLUE, "full-bleed image");
    assert_near(&shot, expanded, 450, 350, RED, "live content");

    // Hovering a button changes its look.
    let close = (expanded.w - 26, 26);
    let plain = at(&shot, expanded, close.0 - 9, close.1);
    screen.move_to(expanded.x + close.0 as i32, expanded.y + close.1 as i32);
    assert!(
        wait_until(WAIT, || at(&screen.shot(), expanded, close.0 - 9, close.1)
            != plain),
        "hover state"
    );
    save(&screen.shot(), expanded, "expanded.png");
    screen.move_to(expanded.x + 300, expanded.y + 200);

    // The session ends: the last frame stays and the status shows it.
    let pill = (24, 480 - 78);
    assert_near(
        &screen.shot(),
        expanded,
        pill.0,
        pill.1,
        YELLOW,
        "before the status",
    );
    session.stop();
    assert_eq!(viewer.expect("sessionEnded")["reason"], "x11-eof");
    assert!(
        wait_until(WAIT, || !near(
            at(&screen.shot(), expanded, pill.0, pill.1),
            YELLOW,
            40
        )),
        "status pill"
    );
    let shot = screen.shot();
    assert_near(&shot, expanded, 320, 100, BLUE, "last frame kept");
    save(&shot, expanded, "session-ended.png");

    // End of file on stdin exits within one second.
    let start = Instant::now();
    drop(viewer.stdin.take());
    assert_eq!(viewer.wait_exit(Duration::from_secs(3)), Some(0));
    let took = start.elapsed();
    assert!(took < Duration::from_secs(1), "exit took {took:?}");
}

#[test]
fn host_placement_asks_before_resizing() {
    if !xvfb_ready("host_placement") {
        return;
    }
    let session = Xvfb::start("640x480x24");
    let host = Xvfb::start("1280x1024x24");
    let _painter = paint_session(&session);
    let class = "pickforge-viewer-host";
    let mut viewer = Viewer::spawn(&session, host.display, class, "host", "1");
    viewer.expect("ready");
    let screen = Screen::new(host.display);
    let thumb = screen.wait_size(class, 384, 288);

    screen.click(thumb.x + 200, thumb.y + 100);
    viewer.expect("expandRequested");
    viewer.expect_quiet(Duration::from_millis(300));
    assert_eq!(screen.find(class).map(|p| (p.w, p.h)), Some((384, 288)));

    viewer.send(r#"{"cmd":"setMode","mode":"expanded","width":500,"height":407,"note":"extra"}"#);
    assert_eq!(viewer.expect("mode")["mode"], "expanded");
    let expanded = screen.wait_size(class, 500, 407);

    // Unknown and malformed lines are ignored.
    viewer.send(r#"{"cmd":"later","message":"later"}"#);
    viewer.send("not json");
    viewer.send(r#"{"cmd":"status","code":"stopping"}"#);

    // Esc collapses in watch mode.
    screen.focus(expanded);
    thread::sleep(Duration::from_millis(100));
    screen.press_escape();
    viewer.expect("collapseRequested");

    viewer.send(r#"{"cmd":"setMode","mode":"thumbnail"}"#);
    assert_eq!(viewer.expect("mode")["mode"], "thumbnail");
    screen.wait_size(class, 384, 288);

    viewer.send(r#"{"cmd":"shutdown"}"#);
    assert_eq!(viewer.wait_exit(Duration::from_secs(3)), Some(0));
}

#[test]
fn close_button_reports_closed_and_exits() {
    if !xvfb_ready("close_button") {
        return;
    }
    let session = Xvfb::start("640x480x24");
    let host = Xvfb::start("1280x1024x24");
    let _painter = paint_session(&session);
    let class = "pickforge-viewer-close";
    let mut viewer = Viewer::spawn(&session, host.display, class, "self", "1");
    viewer.expect("ready");
    let screen = Screen::new(host.display);
    let thumb = screen.wait_size(class, 384, 288);
    screen.click(thumb.x + 200, thumb.y + 100);
    viewer.expect("mode");
    let expanded = screen.wait_size(class, 640, 480);
    screen.click(expanded.x + 640 - 26, expanded.y + 26);
    viewer.expect("closed");
    assert_eq!(viewer.wait_exit(Duration::from_secs(3)), Some(0));
}

/// Bright text pixels in a `w` by `h` area at `(x, y)` of the window.
fn ink(frame: &Frame, window: Placed, x: u32, y: u32, w: u32, h: u32) -> usize {
    ink_over(frame, window, (x, y, w, h), 160)
}

/// Pixels in an area whose every channel is over `floor`.
fn ink_over(frame: &Frame, window: Placed, area: (u32, u32, u32, u32), floor: u32) -> usize {
    let (x, y, w, h) = area;
    let mut count = 0;
    for py in y..y + h {
        for px in x..x + w {
            let p = at(frame, window, px, py);
            let low = [p >> 16, p >> 8, p].map(|c| c & 0xff).into_iter().min();
            if low.unwrap_or(0) > floor {
                count += 1;
            }
        }
    }
    count
}

/// The muted session id is grey, between the dark strip and bright text.
const MUTED_FLOOR: u32 = 64;

#[test]
fn shows_the_title_and_reports_hover() {
    if !xvfb_ready("title_and_hover") {
        return;
    }
    let session = Xvfb::start("640x480x24");
    let host = Xvfb::start("1280x1024x24");
    // A plain session, so only text is bright.
    let _painter = Painter::new(session.display, 0, 0, 640, 480, BLUE);
    let class = "pickforge-viewer-title";
    let label = "desk-1a2b3c \u{b7} my-app";
    let mut viewer = Viewer::spawn_with(
        &session,
        host.display,
        class,
        "self",
        "1",
        &["--label", label, "--title", "Checkout flow"],
    );
    viewer.expect("ready");
    let mut screen = Screen::new(host.display);
    let thumb = screen.wait_size(class, 384, 288);
    assert_eq!(
        screen.title(thumb),
        "Checkout flow \u{b7} desk-1a2b3c \u{b7} my-app \u{b7} Pickforge viewer"
    );

    // A floating nameplate leaves the top edge clear except for the stack ID and Hide.
    let mut shot = screen.shot();
    let drawn = wait_until(WAIT, || {
        shot = screen.shot();
        ink(&shot, thumb, 56, 234, 130, 24) > INK
    });
    assert!(drawn, "title ink");
    let dark = at(&shot, thumb, 80, 232);
    assert!(
        [dark >> 16, dark >> 8, dark]
            .iter()
            .all(|c| c & 0xff < 0x30),
        "strip {dark:06x}"
    );
    assert_near(&shot, thumb, 200, 40, BLUE, "image below the strip");
    let id = ink_over(&shot, thumb, (230, 0, 95, 32), MUTED_FLOOR);
    assert!(id > INK, "id ink {id}");
    assert_eq!(ink(&shot, thumb, 230, 0, 95, 32), 0, "the id is muted");
    assert!(
        ink_over(&shot, thumb, (326, 0, 56, 32), MUTED_FLOOR) > 0,
        "hide button at the right"
    );
    save(&shot, thumb, "title-strip.png");

    // setTitle changes the window title and nameplate.
    viewer.send(r#"{"cmd":"setTitle","title":"YouTube channel analytics, a much longer title"}"#);
    let mut title = String::new();
    assert!(
        wait_until(WAIT, || {
            title = screen.title(thumb);
            title.starts_with("YouTube channel analytics")
        }),
        "window title {title:?}"
    );
    let wide = wait_until(WAIT, || ink(&screen.shot(), thumb, 170, 235, 22, 20) > 0);
    assert!(wide, "longer title ink");
    save(&screen.shot(), thumb, "title-strip-long.png");
    viewer.send(r#"{"cmd":"setTitle","title":""}"#);
    assert!(
        wait_until(WAIT, || screen.title(thumb)
            == "desk-1a2b3c \u{b7} my-app \u{b7} Pickforge viewer"),
        "label alone"
    );
    let gone = wait_until(WAIT, || ink(&screen.shot(), thumb, 150, 235, 42, 20) == 0);
    assert!(gone, "short project name replaces the title");
    assert!(
        ink_over(&screen.shot(), thumb, (230, 0, 95, 32), MUTED_FLOOR) > INK,
        "the stack keeps its ID"
    );
    save(&screen.shot(), thumb, "title-strip-label.png");
    viewer.send(r#"{"cmd":"setTitle","title":"Checkout flow"}"#);

    // Hover: motion inside reports once, leaving reports once.
    // An entry alone, as when a window moves under a still pointer, is no hover.
    screen.move_to(thumb.x + 200, thumb.y + 150);
    viewer.expect_silent(Duration::from_millis(400));
    screen.move_to(thumb.x + 205, thumb.y + 155);
    assert_eq!(viewer.expect("hover")["inside"], true);
    screen.move_to(thumb.x + 210, thumb.y + 160);
    screen.move_to(thumb.x + 600, thumb.y + 600);
    assert_eq!(viewer.expect("hover")["inside"], false, "no repeat");
    screen.move_to(thumb.x + 200, thumb.y + 150);
    screen.move_to(thumb.x + 205, thumb.y + 155);
    assert_eq!(viewer.expect("hover")["inside"], true);

    // Expanding ends the hover; the bar shows the caption.
    screen.click(thumb.x + 200, thumb.y + 150);
    assert_eq!(viewer.expect("hover")["inside"], false);
    assert_eq!(viewer.expect("mode")["mode"], "expanded");
    let expanded = screen.wait_size(class, 640, 480);
    let mut shot = screen.wait_color(expanded, 200, 10, BLUE);
    let caption = wait_until(WAIT, || {
        shot = screen.shot();
        ink(&shot, expanded, 56, 426, 130, 24) > INK
    });
    assert!(caption, "bar caption");
    save(&shot, expanded, "bar-caption.png");
    screen.move_to(expanded.x + 300, expanded.y + 300);
    screen.move_to(expanded.x + 900, expanded.y + 900);
    viewer.expect_silent(Duration::from_millis(300));

    viewer.send(r#"{"cmd":"shutdown"}"#);
    assert_eq!(viewer.wait_exit(Duration::from_secs(3)), Some(0));
}

/// Bright pixels that drawn text leaves. The embedded font alone leaves
/// at most a few dozen: an ellipsis in the label and thin missing-glyph
/// boxes in the banner.
const INK: usize = 60;

#[test]
fn repaints_an_uncovered_thumbnail() {
    if !xvfb_ready("uncovered_thumbnail") {
        return;
    }
    let session = Xvfb::start("640x480x24");
    let host = Xvfb::start("1280x1024x24");
    let _painter = paint_session(&session);
    let class = "pickforge-viewer-uncovered";
    let label = "desk-1a2b3c \u{b7} my-app";
    let mut viewer = Viewer::spawn_with(
        &session,
        host.display,
        class,
        "self",
        "1",
        &["--label", label, "--title", "Checkout flow"],
    );
    viewer.expect("ready");
    let mut screen = Screen::new(host.display);
    let thumb = screen.wait_size(class, 384, 288);
    let drawn = wait_until(WAIT, || {
        let shot = screen.shot();
        near(at(&shot, thumb, 192, 200), YELLOW, 12) && ink(&shot, thumb, 56, 234, 130, 24) > INK
    });
    assert!(drawn, "initial thumbnail");

    // Cover the left of the thumbnail, including the nameplate, while
    // leaving the rest visible so capture does not pause and refetch.
    let (x, y) = (thumb.x as i16, thumb.y as i16);
    let cover = Painter::new(host.display, x, y, 180, 270, RED);
    screen.wait_color(thumb, 100, 245, RED);
    screen.wait_color(thumb, 100, 80, RED);
    drop(cover);

    let mut shot = screen.shot();
    let repainted = wait_until(WAIT, || {
        shot = screen.shot();
        near(at(&shot, thumb, 100, 80), BLUE, 12) && ink(&shot, thumb, 56, 234, 130, 24) > INK
    });
    assert!(repainted, "uncovered area and nameplate repainted");
    assert_near(&shot, thumb, 48, 48, WHITE, "uncovered white square");
    assert_near(&shot, thumb, 192, 200, YELLOW, "bottom half kept");

    viewer.send(r#"{"cmd":"shutdown"}"#);
    assert_eq!(viewer.wait_exit(Duration::from_secs(3)), Some(0));
}
