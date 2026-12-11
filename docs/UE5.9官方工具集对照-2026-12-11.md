# UE 5.9 官方工具集对照（2026-12-11）

只读调研，没有改代码。目的是回答：工程是 UE 5.8+ 时，盒子 agent 哪些活该交给 Epic 官方 MCP，哪些继续用盒子自己的工具。

## 先说结论

- **5.9 起官方 MCP 默认就开着。**`ModelContextProtocol` 和 `AllToolsets` 两个插件在 5.9 都是 `EnabledByDefault: true`，所以每个 5.9 工程打开编辑器就有 Epic 的工具。5.8 要用户自己勾插件、配自动启动（盒子 `epicSetup.ts` 能代劳）。
- **规模差很多。**盒子的 UE 工具大约 160 个。Epic 5.9 在 `Toolsets/` 下有 47 个插件、约 1100 个工具，另外引擎模块里（Sequencer、ControlRig、IKRig、UMG 编辑器、行为树编辑器）还挂着约 1200 个标了 `AICallable` 的函数，通过「技能 + 函数库」的方式交给模型。
- **两边擅长的东西不一样。**盒子强在「整件活做完并核对」：整图写入、试玩机器人、打包、C++ 编译、内容审计、大工程体检。Epic 强在「编辑器里每种资产都能摸到」：Niagara、MetaSound、StateTree、行为树、GAS、MVVM、ControlRig、IKRig，盒子一个都没有。
- **蓝图是唯一需要认真比的地方。**Epic 5.9 的蓝图 DSL 在几个点上比盒子的 `blueprint_apply_graph` 做得更严：写完自动编译，新增编译错误就整批回滚；支持按上次读到的文本做局部替换。盒子现在只能整图重发。是否切换要先跑基准，见第 4 节。
- **盒子提示词里有一句该改。**`promptSection.ts` 写的是「两边都能做时优先用盒子工具」。5.9 上这句话对蓝图以外的大部分重叠领域还成立，但对 UMG、Sequencer 编辑已经不对了：官方那边的工具多出几倍。

打个比方：盒子是一个会验收的包工头，工具不多但每样都带「干完核对」；Epic 给的是一整面墙的专用工具，什么螺丝都有，但不管你拧完对不对。最好的组合是包工头去墙上拿工具，而不是两边各干各的。

## 1. 分领域对照

数量都是 grep 出来的近似值。盒子数的是注册的工具；官方数的是 `UFUNCTION(meta=(AICallable / AIRuntimeCallable / AIAccessMode))` 和 Python `@tool_call`，不含测试。「引擎内」指不在 `Toolsets/` 目录、而是写在引擎模块里的函数。

