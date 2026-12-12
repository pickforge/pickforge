# Logged-in browser guide for agents

This guide covers the end-to-end flow for working in a logged-in Pickforge browser
session: reusing a named profile, handing control to a person for login or 2FA,
and continuing cleanly once control returns.

## 1. Create (or reuse) a browser session with a named profile

Named profiles keep cookies, local storage, and site sessions across browser
sessions under `~/.pickforge/lab/profiles/<name>` (mode `0700`, names match
`[a-z0-9][a-z0-9-]{0,31}`).

CLI:

```sh
pickforge-lab session create --type browser --profile ops
```

MCP (`session_create`):

```json
{
  "type": "browser",
  "profile": "ops",
  "title": "Billing dashboard"
}
```

Inspect existing profiles and check which session holds one:

- CLI: `pickforge-lab profile list [--json]`
- MCP: `profile_list` (read-only; deletion is CLI-only via `pickforge-lab profile delete <name>`)

Connect DevTools to the project's single live browser session through the relay:

```sh
pickforge-lab browser devtools-mcp
```

## 2. Ensure the human has a viewer

Human takeover from MCP uses the native viewer.

- If the viewer is already open (started with `--viewer`, `pickforge-lab watch --session <id>`,
  or `viewer.mode: "auto"` in `~/.pickforge/lab/config.json`), `request_takeover`
  expands it and shows your message without stealing focus.
- If no viewer is open and `viewer.mode` is not `"auto"` (or no graphical session
  / matching native viewer binary is available), `request_takeover` does **not**
  launch one; it returns `outcome: "viewer_not_open"` with the exact command to
  give the user:

```json
{
  "ok": true,
  "sessionId": "<id>",
  "outcome": "viewer_not_open",
  "command": "pickforge-lab watch --session <id>",
  "heldMs": 0,
  "screenshot": null
}
```

Ask the user to run that `command`, then call `request_takeover` again.

## 3. Request human control for login, 2FA, or secrets

Call `request_takeover` whenever you hit a login wall, MFA prompt, CAPTCHA, or
credential step:

```json
{
  "session": "<id>",
  "message": "Sign in to the staging dashboard and complete MFA",
  "timeoutMs": 600000
}
```

- `message`: up to 500 characters, no control, formatting, or line-separator characters.
- `timeoutMs`: optional; defaults to `600000` ms (10 minutes), maximum `3600000` ms (1 hour).

### What happens on a browser session during takeover

1. Pickforge closes the DevTools-attached Chrome cleanly so open tabs are saved
   and reopens the same profile in plain Chrome (without `--remote-debugging-*`),
   so identity providers such as Google accept sign-in.
2. While the human holds control, the viewer shows the session and forwards input.
   The person can click **Paste** in the native viewer to type host clipboard text
   (passwords or one-time codes) directly into the session without copying it into
   logs, evidence, or the session clipboard.
3. When the human clicks **Return control** (or closes the viewer), Pickforge
   releases held keys/buttons, reopens the profile under DevTools with its saved
   tabs, captures a fresh desktop screenshot, and returns from `request_takeover`.

### Continue after control returns

A completed browser takeover returns:

```json
{
  "ok": true,
  "sessionId": "<id>",
  "outcome": "returned",
  "heldMs": 18420,
  "browserRelaunched": true,
  "screenshot": { "path": "...", "width": 1280, "height": 720, "..." : "..." }
}
```

1. Inspect the returned `screenshot` (also attached as inline image content) to
   see the state the human left behind.
2. Because `browserRelaunched` is `true`, Chrome restarted when DevTools
   reattached. **List pages again** through Chrome DevTools before using any page
   or target handle from before the takeover. Do the same after any browser
   handoff that may have granted control — including `viewer_closed` (when the
   person closed the viewer to end control) or a `takeover_wait` that started
   after the lease had already ended and therefore omits `browserRelaunched`.

## 4. Cases every agent must handle

