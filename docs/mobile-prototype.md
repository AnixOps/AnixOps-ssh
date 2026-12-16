# Mobile prototype (phase 7)

Status: **evidence for the owner's decision**. The owner asked for one week to
prove Tauri mobile viable before committing to it. This page is what that week
produced: what runs, what CI measured, what blocks a release, and a
recommendation. Architecture background: [architecture-v2.md](architecture-v2.md)
§2 (the engine runs in the app process on mobile) and §12 (phase 7).

Nothing here was run on a phone. The only machines were CI runners and a
Linux sandbox without Android or Xcode, so "works" means "builds, passes its
tests and renders in the browser preview", and every statement about device
behaviour is marked as unverified.

## Update: the shared engine and the phone's feature set

After the prototype the connection registry, SFTP and tunnels moved from
`easysshd` into `easyssh-engine` behind one event trait (`EventSink`, a closure
works), and the sync service moved with them. The daemon wraps the same code in
its socket protocol; the phone calls it in-process. What that gives the phone:

- **One connection per host.** A terminal, the file browser and a port forward
  on the same host share one authenticated connection, so the person signs in
  once (`registry.rs`, tested against the OpenSSH container in
  `crates/easyssh-e2e/tests/mobile_engine.rs`).
- **Files.** Browse a folder at a time, make folders, rename, delete (through
  the confirm dialog), upload and download. The web view cannot hand the engine
  a path, so an upload is staged first: the picked file is sent in 512 KiB
  chunks (`stage_begin`, `stage_chunk`, `stage_finish`) into the app's cache and
  the engine uploads that copy, which is removed when the transfer ends.
  Downloads land in the cache and end in the share sheet or Downloads (Android
  `AnixNative`, iOS `navigator.share` with the bytes). Cancelled transfers are
  reported and leave no partial file. Only files are transferred on the phone,
  not folders.
- **Forwards.** Local forwards (`ssh -L`), remote forwards (`ssh -R`) and
  SOCKS5 proxies (`ssh -D`), picked with a type switch in the form and started
  with a per-forward switch that shows the failure reason. They run on the
  host's shared connection through the same engine code as the desktop. A
  local forward or proxy listens on the phone's loopback interface; a remote
  forward listens on the host (loopback) and connects back to a target the phone
  can reach. Limits of a phone, also said in the form: an app cannot listen on a
  port below 1024 (the form refuses it for local forwards and proxies; a remote
  forward's port belongs to the host, so any port works), and the system may
  suspend the app in the background, which ends the forwards with the connection
  until the switch is turned on again.
- **Jump hosts.** A host can be reached through another saved host, chosen from
  a list; the hop is opened on the shared connection and uses its own saved key
  or password from the vault when it has one, else asks its own host key and
  password questions.
  A saved jump host that has jump hosts of its own is reached through them
  first (comma lists and `user@host:port` hops included); each hop keeps its own
  user and port, loops are refused and a chain is at most 8 hops.
- **Host list.** Group (found by name ignoring case, or created), tags,
  favorites, a jump host, search by name, address, group or `#tag`, and a `⋯`
  menu on each row (terminal, files, edit, favorite, delete).
- **Sync.** Sign up and sign in to your own server, sync now, the devices of the
  account and the safety number. HTTPS verification uses the platform trust
  store (`rustls-platform-verifier`; on Android its Kotlin half comes from the
  Gradle repository in `src-tauri/gen/android/build.gradle.kts`, newest release). Team vaults and host history are desktop screens for now
  and answer `unavailable`.
- **Navigation.** A tab bar with Hosts, Forwards and Sync; a host opens as a
  terminal or a file browser, and the terminal stays alive while the files are
  on top of it.

Terminal, files and forwards open a host through one function
(`with_saved_login`), so the vault's saved key and password reach the shared
connection whichever of them opens it first; a saved key with the vault locked
is the error `vault_locked`, which the lock screen answers. Jump hops get their
saved keys and passwords too: each saved password answers only the prompt of its
own `user@host`, once, so a hop's password is never offered to the target (or
the other way round).
Nothing in this update was run on a device; the Android and iOS jobs check that
it builds.

## What was built