| 领域 | 盒子工具 | 官方工具集（约数） | 判定 |
|---|---|---|---|
| 蓝图 | `blueprint_*` 25 个：`apply_graph` 整图写、`get_graph`、`search_nodes`、`compile(_all)`、`find_usages`、`library_save/apply`（蓝图包）等 | BlueprintToolset 97（逐节点、变量、函数、接口、分发器、Timeline、注释框）+ BlueprintDsl 7（Read/Write/Edit/Diff/Schema/Docs）+ AnimBlueprint DSL 5 | 重叠-官方更全（写图质量见第 2 节） |
| 材质 | `material_*` 20 个：`apply_graph` 整图写、`graph_slice`、`set_param`、`create_instance`、`parameter_collection` 等 | MaterialToolset 25 + MaterialInstance 14 + Texture 4 + TextureGraph 18；材质没有 DSL，全是逐节点 | 重叠-盒子更全（整图写入、切片读图）；TextureGraph 官方独有 |
| PCG | `pcg_*` 18 个：`apply_graph` 整图写、`diagnose`、`scene_report`、`spawn_volume`、`execute` | PCGToolset 33：逐节点、子图、实例参数、`GetNodeDataView`（看某个节点吐出的数据）、`WaitForGraphInstance`、`DrawSpline` | 重叠-各有长短：盒子有整图写和诊断，官方能看节点数据、等执行完 |
| UMG/Widget | `widget_*` 9 个：建、加子控件、改属性/插槽、替换、预览截图 | 引擎内 UMGEditor 约 48（控件树、命名插槽、控件动画、UI 组件、导出预览 PNG、编译）+ MVVM 36 + WidgetStaticAnalysis 5 + CommonUI 15（运行时焦点/输入路由）+ SlateInspector 30（运行时点 UI）+ WidgetAnimation 技能 | 重叠-官方更全 |
| Sequencer | `sequence_*` 7 个：`describe`、`audit`、`diff`、`camera_cuts`、`camera_keys`、`rebind`、`render` | 引擎内 SequencerScripting 约 200 + LevelSequenceEditor 约 180 + SequencerAnimTools 29，配 9 份 Sequencer 技能（轨道、关键帧、相机、ControlRig、Director）+ MovieRenderPipeline 技能 2 份 | 重叠-官方更全（编辑面）；`audit` / `diff` 是盒子独有的检查 |
| 关卡/Actor | `ue_spawn_actor`、`ue_destroy_actor`、`ue_set_transform`、`ue_set_property`、`ue_inspect_components`、关卡开/建/存/流送、`level_organize_actors` 等约 15 个 | LevelToolset 37（关卡实例、数据层、射线/扫掠、合并 Actor、Diff）+ ActorToolset 22 + EditorApp 43（选择、相机、视口模式、显示标志、内容浏览器、集合、PIE）+ Object 7 + Primitive 4 | 重叠-官方更全 |
| 地形 | `landscape_create`、`landscape_list`、`landscape_setup_rvt` | 无 | 盒子独有 |
| 资产/内容浏览器 | `ue_content_*` 11 个（搜索、移动、删除、迁移、回滚、依赖、命名审计、优化审计）+ `fixup_redirectors`、`size_map`、`asset_ranking`、`find_heavy_assets`、`inspect_uasset_file`（不开编辑器读 .uasset）、`datatable_*` 2、`mesh_describe/optimize` | AssetToolset 24（含元数据标签、校验、重载）+ DataTable 11 + CurveTable 10 + CurveAtlas 13 + StringTable 9 + UserDefinedStruct 14 + Enum 8 + StaticMesh 22 + SkeletalMesh 22 + DataRegistry 7 + Fab 6（搜索/安装 Fab 资源） | 重叠-各有长短：整理、审计、迁移、回滚盒子更全；结构体/枚举/曲线表/字符串表/网格 LOD 和碰撞、Fab 官方独有 |
| 性能 | `ue_get_performance_stats`、`ue_capture_perf_trace`、`ue_insights_trace`、`ue_light_census`、`ue_content_audit_optimization`、`ue_collect_garbage` | Perf 11（CSV Profiler、Stats、GPU Profile、内存、帧时间树）+ RewindDebugger 13 | 重叠-各有长短：盒子偏「找问题资产」，官方偏「读 profiler 数据」 |
| 试玩/测试 | `ue_playtest`、`ue_autoplay`（试玩机器人）、`ue_inject_input`、`ue_screenshot`、`record_gameplay_video`、`project_smoke_test` | EditorApp 里 StartPIE/StopPIE/IsPIERunning；Input 2（注入输入）；SceneCapture 14（截图、视口录制）；AutomationTest 约 9（发现/运行自动化测试）；Cheats 2；SlateInspector 30 | 重叠-盒子更全（自动试玩、录像、冒烟）；跑自动化测试是官方独有 |
| 动画 | `anim_measure`、`anim_preview`、`anim_retarget`、`anim_write_pose` | ControlRig 工具集 44 + 引擎内 ControlRig 约 240、IKRig 约 255（建 IK Rig、重定向器、批量重定向）、SkeletalMeshEditor 约 40、AnimBlueprint DSL 5、SequencerAnimMixer | 重叠-官方更全；盒子的 4 个是测量/预览类，可以保留 |
| Niagara | 无 | NiagaraToolsets 57：建系统、加发射器/模块/渲染器、读写堆栈输入、编译状态、`ApplyStackIssueFix` | 官方独有 |
| 音频 | 无（`generate_sound_effect` 是 AI 生成音效，不碰引擎资产） | MetaSound 44（建图、加节点、连线、布局）+ SoundWave 2 | 官方独有 |
| 其他 | `cpp_*` 5（建类、编译、全量重编）、`ue_run_python_script`、`ue_run_console_command`、`ue_get/set_config`、`ue_manage_plugin`、`ue_input_map` / `add_mapping`、`ue_undo` / `undo_history`、`ue_message_log`、`ue_get_crash_logs`、`ue_editor_health`、`ue_restart_editor`、`project_package` / `zip_build` | LiveCoding 3、ConfigSettings 12、Plugin 24、UndoHistory 3（只读）、Shell 3、FileSystem 7、KnowledgeBase 6、Media 4 | C++ 全量编译、打包、崩溃日志、编辑器体检盒子独有；配置和插件两边重叠，官方略全 |

