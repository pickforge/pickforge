# Adaptive Layout Recipes for the Device Pass

A single default phone or desktop capture misses regressions that show up under large text, dark themes, right-to-left (RTL) scripts, unfolded foldables, narrow browser viewports, or high-DPI desktops. Extend any `device_pass` run with the three-case matrix below, reset every setting you changed even after a failure, and record both requested and observed device state on each capture (`#352`).

## Default adaptive matrix

Run the same scoped user journey across three default cases unless the change explicitly targets a narrower surface:

| Case | Target | Key settings |
| --- | --- | --- |
| 1. Phone | Portrait phone (Android emulator or mobile browser emulation) | Default font scale (`1.0`), light theme, default LTR locale |
| 2. Unfolded foldable | Unfolded foldable / tablet width (`android_device_state --session <id> --fold unfolded` or `--display-preset unfolded`; wide touch viewport on browser) | Inner wide screen; check two-pane continuity, rotation, and reflow |
| 3. Stress phone | Portrait phone | `200%` font scale (`2.0`), dark mode, RTL locale (for example `ar-EG`) |

Always inspect the saved screenshots for clipped text, truncated buttons, horizontal overflow, overlapping elements, wrong reading order, and unreadable contrast.

---

## Android emulator recipes (plain `adb` + `#355` device controls)

Use Pickforge's `#355` controls (`android_device_state` MCP tool or `pickforge-lab android device-state --session <id>`) for fold, posture, Resizable display preset, and rotation. Use plain `adb` commands for font scale, dark mode, and locale.

Always bind every command to an explicit Pickforge `--session` and verify that the session's serial matches `ANDROID_SERIAL` (if set) before changing anything, so multiple running Android sessions can never interfere with each other.

### What restarts the app

| Setting | Command (`adb -s "$SERIAL" shell ...`) | Observe command | Restarts app? |
| --- | --- | --- | --- |
| Fold / posture / preset / rotation | `pickforge-lab android device-state --session "$SESSION" --fold unfolded` (or `--display-preset unfolded`, `--rotation 90`) | `pickforge-lab android device-state --session "$SESSION" --json` | Live via `adb emu` (configuration change; no process kill) |
| Font scale (`200%`) | `settings put system font_scale 2.0` | `settings get system font_scale` | Live configuration change (`fontScale`); activities that do not handle `fontScale` are recreated. Force-stop and relaunch if the app caches text metrics at startup. |
| Dark mode | `cmd uimode night yes` | `cmd uimode night` | Live configuration change (`uiMode`); recreates activities unless handled in-place. No full process restart required. |
| Per-app RTL locale (API 33+) | `cmd locale set-app-locales "$PKG" --locales ar-EG` | `cmd locale get-app-locales "$PKG"` | **Yes** — recreates/restarts the target app's activities so resources and layout direction reload. |
| Force RTL layout direction (layout preview) | `settings put global debug.force_rtl 1` | `settings get global debug.force_rtl` | **Relaunch recommended** (`am force-stop "$PKG"` then launch) so existing views pick up RTL direction consistently. Keeps current language strings. |

> **System-wide locale fallback (older or userdebug emulators):** `cmd locale set-app-locales` requires Android 13+ (API 33+) and app-declared locales (`android:localeConfig` or `AppCompatDelegate`). On older userdebug emulators where per-app locales are unavailable, `debug.force_rtl 1` previews RTL layout without changing strings; changing `persist.sys.locale` requires broadcasting `LOCALE_CHANGED` and restarting the app. Never assume RTL applied without checking the observed screenshot and UI tree.

### Runnable Android recipe with baseline tracking and reset on failure

Read baselines before mutating, track which settings this run actually changed, restore only those settings in an `EXIT` trap, and report cleanup failures so a failed check never silently leaves mutated state in the emulator or its Quick Boot snapshot:

