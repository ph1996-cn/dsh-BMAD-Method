/**
 * BMAD 7.x 桥接层。
 *
 * 7.x 与 6.x 是两套东西：
 * - skill 不再由插件依赖里的 bmad-method 安装器铺进 `_bmad/`，而是从各模块仓库用 skills CLI
 *   装出来的一堆独立 skill 目录（每个带 SKILL.md + scripts/ + 可选 bmod.toml）。插件把这批
 *   快照随包携带（skills/），按 SKILL.md 暴露给 dsh。
 * - 运行时 `_bmad/` 由 bmad skill 自带的 scripts/setup.py 按项目生成（配置 + 共享脚本副本），
 *   上游用 `uv run` 调它；本机没有 uv 时直接找 Python 3.11+ 跑同一个 setup.py，产物一致。
 * - 模块注册表是 bmad-method npm 包里的 modules.yaml（数组），模块归属写在 bmod-* 记录 skill
 *   的 bmod.toml（[bmod] code / version / skills）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from 'yaml'

const requireFromHere = createRequire(import.meta.url)

/** 内置注册表离线兜底（由 scripts/sync-bmad.mjs 从 bmad-method 包同步）。 */
export const BUNDLED_REGISTRY = fileURLToPath(new URL('./registry/bmad-modules.yaml', import.meta.url))
export const DEFAULT_OUTPUT_FOLDER = '_bmad-output'
export const DEFAULT_LANGUAGE = '简体中文'
/** 永远启用的模块（上游 modules.yaml 的 always: true）。 */
export const ALWAYS_MODULES = new Set(['core-tools'])

export function bmadPackageDir() {
  try {
    return dirname(requireFromHere.resolve('bmad-method/package.json'))
  } catch {
    return ''
  }
}

/**
 * 包内快照里的模块记录：每个含 bmod.toml 的目录就是一个模块（core-tools / method / ...）。
 * v7 的 bmod.toml 是 TOML，但这里只需要 code / version / skills 三个标量，正则足够，不引 TOML 依赖。
 */
export function readBundledModules(skillsRoot) {
  const modules = []
  let entries
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true })
  } catch {
    return modules
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const dir = join(skillsRoot, entry.name)
    const record = join(dir, 'bmod.toml')
    if (!existsSync(record)) continue
    const raw = readFileSync(record, 'utf8')
    const code = raw.match(/^code\s*=\s*"([^"]+)"/m)?.[1]
    if (!code) continue
    const version = raw.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? ''
    const array = raw.match(/^skills\s*=\s*\[([\s\S]*?)\]/m)?.[1]
    const skills = array
      ? [...array.matchAll(/"([^"]+)"/g)].map((m) => m[1])
      : existsSync(join(dir, 'SKILL.md'))
        ? [entry.name]
        : []
    modules.push({ code, version, skills, folder: entry.name })
  }
  return modules
}

export function enabledModuleCodes(skillsRoot) {
  return readBundledModules(skillsRoot).map((m) => m.code)
}

function normalizeModule(m) {
  return {
    ...m,
    name: m.name ?? m.code,
    description: m.description ?? '',
    aliases: Array.isArray(m.aliases) ? m.aliases : [],
    requires: Array.isArray(m.requires) ? m.requires : [],
    always: Boolean(m.always),
    default: Boolean(m.default),
  }
}

/** 读模块注册表：显式路径 > bmad-method 包内 modules.yaml > 包内兜底快照。 */
export function loadRegistry({ registryPath } = {}) {
  const candidates = []
  if (registryPath) candidates.push({ path: registryPath, source: 'explicit' })
  const pkg = bmadPackageDir()
  if (pkg) candidates.push({ path: join(pkg, 'modules.yaml'), source: 'bundled-package' })
  candidates.push({ path: BUNDLED_REGISTRY, source: 'bundled-snapshot' })
  for (const candidate of candidates) {
    try {
      const doc = parse(readFileSync(candidate.path, 'utf8'))
      const list = Array.isArray(doc?.modules) ? doc.modules : []
      if (!list.length) continue
      return { modules: list.map(normalizeModule), source: candidate.source, path: candidate.path }
    } catch {
      /* 试下一个来源 */
    }
  }
  return { modules: [], source: 'unavailable', path: null, notes: ['读取 BMAD 模块注册表失败（modules.yaml 不可用）。'] }
}

