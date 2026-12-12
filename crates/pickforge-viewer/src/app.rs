//! The window: winit events, softbuffer presentation, modes and the stdio
//! host channel.

use crate::args::{self, Config, Placement};
use crate::capture::{Capture, Control, CursorImage, Shared};
use crate::clipboard::{self, PasteStop, Refusal, Secret};
use crate::control::{Controller, Effect, Note};
use crate::data_device::DataDevice;
use crate::geometry::{self, Rect};
use crate::input::{self, InjectError, Injector};
use crate::keysyms::{self, named};
use crate::protocol::{
    self, Backend, Command, Event, HostMode, Line, LineReader, Mode, StatusCode,
};
use crate::pulse::Pulse;
use crate::scale::Scaler;
use crate::ui::{
    self, cursor, palette, Banner, Bar, BarKind, Button, Canvas, Heading, Metrics, StripState,
    StripStatus, Text, TitleStrip,
};
use crate::{procstat, EXIT_DISPLAY, EXIT_NO_WINDOW_SYSTEM};
use softbuffer::{Context, Surface};
use std::collections::HashMap;
use std::io;
use std::num::NonZeroU32;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalSize};
use winit::event::{
    ElementState, Ime, KeyEvent, Modifiers, MouseButton, MouseScrollDelta, StartCause, WindowEvent,
};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, KeyLocation, NamedKey, PhysicalKey};
use winit::platform::wayland::{ActiveEventLoopExtWayland, WindowAttributesExtWayland};
use winit::platform::x11::WindowAttributesExtX11;
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::{CursorIcon, Fullscreen, Icon, Window, WindowAttributes, WindowId};
use x11rb::protocol::xproto::{ConnectionExt as _, MapState};
use x11rb::rust_connection::RustConnection;

/// Refresh X11 mapping and iconic state even without window events.
const X11_PAUSE_INTERVAL: Duration = Duration::from_millis(250);
/// A redraw waiting this long for a frame callback means capture pauses.
const HIDDEN_AFTER: Duration = Duration::from_millis(500);
/// After stdin closes, the process exits by this deadline even if the
/// event loop is stuck.
const STDIN_EXIT_DEADLINE: Duration = Duration::from_millis(900);
/// Characters a paste types per turn of the event loop, so a revoke that
/// arrives meanwhile stops it within one step.
const PASTE_STEP: usize = 32;
/// A clipboard read without an answer by then is given up.
const PASTE_READ_LIMIT: Duration = Duration::from_secs(2);
/// Duration of the smooth thumbnail hover highlight transition (#535).
const HOVER_ANIM_DURATION: Duration = Duration::from_millis(140);
/// Frame interval while the hover highlight is animating (~60 fps, #535).
const HOVER_ANIM_FRAME: Duration = Duration::from_millis(16);
/// How long a thumbnail's activity dot stays lit after a live frame arrives (#535).
const ACTIVITY_WINDOW: Duration = Duration::from_secs(2);

/// Eased 0.0..=1.0 transition for thumbnail hover highlight and border (#535).
/// Sleeps completely once settled so idle viewers use zero CPU.
#[derive(Debug, Clone, Copy)]
struct HoverAnim {
    from: f32,
    target: f32,
    value: f32,
    started: Option<Instant>,
    next_frame: Option<Instant>,
}

impl HoverAnim {
    const fn settled(value: f32) -> Self {
        Self {
            from: value,
            target: value,
            value,
            started: None,
            next_frame: None,
        }
    }

    fn set_target(&mut self, target: f32, now: Instant) -> bool {
        let target = target.clamp(0.0, 1.0);
        if (self.target - target).abs() < f32::EPSILON {
            return false;
        }
        self.from = self.value;
        self.target = target;
        self.started = Some(now);
        self.next_frame = Some(now);
        true
    }

    fn snap(&mut self, value: f32) {
        let value = value.clamp(0.0, 1.0);
        self.from = value;
        self.target = value;
        self.value = value;
        self.started = None;
        self.next_frame = None;
    }

    fn tick(&mut self, now: Instant) -> (bool, Option<Instant>) {
        let Some(started) = self.started else {
            return (false, None);
        };
        let elapsed = now.saturating_duration_since(started);
        if elapsed >= HOVER_ANIM_DURATION {
            self.value = self.target;
            self.from = self.target;
            self.started = None;
            self.next_frame = None;
            return (true, None);
        }
        if let Some(due) = self.next_frame {
            if now < due {
                return (false, Some(due));
            }
        }
        let t = elapsed.as_secs_f32() / HOVER_ANIM_DURATION.as_secs_f32();
        let eased = 1.0 - (1.0 - t).powi(3);
        self.value = self.from + (self.target - self.from) * eased;
        let next = (now + HOVER_ANIM_FRAME).min(started + HOVER_ANIM_DURATION);
        self.next_frame = Some(next);
        (true, Some(next))
    }
}

#[derive(Debug)]
enum UserEvent {
    Command(Command),
    StdinClosed,
    Capture,
    /// The clipboard read `id` finished.
    Clipboard {
        id: u64,
        result: Result<Secret, Refusal>,
    },
    /// Type the next part of the paste.
    PasteStep,
}

/// A paste in progress. Its text never leaves this process.
enum Paste {
    /// A worker thread reads the host clipboard.
    Reading {
        id: u64,
        lease: String,
        until: Instant,
    },
    /// Typing `PASTE_STEP` characters per step from byte `at`.
    Typing {
        lease: String,
        text: Secret,
        at: usize,
    },
}

fn log(message: &str) {
    eprintln!("pickforge-viewer: {message}");
}

fn emit(event: &Event) {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    if let Err(e) = protocol::write_event(&mut out, event) {
        log(&format!("cannot write to the host: {e}"));
    }
}

fn fatal(exit: i32, code: &str, message: &str) -> i32 {
    log(message);
    emit(&Event::Error {
        code: code.into(),
        message: message.into(),
    });
    exit
}

pub fn run(config: Config) -> i32 {
    let own = std::env::var("DISPLAY").ok();
    if args::is_own_display(own.as_deref(), config.display) {
        return fatal(
            EXIT_DISPLAY,
            "display-refused",
            "the session display is the viewer's own DISPLAY",
        );
    }
    if procstat::read_start_ticks(config.xvfb_pid) != Some(config.xvfb_start_ticks) {
        return fatal(
            EXIT_DISPLAY,
            "xvfb-mismatch",
            "the Xvfb process is gone or its start time differs",
        );
    }
    let capture = match Capture::connect(config.display) {
        Ok(capture) => capture,
        Err(e) => return fatal(EXIT_DISPLAY, "display-open", &e.to_string()),
    };
    let session = capture.size();
    if session != (config.width, config.height) {
        log(&format!(
            "the session is {}x{}, not {}x{}; using the real size",
            session.0, session.1, config.width, config.height
        ));
    }

    let event_loop = match EventLoop::<UserEvent>::with_user_event().build() {
        Ok(event_loop) => event_loop,
        Err(e) => {
            return fatal(
                EXIT_NO_WINDOW_SYSTEM,
                "no-window-system",
                &format!("no window system: {e}"),
            )
        }
    };

    let control = match Control::new() {
        Ok(control) => control,
        Err(e) => {
            return fatal(
                1,
                "internal",
                &format!("cannot create the capture control: {e}"),
            )
        }
    };
    let shared = Arc::new(Mutex::new(Shared::new(session.0, session.1)));
    let capture_pending = Arc::new(AtomicBool::new(false));

    let proxy = event_loop.create_proxy();
    thread::spawn(move || read_host(proxy));

    {
        let proxy = event_loop.create_proxy();
        let (shared, control, pending) = (shared.clone(), control.clone(), capture_pending.clone());
        let xvfb = Some((config.xvfb_pid, config.xvfb_start_ticks));
        thread::spawn(move || {
            capture.run(shared, control, xvfb, move || {
                if !pending.swap(true, Ordering::SeqCst) {
                    let _ = proxy.send_event(UserEvent::Capture);
                }
            })
        });
    }

    // Input uses its own connection. Without XTEST or XKB the viewer stays
    // watch only and offers no Take control.
    let injector = match Injector::connect(config.display) {
        Ok(injector) => Some(injector),
        Err(e) => {
            log(&format!("input is unavailable: {e}"));
            None
        }
    };

    let mut app = App::new(config, session, shared, control, capture_pending, injector);
    app.proxy = Some(event_loop.create_proxy());
    event_loop.set_control_flow(ControlFlow::Wait);
    if let Err(e) = event_loop.run_app(&mut app) {
        return fatal(
            EXIT_NO_WINDOW_SYSTEM,
            "event-loop",
            &format!("event loop failed: {e}"),
        );
    }
    app.exit.unwrap_or(0)
}