```bash
#!/usr/bin/env bash
set -euo pipefail

SESSION="${PICKFORGE_SESSION:?set PICKFORGE_SESSION to the Pickforge Android session id}"
PKG="${APP_PACKAGE:?set APP_PACKAGE, e.g. com.example.app}"

STATE_JSON="$(pickforge-lab android device-state --session "$SESSION" --json)"
SERIAL="$(printf '%s' "$STATE_JSON" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (!d.serial) process.exit(1); process.stdout.write(d.serial);')"
if [[ -n "${ANDROID_SERIAL:-}" && "$ANDROID_SERIAL" != "$SERIAL" ]]; then
  echo "error: ANDROID_SERIAL ($ANDROID_SERIAL) does not match session $SESSION ($SERIAL)" >&2
  exit 1
fi

read_app_locales() {
  local raw
  raw="$(adb -s "$SERIAL" shell cmd locale get-app-locales "$PKG" 2>/dev/null | tr -d '\r')" || return 1
  [[ "$raw" == *"["*"]"* ]] || return 1
  printf '%s' "$raw" | sed -n 's/.*\[\([^]]*\)\].*/\1/p' | tr -d ' '
}

ORIG_FONT_SCALE="$(adb -s "$SERIAL" shell settings get system font_scale | tr -d '\r')"
ORIG_NIGHT="$(adb -s "$SERIAL" shell cmd uimode night | awk '{print $NF}' | tr -d '\r')"
case "$ORIG_NIGHT" in
  yes|no|auto|custom_schedule|custom_bedtime) ;;
  *)
    echo "error: unrecognized uimode night baseline ($ORIG_NIGHT) on $SERIAL" >&2
    exit 1
    ;;
esac
ORIG_FORCE_RTL="$(adb -s "$SERIAL" shell settings get global debug.force_rtl | tr -d '\r')"
HAVE_ORIG_APP_LOCALES=0
ORIG_APP_LOCALES=""
if ORIG_APP_LOCALES="$(read_app_locales)"; then
  HAVE_ORIG_APP_LOCALES=1
fi

CHANGED_DEVICE_STATE=0
CHANGED_FONT_SCALE=0
CHANGED_NIGHT=0
CHANGED_APP_LOCALES=0
CHANGED_FORCE_RTL=0

reset_android_state() {
  local rc=$?
  local cleanup_failed=0
  set +e

  if [[ "$CHANGED_DEVICE_STATE" -eq 1 ]]; then
    if ! pickforge-lab android device-state --session "$SESSION" --reset >/dev/null; then
      echo "cleanup error: failed to reset device-state for session $SESSION" >&2
      cleanup_failed=1
    fi
  fi
  if [[ "$CHANGED_FONT_SCALE" -eq 1 ]]; then
    if [[ -z "$ORIG_FONT_SCALE" || "$ORIG_FONT_SCALE" == "null" ]]; then
      if ! adb -s "$SERIAL" shell settings delete system font_scale >/dev/null; then
        echo "cleanup error: failed to delete system font_scale on $SERIAL" >&2
        cleanup_failed=1
      fi
    elif ! adb -s "$SERIAL" shell settings put system font_scale "$ORIG_FONT_SCALE" >/dev/null; then
      echo "cleanup error: failed to restore font_scale=$ORIG_FONT_SCALE on $SERIAL" >&2
      cleanup_failed=1
    fi
  fi
  if [[ "$CHANGED_NIGHT" -eq 1 ]]; then
    if ! adb -s "$SERIAL" shell cmd uimode night "$ORIG_NIGHT" >/dev/null; then
      echo "cleanup error: failed to restore uimode night=$ORIG_NIGHT on $SERIAL" >&2
      cleanup_failed=1
    fi
  fi
  if [[ "$CHANGED_APP_LOCALES" -eq 1 ]]; then
    if [[ -n "$ORIG_APP_LOCALES" ]]; then
      if ! adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales "$ORIG_APP_LOCALES" >/dev/null; then
        echo "cleanup error: failed to restore app locales ($ORIG_APP_LOCALES) for $PKG on $SERIAL" >&2
        cleanup_failed=1
      fi
    else
      if ! adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" >/dev/null; then
        echo "cleanup error: failed to clear app locales for $PKG on $SERIAL" >&2
        cleanup_failed=1
      fi
    fi
  fi
  if [[ "$CHANGED_FORCE_RTL" -eq 1 ]]; then
    if [[ -z "$ORIG_FORCE_RTL" || "$ORIG_FORCE_RTL" == "null" ]]; then
      if ! adb -s "$SERIAL" shell settings delete global debug.force_rtl >/dev/null; then
        echo "cleanup error: failed to delete global debug.force_rtl on $SERIAL" >&2
        cleanup_failed=1
      fi
    elif ! adb -s "$SERIAL" shell settings put global debug.force_rtl "$ORIG_FORCE_RTL" >/dev/null; then
      echo "cleanup error: failed to restore debug.force_rtl=$ORIG_FORCE_RTL on $SERIAL" >&2
      cleanup_failed=1
    fi
  fi

  if [[ "$rc" -eq 0 && "$cleanup_failed" -ne 0 ]]; then
    exit 1
  fi
  exit "$rc"
}
trap reset_android_state EXIT

assert_portrait_phone() {
  local json
  json="$(pickforge-lab android device-state --session "$SESSION" --json)"
  printf '%s' "$json" | node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const s = d.state ?? d;
    const ds = String(s.deviceState ?? "").trim().toLowerCase();
    const badPosture = ds !== "" && ds !== "closed" && ds !== "folded";
    const wrongPreset = s.displayPreset && s.displayPreset !== "phone";
    if (s.rotation !== 0 || !(s.width > 0 && s.height > 0 && s.width < s.height) || badPosture || wrongPreset) {
      console.error("error: expected portrait phone baseline, observed:", JSON.stringify(s));
      process.exit(1);
    }
  '
}

# Case 1: Phone baseline (enforce portrait phone geometry, 1.0 font, light mode,
# and LTR explicitly; cleanup restores the pre-run baselines saved above).
if ! assert_portrait_phone >/dev/null 2>&1; then
  # Normalize foldable/Resizable/landscape emulators to portrait phone and arm --reset after success.
  pickforge-lab android device-state --session "$SESSION" --rotation 0
  CHANGED_DEVICE_STATE=1
  pickforge-lab android device-state --session "$SESSION" --fold folded 2>/dev/null || \
    pickforge-lab android device-state --session "$SESSION" --display-preset phone 2>/dev/null || true
fi
assert_portrait_phone
CHANGED_FONT_SCALE=1
adb -s "$SERIAL" shell settings put system font_scale 1.0
CHANGED_NIGHT=1
adb -s "$SERIAL" shell cmd uimode night no
if [[ "$HAVE_ORIG_APP_LOCALES" -eq 1 && -n "$ORIG_APP_LOCALES" ]]; then
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG"
  CHANGED_APP_LOCALES=1
fi
CHANGED_FORCE_RTL=1
adb -s "$SERIAL" shell settings put global debug.force_rtl 0
adb -s "$SERIAL" shell am force-stop "$PKG"
adb -s "$SERIAL" shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 >/dev/null
# ... run journey, capture screenshot + UI tree + logcat ...

# Case 2: Unfolded foldable (or Resizable AVD `--display-preset unfolded`).
# Arm --reset only after a device-state mutation succeeds and records its baseline.
if pickforge-lab android device-state --session "$SESSION" --fold unfolded 2>/dev/null; then
  CHANGED_DEVICE_STATE=1
else
  pickforge-lab android device-state --session "$SESSION" --display-preset unfolded
  CHANGED_DEVICE_STATE=1
fi
pickforge-lab android device-state --session "$SESSION" --json
# ... run journey, capture screenshot + UI tree + logcat ...

# Case 3: Stress phone (return to portrait phone geometry, then apply 200% font,
# dark mode, and RTL; the EXIT trap runs --reset once at the end to restore pre-run state).
pickforge-lab android device-state --session "$SESSION" --fold folded 2>/dev/null || \
  pickforge-lab android device-state --session "$SESSION" --display-preset phone 2>/dev/null || true
assert_portrait_phone
CHANGED_FONT_SCALE=1
adb -s "$SERIAL" shell settings put system font_scale 2.0
CHANGED_NIGHT=1
adb -s "$SERIAL" shell cmd uimode night yes
if [[ "$HAVE_ORIG_APP_LOCALES" -eq 1 ]] && \
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales ar-EG; then
  CHANGED_APP_LOCALES=1
else
  CHANGED_FORCE_RTL=1
  adb -s "$SERIAL" shell settings put global debug.force_rtl 1
fi
adb -s "$SERIAL" shell am force-stop "$PKG"
adb -s "$SERIAL" shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 >/dev/null

# Verify observed settings before capturing evidence
adb -s "$SERIAL" shell settings get system font_scale
adb -s "$SERIAL" shell cmd uimode night
adb -s "$SERIAL" shell cmd locale get-app-locales "$PKG" || true
# ... run journey, capture screenshot + UI tree + logcat ...
```

