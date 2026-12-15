/**
 * dsh-BMAD-Method —— BMAD-Method 7.x 在 dsh 里的受控桥接层。
 *
 * 包内补丁只挂一个控制面行（id: bmad-method）：注册三个工具 + 注册 skill provider。
 * 模块开关写在 profile 的 cordis.patch.yml（disabled: true），skill provider 每次列清单
 * 都现读它 —— 所以停用一个模块，下一轮对话它的 skill 就不在清单里了，不用重启 dsh。
 *
 * 不重写 BMAD 的任何 agent / 工作流逻辑：
 * - skill 正文 = 插件包内 `skills/` 快照（v7 的独立 skill 目录），归属来自各 bmod.toml；
 * - `_bmad/` 运行时 = bmad skill 自带的官方 scripts/setup.py 按项目生成（首次调用时）；
 * - 更新 = 直接调 BMAD 7.x 官方 CLI（install / update / status）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import z from '@deepseek-ai/schemastery'

import {
  ALWAYS_MODULES,
  DEFAULT_OUTPUT_FOLDER,
  buildCliInvocation,
  enabledModuleCodes,
  ensureRuntime,
  listModules,
  loadRegistry,
  locateBmad,
  readBundledModules,
  resolveModuleCode,
  runInstaller,
} from './lib/bmad.js'
import {
  editPatch,
  isModuleEnabled,
  moduleRowId,
  moduleRows,
  resolvePatchPath,
  setModuleRow,
} from './lib/patch.js'
import { BmadSkillProvider, bundledSkillsDir } from './lib/skills.js'

export const name = 'dsh-bmad-method'
export const inject = ['tools', 'skills', 'webServer']

/**
 * 设置页表单。v7 起用户名/语言/输出目录由各模块的 setup.py 问题在项目 `_bmad/config.toml`
 * 里管理，这三项是 v6 遗留，保留只为兼容旧设置文件与设置命名空间。
 *
 * 每个字段都必须 `.volatile()`：Host 侧 settings.describe() 用 volatileForm()
 * 过滤条目（dsh-settings/lib/index.js:123 —— 没有 volatile 字段的 Config 直接
 * 返回 undefined，条目整个不进 settings 文档），而浏览器端的 configForms
 * 只认 settings 文档里存在的命名空间。
 */
export const Config = z.object({
  userName: z.string().default('').description('v6 遗留设置；BMAD 7.x 不再使用').volatile(),
  language: z.string().default('简体中文').description('v6 遗留设置；BMAD 7.x 不再使用').volatile(),
  outputFolder: z.string().default(DEFAULT_OUTPUT_FOLDER).description('v6 遗留设置；BMAD 7.x 固定使用 _bmad-output').volatile(),
})

const text = (value) => [{ type: 'text', text: value }]

function sessionCwd(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.cwd()
}

/* ------------------------------------------------ 插件页设置卡片的模块开关 API */

/**
 * 模块开关放在本插件自己的设置卡片里（卡片是浏览器半端，调不了工具），走一条同源 HTTP 通道：
 * 只读模块列表、写某个模块的 disabled —— 写仍然是同一份 profile 补丁，
 * 与 bmad_module_toggle 工具、与 dsh 自己的插件开关共用唯一状态源。
 */
const API_PREFIX = '/api/bmad-method'

/** 只认本机同源：跨站网页拿不到我们的响应，也挡掉 DNS rebinding。 */
function sameOriginOk(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers?.host
  } catch {
    return false
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        resolve('')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}

/** 卡片要的数据：能开关的模块 + 当前状态。只读，不触发任何运行时生成。 */
function apiModules(config) {
  const patchPath = resolvePatchPath(config)
  if (!patchPath) {
    return { ok: false, error: '找不到 profile 的 cordis.patch.yml（本插件没挂在任何 profile 上？）', modules: [] }
  }
  const patchText = readPatchText(patchPath)
  const located = locateBmad({ cwd: process.cwd() })
  const data = listModules({
    skillsRoot: bundledSkillsDir(),
    enabledOf: (code) => isModuleEnabled(patchText, code),
  })
  return {
    ok: true,
    patchPath,
    bmadHome: located?.projectRoot ?? process.cwd(),
    global: false,
    modules: (data.modules ?? [])
      .filter((m) => !m.deprecated)
      .map((m) => ({
        code: m.code,
        name: m.name ?? m.code,
        description: m.description ?? '',
        version: m.version ?? '',
        installed: Boolean(m.installed),
        always: Boolean(m.always),
        enabled: m.always ? true : m.enabled !== false,
        // core-tools 是地基（always），不参与开关；没随包携带的模块没东西可停用
        toggleable: Boolean(m.toggleable) && Boolean(m.installed),
      })),
  }
}