export function resolveModuleCode(registry, name) {
  const wanted = String(name ?? '').trim()
  if (!wanted) return ''
  const byCode = registry.modules.find((m) => m.code === wanted)
  if (byCode) return byCode.code
  const byAlias = registry.modules.find((m) => (m.aliases ?? []).includes(wanted))
  return byAlias ? byAlias.code : wanted
}

/**
 * 模块列表 = 注册表（有哪些模块、叫什么）+ 包内快照（装了没有、版本多少、带哪些 skill）。
 * 7.x 的模块全部随插件快照携带，所以 installed 基本恒为 true；注册表里有而快照里没有的
 * （如未随包携带的 founder / 外部模块）显示为未安装。
 */
export function listModules({ skillsRoot, registryPath, enabledOf } = {}) {
  const registry = loadRegistry({ registryPath })
  const installed = readBundledModules(skillsRoot)
  const installedByCode = new Map(installed.map((m) => [m.code, m]))
  const enabled = (code, always) => (always ? true : enabledOf ? Boolean(enabledOf(code)) : true)

  const modules = registry.modules.map((reg) => {
    const local = installedByCode.get(reg.code)
    return {
      code: reg.code,
      name: reg.name,
      description: reg.description,
      aliases: reg.aliases,
      version: local?.version ?? '',
      installed: Boolean(local),
      enabled: enabled(reg.code, reg.always),
      toggleable: !reg.always && Boolean(local),
      always: reg.always,
      deprecated: false,
      skills: local?.skills ?? [],
    }
  })
  for (const local of installed) {
    if (modules.some((m) => m.code === local.code)) continue
    modules.push({
      code: local.code,
      name: local.code,
      description: '',
      aliases: [],
      version: local.version,
      installed: true,
      enabled: enabled(local.code, ALWAYS_MODULES.has(local.code)),
      toggleable: !ALWAYS_MODULES.has(local.code),
      always: ALWAYS_MODULES.has(local.code),
      deprecated: false,
      skills: local.skills,
    })
  }
  return {
    installed: modules.some((m) => m.installed),
    modules,
    registrySource: registry.source,
    notes: [...(registry.notes ?? [])],
  }
}

/** 从 startDir 开始向上找最近的 `_bmad/`（v7 的 {project-root} 定义）。 */
export function locateBmad({ projectRoot, cwd } = {}) {
  const explicit = typeof projectRoot === 'string' && projectRoot.trim() ? projectRoot.trim() : ''
  if (explicit) {
    const direct = explicit.replace(/[\\/]+$/, '')
    if (direct.endsWith('_bmad') && existsSync(direct)) {
      return { projectRoot: dirname(direct), bmadDir: direct, global: false }
    }
    const dir = join(direct, '_bmad')
    return { projectRoot: direct, bmadDir: dir, global: false, exists: existsSync(dir) }
  }
  let current = cwd
  for (let depth = 0; depth < 8 && current; depth += 1) {
    const dir = join(current, '_bmad')
    if (existsSync(dir)) return { projectRoot: current, bmadDir: dir, global: false }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/* ---------------------------------------------------------------- 进程与脚本执行 */

const PY_CHECK = 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'
let runnerCache
let uvCache

/**
 * 跑 BMAD 的 Python 脚本用谁：系统 Python 3.11+ > py -3 > uv run python。
 * 上游要求 uv；本机没有 uv 时直接跑同一个脚本，不经 uv。
 */
export function resolveScriptRunner() {
  if (runnerCache !== undefined) return runnerCache
  const probes = [
    ['python', []],
    ['python3', []],
  ]
  if (process.platform === 'win32') probes.push(['py', ['-3']])
  for (const [command, prefix] of probes) {
    try {
      const probe = spawnSync(command, [...prefix, '-c', PY_CHECK], { encoding: 'utf8', timeout: 15000, windowsHide: true })
      if (probe.status === 0) {
        runnerCache = { command, prefix, via: 'python' }
        return runnerCache
      }
    } catch {
      /* 换下一个 */
    }
  }
  try {
    const probe = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (probe.status === 0) {
      runnerCache = { command: 'uv', prefix: ['run', '--no-cache', 'python'], via: 'uv' }
      return runnerCache
    }
  } catch {
    /* 没有 uv */
  }
  runnerCache = null
  return runnerCache
}

export function uvAvailable() {
  if (uvCache !== undefined) return uvCache
  try {
    uvCache = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true }).status === 0
  } catch {
    uvCache = false
  }
  return uvCache
}