---

## Replaying a Maestro flow across the matrix

When the repository already has a deterministic Maestro YAML flow (for example `flows/checkout.yaml`), resolve the emulator serial from the explicit Pickforge session, replay that same flow in each matrix state, and restore only settings modified by this run:

```bash
#!/usr/bin/env bash
set -euo pipefail

SESSION="${PICKFORGE_SESSION:?set PICKFORGE_SESSION to the Pickforge Android session id}"
PKG="${APP_PACKAGE:?set APP_PACKAGE}"
FLOW="${MAESTRO_FLOW:-flows/checkout.yaml}"

STATE_JSON="$(pickforge-lab android device-state --session "$SESSION" --json)"
SERIAL="$(printf '%s' "$STATE_JSON" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (!d.serial) process.exit(1); process.stdout.write(d.serial);')"
if [[ -n "${ANDROID_SERIAL:-}" && "$ANDROID_SERIAL" != "$SERIAL" ]]; then
  echo "error: ANDROID_SERIAL ($ANDROID_SERIAL) does not match session $SESSION ($SERIAL)" >&2
  exit 1
fi

read_app_locales() {
  local raw
  raw="$(adb -s "$SERIAL" shell cmd locale get-app-locales "$PKG" 2>/dev/null | tr -d '\r')" || return 1
  [[ "$raw" == *"["*"]"* ]] || return 1
  printf '%s' "$raw" | sed -n 's/.*\[\([^]]*\)\].*/\1/p' | tr -d ' '
}

ORIG_FONT_SCALE="$(adb -s "$SERIAL" shell settings get system font_scale | tr -d '\r')"
ORIG_NIGHT="$(adb -s "$SERIAL" shell cmd uimode night | awk '{print $NF}' | tr -d '\r')"
case "$ORIG_NIGHT" in
  yes|no|auto|custom_schedule|custom_bedtime) ;;
  *)
    echo "error: unrecognized uimode night baseline ($ORIG_NIGHT) on $SERIAL" >&2
    exit 1
    ;;
esac
ORIG_FORCE_RTL="$(adb -s "$SERIAL" shell settings get global debug.force_rtl | tr -d '\r')"
HAVE_ORIG_APP_LOCALES=0
ORIG_APP_LOCALES=""
if ORIG_APP_LOCALES="$(read_app_locales)"; then
  HAVE_ORIG_APP_LOCALES=1
fi

CHANGED_DEVICE_STATE=0
CHANGED_FONT_SCALE=0
CHANGED_NIGHT=0
CHANGED_APP_LOCALES=0
CHANGED_FORCE_RTL=0

reset_state() {
  local rc=$?
  local cleanup_failed=0
  set +e

  if [[ "$CHANGED_DEVICE_STATE" -eq 1 ]]; then
    pickforge-lab android device-state --session "$SESSION" --reset >/dev/null || {
      echo "cleanup error: failed to reset device-state for session $SESSION" >&2
      cleanup_failed=1
    }
  fi
  if [[ "$CHANGED_FONT_SCALE" -eq 1 ]]; then
    if [[ -z "$ORIG_FONT_SCALE" || "$ORIG_FONT_SCALE" == "null" ]]; then
      adb -s "$SERIAL" shell settings delete system font_scale >/dev/null || {
        echo "cleanup error: failed to delete system font_scale on $SERIAL" >&2
        cleanup_failed=1
      }
    else
      adb -s "$SERIAL" shell settings put system font_scale "$ORIG_FONT_SCALE" >/dev/null || {
        echo "cleanup error: failed to restore font_scale=$ORIG_FONT_SCALE on $SERIAL" >&2
        cleanup_failed=1
      }
    fi
  fi
  if [[ "$CHANGED_NIGHT" -eq 1 ]]; then
    adb -s "$SERIAL" shell cmd uimode night "$ORIG_NIGHT" >/dev/null || {
      echo "cleanup error: failed to restore uimode night=$ORIG_NIGHT on $SERIAL" >&2
      cleanup_failed=1
    }
  fi
  if [[ "$CHANGED_APP_LOCALES" -eq 1 ]]; then
    if [[ -n "$ORIG_APP_LOCALES" ]]; then
      adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales "$ORIG_APP_LOCALES" >/dev/null || {
        echo "cleanup error: failed to restore app locales ($ORIG_APP_LOCALES) for $PKG on $SERIAL" >&2
        cleanup_failed=1
      }
    else
      adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" >/dev/null || {
        echo "cleanup error: failed to clear app locales for $PKG on $SERIAL" >&2
        cleanup_failed=1
      }
    fi
  fi
  if [[ "$CHANGED_FORCE_RTL" -eq 1 ]]; then
    if [[ -z "$ORIG_FORCE_RTL" || "$ORIG_FORCE_RTL" == "null" ]]; then
      adb -s "$SERIAL" shell settings delete global debug.force_rtl >/dev/null || {
        echo "cleanup error: failed to delete global debug.force_rtl on $SERIAL" >&2
        cleanup_failed=1
      }
    else
      adb -s "$SERIAL" shell settings put global debug.force_rtl "$ORIG_FORCE_RTL" >/dev/null || {
        echo "cleanup error: failed to restore debug.force_rtl=$ORIG_FORCE_RTL on $SERIAL" >&2
        cleanup_failed=1
      }
    fi
  fi

  if [[ "$rc" -eq 0 && "$cleanup_failed" -ne 0 ]]; then
    exit 1
  fi
  exit "$rc"
}
trap reset_state EXIT

assert_portrait_phone() {
  local json
  json="$(pickforge-lab android device-state --session "$SESSION" --json)"
  printf '%s' "$json" | node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const s = d.state ?? d;
    const ds = String(s.deviceState ?? "").trim().toLowerCase();
    const badPosture = ds !== "" && ds !== "closed" && ds !== "folded";
    const wrongPreset = s.displayPreset && s.displayPreset !== "phone";
    if (s.rotation !== 0 || !(s.width > 0 && s.height > 0 && s.width < s.height) || badPosture || wrongPreset) {
      console.error("error: expected portrait phone baseline, observed:", JSON.stringify(s));
      process.exit(1);
    }
  '
}

# 1. Phone baseline (enforce portrait phone geometry, 1.0 font, light mode, and
# LTR explicitly so an unfolded, landscape, dark, or scaled emulator is never
# mislabeled as a phone baseline).
if ! assert_portrait_phone >/dev/null 2>&1; then
  pickforge-lab android device-state --session "$SESSION" --rotation 0
  CHANGED_DEVICE_STATE=1
  pickforge-lab android device-state --session "$SESSION" --fold folded 2>/dev/null || \
    pickforge-lab android device-state --session "$SESSION" --display-preset phone 2>/dev/null || true
fi
assert_portrait_phone
CHANGED_FONT_SCALE=1
adb -s "$SERIAL" shell settings put system font_scale 1.0
CHANGED_NIGHT=1
adb -s "$SERIAL" shell cmd uimode night no
if [[ "$HAVE_ORIG_APP_LOCALES" -eq 1 && -n "$ORIG_APP_LOCALES" ]]; then
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG"
  CHANGED_APP_LOCALES=1
fi
CHANGED_FORCE_RTL=1
adb -s "$SERIAL" shell settings put global debug.force_rtl 0
adb -s "$SERIAL" shell am force-stop "$PKG"
maestro --device "$SERIAL" test "$FLOW"

# 2. Unfolded foldable (or Resizable AVD `--display-preset unfolded`).
# Arm --reset only after a device-state mutation succeeds and records its baseline.
if pickforge-lab android device-state --session "$SESSION" --fold unfolded 2>/dev/null; then
  CHANGED_DEVICE_STATE=1
else
  pickforge-lab android device-state --session "$SESSION" --display-preset unfolded
  CHANGED_DEVICE_STATE=1
fi
maestro --device "$SERIAL" test "$FLOW"

# 3. Stress phone (return to portrait phone geometry, then apply 200% font,
# dark mode, and RTL; the EXIT trap runs --reset once at the end to restore pre-run state).
pickforge-lab android device-state --session "$SESSION" --fold folded 2>/dev/null || \
  pickforge-lab android device-state --session "$SESSION" --display-preset phone 2>/dev/null || true
assert_portrait_phone
CHANGED_FONT_SCALE=1
adb -s "$SERIAL" shell settings put system font_scale 2.0
CHANGED_NIGHT=1
adb -s "$SERIAL" shell cmd uimode night yes
if [[ "$HAVE_ORIG_APP_LOCALES" -eq 1 ]] && \
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales ar-EG; then
  CHANGED_APP_LOCALES=1
else
  CHANGED_FORCE_RTL=1
  adb -s "$SERIAL" shell settings put global debug.force_rtl 1
fi
adb -s "$SERIAL" shell am force-stop "$PKG"
maestro --device "$SERIAL" test "$FLOW"
```

