# Unreal Canvas 模型接入调研（2026-12-11）

对象：UE 5.9 自带的 Unreal Canvas（Experimental），本机 `I:\UE_5.9`，Canvas 服务端版本 1.1.0（`merlin-release.json`，2026-11-25）。
方法：只读引擎源码、配置、随引擎发的服务端压缩包里的 JSON 和程序内嵌的帮助文档文本；没有运行 Canvas，没有下载任何东西。

## 一、结论

**能不能用 OpenAI 兼容中转站：部分能。**

- **没有「填个 Base URL 就行」的开关。** Canvas 内置的模型来源是写死的几家：Scenario、fal.ai、Luma、Luma Agents、World Labs、Anthropic（只管文字和 Canvas 自己的助手）、本机 ComfyUI。GPT Image、Gemini 生图这些是经 Scenario 或 fal.ai 转的，没有直连 OpenAI / Google 的入口。
- **但 Canvas 允许用户和第三方用 JSON 自己定义模型来源**，写清楚地址、鉴权头、请求体、结果在响应里的位置即可，不用写代码。鉴权支持 `Authorization: Bearer`，所以 OpenAI 兼容接口能接：
  - 文生图：`POST /v1/images/generations`（JSON）→ 从 `data.0.b64_json` 取图，能接。
  - 文字（LLM 卡片）：`POST /v1/chat/completions` → 取 `choices.0.message.content`，能接，看图也行（图片以 data URL 放进 content 数组）。
  - 视频、3D：只要中转站是「提交任务 → 轮询 → 拿下载地址」这种形态，就能接（`rest-poll`）。
- **接不上或要绕的地方：**
  1. 请求体只能是 JSON 或表单（`encoding`: `json` / `form`），**不支持 multipart**。OpenAI 原版的图生图 `/v1/images/edits` 是 multipart，接不上；参考图只能以 data URL / base64 写进 JSON，或先走一个上传接口拿到地址。中转站得提供「JSON 里带参考图」的接口。
  2. 一个模型定义要么是同步（`rest-sync`），要么是异步轮询（`rest-poll`），不能两种都接。Box Plan 生图「有时 200 直接给图、有时 202 给任务号」的行为得固定成一种。
  3. Canvas 自己的助手（工具栏里那个 agent）走的是 Anthropic Messages 协议，默认打 `api.anthropic.com`。普通用户自定义的来源**改不了**这条路由；只有「按插件身份加载」的扩展能改，而且只能指向 Anthropic 兼容接口，没有 OpenAI chat 版本。
  4. 用户的助手如果选 Claude Code 或 Codex，Canvas 只是在本机拉起这两个命令行，模型走这两个工具各自的登录和配置。中转站只要在 Claude Code / Codex 里配好就能用（推断，未实测，见第二节第 2 条）。

**用户具体要配什么（不靠我们出东西的话）：**

1. Canvas → Settings ▸ Models ▸ **Add model…** ▸ **Add custom model or route…** ▸ **Paste JSON**，依次贴 auth、provider、media-out、service 四份 JSON（示例见第三节）。
2. Settings ▸ Providers 里对应那行点 **Set up**，填中转站的 Key，**Save and check connection**。
3. 生图卡片的 Model 菜单里选这个模型。

对 UE 开发者来说这一套太重，指望用户自己贴 JSON 不现实。建议由我们出一个 Canvas 扩展（第四节）。

## 二、证据

### 1. 支持哪些模型来源（图、视频、3D）

内置定义在服务端压缩包里：`I:\UE_5.9\Engine\Plugins\Developer\UnrealCanvas\UnrealCanvasBridge\Binaries\unrealcanvas-server-windows-x64.zip` → `Scripts/schemas/builtin/`。