/** 上游 BMAD 7.x 脚本通过 PEP 723 声明的全部第三方依赖（AST 审计 skills/**\/*.py 得出）。 */
export const PYTHON_DEPS = ['jinja2>=3.1', 'pyyaml>=6.0.2,<7', 'tiktoken']
const PY_DEPS_CHECK = 'import jinja2, yaml, tiktoken'

/** 没 uv 时插件自备的 Python 环境目录；可用 DSH_BMAD_PYTHON_ENV 覆盖（测试/排障用）。 */
export function managedPythonEnvDir() {
  const override = process.env.DSH_BMAD_PYTHON_ENV?.trim()
  if (override) return override
  const cacheRoot =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return join(cacheRoot, 'dsh-bmad-method', 'python-env')
}

export function venvPython(envDir) {
  return process.platform === 'win32' ? join(envDir, 'Scripts', 'python.exe') : join(envDir, 'bin', 'python')
}

function hasPythonDeps(command, prefix = []) {
  try {
    return spawnSync(command, [...prefix, '-c', PY_DEPS_CHECK], { encoding: 'utf8', timeout: 30000, windowsHide: true }).status === 0
  } catch {
    return false
  }
}

/**
 * 给上游 Python 脚本找一个带 jinja2 / PyYAML / tiktoken 的解释器。
 * 有 uv 直接交给 uv（它会按 PEP 723 自动装）；有 Python 但缺包时在插件自己的缓存目录建 venv 并 pip install。
 * 返回 { ok, runner:{command,prefix,via}, envDir?, error? }；只由 lib/bmad-python.mjs 在真正跑脚本时调用，不挡 skill 下发。
 */
export async function ensurePythonScriptRunner(options = {}) {
  const base = options.base === undefined ? resolveScriptRunner() : options.base
  if (!base) {
    return { ok: false, runner: null, error: 'BMAD 的 Python 脚本需要本机 Python 3.11+ 或 uv；两者都没检测到。装好 Python 3.11+ 后重试。' }
  }
  if (base.via === 'uv') return { ok: true, runner: base }

  const envDir = options.envDir ?? managedPythonEnvDir()
  const probe = options.probe ?? hasPythonDeps
  const run = options.run ?? runProcess
  const py = venvPython(envDir)
  if (existsSync(py) && probe(py, [])) return { ok: true, runner: { command: py, prefix: [], via: 'managed-python' }, envDir }

  const failed = (message) => ({ ok: false, runner: null, error: message })
  try {
    mkdirSync(dirname(envDir), { recursive: true })
  } catch (error) {
    return failed(`创建 BMAD 的 Python 环境目录失败：${error?.message ?? error}`)
  }
  const created = await run(base.command, [...base.prefix, '-m', 'venv', envDir], { timeoutMs: 120000, maxBytes: 50000 })
  if (!created.ok) return failed(`创建 BMAD 的 Python 虚拟环境失败：${tail(created.stderr || created.stdout, 600)}`)

  const installed = await run(
    py,
    ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet', ...PYTHON_DEPS],
    { timeoutMs: 300000, maxBytes: 100000 },
  )
  if (!installed.ok) return failed(`安装 BMAD 的 Python 依赖（${PYTHON_DEPS.join('、')}）失败：${tail(installed.stderr || installed.stdout, 800)}`)
  if (!probe(py, [])) return failed('BMAD 的 Python 依赖安装后仍无法导入（jinja2 / PyYAML / tiktoken）。')
  return { ok: true, runner: { command: py, prefix: [], via: 'managed-python' }, envDir }
}

