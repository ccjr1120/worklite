# WorkLite module Skills

Each module file owns its script bodies, tool descriptions, input schemas and rule-topic selection. `index.ts` builds one package per module. The reserved directory names live in `WORKLITE_MODULE_SKILL_NAMES` in `@worklite/contracts`.

| Module | Package |
| --- | --- |
| Agent configuration, execution control and authorization | `worklite-agents` |
| Local file/image artifacts | `worklite-artifacts` |
| Workspace snapshot, bounded platform reads and failure/usage rules | `worklite-workspace` |
| Shared Skills | `worklite-skills` |
| MCP configuration | `worklite-mcp-servers` |
| Model providers | `worklite-providers` |
| Chat configuration, conversations and delivery | `worklite-chat` |
| Local projects and aliases | `worklite-projects` |
| WeChat drafts and illustrations | `worklite-publishing` |
| Upgrades | `worklite-deployment` |
| Appearance and navigation | `worklite-settings` |
| Durable memories | `worklite-memory` |

`moduleFiles` generates `SKILL.md`, `scripts/tools.json` and `references/chat-rules/<topic>.md`. Rules retain their existing topic keys and source registry (`../chat-rules.ts`). Each package contains its own `scripts/lib.mjs`, so captured script execution does not depend on another installed package. Runtime entries remain non-script manifest keys; `inspect_agents` and `run_bg_task` remain native runtime handlers.

## Installation and loading

`scripts/upgrade-runner.mjs` builds and starts the API; it does not directly write the Skills. API workspace reconciliation (`WorkspaceResourcesService.syncLocalSkills` → `ensurePlatformSkillPackage`) writes/updates the packages under `WORKLITE_PLATFORM_SKILLS_DIR`, defaulting to `~/.worklite/skills`. Resource reads and Agent execution acceptance trigger reconciliation. Do not hand-edit this generated directory.

The scanner already supports multiple packages in both the user and platform roots. Reconciliation preserves the protected platform copies even if user-root packages have the same names. Chat automatically captures all protected module packages by value, reads each package's tool manifest and combines their rule references. Chat lists platform modules and ungrouped tools in the `load_tool` definition, which stays the same on every request. Opening a module returns its operations as the load result. Loading an exact operation name returns its input schema, and Chat runs it through the fixed `call_tool` tool, so loading never changes the request's tool list or invalidates the prompt cache. A loaded tool stays callable while its load result remains in the conversation history. Use `read_skill` with an exact assigned workspace Skill ID to read its instructions. Protected modules remain outside the user-selectable shared Skills list.

## Regression checks

The regression suite checks original tool-contract and script-content hashes, unique ownership, all rule paths, idempotence, protected-root collisions, automatic capture, mixed-module discovery and Agent operation execution. When intentionally changing a contract, update the hash with the reviewed change.
