# Browser integration tests

These tests start three real pieces:

- the Codex Panel server;
- its browser WebSocket gateway;
- headless Chromium through Playwright.

Only the Codex App Server socket is fake. The test process supplies RPC replies and live notifications, so it never sends a prompt to a model and does not use tokens. The Panel is also given a nonexistent Codex binary path. This makes an accidental fallback to a real Codex process fail instead of spending tokens.

The current flow covers the bugs found during the multi-host GUI work: workspace session filtering, active status after refresh, visible pending and accepted steers, steer recovery when daemon history omits it, optimistic prompt rendering while `turn/start` is unanswered, duplicate-message reconciliation, compact tool streaming without closing or moving an expanded tool, canonical history after host switches, stale slow-host replies, App Server reconnect and session restore, reload recovery, clickable agent image links read through the correct host, and mobile composer focus without resetting conversation scroll.

`fixtures/codex-timeline-0.155.1.json` adds a sanitized timeline replay based on a live browser check against that release. It keeps the older fixture for unrelated RPCs. Unlike the original synthetic timeline tests, live messages have different IDs from saved history, and summary history omits steers and intermediate replies. The replay checks delayed steer consumption, commands on both sides of a response, host switching, refresh, and empty completion notifications. History requests must still use the lightweight summary view.

The same versioned flow also checks session rename on a remote host: both viewing tabs update, the name survives reload, the draft stays intact, and cancel, blank input, and daemon errors do not replace the saved name.

The workspace catalog scenario adds 120 synthetic folders to test all-session filtering across reload, reconnect, and host switching, draft preservation, and searching/selecting full paths in a scrollable desktop/mobile picker without preloading session history.

`saved-sessions-browser.test.mjs` uses the existing 0.153.2 fixture for shared
bookmarks: native right-click/keyboard menus, modified-click new tabs, separate
title-menu bookmark actions with keyboard and touch access, uncluttered lists, removal, reload/tab
sync, renamed titles, cross-host opening with Back navigation, independence from
workspace/search filters, search clearing, and phone spacing. Saving adds no
history reads or subscriptions; the normal list stays in place. Separate browser
profiles test device sync, legacy imports, stale-import removal protection and
reconnecting after a Panel restart. The harness isolates the saved-list file.
Unit tests check concurrent operations, atomic-write failure and persisted state.

Image input coverage checks picker/paste/drop, thumbnail removal, rejected formats/bytes/sizes/counts, IndexedDB quota failure, drafts across reload/host switching, exact image bytes uploaded to an isolated remote fixture HOME, 20-image new threads and image-only steers, the temporary storage note, accepted-steer persistence, lazy history image loading, disk indicators, and no automatic resend of an uncertain image prompt after reload. The upload protocol has its own `uploadProtocol` version marker (0.160.1); older conversation fixture versions are unchanged. The command mock executes only the fixed storage helper, never arbitrary commands or a model.

`upload-drafts-browser.test.mjs` holds an upload chunk while the user edits the
composer. Success, failure and reload must preserve the newer draft; the submitted
caption stays separate from it.

`npm run test:uploads` is an optional real-daemon test pinned to `experiments/fixtures/uploads-0.160.1.json`. Set `CODEX_UPLOAD_TEST_BINARY` to a matching standalone binary. It creates an isolated HOME/CODEX_HOME and a local fake Responses endpoint, transfers 20 synthetic PNGs totaling 500 MiB, checks `localImage` processing and the storage note, then resumes history after deleting only the test originals. No credentials or external model calls. It needs Python 3, at least 5.5 GiB free, and temporarily writes 500 MiB. Unit tests cover rotation, expiry, protected/uncertain sends, reservations, low disk space and symlink safety using small temporary files.

`navigation-browser.test.mjs` uses the existing versioned 0.153.2 daemon fixture.
It checks Back/Forward across sessions, hosts and workspace filters, draft and
scroll restoration, new sessions, Manage-page navigation, rapid navigation with
a delayed RPC, and Back while a send awaits acknowledgement. Reloads, list
refreshes and daemon reconnects must not add visits or erase the Forward branch.

