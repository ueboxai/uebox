<p align="center">
  <img src="build/icon.png" width="96" alt="虚幻盒子">
</p>

<h1 align="center">虚幻盒子 · UE Box</h1>

<p align="center">
  <b>直接操作虚幻编辑器的开源 AI Agent</b>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="Unreal Engine" src="https://img.shields.io/badge/Unreal%20Engine-5.0%20~%205.9-0e1128">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%2F%20Linux%20from%20source-6b7280">
  <img alt="Built with" src="https://img.shields.io/badge/Electron%20%2B%20Vue%203%20%2B%20TypeScript-42b883">
</p>

<p align="center">
  <a href="https://uebox.ai">官网</a> ·
  <a href="https://github.com/ueboxai/uebox/releases">下载</a> ·
  <a href="https://uebox.ai/guide/">使用手册</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="README.en.md">English</a>
</p>

<!-- TODO: GIF 录好后替换下面这张静态图（给目标 → Agent 摆 Actor → 引擎里真的变了，10 秒以内），放在 website/public/shots/ 下 -->

![一轮真实对话：提问、工具调用、开始作答](website/public/shots/ai-conversation.png)

---

## 功能

- **100+ 引擎工具**：关卡、蓝图（含动画蓝图）、材质（含 Substrate）、C++、资产、数据表、UMG、Sequencer、几何体、地形、PCG
- **编译与运行验证**：蓝图 / C++ 编译报错自动修；PIE 运行取日志和截图；试玩机器人自动按键测试（实验性）
- **改动可核对**：工具调用全程可见；每轮列出新建 / 修改 / 删除；一键回引擎重读比对
- **目标模式** `/goal`：按需求清单逐条验收，未通过继续改
- **团队模式** `/team`：多个队员分工，每人可用不同模型
- **27 个内置技能** + 按工程积累的报错经验
- **80+ 模型服务商**：Claude、GPT、DeepSeek、Ollama、LM Studio 等；支持 ChatGPT Plus / Kimi 会员登录
- **审批**：风险操作需确认，可设「以后均允许」
- **MCP / CLI**：给 Codex、Claude Code、Cursor 和脚本用
- **素材管理**：项目库、资产库、蓝图库、材质库、3D 查看器、知识库，不连引擎也能用

