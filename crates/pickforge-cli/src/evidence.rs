//! Single-shot, external Flutter evidence recording.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

use image::GenericImageView;
use regex::Regex;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use time::{format_description, OffsetDateTime};

use crate::{adapters::Harness, init::INIT_SCHEMA_VERSION, project, state, Environment};

mod capture;
mod text_redaction;
use capture::{capture_from, captured_at, redact_capture, render_capture, Capture, CaptureInput};

// Version 3 adds ordered intermediate steps and optional check-to-step references. Version 4
// adds a capture record on every state and UI tree, log and report artifacts. Versions 1 to 3
// remain valid inputs; only the document this writes carries the current version.
pub const EVIDENCE_SCHEMA_VERSION: u32 = 4;
const EVIDENCE_INPUT_MIN_VERSION: u32 = 1;
pub const MAX_INPUT_BYTES: u64 = 1024 * 1024;
pub const MAX_EVIDENCE_STEPS: usize = 32;
pub const MAX_TEXT_ARTIFACT_BYTES: u64 = 4 * 1024 * 1024;
const PREVIEW_MAX_EDGE: u32 = 1568;
const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TOTAL_ARTIFACT_BYTES: u64 = 64 * 1024 * 1024;
/// The value recorded for anything the caller did not observe.
const UNKNOWN: &str = "unknown";
/// Text artifacts are stored inert: a `.txt` file that no browser or Markdown viewer runs.
const TEXT_MEDIA_TYPE: &str = "text/plain; charset=utf-8";
const MAX_RUN_ID_ATTEMPTS: usize = 1024;

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Passed,
    Failed,
    Inconclusive,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Passed,
    Failed,
    Skipped,
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceInput {
    schema_version: u32,
    scenario: String,
    outcome: Outcome,
    before: PhaseInput,
    #[serde(default)]
    steps: Vec<StepInput>,
    after: PhaseInput,
    #[serde(default)]
    source_changes: Vec<String>,
    #[serde(default)]
    checks: Vec<CheckInput>,
    #[serde(default)]
    limitations: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct PhaseInput {
    summary: String,
    #[serde(default)]
    capture: Option<CaptureInput>,
    #[serde(default)]
    observations: Vec<Observation>,
    #[serde(default)]
    artifacts: Vec<ArtifactInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct StepInput {
    label: String,
    summary: String,
    #[serde(default)]
    capture: Option<CaptureInput>,
    #[serde(default)]
    observations: Vec<Observation>,
    #[serde(default)]
    artifacts: Vec<ArtifactInput>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    label: String,
    value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactInput {
    kind: ArtifactKind,
    label: String,
    /// Absolute path of the file to copy. Absent only for an unavailable text source.
    #[serde(default)]
    source: Option<PathBuf>,
    #[serde(default)]
    origin: Option<ArtifactOrigin>,
    #[serde(default)]
    captured_at: Option<String>,
    /// Why the source could not be captured. Excludes `source`.
    #[serde(default)]
    unavailable: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ArtifactKind {
    Screenshot,
    Tree,
    Log,
    Report,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ArtifactOrigin {
    AndroidUiTree,
    AndroidLogcat,
    DevtoolsAccessibility,
    DevtoolsConsole,
    Lighthouse,
    AtspiTree,
}

impl ArtifactOrigin {
    fn kind(self) -> ArtifactKind {
        match self {
            Self::AndroidUiTree | Self::DevtoolsAccessibility | Self::AtspiTree => {
                ArtifactKind::Tree
            }
            Self::AndroidLogcat | Self::DevtoolsConsole => ArtifactKind::Log,
            Self::Lighthouse => ArtifactKind::Report,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::AndroidUiTree => "android-ui-tree",
            Self::AndroidLogcat => "android-logcat",
            Self::DevtoolsAccessibility => "devtools-accessibility",
            Self::DevtoolsConsole => "devtools-console",
            Self::Lighthouse => "lighthouse",
            Self::AtspiTree => "atspi-tree",
        }
    }
}

impl ArtifactKind {
    fn name(self) -> &'static str {
        match self {
            Self::Screenshot => "screenshot",
            Self::Tree => "tree",
            Self::Log => "log",
            Self::Report => "report",
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CheckInput {
    name: String,
    status: CheckStatus,
    summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EvidenceDocument<'a> {
    schema_version: u32,
    run_id: &'a str,
    project_id: &'a str,
    project_path: &'a str,
    created_at: &'a str,
    scenario: &'a str,
    outcome: Outcome,
    before: &'a Phase,
    steps: &'a [Step],
    after: &'a Phase,
    source_changes: &'a [String],
    checks: &'a [CheckInput],
    limitations: &'a [String],
}

#[derive(Debug, Serialize)]
struct Phase {
    summary: String,
    capture: Capture,
    observations: Vec<Observation>,
    artifacts: Vec<Artifact>,
}

#[derive(Debug, Serialize)]
struct Step {
    label: String,
    summary: String,
    capture: Capture,
    observations: Vec<Observation>,
    artifacts: Vec<Artifact>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
enum Artifact {
    Image(ImageArtifact),
    Text(TextArtifact),
    Unavailable(UnavailableArtifact),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TextArtifact {
    kind: ArtifactKind,
    origin: ArtifactOrigin,
    label: String,
    captured_at: String,
    status: &'static str,
    path: String,
    /// What the stored text looks like: `json`, `xml`, `html` or `text`. It is never rendered.
    format: &'static str,
    sha256: String,
    bytes: u64,
    media_type: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnavailableArtifact {
    kind: ArtifactKind,
    origin: ArtifactOrigin,
    label: String,
    captured_at: String,
    status: &'static str,
    reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageArtifact {
    kind: &'static str,
    label: String,
    path: String,
    width: u32,
    height: u32,
    sha256: String,
    bytes: u64,
    media_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<ArtifactPreview>,
}

#[derive(Debug, Clone, Serialize)]
struct ArtifactPreview {
    path: String,
    width: u32,
    height: u32,
    bytes: u64,
    sha256: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordResult {
    pub schema_version: u32,
    pub changed: bool,
    pub run_id: String,
    pub evidence_path: String,
    pub report_path: String,
}

#[derive(Debug, Error)]
pub enum EvidenceError {
    #[error("project directory does not exist or is not a directory: {0}")]
    Project(String),
    #[error("Flutter project validation failed: {0}")]
    Framework(#[from] project::FrameworkError),
    #[error("project identity failed: {0}")]
    Identity(#[from] project::ProjectIdentityError),
    #[error("state directory resolution failed: {0}")]
    State(#[from] state::StateError),
    #[error("{0}")]
    Layout(#[from] state::LayoutError),
    #[error("valid Pickforge project receipt required: {0}")]
    Receipt(String),
    #[error("evidence input exceeds the 1 MiB limit")]
    InputTooLarge,
    #[error("evidence input is not valid UTF-8")]
    InputUtf8,
    #[error("invalid evidence input: {0}")]
    Input(String),
    #[error("unsafe artifact {path}: {reason}")]
    Artifact { path: PathBuf, reason: String },
    #[error("could not record evidence: {0}")]
    Io(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    schema_version: u32,
    project_path: String,
    project_id: String,
    pack: ReceiptPack,
    harnesses: Vec<Harness>,
}
#[derive(Deserialize)]
struct ReceiptPack {
    name: String,
    version: u32,
}

pub fn read_bounded<R: Read>(reader: R) -> Result<Vec<u8>, EvidenceError> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| EvidenceError::Io(e.to_string()))?;
    if bytes.len() as u64 > MAX_INPUT_BYTES {
        return Err(EvidenceError::InputTooLarge);
    }
    if std::str::from_utf8(&bytes).is_err() {
        return Err(EvidenceError::InputUtf8);
    }
    Ok(bytes)
}

pub fn record(
    project_dir: &Path,
    env: &Environment,
    input: &[u8],
) -> Result<RecordResult, EvidenceError> {
    record_at(project_dir, env, input, SystemTime::now())
}

pub fn record_at(
    project_dir: &Path,
    env: &Environment,
    input: &[u8],
    now: SystemTime,
) -> Result<RecordResult, EvidenceError> {
    if input.len() as u64 > MAX_INPUT_BYTES {
        return Err(EvidenceError::InputTooLarge);
    }
    if std::str::from_utf8(input).is_err() {
        return Err(EvidenceError::InputUtf8);
    }
    let project = resolve_project(project_dir, env)?;

    let mut parsed: EvidenceInput =
        serde_json::from_slice(input).map_err(|e| EvidenceError::Input(e.to_string()))?;
    validate_input(&parsed)?;
    sanitize_input(&mut parsed);

    let instant = OffsetDateTime::from(now)
        .replace_nanosecond(0)
        .expect("zero nanos valid");
    let created_at = instant
        .format(&format_description::well_known::Rfc3339)
        .expect("RFC3339 formatting");
    let timestamp = instant
        .format(
            &format_description::parse_borrowed::<2>("[year][month][day]-[hour][minute][second]")
                .expect("static format"),
        )
        .expect("run id formatting");
    let suffix = run_id_suffix(&project.pack_name);
    let base_id = format!("{timestamp}-{suffix}");
    let runs = project.state_dir.join("runs");
    state::create_private_dirs(&runs).map_err(|e| EvidenceError::Io(e.to_string()))?;
    allocate_run(&runs, &base_id, &created_at, &project, &parsed)
}

fn run_id_suffix(pack_name: &str) -> &'static str {
    match pack_name {
        "pickforge-flutter" => "flutter",
        "pickforge-android" => "android",
        _ => "base",
    }
}

fn report_heading_prefix(pack_name: &str) -> &'static str {
    match pack_name {
        "pickforge-flutter" => "Flutter evidence",
        "pickforge-android" => "Android evidence",
        _ => "Pickforge evidence",
    }
}

/// The project this recording belongs to, once its identity, its receipt, and
/// the shared layout of its state directory have all been accepted.
struct RecordTarget {
    id: String,
    path: String,
    state_dir: PathBuf,
    pack_name: String,
}

/// Resolve and validate everything outside the evidence document itself: the
/// project directory, its identity, its receipt, and the shared project-state
/// layout.
fn resolve_project(project_dir: &Path, env: &Environment) -> Result<RecordTarget, EvidenceError> {
    let canonical = project::canonical_project_path(project_dir);
    if !canonical.is_dir() {
        return Err(EvidenceError::Project(
            canonical.to_string_lossy().into_owned(),
        ));
    }
    let id = project::derive_project_id(&canonical)?;
    let path = canonical
        .to_str()
        .ok_or(project::ProjectIdentityError::NonUtf8Path)?
        .to_owned();
    let state_dir = state::project_state_dir(&state::state_root(env)?, &id);
    // Checked on the logical path, before the canonicalisation below would
    // resolve it away: recording must refuse a symlinked `projects/<id>`
    // exactly as the lab does (#104 R3).
    state::assert_real_state_dir(&state_dir)?;
    let pack_name = validate_receipt(&state_dir.join("project.json"), &path, &id)?;
    let state_dir = fs::canonicalize(&state_dir)
        .map(project::normalize_windows_canonical_path)
        .map_err(|error| EvidenceError::Receipt(error.to_string()))?;
    // Recording writes `runs/<run id>` into the shared project state
    // directory, so it goes through the same claim as `pickforge init`: an
    // unsupported layout version, a marker that is not one of ours, and a
    // foreign entry in a directory nobody has claimed yet all fail closed
    // before any run exists.
    state::claim_layout(&state_dir)?;
    Ok(RecordTarget {
        id,
        path,
        state_dir,
        pack_name,
    })
}

/// Build the run under an unpublished private directory and publish it under
/// the first run id nobody else holds.
fn allocate_run(
    runs: &Path,
    base_id: &str,
    created_at: &str,
    project: &RecordTarget,
    input: &EvidenceInput,
) -> Result<RecordResult, EvidenceError> {
    for collision in 1..=MAX_RUN_ID_ATTEMPTS {
        let run_id = if collision == 1 {
            base_id.to_owned()
        } else {
            format!("{base_id}-{collision}")
        };
        if let Some(result) = try_run_id(runs, run_id, created_at, project, input)? {
            return Ok(result);
        }
    }
    Err(EvidenceError::Io(format!(
        "could not allocate an evidence run id after {MAX_RUN_ID_ATTEMPTS} attempts; retry with a later timestamp or inspect {}",
        runs.to_string_lossy()
    )))
}

/// One run id attempt. `Ok(None)` means the id was taken and the caller should
/// try the next one; nothing is left behind either way.
fn try_run_id(
    runs: &Path,
    run_id: String,
    created_at: &str,
    project: &RecordTarget,
    input: &EvidenceInput,
) -> Result<Option<RecordResult>, EvidenceError> {
    let final_dir = runs.join(&run_id);
    match fs::symlink_metadata(&final_dir) {
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(EvidenceError::Io(error.to_string())),
    }
    let temp_dir = runs.join(format!(
        ".pickforge-evidence-{run_id}-{}",
        std::process::id()
    ));
    match state::create_private_dir(&temp_dir) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(None),
        Err(e) => return Err(EvidenceError::Io(e.to_string())),
    }
    let built = build_run(&temp_dir, &run_id, project, created_at, input.clone())
        .and_then(|()| publish_run(&temp_dir, &final_dir, run_id));
    if !matches!(built, Ok(Some(_))) {
        let _ = fs::remove_dir_all(&temp_dir);
    }
    built
}

/// Publish a built run directory. `Ok(None)` means another writer took the id
/// first, which is a retry rather than a failure.
fn publish_run(
    temp_dir: &Path,
    final_dir: &Path,
    run_id: String,
) -> Result<Option<RecordResult>, EvidenceError> {
    match fs::rename(temp_dir, final_dir) {
        Ok(()) => Ok(Some(RecordResult {
            schema_version: EVIDENCE_SCHEMA_VERSION,
            changed: true,
            run_id,
            evidence_path: final_dir
                .join("evidence.json")
                .to_string_lossy()
                .into_owned(),
            report_path: final_dir.join("report.md").to_string_lossy().into_owned(),
        })),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty
            ) || (e.kind() == io::ErrorKind::PermissionDenied
                && fs::symlink_metadata(final_dir).is_ok()) =>
        {
            Ok(None)
        }
        Err(e) => Err(EvidenceError::Io(e.to_string())),
    }
}

const RECEIPT_REMEDIATION: &str = "run `pickforge init` for this project and selected harnesses";

fn receipt_error(path: &Path, reason: &str) -> EvidenceError {
    EvidenceError::Receipt(format!(
        "{}: {reason}; {RECEIPT_REMEDIATION}",
        path.to_string_lossy()
    ))
}

/// Read the receipt bytes while pinning the path to one regular, unlinked
/// file identity before, during, and after the read.
fn read_receipt_bytes(path: &Path) -> Result<Vec<u8>, EvidenceError> {
    let io_error = |e: io::Error| receipt_error(path, &e.to_string());
    let metadata = fs::symlink_metadata(path).map_err(io_error)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(receipt_error(path, "receipt is not a regular file"));
    }
    let mut file = File::open(path).map_err(io_error)?;
    let opened = file.metadata().map_err(io_error)?;
    if !same_file(&metadata, &opened) {
        return Err(receipt_error(path, "receipt changed while opening"));
    }
    let opened_identity = file_identity(&file).map_err(io_error)?;
    if opened_identity.link_count > 1 {
        return Err(receipt_error(path, "receipt is hardlinked"));
    }
    let bytes = read_bounded(&mut file).map_err(|e| receipt_error(path, &e.to_string()))?;
    let path_after = fs::symlink_metadata(path).map_err(io_error)?;
    if path_after.file_type().is_symlink()
        || !path_after.is_file()
        || !same_file(&opened, &path_after)
    {
        return Err(receipt_error(path, "receipt path changed while reading"));
    }
    let reopened = File::open(path).map_err(io_error)?;
    let reopened_identity = file_identity(&reopened).map_err(io_error)?;
    if opened_identity != reopened_identity || reopened_identity.link_count > 1 {
        return Err(receipt_error(path, "receipt path changed while reading"));
    }
    Ok(bytes)
}

fn receipt_identifies_project(receipt: &Receipt, project_path: &str, project_id: &str) -> bool {
    receipt.schema_version == INIT_SCHEMA_VERSION
        && receipt.project_path == project_path
        && receipt.project_id == project_id
}

fn receipt_has_supported_pack(receipt: &Receipt) -> bool {
    matches!(
        receipt.pack.name.as_str(),
        "pickforge-flutter" | "pickforge-android" | "pickforge-base"
    ) && receipt.pack.version >= 1
        && !receipt.harnesses.is_empty()
}

fn validate_receipt(
    path: &Path,
    project_path: &str,
    project_id: &str,
) -> Result<String, EvidenceError> {
    let bytes = read_receipt_bytes(path)?;
    let receipt: Receipt =
        serde_json::from_slice(&bytes).map_err(|e| receipt_error(path, &e.to_string()))?;
    if !receipt_identifies_project(&receipt, project_path, project_id)
        || !receipt_has_supported_pack(&receipt)
    {
        return Err(receipt_error(
            path,
            "receipt does not identify this initialized Pickforge project",
        ));
    }
    Ok(receipt.pack.name)
}

fn validate_input(input: &EvidenceInput) -> Result<(), EvidenceError> {
    if !(EVIDENCE_INPUT_MIN_VERSION..=EVIDENCE_SCHEMA_VERSION).contains(&input.schema_version) {
        return bad(&format!(
            "schemaVersion must be between {EVIDENCE_INPUT_MIN_VERSION} and {EVIDENCE_SCHEMA_VERSION}"
        ));
    }
    bounded_line(&input.scenario, 120, "scenario")?;
    validate_phase(&input.before, "before")?;
    if input.steps.len() > MAX_EVIDENCE_STEPS {
        return bad(&format!("steps exceeds {MAX_EVIDENCE_STEPS} entries"));
    }
    for (index, step) in input.steps.iter().enumerate() {
        validate_step(step, index)?;
    }
    validate_phase(&input.after, "after")?;
    let artifact_count = input.before.artifacts.len()
        + input
            .steps
            .iter()
            .map(|step| step.artifacts.len())
            .sum::<usize>()
        + input.after.artifacts.len();
    if artifact_count > 16 {
        return bad("at most 16 artifacts are allowed");
    }
    if input.source_changes.len() > 64 {
        return bad("sourceChanges exceeds 64 entries");
    }
    for path in &input.source_changes {
        validate_relative_path(path)?;
    }
    if input.checks.len() > 32 {
        return bad("checks exceeds 32 entries");
    }
    for check in &input.checks {
        bounded_line(&check.name, 120, "check name")?;
        bounded_text(&check.summary, 1000, "check summary")?;
        if let Some(step) = &check.step {
            bounded_line(step, 120, "check step")?;
        }
    }
    validate_step_references(input)?;
    validate_redacted_step_references(input)?;
    if input.limitations.len() > 32 {
        return bad("limitations exceeds 32 entries");
    }
    for limitation in &input.limitations {
        bounded_text(limitation, 1000, "limitation")?;
    }
    Ok(())
}
fn validate_phase(phase: &PhaseInput, name: &str) -> Result<(), EvidenceError> {
    validate_phase_parts(
        &phase.summary,
        phase.capture.as_ref(),
        &phase.observations,
        &phase.artifacts,
        name,
    )
}
fn validate_step(step: &StepInput, index: usize) -> Result<(), EvidenceError> {
    bounded_line(&step.label, 120, "step label")?;
    validate_phase_parts(
        &step.summary,
        step.capture.as_ref(),
        &step.observations,
        &step.artifacts,
        &format!("step {}", index + 1),
    )
}
fn validate_phase_parts(
    summary: &str,
    capture: Option<&CaptureInput>,
    observations: &[Observation],
    artifacts: &[ArtifactInput],
    name: &str,
) -> Result<(), EvidenceError> {
    bounded_text(summary, 2000, &format!("{name} summary"))?;
    capture_from(capture, name)?;
    if observations.len() > 32 || artifacts.len() > 8 {
        return bad(&format!("{name} exceeds observation or artifact limits"));
    }
    for item in observations {
        bounded_line(&item.label, 120, "observation label")?;
        bounded_text(&item.value, 2000, "observation value")?;
    }
    for artifact in artifacts {
        validate_artifact(artifact)?;
    }
    Ok(())
}
fn validate_artifact(artifact: &ArtifactInput) -> Result<(), EvidenceError> {
    bounded_line(&artifact.label, 120, "artifact label")?;
    if artifact.kind == ArtifactKind::Screenshot {
        if artifact.origin.is_some()
            || artifact.captured_at.is_some()
            || artifact.unavailable.is_some()
        {
            return bad("screenshot artifacts take only kind, label and source");
        }
    } else {
        let Some(origin) = artifact.origin else {
            return bad(&format!(
                "{} artifacts need an origin",
                artifact.kind.name()
            ));
        };
        if origin.kind() != artifact.kind {
            return bad(&format!(
                "origin {} records a {} artifact, not a {}",
                origin.name(),
                origin.kind().name(),
                artifact.kind.name()
            ));
        }
        captured_at(artifact.captured_at.as_deref(), "artifact capturedAt")?;
        match (&artifact.source, &artifact.unavailable) {
            (Some(_), Some(_)) => {
                return bad("an artifact has either a source or an unavailable reason, not both")
            }
            (None, Some(reason)) => {
                return bounded_line(reason, 300, "artifact unavailable reason");
            }
            _ => {}
        }
    }
    let Some(source) = &artifact.source else {
        return bad("artifact source is required unless the source is unavailable");
    };
    if !source.is_absolute() {
        return bad("artifact source must be absolute");
    }
    if source
        .to_string_lossy()
        .chars()
        .any(|character| character.is_control() || is_bidi_control(character))
    {
        return bad("artifact source contains a control or bidi-control character");
    }
    Ok(())
}
fn validate_step_references(input: &EvidenceInput) -> Result<(), EvidenceError> {
    let mut labels = BTreeSet::new();
    for step in &input.steps {
        if !labels.insert(step.label.as_str()) {
            return bad("step labels must be unique");
        }
    }
    for check in &input.checks {
        if let Some(step) = &check.step {
            if !labels.contains(step.as_str()) {
                return bad("check references unknown step label");
            }
        }
    }
    Ok(())
}
fn validate_redacted_step_references(input: &EvidenceInput) -> Result<(), EvidenceError> {
    let mut labels = BTreeSet::new();
    for step in &input.steps {
        if !labels.insert(redact_secrets(&step.label)) {
            return bad("step labels must remain unique after redaction");
        }
    }
    for check in &input.checks {
        if let Some(step) = &check.step {
            if !labels.contains(&redact_secrets(step)) {
                return bad("check references unknown step label after redaction");
            }
        }
    }
    Ok(())
}
fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
    )
}
fn bounded_line(value: &str, max: usize, name: &str) -> Result<(), EvidenceError> {
    if value.is_empty()
        || value.chars().count() > max
        || value
            .chars()
            .any(|character| character.is_control() || is_bidi_control(character))
    {
        bad(&format!(
            "{name} must be nonempty, single-line, control-free, and at most {max} characters"
        ))
    } else {
        Ok(())
    }
}
fn bounded_text(value: &str, max: usize, name: &str) -> Result<(), EvidenceError> {
    if value.chars().count() > max
        || value.chars().any(|c| {
            is_bidi_control(c) || c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        })
    {
        bad(&format!(
            "{name} contains controls or exceeds {max} characters"
        ))
    } else {
        Ok(())
    }
}
fn validate_relative_path(value: &str) -> Result<(), EvidenceError> {
    if value.is_empty()
        || value
            .chars()
            .any(|character| character.is_control() || is_bidi_control(character))
    {
        return bad("sourceChanges contains an empty, control-character, or bidi-control path");
    }
    let path = Path::new(value);
    if path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        || value.contains('\\')
    {
        return bad("sourceChanges must contain normalized project-relative paths");
    }
    Ok(())
}
fn bad<T>(message: &str) -> Result<T, EvidenceError> {
    Err(EvidenceError::Input(message.into()))
}

fn sanitize_input(input: &mut EvidenceInput) {
    input.scenario = redact_secrets(&input.scenario);
    sanitize_phase(&mut input.before);
    for step in &mut input.steps {
        step.label = redact_secrets(&step.label);
        step.summary = redact_secrets(&step.summary);
        sanitize_observations(&mut step.observations);
        sanitize_artifacts(&mut step.artifacts);
    }
    sanitize_phase(&mut input.after);
    for path in &mut input.source_changes {
        *path = redact_secrets(path);
    }
    input.source_changes.sort();
    input.source_changes.dedup();
    for check in &mut input.checks {
        check.name = redact_secrets(&check.name);
        check.summary = redact_secrets(&check.summary);
        if let Some(step) = &mut check.step {
            *step = redact_secrets(step);
        }
    }
    for value in &mut input.limitations {
        *value = redact_secrets(value);
    }
}
fn sanitize_phase(phase: &mut PhaseInput) {
    phase.summary = redact_secrets(&phase.summary);
    sanitize_observations(&mut phase.observations);
    sanitize_artifacts(&mut phase.artifacts);
}
fn sanitize_observations(observations: &mut [Observation]) {
    for item in observations {
        item.label = redact_secrets(&item.label);
        item.value = redact_secrets(&item.value);
    }
}
fn sanitize_artifacts(artifacts: &mut [ArtifactInput]) {
    for item in artifacts {
        item.label = redact_secrets(&item.label);
        if let Some(reason) = &mut item.unavailable {
            *reason = redact_secrets(reason);
        }
    }
}

pub(super) fn redact_secrets(value: &str) -> String {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| vec![
        // Each value may be quoted with escaped quotes inside a JSON string. An
        // unquoted value stops at a backslash, so that JSON string stays valid.
        // Any scheme word (Bearer, Basic, Digest, ...) belongs to the credential, and so do
        // Digest's `name="value"` parameters.
        Regex::new(r#"(?i)(\bauthorization\b[ \t]*[:=][ \t]*)(?:\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:[a-z][a-z0-9-]*[ \t]+)?(?:[\w-]+[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\.)*"|(?:[^\s,;"'<>\\]|\\[^"\s])*)(?:[ \t]*,[ \t]*[\w-]+[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\.)*"|(?:[^\s,;"'<>\\]|\\[^"\s])*))*|(?:[^\s,;"'<>\\]|\\[^"\s])+))"#).unwrap(),
        // An unquoted cookie stops at quotes and angle brackets, so the rest of a
        // one-line XML tree or a JSON string survives.
        Regex::new(r#"(?i)(\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)(?:\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n"'<>\\]+)"#).unwrap(),
        // Prefixed keys such as access_token and suffixed keys such as SECRET_KEY or
        // passwordhash count too. After token, a suffix starts with a separator, a capital
        // or a digit, so max_tokens and tokenizer stay readable.
        Regex::new(r#"(?i)(\b[\w.-]*(?:api[_-]?key|(?:secret|password|passwd)[\w.-]*|token(?:[_.-][\w.-]*|(?-i:[A-Z])[\w.-]*|[0-9][\w.-]*)?)[ \t]*[=:][ \t]*)(?:\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:[^\s,;"'<>\\]|\\[^"\s])+)"#).unwrap(),
        Regex::new(r#"(?i)(\bbearer[ \t]+)(?:[^\s,;"'<>\\]|\\[^"\s])+"#).unwrap(),
        Regex::new(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b").unwrap(),
        Regex::new(r"\b(?:gh[pousr]_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16})\b").unwrap(),
    ]);
    let mut output = value.to_owned();
    for (index, pattern) in patterns.iter().enumerate() {
        if index == 4 {
            output = redact_quoted_secret_pairs(&output);
        }
        output = if index < 4 {
            pattern
                .replace_all(&output, |captures: &regex::Captures<'_>| {
                    redact_value(captures)
                })
                .into_owned()
        } else {
            pattern.replace_all(&output, "[REDACTED]").into_owned()
        };
    }
    output
}

/// Decode a quoted JSON string key for plain-text secret checks (#403). Valid JSON strings
/// use `serde_json`; malformed strings still decode valid `\uXXXX` and simple escapes so a
/// lone surrogate or broken escape elsewhere in the key cannot hide a secret word.
pub(super) fn decode_json_key_lossy(quoted: &str) -> String {
    if !quoted.contains('\\') {
        return quoted.trim_matches('"').to_owned();
    }
    if let Ok(decoded) = serde_json::from_str::<String>(quoted) {
        return decoded;
    }
    let inner = quoted.trim_matches('"');
    let bytes = inner.as_bytes();
    let mut out = String::with_capacity(inner.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            if let Some((ch, len)) = decode_single_escape(&inner[i + 1..]) {
                out.push(ch);
                i += 1 + len;
                continue;
            }
        }
        let ch = inner[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn decode_single_escape(rest: &str) -> Option<(char, usize)> {
    let bytes = rest.as_bytes();
    match *bytes.first()? {
        b'"' => Some(('"', 1)),
        b'\\' => Some(('\\', 1)),
        b'/' => Some(('/', 1)),
        b'b' => Some(('\u{0008}', 1)),
        b'f' => Some(('\u{000c}', 1)),
        b'n' => Some(('\n', 1)),
        b'r' => Some(('\r', 1)),
        b't' => Some(('\t', 1)),
        b'u' if rest.len() >= 5 && bytes[1..5].iter().all(u8::is_ascii_hexdigit) => {
            let code = u32::from_str_radix(&rest[1..5], 16).ok()?;
            char::from_u32(code).map(|ch| (ch, 5))
        }
        _ => None,
    }
}

fn plain_json_secret_key(key: &str) -> bool {
    text_redaction::secret_key(key)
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

fn is_escaped_quote(bytes: &[u8], quote: usize) -> bool {
    trailing_backslashes(bytes, quote) % 2 == 1
}

enum QuotedKeyScan {
    Closed(usize),
    Unterminated(usize),
}

fn scan_unescaped_key_end(bytes: &[u8], start: usize) -> QuotedKeyScan {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return QuotedKeyScan::Closed(i + 1),
            b'\r' | b'\n' => return QuotedKeyScan::Unterminated(i + 1),
            b'\\' => {
                if i + 1 >= bytes.len() {
                    return QuotedKeyScan::Unterminated(bytes.len());
                }
                if matches!(bytes[i + 1], b'\r' | b'\n') {
                    return QuotedKeyScan::Unterminated(i + 2);
                }
                i += 2;
            }
            _ => i += 1,
        }
    }
    QuotedKeyScan::Unterminated(bytes.len())
}

fn scan_literal_key_end(bytes: &[u8], start: usize) -> QuotedKeyScan {
    let escaped_layer = trailing_backslashes(bytes, start) % 4 == 1;
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' | b'\n' => return QuotedKeyScan::Unterminated(i + 1),
            b'"' => {
                // Inside a JSON-encoded key (`\"a\\\"password\"`), `\\\"` (3 mod 4 backslashes)
                // is an embedded escaped quote rather than the closing key delimiter.
                if escaped_layer && trailing_backslashes(bytes, i) % 4 == 3 {
                    i += 1;
                    continue;
                }
                return QuotedKeyScan::Closed(i + 1);
            }
            _ => i += 1,
        }
    }
    QuotedKeyScan::Unterminated(bytes.len())
}

fn has_key_boundary_before(input: &str, pos: usize) -> bool {
    input[..pos]
        .chars()
        .next_back()
        .is_none_or(|c| c.is_whitespace() || matches!(c, ',' | ';' | '{' | '['))
}

fn is_plausible_key_content(raw: &str) -> bool {
    !raw.is_empty()
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'$' | b'\\'))
}

pub(super) fn starts_quoted_key(input: &str, bytes: &[u8], quote: usize) -> bool {
    if bytes.get(quote) != Some(&b'"') || !has_key_boundary_before(input, quote) {
        return false;
    }
    let QuotedKeyScan::Closed(end) = scan_unescaped_key_end(bytes, quote) else {
        return false;
    };
    let raw = &input[quote + 1..end - 1];
    let decoded = decode_quoted_key_name(input, bytes, quote, end);
    (is_plausible_key_content(raw) || plain_json_secret_key(&decoded))
        && scan_key_value_sep(input, end).is_some()
}

pub(super) fn line_starts_with_quoted_key(input: &str, bytes: &[u8], start: usize) -> bool {
    let trimmed =
        input[start..].trim_start_matches(|c: char| c.is_whitespace() && !matches!(c, '\r' | '\n'));
    let i = input.len() - trimmed.len();
    starts_quoted_key(input, bytes, i)
}

fn after_line_break(bytes: &[u8], nl: usize) -> usize {
    if bytes[nl] == b'\r' && bytes.get(nl + 1) == Some(&b'\n') {
        nl + 2
    } else {
        nl + 1
    }
}

enum PlainStringEnd {
    Closed(usize),
    Unterminated(usize),
}

fn step_string_line_break(input: &str, bytes: &[u8], nl: usize) -> Result<usize, PlainStringEnd> {
    let after = after_line_break(bytes, nl);
    if after >= bytes.len() {
        return Err(PlainStringEnd::Unterminated(nl));
    }
    if line_starts_with_quoted_key(input, bytes, after) {
        return Err(PlainStringEnd::Closed(nl));
    }
    Ok(after)
}

fn step_string_escape(
    input: &str,
    bytes: &[u8],
    backslash: usize,
) -> Result<usize, PlainStringEnd> {
    let next = backslash + 1;
    if next >= bytes.len() {
        return Err(PlainStringEnd::Unterminated(bytes.len()));
    }
    if !matches!(bytes[next], b'\r' | b'\n') {
        return Ok(backslash + 2);
    }
    step_string_line_break(input, bytes, next)
}

fn scan_plain_json_string_end(input: &str, bytes: &[u8], start: usize) -> PlainStringEnd {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                let end = if starts_quoted_key(input, bytes, i) {
                    i
                } else {
                    i + 1
                };
                return PlainStringEnd::Closed(end);
            }
            b'\r' | b'\n' => match step_string_line_break(input, bytes, i) {
                Ok(after) => i = after,
                Err(end) => return end,
            },
            b'\\' => match step_string_escape(input, bytes, i) {
                Ok(after) => i = after,
                Err(end) => return end,
            },
            _ => i += 1,
        }
    }
    PlainStringEnd::Unterminated(bytes.len())
}

pub(super) fn starts_escaped_quoted_key(input: &str, bytes: &[u8], quote: usize) -> bool {
    if bytes.get(quote) != Some(&b'"') {
        return false;
    }
    let slash_start = quote.saturating_sub(1);
    if !has_key_boundary_before(input, slash_start) {
        return false;
    }
    let QuotedKeyScan::Closed(end) = scan_literal_key_end(bytes, quote) else {
        return false;
    };
    let key_end = end.saturating_sub(1);
    let raw = input[quote + 1..key_end].trim_end_matches('\\');
    let decoded = decode_quoted_key_name(input, bytes, quote, end);
    (is_plausible_key_content(raw) || plain_json_secret_key(&decoded))
        && scan_key_value_sep(input, end).is_some()
}

fn step_escaped_string_backslash(
    input: &str,
    bytes: &[u8],
    start: usize,
) -> Result<usize, PlainStringEnd> {
    let mut slashes = 0;
    while start + slashes < bytes.len() && bytes[start + slashes] == b'\\' {
        slashes += 1;
    }
    if bytes.get(start + slashes) != Some(&b'"') {
        return Ok(start + slashes);
    }
    if slashes % 4 != 1 {
        return Ok(start + slashes + 1);
    }
    let end = if starts_escaped_quoted_key(input, bytes, start + slashes) {
        start
    } else {
        start + slashes + 1
    };
    Err(PlainStringEnd::Closed(end))
}

fn step_escaped_string_line_break(
    input: &str,
    bytes: &[u8],
    nl: usize,
) -> Result<usize, PlainStringEnd> {
    let after = after_line_break(bytes, nl);
    if after >= bytes.len() {
        return Err(PlainStringEnd::Unterminated(nl));
    }
    let trimmed =
        input[after..].trim_start_matches(|c: char| c.is_whitespace() && !matches!(c, '\r' | '\n'));
    let next = input.len() - trimmed.len();
    if bytes.get(next) == Some(&b'\\')
        && bytes.get(next + 1) == Some(&b'"')
        && starts_escaped_quoted_key(input, bytes, next + 1)
    {
        return Err(PlainStringEnd::Closed(nl));
    }
    Ok(after)
}

fn scan_escaped_json_string_end(input: &str, bytes: &[u8], start: usize) -> PlainStringEnd {
    let mut i = start + 2;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' | b'\n' => match step_escaped_string_line_break(input, bytes, i) {
                Ok(next) => i = next,
                Err(end) => return end,
            },
            b'\\' => match step_escaped_string_backslash(input, bytes, i) {
                Ok(next) => i = next,
                Err(end) => return end,
            },
            _ => i += 1,
        }
    }
    PlainStringEnd::Unterminated(bytes.len())
}

fn is_bare_secret_stop(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ',' | ';' | '"' | '\'' | '<' | '>' | '}' | ']')
}

fn scan_bare_secret_value_end(
    input: &str,
    bytes: &[u8],
    start: usize,
) -> Option<(usize, &'static str, bool)> {
    let first = input[start..].chars().next()?;
    if first == '\u{FDD0}' {
        let close = input[start..].find('\u{FDD1}')?;
        let after = start + close + '\u{FDD1}'.len_utf8();
        let next = input[after..].chars().next()?;
        if is_bare_secret_stop(next) {
            return None;
        }
    } else if matches!(first, '{' | '[' | '\u{FDD1}') || is_bare_secret_stop(first) {
        return None;
    }
    let mut i = start;
    while i < bytes.len() {
        let ch = input[i..].chars().next()?;
        if is_bare_secret_stop(ch) {
            break;
        }
        if ch == '\\' {
            let next = input[i + 1..].chars().next();
            if let Some(n) = next.filter(|n| !n.is_whitespace() && *n != '"') {
                i += 1 + n.len_utf8();
                continue;
            }
            break;
        }
        i += ch.len_utf8();
    }
    if i == start || &input[start..i] == "null" {
        return None;
    }
    Some((i, "[REDACTED]", true))
}

fn scan_plain_json_value_end(
    input: &str,
    bytes: &[u8],
    start: usize,
) -> Option<(usize, &'static str, bool)> {
    let first = *bytes.get(start)?;
    if first == b'"' {
        return match scan_plain_json_string_end(input, bytes, start) {
            PlainStringEnd::Closed(end) => Some((end, "\"[REDACTED]\"", true)),
            PlainStringEnd::Unterminated(end) => Some((end, "\"[REDACTED]\"", false)),
        };
    }
    if first == b'\\' && bytes.get(start + 1) == Some(&b'"') {
        return match scan_escaped_json_string_end(input, bytes, start) {
            PlainStringEnd::Closed(end) => Some((end, "\\\"[REDACTED]\\\"", true)),
            PlainStringEnd::Unterminated(end) => Some((end, "\\\"[REDACTED]\\\"", false)),
        };
    }
    let digits_start = if first == b'-' { start + 1 } else { start };
    if bytes.get(digits_start).is_some_and(u8::is_ascii_digit) {
        let mut i = digits_start + 1;
        while i < bytes.len() && matches!(bytes[i], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
        {
            i += 1;
        }
        if input[i..].chars().next().is_none_or(is_bare_secret_stop) {
            return Some((i, "\"[REDACTED]\"", true));
        }
    }
    scan_bare_secret_value_end(input, bytes, start)
}

fn skip_sep_padding(input: &str, mut index: usize) -> usize {
    for ch in input[index..].chars() {
        if ch.is_whitespace() || matches!(ch, '}' | ']') {
            index += ch.len_utf8();
        } else {
            break;
        }
    }
    index
}

fn scan_key_value_sep(input: &str, start: usize) -> Option<usize> {
    let colon = skip_sep_padding(input, start);
    if input.as_bytes().get(colon) != Some(&b':') {
        return None;
    }
    Some(skip_sep_padding(input, colon + 1))
}

fn decode_quoted_key_name(input: &str, bytes: &[u8], key_start: usize, key_end: usize) -> String {
    let escaped_open = is_escaped_quote(bytes, key_start);
    let escaped_close = is_escaped_quote(bytes, key_end - 1);
    let outer = if escaped_close {
        decode_json_key_lossy(&format!("{}\"", &input[key_start..key_end - 2]))
    } else {
        decode_json_key_lossy(&input[key_start..key_end])
    };
    if escaped_open && escaped_close {
        // When both delimiters are JSON-escaped (a JSON-encoded fragment), decode one more
        // JSON escape layer so `\\u0070assword` resolves to `password`.
        decode_json_key_lossy(&format!("\"{outer}\""))
    } else {
        outer
    }
}

fn prev_non_ws_byte(input: &str, pos: usize) -> Option<u8> {
    input[..pos]
        .chars()
        .rev()
        .find(|ch| !ch.is_whitespace())
        .and_then(|ch| u8::try_from(ch as u32).ok())
}

fn match_quoted_secret_value(
    input: &str,
    bytes: &[u8],
    key_start: usize,
    key_end: usize,
) -> Option<(usize, usize, &'static str)> {
    let decoded = decode_quoted_key_name(input, bytes, key_start, key_end);
    if !plain_json_secret_key(&decoded) {
        return None;
    }
    let val_start = scan_key_value_sep(input, key_end)?;
    // A complete single-element container like `["token"] : ...` is an array value,
    // not a secret key with a stray closer before `:`.
    if prev_non_ws_byte(input, key_start) == Some(b'[') && input[key_end..val_start].contains(']') {
        return None;
    }
    let (val_end, replacement, closed) = scan_plain_json_value_end(input, bytes, val_start)?;
    let value = &input[val_start..val_end];
    let bare = value
        .strip_prefix("\\\"")
        .and_then(|rest| rest.strip_suffix("\\\""))
        .unwrap_or_else(|| value.trim_matches('"'));
    if closed && is_flag(bare) {
        return None;
    }
    Some((val_start, val_end, replacement))
}

fn scan_key_candidate(bytes: &[u8], start: usize, literal_delimiters: bool) -> QuotedKeyScan {
    if literal_delimiters {
        scan_literal_key_end(bytes, start)
    } else {
        scan_unescaped_key_end(bytes, start)
    }
}

fn redact_quoted_pairs_pass(input: &str, literal_delimiters: bool) -> String {
    let bytes = input.as_bytes();
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'"' || (!literal_delimiters && is_escaped_quote(bytes, i)) {
            i += 1;
            continue;
        }
        let key_end = match scan_key_candidate(bytes, i, literal_delimiters) {
            QuotedKeyScan::Closed(end) => end,
            QuotedKeyScan::Unterminated(line_end) => {
                i = line_end;
                continue;
            }
        };
        if let Some((val_start, val_end, replacement)) =
            match_quoted_secret_value(input, bytes, i, key_end)
        {
            output.push_str(&input[cursor..val_start]);
            output.push_str(replacement);
            cursor = val_end;
            i = val_end;
        } else {
            i = key_end - 1;
        }
    }
    output.push_str(&input[cursor..]);
    output
}

/// Redact quoted JSON-style `"key": value` pairs in plain text. Decodes `\u` escapes in key
/// names (#403), allows stray closers and Unicode whitespace around `:` (#405), and runs a
/// proper unescaped pass followed by a literal-quote pass so escaped or mixed quote delimiters
/// still redact in linear time even after an unmatched quote.
fn redact_quoted_secret_pairs(input: &str) -> String {
    let plain = redact_quoted_pairs_pass(input, false);
    redact_quoted_pairs_pass(&plain, true)
}

/// A quoted value keeps its quotes, so a redacted XML attribute such as
/// `password="..."` in a stored UI tree stays well formed. A boolean is a flag,
/// not a credential: every uiautomator node carries `password="false"`.
fn redact_value(captures: &regex::Captures<'_>) -> String {
    let rest = &captures[0][captures[1].len()..];
    let quote = if rest.starts_with("\\\"") {
        "\\\""
    } else if rest.starts_with('"') {
        "\""
    } else if rest.starts_with('\'') {
        "'"
    } else {
        ""
    };
    let bare = &rest[quote.len()..rest.len() - quote.len()];
    if is_flag(bare) {
        return captures[0].to_owned();
    }
    format!("{}{quote}[REDACTED]{quote}", &captures[1])
}

fn is_flag(value: &str) -> bool {
    value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("false")
}

fn build_run(
    temp: &Path,
    run_id: &str,
    project: &RecordTarget,
    created_at: &str,
    input: EvidenceInput,
) -> Result<(), EvidenceError> {
    let artifacts_dir = temp.join("artifacts");
    state::create_private_dir(&artifacts_dir).map_err(|e| EvidenceError::Io(e.to_string()))?;
    let mut store = ArtifactStore {
        run_dir: temp,
        total: 0,
        images: BTreeMap::new(),
        texts: BTreeMap::new(),
    };
    let before = store.phase(input.before, "before")?;
    let mut steps = Vec::with_capacity(input.steps.len());
    for (index, step) in input.steps.into_iter().enumerate() {
        steps.push(store.step(step, index)?);
    }
    let after = store.phase(input.after, "after")?;
    let doc = EvidenceDocument {
        schema_version: EVIDENCE_SCHEMA_VERSION,
        run_id,
        project_id: &project.id,
        project_path: &project.path,
        created_at,
        scenario: &input.scenario,
        outcome: input.outcome,
        before: &before,
        steps: &steps,
        after: &after,
        source_changes: &input.source_changes,
        checks: &input.checks,
        limitations: &input.limitations,
    };
    let mut json = serde_json::to_vec_pretty(&doc).expect("typed evidence serializes");
    json.push(b'\n');
    write_private(&temp.join("evidence.json"), &json)?;
    write_private(
        &temp.join("report.md"),
        render_report(&doc, &project.pack_name).as_bytes(),
    )?;
    Ok(())
}

/// Copies artifacts into one run, deduplicating by content hash and enforcing the run budget.
struct ArtifactStore<'a> {
    run_dir: &'a Path,
    total: u64,
    images: BTreeMap<String, ImageArtifact>,
    /// Content hash to the stored relative path.
    texts: BTreeMap<String, String>,
}

