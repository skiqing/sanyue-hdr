# 交接摘要：HDR Vision 2.2.17

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
在 2.2.16 修掉 720p×2 周期性回退后，实施 P3 中先做的两项（用户确认「先把 P3-A +
P3-B 实现并跑门禁」）：
- **P3-A**：`_rifePresentTick` 呈现节拍吸附（同频整数拍；异频提前容差 0.45 周期）。
- **P3-B**：rVFC 生成提交延后到 rAF 呈现 blit 之后（`_rifeGenPending` /
  `_flushRifeGenPending`），并修复因此暴露的 rAF 循环重入问题（`_rifeLoopRunning`）。
- P3-C（tier 预算口径）、P3-D（多相位 head 融合）、P3-E（6× 对齐）未做，留待后续。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；归档 `D:\hdr-vision-1.6.0\02-releases`；工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：manifest/package 同步 → CHANGELOG/README → `npm run check` 留证 → `npm run pack` → zip 复制 `02-releases/` + 追加 `SHA256SUMS`（大写哈希、LF、`sha256sum -c` 全 OK）→ commit + tag → 推 `origin HEAD:refs/heads/release/2.2.0` 与 tag（**远端 `main` 是另一条线勿推**）→ 交接摘要本地提交不推送。
- **门禁**：`npm run lint` 0、`npm test` **528** 条、`npm run check`（coverage/verify/wgsl/parity/dual-output/probe-knobs/rife-contract/rife-parity/rife-tune/baseline 0/48）。本机用户 Chrome 常占 GPU，`check-rife-parity` 的 720p 计时门禁（7ms/6ms）与 `check-rife-tune` 冷启动/探针计时偶发抖动失败（曾见 11ms/10ms/冷启动 6730ms），单独重跑或整链重跑通常通过；不计入代码缺陷。
- 逃逸阀：`dataset.rifeTickSnap='0'` 关 P3-A；`dataset.rifeGenDefer='0'` 关 P3-B；`dataset.rifeStaticSkip='full'` 显式全图静态挂起；`dataset.rifePace='1'` 探针日志。

## 2.2.17 改动（`src/content/video.js`）
- 构造器新增 `_rifeSnapLastAt = 0`（P3-A 上次呈现时刻）、`_rifeGenPending = false`
  （P3-B 延后生成请求）、`_rifeLoopRunning = false`（循环回调重入守卫）。
- 新增 `_rifeTickSnapEnabled()` / `_rifeGenDeferEnabled()`（读 dataset 逃逸阀，默认 true）。
- 新增 `_flushRifeGenPending()`：有请求则清标志；`_rifeBusy` 或 `!_rifePresentActive()`
  直接返回（与旧 busy 跳过语义一致），否则调 `_maybeGenerateRifeMid()`。
- rVFC 回调活跃分支：`_rifeGenDeferEnabled() && typeof requestAnimationFrame === 'function'`
  → 置 `_rifeGenPending = true`；否则直接 `_maybeGenerateRifeMid()`（rAF 回退路径不变）。
- `_ensureRifePresenter()`：入口判据加 `_rifeLoopRunning`；循环回调 `try { ... } finally
  { this._rifeLoopRunning = false; }`，在 `_rifePresentTick(now)` 之后调用
  `_flushRifeGenPending()`。**关键坑**：循环内 `_rifeRafId` 为 0，`_flushRifeGenPending`
  → `_maybeGenerateRifeMid` 的跟随采样等待分支再调 `_ensureRifePresenter()` 会重复起
  rAF 链（探针实测 3 条链、每帧 3 拍抽槽、F 暴增 616）；`_rifeLoopRunning` 阻止重入。
- `_rifePresentTick()`：
  - `snapOn` + `_presentFps >= 24` 且 `|period - 1000/presentFps| <= max(1, 1.04%)` →
    snap 模式：每 rAF 拍消费一槽，`_rifeSnapLastAt` 记相对间隔，超 1.5 周期只记迟到不补画；
  - 异频分支：`tol = snapOn ? Math.max(0.5, period * 0.45) : 0.5`，仍按 `_rifeNextSlotAt += period` 格点推进，迟到 >1.5 周期重置并 `lateSlots++`（原逻辑）。
- 所有重置点（`_ensureRifeTextures`、`_pauseRifeForPresent`、`_closeRifeForFpsCap`、
  `_resetRifePresentationState`、源帧 >250ms 间隙块、`stopRendering`）清 `_rifeSnapLastAt` 与 `_rifeGenPending`。

## 测试与验证
- `tools/test/rife-presentation.test.js` 新增 5 条（总数 528/528）：
  - 2.2.17（P3-A）行为：同频提前 2.5ms 仍逐拍消费；逃逸阀回退旧 0.5ms 跳过；120Hz 呈现 + 60fps 输出隔拍抽槽；同频长间隔只记迟到只画一帧。
  - 2.2.17（P3-B）行为：`_flushRifeGenPending` 单次消费、busy/降级丢弃、两逃逸阀 helper。
  - 2.2.17（P3-B）行为：rAF 循环先 `draw` 后 `gen`。
  - 2.2.17（P3-B）行为：回调内重入 `_ensureRifePresenter` 不新增 rAF 链。
  - 2.2.17 源码锚点：snap 判据/容差/`_rifeGenPending`/`_flushRifeGenPending` 顺序/逃逸阀/`_rifeLoopRunning`。
  - 更新原 2.2.8 抽槽源码锚点（旧 `now + 0.5 < ...` 断言改为新判据）与重置测试（校验两新字段清零）。