/** 跑一个子进程，收集有界 stdout/stderr；超时 SIGTERM。 */
export function runProcess(command, args, { cwd, timeoutMs = 180000, maxBytes = 200000, shell = false } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let child
    try {
      child = spawn(command, args, { cwd, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, timedOut: false, exitCode: null, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const append = (current, chunk) => (current.length >= maxBytes ? current : current + String(chunk).slice(0, maxBytes - current.length))
    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
    }, timeoutMs)
    child.on('error', (error) => {
      finish({ ok: false, timedOut: false, exitCode: null, stdout, stderr: `${stderr}${String(error?.message ?? error)}` })
    })
    child.on('close', (code) => {
      finish({ ok: code === 0, timedOut, exitCode: typeof code === 'number' ? code : null, stdout, stderr })
    })
  })
}

function tail(value, limit) {
  const content = (value ?? '').trim()
  return content.length > limit ? `…${content.slice(-limit)}` : content
}

function tomlString(value) {
  return `"${String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

/** 把 setup.py --list-config-questions 的问题按默认值答成 TOML（[modules."<code>"] 表）。 */
export function buildAnswersToml(questions) {
  const byModule = new Map()
  for (const q of questions ?? []) {
    if (!q?.module || typeof q.key !== 'string') continue
    if (!byModule.has(q.module)) byModule.set(q.module, [])
    byModule.get(q.module).push(q)
  }
  const lines = []
  for (const [module, list] of byModule) {
    lines.push(`[modules.${tomlString(module)}]`)
    for (const q of list) lines.push(`${tomlString(q.key)} = ${tomlString(q.default ?? '')}`)
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 保证 workspace 下有可用的 BMAD 7.x 运行时（`<workspace>/_bmad/`）。
 * 已存在 config.toml → 纯 stat，直接返回；否则用官方 setup.py 生成，问题全部按默认值回答，
 * 未回答的问题之后仍可由 bmad 助手修改。
 */
export async function ensureRuntime({ workspace, skillsRoot, timeoutMs = 180000 } = {}) {
  const projectRoot = workspace
  const bmadDir = join(projectRoot, '_bmad')
  if (existsSync(join(bmadDir, 'config.toml'))) {
    return { installed: true, fresh: false, bmadDir, projectRoot, via: 'existing' }
  }
  const bmadSkillDir = join(skillsRoot, 'bmad')
  const setupPy = join(bmadSkillDir, 'scripts', 'setup.py')
  if (!existsSync(setupPy)) {
    return { installed: false, fresh: true, bmadDir, projectRoot, error: `插件包缺少官方运行时脚本：${setupPy}` }
  }
  const runner = resolveScriptRunner()
  if (!runner) {
    return {
      installed: false,
      fresh: true,
      bmadDir,
      projectRoot,
      error: 'BMAD 7.x 的 _bmad/ 由官方 setup.py 生成，需要本机有 Python 3.11+ 或 uv；两者都没检测到。装好 Python 3.11+ 后重试。',
    }
  }
  const baseArgs = [
    ...runner.prefix,
    setupPy,
    '--project-root',
    projectRoot,
    '--skill',
    bmadSkillDir,
    '--root',
    skillsRoot,
  ]
  const failed = (message) => ({ installed: false, fresh: true, bmadDir, projectRoot, via: runner.via, error: message })

  const asked = await runProcess(runner.command, [...baseArgs, '--list-config-questions'], {
    cwd: projectRoot,
    timeoutMs,
    maxBytes: 1000000,
  })
  if (!asked.ok) return failed(`读取 BMAD 配置问题失败：${tail(asked.stderr || asked.stdout, 600)}`)
  let questions
  try {
    questions = JSON.parse(asked.stdout.trim())
  } catch {
    return failed(`setup.py --list-config-questions 输出无法解析：${tail(asked.stdout, 400)}`)
  }

  // 答案文件放系统临时目录，用独立的随机目录，用完只删这个自己建的目录
  let answerDir = ''
  try {
    answerDir = mkdtempSync(join(tmpdir(), 'bmad-setup-answers-'))
    const answerFile = join(answerDir, 'answers.toml')
    writeFileSync(answerFile, buildAnswersToml(Array.isArray(questions) ? questions : []), 'utf8')
    const run = await runProcess(runner.command, [...baseArgs, '--module-answers', answerFile], {
      cwd: projectRoot,
      timeoutMs,
      maxBytes: 400000,
    })
    if (!run.ok) return failed(`BMAD 运行时初始化失败：${tail(run.stderr || run.stdout, 900)}`)
    if (!existsSync(join(bmadDir, 'config.toml'))) {
      return failed(`setup.py 已退出但没有生成 ${join(bmadDir, 'config.toml')}：${tail(run.stdout, 500)}`)
    }
    let report = null
    try {
      report = JSON.parse(run.stdout.trim())
    } catch {
      /* 输出不是 JSON 也无妨，config.toml 已落盘 */
    }
    return {
      installed: true,
      fresh: true,
      bmadDir,
      projectRoot,
      via: runner.via,
      version: report?.bmad?.version ?? '',
    }
  } catch (error) {
    return failed(String(error?.message ?? error))
  } finally {
    if (answerDir) {
      try {
        rmSync(answerDir, { recursive: true, force: true })
      } catch {
        /* 临时文件清不掉不影响结果 */
      }
    }
  }
}

/* ---------------------------------------------------------------- 官方安装器（v7 CLI） */

/** 本插件依赖里的 bmad-method CLI；没有就退回 npx。 */
export function resolveBmadCli() {
  const local = join(bmadPackageDir(), 'bin', 'bmad-method.js')
  if (bmadPackageDir() && existsSync(local)) return { command: process.execPath, args: [local], via: 'bundled-package' }
  return {
    command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['-y', 'bmad-method@latest'],
    via: 'npx',
  }
}

/**
 * v7 CLI 只有 install / update / status 三个动作：
 *   install --directory D --modules a,b --tools claude-code --yes
 *   update  --directory D --yes
 *   status  --directory D
 * 真正拉 skill 由 CLI 内部调 skills CLI 完成（要网络）。
 */
export function buildCliInvocation({ action = 'update', targetDir, modules = [], tools = 'claude-code' } = {}) {
  if (!['install', 'update', 'status'].includes(action)) throw new Error(`不支持的 action：${action}`)
  const cli = resolveBmadCli()
  const args = [...cli.args, action, '--directory', targetDir]
  if (action === 'install') {
    args.push('--yes', '--tools', tools)
    if (modules.length) args.push('--modules', modules.join(','))
  } else if (action === 'update') {
    args.push('--yes')
  }
  return { ...cli, args, shell: cli.command.endsWith('.cmd') }
}

export function runInstaller(invocation, { timeoutMs = 600000, maxBytes = 40000 } = {}) {
  return runProcess(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    timeoutMs,
    maxBytes,
    shell: invocation.shell === true,
  })
}