> **Maestro vs. Android CLI Journeys:** Use Maestro YAML flows when you want **deterministic replay** of the exact same steps across matrix states. **Android CLI Journeys are agent-interpreted tests, not deterministic replay** — an LLM decides actions at runtime, so two runs under different layouts may follow different paths. Record honestly which runner executed each matrix case.

---

## Browser session recipe (DevTools `emulate` and `resize_page`)

Inside an isolated Pickforge browser session (`session_create` with `type: "browser"` and the DevTools MCP server), drive viewport, device pixel ratio (DPR), and color scheme with `emulate` and `resize_page`:

1. **Record the baseline** window dimensions before mutating (via `evaluate_script`):

```js
() => ({
  width: window.innerWidth,
  height: window.innerHeight,
})
```

   Save `ORIG_WIDTH` and `ORIG_HEIGHT` for the reset step.
2. **Apply each matrix case**:
   - **Phone (`390x844`, DPR 3, mobile touch, light, 100% text)**:
     - Call `emulate` with `{"viewport": "390x844x3,mobile,touch", "colorScheme": "light"}`.
     - Note: Chromium desktop windows enforce a minimum window width, so use `emulate` (not `resize_page` alone) for narrow phone widths and DPR overrides. Use `resize_page` (`{"width": 1280, "height": 800}` or `{"width": 840, "height": 900}`) when resizing the top-level browser content area without mobile emulation.
   - **Unfolded / tablet (`840x900`, DPR 2, touch, light, 100% text)**:
     - Call `resize_page` with `{"width": 840, "height": 900}` and `emulate` with `{"viewport": "840x900x2,touch", "colorScheme": "light"}`.
   - **Stress phone (`390x844`, DPR 3, 200% text, dark, RTL)**:
     - Call `emulate` with `{"viewport": "390x844x3,mobile,touch", "colorScheme": "dark"}`.
     - For RTL verification on the web, navigate to an RTL route/locale supported by the app **before** applying DOM style overrides (a full navigation discards inline styles, and `navigator.language` alone does not flip page direction; record the case as **partial** if the app has no RTL route).
     - On the loaded destination document — and again **after every full navigation or reload** during the stress journey (since a new document discards inline overrides) — save that document's own original inline root `font-size` declaration on its `window` (only once per document) and double its computed baseline root font size via `evaluate_script` (Chrome DevTools MCP does not expose a native browser page-zoom tool, and a bare CSS `200%` resolves against the browser default rather than an app-set root size):

