---
name: ue-content-import-organize
description: Bring external files into the project, find and download free assets from Fab (fab.com, Epic's marketplace), find and inspect existing assets, batch-rename or relocate them, enforce a naming convention, trace dependencies and referencers, clean up redirectors, migrate assets with their dependencies to another project, and read or edit DataTable rows (数据表、配置表). Use when the user wants files imported, the content folder tidied or restructured, names normalised, "what uses this" answered, assets moved to another project, or values in a DataTable changed (改表里的数值、加一行、删行). Do not use for placing things in the level, or for editing a material's node graph.
---

# 内容导入与整理

已在 UE 5.5.4 + UnrealAgentLink 上验证，完整走通了整个流程：
导入三张贴图 → 查找 → 检查 → 按规范重命名 → 审计 → 清理。

## 开始之前：使用真实路径，不要猜

`ue_content_import` 需要**绝对文件路径**，路径有一个错就会让整个调用失败。
获取路径有三种方式，按优先级排列：

- **磁盘上**：单个文件夹用 `list_local_dir`；文件可能在任意深度时用 `find_local_files` 加 glob（`**/*.fbx`）。「把 D:/Downloads/kit 里的都导进来」从这里开始：先列出来，把找到的内容给用户看，再导入。
- **盒子的资产库里**：先 `search_assets`，从每条结果里取 `real_path`。
- **都不是**：向用户要路径。不要根据文件夹名猜文件名。

## 从 Fab 找素材

用户要现成素材（「找个免费的科幻走廊套件」「Fab 上有没有合适的树」）时，先 `fab_search`，再 `fab_listing` 看许可证和支持的版本，最后 `fab_download`。

- `fab_search` 默认只搜 UE 格式并按当前工程的引擎版本过滤。给用户列候选时写清免费还是付费、评分条数、支持的版本。
- `fab_search` / `fab_download` 是匿名访问：拿不到价格，付费商品下不了。
- 用户问「我买过的」「多少钱」，或要装买过的付费商品，用 `fab_editor`：它借用户打开着的 UE 5.8+ 编辑器里的 Fab 工具集，用他自己的 Epic 账号查资产库、看价格、安装。工程低于 5.8 时没有这条路，买过的只能让用户在 Fab 插件或启动器里装。
- 哪条路都不能购买，也不能把商品加入用户的 Fab 资产库，这两件事给商品页地址，让用户自己去 fab.com。
- 第一次下载会被拒绝并给出一句协议原文。用 `ask_user` 原样问用户，用户同意后才带 `user_accepted_eula: true` 重来，不能替用户同意。
- UE 素材包直接落进工程 `Content/<包名>`，编辑器会自动发现。下完用 `ue_content_search` 确认资产在，再按下面的验收检查看材质和尺寸。代码插件落进工程 `Plugins`，要启用插件并重启编辑器。
- FBX 等其他格式下到工程 `Saved/Fab/<uid>`，再用 `ue_content_import` 导入。
- 下载中断后重新调用同样的参数，已下好的文件会跳过。

## 导入做的比你要求的更多

导入图片文件时，还会**自动用它们生成 PBR material instance**。三张贴图返回了五个资产：三张贴图加上 `MI_wood_Mat` 和 `MI_rock_Mat`，后两者都标记了 `auto_generated: true`。

始终对比 `imported_count` 与 `requested_count`，并告诉用户多出了哪些资产。否则他们会在项目里发现自己没要过的 material instance，并且不知道它们从哪来。

命名在导入时就有影响：贴图类型**仅从文件名猜测**。名为 `*_normal.png` 的文件会成为法线贴图（`TC_Normalmap` / BC5 / sRGB 关闭）；无法分类的名称保持引擎的选择，通常是 sRGB 开启。回执中的 `texture_setup` 按贴图列出它被识别成的类型，以及最终的 `srgb` / `compression`。导入命名不规范的文件之前先说明这一点，导入后检查那份列表，见_导入之后：验收检查_。

也要检查 `saved_count`。它应该等于导入的资产数量；出现 `save_warning` 意味着有些资产只存在于当前编辑器会话中，用户关闭 UE 时会丢失。

**在导入时命名，不要事后再改。** `asset_names` 接受按文件的映射，`{ "hero.fbx": "SK_Hero", "wood_color.png": "T_Wood_D" }`，重命名发生在资产刚创建、还没有任何引用的时候，所以不会留下 redirector。之后用 `ue_content_move` 重命名会改写所有 referencer，但会在每个旧路径留下一个 redirector，清理它们是单独的 `ue_fixup_redirectors` 步骤。已被占用的名称会被**跳过**，不会强行使用：资产保留原名，回复里带有 `rename_failed` 以及消息里的一行说明，要读它，不要假设得到的就是你要的名字。只有当用户要求按某种规范命名时才重命名，他们可能正在用原文件名找这个文件。

**缩放是参数，不是定数。** Mesh 按格式的默认值导入：OBJ ×100（该格式没有单位，所以插件假定为米），glTF/GLB 和 FBX ×1（引擎已经对 glTF 做了米到厘米的转换，FBX 自带单位）。模型导入后小了一百倍或大了一百倍时，设置 `scale` 重新导入，不要让用户自己去编辑器里改 Build Scale。

## 导入之后：验收检查

`imported_count` 只能证明文件进来了，不能证明它们可用。报告成功之前，读回引擎实际生成了什么。在认定导入干净之前，先读 `import_messages`（导入器自己的警告和错误）；如果回复里没有这个字段（旧版插件），发现异常时检查 `ue_message_log`（`action: "list"`，然后看与导入相关的分类）。

**Mesh：每个 mesh 调一次 `mesh_describe`**，然后与资产应有的样子对比：

| 检查项 | 读取 | 错误的表现 | 修复 |
|---|---|---|---|
| 真实尺寸 | `bounds.size`（cm） | 椅子高 0.9 cm 或 9000 cm | 用 `scale` 重新导入 |
| 朝上轴 | `bounds` 哪个轴最长 | 门平躺着（Z 最小） | 在 DCC 里修正后重新导出 |
| Pivot | origin 那一行（居中 / 在底部 / 在角上） | 地面道具以中心为轴 | 在 DCC 里改（`blender-ue-pipeline`），不要在每个 Actor 上补偿 |
| 碰撞 | ⚠️ no collision / primitive 数量 | 玩家穿过去 | `mesh_optimize` 的 `collision`（箱子用 box，凹形用 convex） |
| Lightmap UV | ⚠️ invalid lightmap index | 构建光照后出现暗斑 | 只对烘焙光照有影响；纯 Lumen 项目可以跳过 |
| Nanite / LOD | `nanite`、每个 LOD 的来源和三角面数 | 高面数的非 Nanite mesh 只有一个 LOD | 见下文 |
| 材质 | 每个 slot 都有材质 | Legacy Phong 父材质、空 slot | 见_第三方资源包_ |

`index_valid` 只说明 lightmap 通道存在；lightmap UV 重叠会表现为构建光照时的警告，不会出现在这里。Nanite：桌面/主机项目中，不透明的高面数静态 mesh 应当开启（`ue_content_set_properties`，`"NaniteSettings.bEnabled": true`），之后用 Nanite 而不是原始三角面数来判断开销。半透明材质和移动平台保留传统 LOD；在任何人去精简 LOD0 之前，先加自动 LOD（`mesh_optimize` 的 `lods`）。
Skeletal mesh：确认 `skeleton` 是用户的动画所用的那一个，并且存在 physics asset。

**贴图：对每张贴图调用 `ue_content_describe`**，对比 `srgb` 和 `compression`：

| 贴图 | `srgb` | `compression` |
|---|---|---|
| 基础色、自发光 | true | `TC_Default` |
| 法线 | false | `TC_Normalmap` |
| 单通道 roughness / metallic / AO / height | false | `TC_Masks`（HDR 来源保持 `TC_HDR*`） |
| 打包的 ORM / ARM / RMA / MRA / mask | false | `TC_Masks` |

`texture_setup` 已经按贴图显示了这些；`ue_content_describe` 用于更早导入或手动导入的贴图。文件名猜测能处理什么，又在哪里停止：

- **打包的 mask** 只有当类型词在名称末尾时才会被识别（`T_Rock_ORM`，不是 `T_Arm_BaseColor`）。回执会给出 ORM/ARM 的 `channels`（R = AO、G = roughness、B = metallic）、RMA 和 MRA；单纯的 `_Mask` 没有已知顺序，需要询问。打包的 mask **不会接线**到自动生成的 instance 里（它的母材质没有按通道的输入）；接线属于材质工作。
- **`bump`** 被当作高度图，而不是法线贴图。
- **绿通道翻转**只有当名称中以单词形式出现 `gl` / `opengl` 时才会发生（`flip_reason` 会说明原因）。没有该标记的 OpenGL 法线贴图（Blender、许多免费或 AI 来源）不会被翻转，渲染时凹凸是反的：手动翻转之前，先问清贴图来源，或让用户看一个受光表面。

其他问题用 `ue_content_set_properties` 修复；它的回执会读回每个值（包括翻转），并且默认会保存：

```json
{ "asset_path": "/Game/Imported/rock/T_Rock_ORM",
  "properties": { "SRGB": false, "CompressionSettings": "TC_Masks" } }
```

如果是 OpenGL 法线贴图：`{ "bFlipGreenChannel": true }`。

然后检查材质：对自动生成的 instance 调用 `material_describe`；每条 `texture_setup` 记录都会写明贴图进入了哪个材质参数。贴图进错参数的情况（旧版插件曾把 `bump` 图放进 Normal），用 `material_set_param` 和 `/Engine/EngineMaterials/DefaultNormal` 改回平的法线（它无法清除贴图参数）。

## Mesh 内部同名的贴图会悄悄互相覆盖

FBX 和 GLB 把贴图放在文件内部，名称由作者随意决定：AI 生成的模型几乎总是 `Color`、`Normal`、`Roughness`、`Metallic`。把两个这样的模型导入同一个文件夹，引擎的行为是**不对称的**：mesh 会去重（`model` → `model_1`），贴图不会。第二个文件的贴图会因为目标名称已存在而被跳过且不报错，所以每个模型的材质都指向_第一个_模型的贴图。不同的 UV 布局会采样到错误的贴图，表面渲染成杂乱的碎片。`imported_count` 仍然报告成功。

`isolate` 默认为 `auto`，只要有风险，就会把每个 mesh 文件放进自己的子文件夹：一次调用中有两个或更多 mesh 文件，或者目标文件夹里已有资产。所以常规情况已被处理，不需要传这个参数。你仍然需要对用户做两件事：

- 读取回复中的 `isolated`。资产在 `<destination_path>/<filename>/` 里，不直接在 `destination_path` 下，要说明这一点，并在后续操作中使用这些路径。
- 即使 `ok` 为 true，也要把 `reuse_warning` 视为失败。它表示贴图被复用而不是新建；用 `isolate: "always"` 或全新的 `destination_path` 重新导入。

只有当用户明确要求所有东西平铺在一个文件夹里，并接受同名贴图会冲突时，才传 `isolate: "never"`。

## 第三方资源包：材质通常是坏的

FBX 资源包「成功」导入后，mesh 却渲染成红/蓝/绿的糖果色。这不是导入失败，而是正常结果。FBX 的材质定义是 Phong，引擎无法表示，所以它把每个 material instance 的父材质设为 `FBXLegacyPhongSurfaceMaterial`（一个占位材质），而 PBR 贴图虽然**已导入但没有被引用**。导入回复里完全没有提到这一点。

对任何不是你自己制作的资源包，导入之后、告诉用户成功之前，运行这段脚本：

```python
import unreal
reg = unreal.AssetRegistryHelpers.get_asset_registry()
root = "/Game/Imported"   # the destination_path you imported into
broken, textures, used = [], [], set()
for data in reg.get_assets_by_path(root, recursive=True):
    asset = data.get_asset()
    if isinstance(asset, unreal.MaterialInstance):
        parent = asset.get_editor_property("parent")
        if parent is None or "Legacy" in parent.get_name():
            broken.append((data.package_name, parent.get_name() if parent else "None"))
        for dep in reg.get_dependencies(data.package_name,
                                        unreal.AssetRegistryDependencyOptions()) or []:
            used.add(str(dep))
    elif isinstance(asset, unreal.Texture):
        textures.append(str(data.package_name))
output_data = {
    "broken_materials": broken,
    "orphan_textures": [t for t in textures if t not in used],
}
print(output_data)
```

`broken_materials` 非空，意味着这个资源包需要手工制作真正的材质：用 `material_create` 加 `material_apply_graph` 连接 BaseColor / Metallic / Roughness / Normal / AO，然后用 `material_apply` 赋给各 slot。在用户于视口里发现之前就告诉他；这是一项独立的工作，不是导入的细枝末节。

**Material slot 名称不是映射关系。** Maya 导出的名称是 `blinn2`、`blinn3` …… 它们没有任何含义。不要猜哪套贴图属于哪个 slot：赋一个，看效果，再继续下一个。猜出来的映射在 content browser 里看着合理，在游戏里却是错的。

## 你自己生成的几何体

用脚本写一个 OBJ 再导入，是制作简单形体的合理方式。面的语法要写对，否则导入可能连带整个编辑器崩溃。

在 `f a/b/c` 里，三个位置依次是 **顶点 / 贴图坐标 / 法线**。中间位置是 UV 索引，不是法线。当文件有法线但没有 UV 时，中间位置必须用双斜杠留空：

```
vn 0.0 0.0 1.0
f 1//1 2//2 3//3      ← correct: vertex // normal
f 1/1 2/2 3/3         ← wrong: claims UV #1 exists when the file has no 'vt' lines
```

第二种写法在 2026-09-02 让 UE 5.5 直接崩溃：Interchange 的 OBJ translator 访问了空的 UV 数组，断言是致命的，所以编辑器中所有未保存的内容都会丢失。插件现在会在交给引擎之前检查 OBJ 文件，并返回带有问题行的 `rejected` 而不是导入，但不要依赖它来兜底：要把文件写对。

让生成的 OBJ 可导入的规则：

- 索引从 **1** 开始，不是 0，且不能超过 `v` / `vt` / `vn` 行的数量。
- 只要有任何面引用了 UV 槽位，就必须输出 `vt` 行。完全没有 UV 也可以，用 `v//vn`。
- 想要平直着色，每个面角用一个 `vn`；逐顶点法线会被平均，结果就不再有棱面感。
- 单位是米，所以除非传 `scale`，mesh 进入 UE 后会小 100 倍。插件在 5.5+ 上默认已经补偿；导入后检查报告的尺寸，不要想当然。

**导入之后连接断开时，不要重发同一个文件。** 这里的失败模式是崩溃循环：编辑器在导入中途死掉，重新连接，一模一样的重试又把它杀掉。先报告发生了什么，并先检查这个文件。

## 刚导入的 `.uasset` 文件与 asset registry

从盒子的库导入（`project_manage` → `import_assets`）会**把 package 直接复制到 `Content/`**，不经过引擎的导入 API，所以正在运行的编辑器不一定知道它们已存在。盒子现在会在复制后立即要求引擎重新扫描目标文件夹，并在回复里说明（`🔄 已让引擎重扫…`）。

当这一行缺失，或者说无法重扫（用户项目里是旧版插件时就是这样），registry 就是滞后的，症状很讨厌，因为三种读数互相矛盾：`ue_content_search` 报告 `找到 0 个匹配的资产（这就是全部）`，对 mesh 的 `ue_content_describe` 却列出一个「不存在」的材质依赖，而场景渲染一切正常。不要就此断定资产导入失败。

应该这样做：**按路径**使用资产（describe、spawn、apply），不依赖 registry 也能工作，并用 `find_local_files` 在项目的 `Content/` 文件夹里核实磁盘上实际落了什么。告诉用户搜索索引还在追赶，而不是说资产丢了。

## 要求项目设置的资源包（「缺失项目设置！」）

有些资源包（常见的是 CitySample 的车辆和人群）带有**资产指南**（asset guideline）：一条说明，写着「此项目需要 virtual textures / 16 位 bone index / skin cache ……」。编辑器每次加载这类资产都会检查，并对每个不满足的项弹出「缺失项目设置！」/ "Missing Project Settings"。点击 忽略 只会让它沉默到下次启动。

库资产导入到已打开的项目后，回复现在会列出项目不满足的所有指南（`⚠️ 导入的资产自带「资产指南」…`）。当用户说这些弹窗自己出现了，运行 `ue_asset_guidelines`，`action: "check"`；如果资源包的资产还没打开过，用 `paths` 传入它的顶层文件夹。

处理方式：

- 这些是**项目级**设置，只有重启编辑器才生效，有些还会让下次启动重新编译 shader。告诉用户哪些资产需要它们、跳过会怎样（这些资产可能渲染错误，弹窗不断出现），以及代价是什么，然后推荐修复，因为他们导入这个资源包就是为了使用它。
- 用户同意后，`action: "apply"` 会准确写入指南要求的内容并从磁盘读回；然后 `ue_restart_editor`。`pending_restart` 状态表示「已写入，等待重启」，不是失败。
- 绝不要引导用户点弹窗里的 移除指南 按钮：它会修改用户的资产文件来隐藏警告，而设置依然是错的。

## 路径格式：唯一容易踩的坑

`ue_content_search` 返回的是 **package path**：`/Game/Art/Textures/wood_normal`。
有几个操作需要 **object path**：`/Game/Art/Textures/wood_normal.wood_normal`。

`ue_content_describe` 和 `ue_content_move` 现在两种形式都能用，但 `ue_content_delete` 需要 object path。把搜索结果传给 delete 时，追加 `.` 加资产名。

## 检查

`ue_content_describe` 回答用户真正会问的问题：

```
assetClass: "Texture2D"
packageSizeBytes: 26388
details: { width: 2048, height: 2048, pixel_format: "BC5",
           compression: "TC_Normalmap", srgb: false }
referencersCount: 1  →  MI_wood_Mat
```

对静态 mesh，`details` 包含 `triangles_lod0`、`vertices_lod0`、`lod_count`、`material_slots`、`nanite_enabled` 和 `bounds`（`size` 加上资产空间里的 `min` / `max` 角点）。这些角点就是 **pivot 约定**：原点是居中、位于底部还是在角上，这是放置模块化部件之前需要知道的。`mesh_describe` 用文字说明同样的内容，并增加 LOD、碰撞和 socket。

**在移动或删除任何东西之前，先读 `referencers`。** 非零计数意味着有其他资产指向它，要说明是哪些，让用户决定，而不是悄悄破坏引用。

## DataTable：先读列，再一次批量修改

`ue_datatable_describe` 给出各列及其类型（enum 列会列出允许的值）、所有行名，以及你要求的那些行的值。先读它：Blueprint struct 里的列名带有隐藏的 GUID 后缀，而工具只接受 describe 显示的名称。

`ue_datatable_edit` 接受一组操作：`set` 单元格、`add` 一行（`copy_from` 已有的一行，再覆盖差异）、`remove`、`rename`。「所有剑攻击力加 10%」就是 describe → 计算 → 在同一次调用中对每行一个 `set`。任何一个操作失败会回滚整个批次，且整个批次是撤销栈上的一步。之后用 `ue_save` 保存。

如果 describe 返回了 `source_file`，说明这张表是从 CSV/JSON 导入的，下次重新导入会覆盖在编辑器里做的修改。动它之前先问用户：是在这里编辑表，还是修改源文件再重新导入。列本身属于行 struct，不能在这里修改；composite table 不能编辑，要编辑拥有该行的父表。

## 重命名与移动：始终批量，始终先 dry-run

`ue_content_move` 接受一个**列表**。一对也可以，但不要循环调用：引擎会对整个批次的所有 referencer 只加载一次，所以被同样三十个关卡使用的十个材质，批量处理只加载一次，逐个处理要加载十次。

```
moves: [{ source: "/Game/Props/rock", destination: "/Game/Props/SM_Rock" }]   # rename
moves: [{ source: "/Game/Props/SM_Rock", destination: "/Game/Env/Rocks/" }]  # move, keep name
folder_moves: [{ source_folder: "/Game/Temp/Kit", destination_folder: "/Game/Env/Kit" }]
```

先用 `dry_run: true` 运行。计划会按资产列出它要去哪里、有多少资产引用它，以及目标是否已被占用。把它展示给用户，然后再正式运行。`on_conflict` 默认为 `fail`，任何目标被占用都会导致什么都不移动；只有在用户要求时才改为 `skip` 或 `auto_rename`。

正式运行之后，被改写的 referencer 会被保存（`saved_count`），但它留下的 redirector **不会**被清理，`redirectors_fixed` 始终为 0；见下文_Redirector_。如果 `dirty_after` 非零，那些是命令之外被修改的 package，有意没有动它们。每一项都会读回：`failed` 表示资产不在目标位置，不管引擎怎么声称。

Level（`World`）会被拒绝：重命名关卡必须同时迁移它的 external actor，那是关卡工具的工作。Redirector 作为源会被拒绝，先修复它们。

## 命名规范：先审计，再批量重命名

`ue_content_naming_audit` 对照 Epic 推荐的前缀（`T_`、`SM_`、`SK_`、`M_`、`MI_`、`BP_`、`AC_`、`BI_`、`WBP_`、`ABP_`、`AS_`、`AM_`、`BS_`、`DT_`、`E_`、`F_`、`FXS_`/`FXE_`、`LS_` ……）检查一个文件夹，不加载任何东西。每个违规项都附带 `suggested_path`；`conflict: true` 表示该名称已被占用。

对于即将导入的文件，不要先审计再移动：直接把名称传给 `ue_content_import` 的 `asset_names`。审计是针对已经在项目里的资产。

Epic 的表始终是基线。在此之上，盒子会加入用户自己的**重命名规则**（在开头 / 结尾 / 任意位置匹配，替换为纯文本），用来处理前缀表无法表达的情况（`_FINAL` 后缀、`Temp_` → `WIP_`），当你要求位置检查时，还会加入他们的**资产目录**。传 `use_project_rules: false` 则只按 Epic 的规则审计。

**用户自定义的前缀只会被报告，不会被应用。** 如果用户改了某个前缀，摘要会指出这个改动，并明确说明审计没有使用它。转发前缀会让插件忘掉旧前缀，于是该类型中每个命名_正确_的资产都会返回「缺少前缀」，并给出重复的建议（`T_Rock` → `TX_T_Rock`），而且没有警告标记。要按他们的规范审计，先与用户确认，然后自己通过 `rules` 传入，键为引擎 class 名（`Texture2D`，不是 `Texture`），并警告他们，已经正确的资产也会全被列出来要求重命名。

使用规则：

- **`unknown_classes` 没有被检查。** 音频、字体和其他类型没有公认的前缀，所以工具拒绝猜测。这些是使用 `rules` 的安全情形：插件没有可被替换的规则，所以传 `rules: { SoundWave: "S_" }` 只会增加覆盖范围。问用户他们用什么，然后重新审计。
- **还有第二份列表。** 在违规项之后，摘要会列出前缀_正确_但仍然违反用户自己规则的资产。它们不计入违规总数；用同样的方式把它们交给 move。
- **`conflict_unknown` 表示我们无法检查。** 当建议的名称被用户规则改写过，插件从未针对该名称查询 registry，所以这里无法回答「是否被占用」。这类条目使 `dry_run` 成为必须，而不是可选。
- **没有运行的规则会在摘要里点名，不会被吞掉。** 规则没有名称，或者其「要查找的文本」为空时，会被拒绝。不是 package path 的目录条目（没有前导 `/Game`）同样会被拒绝。把这些转告用户：修复要由他们在 Preferences 里做，在此之前，这部分审计没有发生。
- **读摘要自己的提醒；那就是全部实情。** 你需要的一切都在文字里，结构化字段是给宿主 UI 的，不是给你的。尤其是，摘要会用文字告诉你：合规扫描被 `limit` 截断了（所以「前缀没问题但仍需重命名」那一组和位置检查只覆盖了项目的一部分，不要报告为干净）；位置检查运行了但什么都没比较；或者某条规则被拒绝了。
- **`limit` 同时限制两份列表，提高它的成本很低。** 同一个 `limit` 既限制违规列表也限制合规扫描，所以它也决定了用户自己的规则和位置检查覆盖了项目的多少。摘要无论如何最多打印 200 行，所以提高 `limit`（最大 2000）只花引擎时间，不会撑爆你的上下文。某份列表被截断时，先提高 `limit`；2000 还不够时，缩小 `path`，按目录分别审计。
- **`check_directory` 只有在用户编辑过目录表时才有效。** 只有他们从出厂值改过的条目才算数，而且只针对实际扫描到的 class，所以在没改过的设置页上，或者他们的条目覆盖的类型这次扫描没碰到时，**一个资产的位置都不会被检查**。发生这种情况时，摘要会用文字说明。绝不要把沉默或「没有可比较的内容」理解成「布局没问题」：要说明检查无法运行，并主动提出让他们填写这张表。
- **把审计结果直接交给 move。** 对每个不冲突的违规项取 `{ source: path, destination: suggested_path }`，先带 `dry_run` 交给 `ue_content_move`。冲突的需要换一个名称：列出来并询问。

## 依赖：什么会坏，什么必须一起带走

`ue_content_dependencies` 从一个资产**或一个文件夹**出发遍历 asset registry（不加载）：

- 对文件夹用 `direction: "referencers"` → `referencers.external` 是文件夹_之外_所有指向它里面的东西。删除文件夹会破坏它们；移动是安全的（redirector）。
- 对文件夹用 `direction: "dependencies"` → `dependencies.external` 是文件夹从外部引入的东西。这就是迁移必须带上的额外内容。
- `dependencies.missing` 是对已不存在的 package 的引用，也就是打开时的「Failed to load」错误。报告它们；怎么修是人的决定。
- `direction: "unreferenced"` 列出没有任何东西指向的资产。仅基于 registry：从代码或配置中按路径加载的资产对它不可见，所以这只是_候选_列表，绝不是删除列表。

对于「为什么这么大」，继续使用 `ue_asset_size_map`；要看单个资产的直接相邻项，`ue_content_describe` 仍然最快。

## 迁移到另一个项目

`ue_content_migrate` 相当于右键 _Migrate_：把资产连同其依赖闭包复制到另一个项目的 `Content`，保留文件夹结构。`destination` 接受 `.uproject`、项目文件夹或其 `Content` 文件夹。Level 会自动带上它们的 One-File-Per-Actor package。

先 `dry_run: true`：它会报告文件数、总大小、目标位置已存在的内容（默认 `on_conflict: "skip"` 下为 `skipped`），以及目标项目无法接收的插件内容（`external_skipped`，因为它缺少该插件）。除非 `save_first: false`，否则未保存的源会在复制前先保存。复制后每个文件都会按大小校验。

它不会打开或修改目标项目。告诉用户打开它并让 registry 扫描；遗留的 redirector 可以在那边清理。

## Redirector

`ue_content_move` 有意把它的 redirector 留在原处；除非你运行 `ue_fixup_redirectors`，否则没有东西会清理它们。Redirector 无害（引擎会跟随它们），所以清理是可选的，可以往后放。先用 `dry_run: true`：`details` 会显示每个 redirector 的 `target`，并标出目标已不存在的 `broken` 项。这些无法被修复；`delete_broken: true` 会移除它们，这会把「跟随死链接」变成对仍在引用它们的东西来说的「找不到对象」，先确认没有任何东西引用它们（`ue_content_dependencies`，`direction: "referencers"`）。传 `paths` 可以把运行限制在几个 redirector 或一个文件夹，而不是扫描整个 `/Game`。

在 UE 5.4+ 上，正式运行（`dry_run: false`）会**在编辑器里弹出一个模态的「Redirector Update Report」窗口，必须由人点击**，它的默认按钮是 _Keep Redirectors_，所以要告诉用户选 _Delete Unreferenced Redirectors_。运行之前先警告用户；如果 10 分钟内没人点击，调用会超时且结果未知（用户点击后引擎才会完成），所以应重新 `dry_run: true` 读回状态，而不是重复执行 fixup。当编辑器无法显示该窗口时（脚本模式、没有渲染器），插件会以 409 和 `details.how_to` 拒绝。引擎还会原样保存每个被改写的 referencer：dry run 里的 `dirty_referencers` 会指出带有未保存的用户修改、而这些修改会被一并提交的 referencer，先让用户保存或还原它们。

## 审计

`ue_content_audit_optimization` 带 `check_type: "TextureSize"` 默认扫描 `/Game`，返回的是具体的问题项，不只是数量：

```
large_textures: [ { path, name, width, height } … ]
```

传 `path` 可缩小到某个文件夹，适合刚导入之后使用。「Large」指总面积至少 4096×2048 像素，所以 4096×1 的分隔条正确地不会被标记。

要报告实际路径，让用户能采取行动。光有一个数量（「你有 4 张大贴图」）没人能据此做任何事。

该工具会加载它检查的每个资产，所以在大项目上很慢。如果问题只是「哪些资产大」，`ue_project_asset_ranking` 从 asset-registry 的 tag 就能回答，不加载任何东西。对项目的完整审计属于 `ue-project-audit`，不在这里。

## 删除

`ue_content_delete` 在同一个 `paths` 数组中接受资产 object path **和文件夹 package path**。要移除整个资源包，传带末尾斜杠的文件夹（`/Game/ThirdParty/AnimeGirl/`）：工具会展开它（包括子文件夹）并提交**一个批次**，所以引擎只跑一次垃圾回收。先用 `dry_run: true` 调用并把列表展示给用户，审批卡片只显示文件夹名。文件夹内的 redirector 不会被动（那些用 `ue_fixup_redirectors`）。一个文件夹内超过 500 个资产时它会拒绝，并告诉你按子文件夹拆分。

绝不要在 Python 里循环调用 `EditorAssetLibrary.delete_asset`，也不要把搜索结果一个一个地喂进去：每次调用都会跑一次完整的 GC；在大型关卡上每个资产要几秒，几百个资产会让编辑器卡住一刻钟，之后所有引擎命令会一起超时。如果某次删除调用本身超时，引擎很可能仍在删除：不要重发，检查 `ue_session_health`，然后用 `ue_content_search` 读回该文件夹。

删除不可逆，会向用户请求批准；要说明将删除什么，并先检查 `referencers`。