/// Reads host commands until end of file, then makes sure the process
/// exits within one second.
fn read_host(proxy: winit::event_loop::EventLoopProxy<UserEvent>) {
    let stdin = io::stdin();
    let mut reader = LineReader::new(stdin.lock());
    loop {
        match reader.next_line() {
            Ok(Some(Line::Message(bytes))) => {
                if bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                match protocol::parse_command(&bytes) {
                    Ok(Command::Unknown(name)) => log(&format!("ignored unknown command {name:?}")),
                    Ok(command) => {
                        if proxy.send_event(UserEvent::Command(command)).is_err() {
                            return;
                        }
                    }
                    Err(e) => log(&format!("ignored host message: {e}")),
                }
            }
            Ok(Some(Line::TooLong)) => log("ignored host message over 64 KiB"),
            Ok(None) => break,
            Err(e) => {
                log(&format!("cannot read from the host: {e}"));
                break;
            }
        }
    }
    let _ = proxy.send_event(UserEvent::StdinClosed);
    thread::sleep(STDIN_EXIT_DEADLINE);
    std::process::exit(0);
}

struct App {
    config: Config,
    session: (u32, u32),
    shared: Arc<Mutex<Shared>>,
    control: Arc<Control>,
    capture_pending: Arc<AtomicBool>,
    proxy: Option<EventLoopProxy<UserEvent>>,

    window: Option<Rc<Window>>,
    x11_visibility: Option<X11Visibility>,
    next_pause_check: Instant,
    surface: Option<Surface<Rc<Window>, Rc<Window>>>,
    backend: Backend,
    size: PhysicalSize<u32>,
    metrics: Metrics,
    text: Text,
    mode: Mode,

    canvas: Vec<u32>,
    scaled: Vec<u32>,
    scaler: Option<Scaler>,
    image: Rect,
    bar: Option<Bar>,
    rescale_all: bool,
    src_dirty: Option<Rect>,
    damage: Option<(i32, i32)>,

    cursor: Option<Arc<CursorImage>>,
    cursor_pos: (i32, i32),
    cursor_drawn: Option<Rect>,
    cursor_moved: Option<Instant>,
    host_cursor_hidden: bool,
    next_badge: Instant,
    next_step: Instant,
    step: u64,
    /// The ring of the last completed agent click, while it runs.
    pulse: Option<Pulse>,

    pointer: Option<(f64, f64)>,
    hover: Option<Button>,
    pressed: Option<Button>,
    thumb_press: bool,

    controller: Controller<Injector>,
    banner: Option<Banner>,
    /// The activity title from `--title` or `setTitle`.
    title: Option<String>,
    /// The thumbnail's title strip.
    strip: Option<TitleStrip>,
    /// True after a `hover` event with `inside: true` until the one with
    /// `inside: false`.
    hovering: bool,
    /// Set by a pointer entry until the motion that winit reports with it.
    entering: bool,
    /// Where the pointer entered. A window that moves under a still pointer
    /// gets an entry and a motion there, which must not start a hover.
    entry_point: Option<(f64, f64)>,
    ime_allowed: bool,
    modifiers: Modifiers,
    /// What each held physical key sent, so its release matches.
    keys: HashMap<PhysicalKey, Sent>,
    paste: Option<Paste>,
    /// Clipboard reads started, so a late answer cannot match a new read.
    paste_reads: u64,
    /// Set when the paste of the latest read stops, so that read asks for
    /// no more content.
    paste_stop: Arc<PasteStop>,
    /// The latest read's thread. A read that never answered keeps it.
    paste_worker: Option<thread::JoinHandle<()>>,
    /// The window's data device, on Wayland without data-control.
    data_device: Option<DataDevice>,
    /// True while the window has keyboard focus, as of the last window
    /// event.
    focused: bool,

    status: Option<StatusCode>,
    ended: bool,
    have_frame: bool,
    ready_sent: bool,

    occluded: bool,
    hidden: bool,
    /// User-toggled PiP hide state (#534): pauses capture and shows a compact restore pill.
    user_hidden: bool,
    /// Collapsed PiP stack state reported by the host (#535).
    stack_count: u32,
    stack_fanned: bool,
    stack_front: bool,
    /// Smooth visual hover highlight progress for thumbnail strip & border (#535).
    hover_anim: HoverAnim,
    /// Timestamp of the last live session frame for the strip activity dot (#535).
    last_frame_at: Option<Instant>,
    activity_active: bool,
    redraw_since: Option<Instant>,

    exit: Option<i32>,
}

impl App {
    fn new(
        config: Config,
        session: (u32, u32),
        shared: Arc<Mutex<Shared>>,
        control: Arc<Control>,
        capture_pending: Arc<AtomicBool>,
        injector: Option<Injector>,
    ) -> Self {
        Self {
            title: config.title.clone(),
            config,
            session,
            shared,
            control,
            capture_pending,
            proxy: None,
            window: None,
            x11_visibility: None,
            next_pause_check: Instant::now(),
            surface: None,
            backend: Backend::X11,
            size: PhysicalSize::new(0, 0),
            metrics: Metrics { scale: 1.0 },
            text: Text::new(),
            mode: Mode::Thumbnail,
            canvas: Vec::new(),
            scaled: Vec::new(),
            scaler: None,
            image: Rect::default(),
            bar: None,
            rescale_all: true,
            src_dirty: None,
            damage: None,
            cursor: None,
            cursor_pos: (0, 0),
            cursor_drawn: None,
            cursor_moved: None,
            host_cursor_hidden: false,
            next_badge: Instant::now(),
            next_step: Instant::now(),
            step: 0,
            pulse: None,
            pointer: None,
            hover: None,
            pressed: None,
            thumb_press: false,
            controller: Controller::new(injector),
            banner: None,
            strip: None,
            hovering: false,
            entering: false,
            entry_point: None,
            ime_allowed: false,
            modifiers: Modifiers::default(),
            keys: HashMap::new(),
            paste: None,
            paste_reads: 0,
            paste_stop: Arc::new(PasteStop::stopped()),
            paste_worker: None,
            data_device: None,
            focused: false,
            status: Some(StatusCode::Connecting),
            ended: false,
            have_frame: false,
            ready_sent: false,
            occluded: false,
            hidden: false,
            user_hidden: false,
            stack_count: 1,
            stack_fanned: false,
            stack_front: true,
            hover_anim: HoverAnim::settled(0.0),
            last_frame_at: None,
            activity_active: false,
            redraw_since: None,
            exit: None,
        }
    }

    fn thumbnail_logical(&self) -> (u32, u32) {
        geometry::thumbnail_size(self.config.thumbnail_width, self.session.0, self.session.1)
    }

    /// The session size, capped to 90 % of the monitor.
    fn expanded_logical(&self) -> (u32, u32) {
        let limit = self
            .window
            .as_ref()
            .and_then(|w| w.current_monitor())
            .map(|m| {
                let size = m.size().to_logical::<f64>(m.scale_factor());
                ((size.width * 0.9) as u32, (size.height * 0.9) as u32)
            });
        let gutter = if self.controller.controlling() {
            ui::CONTROL_GUTTER
        } else {
            0
        };
        geometry::expanded_size(self.session.0, self.session.1, gutter, limit)
    }

    fn create_window(&mut self, event_loop: &ActiveEventLoop) -> Result<(), String> {
        let (w, h) = self.thumbnail_logical();
        let class = self.config.class.clone();
        let icon = Icon::from_rgba(ui::brontes_eye_icon_rgba(64), 64, 64).ok();
        let attributes: WindowAttributes = Window::default_attributes()
            .with_title(self.window_title())
            .with_window_icon(icon)
            .with_decorations(false)
            .with_resizable(true)
            .with_active(false)
            .with_inner_size(LogicalSize::new(w, h))
            .with_min_inner_size(LogicalSize::new(64, ui::STRIP_HEIGHT as u32));
        // Both set the Wayland app_id or the X11 WM_CLASS.
        let attributes = if event_loop.is_wayland() {
            self.backend = Backend::Wayland;
            WindowAttributesExtWayland::with_name(attributes, class.clone(), class)
        } else {
            self.backend = Backend::X11;
            WindowAttributesExtX11::with_name(attributes, class.clone(), class)
        };
        let window = Rc::new(
            event_loop
                .create_window(attributes)
                .map_err(|e| e.to_string())?,
        );
        let context = Context::new(window.clone()).map_err(|e| e.to_string())?;
        let surface = Surface::new(&context, window.clone()).map_err(|e| e.to_string())?;
        window.set_cursor(CursorIcon::Pointer);
        self.metrics = Metrics {
            scale: window.scale_factor(),
        };
        self.size = window.inner_size();
        if let Ok(handle) = window.window_handle() {
            if let RawWindowHandle::Xlib(handle) = handle.as_raw() {
                self.x11_visibility = X11Visibility::connect(handle.window as u32);
            }
        }
        if self.backend == Backend::Wayland {
            self.data_device = DataDevice::new(window.clone());
        }
        self.window = Some(window);
        self.surface = Some(surface);
        self.relayout();
        Ok(())
    }

