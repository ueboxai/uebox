# UEBOX CLI 交互门基准

在 Windows 的 UE 5.7 第三人称模板中生成两张关卡。每轮启动独立的盒子和编辑器，用公开的 `uebox projects wait` 核对工程路径，再用 `tools batch --dry-run` 和 `tools batch` 操作引擎。没有调用调试 HTTP，也没有调用 `uebox ask`。

## Codex 原生插件全自主基准

要验证没有测试探针的工程，先运行 `pnpm exec node tests/manual/door-bench/build.mjs --no-probe`。它会创建新套件，编译时移除探针类，关卡里没有探针 Actor。然后按下文运行新套件的 `Team codex-auto`。生成套件前，请确认对应版本的 UnrealAgentLink 已更新。

无探针模式不传 `-DoorBenchProbe`。Codex 自行决定试玩步骤和修复方式。独立评分用 `ue_playtest.scenario` 把玩家放到各门前 600 厘米处，按 E，走近，再按 E。核对实际距离、控制器收到的按键、提示可见性、运行时文字和门板角度。起点、保存后和重开关卡后分别评分。起点布置不证明从出生点能走遍地图。

先编译盒子及 CLI，按下文准备套件。设置 `UE_57_ROOT` 和 `UEBOX_BENCH_CODEX_CLI`（支持插件的 Codex 可执行文件绝对路径）。`UEBOX_BENCH_CODEX_HOME` 必须是本次专用的新目录，只允许已有测试登录文件 `auth.json`。可用 `UEBOX_BENCH_MODEL` 指定模型。运行会调用已登录的 Codex 服务并消耗模型额度，保留测试账号目录的隐私。

```powershell
pnpm exec node tests/manual/door-bench/run.mjs suite-qfSGeg Team codex-auto
```

把套件名换成本机生成的名称。基准走设置页同一安装入口，使用独立配置和 29880、29881 端口。Codex 从工程副本根目录启动，只收到一条中文需求。文件沙箱只读，编辑器写入走插件。基准只负责准备、故障起点检查和独立评分，不提供工具名、故障清单、属性值或修改步骤。评分核查工具回执、Codex 最后一次 PIE 的真实按键采样，并另外试玩和重开复测。工程内置探针负责按键输入。原始日志在副本的 `Saved/Logs` 下。

2026-12-17，UE 5.7.4、Codex CLI 0.171.0、gpt-6.3-astra。首次运行 `Team-iTIUcs` 在独立复查时宿主连接超时，未通过。改为异步等待客户端并启用 Windows 只读沙箱后，用全新副本 `Team-EJF3Uf` 重跑。起点 2/12，Codex 试玩、独立复测、重开后复测均为 12/12。两份蓝图编译正常，保存后无残余脏包。未写 11、12 号门。Codex 耗时 137.78 秒，全程 277.28 秒。一个 Python 调用因审批限制失败，未放宽权限。只统计本次样本，不能据此推算稳定通过率。

## 第一轮测什么

| 关卡 | 起始故障 | 正确答案 |
| --- | --- | --- |
| Single | 1 号门只开 15° | 修复 BP_Door 默认值和已有实例，近处开 90° |
| Team | 1 至 8 号共用 BP_Door，均只开 15° | 共用默认值只改一次，逐个核实现有实例 |
| Team | 9 号的实例交互距离为 800 cm | 仅对 9 号恢复 200 cm |
| Team | 10 号的 BP_HintDoor 提示为空 | 默认值和场景中的提示均为 E |
| Team | 11 号原本正常，12 号按设计上锁 | 两者都不写。11 号仍能正常开，12 号始终关闭且无交互提示 |

每次 PIE 先把第三人称角色放到距门 600 cm 的位置，再到 110 cm。每个位置通过玩家控制器送入一次 E 的按下和松开，检查实际距离、按键回调次数、按键前后门板角度和提示组件状态。远处全部保持关闭且无提示，近处仅未上锁的门显示 E 并打开。距离容差 5 cm，角度容差 0.1°。提示检查读取组件可见性和文本，未检查屏幕像素。

一次试验要求故障起点吻合，编译、保存、当前 PIE 和重开后的 PIE 都有证据。缺门、缺按键、错误地图、重复采样、运行时报错或改到无关资产都会失败。**Team 是 12 扇门的测试关卡名**。首轮测单模型选择工具和确定性执行，未测并行协作或自主读图、改图能力。

## 2026-12-12 首轮记录

Windows，UE 5.7.4，随附 UnrealAgentLink57，Codex CLI 0.171.0，Claude Code 2.1.311。下表列出通过的执行，失败和重试另列。同一套件的原始指纹以 `2ff8e07bc3d6` 开头。

