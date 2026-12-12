//! Redaction for stored UI trees, logs and reports. A JSON string or an XML value is decoded,
//! redacted on its own and encoded again, so the document's quotes can never be mistaken for
//! a credential's quotes. JSON is rewritten token by token, so numbers, spacing and key order
//! stay as written. Text that redaction does not change is stored byte for byte.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

use super::{decode_json_key_lossy, is_flag, redact_secrets, ArtifactOrigin};

const REDACTED: &str = "[REDACTED]";
/// Noncharacters never appear in real documents. The first two wrap the index of a JSON value
/// masked in plain text, where a literal `VALUE_START` is written as `VALUE_START` and `x`.
/// The third marks an XML reference that decoding keeps as written.
const VALUE_START: char = '\u{FDD0}';
const VALUE_END: char = '\u{FDD1}';
const KEPT: char = '\u{FDD2}';
const XML_REFERENCE: &str = r"#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z_:][\w.:-]*";

pub(super) fn redact_text_artifact(text: &str, origin: ArtifactOrigin) -> String {
    let lighthouse = origin == ArtifactOrigin::Lighthouse;
    let start = text.len()
        - text
            .trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n'])
            .len();
    let body = &text[start..];
    if matches!(body.as_bytes().first(), Some(b'{' | b'['))
        && json_value_end(body.as_bytes())
            .is_some_and(|end| body[end..].trim_matches([' ', '\t', '\r', '\n']).is_empty())
    {
        return format!(
            "{}{}",
            &text[..start],
            redact_json_text(body, false, lighthouse)
        );
    }
    // Lighthouse HTML is stored as text: its script bodies are not markup.
    if body.starts_with('<') && !lighthouse {
        return redact_markup(text);
    }
    let split_cr_logcat = origin == ArtifactOrigin::AndroidLogcat;
    let mut tracker = MultilineJsonTracker::default();
    ArtifactLines::new(text, split_cr_logcat)
        .map(|line| tracker.redact_line(line, origin))
        .collect()
}

/// Splits text into lines on `\n`, and for Android logcat also splits on bare `\r`
/// when a new logcat header immediately follows so CR-delimited records stay separate (#401).
struct ArtifactLines<'a> {
    text: &'a str,
    pos: usize,
    split_cr_logcat: bool,
}

impl<'a> ArtifactLines<'a> {
    fn new(text: &'a str, split_cr_logcat: bool) -> Self {
        Self {
            text,
            pos: 0,
            split_cr_logcat,
        }
    }
}

impl<'a> Iterator for ArtifactLines<'a> {
    type Item = &'a str;

    fn next(&mut self) -> Option<Self::Item> {
        if self.pos >= self.text.len() {
            return None;
        }
        let start = self.pos;
        let bytes = self.text.as_bytes();
        let mut i = start;
        while i < bytes.len() {
            match bytes[i] {
                b'\n' => {
                    self.pos = i + 1;
                    return Some(&self.text[start..self.pos]);
                }
                b'\r'
                    if self.split_cr_logcat
                        && bytes.get(i + 1) != Some(&b'\n')
                        && split_logcat_prefix(&self.text[i + 1..]).is_some() =>
                {
                    self.pos = i + 1;
                    return Some(&self.text[start..self.pos]);
                }
                _ => i += 1,
            }
        }
        self.pos = bytes.len();
        Some(&self.text[start..self.pos])
    }
}

/// Carried JSON container context across lines of one log stream (#401).
#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum PendingSecret {
    #[default]
    None,
    /// Previous line ended with a standalone quoted secret key, waiting for `:` or `=`.
    BeforeColon,
    /// Previous line ended with a secret key and `:` / `=`, waiting for its value.
    BeforeValue,
}

#[derive(Default)]
struct MultilineJsonState {
    frames: Vec<Frame>,
    expect: Option<Expect>,
    pending_secret: PendingSecret,
}

impl MultilineJsonState {
    fn is_active(&self) -> bool {
        !self.frames.is_empty() || self.pending_secret != PendingSecret::None
    }

    fn mark_secret(&mut self) {
        // Child frames inherit `secret` when pushed, so a secret root guarantees the whole stack.
        if matches!(
            self.frames.first(),
            Some(Frame::Object { secret: true, .. } | Frame::Array { secret: true, .. })
        ) {
            return;
        }
        for frame in &mut self.frames {
            match frame {
                Frame::Object { secret, .. } | Frame::Array { secret, .. } => *secret = true,
            }
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }
}

/// Tracks independent multiline JSON secret contexts per Android logcat stream (#401).
/// Total stream state is bounded by input size, so no active stream is ever evicted.
#[derive(Default)]
struct MultilineJsonTracker {
    streams: HashMap<Option<String>, MultilineJsonState>,
    last_stream: Option<Option<String>>,
}

impl MultilineJsonTracker {
    fn put_stream(&mut self, key: Option<String>, state: MultilineJsonState) {
        if state.is_active() {
            self.last_stream = Some(key.clone());
            self.streams.insert(key, state);
        } else if self.last_stream.as_ref() == Some(&key) {
            self.last_stream = None;
        }
    }

    fn try_unprefixed_continuation(&mut self, line: &str, lighthouse: bool) -> Option<String> {
        let last_key = self.last_stream.clone()?;
        let mut state = self.streams.remove(&last_key)?;
        let result = redact_active_multiline(line, "", line, lighthouse, &mut state);
        self.put_stream(last_key, state);
        result
    }

    fn redact_line(&mut self, line: &str, origin: ArtifactOrigin) -> String {
        let lighthouse = origin == ArtifactOrigin::Lighthouse;
        let parsed_logcat = (origin == ArtifactOrigin::AndroidLogcat)
            .then(|| split_logcat_prefix(line))
            .flatten();
        let line_stream = parsed_logcat.as_ref().map(|(_, s, _)| s.clone());
        let (prefix, body) = match &parsed_logcat {
            Some((p, _, b)) => (*p, *b),
            None => ("", line),
        };
        let prefix_secret = !prefix.is_empty() && assigns_secret(prefix, &QuoteTracker::default());
        if let Some(mut state) = self.streams.remove(&line_stream) {
            let result = redact_active_multiline(line, prefix, body, lighthouse, &mut state);
            if prefix_secret {
                state.mark_secret();
            }
            self.put_stream(line_stream.clone(), state);
            if let Some(redacted) = result {
                return redacted;
            }
        } else if line_stream.is_none() && origin == ArtifactOrigin::AndroidLogcat {
            if let Some(redacted) = self.try_unprefixed_continuation(line, lighthouse) {
                return redacted;
            }
        }
        let mut fresh_state = MultilineJsonState::default();
        let out = redact_fresh_line(line, false, lighthouse, &mut fresh_state);
        if prefix_secret {
            fresh_state.mark_secret();
        }
        if !fresh_state.is_active() && standalone_secret_key(body.trim_end_matches(['\r', '\n'])) {
            fresh_state.pending_secret = PendingSecret::BeforeColon;
        }
        self.put_stream(line_stream, fresh_state);
        out
    }
}

fn is_logcat_priority(byte: u8) -> bool {
    matches!(byte, b'V' | b'D' | b'I' | b'W' | b'E' | b'F' | b'A' | b'S')
}

fn matches_ts_template(bytes: &[u8], template: &[u8]) -> bool {
    bytes.len() >= template.len()
        && template
            .iter()
            .enumerate()
            .all(|(i, &expected)| match expected {
                b'd' => bytes[i].is_ascii_digit(),
                lit => bytes[i] == lit,
            })
}

fn strip_calendar_timestamp(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    let offset = if matches_ts_template(b, b"dddd-") {
        5
    } else {
        0
    };
    if !matches_ts_template(&b[offset..], b"dd-dd dd:dd:dd.ddd") {
        return None;
    }
    let mut end = offset + 18;
    while end < b.len() && b[end].is_ascii_digit() {
        end += 1;
    }
    if b.get(end) != Some(&b' ') {
        return None;
    }
    let rest = s[end..].trim_start_matches(' ');
    let rb = rest.as_bytes();
    if rb.len() >= 6 && matches!(rb[0], b'+' | b'-') && matches_ts_template(&rb[1..], b"dddd ") {
        return Some(rest[5..].trim_start_matches(' '));
    }
    Some(rest)
}

fn strip_epoch_timestamp(s: &str) -> Option<&str> {
    let trimmed = s.trim_start_matches(' ');
    if s.len() - trimmed.len() > 16 {
        return None;
    }
    let b = trimmed.as_bytes();
    let secs = b.iter().take_while(|c| c.is_ascii_digit()).count();
    if secs == 0 || secs > 14 || b.get(secs) != Some(&b'.') {
        return None;
    }
    let frac = b[secs + 1..]
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    if frac == 0 || frac > 9 {
        return None;
    }
    let end = secs + 1 + frac;
    (b.get(end) == Some(&b' ')).then(|| trimmed[end..].trim_start_matches(' '))
}

/// Strip an optional Android logcat timestamp (`[YYYY-]MM-DD HH:MM:SS.mmm ` or epoch `SSSSSS.mmm `) from `s`.
fn strip_logcat_timestamp(s: &str) -> Option<&str> {
    strip_calendar_timestamp(s).or_else(|| strip_epoch_timestamp(s))
}

fn find_header_colon(s: &str, max_len: usize) -> Option<usize> {
    let limit = s.len().min(max_len + 1);
    for (i, &byte) in s.as_bytes()[..limit].iter().enumerate() {
        match byte {
            b':' => return Some(i),
            b'\r' | b'\n' => return None,
            _ => {}
        }
    }
    None
}

fn split_brief_prefix<'a>(
    line: &'a str,
    rest: &'a str,
    offset: usize,
) -> Option<(&'a str, String, &'a str)> {
    let bytes = rest.as_bytes();
    if bytes.len() < 3 || !is_logcat_priority(bytes[0]) || bytes[1] != b'/' {
        return None;
    }
    let colon = find_header_colon(rest, 160)?;
    if colon < 3 {
        return None;
    }
    let body_start = match bytes.get(colon + 1) {
        Some(&b' ') => colon + 2,
        None | Some(b'\r' | b'\n') => colon + 1,
        _ => return None,
    };
    let stream = rest[..colon].trim_end_matches(' ').to_owned();
    Some((
        &line[..offset + body_start],
        stream,
        &line[offset + body_start..],
    ))
}

fn split_threadtime_prefix<'a>(line: &'a str, rest: &'a str) -> Option<(&'a str, String, &'a str)> {
    let pid_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    let pid = (pid_len > 0).then(|| &rest[..pid_len])?;
    let after_pid = rest[pid_len..].trim_start_matches(' ');
    if after_pid.len() == rest.len() - pid_len {
        return None;
    }
    let tid_len = after_pid.bytes().take_while(u8::is_ascii_digit).count();
    let tid = (tid_len > 0).then(|| &after_pid[..tid_len])?;
    let after_tid = after_pid[tid_len..].trim_start_matches(' ');
    let tb = after_tid.as_bytes();
    if tb.len() < 3 || !is_logcat_priority(tb[0]) || tb[1] != b' ' {
        return None;
    }
    let priority = char::from(tb[0]);
    let after_prio = after_tid[2..].trim_start_matches(' ');
    let colon = find_header_colon(after_prio, 160)?;
    if colon == 0 {
        return None;
    }
    let body_rel = match after_prio.as_bytes().get(colon + 1) {
        Some(&b' ') => colon + 2,
        None | Some(b'\r' | b'\n') => colon + 1,
        _ => return None,
    };
    let tag = after_prio[..colon].trim_end_matches(' ');
    let prefix_len = line.len() - after_prio.len() + body_rel;
    Some((
        &line[..prefix_len],
        format!("{pid}:{tid}:{priority}:{tag}"),
        &line[prefix_len..],
    ))
}

/// Parse an Android logcat prefix in `brief`, `time`, or `threadtime` format (#401).
/// Returns `(full_prefix, stream_key_without_timestamp, body)`.
fn split_logcat_prefix(line: &str) -> Option<(&str, String, &str)> {
    let rest = strip_logcat_timestamp(line).unwrap_or(line);
    let offset = line.len() - rest.len();
    if let Some(parsed) = split_brief_prefix(line, rest, offset) {
        return Some(parsed);
    }
    if offset == 0 {
        return None;
    }
    split_threadtime_prefix(line, rest)
}

struct StrictChunk {
    stored: String,
    used: usize,
    hit_error: bool,
    closed: bool,
}

fn json_literal_end(bytes: &[u8], start: usize) -> Option<usize> {
    let end = match bytes[start] {
        b't' if bytes[start..].starts_with(b"true") => start + 4,
        b'f' if bytes[start..].starts_with(b"false") => start + 5,
        b'n' if bytes[start..].starts_with(b"null") => start + 4,
        _ => return None,
    };
    match bytes.get(end) {
        None | Some(b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']') => Some(end),
        _ => None,
    }
}

enum StrictStep {
    Advance(usize),
    Closed(usize),
    Error(usize),
}

#[derive(Clone, Copy)]
struct StrictOpts {
    root_secret: bool,
    lighthouse: bool,
    redact_secret_keys: bool,
}

