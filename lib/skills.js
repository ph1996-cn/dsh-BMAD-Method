/**
 * BMAD 7.x skill 提供者：把插件包内 `skills/` 快照作为 dsh 原生 skill 暴露。
 *
 * 7.x 的每个 skill 是一个独立目录（SKILL.md + scripts/ + 可选 bmod.toml / references）。
 * skill 正文用两个占位符：
 *   {skill-root}   → 这个 skill 自己的包内目录（脚本、references 都在这）
 *   {project-root} → 用户工作区（v7 是项目本地语义：`<workspace>/_bmad/` 和 `_bmad-output/` 都在这）
 * 不从 dsh 外面读任何安装产物：归属表来自包内各 bmod-* 目录的 bmod.toml。
 */
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from 'yaml'

import { readBundledModules, uvAvailable } from './bmad.js'

/** 插件包自带的 skill 快照目录（v7：39 个可调用 skill + 5 个 bmod-* 记录）。 */
export function bundledSkillsDir() {
  return fileURLToPath(new URL('../skills', import.meta.url))
}

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const RANK = 500
const PY_LAUNCHER = fileURLToPath(new URL('./bmad-python.mjs', import.meta.url))
/** provider 标识：宿主按它认领候选，candidate.provider 必须与之一字不差。 */
export const DEFAULT_PROVIDER = 'bmad'

/** 拆 frontmatter 与正文；格式不对返回 undefined（当作不可加载）。 */
function splitFrontmatter(raw) {
  const clean = raw.replace(/^\uFEFF/, '')
  const lines = clean.split('\n')
  if (lines[0]?.replace(/\r$/, '').trimEnd() !== '---') return undefined
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].replace(/\r$/, '').trimEnd() !== '---') continue
    try {
      // 行尾的 \r 必须去掉：yaml 会把 CRLF 文件里行末的 \r 当成标量内容，长 description 直接解析失败
      const header = lines.slice(1, i).map((line) => line.replace(/\r$/, '')).join('\n')
      const data = parse(header)
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
      return { data, body: lines.slice(i + 1).join('\n') }
    } catch {
      return undefined
    }
  }
  return undefined
}

