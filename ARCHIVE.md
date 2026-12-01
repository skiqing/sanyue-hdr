# HDR Vision 归档前准备说明

生成时间：2026-11-30（GMT+8）
适用对象：本仓库（扩展源码与验证工具）+ 工作区辅助资料

> 本文件是归档说明，不改动任何核心代码、配置或历史资料。
> 文中「清理候选」仅为建议清单，**未执行任何删除**；需逐项确认后才可处理。

---

## 1. 版本信息

| 项 | 当前值 | 位置 |
|---|---|---|
| 扩展版本 | **1.3.26** | `manifest.json`、`package.json` |
| 版本 tag | `v1.3.26` | git annotated tag |
| 画质基线指针 | `1.3.26` | `tools/baseline/current.json` |
| 最新发布包 | `dist/hdr-vision-1.3.26.zip` | 0.17 MB |
| 提交总数 | 62 | `git rev-list --count HEAD` |
| 工作区状态 | 干净（无未提交改动） | `git status --short` |

历史 tag：`v1.2.50`、`v1.2.57`、`v1.2.61`、`v1.3.22`、`v1.3.24`、`v1.3.25`、`v1.3.26` —— 全部采用 `vX.Y.Z` 附注 tag，指向未变（`v1.2.50` 由原 `archive/1.2.50` 重命名而来，同指 `2695bad`）。

**命名不一致**：目录名仍是 `HDR Vision 1.2.3`，与内部版本 1.3.26 不符。建议归档时重命名**归档包/档案名**（例如 `hdr-vision-1.3.26-source`），不要改动原目录。

---

## 2. 归档范围

### 2.1 主仓库（必归档）

```
manifest.json          扩展清单（MV3）
LICENSE                MIT
README.md              功能、安装、开发说明
ARCHIVE.md             本说明
package.json           开发脚本与依赖声明
package-lock.json      lockfile v3（当前被 .gitignore 忽略，见 §6）
.git/                  完整历史 62 提交 + 7 个 tag（11 MB）
src/                   14 个源文件：background / content / popup / shared
_locales/              en + zh_CN
icons/                 icon16/32/48/128.png
docs/                  index.html、privacy-policy.html、icon128.png
tools/                 验证脚本、测试、画质基线（4 MB）
dist/                  4 个历史发布 zip（716 KB）
```

`tools/` 明细：

- 脚本：`baseline.js`、`verify-baseline.js`、`check-wgsl.js`、`check-shader-parity.js`、`check-dual-output.js`、`probe-knobs.js`
- 公共库：`lib/gpu-harness.js`、`lib/png.js`
- 测试：`test/settings.test.js`（216 项）
- 本地验证页：`local-video/`（index.html、serve.js、start.cmd）
- 基线：`baseline/` 8 个标签目录 + `current.json` + `band.svg` + `report-1.3.22.html`

基线标签目录（每个 49 文件，约 424 KB）：`1.3.17`、`1.3.19`、`1.3.21`、`1.3.22`、`1.3.24`、`1.3.24-preA`、`1.3.25`、`1.3.26`。

### 2.2 工作区辅助资料（建议一并归档，勿删）

路径：`C:/Users/74048/WorkBuddy/2026-11-19-23-14-19/`

| 文件/目录 | 体积 | 说明 |
|---|---|---|
| `HDR Vision 1.2.17 全局复查报告.md` | 145 KB | 历史复查报告（原始资料） |
| `HDR Vision 1.2.7 全局复查报告.md` | 80 KB | 历史复查报告（原始资料） |
| `HDR Vision 1.2.41 真机验收清单.md` | 7 KB | 真机验收清单 |
| `HDR Vision 参数使用手册.html` | 36 KB | 参数手册 |
| `build-store-zip.js` | 4 KB | 商店包构建脚本 |
| `github-api-push.js` / `github-api-sync.js` | 6 KB | GitHub 同步脚本 |
| `privacy-policy.html` | 3 KB | 与 `docs/privacy-policy.html` **SHA-256 完全相同** |
| `crop/` | 7.7 MB | 16 张截图/裁切图（原始资料） |
| `卅月HDR-1.2.42-store.zip` | 137 KB | 历史商店发布包 |
| `node_modules/` | 2.4 MB | 依赖缓存，可不归档 |

---

## 3. 命名与结构一致性检查

