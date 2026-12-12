#!/bin/sh
# Brontes installer: curl -fsSL https://pickforge.dev/install.sh | sh
#
# Linux x86_64: installs the standalone bundle, which needs no Node.js, npm
# or bun, into ${BRONTES_INSTALL_DIR:-~/.local}: commands in bin, the bundle
# in lib/brontes. macOS arm64: installs the Rust brontes binary into bin.
# BRONTES_INSTALL_RUNTIME=npm|bun or BRONTES_INSTALL_FROM_TARBALL installs the
# npm package with that package manager instead.
#
# The signed update.json names the release and the SHA-256 of each file.
# When minisign is installed, update.json must have a valid signature;
# BRONTES_INSTALL_REQUIRE_SIGNATURE=1 also makes minisign required.
# Never uses sudo.
set -eu

# The minisign key that signs update.json. It is UPDATE_PUBLIC_KEY in
# packages/cli/src/update/release.ts, and a test keeps the two the same.
UPDATE_PUBLIC_KEY="RWSa1Yc10JwwvQDesxm+iErBoVyt2cJhcM7CnP3oCpNNyD5XgzTFEkHZ"
RELEASES_URL="https://github.com/pickforge/pickforge/releases"
BUNDLE_COMMANDS="brontes brontes-viewer brontes-lab brontes-mcp pickforge pickforge-viewer pickforge-lab pickforge-mcp"

warned_legacy_envs=""
manifest_file=""
manifest_dir=""
warn_legacy_env() {
  legacy_name="$1"
  current_name="$2"
  case " ${warned_legacy_envs} " in
    *" ${legacy_name} "*) return ;;
  esac
  warned_legacy_envs="${warned_legacy_envs} ${legacy_name}"
  echo "warning: ${legacy_name} is deprecated; use ${current_name} instead" >&2
}

# Sets env_value to BRONTES_INSTALL_<suffix>, or to the PICKFORGE_INSTALL_ or
# PICKLAB_INSTALL_ name of it with a warning. env_set is 1 when one is set.
# The suffix is always a fixed word of this script.
install_env() {
  suffix="$1"
  env_value=""
  env_set=0
  for env_prefix in BRONTES PICKFORGE PICKLAB; do
    env_name="${env_prefix}_INSTALL_${suffix}"
    if eval "[ \"\${${env_name}+set}\" = set ]"; then
      if [ "${env_prefix}" != BRONTES ]; then
        warn_legacy_env "${env_name}" "BRONTES_INSTALL_${suffix}"
      fi
      eval "env_value=\"\${${env_name}}\""
      env_set=1
      return 0
    fi
  done
}

fail() {
  echo "error: $*" >&2
  exit 1
}

resolve_package_spec() {
  package_spec="@pickforge/brontes@latest"
  install_env FROM_TARBALL
  tarball="${env_value}"
  if [ "${tarball}" != "" ]; then
    if [ ! -f "${tarball}" ]; then
      fail "BRONTES_INSTALL_FROM_TARBALL points to a missing file: ${tarball}"
    fi
    package_spec="${tarball}"
  fi
}

resolve_runtime() {
  install_env RUNTIME
  runtime="${env_value}"
  if [ "${runtime}" = "" ]; then
    if command -v bun >/dev/null 2>&1; then
      runtime="bun"
    elif command -v npm >/dev/null 2>&1; then
      runtime="npm"
    else
      echo "error: installing the npm package needs bun or Node.js >= 20 with npm." >&2
      echo "Install one of them and re-run this script." >&2
      exit 1
    fi
  fi
}

check_node_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "error: Brontes needs Node.js ^20.19, ^22.12, or >=23, but node is not on PATH." >&2
    echo "Install a supported Node.js version (with or without bun) and re-run this script." >&2
    exit 1
  fi
  node_version="$(node -v)"
  node_major="$(printf '%s' "${node_version}" | sed 's/^v//' | cut -d. -f1)"
  node_minor="$(printf '%s' "${node_version}" | sed 's/^v//' | cut -d. -f2)"
  case "${node_major}.${node_minor}" in
    *[!0-9.]*|.*|*.)
      fail "could not parse the Node.js version from \"${node_version}\""
      ;;
  esac
  supported=0
  if [ "${node_major}" -eq 20 ] && [ "${node_minor}" -ge 19 ]; then
    supported=1
  elif [ "${node_major}" -eq 22 ] && [ "${node_minor}" -ge 12 ]; then
    supported=1
  elif [ "${node_major}" -ge 23 ]; then
    supported=1
  fi
  if [ "${supported}" -ne 1 ]; then
    echo "error: Brontes needs Node.js ^20.19, ^22.12, or >=23 (found ${node_version})." >&2
    echo "Install a supported Node.js version (with or without bun) and re-run this script." >&2
    exit 1
  fi
}