impl ArtifactStore<'_> {
    fn step(&mut self, input: StepInput, index: usize) -> Result<Step, EvidenceError> {
        let StepInput {
            label,
            summary,
            capture,
            observations,
            artifacts,
        } = input;
        let phase = self.phase(
            PhaseInput {
                summary,
                capture,
                observations,
                artifacts,
            },
            &format!("step-{}", index + 1),
        )?;
        Ok(Step {
            label,
            summary: phase.summary,
            capture: phase.capture,
            observations: phase.observations,
            artifacts: phase.artifacts,
        })
    }

    fn phase(&mut self, input: PhaseInput, phase: &str) -> Result<Phase, EvidenceError> {
        let mut capture = capture_from(input.capture.as_ref(), phase)?;
        redact_capture(&mut capture);
        let mut artifacts = Vec::new();
        for source in input.artifacts {
            let artifact = match (source.kind, &source.source, source.origin) {
                (ArtifactKind::Screenshot, Some(path), _) => {
                    let mut artifact = self.image(path, &source.label, phase)?;
                    artifact.label = source.label;
                    Artifact::Image(artifact)
                }
                (kind, None, Some(origin)) => Artifact::Unavailable(UnavailableArtifact {
                    kind,
                    origin,
                    label: source.label,
                    captured_at: captured_at(source.captured_at.as_deref(), "artifact capturedAt")?,
                    status: "unavailable",
                    reason: source.unavailable.unwrap_or_default(),
                }),
                (kind, Some(path), Some(origin)) => {
                    let (path, format, sha256, bytes) =
                        self.text(path, &source.label, phase, origin)?;
                    Artifact::Text(TextArtifact {
                        kind,
                        origin,
                        label: source.label,
                        captured_at: captured_at(
                            source.captured_at.as_deref(),
                            "artifact capturedAt",
                        )?,
                        status: "captured",
                        path,
                        format,
                        sha256,
                        bytes,
                        media_type: TEXT_MEDIA_TYPE,
                    })
                }
                _ => return bad("artifact failed validation"),
            };
            artifacts.push(artifact);
        }
        Ok(Phase {
            summary: input.summary,
            capture,
            observations: input.observations,
            artifacts,
        })
    }

    /// Add copied bytes to the run total, refusing anything past the budget.
    fn reserve(&mut self, source: &Path, added: u64) -> Result<(), EvidenceError> {
        let next_total = self
            .total
            .checked_add(added)
            .ok_or_else(|| EvidenceError::Input("artifact byte total overflow".into()))?;
        if next_total > MAX_TOTAL_ARTIFACT_BYTES {
            return Err(EvidenceError::Artifact {
                path: source.into(),
                reason: "copied artifacts and previews exceed 64 MiB total".into(),
            });
        }
        self.total = next_total;
        Ok(())
    }

    fn image(
        &mut self,
        source: &Path,
        label: &str,
        phase: &str,
    ) -> Result<ImageArtifact, EvidenceError> {
        let (bytes, media, ext, hash, image) = read_image(source)?;
        if let Some(existing) = self.images.get(&hash) {
            return Ok(existing.clone());
        }
        let (width, height) = image.dimensions();
        if width == 0 || height == 0 {
            return Err(EvidenceError::Artifact {
                path: source.into(),
                reason: "image dimensions must be nonzero".into(),
            });
        }
        let basename = format!("{phase}-{}-{}", slug(label), &hash[..12]);
        let relative = format!("artifacts/{basename}.{ext}");
        let preview = make_preview(source, &image, &basename)?;
        let preview_bytes = preview.as_ref().map_or(0, |(_, bytes)| bytes.len() as u64);
        // Derived previews count against the same 64 MiB run budget as source images.
        let added = (bytes.len() as u64)
            .checked_add(preview_bytes)
            .ok_or_else(|| EvidenceError::Input("artifact byte total overflow".into()))?;
        self.reserve(source, added)?;
        write_content_addressed(&self.run_dir.join(&relative), &bytes)?;
        let preview = if let Some((metadata, preview_bytes)) = preview {
            write_content_addressed(&self.run_dir.join(&metadata.path), &preview_bytes)?;
            Some(metadata)
        } else {
            None
        };
        let artifact = ImageArtifact {
            kind: "screenshot",
            label: label.to_owned(),
            path: relative,
            width,
            height,
            sha256: hash.clone(),
            bytes: bytes.len() as u64,
            media_type: media,
            preview,
        };
        self.images.insert(hash, artifact.clone());
        Ok(artifact)
    }

    /// Copy a UI tree, log or report as redacted, inert text.
    fn text(
        &mut self,
        source: &Path,
        label: &str,
        phase: &str,
        origin: ArtifactOrigin,
    ) -> Result<(String, &'static str, String, u64), EvidenceError> {
        let raw = read_source(
            source,
            MAX_TEXT_ARTIFACT_BYTES,
            "text artifact exceeds 4 MiB",
        )?;
        let text = String::from_utf8(raw).map_err(|_| EvidenceError::Artifact {
            path: source.into(),
            reason: "text artifact is not valid UTF-8".into(),
        })?;
        let stored = text_redaction::redact_text_artifact(&text, origin);
        // Redaction can lengthen the text, so the limit also holds for the stored bytes.
        if stored.len() as u64 > MAX_TEXT_ARTIFACT_BYTES {
            return Err(EvidenceError::Artifact {
                path: source.into(),
                reason: "text artifact exceeds 4 MiB after redaction".into(),
            });
        }
        let format = text_format(&stored, origin);
        let bytes = stored.into_bytes();
        let hash = project::sha256_hex(&bytes);
        let size = bytes.len() as u64;
        if let Some(existing) = self.texts.get(&hash) {
            return Ok((existing.clone(), format, hash, size));
        }
        let relative = format!("artifacts/{phase}-{}-{}.txt", slug(label), &hash[..12]);
        self.reserve(source, size)?;
        write_content_addressed(&self.run_dir.join(&relative), &bytes)?;
        self.texts.insert(hash.clone(), relative.clone());
        Ok((relative, format, hash, size))
    }
}

