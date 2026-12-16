# 2.2.21 交接摘要（诊断详情精简与重新分组）

## 背景
- 用户要求「精简诊断详情部分的内容：移除冗余和无关信息，仅保留核心诊断字段，
  并重新梳理、正确对应各项诊断信息与其含义、分类及展示位置，确保数据一致、
  结构清晰、易于阅读」。
- 原诊断块是 18 行扁平列表：界面版本 / 诊断页面 / 页面计数 / 最近保存与渲染无关，
  分层合成与「生效环节」重复，补齐与绿边互相复述；`buildDiagRows()` 里的
  「生效环节」没有 DOM 节点，只出现在复制文本里（界面看不到），且 DOM 顺序
  与复制顺序不一致（保存 / 帧插值倒置）；`hdrMode`、`path/reason` 直接显示裸代码。

## 改动
- **结构（`popup.html` / `popup.css` / `popup.js`）**：诊断块分四组
  `.diag-group-title`——运行环境（连接状态、GPU、管线错误[非空才显示]）→
  渲染管线（生效环节、取帧路径、画布尺寸、补齐 / 绿边、HDR 路径、映射曲线）→
  帧率与性能（帧时序、跳帧原因、帧插值）→ 自动调参（开关、最近写入 + 撤销）。
  DOM 行顺序 = `buildDiagRows()` 输出顺序（新增 `group` 字段）。
- **移除**：界面版本（页脚已有 + 连接状态已报脚本版本）、诊断页面、页面计数、
  最近保存（同时删 `lastSave` / `setDiagSave` / 保存状态机里的 `diagText`）、
  分层合成行（并入生效环节链）、独立绿边检测行（与解码补齐合并为 `diag-edge`
  「补齐 / 绿边」）。
- **补齐界面缺口**：新增 `#diag-chain` DOM 行 + `el.diagChain` 映射；
  `#diag-edge` 替换 `#diag-padded` / `#diag-green`。
- **语义可读化**：
  - HDR 路径：`hdrMode` 0/1/2 → `SDR · 逆色调映射` / `HDR 源（PQ）` / `HDR 源（HLG）`；
    `rgba16float` / `rgba8unorm` → `16bit HDR 画布` / `8bit SDR 画布`，未知格式回退原值。
  - 取帧路径：`external/copy/snapshot` → `零拷贝 / GPU 直拷 / 2D 快照`；reason
    `user/padded/green-band/manual-crop/fallback` → `手动设置 / 解码补齐 / 检测到绿边 /
    手工裁切 / 自动回退`；`zero-copy` 不重复拼原因。
  - 画布尺寸：去掉常态「无需收敛」，只有 `sizeCap < 1` 才追加「收敛 N%」；
    显示尺寸未测时用 `diagSizeNoMeasureValue`，不再拼 `?@1x`。
  - 映射曲线：`白点 1.40 · 中调 0.50 · 抬升 0.48`。
  - 生效环节各阶段名接入文案表（`diagStage*` 8 键），英文界面不再夹中文。
  - 补齐 / 绿边合并行保留全部旧分支（手工裁切 / 检出绿边 / 顶部或底部实测裁切 /
    测量中 / 未测到 / 实测无需裁 / 当前路径不裁 / 无填充行 / 绿边未检测 / 仅可见区）。
- **精简取值**：帧时序去掉运行态累计「已画」「呈现」；帧插值去掉呈现 fps、提交/对、
  调优状态，保留状态/降级原因、倍率→输出帧率、GPU 均值/峰值、占空、输入路径与耗时、
  tier/半速、降采样（`diagRifeDownscale` 文案 `输入降至 720p`）。
- **复制诊断**：`copyDiagnostics()` 输出 `【分组】` 标题，空值行跳过，与界面同源同序。
- **文案**：zh_CN / en 各 382 键（新增分组/标签/阶段键，删 36 个死键，中英键集一致）；
  `diagAutoTuneMaster` 改为「开关 / Switch」，避免与组标题「自动调参」重复。
- **顺带修复**：`.ghost-btn.mini.hidden` 原先没有任何 CSS 规则命中，自动调参「撤销」
  按钮在无写入记录时仍显示；新增 `.diag-body .hidden { display:none }`。
- **文档**：README 诊断面板一条改为新分组与核心字段说明；CHANGELOG 新增 2.2.21 段；
  `manifest.json` / `package.json` 2.2.20 → 2.2.21。

## 测试与门禁
- 新增 `tools/test/diagnostics-layout.test.js`（6 条）：DOM 行/分组顺序与
  `buildDiagRows()` 一致 + 每行有 el 映射；冗余行/死键移除；path/reason/hdrMode/
  canvas/尺寸语义；补齐/绿边 13 种分支；帧时序/帧插值精简；复制文本带分组且同序。
- 更新受影响旧测试：`settings.test.js`（节点清单、空态、生效环节、绿边、1.2.64、
  1.3.12 版本改验页脚、N 层改验生效环节）、`rife-diag.test.js`（C3 保留核心键）。
- 全量单测 **551/551**，ESLint 0 错误；`npm run check` 退出 0
  （`check-2.2.21.log`：multi max=0.0/255、timed max=0.0/255，baseline 0/48 超阈）。
- 视觉验证：mock `chrome.*` 返回典型 diag + 无头 Chrome 截中/英文诊断面板，
  核对四组排版、换行、撤销按钮隐藏；产物 `diag-2.2.21-preview.png` /
  `diag-2.2.21-preview-en.png`（工作区根目录）。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.21.zip`（30 文件，3,672,890 B），
  SHA256 `CD6F7A1DD1461CA7E2DCEB36204040505A37189A67C217306142660E65155D64`；
  `SHA256SUMS` 21/21 `sha256sum -c` OK。
- Git：main 提交 + tag `v2.2.21` 推送 origin；GitHub Release `v2.2.21` 附 zip。
- 分支 / Release 政策：远端仅 main（Pages 源 main /docs）；不补 2.2.0–2.2.17 历史 Release。
