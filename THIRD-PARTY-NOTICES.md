# 第三方声明

本仓库（`dsh-bmad-method`）随包分发 BMAD-Method 7.x 的 skill 快照与模块注册表副本。这些内容不属于本仓库的著作权，版权归原作者所有，按 MIT 许可证分发。运行时 `_bmad/` 不在包内，由各用户工作区调用官方 `setup.py` 自行生成。

## 版权归属

以下内容均来自 [bmad-code-org](https://github.com/bmad-code-org)，版权归 **BMad Code, LLC** 所有：

| 内容 | 上游仓库 |
| --- | --- |
| BMAD-Method 本体：`core-tools`、`method`、`toolsmith`、`creative` 模块的 skill（`skills/bmad-*` 中的大部分） | https://github.com/bmad-code-org/BMAD-METHOD |
| Test Architect（`tea`） | https://github.com/bmad-code-org/bmad-method-test-architecture-enterprise |
| BMAD Loop（`bmad-loop`） | https://github.com/bmad-code-org/bmad-loop |

模块注册表 `lib/registry/bmad-modules.yaml` 是 npm 包 `bmad-method@7.x` 内 `modules.yaml` 的副本。`skills/` 下的内容由官方 `skills` CLI 从上述仓库拉取，未做改写。

## 我们对上游内容做的修改

1. **skill 正文的路径重写（读取时）**：`skills/` 下的 `SKILL.md` 在磁盘上保持上游原样，读取时才展开占位符——`{skill-root}` 换成该 skill 的包内绝对路径，`{project-root}` 换成用户工作区。这样 skill 正文里的脚本调用才能在 dsh 里正确解析。
2. **无 uv 时的调用提示**：本机没有 `uv` 时，在正文开头追加一条说明，提示把 `uv run` 换成直接用 Python 3.11+ 调同一个脚本（不改正文里的命令本身）。
3. **运行时由官方脚本生成**：用户工作区的 `_bmad/` 由 `skills/bmad/scripts/setup.py` 按默认配置生成，不在包内快照里。

以上修改均在 MIT 允许范围内，不改变上游内容的许可证。

## MIT 许可证全文

以下声明适用于本仓库包含的上游 BMAD 内容：

```text
MIT License

Copyright (c) 2025 BMad Code, LLC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

本仓库自身的代码（`index.js` / `client.js` / `lib/` / `test/` / `scripts/`）同样以 MIT 发布，见 [LICENSE](./LICENSE)。

## 商标

「BMAD」「BMAD-Method」是 BMad Code, LLC 的项目名。本插件是**非官方**的社区封装，与 BMad Code, LLC 无隶属或背书关系；包名与描述中的 BMAD 仅用于说明封装对象。
