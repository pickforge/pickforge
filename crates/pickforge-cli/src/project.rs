//! Project identity and framework detection.

use std::fmt;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};
use thiserror::Error;

const PROJECT_ID_HASH_LENGTH: usize = 16;
const PROJECT_ID_SLUG_LENGTH: usize = 40;
const PUBSPEC_MAX_BYTES: usize = 4 * 1024 * 1024;
const PUBSPEC_PARSE_STACK_BYTES: usize = 8 * 1024 * 1024;

/// Absolute path with `.`/`..` removed, without touching the filesystem.
fn lexically_absolute(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };

    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            other => resolved.push(other.as_os_str()),
        }
    }
    resolved
}

#[cfg(windows)]
pub(crate) fn normalize_windows_canonical_path(path: PathBuf) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    const VERBATIM_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const VERBATIM_UNC_PREFIX: &[u16] = &[
        b'\\' as u16,
        b'\\' as u16,
        b'?' as u16,
        b'\\' as u16,
        b'U' as u16,
        b'N' as u16,
        b'C' as u16,
        b'\\' as u16,
    ];

    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let normalized = if wide.starts_with(VERBATIM_UNC_PREFIX) {
        [vec![b'\\' as u16, b'\\' as u16], wide[8..].to_vec()].concat()
    } else if wide.starts_with(VERBATIM_PREFIX)
        && wide.get(4).is_some_and(|unit| {
            (*unit >= u16::from(b'A') && *unit <= u16::from(b'Z'))
                || (*unit >= u16::from(b'a') && *unit <= u16::from(b'z'))
        })
        && wide.get(5) == Some(&u16::from(b':'))
    {
        wide[4..].to_vec()
    } else {
        return path;
    };

    PathBuf::from(OsString::from_wide(&normalized))
}

#[cfg(not(windows))]
pub(crate) fn normalize_windows_canonical_path(path: PathBuf) -> PathBuf {
    path
}

/// Canonical form of a project path used for stable project-id derivation.
/// Resolves `.`/`..` before symlinks to match TypeScript's
/// `realpath(path.resolve(projectDir))`, then removes Windows' verbatim prefix.
/// Falls back to the lexical path when the directory does not exist.
pub fn canonical_project_path(project_dir: &Path) -> PathBuf {
    let absolute = lexically_absolute(project_dir);
    let canonical = std::fs::canonicalize(&absolute).unwrap_or(absolute);
    normalize_windows_canonical_path(canonical)
}

fn sanitize_slug(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "project" } else { slug };
    slug.chars().take(PROJECT_ID_SLUG_LENGTH).collect()
}

/// Lowercase hex of the SHA-256 digest of `bytes`.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ProjectIdentityError {
    #[error("project path is not valid UTF-8 and cannot match the TypeScript project-id contract")]
    NonUtf8Path,
}

/// Stable per-project id: a readable slug of the directory basename plus the
/// leading hex of a SHA-256 digest over the canonical path. Must stay
/// byte-identical to PickLab's TypeScript `deriveProjectId`. Paths that cannot
/// be represented by that string-based contract fail instead of colliding.
pub fn derive_project_id(canonical_path: &Path) -> Result<String, ProjectIdentityError> {
    let canonical = canonical_path
        .to_str()
        .ok_or(ProjectIdentityError::NonUtf8Path)?;
    let hash: String = sha256_hex(canonical.as_bytes())
        .chars()
        .take(PROJECT_ID_HASH_LENGTH)
        .collect();
    let basename = canonical_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    Ok(format!("{}-{hash}", sanitize_slug(basename)))
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameworkError {
    #[error("no pubspec.yaml found")]
    PubspecMissing,
    #[error("pubspec.yaml could not be read: {0}")]
    PubspecUnreadable(String),
    #[error("pubspec.yaml is not valid YAML: {0}")]
    PubspecMalformed(String),
    #[error("pubspec.yaml has no dependencies.flutter.sdk: flutter entry")]
    NotFlutter,
}

// Only strings and mappings are needed for detection. Consume every other
// value, including collection keys, so the parser still validates the whole file.
enum PubspecValue {
    String(String),
    Mapping(Vec<(Self, Self)>),
    Other,
}

impl PubspecValue {
    fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Mapping(entries) => entries
                .iter()
                .find_map(|(candidate, value)| (candidate.as_str() == Some(key)).then_some(value)),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for PubspecValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ValueVisitor;

        impl<'de> Visitor<'de> for ValueVisitor {
            type Value = PubspecValue;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a YAML value")
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E> {
                Ok(PubspecValue::Other)
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(PubspecValue::String(value.to_owned()))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(PubspecValue::String(value))
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut sequence: A,
            ) -> Result<Self::Value, A::Error> {
                while sequence.next_element::<PubspecValue>()?.is_some() {}
                Ok(PubspecValue::Other)
            }

            fn visit_map<A: MapAccess<'de>>(self, mut mapping: A) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = mapping.next_entry::<PubspecValue, PubspecValue>()? {
                    entries.push(entry);
                }
                Ok(PubspecValue::Mapping(entries))
            }
        }

        deserializer.deserialize_any(ValueVisitor)
    }
}