`wake-reconnect-browser.test.mjs` uses the same versioned 0.153.2 fixture.
Three Chromium tabs lose their sockets while list/resume RPCs fail. Each keeps
its own URL, cached conversation and draft, then retries without adding browser
history or sending prompts. It also checks a missing remote host across Panel
restart/reload and switching away before a queued retry. This simulates wake-up
connection failures; it does not suspend the desktop itself.

`session-settings-browser.test.mjs` uses the existing versioned 0.153.2 fixture.
It checks the title/path menu, remote creation with an editable starting directory,
failed creation without draft loss, duplicate-click protection, and late resume/create
replies across session/host changes. Empty path uses the daemon default. Existing-session
path edits prepare a cd request without sending it or claiming a changed directory;
draft text survives reload. Rename/archive coverage opens the same menu, including
the disabled archive action for running sessions. Mobile width is checked as well.

`path-completion-browser.test.mjs` adds the synthetic `directories-0.172.0.json`
fixture, checked against a read-only live `fs/readDirectory` response. It covers
selected-host folder listings, prefix filtering without repeated parent reads,
keyboard and touch selection, spaces/Unicode, hidden folders, bounded results,
listing errors, stale replies and preserved composer drafts. Browsing never starts
a session, model turn or shell command. Unit tests cover path splitting and filtering.

```sh
npm run test:integration
```

For a fresh checkout, install the browser once:

```sh
npx playwright install chromium
```

`npm test` runs the fast unit suite. `npm run test:all` runs both suites.

## Shared OAuth2 Proxy gateway

`shared-oauth.test.mjs` runs the actual `deploy/shared-oauth.caddy` snippet with
loopback-only Caddy, a synthetic authentication endpoint, isolated fixture
daemons, and Chromium. It checks per-app access policy, denied API writes and
WebSockets, preserved upload bodies/Origin, cookie refresh, auth-service failure,
login deep links, mobile expiry notices, text/image draft recovery, no prompt
resend, and continued direct access. It does not perform real OIDC or contact the
shared SSO system.

Use `CODEX_PANEL_TEST_CADDY=/path/to/caddy npm run test:integration` with Caddy
2.11 or newer (verified with 2.11.7). This test reports a skip if a suitable binary
is unavailable; the normal browser tests still run. The distro Caddy 2.6.2 lacks
the snippet's `stream_timeout` directive. Tests isolate Caddy's configuration and
data directories and never reload the system Caddy or live Panel.

## Real-daemon question experiments

The optional `experiments/questions.test.mjs` suite runs the real Codex **0.163.0** binary against a loopback fake Responses endpoint. It uses a fresh temporary `CODEX_HOME` and workspace, inherits no API credentials, and never attaches to the live daemon. It also opens the actual Panel in Chromium to answer questions and check reload/cross-client recovery. Test processes and temporary data are cleaned up on exit.

```sh
CODEX_QUESTION_TEST_BINARY="$(command -v codex)" npm run test:questions
```

Resolve the binary before npm changes PATH: on this host, npm otherwise finds an older Codex install. The suite fails on a version mismatch instead of silently applying old expectations. Inputs and version metadata live in `experiments/fixtures/questions-0.163.0.json`; the older fixtures are retained. These tests are separate from `test:all`, which still needs no Codex installation.

Verified behavior:

- Pending `item/tool/requestUserInput` requests replay on `thread/resume`, including after every client disconnects. One client's answer resolves the request for the other clients; a stale second answer is ignored.
- Plan-mode requests have `isBlocking: true`. With the experimental `default_mode_request_user_input` flag enabled, Default-mode requests have `isBlocking: false`, but the tested tool still waits for its answer and reports `waitingOnUserInput`. Do not derive agent activity from `isBlocking` alone.
- Interruption emits `serverRequest/resolved` without supplying an answer. Resolved is not proof of an accepted answer.
- Dismissal returns `{ "answers": {} }` to the original native request. In 0.163.0 this resolves across clients, does not replay on reconnect, reaches the model as an empty answer map and lets the turn complete normally. Both direct-protocol and real-browser tests verify this without a turn interruption.
- With `send_message_to_user_async` enabled, the async attention tool emits an `agentMessage` with `delivery: "async"` and `questions: null`, continues generation, and accepts a reply through `turn/steer`. The browser sends a quoted answer without changing the composer draft. Native `clientId` marks the answered async message across tabs.
- Browser reload recovers the native pending question through real-daemon replay. The earlier fake-daemon reload experiment did not reproduce that behavior.

