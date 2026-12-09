# Shared OAuth2 Proxy integration

Panel remains one OS user's environment. Central Caddy and shared OAuth2 Proxy
handle login and the rule allowing only the owner into this instance. Panel does
not consume identity headers, OIDC tokens, or authentication cookies.

## Debug rollout: keep the current route

For an existing LAN deployment, keep its current bind address, hostname and
direct URL working while testing a **new** authenticated hostname. Both routes
use the same running Panel and Codex daemons; no second Panel instance is needed.
Do not change the Panel bind address, firewall, DNS for the old name, or daemon
services as part of this preparation. The old route intentionally bypasses SSO
until cutover; protecting the new hostname alone does not secure all access.

Browser drafts, image attachments, and saved selections belong to their browser
origin. They do not automatically move from the old URL to the new hostname.
Sessions themselves remain on the same backend. Keep unfinished drafts in their
original tabs while debugging.

## Central Caddy configuration

`shared-oauth.caddy` is an importable snippet, not an installed route. Example
below uses proposed names and a proposed group; replace them with the shared
gateway's agreed values. The example backend is `panel-backend.example.test:3014`;
replace it with the private address of your Panel server.
The snippet was validated with Caddy 2.11.7; the distro's 2.6.2 lacks its
`stream_timeout` setting. Validate with the actual central Caddy binary before
loading the new route.

```caddyfile
import /etc/caddy/shared-oauth.caddy

panel.example.test {
    # Use the existing trusted-certificate configuration for this hostname.
    import panel_shared_oauth panel-backend.example.test:3014 127.0.0.1:4180 %2Fpanel-owner 30m
}
```

Arguments are Panel upstream, shared OAuth2 Proxy upstream, URL-encoded allowed
Keycloak group, and maximum WebSocket lifetime. The example group `/panel-owner`
must contain only this Panel's owner. Set this policy in Caddy, never from a
browser-supplied query/header. The shared gateway must provide the groups claim
and support `/oauth2/auth?allowed_groups=...`; verify this with its installed
version. A login valid for another application must still be denied here.

Use the application's own hostname at `/`, not a URL subdirectory. Preserve
`Host` and `Origin`: Panel checks these for WebSockets and uploads. Caddy handles
WebSocket upgrades automatically. No forwarded-user header or shared Panel token
is needed. API requests and WebSocket handshakes receive 401/403 on denial;
ordinary page navigation receives the gateway's login page and retains the exact
return URL, including host/workspace/thread query parameters.

The shared gateway owns its Keycloak client, callback URL, secure cookies, cookie
domain, redirect allowlist, refresh policy, and logout route. If it uses a central
callback hostname, its cookie must also reach the protected application hostname.
Only share that cookie domain across trusted applications. Configure forwarded
headers to be trusted only from Caddy. The snippet proxies `/oauth2/*` to that
gateway and forwards refreshed cookies back to the browser, including split
cookies. It strips cookies/bearer credentials before forwarding to Panel.

Existing WebSockets do not run a new auth check per message. `30m` bounds their
lifetime; the reconnect must pass the gateway again. Actual revocation latency
also depends on the gateway's token/session refresh policy. A shorter lifetime
causes more reconnects, and the TUI's browser PTY is recreated on reconnect. This
is bounded rechecking, not immediate central logout. Browser expiry notices are
for usability, not security enforcement.

## Validate before cutover

1. The old URL still opens and its WebSocket remains connected.
2. The new hostname asks for login, then returns to the same deep link.
3. The allowed account can use HTML, Manage, TUI, images, and uploads; another
   valid SSO account cannot. Denied API writes must never reach Panel.
4. Cookie expiry followed by WebSocket reconnect shows the sign-in notice;
   signing in preserves that origin's draft and never automatically retries a
   prompt. Auth-service failure must deny access, not fall through to Panel.
5. Test long-running connections, mobile/browser reload, cookie refresh, and
   logout with the real gateway. Local fixture tests cannot establish real OIDC
   or Keycloak session behavior.

After the authenticated route works and cutover is explicitly requested, restrict
the backend port to central Caddy (or a private tunnel) and retire the old bypass
routes. A central proxy cannot reach a loopback-only backend without a tunnel.
Changing the new Caddy route does not require restarting Panel or Codex.

References: [Caddy forward_auth](https://caddyserver.com/docs/caddyfile/directives/forward_auth),
[Caddy streaming](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming),
[OAuth2 Proxy endpoints](https://oauth2-proxy.github.io/oauth2-proxy/features/endpoints/).
