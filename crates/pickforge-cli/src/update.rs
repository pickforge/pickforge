//! Signed self-update for the standalone Rust CLI (`pickforge update` / `brontes update`).
//!
//! When a sibling `brontes-lab` or `pickforge-lab` binary is installed next to
//! this executable, `update` delegates to it so the lab package and all sibling
//! binaries move together under one lock. Otherwise (for example on macOS arm64
//! or a Rust-only Linux install), this module verifies `update.json` against
//! `update.json.minisig`, checks SHA-256 and `--version`, keeps `<exe>.prev`,
//! and atomically replaces the executable.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// The minisign public key that signs `update.json` in GitHub Releases.
pub const UPDATE_PUBLIC_KEY: &str = "RWSa1Yc10JwwvQDesxm+iErBoVyt2cJhcM7CnP3oCpNNyD5XgzTFEkHZ";

const RELEASES_BASE: &str = "https://github.com/pickforge/pickforge/releases";
const MANIFEST_LIMIT: usize = 64 * 1024;
const SIGNATURE_LIMIT: usize = 4 * 1024;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const LOCK_FILE: &str = ".pickforge-update.lock";

#[derive(Debug, Error)]
pub enum UpdateError {
    #[error("{0}")]
    Message(String),
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
}

/// HTTPS byte fetcher, injectable so tests never touch the network.
pub trait Fetcher {
    fn fetch(&self, url: &str, max_bytes: usize, timeout: Duration)
        -> Result<Vec<u8>, UpdateError>;
}

/// Production HTTPS fetcher backed by `curl` (argv-only, HTTPS redirects only).
#[derive(Debug, Clone)]
pub struct CurlFetcher {
    user_agent: String,
}

impl CurlFetcher {
    pub fn new(version: &str) -> Self {
        Self {
            user_agent: format!("pickforge/{version}"),
        }
    }
}