/// A hint for readers. Markup is never parsed or rendered here.
fn text_format(text: &str, origin: ArtifactOrigin) -> &'static str {
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if matches!(trimmed.as_bytes().first(), Some(b'{' | b'['))
        && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok()
    {
        "json"
    } else if trimmed.starts_with('<') {
        if origin == ArtifactOrigin::Lighthouse {
            "html"
        } else {
            "xml"
        }
    } else {
        "text"
    }
}

/// Read one regular, unlinked source file while pinning its identity before, during and after
/// the read.
fn read_source(path: &Path, max: u64, too_large: &str) -> Result<Vec<u8>, EvidenceError> {
    let fail = |reason: &str| EvidenceError::Artifact {
        path: path.into(),
        reason: reason.into(),
    };
    let before = fs::symlink_metadata(path).map_err(|e| fail(&e.to_string()))?;
    if before.file_type().is_symlink() || !before.is_file() {
        return Err(fail("source must be a non-symlink regular file"));
    }
    if before.len() > max {
        return Err(fail(too_large));
    }
    let mut file = File::open(path).map_err(|e| fail(&e.to_string()))?;
    let opened = file.metadata().map_err(|e| fail(&e.to_string()))?;
    if !same_file(&before, &opened) {
        return Err(fail("source changed while opening"));
    }
    let opened_identity = file_identity(&file).map_err(|e| fail(&e.to_string()))?;
    if opened_identity.link_count > 1 {
        return Err(fail("hardlinked source is refused"));
    }
    let mut bytes = Vec::with_capacity((opened.len().min(max + 1)) as usize);
    Read::by_ref(&mut file)
        .take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| fail(&e.to_string()))?;
    if bytes.len() as u64 > max {
        return Err(fail(too_large));
    }
    let after = file.metadata().map_err(|e| fail(&e.to_string()))?;
    if !same_file(&opened, &after) || after.len() != bytes.len() as u64 {
        return Err(fail("source changed while copying"));
    }
    let path_after = fs::symlink_metadata(path).map_err(|e| fail(&e.to_string()))?;
    if path_after.file_type().is_symlink()
        || !path_after.is_file()
        || !same_file(&opened, &path_after)
    {
        return Err(fail("source path was replaced while copying"));
    }
    let reopened = File::open(path).map_err(|e| fail(&e.to_string()))?;
    let reopened_identity = file_identity(&reopened).map_err(|e| fail(&e.to_string()))?;
    if opened_identity != reopened_identity {
        return Err(fail("source path was replaced while copying"));
    }
    if reopened_identity.link_count > 1 {
        return Err(fail("hardlinked source is refused"));
    }
    Ok(bytes)
}