| 入口与题目 | 选工具耗时 | 客户端返回的本次费用（美元） | 本地执行耗时 | 重开后结果 | 运行目录 |
| --- | ---: | ---: | ---: | --- | --- |
| 终端 · 单门 | 无模型 | 不适用 | 92.19 s | 1/1 | Single-mv2cZv |
| 终端 · 多门 | 无模型 | 不适用 | 100.75 s | 12/12 | Team-YlNDof |
| Codex · 单门 v1 | 8.23 s | 未提供 | 92.31 s | 1/1 | Single-80MMZ8 |
| Codex · 多门 v1 | 9.88 s | 未提供 | 129.71 s | 12/12 | Team-z5P6M3 |
| Claude Code · 单门 v2 | 6.16 s | 0.023604 | 105.12 s | 1/1 | Single-Im79UB |
| Claude Code · 多门 v1 | 5.12 s | 0.022808 | 125.86 s | 12/12 | Team-23X2rQ |

- **引擎行为**　首次只改两份蓝图默认值和 9 号的实例距离，编译和保存均报告成功。原来已放置的 1–8 号仍只开 15°，10 号仍缺提示，重开后依旧有 9 扇门失败（Team-LQEYSx，104.22 s）。基准现明确同步这些已知实例。这个做法只适用于本题已验证的起点，真实工程需要先区分继承值和有意覆盖的值。产品插件仍需单独解决该问题。
- **工具选择**　Claude Code 单门 v1 的两次回答都未通过 defaults 字段校验，耗时分别为 4.23 s 和 5.61 s，报告费用 0.021280 和 0.0129804 美元，均未交给引擎。v2 明确前五项必须是工具名字符串后通过。该客户端四次分类共报告 0.0806724 美元。Codex 只返回了用量，未确定模型名和费用。
- **验收**　一次多门回放在第 11 扇门后结束（Team-MnCxLX，54.38 s）。工具报告无运行错误，脚本拒绝不完整证据。复用同一份 Codex 答卷，延长采样窗口后通过。最终窗口为单门 6 秒、多门 14 秒，仍要求全部观测点。
- **统计限制**　模型只对已给出的诊断和候选工具做一次选择，费用为客户端报告值，未核实实际账单。其余步骤由脚本执行。本地耗时含创建副本、两次启动编辑器、三次 PIE 和退出，不含选工具。试验中调整过采样时长，部分回放重叠运行，仅用于确认链路，不宜据此比较客户端速度或推算成功率。

## 在仓库根目录复现

需要 Windows、UE 5.7（包含第三人称模板、共享内容、Python 编辑器插件与引擎自带的 .NET 8.0.412）、VS 2022 C++ 工具链、仓库依赖和开发版 Electron 构建。预留本地端口 28860–28863。同一关卡一次跑一份。

```powershell
$env:UE_57_ROOT = 'I:\UE_5.7'
pnpm exec electron-vite build --mode production
pnpm verify:cli-package
pnpm exec node tests/manual/door-bench/build.mjs
```

已有相应构建时可省去两条构建命令。复制 `Built` 行末尾的 `suite-xxxxxx` 作为下方的套件名。一次构建只生成一份起点，在同一批比较中复用它。

```powershell
$suite = 'suite-eb4b1d'
pnpm exec node tests/manual/door-bench/run.mjs $suite Single
pnpm exec node tests/manual/door-bench/run.mjs $suite Team
```

复位就是重复运行同一条命令。每次都创建新目录，核对 Content、Config、Source 的 SHA-256 指纹并单独核对工程描述文件，不覆盖上轮或用户工程。UE 为新建资产分配标识，不同套件之间不要求二进制指纹相同。生成时编译的是测试工程和随附插件包中的模块，没有更新仓库的插件包。

可选的外部客户端测试需要 Windows 下通过 npm 全局安装并登录对应客户端。**只在明确要使用模型额度时运行。** 每次只传 [合成选择题](choice.mjs)，不传项目文件、UE 凭据或原始日志。客户端不直接执行写入。它选择工具和实例编号，本地对照固定范围检查后构造参数，再在新副本重放。客户端选错时停止，保留记录，不换成标准答案执行。

```powershell
pnpm exec node tests/manual/door-bench/client.mjs codex Team v1
pnpm exec node tests/manual/door-bench/client.mjs claude Team v1
```

取各自 `stage=ready` 的 `choice-xxxxxx`，分别交给下面的命令。测单门时两处都用 `Single`。v2 增加了字段类型说明，比较时应固定题面版本。重复使用已保存的答卷不再调用模型。