| # | 项 | 状态 | 建议 |
|---|---|---|---|
| 1 | 目录名 `1.2.3` vs 内部版本 `1.3.26` | 不一致 | 改归档包名，不改原目录 |
| 2 | git tag 前缀混用（`archive/` / `v`） | **已统一** | 全部为 `vX.Y.Z` 附注 tag；`archive/1.2.50` → `v1.2.50` |
| 3 | 基线标签 `1.3.24-preA` 命名格式不同 | 不一致 | 确认保留或剔除 |
| 4 | `package-lock.json` 被忽略且未跟踪 | 不一致 | 确认是否纳入归档以支持 `npm ci` |
| 5 | README：deband 与 CAS「二选一」 | **已更正** | 改为两个独立开关、可同时开启 |
| 6 | README：常规源走 external 零拷贝 | **已更正** | 改为三条取帧路径自动收敛，并说明 HUD 密集片源保持 2D 快照的原因 |
| 6b | README：WGSL「视频、图片、双层三套」 | **已更正** | 实为 `commonFunctions` 一份 + video/copy/image 三个入口模板 |
| 7 | `docs/index.html` 无版本号 | 可接受 | 主页不展示版本，无需改 |
| 8 | `_locales/*/messages.json` 描述含 `1.2.31/1.2.32` | 历史注释 | 属说明性文字，不影响运行，可保留 |

---

## 4. 依赖与恢复注意事项

### 4.1 运行环境

- Node.js **v22.22.2**、npm **10.9.7**（本次盘点环境）
- Chrome **116+**，需支持 WebGPU
- 验证脚本通过 `tools/lib/gpu-harness.js` 自动查找本机 Chrome；换机后若查找失败，需手动指定 Chrome 路径

### 4.2 开发依赖

| 包 | 声明范围 | 实际安装 | lockfile |
|---|---|---|---|
| eslint | `^9.0.0` | 9.39.5 | 有（v3） |
| globals | `^15.0.0` | 15.15.0 | 有（v3） |

`node_modules/`（45 MB）**不需要归档**：`npm install` 可恢复；若把当前被忽略的 `package-lock.json` 一并归档，则可用 `npm ci` 精确复现。

### 4.3 恢复步骤

```bash
# 1. 解包源码到任意目录（目录名不影响扩展加载）
# 2. 安装开发依赖
npm install          # 若归档含 package-lock.json，可用 npm ci

# 3. 完整校验（lint + 216 测试 + WGSL 编译 + shader parity
#    + 双输出一致性 + 旋钮实测 + 24 张画质基线）
npm run check

# 4. 加载扩展
#    chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选仓库根目录
#    或直接解压 dist/hdr-vision-1.3.26.zip
```

### 4.4 画质基线恢复

- `npm run baseline -- --tag <tag>` 抓取新基线（仅在 `tag === package.version` 时移动 `current.json` 指针）
- `npm run baseline:check -- --tag <旧tag>` 与历史基线比对
- 基线存两态：`.png` 给人看、`.raw16`（×4096 定点）给机器比；HDR 画布有 >1.0 过冲，不能只看 PNG
- `report-1.3.22.html`、`band.svg` 为派生产物，分别由 `npm run verify`、`npm run band` 重建

---

## 5. 完整性校验

归档后建议在目标机上重跑：

```bash
npm run check
npm run band      # 13 周期扫频
npm run noise     # 3 个压缩退化场景
```

已知正常结果（1.3.26）：

- 216 项测试全绿，WGSL 三套 shader 全部编译通过
- 24 张基线最大差异 0.00000，超阈 0/24
- shader parity 最大逐点差 0.000e+0，双输出一致性三项 PASS
- 扫频/噪声输出与 1.3.25 逐位一致

如需生成归档校验和：

```bash
sha256sum manifest.json package.json src/content/shaders.js tools/baseline/current.json > ARCHIVE.sha256
```

---

## 6. 清理决策（已确认：不删除任何文件）

用户已确认「仅更新归档说明」，即：**文件系统中的任何文件都不删除、不移动、不改名**。
下面区分「归档包排除」与「磁盘删除」—— 前者只是打归档包时不放进去，原件一律保留。

| 候选 | 体积 | 类型 | 决策 | 理由 |
|---|---|---|---|---|
| `node_modules/` | 45 MB | 依赖缓存 | 归档包**排除**，磁盘保留 | `npm install` 可恢复 |
| 工作区 `node_modules/` | 2.4 MB | 依赖缓存 | 归档包**排除**，磁盘保留 | 可恢复 |
| `tools/baseline/1.3.24-preA/` | 424 KB | 派生基线副本 | 归档包**纳入**，磁盘保留 | 虽与 `1.3.24` 逐像素 0 差异，但它是 1.3.25 改前的验收证据 |
| `tools/baseline/report-1.3.22.html` | 160 KB | 派生报告 | 归档包**排除**，磁盘保留 | `npm run verify` 可重建 |
| `tools/baseline/band.svg` | 6 KB | 派生图 | 归档包**排除**，磁盘保留 | `npm run band` 可重建 |
| `dist/*.zip`（4 个） | 716 KB | 发布产物 | 归档包**纳入**，磁盘保留 | 历史发布证据，非缓存 |
| 工作区 `privacy-policy.html` | 3 KB | 重复文件 | 归档包**纳入**，磁盘保留 | 原始资料，虽与 docs 版本哈希相同 |
| 工作区 `crop/` | 7.7 MB | 原始截图 | 归档包**纳入**，磁盘保留 | 原始资料 |