/// Detect a Flutter project by parsing `pubspec.yaml` structurally: only a
/// `dependencies.flutter.sdk: flutter` entry counts.
pub fn detect_flutter(project_dir: &Path) -> Result<(), FrameworkError> {
    let pubspec_path = project_dir.join("pubspec.yaml");
    let file = match open_regular_nonblocking(&pubspec_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(FrameworkError::PubspecMissing)
        }
        Err(error) => return Err(FrameworkError::PubspecUnreadable(error.to_string())),
    };

    // Bound the read before allocating or parsing attacker-controlled contents.
    let mut raw = Vec::new();
    file.take((PUBSPEC_MAX_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?;
    if raw.len() > PUBSPEC_MAX_BYTES {
        return Err(FrameworkError::PubspecMalformed(format!(
            "input exceeds {PUBSPEC_MAX_BYTES} bytes"
        )));
    }
    let raw = String::from_utf8(raw)
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?;

    // Recursive Serde visitors can exhaust Windows' 1 MiB main-thread stack
    // before reaching the depth budget. Parse and drop values on a fixed stack.
    // A debug build uses about 22 KiB per nesting level, so 8 MiB covers the
    // max_depth of 64 below with about 5x headroom. Resize both together.
    std::thread::Builder::new()
        .name("pubspec-parser".to_owned())
        .stack_size(PUBSPEC_PARSE_STACK_BYTES)
        .spawn(move || parse_pubspec(&raw))
        .map_err(|error| FrameworkError::PubspecUnreadable(error.to_string()))?
        .join()
        .map_err(|_| FrameworkError::PubspecUnreadable("internal YAML parser error".to_owned()))?
}

fn parse_pubspec(raw: &str) -> Result<(), FrameworkError> {
    let options = serde_saphyr::options! {
        budget: serde_saphyr::budget! {
            max_depth: 64,
            flow_nesting_limit: 64,
            max_documents: 1,
            max_events: 100_000,
            max_nodes: 50_000,
            max_aliases: 1_000,
            max_anchors: 1_000,
            max_recorded_anchor_events: 100_000,
            max_recorded_anchor_bytes: PUBSPEC_MAX_BYTES,
            max_total_scalar_bytes: PUBSPEC_MAX_BYTES,
        },
        alias_limits: serde_saphyr::alias_limits! {
            max_total_replayed_events: 100_000,
            max_replay_stack_depth: 32,
            max_alias_expansions_per_anchor: 1_000,
        },
        duplicate_keys: serde_saphyr::DuplicateKeyPolicy::Error,
        merge_keys: serde_saphyr::MergeKeyPolicy::AsOrdinary,
        strict_booleans: true,
        reject_unsupported_tags: true,
        // Preserve scalar spelling instead of decoding a binary SDK into "flutter".
        ignore_binary_tag_for_string: true,
        reject_non_finite_typeless_float: false,
        emit_comments: false,
        with_snippet: false,
    };
    // A generic value also validates unknown fields, including recursive aliases
    // that typed structs can skip. Parse the whole stream with a one-document
    // budget so malformed content after `...` also fails. Empty YAML is not Flutter.
    let pubspecs = serde_saphyr::from_multiple_with_options::<PubspecValue>(raw, options)
        .map_err(|error| FrameworkError::PubspecMalformed(error.to_string()))?;
    let sdk = pubspecs
        .first()
        .and_then(|pubspec| pubspec.get("dependencies"))
        .and_then(|dependencies| dependencies.get("flutter"))
        .and_then(|flutter| flutter.get("sdk"))
        .and_then(PubspecValue::as_str);

    if sdk == Some("flutter") {
        Ok(())
    } else {
        Err(FrameworkError::NotFlutter)
    }
}

const GRADLE_MAX_BYTES: usize = 256 * 1024;
const MONOREPO_SCAN_LIMIT: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Framework {
    Flutter,
    Android,
}

impl fmt::Display for Framework {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Flutter => "flutter",
            Self::Android => "android",
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectDetection {
    Single(Framework),
    AmbiguousRoot(Vec<Framework>),
    AmbiguousChildren(Vec<Framework>),
    None,
}

fn open_regular_nonblocking(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok(file)
}

#[derive(Debug, PartialEq, Eq)]
enum GradleToken {
    Ident(String),
    Str(String),
    Number,
    PostfixOp,
    Punct(char),
}

const MAX_GRADLE_INTERP_DEPTH: usize = 32;

fn skip_gradle_interp(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    is_kotlin: bool,
    depth: usize,
) {
    if depth >= MAX_GRADLE_INTERP_DEPTH {
        return;
    }
    let mut braces = 1usize;
    let mut prev: Option<GradleToken> = None;
    while braces > 0 {
        let Some(ch) = chars.next() else {
            break;
        };
        if ch.is_whitespace() {
            continue;
        }
        let Some(token) = next_gradle_token(ch, chars, prev.as_ref(), is_kotlin, depth + 1) else {
            continue;
        };
        if token == GradleToken::Punct('{') {
            braces += 1;
        } else if token == GradleToken::Punct('}') {
            braces -= 1;
        }
        prev = Some(token);
    }
}

fn push_gradle_triple_char(
    value: &mut String,
    ch: char,
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) {
    if !is_kotlin && ch == '\\' {
        if let Some(escaped) = chars.next() {
            value.push(escaped);
        }
    } else if quote == '"' && ch == '$' && chars.peek() == Some(&'{') {
        chars.next();
        skip_gradle_interp(chars, is_kotlin, depth);
        value.push('\0');
    } else {
        value.push(ch);
    }
}

fn read_gradle_triple_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) -> String {
    let mut value = String::new();
    let mut run = 0usize;
    while let Some(ch) = chars.next() {
        if ch == quote {
            run += 1;
            if run == 3 {
                while chars.peek() == Some(&quote) {
                    chars.next();
                    value.push(quote);
                }
                return value;
            }
            continue;
        }
        value.extend(std::iter::repeat_n(quote, run));
        run = 0;
        push_gradle_triple_char(&mut value, ch, chars, quote, is_kotlin, depth);
    }
    value
}

fn read_gradle_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    quote: char,
    is_kotlin: bool,
    depth: usize,
) -> String {
    if chars.peek() == Some(&quote) {
        chars.next();
        if chars.peek() == Some(&quote) {
            chars.next();
            return read_gradle_triple_string(chars, quote, is_kotlin, depth);
        }
        return String::new();
    }
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(escaped) = chars.next() {
                value.push(escaped);
            }
        } else if quote == '"' && ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, is_kotlin, depth);
            value.push('\0');
        } else if ch == quote {
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn skip_gradle_block_comment(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, nested: bool) {
    let mut depth = 1usize;
    while depth > 0 {
        match chars.next() {
            Some('/') if nested && chars.peek() == Some(&'*') => {
                chars.next();
                depth += 1;
            }
            Some('*') if chars.peek() == Some(&'/') => {
                chars.next();
                depth -= 1;
            }
            None => break,
            _ => {}
        }
    }
}

fn skip_gradle_comment(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    is_kotlin: bool,
) -> bool {
    if chars.peek() == Some(&'/') {
        for c in chars.by_ref() {
            if c == '\n' {
                break;
            }
        }
        return true;
    }
    if chars.peek() == Some(&'*') {
        chars.next();
        skip_gradle_block_comment(chars, is_kotlin);
        return true;
    }
    false
}

fn read_groovy_slashy_string(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    depth: usize,
) -> String {
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek() == Some(&'/') {
            chars.next();
            value.push('/');
        } else if ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, false, depth);
            value.push('\0');
        } else if ch == '/' {
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn read_groovy_dollar_slashy(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    depth: usize,
) -> String {
    let mut value = String::new();
    while let Some(ch) = chars.next() {
        if ch == '$' && matches!(chars.peek(), Some('$' | '/')) {
            value.push(chars.next().unwrap());
        } else if ch == '$' && chars.peek() == Some(&'{') {
            chars.next();
            skip_gradle_interp(chars, false, depth);
            value.push('\0');
        } else if ch == '/' && chars.peek() == Some(&'$') {
            chars.next();
            break;
        } else {
            value.push(ch);
        }
    }
    value
}

fn can_start_groovy_slashy(prev: Option<&GradleToken>) -> bool {
    match prev {
        None => true,
        Some(GradleToken::Punct(p)) => !matches!(p, ')' | ']' | '}'),
        Some(GradleToken::Ident(name)) => {
            matches!(name.as_str(), "return" | "case" | "in" | "assert" | "throw")
        }
        Some(GradleToken::Str(_) | GradleToken::Number | GradleToken::PostfixOp) => false,
    }
}

fn skip_gradle_number(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(&next) = chars.peek() {
        if !(next.is_ascii_alphanumeric() || next == '_') {
            break;
        }
        chars.next();
    }
}

fn read_gradle_ident(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, first: char) -> String {
    let mut ident = String::from(first);
    while let Some(&next) = chars.peek() {
        if !(next.is_alphanumeric() || next == '_' || next == '$') {
            break;
        }
        ident.push(next);
        chars.next();
    }
    ident
}

fn next_gradle_token(
    ch: char,
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    prev: Option<&GradleToken>,
    is_kotlin: bool,
    depth: usize,
) -> Option<GradleToken> {
    if ch == '/' && skip_gradle_comment(chars, is_kotlin) {
        return None;
    }
    if !is_kotlin && ch == '/' && can_start_groovy_slashy(prev) {
        return Some(GradleToken::Str(read_groovy_slashy_string(chars, depth)));
    }
    if !is_kotlin && ch == '$' && chars.peek() == Some(&'/') {
        chars.next();
        return Some(GradleToken::Str(read_groovy_dollar_slashy(chars, depth)));
    }
    if matches!(ch, '"' | '\'') {
        return Some(GradleToken::Str(read_gradle_string(
            chars, ch, is_kotlin, depth,
        )));
    }
    if matches!(ch, '+' | '-') && chars.peek() == Some(&ch) {
        chars.next();
        return Some(if !can_start_groovy_slashy(prev) {
            GradleToken::PostfixOp
        } else {
            GradleToken::Punct(ch)
        });
    }
    if ch.is_ascii_digit() {
        skip_gradle_number(chars);
        return Some(GradleToken::Number);
    }
    if ch.is_alphabetic() || ch == '_' || ch == '$' {
        return Some(GradleToken::Ident(read_gradle_ident(chars, ch)));
    }
    Some(GradleToken::Punct(ch))
}

fn tokenize_gradle(text: &str, is_kotlin: bool) -> Vec<GradleToken> {
    let mut tokens = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_whitespace() {
            continue;
        }
        if let Some(token) = next_gradle_token(ch, &mut chars, tokens.last(), is_kotlin, 0) {
            tokens.push(token);
        }
    }
    tokens
}

