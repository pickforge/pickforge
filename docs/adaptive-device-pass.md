# Adaptive Layout Recipes for the Device Pass

A single default phone or desktop capture misses regressions that show up under large text, dark themes, right-to-left (RTL) scripts, unfolded foldables, narrow browser viewports, or high-DPI desktops. Extend any `device_pass` run with the three-case matrix below, reset every mutated setting even after a failure, and record both requested and observed device state on each capture (`#352`).

## Default adaptive matrix

Run the same scoped user journey across three default cases unless the change explicitly targets a narrower surface:

| Case | Target | Key settings |
| --- | --- | --- |
| 1. Phone | Portrait phone (Android emulator or mobile browser emulation) | Default font scale (`1.0`), light theme, default LTR locale |
| 2. Unfolded foldable | Unfolded foldable / tablet width (`android_device_state --fold unfolded` or `--display-preset unfolded`; wide touch viewport on browser) | Inner wide screen; check two-pane continuity, rotation, and reflow |
| 3. Stress phone | Portrait phone | `200%` font scale (`2.0`), dark mode, RTL locale (for example `ar-EG`) |

Always inspect the saved screenshots for clipped text, truncated buttons, horizontal overflow, overlapping elements, wrong reading order, and unreadable contrast.

---

## Android emulator recipes (plain `adb` + `#355` device controls)

Use Pickforge's `#355` controls (`android_device_state` MCP tool or `pickforge-lab android device-state`) for fold, posture, Resizable display preset, and rotation. Use plain `adb` commands for font scale, dark mode, and locale.

### What restarts the app

| Setting | Command (`adb -s "$SERIAL" shell ...`) | Observe command | Restarts app? |
| --- | --- | --- | --- |
| Fold / posture / preset / rotation | `pickforge-lab android device-state --fold unfolded` (or `--display-preset unfolded`, `--rotation 90`) | `pickforge-lab android device-state --json` | Live via `adb emu` (configuration change; no process kill) |
| Font scale (`200%`) | `settings put system font_scale 2.0` | `settings get system font_scale` | Live configuration change (`fontScale`); activities that do not handle `fontScale` are recreated. Force-stop and relaunch if the app caches text metrics at startup. |
| Dark mode | `cmd uimode night yes` | `cmd uimode night` | Live configuration change (`uiMode`); recreates activities unless handled in-place. No full process restart required. |
| Per-app RTL locale (API 33+) | `cmd locale set-app-locales "$PKG" --locales ar-EG` | `cmd locale get-app-locales "$PKG"` | **Yes** — recreates/restarts the target app's activities so resources and layout direction reload. |
| Force RTL layout direction (layout preview) | `settings put global debug.force_rtl 1` | `settings get global debug.force_rtl` | **Relaunch recommended** (`am force-stop "$PKG"` then launch) so existing views pick up RTL direction consistently. Keeps current language strings. |

> **System-wide locale fallback (older or userdebug emulators):** `cmd locale set-app-locales` requires Android 13+ (API 33+) and app-declared locales (`android:localeConfig` or `AppCompatDelegate`). On older userdebug emulators where per-app locales are unavailable, `debug.force_rtl 1` previews RTL layout without changing strings; changing `persist.sys.locale` requires broadcasting `LOCALE_CHANGED` and restarting the app. Never assume RTL applied without checking the observed screenshot and UI tree.

### Runnable Android recipe with reset on failure

Always read baselines before mutating and restore them in an `EXIT` trap so a failed check never leaves mutated state in the emulator or its Quick Boot snapshot:

```bash
#!/usr/bin/env bash
set -euo pipefail

SERIAL="${ANDROID_SERIAL:?set ANDROID_SERIAL to the Pickforge emulator serial}"
PKG="${APP_PACKAGE:?set APP_PACKAGE, e.g. com.example.app}"

ORIG_FONT_SCALE="$(adb -s "$SERIAL" shell settings get system font_scale | tr -d '\r')"
ORIG_NIGHT="$(adb -s "$SERIAL" shell cmd uimode night | awk '{print $NF}' | tr -d '\r')"
ORIG_FORCE_RTL="$(adb -s "$SERIAL" shell settings get global debug.force_rtl | tr -d '\r')"

reset_android_state() {
  set +e
  pickforge-lab android device-state --reset >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell settings put system font_scale "${ORIG_FONT_SCALE:-1.0}" >/dev/null 2>&1
  case "${ORIG_NIGHT:-no}" in
    yes|no|auto) adb -s "$SERIAL" shell cmd uimode night "$ORIG_NIGHT" >/dev/null 2>&1 ;;
    *) adb -s "$SERIAL" shell cmd uimode night no >/dev/null 2>&1 ;;
  esac
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales empty >/dev/null 2>&1 || true
  if [[ -n "$ORIG_FORCE_RTL" && "$ORIG_FORCE_RTL" != "null" ]]; then
    adb -s "$SERIAL" shell settings put global debug.force_rtl "$ORIG_FORCE_RTL" >/dev/null 2>&1
  else
    adb -s "$SERIAL" shell settings put global debug.force_rtl 0 >/dev/null 2>&1
  fi
}
trap reset_android_state EXIT

# Case 1: Phone baseline
pickforge-lab android device-state --json
# ... run journey, capture screenshot + UI tree + logcat ...

# Case 2: Unfolded foldable (or --display-preset unfolded on a Resizable AVD)
pickforge-lab android device-state --fold unfolded
pickforge-lab android device-state --json
# ... run journey, capture screenshot + UI tree + logcat ...
pickforge-lab android device-state --reset

# Case 3: Phone with 200% font, dark mode, and RTL locale
adb -s "$SERIAL" shell settings put system font_scale 2.0
adb -s "$SERIAL" shell cmd uimode night yes
adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales ar-EG || \
  adb -s "$SERIAL" shell settings put global debug.force_rtl 1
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

When the repository already has a deterministic Maestro YAML flow (for example `flows/checkout.yaml`), replay that same flow in each matrix state against the Pickforge emulator serial, capturing screenshots and observed state after each case:

```bash
#!/usr/bin/env bash
set -euo pipefail

