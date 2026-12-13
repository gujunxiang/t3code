# 05: Windows App-Bound availability and exclusions

**What to build:** On Windows, installed Chrome and Edge remain visible in the import list. When their Local State contains an app-bound key, the source reports an `appBoundEncryption` reason and the wizard explains that T3 Code cannot decrypt those cookies on Windows. Discovered Chromium browsers that use App-Bound Encryption, Edge WebView2 containers, and Electron app data are excluded from scan results. Firefox-family discovery is wired to the Windows roots from ticket 04.

**Blocked by:** 02, 04

**Status:** resolved (7de06c03da)

Ticket 02 的 Settings 扫描入口目前仅在 macOS 显示；本 ticket 需要让 Windows 也显示扫描入口。Ticket 04 已提供 Windows `%APPDATA%` Firefox 发现，但 `discoverBrowserImportSources` 目前在 Windows 只开启 `allowFirefox`；本 ticket 需要补 Windows Chromium 扫描与 ABE 排除。

- [x] Known Chrome and Edge with an app-bound key appear in the Windows import list with a clear explanation.
- [x] Known Chrome or Edge without an app-bound key follow the normal import path.
- [x] Discovered app-bound Chromium, WebView2 containers, and Electron app data are absent from scan results.
- [x] Windows Firefox-family sources discovered in ticket 04 remain importable when they use standard encryption.
- [x] The new unavailable reason and its copy are translated and covered by contract, wizard-logic, and settings UI tests.