    fn window_title(&self) -> String {
        args::window_title(self.title.as_deref(), self.config.label.as_deref())
    }

    /// The title and label as the bar and the strip draw them.
    fn heading(&mut self) -> Option<Heading> {
        let title = self.title.as_deref().map(|t| self.text.displayable(t));
        let label = self
            .config
            .label
            .as_deref()
            .map(|l| self.text.displayable(l));
        Heading::new(title.as_deref(), label.as_deref())
    }

    fn set_title(&mut self, title: Option<String>) {
        self.title = title;
        if let Some(window) = &self.window {
            window.set_title(&self.window_title());
        }
        self.relayout();
    }

    /// The `hover` event for the pointer moving inside or leaving the
    /// window, if any. Only a thumbnail hovers, and each change reports
    /// once.
    fn hover_change(&mut self, inside: bool) -> Option<Event> {
        let inside = inside && self.mode == Mode::Thumbnail && !self.user_hidden;
        if inside == self.hovering {
            return None;
        }
        self.hovering = inside;
        self.set_card_hover(inside, Instant::now());
        Some(Event::Hover { inside })
    }

    fn set_card_hover(&mut self, active: bool, now: Instant) {
        let target = if active && self.mode == Mode::Thumbnail {
            1.0
        } else {
            0.0
        };
        if self.hover_anim.set_target(target, now) {
            self.damage_all();
        }
    }

    fn tick_hover(&mut self, now: Instant) -> Option<Instant> {
        let (changed, next) = self.hover_anim.tick(now);
        if changed && self.mode == Mode::Thumbnail {
            self.damage_all();
        }
        next
    }

    fn strip_status(&self) -> StripStatus {
        if self.ended {
            StripStatus::Ended
        } else if self.user_hidden {
            StripStatus::Hidden
        } else if self.controller.attention().is_some() {
            StripStatus::Attention
        } else if self.activity_active {
            StripStatus::Active
        } else {
            StripStatus::Idle
        }
    }

    fn thumbnail_border(&self) -> Option<StripStatus> {
        if self.mode != Mode::Thumbnail {
            return None;
        }
        // A hidden card keeps its hollow dot, but attention still lights its edge.
        if !self.ended && self.controller.attention().is_some() {
            return Some(StripStatus::Attention);
        }
        Some(self.strip_status())
    }

    fn stack_behind(&self) -> u32 {
        if self.stack_front && !self.stack_fanned && self.stack_count > 1 {
            self.stack_count - 1
        } else {
            0
        }
    }

    fn relayout_strip(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        if w == 0 || h == 0 || self.mode != Mode::Thumbnail {
            return;
        }
        let heading = self.heading();
        self.strip = self.layout_strip(Rect::new(0, 0, w, h), heading.as_ref());
        // The floating pill changes width with the count. Clear its old shadow too.
        self.damage_rows(0, self.metrics.round(ui::STRIP_HEIGHT + 8.0) as i32);
        self.update_hover();
    }

    fn set_stack_info(&mut self, count: u32, fanned: bool, front: bool) {
        if self.stack_count == count && self.stack_fanned == fanned && self.stack_front == front {
            return;
        }
        self.stack_count = count;
        self.stack_fanned = fanned;
        self.stack_front = front;
        self.relayout_strip();
    }

    fn note_frame_activity(&mut self, now: Instant) {
        if self.ended {
            return;
        }
        self.last_frame_at = Some(now);
        if !self.activity_active {
            self.activity_active = true;
            self.relayout_strip();
        }
    }

    fn tick_activity(&mut self, now: Instant) -> Option<Instant> {
        if !self.activity_active {
            return None;
        }
        if self.ended {
            self.activity_active = false;
            return None;
        }
        let Some(last) = self.last_frame_at else {
            self.activity_active = false;
            return None;
        };
        let expires = last + ACTIVITY_WINDOW;
        if now >= expires {
            self.activity_active = false;
            self.relayout_strip();
            None
        } else {
            Some(expires)
        }
    }

    /// Winit reports a motion with every pointer entry. Only motion away
    /// from the entry point starts a hover.
    fn pointer_motion(&mut self, point: (f64, f64)) -> Option<Event> {
        if self.entering {
            self.entering = false;
            self.entry_point = Some(point);
            return None;
        }
        if self.entry_point == Some(point) {
            return None;
        }
        self.entry_point = None;
        if self.mode == Mode::Thumbnail && self.user_hidden {
            self.set_card_hover(true, Instant::now());
            return None;
        }
        self.hover_change(true)
    }

    fn on_cursor_entered(&mut self) {
        self.entering = true;
        self.entry_point = None;
    }

    fn on_cursor_moved(&mut self, x: f64, y: f64) {
        self.pointer = Some((x, y));
        if self.controller.forwarding(self.mode) {
            self.request_redraw();
        }
        self.update_hover();
        self.on_pointer_moved();
        if let Some(event) = self.pointer_motion((x, y)) {
            emit(&event);
        }
    }

    fn on_cursor_left(&mut self) {
        self.pointer = None;
        if self.controller.forwarding(self.mode) {
            self.request_redraw();
        }
        self.entering = false;
        self.entry_point = None;
        self.update_hover();
        self.set_card_hover(false, Instant::now());
        if let Some(event) = self.hover_change(false) {
            emit(&event);
        }
    }

    fn request_redraw(&mut self) {
        if let Some(window) = &self.window {
            if self.redraw_since.is_none() {
                self.redraw_since = Some(Instant::now());
            }
            window.request_redraw();
        }
    }

    fn add_damage(&mut self, y0: i32, y1: i32) {
        let y0 = y0.max(0);
        let y1 = y1.min(self.size.height as i32);
        if y1 <= y0 {
            return;
        }
        self.damage = Some(
            self.damage
                .map_or((y0, y1), |(a, b)| (a.min(y0), b.max(y1))),
        );
    }

    fn damage_rows(&mut self, y0: i32, y1: i32) {
        let y0 = y0.max(0);
        let y1 = y1.min(self.size.height as i32);
        if y1 <= y0 {
            return;
        }
        self.add_damage(y0, y1);
        self.request_redraw();
    }

    fn damage_all(&mut self) {
        self.damage_rows(0, self.size.height as i32);
    }

    fn layout_overlays(&mut self, content: Rect) {
        let heading = self.heading();
        self.strip = self.layout_strip(content, heading.as_ref());
        let top = self.metrics.round(if self.mode == Mode::Thumbnail {
            34.0
        } else {
            46.0
        });
        let bottom = self.metrics.round(64.0);
        self.layout_banner(Rect::new(
            0,
            top as i32,
            content.w,
            content.h.saturating_sub(top + bottom),
        ));
        let take = self.controller.can_take();
        let kind = match self.mode {
            mode if self.banner.is_some() => BarKind::Attention {
                thumbnail: mode == Mode::Thumbnail,
            },
            Mode::Thumbnail => BarKind::Thumbnail { take },
            _ if self.controller.controlling() => BarKind::Control,
            _ => BarKind::Watch { take },
        };
        let visible = content.h >= bottom || self.mode != Mode::Thumbnail;
        self.bar = (!self.user_hidden && visible).then(|| {
            Bar::layout(
                content,
                self.metrics,
                self.mode == Mode::Fullscreen,
                kind,
                heading.as_ref(),
                &mut self.text,
            )
        });
    }

    /// The guest image ends above this strip. Clip all viewer controls,
    /// their shadows and frame rounding to the same bounds.
    fn control_gutter(&self) -> Option<Rect> {
        if !self.controller.forwarding(self.mode) {
            return None;
        }
        let height = self
            .metrics
            .round(ui::CONTROL_GUTTER as f64)
            .min(self.size.height);
        let top = self.size.height - height;
        Some(Rect::new(0, top as i32, self.size.width, height))
    }