resolve_bun_bin_dir() {
  bun_bin_dir=""
  if bun_bin_dir="$(bun pm bin -g 2>/dev/null)"; then
    bun_bin_dir="$(printf '%s' "${bun_bin_dir}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [ "${bun_bin_dir}" != "" ]; then
      bin_dir="${bun_bin_dir}"
      return
    fi
  fi
  bin_dir="${BUN_INSTALL:-${HOME}/.bun}/bin"
}

install_with_bun() {
  if ! command -v bun >/dev/null 2>&1; then
    fail "BRONTES_INSTALL_RUNTIME=bun but bun is not installed"
  fi
  echo "Installing ${package_spec} with bun..."
  if ! bun add --global "${package_spec}"; then
    fail "bun add --global failed (see output above)."
  fi
  resolve_bun_bin_dir
}

install_with_npm() {
  if ! command -v npm >/dev/null 2>&1; then
    fail "BRONTES_INSTALL_RUNTIME=npm but npm is not installed"
  fi
  echo "Installing ${package_spec} with npm..."
  if ! npm install --global "${package_spec}"; then
    echo "error: npm install --global failed (see output above)." >&2
    echo "If this was a permissions error, configure a user-writable prefix" >&2
    echo "(npm config set prefix ~/.npm-global) and re-run. Do not use sudo." >&2
    exit 1
  fi
  bin_dir="$(npm prefix --global)/bin"
}

verify_typescript_install() {
  lab_bin="${bin_dir}/brontes-lab"
  mcp_bin="${bin_dir}/brontes-mcp"
  if [ ! -x "${lab_bin}" ] || [ ! -x "${mcp_bin}" ]; then
    fail "install finished but the brontes-lab and brontes-mcp commands were not both found in ${bin_dir}"
  fi
  version="$("${lab_bin}" --version)"
  case "${version}" in
    ""|*[!0-9A-Za-z.+-]*)
      fail "installed brontes-lab returned an invalid version: ${version}"
      ;;
  esac
  echo "brontes-lab ${version} and brontes-mcp installed."
}

resolve_target() {
  kernel="$(uname -s)"
  machine="$(uname -m)"
  case "${kernel}:${machine}" in
    Linux:x86_64|Linux:amd64)
      target="linux-x86_64"
      ;;
    Darwin:arm64|Darwin:aarch64)
      target="macos-arm64"
      ;;
    *)
      target=""
      ;;
  esac
}

download_file() {
  url="$1"
  destination="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "${url}" -o "${destination}"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "${url}" -O "${destination}"
  else
    echo "error: downloading a release needs curl or wget" >&2
    return 1
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | cut -d' ' -f1
  else
    echo "error: verifying a release needs sha256sum or shasum" >&2
    return 1
  fi
}

verify_checksum() {
  file="$1"
  checksum_file="$2"
  expected="$(sed -n '1{s/[[:space:]].*$//;p;}' "${checksum_file}")"
  if [ "${#expected}" -ne 64 ]; then
    echo "error: release checksum is not a valid SHA-256 value" >&2
    return 1
  fi
  case "${expected}" in
    *[!0-9A-Fa-f]*)
      echo "error: release checksum is not a valid SHA-256 value" >&2
      return 1
      ;;
  esac
  actual="$(sha256_file "${file}")" || return 1
  expected="$(printf '%s' "${expected}" | tr 'A-F' 'a-f')"
  if [ "${actual}" != "${expected}" ]; then
    echo "error: checksum verification failed for ${file}" >&2
    return 1
  fi
}