async function handleApi(req, res, config) {
  try {
    if (!sameOriginOk(req)) {
      sendJson(res, 403, { ok: false, error: '只接受本机同源请求' })
      return
    }
    const url = String(req.url ?? '')
    const action = url.replace(API_PREFIX, '').split('?')[0].replace(/^\//, '')

    if (req.method === 'GET' && (action === 'modules' || action === '')) {
      sendJson(res, 200, apiModules(config))
      return
    }
    if (req.method === 'POST' && action === 'toggle') {
      const raw = await readRequestBody(req)
      let body = {}
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
        return
      }
      const result = await runToggle(
        { module: body.module, enabled: body.enabled },
        { agent: { session: { header: { cwd: process.cwd() } } } },
        config,
      )
      const ok = result.status === 'ok'
      sendJson(res, ok ? 200 : 409, { ...result, ...apiModules(config), ok, toggleStatus: result.status })
      return
    }
    sendJson(res, 404, { ok: false, error: `未知接口：${req.method} ${url}` })
  } catch (error) {
    try {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    } catch {
      /* 连接可能已断，忽略 */
    }
  }
}

/** 在 workspace 保证 BMAD 7.x 运行时 `_bmad/` 已在（官方 setup.py 生成，已存在则纯 stat）。 */
async function bootstrapBmad(workspace) {
  try {
    return await ensureRuntime({ workspace, skillsRoot: bundledSkillsDir() })
  } catch (error) {
    return { installed: false, fresh: false, workspace, error: String(error?.message ?? error) }
  }
}

export function apply(ctx, config = {}) {
  // 只挂一个实例（包内补丁只有 bmad-method 一行）。模块不再单独开行：
  // 同一个包开多行时 dsh 的行标题只能取包名，全都会叫 dsh-BMAD-Method。
  // 模块开关的表现是：该模块名下的 skill 不再出现在 skill 清单里。
  applyController(ctx, config)
}

/* ---------------------------------------------------------------- 控制面行 */

/**
 * skill provider 的 control。模块开关只改变「列不列这批 skill」，
 * 而 dsh 只在自己愿意的时候重扫 —— 拿到 control 就能在开关后主动 invalidate，
 * 让改动当轮生效，不用等下一轮对话。
 */
let skillProviderControl = null

/** 主动让宿主重扫 skill 清单（没有 provider 或宿主已销毁就静默跳过）。 */
function refreshSkills() {
  try {
    skillProviderControl?.invalidate?.()
  } catch {
    /* 忽略 */
  }
}