    fn relayout(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        self.update_pause();
        self.sync_ime();
        if w == 0 || h == 0 {
            return;
        }
        // Damage from before a resize can extend beyond the new buffer.
        self.damage = None;
        self.canvas.resize((w * h) as usize, palette::SURFACE);
        let content = Rect::new(0, 0, w, h);
        self.layout_overlays(content);
        let area = if let Some(gutter) = self.control_gutter() {
            Rect::new(0, 0, w, gutter.y as u32)
        } else if self.banner.is_some() {
            Rect::new(
                (w / 50) as i32,
                (h / 50) as i32,
                w - 2 * (w / 50),
                h - 2 * (h / 50),
            )
        } else {
            content
        };
        let image = geometry::fit(self.session.0, self.session.1, area);
        if image != self.image || self.scaler.is_none() {
            self.image = image;
            self.scaler = (!image.is_empty())
                .then(|| Scaler::new(self.session.0, self.session.1, image.w, image.h));
            self.scaled.resize((image.w * image.h) as usize, 0);
            self.rescale_all = true;
        }
        if let Some(surface) = &mut self.surface {
            if let (Some(nw), Some(nh)) = (NonZeroU32::new(w), NonZeroU32::new(h)) {
                if let Err(e) = surface.resize(nw, nh) {
                    log(&format!("cannot resize the surface: {e}"));
                }
            }
        }
        self.cursor_drawn = None;
        self.update_hover();
        self.damage_all();
    }

    fn layout_strip(&mut self, content: Rect, heading: Option<&ui::Heading>) -> Option<TitleStrip> {
        if self.mode != Mode::Thumbnail {
            return None;
        }
        let state = StripState {
            hidden: self.user_hidden,
            status: self.strip_status(),
            stack_behind: self.stack_behind(),
        };
        TitleStrip::layout(content, heading, self.metrics, &mut self.text, state)
    }

    fn sync_ime(&mut self) {
        // IME commits are text for the session, so IME is on only then.
        let ime = self.controller.forwarding(self.mode);
        if ime == self.ime_allowed {
            return;
        }
        if let Some(window) = &self.window {
            window.set_ime_allowed(ime);
            self.ime_allowed = ime;
        }
    }

    fn layout_banner(&mut self, content: Rect) {
        let with_button = self.controller.can_take();
        self.banner = match self.controller.attention() {
            Some(message) if !self.controller.controlling() && !self.user_hidden => {
                Banner::layout(content, message, self.metrics, with_button, &mut self.text)
            }
            _ => None,
        };
    }

    fn update_pause(&mut self) {
        let zero = self.size.width == 0 || self.size.height == 0;
        let minimized = self
            .window
            .as_ref()
            .and_then(|w| w.is_minimized())
            .unwrap_or(false);
        let x11_hidden = self
            .x11_visibility
            .as_ref()
            .is_some_and(X11Visibility::is_hidden);
        let paused = [
            self.occluded,
            self.hidden,
            self.user_hidden,
            zero,
            minimized,
            x11_hidden,
        ]
        .into_iter()
        .any(|paused| paused);
        self.control.set_paused(paused);
    }

    fn refresh_x11_pause(&mut self, now: Instant) -> Option<Instant> {
        self.x11_visibility.as_ref()?;
        if now >= self.next_pause_check {
            self.update_pause();
            self.next_pause_check = now + X11_PAUSE_INTERVAL;
        }
        Some(self.next_pause_check)
    }

    fn set_status(&mut self, status: Option<StatusCode>) {
        if self.status != status {
            self.status = status;
            self.damage_all();
        }
    }

    fn end_session(&mut self) {
        if !self.ended {
            self.ended = true;
            self.control.stop();
            self.controller.end_session();
            self.keys.clear();
            self.stop_paste();
            self.relayout();
        }
        self.set_status(Some(StatusCode::SessionEnded));
    }

    fn set_mode(&mut self, mode: Mode, logical: Option<(u32, u32)>) {
        let Some(window) = self.window.clone() else {
            return;
        };
        if self.mode == Mode::Fullscreen && mode != Mode::Fullscreen {
            window.set_fullscreen(None);
        }
        let changed = self.mode != mode;
        if mode == Mode::Thumbnail && self.controller.controlling() {
            self.stop_paste();
            self.controller.release_held();
            self.keys.clear();
        }
        self.mode = mode;
        if mode != Mode::Thumbnail {
            self.leave_thumbnail_state();
        }
        window.set_cursor(if mode == Mode::Thumbnail {
            CursorIcon::Pointer
        } else {
            CursorIcon::Default
        });
        if let Some((w, h)) = logical {
            if let Some(size) = window.request_inner_size(LogicalSize::new(w, h)) {
                self.size = size;
            }
        }
        self.pressed = None;
        self.thumb_press = false;
        self.relayout();
        if changed {
            emit(&Event::Mode { mode });
        }
    }

    fn expand(&mut self) {
        match self.config.placement {
            Placement::Host => emit(&Event::ExpandRequested),
            Placement::SelfPlaced => {
                let size = self.expanded_logical();
                self.set_mode(Mode::Expanded, Some(size));
            }
        }
    }

    fn collapse(&mut self) {
        if self.mode == Mode::Fullscreen {
            self.set_mode(Mode::Expanded, None);
        }
        match self.config.placement {
            Placement::Host => emit(&Event::CollapseRequested),
            Placement::SelfPlaced => {
                let size = self.thumbnail_logical();
                self.set_mode(Mode::Thumbnail, Some(size));
            }
        }
    }

    fn toggle_fullscreen(&mut self) {
        let Some(window) = self.window.clone() else {
            return;
        };
        if self.mode == Mode::Fullscreen {
            self.set_mode(Mode::Expanded, None);
        } else {
            window.set_fullscreen(Some(Fullscreen::Borderless(None)));
            self.set_mode(Mode::Fullscreen, None);
        }
    }

    /// Closing while controlling returns control first.
    fn close(&mut self) {
        self.stop_paste();
        for event in self.controller.close() {
            emit(&event);
        }
        self.exit = Some(0);
    }

    /// Ends control without asking the host and exits.
    fn quit(&mut self) {
        self.stop_paste();
        self.controller.stop();
        self.exit = Some(0);
    }

    /// A thumbnail that expands while hovered or hidden ends hover and unhides.
    fn leave_thumbnail_state(&mut self) {
        if let Some(event) = self.hover_change(false) {
            emit(&event);
        }
        self.hover_anim.snap(0.0);
        if self.user_hidden {
            self.user_hidden = false;
        }
    }

    fn resize_self_placed_hidden(&mut self, hidden: bool) {
        if self.config.placement != Placement::SelfPlaced {
            return;
        }
        let Some(window) = self.window.clone() else {
            return;
        };
        let (w, h) = if hidden {
            (self.config.thumbnail_width, ui::STRIP_HEIGHT as u32)
        } else {
            self.thumbnail_logical()
        };
        if let Some(size) = window.request_inner_size(LogicalSize::new(w, h)) {
            self.size = size;
        }
    }

    fn set_user_hidden(&mut self, hidden: bool) {
        self.apply_user_hidden(hidden, true);
    }

    fn apply_user_hidden(&mut self, hidden: bool, emit_event: bool) {
        if hidden
            && (self.mode != Mode::Thumbnail
                || self.controller.controlling()
                || self.controller.taking())
        {
            return;
        }
        if self.user_hidden == hidden {
            return;
        }
        self.user_hidden = hidden;
        if hidden {
            if let Some(event) = self.hover_change(false) {
                emit(&event);
            }
        }
        self.pressed = None;
        self.thumb_press = false;
        self.resize_self_placed_hidden(hidden);
        self.relayout();
        if emit_event {
            emit(&Event::Hidden { hidden });
        }
    }

    fn is_hide_shortcut(&self, event: &KeyEvent) -> bool {
        if self.mode != Mode::Thumbnail || event.state != ElementState::Pressed || event.repeat {
            return false;
        }
        let mods = self.modifiers.state();
        if mods.control_key() || mods.alt_key() || mods.super_key() {
            return false;
        }
        matches!(&event.logical_key, Key::Character(ch) if ch.eq_ignore_ascii_case("h"))
    }

    fn activate(&mut self, button: Button) {
        match button {
            Button::Expand => self.expand(),
            Button::Fullscreen => self.toggle_fullscreen(),
            Button::Collapse => self.collapse(),
            Button::Close => self.close(),
            Button::Hide => self.set_user_hidden(true),
            Button::Show => self.set_user_hidden(false),
            Button::TakeControl | Button::BannerTake => {
                if self.mode == Mode::Thumbnail {
                    self.expand();
                }
                if let Some(event) = self.controller.take(Instant::now()) {
                    emit(&event);
                }
            }
            Button::ReturnControl => {
                self.keys.clear();
                if let Some(event) = self.controller.give_back() {
                    emit(&event);
                }
                self.control_changed();
            }
            Button::Paste => self.start_paste(),
        }
    }