5.9 新增（5.8 没有的工具集插件）：BlueprintToolsets、AnimBlueprintToolset、MetaSoundToolset、PerfToolset、SceneCaptureToolset、NavMeshToolset、RewindDebuggerToolset、TextureGraphToolset、CommonUIToolset、WidgetStaticAnalysisToolset、WidgetAnimationToolset、MovieRenderPipelineToolset、FileSystemToolset、ShellToolset、InputToolset、CheatsToolset、MediaToolset、KnowledgeBaseToolset、GeometryToolset、CaptureManagerToolset、AgentPluginToolset 等。5.8 的 `UMGToolSet` 在 5.9 搬进了引擎 `UMGEditor` 模块；5.8 用 Python 写的 EditorToolset（226 个）在 5.9 改成 C++（297 个），工具名也变了。**所以盒子不能把官方工具名写死在提示词或技能里，只能让模型现场 `list_toolsets` 查。**

## 2. 重叠领域的质量判断

### 蓝图：官方 DSL 在「写错了怎么办」上更严

两边都是「整图一次写入、要么全成要么全不成」，差别在：

| | 盒子 `blueprint_apply_graph` | 官方 `BlueprintDsl.Write / Edit` |
|---|---|---|
| 输入 | JSON 节点 + 连线 | 文本 DSL，`Read` 读出来的就是同一种格式 |
| 写完编译 | 默认编译，报错误数和对应节点 id，**但不回滚** | 写前先编译拿基线，写后再编译；**新增**编译错误就判失败、整批回滚（老错误不算在这次头上） |
| 改一小处 | 不支持，提示词明说「没有加单个节点的办法」，要整图重发 | `Edit` 按上次读到的文本做精确替换，带 revision 防止中间被人改过 |
| 被 UMG 设计器绑定的函数 | 不检查 | 改签名或删函数会被拒，并说明先去设计器解绑 |
| 关卡蓝图 | 需确认 | 明确支持 |
| 对比 | 无 | `Diff` 比较两个蓝图 |
| 自动布局 | `blueprint_tidy_graph` 单独调用 | 新节点写完自动摆位、注释框自动包住 |
| 版本 | UE 5.0–5.9 | 仅 5.9 |

盒子的长处：节点检索（`blueprint_search_nodes` 返回引脚签名）、蓝图包（`library_save/apply`）、`find_usages` 跨资产查引用、5.0–5.7 也能用。

**判断：在 5.9 上，官方 DSL 的「编译守门 + 局部编辑」是盒子目前没有的。**这直接对应盒子真实会话里最常见的两种浪费：写完带编译错误的图还当成功汇报，改一个节点要把整图重发一遍。值得做 A/B，不该凭印象切。

### 材质：盒子更好用

官方没有材质 DSL，25 个工具都是一次一个节点（`AddExpression`、`ConnectExpressions`…）。盒子的 `material_apply_graph` 一次写整图，`material_graph_slice` 只读相关子图，省步数也省上下文。官方多出的是参数组管理和 `DiffMaterial`。保持用盒子。

### PCG：各有一半

盒子有整图写入和 `pcg_diagnose` / `pcg_scene_report`（为什么没生成东西）。官方有 `GetNodeDataView`（某个节点实际输出了哪些点和属性）和 `WaitForGraphInstance`（等异步生成跑完再看结果），这两个正好补盒子「改完怎么确认生成对了」的短板。建议写入继续用盒子，排查时允许模型调官方的数据视图。

### UMG：官方明显更全

盒子 9 个工具只覆盖控件树的建、改、删、预览。官方 UMGEditor 子系统 48 个，覆盖控件动画、命名插槽、UI 组件、按模板替换、编译、导出预览 PNG；加上 MVVM 36 个（视图模型、绑定、转换函数）。做 HUD 绑定数据或做控件动画，盒子现在做不了。

### Sequencer：盒子会查，官方会改

盒子 7 个工具里 `describe` / `audit` / `diff` / `render` 偏检查和出片，编辑只有相机切换和相机关键帧。官方通过 Sequencer 技能把引擎里约 400 个函数交给模型：轨道、分段、通道、关键帧插值、绑定、ControlRig 轨道、Director 蓝图。注意官方这一块是「技能文档 + 函数库」，模型要先读技能再调用，步数会比专用工具多。

### 关卡/Actor：日常操作两边都够，官方多了大工程的能力

