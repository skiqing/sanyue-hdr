# 2.2.22 交接摘要（诊断详情在 iframe 页面拿不到数据的修复）

## 背景
- 用户反馈：「第一次打开诊断正常，后面插件网页的诊断详情就获取不到数据」。
- 根因：内容脚本按 `all_frames: true` 注入同页所有 frame；popup 的 `fetchStatus()`
  调 `chrome.tabs.sendMessage(tab.id, { type: GET_STATUS })` 时**不带 `frameId`**，
  消息会广播到全部 frame、谁先 `sendResponse` 谁生效。广告 / 弹层等 iframe 里
  没有视频，其控制器也同步回了一份空诊断（`video: null`、`status: no_video`），
  抢走首包，popup 就渲染成「本页无有效视频」+ 一排「—」。
- 复现（真实 Chrome + 扩展 + 本地 720p 视频页）：
  - 无 iframe 页面：每次打开弹窗诊断都正常（14 行、HDR 已激活）。
  - 静态 iframe 页面：12/12 次无 frameId 请求全部拿到子 frame 的空诊断。
  - 首开时无 iframe、12s 后动态插入 iframe：第 1 次弹窗诊断正常，第 2 次起
    「此页面未找到视频」，与用户描述完全一致。
- 不能简单改成只发 `frameId: 0`：本项目支持 iframe 接管视频（全局显存预算），
  视频在 iframe 内的页面需要子 frame 的诊断。

## 改动
- **`src/content/controller.js`**
  - `handleMessage(GET_STATUS)` 改为分级应答：
    - 顶层有视频（`_frameOwnsVideo()`）→ 同步立即回包（0ms）；
    - 子 frame 有视频 → `setTimeout` 30ms 后回包（顶层也有视频时让顶层先赢）；
    - 顶层无视频 → `setTimeout` 80ms 后兜底回「本页无有效视频」（给接管视频的
      子 frame 抢答窗口，仍远小于 popup 2000ms 超时）；
    - 子 frame 无视频 → `return false` 不应答。
  - 新增 `_isTopFrame()`（`window.top === window`，try/catch 兜底；测试沙箱无
    `window` 时按顶层处理）与 `_frameOwnsVideo()`（与 `getDiagnostics()` 的
    active 同口径：`videoManager.renderers` 中存在未销毁且未失败的渲染器）。
  - `_init()` 的 `onMessage` 包装改为 `return this.handleMessage(...) !== false;`
    —— 不回包的子 frame 立即关闭消息通道，避免返回 `true` 占着通道。
  - 应答体仍是 `{ status: this.getStatus(), diag: this.getDiagnostics(), v: this.getScriptVersion() }`
    （护栏③源码锚点不变）。
- **`tools/test/settings.test.js`**
  - `loadControllerHarness(adapterBehaviour, opts)` 新增 `opts.childFrame`（注入
    `window = { top: {} }`）并返回 `ctx`；默认不注入，既有用例行为不变。
  - 新增 2 条 vm 行为回归：
    - 无视频子 frame 返回 `false` 且同步/延后都不回包；顶层无视频 79ms 不回、
      80ms 回一次（`diag.video === null`）。
    - 顶层有视频同步回包（`status === ACTIVE`、`diag.video` 来自渲染器）；有视频
      子 frame 29ms 不回、30ms 回。
- **版本 / 文档**：`manifest.json`、`package.json` 2.2.21 → 2.2.22；`CHANGELOG.md`
  新增 2.2.22 段；新增本文件。

## 验证
- 全量单测 **553/553**，ESLint 0 错误，`npm run check` 退出 0（`check-2.2.22.log`：
  multi max=0.0/255、timed max=0.0/255，baseline 0/48）。
  `check-rife-parity.js` 性能门禁在本机偶发抖动（首次运行 720p 静态跳过 6.10ms
  略超 6.0ms 阈值，重跑 5.90ms，最终整轮 7.00/6.00ms 通过），与本次改动无关。
- 真实 Chrome（CTF 159）+ 未打包扩展 `D:/hdr-vision-1.6.0/source` + 本地视频页，
  直连 `chrome.action.openPopup()` 读弹窗 DOM：
  - 无 iframe：每次弹窗状态「HDR 已激活」，14 行诊断完整。
  - 首开无 iframe、12s 后插入 iframe：第 2 次弹窗仍为「HDR 已激活」+ 完整诊断
    （修复前为「此页面未找到视频」）。
  - 视频位于 iframe 内的页面：弹窗仍能显示「HDR 已激活」与子 frame 诊断
    （修复未破坏 iframe 接管）。
- 复现脚本与报告留在工作区：`repro-diag.js`、`repro-iframe.js`、
  `repro-late-iframe.js`、`repro-iframe-video.js`、`repro-diag-report.json`。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.22.zip`（30 文件，3,673,844 B），
  SHA256 `C8E1ABF83F46FB33BF494E8D4140F957BA62EC9446B048D37C49DE64B5110892`；
  `SHA256SUMS` 追加 2.2.22 行（22/22 `sha256sum -c` OK）。
- Git：main 提交 + tag `v2.2.22` 推送 origin；GitHub Release `v2.2.22` 附 zip。
- 分支 / Release 政策沿用：远端仅 main（Pages 源 main /docs）；不补 2.2.0–2.2.17。

## 未决 / 后续
- 若后续再有「某页诊断缺失」，先看 `diag-source` 一行与 `chrome.tabs.sendMessage`
  的 frame 归属；本次改动后多 frame 应答顺序由时间分层（0 / 30 / 80ms）决定。
- 待用户拍板项仍挂起：LICENSE 是否收紧；是否补发历史 Release；P3-D 1080p×2；
  慢核显首次调优顿挫优化。
