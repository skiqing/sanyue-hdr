# RIFE 输出画布修复 · 真机验收记录（2026-12-28）

被测提交：`bc498c1`（fix: RIFE 输出画布两处修正），基线 `8daf432`（2.2.42）。
环境：Windows + AMD RDNA2 + HDR 显示器；有头 Chrome 159.0.8154.113（CDP `Extensions.loadUnpacked` 加载未打包扩展），本地 http 提供测试片；
扩展读取设置 `hdrSourceMode=auto`、`frameInterpolation=2`、`rifeFollowRefresh=false`、`rifeMaxFps=60`（30→60，固定每对一个 mid）。
像素取样：在页面内把扩展的 WebGPU 画布 `drawImage` 到 2D canvas 再取 PNG（有头 Chrome 下 `Page.captureScreenshot` 对 GPU 画布返回全黑；画布内取像素是精确的 canvas 输出，1920×1080 等原始分辨率）。每场景连拍 10 帧（覆盖源帧与 mid 帧）。

测试片（ffmpeg 生成，H.264 High / yuv420p / 30fps / 4px 细节）：
- `v1080.mp4`：1920×1080（coded 1088），白线 2px 在 y=100/540/980，4px 黑白竖条区（源 x 500–1420，y 180–420），移动方块，底部色带（绿 1064–1073、红 1074–1079，红带即最后 6 行）。
- `v4k.mp4`：3840×2160，白线 y=200/1080/1960，4px 竖条区（x 1000–2840，y 400–840），底部色带同构。

| 场景 | 视频 / 档位 / 画布 | 取帧路径 | 建置 | 线带（canvas y） | 底行色带 | 竖条区横向梯度 |
|---|---|---|---|---|---|---|
| T1 | v1080 / 1080p / 1920×1080 | external（capturePath=import） | old | 100.5 / 540.5 / 980.5 | 红 10/10 | 58.50 |
| T1 | 同上 | 同上 | new | 100.5 / 540.5 / 980.5 | 红 10/10 | 58.50 |
| T2 | v1080 / 720p / 1280×720 | copy（自动快照） | old | 67.0 / 360.0 / 653.5 | 红 10/10 | 87.76 |
| T2 | 同上 | 同上 | new | 67.0 / 360.0 / 653.5 | 红 10/10 | 87.76 |
| T2b | v1080 / 720p / 1280×720 | external（import） | old | 67.0 / 360.0 / 653.5 | 红 10/10 | 87.76 |
| T2b | 同上 | 同上 | new | 67.0 / 360.0 / 653.5 | 红 10/10 | 87.76 |
| T3 | v4k / 1080p / 1920×1080 | external（auto） | old | 100 / 540 / 980 | 红 10/10 | **94.0（×7）/ 58.9（×3）** |
| T3 | 同上 | 同上 | new | 100 / 540 / 980 | 红 10/10 | **117.0（×4）/ 79.3（×6）** |
| T4 | v1080 / RIFE off / 1920×1080 | copy（暂停帧） | old/new | 100.5 / 540.5 / 980.5 | 红 2/2 | 58.50（old==new 逐像素 0 差异） |
| T5 | v1080 / RIFE off / 1920×1080 | external（import，暂停帧） | new | 100.5 / 540.5 / 980.5 | 红 2/2 | 58.50 |

（梯度 = 竖条区内 luma 横向平均 |Δ|，越大越锐；理论满幅约 117。）

## 逐项结论

- **验收项 2（4K→1080p 档 sampling ratio）— 通过，真机可见收益。**
  旧版 4K 源 1080p 档（factor 0.5）：`sampleScaleRatio` 用 1/3840 算得 2.0 → 落进 2×2 box，两类帧梯度 94.0 / 58.9；新版用绑定 mid 纹理 texel（1/1920）算得 1.0 → 单点采样，117.0 / 79.3，**+24.5% / +34.6%**，几何与底角色带不变。
  证据：`docs/assets/rife-canvas-acceptance/t3-stripes-old-top-new-bottom.jpg`（上 old、下 new，邻域放大 2×）、`t3-full-old-left-new-right.jpg`。

- **验收项 1（1080p external 补齐行双裁）— 本机无法复现旧 bug，old/new 表现一致且正确。**
  T1 强制 external（`capturePath=import`）下两版日志均 `RIFE 几何诊断 … uv {"scaleX":1,"scaleY":1,…}` → 说明 `_padUV` 为空（补齐行探针在这台机/Chrome 159 上没测到绿色补齐行；`_resolveCaptureMode` 仍从 VideoFrame 报 `codedHeight 1088`，auto 下会走快照），pad 窗口未生效，旧版自然也没有二次裁剪：白线在 100.5/540.5/980.5（1:1 无偏移），底部最后一行仍是红带。
  因此修复 1 在本环境为 no-op（无回归、也无从观察旧版裁 8 行）。要实测它需一个探针能测到补齐行的解码环境（旧版 Chrome / 会输出绿色补齐行的解码器，如 HEVC/AV1 非 16 对齐源）；当前由 12 个离线单测覆盖——其中 3 个 T1 补测直接驱动 `_updateCanvasSize → _updateUniformBuffer` 真实链路：探针 0 行时 `_uvParams.scaleY=1` 且新旧公式逐位相同（对应本机 T1 old/new 无差异）；探针 8 行时 `_uvParamsFit` 在 pad 窗口前落盘、RIFE 输出 `scaleY=ky`（旧公式为 `visScale×ky`）；顶行补齐时 `offsetY=0` 不被二次叠加。

- **验收项 2 的 1080p→720p 分档（T2 / T2b）— old 与 new 一致（无回归、无可见收益）。**
  旧版理论倍率 1.5，但实测 old 与 new 逐帧梯度完全相同（87.76，min 87.67 / max 87.76），说明 1.5 这个边界值上旧版实际也没有额外套 2×2（f32/边界导致走单点），两版几何（67.0/360.0/653.5）与底角色带都正确。因此 1080p→720p 档的“恢复锐度”在本机观察不到差异，真正能复现旧缺陷的是 4K→1080p 档（T3）。

- **验收项 4（回归：RIFE off 与 2.2.42 一致）— 通过。**
  T4 暂停帧 old vs new 逐像素比较：meanAbs=0.000、max=0、>8 像素 0%。几何与底角色带正确；RIFE 关时 deband/CAS 路径未受影响（新 uniform 字段仅 RIFE 绑定 mid 时非零）。T5（RIFE off + 强制 external）同样正常，无绿边/裁切。

## 日志摘录（关键行）

- old/new T3 同：`RIFE 帧插值已生效（输入 1920x1088 · 1080p 降采样 · srcFps 30）`；`几何诊断: 画布 1920x1080 · 源 3840x2160 · mid 1920x1088 · uv {"scaleX":1,"scaleY":1,...} · 降采样系数 0.5000 · tier 0`
- T1：`path: external`；`RIFE 帧插值已生效（输入 1920x1088 · 原分辨率 · srcFps 30）`
- T2/T4：`解码帧有补齐（1920x1088 → 可见 1920x1080），自动改用 2D 快照取帧` + `path: copy`
- 全程无 `console.error`、无 GPU validation error。

## 复现脚本（临时，未入库）

`tools/tmp-gen-media.js`（生成 v1080/v4k）、`tools/tmp-canvas-accept.js`（有头 Chrome + CDP loadUnpacked + 场景矩阵，CAP_MODE=canvas 取画布像素）、`tools/tmp-canvas-analyze.js`（线带/底角/梯度统计）。素材与截图在会话工作区 `canvas-accept/`。