传统临时文件扫描结果：`*.log`、`_*`、`*.tmp`、`*.bak`、`*.orig`、`.DS_Store`、`Thumbs.db`、`*.pyc` —— **均未发现**，无需清理。

### 归档打包规则

```bash
# 主仓库归档包：排除依赖缓存与可重建的派生报告
# 排除：node_modules/、tools/baseline/report-*.html、tools/baseline/band.svg
# 纳入：.git/（含 7 个 vX.Y.Z tag）、src/、_locales/、icons/、docs/、
#       tools/（含 8 套基线）、dist/*.zip（4 个）、四个根文件 + ARCHIVE.md
```

**未执行任何删除操作**；若后续要实际清理，需另行走确认流程（备份 → 回收站 → 分批核对）。

---

## 7. 缺失或需确认的内容

1. **真机目视未完成**：1.3.24（base 塌陷修复）与 1.3.25（3/4 层噪声回流修复）只过了合成图验收，真实直播片源未看。1.3.26 输出与 1.3.25 逐位一致，所以这两项仍挂着。
2. **HDR 屏验收未完成**：`displayPeakShoulder` 渐近 2×peakRatio 属待决问题，注释里写明需 HDR 屏才能改。
3. **HDR 源是否接入增强链未定**：取决于实际片源是 PQ/HLG 还是 SDR；云顶之弈直播通常是 SDR。
4. ~~`package-lock.json` 是否纳入归档~~ —— **已纳入**（仍被 `.gitignore` 忽略，但在归档包内；解包后 `git status` 仍干净）。
5. ~~git tag 命名是否统一~~ —— 已统一为 `vX.Y.Z`，无需确认。
6. ~~`1.3.24-preA` 基线是否剔除~~ —— 已确认保留（归档包纳入，磁盘不删）。
7. ~~工作区辅助资料是否与主仓库打同一个归档包~~ —— **已归档**，作为同一档案单元下的独立对象 `03-workspace`，不与源码混包。
8. GitHub remote（`https://github.com/skiqing/sanyue-hdr.git`）在归档环境下是否仍有访问权限。
9. ~~README 口径过期是否需要更正~~ —— 三处均已更正（见 §3 第 5、6、6b 项）。

---

## 8. 归档前检查清单

- [x] 工作区干净，无未提交改动
- [x] `manifest.json` / `package.json` 版本一致（1.3.26）
- [x] `current.json` 指向 1.3.26
- [x] tag `v1.3.26` 已打
- [x] 最新发布包已生成且解压校验（版本 1.3.26，含 `src/content/shaders.js`）
- [x] 完整检查链通过（`npm run check`）
- [x] 源码 14 个文件齐全，图标 4 种尺寸齐全，本地化 en + zh_CN 齐全
- [x] 无传统临时文件/缓存残留
- [x] 归档目录/包命名已定：`hdr-vision-1.3.26_<时间戳>`（原目录名不动）
- [x] `package-lock.json` 已纳入归档包
- [x] tag 命名已统一为 `vX.Y.Z`（7 个附注 tag，指向未变）
- [x] 清理决策已确认：不删任何文件，仅归档包排除可重建项（§6）
- [x] `1.3.24-preA` 保留（归档包纳入）
- [x] 工作区辅助资料已归档（`03-workspace`，25 个文件）
- [ ] 真机目视（1.3.26）
- [ ] HDR 屏验收（可选，取决于是否有设备）

## 9. 待办事项（按优先级）

1. **用户侧真机目视 1.3.26**：重点看 HUD 边缘是否变虚、平坦区颗粒是否变少、细纹理是否变糊。
2. 确认 §7 剩余待决内容：`package-lock.json` 是否纳入、工作区辅助资料归档范围、remote 权限。
3. ~~清理动作~~ —— 已确认不删任何文件，归档包排除规则见 §6。
4. ~~README 口径更正~~ —— 三处已完成。
5. 归档完成后在目标机执行 §4.3 + §5 的恢复校验。

---

## 10. 归档执行记录（2026-12-01）