- `providers/`：`anthropic.json`（displayName "Claude"）、`comfyui.json`（"ComfyUI (local)"）、`fal.json`、`luma.json`、`luma-agents.json`、`scenario.json`、`local.json`。
- `auth/`：`anthropic`（`x-api-key`）、`fal-api`（`Authorization: Key …`）、`scenario-basic`（Basic，`id:secret`）、`epic-luma-bearer`、`luma-agents-bearer`、`worldlabs-apikey`（`WLT-Api-Key`）、`figma`、`none`。
- `services/` 里 105 个模型路由，前缀只有 `fal-*`、`scenario-*`、`luma-*`、`luma-agents-*`、`worldlabs-*`、`da3-depth`（本机深度模型）。
  - 生图：Gemini 2.5/3/3.1 Image（fal、Scenario）、GPT Image 1.5 / 2（仅 Scenario）、Seedream 5 Lite、Ideogram v3/v4、Grok Imagine、Wan 2.7、Luma Uni-1 等。
  - 视频：Seedance 2.0/2.5、Kling v3、Luma Ray 2/3.x、Grok Imagine Video、LTX 2.3、Vidu、Happy Horse 等。
  - 3D：Tripo P1/P2/v3.x、Meshy、Rodin / Hyper3D、Trellis 2、SAM 3D Objects、TripoSplat，以及绑骨、智能 UV。
- 每个路由的地址是写死的完整 URL，例如 `services/fal-nano-banana-pro.json` 的 `"url": "https://queue.fal.run/fal-ai/nano-banana-pro"`。内置的路由没有 Base URL 字段可改。
- fal 和 Scenario 的 provider 有 `sync` 段，可以在界面里浏览这两家的模型目录、把任意模型加进来，但请求仍发到这两家。

**有没有自定义地址：有，但是以「自定义 schema」的方式。** 程序内嵌的帮助页 `service-schema-authoring` 写明：

- 入口：Settings ▸ Models ▸ **Add model…** ▸ **Add custom model or route…**，可以 **Paste JSON**、**Import file**，或者 **Ask agent**（让助手照 API 文档写）。
- 一个来源最多六份 schema：`auth` → `provider` → `media`（上传）→ `media-out`（下载）→ `model` → `service`。
- `auth.scheme` 取值：`apiKey-header`（配 `headerName`、`headerValuePrefix`）、`bearer`、`basic`、`oauth2-authcode-pkce`、`none`。
- 传输方式：`rest-sync`（默认两分钟超时，可设 `timeoutMs`）、`rest-poll`、`rest-multipart-upload`（只用于上传文件这一步：先 initiate 再 PUT）、`url-and-fetch`、`inline-base64`、`local-worker`；另有 `comfyui`。
- 请求可带 `encoding`：`json` 或 `form`。没有 multipart 请求体。
- 输入图片可用 `"mediaRequirements": { "image": "data-url" }` 或 `"base64"` 直接塞进请求，不需要上传 schema。
- 文字模型：「A text binding runs single-shot (no streaming, no tool calls) on the ordinary `rest-sync` transport」，示例输出路径就是 `choices.0.message.content`。

**Key 存在哪：**

- Settings ▸ Providers 页面原文：「Credentials you save are stored in your OS keystore; .env and --keys-file values take precedence.」Windows 上就是凭据管理器。
- 环境变量 `MERLIN_SECRET_<credentialKey>` 也能提供 Key（如 `MERLIN_SECRET_scenario-api-key`），仅限内置和按插件身份加载的 profile；普通扩展的 Key 只能在 Settings 里填。
- 编辑器插件会读 `EditorPerProjectUserSettings` 里 `/Script/AnthropicService.AnthropicServiceSettings`、`/Script/ScenarioService.ScenarioServiceSettings`、`/Script/LumaService.LumaServiceSettings` 三节的 `APIKey`，写成项目 `Intermediate/MerlinKeys.json`，用 `--keys-file` 交给服务端（`UnrealCanvasBridgeModule.cpp` 的 `LaunchServer()`）。这三个 Service 插件在本机 5.9 里没有找到，所以这条路一般用不上，Key 基本都在 Canvas 自己的 Settings 里填。
- 用户自定义的 schema 存在 `%APPDATA%\com.epicgames.unrealcanvas\merlin-schemas\<kind>\<id>.json`；设置 `MERLIN_DATA_DIR` 可以改这个位置。

### 2. 「CLI agents」是什么

Canvas 的工具栏助手有两种后端，代码里只认 `provider === "claude"` 和 `provider === "codex"`：

