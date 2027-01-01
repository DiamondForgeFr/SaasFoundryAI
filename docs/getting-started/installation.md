# Installation

## Start with your situation

SaaSFoundryAI supports three starting points. Choose the one that describes the files in front of you before running a command.

| Starting point                                                       | Safe entry                                                                       | What happens                                                                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A managed SaaSFoundryAI project already contains `.saasfoundry.json` | `sf status --agent-friendly --no-network`, then `sf update` or `sf agents`       | The existing manifest remains the source of truth. Updates and agent declarations are applied without recreating the project.   |
| An empty workspace or a new product                                  | `sf new`                                                                         | Choose the technical stack, AI harness, or both.                                                                                |
| An existing repository without a SaaSFoundryAI manifest              | Read it first, then choose `sf new --profile harness` or a fresh `full` scaffold | A project you keep receives the harness in place. A throwaway POC is preserved as reference before a clean scaffold is created. |

The detailed choices for each starting situation are below. First choose [interactive CLI or assistant-driven setup](/getting-started/setup-paths); the [Quick Start](/getting-started/quick-start) is
the shortest runnable example.

## Assistant-first setup

Open the repository in a coding assistant that can read files and run terminal commands, and ask:

> Help me set up SaaSFoundryAI in this repository. Inspect what is already here, recommend the right installation profile and coding-agent profiles, then ask before running the CLI.

The assistant should use the same CLI as the terminal path below. It can guide a non-interactive setup when it has the required capabilities; the harness is not tied to Claude Code. Select profiles
for the **coding tools** you use, not their models: GPT, DeepSeek, GLM and Kimi models can be used through a capable host without being `sf agents` profile IDs.

Claude Code additionally offers an optional user-scope bootstrap that installs `tool-saasfoundry` into its skill directory:

```bash
npx saasfoundryai-cli skill install --yes --force
```

Use `--project` to place that meta-skill in the repository for review and team sharing.

That **meta-skill installer** currently targets Claude Code. Codex, Gemini CLI, Kimi Code, Qwen Code and other capable assistants can still guide the CLI setup above; no Claude-specific skill is
required. Installing the assistant-facing meta-skill and configuring the project harness are separate operations.

## Prerequisites

- **Node.js 22 or newer** and **npm 10 or newer** to run the CLI and use the harness
- **Node.js 24.19.0** and **npm 11 or newer** for the generated SaaS stack (`stack` and `full` profiles), as pinned by its `.nvmrc` files
- **Git**
- **Docker**, when you choose Docker-managed database or storage services
- At least one coding-agent runtime if you want AI-assisted development

Generated projects use npm workspaces and a `package-lock.json`. yarn and pnpm are not validated against the generated dependency graph. `sf new` writes that lockfile from one shipped with the CLI and
tested with it, on both topologies, so the first install gets the dependency versions the release was validated with, not the newest ones published that day.

You can execute the CLI without a global install:

```bash
npx saasfoundryai-cli new
```

Or install it globally:

```bash
npm install -g saasfoundryai-cli
sf --version
```

## Try a release candidate

Before a public release, its release candidates (`X.Y.Z-N`) are published to npm under the `next` dist-tag. A plain `npm install` or `npx` never picks one: ask for `@next`.

```bash
npm install -D saasfoundryai-cli@next   # in a project
npm install -g saasfoundryai-cli@next   # or globally
sf --version
```