```js
() => {
  const root = document.documentElement;
  if (!window.__pfRootFontOrig) {
    window.__pfRootFontOrig = {
      value: root.style.getPropertyValue("font-size"),
      priority: root.style.getPropertyPriority("font-size"),
      basePx: Number.parseFloat(getComputedStyle(root).fontSize),
    };
  }
  const { basePx } = window.__pfRootFontOrig;
  const target = Number.isFinite(basePx) ? `${basePx * 2}px` : "200%";
  root.style.setProperty("font-size", target, "important");
  return {
    baseFontSize: Number.isFinite(basePx) ? `${basePx}px` : null,
    appliedRootFontSize: getComputedStyle(root).fontSize,
  };
}
```

       Verify in step 3 (and after any full navigation or reload) that `rootFontSize` doubled from `baseFontSize`, and inspect the screenshot to confirm body text actually scaled; if the app uses fixed `px` typography or native browser zoom is unavailable, record this stress case as **partial** rather than claiming full 200% text-scale coverage.
3. **Observe the actual rendered settings** on the page before capturing screenshots (via `evaluate_script`):

```js
() => ({
  width: window.innerWidth,
  height: window.innerHeight,
  dpr: window.devicePixelRatio,
  rootFontSize: getComputedStyle(document.documentElement).fontSize,
  darkMode: window.matchMedia("(prefers-color-scheme: dark)").matches,
  dir: document.documentElement.dir || getComputedStyle(document.documentElement).direction,
  locale: document.documentElement.lang || navigator.language,
})
```

