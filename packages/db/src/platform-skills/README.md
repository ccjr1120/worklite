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
| Host command runtime | `worklite-terminal` |

`moduleFiles` generates `SKILL.md`, `scripts/tools.json` and `references/chat-rules/<topic>.md`. Rules retain their existing topic keys and source registry (`../chat-rules.ts`). Each package contains its own `scripts/lib.mjs`, so captured script execution does not depend on another installed package. Runtime entries remain non-script manifest keys; `inspect_agents` and `run_agent` remain native runtime handlers reached through `agent_skill`.

## Installation and loading

`scripts/upgrade-runner.mjs` builds and starts the API; it does not directly write the Skills. API workspace reconciliation (`WorkspaceResourcesService.syncLocalSkills` → `ensurePlatformSkillPackage`) writes/updates the packages under `WORKLITE_PLATFORM_SKILLS_DIR`, defaulting to `~/.worklite/skills`. Resource reads and Agent execution acceptance trigger reconciliation. Do not hand-edit this generated directory.

The scanner already supports multiple packages in both the user and platform roots. Reconciliation preserves the protected platform copies even if user-root packages have the same names. Chat automatically captures all protected module packages by value, reads each package's tool manifest and combines their rule references. Each protected platform script is a named Chat Skill. Chat supplies Skill names and short descriptions in the Skill tools’ input definitions. `platform_skill` reads a single Skill contract by name or executes it with its original validated arguments. Agent operations use `agent_skill`. Use `read_skill` with an exact assigned workspace Skill ID to read its instructions. Agent operation rules and workspace Skill instructions are loaded on demand. Protected modules remain outside the user-selectable shared Skills list.

## Regression checks

The regression suite checks original tool-contract and script-content hashes, unique ownership, all rule paths, idempotence, protected-root collisions, automatic capture, mixed-module discovery and Agent operation execution. When intentionally changing a contract, update the hash with the reviewed change.
