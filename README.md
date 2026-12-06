English | [简体中文](README.zh.md)

# Network proxy

A settings-page card for DeepSeek Harness. Open **Settings → Network proxy** to choose between **Don't use proxy**, **System**, and **Manual**.

- **System** reads the current Windows per-user proxy (`ProxyServer` / `ProxyOverride`) and writes its HTTP URL and bypass list for Harness.
- **Manual** accepts one proxy URL (for example `http://127.0.0.1:7890`) and a comma-separated bypass list. **Extra bypass addresses** apply in every mode and are merged into `NO_PROXY` (for example `tokenhub.tencentmaas.com`). **Test connection** opens a CONNECT tunnel through the entered proxy to check reachability.
- **Don't use proxy** removes the managed proxy variables from `~/.dsh/.env`.

Proxy variables exported in the shell or inherited from the parent process take precedence over `~/.dsh/.env`; clear them if manual mode appears to have no effect. Harness resolves its outbound proxy policy once at startup, before plugins load. This plugin writes `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` to `$DSH_HOME/.env` (default `~/.dsh/.env`). **Restart DSH** after changing the mode or address.

Only `http://` and `https://` proxy URLs are supported; SOCKS and PAC are rejected by DSH. Loopback addresses are always bypassed. Telemetry and model-written scripts (ptc-runtime / workflow workers) remain direct by design; see DSH's network proxy guide for the full exception list. Turning the plugin off leaves the last written `.env` values in place—choose **Don't use proxy** to clear them.
