# 2.2.19 交接摘要（插件页面赞助入口 + 赞赏码弹层）

## 背景
- 2.2.18 的赞助只落在 README 与项目主页（`docs/index.html`），点击工具栏图标打开的
  **插件弹窗（popup）** 里没有任何赞助入口，用户反馈「插件页面并没有显示赞助」。
- 本轮把赞助入口补进扩展弹窗并重发 2.2.19；不补 2.2.0–2.2.17 的历史 Release
  （Releases 仅保留 v2.2.19；v2.2.18 已存在，无赞助但不再回改）。

## 改动（`src/popup/`）
- **头部**：`.app-header` 改为 flex 两端对齐；品牌区 `.brand-text` 从「名称 + 标语同行」
  改为两行（名称上、标语下，标语 9px uppercase 不变），给右上角徽章让位。
- **徽章 `#sponsor-open`**（`.sponsor-badge`）：`♥ 赞赏` 粉红渐变胶囊（`#ff6b8b → #ff3d6e`，
  高 28、圆角 pill、白字 700、focus-visible 描边），`aria-haspopup="dialog"`
  `aria-controls="sponsor-modal"` `aria-expanded` 随开合切换；文案 `data-i18n="sponsorBadge"`。
- **弹层 `#sponsor-modal`**：复用 `.modal-overlay` / `.modal`（默认 `hidden`）；标题
  `sponsorTitle`、说明 `sponsorDesc`、白底圆角 `.sponsor-qr-wrap` 内 `src="sponsor-alipay.png"`
  （210×315，1260×1890 原图 2:3）、提示 `sponsorHint`（`text-wrap: balance`）、底部
  `ghost-btn` 关闭 `#sponsor-done`（`sponsorClose`）与右上角 `×` `#sponsor-close`。
  - HTML 静态文案中 `sponsor-close` 的 `aria-label` 与图片 `alt` 写英文占位（避开
    `settings.test.js` P3-10「含中文必须带 data-i18n」护栏），运行时由 `applyI18n`
    用 `sponsorCloseLabel` / `sponsorQrAlt` 覆盖为当前语言。
- **交互（`popup.js`）**：`el` 新增 5 个引用（`sponsorOpen/Modal/Close/Done/Qr`）；
  `openSponsorDialog` / `closeSponsorDialog` 仿推荐弹层：`body.modal-open` + `.app` `inert`
  + 打开后焦点落关闭按钮 / 关闭后归还徽章；点击徽章、遮罩、`×`、底部按钮、`Esc` 关闭，
  `Tab` 焦点圈在弹层内。
- **资源与打包**：`docs/sponsor/alipay.png` 复制为 `src/popup/sponsor-alipay.png`
  （372,076 B，真实 PNG）；`tools/pack.js` `RUNTIME_FILES` 追加该文件（29 文件）。
- **多语言**：`zh_CN` / `en` 各 +7 键：`sponsorBadge` `sponsorTitle` `sponsorDesc`
  `sponsorHint` `sponsorQrAlt` `sponsorClose` `sponsorCloseLabel`。
- **文档**：`README.md` 赞助区补一句「插件页面右上角 ♥ 赞赏徽章，点开即可显示同一张赞赏码」；
  `CHANGELOG.md` 新增 2.2.19 段；`manifest.json` / `package.json` 2.2.18 → 2.2.19。

## 测试与门禁
- 新增 `tools/test/popup-sponsor.test.js`（7 条）：头部徽章位置与可访问属性、弹层默认
  hidden / 图片引用 / 关闭控件、`el` 映射、开合（modal-open + inert + 焦点归还）、
  遮罩 / Esc / Tab 绑定与 `applyI18n`、双语 7 键、PNG 签名 / 2:3 比例 / 打包清单。
- 全量单测 **537/537**，`npm run lint` 0 错误；`npm run check` 退出 0
  （`check-2.2.19.log`：parity / dual-output / baseline 48 张 0 差异）。
- 视觉验证：本地 mock `chrome.*` + 静态服务，无头 Chrome 截图
  `popup-2.2.19-header.png`（380×640）与 `popup-2.2.19-modal.png`（380×640，弹层完整、
  提示两行均衡）。注意 headless 视口最小 500 宽，弹层截图由 500×640 截图居中裁剪得到，
  真实扩展弹窗宽 380 时 modal（352）同样居中。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.19.zip`（29 文件，3,672,060 B），
  SHA256 `A1CFC43F7E45ED184F6C61609A04DC11355341E4F05F4619D3126E6970A0EA10`；
  `SHA256SUMS` 19/19 `sha256sum -c` OK。
- Git：main 提交 + tag `v2.2.19` 推送 origin（main 是唯一分支，Pages 源 main /docs）；
  GitHub Release `v2.2.19` 附 zip。