type ReadImage = (
    Vec<u8>,
    &'static str,
    &'static str,
    String,
    image::DynamicImage,
);

fn read_image(path: &Path) -> Result<ReadImage, EvidenceError> {
    let fail = |reason: &str| EvidenceError::Artifact {
        path: path.into(),
        reason: reason.into(),
    };
    let bytes = read_source(path, MAX_IMAGE_BYTES, "image exceeds 8 MiB")?;
    let (media, ext) =
        image_type(&bytes).ok_or_else(|| fail("source is not a PNG, JPEG, or WebP image"))?;
    let image = image::load_from_memory(&bytes)
        .map_err(|error| fail(&format!("could not decode image: {error}")))?;
    let hash = project::sha256_hex(&bytes);
    Ok((bytes, media, ext, hash, image))
}

fn make_preview(
    source: &Path,
    image: &image::DynamicImage,
    basename: &str,
) -> Result<Option<(ArtifactPreview, Vec<u8>)>, EvidenceError> {
    let (width, height) = image.dimensions();
    let longest = width.max(height);
    if longest <= PREVIEW_MAX_EDGE {
        return Ok(None);
    }
    let scaled = |side: u32| {
        ((u64::from(side) * u64::from(PREVIEW_MAX_EDGE) + u64::from(longest) / 2)
            / u64::from(longest))
        .clamp(1, u64::from(PREVIEW_MAX_EDGE)) as u32
    };
    let preview_width = scaled(width);
    let preview_height = scaled(height);
    let preview = image.resize_exact(
        preview_width,
        preview_height,
        image::imageops::FilterType::Lanczos3,
    );
    let mut bytes = Vec::new();
    preview
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .map_err(|error| EvidenceError::Artifact {
            path: source.into(),
            reason: format!("could not encode preview: {error}"),
        })?;
    Ok(Some((
        ArtifactPreview {
            path: format!("artifacts/{basename}-preview.png"),
            width: preview_width,
            height: preview_height,
            bytes: bytes.len() as u64,
            sha256: project::sha256_hex(&bytes),
        },
        bytes,
    )))
}

