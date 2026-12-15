# dsh-BMAD-Method

Brings [BMAD-Method](https://github.com/bmad-code-org/BMAD-METHOD) **7.x** skills and module switches into dsh. The plugin bundles a snapshot of skills from six upstream modules and generates the project-local `_bmad/` runtime with the official `setup.py` — no manual `npx bmad-method install` needed.

[简体中文](./README.md) | English

![dsh](https://img.shields.io/badge/dsh-0.2.x%20~%200.3.x-blue) ![license](https://img.shields.io/badge/license-MIT-green)

---

## What it is

In BMAD-Method 7.x every skill is a standalone directory (`SKILL.md` + scripts) and each module declares its skills in a `bmod.toml` record. This plugin:

- **Ships a snapshot**: `skills/` holds 39 callable skills (from `core-tools`, `method`, `toolsmith`, `tea`, `bmad-loop`, `creative`) plus 5 `bmod-*` metadata record folders that are not exposed as skills.
- **Bridges natively**: exposes the snapshot through dsh's SkillProvider without writing into `~/.dsh/skills`.
- **Keeps runtime project-local**: on first skill use or module listing it runs `skills/bmad/scripts/setup.py` (with local Python 3.11+ when present, otherwise via `uv`) to create `<workspace>/_bmad/`.
- **Toggles modules**: disabling a module hides its skills from the next turn onward; no files are deleted.
- **Supports updates**: `bmad_update` wraps the official v7 CLI (network needed). Skills actually used by dsh come from the bundled snapshot, so upgrade the plugin to refresh them.

> The 7.x layout differs from 6.x. The old global `~/.dsh/bmad-method` runtime, `bmad-home/`, and junction materialization are gone. Upgrading from 0.2.x: uninstall the old package first.

---

## Install

Requirements: dsh **0.2.x / 0.3.x** (`>=0.2.0-rc.1 <0.2.1 || >=0.2.1-rc.1 <0.2.2 || >=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`), Node `^22.19.0 || >=24`, and **uv or Python 3.11+** (for generating `_bmad/` and running BMAD's Python scripts; without them skills still list, but the body shows a hint). Restart dsh once after installing.

- **Marketplace**: Settings → Plugins → Market → search `BMAD` (author `ph1996-cn`) → Install → restart dsh.
- **Desktop from GitHub**: Settings → Plugins → Install from GitHub → `ph1996-cn/dsh-BMAD-Method` → restart.
- **CLI**:

```bash
dsh plugin --profile desktop add github:ph1996-cn/dsh-BMAD-Method
# or from npm
dsh plugin --profile desktop add dsh-bmad-method
```

`--profile` is the profile you use (`desktop` for desktop). npm package name is lowercase `dsh-bmad-method`; the UI shows `dsh-BMAD-Method`.

---

## After install

### Module switches

Settings → Plugins → dsh-BMAD-Method now shows only the module switch list (v7 user/language/output settings live in the project's `_bmad/config.toml`). You can also ask the model or call `bmad_module_toggle`.

| Module code | Skills | What it covers |
| --- | --- | --- |
| `core-tools` | 11 | Shared: brainstorming, deep recon, customization, review (always on, not toggleable) |
| `method` (alias `bmm`) | 13 | Main flow: analysis, PRD, architecture, stories, build, review, retrospective |
| `toolsmith` | 2 | Build skills / agents / modules with evals |
| `tea` | 9 | Test architecture: design, automation, NFR, traceability |
| `bmad-loop` (alias `loop`) | 3 | Unattended dev loop |
| `creative` (alias `cis`) | 1 | Creative director |
| `founder` | 0 | In the upstream registry but not bundled: shown as not installed and not toggleable |

- **39** callable skills, visible via `/bmad-` completion.
- Disabling a module removes its skills from the list; re-enabling restores them. **Nothing is deleted.**
- State lives only in the dsh profile `cordis.patch.yml` (`- id: bmad-module-<code>` + `disabled: true`); no second state file. Takes effect on the next turn without restarting dsh.
- Runtime `_bmad/` is created per workspace by the official `setup.py` with default answers the first time a BMAD skill is used or modules are listed (skipped if already present). Without `uv`, the skill body gets a note to run the same scripts through the bundled launcher `lib/bmad-python.mjs` instead of `uv run …`. On first actual script execution the launcher creates a reusable venv under `%LOCALAPPDATA%\dsh-bmad-method\python-env` on Windows (or `~/.cache/dsh-bmad-method/python-env` elsewhere; override with `DSH_BMAD_PYTHON_ENV`) and installs every third-party dependency declared in upstream PEP 723 headers (`jinja2` / `PyYAML` / `tiktoken`); PyPI or a configured pip mirror must be reachable. With `uv`, `uv run` prepares the environment itself.

---

## Tools

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `bmad_modules_list` | `projectRoot?` `registryPath?` | List modules, versions, bundled status, switch state; ensures workspace `_bmad/` exists |
| `bmad_module_toggle` | `module` `enabled` | Toggle a module in the profile patch only; accepts legacy codes/aliases |
| `bmad_update` | `modules?` `channel?` `dryRun?` | Build/invoke the official v7 CLI (install/update/status); `dryRun` runs nothing and deletes nothing |

Update: `dsh plugin --profile desktop update dsh-bmad-method`, then restart dsh. Uninstall leaves each workspace's generated `_bmad/` and `_bmad-output/` in place — they belong to your project. If upgrading from 0.2.x–0.3.x, the leftover `~/.dsh/bmad-method` can be removed manually after backing up any `custom/`.

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| No BMAD settings card | Plugin not loaded/disabled | Enable it in Settings → Plugins and restart dsh |
| No skills listed | Packaged `skills/` missing, or all modules disabled | Check the profile patch; reinstall the plugin |
| `_bmad/` not generated | No Python 3.11+ or uv on this machine | Install one (`setup.py` itself only needs the standard library); the skill body still loads with a hint |
| Module shows not installed | `founder` is not bundled | Expected; not toggleable |
| Toggle does nothing | Profile patch not found | The card footer explains; check `patchPath` / profile |
| Still old version after update | `add` does not update installed packages | Use `dsh plugin --profile desktop update dsh-bmad-method` |
| `uv run` fails | `uv` missing | Follow the prefix note and call `node <plugin>/lib/bmad-python.mjs <skill>/scripts/x.py`; the launcher provisions dependencies and reports pip/network errors if that fails |

---

## For maintainers

Layout: `index.js` (entry, tools, HTTP, provider registration), `client.js` (settings card), `lib/bmad.js` (registry, snapshot records, Python/uv detection, managed venv, `setup.py`, v7 CLI), `lib/bmad-python.mjs` (no-uv Python launcher), `lib/patch.js` (line-based patch edits with rollback), `lib/skills.js` (`BmadSkillProvider`), `lib/registry/bmad-modules.yaml` (offline fallback), `scripts/sync-bmad.mjs`, `test/`.

```bash
npm test                              # 11 tests (fake ctx, real setup.py in temp workspaces)
node scripts/sync-bmad.mjs            # check versions (0 = up to date, 10 = update available)
node scripts/sync-bmad.mjs --apply    # rebuild skills/ + registry, run npm test
node scripts/sync-bmad.mjs --publish  # rebuild + test + bump + commit + lightweight tag + push + npm publish
```

`--apply` runs the official skills CLI (`skills add <source> -s '*' -a claude-code -y`) in a throwaway temp directory for each module in `bmad-method`'s `modules.yaml` with a `source`, copies `.claude/skills` into the repo snapshot, and rolls back if tests fail. `--publish` is the only authorized automatic release path; normal changes are never committed/pushed/published.

Patch edits are line-based (comments preserved), written atomically and verified by reading back; failures return `write-failed` with the original untouched. `Config` keeps the legacy `userName/language/outputFolder` fields marked `.volatile()` — without any volatile field dsh drops the settings card entirely.

Release: bump version, commit, `git tag v<x.y.z>` (**lightweight tag, never `-a`**), push main + tag, then `npm publish --registry https://registry.npmjs.org/` (`--registry` is required because `~/.npmrc` defaults to a read-only mirror). Market matching relies on the tag SHA or the `repository` field; do not remove either.

---

## License

This repository's own code is MIT (see [LICENSE](./LICENSE)). Bundled upstream skill snapshots and registry copy belong to **BMad Code, LLC** and module authors under MIT; see [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md). Unofficial community project, not affiliated with or endorsed by BMad Code, LLC.