| Piece | Where | State |
|---|---|---|
| In-process engine library | `crates/easyssh-engine` | Host keys in the store, prompts as events, the connection registry, russh shells, SFTP, tunnels, sync, the host list. |
| Engine against a real server | `crates/easyssh-e2e/tests/mobile_engine.rs` | Three tests against the OpenSSH container in CI: host key and password questions answered through events, a command run in the shell, a wrong password, closing a session. |
| iOS project | `src-tauri/gen/apple` | Generated by `tauri ios init` in CI (macOS only) and checked in; builds unsigned for the simulator. |
| Android project | `src-tauri/gen/android` | Generated by `tauri android init`, checked in (the Tauri-expected set: Gradle files, manifest, activity, resources). App id `com.anixops.ssh`, minSdk 24. |
| Launcher icons | `src-tauri/icons/android`, `ios` | From `brand/assets/app-icon/` of AnixOps Design: adaptive foreground, background and monochrome for Android, the opaque 1024 icon for iOS. |
| Mobile entry point | `src-tauri/src/lib.rs`, `mobile.rs` | `#[cfg_attr(mobile, tauri::mobile_entry_point)]`; `main.rs` calls the same `run`. |
| Touch UI | `src/components/mobile/` | Tab bar, host list and form, terminal with a key bar, files, forwards, sync. Shown by `isMobileShell()` or `?mobile=1` in a browser. |
| CI | `.github/workflows/ci.yml` | Jobs "Android (debug APK)" and "iOS (simulator)". Existing job names unchanged. |

### Engine crates

All six crates the app needs compile for `aarch64-linux-android` and
`aarch64-apple-ios` with no source change besides one `unused_variables`
silence in `easyssh-core` (the external-terminal launcher has no body on
mobile), and the new FIDO2 hardware-key backend (`ctap-hid-fido2`, HID) is
gated to Linux and macOS targets so it stays out of Android and iOS: `easyssh-core`, `easyssh-ssh`, `easyssh-store`, `easyssh-crypto`,
`easyssh-vault` and the new `easyssh-engine`. CI checks them on both targets
(`logs-android/android-engine-check.log`, `logs-iOS/logs/ios-engine-check.log`).

Desktop-only dependencies are kept out of the mobile build by target tables in
`src-tauri/Cargo.toml` (`cfg(not(any(target_os = "android", target_os = "ios")))`):
`easysshd`, `portable-pty`, `easyssh-unlock`, the vault's `os-keyring` feature,
`easyssh-telemetry`, `easyssh-mcp`, the dialog and opener plugins. `serialport`
lives inside `easysshd`, so it never reaches the mobile build; the OpenSSH
wrapper in `easyssh-core` still compiles there (it is plain `std::process`), but
nothing on mobile calls it. The Tauri capabilities are split
(`default.json` for desktop, `mobile.json` for Android and iOS) because
permissions of plugins that are not compiled in are rejected.

### Why `easyssh-engine` and not "all of easysshd's engine"

`easysshd`'s engine is tied to things a phone does not have: it plans each
connection with `ssh -G`, falls back to the system OpenSSH, prompts through the
daemon's loopback askpass hub, and shares connections between terminal, files
and tunnels through a registry that the daemon owns. Moving all of that would
touch the desktop path the whole product stands on, for a prototype.

(This was the first cut; the registry, SFTP and tunnels have since moved, see
the update above. The text below is how the prototype was scoped.)

So the extraction is the smallest one that gives the mobile app a real engine
and leaves the desktop unchanged: `known_hosts` (store-backed host keys, moved
verbatim with its tests and re-exported from `easysshd::engine::known_hosts`)
and `error_code`. The prompt broker, the shell pump and the host list are new
and small. The desktop daemon keeps its own copies of the prompt code; the
duplication is two small types and goes away when the registry moves.

At the prototype the mobile engine did not yet do one shared connection per
host, SFTP, tunnels or jump hosts; it does now. Saved passwords and keys are
still missing.

## What works

Verified in CI or in the browser preview:

- The engine opens a russh shell, asks for the host key and the password
  through the same `hostkey` and `askpass` events the desktop dialogs already
  handle, runs a command and reports the exit code (e2e, Linux, real OpenSSH).