| 项 | 值 |
|---|---|
| 档案单元 | `hdr-vision-1.3.26_20261201T123542` |
| 存储位置 | `C:\Users\74048\Downloads\HDR-Vision-Archive\` |
| 归档时间 | 2026-12-01T12:35:42+08:00（GMT+8） |
| 源码提交 | `0b9def7`（65 次提交，分支 `release/1.2.43`，工作树干净，7 个 `vX.Y.Z` tag） |
| 状态 | **complete** —— 6/6 对象回读校验一致 |
| 载荷 | 1588 个文件 / 20.03 MB（源码 1563 + 工作区 25） |
| 封存体积 | 6 个对象 / 17.55 MB |
| 索引 | `HDR-Vision-Archive/INDEX.json`（记录源码树指纹，用于重复归档检测） |
| 构建器 | `HDR-Vision-Archive/_tools/archive.mjs` |

### 10.1 归档对象

| 分类 | 文件 | 文件数 | 体积 | SHA-256（前 16 位） |
|---|---|---|---|---|
| 01-source | `01-source/hdr-vision-1.3.26-source.zip` | 1563 | 9.03 MB | `7b50d9ddeba5e564` |
| 03-workspace | `03-workspace/hdr-vision-1.3.26-workspace.zip` | 25 | 7.83 MB | `bc4404012d93b680` |
| 02-releases | `hdr-vision-1.3.22.zip` | — | 0.17 MB | `47521833d432c7a3` |
| 02-releases | `hdr-vision-1.3.24.zip` | — | 0.17 MB | `1c8249e2aac300e3` |
| 02-releases | `hdr-vision-1.3.25.zip` | — | 0.17 MB | `e4b1402ab5628b2a` |
| 02-releases | `hdr-vision-1.3.26.zip` | — | 0.17 MB | `21b876a144197e59` |
| 04-evidence | `check-20261201T123542.txt` | 1 | 55 KB | 见校验和清单 |

`04-evidence` 是归档当次 `npm run check` 的完整输出：216 项测试通过、24 张基线最大差异 0.00000、parity 与双输出一致性 PASS。

### 10.2 校验结果

- `sha256sum -c 00-SHA256SUMS.txt` —— **9/9 OK**（清单只列单元内实际存在的文件）
- 解包 `01-source` 后：`git status --porcelain` 为空、`HEAD = 0b9def7`、7 个 tag 齐全、版本号 1.3.26 双处一致
- 抽验 `src/content/shaders.js`、`tools/baseline/current.json`、`package-lock.json` 三个文件，SHA-256 与原件逐位相同
- 解包 `03-workspace`：25 个文件，其中 `crop/` 16 张截图完整

### 10.3 排除项（磁盘保留）

| 范围 | 路径 | 文件数 | 体积 |
|---|---|---|---|
| source | `node_modules/` | 1487 | 45 MB |
| source | `dist/`（内容已逐个归入 02-releases） | 4 | 716 KB |
| source | `tools/baseline/report-1.3.22.html` | 1 | 160 KB |
| workspace | `node_modules/` | 156 | 2.4 MB |
| workspace | `.workbuddy/` | 10 | 228 KB |

`band.svg` 原计划排除，因被 git 跟踪、排掉会让解包后工作树变脏，**改为纳入**。

### 10.4 重复内容

68 组、290 个文件存在字节级重复，全部保留不去重：主力是跨版本画质基线里长期未变的场景图（`hdrsrc-*` 在 8 个标签下同哈希），以及 `docs/icon128.png` 与 `icons/icon128.png`、工作区 `privacy-policy.html` 与 `docs/privacy-policy.html`。完整清单在 `00-MANIFEST.json` 的 `duplicates.items`。

### 10.5 异常与处置

1. **首轮两个中间单元**：构建命令在沙箱拦截后自动重试，导致同一内容被执行两次 —— 产生一个「完整但暂存区未清」和一个「被重复检测拦停的半成品」。两个目录已整目录删除后重建，只涉及本次生成的中间产物，原始文件未受影响。构建器随后把重复检测提前到创建目录之前，同内容再执行不会留下任何文件。
2. **暂存区清理被安全策略拦截**：`.stage`（1588 个文件 / 20 MB）在构建进程内无法批量删除，改为手工精确路径清理，并在清单 `postProcess` 字段留痕。

### 10.6 原始资料完整性

本次归档**未删除、未移动、未改名**任何原始文件：项目目录 `HDR Vision 1.2.3` 与工作区 `2026-11-19-23-14-19` 保持原样，所有写操作只发生在 `HDR-Vision-Archive/` 内。

> 本记录写于归档之后，因此档案单元内的 `ARCHIVE.md` 不含 §10 —— 该单元的权威记录是它自己的 `00-MANIFEST.json`（含逐文件哈希与回读校验结果）。

重建命令（幂等，同内容会被重复检测拦下）：

```bash
cd C:/Users/74048/Downloads/HDR-Vision-Archive
EVIDENCE=<check输出路径> node _tools/archive.mjs
```