fn write_content_addressed(path: &Path, bytes: &[u8]) -> Result<(), EvidenceError> {
    if path.exists() {
        let existing = fs::read(path).map_err(|error| EvidenceError::Io(error.to_string()))?;
        if existing != bytes {
            return Err(EvidenceError::Artifact {
                path: path.into(),
                reason: "content-addressed filename collision".into(),
            });
        }
        Ok(())
    } else {
        write_private(path, bytes)
    }
}

#[cfg(unix)]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev()
        && a.ino() == b.ino()
        && a.len() == b.len()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
}
#[cfg(windows)]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    a.file_attributes() == b.file_attributes()
        && a.creation_time() == b.creation_time()
        && a.last_write_time() == b.last_write_time()
        && a.file_size() == b.file_size()
}
#[cfg(not(any(unix, windows)))]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}
#[derive(Debug, PartialEq, Eq)]
struct FileIdentity {
    volume: u64,
    index: u64,
    link_count: u64,
}

#[cfg(unix)]
fn file_identity(file: &File) -> io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(FileIdentity {
        volume: metadata.dev(),
        index: metadata.ino(),
        link_count: metadata.nlink(),
    })
}

#[cfg(windows)]
fn file_identity(file: &File) -> io::Result<FileIdentity> {
    use std::mem::MaybeUninit;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    let mut information = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: the handle is owned by `file`, and Windows initializes `information` on success.
    let succeeded =
        unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) };
    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: GetFileInformationByHandle succeeded and initialized the structure.
    let information = unsafe { information.assume_init() };
    Ok(FileIdentity {
        volume: information.dwVolumeSerialNumber as u64,
        index: ((information.nFileIndexHigh as u64) << 32) | information.nFileIndexLow as u64,
        link_count: information.nNumberOfLinks as u64,
    })
}