4. **Always reset on completion or failure**:
   - Restore the current document's original inline root `font-size` declaration and `!important` priority **only if** the override was recorded on that same document (`window.__pfRootFontOrig`), so cleanup never applies an earlier document's declaration after a navigation:

```js
() => {
  const saved = window.__pfRootFontOrig;
  if (!saved) return;
  const root = document.documentElement;
  if (saved.value) {
    root.style.setProperty("font-size", saved.value, saved.priority);
  } else {
    root.style.removeProperty("font-size");
  }
  delete window.__pfRootFontOrig;
}
```

   - Call `emulate` with `{"colorScheme": "auto", "viewport": ""}` to clear color-scheme and viewport overrides, and call `resize_page` with `{"width": ORIG_WIDTH, "height": ORIG_HEIGHT}` using the baseline dimensions recorded in step 1 (even when a check fails), then finish with `session_destroy`.
5. **Lighthouse caveat**:
   - `lighthouse_audit` runs in its own `navigation` (reload) or `snapshot` mode using its own `desktop` or `mobile` device preset, independent of the active `emulate` viewport, color scheme, or interactive journey state.
   - **Never present a Lighthouse report as proof of the journey's device state.** Store it only as a supplemental `report` artifact (`origin: "lighthouse"`) alongside the journey's own screenshots and observed state capture.

---

## Linux desktop session recipe (scale, dark theme, and locale)

Inside an isolated Pickforge Linux desktop session (`session_create` with `type: "desktop"`), each session already owns a private X11 `DISPLAY`, `HOME`, and `XDG_CONFIG_HOME` / `XDG_DATA_HOME`. Pass per-process overrides through `desktop_launch` `env` (preferred, because they cannot leak to later launches) and revert any session-scoped `gsettings` or `xrdb` changes even on failure.

### Toolkit behavior and restart requirements