The browser experiment asserts that an external answer removes the question card. It also submits native answers using the original request ID and checks session scoping, restored choices, waiting status and composer drafts. Daemon-process restart recovery remains outside this experiment; reconnect here means a client connection loss while the daemon stays alive.

`questions-browser.test.mjs` is part of the normal no-Codex browser suite. Its separate `fixtures/questions-0.162.1.json` uses generated protocol types for structured `agentMessage.questions`; it is synthetic, not a real tool recording. It checks live clickable options, free text, no automatic submit, stable fields/focus during streaming, host switches, reload, failed-send retry, cross-tab answer recognition, idle-turn replies, and mobile layout. Ordinary assistant prose is not guessed into question buttons.

The acknowledgement-only replay reproduces the 2026-10-15 remote-host failure with sanitized text: the Panel attaches after the question, the daemon accepts a steer without emitting its native user message, and summary history omits the answer. It checks the persisted question link and ordering, live closure in a second tab, closure after reload, the accepted/waiting label, no automatic resend, and replacement by one native answer later. Unit tests cover Panel restart and read-only recovery of older question receipts missing clientId; real duplicate sends remain visible.

Both experimental feature flags are set only on the isolated process. No live configuration is changed.

Question browser coverage also checks Ignore / Show question: no answer RPC or steer,
reload persistence, same-browser tab sync, host scoping, draft restoration, new question
visibility, native-resolution removal and reused native IDs in a later turn. Ignoring
is browser presentation only, not daemon cancellation or proof of an answer.
Dismiss coverage separately checks confirmation cancellation, permanent browser-local
removal of old async cards without sending prompts, and native empty-answer replies.

## Fixture versions

`attention-browser.test.mjs` uses synthetic `attention-0.163.0.json` status metadata
alongside the older session fixture. It tests working/waiting badges, no unread for
unopened sessions, independent same-browser tabs, host switches/reload, scrolled-up
reading, foreground acknowledgement, mobile/sidebar visibility, disconnect handling,
and a clock-advanced 30-second list refresh with no additional history/resume calls.
Unit tests cover bounded tab storage, event replay and failed/interrupted turns.

`rendering-browser.test.mjs` uses the separate synthetic `rendering-0.163.0.json`
assistant-text fixture. It checks copying filesystem paths without navigation or
file requests, external links, reload, mobile width, clipboard failure fallback,
and preserved composer drafts. Mermaid and ordinary code source stay available.

`diagrams-browser.test.mjs` uses synthetic `diagrams-0.163.0.json` assistant text.
It checks the 1200 px desktop conversation/composer, lazy local Mermaid loading,
Raw / Rendered switching, a diagram wider than the screen, mobile overflow,
preserved preview/scroll across live updates, sequence diagrams, invalid source,
unsafe diagram links, unchanged ASCII/code blocks and source availability after
reload. No model calls or external diagram services.

Daemon traffic lives in `fixtures/codex-app-server-<version>.json`. Every fixture must contain:

- `fixtureSchemaVersion`, for our own fixture shape;
- `recordedAgainst.codexCliVersion`;
- `recordedAgainst.appServerVersion`;
- `recordedAgainst.protocolVersion`;
- a creation date and a source note.

The test validates those fields and checks that the App Server version matches the filename. It runs every fixture in the directory, so adding a new Codex version does not remove the old regression baseline.

After a Codex upgrade, copy the latest fixture to a new versioned filename, check the RPC shapes against that release, then adjust only the new copy and fake server behavior that the new protocol requires. Keep synthetic data clearly marked as synthetic; do not describe it as a recording.