    /// Redraws the bar, banner and status after a control change.
    fn control_changed(&mut self) {
        let lease = self.paste.as_ref().map(Paste::lease);
        if lease.is_some() && lease != self.controller.lease_id() {
            self.stop_paste();
        }
        if !self.controller.controlling() {
            self.keys.clear();
        } else {
            // The human clicks now, so an agent ring would mislead.
            self.pulse = None;
            self.cursor_moved = None;
        }
        self.pressed = None;
        self.relayout();
    }

    /// Applies a grant that expired since the last loop turn.
    fn sync_control(&mut self) {
        if self.controller.tick(Instant::now()) {
            self.control_changed();
        }
    }

    /// The lease a clipboard read may start under: control is live now, in
    /// an expanded window, and no paste runs.
    fn paste_lease(&mut self) -> Option<String> {
        self.sync_control();
        if self.paste.is_some() || !self.controller.forwarding(self.mode) {
            return None;
        }
        self.controller.lease_id().map(str::to_owned)
    }

    /// The user clicked Paste. A worker thread reads the host clipboard, so
    /// the event loop never waits for it. A click while a paste runs does
    /// nothing. A read that never answered keeps its thread, and no second
    /// read starts while it lives.
    fn start_paste(&mut self) {
        let Some(lease) = self.paste_lease() else {
            return;
        };
        if self.paste_worker.as_ref().is_some_and(|w| !w.is_finished()) {
            return self.show_note(Note::PasteUnavailable);
        }
        let Some(proxy) = self.proxy.clone() else {
            return;
        };
        let deadline = Instant::now() + clipboard::READ_TIMEOUT;
        // A data device offer is valid only while the window has keyboard
        // focus, so a click that ends after focus went reads nothing.
        let focused = self.focused;
        let pipe = self.data_device.as_mut().map(|device| {
            if focused {
                device.receive()
            } else {
                Err(Refusal::Unavailable)
            }
        });
        self.paste_reads += 1;
        let id = self.paste_reads;
        self.paste = Some(Paste::Reading {
            id,
            lease,
            until: Instant::now() + PASTE_READ_LIMIT,
        });
        let stop = Arc::new(PasteStop::default());
        self.paste_stop = Arc::clone(&stop);
        let backend = self.backend;
        self.paste_worker = Some(thread::spawn(move || {
            let result = match pipe {
                Some(pipe) => pipe.and_then(|pipe| clipboard::read_pipe(pipe, deadline, &stop)),
                None => clipboard::read(backend, &stop),
            };
            let _ = proxy.send_event(UserEvent::Clipboard { id, result });
        }));
    }

    /// Ends the paste. A read that still runs asks for no more content.
    fn stop_paste(&mut self) {
        self.paste = None;
        self.paste_stop.stop();
    }

    /// True while the paste under `lease` may type.
    fn paste_allowed(&self, lease: &str) -> bool {
        self.controller.forwarding(self.mode) && self.controller.lease_id() == Some(lease)
    }

    /// Takes the clipboard text, binds every character the session map
    /// lacks, and starts typing. Nothing is typed when the read was
    /// refused, the binding failed, or control changed during the read.
    fn on_clipboard(&mut self, id: u64, result: Result<Secret, Refusal>) {
        self.sync_control();
        let lease = match &self.paste {
            Some(Paste::Reading {
                id: want, lease, ..
            }) if *want == id => lease.clone(),
            _ => return,
        };
        self.stop_paste();
        if !self.paste_allowed(&lease) {
            return;
        }
        let text = match result {
            Ok(text) => text,
            Err(refusal) => return self.show_note(refusal_note(refusal)),
        };
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        match injector.bind_text(text.as_str()) {
            Ok(()) => {
                self.paste = Some(Paste::Typing { lease, text, at: 0 });
                self.paste_step();
            }
            Err(e) => self.paste_failed(e),
        }
    }

    /// Types the next `PASTE_STEP` characters and asks for another step,
    /// so host commands such as a revoke run in between.
    fn paste_step(&mut self) {
        let (lease, text, at) = match self.paste.take() {
            Some(Paste::Typing { lease, text, at }) => (lease, text, at),
            other => {
                self.paste = other;
                return;
            }
        };
        if !self.paste_allowed(&lease) {
            return;
        }
        let rest = &text.as_str()[at..];
        let end = rest
            .char_indices()
            .nth(PASTE_STEP)
            .map_or(rest.len(), |(i, _)| i);
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        if let Err(e) = injector.type_text(&rest[..end]) {
            return self.paste_failed(e);
        }
        let at = at + end;
        if at < text.as_str().len() {
            self.paste = Some(Paste::Typing { lease, text, at });
            if let Some(proxy) = &self.proxy {
                let _ = proxy.send_event(UserEvent::PasteStep);
            }
        }
    }

    /// Ends a paste that the injector refused. The error never holds text.
    fn paste_failed(&mut self, error: InjectError) {
        self.stop_paste();
        match error {
            InjectError::NotGranted => self.sync_control(),
            e => {
                log(&format!("paste stopped: {e}"));
                self.show_note(Note::PasteUnavailable);
            }
        }
    }

    fn show_note(&mut self, note: Note) {
        self.controller.show(note, Instant::now());
        self.damage_all();
    }

    /// Gives up a clipboard read that did not answer in time. Returns when
    /// the next check is due.
    fn check_paste_read(&mut self, now: Instant) -> Option<Instant> {
        let Some(Paste::Reading { until, .. }) = &self.paste else {
            return None;
        };
        if now < *until {
            return Some(*until);
        }
        self.stop_paste();
        self.show_note(Note::PasteUnavailable);
        None
    }

    fn hit(&self, x: f64, y: f64) -> Option<Button> {
        let bar = self.bar.as_ref().and_then(|bar| bar.hit(x, y));
        bar.or_else(|| self.banner.as_ref().and_then(|b| b.hit(x, y)))
            .or_else(|| self.strip.as_ref().and_then(|s| s.hit(x, y)))
    }

    fn update_hover(&mut self) {
        let hide = self.session_pointer().is_some();
        if hide != self.host_cursor_hidden {
            self.host_cursor_hidden = hide;
            if let Some(window) = &self.window {
                window.set_cursor_visible(!hide);
            }
        }
        let hover = self.pointer.and_then(|(x, y)| self.hit(x, y));
        if hover != self.hover {
            self.hover = hover;
            self.damage_all();
        }
    }

    fn on_mouse(&mut self, state: ElementState, button: MouseButton) {
        if self.forward_button(state, button) {
            return;
        }
        if button != MouseButton::Left {
            return;
        }
        let Some((x, y)) = self.pointer else {
            return;
        };
        match (state, self.mode) {
            (ElementState::Pressed, Mode::Thumbnail) => self.press_thumbnail(x, y),
            (ElementState::Released, Mode::Thumbnail) => self.release_thumbnail(),
            (ElementState::Pressed, _) => {
                self.press_bar(x, y);
            }
            (ElementState::Released, _) => {
                self.release_bar();
            }
        }
    }

    fn press_thumbnail(&mut self, x: f64, y: f64) {
        if self.user_hidden {
            self.thumb_press = true;
            return;
        }
        if let Some(button) = self.hit(x, y) {
            self.pressed = Some(button);
            self.damage_all();
            return;
        }
        self.thumb_press = true;
    }

    fn release_thumbnail(&mut self) {
        if let Some(pressed) = self.pressed.take() {
            self.damage_all();
            if self.hover == Some(pressed) {
                self.activate(pressed);
            }
            return;
        }
        if std::mem::take(&mut self.thumb_press) {
            if self.user_hidden {
                self.set_user_hidden(false);
            } else {
                self.expand();
            }
        }
    }

    fn press_bar(&mut self, x: f64, y: f64) {
        if let Some(hit) = self.hit(x, y) {
            self.pressed = Some(hit);
            self.damage_all();
        } else if self.bar.as_ref().is_some_and(|bar| bar.on_plate(x, y)) {
            if let Some(window) = &self.window {
                let _ = window.drag_window();
            }
        }
    }

    fn release_bar(&mut self) {
        if let Some(pressed) = self.pressed.take() {
            self.damage_all();
            if self.hover == Some(pressed) {
                self.activate(pressed);
            }
        }
    }

