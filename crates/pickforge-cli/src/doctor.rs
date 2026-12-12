//! The `doctor` diagnostics: does this project directory look ready for the
//! next integration-pack step?
//!
//! Read-only by construction: nothing here writes, creates directories, runs
//! the discovered tools, or touches the network.

use std::path::Path;

use crate::adapters::PackChoice;
use crate::env::Environment;
use crate::project::{
    canonical_project_path, derive_project_id, detect_flutter, detect_project_framework, Framework,
    FrameworkError, ProjectDetection, ProjectIdentityError,
};
use crate::report::{Check, CheckStatus, DoctorReport, ProjectInfo};
use crate::state::{project_state_dir, state_root, StateError, HOME_ENV_VAR};

/// Required build tools per framework, in report order.
const FLUTTER_TOOLS: [&str; 2] = ["flutter", "dart"];
const ANDROID_TOOLS: [&str; 2] = ["android", "adb"];
/// Supported agent harnesses, in report order. At least one must exist.
const HARNESSES: [&str; 3] = ["claude", "codex", "pi"];

/// Diagnose `project_dir` against `env`, returning a fully resolved report.
/// Never panics and never mutates anything.
pub fn diagnose(project_dir: &Path, env: &Environment) -> DoctorReport {
    diagnose_with_pack(project_dir, env, None)
}

/// Diagnose `project_dir` against `env` using an explicit `--pack` choice or
/// cautious framework detection. Never panics and never mutates anything.
pub fn diagnose_with_pack(
    project_dir: &Path,
    env: &Environment,
    explicit_pack: Option<PackChoice>,
) -> DoctorReport {
    let canonical = canonical_project_path(project_dir);
    let project_id = derive_project_id(&canonical);
    let mut checks = Vec::new();

    let metadata = std::fs::metadata(&canonical);
    let is_directory = metadata.as_ref().map(|meta| meta.is_dir()).unwrap_or(false);
    checks.push(directory_check(
        &canonical,
        metadata.as_ref().err(),
        is_directory,
    ));

    let (framework_name, fw_check, required_tools) =
        resolve_framework_check(&canonical, is_directory, explicit_pack);
    checks.push(fw_check);

    for tool in required_tools {
        checks.push(required_tool_check(env, tool));
    }
    let mut found_harnesses = Vec::new();
    for harness in HARNESSES {
        let found = crate::tools::find_on_path(env, harness);
        if found.is_some() {
            found_harnesses.push(harness);
        }
        checks.push(harness_check(harness, found.as_deref()));
    }
    checks.push(harness_aggregate_check(&found_harnesses));

    let root = state_root(env);
    checks.push(state_check(&root, &project_id));

    let state_dir = match (&root, &project_id) {
        (Ok(root), Ok(project_id)) => Some(
            project_state_dir(root, project_id)
                .to_string_lossy()
                .to_string(),
        ),
        _ => None,
    };

    DoctorReport::new(
        ProjectInfo {
            path: canonical.to_string_lossy().to_string(),
            framework: framework_name,
            project_id: project_id.ok(),
            state_dir,
        },
        checks,
    )
}

fn resolve_framework_check(
    canonical: &Path,
    is_directory: bool,
    explicit_pack: Option<PackChoice>,
) -> (Option<String>, Check, &'static [&'static str]) {
    if !is_directory {
        let check = Check::new(
            "project.framework",
            CheckStatus::Fail,
            "no project framework detected",
        )
        .with_detail(format!("{}: directory unavailable", canonical.display()))
        .with_remediation("point --project-dir at an accessible project directory");
        return (None, check, &FLUTTER_TOOLS);
    }
    match explicit_pack {
        Some(PackChoice::Flutter) => match detect_flutter(canonical) {
            Ok(()) => (
                Some("flutter".to_string()),
                Check::new(
                    "project.framework",
                    CheckStatus::Pass,
                    "Flutter project detected (pubspec.yaml declares the Flutter SDK)",
                ),
                &FLUTTER_TOOLS,
            ),
            Err(error) => (None, flutter_error_check(canonical, &error), &FLUTTER_TOOLS),
        },
        Some(PackChoice::Android) => (
            Some("android".to_string()),
            Check::new(
                "project.framework",
                CheckStatus::Pass,
                "native Android pack selected (--pack android)",
            ),
            &ANDROID_TOOLS,
        ),
        Some(PackChoice::Base) => (
            Some("base".to_string()),
            Check::new(
                "project.framework",
                CheckStatus::Pass,
                "framework-neutral base pack selected (--pack base)",
            ),
            &[],
        ),
        None => auto_framework_check(canonical),
    }
}