| Toolkit / runtime | Scale setting | Dark theme setting | Locale / RTL setting | Needs app restart? |
| --- | --- | --- | --- | --- |
| **GTK 3** | `GDK_SCALE=2` (integer), `GDK_DPI_SCALE=1` (or `1.5` for text) | `GTK_THEME=Adwaita:dark` or `gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark'` | `LANG=ar_EG.UTF-8`, `LC_ALL=ar_EG.UTF-8`, `LANGUAGE=ar` | **Yes** for env vars (`GDK_SCALE`, `GDK_DPI_SCALE`, `GTK_THEME`, `LANG`). `gsettings` may update theme live if a settings daemon/portal is active, otherwise restart. |
| **GTK 4 / libadwaita** | `GDK_SCALE=2`, `GDK_DPI_SCALE=1` | `gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark'` (or `ADW_DEBUG_COLOR_SCHEME=prefer-dark` for testing) | `LANG=ar_EG.UTF-8`, `LC_ALL=ar_EG.UTF-8`, `LANGUAGE=ar` | **Yes** for scale and locale; `gsettings` color-scheme can update live when portal-backed, otherwise restart. |
| **Qt 5 / Qt 6** | `QT_SCALE_FACTOR=2` (or `QT_FONT_DPI=192`) | `QT_QPA_PLATFORMTHEME` / dark style or `gsettings` portal (Qt 6.5+ `color-scheme`) | `LANG=ar_EG.UTF-8`, `LC_ALL=ar_EG.UTF-8` | **Yes** for `QT_SCALE_FACTOR`, `QT_FONT_DPI`, `QT_QPA_PLATFORMTHEME`, and `LANG`. |
| **Flutter Linux (GTK embedder)** | `GDK_SCALE=2` and/or Xft DPI (`Xft.dpi: 192` via `xrdb -merge`) | Portal / `gsettings` `color-scheme` or `GTK_THEME=Adwaita:dark` (depends on embedder/plugins) | `LANG=ar_EG.UTF-8`, `LC_ALL=ar_EG.UTF-8` (and `MaterialApp.supportedLocales`) | **Yes** for scale and locale; restart to confirm theme if not updated live. |
| **Electron / Chromium desktop apps** | CLI flag `--force-device-scale-factor=2` | CLI flag `--force-dark-mode` or `gsettings` `color-scheme` | CLI flag `--lang=ar` + `LANG=ar_EG.UTF-8` | **Yes** for all CLI flags and `LANG`. |