fn is_android_plugin_id(token: &GradleToken) -> bool {
    matches!(
        token,
        GradleToken::Str(s) if s == "com.android.application" || s == "com.android.library"
    )
}

fn is_complete_plugin_arg(next: Option<&GradleToken>, in_parens: bool) -> bool {
    if in_parens {
        matches!(next, Some(GradleToken::Punct(')' | ',')))
    } else {
        matches!(
            next,
            None | Some(GradleToken::Punct(',' | ';' | '}') | GradleToken::Ident(_))
        )
    }
}

fn is_id_call_close(tokens: &[GradleToken], after_arg: usize, is_kotlin: bool) -> bool {
    matches!(tokens.get(after_arg), Some(GradleToken::Punct(')')))
        || (is_kotlin
            && matches!(
                tokens.get(after_arg..after_arg + 2),
                Some([GradleToken::Punct(','), GradleToken::Punct(')')])
            ))
}

fn is_plugin_declaration_at(tokens: &[GradleToken], i: usize, is_kotlin: bool) -> bool {
    match tokens.get(i) {
        Some(GradleToken::Ident(name)) if name == "id" => match tokens.get(i + 1) {
            Some(GradleToken::Punct('(')) => {
                tokens.get(i + 2).is_some_and(is_android_plugin_id)
                    && is_id_call_close(tokens, i + 3, is_kotlin)
            }
            Some(next) => {
                is_android_plugin_id(next) && is_complete_plugin_arg(tokens.get(i + 2), false)
            }
            None => false,
        },
        Some(GradleToken::Ident(name)) if name == "apply" => {
            matches!(
                tokens.get(i + 1..i + 5),
                Some([GradleToken::Punct('('), GradleToken::Ident(p), GradleToken::Punct('='), arg])
                    if p == "plugin"
                        && is_android_plugin_id(arg)
                        && is_complete_plugin_arg(tokens.get(i + 5), true)
            ) || matches!(
                tokens.get(i + 1..i + 4),
                Some([GradleToken::Ident(p), GradleToken::Punct(':'), arg])
                    if p == "plugin"
                        && is_android_plugin_id(arg)
                        && is_complete_plugin_arg(tokens.get(i + 4), false)
            )
        }
        _ => false,
    }
}