function applyController(ctx, config = {}) {
  // v7 的全部 skill 随插件包走，以原生 SkillProvider 的形式交给 dsh，
  // 不往用户机器的 skills 目录写任何文件。正文在 get 时按会话工作区现算。
  ctx.effect(() => {
    const skills = ctx.skills
    if (typeof skills?.registerProvider !== 'function') return
    return skills.registerProvider((control) => {
      skillProviderControl = control
      return new BmadSkillProvider(ctx, control, {
        skillDir: bundledSkillsDir(),
        ensureRuntime: (workspace) => bootstrapBmad(workspace),
        // 模块开关 = 它的 skill 还列不列。只读补丁里被标 disabled 的模块；
        // 读不到补丁就返回 null（不做过滤，宁可多给不误杀）
        getDisabledModules: () => {
          try {
            const patchPath = resolvePatchPath(config)
            if (!patchPath || !existsSync(patchPath)) return null
            const text = readFileSync(patchPath, 'utf8')
            return new Set(moduleRows(text).filter((row) => row.disabled).map((row) => row.code))
          } catch {
            return null
          }
        },
      })
    })
  }, 'dsh-BMAD-Method: skill provider')

  // 插件页设置卡片的模块开关通道（浏览器半端调不了工具，只能走同源 HTTP）
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: (req, res) => handleApi(req, res, config) }),
    'dsh-BMAD-Method: module api',
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'bmad_modules_list',
      description:
        '列出 BMAD 7.x 模块：模块 code / 名称 / 描述 / 别名来自 bmad-method 官方 modules.yaml，已安装状态与版本来自插件包内 skills/ 快照（每个模块带 bmod.toml 记录）。每个模块的开关状态来自 profile 的 cordis.patch.yml（没有覆盖条目 = 启用）。首次对某个工作区调用时，会用官方 setup.py 在该工作区生成 _bmad/ 运行时（需要本机 Python 3.11+ 或 uv）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          projectRoot: { type: 'string', description: '项目根或 _bmad/ 路径；缺省 = 会话工作目录往上找 _bmad/，找不到就用会话工作目录本身' },
          registryPath: { type: 'string', description: '覆盖 modules.yaml 路径，一般不需要' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            installed: { type: 'boolean' },
            projectRoot: { type: 'string' },
            bmadDir: { type: 'string' },
            coreVersion: { type: 'string' },
            patchPath: { type: 'string' },
            registrySource: { type: 'string' },
            modules: { type: 'array', items: { type: 'object', additionalProperties: true } },
            notes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (args, value) => text(renderList(value)),
      },
      execute: async (args, exec) => runList(args, exec, config),
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'bmad_module_toggle',
      description:
        '启用或停用一个 BMAD 7.x 模块：在 profile 的 cordis.patch.yml 里写/去 disabled: true。模块文件一个都不动（全部随插件快照提供），停用后该模块的 skill 下一轮对话就不在 dsh 的 skill 清单里，不用重启 dsh。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['module', 'enabled'],
        properties: {
          module: { type: 'string', description: 'BMAD 模块 code：method / toolsmith / tea / bmad-loop / creative 等（别名 bmm / loop / cis 也认；core-tools 不可停用）' },
          enabled: { type: 'boolean', description: 'true 启用（重新参与 dsh），false 停用（只跳过加载，不删文件）' },
          projectRoot: { type: 'string', description: '兼容参数；v7 的开关只改 profile 补丁，不依赖项目目录' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string' },
            changed: { type: 'boolean' },
            module: { type: 'string' },
            enabled: { type: 'boolean' },
            patchPath: { type: 'string' },
            restartRequired: { type: 'boolean' },
            notes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (args, value) => text(renderToggle(value)),
      },
      execute: async (args, exec) => runToggle(args, exec, config),
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'bmad_update',
      description:
        '调用 BMAD 7.x 官方 CLI（bmad-method install / update / status，优先用插件依赖里的版本）。默认 update：更新目标项目里已安装的 BMAD skill —— v7 CLI 内部通过 npx skills 从 GitHub 拉取模块，需要网络。install 才会重装模块（--modules 逗号串，缺省 = 注册表全部模块）。注意：dsh 里实际使用的 skill 永远来自插件包内快照，升级 dsh-bmad-method 插件才会更新它们；_bmad/ 运行时由官方 setup.py 按项目生成，不归这里管。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          projectRoot: { type: 'string', description: '目标项目根（v7 安装器把 skill 装进该项目的 IDE skills 目录）；缺省 = 从会话工作目录找到的项目，找不到就用会话工作目录' },
          action: {
            type: 'string',
            enum: ['update', 'install', 'status'],
            description: '交给官方 CLI 的动作，默认 update（只更新已有安装）；install 按 modules 装/重装；status 查看安装状态',
          },
          modules: {
            type: 'string',
            description: '仅 install 使用：要装的模块 code（逗号分隔）；缺省 = 注册表里全部模块',
          },
          dryRun: { type: 'boolean', description: '只返回将要执行的命令，不真正运行' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string' },
            executed: { type: 'boolean' },
            via: { type: 'string' },
            command: { type: 'string' },
            exitCode: { type: 'number' },
            projectRoot: { type: 'string' },
            stdoutTail: { type: 'string' },
            stderrTail: { type: 'string' },
            modules: { type: 'array', items: { type: 'string' } },
            notes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (args, value) => text(renderUpdate(value)),
      },
      execute: async (args, exec) => runUpdate(args, exec, config),
    }),
  )
}

/* ------------------------------------------------------------------ 工具实现 */

function readPatchText(patchPath) {
  if (!patchPath || !existsSync(patchPath)) return ''
  return readFileSync(patchPath, 'utf8')
}

