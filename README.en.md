<p align="center">
  <img src="build/icon.png" width="96" alt="UE Box">
</p>

<h1 align="center">UE Box</h1>

<p align="center">
  <b>Open-source AI agent that operates the Unreal Editor directly</b>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="Unreal Engine" src="https://img.shields.io/badge/Unreal%20Engine-5.0%20~%205.9-0e1128">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%2F%20Linux%20from%20source-6b7280">
  <img alt="Built with" src="https://img.shields.io/badge/Electron%20%2B%20Vue%203%20%2B%20TypeScript-42b883">
</p>

<p align="center">
  <a href="https://uebox.ai/en">Website</a> ·
  <a href="https://github.com/ueboxai/uebox/releases">Download</a> ·
  <a href="https://uebox.ai/guide/">Manual (Chinese)</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="README.md">中文</a>
</p>

<!-- TODO: replace the still below with a GIF under 10 seconds (give a goal → agent places Actors → the engine really changed), stored under website/public/shots/ -->

![A real exchange: the question, the tool calls, the answer starting](website/public/shots/ai-conversation.png)

---

## Features

- **100+ engine tools**: levels, Blueprints (incl. Animation Blueprints), materials (incl. Substrate), C++, assets, Data Tables, UMG, Sequencer, geometry, landscape, PCG
- **Compile and run checks**: fixes Blueprint / C++ compile errors; runs PIE and collects logs and screenshots; playtest bot drives input (experimental)
- **Verifiable changes**: every tool call visible; each round lists what was created / modified / deleted; one-click re-read of the engine to compare
- **Goal mode** `/goal`: checks the request item by item, keeps fixing until it passes
- **Team mode** `/team`: splits work across team members, each on its own model
- **27 built-in skills** + per-project error experience
- **80+ model providers**: Claude, GPT, DeepSeek, Ollama, LM Studio and more; ChatGPT Plus / Kimi membership sign-in
- **Approvals**: risky operations need confirmation; "always allow" per action
- **MCP / CLI**: for Codex, Claude Code, Cursor and scripts
- **Asset management**: projects, assets, Blueprint and material libraries, 3D viewer, notebooks — usable without the engine

