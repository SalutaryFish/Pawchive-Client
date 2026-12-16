# Background downloads

## Current behavior

Pawchive runs transfers in Rust. On desktop the process must stay alive for
a transfer to run. The optional scheduled wake helper can reopen the app for
a due schedule. Mobile checks overdue schedules on resume.

With background downloads enabled, Android uses a dataSync foreground
service with a notification. [Android 15 and later](https://developer.android.com/develop/background-work/services/fgs/timeout)
allow six hours of background dataSync work per 24 hours across the app.
On timeout the service stops promptly. A denied start or timeout blocks
further start attempts until the activity resumes. A finished queue stays
stopped. Android may still terminate the process.

On iOS, [UIKit grants a limited window](https://developer.apple.com/documentation/uikit/uiapplication/beginbackgroundtask%28expirationhandler%3A%29).
Pawchive returns its task identifier on expiration or completion, once.
It can request another window for pending work on return to the foreground.
Long transfers may be suspended.

After process loss, interrupted rows are marked failed at launch. Use Retry.
HTTP downloads can reuse staged bytes when the server confirms the strong
ETag and range. Other transfers may restart from zero.

## Proposed implementation order

1. **Automatic recovery first.** Add an append-only SQLite migration for
   durable work IDs, source identity, relative destination, user intent,
   transfer owner, attempt number and next retry time. Never store temporary
   URLs, cookies, passwords or authorization headers. Reconcile OS tasks,
   final files and staged bytes before marking jobs stale at startup. Claim
   each attempt transactionally. Ignore late completions for old attempts.
   Respect cancel, pause, disabled background work and network preferences.
   Re-resolve the provider and current download root. Resume only a verified
   prefix. Back off on transient failures with a retry limit. Prompt for a
   missing password and leave permanent failures available for manual retry.
2. **Android.** Use [user-initiated data transfer jobs](https://developer.android.com/develop/background-work/background-tasks/uidt)
   on Android 14+ for explicit user downloads with a visible notification.
   Initialize the Rust worker independently of the activity. Checkpoint on
   job stop and distinguish user stops from retryable interruptions. Retain
   the foreground service on older Android versions. Schedule unattended
   work separately with JobScheduler under OS constraints.
3. **iOS.** Use a stable [background URLSession](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background)
   for eligible HTTPS files. Reconnect on launch, match task IDs, stage
   completed files before the delegate returns and finish system callbacks
   after durable state updates. Require equivalent DNS, redirect, header and
   credential protection before handing off a URL. Background sessions
   follow redirects automatically, so keep sources without those guarantees
   on the Rust path. A suspended app cannot serve its own loopback URL.
4. **Encrypted providers.** Keep MEGA and Proton in the Rust worker until
   safe encrypted staging is available. Evaluate verified block downloads
   separately. Re-resolve expired sources, authenticate and decrypt locally
   before publishing files, and bound disk use. Preserve provider-specific
   error handling.

## Acceptance tests for recovery

Kill and relaunch mid-transfer and during final rename. Simulate duplicate
callbacks, changing ETags, expired links, denied starts, timeout, network
loss, low disk space and a moved iOS container. Verify exact file contents,
one final row and notification, no duplicate workers, no leaked secrets,
and no restart after explicit pause, cancel or system user stop. Test on
physical devices with the screen locked and after reopening the app.