fn auto_framework_check(canonical: &Path) -> (Option<String>, Check, &'static [&'static str]) {
    match detect_project_framework(canonical) {
        Ok(ProjectDetection::Single(Framework::Flutter)) => (
            Some("flutter".to_string()),
            Check::new(
                "project.framework",
                CheckStatus::Pass,
                "Flutter project detected (pubspec.yaml declares the Flutter SDK)",
            ),
            &FLUTTER_TOOLS,
        ),
        Ok(ProjectDetection::Single(Framework::Android)) => (
            Some("android".to_string()),
            Check::new(
                "project.framework",
                CheckStatus::Pass,
                "Native Android project detected (Gradle + Android manifest/plugin)",
            ),
            &ANDROID_TOOLS,
        ),
        Ok(ProjectDetection::AmbiguousRoot(found)) => {
            let names = found
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            let check = Check::new(
                "project.framework",
                CheckStatus::Fail,
                format!("multiple frameworks detected at project root ({names})"),
            )
            .with_remediation("pass --pack <flutter|android|base>");
            (None, check, &[])
        }
        Ok(ProjectDetection::AmbiguousChildren(found)) => {
            let names = found
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            let check = Check::new(
                "project.framework",
                CheckStatus::Fail,
                format!("multiple frameworks detected in child directories ({names})"),
            )
            .with_remediation(
                "point --project-dir at one app, or pass --pack base at the workspace root",
            );
            (None, check, &[])
        }
        Ok(ProjectDetection::None) => (
            Some("base".to_string()),
            Check::new(
                "project.framework",
                CheckStatus::Pass,
                "framework-neutral base pack selected (no Flutter or native Android markers detected)",
            ),
            &[],
        ),
        Err(error) => (None, flutter_error_check(canonical, &error), &FLUTTER_TOOLS),
    }
}

fn flutter_error_check(canonical: &Path, error: &FrameworkError) -> Check {
    Check::new(
        "project.framework",
        CheckStatus::Fail,
        "no Flutter project detected",
    )
    .with_detail(format!(
        "{}: {error}",
        canonical.join("pubspec.yaml").display()
    ))
    .with_remediation(
        "run this against a Flutter app whose pubspec.yaml has \
         dependencies.flutter.sdk: flutter",
    )
}

fn directory_check(canonical: &Path, error: Option<&std::io::Error>, is_directory: bool) -> Check {
    let display = canonical.display();
    match (error, is_directory) {
        (None, true) => Check::new(
            "project.directory",
            CheckStatus::Pass,
            format!("project directory resolved: {display}"),
        ),
        (None, false) => Check::new(
            "project.directory",
            CheckStatus::Fail,
            format!("project path is not a directory: {display}"),
        )
        .with_remediation("point --project-dir at a project directory"),
        (Some(error), _) => Check::new(
            "project.directory",
            CheckStatus::Fail,
            format!("project directory could not be accessed: {display}"),
        )
        .with_detail(error.to_string())
        .with_remediation("point --project-dir at an accessible project directory"),
    }
}

fn tool_remediation(tool: &str) -> &'static str {
    match tool {
        "flutter" | "dart" => "install the Flutter SDK and put its bin directory on PATH",
        "android" => "install Google's Android CLI (https://developer.android.com/tools/android-cli) and put it on PATH",
        "adb" => "install Android SDK platform-tools and put adb on PATH",
        _ => "install the required tool and put it on PATH",
    }
}

fn required_tool_check(env: &Environment, tool: &str) -> Check {
    match crate::tools::find_on_path(env, tool) {
        Some(path) => Check::new(
            &format!("tool.{tool}"),
            CheckStatus::Pass,
            format!("{tool} found on PATH"),
        )
        .with_detail(path.to_string_lossy().to_string()),
        None => Check::new(
            &format!("tool.{tool}"),
            CheckStatus::Fail,
            format!("{tool} not found on PATH"),
        )
        .with_remediation(tool_remediation(tool)),
    }
}

fn harness_check(harness: &str, found: Option<&Path>) -> Check {
    match found {
        Some(path) => Check::new(
            &format!("harness.{harness}"),
            CheckStatus::Pass,
            format!("{harness} found on PATH"),
        )
        .with_detail(path.to_string_lossy().to_string()),
        None => Check::new(
            &format!("harness.{harness}"),
            CheckStatus::Warning,
            format!("{harness} not found on PATH"),
        )
        .with_remediation(format!("install {harness} to use it as an agent harness")),
    }
}

fn harness_aggregate_check(found: &[&str]) -> Check {
    if found.is_empty() {
        Check::new(
            "harness.available",
            CheckStatus::Fail,
            "no supported agent harness found on PATH",
        )
        .with_detail(format!("looked for: {}", HARNESSES.join(", ")))
        .with_remediation("install at least one of claude, codex, or pi")
    } else {
        Check::new(
            "harness.available",
            CheckStatus::Pass,
            format!("{} agent harness(es) available", found.len()),
        )
        .with_detail(found.join(", "))
    }
}

fn state_check(
    root: &Result<std::path::PathBuf, StateError>,
    project_id: &Result<String, ProjectIdentityError>,
) -> Check {
    match (root, project_id) {
        (_, Err(error)) => Check::new(
            "storage.state",
            CheckStatus::Fail,
            "project state directory could not be resolved",
        )
        .with_detail(error.to_string())
        .with_remediation("move or rename the project to a path that is valid UTF-8"),
        (Ok(root), Ok(project_id)) => Check::new(
            "storage.state",
            CheckStatus::Pass,
            format!(
                "project state directory resolved: {}",
                project_state_dir(root, project_id).display()
            ),
        )
        .with_detail("not created; doctor never writes"),
        (Err(error @ StateError::RelativeOverride(_)), Ok(_)) => Check::new(
            "storage.state",
            CheckStatus::Fail,
            "project state directory could not be resolved",
        )
        .with_detail(error.to_string())
        .with_remediation(format!(
            "set {HOME_ENV_VAR} to an absolute path, or unset it"
        )),
        (Err(error @ StateError::NoHomeDirectory), Ok(_)) => Check::new(
            "storage.state",
            CheckStatus::Fail,
            "project state directory could not be resolved",
        )
        .with_detail(error.to_string())
        .with_remediation(format!("set {HOME_ENV_VAR} to an absolute path")),
    }
}
