# HDR Vision 归档说明

本文件说明**怎么归档、归档里放什么、怎么从归档恢复**。

它刻意**不记录当前版本号、测试数量、基线张数、包体积**这类会随每次发版变化的值 ——
此前那版每条都写死了，几次发版后整篇变成错的（版本停在旧号、基线目录列着已删除的、
「不删除任何文件」与后来的删除操作矛盾），反而比没有文档更误导。

（历史事件里出现的版本号是事件记录的一部分，不会随发版过期，属唯一例外。）

需要状态数字时查下表，那里才是唯一事实源。

| 想确认 | 查这里 |
|---|---|
| 扩展版本 | `manifest.json` 的 `version`（与 `package.json` 由测试强制一致） |
| 版本 tag | `git tag --sort=-creatordate`，格式 `vX.Y.Z` |
| 画质基线指针 | `tools/baseline/current.json` |
| 有哪些基线目录 | `ls tools/baseline/`（只认磁盘实存，本文不列清单） |
| 测试数量 | `npm test` 输出 |
| 基线张数 | `tools/baseline/<tag>/manifest.json` 的 `files` 长度 |
| 最新发布包 | `dist/` 下版本号最大的 `hdr-vision-*.zip` |
| 已有归档单元 | `HDR-Vision-Archive/INDEX.json` |
| 某单元的确切内容 | 该单元自己的 `00-MANIFEST.json`（唯一权威） |

---

## 1. 归档区

位置：`C:/Users/74048/Downloads/HDR-Vision-Archive/`

```
INDEX.json              全部单元的索引（含源码树指纹，用于重复检测）
README.md               归档区自身的约定
_tools/archive.mjs      唯一写入入口
hdr-vision-<版本>_<时间戳>/   每个单元一个目录
```

单元命名格式 `hdr-vision-<version>_<YYYYMMDDTHHMMSS>`，时间为 GMT+8，取自
`manifest.json` 的版本号与构建时刻。

单元内固定五段，编号即用途：

| 目录 | 内容 |
|---|---|
| `00-` | `MANIFEST.json` / `MANIFEST.md` / `SHA256SUMS.txt` |
| `01-` | 源码包（含 `.git`，可独立 checkout） |
| `02-` | 发布包 `dist/*.zip`，逐个平铺 |
| `03-` | 工作区辅助资料（报告、手册、截图、历史包） |
| `04-` | 归档当次的 `npm run check` 完整输出 |

`03-workspace` 与源码分开打包，不混在一起 —— 工作区里有 7 MB 截图和与源码无关的
历史脚本，混进源码包会让「源码包 = 仓库快照」这个语义失效。

---

## 2. 执行归档

```bash
# 1) 先跑一遍完整校验，输出要留成证据文件
cd "C:/Users/74048/Downloads/HDR Vision 1.2.3"
npm run check > /tmp/check.txt 2>&1

# 2) 确认三个通过标志都在（缺一个就别归档）
grep -c "^# fail 0"            /tmp/check.txt
grep -c "最大差异 0.00000"      /tmp/check.txt
grep -c "结论: 全部在阈值内"    /tmp/check.txt

# 3) 带证据归档
cd "C:/Users/74048/Downloads/HDR-Vision-Archive"
EVIDENCE=/tmp/check.txt node _tools/archive.mjs
```

不传 `EVIDENCE` 也能建单元，但 `04-evidence` 会是空的 —— 那等于丢掉了「这一版当时
确实通过了校验」的唯一凭据，事后无法自证。

**版本与 tag 必须先对齐再归档。** 归档单元记录的 `headShort` 来自 `git rev-parse HEAD`，
若 tag 停在前一个提交、之后又落了新提交，单元记录的源码树就与 tag 不一致，同一版本号
会对应两份源码树。顺序固定为：改版本 → 提交 → 打 tag → 推送 → 归档。

归档后核验：

```bash
cd hdr-vision-<单元>
sha256sum -c 00-SHA256SUMS.txt | grep -c OK     # 应等于清单行数
python -c "import json;d=json.load(open('00-MANIFEST.json'));print(d['project']['git']['headShort'], d['anomalies'], d['duplicates']['groups'])"
```

`anomalies` 应为 `[]`。`duplicates` 非零是正常的 —— 它只是「这些文件字节相同」的
统计，每条都带 `decision: 保留全部副本`，归档不做去重（去重会让单元失去自足性，
`--check --tag <旧tag>` 就跨不动了）。

---

## 3. 排除与纳入规则

构建器只读源目录，排除规则写在 `_tools/archive.mjs` 的 `SRC_EXCLUDES` / `WS_EXCLUDES`。

| 范围 | 路径 | 处理 | 理由 |
|---|---|---|---|
| source | `node_modules/` | 排除 | `npm install` 可恢复 |
| source | `dist/` 目录本身 | 排除 | 内容逐个归入 `02-releases`，不重复占空间 |
| source | `tools/baseline/report-*.html` | 排除 | `npm run verify` 可重建 |
| source | `.stage` | 排除 | 构建中间态 |
| workspace | `node_modules/`、`.workbuddy/` | 排除 | 缓存与工具状态 |
| source | `tools/baseline/band.svg` | **纳入** | 它被 git 跟踪，排掉会让解包后工作树与 HEAD 不一致 |
| source | `package-lock.json` | **纳入** | 虽在 `.gitignore` 中，但归档含它才能 `npm ci` 精确复现 |