- The Android debug APK builds with the runner's SDK and NDK; a release APK
  builds unsigned. The app library builds for the iOS simulator and
  `tauri ios build --debug --target aarch64-sim` produces `AnixOps SSH.app`
  without signing.
- The touch UI: host list with 44 px two-line rows, search, add host, terminal
  with a key bar (Esc, Tab, sticky Ctrl, arrows). Under 834 px (`md`) the list
  and the terminal are screens; from 834 px up (a tablet) they sit side by side.
  Light and dark, safe-area insets, inputs at 16 px or more, and a screenshot
  check that fails the frontend job when any button or input is under 44 px.
  The screenshots are `mobile-*` in `ci-results`.
- The key bar's bytes (`src/lib/mobileKeys.ts`) are unit tested: arrows follow
  the terminal's cursor-key mode, Ctrl turns the next letter into a control
  character, Ctrl with an arrow sends the xterm modifier form.

Not verified on any device: the Keystore and Keychain plugin, the biometric
prompt and a lock when the app goes to the background (their logic is unit tested
with a fake phone; the Kotlin and Swift only compile in CI), typing with a real soft keyboard, scrolling and
selecting in xterm.js by touch, the keyboard covering or resizing the view,
safe-area values in a real Android WebView, how the app behaves when the system
suspends it, TLS from the sync client, and every performance number that is not
a build number.

## Numbers measured in CI

Runner: `ubuntu-22.04` (preinstalled SDK, NDK 27.3.13750724, JDK 21, Gradle
9.6.1, Android Gradle Plugin 9.3.1) and `macos-latest`. First run, cold Rust
cache.

| What | Result |
|---|---|
| Android debug APK (`tauri android build --debug --apk --target aarch64`) | 250,762,955 bytes (239 MiB); the native library is 243,484,728 bytes of it, unstripped with debug symbols |
| Android release APK, unsigned | **14,514,664 bytes (13.8 MiB)**; native library 12,793,584 bytes (12.2 MiB) |
| Debug APK build time | 264 s (Rust 1 min 59 s of it) |
| Release APK build time | 279 s |
| Whole Android job | 11 min 6 s (engine check, debug and release builds, SDK setup) |
| iOS simulator app library, release | 330 s; `libanixops_ssh_lib.a` is 247,274,312 bytes, an archive of every object, not the size an app ships |
| iOS Xcode project and simulator app | generated and built unsigned; whole job 12 min 58 s |
| Engine unit tests | 26 |

The release APK is arm64 only. A Play Store bundle would add x86_64 for
emulators and armv7 if older phones matter; roughly one more library of the same
size each. The iOS app size is not measured: that needs an archive, which needs
signing.

## Blockers and findings

### Background execution

A phone does not keep a TCP connection alive for an app that is not in front.
Android may kill the process and in any case suspends the network under Doze and
App Standby; a foreground service with a notification keeps a process alive for
a while but does not survive Doze for long. iOS suspends the app seconds after it
leaves the screen and offers a short background task, nothing like a session.
The SSH protocol has no resume, so scrollback and running programs of a plain
shell are lost with the connection.

What the app does about it (the rules are in `src/lib/backgroundPolicy.ts`, the
engine side in `crates/easyssh-engine/src/supervisor.rs`):

- **Grace period, then a clean close.** Settings, "Keep the connection in the
  background": close at once, 30 s, 1 min (default), 5 min, 15 min, or as long as
  the system allows. When the timer runs out the session is closed properly
  (`exit` to the server), not left half open. The same lifecycle source as the
  vault's auto-lock decides that the app left (`watchLifecycle`: visibilitychange,
  pagehide, pageshow), so the two never disagree.
- **Fast reconnect with clear status.** Back from a short trip, the screen
  probes the connection (a write after 10 s away) before trusting it. A shell
  attached to tmux or screen reconnects by itself with exponential backoff
  (500 ms doubling to 30 s, 8 attempts, authentication failures end it at once)
  and the status line says "Reconnecting, attempt N" and then "Reconnected"; a
  divider line marks the join in the scrollback. A shell without attach shows a
  card that says the connection was closed and that reconnecting opens a new shell
  and loses what was running. It never opens a new shell silently.
  The supervisor shares the engine's connection registry with files and
  forwards: a forced reconnect (back from the background) first evicts the host's
  shared connection, so the new session, the file browser and the forwards that
  open next all use the one fresh connection; a dead connection is also replaced
  when a lease asks for it.
