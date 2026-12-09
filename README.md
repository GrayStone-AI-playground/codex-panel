# Codex Panel

A small browser client for one or more persistent Codex App Servers.

The browser connects only to this panel. The panel keeps the App Server JSON-RPC connections and forwards live thread events. Codex remains responsible for sessions, models, reasoning settings, permissions, tools, and execution.

## Access and multi-host design

One machine runs Panel. Each connected machine runs its own managed Codex App
Server, under that machine's Codex user. The connections work as follows:

| Who initiates the connection | Connects to | Purpose |
| --- | --- | --- |
| Your browser | The authentication gateway in front of Panel | HTTPS and WebSocket access to the UI, API and live events. |
| The gateway | The Panel web service | Forwards authenticated browser traffic. |
| Each remote host's SSH client | The SSH server on the Panel host | Maintains an outbound SSH connection that reverse-forwards its App Server Unix socket. |
| The Panel backend | A local or forwarded Unix socket on the Panel host | Uses `codex app-server proxy` to exchange requests and events with the selected App Server. |

**The remote host initiates SSH; Panel sends Codex requests back through that
existing tunnel.** Panel does not open an SSH connection to the remote host.
Remote hosts need outbound SSH access to the Panel host, but no inbound SSH or
public App Server port. Each remote keeps its SSH private key and Codex
authentication locally. The browser needs access only to the Panel origin, not
to any remote machine.

The Panel host can also run its own App Server, reached through its local Unix
socket without a tunnel. Sessions, files and command execution belong to the
selected machine; the remote machines do not need to connect to one another.