判断标准只有一条：**排掉它会不会让解包后的工作树变脏、或让 `npm ci` 失效**。
会，就必须纳入。

---

## 4. 从归档恢复

```bash
# 1) 解包源码（目录名不影响扩展加载）
unzip 01-source/hdr-vision-<版本>-source.zip -d /somewhere

# 2) 装依赖
cd /somewhere && npm ci        # 没有 lockfile 时用 npm install

# 3) 完整校验（需要本机 Chrome 支持 WebGPU）
npm run check

# 4) 加载扩展
#    chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选仓库根目录
#    或直接解压 02-releases/hdr-vision-<版本>.zip
```

`npm run check` 的环节见 `package.json`：lint、测试、WGSL 编译、shader parity、
双输出一致性、旋钮实测、画质基线比对、报告生成。其中后四项需要真实 Chrome + WebGPU，
`npm run check:node` 是它们的纯 Node 子集，CI 跑的就是这个。

画质基线：

- `npm run baseline -- --tag <名>` 抓新基线，**仅当 `<名>` 等于 `package.json.version`
  时移动 `current.json` 指针**，所以升版后不抓基线，指针会停在上一版
- `npm run baseline -- --check [--tag <旧tag>]` 比对，不传 tag 则跟随 `current.json`
- 基线存两态：`.png` 给人看，`.raw16`（×4096 定点）给机器比。HDR 画布档有 >1.0 的
  过冲，8bit PNG 看不出来，所以不能只存 PNG

---

## 5. 磁盘文件

**构建器不删除、不移动、不改名任何原始文件**，所有写操作只发生在归档区内部。
「归档包排除」只是打包时不放进去，原件一律留在磁盘上。

磁盘删除是独立动作，与归档无关，必须单独授权，且遵守：先备份并逐文件校验 → 分批
→ 保留 git 或归档副本作为退路。

历史上执行过一次（2026-12-02）：删除 `tools/baseline/` 下 5 个过期基线目录
（`1.3.17`、`1.3.19`、`1.3.21`、`1.3.22`、`1.3.24-preA`，共 245 个文件 / 2.1 MB）。
前置条件全部满足后才动手 —— 245 个文件全部由 git 跟踪（无未跟踪文件）、无脚本遍历
这些目录、事前打包成独立 zip 并逐文件 sha256 回读 0 不符。删除后 `npm run check` 全绿。

**这件事的教训**：`tools/verify-baseline.js` 当时硬编码引用了其中三个目录，删除直接
让 `npm run verify` 启动即崩，而 `npm run check` 那时不含 verify，门禁没拦住。现在的
对策是 verify 对缺失目录跳过并在报告里单列，且 verify 已并入 `check` 链。

---

## 6. 构建器的已知陷阱

以下每一条都是踩过之后改的，重写归档工具时别丢。

1. **暂存区清理必须早于 manifest 落盘。** 清理失败会追加 anomaly，而 anomaly 是
   manifest 的一部分；若 manifest 已写完再失败，`00-SHA256SUMS.txt` 记的是旧哈希，
   校验必然报 `00-MANIFEST.json: FAILED`。现在写完清单会立刻回读自检，不一致即退出。
2. **索引自愈要放在重复检测之前。** 手工删掉一个单元后重跑，INDEX 里仍留着它的
   源码树指纹，重复检测会拿「磁盘上不存在的单元」判重，陷入死锁。
3. **重复检测必须在创建目录之前。** 否则同内容重跑会留下半成品目录；构建命令在
   沙箱被拦后可能自动重试，提前判定能让重试变成无害的空操作。
4. **zip 条目名必须是 `/` 分隔且带顶层目录。** .NET 的 `CreateFromDirectory` 会写成
   `source\.gitignore` 这种反斜杠名，Info-ZIP 能猜回来，但 `unzip`、macOS 归档实用
   工具、Python `zipfile` 不猜，会解出一堆单层怪名字。
5. **校验和清单只能列单元内实际存在的文件。** 写成包内路径（`source/src/...`）会让
   整份清单全部 FAILED。
6. **基线张数不要硬编码。** 从该目录 `manifest.json` 的 `files` 数推导（`N×2 + 1`），
   否则场景数一变，每次归档都报一条假异常。
7. **`.stage` 的批量删除会撞安全阈值。** 构建进程内 `fs.rmSync` 会被拦，改用宿主
   shell 的精确路径删除（`Remove-Item -LiteralPath <单元>\.stage -Recurse -Force`）。

---

## 7. 已知待办

不在这里记录具体版本，只记方向；具体条目以实际状态为准。

1. **真机目视**：每次改渲染管线都只过了合成图与基线比对，真实直播片源（HUD 密集、
   有压缩噪声）需要人眼确认。这是合成图测不出来的部分。
2. **HDR 屏验收**：`displayPeakShoulder` 的渐近值（2×peakRatio）属待决问题，需 HDR
   屏才能判断是否可接受。
3. **4K60 余量**：HDR 源路径每像素采样数显著高于 SDR，诊断面板的「单帧 x/y ms」是
   唯一能回答「还够不够」的数，需在真机上看。
