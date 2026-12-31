---
name: ue-angelscript
description: Checks Hazelight Unreal AngelScript bindings and syntax before writing or debugging .as gameplay scripts. Use when the user asks about Unreal AngelScript, DefaultComponent, BlueprintOverride or says "用 AS 写个角色组件"、"查一下 AS 里 SpawnActor 的参数"、"这个 .as 脚本编不过". Do not use for native UE C++, Blueprint graph editing, ActionScript, or standalone AngelScript outside Unreal.
---

# Unreal AngelScript

## 先判断工程和问题

语法问题可以直接参考下方示例和 [Hazelight 官方文档](https://angelscript.hazelight.se/)。
要核实当前工程的绑定或参数，用 `angelscript_query` 查询编辑器。不要把 C++ 头文件直接当成 .as 接口。
用户要改脚本时，先找目标工程 `Script/` 下同类的 `.as` 文件，读一下模块、命名与事件写法。
只有「AS」缩写且上下文无法确定方言时，先确认是否指 Hazelight Unreal AngelScript。

## 实时 API 查询

查询工具只读，通过本机 `127.0.0.1:27099` 连接 Hazelight AngelScript 调试服务。每行是一次工具调用。

| 目的 | 参数 |
|---|---|
| 检查连接并刷新数据 | `{"action":"status"}` |
| 确认类型和直接成员数量 | `{"action":"type","query":"AActor"}` |
| 查同名命名空间的函数 | `{"action":"members","query":"FLinearColor","filter":"MakeFromHex"}` |
| 查全局函数签名 | `{"action":"members","query":"Global","filter":"SpawnActor"}` |
| 包含继承成员 | `{"action":"members","query":"ACharacter","filter":"Location","inherited":true}` |
| 查父类链 | `{"action":"hierarchy","query":"ACharacter"}` |

- 类型名区分大小写。members 必须提供 filter，按签名片段筛选，再用 owner 和 signature 区分重载和父类成员。
- `ownerKind` 区分类型、同名命名空间和全局成员（`type`、`namespace`、`global`）。类型的 `memberCount` 只计直接成员。
  `inherited` 只沿 `inherits` 查父类成员，不继承命名空间函数。`supertype` 仅用于判断类型关系。
- `callable=false` 不可直接调用，`protected` 限制访问，`defaultsonly` 仅限默认值初始化。
  有 `outputTypeIndex` 时，结合该下标的实参判断返回类型（从 0 开始），不要只看签名。
- `outcome=type_not_found` 表示未查到类型，`outcome=no_match` 表示本次筛选无匹配。
  `outcome=incomplete_hierarchy` 表示继承链不完整，可能只有部分结果，缺失的父类名见 `missingType`。
  自定义 `.as` 类可能不在 TypeDB 中，应改查工程 `Script/` 下的源码。
- 返回 truncated 时缩小关键词，或提高 limit（最多 30）。继承链中 missing 表示该父类资料缺失。
- 首次加载可能需要几十秒，缓存最多 15 秒。切换工程或修改绑定后用 status 刷新。
  协议不提供工程身份，多个编辑器运行时需核对端口归属。
- 无法连接时，说明当前绑定未核实。可以查工程已有调用，不能把未连接或无匹配当成接口不存在。
  触发和异常用例见 `references/trigger-examples.md`。

## 写脚本与验证

1. 先用 `read_local_file` 阅读，再用 `grep_local_files` 搜索已有用法。修改共享类型、属性或事件前，
   也要查脚本调用者和引用它的蓝图。只对用户指定的范围做最小修改。
2. UObject 引用使用点号访问。默认组件用 `UPROPERTY(DefaultComponent)`；
   `Attach` 指向脚本组件属性名。覆盖父类蓝图事件时，核对 `UFUNCTION(BlueprintOverride)` 和实际签名。
   例如，一个由脚本创建根组件、启动时打印标记的 Actor 可以写成：

   ```angelscript
   class ABeaconProbe : AActor
   {
       UPROPERTY(DefaultComponent, RootComponent)
       USceneComponent Anchor;

       UFUNCTION(BlueprintOverride)
       void BeginPlay()
       {
           Print("Beacon ready");
       }
   }
   ```

3. 查询工具只读，不能触发编译或确认编译结果。改动后核对编辑器的新诊断，复查共享成员的调用方。
   行为改动用 `ue_playtest` 在有目标实例的关卡验证，示例应在实例启动时打印标记。
   只查 API 无需启动 PIE。拿不到编译或行为证据时说明验证缺口。
