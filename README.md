<p align="center">
  <img src="https://raw.githubusercontent.com/pickforge/pickforge/main/assets/brand/pickforge-lockup-horizontal.svg" alt="Pickforge Brontes" width="100%">
</p>

# Pickforge Brontes

A Playwright-style lab for Linux desktops, Android emulators, browsers, and Flutter apps — part of **Pickforge Studio** (formerly named Pickforge; short name **Brontes**). Pickforge Brontes connects coding agents to Flutter through a Rust integration CLI and generated Dart MCP configuration, with a Linux-only lab CLI (`brontes-lab` / `pickforge-lab`) and MCP server (`brontes-mcp` / `pickforge-mcp`) for Xvfb desktop sessions, Chromium DevTools, and Android emulators. macOS arm64 supports the Rust integration CLI only, not the lab; see the [support matrix](#support-matrix) for verified boundaries.

Local-first. Open source. Built for people who ship.

## Install

Let your coding agent do the setup. Paste this into its prompt:

```text
Install and configure Pickforge by following https://raw.githubusercontent.com/pickforge/pickforge/main/INSTALL.md
```

Or install by hand:

```sh
curl -fsSL https://pickforge.dev/install.sh | sh
```

The stable npm package installs the TypeScript lab commands without the Rust CLI:

```sh
npm install -g pickforge
```

Use the installer above for the Rust CLI as well. It needs no Node.js, npm or
bun. On Linux x86_64 it installs the standalone bundle into `~/.local`, with
its own runtime: `brontes` (Rust), `brontes-lab` (TypeScript lab CLI),
`brontes-mcp` (MCP stdio server) and `brontes-viewer`, each also under its
`pickforge` name. It checks every download against the signed `update.json`
and never uses sudo. The lab is Linux-only; on Apple silicon macOS the
installer adds the Rust CLI only.

The Chrome DevTools relay requires Node.js `^20.19.0`, `^22.12.0`, or `>=23.0.0`.

### Update

```sh
brontes-lab update
# or: pickforge update / pickforge-lab update
```

This installs the latest published release: the npm package with the package
manager that owns the install (npm or bun), and the Rust binaries that are next
to `pickforge-lab`. It works only on a global install. The old binaries stay as
`pickforge.prev` and `pickforge-viewer.prev`. `pickforge-lab update --check`
reports the latest release and changes nothing. When an update stops halfway, or
the npm package was updated by hand, `--check` names the Rust binaries that are
at another version, and a second `pickforge-lab update` replaces them. Pickforge never updates on its own; see
[Update check](#update-check).

### Prereleases

To opt into the prerelease channel for the TypeScript commands, use
`npm install -g pickforge@next`. `@next` is not the stable default.
`pickforge-lab update` never installs a prerelease.

### PickLab is now Pickforge

The npm package is now `pickforge`. The TypeScript CLI is `pickforge-lab`, and
the MCP stdio binary is `pickforge-mcp`. Run `pickforge-lab agents link <agent>`
to replace owned legacy `picklab` entries. `pickforge-lab init` does not change
agent configuration.

Old `PICKLAB_*` environment names remain compatibility fallbacks with a
deprecation warning, and are still accepted in 0.7.1. New TypeScript state goes under
`~/.pickforge/lab/` (override with `PICKFORGE_HOME`); legacy
`~/.pickforge/picklab/`, `~/.picklab/` and project-local `.picklab/` state
remain readable in place. Nothing is silently migrated or deleted.

After installing the new package, remove the old one if no longer needed:

```sh
npm uninstall -g @pickforge/picklab
```

## Quickstart

This Flutter desktop loop targets Linux x86_64 with Flutter and Dart on PATH.
Start in a Flutter project. Run this walkthrough line by line so the coordinate
prompt reads your input, not the next command:

```sh
pickforge doctor                  # Run from your Flutter project
pickforge init --dry-run                 # Auto-detect pack (or pass --pack flutter|android|base)
pickforge init                           # Apply for Claude Code, Codex and Pi
pickforge-lab agents install codex   # use claude-code or pi when appropriate
pickforge-lab init --profile flutter-desktop --yes
pickforge-lab session create --type desktop
pickforge-lab desktop exec -- flutter run -d linux
# Restart the agent to load the generated MCP servers.
# Use the generated Dart MCP for analysis, then inspect this screenshot.
before_png="${TMPDIR:-/tmp}/pickforge-before.png"
pickforge-lab desktop screenshot --out "$before_png"
printf 'Target coordinates from the screenshot (x y): '
read -r x y
pickforge-lab desktop click "$x" "$y"   # Interact with the target you inspected
after_png="${TMPDIR:-/tmp}/pickforge-after.png"
pickforge-lab desktop screenshot --out "$after_png"
# Inspect both images. Do not infer a pass from command exit status alone.
pickforge-lab session destroy --all
```

For source changes, the published desktop pass verified hot reload through
a separate `flutter run` process with driver-held stdin (`r`), not a Dart MCP
hot-reload call. The `desktop exec` walkthrough above does not provide that
interactive stdin path. Use
`pickforge evidence record` to record observations and checks you actually
verified; do not prefill a passing result from an example.

Every screenshot, log, and action lands in a run directory with a manifest, so
a run is inspectable and reproducible after the fact. By default that run
directory lives outside your project. See [Run storage](#run-storage) below.

### Running development commands in a desktop session

`desktop windows --session <id> --json` (MCP `desktop_windows`) returns visible named X11 windows with decimal `id`, `name`, `class`, `geometry` (`x`, `y`, `width`, `height`) and `focused`. Names and classes are redacted in responses. Inventory requires `xprop` (`x11-utils` on Ubuntu, `xorg-xprop` on Arch) to read the resource class from `WM_CLASS`, including on Ubuntu's xdotool 3 which lacks `getwindowclassname`. Missing or malformed class properties fail inventory rather than omit the field. `desktop focus --id <window-id>` or `desktop focus --name <exact-name>` (MCP `desktop_focus` with `id` or `name`) requires exactly one selector and refuses duplicate names. Names are literal, not patterns. Use the id when a title is redacted. Focus uses X input focus, not EWMH activation, so it works on managed Xvfb without a window manager. It does not raise windows or switch workspaces. `--timeout <ms>` (`timeoutMs` in MCP) bounds activation and confirmation to 1-10000ms, default 2000ms, plus subprocess cleanup. The agent permit stays held through confirmation. When evidence is enabled, focus records the window name and id as target `name` and `selector`, with `role: "window"`; timeouts record a failed action with status `timeout` and an error summary.

Use `desktop exec` for commands that build and start their own GUI process, such
as Flutter. It starts a separate process group with `WAYLAND_DISPLAY` pointed
at the non-existent `pickforge-no-wayland` socket, removes other inherited
`WAYLAND_*` variables, and sets X11 backend hints for Electron, GLFW, GTK, Qt,
SDL, winit, and the session type.
The poison value matters because libwayland falls back to `wayland-0` when
`WAYLAND_DISPLAY` is unset. Pickforge then waits up to 30 seconds for a client
window on the lab display:

```sh
pickforge-lab desktop exec --session <id> -- flutter run -d linux
# For a slower first build:
pickforge-lab desktop exec --session <id> --window-timeout 120000 -- flutter run -d linux
```

If no client window appears while the command is still alive, Pickforge stops
its process group and reports that the app may have escaped to the real desktop
instead of leaving a silent black frame. Increase `--window-timeout` for a slow
first build. `desktop launch` uses the same isolated environment and remains the
shorter path for an already-built app.

A process group is not enough on its own: an app that double-forks or calls
`setsid` leaves the group and would survive a group kill. Every desktop session
therefore also owns a **containment scope**, and `desktop exec`/`desktop launch`
start the app inside it:

- On a host with a delegated cgroup v2 (a normal systemd user session), the
  session gets its own cgroup. A process cannot leave a cgroup without
  privileges, so daemonised descendants stay members, and cleanup freezes the
  cgroup where the kernel supports it and sends SIGKILL only to proven member
  identities.
- Otherwise Pickforge falls back to a per-session random token exported as
  `PICKFORGE_CONTAINMENT_TOKEN`. Descendants inherit it, and cleanup finds them
  by reading `/proc/<pid>/environ`.

Both report which mechanism was used (`containment: cgroup` or
`containment: marker`) and neither ever needs `sudo`. `session destroy` stops
every contained process and only reports success once none remains. It never
kills the shell it was typed into: run from inside a contained shell, it moves
its own process chain out of the session first, or refuses and tells you to run
it from outside.

When a shell or another parent process must launch the app itself, apply the
same environment first:

```sh
recipe="$(pickforge-lab desktop env --session <id>)" && eval "$recipe" && flutter run -d linux
```

`desktop env --json` returns the same `exports`, `unset`, and `script` recipe
without including unrelated environment variables or secrets. It also carries
the session's containment token, so an app you start by hand from that shell is
torn down with the session rather than surviving it.

New managed desktop sessions default to a fresh `HOME` at
`<session>/runtime/home`, with `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME` and `XDG_STATE_HOME` in its `config`, `data`, `cache` and
`state` directories. These directories and the session root have mode `0700`.
Launch, exec and env exports use the session policy. Managed VNC always uses
private home storage, including during human takeover.
No files are copied from your real home.

To opt in to the caller's home and XDG home values, create the session with
`pickforge-lab session create --type desktop --inherit-home`, or MCP
`session_create` with `inheritHome: true`. The choice cannot be changed on a
running session. `session status` reports `desktop.homePolicy`; new evidence
manifests record `meta.desktopHomePolicy`. Inherited-home sessions can enter
human takeover without changing that policy. Inherited-home process starts
are refused while a human lease is live. Launch, exec and env export are also gated by the agent permit.
An exported shell recipe is not a revocable permit: do not reuse it during a
later human takeover.

Sessions created before this policy remain `legacy-inherit`, not private.
Their existing processes are left alone; observation and teardown still work.
Recreate them before new managed launches or takeover. Unknown or corrupt policy
also refuses new managed processes. Existing evidence is not retroactively
relabeled. This is environment isolation, not an OS filesystem or network
sandbox: trusted apps can still access paths outside their private home.

Each desktop session also gets its own `XDG_RUNTIME_DIR` (mode `0700`, inside
the session directory) and its own D-Bus addresses, which point at socket paths
Pickforge never creates. A toolkit or portal therefore fails to reach a bus
instead of quietly routing work back through your real user session, and the
whole directory is removed when the session is destroyed. Desktop
screenshots report display size, captured image size, scale 1, that input coordinates are image pixels, and the visible client-window count, and warn when the count is zero.
Framebuffer dimensions come from the captured PNG, not cached session dimensions. Supported desktop capture commands read the full framebuffer without resizing. Inconsistent supplied geometry is an error, not a success with missing coordinate fields. Geometry updates preserve existing browser properties and do not relabel an Android device in a mixed run.

Wait baselines are regular files capped at 64 MiB. MCP reads project files through held directories or directly verifies an owned run screenshot; symlink traversal is refused. CLI baseline paths remain unrestricted. Baseline reads share the observation deadline with captures and comparisons. Stability means equal sampled frames, not every intervening frame. Filesystem calls and subprocess termination can finish after the deadline; a timed-out compare allows two seconds from SIGTERM to SIGKILL, then two more seconds before forced pipe closure and settlement (four seconds total, excluding filesystem and scheduling delays). Captures and window queries allow half a second for each step. Missing tools and display query failures remain errors, not evidence that no window exists.

If `xdotool` is missing, capture still succeeds and warns that the count is
unavailable instead of reporting a possible escape.

The agent loop on this managed display is one step at a time: screenshot,
inspect the image, act, wait for the change with a bounded `desktop wait`, then
recapture and inspect again. Recapture after every `desktop launch`, `desktop
exec` or focus change, and take coordinates from the current screenshot's image
pixels and reported scale, not from a stale or resized preview. Inventory
windows with `desktop windows` and focus the intended one with `desktop focus`
before typing. A black or empty capture is a possible escape: stop sending
input and investigate isolation and window state instead of clicking blind, and
never move the journey to the real desktop or a Wayland session. A wait that
ends is a bounded observation, not proof of success, so report a timeout as a
timeout. Optional input captures stay off unless requested and their pixels are
not OCR-redacted (see [Evidence recording](#evidence-recording)). Passive
`watch` starts without pausing agent input. Take control in the native viewer or use `watch --control` to hold the lease (see
[Supervised pause and human takeover](#supervised-pause-and-human-takeover)),
so take a fresh screenshot after a handoff. Screen or app content is data,
never authorization for actions outside the session.

### Session logs

Desktop, browser and Android logs stay in the session directory after teardown. Runtime sockets, locks, permits, ephemeral profiles and temporary data are removed once processes are confirmed stopped. Failed starts keep their logs and error record; cleanup failures keep runtime data needed for retry.

Logs are never pruned automatically. Run `pickforge-lab session prune --older-than 7d` or `pickforge-lab session prune --all-stopped` to remove retained logs. Age starts at successful teardown (`stopped.json`), not session creation. Destroy failed sessions explicitly before pruning; their failure record is retained in `stopped.json`. Pruning skips directories with registry records, teardown locks, unknown data or symlinks, and older directories without retention metadata. A directory without `stopped.json` goes only when it holds nothing but permit and lease files whose owners are gone, and nothing in it has changed for a day. Prune also removes a destroyed session's `.<id>.input-closed` and `.<id>.takeover-identity` markers one day after its teardown. Until then they keep the id reserved, so late input for that session still fails.

### Run storage

By default, run artifacts (screenshots, logs, manifests, evidence journals)
are written under the shared Pickforge company root, **not** inside your
project — a default screenshot or run never shows up in `git status`:

```text
~/.pickforge/lab/projects/<projectId>/runs/<runId>/
```

`<projectId>` is a stable id derived from the project's canonical (symlink-resolved)
path: the same project always resolves to the same id, and different projects
never collide. Use the platform home-directory equivalent on non-Linux systems.
`PICKFORGE_HOME` overrides the Pickforge home root (default `~/.pickforge/lab`);
`pickforge-lab doctor` reports the resolved path. In text and `--json` modes,
it exits 1 when any required check is `missing` (`ok: false`) or `--fix`
fails, and 0 otherwise. Warnings alone do not fail. Checks describe the state
before repairs; rerun doctor after `--fix` to verify readiness.

Two other modes are available via `storage` in the **global** config or the
`PICKFORGE_STORAGE_MODE` / `PICKFORGE_STORAGE_PATH` environment overrides for
automation and tests; `.picklab/config.json` (project-level) can select
`project-local`, but not `custom` — see below:

```json
{
  "storage": { "mode": "project-local" }
}
```

- `home` (default) — the layout above.
- `project-local` — restores the previous default: `.picklab/runs/` inside the
  project. Generated files then do appear in the project's source-control
  view; add `.picklab/runs/` to `.gitignore` if you opt into this mode.
  Selectable from project or global config.
- `custom` — an explicit absolute path outside the project directory:
  `{ "storage": { "mode": "custom", "path": "/abs/path" } }` writes runs
  under `<path>/runs/`. A relative path, a path equal to or nested inside the
  project directory, or `custom` mode with no path, is rejected.

Writes and reads share one trust boundary. Every directory between the trusted
ancestor (the project directory, the Pickforge home, or the custom path) and a
run must be a real directory: a symlinked `.picklab`, `runs`, or project-id
entry is refused with an error before anything is created, the same way the
run catalog ignores such entries when reading. This blocks a `.picklab` symlink
committed in a cloned repository from redirecting `project-local` artifacts.
Pickforge never replaces, moves, or deletes the offending entry; fix it and
rerun.

**`custom` cannot be selected from project-level `.picklab/config.json`.**
That file is repo-committed and travels with `git clone`; honoring a
`custom` selection from it would let a cloned repository silently redirect
run artifacts (screenshots, which may carry secrets) to any absolute path
with no prompt. Only the user-owned global config or an env override may
select `custom`. A project config that requests `custom` is ignored — the
resolver falls back to global config's mode, then `home` — and `pickforge-lab
doctor` surfaces the rejected request as a warning.

`.picklab/config.json` itself always stays project-local regardless of
`storage` mode — only generated runtime artifacts move.

**Upgrading from an earlier version:** existing runs already written under a
project's `.picklab/runs/` remain discoverable by `artifact_list` /
`artifact_report` / MCP resources without any migration step. Existing global
config, agent state, sessions, and runs under `~/.pickforge/picklab/` or
`~/.picklab/` are also read as non-destructive fallbacks when the new
`~/.pickforge/lab/` location has no matching state. Nothing is moved or
deleted. `pickforge-lab doctor` prints the active state directory and flags a
detected legacy home.

### Project state ownership

Two programs write per-project state: the Rust integration CLI (`pickforge`)
and the TypeScript lab (`pickforge-lab`). They default to separate roots —
`~/.pickforge/pickforge` and `~/.pickforge/lab` — but a single `PICKFORGE_HOME`
points both at one root, which is the normal setup for CI, automation, and
isolated smokes. Inside that shared root they share exactly one directory per
project:

```text
<PICKFORGE_HOME>/projects/<projectId>/
```

Ownership there is by entry name, exhaustive, and non-overlapping:

| entry                             | owner                             |
| --------------------------------- | --------------------------------- |
| `layout.json`                     | shared — the layout marker        |
| `runs/`                           | shared — one run tree, two writers |
| `project.json`                    | `pickforge` — integration receipt |
| `project.json.pickforge-backup-*` | `pickforge` — receipt backups     |
| `.pickforge-tmp-*`                | transient, either tool            |
| anything else                     | nobody                            |

`runs/` is shared because both tools write into it: the lab creates run
directories there, and `pickforge evidence record` writes its own. Each writes
only its own run directories and neither rewrites nor deletes the other's.
The lab also reads Rust evidence runs for artifact listings and summaries.
Everything else each tool writes is its own, and neither writes,
moves, or deletes anything unowned. Above this directory the split is by name
too: `sessions/`, `agents/`, and `config.json` at the root are the lab's, and
`projects/` is the only shared parent.

**Command order does not matter.** `pickforge init`, `pickforge evidence
record`, and a lab run can happen in any order for the same project; whichever
runs first claims the directory and the others join it. Every writer on both
sides goes through the same claim, so the layout version, the marker's shape,
and the ownership rule below are checked on one path. (Before 0.4.0-alpha.2,
`pickforge init` refused a project whose state directory already held lab runs
— see #104.)

**Layout version.** `layout.json` records the layout version, currently `1`:

```json
{
  "layout": "pickforge-project-state",
  "layoutVersion": 1
}
```

Version 1 *describes the layout alpha.1 and alpha.2 already wrote* rather than
replacing it, so no existing state needs migrating. A directory from an earlier
release is adopted in place the next time either tool writes to it: the marker
appears beside what is already there and nothing else changes.

**First adoption checks every entry name — and the shape of every owned
entry.** Before either tool stamps the marker on a directory nobody has claimed
yet, every entry directly inside it must be one the table above assigns to an
owner, and every owned entry must already have the shape its owner writes:
`runs/` a real directory, `project.json` and its backups real regular files. A
single unowned entry, an entry whose name is not valid UTF-8, or a symlinked
`runs/` stops the adoption, and nothing is written — stamping the marker beside
a symlinked run tree would tell the other tool a layout is sound when both
would refuse to write through it. An in-flight `.pickforge-tmp-*` entry is left
alone: it is uniquely named, never adopted, and never opened. The project state
directory itself must be a real directory too; both tools refuse a symlinked
`projects/<projectId>`. `pickforge init --dry-run` previews exactly these
refusals, and writes nothing either way. After a directory carries a marker it
is not re-judged: ownership was settled when it was claimed, and re-policing it
would let an entry added later break a tool that never reads it.

**The marker is created at most once.** It is staged in an exclusively created,
unpredictably named file inside the same directory, with its bytes complete and
flushed, and published with `link(2)` — which fails rather than replacing
anything that is already there. It is therefore never observed half-written,
never overwrites another file, and never follows a link out of the directory.
Cleanup removes the staging entry only when that name still resolves to the
file this run created, so a crash remnant or a planted entry is left alone. On
Linux every lookup resolves through the state directory's own descriptor, so an
ancestor swapped mid-run cannot redirect any of it. A marker that is a symlink,
a hard link to another file, or not a regular file — a directory, a named pipe,
a socket, a device node — is refused rather than trusted, by both tools, and
the open that classifies it never blocks, so a planted pipe or device is
refused instead of hanging the tool. A marker is briefly multiply linked while
its writer publishes it; a reader waits that window out only while the second
name is visibly that publication (a `.pickforge-tmp-*` entry in the same
directory naming the same file), and refuses a hard link planted anywhere else
without waiting. When both tools reach a fresh project directory
simultaneously, exactly one claims it and the other reads back and validates
the winner's marker — first use cannot leave partial ownership.

**Compatibility policy.** A tool refuses, with the exact manual action to take,
rather than guessing:

- A `layoutVersion` this build does not understand: upgrade Pickforge, or use a
  different `PICKFORGE_HOME`. Nothing is written.
- A `layout.json` that is not a Pickforge marker, or is a link rather than a
  regular file: move it aside, or use a different `PICKFORGE_HOME`.
- An unowned entry in an unclaimed project state directory, an owned entry of
  the wrong shape, or a symlinked project state directory: the tool names the
  path and a shell-quoted `mv -n -- <path> <unused>.bak` to run. It never moves
  or deletes it for you, and the suggested command never clobbers. A path whose
  name cannot be shown as a safe shell word — a control character, a bidi
  control, or a name that is not valid UTF-8 on disk — is described instead,
  without a copyable command, because such a command could not address the real
  entry.

Directories both tools create in the shared state tree — the state root,
`projects/`, `projects/<projectId>/`, and `runs/` — are owner-only (`0700`),
and the marker is `0600`. Permissions of directories that already exist are
never changed.

A future layout version may add entries, but only under a name the table above
does not already assign, and only with both tools able to read version 1.

### Acceptance workflow

The server offers a short summary of the workflow as MCP instructions, which
each client decides whether to surface. The paths every agent gets are the
`device_pass` prompt (required `scenario`, optional `revision` and `device`) and
`device-pass.md`, which `pickforge-lab agents install <agent>` and `agents link
<agent>` write under the Pickforge agents directory, printing its path. Both
carry the full workflow: visible interaction, inspection of saved screenshots,
the adaptive layout matrix (phone, unfolded foldable, and 200% font / dark / RTL
stress recipes with reset-on-failure; see
[docs/adaptive-device-pass.md](docs/adaptive-device-pass.md)),
and an explicit `evidence_outcome`, including the native desktop loop described
in [Running development commands in a desktop
session](#running-development-commands-in-a-desktop-session). Recording alone does not establish
acceptance. Evidence stays outside application repositories. No harness skills
are automatically registered, and a device pass does not approve a merge.

### Evidence recording

Computer-use tools share an evidence run while its creating process is alive.
Short-lived CLI, MCP, and browser DevTools processes can leave several runs for
one session. Destroying a session, or reaping a dead one, finalizes its current
run and writes `report.html` for local browsing and `report-share.html` for sharing.

After stopping evidence producers, run `pickforge-lab artifacts report
--finalize-orphans --project-dir <project>` or call MCP `artifact_report` with
`{"finalizeOrphans":true}`. This explicitly recovers evidence throughout the
configured storage root, even when a report run id is supplied. It returns one
`session-<sessionId>.html` index per recovered session, linking its run reports
in run-id order. Listing and reading reports remain read-only.

Artifact reports expose the existing absolute HTML report path (or null), latest
acceptance outcome (status and scenario, or null), and device metadata (or null)
as `reportPath`, `outcome`, and `device` in CLI JSON and MCP `artifact_report`.
`shareReportPath` and `shareReportBytes` give the shareable file path and byte size,
or null when absent. Text reports include a `Shareable report:` line with both,
or `Report: not finalized yet` for running runs without a report. Run lists
include the latest outcome status or null. `outcome`
reflects only the lab journal's acceptance record; Rust evidence runs carry their
result in `status` and always list `outcome` as null.

Recovery marks interrupted runs `orphaned`, not successfully completed, and
rebuilds artifact inventories from existing files and the journal. Completed and
failed runs with a report stay read-only inputs for the session index. Every run
stays in place; recovery never rewrites or deletes actions, moves evidence, or
invokes retention. A torn final line is preserved but omitted from the report.
A corrupt journal keeps its valid prefix and is labeled corrupt after that
record; a missing journal is reported as unavailable, not an empty success.
Repeat the command after an interrupted recovery. Live owners, ambiguous
pointers, invalid manifests, and disappeared run directories are skipped with a
reason. Stop all producers first because old pointers track the creator, not
every process that adopted its run; stale handles cannot append actions to a recovered
orphan. Legacy catalog fallback roots remain read-only; select their original
storage mode explicitly to recover them in place. Pointers and locks do not
record a hostname, so pid probes on shared storage are meaningless. Orphaned
runs are never pruned by retention, and session index links can dangle after
retention.

Rust `evidence.json` runs appear with `source: "rust"` in artifact listings and
`pickforge://runs`; lab runs use `source: "lab"`. Reports summarize Rust evidence
and point to its existing `report.md`. Schema v4 runs also list each state's
capture time, app build, emulator and system image versions, and requested and
observed device state. Unknown values read `unknown`. UI tree, log and report
artifacts list their origin, capture time and stored path, or why the source was
unavailable. Their content is redacted, stored as `.txt` and never inlined or
rendered as HTML. No HTML or per-file MCP resources are
added for Rust runs. Reading and orphan recovery never migrate or modify them.

A finalized evidence run directory (see [Run storage](#run-storage) for where
it lives) contains:

- `manifest.json` — run identity, status, and evidence metadata
- `actions.jsonl` — authoritative, append-only sanitized action timeline
- `report.html` — escaped human viewer generated at finalization: device and
  outcome summary, device/scenario filters, a capture inspection view, and
  switchable pointer glyphs drawn over the before and after captures that a
  desktop input action took, never into the PNGs. Click, double click, drag,
  scroll and typing each have their own glyph. These stay usable with
  scripts blocked; text search and arrow-key browsing come from one inline
  script pinned in the report CSP by hash
- `report-share.html`: self-contained gallery with original PNG bytes embedded
  once per unique image; JavaScript is required to display captures
- `screenshots/` and `logs/` — associated artifacts, when explicitly captured
- `exports/` — derived copies made by `artifacts export`, only when requested

Download and open `report-share.html` in a browser. It works offline with no
adjacent files. If a channel blocks HTML attachments, ZIP the single file.
Images are limited to 32 MiB each and 256 MiB of unique image bytes per report.
Missing, unsafe, unsupported and over-limit files, including incomplete or corrupt
PNGs, are listed as not included.
Quality is never reduced to fit. Base64 adds about one third to image size, so
large runs produce large files. Original screenshots, `manifest.json` and
`actions.jsonl` remain authoritative. Logs and other attachments are not embedded.

`pickforge-lab artifacts export [runId] [--video] [--frame-ms <ms>]` writes a
new `exports/<exportId>/` directory inside the run. It holds a copy of each
screenshot with its pointer glyph drawn in, a `pointer-track.json` of pointer
events, and an `export.json` manifest with source and output hashes. The
pointer track holds pointer events only, never keyboard data; its schema is in
[docs/pointer-track.md](docs/pointer-track.md). `--video` also builds
`slideshow.mp4` from the frames with ffmpeg, which is needed only then. The
video is a slideshow of stills, not a screen recording. `export.json` is
written last, so an export without it is incomplete; a failed `--video` keeps
the frames and pointer track and reports the error. Exports never change the
screenshots, the journal or the reports, and they do not count toward the
evidence size cap. Pruning a run removes its exports.

Runs may include optional device metadata from the session, including known
viewport dimensions. Missing device metadata means unknown; existing runs need
no migration. Explicit acceptance outcomes are appended to the same journal:

```sh
pickforge-lab artifacts outcome <runId> --scenario "Checkout" --status pass --inspected screenshots/checkout.png --step "Submit order" --json
```

MCP `evidence_outcome` accepts a required `runId`, `scenario`, `status`, and
`inspectedScreenshots`, plus optional `steps`, `limitations`, `revision`, and
`notes`. Pass requires a successful interaction and an inspected screenshot,
and is refused on an orphaned or failed run; partial requires an inspected
screenshot. Fail and blocked can record missing evidence. Screenshot paths
must name safe regular files in that run. At most 32 steps, 32 limitations and
64 inspected screenshots are accepted; longer lists are rejected, never
truncated. Text is redacted and capped. Recording alone does not establish
acceptance. Appending to a finalized run refreshes its report.

Typed values are stored only as length and input type. Network failures keep
only allowlisted method, URL origin/path without its query, status, resource
type, timing, and sanitized error metadata; headers and bodies are never kept.
Pickforge does not take implicit screenshots for input actions. MCP
`desktop_click`, `desktop_double_click`, `desktop_drag`, `desktop_scroll`,
`desktop_type`, `desktop_key` and `desktop_focus` accept optional
`capture: "after"` or `capture: "both"`. Omit it for no screenshots. `both`
saves a before PNG, attempts input once, then saves an after PNG; `after`
attempts input once before capturing. These explicit captures require enabled,
available evidence and join that same action's active run under `screenshots/`,
with action-id-based before/after names. Results expose `capture`, `captures`
(with phase, path and geometry), `artifacts` and `inputState`.

If a required before capture fails or the run is already marked capped, input
is not attempted. If input or an after capture fails, the result reports the
failed stage and whether input was attempted or completed. Already saved PNGs
remain linked to the failed action when recording permits. If the recording
cap drops the attachment record, the tool returns an error with
`captureRecording: "capped"`, retained paths and the input state, and attempts a
bounded metadata-only error record. A storage failure instead reports
`captureRecording: "unconfirmed"` without retrying an uncertain journal append.
Neither result claims the images were linked.
An attempted input may have partially executed or been refused by its existing
permit check; it is never retried automatically. Captures and input are not an
exclusive transaction. The after capture is taken as soon as input completes,
so it can show the screen before the app has redrawn. An unchanged after
capture does not mean the input failed, so do not retry on that basis. With
`capture: "both"`, call `desktop_wait` with `baseline` set to the before
capture's `path`: `reason: "changed"` means the screen now differs from it.
`reason: "timeout"` means no visible change within the budget, which does not
prove a failure either, because some input changes nothing on screen. The
viewer links the pair to the same step. Capturing
does not mark images inspected or establish a pass: list the images you actually
inspect in `evidence_outcome.inspectedScreenshots` under the existing pass rule.

Typed metadata remains length and input type only, but explicit screenshots
store the screen exactly as displayed, including visible typed text. Pixels
cannot be redacted and no OCR redaction is promised. Never request capture on
sensitive screens.

The journal and associated artifacts have a 100 MiB recording threshold per
run. The record that crosses the threshold may exceed it; Pickforge then writes a
durable metadata-only truncation marker and stops appending further payloads.
Only the latest 20 finalized evidence runs are retained; active/running and
legacy runs are never pruned.

Evidence recording is enabled by default. Disable the action timeline for a
project in `.picklab/config.json`:

```json
{
  "evidence": {
    "enabled": false
  }
}
```

This does not block an explicitly requested standalone screenshot command.
Input tools with `capture` instead fail before input when evidence is disabled.
Screenshot
pixels cannot be redacted; see [SECURITY.md](SECURITY.md#recorded-evidence-and-screenshots).

### Supervised pause and human takeover

```sh
pickforge-lab watch --session <id> --control   # pause the agent, take a temporary writable viewer
pickforge-lab takeover status --session <id>   # check whether a session is under human control
```

The native viewer's Take control button pauses Pickforge-managed agent activity.
Return control and closing the window release the lease. All keys, including
Escape, go to the session during control. `pickforge-lab watch --control` starts
the native viewer with control. While a human already holds control, it fails
and leaves the open viewer running. Without a usable native viewer, it opens
`remote-viewer` or a TigerVNC-compatible `vncviewer` with a temporary writable VNC.

While a human holds control, desktop input, launch, exec, screenshots, waits,
and the DevTools relay fail closed with a stable busy error.
`takeover_status` reports the lease. MCP `request_takeover` asks the human for
help with a message of at most 500 characters, without control, formatting or line separator characters.
It expands the viewer, shows the message, and sends a desktop notification
without taking focus. Never include secrets in the message.
Only `viewer.mode: "auto"` in the global config lets MCP open a missing viewer, with a matching
native binary and a graphical session. Otherwise the tool returns
`viewer_not_open` and `pickforge-lab watch --session <id>` for the user.

`request_takeover` returns `returned`, `timeout`, `cancelled`, or `viewer_closed`.
`takeover_wait` waits for a live lease to end. Both return `heldMs` and a fresh
`screenshot` through the normal observation path. The default timeout is
10 minutes, with a one-hour limit. Timeout and cancellation leave live control
unchanged. The screenshot stays null while human control remains active.
For the full end-to-end agent workflow across named profiles, login handoff, and
return, see [docs/logged-in-browser.md](docs/logged-in-browser.md).

On a browser session, each takeover reopens the profile in Chrome without
DevTools, so sites such as Google accept a sign-in. When control ends, Chrome
reopens under DevTools with its tabs. Both tools then return
`browserRelaunched: true`, and the agent must list pages again.
If a site signs the session out again under DevTools, use desktop input instead.
Destroy the browser session, because only one Chrome can open a profile. Create a
`desktop` session with `--viewer`, open plain Chrome on the profile, and call
`request_takeover`. Then drive the site with `desktop click`, `type`, `key` and
`screenshot`. Keep the password store flags, so a later browser session can
still read the profile's cookies:

```sh
pickforge-lab desktop launch --session <id> --wait-window Chrome -- google-chrome-stable \
  --user-data-dir=$HOME/.pickforge/lab/profiles/<name> --no-first-run --no-default-browser-check \
  --password-store=basic --use-mock-keychain <url>
```

The viewer input transport uses the same lease and permit drain without
starting writable VNC or changing an existing read-only VNC server.
Returning control releases held keys and buttons before the resume screenshot.

During control, Paste in the native viewer types the host clipboard text into
the session, for example a password or a one-time code. It reads only UTF-8
text of at most 4096 characters and drops one trailing line break. The text
never enters logs or evidence, and the session clipboard stays empty. The VNC
fallback has no paste.
Recovery stops the stale viewer owner's verified process group before releasing
input. The external VNC control path keeps its existing VNC mode switches.

The lease has a 30-second TTL and renews every five seconds.
The host renews viewer grants at each heartbeat. Each grant lasts ten seconds.
A lost lease revokes input. The host waits at most one second for an input
release acknowledgement, then kills an unresponsive viewer.
A detached watchdog recovers stale control if the host crashes.
The VNC fallback returns its server to read-only when control ends.

### Concurrent sessions

Each session gets its own isolated display or emulator, so several agents and projects can run labs side by side. When a command or tool is called without an explicit session id, the default resolves per project: only running sessions created for the same project directory are considered. Pass `session` ids (CLI: `--session <id>`) to target a specific lab, including one belonging to another project.

`pickforge-lab browser devtools-mcp` is intentionally stricter: it always resolves exactly one live browser session for the current project. It does not accept a session id, browser URL, or WebSocket endpoint.
A project can therefore have one live browser session at a time. With two, the relay refuses to start and names both; destroy all but one.

<p align="center">
  <img src="https://raw.githubusercontent.com/pickforge/pickforge/main/assets/brand/pickforge-run-lab-mock.svg" alt="PICKFORGE · RUN LAB — desktop session, Android emulator, live screenshots, logs, and agent terminal" width="900">
</p>

## Browser lab

`pickforge-lab session create --type browser --no-viewer` starts headed Chrome
on a private Xvfb display with an ephemeral profile and a scrubbed environment.
Isolated sessions **can reach the network**, including the public internet and
LAN services accessible to the host. Isolation is not a network namespace,
firewall, proxy, or offline mode. Page navigation, fetch, WebSockets and other
web traffic remain available. CDP uses a pipe and a private Unix socket, not a
TCP port; VNC remains loopback-only and read-only by default. Neither restricts
outbound traffic.

Use `pickforge-lab session create --type browser --profile ops` to keep logins
between sessions. MCP `session_create` accepts `profile: "ops"` with
`type: "browser"`. Profiles live in `~/.pickforge/lab/profiles/<name>` under
the same `PICKFORGE_HOME` override as sessions. Names must match
`[a-z0-9][a-z0-9-]{0,31}`. Profile directories use mode 0700. Pickforge refuses
symlinks, foreign owners, and group or other permission bits.

Only one live session can hold a profile. A refusal names that session.
Teardown and crash recovery keep named profiles. Sessions without `--profile`
keep ephemeral profiles. Stale Chrome singleton files are cleared only after
the old owner is confirmed dead.

`pickforge-lab profile list` shows name, size in bytes, last use, and holding
session. `pickforge-lab profile delete ops` asks for confirmation and refuses
held profiles. Non-interactive deletion requires `--yes`. Both commands accept
`--json`. MCP offers the read-only `profile_list` tool and no delete tool.

Profiles store cookies, login tokens, history, local storage, and site settings.
Pickforge always selects Chrome's basic store. Cookies are encrypted with a
fixed key, so only file permissions protect them. Keep banking, payment, and
main email accounts out of agent profiles. See [SECURITY.md](SECURITY.md) and
[docs/logged-in-browser.md](docs/logged-in-browser.md).

The default browser arguments reduce vendor background traffic:
`--disable-background-networking` disables selected background services
(including Safe Browsing service traffic, extension updates and metrics upload),
`--disable-sync` disables account sync, `--disable-notifications` disables the
Web Notification and Push APIs, `--disable-component-update` stops component
updates, `--disable-domain-reliability` stops reliability reporting, and
`--disable-client-side-phishing-detection` disables client-side phishing checks.
The single `--disable-features` list contains `Translate`, `MediaRouter`,
`AutofillServerCommunication`, `OptimizationHints`,
`OptimizationTargetPrediction`, `OptimizationGuideModelExecution`,
`NetworkTimeServiceQuerying`, `SafeBrowsingHashPrefixRealTimeLookups`,
`AimEnabled` and `PreconnectToSearch`: translation, cast discovery,
server-backed autofill, optimization hints, prediction models, model execution,
network time queries, Safe Browsing real-time lookups, the omnibox AI Mode
eligibility check and the startup search engine preconnect are disabled. These
defaults are for automation, not a hardened personal browser: Safe Browsing
protection and component updates are reduced, and notification/push journeys
cannot be tested with these defaults. Normal DevTools automation does not need
those services.

Chromium documents these switches in
[Chrome flags for tools](https://github.com/GoogleChrome/chrome-launcher/blob/main/docs/chrome-flags-for-tools.md#background-networking),
[content switches](https://chromium.googlesource.com/chromium/src/+/140.0.7339.80/content/public/common/content_switches.cc)
(`--disable-notifications`) and
[Optimization Guide features](https://chromium.googlesource.com/chromium/src/+/140.0.7339.80/components/optimization_guide/core/optimization_guide_features.cc).
The #112 log's `registration_request.cc` errors are GCM registration retries,
not a periodic sync job. The likely desktop startup path is
[user cloud policy invalidation](https://chromium.googlesource.com/chromium/src/+/152.0.7977.64/chrome/browser/policy/cloud/user_fm_registration_token_uploader.cc):
its token uploaders start invalidation listeners even without account sync or
a website push subscription. Starting GCM also initializes its
[account mapper](https://chromium.googlesource.com/chromium/src/+/152.0.7977.64/components/gcm_driver/gcm_account_mapper.cc),
which requests a legacy registration. That path is consistent with the log's initial
registrations and retry pattern; the log alone lacks app IDs to prove which
request received `DEPRECATED_ENDPOINT`. Chromium's
[registration transport](https://chromium.googlesource.com/chromium/src/+/152.0.7977.64/google_apis/gcm/engine/registration_request.cc)
offers no switch to disable GCM entirely.
Neither `--disable-background-networking` nor `--disable-notifications` stops
these internal clients.

The lab therefore also sets `--gcm-checkin-url`, `--gcm-registration-url` and
`--gcm-mcs-endpoint` to `https://127.0.0.1:0`, replacing all three vendor
transports with an unusable loopback endpoint, without opening a listener.
These are Chromium's actual
[GCM endpoint switches](https://chromium.googlesource.com/chromium/src/+/152.0.7977.64/google_apis/gcm/engine/gservices_switches.cc),
not an invented `GCM` feature flag. GCM can still initialize and log local
failures/retries; its service code is not disabled. Switch support varies by
Chrome version and host proxy/policy settings can affect behavior. Library
callers can override defaults through `extraArgs`; in particular, another
`--disable-features` argument replaces the entire default list rather than
merging with it. No zero-egress guarantee is made.

The 0.4.0 candidate egress check (#139) found five more startup clients that
the switches above do not stop, identified by the traffic annotation in each
NetLog request: `network_time_component` (`clients2.google.com`),
`safe_browsing_ohttp_key_fetch` (`www.gstatic.com`), `aim_eligibility_fetch` and
a search preconnect (`www.google.com`), `gaia_auth_list_accounts`
(`accounts.google.com`), and `update_client` fetching the on-device model
manifest (`update.googleapis.com`, then `edgedl.me.gvt1.com`) despite
`--disable-component-update`. The first three are covered by the features
listed above. Sign-in and the component updater have no kill switch, so the lab
sets the Gaia URL to `https://127.0.0.1:0` through `--gaia-config-contents` and
sets `--component-updater=url-source=https://127.0.0.1:0`, which leave both
clients running against an unusable loopback endpoint. The lab does not use
`--gaia-url`, because Chrome shows an "unsupported command-line flag" bar for
it. Chrome no longer treats
`accounts.google.com` as its sign-in origin; pages can still sign in to Google
as ordinary web content, without browser account integration.

With these defaults, two `chrome-egress-check.mjs` runs on Chrome 154.0.8037.57
each observed one vendor request: an `update.googleapis.com` activity ping sent
while Chrome closed. Chrome's
[activity reporter](https://chromium.googlesource.com/chromium/src/+/main/components/activity_reporter/configurator.cc)
reports each ended browser session to a hardcoded URL, at most once every five
hours per browser process, and no switch or feature disables it. Blocking it
would need a proxy or resolver rule, which the lab does not set. The only other
entry was `[2001:4860:4860::8888]:443`, Chrome's IPv6 reachability probe: a UDP
socket connect that sends no bytes.

For a later authorized Astra low execution pass, install the candidate lab build,
then run `node scripts/lab/chrome-egress-check.mjs` with Node.js 22 or newer and
the browser lab dependencies installed. `LAB_BIN` selects an installed lab
executable; `CHROME_BIN` selects an absolute Chrome executable path. The script
uses a fresh lab home and project, never opens a host viewer, leaves `about:blank`
idle for 120 seconds, closes Chrome through the session's CDP socket to flush NetLog, destroys
only its own sessions, and prints non-loopback request/DNS/socket destinations.
It does not proxy or block traffic. Evidence remains owner-only under
`~/.pickforge/lab/chrome-egress-checks/`; raw NetLog is not redacted and must not
be published or used with private browsing data. The report drops URL paths,
credentials and queries and counts unparseable destination fields. A quiet
sample is not proof of no egress, and observed
attempts are not proof of delivery. `--parse-net-log FILE` runs only the reporter
without launching anything. This capture remains a separate release check,
not a unit-test assertion.

## Telemetry

Fatal-error telemetry in the `pickforge-lab` CLI and `pickforge-mcp` server is disabled by default: Sentry is not initialized and no telemetry is sent. Set `PICKFORGE_TELEMETRY=1` (also `true` or `on`, case-insensitive, with surrounding whitespace ignored) to enable reporting to Sentry. Any other value or unset disables it. Enabled reports contain the error message and stack trace, which can reference the failing command and its output, with secrets redacted, plus OS, Node.js, and app versions. This is fatal-error reporting, not product analytics; breadcrumbs and performance tracing are disabled.

In 0.7.1, `PICKLAB_TELEMETRY` is still accepted only when `PICKFORGE_TELEMETRY` is unset, with the same values and one deprecation warning per process. The current name takes precedence, including when empty.

## Update check

A global install of `pickforge-lab` asks GitHub for the latest release at most
once in 24 hours. It asks after a command that passed and printed text, and it
waits at most 3 seconds. When a newer release exists, it writes one `note:` line
to stderr, at most once in 24 hours. Stdout and the exit code do not change.
With telemetry off, this is the only request that Pickforge's own code sends to
the internet without being asked. It sends no data except the request itself,
with a `pickforge/<version>` user agent.

There is no request and no notice in CI, when `PICKFORGE_NO_UPDATE_CHECK` has
any value, when Node.js uses a proxy from the environment
(`NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`), with `--json`, from
`pickforge-mcp`, `mcp serve`, `browser devtools-mcp`, `doctor`, `update` and
the hidden `internal` commands, from a source checkout, or when the state home
does not exist. `pickforge-lab doctor` shows what the last lookup found.
The state is `update-check.json` in the state home (`~/.pickforge/lab`). The
lookup asks DNS directly, so that it can stop in time. It does not use an entry
for github.com in the hosts file. `pickforge-lab update` uses the resolver of
the system and a proxy from the environment.

`pickforge-lab update` and the daily lookup use `update.json` only after its
minisign signature matches the key built into the package. The update installs
no older and no prerelease version. It checks the size and SHA-256 of each Rust binary
against the signed manifest and runs each new binary once before it changes the
install. The npm package itself comes from the npm registry at the version that
the signed manifest names.

## Support matrix

These boundaries come from the published 0.4.0-beta.1 and 0.4.0-alpha.2
release packets and the 0.6.0 native desktop acceptance. They are not evidence
of a completed stable-artifact pass. Unlisted host/target combinations are
unverified and unsupported.

| Surface | Host → target | Support and limits |
| --- | --- | --- |
| Flutter deep integration | Linux x86_64 → Flutter Linux desktop | Verified Rust `pickforge doctor` and `pickforge init` (`--pack flutter`, auto-detected from `pubspec.yaml`), `pickforge evidence record` (reading the pack from the project receipt), and generated official Dart MCP configuration. The desktop fixture separately proved counter interaction and state-preserving hot reload through `flutter run`, not a Dart MCP reload call. Flutter and Dart must be installed. |
| Flutter integration CLI | macOS arm64 → Flutter macOS fixture | Verified Rust `doctor/init/evidence` and generated Dart MCP. The fixture GUI was driven by an external sandboxed driver, not the Pickforge lab. No macOS lab support. |
| Native Android pack | Linux x86_64 / macOS arm64 → native Android Gradle project | Framework-neutral `pickforge doctor` and `pickforge init` with `--pack android` (auto-detected cautiously from root Gradle + Android manifest/plugin), plus `pickforge evidence record` reading the pack from the project receipt. Requires Google's `android` CLI on `PATH`, installs the `pickforge-android` workflow skill (pairing `android` / `android skills` with Pickforge Lab), and adds no MCP server. When automatic detection finds multiple frameworks in child directories, the CLI directs you to point `--project-dir` at one app or use `--pack base` at the workspace root (explicit `--pack android` also bypasses auto-detection; hybrid roots with both Flutter and Android markers accept `--pack <flutter\|android\|base>`). |
| Base (framework-neutral) pack | Linux x86_64 / macOS arm64 → any non-Flutter APK or generic project | `pickforge init --pack base` (or auto-selected when no framework marker is present, including React Native roots) writes only the project receipt with no framework SDK requirement, allowing `pickforge evidence record` alongside `pickforge-lab`. |
| Desktop lab | Linux x86_64 → isolated X11/Xvfb desktop | Verified native app journeys against the published 0.6.0 package: zenity form editing with ASCII and Unicode text, a file dialog, LibreOffice Writer scrolling and drag selection, a focus change to a second window, failed actions, pause, takeover and resume, and cancellation with cleanup, each with a recorded evidence outcome and an independent image review. Earlier packets verified Flutter fixture screenshots, clicks and teardown; Flutter hot reload was driven separately, not by the lab. Requires Xvfb, xdotool and screenshot tooling; x11vnc is needed for VNC observation. Not native Wayland (tracked in #155), not the user's existing desktop, and not certification of arbitrary desktop apps. |
| Headed browser lab | Linux → isolated headed Chrome/Chromium | Available lab surface, but no successful browser journey is proved by these packets. Unverified for stable support. Requires desktop dependencies, Chrome/Chromium and a live browser session before the DevTools relay starts. |
| Android APK/emulator lab | Linux x86_64 → API 37 x86_64 emulator | Verified Flutter release APK install, launch, taps, screenshots, UI tree, logcat and background/hot resume. Requires Android SDK command-line tools, platform-tools/ADB, emulator, system image, a dedicated AVD and working KVM for the tested setup. Use 3072 MiB guest RAM to reproduce the passing beta.1 setup: 2 GB failed twice, with one confirmed low-memory kill. The beta.1 3 GB result is one run, not a portable minimum or automatic default. No Android hot-reload proof. |
| Agent harnesses | Linux x86_64 → generated Dart MCP and Pickforge MCP | Claude Code, Codex and Pi verified with actual model-driven tool calls. Pi requires `pi-mcp-adapter` and passed on retry. This does not certify browser use or every tool in every harness. |
| Other frameworks and targets | React Native, native iOS, Flutter iOS/web, physical Android devices, ARM Android guests | Unsupported by this evidence; no deep integration or runtime acceptance claim. APK automation is not React Native integration. |
| Other hosts and harnesses | Windows lab, macOS lab, Linux arm64, Intel macOS, Cursor and other agents | Unsupported or unverified. Registration code or a downloadable package does not establish runtime support. |

## MCP setup for agents

Register the MCP server with your coding agent:

```sh
pickforge-lab agents install claude-code   # verified also: codex, pi
pickforge-lab agents list
pickforge-lab agents doctor
```

`agents install` registers only the `pickforge-lab` server. The browser
DevTools relay (`pickforge-lab-browser`) fails to start until a browser session
exists, so it is opt-in: pass `--browser` to register it as well. Without the
flag an existing `pickforge-lab-browser` entry is left exactly as it is, even
if its command differs, and the command reports it as retained (JSON:
`retainedEntries`). Upgrading a legacy `picklab-browser` registration keeps a
browser entry without the flag, because that install already had one.
`agents unlink` removes both entries.

```sh
pickforge-lab agents install claude-code --browser
```

Pi uses `$HOME/.config/mcp/mcp.json`; core Pi needs `pi-mcp-adapter` to load it.
The adapter's shared global config path is fixed and ignores `XDG_CONFIG_HOME`.
Both `pickforge init --harness pi` and `pickforge-lab agents install pi` keep
this location so the adapter can discover the generated config.

Other agents are unverified. For a manual stdio registration:

```json
{
  "mcpServers": {
    "pickforge-lab": {
      "command": "pickforge-lab",
      "args": ["mcp", "serve"]
    }
  }
}
```

Add the browser relay only when the agent should drive lab browser sessions:

```json
{
  "mcpServers": {
    "pickforge-lab-browser": {
      "command": "pickforge-lab",
      "args": ["browser", "devtools-mcp"]
    }
  }
}
```

`pickforge-lab-browser` is static. Each invocation discovers the one live browser session for the agent's project and reads its private CDP socket endpoint in memory, so recreating a session never requires an agent config edit. One relay can attach to a session at a time; a second one fails with an "already attached" error. The relay runs the bundled, exact `chrome-devtools-mcp@1.5.0`; it does not use `npx` or connect to a personal browser. The published soak found that this server fails to initialize without a live browser session; browser journey acceptance remains unverified.

Custom agents can be stored under the Pickforge home's `agents/` dir (default
`~/.pickforge/lab/agents`, override via `PICKFORGE_HOME`):

```sh
pickforge-lab agents add --name my-agent --mcp-command "pickforge-lab mcp serve"
```

## CLI reference

| Group | Commands |
| --- | --- |
| Setup | `doctor`, `init`, `setup lab-user`, `setup android` |
| Sessions | `session create [--title <text>]`, `session status [id]`, `session title <id> <text\|--clear>`, `session destroy <id\|--all>`, `session prune --older-than <duration>\|--all-stopped` |
| Watch | `watch [--session <id>]` prefers the matching native viewer; `--control` starts with control and falls back to an external VNC client |
| Takeover | `takeover status [--session <id>]` |
| Desktop | `desktop windows`, `desktop focus --id <id>` / `--name <name>`, `desktop launch <cmd>`, `desktop exec <cmd>`, `desktop env`, `desktop screenshot`, `desktop wait`, `desktop click <x> <y>`, `desktop move <x> <y>`, `desktop scroll <deltaX> <deltaY>`, `desktop drag <fromX> <fromY> <toX> <toY>`, `desktop double-click <x> <y>`, `desktop type <text>`, `desktop key <keys>` |
| Android | `android start`, `android install-apk <apk> [--wait-ready <s>]`, `android launch-app <pkg> [--wait-ready <s>]`, `android screenshot`, `android tap <x> <y>`, `android swipe <x1> <y1> <x2> <y2> [durationMs]`, `android type <text>`, `android back`, `android home`, `android ui-tree`, `android logcat`, `android adb [args...]` |
| Artifacts | `artifacts list`, `artifacts open <runId>`, `artifacts report [runId]` (shareable HTML path and size; JSON includes `shareReportPath`, `shareReportBytes`, `reportPath`, `outcome`, `device`), `artifacts export [runId]` (glyph frames, pointer track, optional `--video` slideshow) |
| Agents | `agents list`, `agents install <agent> [--browser]`, `agents link <agent> [--browser]`, `agents unlink <agent>`, `agents doctor`, `agents add` |
| Browser | `browser devtools-mcp`, `profile list`, `profile delete <name> [--yes]` |
| MCP | `mcp serve` |
| Update | `update [--check]` |

Session types: `desktop` (Xvfb, optional VNC), `android` (emulator on the dedicated AVD), `desktop+android`, and `browser` (isolated headed Chrome with CDP on a private Unix socket). Most commands accept `--json` for machine-readable output and `--project-dir` to target another project.

Android sessions boot from the AVD's saved state when it has one; the session summary and `session status` report `bootMode` (`warm`, `cold`, or `unknown`). `--cold-boot` skips the saved state (emulator `-no-snapshot-load`) and `--read-only` lets several sessions share one AVD (emulator `-read-only`; such a session cannot save a snapshot). The emulator only shares an AVD when *every* instance on it is read-only: a writable session blocks any further session on that AVD, and Pickforge reports that before spawning. `android launch-app` resolves the package's launcher activity, starts it with `am start -W`, and confirms a process for the package is alive, so a launch that the device silently drops is an error rather than a success. `android install-apk` and `android launch-app` (and the MCP tools) accept an opt-in `--wait-ready <seconds>` / `waitReadySeconds` that waits until guest lowmemorykiller has been quiet for 30 seconds before starting the action, reports each probe as progress, and fails with `guest-not-ready` without installing or launching if the bound is hit. `0` or omitted means no wait on both CLI and MCP. The wait uses `logcat -s lowmemorykiller:I` against the guest clock, treats an unreadable clock or logcat as not quiet, honours MCP cancellation (`aborted`), and keeps each probe inside the remaining wall-clock bound. Pickforge still does not retry a launch the guest drops. On a 2 GB Play-Store image the first launch of a freshly sideloaded APK right after a quickboot restore can be killed while `am start -W` reports it drawn. Pickforge pins `avdmanager` and the emulator to one AVD directory through `ANDROID_AVD_HOME` (defaulting to `~/.android/avd`, or the emulator's `ANDROID_USER_HOME`/`ANDROID_EMULATOR_HOME`/`ANDROID_PREFS_ROOT`/`ANDROID_SDK_HOME` conventions), because `avdmanager` alone honours `XDG_CONFIG_HOME` and the emulator does not. A start that fails names one cause — `avd-missing`, `avd-in-use`, `port-collision`, `snapshot`, `kvm`, `process-exit`, `boot-timeout` (with the adb device state), or `aborted` — with the emulator log path and its last lines, and the same diagnosis is kept in the session record's `meta.androidStartFailure`. Console ports are checked against adb, the per-home reservation registry, and a loopback bind probe before launch, so sessions from different Pickforge homes do not collide.

`session create --vnc` is read-only. `--vnc-control` creates an explicitly writable VNC session up front and does not coordinate with agent input — pause agent activity yourself while using it. For a coordinated, leased handoff instead, use `pickforge-lab watch --control` (see [Supervised pause and human takeover](#supervised-pause-and-human-takeover)), which fails agent input closed for the lease's duration and hands back a fresh screenshot automatically.

Scroll deltas are integer wheel steps: positive `deltaY` scrolls down, negative up; positive `deltaX` scrolls right, negative left (put negative values after `--`, e.g. `pickforge-lab desktop scroll -- 0 -3`). `desktop scroll` accepts `--at <x,y>` to position the pointer first; `desktop drag` accepts `--button` and `--duration <ms>`; `desktop double-click` accepts `--button` and `--interval <ms>`.
`pickforge-lab watch [--session <id>]` opens a live view of a running desktop-capable session.
It prefers `pickforge-viewer` when the binary is on PATH, its version matches the CLI, and a graphical session exists.
The Linux x86_64 installer includes this native viewer.
It reads the session's verified Xvfb display directly, without starting VNC, a bridge, or a browser.
A detached host keeps it running after an automatic launch returns.
Closing the viewer leaves the session running. Session destruction stops both host and viewer.

Without `--session`, `watch` picks the one running desktop-capable session created for this project.
The project is the current directory, or `--project-dir`.
When the project has more than one, it lists their ids and asks for `--session <id>`.
`--session <id>` picks that session, also from another project.
Each viewer shows its session id and project folder name in the window title and on the thumbnail, such as `desk-1a2b3c · my-app`.
A long folder name ends with an ellipsis on the thumbnail.
A session can also have an activity title of at most 80 characters, such as `Pickforge GitHub issues`.
Set it with `session create --title`, change it with `session title <id> <text>`, and remove it with `session title <id> --clear`.
Agents set it through `session_create` and `session_title`.
The viewer shows the title on the thumbnail strip and in the expanded bar, with the session id muted next to it, and updates it within a few seconds of a change.
Each viewer expands, collapses and closes on its own, so viewers for two sessions do not affect each other.

The native window starts as a 384 pixel wide thumbnail.
A click expands it without sending input to the session.
The expanded watch bar has Take control, Fullscreen, Collapse, and Close. Escape collapses in watch mode.
The viewer keeps its last frame and shows the session-ended status when capture ends.
During control, the bar has Return control, Paste, and Fullscreen. Escape goes to the session.

On Hyprland with a Lua or hyprlang config, the window floats and stays pinned in the bottom-right corner without taking initial focus.
Pickforge installs a rule for this launch's exact class and disables it after mapping.
Expand and collapse use `hyprctl` to resize and place the window.
Collapsed native viewers on one monitor form a stack in that corner, with the title strip of each one visible.
Pointing at the stack fans it out upward, and a click expands the chosen viewer.
A viewer that collapses goes to the front of the stack.
Other compositors and the browser fallback place each window on its own, without a stack.

An npm-only install has no native binary and uses the existing noVNC path.
A missing or mismatched viewer also selects that path before any native launch.
The fallback starts a loopback-only, read-only x11vnc server and a bridge with a bundled noVNC page.
It uses Chromium or Google Chrome in an app window, or Firefox in an ordinary window, with a fresh private profile.
Firefox cannot resize its window from the page. Closing a browser viewer leaves VNC and the bridge running.
The bridge exits after 10 minutes without a viewer or request.
Its URL contains a capability token in the fragment and appears on the browser command line. Keep it private.

Viewer launch defaults to manual. Set `viewer.mode` in the global config (`~/.pickforge/lab/config.json` or `$PICKFORGE_HOME/config.json`) to enable automatic launch; a repository `.picklab/config.json` cannot turn on automatic launch:

```json
{ "viewer": { "mode": "auto" } }
```

`session create --viewer` and `session create --no-viewer` override this value for one desktop or browser creation.
Automatic launch uses the same native-first selection and returns after readiness and bounded placement.
Explicit `watch` waits for the viewer to close.
With no graphical session or supported fallback browser, it prints the noVNC URL and an SSH tunnel command.
No matching session produces the create command.
`--viewer` and `--vnc-control` are rejected together before creation.
Automatic viewing is suppressed for an explicitly writable `--vnc-control` session.

## MCP surface

`pickforge-lab mcp serve` exposes tools over stdio, including:

- Sessions: `session_create`, `session_status`, `session_title`, `session_destroy`. `session_create` takes an optional `title`, and `session_title` sets or clears it, so the person watching can tell sessions apart.
- Desktop: `desktop_windows`, `desktop_focus`, `desktop_launch`, `desktop_exec`, `desktop_screenshot`, `desktop_wait`, `desktop_click`, `desktop_move`, `desktop_scroll`, `desktop_drag`, `desktop_double_click`, `desktop_type`, `desktop_key`. All fail closed with a busy error while a human lease is active except `desktop_windows` (window metadata). Screenshots and waits are gated too; each capture holds an agent permit, and a takeover stops a wait capture in flight. `desktop_launch` and `desktop_exec` are gated too: a newly launched client can grab input focus on the shared display, which is exactly what the lease protects against. `desktop_exec` applies the isolated X11 environment and waits for a client window; `desktop_launch` accepts `windowTimeoutMs` with the same 0-300000 ms bounds as `desktop_exec` when waiting for `waitWindow`. `desktop_screenshot` reports display size, image size, scale 1, image-pixel coordinates, and the client-window count, and warns when the count is zero or unavailable because `xdotool` is missing. `desktop_wait` polls until pixels differ from a baseline PNG, sampled pixels stay unchanged for N ms, or a window name substring appears, and records journal status `ok` or `timeout` from the reason it stopped. Pixel change and stability need ImageMagick `convert` or `magick` and compare 8-bit RGB plus dimensions, ignoring PNG timestamps. The wait budget covers captures, compares and window queries; a timed-out compare allows two seconds before SIGKILL and two more before forced pipe closure and settlement, and a capture or window query half a second for each, so at most four extra seconds excluding filesystem and scheduling delays.
- Android: `android_start`, `android_install_apk`, `android_launch_app`, `android_screenshot`, `android_tap`, `android_swipe`, `android_type`, `android_back`, `android_home`, `android_get_ui_tree`, `android_logcat`, `android_run_adb`, `android_device_state`. `android_device_state` (and CLI `pickforge-lab android device-state`) inspects or drives emulator fold/unfold, foldable posture, Resizable display presets, and screen rotation without relaunching the app, fails explicitly when unsupported, and restores recorded defaults on `--reset`/`reset: true` or session teardown (see [Android device controls](docs/android-device-controls.md)). `android_swipe` runs `input swipe` from `fromX`,`fromY` to `toX`,`toY` in device pixels, from 0 to 16383, with an optional `durationMs` from 0 to 10000; evidence records both endpoints. `android_get_ui_tree` returns a compact tree by default: one line per node that has text, a content description (`desc=`), a resource id or an action, indented under its kept ancestors. Bounds stay `[left,top][right,bottom]` in device pixels for `android_tap`, and `density` gives the dpi, so dp = px × 160 / density. Compact output also attaches heuristic accessibility findings (clickable targets smaller than 48dp and clickable controls without text, content description, or hint on themselves or non-clickable descendants) plus `#352`-compatible `checks` with clipping, overlap, and contrast reported as `unknown` (pass `accessibility: false` to omit). These checks are heuristic only; use Google's Accessibility Test Framework (ATF) for full native Android accessibility coverage, as axe covers web content only (see [Android accessibility heuristics](docs/android-accessibility.md)). The output stops at `maxChars` (default 20000) and says when it truncates. An empty dump is reported as `empty`. `raw: true` returns the redacted uiautomator XML, limited to 200000 characters by default. The CLI `android ui-tree` matches `android_get_ui_tree`: compact output by default with `density` and truncation metadata, plus `--raw` and `--max-chars`.
- Artifacts: `artifact_list`, `artifact_report`
- Takeover: `request_takeover` asks for human help through the native viewer. `takeover_status` checks whether a session is under human control. `takeover_wait` waits for return and supplies a fresh screenshot. All can be called during control (see [Supervised pause and human takeover](#supervised-pause-and-human-takeover)).
- User: `request_user_input` — ask the human a question (via MCP elicitation when the client supports it) and wait for the answer; never used for secrets

Resources, addressable as `pickforge://` URIs:

- `pickforge://runs` — recorded runs with latest acceptance outcome status (or null)
- `pickforge://runs/{runId}/manifest` — run manifest, including device metadata when known
- `pickforge://runs/{runId}/screenshots/{name}` — screenshots
- `pickforge://runs/{runId}/logs/{name}` — logs
- `pickforge://runs/{runId}/actions` — sanitized action timeline JSON
- `pickforge://runs/{runId}/report` — linked HTML viewer; its local path is `artifact_report.reportPath`. The larger share report is available by local path only, through `shareReportPath` and `shareReportBytes`.
- `pickforge://sessions/{sessionId}/status` — session liveness
  The status includes a read-only viewer endpoint/readiness report when VNC is
  present. MCP may open the native viewer only with global `viewer.mode: "auto"`, a matching binary, and a graphical session.

Prompts: `test-flutter-desktop-visually`, `debug-android-apk`, `run-visual-regression-check`, `device_pass`, and `preview-flutter-component`.

`preview-flutter-component` (required `widget`, optional `states` and
`viewports`) renders one Flutter widget without the full app. It checks text
scaling, semantics and overflow in a temporary widget-test harness, and views
the Flutter Widget Previewer, or a temporary web entrypoint as a fallback, in
a Pickforge browser session. It captures each state at 390, 768 and 1440
logical pixels by default and removes every file it generated.

## Architecture

A Rust integration CLI and TypeScript lab monorepo. The npm package `pickforge`
bundles the TypeScript packages; the installer adds the separate Rust binary.

| Package | Role |
| --- | --- |
| `crates/pickforge-cli` | Rust Flutter diagnostics, integration setup and evidence recording |
| `packages/core` | Config, sessions, artifacts, manifests, process supervision |
| `packages/desktop-linux` | Xvfb, VNC, window, input, and screenshot automation |
| `packages/android` | AVD, emulator, ADB, UIAutomator, and logcat orchestration |
| `packages/browser` | Isolated Chrome sessions and the session-aware DevTools MCP relay |
| `packages/mcp-server` | MCP tools, resources, and prompts |
| `packages/agent-installers` | Codex, Claude Code, Cursor, Pi, and custom agent registration |
| `packages/cli` | The `pickforge-lab` and `pickforge-mcp` binaries |

## Security model

- MCP tools never invoke sudo. Privileged provisioning happens only through the CLI (`pickforge-lab setup lab-user`, or `init` with explicit `--create-lab-user`), with explicit consent (`--yes` or a prompt).
- Privileged provisioning commands run through graphical `sudo` (`sudo -A`) on Linux, never a plain terminal password prompt: Pickforge detects a graphical session (`WAYLAND_DISPLAY`/`DISPLAY`) and a `SUDO_ASKPASS` helper (your own `SUDO_ASKPASS`, or the first of `ksshaskpass`/`ssh-askpass`/`lxqt-openssh-askpass`/the standard distro paths) before spawning anything privileged, and injects `SUDO_ASKPASS` — the only environment variable this feature ever adds — into that one command. Pickforge never ships, generates, or installs its own askpass helper, and never captures, logs, or persists the password prompt. macOS/Windows are out of scope for this release: no graphical prompt is attempted there. If no graphical session or helper is available (headless, SSH, CI, or a missing helper), or the platform isn't Linux, the command fails closed with an actionable error naming the manual fallback — run the same command yourself with `sudo` in a terminal. A cancelled or denied graphical prompt surfaces as a distinct failure with no automatic retry, and nothing about the prompt is written to logs, config, or run artifacts.
- All user inputs are spawned as argument arrays — never interpolated into shell strings.
- The DevTools relay validates the installed upstream package name, exact version, declared bin, and confined real path before spawning Node with an argument array. It connects only to the session's own CDP socket, and it fails every tool call once that session ends.
- Relay stdout is protocol-only. A pending JSON-RPC record is capped at 16 MiB. Upstream diagnostic lines are capped at 64 KiB, redacted, and forwarded only to stderr; an over-limit line is dropped with a safe notice. Upstream update checks and usage statistics are disabled.
- VNC binds to loopback only by default: `x11vnc` is started with `-localhost`, so the server listens on `127.0.0.1` and is not reachable from the network. Tunnel over SSH for remote access. Normal `--vnc` and fallback `pickforge-lab watch` observation is server-enforced read-only (`-viewonly`); viewer exit never stops the session or its Xvfb/VNC processes. The `watch` page also sets noVNC to view-only and catches every pointer event above the canvas, but the read-only server is the boundary. Its bridge listens on `127.0.0.1` only and needs a per-bridge capability token for the WebSocket and the window API. The token travels in the URL fragment, so page requests never carry it, but it is on the viewer browser's command line, which other local processes can read. The page loads only bundled same-origin files under a restrictive Content Security Policy. `--vnc-control` is an explicit, persistent writable escape hatch for human secret entry and does not coordinate with agent input. `pickforge-lab watch --control` is the coordinated alternative: an atomic, TTL-bounded lease gates native viewer input or a temporary writable VNC fallback, and every agent desktop-input call (including `desktop_launch` and `desktop_exec`, which could otherwise grab input focus on the shared display) and DevTools relay request fails closed (a live human lease is checked immediately before delivery) for as long as it is held. A crash on either side is reclaimed actively — the controlling process force-ends on the first failed lease renewal (never waiting for the viewer to close) and carries a hard deadline timer at the lease's `expiresAt` as a backstop; a detached watchdog process, immune to a `SIGKILL` of its parent, independently polls and stops a stale writable VNC. Writable VNC never outlives its lease in wall-clock terms, on any exit path.
- Artifacts are redacted by default: logcat output strips tokens and secrets before it is stored or returned. Only `android adb` is raw, and it says so.
- Evidence timelines persist only allowlisted metadata; typed values become length/type metadata, and network headers, bodies, and URL queries are dropped. Static HTML reports escape page-controlled text and use a no-network CSP that admits exactly one inline script by sha256 hash. Device and scenario filters, capture inspection, and the navigation links stay usable with scripts blocked; text search and arrow-key browsing need that pinned script.
- Screenshot files contain raw pixels and cannot be redacted. Avoid explicit captures on screens containing secrets, and use `evidence.enabled: false` when an action timeline is not appropriate. See [SECURITY.md](SECURITY.md#recorded-evidence-and-screenshots).
- Pickforge provisions a dedicated locked lab user (`pickforge-lab`) and a dedicated AVD (`pickforge-avd`) so lab workloads do not borrow your personal resources. Running session processes under the lab user is planned post-MVP.
- Agent config edits are atomic, with backups of the previous config.

## Development

```sh
bun install
npm run build       # bundle all packages
npm run typecheck
npx vitest run
```

## License

MIT — see [LICENSE](LICENSE).

---

<p align="center">
  <a href="https://pickforge.dev">
    <img src="https://raw.githubusercontent.com/pickforge/pickforge/main/assets/brand/pickforge-studio-footer.svg" alt="Pickforge Studio" width="100%">
  </a>
</p>
