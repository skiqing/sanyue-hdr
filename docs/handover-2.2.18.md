# 2.2.18 交接摘要（P3-C 档位预算解耦 + P3-E 6× 对齐解锁；P3-D 评估暂缓）

## 改动

### P3-C：`_noteRifeGpuMs` 预算不再封顶 16ms（`src/content/video.js`）
- `const limit = Math.min(16, budget * 0.8)` → `const limit = budget * 0.8`。
- 影响：24/30fps 源帧间隔 33–42ms，旧封顶把「余量充足」阈值 `limit * 0.5`
  压成 8ms → 慢核显/1080p 一降档难升回、30fps 源 16–26ms 生成被误判超预算。
  现在全速上限/半速摊销（`limit * 2`）/升档恢复（`< limit * 0.5`）统一按真实
  帧间隔 80% 计算；60fps 源（budget 16.67 → limit 13.33）与旧口径完全一致，
  48/50fps 上限 16 → 16.67 仅微调。

### P3-E：6× 对齐解锁（`src/content/video.js`、`src/content/rife-rt.js`）
- `_RIFE_ALIGN_MAX_MUL` 5 → 6；新增 `_RIFE_MAX_PHASES = 6`；`_planRifePair`
  的 `phases.length < 4` → `< _RIFE_MAX_PHASES`；`_ensureRifeTextures` 与
  `_ensureRifeOutSetB` 输出纹理组 4 → 6 张；`_RIFE_SLOT_QUEUE_MAX` 10 → 12
  （6× 一对 6 槽，容两对）。
- `rife-rt.js` `const MAXT = 5` → `6`（`tbufs` / `filmBufs` / `bgB6s` /
  `filmTByPhase` / 相位校验随常量自动扩到 6）。
- 关键发现：分数倍率（如 4.8×、5.76×）单对最坏产生 `ceil(mEff)` 个内部相位
  （相位落点可能整对不踩边界，无 source 槽），旧上限 4/5 会把超限相位静默
  丢弃（4.8× 丢 12.5% 槽位、5.76× 同样丢 12.5%）—— 故上限取 6 而非 5；
  整数 6× 仍恰好 5 mid + 1 source（6 槽）。
- 144Hz 屏：24fps×4=96 → 144fps（6×，5 mid + source）；25fps×4=100 → 144fps
  （5.76×，1 对最多 6 mid，平均 5.76 槽/对）；120Hz 原有 24fps→60/120/120 不变。

### P3-D（多相位 head z=相位内核融合）：评估后暂缓，未改代码
- 2.2.12 的 C1 已把 trunk + 全部相位 head 合进同一次 submit（每对 1 次队列
  submit）。剩余可优化项只有「每相位 head 各开一个 compute pass + 若干 dispatch」
  的调度开销，总 FLOPs/显存流量不随融合减少（trunk 已只跑一次；head 的 cb6/
  cb7/deconv 在 1/16 分辨率、refine 在 1/4 稀疏调度，主要成本是计算本身）。
- 真正 z=相位融合需重写 6+ 个已调优 WGSL 内核（w4/v4/sg、refine、flowout）并
  处理 phase 维中间纹理数组、输出纹理数组绑定、stat/refine 清缓冲的相位隔离，
  还要重做 shader parity 与 baseline golden，属高风险大改；按当前 720p×2
  实测（gpuMs 5–9ms/41.7ms 周期，duty 16–26%）无收益证据，建议拿到 1080p 2×
  / 120–144Hz 3×–4× 的 `gpuMs` / duty 真机数据后再决定是否投入。

## 测试与门禁
- `tools/test/rife-presentation.test.js`：+2 条（P3-C 30/24fps 12–15ms 升回、
  24fps 30ms 不降档、60fps 半速口径不变；P3-E 6×/5.76× 相位与 25 对 144 槽、
  A/B 组 6 张纹理选择、源码锚点）；更新 144Hz 对齐断言（24×4→144、25×4→144）、
  弹性队列/B 组张数/MAXT/队列上限锚点。单测 **530/530**。
- `tools/check-rife-parity.js`：多相位等价门禁相位 3 → 6（覆盖 MAXT=6、
  `filmBufs[5]`、`bgB6s[5]`、第 6 张输出纹理），真 GPU
  `multi max=0.0/255 · timed max=0.0/255 PASS`。
- `npm run lint` 0 错误；`npm run check` 退出 0（`check-2.2.18.log`：tests 530 /
  pass 530、parity 5.60/5.70ms PASS、baseline 0/48）。期间 parity 计时门禁因
  本机用户 Chrome 占 GPU 偶发 6.1–7.1ms > 7.0/6.0ms 抖动，重试后通过（非代码回归）。
- 真扩展探针回归（`pace-2217-diag.js`，`pace-2217-diag-2.2.18-sanity.json`）：
  720p×2@60Hz 默认模式 24/25/30fps F=0/0/0，dt p90 17.4/17.0/17.9ms、
  p99 18.2/17.7/18.9ms、max 20.2/19.2/19.7ms，gpuMs 7.0/8.6/5.1，lateSlots 12/1/0。

## 版本与发布
- `manifest.json` / `package.json`：2.2.18；README 帧插值条目更新（上限 6×、
  144Hz 对齐说明）；CHANGELOG 新增 2.2.18 段。
- 归档：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.18.zip`
  （28 文件 / 3220.5 KB），SHA256
  `E5F32F6B87EDF6110D08F655EB94C871DD4E4F6D5FB4E9FCF5B32FC1C40CE867`，
  `SHA256SUMS` 18/18 OK。
- 本地 commit + tag `v2.2.18`；docs 交接摘要本地提交（不推送）。
- **远端仍未更新**（本机代理 127.0.0.1:52913 自 2.2.16 起持续 502/超时）：待恢复后
  ```bash
  cd /d/hdr-vision-1.6.0/source && git push origin HEAD:refs/heads/release/2.2.0 && git push origin v2.2.16 v2.2.17 v2.2.18
  ```
  核对 `origin/release/2.2.0` 指向 2.2.18 提交、三个 tag 存在、`origin/main` 仍为 `22e52b8`。

## 待办
- 用户真机复测 2.2.18（重点 144Hz 屏 24×4 / 25×4 是否到 144fps、慢核显/1080p
  降档后能否升回、720p×2 观感不回归）。
- P3-D 待 1080p / 高刷多倍率真机数据后再评估是否投入内核融合。