    /// The session pixel under the pointer while input is forwarded. The
    /// bar, the letterbox and the thumbnail map to nothing.
    fn session_pointer(&self) -> Option<(i32, i32)> {
        if !self.controller.forwarding(self.mode) {
            return None;
        }
        let (x, y) = self.pointer?;
        let (sx, sy) = geometry::session_point(self.image, self.session.0, self.session.1, x, y)?;
        Some((sx as i32, sy as i32))
    }

    /// Runs `send` on the injector while input is forwarded. A refused
    /// grant ends control in the window too.
    fn forward(&mut self, send: impl FnOnce(&mut Injector) -> Result<(), InjectError>) {
        if !self.controller.forwarding(self.mode) {
            return;
        }
        let Some(injector) = self.controller.sink_mut() else {
            return;
        };
        match send(injector) {
            Ok(()) => {}
            Err(InjectError::NotGranted) => {
                if self.controller.tick(Instant::now()) {
                    self.control_changed();
                }
            }
            Err(e) => log(&format!("input not sent: {e}")),
        }
    }

    fn on_pointer_moved(&mut self) {
        if let Some((sx, sy)) = self.session_pointer() {
            self.forward(|injector| injector.motion(sx, sy));
        }
    }

    /// Sends a button to the session. A release always goes out when the
    /// session holds that button, wherever the pointer is. Returns true
    /// when the window must not handle the click itself.
    fn forward_button(&mut self, state: ElementState, button: MouseButton) -> bool {
        if !self.controller.forwarding(self.mode) {
            return false;
        }
        let Some(button) = input_button(button) else {
            return false;
        };
        let held = self
            .controller
            .sink_mut()
            .is_some_and(|injector| injector.held_buttons().any(|b| b == button.number()));
        match state {
            ElementState::Released if held => {
                self.forward(|injector| injector.button(button, false));
                true
            }
            ElementState::Pressed => match self.session_pointer() {
                Some((sx, sy)) => {
                    self.forward(|injector| {
                        injector.motion(sx, sy)?;
                        injector.button(button, true)
                    });
                    true
                }
                None => false,
            },
            ElementState::Released => false,
        }
    }

    fn on_wheel(&mut self, delta: MouseScrollDelta) {
        if self.session_pointer().is_none() {
            return;
        }
        match delta {
            MouseScrollDelta::LineDelta(x, y) => {
                self.forward(|injector| injector.scroll_lines(x as f64, y as f64))
            }
            MouseScrollDelta::PixelDelta(p) => {
                self.forward(|injector| injector.scroll_pixels(p.x, p.y))
            }
        }
    }

    /// Sends a key to the session while controlling. Composed text goes as
    /// text; named keys, modifiers and chords go as keys.
    fn on_key(&mut self, event: KeyEvent) {
        let physical = event.physical_key;
        if event.state == ElementState::Released {
            match self.keys.remove(&physical) {
                Some(Sent::Key(keysym)) => self.forward(|i| i.key(keysym, false)),
                Some(Sent::Char(c)) => self.forward(|i| i.key_char(c, false)),
                Some(Sent::Text) | None => {}
            }
            return;
        }
        let state = self.modifiers.state();
        let chord = state.control_key() || state.alt_key() || state.super_key();
        let sent = if let Some(keysym) = named_keysym(&event.logical_key, event.location) {
            self.forward(|i| i.key(keysym, true));
            Sent::Key(keysym)
        } else if let Key::Dead(_) = event.logical_key {
            // The host composes dead keys into the next key's text.
            return;
        } else if let Some(text) = event.text.as_ref().filter(|t| !chord && is_text(t)) {
            let text = text.to_string();
            self.forward(|i| i.type_text(&text));
            Sent::Text
        } else if let Some(c) = single_char(&event.logical_key) {
            self.forward(|i| i.key_char(c, true));
            Sent::Char(c)
        } else {
            return;
        };
        self.keys.insert(physical, sent);
    }

    fn on_focus_lost(&mut self) {
        self.keys.clear();
        if self.controller.controlling() {
            self.controller.release_held();
        }
    }

    fn on_command(&mut self, command: Command) {
        match command {
            Command::SetMode { mode, size } => match mode {
                HostMode::Thumbnail => {
                    let size = size.unwrap_or_else(|| self.thumbnail_logical());
                    self.set_mode(Mode::Thumbnail, Some(size));
                }
                HostMode::Expanded => {
                    let size = size.or_else(|| {
                        (self.config.placement == Placement::SelfPlaced)
                            .then(|| self.expanded_logical())
                    });
                    self.set_mode(Mode::Expanded, size);
                }
            },
            Command::Status(code) => self.set_status(Some(code)),
            Command::SessionEnded => self.end_session(),
            Command::Shutdown => self.quit(),
            Command::Pulse { x, y } => self.start_pulse(x, y, Instant::now()),
            Command::SetTitle { title } => self.set_title(title),
            Command::SetHidden { hidden } => self.apply_user_hidden(hidden, false),
            Command::SetStackInfo {
                count,
                fanned,
                front,
            } => self.set_stack_info(count, fanned, front),
            Command::Unknown(name) => log(&format!("ignored unknown command {name:?}")),
            command @ (Command::Attention { .. }
            | Command::ClearAttention
            | Command::Grant { .. }
            | Command::Revoke { .. }) => {
                let effects = self
                    .controller
                    .on_command(&command, self.mode, Instant::now());
                self.control_changed();
                for effect in effects {
                    match effect {
                        Effect::Emit(event) => emit(&event),
                        Effect::Expand => {
                            if self.mode == Mode::Thumbnail {
                                self.expand();
                            }
                        }
                    }
                }
            }
        }
    }

    /// Shows a ring at a session pixel. There is none while the human holds
    /// control or after the session ended.
    fn start_pulse(&mut self, x: u32, y: u32, now: Instant) {
        if self.controller.controlling() || self.ended {
            return;
        }
        let Some(next) = Pulse::new(x, y, self.session, now) else {
            log("ignored a pulse for a session without pixels");
            return;
        };
        self.damage_pulse();
        self.pulse = Some(next);
        self.cursor_moved = Some(now);
        if let Some(r) = self.cursor_rect() {
            self.damage_rows(r.y, r.bottom());
        }
        self.damage_pulse();
    }

    fn damage_pulse(&mut self) {
        if let Some(pulse) = &self.pulse {
            let rect = pulse.bounds(self.image, self.session, self.metrics.scale);
            self.damage_rows(rect.y, rect.bottom());
        }
    }

    /// Redraws a running pulse at the frame rate and clears it at the end.
    /// Returns when the next frame is due.
    fn tick_pulse(&mut self, now: Instant) -> Option<Instant> {
        let pulse = self.pulse.as_mut()?;
        let done = pulse.done(now);
        if done || pulse.frame_due(now) {
            self.damage_pulse();
        }
        if done {
            self.pulse = None;
        }
        self.pulse.as_ref().map(Pulse::next_frame)
    }

