English | [简体中文](README.zh.md)

# Network proxy

A settings-page card for DeepSeek Harness. Open **Settings → Network proxy** to choose between **Don't use proxy**, **System**, and **Manual**.

- **System** reads the current Windows per-user proxy (`ProxyServer` / `ProxyOverride`) and writes its HTTP URL and bypass list for Harness.
- **Manual** accepts one proxy URL (for example `http://127.0.0.1:7890`) and a comma-separated bypass list. **Extra bypass addresses** apply in every mode and are merged into `NO_PROXY`. **Test connection** opens a CONNECT tunnel to check reachability.
- **Don't use proxy** removes the managed proxy variables from `~/.dsh/.env`.

API routing is a **second layer** that depends on layer 1 (the base mode):

- Layer 1 = "Don't use proxy" → layer 2 is **unavailable** (switches disabled, no effect).
- Layer 1 = System or Manual → layer 2 becomes active and selectable.

The two switches are mutually exclusive and both may be unchecked:

- **API via proxy, others direct**: a local smart proxy on `127.0.0.1:18080` receives all traffic and forwards only key-configured API domains (e.g. `tokenhub.tencentmaas.com`) to the upstream proxy; everything else (bash, git, browsing, tool calls) stays direct.
- **API direct, others via proxy**: layer 1's global proxy stays in place, but key-configured API domains are written into `NO_PROXY` so they stay direct while other traffic follows layer 1.

**Bypass wins**: an API domain in the bypass/extra-bypass list always stays direct, with a UI note.

Neither checked: pure layer 1 behavior. Restart DSH after changes.

API domains are derived automatically from key-configured providers (shown in the UI); loopback/private addresses are excluded.

## Other notes

Proxy variables exported in the shell or inherited from the parent process take precedence over `~/.dsh/.env`. Harness resolves its outbound proxy policy once at startup, before plugins load. This plugin writes `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` to `$DSH_HOME/.env` (default `~/.dsh/.env`).

Only `http://` and `https://` proxy URLs are supported. Loopback addresses are always bypassed. Telemetry and model-written scripts remain direct by design. Turning the plugin off leaves the last written `.env` values—choose **Don't use proxy** to clear them.
