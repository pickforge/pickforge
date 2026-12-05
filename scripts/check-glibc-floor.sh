#!/usr/bin/env bash
# Usage: check-glibc-floor.sh <floor> <binary>...
# Fails when a binary needs a glibc newer than <floor>, so a build on a newer
# system cannot ship a binary that does not start on the supported one.
set -euo pipefail

floor="$1"
shift
status=0
for binary in "$@"; do
  if ! symbols="$(objdump -T "$binary")"; then
    echo "error: objdump cannot read $binary" >&2
    status=1
    continue
  fi
  needed="$(printf '%s\n' "$symbols" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -n 1 || true)"
  needed="${needed#GLIBC_}"
  if [ -z "$needed" ]; then
    echo "error: $binary has no versioned glibc symbol to check" >&2
    status=1
  elif [ "$(printf '%s\n' "$floor" "$needed" | sort -V | tail -n 1)" != "$floor" ]; then
    echo "error: $binary needs glibc $needed, above the floor $floor" >&2
    status=1
  else
    echo "$binary needs glibc $needed, within the floor $floor"
  fi
done
exit "$status"