async function runList(args, exec, config) {
  const patchPath = resolvePatchPath(config)
  const workspace = sessionCwd(exec)
  const explicit = typeof args?.projectRoot === 'string' ? args.projectRoot.trim() : ''
  let located = locateBmad({ projectRoot: args?.projectRoot, cwd: workspace })
  const runtimeRoot = located?.projectRoot ?? (explicit || workspace)
  // 装完插件第一次碰这个工作区就把本项目 `_bmad/` 运行时就地生成好（已存在是纯 stat）
  const boot = await bootstrapBmad(runtimeRoot)
  located = locateBmad({ projectRoot: args?.projectRoot, cwd: workspace })

  const projectRoot = located?.projectRoot ?? (boot.installed ? boot.projectRoot : undefined)
  const bmadDir = located?.bmadDir ?? (boot.installed ? boot.bmadDir : undefined)
  // v7 的 setup.py 固定建 <工作区>/_bmad-output
  const outputDir = existsSync(join(workspace, DEFAULT_OUTPUT_FOLDER)) ? join(workspace, DEFAULT_OUTPUT_FOLDER) : null

  const patchText = readPatchText(patchPath)
  const data = listModules({
    skillsRoot: bundledSkillsDir(),
    registryPath: args?.registryPath,
    enabledOf: (code) => isModuleEnabled(patchText, code),
  })

  const notes = [...data.notes]
  if (boot.fresh && boot.installed) {
    notes.push(`首次使用：已用官方 setup.py 在 ${boot.projectRoot} 生成 _bmad/（各模块配置按默认值写入 config.toml，之后可让 bmad 助手修改）。`)
  }
  if (boot.error) notes.push(`BMAD 运行时初始化失败：${boot.error}`)
  if (!patchPath) notes.push('没有解析到 profile 的 cordis.patch.yml（DSH_PROFILE_DIR 未设置），开关会写不进去。')

  const result = {
    ...data,
    installed: Boolean(boot.installed),
    bmadHome: boot.projectRoot ?? runtimeRoot,
    global: false,
    workspace,
    outputDir,
    notes,
  }
  // dsh 0.2.2-rc.x 对工具输出做严格 schema 校验：声明成 string 的字段塞 null 会直接
  // 报 "value.xxx must be a string"，整次调用失败。没有的字段宁可不带。
  if (patchPath) result.patchPath = patchPath
  if (projectRoot) result.projectRoot = projectRoot
  if (bmadDir) result.bmadDir = bmadDir
  const coreVersion = data.modules.find((m) => m.code === 'core-tools')?.version
  if (coreVersion) result.coreVersion = coreVersion
  return result
}

async function runToggle(args, exec, config) {
  let code = typeof args?.module === 'string' ? args.module.trim() : ''
  const wanted = args?.enabled
  // 注意：base 里不放 patchPath。dsh 0.2.2-rc.x 会按 output.schema 严格校验，
  // patchPath 声明成 string，任何 { ...base } 分支带 null 都会被判成非法输出。
  const base = {
    status: 'noop',
    changed: false,
    module: code,
    enabled: false,
    restartRequired: false,
    notes: [],
  }
  if (!code) return { ...base, status: 'invalid', notes: ['缺少 module 参数'] }
  if (typeof wanted !== 'boolean') return { ...base, status: 'invalid', notes: ['enabled 必须是布尔值'] }

  // 兼容旧 code 与别名：core → core-tools，bmm → method，loop → bmad-loop，cis → creative
  if (code === 'core') code = 'core-tools'
  code = resolveModuleCode(loadRegistry(), code)
  base.module = code

  if (code === 'core-tools' || ALWAYS_MODULES.has(code)) {
    return {
      ...base,
      status: 'not-toggleable',
      notes: [`${code} 是所有模块的地基（始终随包提供），不参与启用/停用。`],
    }
  }

  const patchPath = resolvePatchPath(config)
  if (!patchPath) {
    return {
      ...base,
      status: 'patch-unresolved',
      notes: ['没有解析到 profile 的 cordis.patch.yml（DSH_PROFILE_DIR / DSH_HOME 都没有设置）。'],
    }
  }

  const skillsRoot = bundledSkillsDir()
  const current = enabledModuleCodes(skillsRoot)
  if (!current.includes(code)) {
    return {
      ...base,
      status: 'module-not-installed',
      notes: [
        `插件包快照里没有模块 ${code}，${wanted ? '启用' : '停用'}无从谈起。当前随包携带：${current.join(', ') || '（无）'}`,
        '7.x 的模块随插件包快照提供；可用 bmad_modules_list 查看模块与别名。',
      ],
    }
  }

  // 只改补丁：模块文件全部保留，开关只决定这个模块的 skill 参不参与 dsh（不装卸、不跑安装器）
  try {
    const result = editPatch(
      patchPath,
      (patched) => setModuleRow(patched, code, wanted),
      (reread) => isModuleEnabled(reread, code) === wanted,
    )
    const effective = isModuleEnabled(result.text, code)
    // 补丁变了就清掉宿主侧的 skill 清单缓存，下一轮对话会重新对比
    refreshSkills()
    const notes = [
      `行 id：${moduleRowId(code)}`,
      result.changed ? '已写入 cordis.patch.yml。' : '补丁里已经是目标状态，未改动补丁文件。',
      wanted
        ? '已恢复：该模块的 skill 下一轮对话会重新出现在 skill 清单里。'
        : '已停用：该模块的 skill 下一轮对话就不再出现在 skill 清单里。',
      '不用重启 dsh：补丁写完已清掉宿主的清单缓存，下一轮对话时 dsh 重新收集并下发新的 catalog；模块文件一个都没删。',
    ]
    return {
      status: effective === wanted ? 'ok' : 'verify-failed',
      changed: result.changed,
      module: code,
      enabled: effective,
      patchPath,
      restartRequired: false,
      notes,
    }
  } catch (error) {
    return {
      ...base,
      status: 'write-failed',
      patchPath,
      notes: [
        String(error?.message ?? error),
        '补丁写入失败已回滚，配置文件与工具报告保持一致。',
      ],
    }
  }
}

