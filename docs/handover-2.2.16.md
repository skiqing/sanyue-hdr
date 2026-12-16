# 交接摘要：HDR Vision 2.2.16

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）的 2.2.16 处理用户反馈的
**「720p ×2 帧率还会卡顿」**：720p 素材 2× 插帧在真机可见周期性顿挫。结论是两处槽位
节奏缺陷，已修复并用改造后的真扩展探针（720p 2×@60Hz，5s 稳态）实测验证。

- 范围约束沿用：本项目只做在线看视频功能，不加离线批处理方向。
- 2.2.15（上限解耦：P0 跟随屏幕刷新率 + P1 对齐 5×/整除回退）已发布，`v2.2.15`。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：manifest/package 版本同步 → CHANGELOG/README → `npm run check` 留证 → `npm run pack` → zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF、`sha256sum -c` 全 OK）→ commit + tag → 推 `origin HEAD:refs/heads/release/2.2.0` 与 tag（**远端 `main` 是另一条线勿推；本地分支名 `main`**）→ 写交接摘要本地提交不推送。
- **门禁**：`npm run lint`（eslint 0）、`npm test`（当前 **523** 条）、`npm run check`（coverage / verify / wgsl / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / baseline --check 0/48）。
- **源码换行**：仓库为 LF；在 Windows 用 Python 改文件务必还原 LF，否则逐行断言与探针锚点会失配。
- 逃逸阀沿用：`dataset.rifeStaticSkip='full'` 才显式开启全图静态挂起；`dataset.rifePace='1'` 诊断节奏。

## 根因（实测定位）
改造前真扩展 720p 2×@60Hz 稳态 5s：
- 24fps：回退重复源帧 F=251（几乎每拍回退）、生成仅 22 次（应 ~122）；`dt` p50 16.7ms 但 p99 20.5 / max 23.9ms。
- 30fps：F=80；25fps：F=2（正常）。关闭静态跳过（`PACE_STATIC_OFF=1`）后 24fps F→0、生成 115 次，但暴露第二缺陷：旧 `carrySlots` 只保留「`kind==='source' && tex===prevTex`」的未消费槽，丢掉所有未消费 mid 槽 → 相位断裂、队列空窗。

1. **静态全图挂起默认误启用（`rife.js`）**：`pollStatic` 回调无条件 `_noteFullStatic(skip)`（未校验 `_fullStaticMode()`），默认设置下静止/大静态画面进入「每 6 帧才生成一次」，而呈现侧仍按输出节拍抽槽 → 槽位耗尽后每拍回退上一源帧 → 约 0.25s 周期顿挫。原设计明确要求仅 `dataset.rifeStaticSkip='full'` 显式开启。
2. **跨对发布丢弃未消费槽位（`video.js`）**：新一对发布覆盖旧队列，仅留 source 槽，丢掉剩余 mid 槽 → 相位跳变/空槽。
3. **mid 输出纹理复用冲突**：保留跨对未消费 mid 后，新一对写入 `_rifeOutTexs` A 组会覆盖仍被待播槽位引用的纹理。

## 2.2.16 改动
- `src/content/rife.js`（`generateMids`/`generateMid` 的 `done` 回调，2 处）：
  `_noteFullStatic(skip && _fullStaticMode())` —— 全图挂起仅显式 full 模式武装；单帧 refine 静态早退 `rt.setStatic(skip)` 保留。
- `src/content/video.js`：
  - 常量 `_RIFE_SLOT_QUEUE_MAX = 10`。
  - `_ensureRifeOutSetB()`：按需分配第二组 4 张 mid 输出纹理（`_rifeOutTexs2`，B 组），失败时销毁回收返回空；`_ensureRifeTextures` 重建时把 B 组并入 `oldOuts` 延迟释放并清空引用；`destroy()` 释放 `_rifeOutTexs2`。
  - `_pickRifeOutTexs(n)`：按待播槽位引用的纹理集合避开冲突，A 空闲用 A → 否则分配/用 B → 两组均被占用则清空槽位回退 A。
  - `_reuseRifeSlotsForStatic()`：显式 full 挂起跳过生成时，用上一对 `_rifePrevTex` 与 `_rifeMidTexs` 按 `_planRifePair` 相位重建槽位（保留剩余待播槽，`_rifeSlotIdx=0`，置 `_rifeMidPending/_rifePairReady`），维持每拍有内容。
  - `_maybeGenerateRifeMid` 静态挂起分支：`_rifeFullStaticTick` 计数，`%6!==0 && _reuseRifeSlotsForStatic()` 时提前 return。
  - 生成输出纹理改 `_pickRifeOutTexs(plan.phases.length)`。
  - 发布保留弹性队列：未消费槽位（含 mid）全部保留，按 `_RIFE_SLOT_QUEUE_MAX - descs.length` 截尾，`this._rifeSlots = carrySlots.concat(descs)`。