Full capabilities and limits: [Capabilities](https://uebox.ai/guide/capabilities) (Chinese)

|                                                                   |                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------- |
| ![Tool call](website/public/shots/ai-tool-call.png)<br>Tool calls | ![Changes](website/public/shots/engine-changes.png)<br>Changes  |
| ![Review](website/public/shots/engine-review.png)<br>Review       | ![Projects](website/public/shots/home-projects.png)<br>Projects |

## Quick start

1. Download and install from [Releases](https://github.com/ueboxai/uebox/releases) (Windows)
2. **Settings → Models → Add Provider**, enter an API key; set it under **Default models → Chat** (the model must support tool calling)
3. **Projects → Import Project**, pick a `.uproject`, click **Install** when asked about the UnrealAgentLink plugin, then click **Open Project**
4. **Sidebar → AI Chat**, ask "How many lights are in this level?" to check the connection

Docs (Chinese): [First run](https://uebox.ai/guide/first-run) · [Model setup](https://uebox.ai/guide/ai-setup) · [Connect Unreal](https://uebox.ai/guide/plugin) · [Troubleshooting](https://uebox.ai/guide/troubleshooting)

## External agents

**Quick start with Codex**　Right-click a project card and select **Develop with Codex**. Unreal Box checks the local plugin, launches or reuses the matching UE editor and opens a Codex desktop chat once the editor responds. Alternatively, use **Settings → MCP → Set up Codex**. Requires a Codex version with `codex plugin add`. Restart Codex once if it was running during setup. No token copying or second model configuration is needed.

**Start from Codex**　Open a folder containing a single `.uproject` and ask “Which actors are in this level?” The plugin wakes Unreal Box. Codex can call `ue_prepare_project` to open UE for live queries. Unregistered projects and plugin installation with automatic installation turned off require local confirmation. Read-only servers omit the launch tool. Use the project card to start UE in that case. The launcher respects disabled services and project plugin opt-outs and never substitutes another project.

**Work on large levels in the background**　Ask Codex to work silently and find standalone static meshes by distance. Unreal Box can start an offscreen editor or reuse an existing editor unchanged. For authorized replacements it places a Blueprint at each original transform, hides the originals and disables collision. This requires unlocked, unattached static mesh actors in the current editable level without external actor packages. Check task snapshots after saving.

**Start in an empty folder**　After one-click Codex setup, open an empty local folder and ask “Use Unreal Box to create a third-person game. Collect five coins to open a gate, then walk to the finish to win. Play it yourself and check whether the gate blocks early entry.” The desktop app uses a local UE template, registers the project, adds the connection plugin and binds the current conversation. It selects the newest engine with the template unless you specify a version. Blueprint needs no compiler. C++ needs a compatible toolchain. On Windows, the first launch builds a new C++ editor target. Only an empty folder or one containing just `.git` is eligible. Open existing projects directly.

**Verify a sequence**　Ask “Visit one pickup twice, approach the gate early, then collect the rest and walk through.” Codex can walk to exact object names, labels or unique tags in order in one play session. Observe exposed state on the player, game mode or a specific actor at departure, on arrival and after settling. Ambiguous targets, blocked routes or missing readings result in incomplete evidence. Protect direct source edits with version control.

**From UE to Codex**　Right-click an actor, a Blueprint or material graph node, a material or instance in the Content Browser, or an error in Blueprint Compiler Results (UE 5.3+). Select **Send to Codex**. The desktop app opens a new chat in the project folder. Add your request to the draft and send it. Keep the UE project open. Changing the selection won't affect the snapshot. The current editor session retains the last 32 snapshots of up to 50 items each.

**Explore the level**　Ask “Start at spawn, find and try interactable objects, and show me what you couldn't reach.” Codex navigates the loaded level using player movement input, tries E by default and records inputs and observed changes. Specify a name, class, tag, interaction key or movement only. A run lasts up to 60 seconds and tries up to 24 candidates by default. Investigate blocked routes and unchanged objects. Discovery alone cannot certify the entire level or gameplay.

**Package a playtest build**　Ask “Build a Windows playtest version, verify startup and give me the ZIP.” Unreal Box builds Win64 Development for a locally registered project with the matching UE build tools installed. The editor can stay closed. Unsaved edits block packaging. Work continues in Unreal Box, so a new chat can check progress. Find the ZIP, executable, logs, checksum and instructions under `Saved/UEBoxBuilds`. Share the whole ZIP and extract it before launching. The launch check verifies loading the default game map. Test gameplay separately. All output stays local.

**Reuse local assets**　Ask “Place a sample door here using my library.” Codex can search the project and local libraries using your existing cross-library setting. It skips network libraries. Imports use the active library and check the project, version, dependencies and existing files. Identical packages are reusable. Conflicts stop the import. Common mesh, image and audio sources and `.uasset` files with their original `/Game` paths are supported. Check the actual UE results and task file list.

**Automatic regression**　Ask “Verify the door stays shut at a distance and opens 90 degrees with E up close.” Passing interaction scenarios with explicit expectations after a save in the same task can be retained locally, up to 24 cases. Later related saves can replay up to three on the same clean map without changing levels or capturing images. Check the results and remaining cases. Ask to save without testing to skip a run or ask to forget an obsolete case.

**Continue a long task**　Ask “Finish the first stage and leave a checkpoint.” After restarting, ask “Continue” in the same project. Codex can recover the goal, next step and tool evidence. It checks for unsaved work, later changes and incomplete snapshots before attaching a new turn. Closing a checkpoint leaves files intact. For clients without turn metadata, saves during an open checkpoint stay grouped.

**Undo a Codex task**　In the original workspace, ask “Which files did the last task change, and can I safely roll it back?” Review the list and say “Roll back that task.” Unreal Box keeps local originals across restarts. Blueprint, material and level saves through the Codex plugin are grouped by turn. Clients without turn metadata group calls by connection until each successful `ue_save`. Restoring removes task-created files and closes and reconnects an open editor. Unsaved work, subsequent edits to a tracked file or an incomplete snapshot block the whole restore. Synchronous Unreal Python edits through the plugin share the current task. Only files recorded by engine save hooks are covered for scripts. Check `ue_task_history` for the exact files. Coverage excludes unsaved edits, direct file writes, external scripts, asset moves and deletions.

**Let Codex play and fix a feature**　Ask “Play the level, fix the interactive doors and retest distant and locked doors.” Codex can use `ue_playtest` with `scenario` to approach targets, press keys, inspect runtime components and review permitted screenshots. No additional judge model or test script is required. `ue_diagnostics` compares editor log messages with the baseline for the current turn. For inspection only, ask Codex to play without editing.

**Resume in a new chat**　In the same project ask “Which doors did you change last time and how did you test them?” Codex can read project defaults, asset name hints and recent local task records with UE closed. Ask it to remember a convention such as a 200 cm interaction radius, correct it or forget it. Memory lives under `ProjectMemory` in the app’s local user data, isolated by project path. It holds up to 32 conventions and the latest 24 tasks with 48 events per task. It does not automatically save chat transcripts. Recheck historical results in the current project.

**Review the result**　Ask “Show me the before and after, then take me to the object you changed.” Codex can generate a local Markdown report with recorded files, compile and play results, current restore conflicts and verified original screenshots. Disabled, missing or replaced captures are omitted. Navigation supports current level actors, saved Blueprints and materials and their nodes. Right-click a selection in UE for Codex actions to explain, fix, suggest optimizations, extend or playtest. Review the draft before sending.

**Review and restore Blueprint edits**　Ask “Which nodes, wires and defaults changed?” or “Revert the last edit to BP_Door.” The current UE session automatically keeps the last 32 tool edits to existing Blueprints. `blueprint_changes` shows the latest diff by default and accepts a package path or change ID. `blueprint_restore_change` requires an isolated transaction at the top of the stack and a matching live state. It verifies the result. Compile, test and save as needed. Closing the editor clears the records.

| Method | Use                                            | Default   | Docs                              |
| ------ | ---------------------------------------------- | --------- | --------------------------------- |
| MCP    | Codex / Claude Code / Cursor call engine tools | Writable  | [MCP](https://uebox.ai/guide/mcp) |
| CLI    | Scripts, CI: `uebox tools call` / `uebox ask`  | Read-only | [CLI](packages/cli/README.md)     |

Local connections only, token required.

## Privacy

- No account, no servers of ours; keys encrypted locally, requests go straight to your provider
- By default only checks for updates; self-built packages without an update feed send nothing ([updateFeed.ts](src/main/services/updater/updateFeed.ts))
- With a local model, AI requests stay on your machine

## Platforms

|         | Installer         | Engine discovery         | Prebuilt plugin    |
| ------- | ----------------- | ------------------------ | ------------------ |
| Windows | ✅                | ✅                       | ✅                 |
| macOS   | Build from source | ✅ common paths + manual | Validation pending |
| Linux   | Build from source | Not supported yet        | —                  |

UE 5.0–5.9. Windows is the primary platform. Plugin source: [`plugin/UnrealAgentLink`](plugin/UnrealAgentLink) ([MIT](plugin/UnrealAgentLink/LICENSE)).

## Development

```bash
pnpm install
pnpm dev
pnpm verify:changed   # before commit, checks only your changes (~30 s)
pnpm verify           # full gate, CI runs it after push / PR
```

- Developing with an AI coding assistant: read [AGENTS.md](AGENTS.md) first; guide: [Add a feature with AI](docs/contributing/vibe-coding.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · [Vertical slice](docs/contributing/vertical-slice.md) · [Testing](docs/contributing/testing.md)
- Packaging and releases: [packaging.md](docs/contributing/packaging.md)
- More: [`docs/`](docs/) · [UI design standards](docs/UI-Design-Standards.md) · [CHANGELOG](CHANGELOG.md) · [SECURITY](SECURITY.md) · [Third-party notices](THIRD-PARTY-NOTICES.md)

## License

App [Apache-2.0](LICENSE) · Plugin [MIT](plugin/UnrealAgentLink/LICENSE)

Unreal Engine is a trademark of Epic Games, Inc. This project is not affiliated with Epic Games.