生成、移动、改属性两边都能做。官方多了数据层、关卡实例、射线检测、合并 Actor、视口显示标志、相机控制。盒子的 `level_organize_actors`、`ue_light_census` 是官方没有的。

### 试玩：盒子更全

官方只有开/停 PIE、注入输入、截图录像，没有「自己玩一遍并判断有没有卡住」的能力。盒子的 `ue_autoplay` / `ue_playtest` / `record_gameplay_video` 保留。官方 AutomationTest（跑工程里已有的自动化测试）是盒子缺的，可以直接用。

## 3. 盒子完全没有、官方有的领域

按游戏项目里的常见程度排：

1. **Niagara 粒子**（57）：建系统、加模块、改参数、修堆栈问题。
2. **AI 行为**：StateTree（49）、行为树/黑板/EQS（AIModule 39 + 行为树编辑器约 35）、NavMesh 查询（21：能不能走到、路径、可达区域）。
3. **GAS**（14）：属性集、技能、GameplayCue、运行时看属性和激活效果；GameplayTags（11）。
4. **MVVM**（36）和 CommonUI（15）。
5. **MetaSound**（44）。
6. **ControlRig、IKRig、物理资产**（Physics 17）、Chaos 布料（7）、Dataflow（23）、MetaHuman 编辑（9）。
7. **数据资产类**：UserDefinedStruct（14）、UserDefinedEnum（8）、CurveTable（10）、StringTable（9）、DataRegistry（7）。
8. **GameFeatures**（14）、Fab 搜索与安装（6）、TextureGraph（18）、RewindDebugger（13）、自动化测试（约 9）。

这些在 5.0–5.7 上盒子只能靠 `ue_run_python_script` 硬写。

## 4. 建议

前提：默认工具清单是 2026-11-21 的定案（固定清单 + `call_tool`），改动必须先过多任务基准（每个任务两遍，比成功率、平均花费、平均步数，三项都不差才换）。下面全部是**提案**，附验证用的基准任务。5.0–5.7 没有官方 MCP，盒子工具一个都不删；5.8 官方插件默认不开、工具名和 5.9 不同，下面的路由只针对 5.9。

### 提案 A：提示词按领域给路由，不再一句「优先盒子」

现在 `promptSection.ts` 只有一句「两边都能做时优先盒子工具」。改成按领域说清楚（仅在连上 5.9 官方 server 时注入）：

- 继续用盒子：材质、PCG 写入、地形、资产整理/审计/迁移/回滚、试玩、打包、C++、性能体检。
- 直接用官方：Niagara、MetaSound、StateTree、行为树/EQS、NavMesh、GAS、GameplayTags、MVVM、ControlRig/IKRig、物理资产、结构体/枚举/曲线表/字符串表、自动化测试、数据层/关卡实例。
- 两边配合：PCG 写完用官方 `GetNodeDataView` 核对；Sequencer 用官方编辑，盒子 `sequence_audit` / `diff` 检查；UMG 见提案 C。

这一条不改工具清单，只改提示词，成本最低。

### 提案 B：5.9 蓝图写入改走官方 DSL（需 A/B）

5.9 工程上，蓝图写入让模型用 `BlueprintDsl.Read/Write/Edit`，盒子的 `blueprint_search_nodes`、`find_usages`、`library_*` 照用。不过基准不切。

替代方案：把「新增编译错误就回滚」和「按 revision 局部编辑」两点移植进盒子插件，这样 5.0–5.8 也受益。如果 A/B 显示官方 DSL 明显更好，移植比切换更值，因为盒子大部分用户不在 5.9。

### 提案 C：5.9 UMG 改走官方（需 A/B）

盒子 `widget_*` 只在 5.0–5.8 默认可见；5.9 上让模型用 UMGEditor 子系统 + MVVM。`widget_preview` 截图保留，用来核对。

### 提案 D：官方只读工具免审批

现在所有 `call_tool` 都按 destructive 弹审批。Epic 5.9 每个工具都带 `AIAccessMode`，MCP 适配层转成 `readOnlyHint`。盒子以前不信 server 自报的 `readOnlyHint`，理由是 server 可能是恶意的。但这台 server 就是用户自己开着的编辑器，只绑回环，而且盒子已经允许它执行写操作：它要是说谎，用户的编辑器本身已经被攻破了，审批门挡不住。建议只对官方 server 采信 `readOnlyHint=true` 并免审批，写操作照旧弹。做法：调 `call_tool` 前查 `describe_tools` 缓存里的标注。

这一条不涉及工具清单，但影响 Ask/只读模式能不能用官方工具，建议和 A 一起测审批次数。