# Runs `<file> --version` and checks that it prints one of the accepted lines.
probe_version() {
  file="$1"
  label="$2"
  shift 2
  probe_status=0
  reported="$("${file}" --version 2>"${temp_dir}/version.err")" || probe_status=$?
  if [ "${probe_status}" -ne 0 ]; then
    # A binary that cannot start, such as one built for a newer glibc, says why on stderr.
    echo "error: downloaded ${label} did not run: --version exited with status ${probe_status}" >&2
    head -n 5 "${temp_dir}/version.err" >&2
    return 1
  fi
  for accepted in "$@"; do
    [ "${reported}" = "${accepted}" ] && return 0
  done
  echo "error: downloaded ${label} reported \"${reported}\"; expected \"$1\"" >&2
  return 1
}

# --- npm and bun installs ---------------------------------------------------

install_rust_binary() {
  resolve_target
  if [ "${target}" = "" ]; then
    echo "error: the Rust brontes binary is not available for ${kernel} ${machine}." >&2
    echo "brontes-lab and brontes-mcp were installed and still work on this target." >&2
    return 1
  fi
  asset="brontes-${target}"
  install_env RELEASE_BASE_URL
  release_base_url="${env_value:-${RELEASES_URL}/download/v${version}}"
  temp_dir="$(mktemp -d "${bin_dir}/.brontes-install.XXXXXX")"
  trap 'rm -rf "${temp_dir}" ${manifest_dir:+"${manifest_dir}"}' EXIT HUP INT TERM

  echo "Installing Rust brontes ${version} for ${target}..."
  download_file "${release_base_url}/${asset}" "${temp_dir}/${asset}"
  download_file "${release_base_url}/${asset}.sha256" "${temp_dir}/${asset}.sha256"
  verify_checksum "${temp_dir}/${asset}" "${temp_dir}/${asset}.sha256"
  [ "${manifest_file}" = "" ] || check_manifest_asset "${asset}" "${temp_dir}/${asset}" || exit 1
  chmod 0755 "${temp_dir}/${asset}"
  probe_version "${temp_dir}/${asset}" "Rust binary" "brontes ${version}" "pickforge ${version}"
  # Two files, not links: `brontes-lab update` replaces each one in place.
  cp "${temp_dir}/${asset}" "${temp_dir}/pickforge"
  mv "${temp_dir}/pickforge" "${bin_dir}/pickforge"
  mv "${temp_dir}/${asset}" "${bin_dir}/brontes"
  rm -rf "${temp_dir}"
  trap - EXIT HUP INT TERM
  echo "brontes ${version} installed at ${bin_dir}/brontes and ${bin_dir}/pickforge."
}

install_viewer_binary() {
  [ "${target}" = "linux-x86_64" ] || return 0
  asset="brontes-viewer-linux-x86_64"
  temp_dir="$(mktemp -d "${bin_dir}/.brontes-viewer-install.XXXXXX")"
  trap 'rm -rf "${temp_dir}" ${manifest_dir:+"${manifest_dir}"}' EXIT HUP INT TERM
  echo "Installing brontes-viewer ${version} for ${target}..."
  download_file "${release_base_url}/${asset}" "${temp_dir}/${asset}"
  download_file "${release_base_url}/${asset}.sha256" "${temp_dir}/${asset}.sha256"
  verify_checksum "${temp_dir}/${asset}" "${temp_dir}/${asset}.sha256"
  [ "${manifest_file}" = "" ] || check_manifest_asset "${asset}" "${temp_dir}/${asset}" || exit 1
  chmod 0755 "${temp_dir}/${asset}"
  probe_version "${temp_dir}/${asset}" viewer "brontes-viewer ${version}" "pickforge-viewer ${version}"
  cp "${temp_dir}/${asset}" "${temp_dir}/pickforge-viewer"
  mv "${temp_dir}/pickforge-viewer" "${bin_dir}/pickforge-viewer"
  mv "${temp_dir}/${asset}" "${bin_dir}/brontes-viewer"
  rm -rf "${temp_dir}"
  trap - EXIT HUP INT TERM
  echo "brontes-viewer ${version} installed at ${bin_dir}/brontes-viewer and ${bin_dir}/pickforge-viewer."
}

# Prints the version in package.json of the npm tarball $1.
tarball_version() {
  tar -xzOf "$1" package/package.json 2>/dev/null \
    | sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*$/\1/p' | head -n 1
}