    /// The status pill text: the host's status first, then a control note.
    fn status_text(&self) -> Option<&'static str> {
        self.status
            .map(StatusCode::text)
            .or_else(|| self.controller.note().map(|note| note.text()))
    }

    /// Takes what the capture thread produced since the last call.
    fn on_capture(&mut self) {
        self.capture_pending.store(false, Ordering::SeqCst);
        let (dirty, cursor, ended) = {
            let mut s = self.shared.lock().unwrap();
            let cursor =
                std::mem::take(&mut s.cursor_changed).then(|| (s.cursor.clone(), s.cursor_pos));
            (s.dirty.take(), cursor, s.ended)
        };
        if let Some(dirty) = dirty {
            self.src_dirty = Some(self.src_dirty.map_or(dirty, |d| d.union(&dirty)));
            let was_connected = self.have_frame;
            self.have_frame = true;
            if self.status == Some(StatusCode::Connecting) {
                self.set_status(None);
            }
            if was_connected {
                self.note_frame_activity(Instant::now());
            }
            self.request_redraw();
        }
        if let Some((image, pos)) = cursor {
            self.update_cursor(image, pos);
        }
        if let Some(reason) = ended {
            if !self.ended {
                emit(&Event::SessionEnded { reason });
                self.end_session();
            }
        }
    }

    fn update_cursor(&mut self, image: Option<Arc<CursorImage>>, pos: (i32, i32)) {
        if let Some(rect) = self.cursor_drawn {
            self.damage_rows(rect.y, rect.bottom());
        }
        if self.cursor.is_some() && self.cursor_pos != pos && !self.controller.controlling() {
            self.cursor_moved = Some(Instant::now());
        }
        self.cursor = image;
        self.cursor_pos = pos;
        if let Some(rect) = self.cursor_rect() {
            self.damage_rows(rect.y, rect.bottom());
        }
    }

    fn cursor_rect(&self) -> Option<Rect> {
        if self.image.is_empty() || self.user_hidden || self.banner.is_some() || self.ended {
            return None;
        }
        let (x, y) = if self.session_pointer().is_some() {
            self.pointer?
        } else {
            self.cursor.as_ref()?;
            geometry::view_point(
                self.image,
                self.session.0,
                self.session.1,
                self.cursor_pos.0 as f64,
                self.cursor_pos.1 as f64,
            )
        };
        Some(cursor::bounds(
            x.round() as i32,
            y.round() as i32,
            self.metrics,
        ))
    }

    fn tick_badge(&mut self, now: Instant) -> Option<Instant> {
        let start = self.cursor_moved? + cursor::HOLD;
        if now < start {
            return Some(start);
        }
        if now >= self.next_badge {
            if let Some(r) = self.cursor_rect() {
                self.damage_rows(r.y, r.bottom());
            }
            self.next_badge = now + crate::pulse::FRAME;
            if now >= start + cursor::FADE {
                self.cursor_moved = None;
                return None;
            }
        }
        Some(self.next_badge)
    }

    fn tick_presence(&mut self, now: Instant) -> Option<Instant> {
        if self.control.is_paused() || (!self.controller.controlling() && self.banner.is_none()) {
            return None;
        }
        if now >= self.next_step {
            self.next_step = now + Duration::from_millis(125);
            self.step += 1;
            if let Some(b) = &self.banner {
                self.damage_rows(b.rect.y, b.rect.bottom());
            } else {
                let h = self.size.height as i32;
                self.damage_rows(h - self.metrics.round(72.0) as i32, h);
            }
        }
        Some(self.next_step)
    }

    fn draw(&mut self) {
        let (w, h) = (self.size.width, self.size.height);
        if w == 0 || h == 0 || self.canvas.len() < (w * h) as usize {
            return;
        }

        self.rescale_dirty_rows();

        let cursor = self.cursor_rect();
        let cursor_rect = cursor.map(|r| r.intersect(&self.image));
        if cursor_rect != self.cursor_drawn {
            for r in [self.cursor_drawn, cursor_rect].into_iter().flatten() {
                self.add_damage(r.y, r.bottom());
            }
            self.cursor_drawn = cursor_rect;
        }

        let (y0, y1) = self.damage.take().unwrap_or((0, h as i32));
        self.compose(y0, y1, cursor);

        let Some(surface) = self.surface.as_mut() else {
            return;
        };
        let mut buffer = match surface.buffer_mut() {
            Ok(buffer) => buffer,
            Err(e) => {
                log(&format!("cannot get the window buffer: {e}"));
                return;
            }
        };
        let (y0, y1) = if buffer.age() == 1 {
            (y0, y1)
        } else {
            (0, h as i32)
        };
        let range = (y0 as usize * w as usize)..(y1 as usize * w as usize);
        buffer[range.clone()].copy_from_slice(&self.canvas[range]);
        if let Some(window) = &self.window {
            window.pre_present_notify();
        }
        let damage = softbuffer::Rect {
            x: 0,
            y: y0 as u32,
            width: NonZeroU32::new(w).expect("nonzero"),
            height: NonZeroU32::new((y1 - y0) as u32).expect("nonzero"),
        };
        if let Err(e) = buffer.present_with_damage(&[damage]) {
            log(&format!("cannot present: {e}"));
            return;
        }

        if !self.ready_sent && (self.have_frame || self.ended) {
            self.ready_sent = true;
            emit(&Event::Ready {
                version: args::VERSION.into(),
                pid: std::process::id(),
                backend: self.backend,
                scale: self.metrics.scale,
            });
        }
    }

    fn rescale_dirty_rows(&mut self) {
        // Rescale only the session rectangle that changed.
        if let Some(scaler) = &mut self.scaler {
            let (cols, rows) = if self.rescale_all {
                (0..self.image.w, 0..self.image.h)
            } else if let Some(d) = self.src_dirty {
                (
                    scaler.dst_cols_for(d.x.max(0) as u32..d.right().max(0) as u32),
                    scaler.dst_rows_for(d.y.max(0) as u32..d.bottom().max(0) as u32),
                )
            } else {
                (0..0, 0..0)
            };
            if !cols.is_empty() && !rows.is_empty() {
                let shared = self.shared.clone();
                let s = shared.lock().unwrap();
                scaler.scale_rect(
                    &s.frame.pixels,
                    s.frame.width as usize,
                    &mut self.scaled,
                    self.image.w as usize,
                    cols,
                    rows.clone(),
                );
                drop(s);
                let top = self.image.y;
                self.add_damage(top + rows.start as i32, top + rows.end as i32);
            }
        }
        self.rescale_all = false;
        self.src_dirty = None;
    }

    /// Repaint only damaged rows, including the overlays above them.
    fn compose(&mut self, y0: i32, y1: i32, cursor: Option<Rect>) {
        let (w, h) = (self.size.width, self.size.height);
        let frame = Rect::new(0, 0, w, h);
        let clip = Rect::new(0, y0, w, (y1 - y0) as u32);
        let now = Instant::now();
        let status = self.status_text().filter(|_| !self.user_hidden);
        let border_status = self.thumbnail_border();
        let hover_t = self.hover_anim.value;
        let m = self.metrics;
        let gutter = self.control_gutter();
        let hold = gutter.and_then(|_| self.controller.hold_display(now));
        let mut canvas = Canvas::new(&mut self.canvas, w, h, clip);
        canvas.fill(
            clip,
            if self.user_hidden {
                palette::SURFACE_1
            } else {
                palette::SURFACE
            },
        );
        if !self.user_hidden {
            canvas.blit(self.image, &self.scaled, self.image.w as usize);
            canvas.clip = clip.intersect(&self.image);
            if let Some(ring) = self
                .pulse
                .and_then(|p| p.ring(self.image, self.session, m.scale, now))
            {
                cursor::ripple(&mut canvas, ring);
            }
            if let Some(rect) = cursor {
                let age = self
                    .cursor_moved
                    .map_or(Duration::MAX, |at| now.saturating_duration_since(at));
                cursor::draw(
                    &mut canvas,
                    &mut self.text,
                    m,
                    rect,
                    self.controller.controlling(),
                    age,
                );
            }
        }
        // Hidden cards have no banner or control bar.
        let control_clip = gutter.map_or(clip, |area| clip.intersect(&area));
        canvas.clip = control_clip;
        if let Some(banner) = &self.banner {
            canvas.round_frame(self.image, m.px(22.0));
            canvas.blend_fill(clip, palette::SURFACE, 207);
            banner.draw(
                &mut canvas,
                m,
                &mut self.text,
                self.hover,
                self.pressed,
                self.step,
            );
        }
        if let Some(bar) = &self.bar {
            bar.draw(
                &mut canvas,
                m,
                &mut self.text,
                self.hover,
                self.pressed,
                hold.map(|c| c.0),
            );
        }
        if let Some(label) = status {
            let rect = ui::status_rect(frame, label, m, &mut self.text);
            // Float transient messages without moving the guest under the pointer.
            canvas.clip = clip;
            ui::draw_status(&mut canvas, rect, label, m, &mut self.text);
            canvas.clip = control_clip;
        }
        if let Some(strip) = &self.strip {
            strip.draw(
                &mut canvas,
                self.metrics,
                &mut self.text,
                self.hover,
                self.pressed,
                hover_t,
            );
        }
        if let Some(status) = border_status {
            ui::draw_thumbnail_border(&mut canvas, frame, m, status, hover_t);
        }
        if let Some((_, fraction)) = hold {
            let width = (fraction * w as f32).round() as u32;
            let height = m.round(2.0).max(2);
            canvas.fill(
                Rect::new(0, h as i32 - height as i32, width, height),
                palette::EMBER,
            );
        }
        canvas.round_frame(frame, m.px(22.0));
    }
}