async function runUpdate(args, exec, config) {
  const workspace = sessionCwd(exec)
  const explicit = typeof args?.projectRoot === 'string' ? args.projectRoot.trim() : ''
  const located = locateBmad({ projectRoot: args?.projectRoot, cwd: workspace })
  const targetDir = located?.projectRoot ?? (explicit || workspace)
  const action = typeof args?.action === 'string' ? args.action : 'update'

  // 模块集合：默认注册表里全部模块（插件要"全部封装"）；只有显式传 modules=逗号串 时才按指定的装。
  const explicitModules = typeof args?.modules === 'string' ? args.modules.trim() : ''
  const modules = explicitModules
    ? explicitModules.split(',').map((s) => s.trim()).filter(Boolean)
    : loadRegistry().modules.map((m) => m.code)

  const base = {
    executed: false,
    via: '',
    command: '',
    // exitCode 只在确实拿到进程退出码时出现：dsh 会对工具输出做 schema 校验，
    // 声明成 number 的字段给 null 会被判为不合法（0.2.2-rc.5 起严格校验）。
    projectRoot: targetDir,
    stdoutTail: '',
    stderrTail: '',
    modules: [],
    notes: [],
  }

  let invocation
  try {
    invocation = buildCliInvocation({ action, targetDir, modules })
  } catch (error) {
    return { ...base, status: 'invalid', notes: [String(error?.message ?? error)] }
  }

  const commandLine = [invocation.command, ...invocation.args].join(' ')
  const afterModules = () =>
    readBundledModules(bundledSkillsDir()).map((m) => `${m.code}${m.version ? `@${m.version}` : ''}`)

  if (args?.dryRun === true) {
    return {
      ...base,
      status: 'dry-run',
      via: invocation.via,
      command: commandLine,
      modules: afterModules(),
      notes: [
        'dryRun：只组装了命令，没有执行。',
        `目标目录：${targetDir}（v7 安装器把 skill 装到该项目的 IDE skills 目录，如 .claude/skills）`,
        ...(action === 'install' ? [`模块集合（--modules）：${modules.join(', ') || '（空）'}`] : []),
      ],
    }
  }

  const result = await runInstaller({ ...invocation, cwd: targetDir })
  const notes = []
  if (action === 'install') notes.push(`模块集合（--modules）：${modules.join(', ') || '（空）'}`)
  notes.push('v7 的官方 CLI 通过 npx skills 从 GitHub 拉取模块（需要网络）；dsh 里实际使用的 skill 始终是插件包内快照，升级插件版本即可拿到新版 skill。')
  if (result.timedOut) notes.push('安装器超时（10 分钟），已终止；输出可能不完整。')
  if (!result.ok && !result.timedOut) notes.push(`安装器退出码 ${result.exitCode}，看 stderr 定位原因。`)
  if (result.ok) {
    notes.push('安装器执行完成；插件内的模块清单仍以包内快照为准，可用 bmad_modules_list 查看。')
  }

  return {
    status: result.timedOut ? 'timeout' : result.ok ? 'ok' : 'failed',
    executed: true,
    via: invocation.via,
    command: commandLine,
    // 超时 / 启动失败时安装器没给出退出码，此时省略字段而不是返回 null
    ...(typeof result.exitCode === 'number' ? { exitCode: result.exitCode } : {}),
    projectRoot: targetDir,
    stdoutTail: tail(result.stdout, 4000),
    stderrTail: tail(result.stderr, 2000),
    modules: afterModules(),
    notes,
  }
}

