# 2.2.20 交接摘要（插件内版权保护 + 永久免费声明）

## 背景
- 用户要求「加强插件内增加版权保护，并注明永久免费使用」。
- 2.2.19 的 ♥ 赞赏入口容易让人误以为扩展有付费/功能锁；MIT 许可允许再分发，
  版权保护以「署名 + 版权/许可声明随扩展处处可见 + LICENSE 随包分发」为主，
  不做 DRM/混淆（开源 MIT 扩展的合理边界）。

## 改动
- **弹窗首屏（`src/popup/popup.html` / `popup.css`）**：`header` 下新增
  `.free-banner#free-banner`（`role="note"`，青色 ✓ 圆点 + 胶囊）：
  「永久免费使用 · 全部功能开放，赞赏完全自愿」，`data-i18n="freeBanner"`。
- **页脚（`popup.html` / `popup.css` / `popup.js`）**：`.app` 内末尾、
  `recommended-modal` 注释之前新增 `footer.app-footer#app-footer`：
  - `.footer-copy`：`footerCopyright`「版权所有 © 2026 卅月 · 卅月 HDR · 保留署名与许可声明」；
  - `.footer-meta`：`footerFree`「永久免费使用 · 赞赏完全自愿」· `footerLicense`「MIT 许可」·
    `#footer-version`（空容器，由 `applyI18n` 用 `EXT_VERSION` 注入 `v2.2.20`，不写死）。
  - `popup.js`：`el.footerVersion` 映射 + `applyI18n` 注入逻辑。
  - 注意：页脚 HTML 注释里不要出现字面量 `popup.js`（`settings.test.js` 的
    「manifest / popup 加载顺序正确」用 `indexOf('popup.js')` 定位 `<script>`）。
- **赞赏弹层（`popup.html`）**：`sponsorDesc` 默认/双语文案改为「永久免费使用……
  完全自愿」；新增 `.sponsor-free`（`sponsorFree`：「永久免费使用 · 赞赏完全自愿，
  不影响任何功能」）与 `.sponsor-copy`（`sponsorCopyright`：「版权所有 © 2026 卅月 · 卅月 HDR」）。
- **源码版权横幅**：全部 16 个运行时 JS（background / shared / content ×12 / popup.js）、
  `popup.css` 首行加 `/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · All Rights
  Reserved · MIT License · https://skiqing.github.io/sanyue-hdr/ */`；`popup.html` 在
  `<!DOCTYPE html>` 后加 `<!-- ... -->`。保留原行尾（CRLF 的 3 个文件）与
  `rife-rt.js` 的 BOM（BOM 后紧跟横幅）。
- **元数据 / 打包**：`manifest.json` 增加 `homepage_url`；`tools/pack.js`
  `RUNTIME_FILES` 在 `manifest.json` 后加入 `LICENSE`（30 文件）。
- **多语言**：`zh_CN` / `en` 各 +6 键：`freeBanner` `footerCopyright` `footerFree`
  `footerLicense` `sponsorFree` `sponsorCopyright`；`sponsorDesc` 改写。英文横幅/弹层
  徽标文案刻意收短，保证单行不折行。
- **文档**：README 开头加永久免费 + 版权声明，`## 许可` 改为「许可与版权」（三条：
  永久免费 / 保留署名 / 扩展内声明），`## 赞助` 明确永久免费；`docs/index.html`
  徽章加「永久免费使用」，赞赏弹层与页脚同步；`CHANGELOG.md` 新增 2.2.20 段；
  `manifest.json` / `package.json` 2.2.19 → 2.2.20。

## 测试与门禁
- 新增 `tools/test/copyright.test.js`（8 条）：首屏提示条位置/文案、页脚位置与
  三处声明 + 空版本容器、赞赏弹层免费/版权行、`footerVersion` 注入、双语 6 键 +
  「永久免费」措辞、manifest author/homepage/版本同步、LICENSE MIT 正文与随包、
  全部运行时源码版权横幅（JS 顶部 + BOM 保留 + CSS/HTML）。
- 全量单测 **545/545**，`npm run lint` 0 错误；`npm run check` 退出 0
  （`check-2.2.20.log`：multi max=0.0/255、timed max=0.0/255，baseline 0/48 超阈）。
- 视觉验证：mock `chrome.*` + 本地静态服务 + 无头 Chrome，中/英双语文案截图核对
  首屏提示条、页脚（单页隐藏其它区块）、赞赏弹层；英文精简后横幅与徽标均单行。
  产物：`popup-2.2.20-header.png`、`popup-2.2.20-footer.png`、`popup-2.2.20-modal.png`。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.20.zip`（30 文件，3,676,409 B），
  SHA256 `5121076EB12EC11CE19B7B7A7614DE3B4CE93CB65E0EAEDE0E0DE00807FE4C2A`；
  `SHA256SUMS` 20/20 `sha256sum -c` OK。
- Git：main 提交 + tag `v2.2.20` 推送 origin；GitHub Release `v2.2.20` 附 zip。
- 分支 / Release 政策：远端仅 main（Pages 源 main /docs）；不补 2.2.0–2.2.17 历史 Release。