- `tools/test/rife-presentation.test.js`：ctx 补 `GPUTextureUsage`；新增 3 条（弹性队列+B 组分配/仅 source 待播零额外显存/两组冲突清队列；full 复用槽位字段与无 mid 回退；源码锚点）。总 **523/523**。
- `manifest.json` / `package.json` 2.2.15 → 2.2.16；CHANGELOG 2.2.16 段；README 帧插值条目同步。

## 测试与验证
- `npm run lint` 0；`npm test` 523/523；`npm run check` 退出 0，留证工作区 `check-2.2.16.log`（multi 0.0/255、parity 6.20/5.20ms、baseline 0/48）。首次全量曾因 `check-rife-tune` 共享 GPU 抖动（pGpu 4.269 > 1.5×1.917）失败一次，独立重跑 1.396ms 通过、全量重跑退出 0。
- 修复后真扩展实测（默认模式，720p 2×@60Hz 稳态 5s，AMD RDNA2）：
  | 源fps | 回退F | mid/源 | 生成 | effMul | gpuMs |
  |---|---|---|---|---|---|
  | 24 | 0（原251） | 245/62 | 122 | 2.5 | 9.0 |
  | 25 | 0（原2） | 283/- | 128 | 2.4 | 9.1 |
  | 30 | 0（原80） | 154/- | 155 | 2 | 5.0 |
  `dt` p50 16.7 / avg 16.67 / p90 约 19–20 / p99 ≤21ms；errors/exceptions 0。
- 显式 `dataset.rifeStaticSkip='full'`：30fps 生成 92 次（跳过 40% 生成）仍 F=0，24/25fps F=0，无 GPU 校验错误。
- 遗留观察：帧间隔分布仍有 13–20ms（rAF 拍下抽槽，非严格 16.67），p90 ~19–20ms 属系统 rAF 抖动；若真机仍感知抖动，候选 P3：多相位 head 并行/融合、放宽 `_stepRifeTier` 16ms 硬帽、`MAXT` 扩到 5。

## 发布状态
- 本地 commit `f8853a9`，tag `v2.2.16`。
- 归档：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.16.zip`（28 文件 / 3218.8 KB），SHA256 `021F8F6229DE3DDEE66957EACFAD092731411044071F18F5B340044C1525911F`；`SHA256SUMS` 16/16 OK。
- **远端未更新**：`git push origin HEAD:refs/heads/release/2.2.0` 连续失败（300s 超时 → `Empty reply from server` → `CONNECT tunnel failed, response 502`），`curl -I https://github.com` 走代理 502、直连超时 —— 本机代理 `127.0.0.1:52913` 不可用。网络恢复后执行：
  ```bash
  cd /d/hdr-vision-1.6.0/source && git push origin HEAD:refs/heads/release/2.2.0 && git push origin v2.2.16
  ```
  并 `git ls-remote origin refs/heads/release/2.2.0 refs/tags/v2.2.16 refs/heads/main` 核对：release/tag 指向 `f8853a9`，`origin/main` 仍 `22e52b8`。

## 下一步
1. 网络恢复后补推 `release/2.2.0` 与 `v2.2.16` 并核对远端 SHA。
2. 用户真机重载 2.2.16，重点看 720p ×2 在 24/25/30fps 素材上的周期性顿挫是否消失；诊断行核对 `lateSlots`、`gpuMs`、`effMul`。
3. 若高刷高倍率仍吃力：P3 候选（多相位 head 并行、`_stepRifeTier` 硬帽按源帧间隔放宽、`MAXT` 扩 5 并补 parity）。

## 关键文件
- `src/content/rife.js`（静态回调 `_noteFullStatic(skip && _fullStaticMode())`）。
- `src/content/video.js`：`_RIFE_SLOT_QUEUE_MAX`、`_ensureRifeOutSetB`、`_pickRifeOutTexs`、`_reuseRifeSlotsForStatic`、`_maybeGenerateRifeMid`、`_ensureRifeTextures`、`destroy`、`_rifePresentTick` 发布段。
- `tools/test/rife-presentation.test.js`；`CHANGELOG.md`、`README.md`、`docs/handover-2.2.16.md`。
- 探针与留证（工作区）：`pace-2215-diag.js`、`pace-2215-diag-report.json`、`check-2.2.16.log`。