- **Per-host attach.** Host settings, "Keep session": off, tmux
  (`exec tmux new -A -s anixops`) or screen (`exec screen -dRR anixops`), sent
  right after the shell opens. The choice is stored on the phone by host id.
  Closing the screen leaves the tmux session running on the host.
- **Keepalive.** Off, 15, 30 or 60 s, applied to connections opened afterwards.
- **Android foreground notification, opt in and off by default.** A foreground
  service (`SessionService`, type `specialUse`) shows one ongoing notification
  while a terminal is open, so Android is less likely to end the process. The
  setting says plainly that it does not keep the connection alive through sleep
  and that tmux is what keeps the work. It needs the notification permission.

Not done: a relay through the sync server (§2), and keeping a connection
for hours without tmux (not possible on either system).

### Device key: Keystore and Keychain

Done (release item 3). The vault's `KeyStore` seam is implemented by a small
native plugin, `src-tauri/plugins/device-key`, in Kotlin (Android) and Swift
(iOS), behind one Rust trait (`NativeBridge` in `crates/easyssh-mobile-keys`) so
everything above it is tested with a fake phone.

- Android: an AES-256/GCM wrapping key in the Android Keystore (hardware-backed
  where the phone has it, StrongBox first and the TEE as the fallback), never
  exported. The vault's device key is stored as a ciphertext in the app's private
  preferences, with the account name as associated data. `allowBackup` is off so
  the ciphertext never travels to another phone, where it could not be opened
  anyway.
- iOS: a generic-password Keychain item with
  `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`: no iCloud Keychain, no backup
  restore onto another device, readable only while the phone is unlocked.
- Without a passphrase ("this phone only", the first-run choice) the device key is
  released by that store alone: anyone who can unlock the phone can use the saved
  logins. The first-run screen says so in those words.
- With a passphrase the device key is wrapped by the Argon2id passphrase key, as on
  the desktop; the store holds only the wrapped copy.

### Biometric unlock

Done, as the third backend of the `UnlockProvider` shape that `easyssh-unlock`
has on the desktop (`BoundKeyProvider` in `easyssh-vault`, name `biometric`). It is
a key that cannot be released without the sensor, not a gate in front of one:

- Android: a second Keystore key with `setUserAuthenticationRequired(true)`
  (`AUTH_BIOMETRIC_STRONG`, per use), invalidated when a fingerprint or face is
  added (`setInvalidatedByBiometricEnrollment`). The vault key is encrypted under
  it, and decrypting goes through a `BiometricPrompt` with a `CryptoObject`, so the
  cipher is unusable until the sensor approves.
- iOS: a Keychain item with `SecAccessControl` `.biometryCurrentSet` (also lost when
  the enrolled set changes). Reading it shows the system prompt; whether it exists
  is checked without one (`errSecInteractionNotAllowed` means present).
- Enabling needs the vault passphrase once, so biometrics are always on top of a
  passphrase and never replace it; a cancelled, locked-out or failed prompt falls
  back to the passphrase field. When the platform drops the item (new fingerprint),
  the stale copy is removed and the screen offers the passphrase.
- The own plugin was written instead of `tauri-plugin-biometric` because that plugin
  answers "is this the owner?"; it does not give a key that needs the sensor.
- Prompts need the main thread, so the vault commands that may prompt are async and
  run their blocking work off it.

### Auto-lock on background and the screens

The web view tells the backend when the page is hidden or comes back
(`visibilitychange`, plus `pagehide` and `pageshow` for iOS), once per transition
(`watchLifecycle`, unit tested). The default is to lock at once; Settings offers
30 seconds, 1, 5 and 15 minutes. A passphrase vault that is locked shows a full
screen lock with the biometric prompt tried once on arrival and the passphrase
field always there; the page behind is `inert`. A device-only vault opens itself
and shows nothing. The first run asks once (passphrase with optional biometrics, or
"this phone only") and Settings can change it later. The host form can save a
password, or a private key and its passphrase, into the vault; the saved login is
used at the next connection (`open_shell_with_login` in `easyssh-engine`).