SERIAL="${ANDROID_SERIAL:?set ANDROID_SERIAL to the Pickforge emulator serial}"
PKG="${APP_PACKAGE:?set APP_PACKAGE}"
FLOW="${MAESTRO_FLOW:-flows/checkout.yaml}"

reset_state() {
  set +e
  pickforge-lab android device-state --reset >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell settings put system font_scale 1.0 >/dev/null 2>&1
  adb -s "$SERIAL" shell cmd uimode night no >/dev/null 2>&1
  adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales empty >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell settings put global debug.force_rtl 0 >/dev/null 2>&1
}
trap reset_state EXIT

# 1. Phone baseline
maestro --device "$SERIAL" test "$FLOW"

# 2. Unfolded foldable
pickforge-lab android device-state --fold unfolded
maestro --device "$SERIAL" test "$FLOW"
pickforge-lab android device-state --reset

# 3. Stress phone (200% font, dark mode, RTL)
adb -s "$SERIAL" shell settings put system font_scale 2.0
adb -s "$SERIAL" shell cmd uimode night yes
adb -s "$SERIAL" shell cmd locale set-app-locales "$PKG" --locales ar-EG || \
  adb -s "$SERIAL" shell settings put global debug.force_rtl 1
adb -s "$SERIAL" shell am force-stop "$PKG"
maestro --device "$SERIAL" test "$FLOW"
```

> **Maestro vs. Android CLI Journeys:** Use Maestro YAML flows when you want **deterministic replay** of the exact same steps across matrix states. **Android CLI Journeys are agent-interpreted tests, not deterministic replay** — an LLM decides actions at runtime, so two runs under different layouts may follow different paths. Record honestly which runner executed each matrix case.

---

## Browser session recipe (DevTools `emulate` and `resize_page`)

Inside an isolated Pickforge browser session (`session_create` with `type: "browser"` and the DevTools MCP server), drive viewport, device pixel ratio (DPR), and color scheme with `emulate` and `resize_page`:

1. **Record the baseline** window dimensions before mutating (default `1280x800`).
2. **Apply each matrix case**:
   - **Phone (`390x844`, DPR 3, mobile touch, light)**:
     - Call `emulate` with `{"viewport": "390x844x3,mobile,touch", "colorScheme": "light"}`.
     - Note: Chromium desktop windows enforce a minimum window width, so use `emulate` (not `resize_page` alone) for narrow phone widths and DPR overrides. Use `resize_page` (`{"width": 1280, "height": 800}` or `{"width": 840, "height": 900}`) when resizing the top-level browser content area without mobile emulation.
   - **Unfolded / tablet (`840x900`, DPR 2, touch, light)**:
     - Call `resize_page` with `{"width": 840, "height": 900}` and `emulate` with `{"viewport": "840x900x2,touch", "colorScheme": "light"}`.
   - **Dark + narrow / stress case (`390x844`, DPR 3, dark)**:
     - Call `emulate` with `{"viewport": "390x844x3,mobile,touch", "colorScheme": "dark"}`.
     - For RTL verification on the web, test an RTL route/locale supported by the app rather than assuming `navigator.language` alone flips page direction.
3. **Observe the actual rendered settings** on the page before capturing screenshots (via `evaluate_script`):

```js
() => ({
  width: window.innerWidth,
  height: window.innerHeight,
  dpr: window.devicePixelRatio,
  darkMode: window.matchMedia("(prefers-color-scheme: dark)").matches,
  dir: document.documentElement.dir || getComputedStyle(document.documentElement).direction,
  locale: document.documentElement.lang || navigator.language,
})
```

4. **Always reset on completion or failure**:
   - Call `emulate` with `{"colorScheme": "auto", "viewport": ""}` to clear color-scheme and viewport overrides, and `resize_page` with `{"width": 1280, "height": 800}` to restore the window size (even when a check fails), then finish with `session_destroy`.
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

```bash
#!/usr/bin/env bash
set -euo pipefail

SESSION="${PICKFORGE_SESSION:?set PICKFORGE_SESSION to the desktop session id}"
APP_CMD="${DESKTOP_APP_CMD:?set DESKTOP_APP_CMD, e.g. ./build/linux/x64/release/bundle/app}"

eval "$(pickforge-lab desktop env --session "$SESSION")"

ORIG_XRDB="$(xrdb -query 2>/dev/null || true)"
ORIG_COLOR_SCHEME="$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null || true)"

reset_desktop_state() {
  set +e
  if [[ -n "$ORIG_XRDB" ]]; then
    printf '%s\n' "$ORIG_XRDB" | xrdb -load 2>/dev/null
  else
    xrdb -remove 2>/dev/null
  fi
  if [[ -n "$ORIG_COLOR_SCHEME" ]]; then
    gsettings set org.gnome.desktop.interface color-scheme "$ORIG_COLOR_SCHEME" 2>/dev/null
  fi
}
trap reset_desktop_state EXIT

# Stress launch: 2x scale, dark theme, RTL locale (requires launching a fresh app process)
printf 'Xft.dpi: 192\n' | xrdb -merge 2>/dev/null || true
gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark' 2>/dev/null || true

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
trap 'kill "$APP_PID" 2>/dev/null || true; reset_desktop_state' EXIT

# Capture and inspect with desktop_screenshot; verify scale, dark theme, and RTL visually.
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