> **`LANG` alone does not guarantee RTL:** Setting `LANG=ar_EG.UTF-8` has no effect unless (1) that locale is installed on the machine (`locale -a | grep -i ar_eg`), (2) the application ships translations or `supportedLocales` for it, and (3) the toolkit flips layout direction for that catalog (GTK/Pango requires the GTK translation catalog's `default:RTL` string, Qt requires `QLocale`/translations, Flutter requires `supportedLocales` and `GlobalWidgetsLocalizations`, and web/Electron requires `dir="rtl"`). Always inspect the captured screenshot and record whether RTL was actually observed.

### Runnable desktop session recipe with reset on failure

Always check the exit status of `pickforge-lab desktop env` before running `eval`, so a failed session lookup can never fall through and modify the host desktop's `xrdb` or `gsettings`. Keep the journey execution and screenshot capture inside the trap's lifetime before exiting:

```bash
#!/usr/bin/env bash
set -euo pipefail

SESSION="${PICKFORGE_SESSION:?set PICKFORGE_SESSION to the desktop session id}"
APP_CMD="${DESKTOP_APP_CMD:?set DESKTOP_APP_CMD, e.g. ./build/linux/x64/release/bundle/app}"
APP_WINDOW="${DESKTOP_APP_WINDOW:?set DESKTOP_APP_WINDOW to the app window title fragment}"

# Capture first so `set -e` aborts immediately if `desktop env` fails.
ENV_SCRIPT="$(pickforge-lab desktop env --session "$SESSION")"
if [[ -z "$ENV_SCRIPT" ]]; then
  echo "error: empty environment from pickforge-lab desktop env --session $SESSION" >&2
  exit 1
fi
eval "$ENV_SCRIPT"
if [[ -z "${DISPLAY:-}" || -z "${XDG_CONFIG_HOME:-}" ]]; then
  echo "error: isolated desktop DISPLAY/XDG_CONFIG_HOME not exported" >&2
  exit 1
fi

HAVE_ORIG_XRDB=0
ORIG_XRDB=""
if ORIG_XRDB="$(xrdb -query 2>/dev/null)"; then
  HAVE_ORIG_XRDB=1
fi
HAVE_ORIG_COLOR_SCHEME=0
ORIG_COLOR_SCHEME=""
if ORIG_COLOR_SCHEME="$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null)" && [[ -n "$ORIG_COLOR_SCHEME" ]]; then
  HAVE_ORIG_COLOR_SCHEME=1
fi
CHANGED_XRDB=0
CHANGED_COLOR_SCHEME=0
APP_PID=""

reset_desktop_state() {
  local rc=$?
  local cleanup_failed=0
  set +e

  if [[ -n "$APP_PID" ]]; then
    kill "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  if [[ "$CHANGED_XRDB" -eq 1 ]]; then
    if [[ -n "$ORIG_XRDB" ]]; then
      printf '%s\n' "$ORIG_XRDB" | xrdb -load || {
        echo "cleanup error: failed to restore xrdb on $DISPLAY" >&2
        cleanup_failed=1
      }
    else
      xrdb -remove || {
        echo "cleanup error: failed to clear xrdb on $DISPLAY" >&2
        cleanup_failed=1
      }
    fi
  fi
  if [[ "$CHANGED_COLOR_SCHEME" -eq 1 && -n "$ORIG_COLOR_SCHEME" ]]; then
    gsettings set org.gnome.desktop.interface color-scheme "$ORIG_COLOR_SCHEME" || {
      echo "cleanup error: failed to restore color-scheme=$ORIG_COLOR_SCHEME" >&2
      cleanup_failed=1
    }
  fi

  if [[ "$rc" -eq 0 && "$cleanup_failed" -ne 0 ]]; then
    exit 1
  fi
  exit "$rc"
}
trap reset_desktop_state EXIT

# Stress launch: 2x scale, dark theme, RTL locale (requires launching a fresh app process).
# Gate each session-wide write on a successful baseline read so cleanup can always restore it.
if [[ "$HAVE_ORIG_XRDB" -eq 1 ]] && printf 'Xft.dpi: 192\n' | xrdb -merge; then
  CHANGED_XRDB=1
fi
if [[ "$HAVE_ORIG_COLOR_SCHEME" -eq 1 ]] && gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark' 2>/dev/null; then
  CHANGED_COLOR_SCHEME=1
fi

env \
  GDK_SCALE=2 \
  GDK_DPI_SCALE=1 \
  QT_SCALE_FACTOR=2 \
  GTK_THEME=Adwaita:dark \
  LANG=ar_EG.UTF-8 \
  LC_ALL=ar_EG.UTF-8 \
  LANGUAGE=ar \
  "$APP_CMD" &
APP_PID=$!

# Wait for the window and capture inside the trap's lifetime before exiting.
pickforge-lab desktop wait --session "$SESSION" --window "$APP_WINDOW"
pickforge-lab desktop screenshot --session "$SESSION"
# ... run the remaining journey steps and inspect every saved screenshot ...
```

Prefer launching the app via `desktop_launch` with an explicit `env` map when driving through MCP, and always finish with `session_destroy` so the isolated `HOME` and Xvfb display are torn down cleanly.

---

## Recording state in evidence (`#352`)

Every matrix capture must record both the `requested` settings you changed and the `observed` device state you actually measured in schema v4 `pickforge evidence record` (omit anything you did not observe so Pickforge records `unknown` — never guess):

```json
{
  "schemaVersion": 4,
  "scenario": "Checkout adaptive layout matrix",
  "outcome": "passed",
  "before": {
    "summary": "Phone baseline (portrait, 1.0 font, light, en-US)",
    "capture": {
      "capturedAt": "2026-12-12T10:00:00Z",
      "appBuild": "1.4.0+42",
      "emulatorVersion": "35.2.10",
      "systemImage": "system-images;android-35;google_apis;x86_64",
      "requested": {},
      "observed": {
        "displayMode": "outer",
        "foldState": "folded",
        "posture": "closed",
        "rotation": 0,
        "density": 420,
        "fontScale": 1.0,
        "darkMode": false,
        "locale": "en-US"
      }
    },
    "artifacts": [
      { "kind": "screenshot", "label": "Phone baseline", "source": "/abs/phone.png" }
    ]
  },
  "steps": [
    {
      "label": "Unfolded foldable",
      "summary": "Unfolded inner display shows two-pane checkout without clipping",
      "capture": {
        "capturedAt": "2026-12-12T10:00:20Z",
        "appBuild": "1.4.0+42",
        "emulatorVersion": "35.2.10",
        "systemImage": "system-images;android-35;google_apis;x86_64",
        "requested": { "foldState": "unfolded" },
        "observed": {
          "displayMode": "inner",
          "foldState": "unfolded",
          "posture": "opened",
          "rotation": 0,
          "density": 420,
          "fontScale": 1.0,
          "darkMode": false,
          "locale": "en-US"
        }
      },
      "artifacts": [
        { "kind": "screenshot", "label": "Unfolded checkout", "source": "/abs/unfolded.png" }
      ]
    }
  ],
  "after": {
    "summary": "Stress phone (200% font, dark mode, ar-EG RTL) renders with no truncation",
    "capture": {
      "capturedAt": "2026-12-12T10:00:45Z",
      "appBuild": "1.4.0+42",
      "emulatorVersion": "35.2.10",
      "systemImage": "system-images;android-35;google_apis;x86_64",
      "requested": { "fontScale": 2.0, "darkMode": true, "locale": "ar-EG" },
      "observed": {
        "displayMode": "outer",
        "foldState": "folded",
        "posture": "closed",
        "rotation": 0,
        "density": 420,
        "fontScale": 2.0,
        "darkMode": true,
        "locale": "ar-EG"
      }
    },
    "artifacts": [
      { "kind": "screenshot", "label": "Stress phone RTL dark 200%", "source": "/abs/stress.png" }
    ]
  },
  "checks": [
    { "name": "maestro:checkout-phone", "status": "passed", "summary": "Baseline phone flow passed." },
    { "name": "maestro:checkout-unfolded", "status": "passed", "summary": "Unfolded foldable flow passed.", "step": "Unfolded foldable" },
    { "name": "maestro:checkout-stress", "status": "passed", "summary": "200% font, dark, RTL flow passed." }
  ],
  "limitations": []
}
```