### IME and the soft keyboard in xterm.js

xterm.js receives input from a hidden `textarea`. On touch devices that is where
the trouble is. What the app does (`src/lib/imeLayer.ts`, the state machine in
`src/lib/imeMachine.ts`, both unit tested with recorded Gboard, iOS and pinyin
event sequences, and driven with synthetic composition events in the Playwright
suite):

- The textarea has `autocapitalize`, `autocorrect`, `spellcheck` off and holds a
  single sentinel space, so backspace on an "empty" field still produces a
  `deleteContentBackward` that is turned into DEL.
- Capture-phase listeners take composition and `beforeinput` events before
  xterm.js, which would otherwise send the same text twice. A guard drops a
  duplicate that arrives within the same turn.
- Modes (Settings, "Keyboard composition"): automatic (Latin text goes out per
  character; pinyin, kana and similar are shown in a chip above the key bar and sent
  when confirmed), live, or hold until confirmed. Autocorrect replacements
  (`insertReplacementText`) are ignored rather than guessed.
- The key bar keeps focus in the terminal by swallowing the pointer-down.
- Layout: the app is sized to `visualViewport` (`src/lib/keyboardViewport.ts`),
  `data-keyboard` marks an open keyboard (a drop of 120 px or more against the
  tallest height at the same width, so rotation is told from a keyboard), the
  bottom safe area is dropped while the keyboard covers it, and `MainActivity.kt`
  pads the WebView with the IME inset under edge-to-edge. The viewport meta has
  `interactive-widget=resizes-content`.
- Touch: tap focuses and shows the keyboard; long press selects a word, with two
  draggable handles and a Copy, Select line and Paste toolbar (clipboard plugin);
  one finger scrolls the scrollback (arrow keys in full-screen programs, wheel
  events when the program asked for the mouse), two fingers scroll four times as
  fast (Page Up and Down in full-screen programs); pinch changes the font size and
  is remembered (also in Settings). xterm.js re-renders its rows during a touch,
  so the listeners sit on each touch's own target, and its own touch scroll is
  stopped so the two do not fight.
- Hardware keyboards on tablets go through `src/lib/shortcutTable.ts` like the
  desktop (settings, shortcut list, new host, close tab, copy, paste, host
  search); plain Ctrl+C and friends stay with the shell.
- The key bar: Esc, Tab, sticky Ctrl (tap arms for one key, double tap locks),
  Alt as ESC prefix, arrows that repeat while held, then a second row that
  swipes sideways: Home, End, Page keys, paste, symbols and F1 to F12. Haptics
  on press where the device has them. The bar is customisable (Settings, "Customise
  the key bar": reorder, move between rows, remove, add keys and command keys that type
  a snippet, optionally with Enter).

Still to judge on a real device: how Gboard and the iOS keyboard actually behave
against the state machine (the sequences are recorded from their documented
behaviour, not from a device), the IME inset in a real WebView, selection feel,
haptic strength, and inertia scrolling, which is not implemented.

If xterm.js proves too weak on touch, the fallback is a native terminal widget
fed by the same engine; the engine and host list are not affected.

### No SSH agent

There is no `SSH_AUTH_SOCK` and no OpenSSH named pipe on a phone, so the
authentication chain is a key held in memory (from the vault), keyboard-interactive
and password. The engine already works that way (`AgentSource::Disabled`). Agent
forwarding, the 1Password agent and FIDO2 hardware keys have no path yet; security
keys over NFC or USB would need platform code. Keys reach the phone through the
encrypted sync (phase 5), which is also the answer to "how do my hosts get here":
a phone has no `~/.ssh/config` to import, so the prototype's only inputs are typing
a host in and, later, sync.

### Other findings

- The sync client (`easyssh-sync`, a dependency of the store) builds for Android
  and iOS, but its HTTPS stack verifies certificates through the platform on Android,
  which needs an initialisation call and a small Kotlin component from the app
  before the first request. Not done; sync on mobile is blocked on it.
- The generated Android project targets a very new SDK (compileSdk 37, AGP 9.3.1,
  Gradle 9.6.1); it built on the runner's image without changes. The activity enables
  edge-to-edge, so the web view draws under the system bars; the UI uses
  `env(safe-area-inset-*)`, which has to be confirmed in the Android WebView.
