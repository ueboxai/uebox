---
name: sculta-modeling
description: Builds and revises local parametric static meshes with built-in Sculta and previews and imports them in Unreal. Use when the user asks to model hard-surface props, doors, grilles or modular architecture, or says 做一个机械零件、建模、给格栅开孔、把之前的门加宽、免安装建模、预览模型、把 Sculta 模型导入 UE. Do not use for editing arbitrary existing Unreal meshes, sculpting, rigging, animation, image-to-3D services or explicitly requested Blender work.
---

# Sculta 本地参数化建模

## Quick Start

在助手检索 `sculta_model` 和 `ue_import_sculta`。盒子已带独立引擎，无须安装程序、接入 MCP 或付费生成模型。先看用户要的是预览、导入，还是要放进关卡。

## Workflow

1. 确认比例、功能、孔洞、结构和材质。新模型用简短唯一英文名，例如 SM_Grille。已有模型先用 action=list 查名，再用 action=read 读最新 code、pivot、revision。若用户先离线做了模型，连接工程后可用 local=true 找到文档目录中的模型。
2. 用 action=build 传 name 和完整 code。新建 base_revision=0，修改时传上次读到的 revision，保留未要求改动的部分和材质名。版本冲突时重新读，不覆盖别人的修改。工程模型保存在 SourceArt/UnrealBox/Sculta。每次生成新版本，旧版预览仍可打开。
3. 查看返回的四视图和几何报告，核对尺寸、开孔和零件连接。助手会自动显示可旋转 GLB，不要另开查看器。尺寸、结构和材质符合要求就结束建模。用户只要预览就停在这里。
4. 要导入或更新时，将刚验过的 name、revision、local 原样交给 `ue_import_sculta`。只使用回执中的 asset_path。保留同名槽的 UE 材质覆盖，检查 removed_slots。用户要摆放时使用现有 Actor 工具，更新已摆放的模型不要重复生成 Actor。核对碰撞与位置。用户要看关卡中的效果时用 ue_focus_viewport 对准已放置的 Actor，再用 ue_screenshot 检查画面。碰撞不合适时用 mesh_optimize 等专用工具处理。
5. 用户指定 Blender 或要对已有的非 Sculta 资产做 DCC 往返时，使用 blender-ue-pipeline。需要图生 3D 或有机造型时走 ai-3d-asset-production。

## Constraints

使用 Sculta-Pipe，默认厘米，Z 向上，基本体默认居中。所有公开命名零件合并成一个静态网格，辅助几何名以 _ 开头。默认 pivot=base 为底面中心，门铰链等将原点建在铰接处并指定 pivot=origin。可动件分别建模。使用明确、唯一且稳定的英文材质名，最后 unwrap()。不要加载文件、请求外部路径或调用 shell。

尺寸以 read 返回的当前源文件为准。先读 units，再辨认参数含义，最后做一次单位换算。源文件为 `units("cm")` 时，box 的边长、坐标和 cyl 的半径全都已经是厘米。圆柱写作 `cyl(半径,高度,分段数)`，孔径等于第一个参数乘 2。例如 `cyl(1.5,12,32)` 切出的直径为 3 厘米，也就是 30 毫米。回答孔径时写出原始半径、单位和直径，不能按常见螺丝规格自行推断。没有核对的尺寸不要补写。

做通孔板时优先用单个实体。box 的参数依次为 X 宽、Y 深、Z 厚。沿 X 排列的长槽要把长边放在 Y 方向，X 槽宽必须小于中心间距，否则相邻孔会合并。刀具的 Z 高必须大于板厚。多色用同一实体上的面材质，先设整体再选面，避免堆叠薄片。下面是有 7 个长槽、4 个安装孔的示例，按用户要求调整参数。range 左闭右开。

```text
w = 100
d = 50
t = 6
mounts = [(-w/2+6,-d/2+6,0),(-w/2+6,d/2-6,0),(w/2-6,-d/2+6,0),(w/2-6,d/2-6,0)]
plate = box(w,d,t) | bevel("all",1,3)
  | cut(cyl(2,t+6,24),at=mounts)
  | cut([box(4,30,t+6,at=(i*10,0,0)) | bevel("vertical",1.8,5) for i in range(-3,4)])
  | mat("Steel",color=(0.25,0.33,0.4),metallic=0.75,roughness=0.35)
  | mat("Paint",color=(0.16,0.42,0.72),metallic=0.2,roughness=0.4,faces="top")
  | unwrap()
```

单块平板上独立贯穿孔的总数可用报告中的 g 核对。示例应为 g=11。g 偏小时先检查刀具间距、刀具高度及与边缘的距离。沿用成功的代码做最小修改。连续两次修正无进展时，停止试建，说明具体差距和已保存的版本，避免反复消耗用户额度。

常用操作有 add、cut、intersect、extrude2d、revolve、tube、move、rot、scale、mirror、array、smooth。用真实轮廓和扫掠生成连续结构。孔刀穿过板面，避免共面布尔。用独立零件表现真实接缝。

视口看平放的板件时，ue_focus_viewport 的 names 选中实例，direction="top"、region="whole" 可查看正面，用 distance 控制距离。优先用该工具和 ue_screenshot 取景，普通近景不需要执行 Python 脚本。

## Failure Handling

read 返回 rebuild=true 时，以磁盘上的 code 为准重新 build，旧预览不能作为验收证据。严格几何检查失败时按报错修改源，减小倒角或分解布尔操作，不降低校验标准。导入拒绝同名资产或未保存的改动时保留原件。UE 调用超时先核对目标工程和已有资产，不要直接重发。无连接时仍可建模和预览，明确告知尚未导入。
