---
name: pickforge-android
description: >-
  Build, inspect, fix, and verify native Android apps with Google's Android CLI
  and Pickforge Lab evidence recording.
---

<!-- pickforge-managed: pickforge-android -->

# Pickforge native Android workflow

1. Protect pre-existing work. Inspect the current Git state and relevant Kotlin,
   Java, XML, or Gradle sources before changing anything.
2. Check available Android CLI skills and tooling before acting:
   - Run `android skills list` to see installed Google Android Agent Skills, or
     `android skills add --all` / `android skills add <skill> --project=.` if
     needed.
   - Use `android` CLI and `./gradlew` for project inspection, builds, and unit
     or instrumentation tests.
3. Drive the running APK through Pickforge Lab on an isolated emulator session:
   - `pickforge-lab android install-apk <path/to/app.apk> --wait-ready 60`
   - `pickforge-lab android launch-app <package.name> --wait-ready 60`
   - `pickforge-lab android screenshot`, `pickforge-lab android ui-tree`,
     `pickforge-lab android logcat`, `pickforge-lab android tap`,
     `pickforge-lab android swipe`, `pickforge-lab android type`,
     `pickforge-lab android back`, `pickforge-lab android home`, and
     `pickforge-lab android adb` for runtime observation and interaction.
   - Remember that Android CLI Journeys are agent-interpreted rather than
     deterministic replay; verify UI state directly from screenshots, compact UI
     trees, and logcat.
4. Make the smallest source-only fix. Do not edit generated Gradle outputs or
   unrelated configuration without asking first. Rebuild and reinstall the APK
   after code changes.
5. Repeat the same runtime scenario and capture `before`, any intermediate
   `steps`, and `after`. Review every screenshot before recording: Pickforge
   cannot redact secret or private pixels.
6. Record the complete bounded evidence envelope in one call:

   ```sh
   pickforge evidence record --project-dir "$PWD" --input - <<'JSON'
   {
     "schemaVersion": 4,
     "scenario": "Settings toggle persists after relaunch",
     "outcome": "passed",
     "before": {"summary":"Toggle was off.","observations":[{"label":"Toggle","value":"off"}],"artifacts":[]},
     "steps": [
       {"label":"Toggle enabled","summary":"Tapped toggle and relaunched activity.","observations":[{"label":"Toggle","value":"on"}],"artifacts":[]}
     ],
     "after": {"summary":"Toggle stayed on after relaunch.","observations":[{"label":"Toggle","value":"on"}],"artifacts":[]},
     "sourceChanges": ["app/src/main/java/com/example/SettingsActivity.kt"],
     "checks": [
       {"name":"android ui-tree","status":"passed","summary":"Toggle checked=true after relaunch.","step":"Toggle enabled"},
       {"name":"gradle unit test","status":"passed","summary":"Focused unit tests passed."}
     ],
     "limitations": []
   }
   JSON
   ```

   Include a `capture` object (`requested`, `observed`, `appBuild`,
   `emulatorVersion`, `systemImage`) when observed, and attach UTF-8 text
   artifacts (`android-ui-tree`, `android-logcat`) up to 4 MiB each. Never guess
   unobserved values; omit them so Pickforge records `unknown`.

If `android`, `adb`, or the emulator runtime is unavailable, name that exact
capability and run `pickforge doctor`; never fabricate evidence.