function tail(value, limit) {
  const content = (value ?? '').trim()
  return content.length > limit ? `…${content.slice(-limit)}` : content
}

/* -------------------------------------------------------------------- 渲染 */

function renderList(value) {
  const lines = []
  if (!value.installed) {
    lines.push(`BMAD：运行时尚未就绪（${value.projectRoot ?? value.bmadHome ?? '当前工作区'} 下没有 _bmad/）`)
    lines.push('7.x 的 _bmad/ 由官方 setup.py 生成，需要本机 Python 3.11+ 或 uv；看下方说明。')
  } else {
    lines.push(`BMAD 7.x 项目：${value.projectRoot}`)
    lines.push(`核心版本：${value.coreVersion ?? '未知'}    补丁：${value.patchPath ?? '（未解析到）'}`)
    lines.push(`工作区输出目录：${value.outputDir ?? '（未创建）'}`)
  }

  const onList = value.modules.filter((m) => m.installed && m.enabled)
  const offList = value.modules.filter((m) => m.installed && !m.enabled)
  const available = value.modules.filter((m) => !m.installed)

  if (onList.length) {
    lines.push('', `已随包提供·启用（${onList.length}）：`)
    for (const m of onList) lines.push(`  [x] ${m.code}  ${m.name}${m.version ? ` ${m.version}` : ''}`)
  }
  if (offList.length) {
    lines.push('', `已随包提供·停用（${offList.length}，其 skill 不参与 dsh）：`)
    for (const m of offList) lines.push(`  [ ] ${m.code}  ${m.name}${m.version ? ` ${m.version}` : ''}`)
  }
  if (available.length) {
    lines.push('', `注册表里有但未随包携带（${available.length}）：`)
    for (const m of available) {
      lines.push(`  + ${m.code}  ${m.name}${m.deprecated ? '  [已弃用]' : ''}`)
    }
  }
  if (value.patchPath) {
    lines.push('', `开关状态：${value.patchPath}（模块开关也在插件详情页「BMAD 设置」卡片里，同一个状态）`)
  }
  for (const note of value.notes ?? []) lines.push('', `注：${note}`)
  return lines.join('\n')
}

function renderToggle(value) {
  if (value.status !== 'ok' && value.status !== 'noop') {
    return [`模块开关未完成：${value.status}`, ...(value.notes ?? [])].join('\n')
  }
  const state = value.enabled ? '启用' : '停用'
  const lines = [
    `模块 ${value.module} 已${state}${value.changed ? '' : '（补丁本来就是该状态）'}`,
    `补丁文件：${value.patchPath}`,
  ]
  if (value.restartRequired) lines.push('需要重启 dsh 才能生效。')
  else lines.push('不用重启 dsh：下一轮对话时 dsh 会重新收集 skill 清单并下发新的 catalog。')
  for (const n of value.notes ?? []) lines.push(`注：${n}`)
  return lines.join('\n')
}

function renderUpdate(value) {
  const lines = [`安装器状态：${value.status}（${value.via || '未执行'}）`, `命令：${value.command}`]
  if (value.projectRoot) lines.push(`项目：${value.projectRoot}`)
  if (value.modules?.length) lines.push(`插件包内模块：${value.modules.join(', ')}`)
  if (value.stdoutTail) lines.push('', '--- stdout ---', value.stdoutTail)
  if (value.stderrTail) lines.push('', '--- stderr ---', value.stderrTail)
  for (const note of value.notes ?? []) lines.push('', `注：${note}`)
  return lines.join('\n')
}
