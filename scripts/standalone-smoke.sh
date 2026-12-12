#!/bin/sh
# Standalone bundle smoke without Node.js.
#
# Installs the candidate standalone bundle through install.sh from a release
# folder, with no node, npm, npx or bun on PATH, and runs every command of
# the bundle. Nothing here builds from the source tree or touches the real home.
#
# Contract (environment):
#   BRONTES_SMOKE_VERSION      required  expected version, e.g. 0.8.0
#   BRONTES_SMOKE_RELEASE_DIR  required  folder with update.json, the bundle and its .sha256
#   BRONTES_SMOKE_WORK         optional  work folder (default: mktemp -d)
#   BRONTES_SMOKE_EVIDENCE     optional  evidence folder (default: <work>/evidence)
#   BRONTES_SMOKE_INSTALL_SH   optional  installer path (default: next to this script)
set -eu

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"

log() { printf '\n=== %s\n' "$*"; }
fail() { printf 'standalone smoke failed: %s\n' "$*" >&2; exit 1; }

[ -n "${BRONTES_SMOKE_VERSION:-}" ] || fail "BRONTES_SMOKE_VERSION is required"
[ -n "${BRONTES_SMOKE_RELEASE_DIR:-}" ] || fail "BRONTES_SMOKE_RELEASE_DIR is required"
VERSION="${BRONTES_SMOKE_VERSION}"
RELEASE_DIR="$(cd -- "${BRONTES_SMOKE_RELEASE_DIR}" && pwd)"
WORK="${BRONTES_SMOKE_WORK:-$(mktemp -d)}"
mkdir -p "${WORK}"
WORK="$(cd -- "${WORK}" && pwd -P)"
EVIDENCE="${BRONTES_SMOKE_EVIDENCE:-${WORK}/evidence}"
INSTALL_SH="${BRONTES_SMOKE_INSTALL_SH:-${SCRIPT_DIR}/install.sh}"
SMOKE_HOME="${WORK}/home"
PREFIX="${WORK}/prefix"
PROJECT="${WORK}/project"
mkdir -p "${EVIDENCE}" "${SMOKE_HOME}"

# PATH without any folder that holds a JavaScript runtime or package manager.
clean_path=""
old_ifs="${IFS}"
IFS=:
for dir in ${PATH}; do
  [ -n "${dir}" ] || continue
  for tool in node npm npx bun; do
    if [ -e "${dir}/${tool}" ]; then
      continue 2
    fi
  done
  clean_path="${clean_path:+${clean_path}:}${dir}"
done
IFS="${old_ifs}"
PATH="${clean_path}"
export PATH

log "no JavaScript runtime on PATH"
for tool in node npm npx bun; do
  if command -v "${tool}" >/dev/null 2>&1; then
    fail "${tool} is on PATH: $(command -v "${tool}")"
  fi
done
printf 'PATH: %s\n' "${PATH}" | tee "${EVIDENCE}/facts.txt"
printf 'uname: %s %s\n' "$(uname -s)" "$(uname -m)" | tee -a "${EVIDENCE}/facts.txt"

# Every command runs against the isolated home and state root.
in_home() {
  env HOME="${SMOKE_HOME}" XDG_CONFIG_HOME="${SMOKE_HOME}/.config" \
    XDG_DATA_HOME="${SMOKE_HOME}/.local/share" PICKFORGE_HOME="${WORK}/state" \
    PATH="${PREFIX}/bin:${PATH}" "$@"
}

# Runs a command, keeps its output, and fails with it when the exit code is not accepted.
check() {
  check_name="$1"
  accepted="$2"
  shift 2
  status=0
  in_home "$@" > "${EVIDENCE}/${check_name}.out" 2> "${EVIDENCE}/${check_name}.err" || status=$?
  case " ${accepted} " in
    *" ${status} "*) ;;
    *)
      head -c 4096 "${EVIDENCE}/${check_name}.out" >&2
      head -c 4096 "${EVIDENCE}/${check_name}.err" >&2
      fail "$* exited with status ${status}"
      ;;
  esac
}