- `npm run lint` 0；`npm test` 528/528；`npm run check` 退出 0，留证工作区 `check-2.2.17.log`（最终成功轮：multi 0.0/255、parity 6.30/5.40ms、baseline 0/48）。
- **真扩展探针**（新脚本 `pace-2217-diag.js`，复制源码到 `probe-ext/`，720p 2×@60Hz
  稳态 ~5s，AMD RDNA2；环境变量 `PACE_TICK_SNAP_OFF=1` / `PACE_GEN_DEFER_OFF=1`
  切逃逸阀）：
  | 场景 | dt p50 | dt p90 | dt p99 | max | 回退 F |
  |---|---|---|---|---|---|
  | 默认 A+B（24/25/30fps） | 16.6–16.7 | 16.9–17.1 | 17.1–17.9 | 18.6–20.2 | 1/0/0 |
  | 双关（2.2.16 旧行为） | 16.6–16.7 | 17.7–17.8 | 18.3–19.5 | 18.5–20.7 | 0/0/0 |
  | 仅关 A（B 开） | 16.7 | 16.8 | 16.9–17.2 | 17.2–18.6 | 0/0/0 |
  | 仅关 B（A 开） | 16.6–16.7 | 17.7–18.1 | 18.5–19.1 | 19.1–21.9 | 0/0/0 |
  | A+B + `rifeStaticSkip='full'`（30fps 生成 92 vs 154） | 16.7 | 16.8 | 17.0–17.3 | 17.6–18.9 | 0/0/0 |
  结论：**P3-B 是帧间隔收敛主因**（p90 17.7–18 → 16.8–17.1，p99 18.3–19.5 → 17.1–17.9）；
  P3-A 在本机与旧判定帧间隔相当（rAF 稳定时等价，抖动时防整拍跳过），保留默认开并可用
  `rifeTickSnap='0'` A/B 回退。探针分析修正：旧脚本把 `_rifePresentTick` 锚点写到新
  判据上，且补了 `gapsOver25/30` 与 `K`（snap 拍）计数；所有场景 draws ~305–308/5s（单
  rAF 链）、`stale` 字段是探针配对口径误报（G 事件带 srcSeq 与 S 比较方式问题，不影响
  F/draws 结论），`lateSlots` 1–15 正常。
- **未做真机观感复测**（用户重载 2.2.17 后确认）；120/144Hz 场景未用探针实测（本机 60Hz）。

## 发布状态
- 本地 commit `f6a34cd`，tag `v2.2.17`；交接摘要另提本地提交（未推送）。
- 归档：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.17.zip`（28 文件 / 3220.0 KB），SHA256 `CF0977BDD1AD9900F5C8F1A2DA77DCB050CB9F3A396CFD9166EE84B17ABCB218`，`SHA256SUMS` 17/17 OK。
- **远端仍停在 2.2.16 之前**（2.2.16、2.2.17 均未推成功；本机代理 `127.0.0.1:52913` 持续 502/超时，直连也超时）：
  ```bash
  cd /d/hdr-vision-1.6.0/source && git push origin HEAD:refs/heads/release/2.2.0 && git push origin v2.2.16 v2.2.17
  ```
  核对 `git ls-remote origin refs/heads/release/2.2.0 refs/tags/v2.2.16 refs/tags/v2.2.17 refs/heads/main`：release 与两 tag 指向 `f6a34cd`/`f8853a9`，`origin/main` 仍 `22e52b8`。

## 下一步
1. 网络恢复后补推 `release/2.2.0` 与 `v2.2.16`、`v2.2.17` 并核对远端 SHA。
2. 用户真机重载 2.2.17 复测 720p×2 观感（24/25/30fps），必要时用 `rifeTickSnap='0'`/`rifeGenDefer='0'` 对照 A/B。
3. 若 1080p 2× 或 120/144Hz 3×–4× 的 `gpuMs` 吃紧：做 P3-C（tier 预算口径）、P3-D（多相位 head 融合）、P3-E（6× 对齐，注意 MAXT 已是 5，真卡点是 `_RIFE_ALIGN_MAX_MUL`、`_planRifePair` 4 相上限、`_rifeOutTexs` 4 张）。

## 关键文件
- `src/content/video.js`：`_rifeTickSnapEnabled/_rifeGenDeferEnabled/_flushRifeGenPending`、`_ensureRifePresenter`、`_rifePresentTick`、rVFC 回调、各重置点。
- `tools/test/rife-presentation.test.js`；`CHANGELOG.md`、`README.md`、`docs/handover-2.2.17.md`。
- 工作区：`pace-2217-diag.js`（及 report：`pace-2217-diag-default-AB.json`、`-bothoff.json`、`-snapoff.json`、`-deferoff.json`、`-static-full.json`）、`check-2.2.17.log`。