### 基准任务

每个任务在同一个 5.9 工程上跑两遍，对照组是当前行为。

| # | 任务 | 验证的提案 |
|---|---|---|
| 1 | 给现成的 BP_Door 加「按 E 开门，Timeline 转 90 度，播音效」 | B（新写） |
| 2 | 把现成的 BP_Enemy 巡逻逻辑改成看见玩家就追 | B（改现成的，测局部编辑） |
| 3 | 做血条 + 弹药 HUD，绑定到角色变量，带入场动画 | C |
| 4 | 做 10 秒过场：两个机位切换、相机推进、角色播动画 | A（Sequencer 路由） |
| 5 | 给敌人做 StateTree：巡逻、追击、攻击 | A（官方独有领域能否靠发现用起来） |
| 6 | 做枪口火花粒子并挂到武器上 | A + D（Niagara，统计审批次数） |
| 7 | 用 PCG 在地形上撒树，排查某片区域为什么没生成 | A（PCG 配合） |

任务 5、6 主要看模型能不能只靠 `list_toolsets` → `describe_tools` → `call_tool` 把活干完、要几步。如果步数过多，说明光靠发现不够，需要考虑给这些领域写盒子技能（技能里写「去官方哪个工具集」，不写死工具名）。

### 顺手要改的小事实错误

- `epicSetup.ts` 文件头写「AllToolsets → 21 个工具集插件」，5.9 的 `AllToolsets.uplugin` 依赖约 42 个。
- `epicToolsets.ts` 文件头的「27 个工具集插件、约 900 个工具」是 5.8 的数字，5.9 已经不一样，而且大部分工具改成了 C++。
- `promptSection.ts` 说官方工具「需要项目的 Python 插件」：5.9 仍然成立（`ToolsetRegistry` 依赖 `PythonScriptPlugin`），不用改。

## 附：名词和位置

- 官方 MCP server：`I:\UE_5.9\Engine\Plugins\Experimental\ModelContextProtocol`（5.9 `EnabledByDefault: true`）；开启工具搜索时只暴露 `list_toolsets` / `describe_toolsets` / `describe_tools` / `call_tool`。每个工具的 `AIAccessMode` 在 `ModelContextProtocolToolsetRegistryAdapter.cpp` 转成 `readOnlyHint`。
- 工具注册表：`Experimental\ToolsetRegistry`。`FunctionLibraryToolset` 把实现了 `IToolsetProvider` 的引擎函数库暴露成工具集；`AgentSkillToolset`（ListSkills/GetSkills）提供技能文档，Python 用 `@agent_skill` 注册。
- 工具集：`Experimental\Toolsets\*`（47 个），`AllToolsets` 打包启用。
- 蓝图 DSL：`Toolsets\BlueprintToolsets\Source\BlueprintToolsets\Public\BlueprintDslToolset.h`；编译守门在 `Private\BlueprintDslDomain.cpp` 的 `VerifyAfterMutation`；回滚在 `Experimental\GraphDsl\Source\GraphDsl\Private\GraphDslService.cpp`。
- 引擎内工具：`Source\Editor\UMGEditor\Public\WidgetBlueprintEditorSubsystem.h`、`Plugins\MovieScene\SequencerScripting`、`Plugins\MovieScene\LevelSequenceEditor`、`Plugins\Animation\IKRig\Source\IKRigEditor\Public\Toolsets\`、`Plugins\Animation\ControlRig`、`Source\Editor\BehaviorTreeEditor`。
- Sequencer / MRQ 技能：`Toolsets\AnimationAssistantToolset\Content\Python\animation_toolset\skills\`、`Toolsets\MovieRenderPipelineToolset\Content\Python\movie_render_pipeline_toolset\skills\`。
- Fab：`I:\UE_5.9\Engine\Plugins\Fab\Source\FabToolset\Private\FabToolset.h`。
- 盒子侧：`src/main/agent-v3/capabilities/mcp/epicToolsets.ts`（发现与连接）、`epicSetup.ts`（一键开启）、`promptSection.ts`（提示词）；盒子蓝图整图写入在 `src/main/agent-v3/tools/adapted/ue-blueprint/applyBlueprintGraph.ts`。
- 计数方法：`grep -rE "UFUNCTION\(.*(AICallable|AIRuntimeCallable|AIAccessMode)" --include=*.h` 加 `grep -rE "^\s*@(toolset_registry\.)?tool_call" --include=*.py`，排除 tests。引擎内的数字可能含非工具函数，只当量级看。
