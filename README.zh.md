[English](README.md) | 简体中文

# 网络代理

DeepSeek Harness 设置页中的网络代理卡片。打开 **设置 → 网络代理**，可在 **不使用代理**、**系统** 和 **手动** 三种模式间切换。

- **系统**：读取当前 Windows 用户级代理设置（`ProxyServer` / `ProxyOverride`），并把 HTTP 代理地址和例外地址写入 Harness 配置。
- **手动**：填写代理地址（例如 `http://127.0.0.1:7890`）和逗号分隔的例外地址；**额外例外地址** 在三种模式下都有效，会合并进 `NO_PROXY`（例如 `tokenhub.tencentmaas.com`）；**测试连接** 会通过该代理发起 CONNECT 隧道以检测连通性。
- **不使用代理**：从 `~/.dsh/.env` 中移除由本插件管理的代理变量。

在 shell 中导出或从父进程继承的代理变量优先于 `~/.dsh/.env`；若手动模式看似无效，请先清除这些变量。Harness 在启动、加载插件之前只解析一次出站代理策略。本插件把 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY` 写入 `$DSH_HOME/.env`（默认 `~/.dsh/.env`）。**修改模式或地址后需要重启 DSH** 才会生效。

仅支持 `http://` 与 `https://` 代理 URL，DSH 会拒绝 SOCKS 与 PAC。本机回环地址始终直连；遥测和模型编写的程序（ptc-runtime / workflow worker）按设计保持直连，完整例外清单见 DSH 的网络代理指南。关闭插件不会撤销已写入的 `.env` 值，请选择 **不使用代理** 来清除。