#[cfg(not(any(unix, windows)))]
fn file_identity(file: &File) -> io::Result<FileIdentity> {
    let metadata = file.metadata()?;
    Ok(FileIdentity {
        volume: 0,
        index: 0,
        link_count: 1,
    })
}
fn image_type(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("image/jpeg", "jpg"))
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("image/webp", "webp"))
    } else {
        None
    }
}
fn slug(value: &str) -> String {
    let mut out = String::new();
    for c in value.to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches('-');
    if out.is_empty() {
        "artifact".into()
    } else {
        out.chars().take(40).collect()
    }
}
fn normalize_markdown(value: &str) -> String {
    let flat = value
        .replace("\r\n", " ")
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut escaped = String::new();
    for character in flat.chars() {
        if matches!(
            character,
            '\\' | '#' | '*' | '_' | '`' | '[' | ']' | '<' | '>'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}
fn render_report(doc: &EvidenceDocument<'_>, pack_name: &str) -> String {
    let outcome = match doc.outcome {
        Outcome::Passed => "passed",
        Outcome::Failed => "failed",
        Outcome::Inconclusive => "inconclusive",
    };
    let heading = report_heading_prefix(pack_name);
    let mut out = format!(
        "# {heading}: {}\n\n**Outcome:** {outcome}\n\n## Before\n\n{}\n",
        normalize_markdown(doc.scenario),
        normalize_markdown(&doc.before.summary)
    );
    render_observations(&mut out, &doc.before.observations);
    render_capture(&mut out, &doc.before.capture);
    for step in doc.steps {
        out.push_str("\n## Step: ");
        out.push_str(&normalize_markdown(&step.label));
        out.push_str("\n\n");
        out.push_str(&normalize_markdown(&step.summary));
        out.push('\n');
        render_observations(&mut out, &step.observations);
        render_capture(&mut out, &step.capture);
        out.push_str("\n### Artifacts\n\n");
        render_artifacts(&mut out, step.artifacts.iter());
    }
    out.push_str("\n## After\n\n");
    out.push_str(&normalize_markdown(&doc.after.summary));
    out.push('\n');
    render_observations(&mut out, &doc.after.observations);
    render_capture(&mut out, &doc.after.capture);
    out.push_str("\n## Source changes\n\n");
    render_list(
        &mut out,
        doc.source_changes.iter().map(|s| normalize_markdown(s)),
    );
    out.push_str("\n## Checks\n\n");
    if doc.checks.is_empty() {
        out.push_str("- None\n");
    } else {
        for check in doc.checks {
            let step = check
                .step
                .as_ref()
                .map(|label| format!("; step: {}", normalize_markdown(label)))
                .unwrap_or_default();
            out.push_str(&format!(
                "- **{}** ({:?}{step}): {}\n",
                normalize_markdown(&check.name),
                check.status,
                normalize_markdown(&check.summary)
            ));
        }
    }
    out.push_str("\n## Artifacts\n\n");
    render_artifacts(
        &mut out,
        doc.before.artifacts.iter().chain(&doc.after.artifacts),
    );
    out.push_str("\n## Limitations\n\n");
    render_list(
        &mut out,
        doc.limitations.iter().map(|s| normalize_markdown(s)),
    );
    out
}
fn render_artifacts<'a>(out: &mut String, artifacts: impl Iterator<Item = &'a Artifact>) {
    let artifacts = artifacts.collect::<Vec<_>>();
    if artifacts.is_empty() {
        out.push_str("- None\n");
        return;
    }
    for artifact in artifacts {
        match artifact {
            Artifact::Image(image) => render_image(out, image),
            // Text artifacts are linked, never inlined: imported HTML or XML stays inert.
            Artifact::Text(text) => out.push_str(&format!(
                "- [{}]({}) ({} from {}, {}, captured at {}, {} bytes, `{}`)\n",
                normalize_markdown(&text.label),
                normalize_markdown(&text.path),
                text.kind.name(),
                text.origin.name(),
                text.format,
                normalize_markdown(&text.captured_at),
                text.bytes,
                text.sha256,
            )),
            Artifact::Unavailable(missing) => out.push_str(&format!(
                "- {} ({} from {}): unavailable at {}, {}\n",
                normalize_markdown(&missing.label),
                missing.kind.name(),
                missing.origin.name(),
                normalize_markdown(&missing.captured_at),
                normalize_markdown(&missing.reason),
            )),
        }
    }
}
fn render_image(out: &mut String, artifact: &ImageArtifact) {
    // The full capture is the evidence and is always what the entry links and hashes.
    // A preview is a derivative offered alongside it, never in place of it.
    out.push_str(&format!(
        "- [{}]({}) ({}x{}, {} bytes, `{}`)\n",
        normalize_markdown(&artifact.label),
        normalize_markdown(&artifact.path),
        artifact.width,
        artifact.height,
        artifact.bytes,
        artifact.sha256,
    ));
    if let Some(preview) = &artifact.preview {
        out.push_str(&format!(
            "  - [preview]({}) ({}x{}, {} bytes, `{}`)\n",
            normalize_markdown(&preview.path),
            preview.width,
            preview.height,
            preview.bytes,
            preview.sha256,
        ));
    }
}
fn render_observations(out: &mut String, items: &[Observation]) {
    if !items.is_empty() {
        out.push('\n');
        for item in items {
            out.push_str(&format!(
                "- **{}:** {}\n",
                normalize_markdown(&item.label),
                normalize_markdown(&item.value)
            ));
        }
    }
}
fn render_list(out: &mut String, items: impl Iterator<Item = String>) {
    let items = items.collect::<Vec<_>>();
    if items.is_empty() {
        out.push_str("- None\n");
    } else {
        for item in items {
            out.push_str(&format!("- {item}\n"));
        }
    }
}
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), EvidenceError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| EvidenceError::Io(e.to_string()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| EvidenceError::Io(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_authorization_and_cookie_keep_safe_trailing_text() {
        let clean = redact_secrets(
            "authorization: \"planted-auth-secret\" safe-yaml cookie = 'planted-cookie-secret' safe-toml",
        );
        assert!(!clean.contains("planted-auth-secret"), "{clean}");
        assert!(!clean.contains("planted-cookie-secret"), "{clean}");
        assert!(clean.contains("safe-yaml"), "{clean}");
        assert!(clean.contains("safe-toml"), "{clean}");

        let header = redact_secrets("Cookie: first=secret; second=also-secret");
        assert!(!header.contains("secret"), "{header}");

        let json = redact_secrets(r#"{"passwd":"json-secret"}"#);
        assert!(!json.contains("json-secret"), "{json}");
    }

    #[test]
    fn quoted_values_keep_their_quotes_so_markup_stays_well_formed() {
        let tree =
            r#"<node text="Sign in" password="hunter2" token='abc' /><node api_key=plain />"#;
        assert_eq!(
            redact_secrets(tree),
            r#"<node text="Sign in" password="[REDACTED]" token='[REDACTED]' /><node api_key=[REDACTED] />"#
        );
    }

    #[test]
    fn redaction_removes_whole_credentials_and_keeps_structured_text_parseable() {
        assert_eq!(
            redact_secrets("Authorization: Basic dXNlcjpwYXNz"),
            "Authorization: [REDACTED]"
        );
        let tree = r#"<hierarchy><node text="Cookie: sid=abc" bounds="[0,0][1,1]"/><node text="Next"/></hierarchy>"#;
        assert_eq!(
            redact_secrets(tree),
            r#"<hierarchy><node text="Cookie: [REDACTED]" bounds="[0,0][1,1]"/><node text="Next"/></hierarchy>"#
        );
        let stored = redact_secrets(r#"{"token":"prefix\"topsecret","next":1}"#);
        assert!(!stored.contains("topsecret"), "{stored}");
        let value: serde_json::Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(value["token"], "[REDACTED]");
        assert_eq!(value["next"], 1);
    }

    #[test]
    fn redaction_covers_oauth_tokens_in_logs() {
        let log = "D/http: Bearer bearersecret1\nGET /cb?access_token=urlsecret1&state=s\n\
            {\"access_token\":\"jsonsecret1\",\"refresh_token\":\"jsonsecret2\",\"n\":1}\n\
            refresh_token=refreshsecret1 client_secret=clientsecret1 max_tokens=100\n";
        let stored = redact_secrets(log);
        for secret in [
            "bearersecret1",
            "urlsecret1",
            "jsonsecret1",
            "jsonsecret2",
            "refreshsecret1",
            "clientsecret1",
        ] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(stored.contains("max_tokens=100"), "{stored}");
        let json_line = stored.lines().nth(2).unwrap().trim();
        let value: serde_json::Value = serde_json::from_str(json_line).unwrap();
        assert_eq!(value["n"], 1);
    }

    #[test]
    fn redaction_keeps_json_strings_xml_and_flags_intact() {
        let console = r#"{"log":"login password=\"hunter2\" token=\"abc\" Authorization: Bearer xyz\"q ok","n":1}"#;
        let stored = redact_secrets(console);
        for secret in ["hunter2", "abc", "xyz"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        let value: serde_json::Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(value["n"], 1);
        assert!(value["log"].as_str().unwrap().ends_with(" ok"), "{stored}");

        let tree = r#"<hierarchy><node text="" password="false" bounds="[0,0][1,1]"/><node>token=abc</node><node>keep</node></hierarchy>"#;
        assert_eq!(
            redact_secrets(tree),
            r#"<hierarchy><node text="" password="false" bounds="[0,0][1,1]"/><node>token=[REDACTED]</node><node>keep</node></hierarchy>"#
        );

        let log = "SECRET_KEY=s1 aws_secret_access_key=s2 secretKey=s3 passwordHash=s4 token_value=s5 tokenizer=bpe\n";
        let stored = redact_secrets(log);
        for secret in ["s1", "s2", "s3", "s4", "s5"] {
            assert!(
                !stored.contains(&format!("={secret}")),
                "{secret} in {stored}"
            );
        }
        assert!(stored.contains("tokenizer=bpe"), "{stored}");

        assert_eq!(
            redact_secrets("Authorization: Bearer\nnext line"),
            "Authorization: [REDACTED]\nnext line"
        );
    }

    #[test]
    fn redaction_covers_backslashes_lowercase_suffixes_and_keeps_json_flags() {
        let log = "password=abc\\def secretkey=s1 passwordhash=s2 token2=s3 max_tokens=9\n";
        let stored = redact_secrets(log);
        for secret in ["abc", "def", "s1", "s2", "s3"] {
            assert!(!stored.contains(secret), "{secret} in {stored}");
        }
        assert!(stored.contains("max_tokens=9"), "{stored}");
        for header in [
            r#"Authorization: Digest username="alice", response = "digestsecret123""#,
            r#"Authorization: Digest username="a\"b", response="digestsecret123""#,
        ] {
            assert_eq!(redact_secrets(header), "Authorization: [REDACTED]");
        }
        assert_eq!(
            redact_secrets(r#"{"password":"false","token":"x"}"#),
            r#"{"password":"false","token":"[REDACTED]"}"#
        );
    }

    #[test]
    fn redacts_escaped_plain_text_keys_and_stray_closers_around_colon() {
        // #403: decoded \u escapes in plain-text quoted keys, keeping non-secret keys and flags intact.
        assert_eq!(
            redact_secrets(r#"D/app: "\u0070assword": "hunter1" ok"#),
            r#"D/app: "\u0070assword": "[REDACTED]" ok"#
        );
        assert_eq!(
            redact_secrets(r#"D/app: "a": "\u0070assword": "hunter2" "\u0075ser": "alice""#),
            r#"D/app: "a": "\u0070assword": "[REDACTED]" "\u0075ser": "alice""#
        );
        assert_eq!(
            redact_secrets(r#"D/app: "\u0070assword": "false" "\u0070assword\ud800": 42"#),
            r#"D/app: "\u0070assword": "false" "\u0070assword\ud800": "[REDACTED]""#
        );
        // #405: stray closers between key and colon or between colon and value.
        assert_eq!(
            redact_secrets(r#"{"a":1 "password"]: "hunter21"} ok"#),
            r#"{"a":1 "password"]: "[REDACTED]"} ok"#
        );
        assert_eq!(
            redact_secrets(r#"{"api_keytoken": }"hunter2"}"#),
            r#"{"api_keytoken": }"[REDACTED]"}"#
        );
        // Unmatched leading quote must not hide a following secret pair.
        assert_eq!(
            redact_secrets(r#"D/app: unexpected " before "password": "hunter3""#),
            r#"D/app: unexpected " before "password": "[REDACTED]""#
        );
        assert_eq!(
            redact_secrets(r#"D/app: unexpected " before "\u0070assword": "hunter4""#),
            r#"D/app: unexpected " before "\u0070assword": "[REDACTED]""#
        );
        // Unicode whitespace around colon stays covered.
        assert_eq!(
            redact_secrets("D/app: \"password\"\u{00a0}:\u{00a0}\"hunter5\""),
            "D/app: \"password\"\u{00a0}:\u{00a0}\"[REDACTED]\""
        );
        // Unterminated escaped-quote run stays linear time.
        let escaped_run = format!("\"{}", "\\\"".repeat(8_000));
        assert_eq!(redact_secrets(&escaped_run), escaped_run);
        // Escaped or raw newline in unfinished value redacts current secret AND next line's secret,
        // while multiline quoted values without a next-line key still redact completely.
        let escaped_nl = "D/app: \"password\": \"unfinished\\\n\"token\": \"SAMPLE\"";
        let redacted_escaped_nl = redact_secrets(escaped_nl);
        assert!(!redacted_escaped_nl.contains("unfinished"));
        assert!(!redacted_escaped_nl.contains("SAMPLE"));
        let raw_lf = "\"password\": \"unfinished\n\"token\": \"SAMPLE\"";
        let redacted_lf = redact_secrets(raw_lf);
        assert!(!redacted_lf.contains("unfinished"));
        assert!(!redacted_lf.contains("SAMPLE"));
        let raw_cr = "\"password\": \"unfinished\r\"token\": \"SAMPLE\"";
        let redacted_cr = redact_secrets(raw_cr);
        assert!(!redacted_cr.contains("unfinished"));
        assert!(!redacted_cr.contains("SAMPLE"));
        let multiline_cr = "\"password\": \"part1\rpart2\"";
        let redacted_ml_cr = redact_secrets(multiline_cr);
        assert!(!redacted_ml_cr.contains("part1") && !redacted_ml_cr.contains("part2"));
        let multiline_lf = "\"password\": \"part1\npart2\"";
        let redacted_ml_lf = redact_secrets(multiline_lf);
        assert!(!redacted_ml_lf.contains("part1") && !redacted_ml_lf.contains("part2"));
        // Escaped and mixed quote delimiters redact numeric and quoted values even after an unmatched quote.
        assert_eq!(
            redact_secrets(r#"D/app: \"password\": 123456789"#),
            r#"D/app: \"password\": "[REDACTED]""#
        );
        assert!(!redact_secrets(r#"D/app: \"password": 123456789"#).contains("123456789"));
        assert!(!redact_secrets(r#"D/app: "password\": 123456789"#).contains("123456789"));
        assert!(
            !redact_secrets(r#"D/app: "started \"password\": 123456789"#).contains("123456789")
        );
        assert!(!redact_secrets(r#"D/app: "started \"password\": "SAMPLE""#).contains("SAMPLE"));
        // Escaped string values containing encoded inner quotes redact the whole credential.
        let inner_escaped = r#"D/app: \"\u0070assword\": \"abc\\\"REST_SECRET\""#;
        let redacted_inner = redact_secrets(inner_escaped);
        assert!(!redacted_inner.contains("abc") && !redacted_inner.contains("REST_SECRET"));
    }

    #[test]
    fn recognizes_image_magic() {
        assert_eq!(
            image_type(b"\x89PNG\r\n\x1a\nrest"),
            Some(("image/png", "png"))
        );
        assert_eq!(
            image_type(b"\xff\xd8\xffwithout-eoi"),
            Some(("image/jpeg", "jpg"))
        );
        assert_eq!(image_type(b"suffix.png"), None);
    }
}