- **Claude Code**：服务端在本机拉起 `claude`（找 `claude.exe` / `claude.cmd`），走 stream-json 控制协议（`control_request` / `control_response`），启动参数里能看到 `--replay-user-messages`、`--permission-mode`、`--permission-prompt-tool`、`--disallowedTools`、`--setting-sources`、`--append-system-prompt-file`。还会给它写一份 `.settings.json` 和 `.system-prompt.md`（系统提示开头是「You are the Unreal Canvas toolshelf agent…」）。
- **Codex**：拉起 `codex`（找 `codex.exe` / `codex.cmd`），走 app-server 的 JSON-RPC（`initialize`、`thread/*`、`config/read`、`mcpServer/oauth/login`），用 `-c mcp_servers.<名>.url=…` 一类覆盖项注入 MCP。
- 实现位置：服务端 Rust 源 `merlin-server\src\routes\local_agents.rs`（从二进制字符串看到的路径）。网页和服务端之间走 WebSocket `/ws/local-agents/{provider}`；Canvas 的工具以 MCP 暴露给 agent，地址是 `/api/local-agents/{token}/mcp`，另外挂上编辑器自己的 MCP（`mcp_servers.unreal_editor.url`）。
- 登录：没登录时提示「start claude and type /login」「run: codex login」，说明用的就是用户本机这两个工具已有的登录和配置。从 `.settings.json` 附近的字符串看，Canvas 会去读用户 Claude 设置里的 `env`、`apiKeyHelper`、`forceLoginMethod`、`model`、`availableModels` 等字段。由此推断，用户在 Claude Code 里配好的 `ANTHROPIC_BASE_URL`，或 Codex `config.toml` 里的 `model_providers.*.base_url`，到 Canvas 里应该也生效。**这一点没有实测，需要真机确认。**
- Codex 这边，Canvas 只把和自己、和 `unreal_editor` 地址重复的 MCP 关掉，用户其他的 MCP（包括虚幻盒子）看起来会保留。Claude Code 这边有 `allowedMcpServers` / `deniedMcpServers` 字样，具体保不保留没有看出来，同样要实测。
- 另一种助手是 Canvas 内置的「Claude」文字模型，走 `agentTransport: "anthropic-messages"`，地址来自 auth profile 的 `routes`（内置 `auth/anthropic.json` 是 `https://api.anthropic.com/v1/messages`）。meta-schema 原文：「Read from built-in and plugin profiles only; a profile that overrides one of those by id keeps its routes.」所以用户自定义的 schema 改不了它，只有插件级才能改。
- 编辑器原生 LLM 节点（`UnrealCanvasGraph\Source\UnrealCanvasClient\Private\UnrealCanvasLlmTransport.cpp`）把 `https://api.anthropic.com/v1/messages` 写死在 C++ 里。

### 3. 第三方能不能加模型来源

能，有三层，都不用改引擎：