Then run `sf update` in the project, as for any release. When the public release is out, leave the channel with `@latest` and run `sf update` again. A project cannot go back to a public version older
than the one that last updated it. See [Follow release candidates](/guide/updating-projects#follow-release-candidates-the-next-channel) for what a candidate guarantees.

## Situation 1: an existing managed project

A managed project contains `.saasfoundry.json`. Inspect it before changing anything:

```bash
sf status --agent-friendly --no-network
sf agents list --json
```

Use `sf update` to refresh the installed SaaSFoundryAI files or add supported modules. Use `sf agents` to change coding-agent declarations:

```bash
# Personal to this checkout; tracked files stay unchanged
sf agents enable codex

# Shared through the repository as a reviewable diff
sf agents enable codex --scope shared

# Replace one scope's declaration with an exact non-empty set
sf agents replace claude-code codex --scope shared

# Refresh generated agent surfaces after a harness update
sf agents refresh
```

Local scope is the default and is private to the current checkout or worktree. Shared scope writes the declaration and generated surfaces that the team can review and commit. Enabling one profile does
not disable another profile.

## Situation 2: an empty workspace

Run the interactive flow:

```bash
sf new
```

The first decision is the installation profile:

| Profile   | Installs                                                                               | Choose it when                                                                      |
| --------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `full`    | Technical stack plus workflow, skills, SRS options and coding-agent instructions       | You are starting a product from scratch, or rebuilding a throwaway POC              |
| `harness` | The AI collaboration layer in the current repository                                   | You already have code you intend to keep                                            |
| `stack`   | The technical scaffold and core helper deposits, without workflow or SRS configuration | You deliberately want the technical base without the managed collaboration workflow |

For `full` and `harness`, select one or several registered coding-agent profiles. A scripted example is:

```bash
sf new --non-interactive \
  --profile full \
  --project-name my-saas \
  --structure monorepo \
  --agents claude-code,codex \
  --setup-repo local \
  --db-setup docker \
  --db-type postgresql \
  --email-service none \
  --s3-setup manual \
  --no-analytics
```

Omitting `--agents` keeps the historical Claude Code declaration. The completion screen reports the effective profiles and their instruction entrypoints without claiming that the runtimes were
installed or loaded them.

## Situation 3: an existing repository or POC

First decide whether the existing code remains the product.

### Keep and continue the existing repository

Install the harness in place:

```bash
cd existing-project
sf new --profile harness
```

This path creates no project directory and does not scaffold a replacement API, web app, database, storage or email module. It deposits the collaboration layer in the existing repository and writes a
minimal managed manifest.

If that managed harness project later needs a clean SaaSFoundry technical stack at non-conflicting paths, preview the additive promotion with:

```bash
sf update --target-profile full --dry-run --json
```

This does not merge or replace the external application's existing technical files. If the current code remains the product, keep the project on the harness path whenever the preview reports
conflicts.

### Rebuild from a throwaway POC

Let the `tool-saasfoundry` intake read the code first. Review its findings and move plan. Only after explicit approval does it place the existing experiment under `POC/` and create a clean `full`
project beside it. The old code remains available as reference; it is never silently deleted or overwritten.

Do not run a full scaffold inside a POC directory and do not move a repository that the user intends to keep.

## Choose coding-agent profiles

Profiles identify coding tools and their instruction-discovery surfaces. They do not select a model provider, model name, API credential or reasoning level.

The registered IDs are `claude-code`, `codex`, `kimi`, `gemini-cli`, `qwen-code`, and `generic`. See the single canonical [`sf agents` profile matrix](/cli/sf-agents#tool-profiles-and-model-providers)
for current evidence and limitations.

After installation:

```bash
sf agents list --json
sf agents doctor codex
sf status --agent-friendly --no-network
```

`list` reports shared, local and effective declarations. `doctor` inspects bounded static evidence. Neither command proves authentication, permissions, hooks, native skill activation or model
availability.

## Platforms

The project test suite exercises the CLI and generated shell workflows on macOS and Linux. Windows users should use WSL for the same environment. In V1, `sf update --target-profile full` explicitly
supports macOS, Linux, and WSL; it rejects native Windows before mutation because the profile-transition transaction requires directory durability guarantees not currently provided there. Other native
Windows commands may work, but `sf agents doctor --check-runtime` reports executable-extension lookup as `not-checked`; verify the chosen host directly instead of treating file presence as runtime
proof.

cmux is an optional macOS workspace. It is not required for SaaSFoundryAI or for any coding-agent profile.

## Documentation after installation

Run the bundled documentation locally, without relying on a hosted site:

```bash
sf docs
```

The generated project also contains its own `README.md`, harness documentation and agent entrypoints. Use the [First Project](/getting-started/first-project) tutorial for a complete walkthrough and
[Agent coexistence](/guide/agent-coexistence) for the stricter native-verification and handoff protocol.