impl Fetcher for CurlFetcher {
    fn fetch(
        &self,
        url: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, UpdateError> {
        if !url.starts_with("https://") {
            return Err(UpdateError::Message(format!(
                "refusing non-HTTPS update URL: {url}"
            )));
        }
        let secs = timeout.as_secs().max(1).to_string();
        let mut child = Command::new("curl")
            .args([
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--tlsv1.2",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--max-redirs",
                "5",
                "--max-time",
                &secs,
                "--user-agent",
                &self.user_agent,
                "--",
                url,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| UpdateError::Message(format!("could not run curl: {err}")))?;

        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| UpdateError::Message("curl stdout unavailable".into()))?;
        let mut body = Vec::new();
        let cap = max_bytes.saturating_add(1) as u64;
        stdout.by_ref().take(cap).read_to_end(&mut body)?;

        let status = child.wait()?;
        if body.len() > max_bytes {
            return Err(UpdateError::Message(format!(
                "{url} is larger than {max_bytes} bytes"
            )));
        }
        if !status.success() {
            let mut stderr_text = String::new();
            if let Some(stderr) = child.stderr.take() {
                let _ = stderr.take(4096).read_to_string(&mut stderr_text);
            }
            let detail = stderr_text.trim();
            return Err(UpdateError::Message(if detail.is_empty() {
                format!("{url} failed with exit status {status}")
            } else {
                format!("{url} failed: {detail}")
            }));
        }
        Ok(body)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AssetEntry {
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ReleaseManifest {
    pub version: String,
    pub assets: BTreeMap<String, AssetEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateResult {
    Current {
        version: String,
    },
    Available {
        current: String,
        latest: String,
    },
    Updated {
        from: String,
        to: String,
        kept: Vec<String>,
    },
}

pub struct StandaloneUpdateConfig<'a> {
    pub current_version: &'a str,
    pub target_exe: &'a Path,
    pub os: &'a str,
    pub arch: &'a str,
    pub public_key: &'a str,
    pub check_only: bool,
}

pub fn manifest_url() -> String {
    format!("{RELEASES_BASE}/latest/download/update.json")
}

pub fn download_url(version: &str, name: &str) -> String {
    format!("{RELEASES_BASE}/download/v{version}/{name}")
}

/// Sibling `brontes-lab` or `pickforge-lab` installed next to `exe_path`.
pub fn find_sibling_lab(exe_path: &Path) -> Option<PathBuf> {
    let dir = exe_path.parent()?;
    for name in ["brontes-lab", "pickforge-lab"] {
        let candidate = dir.join(name);
        if fs::symlink_metadata(&candidate).is_ok() {
            return Some(candidate);
        }
    }
    None
}

/// Delegate `update` to a sibling lab CLI, preserving stdout/stderr and exit code.
pub fn delegate_to_lab(lab_bin: &Path, check_only: bool, json: bool) -> Result<i32, UpdateError> {
    let mut cmd = Command::new(lab_bin);
    cmd.arg("update");
    if check_only {
        cmd.arg("--check");
    }
    if json {
        cmd.arg("--json");
    }
    let status = cmd.status().map_err(|err| {
        UpdateError::Message(format!(
            "failed to run sibling {}: {err}",
            lab_bin.display()
        ))
    })?;
    Ok(status.code().unwrap_or(1))
}

fn parse_core_semver(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let major = parse_digits(parts.next()?)?;
    let minor = parse_digits(parts.next()?)?;
    let patch = parse_digits(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_digits(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// Split an installed semver into `((major, minor, patch), has_prerelease)`.
fn parse_installed_semver(text: &str) -> Option<((u64, u64, u64), bool)> {
    let without_build = text.split_once('+').map_or(text, |(head, _)| head);
    let (core, has_pre) = match without_build.split_once('-') {
        Some((head, pre)) if !pre.is_empty() => (head, true),
        Some(_) => return None,
        None => (without_build, false),
    };
    Some((parse_core_semver(core)?, has_pre))
}

/// Whether stable release `candidate` is strictly newer than `current`.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    let Some(next) = parse_core_semver(candidate) else {
        return false;
    };
    let Some((now, has_pre)) = parse_installed_semver(current) else {
        return false;
    };
    next > now || (next == now && has_pre)
}

fn is_valid_sha256_hex(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn parse_manifest(bytes: &[u8]) -> Result<ReleaseManifest, UpdateError> {
    let manifest: ReleaseManifest = serde_json::from_slice(bytes)
        .map_err(|_| UpdateError::Message("update.json is not a release manifest".into()))?;
    if parse_core_semver(&manifest.version).is_none() {
        return Err(UpdateError::Message(
            "update.json has an invalid release version".into(),
        ));
    }
    for (name, entry) in &manifest.assets {
        if !is_valid_sha256_hex(&entry.sha256) {
            return Err(UpdateError::Message(format!(
                "update.json has an invalid sha256 for {name}"
            )));
        }
    }
    Ok(manifest)
}

pub fn verify_minisign(
    message: &[u8],
    signature_text: &str,
    public_key_b64: &str,
) -> Result<(), UpdateError> {
    let pk = PublicKey::from_base64(public_key_b64).map_err(|_| {
        UpdateError::Message("the update key in this build is not a minisign key".into())
    })?;
    let sig = Signature::decode(signature_text).map_err(|_| {
        UpdateError::Message("the update signature is not a minisign signature".into())
    })?;
    // `allow_legacy = false` enforces prehashed Ed25519 signatures only.
    pk.verify(message, &sig, false)
        .map_err(|_| UpdateError::Message("the update signature does not match update.json".into()))
}

pub fn latest_release(
    fetcher: &dyn Fetcher,
    public_key: &str,
) -> Result<ReleaseManifest, UpdateError> {
    let body = fetcher.fetch(&manifest_url(), MANIFEST_LIMIT, LOOKUP_TIMEOUT)?;
    let manifest = parse_manifest(&body)?;
    let sig_url = download_url(&manifest.version, "update.json.minisig");
    let sig_bytes = fetcher.fetch(&sig_url, SIGNATURE_LIMIT, LOOKUP_TIMEOUT)?;
    let sig_text = std::str::from_utf8(&sig_bytes)
        .map_err(|_| UpdateError::Message("the update signature is not valid UTF-8".into()))?;
    verify_minisign(&body, sig_text, public_key)?;
    Ok(manifest)
}

fn platform_asset_candidates(os: &str, arch: &str) -> &'static [&'static str] {
    match (os, arch) {
        ("linux", "x86_64") => &["pickforge-linux-x86_64", "brontes-linux-x86_64"],
        ("macos", "aarch64") => &["pickforge-macos-arm64", "brontes-macos-arm64"],
        _ => &[],
    }
}

fn select_asset<'a>(
    manifest: &'a ReleaseManifest,
    os: &str,
    arch: &str,
) -> Result<(&'a str, &'a AssetEntry), UpdateError> {
    let candidates = platform_asset_candidates(os, arch);
    if candidates.is_empty() {
        return Err(UpdateError::Message(format!(
            "standalone self-update is not supported on {os}/{arch}"
        )));
    }
    for name in candidates {
        if let Some((key, entry)) = manifest.assets.get_key_value(*name) {
            return Ok((key.as_str(), entry));
        }
    }
    Err(UpdateError::Message(format!(
        "update.json of {} has no binary for {os}/{arch}",
        manifest.version
    )))
}

struct LockGuard {
    _file: File,
}

fn open_lock_file(lock_path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(lock_path)
}

fn acquire_lock(bin_dir: &Path) -> Result<LockGuard, UpdateError> {
    let lock_path = bin_dir.join(LOCK_FILE);
    let file = open_lock_file(&lock_path)?;
    match file.try_lock() {
        Ok(()) => Ok(LockGuard { _file: file }),
        Err(TryLockError::WouldBlock) => Err(UpdateError::Message(format!(
            "another pickforge update is running ({})",
            lock_path.display()
        ))),
        Err(TryLockError::Error(err)) => Err(UpdateError::Io(err)),
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn validate_target_files(target: &Path, previous: &Path) -> Result<(), UpdateError> {
    let meta = fs::symlink_metadata(target)?;
    if !meta.file_type().is_file() {
        return Err(UpdateError::Message(format!(
            "{} is not a regular file, so it cannot be replaced",
            target.display()
        )));
    }
    if let Ok(prev_meta) = fs::symlink_metadata(previous) {
        if !prev_meta.file_type().is_file() {
            return Err(UpdateError::Message(format!(
                "{} is not a regular file, so the old binary cannot go there",
                previous.display()
            )));
        }
    }
    Ok(())
}

fn parse_reported_version(output: &str) -> Option<&str> {
    let trimmed = output.trim();
    trimmed
        .strip_prefix("pickforge ")
        .or_else(|| trimmed.strip_prefix("brontes "))
        .filter(|ver| parse_installed_semver(ver).is_some())
}

fn probe_installed_version(binary: &Path) -> Option<String> {
    let output = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_reported_version(&stdout).map(str::to_string)
}

fn probe_staged_version(staged: &Path, expected_version: &str) -> Result<(), UpdateError> {
    let output = Command::new(staged)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .map_err(|err| {
            UpdateError::Message(format!(
                "the downloaded binary did not run --version: {err}"
            ))
        })?;
    if !output.status.success() {
        return Err(UpdateError::Message(format!(
            "the downloaded binary exited with {} during --version",
            output.status
        )));
    }
    let reported = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if parse_reported_version(&reported) != Some(expected_version) {
        return Err(UpdateError::Message(format!(
            "the new binary reported \"{reported}\"; expected version {expected_version}"
        )));
    }
    Ok(())
}

fn write_executable(path: &Path, data: &[u8]) -> Result<(), UpdateError> {
    let mut file = File::create(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

fn backup_current(target: &Path, staging_prev: &Path) -> Result<(), UpdateError> {
    if fs::hard_link(target, staging_prev).is_err() {
        fs::copy(target, staging_prev)?;
    }
    Ok(())
}

fn previous_path(target: &Path) -> PathBuf {
    let mut name = target.as_os_str().to_os_string();
    name.push(".prev");
    PathBuf::from(name)
}

/// Run a standalone signed self-update for the current Rust binary.
pub fn run_standalone_update(
    fetcher: &dyn Fetcher,
    cfg: &StandaloneUpdateConfig<'_>,
) -> Result<UpdateResult, UpdateError> {
    let manifest = latest_release(fetcher, cfg.public_key)?;
    if !is_newer(&manifest.version, cfg.current_version) {
        return Ok(UpdateResult::Current {
            version: cfg.current_version.to_string(),
        });
    }
    if cfg.check_only {
        return Ok(UpdateResult::Available {
            current: cfg.current_version.to_string(),
            latest: manifest.version,
        });
    }

    let (asset_name, entry) = select_asset(&manifest, cfg.os, cfg.arch)?;
    let bin_dir = cfg.target_exe.parent().ok_or_else(|| {
        UpdateError::Message(format!(
            "cannot resolve install directory for {}",
            cfg.target_exe.display()
        ))
    })?;
    let prev = previous_path(cfg.target_exe);
    validate_target_files(cfg.target_exe, &prev)?;

    let _lock = acquire_lock(bin_dir)?;
    // Another updater may have finished while this process fetched update.json.
    // Recheck the binary on disk under the lock so we never overwrite `.prev`.
    if let Some(on_disk) = probe_installed_version(cfg.target_exe) {
        if !is_newer(&manifest.version, &on_disk) {
            return Ok(UpdateResult::Current { version: on_disk });
        }
    }
    let max_bytes = usize::try_from(entry.size)
        .map_err(|_| UpdateError::Message("release asset size exceeds platform limit".into()))?;
    let data = fetcher.fetch(
        &download_url(&manifest.version, asset_name),
        max_bytes,
        DOWNLOAD_TIMEOUT,
    )?;
    if data.len() as u64 != entry.size || sha256_hex(&data) != entry.sha256 {
        return Err(UpdateError::Message(format!(
            "{asset_name} does not match update.json"
        )));
    }

    let staging = tempfile::Builder::new()
        .prefix(".pickforge-update-")
        .tempdir_in(bin_dir)?;
    let staged_new = staging.path().join("binary.new");
    let staged_prev = staging.path().join("binary.prev");
    write_executable(&staged_new, &data)?;
    probe_staged_version(&staged_new, &manifest.version)?;
    backup_current(cfg.target_exe, &staged_prev)?;

    fs::rename(&staged_prev, &prev)?;
    fs::rename(&staged_new, cfg.target_exe)?;

    Ok(UpdateResult::Updated {
        from: cfg.current_version.to_string(),
        to: manifest.version,
        kept: vec![prev.to_string_lossy().to_string()],
    })
}

pub fn format_update_text(result: &UpdateResult) -> String {
    match result {
        UpdateResult::Current { version } => format!("pickforge {version} is up to date\n"),
        UpdateResult::Available { current, latest } => {
            format!("pickforge {latest} is available (this is {current}); run 'pickforge update'\n")
        }
        UpdateResult::Updated { from, to, kept } => {
            let mut out = format!("updated pickforge {from} to {to}\n");
            for file in kept {
                out.push_str(&format!("the previous binary is {file}\n"));
            }
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tempfile::TempDir;

    struct FakeFetcher {
        responses: HashMap<String, Vec<u8>>,
    }

    impl Fetcher for FakeFetcher {
        fn fetch(
            &self,
            url: &str,
            max_bytes: usize,
            _timeout: Duration,
        ) -> Result<Vec<u8>, UpdateError> {
            let body = self
                .responses
                .get(url)
                .ok_or_else(|| UpdateError::Message(format!("unexpected URL: {url}")))?;
            if body.len() > max_bytes {
                return Err(UpdateError::Message(format!(
                    "{url} is larger than {max_bytes} bytes"
                )));
            }
            Ok(body.clone())
        }
    }

    #[test]
    fn is_newer_follows_stable_semver_rules() {
        assert!(is_newer("0.8.0", "0.7.1"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("0.7.1", "0.7.1-alpha.1"));
        assert!(!is_newer("0.7.1", "0.7.1"));
        assert!(!is_newer("0.7.0", "0.7.1"));
        assert!(!is_newer("0.8.0-rc.1", "0.7.1"));
        assert!(!is_newer("not-a-version", "0.7.1"));
    }

    #[test]
    fn parse_manifest_rejects_bad_version_and_sha256() {
        let bad_ver = br#"{"version":"0.8.0-rc.1","assets":{}}"#;
        assert!(parse_manifest(bad_ver).is_err());

        let bad_sha = br#"{"version":"0.8.0","assets":{"a":{"size":1,"sha256":"abc"}}}"#;
        assert!(parse_manifest(bad_sha).is_err());

        let ok = br#"{"version":"0.8.0","assets":{"pickforge-linux-x86_64":{"size":10,"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}}"#;
        let parsed = parse_manifest(ok).unwrap();
        assert_eq!(parsed.version, "0.8.0");
    }

    #[test]
    fn find_sibling_lab_prefers_brontes_lab_over_pickforge_lab() {
        let temp = TempDir::new().unwrap();
        let exe = temp.path().join("pickforge");
        fs::write(&exe, b"exe").unwrap();
        assert_eq!(find_sibling_lab(&exe), None);

        let pf_lab = temp.path().join("pickforge-lab");
        fs::write(&pf_lab, b"lab").unwrap();
        assert_eq!(find_sibling_lab(&exe), Some(pf_lab));

        let br_lab = temp.path().join("brontes-lab");
        fs::write(&br_lab, b"lab").unwrap();
        assert_eq!(find_sibling_lab(&exe), Some(br_lab));
    }

    #[test]
    fn curl_fetcher_rejects_plain_http() {
        let fetcher = CurlFetcher::new("0.7.1");
        let err = fetcher
            .fetch(
                "http://example.com/update.json",
                1024,
                Duration::from_secs(1),
            )
            .unwrap_err();
        assert!(err.to_string().contains("non-HTTPS"));
    }

    #[test]
    fn verify_minisign_rejects_invalid_key_and_signature() {
        assert!(verify_minisign(b"hello", "bad", UPDATE_PUBLIC_KEY).is_err());
        assert!(verify_minisign(b"hello", "bad", "not-a-key").is_err());
    }

    const TEST_PUBLIC_KEY: &str = "RWQBAgMEBQYHCGa7R3XzJtRTBW5NJeZm4Pe+PtKWnFpWHC5SidoJEIe4";
    const TEST_MANIFEST: &[u8] = br#"{"version":"0.9.0","assets":{"pickforge-linux-x86_64":{"size":31,"sha256":"5952312b69ca2b402bb537688d21cb7b4a84e9d8a1f341beab4e9f7a67bbedff"}}}"#;
    const TEST_SIG: &str = "untrusted comment: test fixture signature\nRUQBAgMEBQYHCD6u1z6HyMrHFt2OeI8koQfpW959mBeGldvYOpeh83qXZWaqJG8rV6/Uor1rcnkTzfOODxkdiKkWHuoAa0PWjAo=\ntrusted comment: timestamp:1700000000\tfile:update.json\nhjocLv166ASCF7c0Q/ViSBT20475JkTbhPAKNit9TCZjGMxFmyQWcEwaRNrEbKnq3BmNb8SmMjQfwBrCMd35CQ==\n";
    const TEST_BINARY: &[u8] = b"#!/bin/sh\necho \"brontes 0.9.0\"\n";

    fn signed_fetcher(asset_bytes: Vec<u8>) -> FakeFetcher {
        let mut responses = HashMap::new();
        responses.insert(manifest_url(), TEST_MANIFEST.to_vec());
        responses.insert(
            download_url("0.9.0", "update.json.minisig"),
            TEST_SIG.as_bytes().to_vec(),
        );
        responses.insert(download_url("0.9.0", "pickforge-linux-x86_64"), asset_bytes);
        FakeFetcher { responses }
    }

    #[test]
    fn verify_minisign_accepts_valid_prehashed_signature_and_rejects_tamper() {
        verify_minisign(TEST_MANIFEST, TEST_SIG, TEST_PUBLIC_KEY).unwrap();
        let mut tampered = TEST_MANIFEST.to_vec();
        tampered[0] = b' ';
        assert!(verify_minisign(&tampered, TEST_SIG, TEST_PUBLIC_KEY).is_err());
    }

    #[test]
    fn standalone_update_check_only_reports_current_and_available_without_writing() {
        let temp = TempDir::new().unwrap();
        let target = temp.path().join("pickforge");
        fs::write(&target, b"old-binary").unwrap();
        let fetcher = signed_fetcher(TEST_BINARY.to_vec());

        let available = run_standalone_update(
            &fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: true,
            },
        )
        .unwrap();
        assert_eq!(
            available,
            UpdateResult::Available {
                current: "0.7.1".into(),
                latest: "0.9.0".into(),
            }
        );
        assert_eq!(fs::read(&target).unwrap(), b"old-binary");

        let current = run_standalone_update(
            &fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.9.0",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: true,
            },
        )
        .unwrap();
        assert_eq!(
            current,
            UpdateResult::Current {
                version: "0.9.0".into(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn standalone_update_verifies_hash_and_replaces_binary_keeping_prev() {
        let temp = TempDir::new().unwrap();
        let target = temp.path().join("pickforge");
        fs::write(&target, b"old-binary").unwrap();

        let bad_fetcher = signed_fetcher(b"#!/bin/sh\necho \"corrupted!!!\"\n".to_vec());
        let err = run_standalone_update(
            &bad_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("does not match update.json"));
        assert_eq!(fs::read(&target).unwrap(), b"old-binary");

        let ok_fetcher = signed_fetcher(TEST_BINARY.to_vec());
        let result = run_standalone_update(
            &ok_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap();
        let prev = previous_path(&target);
        assert_eq!(
            result,
            UpdateResult::Updated {
                from: "0.7.1".into(),
                to: "0.9.0".into(),
                kept: vec![prev.to_string_lossy().to_string()],
            }
        );
        assert_eq!(fs::read(&target).unwrap(), TEST_BINARY);
        assert_eq!(fs::read(&prev).unwrap(), b"old-binary");

        // Simulating a second overlapping updater that started on 0.7.1: under
        // the lock it sees 0.9.0 already on disk and preserves `.prev`.
        let second = run_standalone_update(
            &ok_fetcher,
            &StandaloneUpdateConfig {
                current_version: "0.7.1",
                target_exe: &target,
                os: "linux",
                arch: "x86_64",
                public_key: TEST_PUBLIC_KEY,
                check_only: false,
            },
        )
        .unwrap();
        assert_eq!(
            second,
            UpdateResult::Current {
                version: "0.9.0".into(),
            }
        );
        assert_eq!(fs::read(&prev).unwrap(), b"old-binary");
    }

    #[test]
    fn acquire_lock_blocks_concurrent_holder_and_recovers_after_drop() {
        let temp = TempDir::new().unwrap();
        // Even if a prior crashed process left the lock file on disk, the OS
        // advisory lock is free and a retry succeeds.
        fs::write(temp.path().join(LOCK_FILE), b"999999\n").unwrap();
        let guard = acquire_lock(temp.path()).unwrap();
        let err = acquire_lock(temp.path())
            .err()
            .expect("lock should be held");
        assert!(err
            .to_string()
            .contains("another pickforge update is running"));
        drop(guard);
        assert!(acquire_lock(temp.path()).is_ok());
    }

    #[test]
    fn fake_fetcher_rejects_unverified_manifest_signature() {
        let manifest_bytes = br#"{"version":"0.8.0","assets":{}}"#.to_vec();
        let mut responses = HashMap::new();
        responses.insert(manifest_url(), manifest_bytes);
        responses.insert(
            download_url("0.8.0", "update.json.minisig"),
            b"untrusted comment: fake\nnot-a-sig\ntrusted comment: fake\nnot-global\n".to_vec(),
        );
        let fetcher = FakeFetcher { responses };
        let err = latest_release(&fetcher, UPDATE_PUBLIC_KEY).unwrap_err();
        assert!(err.to_string().contains("minisign"));
    }
}