fn has_android_plugin_declaration(text: &str, is_kotlin: bool) -> bool {
    let tokens = tokenize_gradle(text, is_kotlin);
    (0..tokens.len()).any(|i| is_plugin_declaration_at(&tokens, i, is_kotlin))
}

fn file_contains_android_plugin(path: &Path) -> bool {
    let Ok(file) = open_regular_nonblocking(path) else {
        return false;
    };
    let mut raw = Vec::new();
    if file
        .take(GRADLE_MAX_BYTES as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        return false;
    }
    let Ok(text) = std::str::from_utf8(&raw) else {
        return false;
    };
    let is_kotlin = path.extension().and_then(|ext| ext.to_str()) == Some("kts");
    has_android_plugin_declaration(text, is_kotlin)
}

/// Cautiously detect a standalone native Android Gradle project at `project_dir`.
/// Requires a Gradle root file (`settings.gradle[.kts]` or `build.gradle[.kts]`)
/// alongside an Android manifest or Android Gradle plugin declaration at root or
/// `app/`, so a Flutter repo's `android/` subfolder never false-matches.
pub fn detect_android(project_dir: &Path) -> bool {
    let has_gradle_root = [
        "settings.gradle",
        "settings.gradle.kts",
        "build.gradle",
        "build.gradle.kts",
    ]
    .iter()
    .any(|name| project_dir.join(name).is_file());
    if !has_gradle_root {
        return false;
    }
    if project_dir
        .join("app/src/main/AndroidManifest.xml")
        .is_file()
        || project_dir.join("src/main/AndroidManifest.xml").is_file()
    {
        return true;
    }
    [
        "build.gradle",
        "build.gradle.kts",
        "app/build.gradle",
        "app/build.gradle.kts",
    ]
    .iter()
    .any(|rel| file_contains_android_plugin(&project_dir.join(rel)))
}

