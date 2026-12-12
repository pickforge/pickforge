//! Just enough end-to-end coverage to pin output rendering and exit mapping.

use std::path::{Path, PathBuf};
use std::process::Command as ProcessCommand;

use assert_cmd::Command;
use tempfile::TempDir;

const FLUTTER_PUBSPEC: &str = "name: demo_app\ndependencies:\n  flutter:\n    sdk: flutter\n";

fn fake_bin(root: &Path, tools: &[&str]) -> PathBuf {
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for tool in tools {
        #[cfg(windows)]
        {
            let path = bin.join(format!("{tool}.EXE"));
            std::fs::copy(std::env::current_exe().unwrap(), path).unwrap();
        }
        #[cfg(not(windows))]
        {
            let path = bin.join(tool);
            std::fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
    }
    bin
}

/// A `pickforge` invocation with an isolated PATH and state root, so the test
/// never sees the developer's tools or home directory.
fn pickforge(root: &Path, tools: &[&str]) -> Command {
    let mut command = Command::cargo_bin("pickforge").unwrap();
    command
        .env_clear()
        .env("PATH", fake_bin(root, tools))
        .env("HOME", root.join("home"))
        .env("USERPROFILE", root.join("home"))
        .env("PICKFORGE_HOME", root.join("state"));
    #[cfg(windows)]
    command.env("PATHEXT", ".EXE");
    command
}

fn flutter_project(root: &Path) -> PathBuf {
    let project_dir = root.join("app");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::write(project_dir.join("pubspec.yaml"), FLUTTER_PUBSPEC).unwrap();
    project_dir
}

fn git(project: &Path, args: &[&str]) -> Vec<u8> {
    let output = ProcessCommand::new("git")
        .args(args)
        .current_dir(project)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?} failed: {output:?}");
    output.stdout
}

fn snapshot_without_git(root: &Path) -> Vec<(PathBuf, Option<Vec<u8>>)> {
    fn visit(root: &Path, path: &Path, entries: &mut Vec<(PathBuf, Option<Vec<u8>>)>) {
        let mut children = std::fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        children.sort();
        for child in children {
            if child.file_name().is_some_and(|name| name == ".git") {
                continue;
            }
            let relative = child.strip_prefix(root).unwrap().to_path_buf();
            if child.is_dir() {
                entries.push((relative, None));
                visit(root, &child, entries);
            } else {
                entries.push((relative, Some(std::fs::read(&child).unwrap())));
            }
        }
    }

    let mut entries = Vec::new();
    visit(root, root, &mut entries);
    entries
}

