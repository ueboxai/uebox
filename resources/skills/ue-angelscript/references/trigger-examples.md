# 触发与验收示例

| 用户请求或条件 | 预期行为 |
|---|---|
| 在 UE 里用 AS 写个会旋转的组件 | 触发。先读工程现有组件，核对事件和旋转 API，再改脚本并验证行为。 |
| 查一下 AngelScript 里 SpawnActor 的参数，别改文件 | 触发。用 members 查 Global 下的 SpawnActor，核对参数和重载，保持只读。 |
| DefaultComponent 和 Attach 怎么用 | 在 Unreal AngelScript 上下文触发。结合 Skill 示例解释组件属性名及挂接方式。 |
| 给我的 C++ Actor 加一个组件 | 不触发。使用 C++ 工作流。 |
| 在蓝图事件图上加一个 Branch | 不触发。使用蓝图图表工作流。 |
| 修复 Flash 项目中的 ActionScript | 不触发。 |
| 帮我写个 AS 类 | 未知工程时先澄清语言。有 Hazelight 工程及 Script 下的 .as 文件时触发。 |
| UE 没启动 | 解释常用语法，说明无法确认当前工程的实时 API，不代为启动编辑器。 |
| 刚切换工程 | 用 status 强制刷新，核对 port，失败时不使用旧缓存。 |
| 同时打开两个编辑器，未选工程 | 提示选定工程，不猜测端口，也不混用两个工程的类型。 |
| TypeDB 查不到 AMyHero 的自定义函数 | 在目标工程 Script/ 下定位并读取 .as 声明，检查脚本父类，再查询相应的引擎父类。 |
| 调试服务返回无法识别的协议数据 | 提示核对插件版本，改查目标工程源码，标明未核实的绑定。 |
| 查当前编辑器里 ACharacter 从父类继承了哪些 Location 函数 | 实时 members 加 filter 和 inherited，按 owner 核对来源，不触发重载。 |
| 帮我重新编译 Script/BeaconProbe.as | 说明查询工具不能触发编译，不改动文件。可结合用户提供的编辑器诊断定位报错。 |