fn root_frameworks(project_dir: &Path) -> Result<Vec<Framework>, FrameworkError> {
    let mut found = Vec::new();
    match detect_flutter(project_dir) {
        Ok(()) => found.push(Framework::Flutter),
        Err(FrameworkError::PubspecMissing | FrameworkError::NotFlutter) => {}
        Err(error) => return Err(error),
    }
    if detect_android(project_dir) {
        found.push(Framework::Android);
    }
    Ok(found)
}

fn skipped_subdir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "target" | "build" | "dist" | "vendor"
        )
}

fn monorepo_child_frameworks(project_dir: &Path) -> Vec<Framework> {
    let Ok(entries) = std::fs::read_dir(project_dir) else {
        return Vec::new();
    };
    let mut children = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let text = name.to_str()?;
            if skipped_subdir(text) {
                return None;
            }
            let path = entry.path();
            path.is_dir().then_some(path)
        })
        .collect::<Vec<_>>();
    children.sort();
    let mut found = std::collections::BTreeSet::new();
    for child in children.into_iter().take(MONOREPO_SCAN_LIMIT) {
        if detect_flutter(&child).is_ok() {
            found.insert(Framework::Flutter);
        }
        if detect_android(&child) {
            found.insert(Framework::Android);
        }
        if found.len() > 1 {
            break;
        }
    }
    found.into_iter().collect()
}

/// Cautiously detect a single framework at `project_dir`, or report ambiguity
/// when multiple frameworks exist at the root or across immediate monorepo
/// subdirectories. Never auto-promotes a single nested subdirectory (for
/// example, a React Native project's `android/` folder stays `None`).
pub fn detect_project_framework(project_dir: &Path) -> Result<ProjectDetection, FrameworkError> {
    let root = root_frameworks(project_dir)?;
    match root.len() {
        1 => Ok(ProjectDetection::Single(root[0])),
        2.. => Ok(ProjectDetection::AmbiguousRoot(root)),
        0 => {
            let nested = monorepo_child_frameworks(project_dir);
            if nested.len() > 1 {
                Ok(ProjectDetection::AmbiguousChildren(nested))
            } else {
                Ok(ProjectDetection::None)
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::normalize_windows_canonical_path;
    use std::path::PathBuf;

    #[test]
    fn windows_verbatim_prefix_normalization_covers_disk_unc_and_other_namespaces() {
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\C:\app")),
            PathBuf::from(r"C:\app")
        );
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\UNC\server\share\app")),
            PathBuf::from(r"\\server\share\app")
        );
        assert_eq!(
            normalize_windows_canonical_path(PathBuf::from(r"\\?\Volume{0}\app")),
            PathBuf::from(r"\\?\Volume{0}\app")
        );
    }
}