#[test]
fn a_ready_project_prints_a_text_report_and_exits_zero() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());

    let output = pickforge(temp.path(), &["flutter", "dart", "claude"])
        .args(["doctor", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();

    let stdout = String::from_utf8(output.get_output().stdout.clone()).unwrap();
    assert!(stdout.contains("framework: flutter"), "{stdout}");
    assert!(stdout.contains("state dir: "), "{stdout}");
    assert!(stdout.contains("[PASS] tool.flutter"), "{stdout}");
    assert!(stdout.contains("[WARN] harness.codex"), "{stdout}");
    assert!(stdout.trim_end().ends_with("ready: yes"), "{stdout}");
    assert!(!stdout.contains('\u{1b}'), "output must be color-free");
    assert!(!temp.path().join("state").exists());
}

#[test]
fn a_project_with_no_toolchain_exits_one_and_reports_not_ready() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());

    let output = pickforge(temp.path(), &[])
        .args(["doctor", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .code(1);

    let stdout = String::from_utf8(output.get_output().stdout.clone()).unwrap();
    assert!(stdout.trim_end().ends_with("ready: no"), "{stdout}");
}

#[test]
fn a_missing_project_directory_exits_one_without_panicking() {
    let temp = TempDir::new().unwrap();

    let output = pickforge(temp.path(), &["flutter", "dart", "claude"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(temp.path().join("nope"))
        .assert()
        .code(1);

    let value: serde_json::Value = serde_json::from_slice(&output.get_output().stdout).unwrap();
    assert_eq!(value["ready"], false);
    assert_eq!(value["checks"][0]["status"], "fail");
    let stderr = String::from_utf8(output.get_output().stderr.clone()).unwrap();
    assert!(!stderr.contains("panicked"), "{stderr}");
}

#[test]
fn the_current_directory_is_the_default_project() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());

    pickforge(temp.path(), &["flutter", "dart", "claude"])
        .current_dir(&project_dir)
        .arg("doctor")
        .assert()
        .success();
}

#[test]
fn init_dry_run_preserves_clean_and_dirty_git_trees_byte_for_byte() {
    for dirty in [false, true] {
        let temp = TempDir::new().unwrap();
        let project_dir = flutter_project(temp.path());
        git(&project_dir, &["init", "--quiet"]);
        git(&project_dir, &["add", "pubspec.yaml"]);
        git(
            &project_dir,
            &[
                "-c",
                "user.name=Pickforge Test",
                "-c",
                "user.email=test@invalid.example",
                "commit",
                "--quiet",
                "-m",
                "fixture",
            ],
        );
        if dirty {
            std::fs::write(project_dir.join("dirty.txt"), "user work\n").unwrap();
        }
        let mut command = pickforge(temp.path(), &["dart"]);
        let status_before = git(&project_dir, &["status", "--porcelain=v1"]);
        let tree_before = snapshot_without_git(temp.path());
        let output = command
            .args(["init", "--dry-run", "--json", "--project-dir"])
            .arg(&project_dir)
            .assert()
            .success();
        let value: serde_json::Value = serde_json::from_slice(&output.get_output().stdout).unwrap();
        assert_eq!(value["plan"]["schemaVersion"], 1);
        assert!(value.get("outcome").is_none());
        assert_eq!(
            git(&project_dir, &["status", "--porcelain=v1"]),
            status_before
        );
        assert_eq!(snapshot_without_git(temp.path()), tree_before);
        assert!(!temp.path().join("state").exists());
    }
}

#[test]
fn init_apply_and_noop_use_success_exit_codes_and_leave_dirty_project_untouched() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    git(&project_dir, &["init", "--quiet"]);
    git(&project_dir, &["add", "pubspec.yaml"]);
    git(
        &project_dir,
        &[
            "-c",
            "user.name=Pickforge Test",
            "-c",
            "user.email=test@invalid.example",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        ],
    );
    std::fs::write(project_dir.join("dirty.txt"), "user work\n").unwrap();
    let status_before = git(&project_dir, &["status", "--porcelain=v1"]);
    let tree_before = snapshot_without_git(&project_dir);
    for _ in 0..2 {
        pickforge(temp.path(), &["dart"])
            .args(["init", "--project-dir"])
            .arg(&project_dir)
            .assert()
            .success();
    }
    assert_eq!(
        git(&project_dir, &["status", "--porcelain=v1"]),
        status_before
    );
    assert_eq!(snapshot_without_git(&project_dir), tree_before);
}

