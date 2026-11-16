# WorkLite module Skills

Each module file owns its script bodies, tool descriptions, input schemas and rule-topic selection. `index.ts` builds one package per module. The reserved directory names live in `WORKLITE_MODULE_SKILL_NAMES` in `@worklite/contracts`.

| Module | Package |
| --- | --- |
| Agent configuration, execution and authorization | `worklite-agents` |
| Local file/image artifacts | `worklite-artifacts` |
| Workspace snapshot and bounded platform reads | `worklite-workspace` |
| Shared Skills | `worklite-skills` |
| MCP configuration | `worklite-mcp-servers` |
| Model providers | `worklite-providers` |
| Chat configuration, conversations and delivery | `worklite-chat` |
| Local projects and aliases | `worklite-projects` |
| Historical project tasks | `worklite-tasks` |
| Gateway usage, logs and recovery | `worklite-diagnostics` |
| WeChat drafts and illustrations | `worklite-publishing` |
| Upgrades | `worklite-deployment` |
| Appearance and navigation | `worklite-settings` |
| Durable memories | `worklite-memory` |
| Host command runtime and legacy page reader | `worklite-terminal` |

`moduleFiles` generates `SKILL.md`, `scripts/tools.json` and `references/chat-rules/<topic>.md`. Rules retain their existing topic keys and source registry (`../chat-rules.ts`). Each package contains its own `scripts/lib.mjs`, so captured script execution does not depend on another installed package. Runtime entries remain non-script manifest keys; `inspect_agents` and `run_agent` remain native runtime handlers reached through `agent_skill`.

## Installation and loading

`scripts/upgrade-runner.mjs` builds and starts the API; it does not directly write the Skills. API workspace reconciliation (`WorkspaceResourcesService.syncLocalSkills` → `ensurePlatformSkillPackage`) writes/updates the packages under `WORKLITE_PLATFORM_SKILLS_DIR`, defaulting to `~/.worklite/skills`. Resource reads and Agent execution acceptance trigger reconciliation. Do not hand-edit this generated directory.

The scanner already supports multiple packages in both the user and platform roots. Reconciliation preserves the protected platform copies even if user-root packages have the same names. Chat automatically captures all protected module packages by value, reads each package's tool manifest and combines their rule references. `agent_skill` and `discover_tools` keep their existing schemas, operation names, discovery groups and results. Rules stay lazy; module instructions are not eagerly injected into the system prompt. Protected modules remain outside the user-selectable shared Skills list.

## Compatibility

Modules are installed before the old `worklite-platform` directory is replaced with an inert `SKILL.md` marker. The marker preserves existing ID aliases without retaining aggregate scripts or manifests. Immutable historical snapshots, including `sk_worklite_platform`, continue using their captured files. Missing roots preserve cached packages; deletion audit markers are respected. `platformSkillPackageFiles()` remains an in-memory compatibility export for existing consumers and regression fixtures; installation uses `platformSkillPackages()` exclusively.

The regression suite checks original tool-contract and script-content hashes, unique ownership, all rule paths, migration/idempotence, protected-root collisions, automatic capture, mixed-module discovery, Agent operation execution and the legacy snapshot path. When intentionally changing a contract, update the compatibility hash with the reviewed change.