Panel is for one trusted user's environments. It has no built-in login, separate
web user accounts or per-host access rules: anyone admitted to an instance can
use its connected hosts, subject to each Codex session's permissions. For access
from other machines, put authentication at the gateway and restrict the Panel
backend port to that gateway. Local use can connect directly to Panel's loopback
address. See [the setup instructions](#remote-host-design) and
[the gateway guide](deploy/shared-oauth.md).

## Design boundary

Panel owns browser navigation, drafts, bookmarks, message rendering and attachment
transfer. Runtime settings and session actions come from the selected Codex App
Server. The official TUI remains the fallback for controls the HTML client lacks.

Keep additions tied to using those sessions. Attachment storage is temporary and
limited to Panel's dedicated upload directory. Directory suggestions use the
selected host's API. Authentication belongs to the external gateway; Panel only
reports access failures. Remote hosts connect through the documented socket tunnel.

Preserve independent tab URLs and pending sends, explicit submission, bounded
history loading and subscriptions, and recovery of drafts after reconnects.

## Run it

Install Codex and authenticate it on the machine that will run the App Server.
For a new checkout, create the ignored local host configuration before starting:

```bash
npm ci
cp config/hosts.example.json config/hosts.json
npm start
```

The default URL is `http://127.0.0.1:3014`. The example service also binds to loopback.
Panel has no built-in login; use an authenticated gateway for access from outside
the machine. The Panel reaches Codex's managed App Server through
`codex app-server proxy`; the App Server stays on its default Unix control socket.

Edit `config/hosts.json` for your machines and optional absolute `defaultCwd`.
This file and `config/hosts.local.json` are ignored by Git. Keep credentials,
real hostnames and personal paths in local configuration; committed examples and
test fixtures should use fictional values. Do not overwrite an existing host
configuration when upgrading.

The HTML GUI at `/` is the primary view. Open `/tui` for the thin browser shell around the official Codex TUI. Open `/manage` for App Server status, update/recovery controls, and the remote-machine setup guide.

The session list shows daemon Working / Waiting status, or Unknown while disconnected. Visible tabs refresh list metadata every 30 seconds without preloading histories. New reply / Done markers only follow sessions opened in that tab (up to 200, remembered across reloads); another tab/device cannot mark them read. They clear when this tab is visible, focused and at the latest content. Failed/stopped turns have their own labels. Markers use observed reply/completion events, not timestamps: changes missed while disconnected or unsubscribed are not reconstructed. This does not add subscriptions or extend their normal lifetime.

Filesystem references in chat look like highlighted links, but clicking copies the path and shows a small confirmation popup. It copies the path without the Panel hostname or editor line suffix. Image previews still open normally, and external web links open a new tab.

The desktop conversation and composer use up to 1200 px. Mermaid fences in assistant messages have Raw / Rendered controls; rendering loads the locally bundled Mermaid only on request. Wide diagrams retain their natural size and scroll horizontally instead of shrinking labels to fit. Ordinary code/ASCII blocks stay as scrollable text. Live updates preserve unchanged previews and their scroll position; reload starts with raw source. Invalid or oversized diagrams keep their source and show an error. Rendering uses strict mode in a separate document and displays the result as an inert SVG image; the chat page's CSP is unchanged.

Question cards have Ignore / Show question controls. Ignore only collapses the card in this browser; it sends no answer and does not cancel a waiting Codex request. The choice survives reloads and syncs across same-origin tabs, scoped to the host/session/question. Saved answer and composer drafts stay intact.

Dismiss removes the card after confirmation. For a native pending request, Panel returns an empty answer set to Codex: the request closes across clients and the task can continue without an answer, not an interruption. For older async messages, there is no pending request to cancel; Dismiss permanently removes that card in this browser without sending a prompt. The original conversation text remains. Native dismissal was verified against Codex 0.163.0.

For shared SSO, see [the OAuth2 Proxy integration guide](deploy/shared-oauth.md)
and [central Caddy snippet](deploy/shared-oauth.caddy). Test the authenticated
hostname alongside the existing direct route. Panel shows a sign-in notice when
the gateway rejects API access or a reconnect, while keeping saved drafts.

Useful environment variables:

```text
CODEX_PANEL_HOST=127.0.0.1
CODEX_PANEL_PORT=3014
CODEX_PANEL_HOSTS_FILE=./config/hosts.local.json
```

The example user services assume the checkout is at `~/code/codex-panel`, Node is
at `/usr/bin/node`, and Codex is at `~/.local/bin/codex`. Adapt the paths and daemon
working directory in the installed copies for your machine. `%h` is systemd's
home-directory specifier; `%t` is its user runtime directory.

To supervise the daemon on an unattended host, install and enable the dedicated
user service. Finish active turns before replacing an existing daemon service:

```bash
mkdir -p ~/.config/systemd/user
systemctl --user disable --now codex-app-server.service 2>/dev/null || true
legacy_unit=~/.config/systemd/user/codex-app-server.service
if [ -f "$legacy_unit" ] && [ ! -L "$legacy_unit" ]; then
  mv "$legacy_unit" "$legacy_unit.legacy-websocket"
fi
install -m 644 deploy/codex-managed-app-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now codex-managed-app-server.service
```

The service runs the normal `codex app-server daemon start`, adopts its detached process, starts at
boot, and restarts it after a crash. `codex-app-server.service` is only a compatibility alias for
this same unit; do not run a second WebSocket App Server against the same `CODEX_HOME`. The local Panel also exposes
`Restart App Server` or `Recover App Server`; that action restarts this systemd unit. The Panel is a
client and recovery control, never the daemon's process owner.

To run Panel as a user service, install `deploy/codex-panel.service` in the same
directory, adapt its checkout path, then run `systemctl --user daemon-reload` and
`systemctl --user enable --now codex-panel.service`. Use an installed override to
change the bind address if a gateway on another machine must reach Panel, and
restrict that backend port to the gateway.

Terminal clients and the Panel then use that same daemon:

```bash
codex --remote unix://
```

The local host entry does not need a socket path because `codex app-server proxy` finds the managed control socket:

```json
{
  "id": "local",
  "label": "Local",
  "transport": "proxy",
  "defaultCwd": "/home/user/workspace"
}
```

## Remote-host design

The invariant is one managed App Server per machine and `CODEX_HOME`. Panel, terminal Codex, and the TUI fallback subscribe to that same daemon. There is no browser ownership or take-over flow.

For another machine, forward its managed Unix control socket into the Panel host.
The remote machine initiates the SSH connection; the Panel host never needs SSH
access into it. The remote machine needs only Codex and OpenSSH, not a Panel agent
or inbound SSH service. The examples below use `panel.example.test` and
`panel-user` as placeholders for the Panel host and its OS account.

On the Panel host, the Panel service creates the directory that holds forwarded
sockets. To create it manually as the same user:

```bash
install -d -m 700 "/run/user/$(id -u)/codex-hosts"
```

The SSH server on the Panel host must also replace stale socket paths when a
reverse tunnel reconnects. Install the included setting once, validate it, then
reload SSH:

```bash
sudo install -o root -g root -m 0644 deploy/60-codex-panel-tunnels.conf /etc/ssh/sshd_config.d/60-codex-panel-tunnels.conf
sudo sshd -t
sudo systemctl reload ssh
```

On the remote machine, ensure its managed daemon is running:

```bash
codex app-server daemon start
```

Then, also on the remote machine, keep an outbound reverse Unix-socket forward
running. Set `panel_uid` to the result of `id -u` for the Panel user on the Panel
host, not the remote user's UID:

```bash
panel_uid=1000
ssh -NT \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -R "/run/user/${panel_uid}/codex-hosts/$(hostname -s).sock:$HOME/.codex/app-server-control/app-server-control.sock" \
  panel-user@panel.example.test
```

The remote machine's short hostname becomes the socket filename and machine ID. The Panel scans this directory every five seconds, so a host named `buildbox` appears from `buildbox.sock` without editing `hosts.json` or restarting the Panel. `/manage` provides two user systemd units: a managed daemon with an editable `WorkingDirectory`, and the tunnel with `Wants`/`After` dependencies that start the daemon first. Set the daemon's directory and Codex executable paths for that remote user before installing. First enabling the daemon unit replaces a manually started daemon, so finish active turns first; reuse an existing daemon service rather than installing a second manager. The guide also includes `loginctl enable-linger` for startup after reboot without login. Remote systemd starts the daemon; Panel itself never SSHes out or manages remote processes or keys.

`codex app-server proxy --sock PATH` bridges Panel's WebSocket protocol over stdin/stdout to either the default managed socket or one of these forwarded sockets. WebSocket host entries remain supported for compatibility, but are not needed for this design.

## Protocol upgrades

The adapter is isolated in `lib/app-server-client.mjs`. To inspect the exact protocol shipped with the installed Codex version:

```bash
npm run schema
```

Generated files are local upgrade aids and are not committed.

## Development checks

Use `npm ci` to install the locked dependencies. Run `npm test` for unit tests and
`npm run test:integration` for browser tests. The upload tests need Python 3;
install Chromium once with `npx playwright install chromium`. These suites use
isolated fixture servers and temporary data, with no model calls or live-daemon
changes. See [the test guide](integration/README.md) for optional Caddy tests and
version-pinned real-daemon experiments.

Commit source, fixtures and the lockfile together with the behavior they change.
Keep local host configuration, generated protocol files and test output out of Git.

## Current scope

### HTML route

- Clear the workspace filter to see all sessions on the selected host, ordered by App Server activity time
- URL-backed host, workspace, and session selection so separate tabs stay independent
- Collapsed Saved sessions list across hosts, independent of workspace/search filters. Open the current session's title menu to Save session or Remove from saved sessions, alongside Rename and Archive. Session lists have no bookmark buttons and keep the browser's normal right-click, keyboard menu and long-press actions. Bookmarks are shared across all devices using this Panel; the normal list stays in place. Session search has a clear button.
- Rename the selected session through its App Server, with live name updates across tabs
- Archive the opened idle session from its header beside Rename; check Archived in the sidebar to restore sessions. Uses the host's native archive, keeps drafts, and updates other open tabs. No permanent-delete button.
- Searchable workspace picker with full paths and session counts, plus arbitrary typed paths
- Last-opened session remembered separately for each workspace
- Draft recovery across refresh and dropped connections, with duplicate-safe retry of in-flight sends
- Image attachments via the + button, paste, or drag/drop; removable previews and browser-stored image drafts survive reload and session switching
- Timed RPCs; uncertain writes are checked against daemon history and are never resent automatically
- Per-session scroll restore; a view near the bottom continues following new output
- Latest 10 turns on initial load; older tool-heavy history is not downloaded
- Lazy agent-image loading through the App Server that owns the file, including normal Markdown images and image links in saved conversation history
- Thread history, live streaming, steering, interrupt, approvals, and questions
- Question cards show clickable choices and a typed answer. Native questions answer the original request; async questions send a quoted reply without changing the composer draft. Cards stay scoped to their session and native cards clear when another client resolves them. Ordinary assistant prose has no automatic choice buttons.
- Accepted steers stay in the turn timeline; native message order wins, and omitted tool previews retain their neighbouring messages across refresh/host switches
- Live/history message IDs are reconciled within each turn. Summary history keeps only the first user and latest agent message; switching hosts preserves already-streamed messages in the tab cache, while a full page reload still uses compact history.
- Dynamic daemon model and reasoning choices
- Sanitized full Markdown and generic rendering for unknown future item types
- Mobile keyboard viewport handling and a visible send button

Type `/` in the composer for the small set of controls implemented by this HTML client. Model and reasoning choices come from the selected host's App Server. The official TUI remains the complete Codex command surface.

Saved sessions live in `$XDG_STATE_HOME/codex-panel/saved-sessions.json` (default
`~/.local/state/codex-panel/saved-sessions.json`); `CODEX_PANEL_SAVED_SESSIONS_STATE`
can override the file. Include it in Panel backups. The existing single-user
Panel access boundary applies: all connected devices share this list. Browser-local
bookmarks migrate on reload/reconnect, with their local copy kept until the server
confirms the import. Imports cannot resurrect previously removed bookmarks;
explicitly saving the session again can. Drafts, navigation and unread markers
remain separate from this shared list.

Attach up to 20 PNG, JPEG, WebP, or GIF images, 500 MiB combined, and 40 megapixels per image. Images can be sent alone, with text, or as a steer. The browser uploads in 1 MiB chunks through the Panel and the selected App Server's streaming `command/exec` API. The prompt carries `localImage` paths, not the original bytes. No shared filesystem, outbound SSH, or model call is needed for the transfer. Hosts need Python 3 and streaming command APIs (tested on Codex 0.160.1).

Originals live in the daemon user's `~/.local/share/codex-panel/uploads-v1`. Each host has a 5 GiB cap and a 5 GiB free-space reserve. New uploads reserve the full batch first and rotate the oldest eligible originals when the cap fills. Originals expire after 30 days; abandoned/incomplete or unsent uploads expire after one idle hour. Pending/running prompts are protected. Uncertain sends remain protected until resolved rather than risking deletion. A full protected store rejects new uploads. Cleanup runs every five minutes while the Panel can reach the host, and before accepting uploads; offline hosts are checked after reconnect. Only this dedicated directory is cleaned; Codex history and workspace copies are never removed.

Each image prompt includes a visible, foldable storage note telling Codex about expiry/rotation and to copy an original into the workspace if the task needs it long-term. Expired original links report why the file is gone. Codex can retain a processed image in its own history; this is separate disk usage, not counted in the upload cap. Manage shows Panel host filesystem usage and per-host upload/reserved/protected bytes and free disk space. A low-space warning appears beside attachments.

Draft images and pending-send copies use browser IndexedDB. Sent images in history load on click. If image delivery is uncertain after disconnect/reload, the Panel preserves the attachments and requires an explicit retry; matching caption text alone is not proof of image delivery. The Panel does not permanently spool remote uploads on its own disk. Uploads stop after 55 minutes; retry from the saved browser draft if the connection fails.

The Panel keeps no more than 20 subscribed sessions per machine. An unviewed, inactive subscription is released after five minutes. The App Server may keep an unsubscribed thread loaded for its own grace period; the Panel does not keep renewing it.

### TUI fallback

- Real installed Codex TUI in one server-side `codex --remote` PTY per browser tab
- Global host session search and workspace selection
- Official prompts, slash commands, approvals, model/effort footer, and keyboard behavior
- Mobile key bar, touch scrolling, keyboard viewport fit, and reconnect of the selected session
- App Server and any remote auth token remain server-side; the PTY exits with the browser connection