#[test]
fn init_success_and_noop_output_contracts_are_stable() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    let first = pickforge(temp.path(), &["dart"])
        .args(["init", "--json", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let first: serde_json::Value = serde_json::from_slice(&first.get_output().stdout).unwrap();
    assert_eq!(first["plan"]["schemaVersion"], 1);
    assert_eq!(first["plan"]["pack"]["name"], "pickforge-flutter");
    assert_eq!(first["plan"]["actions"][0]["action"], "create");
    assert_eq!(first["outcome"]["outcome"], "success");
    assert_eq!(first["outcome"]["changed"], true);

    let second = pickforge(temp.path(), &["dart"])
        .args(["init", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let stdout = String::from_utf8(second.get_output().stdout.clone()).unwrap();
    assert!(stdout.contains("[UNCHANGED]"), "{stdout}");
    assert!(stdout.contains("outcome: no-op"), "{stdout}");
    assert!(stdout.contains("changed: no"), "{stdout}");
}

#[cfg(unix)]
#[test]
fn init_human_output_escapes_path_control_characters() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    let unsafe_state = temp.path().join("state\nunsafe");
    let output = pickforge(temp.path(), &["dart"])
        .env("PICKFORGE_HOME", &unsafe_state)
        .args(["init", "--dry-run", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let stdout = String::from_utf8(output.get_output().stdout.clone()).unwrap();
    assert!(stdout.contains("state\\nunsafe"), "{stdout:?}");
    assert!(!stdout.contains(&unsafe_state.to_string_lossy().into_owned()));
}

#[test]
fn init_is_the_flutter_integration_by_default_and_requires_dart() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    let help = pickforge(temp.path(), &[])
        .args(["init", "--help"])
        .assert()
        .success();
    let help_text = String::from_utf8_lossy(&help.get_output().stdout).into_owned();
    assert!(
        !help_text.contains("mobile-integration-alpha"),
        "{help_text}"
    );
    assert!(
        help_text.contains("Pickforge integration") && help_text.contains("--pack"),
        "{help_text}"
    );

    // No `dart` on PATH: the Flutter pack is required, so init refuses before
    // writing anything. (`fake_bin` accumulates tools under the same root, so
    // this check runs before the fake `dart` is created below.)
    let missing = pickforge(temp.path(), &[])
        .args(["init", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .code(1);
    assert!(String::from_utf8_lossy(&missing.get_output().stdout).contains("requires dart on PATH"));
    assert!(!temp.path().join("state").exists());
    assert!(!temp.path().join("home").exists());

    let dry_run = pickforge(temp.path(), &["dart"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let value: serde_json::Value = serde_json::from_slice(&dry_run.get_output().stdout).unwrap();
    assert_eq!(value["plan"]["pack"]["name"], "pickforge-flutter");
    assert_eq!(value["plan"]["pack"]["version"], 2);
    assert!(!temp.path().join("state").exists());
}

#[cfg(unix)]
#[test]
fn init_never_executes_dart_and_keeps_the_project_clean() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    git(&project_dir, &["init", "--quiet"]);
    git(&project_dir, &["add", "pubspec.yaml"]);
    git(
        &project_dir,
        &[
            "-c",
            "user.name=Pickforge Test",
            "-c",
            "user.email=test@invalid.example",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        ],
    );
    let status_before = git(&project_dir, &["status", "--porcelain=v1"]);
    let tree_before = snapshot_without_git(&project_dir);
    let marker = temp.path().join("dart-ran");
    let bin = fake_bin(temp.path(), &["dart"]);
    let dart = bin.join("dart");
    std::fs::write(&dart, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();

    let output = pickforge(temp.path(), &[])
        .env("PATH", bin)
        .args(["init", "--harness", "codex", "--json", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    assert!(!marker.exists());
    let value: serde_json::Value = serde_json::from_slice(&output.get_output().stdout).unwrap();
    assert_eq!(value["plan"]["pack"]["name"], "pickforge-flutter");
    assert_eq!(value["plan"]["harnesses"], serde_json::json!(["codex"]));
    assert_eq!(value["plan"]["actions"].as_array().unwrap().len(), 3);
    assert!(temp.path().join("home/.codex/config.toml").is_file());
    assert!(temp
        .path()
        .join("home/.agents/skills/pickforge-flutter/SKILL.md")
        .is_file());
    assert!(!temp.path().join("home/.claude.json").exists());
    assert!(!temp.path().join("home/.claude/skills").exists());
    assert!(!temp.path().join("home/.config/mcp/mcp.json").exists());
    assert_eq!(
        git(&project_dir, &["status", "--porcelain=v1"]),
        status_before
    );
    assert_eq!(snapshot_without_git(&project_dir), tree_before);
}

#[test]
fn init_precondition_failure_exits_one_without_writing() {
    let temp = TempDir::new().unwrap();
    pickforge(temp.path(), &[])
        .args(["init", "--json", "--project-dir"])
        .arg(temp.path().join("missing"))
        .assert()
        .code(1);
    let human = pickforge(temp.path(), &[])
        .args(["init", "--project-dir"])
        .arg(temp.path().join("mïssing\npath"))
        .assert()
        .code(1);
    let stdout = String::from_utf8(human.get_output().stdout.clone()).unwrap();
    assert!(stdout.contains("mïssing\\npath"), "{stdout:?}");
    assert!(!stdout.contains("\\u{ef}"), "{stdout:?}");
    assert!(!temp.path().join("state").exists());
}

#[test]
fn evidence_record_supports_stdin_path_human_json_and_errors() {
    let temp = TempDir::new().unwrap();
    let project_dir = flutter_project(temp.path());
    git(&project_dir, &["init", "--quiet"]);
    git(&project_dir, &["add", "pubspec.yaml"]);
    git(
        &project_dir,
        &[
            "-c",
            "user.name=Pickforge Test",
            "-c",
            "user.email=test@invalid.example",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        ],
    );
    let status_before = git(&project_dir, &["status", "--porcelain=v1"]);
    let project_before = snapshot_without_git(&project_dir);
    let input = serde_json::json!({"schemaVersion":1,"scenario":"Smoke","outcome":"passed","before":{"summary":"Before","observations":[],"artifacts":[]},"after":{"summary":"After","observations":[],"artifacts":[]},"sourceChanges":[],"checks":[],"limitations":[]}).to_string();
    let missing_receipt = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--project-dir"])
        .arg(&project_dir)
        .write_stdin(input.as_bytes())
        .assert()
        .code(1);
    let stderr = String::from_utf8_lossy(&missing_receipt.get_output().stderr);
    let expected_receipt = temp.path().join("state").join("projects");
    assert!(
        stderr.contains(&expected_receipt.to_string_lossy().into_owned())
            && stderr.contains("project.json"),
        "{stderr}"
    );
    assert!(stderr.contains("run `pickforge init`"), "{stderr}");
    assert!(!stderr.contains("mobile-integration-alpha"), "{stderr}");

    pickforge(temp.path(), &["dart"])
        .args(["init", "--harness", "codex", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let missing_input = temp.path().join("missing-input.json");
    let input_error = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--input"])
        .arg(&missing_input)
        .arg("--project-dir")
        .arg(&project_dir)
        .assert()
        .code(1);
    let stderr = String::from_utf8_lossy(&input_error.get_output().stderr);
    assert!(
        stderr.contains(&missing_input.to_string_lossy().into_owned()),
        "{stderr}"
    );
    assert!(stderr.contains("verify or fix `--input`"), "{stderr}");
    assert!(!stderr.contains("pickforge init"), "{stderr}");

    let human = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--project-dir"])
        .arg(&project_dir)
        .write_stdin(input.as_bytes())
        .assert()
        .success();
    let stdout = String::from_utf8_lossy(&human.get_output().stdout);
    assert!(stdout.contains("recorded Flutter evidence run"), "{stdout}");
    assert!(
        stdout.contains("evidence:") && stdout.contains("report:"),
        "{stdout}"
    );

    let input_path = temp.path().join("input.json");
    std::fs::write(&input_path, input).unwrap();
    let json = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--json", "--input"])
        .arg(&input_path)
        .arg("--project-dir")
        .arg(&project_dir)
        .assert()
        .success();
    let value: serde_json::Value = serde_json::from_slice(&json.get_output().stdout).unwrap();
    // A v1 input still records; the document it produces carries the current version.
    assert_eq!(value["schemaVersion"], 4);
    assert_eq!(value["changed"], true);
    assert!(value["evidencePath"]
        .as_str()
        .unwrap()
        .ends_with("evidence.json"));

    let error = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--json", "--project-dir"])
        .arg(&project_dir)
        .write_stdin("{}")
        .assert()
        .code(1);
    let value: serde_json::Value = serde_json::from_slice(&error.get_output().stdout).unwrap();
    assert_eq!(value["schemaVersion"], 4);
    assert!(value["error"]
        .as_str()
        .unwrap()
        .contains("invalid evidence input"));
    assert_eq!(
        git(&project_dir, &["status", "--porcelain=v1"]),
        status_before
    );
    assert_eq!(snapshot_without_git(&project_dir), project_before);
}

fn android_project(root: &Path, name: &str) -> PathBuf {
    let dir = root.join(name);
    std::fs::create_dir_all(dir.join("app/src/main")).unwrap();
    std::fs::write(
        dir.join("settings.gradle.kts"),
        "rootProject.name = \"Demo\"\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("app/src/main/AndroidManifest.xml"),
        "<manifest package=\"com.example.demo\"/>\n",
    )
    .unwrap();
    dir
}

#[test]
fn non_flutter_apk_and_react_native_projects_use_base_pack_and_record_evidence() {
    let temp = TempDir::new().unwrap();
    let rn_project = temp.path().join("rn-app");
    std::fs::create_dir_all(rn_project.join("android/app/src/main")).unwrap();
    std::fs::write(rn_project.join("package.json"), "{\"name\":\"rn-app\"}\n").unwrap();
    std::fs::write(
        rn_project.join("android/settings.gradle"),
        "rootProject.name='rn'\n",
    )
    .unwrap();
    std::fs::write(
        rn_project.join("android/app/src/main/AndroidManifest.xml"),
        "<manifest package=\"com.example.rn\"/>\n",
    )
    .unwrap();

    // Cautious detection must NOT misclassify React Native's android/ subfolder as native Android.
    let init = pickforge(temp.path(), &[])
        .args(["init", "--json", "--project-dir"])
        .arg(&rn_project)
        .assert()
        .success();
    let init_json: serde_json::Value = serde_json::from_slice(&init.get_output().stdout).unwrap();
    assert_eq!(init_json["plan"]["pack"]["name"], "pickforge-base");
    assert_eq!(init_json["outcome"]["outcome"], "success");

    // Doctor without --pack ALSO selects base automatically (matching init).
    let auto_doc = pickforge(temp.path(), &["claude"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&rn_project)
        .assert()
        .success();
    let auto_doc_json: serde_json::Value =
        serde_json::from_slice(&auto_doc.get_output().stdout).unwrap();
    assert_eq!(auto_doc_json["ready"], true);
    assert_eq!(auto_doc_json["project"]["framework"], "base");

    // Doctor with --pack base succeeds when at least one harness is present.
    let doc = pickforge(temp.path(), &["claude"])
        .args(["doctor", "--pack", "base", "--json", "--project-dir"])
        .arg(&rn_project)
        .assert()
        .success();
    let doc_json: serde_json::Value = serde_json::from_slice(&doc.get_output().stdout).unwrap();
    assert_eq!(doc_json["ready"], true);
    assert_eq!(doc_json["project"]["framework"], "base");

    // Evidence recording works without Flutter.
    let input = serde_json::json!({
        "schemaVersion": 4,
        "scenario": "APK launch check",
        "outcome": "passed",
        "before": {"summary": "Cold start", "observations": [], "artifacts": []},
        "after": {"summary": "Home screen visible", "observations": [], "artifacts": []},
        "sourceChanges": [],
        "checks": [],
        "limitations": []
    })
    .to_string();
    let rec = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--json", "--project-dir"])
        .arg(&rn_project)
        .write_stdin(input.as_bytes())
        .assert()
        .success();
    let rec_json: serde_json::Value = serde_json::from_slice(&rec.get_output().stdout).unwrap();
    assert!(rec_json["runId"].as_str().unwrap().ends_with("-base"));
    let report = std::fs::read_to_string(rec_json["reportPath"].as_str().unwrap()).unwrap();
    assert!(report.starts_with("# Pickforge evidence: APK launch check\n"));
}

#[test]
fn native_android_pack_detects_requires_android_cli_installs_skill_and_records_evidence() {
    let temp = TempDir::new().unwrap();
    let project_dir = android_project(temp.path(), "native-android");

    // Missing `android` CLI gives an actionable diagnostic and writes nothing.
    let missing = pickforge(temp.path(), &[])
        .args(["init", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .code(1);
    let missing_out = String::from_utf8_lossy(&missing.get_output().stdout);
    assert!(
        missing_out.contains("requires android on PATH")
            && missing_out.contains("Android CLI")
            && missing_out.contains("pickforge doctor"),
        "{missing_out}"
    );
    assert!(!temp.path().join("state").exists());

    // Doctor reports android framework and checks android + adb.
    let doc = pickforge(temp.path(), &["android", "adb", "codex"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let doc_json: serde_json::Value = serde_json::from_slice(&doc.get_output().stdout).unwrap();
    assert_eq!(doc_json["ready"], true);
    assert_eq!(doc_json["project"]["framework"], "android");

    // Init installs pickforge-android skill and receipt without creating MCP server configs.
    let init = pickforge(temp.path(), &["android"])
        .args(["init", "--harness", "codex", "--json", "--project-dir"])
        .arg(&project_dir)
        .assert()
        .success();
    let init_json: serde_json::Value = serde_json::from_slice(&init.get_output().stdout).unwrap();
    assert_eq!(init_json["plan"]["pack"]["name"], "pickforge-android");
    assert_eq!(init_json["plan"]["actions"].as_array().unwrap().len(), 2);
    assert!(temp
        .path()
        .join("home/.agents/skills/pickforge-android/SKILL.md")
        .is_file());
    assert!(!temp.path().join("home/.codex/config.toml").exists());

    // Evidence recording works for pickforge-android.
    let input = serde_json::json!({
        "schemaVersion": 4,
        "scenario": "Native Android settings toggle",
        "outcome": "passed",
        "before": {"summary": "Off", "observations": [], "artifacts": []},
        "after": {"summary": "On", "observations": [], "artifacts": []},
        "sourceChanges": [],
        "checks": [],
        "limitations": []
    })
    .to_string();
    let rec = pickforge(temp.path(), &[])
        .args(["evidence", "record", "--project-dir"])
        .arg(&project_dir)
        .write_stdin(input.as_bytes())
        .assert()
        .success();
    let rec_out = String::from_utf8_lossy(&rec.get_output().stdout);
    assert!(
        rec_out.contains("recorded Android evidence run"),
        "{rec_out}"
    );
    assert!(rec_out.contains("-android"), "{rec_out}");
}

#[test]
fn monorepo_and_hybrid_projects_require_explicit_pack_while_flutter_android_subdir_stays_flutter() {
    let temp = TempDir::new().unwrap();

    // 1. Standard Flutter repo with android/ subdir detects uniquely as flutter.
    let flutter_with_android = flutter_project(temp.path());
    std::fs::create_dir_all(flutter_with_android.join("android/app/src/main")).unwrap();
    std::fs::write(
        flutter_with_android.join("android/settings.gradle"),
        "include ':app'\n",
    )
    .unwrap();
    std::fs::write(
        flutter_with_android.join("android/app/src/main/AndroidManifest.xml"),
        "<manifest package=\"com.example.flutter\"/>\n",
    )
    .unwrap();
    let fl = pickforge(temp.path(), &["dart"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&flutter_with_android)
        .assert()
        .success();
    let fl_json: serde_json::Value = serde_json::from_slice(&fl.get_output().stdout).unwrap();
    assert_eq!(fl_json["plan"]["pack"]["name"], "pickforge-flutter");

    // 2. Monorepo root with both flutter-app/ and android-app/ (even with a
    // plain Dart workspace pubspec.yaml) directs users to --project-dir or
    // --pack base rather than offering --pack flutter at the workspace root.
    let mono = temp.path().join("monorepo");
    std::fs::create_dir_all(mono.join("flutter-app")).unwrap();
    std::fs::write(
        mono.join("pubspec.yaml"),
        "name: workspace_root\nenvironment:\n  sdk: ^3.5.0\n",
    )
    .unwrap();
    std::fs::write(mono.join("flutter-app/pubspec.yaml"), FLUTTER_PUBSPEC).unwrap();
    android_project(&mono, "android-app");

    let amb = pickforge(temp.path(), &["dart", "android"])
        .args(["init", "--project-dir"])
        .arg(&mono)
        .assert()
        .code(1);
    let amb_out = String::from_utf8_lossy(&amb.get_output().stdout);
    assert!(
        amb_out.contains("multiple frameworks detected in child directories")
            && amb_out.contains("--project-dir")
            && amb_out.contains("--pack base")
            && !amb_out.contains("--pack <flutter|android|base>"),
        "{amb_out}"
    );
    assert!(!temp.path().join("state").exists());

    // Explicit --pack base resolves the monorepo root cleanly, and pointing
    // --project-dir at flutter-app/ resolves the Flutter pack cleanly.
    let explicit = pickforge(temp.path(), &["claude"])
        .args([
            "init",
            "--dry-run",
            "--pack",
            "base",
            "--json",
            "--project-dir",
        ])
        .arg(&mono)
        .assert()
        .success();
    let explicit_json: serde_json::Value =
        serde_json::from_slice(&explicit.get_output().stdout).unwrap();
    assert_eq!(explicit_json["plan"]["pack"]["name"], "pickforge-base");

    let child_flutter = pickforge(temp.path(), &["dart"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(mono.join("flutter-app"))
        .assert()
        .success();
    let child_flutter_json: serde_json::Value =
        serde_json::from_slice(&child_flutter.get_output().stdout).unwrap();
    assert_eq!(
        child_flutter_json["plan"]["pack"]["name"],
        "pickforge-flutter"
    );

    // 3. A standalone plain Dart pubspec.yaml without Flutter selects base.
    let plain_dart = temp.path().join("plain-dart");
    std::fs::create_dir_all(&plain_dart).unwrap();
    std::fs::write(
        plain_dart.join("pubspec.yaml"),
        "name: plain_dart\ndependencies:\n  http: ^1.0.0\n",
    )
    .unwrap();
    let dart_init = pickforge(temp.path(), &["claude"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&plain_dart)
        .assert()
        .success();
    let dart_init_json: serde_json::Value =
        serde_json::from_slice(&dart_init.get_output().stdout).unwrap();
    assert_eq!(dart_init_json["plan"]["pack"]["name"], "pickforge-base");

    // 3b. A JVM-only Gradle project with commented-out or string-literal Android
    // plugin mentions selects base.
    let jvm_gradle = temp.path().join("jvm-gradle");
    std::fs::create_dir_all(&jvm_gradle).unwrap();
    std::fs::write(
        jvm_gradle.join("settings.gradle.kts"),
        "rootProject.name = \"jvm\"\n",
    )
    .unwrap();
    std::fs::write(
        jvm_gradle.join("build.gradle.kts"),
        "// Removed com.android.application\n/* /* nested */ id(\"com.android.library\") */\nplugins { id(\"java\"); id(\"com.android.${\"custom.\"}application\") }\napply(plugin = \"com.android.application\" + \".custom\")\nval example = \"id 'com.android.application'\"\nval rawDoc = \"\"\"id(\"com.android.application\")\"\"\"\n",
    )
    .unwrap();
    let jvm_init = pickforge(temp.path(), &["claude"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&jvm_gradle)
        .assert()
        .success();
    let jvm_init_json: serde_json::Value =
        serde_json::from_slice(&jvm_init.get_output().stdout).unwrap();
    assert_eq!(jvm_init_json["plan"]["pack"]["name"], "pickforge-base");

    // 3c. Groovy slashy strings stay base, while Groovy non-nested block comments
    // and numeric division still allow following Android library plugins to detect android.
    let groovy_jvm = temp.path().join("groovy-jvm");
    std::fs::create_dir_all(&groovy_jvm).unwrap();
    std::fs::write(
        groovy_jvm.join("settings.gradle"),
        "rootProject.name = 'jvm'\n",
    )
    .unwrap();
    std::fs::write(
        groovy_jvm.join("build.gradle"),
        "plugins { id 'java' }\ndef example = /id 'com.android.application'/\ndef interp = \"${\"apply plugin: 'com.android.library'\"}\"\ndef slashyInterp = \"${/} \" apply plugin: 'com.android.library'/}\"\n",
    )
    .unwrap();
    let groovy_jvm_init = pickforge(temp.path(), &["claude"])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&groovy_jvm)
        .assert()
        .success();
    let groovy_jvm_json: serde_json::Value =
        serde_json::from_slice(&groovy_jvm_init.get_output().stdout).unwrap();
    assert_eq!(groovy_jvm_json["plan"]["pack"]["name"], "pickforge-base");

    let groovy_android = temp.path().join("groovy-android");
    std::fs::create_dir_all(&groovy_android).unwrap();
    std::fs::write(
        groovy_android.join("settings.gradle"),
        "rootProject.name = 'lib'\n",
    )
    .unwrap();
    std::fs::write(
        groovy_android.join("build.gradle"),
        "/* To start a block comment, type /* here. */\ndef ratio = 4 / 2\ndef next = café++ / 2\napply plugin: 'com.android.library'\n",
    )
    .unwrap();
    let groovy_android_doc = pickforge(temp.path(), &["android", "adb", "claude"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&groovy_android)
        .assert()
        .success();
    let groovy_android_json: serde_json::Value =
        serde_json::from_slice(&groovy_android_doc.get_output().stdout).unwrap();
    assert_eq!(groovy_android_json["project"]["framework"], "android");

    let kts_trailing = temp.path().join("kts-trailing-comma");
    std::fs::create_dir_all(&kts_trailing).unwrap();
    std::fs::write(
        kts_trailing.join("settings.gradle.kts"),
        "rootProject.name = \"app\"\n",
    )
    .unwrap();
    std::fs::write(
        kts_trailing.join("build.gradle.kts"),
        "plugins { id(\"com.android.application\",) }\n",
    )
    .unwrap();
    let kts_trailing_doc = pickforge(temp.path(), &["android", "adb", "claude"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&kts_trailing)
        .assert()
        .success();
    let kts_trailing_json: serde_json::Value =
        serde_json::from_slice(&kts_trailing_doc.get_output().stdout).unwrap();
    assert_eq!(kts_trailing_json["project"]["framework"], "android");

    // 4. Hybrid root with both pubspec.yaml and root Gradle Android asks for --pack.
    let hybrid = android_project(temp.path(), "hybrid");
    std::fs::write(hybrid.join("pubspec.yaml"), FLUTTER_PUBSPEC).unwrap();
    let hybrid_amb = pickforge(temp.path(), &["dart", "android"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&hybrid)
        .assert()
        .code(1);
    let hybrid_json: serde_json::Value =
        serde_json::from_slice(&hybrid_amb.get_output().stdout).unwrap();
    assert_eq!(hybrid_json["ready"], false);
    assert!(hybrid_json["checks"][1]["summary"]
        .as_str()
        .unwrap()
        .contains("multiple frameworks detected at project root"));
    assert!(hybrid_json["checks"][1]["remediation"]
        .as_str()
        .unwrap()
        .contains("--pack <flutter|android|base>"));
}

#[cfg(unix)]
#[test]
fn android_detection_does_not_block_on_named_pipe_gradle_file() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::time::Duration;

    let temp = TempDir::new().unwrap();
    let dir = temp.path().join("fifo-gradle");
    std::fs::create_dir_all(dir.join("app")).unwrap();
    std::fs::write(dir.join("settings.gradle"), "include ':app'\n").unwrap();
    let fifo = dir.join("app/build.gradle");
    let c_path = CString::new(fifo.as_os_str().as_bytes()).unwrap();
    let rc = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
    assert_eq!(rc, 0, "mkfifo failed");

    let out = pickforge(temp.path(), &[])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&dir)
        .timeout(Duration::from_secs(5))
        .assert()
        .success();
    let json: serde_json::Value = serde_json::from_slice(&out.get_output().stdout).unwrap();
    assert_eq!(json["plan"]["pack"]["name"], "pickforge-base");

    // A FIFO at `child/pubspec.yaml` must not block `init --dry-run` or `doctor`.
    let pubspec_fifo_dir = temp.path().join("fifo-child-pubspec");
    std::fs::create_dir_all(pubspec_fifo_dir.join("child")).unwrap();
    let child_pubspec = pubspec_fifo_dir.join("child/pubspec.yaml");
    let c_pubspec = CString::new(child_pubspec.as_os_str().as_bytes()).unwrap();
    let rc_pubspec = unsafe { libc::mkfifo(c_pubspec.as_ptr(), 0o600) };
    assert_eq!(rc_pubspec, 0, "mkfifo child/pubspec.yaml failed");

    let init_child = pickforge(temp.path(), &[])
        .args(["init", "--dry-run", "--json", "--project-dir"])
        .arg(&pubspec_fifo_dir)
        .timeout(Duration::from_secs(5))
        .assert()
        .success();
    let init_child_json: serde_json::Value =
        serde_json::from_slice(&init_child.get_output().stdout).unwrap();
    assert_eq!(init_child_json["plan"]["pack"]["name"], "pickforge-base");

    let doc_child = pickforge(temp.path(), &["claude"])
        .args(["doctor", "--json", "--project-dir"])
        .arg(&pubspec_fifo_dir)
        .timeout(Duration::from_secs(5))
        .assert()
        .success();
    let doc_child_json: serde_json::Value =
        serde_json::from_slice(&doc_child.get_output().stdout).unwrap();
    assert_eq!(doc_child_json["ready"], true);
    assert_eq!(doc_child_json["project"]["framework"], "base");
}