expect_version() {
  command_name="$1"
  shift
  check "${command_name}-version" 0 "${command_name}" --version
  reported="$(cat "${EVIDENCE}/${command_name}-version.out")"
  for expected in "$@"; do
    if [ "${reported}" = "${expected}" ]; then
      printf '%s --version: %s\n' "${command_name}" "${reported}" | tee -a "${EVIDENCE}/facts.txt"
      return 0
    fi
  done
  fail "${command_name} reported \"${reported}\"; expected \"$1\""
}

log "install the candidate bundle through install.sh"
env HOME="${SMOKE_HOME}" PATH="${PATH}" \
  BRONTES_INSTALL_DIR="${PREFIX}" \
  BRONTES_INSTALL_RELEASE_BASE_URL="file://${RELEASE_DIR}" \
  sh "${INSTALL_SH}" > "${EVIDENCE}/install.log" 2>&1 \
  || { cat "${EVIDENCE}/install.log" >&2; fail "install.sh failed"; }
cat "${EVIDENCE}/install.log"
[ -f "${PREFIX}/lib/brontes/brontes-bundle.json" ] || fail "the bundle marker is missing"

log "every command starts without Node.js"
expect_version brontes "brontes ${VERSION}" "pickforge ${VERSION}"
expect_version pickforge "pickforge ${VERSION}" "brontes ${VERSION}"
expect_version brontes-viewer "brontes-viewer ${VERSION}" "pickforge-viewer ${VERSION}"
expect_version pickforge-viewer "pickforge-viewer ${VERSION}" "brontes-viewer ${VERSION}"
for name in brontes-lab pickforge-lab brontes-mcp pickforge-mcp; do
  expect_version "${name}" "${VERSION}"
done
check brontes-lab-help 0 brontes-lab --help
check brontes-mcp-help 0 brontes-mcp --help
check brontes-viewer-protocol 0 brontes-viewer --protocol-version

log "MCP initialize over stdio"
initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"standalone-smoke","version":"0"}}}'
# A pipe, as MCP clients use: Bun answers nothing when stdin is a regular file.
check brontes-mcp-initialize 0 sh -c 'printf "%s\n" "$1" | timeout 60 brontes-mcp' initialize "${initialize}"
grep -q "\"serverInfo\":{\"name\":\"pickforge-lab\",\"version\":\"${VERSION}\"}" "${EVIDENCE}/brontes-mcp-initialize.out" \
  || fail "brontes-mcp did not answer initialize with version ${VERSION}"

log "doctor"
mkdir -p "${PROJECT}"
if command -v flutter >/dev/null 2>&1; then
  # --no-pub: the fixture needs no packages, and the smoke stays offline.
  in_home flutter create --no-pub --platforms=linux --project-name brontes_standalone_smoke \
    "${PROJECT}" > "${EVIDENCE}/flutter-create.log" 2>&1 \
    || { cat "${EVIDENCE}/flutter-create.log" >&2; fail "flutter create failed"; }
fi
# doctor exits 1 when a required lab check is missing in this container.
check brontes-doctor "0 1" brontes doctor --json --project-dir "${PROJECT}"
grep -q '"checks"' "${EVIDENCE}/brontes-doctor.out" || fail "brontes doctor printed no checks"
check brontes-lab-doctor "0 1" brontes-lab doctor --project-dir "${PROJECT}"
grep -q '^Update: ' "${EVIDENCE}/brontes-lab-doctor.out" || fail "brontes-lab doctor printed no update line"
if grep -q 'not a global install' "${EVIDENCE}/brontes-lab-doctor.out"; then
  fail "brontes-lab does not see the standalone bundle as an install it can update"
fi

log "init"
check brontes-init 0 brontes init --json --project-dir "${PROJECT}" --harness claude-code --harness codex
grep -q '"outcome": "success"' "${EVIDENCE}/brontes-init.out" \
  || { head -c 4096 "${EVIDENCE}/brontes-init.out" >&2; fail "brontes init did not succeed"; }

{
  printf '# Standalone bundle smoke\n\n'
  cat "${EVIDENCE}/facts.txt"
  printf '\nchecks: no node, npm, npx or bun on PATH, install.sh, every command --version, '
  printf 'help, MCP initialize, doctor, update detection, init\n'
} > "${EVIDENCE}/summary.md"
log "standalone smoke passed"
cat "${EVIDENCE}/summary.md"