install_package() {
  resolve_package_spec
  check_node_version
  resolve_runtime
  case "${runtime}" in
    bun|npm) ;;
    *)
      fail "unsupported BRONTES_INSTALL_RUNTIME \"${runtime}\" (expected bun or npm)"
      ;;
  esac
  # A signature that applies is checked before the package manager runs.
  signature_policy
  manifest_version=""
  if [ "${verify_signature}" = 1 ]; then
    manifest_dir="$(mktemp -d)"
    temp_dir="${manifest_dir}"
    trap 'rm -rf "${manifest_dir}"' EXIT HUP INT TERM
    if [ "${tarball}" != "" ]; then
      manifest_version="$(tarball_version "${tarball}")"
      [ "${manifest_version}" != "" ] || fail "could not read the version of ${tarball}"
    fi
    fetch_manifest "${manifest_version}"
    manifest_version="${version}"
    [ "${tarball}" != "" ] || package_spec="@pickforge/brontes@${version}"
  fi
  case "${runtime}" in
    bun)
      install_with_bun
      ;;
    npm)
      install_with_npm
      ;;
  esac
  verify_typescript_install
  if [ "${manifest_version}" != "" ] && [ "${version}" != "${manifest_version}" ]; then
    fail "installed brontes-lab ${version} is not ${manifest_version}, the release that update.json names"
  fi
  install_rust_binary
  install_viewer_binary
  if [ "${manifest_dir}" != "" ]; then
    rm -rf "${manifest_dir}"
    trap - EXIT HUP INT TERM
  fi
}

# --- standalone installs ----------------------------------------------------