impl ApplicationHandler<UserEvent> for App {
    fn new_events(&mut self, _event_loop: &ActiveEventLoop, cause: StartCause) {
        if let StartCause::ResumeTimeReached { .. } = cause {
            if self
                .redraw_since
                .is_some_and(|t| t.elapsed() >= HIDDEN_AFTER)
                && !self.hidden
            {
                self.hidden = true;
                self.update_pause();
            }
        }
    }

    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        if let Err(e) = self.create_window(event_loop) {
            self.exit = Some(fatal(
                EXIT_NO_WINDOW_SYSTEM,
                "window",
                &format!("cannot open the viewer window: {e}"),
            ));
            event_loop.exit();
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::Command(command) => self.on_command(command),
            UserEvent::Capture => self.on_capture(),
            UserEvent::StdinClosed => self.quit(),
            UserEvent::Clipboard { id, result } => self.on_clipboard(id, result),
            UserEvent::PasteStep => self.paste_step(),
        }
        if self.exit.is_some() {
            event_loop.exit();
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => self.close(),
            WindowEvent::Resized(size) => {
                if size != self.size {
                    self.size = size;
                    self.relayout();
                }
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.metrics = Metrics {
                    scale: scale_factor,
                };
                self.relayout();
            }
            WindowEvent::Occluded(occluded) => {
                self.occluded = occluded;
                self.update_pause();
            }
            WindowEvent::RedrawRequested => {
                self.redraw_since = None;
                if self.hidden {
                    self.hidden = false;
                    self.update_pause();
                }
                self.draw();
            }
            WindowEvent::CursorEntered { .. } => self.on_cursor_entered(),
            WindowEvent::CursorMoved { position, .. } => {
                self.on_cursor_moved(position.x, position.y)
            }
            WindowEvent::CursorLeft { .. } => self.on_cursor_left(),
            WindowEvent::MouseInput { state, button, .. } => self.on_mouse(state, button),
            WindowEvent::MouseWheel { delta, .. } => self.on_wheel(delta),
            WindowEvent::ModifiersChanged(modifiers) => self.modifiers = modifiers,
            WindowEvent::Focused(focused) => {
                self.focused = focused;
                if !focused {
                    self.on_focus_lost();
                }
            }
            WindowEvent::Ime(Ime::Commit(text)) => {
                if is_text(&text) {
                    self.forward(|i| i.type_text(&text));
                }
            }
            // All keys, Esc too, go to the session while controlling.
            WindowEvent::KeyboardInput { event, .. } if self.controller.controlling() => {
                self.on_key(event)
            }
            WindowEvent::KeyboardInput {
                event:
                    KeyEvent {
                        logical_key: Key::Named(NamedKey::Escape),
                        state: ElementState::Pressed,
                        repeat: false,
                        ..
                    },
                ..
            } => match self.mode {
                Mode::Fullscreen => self.toggle_fullscreen(),
                Mode::Expanded => self.collapse(),
                Mode::Thumbnail => {}
            },
            WindowEvent::KeyboardInput { ref event, .. } if self.is_hide_shortcut(event) => {
                if self.modifiers.state().shift_key() {
                    emit(&Event::StackHiddenRequested {
                        hidden: !self.user_hidden,
                    });
                } else {
                    self.set_user_hidden(!self.user_hidden);
                }
            }
            _ => {}
        }
        if self.exit.is_some() {
            event_loop.exit();
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if let Some(device) = &mut self.data_device {
            device.track();
        }
        let now = Instant::now();
        if self.controller.tick(now) {
            self.control_changed();
        }
        let mut deadline = self
            .redraw_since
            .filter(|_| !self.hidden)
            .map(|t| t + HIDDEN_AFTER);
        for next in [
            self.refresh_x11_pause(now),
            self.check_paste_read(now),
            self.controller.deadline(),
            self.tick_pulse(now),
            self.tick_hover(now),
            self.tick_activity(now),
            self.tick_presence(now),
            self.tick_badge(now),
        ]
        .into_iter()
        .flatten()
        {
            deadline = Some(deadline.map_or(next, |t| t.min(next)));
        }
        event_loop.set_control_flow(deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }
}

impl Paste {
    fn lease(&self) -> &str {
        match self {
            Paste::Reading { lease, .. } | Paste::Typing { lease, .. } => lease,
        }
    }
}

fn refusal_note(refusal: Refusal) -> Note {
    match refusal {
        Refusal::Empty => Note::NothingToPaste,
        Refusal::TooLong => Note::PasteTooLong,
        Refusal::Unavailable => Note::PasteUnavailable,
    }
}

/// What a held physical key sent, so its release matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sent {
    Key(u32),
    Char(char),
    /// Text is typed on press; its release sends nothing.
    Text,
}

fn input_button(button: MouseButton) -> Option<input::Button> {
    Some(match button {
        MouseButton::Left => input::Button::Left,
        MouseButton::Middle => input::Button::Middle,
        MouseButton::Right => input::Button::Right,
        MouseButton::Back => input::Button::Back,
        MouseButton::Forward => input::Button::Forward,
        MouseButton::Other(_) => return None,
    })
}

fn is_text(text: &str) -> bool {
    !text.is_empty() && !text.chars().any(char::is_control)
}

fn single_char(key: &Key) -> Option<char> {
    let Key::Character(s) = key else {
        return None;
    };
    let mut chars = s.chars();
    let c = chars.next()?;
    (chars.next().is_none() && !c.is_control()).then_some(c)
}

/// The keysym of a named or modifier key.
fn named_keysym(key: &Key, location: KeyLocation) -> Option<u32> {
    let Key::Named(key) = key else {
        return None;
    };
    let right = location == KeyLocation::Right;
    let pick = |left, right_sym| if right { right_sym } else { left };
    Some(match key {
        NamedKey::Enter => named::RETURN,
        NamedKey::Tab => named::TAB,
        NamedKey::Space => 0x20,
        NamedKey::Backspace => named::BACKSPACE,
        NamedKey::Escape => named::ESCAPE,
        NamedKey::Delete => named::DELETE,
        NamedKey::Insert => named::INSERT,
        NamedKey::Home => named::HOME,
        NamedKey::End => named::END,
        NamedKey::PageUp => named::PAGE_UP,
        NamedKey::PageDown => named::PAGE_DOWN,
        NamedKey::ArrowLeft => named::LEFT,
        NamedKey::ArrowRight => named::RIGHT,
        NamedKey::ArrowUp => named::UP,
        NamedKey::ArrowDown => named::DOWN,
        NamedKey::Shift => pick(named::SHIFT_L, named::SHIFT_R),
        NamedKey::Control => pick(named::CONTROL_L, named::CONTROL_R),
        NamedKey::Alt => pick(named::ALT_L, named::ALT_R),
        NamedKey::Super | NamedKey::Meta => pick(named::SUPER_L, named::SUPER_R),
        NamedKey::AltGraph => named::ISO_LEVEL3_SHIFT,
        NamedKey::CapsLock => named::CAPS_LOCK,
        NamedKey::NumLock => named::NUM_LOCK,
        NamedKey::F1 => keysyms::function_key(1)?,
        NamedKey::F2 => keysyms::function_key(2)?,
        NamedKey::F3 => keysyms::function_key(3)?,
        NamedKey::F4 => keysyms::function_key(4)?,
        NamedKey::F5 => keysyms::function_key(5)?,
        NamedKey::F6 => keysyms::function_key(6)?,
        NamedKey::F7 => keysyms::function_key(7)?,
        NamedKey::F8 => keysyms::function_key(8)?,
        NamedKey::F9 => keysyms::function_key(9)?,
        NamedKey::F10 => keysyms::function_key(10)?,
        NamedKey::F11 => keysyms::function_key(11)?,
        NamedKey::F12 => keysyms::function_key(12)?,
        _ => return None,
    })
}

// X11 can unmap or iconify without a winit resize or occlusion event.
struct X11Visibility {
    conn: RustConnection,
    window: u32,
    wm_state: u32,
}

impl X11Visibility {
    fn connect(window: u32) -> Option<Self> {
        let (conn, _) = x11rb::connect(None).ok()?;
        Self::new(conn, window)
    }

    fn new(conn: RustConnection, window: u32) -> Option<Self> {
        let wm_state = conn
            .intern_atom(false, b"WM_STATE")
            .ok()?
            .reply()
            .ok()?
            .atom;
        Some(Self {
            conn,
            window,
            wm_state,
        })
    }

    fn is_hidden(&self) -> bool {
        let attrs = self
            .conn
            .get_window_attributes(self.window)
            .ok()
            .and_then(|c| c.reply().ok());
        if attrs.is_some_and(|a| a.map_state != MapState::VIEWABLE) {
            return true;
        }
        self.conn
            .get_property(false, self.window, self.wm_state, self.wm_state, 0, 2)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|p| p.value32().and_then(|mut values| values.next()))
            == Some(3)
    }
}

#[cfg(test)]
#[path = "app_tests.rs"]
mod tests;