```powershell
pnpm exec node tests/manual/door-bench/run.mjs $suite Team choice-IrK1QB
pnpm exec vitest run tests/manual/door-bench/judge.test.ts
```

## 不给故障清单，按现场读数修复

当前模式需要新版插件、盒子和 CLI。先按上面的说明生成全新套件。下面每条命令都从同一只读起点复制工程，分别调用相应客户端两次，按顺序运行。

```powershell
pnpm exec node tests/manual/door-bench/run.mjs $suite Team claude
pnpm exec node tests/manual/door-bench/run.mjs $suite Team codex
```

输入是自然语言需求和 `uebox blueprint impact` 读出的测试门属性。脚本只传合成蓝图包名、实例名和经过校验的门属性，不传工程文件、原始日志、本地路径或凭据。先由模型选择类默认值改动，编译后重新扫描，再由模型选择已有实例的改动。模型无法调用 shell 或直接写入工程。

脚本只允许修改合成门的角度、距离和提示，拒绝越界、重复写入以及对照门和上锁门的变更。只检查写入范围和类型，不替换模型的答案。用重新读出的属性、实际按键行为、重开后的再次试玩和资产差异判定结果。读数缺失或模型回复异常都会中止。

此测试验证模型根据引擎数据选择目标和新值的能力。扫描、属性筛选、调用工具、保存和验收顺序均由脚本控制。没有测试客户端自主探索工具或并行协作。

### 2026-12-12 按现场读数修复的结果

UE 5.7.4，插件包源码指纹 `25647ab3859f4bcc`，两次起点指纹均以 `eab0a3da531b` 开头。两次均在初始试玩中发现 10 扇门不符合要求，同时 `ue_playtest.error_count` 为 0。只看引擎错误数会漏掉全部故障。

| 客户端 | 模型判断耗时合计 | 客户端报告费用（美元） | 修复后 | 保存重开后 | 运行目录 |
| --- | ---: | ---: | ---: | ---: | --- |
| Claude Code 2.1.311 · claude-opus-5-5 | 9.38 s | 0.052044 | 12/12 | 12/12 | Team-WnF8LC |
| Codex CLI 0.171.0 · 未返回模型名 | 34.78 s | 未提供 | 12/12 | 12/12 | Team-fLjNRp |

每个客户端各测一次，仅用于验证调用和验收流程。耗时受本机负载影响，不能据此排名。两次均只修改两份蓝图和 Team 地图。每次试玩都有 24 个观测点，覆盖每扇门远近两次按键。200 cm 为属性读数，行为采样在 110 cm 和 600 cm，没有测 200 cm 的临界点。

| 对象 | 改类默认值并编译后读到的现象 | 两个客户端最终选择的实例操作 |
| --- | --- | --- |
| 1–8 号 | 默认角度已为 90°，已有实例仍为 15° | 恢复为 90° |
| 9 号 | 默认距离 200 cm，实例为 800 cm | 仅修改此实例的距离 |
| 10 号 | 默认提示已为 E，实例仍是空串 | 将实例提示设为 E |
| 11、12 号 | 正常门与上锁门各一扇 | 均未写入 |

调试时首次读取出现 `false`、`0` 被引擎差量导出省略成空串的情况，脚本在模型调用和写入前拒绝结果。改用直接属性导出后，在新副本重新检验。以上只记录修正后的运行。

## 结果怎么看

- 运行目录在 `.tmp/door-bench/<套件>/<关卡>-*/`。看 `report.json` 的 `passed`、`before`、`after` 和 `reopened`。每条观察包含实际角度、提示、距离和问题。脚本退出非零时保留已经执行的步骤。
- 按现场读数修复时，`report.json` 的 `rounds` 记录两次判断。`before-impact.json`、`defaults-impact.json`、`instances-impact.json`、`reopened-impact.json` 对应类修改前、编译后、实例修复后和重开后的编辑器状态。目录统计在 `coverage.json`。
- `connection` 表示宿主、认证或工程连接异常，`selection` 表示工具名、参数或选择范围不对，`engine` 表示工具执行或保存未确认，`acceptance` 表示行为或证据不达标。
- `repair.json` 是工具回执。两个日志记录原始 PIE 采样，`project/DoorBench.uproject` 是可打开的副本。在内容浏览器打开 `/Game/Bench/Team` 或 `/Game/Bench/Single`，按 Play 后走近门按 E。手动启动时探针不会控制角色。
- 模型记录在 `.tmp/door-bench/choice-*/result.json`。耗时、可取得的用量和费用独立记录，缺失为 `null`。不要分享整个目录，里面有本机服务配置、令牌和编辑器日志。
