# 06: Cross-platform acceptance and documentation

**What to build:** The generic browser import is verified end to end on macOS and Windows, documented for users, and protected against regressions in the known Linux path. The completed feature includes all translations, the scan and App-Bound guidance, and the live-import rules. The implementation passes the focused test suites and `check:changed` on the integration branch.

**Blocked by:** 03, 04, 05

**Status:** in-review

收口记录：十个非英文 catalog 已补齐真实翻译，扫描提示改为通用 “other browsers”。macOS 真机扫描确认 ego lite `Profile 1` 有 3,059 cookies，并发现未列出浏览器 Quark（109 cookies）；真机完整导入仍沿用 spec 已记录的 ego lite 2,795/3,060 证据，本次未重新触发 Keychain 授权。Windows 真机验证在当前 macOS 环境不可执行。Settings 菜单组件测试覆盖扫描触发与平台门控，但空态/失败态的整页集成测试仍未单独补。Ardia 的 Linux libsecret 兼容已按解密结果回退多个 application；旧 macOS 目录仅在当前 Ardia 安装可导入时去重，否则仍作为发现源保留。

- [x] The user browser-import guide covers scanning, discovered sources, Windows App-Bound Encryption, and live import by platform.
- [x] Ardia and Dia remain incidental known macOS sources, with registry coverage and no discovery regression.
- [x] All new user-facing copy passes `i18n:check` in every supported language.
- [x] Linux still lists only the known sources and keeps its existing keyring behavior.
- [x] Manual macOS scan finds the real ego lite profile and an unlisted Chromium browser.
- [ ] Fresh manual macOS import from real ego lite and Chrome while both are open.
- [ ] Manual proof on Windows shows Chrome/Edge with the App-Bound explanation, imports Firefox, and omits an app-bound Chromium fork from scan results.
- [x] Focused browser-import, contract, wizard-logic, and settings tests pass.
- [ ] `check:changed` is green on the integration branch; `check` currently fails on pre-existing unrelated lint errors, including `packages/provider-grok/src/server/adapter.test.ts` and server-test files.