- Debug builds are unusable as a size reference (239 MiB, almost all debug
  symbols); use the release number.
- The iOS project (`src-tauri/gen/apple`) is generated on macOS only, so it was
  produced by the iOS CI job and checked in from there (the job regenerates it
  only when the folder is missing).
- Telemetry, the MCP server, serial ports, local shells, split panes, snippets, tunnels and
  file transfer are desktop only in this prototype. The web view's error reporter
  calls `telemetry_report_frontend`, which is a no-op on mobile.

## Recommendation

**Commit to Tauri mobile, Android first, with iOS built in the same CI from the
start, and gate the full phase on one device test.**

Reasons:

1. The risky half, the engine, is already portable. Six crates built for both
   mobile targets unchanged, and a russh shell ran end to end through the same
   prompt events the desktop uses. Nothing in the engine pushed toward a different
   stack; every alternative (Kotlin and Swift, Flutter) would still embed this Rust
   engine over FFI and still have to solve the same platform problems below.
2. The pipeline already produces installable artifacts from the one repo: a
   13.8 MiB release APK and an unsigned iOS simulator app, in about 11 and 13
   minutes, with no signing and no extra infrastructure. That is a fair size for an
   SSH client and leaves room for the features above.
3. The UI carried over. Tokens, the button family, the dialogs for passwords and host
   keys, i18n and the terminal theme were reused; the touch path is about 650 lines of TypeScript,
   and the 44 px rule is enforced by a screenshot check, not by review.
4. The blockers are product problems, not framework ones. Background limits, the
   Keystore, biometrics and the missing agent are the same in any framework; their
   answers (tmux reattach, hardware-backed key store, sync for keys) are mostly
   decisions plus well-bounded platform code.

Where Tauri mobile is the risk: **terminal input and selection on touch**, through
xterm.js, and the maturity of the Tauri Android and iOS plugin story for the
Keystore, Keychain and biometrics. Neither could be judged without a device, so
the commitment should carry a gate.

**Gate before the rest of phase 7** (about a week, a person with an Android phone
and an iPhone): type a realistic session through the key bar with Gboard and the iOS
keyboard (vim, tmux, `ctrl-c`, history search, Chinese input), rotate the phone,
background and resume the app, and judge the result. If typing is not good enough
after a day of fixes to the key bar and viewport handling, switch the terminal widget
and keep everything else. If the plugin work for the Keystore turns out to need more
than the Kotlin shim assumed, that changes the schedule, not the choice.

## What is left for a real mobile release

In rough order:

1. Run it on devices and fix what the gate finds (IME, keyboard layout, touch
   selection and copy, safe areas, rotation, tablets).
2. ~~Move the connection registry, SFTP and tunnels into `easyssh-engine`.~~
   Done, see the update at the top.
3. ~~Vault on mobile~~ Done: Keystore and Keychain key stores, biometric unlock,
   auto-lock on background, saved passwords and keys, the first-run flow and the
   vault settings. Compiled in CI; the native code is not run on a device yet (see
   the list of what is not verified above).
4. ~~Sessions under background limits~~ Done: grace period and clean close,
   reconnect with backoff, per-host tmux or screen attach, keepalive, the opt-in
   Android notification (see "Background execution"). Left: the relay through the
   sync server, and a device test of Doze behaviour.
5. Sync on mobile: platform certificate verification, sign-in, hosts, groups and
   tags, jump hosts and host editing are done (engine sync). Left: team vaults and
   host history screens.
6. ~~Terminal toolbar completeness~~ Done: function keys, Home/End/Page, Alt, key
   repeat, a customisable bar, selection and clipboard UI, font size gestures.
7. Release engineering: Android signing and the Play listing (including the
   foreground-service and "SSH client" policy questions), iOS signing, TestFlight,
   an app-store build in `release.yml`, x86_64 and armv7 split decisions,
   crash reporting with consent on mobile.
8. ~~Accessibility pass~~ Done in the app (names on every control, 44 px targets
   checked in CI, a screen reader mode for the terminal, text size follows the
   system setting, grouped settings rows); to be checked with TalkBack and
   VoiceOver on devices.