1. **用户自定义 schema**：见上，存在 `%APPDATA%\com.epicgames.unrealcanvas\merlin-schemas\`。
2. **扩展（extension）**：一个文件夹，`extension.json` 加上 `schemas/{auth,providers,media,media-out,models,services}/*.json`，不用写代码。内嵌帮助页 `extension-developer-guide` 第一个例子「Models reached with an API key」就是一个图像模型加一个视频模型，用户填一次 Key。规则：
   - 所有 `id` 和 `credentialKey` 都要以扩展 id 加点开头（如 `acme.cloud-models.key`）。
   - 公网地址直接写；本机或局域网地址必须在 `extension.json` 的 `networking.localAddresses` 里声明成槽位（`{{address.<id>}}`），用户在扩展那一行点批准后才会发请求。
   - `"schemas": { "loadAs": "plugin" }` 可以解除这些限制（改内置路由、用别家的 Key、读环境变量当 Key、改 `routes`），代价是用户要单独点 **Allow model definitions**，界面会把权限逐条列给用户看。
   - 最低版本写 `"unrealcanvas": ">=0.24.0"`。
3. **分发渠道**：
   - Settings ▸ Extensions：**Create your own extension**（草稿），或从目录（catalog）安装。
   - 目录格式：一个文件夹或 https 地址，下面有 `index.json` 和 `<id>/<id>-<version>.zip`。
   - 项目设置：Project Settings ▸ Plugins ▸ Unreal Canvas Bridge ▸ **Extension Catalog**，对应 `Config/DefaultEditor.ini` 里 `[/Script/UnrealCanvasBridge.UnrealCanvasProjectSettings]` 的 `ExtensionCatalog=`。启动时以 `--plugins-catalog` 传给服务端。头文件注释：「extensions it marks to install by default install when the server starts, without asking (only those that run no code)」。
   - 环境变量和文件：`MERLIN_PLUGINS_CATALOG`、`MERLIN_PLUGINS_ROOTS`，或服务端旁边放一个 `merlin-catalogs.json`。
   - 项目级 schema：`<项目>/Config/UnrealCanvas/<Target>/project.json`，由 `ProjectTarget` 设置指定，以 `--project-config` 传入。
   - 写卡片 UI 用的 TypeScript API 是 `plugin-sdk/unreal-canvas-plugin-api-1.83.0.tgz`（包名 `@merlin/plugin-api`）。光接模型用不到它。它从 8 月到 11 月改了 83 版，变化很快。
- 和 MCP 的关系：Canvas 自己是 MCP 服务方（给 agent 用），也会连编辑器的 MCP。**不能**通过 MCP 给 Canvas 加一个生成模型来源；加模型只能走 schema 或扩展。

### 4. 独立 App 和下载

- 独立 App **不用下载**，随引擎发：`I:\UE_5.9\Engine\Binaries\Win64\UnrealCanvasApp.exe`，源码 `Engine\Source\Programs\UnrealCanvasApp\`（README：「the editor engine with UnrealCanvasBridge's panel as the whole window」）。
- 服务端也随引擎发：`UnrealCanvasBridge\Binaries\unrealcanvas-server-windows-x64.zip`，由 `unrealcanvas-bootstrap.py` 解压到 `%LOCALAPPDATA%\UnrealCanvas\Builds\`。本机这个目录还不存在。
- 更新来源（只记地址，未访问）：`https://raw.githubusercontent.com/EpicGames/UnrealCanvas/main`（`UnrealCanvasExternalNames.h` 的 `PublicReleaseStoreUrl`，读其中的 `index.json`）。设置注释说新版本只是列出来，用户接受后才下载；非内部引擎不能改成别的地址。
- 可选的本地模型按 `merlin-release.json` 从 `huggingface.co`（SAM 2.1、Depth Anything 3 权重）和 `github.com`（Depth Anything 3 代码）下载，都有 sha256 校验。
- Release notes 原文只有一句相关：「Unreal Canvas uses a developer's own model provider keys and CLI agents.」，外加「generation does not route through Epic services」。官方 Overview 页抓下来没有正文。

## 三、示例：OpenAI 兼容中转站文生图（用户自贴版）

以下四份依次贴进 **Add custom model or route… ▸ Paste JSON**。`https://relay.example.com` 换成实际地址，`model` 换成中转站里的模型名。

```json
{ "kind": "auth", "id": "my-relay-key", "scheme": "bearer",
  "credentialKey": "my-relay-key", "label": "中转站 Key",
  "probe": { "url": "https://relay.example.com/v1/models", "method": "GET" } }
```
```json
{ "kind": "provider", "id": "my-relay", "displayName": "中转站", "defaultAuth": "my-relay-key" }
```
```json
{ "kind": "media-out", "id": "my-relay-inline", "auth": "my-relay-key",
  "consumes": "inline-base64:my-relay", "produces": "image",
  "transport": { "kind": "inline-base64" }, "version": 1 }
```
```json
{ "kind": "service", "id": "my-relay-image", "label": "GPT Image（中转站）",
  "category": "image-generator", "capabilities": ["txt2img"], "maxImageSlots": 0,
  "auth": "my-relay-key", "provider": "my-relay",
  "outputMediaRequirements": { "image": "inline-base64:my-relay" },
  "transport": { "kind": "rest-sync", "timeoutMs": 300000,
    "request": { "url": "https://relay.example.com/v1/images/generations", "method": "POST",
      "headers": { "Content-Type": "application/json" },
      "body": { "model": "gpt-image-2", "prompt": "{{params.prompt}}", "n": 1 } },
    "outputs": { "image": "data.0.b64_json" } },
  "version": 1 }
```

字段名都取自内嵌文档的例子，但这一套**没有在 Canvas 里跑过**。另外，文档说未知字段会让整份文件不加载，所以贴之前应该先用 `get_service_meta_schema` 核对一遍。

## 四、虚幻盒子可以做什么

按投入从小到大排：

1. **出一个 Canvas 扩展「虚幻盒子」（推荐先做这个）。** 用户装一次就能在 Model 菜单里看到盒子的生图、视频、3D 模型，不用贴 JSON。
   - **Key 不交给 Canvas。** 盒子在本机开一个回环代理（127.0.0.1），扩展用 `networking.localAddresses` 声明这个地址，`auth` 用 `none`；鉴权、设备授权、额度提示都由盒子处理。用户只需在 Canvas 里批准一次本机地址，不用找 Key、不用填 Key。这符合「证书、令牌不能甩给用户」的要求。代价是盒子必须开着；没开时 Canvas 只会报连不上，错误文案得由代理一侧尽量写清楚。
   - Box Plan 的 `/tasks`（视频、3D）本来就是「提交 → 轮询 → 能力链接下载」，正好对应 `rest-poll` 加 `url-and-fetch`（`signedUrl: true`，下载不带 Key）。生图的 200/202 两种返回，由代理统一成一种。
   - 图生图由代理接收 JSON 里的 data URL，再转成网关要的 multipart，绕开 Canvas 不支持 multipart 的限制。
   - 分发：盒子把扩展放进 Canvas 的扩展目录，或者给出一个 https 目录地址让用户在 Settings ▸ Extensions 里添加。也可以由盒子往项目 `DefaultEditor.ini` 写 `ExtensionCatalog=`，这样启动时自动安装（前提是扩展不含代码）。写项目配置会改动用户工程，要先问用户。
2. **中转站用户**：同一个扩展再加一个「中转站」来源，`bearer` 加上用户自己的地址。不过扩展里的公网地址是写死的，地址各不相同，所以这条更适合「盒子把中转站请求也经本机代理转出去」，和第 1 条合并成一份扩展。
3. **助手侧**：写一页说明，让 Canvas 里选 Claude Code / Codex 的用户照着把中转站配进这两个工具。先真机验证第二节第 2 条的推断：Canvas 拉起的 Claude Code 是否沿用 `env.ANTHROPIC_BASE_URL`，用户的虚幻盒子 MCP 在 Canvas 会话里是否还在。
4. **不建议**做「按插件身份加载」去改内置 Claude 路由：用户要授权一大串权限，而且只能指向 Anthropic 兼容接口。

需要先想清楚的风险：

- Canvas 是 Experimental。扩展格式 0.24.0 才有，插件 API 三个月改了 83 版，跟进维护有持续成本。建议先做最小版本（一个生图、一个视频），真机跑通、看用户有没有需求，再补 3D 和文字模型。
- `NoRedist` 和「Epic Internal」分类只是插件元数据，不影响用户在 5.9 里启用 Canvas，但说明 Epic 自己也还在快速迭代。

## 附：关键文件

- `I:\UE_5.9\Engine\Plugins\Developer\UnrealCanvas\UnrealCanvasBridge\Source\UnrealCanvasBridge\Private\UnrealCanvasBridgeModule.cpp`（`LaunchServer`：Key 转交、`--plugins-catalog`、`--project-config`）
- `…\UnrealCanvasBridge\Source\UnrealCanvasBridge\Public\UnrealCanvasBridgeSettings.h`、`UnrealCanvasProjectSettings.h`（`ExtensionCatalog`、`ProjectTarget`、`BuildSource`）
- `…\UnrealCanvasGraph\Source\UnrealCanvasClient\Public\UnrealCanvasExternalNames.h`（发布地址、`MerlinKeys.json`、目录名）
- `…\UnrealCanvasGraph\Source\UnrealCanvasClient\Private\UnrealCanvasLlmTransport.cpp`（Anthropic 地址写死）
- `…\UnrealCanvasBridge\Binaries\merlin-release.json`、`unrealcanvas-bootstrap.py`、`unrealcanvas-server-windows-x64.zip`（内含 `Scripts/schemas/builtin/`、`plugin-sdk/`）
- `I:\UE_5.9\Engine\Source\Programs\UnrealCanvasApp\README.md`