# Prints the value of one field of one asset in update.json. update.json is
# written by scripts/update-manifest.mjs with one field per line.
manifest_field() {
  awk -v key="\"$1\":" -v field="\"$2\":" '
    index($0, key) { inside = 1; next }
    inside && index($0, field) {
      value = $0
      sub(/^[^:]*:[[:space:]]*/, "", value)
      gsub(/[",[:space:]]/, "", value)
      print value
      exit
    }
    inside && index($0, "}") { exit }
  ' "${manifest_file}"
}

# Sets verify_signature to 1 when the signature of update.json is checked:
# when minisign is installed, or when BRONTES_INSTALL_REQUIRE_SIGNATURE=1.
signature_policy() {
  install_env REQUIRE_SIGNATURE
  verify_signature=0
  if command -v minisign >/dev/null 2>&1; then
    verify_signature=1
  elif [ "${env_value}" = 1 ]; then
    fail "minisign is not installed, and a signature is required"
  fi
}

# Downloads update.json into temp_dir and checks its signature when that
# applies. Sets version and manifest_file. With $1, update.json must name that
# release, and without BRONTES_INSTALL_RELEASE_BASE_URL it comes from its tag.
fetch_manifest() {
  expected_version="${1:-}"
  signature_policy
  install_env RELEASE_BASE_URL
  release_base_url="${env_value}"
  if [ "${release_base_url}" != "" ]; then
    manifest_url="${release_base_url}/update.json"
  elif [ "${expected_version}" != "" ]; then
    manifest_url="${RELEASES_URL}/download/v${expected_version}/update.json"
  else
    manifest_url="${RELEASES_URL}/latest/download/update.json"
  fi
  manifest_file="${temp_dir}/update.json"
  download_file "${manifest_url}" "${manifest_file}" \
    || fail "could not download ${manifest_url}"
  version="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*$/\1/p' "${manifest_file}" | head -n 1)"
  case "${version}" in
    ""|*[!0-9.]*|.*|*.|*..*)
      fail "update.json does not name a release version"
      ;;
  esac
  if [ "${expected_version}" != "" ] && [ "${version}" != "${expected_version}" ]; then
    fail "update.json names ${version}, not ${expected_version}"
  fi
  # The files of a release come from its tag, so a newer release cannot mix in.
  release_base_url="${release_base_url:-${RELEASES_URL}/download/v${version}}"

  if [ "${verify_signature}" != 1 ]; then
    echo "note: install minisign to check the signature of update.json; only the SHA-256 values are checked" >&2
    return 0
  fi
  download_file "${release_base_url}/update.json.minisig" "${manifest_file}.minisig" 2>/dev/null \
    || fail "update.json.minisig is missing, and a signature is required"
  if ! minisign -V -q -P "${UPDATE_PUBLIC_KEY}" -m "${manifest_file}" -x "${manifest_file}.minisig"; then
    fail "the signature of update.json does not match the Brontes release key"
  fi
  echo "update.json of ${version} has a valid signature."
}

# Checks a downloaded asset against the size and SHA-256 that update.json names.
check_manifest_asset() {
  asset="$1"
  file="$2"
  expected_sha256="$(manifest_field "${asset}" sha256)"
  expected_size="$(manifest_field "${asset}" size)"
  if [ "${#expected_sha256}" -ne 64 ]; then
    echo "error: update.json of ${version} has no ${asset}" >&2
    return 1
  fi
  actual_size="$(wc -c < "${file}" | tr -d ' ')"
  if [ "$(sha256_file "${file}")" != "${expected_sha256}" ] || [ "${actual_size}" != "${expected_size}" ]; then
    echo "error: ${asset} does not match update.json" >&2
    return 1
  fi
}

# Downloads one asset of the release and checks it against update.json and its .sha256.
fetch_asset() {
  asset="$1"
  download_file "${release_base_url}/${asset}" "${temp_dir}/${asset}" \
    || fail "could not download ${release_base_url}/${asset}"
  download_file "${release_base_url}/${asset}.sha256" "${temp_dir}/${asset}.sha256" \
    || fail "could not download ${release_base_url}/${asset}.sha256"
  verify_checksum "${temp_dir}/${asset}" "${temp_dir}/${asset}.sha256" || exit 1
  check_manifest_asset "${asset}" "${temp_dir}/${asset}" || exit 1
}

# Replaces one command in bin with a link, in one rename.
link_command() {
  name="$1"
  link_target="$2"
  # mv would move the link into a directory, or a link to one.
  if [ -d "${bin_dir}/${name}" ]; then
    echo "error: ${bin_dir}/${name} is a directory" >&2
    return 1
  fi
  ln -s "${link_target}" "${temp_dir}/link-${name}" || return 1
  mv -f "${temp_dir}/link-${name}" "${bin_dir}/${name}" || return 1
}

# Moves the staged bundle into place, links its commands and runs brontes-lab
# from bin. It returns 1 at the first step that fails.
activate_bundle() {
  mv "${staged}" "${bundle_dir}" || return 1
  for name in ${BUNDLE_COMMANDS}; do
    link_command "${name}" "../lib/brontes/bin/${name}" || return 1
  done
  probe_version "${bin_dir}/brontes-lab" "brontes-lab in ${bin_dir}" "${version}" || return 1
}

# Puts back the commands kept in temp_dir/prev-bin and the previous bundle.
restore_bundle() {
  for name in ${BUNDLE_COMMANDS}; do
    if [ -e "${temp_dir}/prev-bin/${name}" ] || [ -L "${temp_dir}/prev-bin/${name}" ]; then
      mv -f "${temp_dir}/prev-bin/${name}" "${bin_dir}/${name}"
    else
      rm -f "${bin_dir}/${name}"
    fi
  done
  rm -rf "${bundle_dir}"
  if [ -e "${bundle_dir}.prev" ] || [ -L "${bundle_dir}.prev" ]; then
    mv "${bundle_dir}.prev" "${bundle_dir}"
  fi
}

install_bundle() {
  lib_dir="${install_dir}/lib"
  bundle_dir="${lib_dir}/brontes"
  asset="brontes-bundle-linux-x86_64.tar.gz"
  mkdir -p "${bin_dir}" "${lib_dir}"
  temp_dir="$(mktemp -d "${lib_dir}/.brontes-install.XXXXXX")"
  trap 'rm -rf "${temp_dir}"' EXIT HUP INT TERM

  fetch_manifest
  echo "Installing the Brontes ${version} bundle for linux-x86_64 into ${install_dir}..."
  fetch_asset "${asset}"
  mkdir "${temp_dir}/unpacked"
  tar -xzf "${temp_dir}/${asset}" -C "${temp_dir}/unpacked" --no-same-owner \
    || fail "could not unpack ${asset}"
  staged="${temp_dir}/unpacked/brontes"
  grep -qF "\"version\": \"${version}\"" "${staged}/brontes-bundle.json" 2>/dev/null \
    || fail "${asset} is not the bundle of ${version}"
  # Every command must start before the install changes.
  probe_version "${staged}/bin/brontes" "brontes" "brontes ${version}" "pickforge ${version}" || exit 1
  probe_version "${staged}/bin/brontes-viewer" "brontes-viewer" "brontes-viewer ${version}" "pickforge-viewer ${version}" || exit 1
  probe_version "${staged}/bin/brontes-lab" "brontes-lab" "${version}" || exit 1

  # Every command must be able to become a link, and the old ones are kept,
  # before the install changes.
  [ -w "${bin_dir}" ] || fail "cannot write to ${bin_dir}"
  mkdir "${temp_dir}/prev-bin"
  for name in ${BUNDLE_COMMANDS}; do
    [ ! -d "${bin_dir}/${name}" ] || fail "${bin_dir}/${name} is a directory"
    if [ -e "${bin_dir}/${name}" ] || [ -L "${bin_dir}/${name}" ]; then
      cp -RPp "${bin_dir}/${name}" "${temp_dir}/prev-bin/${name}" \
        || fail "could not keep a copy of ${bin_dir}/${name}"
    fi
  done

  # The swap, the links and the live check succeed together, or all go back.
  rm -rf "${bundle_dir}.prev"
  if [ -e "${bundle_dir}" ] || [ -L "${bundle_dir}" ]; then
    mv "${bundle_dir}" "${bundle_dir}.prev"
  fi
  if ! activate_bundle; then
    restore_bundle
    fail "Brontes ${version} could not be installed; the previous install was put back"
  fi
  rm -rf "${bundle_dir}.prev" "${temp_dir}"
  trap - EXIT HUP INT TERM
  lab_bin="${bin_dir}/brontes-lab"
  echo "Brontes ${version} installed: ${bin_dir}/brontes, brontes-lab, brontes-mcp and brontes-viewer."
  echo "No Node.js is needed; the bundle in ${bundle_dir} has its own runtime."
}

install_macos_binary() {
  asset="brontes-macos-arm64"
  mkdir -p "${bin_dir}"
  temp_dir="$(mktemp -d "${bin_dir}/.brontes-install.XXXXXX")"
  trap 'rm -rf "${temp_dir}"' EXIT HUP INT TERM

  fetch_manifest
  echo "Installing Rust brontes ${version} for macos-arm64 into ${bin_dir}..."
  fetch_asset "${asset}"
  chmod 0755 "${temp_dir}/${asset}"
  probe_version "${temp_dir}/${asset}" "Rust binary" "brontes ${version}" "pickforge ${version}" || exit 1
  mv "${temp_dir}/${asset}" "${bin_dir}/brontes"
  # A link, so `brontes update` through either name replaces the one file.
  link_command pickforge brontes
  rm -rf "${temp_dir}"
  trap - EXIT HUP INT TERM
  lab_bin="${bin_dir}/brontes"
  echo "brontes ${version} installed at ${bin_dir}/brontes, with pickforge as a link to it."
}

print_path_note() {
  command_name="$(basename "${lab_bin}")"
  resolved="$(command -v "${command_name}" 2>/dev/null || true)"
  if [ "${resolved}" = "" ]; then
    echo "note: ${bin_dir} is not on your PATH; add it to run Brontes directly."
  elif [ "${resolved}" != "${lab_bin}" ]; then
    echo "note: \"${command_name}\" on PATH is ${resolved}; this install wrote ${lab_bin}."
    echo "note: if those differ, remove the other install or reorder PATH."
  fi
}

print_next_steps() {
  echo "Next steps:"
  echo "  1. brontes doctor"
  echo "  2. brontes init"
  if [ "${target}" = "linux-x86_64" ]; then
    echo "  3. brontes-lab agents install <codex|claude-code|cursor|pi>"
  fi
  echo "Flutter quickstart: https://github.com/pickforge/pickforge#quickstart"
}

main() {
  install_env FROM_TARBALL
  from_tarball_set="${env_set}"
  install_env RUNTIME
  if [ "${from_tarball_set}" = 1 ] || [ "${env_value}" != "" ]; then
    install_package
  else
    resolve_target
    install_env DIR
    install_dir="${env_value:-${HOME}/.local}"
    bin_dir="${install_dir}/bin"
    case "${target}" in
      linux-x86_64)
        install_bundle
        ;;
      macos-arm64)
        install_macos_binary
        ;;
      *)
        echo "error: there is no standalone Brontes build for ${kernel} ${machine}." >&2
        echo "Set BRONTES_INSTALL_RUNTIME=npm or bun to install the npm package instead." >&2
        exit 1
        ;;
    esac
  fi
  print_path_note
  print_next_steps
}

main "$@"