### `viewer_not_open`

Show the returned `command` (`pickforge-lab watch --session <id>`) to the user,
wait for them to open the viewer, and call `request_takeover` again.

### `timeout` and `cancelled`

Both outcomes leave any active human control lease **unchanged** — they never
revoke control out from under the person.

- If the human still holds control when `request_takeover` or `takeover_wait`
  returns `timeout` or `cancelled`, `screenshot` is `null`.
- Call `takeover_wait` (or check `takeover_status`) to wait until control
  actually returns before resuming work, and list DevTools pages again once
  control ends (even if `takeover_wait` started after the lease ended and omits
  `browserRelaunched`).

### `viewer_closed`

The viewer exited before control completed (or was closed before the human took
control). Closing the viewer while holding control still releases the lease and
reopens Chrome under DevTools. Check `screenshot` (present if no lease remains
active) and `takeover_status`, list DevTools pages again before reusing any
prior page handles, and if login is still needed, ask the user to reopen the
viewer with `pickforge-lab watch --session <id>`.

### Human takes control without an agent request

A person watching the session can click **Take control** (or run
`pickforge-lab watch --session <id> --control`) at any time.

- Your next desktop input, launch, exec, screenshot, wait, or DevTools relay
  call fails closed with a busy error.
- Call `takeover_status` to confirm human control is active, or call
  `takeover_wait` directly to wait for control to return.
- When control ends, `takeover_wait` returns `outcome: "returned"`, `heldMs`,
  `browserRelaunched: true` (when it observed an active browser lease before
  return), and a fresh `screenshot`. Always list DevTools pages again before
  resuming — Chrome may already have relaunched if the lease ended just before
  `takeover_wait` ran.

### Profile already in use

Only one live session can hold a named profile at a time. Creating a second
browser session with the same `profile` fails with an error naming the holding
session.

- Call `profile_list` (or `pickforge-lab profile list`) to see which session
  holds the profile.
- Either reuse that live session or destroy it (`session_destroy` /
  `pickforge-lab session destroy --session <id>`) before creating a new one.
  Named profiles persist across teardown and crash recovery.

### Site logs out when DevTools reattaches

If a site invalidates the session as soon as Chrome reopens with remote
debugging, fall back to a desktop session with plain Chrome:

1. Destroy the browser session so no other Chrome holds the profile.
2. Create a `desktop` session with `--viewer` and launch plain Chrome on the
   same profile directory, keeping the password-store flags so later browser
   sessions can still read its cookies:

   ```sh
   pickforge-lab desktop launch --session <id> --wait-window Chrome -- google-chrome-stable \
     --user-data-dir="${PICKFORGE_HOME:-$HOME/.pickforge/lab}/profiles/<name>" \
     --no-first-run --no-default-browser-check \
     --password-store=basic --use-mock-keychain <url>
   ```

3. Call `request_takeover`, then drive the site with `desktop_click`,
   `desktop_type`, `desktop_key`, and `desktop_screenshot`.

## 5. Rules and safety boundaries

- **Never put secrets in `request_takeover.message`.** No passwords, OTPs,
  tokens, or recovery codes — the message is displayed in the viewer banner and
  desktop notifications and recorded in evidence. Have the human enter secrets
  directly or use the native viewer's **Paste** button.
- **Screenshots and waits fail closed during control.** While a human lease is
  active, `desktop_screenshot`, `desktop_wait`, desktop input/launch/exec, and
  the DevTools relay all reject with a busy error. Only metadata and takeover
  coordination tools (`takeover_status`, `takeover_wait`, `request_takeover`,
  `desktop_windows`) succeed.
- **Keep high-value personal accounts out of agent profiles.** Profiles use
  Chrome's basic store (`--password-store=basic`), where cookies are protected
  by filesystem permissions (`0700`) rather than an OS keyring. Keep banking,
  payment, and primary email accounts out of agent profiles. See
  [SECURITY.md](../SECURITY.md).
