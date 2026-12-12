//! Redaction for stored UI trees, logs and reports. A JSON string or an XML value is decoded,
//! redacted on its own and encoded again, so the document's quotes can never be mistaken for
//! a credential's quotes. JSON is rewritten token by token, so numbers, spacing and key order
//! stay as written. Text that redaction does not change is stored byte for byte.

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
    text.split_inclusive('\n')
        .map(|line| redact_fragment(line, lighthouse))
        .collect()
}

/// Redact one line or one decoded value. Each JSON object or array in it, as in
/// `D/app: {"password":1} took 3ms`, is redacted as JSON. The plain-text rules see each JSON
/// value as one opaque value, so a rule such as `Cookie:` that covers the rest of the line
/// covers the JSON in it too.
fn redact_fragment(text: &str, lighthouse: bool) -> String {
    let (masked, values) = mask_json_values(text, lighthouse);
    static MARKER: OnceLock<Regex> = OnceLock::new();
    let marker = MARKER.get_or_init(|| Regex::new(r"\x{FDD0}(?:([0-9]+)\x{FDD1}|x)").unwrap());
    marker
        .replace_all(
            &redact_secrets(&masked),
            |captures: &regex::Captures<'_>| match captures.get(1) {
                Some(index) => index
                    .as_str()
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| values.get(index))
                    .map_or_else(|| captures[0].to_owned(), Clone::clone),
                None => VALUE_START.to_string(),
            },
        )
        .into_owned()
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
    let mut masked = String::with_capacity(text.len());
    let mut values = Vec::new();
    let mut quotes = QuoteTracker::default();
    let end = text.trim_end_matches(['\r', '\n']).len();
    let mut last = 0;
    while let Some(offset) = text[last..end].find(['{', '[']) {
        let start = last + offset;
        let prefix = &text[last..start];
        push_plain(&mut masked, prefix, &mut quotes);
        let secret = assigns_secret(&masked, &quotes);
        last = match json_value_end(&text.as_bytes()[start..]) {
            Some(length) => {
                let json = &text[start..start + length];
                values.push(redact_json_text(json, secret, lighthouse));
                masked.push_str(&format!("{VALUE_START}{}{VALUE_END}", values.len() - 1));
                start + length
            }
            None => {
                push_broken_json(
                    &text[start..end],
                    (secret, lighthouse),
                    &mut masked,
                    &mut values,
                    &mut quotes,
                ) + start
            }
        };
    }
    push_plain(&mut masked, &text[last..], &mut quotes);
    (masked, values)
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
}