fn object_key_terminated(bytes: &[u8], end: usize, inherited: bool) -> bool {
    let next = bytes[end..]
        .iter()
        .copied()
        .find(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'));
    matches!(next, None | Some(b':')) || (inherited && next == Some(b'='))
}

fn step_strict_string(
    json: &str,
    index: usize,
    (inherited, opts): (bool, StrictOpts),
    frames: &mut [Frame],
    expect: &mut Expect,
    stored: &mut String,
) -> StrictStep {
    let bytes = json.as_bytes();
    let is_key = matches!(*expect, Expect::Key | Expect::KeyOrClose);
    let Some(end) = json_string_end(bytes, index) else {
        if inherited {
            stored.push_str(&format!("\"{REDACTED}\""));
            return StrictStep::Error(json.len());
        }
        return StrictStep::Error(index);
    };
    let token = &json[index..end];
    if is_key {
        if !object_key_terminated(bytes, end, inherited) {
            return StrictStep::Error(index);
        }
        let root = frames.len() == 1;
        if let Some(Frame::Object { key, audit_map, .. }) = frames.last_mut() {
            *key = serde_json::from_str::<String>(token).map_or(Key::Secret, |name| {
                key_kind(&name, *audit_map, opts.lighthouse && root)
            });
        }
        stored.push_str(&redact_json_string(
            token,
            opts.redact_secret_keys && inherited,
        ));
        *expect = Expect::Colon;
    } else {
        if !array_scalar_terminated(bytes, end, frames) {
            return StrictStep::Error(index);
        }
        mark_value_started(frames);
        stored.push_str(&redact_json_string(token, inherited));
        *expect = Expect::CommaOrClose;
    }
    StrictStep::Advance(end)
}

fn array_scalar_terminated(bytes: &[u8], end: usize, frames: &[Frame]) -> bool {
    if !matches!(frames.last(), Some(Frame::Array { .. })) {
        return true;
    }
    let next = bytes[end..]
        .iter()
        .copied()
        .find(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'));
    matches!(next, None | Some(b',' | b']'))
}

fn step_strict_scalar(
    json: &str,
    index: usize,
    inherited: bool,
    frames: &mut [Frame],
    expect: &mut Expect,
    stored: &mut String,
) -> StrictStep {
    let bytes = json.as_bytes();
    match bytes[index] {
        b'-' | b'0'..=b'9' => {
            let Some(end) = json_number_end(bytes, index) else {
                return StrictStep::Error(index);
            };
            if !array_scalar_terminated(bytes, end, frames) {
                return StrictStep::Error(index);
            }
            mark_value_started(frames);
            if inherited {
                stored.push_str(&format!("\"{REDACTED}\""));
            } else {
                stored.push_str(&json[index..end]);
            }
            *expect = Expect::CommaOrClose;
            StrictStep::Advance(end)
        }
        b't' | b'f' | b'n' => {
            let Some(end) = json_literal_end(bytes, index) else {
                return StrictStep::Error(index);
            };
            if !array_scalar_terminated(bytes, end, frames) {
                return StrictStep::Error(index);
            }
            mark_value_started(frames);
            stored.push_str(&json[index..end]);
            *expect = Expect::CommaOrClose;
            StrictStep::Advance(end)
        }
        _ => StrictStep::Error(index),
    }
}

fn step_missing_comma(
    json: &str,
    index: usize,
    opts: StrictOpts,
    frames: &mut Vec<Frame>,
    expect: &mut Expect,
    stored: &mut String,
) -> Option<StrictStep> {
    let inherited = opts.root_secret || inherited_secret(frames, false);
    if !inherited {
        return None;
    }
    let byte = json.as_bytes()[index];
    match frames.last() {
        Some(Frame::Object { .. }) if byte == b'"' => {
            let end = json_string_end(json.as_bytes(), index)?;
            colon_follows(json, end, frames, false, inherited).then(|| {
                *expect = Expect::Key;
                step_strict_string(json, index, (inherited, opts), frames, expect, stored)
            })
        }
        Some(Frame::Array { .. })
            if matches!(
                byte,
                b'"' | b'{' | b'[' | b'-' | b'0'..=b'9' | b't' | b'f' | b'n'
            ) =>
        {
            *expect = Expect::Value;
            Some(step_strict_token(json, index, opts, frames, expect, stored))
        }
        _ => None,
    }
}

fn single_quoted_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut escaped = false;
    while i < bytes.len() {
        let byte = bytes[i];
        if escaped {
            escaped = false;
        } else if byte == b'\\' {
            escaped = true;
        } else if byte == b'\'' {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn relaxed_object_key_end(bytes: &[u8], index: usize) -> Option<usize> {
    let key_end = if bytes[index] == b'\'' {
        single_quoted_end(bytes, index)?
    } else {
        let len = bytes[index..]
            .iter()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$' | b'.' | b'-'))
            .count();
        if len == 0 {
            return None;
        }
        index + len
    };
    let ws = bytes[key_end..]
        .iter()
        .take_while(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        .count();
    let sep = key_end + ws;
    matches!(bytes.get(sep), Some(b':' | b'=')).then_some(sep + 1)
}

fn step_relaxed_single_quote(
    bytes: &[u8],
    index: usize,
    frames: &mut [Frame],
    expect: &mut Expect,
    stored: &mut String,
) -> StrictStep {
    match single_quoted_end(bytes, index) {
        Some(end) => {
            if !array_scalar_terminated(bytes, end, frames) {
                return StrictStep::Error(index);
            }
            mark_value_started(frames);
            stored.push_str(&format!("'{REDACTED}'"));
            *expect = Expect::CommaOrClose;
            StrictStep::Advance(end)
        }
        None => {
            mark_value_started(frames);
            stored.push_str(&format!("'{REDACTED}'"));
            StrictStep::Error(bytes.len())
        }
    }
}

fn relaxed_bare_value_end(
    bytes: &[u8],
    index: usize,
    expect: Expect,
    in_array: bool,
) -> Option<usize> {
    if matches!(bytes[index], b',' | b'}' | b']') {
        return None;
    }
    let len = bytes[index..]
        .iter()
        .take_while(|b| !matches!(b, b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'))
        .count();
    if len == 0 {
        return None;
    }
    let end = index + len;
    if !in_array && expect == Expect::Value {
        return Some(end);
    }
    if !in_array
        || !matches!(
            expect,
            Expect::Value | Expect::ValueOrClose | Expect::CommaOrClose
        )
    {
        return None;
    }
    let next = bytes[end..]
        .iter()
        .copied()
        .find(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'));
    matches!(next, None | Some(b',' | b']')).then_some(end)
}

fn step_relaxed_secret_token(
    json: &str,
    index: usize,
    frames: &mut [Frame],
    expect: &mut Expect,
    stored: &mut String,
) -> Option<StrictStep> {
    let bytes = json.as_bytes();
    if *expect == Expect::Colon && bytes[index] == b'=' {
        stored.push('=');
        *expect = Expect::Value;
        return Some(StrictStep::Advance(index + 1));
    }
    let in_array = matches!(frames.last(), Some(Frame::Array { .. }));
    if !in_array
        && matches!(
            *expect,
            Expect::Key | Expect::KeyOrClose | Expect::CommaOrClose
        )
    {
        if let Some(sep_end) = relaxed_object_key_end(bytes, index) {
            stored.push_str(&json[index..sep_end]);
            *expect = Expect::Value;
            return Some(StrictStep::Advance(sep_end));
        }
    }
    let accepts_value = matches!(*expect, Expect::Value | Expect::ValueOrClose)
        || (in_array && *expect == Expect::CommaOrClose);
    if accepts_value && bytes[index] == b'\'' {
        return Some(step_relaxed_single_quote(
            bytes, index, frames, expect, stored,
        ));
    }
    if let Some(end) = relaxed_bare_value_end(bytes, index, *expect, in_array) {
        mark_value_started(frames);
        stored.push_str(REDACTED);
        *expect = Expect::CommaOrClose;
        return Some(StrictStep::Advance(end));
    }
    None
}

fn step_strict_token(
    json: &str,
    index: usize,
    opts: StrictOpts,
    frames: &mut Vec<Frame>,
    expect: &mut Expect,
    stored: &mut String,
) -> StrictStep {
    let inherited = opts.root_secret || inherited_secret(frames, false);
    let byte = json.as_bytes()[index];
    let wants_value = matches!(*expect, Expect::Value | Expect::ValueOrClose);
    let can_close = frames.last().map(Frame::closer) == Some(byte)
        && matches!(
            *expect,
            Expect::CommaOrClose
                | Expect::ValueOrClose
                | Expect::KeyOrClose
                | Expect::Key
                | Expect::Value
        );
    let step = match byte {
        b'{' if wants_value => {
            track_structure(b'{', inherited, frames);
            stored.push('{');
            *expect = Expect::KeyOrClose;
            StrictStep::Advance(index + 1)
        }
        b'[' if wants_value => {
            track_structure(b'[', inherited, frames);
            stored.push('[');
            *expect = Expect::ValueOrClose;
            StrictStep::Advance(index + 1)
        }
        b'}' | b']' if can_close => {
            track_structure(byte, inherited, frames);
            stored.push(char::from(byte));
            *expect = Expect::CommaOrClose;
            if frames.is_empty() {
                StrictStep::Closed(index + 1)
            } else {
                StrictStep::Advance(index + 1)
            }
        }
        b',' if *expect == Expect::CommaOrClose => {
            track_structure(b',', inherited, frames);
            stored.push(',');
            *expect = match frames.last() {
                Some(Frame::Object { .. }) => Expect::Key,
                _ => Expect::Value,
            };
            StrictStep::Advance(index + 1)
        }
        b':' if *expect == Expect::Colon => {
            track_structure(b':', inherited, frames);
            stored.push(':');
            *expect = Expect::Value;
            StrictStep::Advance(index + 1)
        }
        b'"' if wants_value || matches!(*expect, Expect::Key | Expect::KeyOrClose) => {
            step_strict_string(json, index, (inherited, opts), frames, expect, stored)
        }
        _ if wants_value => step_strict_scalar(json, index, inherited, frames, expect, stored),
        _ if *expect == Expect::CommaOrClose => {
            step_missing_comma(json, index, opts, frames, expect, stored)
                .unwrap_or(StrictStep::Error(index))
        }
        _ => StrictStep::Error(index),
    };
    match step {
        StrictStep::Error(at) if inherited && at == index => {
            step_relaxed_secret_token(json, index, frames, expect, stored)
                .unwrap_or(StrictStep::Error(at))
        }
        other => other,
    }
}

/// Advance strict JSON token redaction across one line fragment while keeping
/// `frames` and `expect` in sync across pretty-printed lines (#401).
fn rewrite_strict_json_chunk(
    json: &str,
    frames: &mut Vec<Frame>,
    expect: &mut Expect,
    opts: StrictOpts,
) -> StrictChunk {
    let bytes = json.as_bytes();
    let mut stored = String::with_capacity(json.len());
    let mut index = 0;
    while index < bytes.len() {
        let ws = bytes[index..]
            .iter()
            .take_while(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
            .count();
        if ws > 0 {
            stored.push_str(&json[index..index + ws]);
            index += ws;
            if index >= bytes.len() {
                break;
            }
        }
        match step_strict_token(json, index, opts, frames, expect, &mut stored) {
            StrictStep::Advance(next) => index = next,
            StrictStep::Closed(next) => {
                return StrictChunk {
                    stored,
                    used: next,
                    hit_error: false,
                    closed: true,
                };
            }
            StrictStep::Error(at) => {
                return StrictChunk {
                    stored,
                    used: at,
                    hit_error: true,
                    closed: false,
                };
            }
        }
    }
    StrictChunk {
        stored,
        used: index,
        hit_error: false,
        closed: false,
    }
}

fn expand_masked(masked: &str, values: &[String]) -> String {
    let redacted = redact_secrets(masked);
    if values.is_empty() && !redacted.contains(VALUE_START) {
        return redacted;
    }
    static MARKER: OnceLock<Regex> = OnceLock::new();
    let marker = MARKER.get_or_init(|| Regex::new(r"\x{FDD0}(?:([0-9]+)\x{FDD1}|x)").unwrap());
    marker
        .replace_all(&redacted, |captures: &regex::Captures<'_>| {
            match captures.get(1) {
                Some(index) => index
                    .as_str()
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| values.get(index))
                    .map_or_else(|| captures[0].to_owned(), Clone::clone),
                None => VALUE_START.to_string(),
            }
        })
        .into_owned()
}

fn redact_fresh_line(
    text: &str,
    leading_secret: bool,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> String {
    let (masked, values, carried) = mask_json_values_carrying(text, leading_secret, lighthouse);
    if let Some(next_state) = carried {
        *state = next_state;
    }
    expand_masked(&masked, &values)
}

fn redact_secret_tail(
    body: &str,
    chunk_used: usize,
    content_len: usize,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> String {
    let tail_content = &body[chunk_used..content_len];
    let eol = &body[content_len..];
    if tail_content.trim().is_empty() {
        if let Some(expect) = state.expect.as_mut() {
            *expect = Expect::CommaOrClose;
        }
        return format!("{tail_content}{eol}");
    }
    let closers = tail_content
        .bytes()
        .filter(|b| matches!(b, b'}' | b']'))
        .count();
    let keep = state.frames.len().min(closers + 1);
    let openers: String = state.frames[state.frames.len() - keep..]
        .iter()
        .map(|frame| match frame {
            Frame::Object { .. } => '{',
            Frame::Array { .. } => '[',
        })
        .collect();
    let wrapped = format!("{openers}{tail_content}");
    let rewrite = rewrite_json(&wrapped, true, (lighthouse, true));
    let mut stored = redact_secrets(&rewrite.stored);
    if let Some(stripped) = stored.strip_prefix(&openers) {
        stored = stripped.to_owned();
    }
    if rewrite.uncertain {
        stored.push_str(REDACTED);
        if let Some(expect) = state.expect.as_mut() {
            *expect = Expect::CommaOrClose;
        }
        return format!("{stored}{eol}");
    }
    let consumed = rewrite.used.saturating_sub(openers.len());
    let new_len = state.frames.len() - keep;
    state.frames.truncate(new_len);
    if state.frames.is_empty() {
        state.clear();
        let rest_out = redact_fresh_line(&body[chunk_used + consumed..], false, lighthouse, state);
        return format!("{stored}{rest_out}");
    }
    if let Some(expect) = state.expect.as_mut() {
        *expect = Expect::CommaOrClose;
    }
    format!(
        "{stored}{}",
        redact_fragment(&body[chunk_used + consumed..], lighthouse)
    )
}

fn continue_json_frames(
    prefix: &str,
    body: &str,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> Option<String> {
    let content = body.trim_end_matches(['\r', '\n']);
    let eol = &body[content.len()..];
    let expect = state.expect.as_mut().expect("active frames carry expect");
    let prefix_secret = !prefix.is_empty() && assigns_secret(prefix, &QuoteTracker::default());
    let opts = StrictOpts {
        root_secret: prefix_secret,
        lighthouse,
        redact_secret_keys: prefix_secret,
    };
    let chunk = rewrite_strict_json_chunk(content, &mut state.frames, expect, opts);
    if chunk.hit_error && content[..chunk.used].trim().is_empty() {
        state.clear();
        return None;
    }
    let tail = &body[chunk.used..];
    if chunk.closed {
        state.clear();
        let tail_out = redact_fresh_line(tail, prefix_secret, lighthouse, state);
        let out = format!("{prefix}{}{tail_out}", chunk.stored);
        return Some(if prefix_secret {
            redact_secrets(&out)
        } else {
            out
        });
    }
    if chunk.hit_error {
        if prefix_secret || inherited_secret(&state.frames, false) {
            let tail_out = redact_secret_tail(body, chunk.used, content.len(), lighthouse, state);
            let out = format!("{prefix}{}{tail_out}", chunk.stored);
            return Some(if prefix_secret {
                redact_secrets(&out)
            } else {
                out
            });
        }
        state.clear();
        return Some(format!(
            "{prefix}{}{}",
            chunk.stored,
            redact_fragment(tail, lighthouse)
        ));
    }
    Some(format!("{prefix}{}{eol}", chunk.stored))
}

fn redact_synthetic_secret_value(
    rest: &str,
    sep: char,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> String {
    let synthetic_prefix = format!("password{sep}");
    let synthetic = format!("{synthetic_prefix}{rest}");
    let redacted = redact_fresh_line(&synthetic, false, lighthouse, state);
    redacted
        .strip_prefix(&synthetic_prefix)
        .unwrap_or(&redacted)
        .to_owned()
}

fn is_pending_scalar_value(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    match bytes.first().copied() {
        Some(b'"') => !json_string_end(bytes, 0)
            .is_some_and(|end| trimmed[end..].trim_start().starts_with(':')),
        Some(b'\'') => !single_quoted_end(bytes, 0)
            .is_some_and(|end| trimmed[end..].trim_start().starts_with(':')),
        Some(b'0'..=b'9') => true,
        Some(b'-') => bytes.get(1).is_some_and(u8::is_ascii_digit),
        Some(b'}' | b']' | b',') | None => false,
        Some(_) => !trimmed.contains(char::is_whitespace),
    }
}

fn redact_pending_before_colon(
    prefix: &str,
    body: &str,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> Option<String> {
    let content = body.trim_end_matches(['\r', '\n']);
    let eol = &body[content.len()..];
    let trimmed = content.trim_start();
    let sep_offset = content.len() - trimmed.len();
    let sep_byte = trimmed.as_bytes().first().copied()?;
    if !matches!(sep_byte, b':' | b'=') {
        state.clear();
        return None;
    }
    let sep = char::from(sep_byte);
    let after_sep = &content[sep_offset + 1..];
    if after_sep.trim().is_empty() {
        state.pending_secret = PendingSecret::BeforeValue;
        return Some(format!("{prefix}{content}{eol}"));
    }
    state.pending_secret = PendingSecret::None;
    let lead = &content[..sep_offset + 1];
    let rest = &body[sep_offset + 1..];
    if after_sep.trim_start().starts_with(['{', '[']) {
        let out = redact_fresh_line(rest, true, lighthouse, state);
        return Some(format!("{prefix}{lead}{out}"));
    }
    let tail = redact_synthetic_secret_value(rest, sep, lighthouse, state);
    Some(format!("{prefix}{lead}{tail}"))
}

fn redact_active_multiline(
    line: &str,
    prefix: &str,
    body: &str,
    lighthouse: bool,
    state: &mut MultilineJsonState,
) -> Option<String> {
    let content = body.trim_end_matches(['\r', '\n']);
    if content.trim().is_empty() {
        return Some(line.to_owned());
    }
    if !state.frames.is_empty() {
        return continue_json_frames(prefix, body, lighthouse, state);
    }
    let trimmed = content.trim_start();
    match state.pending_secret {
        PendingSecret::BeforeColon => redact_pending_before_colon(prefix, body, lighthouse, state),
        PendingSecret::BeforeValue if trimmed.starts_with(['{', '[']) => {
            state.pending_secret = PendingSecret::None;
            let out = redact_fresh_line(body, true, lighthouse, state);
            Some(format!("{prefix}{out}"))
        }
        PendingSecret::BeforeValue if is_pending_scalar_value(trimmed) => {
            state.pending_secret = PendingSecret::None;
            let out = redact_synthetic_secret_value(body, ':', lighthouse, state);
            Some(format!("{prefix}{out}"))
        }
        _ => {
            state.clear();
            None
        }
    }
}

/// Redact one line or one decoded value. Each JSON object or array in it, as in
/// `D/app: {"password":1} took 3ms`, is redacted as JSON. The plain-text rules see each JSON
/// value as one opaque value, so a rule such as `Cookie:` that covers the rest of the line
/// covers the JSON in it too.
fn redact_fragment(text: &str, lighthouse: bool) -> String {
    let (masked, values) = mask_json_values(text, lighthouse);
    expand_masked(&masked, &values)
}

/// Tracks the last two unescaped `"` and escaped `\"` positions on the current line of `masked`
/// so `assigns_secret` locates a quoted key's opening quote in O(1) without rescanning old text.
#[derive(Default)]
struct QuoteTracker {
    slashes: usize,
    plain_prev: Option<usize>,
    plain_last: Option<usize>,
    escaped_prev: Option<usize>,
    escaped_last: Option<usize>,
}

impl QuoteTracker {
    fn reset(&mut self) {
        *self = Self::default();
    }

    fn observe(&mut self, offset: usize, text: &str) {
        for (i, byte) in text.bytes().enumerate() {
            match byte {
                b'\\' => self.slashes += 1,
                b'\n' => self.reset(),
                b'"' => {
                    let pos = offset + i;
                    if self.slashes.is_multiple_of(2) {
                        self.plain_prev = self.plain_last;
                        self.plain_last = Some(pos);
                    } else if self.slashes % 4 == 1 {
                        // Outer JSON-escaped quote (`\"`); skip embedded `\\\"` (3 mod 4).
                        self.escaped_prev = self.escaped_last;
                        self.escaped_last = Some(pos);
                    }
                    self.slashes = 0;
                }
                _ => self.slashes = 0,
            }
        }
    }

    fn opening_quote_before(&self, close: usize, escaped: bool) -> Option<usize> {
        let (prev, last) = if escaped {
            (self.escaped_prev, self.escaped_last)
        } else {
            (self.plain_prev, self.plain_last)
        };
        if last == Some(close) {
            prev
        } else {
            last.filter(|&pos| pos < close)
        }
    }
}

/// Replace each JSON object or array with a marker and return the redacted values in order.
/// A value after a secret name, as in `password=[1,2]`, is secret as a whole. The search goes
/// on after each value, so each byte is read at most twice.
fn mask_json_values(text: &str, lighthouse: bool) -> (String, Vec<String>) {
    let (masked, values, _) = mask_json_values_carrying(text, false, lighthouse);
    (masked, values)
}

fn standalone_secret_key(line: &str) -> bool {
    let trimmed = line.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'"' || json_string_end(bytes, 0) != Some(bytes.len()) {
        return false;
    }
    serde_json::from_str::<String>(trimmed).map_or(true, |name| secret_key(&name))
}

fn mask_unclosed_json(
    slice: &str,
    (secret, lighthouse): (bool, bool),
    masked: &mut String,
    values: &mut Vec<String>,
    quotes: &mut QuoteTracker,
) -> (usize, Option<MultilineJsonState>) {
    let mut frames = Vec::new();
    let mut expect = Expect::Value;
    let opts = StrictOpts {
        root_secret: secret,
        lighthouse,
        redact_secret_keys: true,
    };
    let chunk = rewrite_strict_json_chunk(slice, &mut frames, &mut expect, opts);
    if !chunk.hit_error && !chunk.closed && !frames.is_empty() {
        values.push(chunk.stored);
        masked.push_str(&format!("{VALUE_START}{}{VALUE_END}", values.len() - 1));
        let carried = MultilineJsonState {
            frames,
            expect: Some(expect),
            pending_secret: PendingSecret::None,
        };
        return (slice.len(), Some(carried));
    }
    let used = push_broken_json(slice, (secret, lighthouse), masked, values, quotes);
    let unclosed = chunk.used == slice.len()
        || (used == slice.len() && !slice.trim_end().ends_with(['}', ']']));
    let carried = (!chunk.closed && unclosed && inherited_secret(&frames, false)).then_some(
        MultilineJsonState {
            frames,
            expect: Some(Expect::CommaOrClose),
            pending_secret: PendingSecret::None,
        },
    );
    (used, carried)
}

fn mask_json_values_carrying(
    text: &str,
    leading_secret: bool,
    lighthouse: bool,
) -> (String, Vec<String>, Option<MultilineJsonState>) {
    let mut masked = String::with_capacity(text.len());
    let mut values = Vec::new();
    let mut quotes = QuoteTracker::default();
    let end = text.trim_end_matches(['\r', '\n']).len();
    let mut last = 0;
    let mut carried: Option<MultilineJsonState> = None;
    let mut first_container = true;
    while let Some(offset) = text[last..end].find(['{', '[']) {
        let start = last + offset;
        let prefix = &text[last..start];
        push_plain(&mut masked, prefix, &mut quotes);
        let secret = (first_container && leading_secret && prefix.trim().is_empty())
            || assigns_secret(&masked, &quotes);
        first_container = false;
        last = match json_value_end(&text.as_bytes()[start..]) {
            Some(length) => {
                let json = &text[start..start + length];
                values.push(redact_json_text(json, secret, lighthouse));
                masked.push_str(&format!("{VALUE_START}{}{VALUE_END}", values.len() - 1));
                start + length
            }
            None => {
                let (used, next) = mask_unclosed_json(
                    &text[start..end],
                    (secret, lighthouse),
                    &mut masked,
                    &mut values,
                    &mut quotes,
                );
                if next.is_some() {
                    carried = next;
                }
                start + used
            }
        };
    }
    push_plain(&mut masked, &text[last..end], &mut quotes);
    if carried.is_none() && assigns_secret(&masked, &quotes) {
        carried = Some(MultilineJsonState {
            frames: Vec::new(),
            expect: None,
            pending_secret: PendingSecret::BeforeValue,
        });
    }
    push_plain(&mut masked, &text[end..], &mut quotes);
    (masked, values, carried)
}

/// Push JSON that breaks off, rewritten leniently up to where its outer container closes.
/// Plain-text rules run on the recovered span itself before it is stored behind a placeholder,
/// preserving the recovered object boundary so tokens inside it cannot bleed into trailing log text.
fn push_broken_json(
    text: &str,
    (secret, lighthouse): (bool, bool),
    masked: &mut String,
    values: &mut Vec<String>,
    quotes: &mut QuoteTracker,
) -> usize {
    let rewrite = rewrite_json(text, secret, (lighthouse, true));
    let mut stored = redact_secrets(&rewrite.stored);
    if rewrite.uncertain {
        stored.push_str(REDACTED);
        values.push(stored);
        masked.push_str(&format!("{VALUE_START}{}{VALUE_END}", values.len() - 1));
        quotes.reset();
        return text.len();
    }
    values.push(stored);
    masked.push_str(&format!("{VALUE_START}{}{VALUE_END}", values.len() - 1));
    rewrite.used
}

fn push_plain(masked: &mut String, text: &str, quotes: &mut QuoteTracker) {
    let offset = masked.len();
    if text.contains(VALUE_START) {
        let replaced = text.replace(VALUE_START, "\u{FDD0}x");
        quotes.observe(offset, &replaced);
        masked.push_str(&replaced);
    } else {
        quotes.observe(offset, text);
        masked.push_str(text);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Expect {
    Value,
    /// Right after `[`.
    ValueOrClose,
    Key,
    /// Right after `{`.
    KeyOrClose,
    Colon,
    CommaOrClose,
}

/// Where the valid JSON object or array at the start of `bytes` ends. Numbers are checked as
/// text, nesting has no limit, and each byte is read once.
fn json_value_end(bytes: &[u8]) -> Option<usize> {
    let mut closers = Vec::new();
    let (mut expect, mut index) = (Expect::Value, 0);
    loop {
        index += bytes[index..]
            .iter()
            .take_while(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
            .count();
        (expect, index) = json_token(bytes, index, expect, &mut closers)?;
        if closers.is_empty() {
            return Some(index);
        }
    }
}

/// Read one token. Returns what may follow it and the index after it.
fn json_token(
    bytes: &[u8],
    index: usize,
    expect: Expect,
    closers: &mut Vec<u8>,
) -> Option<(Expect, usize)> {
    let byte = *bytes.get(index)?;
    let value = matches!(expect, Expect::Value | Expect::ValueOrClose);
    let closes = matches!(
        expect,
        Expect::CommaOrClose | Expect::ValueOrClose | Expect::KeyOrClose
    ) && closers.last() == Some(&byte);
    Some(match byte {
        b'{' if value => {
            closers.push(b'}');
            (Expect::KeyOrClose, index + 1)
        }
        b'[' if value => {
            closers.push(b']');
            (Expect::ValueOrClose, index + 1)
        }
        b'}' | b']' if closes => {
            closers.pop();
            (Expect::CommaOrClose, index + 1)
        }
        b',' if expect == Expect::CommaOrClose && closers.last() == Some(&b'}') => {
            (Expect::Key, index + 1)
        }
        b',' if expect == Expect::CommaOrClose => (Expect::Value, index + 1),
        b':' if expect == Expect::Colon => (Expect::Value, index + 1),
        b'"' if matches!(expect, Expect::Key | Expect::KeyOrClose) => {
            (Expect::Colon, json_string_end(bytes, index)?)
        }
        _ if value => (Expect::CommaOrClose, json_scalar_end(bytes, index)?),
        _ => return None,
    })
}

fn json_scalar_end(bytes: &[u8], start: usize) -> Option<usize> {
    let word = |word: &[u8]| {
        bytes[start..]
            .starts_with(word)
            .then_some(start + word.len())
    };
    match bytes[start] {
        b'"' => json_string_end(bytes, start),
        b'-' | b'0'..=b'9' => json_number_end(bytes, start),
        b't' => word(b"true"),
        b'f' => word(b"false"),
        b'n' => word(b"null"),
        _ => None,
    }
}

fn json_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut index = start + 1;
    loop {
        match *bytes.get(index)? {
            b'"' => return Some(index + 1),
            b'\\' => index += 1 + json_escape_len(&bytes[index + 1..])?,
            0..=0x1f => return None,
            _ => index += 1,
        }
    }
}

fn json_escape_len(rest: &[u8]) -> Option<usize> {
    match *rest.first()? {
        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Some(1),
        b'u' if rest.get(1..5)?.iter().all(u8::is_ascii_hexdigit) => Some(5),
        _ => None,
    }
}

fn json_number_end(bytes: &[u8], start: usize) -> Option<usize> {
    let digits = |from: usize| {
        let end = from
            + bytes[from..]
                .iter()
                .take_while(|byte| byte.is_ascii_digit())
                .count();
        (end > from).then_some(end)
    };
    let integer = start + usize::from(bytes[start] == b'-');
    let mut index = match bytes.get(integer)? {
        b'0' => integer + 1,
        _ => digits(integer)?,
    };
    if bytes.get(index) == Some(&b'.') {
        index = digits(index + 1)?;
    }
    if matches!(bytes.get(index), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(index + 1), Some(b'+' | b'-')));
        index = digits(index + 1 + sign)?;
    }
    Some(index)
}

fn trailing_backslashes(bytes: &[u8], quote: usize) -> usize {
    let mut slashes = 0;
    let mut i = quote;
    while i > 0 && bytes[i - 1] == b'\\' {
        slashes += 1;
        i -= 1;
    }
    slashes
}

/// True when the text ends with a secret name and a separator, as in `password=`,
/// `"password": `, `"\u0070assword": ` (#403), or `"password"]: ` / `"api_keytoken": }` (#405).
/// The name follows the rules for JSON keys.
fn assigns_secret(prefix: &str, quotes: &QuoteTracker) -> bool {
    let trimmed = prefix.trim_end_matches(|ch: char| ch.is_whitespace() || matches!(ch, '}' | ']'));
    let Some(before_sep) = trimmed.strip_suffix(['=', ':']) else {
        return false;
    };
    let before_sep =
        before_sep.trim_end_matches(|ch: char| ch.is_whitespace() || matches!(ch, '}' | ']'));
    let bare_source = if let Some(quoted_end) = before_sep.strip_suffix('"') {
        let close = quoted_end.len();
        let slashes = trailing_backslashes(before_sep.as_bytes(), close);
        let escaped = match slashes % 4 {
            1 => Some(true),
            0 | 2 => Some(false),
            _ => None,
        };
        if let Some((escaped, open)) =
            escaped.and_then(|e| quotes.opening_quote_before(close, e).map(|o| (e, o)))
        {
            let decoded = if escaped {
                let outer = decode_json_key_lossy(&format!("{}\"", &before_sep[open..close - 1]));
                decode_json_key_lossy(&format!("\"{outer}\""))
            } else {
                decode_json_key_lossy(&before_sep[open..])
            };
            return secret_key(&decoded);
        }
        quoted_end.strip_suffix('\\').unwrap_or(quoted_end)
    } else {
        before_sep
    };
    let before_word = bare_source
        .trim_end_matches(|ch: char| ch.is_alphanumeric() || matches!(ch, '_' | '.' | '-'));
    let name = &bare_source[before_word.len()..];
    !name.is_empty() && secret_key(name)
}

#[derive(Clone, Copy, PartialEq)]
enum Key {
    /// The next string is a key.
    Expected,
    Plain,
    /// Plain key's `:` parsed, waiting for its value token (never recover a closer-spanning key here).
    PlainAwaitValue,
    /// Secret key parsed, waiting for its `:` (stray closers before `:` are skipped in broken JSON).
    SecretBeforeColon,
    /// Secret key's `:` parsed, waiting for the first value token (stray closers are skipped).
    SecretAwaitValue,
    Secret,
    /// The top-level `audits` key of a Lighthouse report.
    Audits,
}

#[derive(Clone, Copy)]
enum Frame {
    Object {
        secret: bool,
        audit_map: bool,
        key: Key,
    },
    /// Only JSON that broke off gives an array a key, as in `["a" "token": "x"]`.
    Array { secret: bool, key: Key },
}

impl Frame {
    fn closer(&self) -> u8 {
        match self {
            Frame::Object { .. } => b'}',
            Frame::Array { .. } => b']',
        }
    }
}

/// Rewrite one JSON value. Under a secret key every string and number is replaced, in nested
/// values too; booleans and "true" or "false" strings stay, because they are flags. Keys and
/// other strings are redacted as text. Whitespace after the value is kept.
fn redact_json_text(json: &str, secret: bool, lighthouse: bool) -> String {
    let rewrite = rewrite_json(json, secret, (lighthouse, false));
    rewrite.stored + &json[rewrite.used..]
}

struct Rewrite {
    stored: String,
    used: usize,
    /// A closer did not match its container inside a secret value.
    uncertain: bool,
}

/// Rewrite JSON token by token until its outer container closes. JSON that is `broken` is read
/// leniently: other text is copied, or replaced under a secret key, and so is a closer that does
/// not match its container, which stays open. A string or word before a colon names a key,
/// even when the comma before it is missing. Its structure is a guess, so inside a secret
/// container its keys are replaced too.
fn rewrite_json(json: &str, secret: bool, (lighthouse, broken): (bool, bool)) -> Rewrite {
    let bytes = json.as_bytes();
    let mut frames: Vec<Frame> = Vec::new();
    let mut stored = String::with_capacity(json.len());
    let mut index = 0;
    while index < bytes.len() {
        let inherited = inherited_secret(&frames, secret);
        let byte = bytes[index];
        let next = match byte {
            b'"' => push_string(
                json,
                index,
                (inherited, lighthouse, broken),
                &mut frames,
                &mut stored,
            ),
            b'-' | b'0'..=b'9' => {
                mark_value_started(&mut frames);
                Some(push_number(json, index, inherited, &mut stored))
            }
            b'{' | b'[' | b'}' | b']' | b':' | b',' | b' ' | b'\t' | b'\r' | b'\n' => {
                // Secrecy only grows inward, so `inherited` covers every open container.
                // Both `SecretBeforeColon` and `SecretAwaitValue` skip stray closers in O(1)
                // so a closer before `:` or before the first value token cannot pop the secret scope.
                let stray_in_secret = broken
                    && matches!(byte, b'}' | b']')
                    && matches!(
                        frames.last(),
                        Some(
                            Frame::Object {
                                key: Key::SecretBeforeColon | Key::SecretAwaitValue,
                                ..
                            } | Frame::Array {
                                key: Key::SecretBeforeColon | Key::SecretAwaitValue,
                                ..
                            }
                        )
                    );
                let mismatched =
                    matches!(byte, b'}' | b']') && frames.last().map(Frame::closer) != Some(byte);
                (stray_in_secret || !mismatched || !inherited).then(|| {
                    if !stray_in_secret && !mismatched {
                        track_structure(byte, inherited, &mut frames);
                    }
                    stored.push(char::from(byte));
                    index + 1
                })
            }
            _ if broken
                && json[index..]
                    .chars()
                    .next()
                    .is_some_and(char::is_whitespace) =>
            {
                let end = skip_unicode_whitespace(json, index);
                stored.push_str(&json[index..end]);
                Some(end)
            }
            _ => push_word(
                json,
                index,
                (inherited, lighthouse),
                &mut frames,
                &mut stored,
            ),
        };
        let Some(next) = next else {
            return Rewrite {
                stored,
                used: index,
                uncertain: true,
            };
        };
        index = next;
        if frames.is_empty() {
            break;
        }
    }
    Rewrite {
        stored,
        used: index,
        uncertain: false,
    }
}

fn inherited_secret(frames: &[Frame], root: bool) -> bool {
    match frames.last() {
        Some(Frame::Object { secret, key, .. } | Frame::Array { secret, key }) => {
            *secret
                || matches!(
                    *key,
                    Key::Secret | Key::SecretBeforeColon | Key::SecretAwaitValue
                )
        }
        None => root,
    }
}

fn mark_value_started(frames: &mut [Frame]) {
    if let Some(Frame::Object { key, .. } | Frame::Array { key, .. }) = frames.last_mut() {
        match *key {
            Key::SecretAwaitValue => *key = Key::Secret,
            Key::PlainAwaitValue => *key = Key::Plain,
            _ => {}
        }
    }
}

/// Copy one string token, redacted, and return the index after it (or None when the structure
/// became uncertain inside a secret value).
fn push_string(
    json: &str,
    start: usize,
    (inherited, lighthouse, broken): (bool, bool, bool),
    frames: &mut [Frame],
    stored: &mut String,
) -> Option<usize> {
    let end = string_end(json.as_bytes(), start);
    let token = &json[start..end];
    let root = frames.len() == 1;
    let has_colon = colon_follows(json, end, frames, broken, inherited);
    let slot = key_slot(frames, has_colon, inherited)?;
    match slot {
        Some((key, audit_map)) => {
            // A key that does not decode may hide a secret name.
            let kind = serde_json::from_str::<String>(token).map_or(Key::Secret, |name| {
                key_kind(&name, audit_map, lighthouse && root)
            });
            *key = if kind == Key::Secret && broken && has_colon {
                Key::SecretBeforeColon
            } else {
                kind
            };
            stored.push_str(&redact_json_string(token, broken && inherited));
        }
        None => {
            mark_value_started(frames);
            stored.push_str(&redact_json_string(token, inherited));
        }
    }
    Some(end)
}

/// The key a string or word names, with whether it is in a Lighthouse audit map, or None for a
/// value. A token before a colon names a key even without the comma before it; inside a secret
/// value that leaves the structure uncertain, which is the outer None.
fn key_slot(
    frames: &mut [Frame],
    colon: bool,
    inherited: bool,
) -> Option<Option<(&mut Key, bool)>> {
    let (key, audit_map) = match frames.last_mut() {
        Some(Frame::Object { key, audit_map, .. }) => (key, *audit_map),
        Some(Frame::Array { key, .. }) => (key, false),
        None => return Some(None),
    };
    let current = *key;
    match current {
        Key::Expected => Some(Some((key, audit_map))),
        _ if !colon => Some(None),
        _ if inherited => None,
        _ => Some(Some((key, audit_map))),
    }
}

fn colon_follows(json: &str, end: usize, frames: &[Frame], broken: bool, inherited: bool) -> bool {
    if !broken {
        return json.as_bytes()[end..]
            .iter()
            .find(|byte| !matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
            == Some(&b':');
    }
    let mut depth = frames.len();
    let mut popped_array = false;
    for ch in json[end..].chars() {
        if ch.is_whitespace() {
            continue;
        }
        if ch == ':' {
            return true;
        }
        if inherited || !matches!(ch, ']' | '}') {
            return false;
        }
        if popped_array && ch == '}' {
            return false;
        }
        match frames.get(depth.saturating_sub(1)) {
            Some(Frame::Object {
                key: Key::PlainAwaitValue,
                ..
            }) if ch == '}' => return false,
            Some(Frame::Array { .. }) if ch == ']' && depth > 1 => {
                depth -= 1;
                popped_array = true;
            }
            _ => {}
        }
    }
    false
}

/// An audit id in a Lighthouse report, such as `third-party-cookies`, is not a secret key.
fn key_kind(name: &str, audit_map: bool, lighthouse_root: bool) -> Key {
    if audit_map {
        Key::Plain
    } else if lighthouse_root && name == "audits" {
        Key::Audits
    } else if secret_key(name) {
        Key::Secret
    } else {
        Key::Plain
    }
}

fn skip_unicode_whitespace(json: &str, mut index: usize) -> usize {
    for ch in json[index..].chars() {
        if ch.is_whitespace() {
            index += ch.len_utf8();
        } else {
            break;
        }
    }
    index
}

/// Copy a run of other text from JSON that broke off, such as `INFO` in `[INFO]`. In a key
/// position it names the key; under a secret key it is replaced unless it is a flag.
fn push_word(
    json: &str,
    start: usize,
    (inherited, lighthouse): (bool, bool),
    frames: &mut [Frame],
    stored: &mut String,
) -> Option<usize> {
    let mut end = start;
    for ch in json[start..].chars() {
        if ch.is_whitespace() || matches!(ch, '"' | '{' | '[' | '}' | ']' | ':' | ',') {
            break;
        }
        end += ch.len_utf8();
    }
    let word = &json[start..end];
    let root = frames.len() == 1;
    let has_colon = colon_follows(json, end, frames, true, inherited);
    match key_slot(frames, has_colon, inherited)? {
        Some((key, audit_map)) => {
            let kind = key_kind(word, audit_map, lighthouse && root);
            *key = if kind == Key::Secret && has_colon {
                Key::SecretBeforeColon
            } else {
                kind
            };
            stored.push_str(if inherited { REDACTED } else { word });
        }
        None if inherited && !is_flag(word) && word != "null" => {
            mark_value_started(frames);
            stored.push_str(REDACTED);
        }
        None => {
            mark_value_started(frames);
            stored.push_str(word);
        }
    }
    Some(end)
}

/// Copy one number token as written, or replace it under a secret key.
fn push_number(json: &str, start: usize, inherited: bool, stored: &mut String) -> usize {
    let length = json.as_bytes()[start..]
        .iter()
        .take_while(|byte| matches!(byte, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E'))
        .count();
    let end = start + length;
    stored.push_str(if inherited {
        "\"[REDACTED]\""
    } else {
        &json[start..end]
    });
    end
}

fn track_structure(byte: u8, inherited: bool, frames: &mut Vec<Frame>) {
    match byte {
        b'{' => {
            mark_value_started(frames);
            let audit_map = matches!(
                frames.last(),
                Some(Frame::Object {
                    key: Key::Audits,
                    ..
                })
            );
            frames.push(Frame::Object {
                secret: inherited,
                audit_map,
                key: Key::Expected,
            });
        }
        b'[' => {
            mark_value_started(frames);
            frames.push(Frame::Array {
                secret: inherited,
                key: Key::Plain,
            });
        }
        b'}' | b']' => {
            frames.pop();
        }
        b':' => {
            if let Some(Frame::Object { key, .. } | Frame::Array { key, .. }) = frames.last_mut() {
                match *key {
                    Key::SecretBeforeColon => *key = Key::SecretAwaitValue,
                    Key::Plain => *key = Key::PlainAwaitValue,
                    _ => {}
                }
            }
        }
        b',' => match frames.last_mut() {
            Some(Frame::Object { key, .. })
                if !matches!(*key, Key::SecretBeforeColon | Key::SecretAwaitValue) =>
            {
                *key = Key::Expected;
            }
            Some(Frame::Array { key, .. })
                if !matches!(*key, Key::SecretBeforeColon | Key::SecretAwaitValue) =>
            {
                *key = Key::Plain;
            }
            _ => {}
        },
        _ => {}
    }
}

fn string_end(bytes: &[u8], start: usize) -> usize {
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return index + 1,
            _ => index += 1,
        }
    }
    bytes.len()
}

/// A string that does not decode, such as one that ends in half of an emoji or lacks its closing
/// quote, is replaced whole. Raw control characters, as in JSON that broke off, are allowed.
fn redact_json_string(token: &str, secret: bool) -> String {
    let decoded = serde_json::from_str::<String>(token).or_else(|error| {
        let escaped: String = token
            .chars()
            .map(|c| match c {
                '\u{0}'..='\u{1f}' => format!("\\u{:04x}", u32::from(c)),
                c => c.to_string(),
            })
            .collect();
        if escaped.len() == token.len() {
            Err(error)
        } else {
            serde_json::from_str::<String>(&escaped)
        }
    });
    let Ok(value) = decoded else {
        return format!("\"{REDACTED}\"");
    };
    if secret && !is_flag(&value) {
        return format!("\"{REDACTED}\"");
    }
    let redacted = redact_fragment(&value, false);
    if redacted == value {
        token.to_owned()
    } else {
        serde_json::to_string(&redacted).unwrap_or_else(|_| format!("\"{REDACTED}\""))
    }
}

pub(super) fn secret_key(key: &str) -> bool {
    static KEY: OnceLock<Regex> = OnceLock::new();
    KEY.get_or_init(|| {
        // After token, a separator, capital, digit or the end must follow, so max_tokens,
        // tokenizer, and metrics like "Token count" stay readable across all redaction paths.
        Regex::new(
            r"(?i)api[_-]?key|secret|password|passwd|authorization|cookie|token(?:[_.-]|(?-i:[A-Z])|[0-9]|$)",
        )
        .unwrap()
    })
    .is_match(key)
}

/// Redact XML text, attribute values, comments and CDATA. A tag match honours quotes, so a
/// `>` inside an attribute value does not end the tag.
fn redact_markup(text: &str) -> String {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    let token = TOKEN.get_or_init(|| {
        Regex::new(r#"(?s)<!--(.*?)-->|<!\[CDATA\[(.*?)\]\]>|<(?:[^>"']|"[^"]*"|'[^']*')*>"#)
            .unwrap()
    });
    let mut stored = String::with_capacity(text.len());
    let mut last = 0;
    for found in token.captures_iter(text) {
        let whole = found.get(0).map_or(0..0, |m| m.range());
        stored.push_str(&redact_markup_text(&text[last..whole.start]));
        if let Some(comment) = found.get(1) {
            stored.push_str(&format!(
                "<!--{}-->",
                redact_fragment(comment.as_str(), false)
            ));
        } else if let Some(cdata) = found.get(2) {
            stored.push_str(&format!(
                "<![CDATA[{}]]>",
                redact_fragment(cdata.as_str(), false)
            ));
        } else {
            stored.push_str(&redact_tag(&text[whole.clone()]));
        }
        last = whole.end;
    }
    stored.push_str(&redact_markup_text(&text[last..]));
    stored
}

/// Redact one tag. Quoted attribute values are decoded first; the rest of the tag, such as a
/// DOCTYPE string or an unquoted value, is redacted as plain text.
fn redact_tag(tag: &str) -> String {
    static ATTRIBUTE: OnceLock<Regex> = OnceLock::new();
    let attribute = ATTRIBUTE
        .get_or_init(|| Regex::new(r#"([\w:.-]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)')"#).unwrap());
    let mut stored = String::with_capacity(tag.len());
    let mut last = 0;
    for captures in attribute.captures_iter(tag) {
        let whole = captures.get(0).map_or(0..0, |found| found.range());
        stored.push_str(&redact_secrets(&tag[last..whole.start]));
        stored.push_str(&redact_attribute(&captures));
        last = whole.end;
    }
    stored.push_str(&redact_secrets(&tag[last..]));
    stored
}

fn redact_attribute(captures: &regex::Captures<'_>) -> String {
    let (quote, raw) = match captures.get(3) {
        Some(value) => ('"', value.as_str()),
        None => ('\'', captures.get(4).map_or("", |value| value.as_str())),
    };
    let value = decode_xml(raw);
    let redacted = if secret_key(&captures[1]) && !is_flag(&value) {
        REDACTED.to_owned()
    } else {
        redact_fragment(&value, false)
    };
    if redacted == value {
        return captures[0].to_owned();
    }
    let encoded = encode_xml(&redacted, true);
    format!("{}{}{quote}{encoded}{quote}", &captures[1], &captures[2])
}

fn redact_markup_text(text: &str) -> String {
    let value = decode_xml(text);
    let redacted = redact_fragment(&value, false);
    if redacted == value {
        text.to_owned()
    } else {
        encode_xml(&redacted, false)
    }
}

/// Decode entity and character references. Any other reference, or a raw `KEPT`, stays behind
/// `KEPT` as written, so a decoded `&amp;x;` differs from a kept `&x;`.
fn decode_xml(text: &str) -> String {
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    let reference =
        REFERENCE.get_or_init(|| Regex::new(&format!(r"&({XML_REFERENCE});|\x{{FDD2}}")).unwrap());
    reference
        .replace_all(text, |captures: &regex::Captures<'_>| {
            let Some(name) = captures.get(1).map(|name| name.as_str()) else {
                return format!("{KEPT}#xFDD2;");
            };
            decode_reference(name).map_or_else(|| format!("{KEPT}{name};"), String::from)
        })
        .into_owned()
}

/// Decode one reference. Unknown entities, control characters and noncharacters stay as
/// written.
fn decode_reference(name: &str) -> Option<char> {
    let decoded = match name.strip_prefix('#') {
        Some(number) => match number.strip_prefix(['x', 'X']) {
            Some(hex) => u32::from_str_radix(hex, 16).ok(),
            None => number.parse().ok(),
        }
        .and_then(char::from_u32),
        None => named_entity(name),
    }?;
    let control = decoded.is_control() && !matches!(decoded, '\t' | '\n' | '\r');
    let noncharacter =
        ('\u{FDD0}'..='\u{FDEF}').contains(&decoded) || u32::from(decoded) & 0xFFFE == 0xFFFE;
    (!control && !noncharacter).then_some(decoded)
}

fn named_entity(name: &str) -> Option<char> {
    match name {
        "lt" => Some('<'),
        "gt" => Some('>'),
        "amp" => Some('&'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => None,
    }
}

/// Encode markup characters and restore kept references. An attribute keeps its line breaks
/// and tabs as character references.
fn encode_xml(text: &str, attribute: bool) -> String {
    static SPECIAL: OnceLock<Regex> = OnceLock::new();
    let special = SPECIAL.get_or_init(|| {
        Regex::new(&format!(
            r#"\x{{FDD2}}((?:{XML_REFERENCE});)|[&<>"'\n\r\t\x{{FDD2}}]"#
        ))
        .unwrap()
    });
    special
        .replace_all(text, |captures: &regex::Captures<'_>| {
            if let Some(reference) = captures.get(1) {
                return format!("&{}", reference.as_str());
            }
            match &captures[0] {
                "<" => "&lt;",
                ">" => "&gt;",
                "\"" => "&quot;",
                "'" => "&apos;",
                "\n" if attribute => "&#10;",
                "\r" if attribute => "&#13;",
                "\t" if attribute => "&#9;",
                "&" | "\u{FDD2}" => "&amp;",
                other => other,
            }
            .to_owned()
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn parse_json(text: &str) -> Value {
        serde_json::from_str(text).unwrap_or_else(|error| panic!("{error}: {text}"))
    }

    #[test]
    fn structured_text_stays_parseable_and_unchanged_text_stays_byte_for_byte() {
        let json = "{\"log\":\"token=\",\"n\":1}";
        assert_eq!(
            redact_text_artifact(json, ArtifactOrigin::DevtoolsConsole),
            json
        );
        let tree = r#"<hierarchy><node text="Password:" password="true" bounds="[0,0][9,9]"/><node text="token=" bounds="[0,9][9,18]"/></hierarchy>"#;
        assert_eq!(
            redact_text_artifact(tree, ArtifactOrigin::AndroidUiTree),
            tree
        );
        let pretty = "{\n  \"a\": 1\n}\n";
        assert_eq!(
            redact_text_artifact(pretty, ArtifactOrigin::Lighthouse),
            pretty
        );
    }

    #[test]
    fn decoded_values_lose_secrets_behind_escaped_or_encoded_quotes() {
        let tree = r#"<node text="password=&quot;first secondsecret&quot;" desc='a &gt; b'>token=abc &amp; more</node>"#;
        let stored = redact_text_artifact(tree, ArtifactOrigin::AndroidUiTree);
        assert!(
            !stored.contains("secondsecret") && !stored.contains("abc"),
            "{stored}"
        );
        assert!(
            stored.contains(r#"text="password=&quot;[REDACTED]&quot;""#),
            "{stored}"
        );
        assert!(stored.contains("desc='a &gt; b'"), "{stored}");

        let log = r#"{"log":"password=\"a\\\"tailsecret\" ok","n":1}"#;
        let stored = redact_text_artifact(log, ArtifactOrigin::DevtoolsConsole);
        assert!(!stored.contains("tailsecret"), "{stored}");
        assert_eq!(parse_json(&stored)["n"], 1);
    }

    #[test]
    fn secret_keys_lose_values_of_any_type_but_keep_flags() {
        let json = r#"{"password":123456,"auth":{"token":["t1"]},"cookies":{"sid":"c1"},"passwordField":false,"n":1}"#;
        let stored = parse_json(&redact_text_artifact(json, ArtifactOrigin::DevtoolsConsole));
        assert_eq!(stored["password"], REDACTED);
        assert_eq!(stored["auth"]["token"][0], REDACTED);
        assert_eq!(stored["cookies"]["sid"], REDACTED);
        assert_eq!(stored["passwordField"], false);
        let flag = r#"{"password":"false","n":1}"#;
        assert_eq!(
            redact_text_artifact(flag, ArtifactOrigin::DevtoolsAccessibility),
            flag
        );
        assert_eq!(stored["n"], 1);
    }

    #[test]
    fn json_keeps_numbers_spacing_and_order_and_redacts_keys() {
        let json = "{ \"password\": \"foo\",\n  \"n\": 9007199254740993.0, \"ghp_123456789\": {\"n\": 1e400} }";
        let stored = redact_text_artifact(json, ArtifactOrigin::DevtoolsAccessibility);
        assert_eq!(
            stored,
            "{ \"password\": \"[REDACTED]\",\n  \"n\": 9007199254740993.0, \"[REDACTED]\": {\"n\": 1e400} }"
        );
    }

    #[test]
    fn json_after_a_log_prefix_or_inside_a_string_is_redacted_as_json() {
        let log = "D/app: {\"password\":{\"value\":123456}}\nI/app: password=[1,2]\n{\"text\":\"{\\\"token\\\":{\\\"v\\\":7}}\"}\n";
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(lines[0], "D/app: {\"password\":{\"value\":\"[REDACTED]\"}}");
        assert_eq!(lines[1], "I/app: password=[REDACTED]");
        let nested = parse_json(lines[2]);
        let inner = parse_json(nested["text"].as_str().unwrap());
        assert_eq!(inner["token"]["v"], REDACTED);
    }

    #[test]
    fn xml_comments_and_cdata_are_redacted_and_keep_their_delimiters() {
        let tree = "<hierarchy><!-- password=commentsecret --><![CDATA[a > password=cdatasecret]]><node text=\"x\"/></hierarchy>";
        let stored = redact_text_artifact(tree, ArtifactOrigin::AtspiTree);
        assert_eq!(
            stored,
            "<hierarchy><!-- password=[REDACTED] --><![CDATA[a > password=[REDACTED]]]><node text=\"x\"/></hierarchy>"
        );
    }

    #[test]
    fn lighthouse_audit_ids_and_token_counts_keep_their_values() {
        let report = r#"{"audits":{"third-party-cookies":{"id":"third-party-cookies","score":1,"cookie":"sid=c1"}},"usage":{"max_tokens":9,"tokenizer":{"m":"x"}}}"#;
        let stored = parse_json(&redact_text_artifact(report, ArtifactOrigin::Lighthouse));
        let audit = &stored["audits"]["third-party-cookies"];
        assert_eq!(audit["id"], "third-party-cookies");
        assert_eq!(audit["score"], 1);
        assert_eq!(audit["cookie"], REDACTED);
        assert_eq!(stored["usage"]["max_tokens"], 9);
        assert_eq!(stored["usage"]["tokenizer"]["m"], "x");
        let console = r#"{"cookies":{"sid":"c1"},"accessToken":"t1"}"#;
        let stored = parse_json(&redact_text_artifact(
            console,
            ArtifactOrigin::DevtoolsConsole,
        ));
        assert_eq!(stored["cookies"]["sid"], REDACTED);
        assert_eq!(stored["accessToken"], REDACTED);
    }

    #[test]
    fn markup_redacts_doctype_and_unquoted_text_and_keeps_line_breaks_encoded() {
        let tree = "<!DOCTYPE h [ <!ENTITY s \"api_key=dtsecret1\"> ]><h><input value=x token=abc/><node text=\"line1&#10;token=t2\" desc=\"a&nbsp;b\"/></h>";
        let stored = redact_text_artifact(tree, ArtifactOrigin::AtspiTree);
        for secret in ["dtsecret1", "abc", "t2"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(
            stored.contains(r#"text="line1&#10;token=[REDACTED]""#),
            "{stored}"
        );
        assert!(stored.contains(r#"desc="a&nbsp;b""#), "{stored}");
    }

    #[test]
    fn log_lines_that_are_json_are_redacted_as_json() {
        let log = "I/app: start\n  {\"password\":42,\"msg\":\"token=\"}\nD/app: Authorization: Digest username=\"alice\", response=\"digestsecret123\"\n";
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(lines[0], "I/app: start");
        assert!(lines[1].starts_with("  {"), "{stored}");
        assert_eq!(parse_json(lines[1])["password"], REDACTED);
        assert_eq!(parse_json(lines[1])["msg"], "token=");
        assert_eq!(lines[2], "D/app: Authorization: [REDACTED]");
    }

    #[test]
    fn json_inside_a_log_line_is_redacted_and_keeps_the_line_context() {
        let log = "D/app: {\"password\":{\"value\":\"hunter2\"}} elapsed=1ms\nD/net: Cookie: a=b; c=[1]; d=cookiesecret\nW/app: {\"user\":\"a\",\"password\":{\"value\":\"cut1\"}\nI/app max_tokens=[100,200] tokenizer={\"model\":\"m\"} bounds=[0,0][9,9]\n";
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(
            lines[0],
            "D/app: {\"password\":{\"value\":\"[REDACTED]\"}} elapsed=1ms"
        );
        assert_eq!(lines[1], "D/net: Cookie: [REDACTED]");
        assert!(!lines[2].contains("cut1"), "{stored}");
        assert_eq!(
            lines[3],
            "I/app max_tokens=[100,200] tokenizer={\"model\":\"m\"} bounds=[0,0][9,9]"
        );
    }

    #[test]
    fn json_in_a_line_has_no_depth_or_number_limit_and_invalid_json_keeps_its_context() {
        let deep = format!(
            "D/app: {{\"password\":{}\"hunter1\"{}}} took 3ms",
            "{\"v\":".repeat(33),
            "}".repeat(33)
        );
        let stored = redact_text_artifact(&deep, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("hunter1"), "{stored}");
        let brackets = format!(
            "{} {{\"password\":{{\"value\":\"hunter2\"}}}}",
            "[".repeat(4096)
        );
        let stored = redact_text_artifact(&brackets, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("hunter2"), "{stored}");
        let log = "D/app: {\"password\":{\"value\":\"hunter3\",\"n\":1e400}}\nI/app: [1, \"password\": \"hunter4\"]\nI/app: {\"password\":{\"v\":\"hunter5\"}, bad\nI/app: [\"a\tb\", \"token=hunter6\"]\n";
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(
            lines[0],
            "D/app: {\"password\":{\"value\":\"[REDACTED]\",\"n\":\"[REDACTED]\"}}"
        );
        for secret in ["hunter4", "hunter5", "hunter6"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(lines[3].starts_with("I/app: [\"a\tb\", "), "{stored}");
    }

    #[test]
    fn json_that_breaks_inside_a_secret_value_loses_the_rest_of_that_value() {
        let log = "D/app: {\"password\":{\"n\":1e+,\"value\":\"hunter7\"}} took 3ms\nD/app: {\"password\":{\"value\":\"hunter8\nI/app: token: [none] received 5 items\n";
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(
            lines[0],
            "D/app: {\"password\":{\"[REDACTED]\":\"[REDACTED]\",\"[REDACTED]\":\"[REDACTED]\"}} took 3ms"
        );
        assert_eq!(
            lines[1],
            "D/app: {\"password\":{\"[REDACTED]\":\"[REDACTED]\""
        );
        assert_eq!(lines[2], "I/app: token: [REDACTED] received 5 items");
        assert!(stored.ends_with('\n'), "{stored}");
        let broken = "{\"password\":[1e+},\"hunter10\"]}\n{\"password\":{\"n\":1e+},\"api\\u005fkey\":\"hunter11\"}\n{\"a\":1e+,\"pass\\u0077ord\":{\"v\":\"hunter12\"}} [INFO] ok\n{\"password\":{1e+,\"hunter14\"}}\n";
        let stored = redact_text_artifact(broken, ArtifactOrigin::AndroidLogcat);
        for secret in ["hunter10", "hunter11", "hunter12", "hunter14"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(
            stored.lines().nth(2).unwrap().ends_with(" [INFO] ok"),
            "{stored}"
        );
        let stray = r#"{"a":1] , "pass\u0077ord": "hunter13"} [INFO]"#;
        let stored = redact_text_artifact(stray, ArtifactOrigin::AndroidLogcat);
        assert_eq!(stored, r#"{"a":1] , "pass\u0077ord": "[REDACTED]"} [INFO]"#);
        let skipping = r#"{"a":[1}, "pass\u0077ord": "hunter23"} [INFO]"#;
        let stored = redact_text_artifact(skipping, ArtifactOrigin::AndroidLogcat);
        assert!(
            stored.starts_with(r#"{"a":[1}, "pass\u0077ord": "[REDACTED]""#),
            "{stored}"
        );
        assert!(!stored.contains("hunter23"), "{stored}");
        let json = r#"{"password\ud800":"hunter9","n":1}"#;
        assert_eq!(
            redact_text_artifact(json, ArtifactOrigin::DevtoolsConsole),
            r#"{"[REDACTED]":"[REDACTED]","n":1}"#
        );
    }

    #[test]
    fn json_with_a_missing_comma_still_finds_later_secret_keys() {
        let log = r#"{"a":1 "password":{"value":"hunter20"}} [INFO] ok
{"a":1 "pass\u0077ord":"hunter15"} took 3ms
["x" "pass\u0077ord":"hunter16"] ok
{"a":"b" password:hunter17, "n":2} ok
{"password":"hunter18" "a":"hunter19"} ok
{"password":"hunter21" : "hunter22"} ok
"#;
        let stored = redact_text_artifact(log, ArtifactOrigin::AndroidLogcat);
        let lines: Vec<&str> = stored.lines().collect();
        assert_eq!(
            lines[0],
            r#"{"a":1 "password":{"[REDACTED]":"[REDACTED]"}} [INFO] ok"#
        );
        assert_eq!(lines[1], r#"{"a":1 "pass\u0077ord":"[REDACTED]"} took 3ms"#);
        assert_eq!(lines[2], r#"["x" "pass\u0077ord":"[REDACTED]"] ok"#);
        for secret in ["hunter17", "hunter18", "hunter19", "hunter21", "hunter22"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(lines[3].ends_with(r#", "n":2} ok"#), "{stored}");
    }

    #[test]
    fn json_in_a_line_accepts_lone_surrogates_and_deep_lighthouse_reports() {
        let line = r#"D/app: {"credentials":{"token":{"value":"t1","label":"\ud83d"}}}"#;
        assert_eq!(
            redact_text_artifact(line, ArtifactOrigin::DevtoolsConsole),
            r#"D/app: {"credentials":{"token":{"value":"[REDACTED]","label":"[REDACTED]"}}}"#
        );
        let html = format!(
            "<script>window.__LIGHTHOUSE_JSON__ = {{\"audits\":{{\"third-party-cookies\":{{\"id\":\"third-party-cookies\",\"score\":1}},\"script-treemap-data\":{{\"details\":{{\"nodes\":{}1{}}}}}}}}};</script>",
            "[".repeat(40),
            "]".repeat(40)
        );
        let stored = redact_text_artifact(&html, ArtifactOrigin::Lighthouse);
        assert_eq!(stored, html);
    }

    #[test]
    fn literal_markers_in_the_input_stay_as_written() {
        let line = "D/app: \u{FDD0}0\u{FDD1} [] \u{FDD0}x token=abc\n";
        assert_eq!(
            redact_text_artifact(line, ArtifactOrigin::AndroidLogcat),
            "D/app: \u{FDD0}0\u{FDD1} [] \u{FDD0}x token=[REDACTED]\n"
        );
        let json = "{\"s\":\"\u{FDD0}0\u{FDD1} []\"}";
        assert_eq!(
            redact_text_artifact(json, ArtifactOrigin::DevtoolsConsole),
            json
        );
    }

    #[test]
    fn lighthouse_keeps_audit_ids_only_and_nested_secrets_stay_covered() {
        let report = r#"{"cookies":{"sid":"session123"},"audits":{"third-party-cookies":{"id":"third-party-cookies","details":{"password":{"value":"p1"}}}}}"#;
        let stored = parse_json(&redact_text_artifact(report, ArtifactOrigin::Lighthouse));
        assert_eq!(stored["cookies"]["sid"], REDACTED);
        let audit = &stored["audits"]["third-party-cookies"];
        assert_eq!(audit["id"], "third-party-cookies");
        assert_eq!(audit["details"]["password"]["value"], REDACTED);
        let line = "password={\"v\":1}\n";
        assert_eq!(
            redact_text_artifact(line, ArtifactOrigin::Lighthouse),
            "password=[REDACTED]\n"
        );
    }

    #[test]
    fn json_strings_that_do_not_decode_are_replaced_whole() {
        let json = r#"{"msg":"token=abc \ud83d","password\ud800":"pw1","n":1}"#;
        assert_eq!(
            redact_text_artifact(json, ArtifactOrigin::DevtoolsConsole),
            r#"{"msg":"[REDACTED]","[REDACTED]":"[REDACTED]","n":1}"#
        );
    }

    #[test]
    fn rewritten_xml_keeps_literal_ampersands_and_kept_references_apart() {
        let doubled = "<h><node text=\"Tom &amp;amp; Jerry &amp;nbsp; token=abc\"/><n>x &amp;lt; y password=zz</n></h>";
        assert_eq!(
            redact_text_artifact(doubled, ArtifactOrigin::AndroidUiTree),
            "<h><node text=\"Tom &amp;amp; Jerry &amp;nbsp; token=[REDACTED]\"/><n>x &amp;lt; y password=[REDACTED]</n></h>"
        );
        let tree = "<h><node text=\"&amp;bogus; password=abc\" desc=\"&amp;lt; token=t1\" hint=\"a&nbsp;b token=t2\" note=\"&#1;\u{FDD2} token=t3\"/></h>";
        let stored = redact_text_artifact(tree, ArtifactOrigin::AtspiTree);
        assert_eq!(
            stored,
            "<h><node text=\"&amp;bogus; password=[REDACTED]\" desc=\"&amp;lt; token=[REDACTED]\" hint=\"a&nbsp;b token=[REDACTED]\" note=\"&#1;&#xFDD2; token=[REDACTED]\"/></h>"
        );
    }

    #[test]
    fn redacts_stray_closers_before_or_after_colon_and_escaped_plain_keys() {
        // #405 examples in log lines and nested broken JSON.
        let stray_before = r#"{"a":1 "password"]: "hunter21"} ok"#;
        assert_eq!(
            redact_text_artifact(stray_before, ArtifactOrigin::AndroidLogcat),
            r#"{"a":1 "password"]: "[REDACTED]"} ok"#
        );
        let stray_after = r#"{"api_keytoken": }"hunter2"}"#;
        assert_eq!(
            redact_text_artifact(stray_after, ArtifactOrigin::AndroidLogcat),
            r#"{"api_keytoken": }"[REDACTED]"}"#
        );
        let stray_nested = r#"{"api_keytoken": }{"v":"hunter3"}}"#;
        let stored = redact_text_artifact(stray_nested, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("hunter3"), "{stored}");
        let stray_brace_before = r#"{"a":1 "password"}: "hunter4"} ok"#;
        let stored = redact_text_artifact(stray_brace_before, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("hunter4"), "{stored}");
        // #403: escaped secret keys in plain text and before JSON containers.
        let escaped_plain =
            "D/app: \"\\u0070assword\": \"hunter5\" ok\nD/app: \"\\u0075ser\": \"alice\" ok\n";
        assert_eq!(
            redact_text_artifact(escaped_plain, ArtifactOrigin::AndroidLogcat),
            "D/app: \"\\u0070assword\": \"[REDACTED]\" ok\nD/app: \"\\u0075ser\": \"alice\" ok\n"
        );
        let escaped_container = r#"D/app: "\u0070assword": {"v":"hunter6"} ok"#;
        assert_eq!(
            redact_text_artifact(escaped_container, ArtifactOrigin::AndroidLogcat),
            r#"D/app: "\u0070assword": {"v":"[REDACTED]"} ok"#
        );
        // Valid JSON and lines without secret keys (including non-ASCII labels) remain byte-identical.
        let benign = r#"{"a":1,"user":"alice","items":["password","ok"]}"#;
        assert_eq!(
            redact_text_artifact(benign, ArtifactOrigin::AndroidLogcat),
            benign
        );
        let non_ascii = "D/app: clé: {}";
        assert_eq!(
            redact_text_artifact(non_ascii, ArtifactOrigin::AndroidLogcat),
            non_ascii
        );
        // Many consecutive stray closers before colon stay linear time and still redact.
        let many_closers = format!(r#"{{"a":1 "password"{}: "hunter7"}}"#, "]".repeat(8_000));
        let stored = redact_text_artifact(&many_closers, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("hunter7"), "secret leaked");
        // Nested closer after colon must not drop the inner secret scope, even with NBSP padding.
        let nested_after = r#"D/app: {"wrapper":{"password": }{"v":"SAMPLE"}}"#;
        assert!(
            !redact_text_artifact(nested_after, ArtifactOrigin::AndroidLogcat).contains("SAMPLE")
        );
        let nested_nbsp_after = "D/app: {\"wrapper\":{\"password\":\u{00a0}}{\"v\":\"SAMPLE\"}} ok";
        let redacted_nbsp_after =
            redact_text_artifact(nested_nbsp_after, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_nbsp_after.contains("SAMPLE"));
        assert!(redacted_nbsp_after.ends_with(" ok"));
        let nested_nbsp_before =
            "D/app: {\"wrapper\":{\"password\"\u{00a0}:{\"v\":\"SAMPLE\"}}} ok";
        let redacted_nbsp_before =
            redact_text_artifact(nested_nbsp_before, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_nbsp_before.contains("SAMPLE"));
        assert!(redacted_nbsp_before.ends_with(" ok"));
        // Key with only a closing quote still redacts its container value.
        let closing_only = r#"D/app: password": {"v":"SAMPLE"} ok"#;
        let redacted_closing = redact_text_artifact(closing_only, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_closing.contains("SAMPLE"));
        assert!(redacted_closing.ends_with(" ok"));
        // Unicode NBSP around colon in container assignment and broken JSON.
        let nbsp_container = "D/app: \"\\u0070assword\"\u{00a0}:\u{00a0}{\"v\":\"SAMPLE\"}";
        assert!(
            !redact_text_artifact(nbsp_container, ArtifactOrigin::AndroidLogcat).contains("SAMPLE")
        );
        let nbsp_broken = "D/app: {\"a\":1 \"password\"]\u{00a0}: {\"v\":\"SAMPLE\"}}";
        assert!(
            !redact_text_artifact(nbsp_broken, ArtifactOrigin::AndroidLogcat).contains("SAMPLE")
        );
        // Repeated malformed fragments with escaped quotes stay linear time.
        let repeated = format!("{}[INFO]", r#"[INFO] public\":"#.repeat(6_400));
        assert_eq!(
            redact_text_artifact(&repeated, ArtifactOrigin::AndroidLogcat),
            repeated
        );
    }

    #[test]
    fn redacts_multiline_and_double_escaped_secret_values() {
        // Unfinished value before next quoted key redacts both credentials (#405).
        let unfinished_same_line =
            r#"D/app: "password": ] "SAMPLE_FIRST, "token": "SAMPLE_SECOND""#;
        let redacted_same_line =
            redact_text_artifact(unfinished_same_line, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_same_line.contains("SAMPLE_FIRST"));
        assert!(!redacted_same_line.contains("SAMPLE_SECOND"));
        // Multiline LF credentials (complete and unfinished before next key) redact in redact_secrets.
        let multiline_complete = "\"password\": \"PART_ONE\nPART_TWO\"";
        let redacted_ml = super::super::redact_secrets(multiline_complete);
        assert!(!redacted_ml.contains("PART_ONE") && !redacted_ml.contains("PART_TWO"));
        let multiline_unfinished = "\"password\": \"UNFINISHED\n\"token\": \"SAMPLE_TOKEN\"";
        let redacted_ml_unf = super::super::redact_secrets(multiline_unfinished);
        assert!(!redacted_ml_unf.contains("UNFINISHED"));
        assert!(!redacted_ml_unf.contains("SAMPLE_TOKEN"));
        // JSON-escaped value ending in literal backslash (5 backslashes before quote) + next key.
        let trailing_bs_pair =
            r#"\"password\": \"SAMPLE_TRAILING\\\\\", \"token\": \"SAMPLE_SECOND\""#;
        let redacted_bs_pair =
            redact_text_artifact(trailing_bs_pair, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_bs_pair.contains("SAMPLE_TRAILING"));
        assert!(!redacted_bs_pair.contains("SAMPLE_SECOND"));
        let trailing_bs_eof = r#"\"password\": \"SAMPLE_TRAILING\\\\\""#;
        assert!(
            !redact_text_artifact(trailing_bs_eof, ArtifactOrigin::AndroidLogcat)
                .contains("SAMPLE_TRAILING")
        );
        // JSON-escaped fragment with Unicode-escaped secret key (`\\u0070assword`).
        let double_escaped_key = r#"\"\\u0070assword\": \"SAMPLE_ENCODED_KEY\""#;
        assert!(
            !redact_text_artifact(double_escaped_key, ArtifactOrigin::AndroidLogcat)
                .contains("SAMPLE_ENCODED_KEY")
        );
        // Doubly escaped secret key before a JSON array container masks numeric array values.
        let double_escaped_arr = r#"\"\\u0070assword\": [987654321]"#;
        assert!(
            !redact_text_artifact(double_escaped_arr, ArtifactOrigin::AndroidLogcat)
                .contains("987654321")
        );
        // Broken JSON multiline password across raw LF redacts both lines in redact_secrets.
        let broken_multiline = "{\"password\": \"PART_ONE\nPART_TWO\"}";
        let redacted_broken_ml = super::super::redact_secrets(broken_multiline);
        assert!(
            !redacted_broken_ml.contains("PART_ONE") && !redacted_broken_ml.contains("PART_TWO")
        );
        // Unfinished escaped secret value at EOF or before another escaped key redacts both.
        let unfinished_esc_eof = r#"D/app: \"password\": \"SAMPLE_EOF_SECRET"#;
        assert!(
            !redact_text_artifact(unfinished_esc_eof, ArtifactOrigin::AndroidLogcat)
                .contains("SAMPLE_EOF_SECRET")
        );
        let unfinished_esc_pair =
            r#"D/app: \"password\": \"SAMPLE_FIRST, \"token\": \"SAMPLE_SECOND\""#;
        let redacted_esc_pair =
            redact_text_artifact(unfinished_esc_pair, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_esc_pair.contains("SAMPLE_FIRST"));
        assert!(!redacted_esc_pair.contains("SAMPLE_SECOND"));
        // Escaped multiline value carries escaped quote style and stops at `\"`, keeping trailing text.
        let escaped_ml = "\\\"password\\\": \\\"PART_ONE\nPART_TWO\\\" keep_tail";
        let redacted_esc_ml = super::super::redact_secrets(escaped_ml);
        assert!(!redacted_esc_ml.contains("PART_ONE") && !redacted_esc_ml.contains("PART_TWO"));
        assert!(redacted_esc_ml.contains("keep_tail"));
    }

    #[test]
    fn redacts_bare_cr_and_preserves_independent_log_lines() {
        // Bare CR inside escaped and plain secret values redacts across CR within the same line.
        let bare_cr_escaped = "D/app: \\\"password\\\": \\\"PART_ONE\rPART_TWO\\\" keep_cr";
        let redacted_cr_esc = redact_text_artifact(bare_cr_escaped, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_cr_esc.contains("PART_ONE") && !redacted_cr_esc.contains("PART_TWO"));
        assert!(redacted_cr_esc.ends_with(" keep_cr"));
        let bare_cr_plain = "\"password\": \"PART_ONE\rPART_TWO\" keep_plain";
        let redacted_cr_plain =
            redact_text_artifact(bare_cr_plain, ArtifactOrigin::DevtoolsConsole);
        assert!(!redacted_cr_plain.contains("PART_ONE") && !redacted_cr_plain.contains("PART_TWO"));
        assert!(redacted_cr_plain.ends_with(" keep_plain"));
        // Bare CR between colon and opening quote still redacts the credential.
        let bare_cr_colon = "\"password\":\r\"SECRET_AFTER_CR\" keep_colon";
        let redacted_cr_colon = redact_text_artifact(bare_cr_colon, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_cr_colon.contains("SECRET_AFTER_CR"));
        assert!(redacted_cr_colon.ends_with(" keep_colon"));
        // Quoted colon in trailing text after a credential must not leave an extra quote.
        let quoted_colon = "\"password\": \"SECRET\" \":\" ok";
        assert_eq!(
            redact_text_artifact(quoted_colon, ArtifactOrigin::AndroidLogcat),
            "\"password\": \"[REDACTED]\" \":\" ok"
        );
        // Bare CR before an array value preserves quote tracker positions.
        let cr_array = "D/app: \"\\u0070assword\"]:\r[\"FIXTURE\"]";
        assert!(!redact_text_artifact(cr_array, ArtifactOrigin::AndroidLogcat).contains("FIXTURE"));
        // Unicode NBSP before a following quoted key is recognized as a key boundary.
        let nbsp_next_key = "\"password\": \"PART_ONE\u{00a0}\"token\": \"SECOND_SECRET\"";
        let redacted_nbsp = redact_text_artifact(nbsp_next_key, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_nbsp.contains("PART_ONE") && !redacted_nbsp.contains("SECOND_SECRET"));
        // Leading NBSP on the next line after an unfinished credential preserves the next field cleanly.
        let nbsp_line = "\"password\": \"PART_ONE\n\u{00a0}\"public\": \"KEEP_ME\"";
        let redacted_nbsp_line = super::super::redact_secrets(nbsp_line);
        assert!(!redacted_nbsp_line.contains("PART_ONE"));
        assert!(redacted_nbsp_line.contains("\u{00a0}\"public\": \"KEEP_ME\""));
        // Text log artifacts process each line independently so an unfinished quote on one
        // line cannot erase an adjacent DevTools JSON event or a later brief logcat record.
        let adjacent_devtools =
            "\"password\": \"UNFINISHED\n{\"type\":\"console\",\"text\":\"keep me\"}\n";
        let redacted_dt = redact_text_artifact(adjacent_devtools, ArtifactOrigin::DevtoolsConsole);
        assert!(!redacted_dt.contains("UNFINISHED"));
        assert!(redacted_dt.contains("{\"type\":\"console\",\"text\":\"keep me\"}"));
        let brief_unfinished =
            "D/app: \"password\": \"UNFINISHED\nD/app: independent safe message\n";
        let redacted_brief_unf =
            redact_text_artifact(brief_unfinished, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_brief_unf.contains("UNFINISHED"));
        assert!(redacted_brief_unf.contains("independent safe message"));
        // Unfinished value before a spaced secret key ("access token") still redacts the second credential.
        let spaced_next_key = "\"password\": \"PART_ONE, \"access token\": \"SECOND_SECRET\"";
        let redacted_spaced = redact_text_artifact(spaced_next_key, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_spaced.contains("PART_ONE"));
        assert!(!redacted_spaced.contains("SECOND_SECRET"));
        // Malformed JSON colon lookahead must not skip the object's matching closer and erase trailing log text.
        let malformed_trailing = "D/app: {\"password\": \"SECRET\"} : keep trailing log";
        let redacted_trailing =
            redact_text_artifact(malformed_trailing, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_trailing.contains("SECRET"));
        assert!(redacted_trailing.ends_with(" : keep trailing log"));
        let malformed_plain_val = "D/app: {\"a\": 1 \"public\": \"token\"} : keep trailing log";
        let redacted_plain_val =
            redact_text_artifact(malformed_plain_val, ArtifactOrigin::AndroidLogcat);
        assert!(redacted_plain_val.ends_with(" : keep trailing log"));
        // JSON-encoded secret key with an embedded escaped quote redacts both scalar and container values.
        let embedded_scalar = r#"D/app: \"a\\\"password\": \"EMBEDDED_SCALAR\""#;
        assert!(
            !redact_text_artifact(embedded_scalar, ArtifactOrigin::AndroidLogcat)
                .contains("EMBEDDED_SCALAR")
        );
        let embedded_container = r#"D/app: \"a\\\"password\": {"v":"EMBEDDED_CONTAINER"}"#;
        assert!(
            !redact_text_artifact(embedded_container, ArtifactOrigin::AndroidLogcat)
                .contains("EMBEDDED_CONTAINER")
        );
        // Escaped "access token " with trailing whitespace follows the same secret_key rule
        // as strict JSON (both preserve it, while "access token" without trailing padding redacts).
        let spaced_valid = r#"{"access token ": "KEEP_SPACED"}"#;
        assert_eq!(
            redact_text_artifact(spaced_valid, ArtifactOrigin::DevtoolsConsole),
            spaced_valid
        );
        let spaced_container = r#"D/app: \"access token\": {"v":"SPACED_OBJ_SECRET"}"#;
        assert!(
            !redact_text_artifact(spaced_container, ArtifactOrigin::AndroidLogcat)
                .contains("SPACED_OBJ_SECRET")
        );
    }

    #[test]
    fn redacts_bare_values_and_preserves_broken_json_boundaries() {
        // Plain-text pass preserves recovered broken-JSON object boundary before quoted trailing text.
        let malformed_quoted_tail = r#"D/app: {"a": 1 "public": "token"} : "keep quoted tail""#;
        assert!(
            redact_text_artifact(malformed_quoted_tail, ArtifactOrigin::AndroidLogcat)
                .ends_with(r#" : "keep quoted tail""#)
        );
        // Standalone plain-text path also preserves trailing text after a `["token"]` array.
        let standalone_arr = r#"["token"] : "keep standalone""#;
        assert_eq!(super::super::redact_secrets(standalone_arr), standalone_arr);
        // Array value inside malformed object preserves quoted tail after object closes.
        let malformed_arr_tail = r#"D/app: {"a": 1 "public": ["token"]} : "keep quoted tail""#;
        assert!(
            redact_text_artifact(malformed_arr_tail, ArtifactOrigin::AndroidLogcat)
                .ends_with(r#" : "keep quoted tail""#)
        );
        // Stray `]` after `"password"` inside a malformed array still recovers scalar and object secrets.
        let array_stray_scalar = r#"D/app: ["a" "password"]: "ARR_SCALAR"]"#;
        assert!(
            !redact_text_artifact(array_stray_scalar, ArtifactOrigin::AndroidLogcat)
                .contains("ARR_SCALAR")
        );
        let array_stray_obj = r#"D/app: ["a" "password"]: {"v": "ARR_OBJ"}]"#;
        assert!(
            !redact_text_artifact(array_stray_obj, ArtifactOrigin::AndroidLogcat)
                .contains("ARR_OBJ")
        );
        // Bare credential with embedded brackets (`BARE[middle]suffix`) redacts completely.
        let bare_brackets = "D/app: \"\\u0070assword\": BARE[middle]suffix ok";
        let redacted_bare_b = redact_text_artifact(bare_brackets, ArtifactOrigin::AndroidLogcat);
        assert!(
            !redacted_bare_b.contains("BARE")
                && !redacted_bare_b.contains("middle")
                && !redacted_bare_b.contains("suffix")
        );
        assert!(redacted_bare_b.ends_with(" ok"));
        // Bracketed suffix inside an escaped secret key preserves quote tracking for container masking.
        let bracketed_key_obj = "D/app: \"\\u0070assword[prod]\": {\"v\":\"BRACKET_SECRET\"}";
        assert!(
            !redact_text_artifact(bracketed_key_obj, ArtifactOrigin::AndroidLogcat)
                .contains("BRACKET_SECRET")
        );
        // Bare unquoted value after an escaped secret key with stray closer is redacted in both paths.
        let bare_val = "D/app: \"\\u0070assword\"]: FIXTURE_VALUE ok";
        let redacted_bare_log = redact_text_artifact(bare_val, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_bare_log.contains("FIXTURE_VALUE"));
        assert!(redacted_bare_log.ends_with(" ok"));
        let redacted_bare_sec = super::super::redact_secrets(bare_val);
        assert!(!redacted_bare_sec.contains("FIXTURE_VALUE"));
        assert!(redacted_bare_sec.ends_with(" ok"));
        // Metric keys like "Token count" keep their numeric value.
        let token_metric = r#"{"Token count": 100}"#;
        assert_eq!(
            redact_text_artifact(token_metric, ArtifactOrigin::DevtoolsConsole),
            token_metric
        );
        // Non-ASCII bare value must not panic and redacts cleanly.
        let utf8_bare = "D/app: \"\\u0070assword\"]: s\u{00e9}cret_val ok";
        let redacted_utf8 = redact_text_artifact(utf8_bare, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_utf8.contains("s\u{00e9}cret_val"));
        assert!(redacted_utf8.ends_with(" ok"));
        // Digit-prefixed bare credential redacts its full value including alphabetic suffix.
        let digit_bare = "D/app: \"\\u0070assword\"]: 12345secretTail ok";
        let redacted_digit = redact_text_artifact(digit_bare, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted_digit.contains("12345") && !redacted_digit.contains("secretTail"));
        assert!(redacted_digit.ends_with(" ok"));
        // Bare `false` and `null` keep their value and closing brace/bracket intact.
        assert_eq!(
            super::super::redact_secrets(r#"{"\u0070assword": false}"#),
            r#"{"\u0070assword": false}"#
        );
        assert_eq!(
            super::super::redact_secrets(r#"["\u0070assword": null]"#),
            r#"["\u0070assword": null]"#
        );
        // Mismatched closer `}` inside a broken array still recovers a secret key and masks nested value.
        let array_mismatched = r#"D/app: ["a" "password"}: {"v": "ARR_SECRET"}]"#;
        assert!(
            !redact_text_artifact(array_mismatched, ArtifactOrigin::AndroidLogcat)
                .contains("ARR_SECRET")
        );
    }

    #[test]
    fn redacts_bracket_led_bare_values_and_stray_comma_before_secret() {
        // Bracket-led bare credential redacts both the bracketed prefix and trailing suffix.
        let bracket_led = "D/app: \"\\u0070assword\"]: [123]SUFFIX ok";
        let redacted = redact_text_artifact(bracket_led, ArtifactOrigin::AndroidLogcat);
        assert!(!redacted.contains("123") && !redacted.contains("SUFFIX"));
        assert!(redacted.ends_with(" ok"));
        // Standalone JSON array retains its array shape.
        let standalone_json_array = r#"{"password": [1, 2]}"#;
        assert_eq!(
            redact_text_artifact(standalone_json_array, ArtifactOrigin::DevtoolsConsole),
            r#"{"password": ["[REDACTED]", "[REDACTED]"]}"#
        );
        // Stray comma before a recovered secret's first value keeps the secret pending.
        let stray_comma = "D/app: {\"\\u0070assword\"]: , \"SAMPLE\"}";
        assert!(
            !redact_text_artifact(stray_comma, ArtifactOrigin::AndroidLogcat).contains("SAMPLE")
        );
    }

    #[test]
    fn redacts_pretty_printed_json_objects_and_arrays_across_log_lines() {
        // Issue #401 literal excerpt.
        let snippet = "  \"password\": {\n    \"v\": \"pw2\"\n  }\n";
        assert_eq!(
            redact_text_artifact(snippet, ArtifactOrigin::AndroidLogcat),
            "  \"password\": {\n    \"v\": \"[REDACTED]\"\n  }\n"
        );

        // Nested objects, arrays, numbers, flags and non-secret siblings.
        let nested = concat!(
            "{\n",
            "  \"password\": {\n",
            "    \"v\": \"pw2\",\n",
            "    \"code\": 994411,\n",
            "    \"enabled\": true,\n",
            "    \"extra\": null,\n",
            "    \"items\": [\n",
            "      \"arr_secret_1\",\n",
            "      12345,\n",
            "      false,\n",
            "      { \"deep\": \"arr_secret_2\" }\n",
            "    ]\n",
            "  },\n",
            "  \"public\": \"keep_me\"\n",
            "}\n",
        );
        let stored = redact_text_artifact(nested, ArtifactOrigin::DevtoolsConsole);
        for secret in ["pw2", "994411", "arr_secret_1", "12345", "arr_secret_2"] {
            assert!(!stored.contains(secret), "{secret} leaked in {stored}");
        }
        assert!(stored.contains("\"enabled\": true"), "{stored}");
        assert!(stored.contains("\"extra\": null"), "{stored}");
        assert!(stored.contains("false,"), "{stored}");
        assert!(stored.contains("\"public\": \"keep_me\""), "{stored}");

        // Pretty-printed array directly under a secret key and newline before `{` / `[`.
        let split_colon = concat!(
            "I/app: payload:\n",
            "  \"password\":\n",
            "  [\n",
            "    \"pw_a\",\n",
            "    \"pw_b\"\n",
            "  ]\n",
            "  \"user\": \"alice\"\n",
        );
        let stored = redact_text_artifact(split_colon, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("pw_a") && !stored.contains("pw_b"),
            "{stored}"
        );
        assert!(stored.contains("\"user\": \"alice\""), "{stored}");

        // Escaped secret key opening a multiline container.
        let escaped = "  \"\\u0070assword\": {\n    \"v\": \"esc_pw\"\n  }\n";
        assert_eq!(
            redact_text_artifact(escaped, ArtifactOrigin::AndroidLogcat),
            "  \"\\u0070assword\": {\n    \"v\": \"[REDACTED]\"\n  }\n"
        );

        // Closing line that immediately opens a second secret container.
        let chained = concat!(
            "D/app: {\"password\": {\n",
            "D/app:   \"a\": \"secret_one\"\n",
            "D/app: }, \"token\": {\n",
            "D/app:   \"b\": \"secret_two\"\n",
            "D/app: }, \"public\": \"safe_tail\"}\n",
        );
        let stored = redact_text_artifact(chained, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("secret_one") && !stored.contains("secret_two"),
            "{stored}"
        );
        assert!(stored.contains("\"public\": \"safe_tail\""), "{stored}");
    }

    #[test]
    fn redacts_logcat_prefixed_multiline_json_across_interleaved_tags_and_aborts_on_prose() {
        // Threadtime logcat with ticking timestamps and an interleaved unrelated tag.
        let threadtime = concat!(
            "04-12 10:00:00.001  1234  5678 D Auth    : {\n",
            "04-12 10:00:00.001  1234  5678 D Auth    :   \"password\": {\n",
            "04-12 10:00:00.002  9999  9999 I Activity: Displayed \"com.example/.Main\" ok\n",
            "04-12 10:00:00.003  1234  5678 D Auth    :     \"v\": \"pw_threadtime\"\n",
            "04-12 10:00:00.003  1234  5678 D Auth    :   }\n",
            "04-12 10:00:00.004  1234  5678 D Auth    : }\n",
        );
        let stored = redact_text_artifact(threadtime, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("pw_threadtime"), "{stored}");
        assert!(
            stored.contains(
                "04-12 10:00:00.002  9999  9999 I Activity: Displayed \"com.example/.Main\" ok"
            ),
            "{stored}"
        );
        assert!(
            stored.contains("04-12 10:00:00.003  1234  5678 D Auth    :     \"v\": \"[REDACTED]\""),
            "{stored}"
        );

        // Truncated multiline JSON followed by normal log prose aborts cleanly without erasing prose.
        let truncated = concat!(
            "D/app:   \"password\": {\n",
            "D/app:     \"v\": \"pw_cut\n",
            "D/app: normal log message stays intact\n",
        );
        let stored = redact_text_artifact(truncated, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("pw_cut"), "{stored}");
        assert!(
            stored.contains("D/app: normal log message stays intact\n"),
            "{stored}"
        );

        // Non-JSON lines stay byte for byte identical.
        let non_json = "I/app: boot complete\nW/app: opening { section\nD/app: count=42\n";
        assert_eq!(
            redact_text_artifact(non_json, ArtifactOrigin::AndroidLogcat),
            non_json
        );

        // Two concurrent interleaved logcat streams each retain their own secret context.
        let dual_streams = concat!(
            "D/TagA: \"password\": {\n",
            "D/TagB: \"password\": {\n",
            "D/TagA:   \"a\": \"A_SECRET\"\n",
            "D/TagB:   \"b\": \"B_SECRET\"\n",
            "D/TagA: }\n",
            "D/TagB: }\n",
            "D/TagB: \"public\": \"B_SAFE\"\n",
        );
        let stored = redact_text_artifact(dual_streams, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("A_SECRET") && !stored.contains("B_SECRET"),
            "{stored}"
        );
        assert!(
            stored.contains("D/TagB: \"public\": \"B_SAFE\""),
            "{stored}"
        );

        // Missing comma inside a multiline secret object or array keeps the secret scope.
        let missing_comma = concat!(
            "\"password\": {\n",
            "  \"first\": \"FIRST_SECRET\"\n",
            "  \"second\": \"SECOND_SECRET\"\n",
            "}\n",
            "\"public\": \"KEEP_AFTER\"\n",
        );
        let stored = redact_text_artifact(missing_comma, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("FIRST_SECRET") && !stored.contains("SECOND_SECRET"),
            "{stored}"
        );
        assert!(stored.contains("\"public\": \"KEEP_AFTER\""), "{stored}");

        let missing_comma_arr =
            "\"password\": [\n  \"ARR_ONE\"\n  \"ARR_TWO\"\n]\n\"ok\": \"KEEP\"\n";
        let stored = redact_text_artifact(missing_comma_arr, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("ARR_ONE") && !stored.contains("ARR_TWO"),
            "{stored}"
        );
        assert!(stored.contains("\"ok\": \"KEEP\""), "{stored}");

        // Bare CR-delimited logcat records split cleanly and preserve unrelated trailing records.
        let bare_cr_logcat =
            "D/App: \"password\": {\rD/App: \"v\": \"CR_SECRET\"\rD/App: }\rI/Other: startup complete";
        let stored = redact_text_artifact(bare_cr_logcat, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("CR_SECRET"), "{stored}");
        assert!(stored.ends_with("I/Other: startup complete"), "{stored}");
    }

    #[test]
    fn redacts_many_streams_truncated_openers_and_split_key_colons() {
        // Over 64 concurrent open logcat streams never evict earlier streams' secret context.
        let mut many_streams = String::new();
        for i in 0..70 {
            many_streams.push_str(&format!("D/T{i}: \"password\": {{\n"));
        }
        many_streams.push_str("D/T0:   \"v\": \"STREAM0_SECRET\"\nD/T0: }\n");
        let stored = redact_text_artifact(&many_streams, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("STREAM0_SECRET"), "{stored}");

        // Truncated opening line inside a secret container still carries the scope to the next line.
        let truncated_open =
            "D/App: \"password\": {\"v\": \"CUT_FIRST\nD/App: \"next\": \"NEXT_SECRET\"\nD/App: }\n";
        let stored = redact_text_artifact(truncated_open, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("CUT_FIRST") && !stored.contains("NEXT_SECRET"),
            "{stored}"
        );

        // Key and colon on separate lines inside a multiline JSON object still redact nested values.
        let split_key_colon = concat!(
            "D/App: {\n",
            "D/App:   \"password\"\n",
            "D/App:   : {\n",
            "D/App:     \"v\": \"SAMPLE_SECRET\"\n",
            "D/App:   }\n",
            "D/App: }\n",
        );
        let stored = redact_text_artifact(split_key_colon, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("SAMPLE_SECRET"), "{stored}");
        assert!(
            stored.contains("D/App:     \"v\": \"[REDACTED]\""),
            "{stored}"
        );

        // Standalone secret key on its own line followed by `: {` on the next line (plain & logcat).
        let split_standalone = "  \"password\"\n  : {\n    \"v\": \"STANDALONE_SPLIT\"\n  }\n";
        let stored = redact_text_artifact(split_standalone, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("STANDALONE_SPLIT"), "{stored}");
        let split_logcat =
            "D/App:   \"password\"\nD/App:   : {\nD/App:     \"v\": \"LOGCAT_SPLIT\"\nD/App:   }\n";
        let stored = redact_text_artifact(split_logcat, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("LOGCAT_SPLIT"), "{stored}");

        // Standalone split assignment across three lines with a scalar value.
        let split_scalar = "D/App: \"password\"\nD/App: :\nD/App: \"SCALAR_SPLIT\"\n";
        let stored = redact_text_artifact(split_scalar, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("SCALAR_SPLIT"), "{stored}");
        assert!(stored.contains("D/App: \"[REDACTED]\""), "{stored}");
        let split_colon_scalar = "D/App: \"password\"\nD/App: : \"COLON_SCALAR\"\n";
        let stored = redact_text_artifact(split_colon_scalar, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COLON_SCALAR"), "{stored}");

        // Relaxed/unquoted member inside a known secret container still redacts its value.
        let unquoted_member =
            "D/App: \"password\": {\nD/App:   v: \"RELAXED_SECRET\"\nD/App:   'w': 'SINGLE_SECRET'\nD/App: }\nD/App: \"public\": \"SAFE_AFTER\"\n";
        let stored = redact_text_artifact(unquoted_member, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("RELAXED_SECRET") && !stored.contains("SINGLE_SECRET"),
            "{stored}"
        );
        assert!(
            stored.contains("D/App: \"public\": \"SAFE_AFTER\""),
            "{stored}"
        );
    }

    #[test]
    fn redacts_epoch_logcat_equals_members_and_bare_secret_arrays() {
        // Epoch-format logcat headers preserve multiline JSON secret context across ticking timestamps.
        let epoch_logcat = concat!(
            "1797048000.001  1234  5678 D App     : {\n",
            "1797048000.002  1234  5678 D App     : \"password\": {\n",
            "1797048000.003  1234  5678 D App     : \"v\": \"EPOCH_SECRET\"\n",
            "1797048000.004  1234  5678 D App     : }\n",
            "1797048000.005  1234  5678 D App     : }\n",
        );
        let stored = redact_text_artifact(epoch_logcat, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("EPOCH_SECRET"), "{stored}");
        assert!(
            stored.contains("1797048000.003  1234  5678 D App     : \"v\": \"[REDACTED]\""),
            "{stored}"
        );

        // Quoted key followed by `=` inside an unclosed secret object preserves state for later lines.
        let equals_member = concat!(
            "D/App: \"password\": {\"v\"= \"EQUALS_FIRST\",\n",
            "D/App: \"more\": \"EQUALS_SECOND\"\n",
            "D/App: }\n",
        );
        let stored = redact_text_artifact(equals_member, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("EQUALS_FIRST") && !stored.contains("EQUALS_SECOND"),
            "{stored}"
        );

        // Bare first item inside a multiline secret array masks both items and keeps unrelated lines.
        let bare_array = concat!(
            "D/App: \"password\": [\n",
            "D/App:   BARE_ARRAY_FIRST,\n",
            "D/App:   \"BARE_ARRAY_SECOND\"\n",
            "D/App: ]\n",
            "I/Other: startup complete\n",
        );
        let stored = redact_text_artifact(bare_array, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("BARE_ARRAY_FIRST") && !stored.contains("BARE_ARRAY_SECOND"),
            "{stored}"
        );
        assert!(stored.contains("I/Other: startup complete\n"), "{stored}");

        // Same-stream prose (including numeric-leading prose) after a trailing comma stays intact.
        let truncated_array_prose = concat!(
            "D/App: \"password\": [\n",
            "D/App: FIRST_TRUNCATED,\n",
            "D/App: normal log message\n",
        );
        let stored = redact_text_artifact(truncated_array_prose, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("FIRST_TRUNCATED"), "{stored}");
        assert!(stored.contains("D/App: normal log message\n"), "{stored}");

        let truncated_array_numeric = concat!(
            "D/App: \"password\": [\n",
            "D/App: FIRST_TRUNCATED,\n",
            "D/App: 404 startup failed\n",
        );
        let stored = redact_text_artifact(truncated_array_numeric, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("FIRST_TRUNCATED"), "{stored}");
        assert!(stored.contains("D/App: 404 startup failed\n"), "{stored}");

        let truncated_array_quoted = concat!(
            "D/App: \"password\": [\n",
            "D/App: FIRST_TRUNCATED,\n",
            "D/App: \"cache\" startup failed\n",
        );
        let stored = redact_text_artifact(truncated_array_quoted, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("FIRST_TRUNCATED"), "{stored}");
        assert!(
            stored.contains("D/App: \"cache\" startup failed\n"),
            "{stored}"
        );

        // Valid JSON CR whitespace before an array comma preserves secret array redaction.
        let cr_before_comma =
            "D/App: \"password\": [\nD/App: \"CR_FIRST\"\r,\nD/App: \"CR_SECOND\"\nD/App: ]\n";
        let stored = redact_text_artifact(cr_before_comma, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("CR_FIRST") && !stored.contains("CR_SECOND"),
            "{stored}"
        );

        // Truncated opening secret object redacts keys as well as values, matching base behavior.
        let truncated_key =
            "D/App: \"password\": {\"TRUNCATED_SECRET_KEY\": \"TRUNCATED_VALUE\",\n";
        let stored = redact_text_artifact(truncated_key, ArtifactOrigin::AndroidLogcat);
        assert!(
            !stored.contains("TRUNCATED_SECRET_KEY") && !stored.contains("TRUNCATED_VALUE"),
            "{stored}"
        );

        // Quoted-leading prose after an unclosed secret object opener stays intact.
        let object_quoted_prose = "D/App: \"password\": {\nD/App: \"cache\" startup failed\n";
        let stored = redact_text_artifact(object_quoted_prose, ArtifactOrigin::AndroidLogcat);
        assert!(
            stored.contains("D/App: \"cache\" startup failed\n"),
            "{stored}"
        );
    }

    #[test]
    fn redacts_secret_named_logcat_tag_multiline_arrays() {
        // Secret-named logcat tags (such as D/Cookie:) still redact multiline JSON array values.
        let cookie_tag = "D/Cookie: [\nD/Cookie: \"COOKIE_VAL_1\"\nD/Cookie: ]\n";
        let stored = redact_text_artifact(cookie_tag, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COOKIE_VAL_1"), "{stored}");
        let cookie_tag_prefixed = "D/Cookie: items [\nD/Cookie: \"COOKIE_VAL_2\"\nD/Cookie: ]\n";
        let stored = redact_text_artifact(cookie_tag_prefixed, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COOKIE_VAL_2"), "{stored}");
        let cookie_unprefixed = "D/Cookie: items [\n  \"COOKIE_VAL_3\"\n]\n";
        let stored = redact_text_artifact(cookie_unprefixed, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COOKIE_VAL_3"), "{stored}");
        let cookie_reopen = "D/Cookie: items [\nD/Cookie: ] items [\n  \"COOKIE_VAL_4\"\n]\n";
        let stored = redact_text_artifact(cookie_reopen, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COOKIE_VAL_4"), "{stored}");
        let cookie_error_reopen =
            "D/Cookie: items [\nD/Cookie: broken ] items [\n  \"COOKIE_VAL_5\"\n]\n";
        let stored = redact_text_artifact(cookie_error_reopen, ArtifactOrigin::AndroidLogcat);
        assert!(!stored.contains("COOKIE_VAL_5"), "{stored}");
    }

    #[test]
    fn multiline_json_redaction_stays_linear_on_4_mib_input() {
        let mut log = String::with_capacity(4 * 1024 * 1024 + 1024);
        log.push_str("D/app: start\n");
        let block = concat!(
            "D/app:   \"password\": {\n",
            "D/app:     \"v\": \"secret_payload_value_1234567890\",\n",
            "D/app:     \"arr\": [\"item_secret_1\", \"item_secret_2\"]\n",
            "D/app:   }\n",
            "D/app:   \"public\": \"benign_payload_value_1234567890\"\n",
        );
        while log.len() < 4 * 1024 * 1024 {
            log.push_str(block);
        }
        let started = std::time::Instant::now();
        let stored = redact_text_artifact(&log, ArtifactOrigin::AndroidLogcat);
        let elapsed = started.elapsed();
        assert!(!stored.contains("secret_payload_value"));
        assert!(!stored.contains("item_secret_1"));
        assert!(!stored.contains("item_secret_2"));
        assert!(stored.contains("benign_payload_value_1234567890"));
        assert!(
            elapsed.as_secs() < 30,
            "4 MiB multiline JSON redaction took {elapsed:?}"
        );

        // Repeated bare CR + `D/a` without colons stays strictly linear on 4 MiB input.
        let cr_spam = "\rD/a".repeat(1024 * 1024);
        let started = std::time::Instant::now();
        let stored = redact_text_artifact(&cr_spam, ArtifactOrigin::AndroidLogcat);
        let elapsed = started.elapsed();
        assert_eq!(stored.len(), cr_spam.len());
        assert!(
            elapsed.as_secs() < 30,
            "4 MiB bare-CR prefix scan took {elapsed:?}"
        );

        // Deeply nested secret-tagged opener followed by many blank lines stays linear.
        let deep_cookie = format!(
            "D/Cookie: items {}\n{}",
            "[".repeat(40_000),
            "D/Cookie: \n".repeat(40_000)
        );
        let started = std::time::Instant::now();
        let stored = redact_text_artifact(&deep_cookie, ArtifactOrigin::AndroidLogcat);
        let elapsed = started.elapsed();
        assert!(stored.ends_with("D/Cookie: \n"));
        assert!(
            elapsed.as_secs() < 10,
            "deep secret-tag blank-line scan took {elapsed:?}"
        );
    }
}
