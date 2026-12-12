use std::fs::File;
use std::io;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Parser, Subcommand};
use pickforge_cli::adapters::{Harness, PackChoice};
use pickforge_cli::evidence::EVIDENCE_SCHEMA_VERSION;
use pickforge_cli::init::{ApplyState, InitRequest};
use pickforge_cli::{
    apply_init, diagnose_with_pack, plan_init, render, resolve_init_pack, Environment,
};
use serde::Serialize;

#[derive(Parser)]
#[command(
    name = "brontes",
    about = "Pickforge integration and evidence CLI for Linux x86_64 and macOS arm64",
    after_help = "Packs: flutter (Dart MCP + Flutter workflow), android (Google Android CLI + workflow),\n       base (framework-neutral receipt and evidence recording for any APK/project).\nHarnesses: Claude Code, Codex and Pi (pi-mcp-adapter required for MCP packs).\nThe separate pickforge-lab is Linux-only; macOS has no lab support.\nSee https://github.com/pickforge/brontes#support-matrix",
    version,
    disable_help_subcommand = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Diagnose whether a project is ready for Pickforge (read-only).
    Doctor {
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        #[arg(long, value_name = "PACK", value_parser = ["flutter", "android", "base"])]
        pack: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Record one completed evidence run.
    Evidence {
        #[command(subcommand)]
        command: EvidenceCommand,
    },
    /// Plan or apply a Pickforge integration (Flutter, Android, or base) for the selected harnesses.
    Init {
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        #[arg(long, value_name = "PACK", value_parser = ["flutter", "android", "base"])]
        pack: Option<String>,
        #[arg(long, value_name = "HARNESS", value_parser = ["claude-code", "codex", "pi"])]
        harness: Vec<String>,
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        json: bool,
    },
    /// Check for or install the latest signed release.
    Update {
        #[arg(long)]
        check: bool,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum EvidenceCommand {
    /// Validate and record a complete evidence document.
    Record {
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        #[arg(long, value_name = "PATH", default_value = "-")]
        input: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitOutput<'a> {
    plan: &'a pickforge_cli::InitPlanReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<&'a pickforge_cli::ApplyReport>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorOutput<'a> {
    schema_version: u32,
    error: &'a str,
}

fn json_line<T: Serialize>(value: &T) -> String {
    let mut output = serde_json::to_string_pretty(value).expect("CLI reports serialize");
    output.push('\n');
    output
}

fn resolve_project_dir(project_dir: Option<PathBuf>) -> PathBuf {
    project_dir
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn run_doctor_command(project_dir: Option<PathBuf>, pack: Option<String>, json: bool) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let pack = pack.map(|value| value.parse::<PackChoice>().expect("clap validated pack"));
    let report = diagnose_with_pack(&project_dir, &Environment::from_process(), pack);
    print!(
        "{}",
        if json {
            render::render_json(&report)
        } else {
            render::render_text(&report)
        }
    );
    if report.ready {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn read_evidence_input(input: &str) -> Result<Vec<u8>, pickforge_cli::EvidenceError> {
    if input == "-" {
        return pickforge_cli::evidence::read_bounded(io::stdin().lock());
    }
    let io_err = |error: io::Error| {
        pickforge_cli::EvidenceError::Io(format!(
            "could not read evidence input file {input}: {error}; verify or fix `--input`"
        ))
    };
    let file = File::open(input).map_err(io_err)?;
    pickforge_cli::evidence::read_bounded(file).map_err(|error| {
        pickforge_cli::EvidenceError::Io(format!(
            "could not read evidence input file {input}: {error}; verify or fix `--input`"
        ))
    })
}

fn run_evidence_record_command(project_dir: Option<PathBuf>, input: &str, json: bool) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let outcome = read_evidence_input(input).and_then(|bytes| {
        pickforge_cli::record(&project_dir, &Environment::from_process(), &bytes)
    });
    match outcome {
        Ok(result) => {
            if json {
                print!("{}", json_line(&result));
            } else {
                let kind = if result.run_id.contains("-flutter") {
                    "Flutter evidence"
                } else if result.run_id.contains("-android") {
                    "Android evidence"
                } else {
                    "evidence"
                };
                println!("recorded {kind} run {}", result.run_id);
                println!("evidence: {}", render::terminal_safe(&result.evidence_path));
                println!("report: {}", render::terminal_safe(&result.report_path));
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let message = error.to_string();
            if json {
                print!(
                    "{}",
                    json_line(&ErrorOutput {
                        schema_version: EVIDENCE_SCHEMA_VERSION,
                        error: &message
                    })
                );
            } else {
                eprintln!(
                    "pickforge evidence record failed: {}",
                    render::terminal_safe(&message)
                );
            }
            ExitCode::FAILURE
        }
    }
}

fn print_init_error(message: &str, json: bool) -> ExitCode {
    if json {
        print!(
            "{}",
            json_line(&ErrorOutput {
                schema_version: 1,
                error: message,
            })
        );
    } else {
        println!("pickforge init failed: {}", render::terminal_safe(message));
    }
    ExitCode::FAILURE
}

fn run_init_command(
    project_dir: Option<PathBuf>,
    pack: Option<String>,
    harness: Vec<String>,
    dry_run: bool,
    json: bool,
) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let explicit_pack = pack.map(|value| value.parse::<PackChoice>().expect("clap validated pack"));
    let resolved_pack = match resolve_init_pack(&project_dir, explicit_pack) {
        Ok(pack) => pack,
        Err(error) => return print_init_error(&error.to_string(), json),
    };
    let mut request = InitRequest::new(project_dir);
    request.pack = resolved_pack;
    if !harness.is_empty() {
        request.harnesses = harness
            .iter()
            .map(|value| value.parse::<Harness>().expect("clap validated harness"))
            .collect();
    }
    let plan = match plan_init(&request, &Environment::from_process()) {
        Ok(plan) => plan,
        Err(error) => return print_init_error(&error.to_string(), json),
    };
    if dry_run {
        if json {
            print!(
                "{}",
                json_line(&InitOutput {
                    plan: &plan.report,
                    outcome: None
                })
            );
        } else {
            println!(
                "{}dry run: no files written",
                render::render_init_plan(&plan.report)
            );
        }
        return ExitCode::SUCCESS;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        .to_string();
    let outcome = apply_init(&plan, &stamp);
    if json {
        print!(
            "{}",
            json_line(&InitOutput {
                plan: &plan.report,
                outcome: Some(&outcome)
            })
        );
    } else {
        print!(
            "{}{}",
            render::render_init_plan(&plan.report),
            render::render_init_outcome(&outcome)
        );
    }
    if matches!(outcome.outcome, ApplyState::Success | ApplyState::NoOp) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Command::Doctor {
            project_dir,
            pack,
            json,
        } => run_doctor_command(project_dir, pack, json),
        Command::Evidence {
            command:
                EvidenceCommand::Record {
                    project_dir,
                    input,
                    json,
                },
        } => run_evidence_record_command(project_dir, &input, json),
        Command::Init {
            project_dir,
            pack,
            harness,
            dry_run,
            json,
        } => run_init_command(project_dir, pack, harness, dry_run, json),
        Command::Update { check, json } => run_update_command(check, json),
    }
}

fn run_update_command(check: bool, json: bool) -> ExitCode {
    let exe = match std::env::current_exe() {
        Ok(path) => path,
        Err(err) => {
            return print_update_error(
                &format!("could not locate current executable: {err}"),
                json,
            );
        }
    };
    if let Some(lab_bin) = pickforge_cli::update::find_sibling_lab(&exe) {
        return match pickforge_cli::update::delegate_to_lab(&lab_bin, check, json) {
            Ok(0) => ExitCode::SUCCESS,
            Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
            Err(err) => print_update_error(&err.to_string(), json),
        };
    }
    let version = env!("CARGO_PKG_VERSION");
    let fetcher = pickforge_cli::update::CurlFetcher::new(version);
    let cfg = pickforge_cli::update::StandaloneUpdateConfig {
        current_version: version,
        target_exe: &exe,
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        public_key: pickforge_cli::update::UPDATE_PUBLIC_KEY,
        check_only: check,
    };
    match pickforge_cli::update::run_standalone_update(&fetcher, &cfg) {
        Ok(result) => {
            if json {
                print!("{}", json_line(&result));
            } else {
                print!("{}", pickforge_cli::update::format_update_text(&result));
            }
            ExitCode::SUCCESS
        }
        Err(err) => print_update_error(&err.to_string(), json),
    }
}

fn print_update_error(message: &str, json: bool) -> ExitCode {
    if json {
        print!(
            "{}",
            json_line(&ErrorOutput {
                schema_version: 1,
                error: message,
            })
        );
    } else {
        eprintln!(
            "pickforge update failed: {}",
            render::terminal_safe(message)
        );
    }
    ExitCode::FAILURE
}
