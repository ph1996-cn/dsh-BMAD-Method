# dsh-BMAD-Method

把 [BMAD-Method](https://github.com/bmad-code-org/BMAD-METHOD) **7.x** 的 skill 与模块开关装进 dsh。插件随包携带从上游 6 个模块拉取的 skill 快照，并通过官方 `setup.py` 按项目生成 `_bmad/` 运行时；不用自己跑 `npx bmad-method install`。

简体中文 | [English](./README.en.md)

![兼容 dsh](https://img.shields.io/badge/dsh-0.2.x%20~%200.3.x-blue) ![license](https://img.shields.io/badge/license-MIT-green)

---

## 这是什么

BMAD-Method 7.x 把工作拆成独立 skill（每个 skill 一个目录：`SKILL.md` + 脚本），模块归属由各模块的 `bmod.toml` 声明。本插件：

- **随包带快照**：`skills/` 有 39 个可调用 skill（来自 `core-tools` / `method` / `toolsmith` / `tea` / `bmad-loop` / `creative` 六个模块）和 5 个 `bmod-*` 记录目录（给安装器读的元数据，不作为 skill 暴露）
- **原生桥接**：通过 dsh 的 SkillProvider 直接暴露快照，不往 `~/.dsh/skills` 写文件
- **项目本地运行时**：首次调用 skill 或列模块时，在会话工作区调用官方 `skills/bmad/scripts/setup.py`（有本机 Python 3.11+ 直接用它，没有再用 uv），生成 `<工作区>/_bmad/` 配置与脚本副本
- **模块可开关**：关掉某个模块，它的 skill 下一轮就不再出现；文件一个都不删
- **支持更新**：`bmad_update` 调用官方 v7 CLI；但 dsh 里实际用的 skill 始终来自包内快照，更新 skill 靠升级插件

> 7.x 与 6.x 的目录/运行时结构不同。旧版本的 `~/.dsh/bmad-method` 全局运行时、`bmad-home/`、junction 铺装已全部移除；从 0.2.x–0.3.x 升级请先卸载旧包再装新版。

---

## 安装

### 前提

- dsh **0.2.x / 0.3.x**（`>=0.2.0-rc.1 <0.2.1 || >=0.2.1-rc.1 <0.2.2 || >=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`）
- Node `^22.19.0 || >=24`
- 本机有 **uv** 或 **Python 3.11+**（二选一，运行时生成 `_bmad/` 和跑 skill 里的 Python 脚本用；没有也能看到 skill，只是 `_bmad/` 不会生成，正文会给出提示）
- 首次装完要**重启一次 dsh**

### 方式一：插件市场（最省事）

1. **设置 → 插件 → 市场**
2. 搜 `BMAD`，认准作者 `ph1996-cn`
3. 点安装，然后**重启 dsh**

### 方式二：桌面版从 GitHub 装

1. **设置 → 插件**
2. 点 **从 GitHub 安装**（有的版本叫「添加插件」）
3. 填 `ph1996-cn/dsh-BMAD-Method`
4. 确认，等它下载完，然后**重启 dsh**

### 方式三：命令行

```bash
dsh plugin --profile desktop add github:ph1996-cn/dsh-BMAD-Method
# 或者从 npm 装（同一个包）
dsh plugin --profile desktop add dsh-bmad-method
```

`--profile` 填你实际在用的那个 —— 桌面版是 `desktop`。装完重启 dsh。npm 包名是 `dsh-bmad-method`（小写），界面显示名是 `dsh-BMAD-Method`。

---

## 装完之后

### 模块开关

**设置 → 插件 → dsh-BMAD-Method** 卡片里只有模块开关列表（v7 的用户名/语言/输出目录由项目自己的 `_bmad/config.toml` 管理，设置卡片不再提供输入框）。也可以直接对模型说关掉/打开某个模块，或调用 `bmad_module_toggle`。

| 模块 code | skill 数 | 内容 |
| --- | --- | --- |
| `core-tools` | 11 | 公共：头脑风暴、深度调研、定制、评审等（地基，不可停用） |
| `method`（别名 `bmm`） | 13 | 主力开发流程：分析、PRD、架构、建故事、构建、评审、回顾 |
| `toolsmith` | 2 | 造 skill / 代理 / 模块（含 evals） |
| `tea` | 9 | 测试架构：测试设计、自动化、NFR、可追溯矩阵 |
| `bmad-loop`（别名 `loop`） | 3 | 无人值守开发循环 |
| `creative`（别名 `cis`） | 1 | 创意总监 |
| `founder` | 0 | 上游注册表有，但未随快照携带：显示「未安装」，不可开关 |

- 共 **39 个**可调用 skill，`/bmad-` 补全可见
- 关掉某模块 → 它的 skill 从清单消失，重新打开即回来；**文件不删**
- 状态只写 dsh profile 的 `cordis.patch.yml`（`- id: bmad-module-<code>` + `disabled: true`），没有第二份状态表；**热生效，不用重启 dsh**（改插件代码本身才要重启）
- `core-tools` 是地基，关不掉（返回 `not-toggleable`）

### 运行时 `_bmad/`

7.x 是**项目本地**语义：每个用到 BMAD 的工作区各有一份 `_bmad/`（配置 + 脚本副本），产物默认写到 `_bmad-output/`。插件在你首次调用 bmad skill 或执行 `bmad_modules_list` 时，针对当前会话工作区调用官方 `setup.py` 按默认回答生成，已存在则跳过。

没有 `uv` 时，skill 正文开头会追加一条运行环境说明：上游写的 `uv run …` 改成用插件自带的 Python 启动器 `lib/bmad-python.mjs` 跑同一个脚本。启动器首次真正运行脚本时会在插件缓存目录（Windows `%LOCALAPPDATA%\dsh-bmad-method\python-env`，其他系统 `~/.cache/dsh-bmad-method/python-env`，可用 `DSH_BMAD_PYTHON_ENV` 覆盖）建一个独立 venv，安装上游 PEP 723 声明的全部第三方依赖（`jinja2` / `PyYAML` / `tiktoken`），之后直接复用；需要能访问 PyPI（或已配置的 pip 镜像）。有 `uv` 时上游 `uv run` 自己按 PEP 723 准备环境。

---

## 三个工具（模型也能主动调）

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `bmad_modules_list` | `projectRoot?` `registryPath?` | 列出模块、版本、是否随包携带、开关状态；顺带确保当前工作区的 `_bmad/` 存在 |
| `bmad_module_toggle` | `module` `enabled` | 开关一个模块（只写 profile 补丁，不装卸文件）；兼容旧 code/别名 |
| `bmad_update` | `modules?` `channel?` `dryRun?` | 组装/调用官方 v7 CLI（install / update / status）；`dryRun` 只返回命令，不执行不删目录 |

`bmad_update` 的 install/update 走官方 CLI（优先包内 `node_modules/bmad-method/bin/bmad-method.js`，否则 `npx -y bmad-method@latest`），从 GitHub 拉模块，需要网络。dsh 里生效的 skill 来自包内快照，升级插件才会更新。

---

## 更新

**更新插件 = 更新随包 skill 快照**：

```bash
dsh plugin --profile desktop update dsh-bmad-method
```

`--profile` 换成你实际在用的那个。更新完重启 dsh。`add` 不会更新已装包，只会报 `already-installed` 或在缺时装。

---

## 卸载

在插件页点「卸载」即可。插件不把运行时装进 `~/.dsh`；卸载后各工作区里已生成的 `<工作区>/_bmad/` 与 `_bmad-output/` 是你项目自己的文件，会留在原地（需要的话自行备份/删除）。

> 从 0.2.x–0.3.x 升级：旧版曾把运行时铺到 `~/.dsh/bmad-method`。确认不再需要后可手动清理：`Remove-Item -Recurse -Force "$env:USERPROFILE\.dsh\bmad-method"`（有 `custom/` 定制请先拷贝出来）。

---

## 兼容的 dsh 版本

| 项 | 值 |
| --- | --- |
| **dsh** | `>=0.2.0-rc.1 <0.2.1 \|\| >=0.2.1-rc.1 <0.2.2 \|\| >=0.2.2-rc.1 <0.3.0-0 \|\| >=0.3.0-rc.2 <0.4.0-0` |
| **Node** | `^22.19.0 \|\| >=24` |

`engines.dsh` 在 `package.json` 顶层与 `dsh.engines.dsh` 两处同值。预发布版本需要范围里存在同元组带预发布标签的比较符，所以 0.2.0/0.2.1/0.2.2/0.3.0 每段都显式列出。

只依赖 dsh 公开契约：`ctx.tools.register()`、`ctx.skills.registerProvider()`、`export const Config`（Schemastery）、`dsh.client` + `ctx.slots.inject()`、`ctx.webServer.register({ kind: 'prefix' })`。

---

## 出问题了

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| 插件页看不到 BMAD 卡片 | 插件没加载或被停用 | 确认 **设置 → 插件** 里启用，然后重启 dsh |
| skill 列不出来 | 包内 `skills/` 缺失或模块全被停用 | 确认补丁里没有对应 `disabled: true`；重装插件 |
| `_bmad/` 没生成 | 本机没有 Python 3.11+ 或 uv | 装其一（`setup.py` 本身只用标准库）；skill 正文开头会写明原因，正文本身仍可用 |
| 模块提示未安装 | `founder` 未随快照携带 | 正常现象，不可开关 |
| 开关点了没反应 | 找不到 profile 补丁 | 卡片底部会写原因；确认 `patchPath` 或插件挂在某个 profile 上 |
| 更新完还是旧版本 | `add` 不会更新已装包 | 用 `dsh plugin --profile desktop update dsh-bmad-method` |
| skill 里 `uv run` 报找不到 uv | 本机无 uv | 按正文开头的提示改用 `node <插件>/lib/bmad-python.mjs <skill>/scripts/x.py`（启动器会自动装依赖；装不上时看报错，确认能访问包源或改设 `DSH_BMAD_PYTHON_ENV`） |

---

## 给维护者

### 目录

```
index.js              插件入口：三个工具 + 卡片接口 + skill provider 注册
client.js             浏览器半：模块开关卡片（只 require react）
cordis.patch.yml      包内补丁，只挂一行控制面
skills/               v7 快照：39 个可调用 skill + 5 个 bmod-* 记录目录
lib/bmad.js           注册表、快照归属、Python/uv 探测、setup.py 调用、v7 CLI 命令组装
lib/bmad-python.mjs    无 uv 时的 Python 启动器：按需准备受管 venv 并执行上游脚本
lib/patch.js          profile 补丁按行读写（保留注释、失败回滚）
lib/skills.js         BmadSkillProvider（占位符重写、禁用过滤、懒生成 _bmad）
lib/registry/         bmad-modules.yaml 内置离线兜底
scripts/sync-bmad.mjs 快照同步与自动发版脚本
test/                 node --test 用例
```

### 换 BMAD 版本

```bash
node scripts/sync-bmad.mjs            # 检查版本：0=已最新，10=有更新
node scripts/sync-bmad.mjs --apply    # 重建 skills/ 与注册表并跑 npm test
node scripts/sync-bmad.mjs --publish  # 重建 + 测试 + bump + commit + lightweight tag + push + npm publish
```

`--apply` 对 `bmad-method` 包的 `modules.yaml` 里每个带 `source` 的模块，在一次性临时目录里跑官方 skills CLI（`skills add <source> -s '*' -a claude-code -y`），把产出的 `.claude/skills` 收进仓库 `skills/`；旧快照先备份，`npm test` 失败自动回滚。`--publish` 是唯一授权的自动发版通道；日常改代码**不要**自动 commit/push/publish。

### 补丁写入

- 按行定点编辑 `cordis.patch.yml`，不做 YAML 往返序列化，保留用户注释（有测试守着）
- 临时文件 + rename 原子写，回读校验；失败写回原内容并返回 `write-failed`
- 不缓存内存态，`enabled` 每次现读

### 测试

```bash
npm test     # 11 个用例
```

用假 ctx 真跑 `apply()`，覆盖：工具注册与 schema、模块清单、bmod.toml 解析、开关读写与别名、核心模块不可停用、未携带模块、写盘失败回滚、旧 code 兼容、真实 `setup.py` 在临时工作区生成 `_bmad/`、provider 列 39 个 skill 且停用模块后消失、占位符重写、卡片接口跨站 403、`dryRun` 不执行命令等。

> `Config` 里的 `userName/language/outputFolder` 是 v6 遗留，必须保留 `.volatile()`：dsh 的 `volatileForm()` 只把标了 `.volatile()` 的字段放进设置页，一个都没有的话整个条目会被丢掉，卡片就不会出现。

### 发版

```bash
npm version <x.y.z> --no-git-tag-version
git commit -am "chore: 发布 v<x.y.z>"
git tag v<x.y.z>                    # ← 必须是 lightweight，不要加 -a
git push origin main v<x.y.z>
npm publish --registry https://registry.npmjs.org/
```

annotated tag 的 SHA 是 tag 对象自己的，不是 commit；插件市场按 SHA 匹配会显示成 `v<commit哈希>`。`--registry` 不能省（`~/.npmrc` 默认镜像只读）。

---

## License

本仓库自身代码以 MIT 发布，见 [LICENSE](./LICENSE)。随包分发的上游 skill 快照与注册表副本版权归 **BMad Code, LLC** 及各模块作者，按 MIT 分发；来源与我们的读取时改写见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

本插件是**非官方**社区项目，与 BMad Code, LLC 无隶属或背书关系。
