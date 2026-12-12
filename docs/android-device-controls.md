# Android fold, posture, display preset, and rotation controls

Pickforge drives foldable, Resizable, and standard Android emulators live through the Android Emulator console (`adb emu ...`) without relaunching the app under test. Use these controls to verify adaptive layouts, fold/unfold continuity, tabletop posture, Resizable display classes, and screen rotation.

## Creating foldable, tablet, and Resizable AVDs

Pass `--device <profile>` to `pickforge-lab setup android --create-avd`:

```bash
# Foldable (supports fold, unfold, posture, and rotation)
pickforge-lab setup android --create-avd --avd-name pickforge-fold --device pixel_fold --yes

# Resizable (supports display presets phone / unfolded / tablet / desktop and rotation)
pickforge-lab setup android --create-avd --avd-name pickforge-resizable --device resizable --yes

# Tablet (supports rotation)
pickforge-lab setup android --create-avd --avd-name pickforge-tablet --device pixel_tablet --yes
```

List every hardware profile installed in your SDK with `avdmanager list device -c`.

## CLI usage

```bash
# Read current observed size, density, rotation, and device state
pickforge-lab android device-state --json

# Fold / unfold a foldable emulator
pickforge-lab android device-state --fold folded
pickforge-lab android device-state --fold unfolded

# Set an explicit foldable posture (closed, half-opened, opened, flipped, tent)
pickforge-lab android device-state --posture half-opened

# Switch a Resizable AVD preset (phone, unfolded, tablet, desktop)
pickforge-lab android device-state --display-preset tablet

# Rotate to an explicit orientation (0, 90, 180, 270) or step 90 degrees
pickforge-lab android device-state --rotation 90
pickforge-lab android device-state --rotate

# Restore the pre-mutation default state recorded for the session
pickforge-lab android device-state --reset
```

## MCP usage

Use `android_device_state` with `fold`, `posture`, `displayPreset`, `rotation`, `rotate`, or `reset: true`. Calling `android_device_state` with no mutation flags returns the observed display state (`width`, `height`, `physicalWidth`, `physicalHeight`, `density`, `rotation`, `deviceState`, `displayPreset`).

## Error handling and automatic reset

- **Explicit unsupported errors**: Emulator console controls require an Android AVD serial (`emulator-<port>`). When an AVD does not support a control (for example, `displayPreset` on a non-resizable AVD or `fold`/`posture` on a non-foldable AVD), the emulator console returns `KO:` even on exit code `0`; Pickforge detects `KO:` and fails explicitly with `UnsupportedDeviceControlError` (`isError: true` in MCP).
- **Partial-mutation rollback**: Multi-field changes (such as `{ displayPreset, fold }`) roll back earlier steps if a later step fails.
- **Session teardown reset**: First mutation in a session records pre-mutation defaults on the session metadata. `android_device_state` with `reset: true` (`--reset` in CLI), `withDeviceState` in `@pickforge/lab-android`, and `destroyAndroidSession` all restore recorded defaults before `adb emu kill` saves the AVD quickboot snapshot, so mutated state does not leak into future runs.