function slash(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * 把正文里的占位符换成本机能用的绝对路径，并在开头说明运行环境。
 * 没有 uv 时追加一行提示：上游写的 `uv run …` 改用插件自带的 Python 启动器（自动备齐上游 PEP 723 依赖）。
 */
export function rewriteBody(body, skillRoot, workspace, options = {}) {
  let out = String(body ?? '')
  const dir = slash(skillRoot)
  if (dir) out = out.split('{skill-root}').join(dir)
  const ws = slash(workspace)
  out = out.split('{project-root}').join(ws || '.')
  if (!dir && !ws) return out

  const lines = []
  if (ws) {
    lines.push(`> 运行环境：BMAD 7.x 项目根 \`${ws}\`（\`_bmad/\`、\`_bmad-output/\` 都在这里）；本 skill 的脚本目录是 \`${dir}\`。`)
  }
  if (options.uvAvailable === false) {
    const node = slash(options.nodeCommand ?? process.execPath)
    const launcher = slash(options.pythonLauncher ?? PY_LAUNCHER)
    const sample = `${dir || '…'}/scripts/x.py`
    lines.push(
      `> 本机没有检测到 uv：上游命令里的 \`uv run\` 请改用插件自带的 Python 启动器（首次运行自动准备并复用 jinja2 / PyYAML / tiktoken 环境）：去掉 \`uv run\`（以及 \`--no-cache\` 等 uv 专属选项），在脚本前加上 \`"${node}" "${launcher}"\`，脚本和其余参数不变。例如把 \`uv run --no-cache "${sample}"\` 换成 \`"${node}" "${launcher}" "${sample}"\`；插件已用官方 setup.py 以同样方式生成了 \`_bmad/\`。`,
    )
  }
  return (lines.length ? `${lines.join('\n')}\n\n` : '') + out
}

export class BmadSkillProvider {
  constructor(ctx, control, options) {
    this.ctx = ctx
    this.control = control
    // 宿主按 provider.name 认领候选，candidate.provider 必须与它一字不差
    this.name = options.providerName ?? DEFAULT_PROVIDER
    this.skillDir = options.skillDir
    this.getDisabledModules = options.getDisabledModules
    this.ensureRuntime = options.ensureRuntime
  }

  /** 通知宿主重扫（模块开关变了、BMAD 运行时刚生成时用）。 */
  invalidate() {
    try {
      this.control?.invalidate()
    } catch {
      // 宿主没有该能力时静默
    }
  }

  /**
   * skill → 模块归属：来自包内 bmod-* 记录目录的 bmod.toml `[bmod] code / skills`。
   * 不在任何模块 skills 列表里的目录（bmod-* 记录本身、无归属文件）不暴露为 skill。
   */
  #moduleOf() {
    const table = new Map()
    for (const module of readBundledModules(this.skillDir)) {
      for (const name of module.skills) table.set(name, module.code)
    }
    return table
  }

  async list(options = {}) {
    options.signal?.throwIfAborted()
    let entries
    try {
      entries = await readdir(this.skillDir, { withFileTypes: true })
    } catch (error) {
      // 包内目录缺失说明打包漏了 skills/：明确报「不完整」，别缓存成空目录
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        this.ctx?.logger?.warn?.(`[bmad] 未找到 skill 目录：${this.skillDir}`)
        return { candidates: [], complete: false }
      }
      throw error
    }

    const moduleOf = this.#moduleOf()
    const disabled = this.getDisabledModules?.() ?? null
    const candidates = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      options.signal?.throwIfAborted()
      if (!entry.isDirectory()) continue
      const owner = moduleOf.get(entry.name)
      // 只列模块登记过的 skill：bmod-* 是给安装器读的元数据记录，不是给人用的 skill
      if (owner === undefined) continue
      // 补丁里标了 disabled: true 的模块 → 它的 skill 不再列出（没登记 = 启用，core-tools 永远可用）
      if (disabled && owner !== 'core-tools' && disabled.has(owner)) continue
      const skillPath = join(this.skillDir, entry.name, 'SKILL.md')
      const parsed = await this.#read(skillPath, options.signal)
      if (!parsed) continue
      const name = typeof parsed.data.name === 'string' ? parsed.data.name : entry.name
      const description = typeof parsed.data.description === 'string' ? parsed.data.description : ''
      if (!description || !SKILL_NAME_RE.test(name)) {
        this.ctx?.logger?.warn?.(`[bmad] 跳过 ${skillPath}：frontmatter 缺 name/description`)
        continue
      }
      candidates.push({
        name,
        description,
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'bundled',
        provider: this.name,
        resourceBase: { kind: 'directory', path: dirname(skillPath) },
        path: skillPath,
        rank: RANK,
        locator: { path: skillPath, directory: dirname(skillPath) },
      })
    }
    return { candidates, complete: true }
  }

  async get(candidate, options = {}) {
    options.signal?.throwIfAborted()
    const skillPath = candidate?.locator?.path ?? candidate?.path
    if (!skillPath) return undefined
    const parsed = await this.#read(skillPath, options.signal)
    if (!parsed) return undefined
    const workspace = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd : ''
    // 运行时按需生成：调用 skill 时保证 <workspace>/_bmad/ 已在（生成失败不挡正文下发，正文会提示）
    if (workspace && existsSync(workspace)) {
      try {
        await this.ensureRuntime?.(workspace)
      } catch (error) {
        this.ctx?.logger?.warn?.(`[bmad] 初始化 _bmad 失败：${error?.message ?? error}`)
      }
    }
    return {
      ...candidate,
      content: rewriteBody(
        parsed.body.trim(),
        candidate?.locator?.directory ?? candidate?.resourceBase?.path,
        workspace,
        { uvAvailable: uvAvailable() },
      ),
    }
  }

  async #read(skillPath, signal) {
    try {
      return splitFrontmatter(await readFile(skillPath, { encoding: 'utf8', signal }))
    } catch (error) {
      if (signal?.aborted) throw error
      return undefined
    }
  }
}