完整能力与限制：[能力与边界](https://uebox.ai/guide/capabilities)

|                                                                |                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| ![工具调用](website/public/shots/ai-tool-call.png)<br>工具调用 | ![本轮改动](website/public/shots/engine-changes.png)<br>本轮改动 |
| ![审查](website/public/shots/engine-review.png)<br>审查        | ![项目库](website/public/shots/home-projects.png)<br>项目库      |

## 快速开始

1. 从 [Releases](https://github.com/ueboxai/uebox/releases) 下载安装（Windows）
2. **设置 → 模型 → 添加服务商**，填 API 密钥；**默认模型 → 对话** 选它（模型需支持工具调用）
3. **项目库 → 导入项目**，选 `.uproject`，在弹出的询问里点 **安装** UnrealAgentLink 插件，再点 **打开项目**
4. **侧边栏 → AI 对话**，输入「这个关卡里有多少个光源？」验证连接

文档：[第一次打开](https://uebox.ai/guide/first-run) · [配置模型](https://uebox.ai/guide/ai-setup) · [连接虚幻引擎](https://uebox.ai/guide/plugin) · [常见问题](https://uebox.ai/guide/troubleshooting)

## 接入外部 Agent

**从空目录开始**　已一键配置 Codex 后，打开一个本机空目录，可以说「用虚幻盒子新建第三人称游戏，收集五枚金币才能开门，走到终点显示胜利。请自己试玩，检查没集齐时能不能通过」。盒子从本机 UE 的第三人称模板创建工程、登记并安装工程连接插件，同一对话可继续开发。默认使用有对应模板的最新引擎，也可指定版本。蓝图模板无需编译环境，C++ 模板需要本机已安装对应工具链。Windows 安装版首次打开新 C++ 工程会先编译编辑器目标。工程目录只能为空或仅有 `.git`，已有工程请直接打开其目录。

**连续验证玩法**　说「先去两次同一个拾取点，再去门前，最后收齐并穿门到终点」。Codex 可在同一局内按对象名称、标签或唯一标记依次走动，读取玩家、游戏模式或指定对象的可观察状态。结果包含出发时、到达时和停稳后的实际值。目标不唯一、无法到达或状态不可读时会报告未完成。直接编辑源码的改动请用版本控制保护。

**Codex 快速上手**　在盒子首页右键点击项目卡片，选择 **用 Codex 开发**，盒子会检查本地插件、启动或复用对应的 UE 编辑器，连接成功后在 Codex 桌面应用打开工程对话。也可在 **设置 → MCP** 点击 **一键配置 Codex**。需要支持 `codex plugin add` 的 Codex 版本。首次配置时如果 Codex 已运行，请重启一次。无需复制令牌或另配模型。

**从 Codex 启动**　之后可直接在 Codex 打开包含唯一 `.uproject` 的目录，问「当前关卡有哪些 Actor？」插件会唤醒盒子，需要实时查询时可调用 `ue_prepare_project` 打开 UE。未登记的工程或关闭自动安装后需要安装插件时，先在本机确认。只读服务不会向 Codex 提供启动工具，可从项目卡片打开 UE。已关闭的服务、已移除的工程插件和不明确的工程路径都不会自动改选其他配置或工程。

**后台操作大型关卡**　可直接告诉 Codex「在后台静音处理，按距离查找关卡中的独立静态网格」。盒子会在需要时离屏启动 UE，已打开的编辑器保持原样。确认要替换的对象后，可原位放置蓝图，保留并隐藏原件、关闭其碰撞。仅支持当前可编辑关卡中未附着、未锁定且不使用外部包的独立网格。保存后可查看任务快照。

**从 UE 交给 Codex**　在关卡中右键 Actor、在图表里右键蓝图或材质节点、在内容浏览器右键材质或材质实例，或在蓝图「编译结果」中右键错误行（UE 5.3 及以上），选择 **交给 Codex**。桌面应用会打开对应工程并预填新对话，补充需求后发送。保持 UE 工程打开，切换选区不影响已交接的内容。每次最多带上 50 项，当前编辑器会话保留最近 32 次快照。

**自主探索关卡**　说「从出生点出发，自己找交互物件，走过去试试，告诉我哪里没走到」。Codex 在当前已加载的关卡里用玩家移动输入寻路，默认尝试 E 键，记录按键和对象变化。可指定名称、类型、标签、交互键或只走路。一次最多 60 秒，默认尝试 24 个候选对象。没走到或没观察到变化的对象需要进一步检查。探索结果不代表整张地图或玩法都已通过。

**打包给别人试玩**　说「把这个工程打成 Windows 试玩包，启动检查后给我 ZIP」。盒子对本机已登记的工程执行 Win64 Development 构建，要求已安装相应的 UE 构建工具。无需先打开编辑器，未保存的内容会阻止启动打包。打包任务在盒子后台运行，换对话可问「打包到哪了」。完成后在工程的 `Saved/UEBoxBuilds` 下获得 ZIP、启动程序、日志、校验值和说明。发给别人时传整个 ZIP，解压后启动。启动检查验证游戏进入默认地图，具体玩法仍需单独试玩。文件只保存在本机。

**复用本地资产**　说「用我库里的门，在这里摆一个样品」。Codex 可先找工程和本地资产库中的现有资源，搜索范围沿用跨库设置，不会打开网络库。导入限当前活动库，会核对工程、版本、依赖及同名文件。已有相同包可复用，有差异会停止。支持常用网格、图片、音频源文件和有原始 `/Game` 路径的 `.uasset`。导入后以 UE 回读和任务文件清单为准。

**自动回归**　修好后说「试玩确认远处打不开，靠近按 E 打开 90 度」。同一任务保存后通过明确断言的交互用例可自动留在本机，最多 24 组。以后保存相关包时，Codex 可在相同的干净关卡自动重跑最多 3 组，不切图、不截图。查看报告里的回归结果和未跑用例。说「只保存，不试玩」可跳过本次，或指定忘记旧用例。

**长任务续作**　说「分阶段做，先做第一步，留个断点」。重启后在同一工程说「接着做」。Codex 可读回目标、下一步和实际操作记录，续作前核对编辑器和文件变化。遇到后续修改或不完整的快照会停止衔接。结束断点不会撤销文件。客户端未提供轮次时，断点期间的保存仍归在同一组。

**撤回一次 Codex 任务**　在原工程目录问「上次任务改了哪些文件，能安全撤回吗？」确认范围后说「撤回这次任务」。盒子会在本机保留原文件，重启后仍可查询。通过 Codex 插件保存的蓝图、材质、关卡等按请求归组，客户端未提供轮次时按本次连接分组，成功执行 `ue_save` 后开始下一组。恢复会移除该任务新建的文件，已打开的 UE 会安全退出并重连。遇到未保存内容、文件被改动或快照不完整，整批停止。通过盒子执行的 UE Python 同步修改会沿用当前任务，只有经引擎保存回调记录的文件可恢复。以 `ue_task_history` 列出的文件为准，未保存的修改、直接写文件、外部脚本、资产移动和删除不在保障范围内。

**让 Codex 自己试玩和修复**　在工程对话里说「自己试玩一下，修好交互门，再检查远处和上锁时能不能打开」。Codex 可直接用 `ue_playtest` 的 `scenario` 在当前关卡走近目标、按键、读取组件变化，按截图权限查看关键帧。不需要额外的判定模型或测试脚本。`ue_diagnostics` 对比本轮编辑前和当前的日志，辅助定位错误。只想检查时，说明「只试玩，不修改」。

**在新对话里接着做**　在同一工程问「上次改了哪些门，怎么验证的？」即使 UE 没启动，Codex 也能按需读取磁盘上的工程默认设置、资产名称和本机最近的任务记录。工程约定可直接说「记住门的交互距离是 200 厘米」，也可以要求更正或忘记。记忆按本机工程路径隔离，保存在盒子用户数据目录的 `ProjectMemory`，最多 32 条约定和最近 24 个任务，每个任务保留 48 条操作记录。不自动保存对话全文。历史结果需要在当前工程复核。

**查看成果**　说「给我前后对比，带我看刚改的对象」。Codex 可生成本地 Markdown 验收报告，列出已记录文件、编译与试玩结果、当前恢复冲突，并引用可核验的原始截图。截图关闭、丢失或被替换时不展示。定位支持当前关卡的 Actor、已保存的蓝图和材质及其节点。也可以在 UE 选区右键使用「Codex 快捷操作」，选解释、修复、优化建议、扩展或只试玩，确认预填内容再发送。

**审查和恢复蓝图**　可以直接说「刚才改了哪些节点、连线和默认值？」或「恢复刚才对 BP_Door 的那一步」。当前 UE 会话会自动记录最近 32 笔已有蓝图的工具修改。`blueprint_changes` 默认展开最近一笔，支持指定包路径或记录 ID。只有独立事务仍在栈顶且蓝图状态一致时，`blueprint_restore_change` 才会执行并回读核验。恢复后请编译、验收并按需保存。关闭编辑器会清空记录。

| 方式 | 用途                                       | 默认 | 文档                                 |
| ---- | ------------------------------------------ | ---- | ------------------------------------ |
| MCP  | Codex / Claude Code / Cursor 调引擎工具    | 可写 | [MCP](https://uebox.ai/guide/mcp)    |
| CLI  | 脚本、CI：`uebox tools call` / `uebox ask` | 只读 | [命令行](https://uebox.ai/guide/cli) |

仅本机可连，需令牌。

## 隐私

- 无账号，无官方服务器；密钥加密存本机，请求直连你配的服务商
- 默认只检查更新；未配置更新源的自行构建不发任何请求（[updateFeed.ts](src/main/services/updater/updateFeed.ts)）
- 用本机模型时 AI 请求不出本机

## 平台

|         | 安装包   | 引擎发现           | 预编译插件 |
| ------- | -------- | ------------------ | ---------- |
| Windows | ✅       | ✅                 | ✅         |
| macOS   | 源码构建 | ✅ 常见目录 + 手动 | 未完成验收 |
| Linux   | 源码构建 | 未适配             | —          |

UE 5.0–5.9。Windows 为主力平台。插件源码：[`plugin/UnrealAgentLink`](plugin/UnrealAgentLink)（[MIT](plugin/UnrealAgentLink/LICENSE)）。

## 开发

```bash
pnpm install
pnpm dev
pnpm verify:changed   # 提交前，只查改动（约 30 秒）
pnpm verify           # 完整门禁，push / PR 后由 CI 跑
```

- 用 AI 编码助手开发：先读 [AGENTS.md](AGENTS.md)，指南见 [用 AI 加功能](docs/contributing/vibe-coding.zh-CN.md)
- 贡献：[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md) · [垂直切片](docs/contributing/vertical-slice.md) · [测试](docs/contributing/testing.md)
- 打包与发版：[packaging.zh-CN.md](docs/contributing/packaging.zh-CN.md)
- 其他文档：[`docs/`](docs/) · [UI 设计标准](docs/UI-Design-Standards.md) · [CHANGELOG](CHANGELOG.md) · [SECURITY](SECURITY.md) · [第三方声明](THIRD-PARTY-NOTICES.md)

## 许可

应用 [Apache-2.0](LICENSE) · 插件 [MIT](plugin/UnrealAgentLink/LICENSE)

Unreal Engine 是 Epic Games, Inc. 的商标，本项目与 Epic Games 无隶属关系。
