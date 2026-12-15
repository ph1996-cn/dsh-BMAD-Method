/**
 * 冒烟测试：用假的 Cordis ctx 真实跑一遍 apply() 注册的三个工具。
 * 覆盖：模块发现（已安装 + 可安装）、开关写盘与回滚、模块行的提示词注入、更新命令组装。
 *
 * 运行：npm test   （node --test test/）
 */

import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply, Config } from '../index.js'
import { ensureInstalled, readInstalledModules } from '../lib/bmad.js'
import { isModuleEnabled, moduleRows, resolvePatchPath } from '../lib/patch.js'

const HERE = dirname(fileURLToPath(import.meta.url))
// 测试样本直接用发布模板的副本：两份 _bmad 结构本来就一样，没必要手工维护第二份
const FIXTURE_ROOT = mkdtempSync(join(tmpdir(), 'dsh-BMAD-Method-fixture-'))
const FIXTURE_PROJECT = join(FIXTURE_ROOT, 'project')
cpSync(join(HERE, '..', 'bmad-home'), FIXTURE_PROJECT, { recursive: true })
const FIXTURE_PATCH = join(HERE, '..', 'fixtures', 'cordis.patch.yml')
const FIXTURE_COMMENT = '# 这一行是用户自己的注释，必须原样保留'

/** 最小 Cordis ctx：effect 立即执行，tools/systemPrompt/skills/webServer 只做登记。 */
function makeCtx() {
  const tools = new Map()
  const contexts = []
  const providers = []
  const routes = []
  return {
    tools,
    contexts,
    providers,
    routes,
    ctx: {
      effect: (fn) => fn(),
      webServer: {
        register: (route) => {
          routes.push(route)
          return () => {}
        },
      },
      tools: {
        register: (definition) => {
          tools.set(definition.name, definition)
          return () => tools.delete(definition.name)
        },
      },
      systemPrompt: {
        context: (entry) => {
          contexts.push(entry)
          return () => {}
        },
      },
      skills: {
        registerProvider: (factory) => {
          providers.push(factory({ invalidate: () => {} }))
          return () => {}
        },
      },
    },
  }
}

/** 每个用例一份独立补丁文件，避免互相污染。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-BMAD-Method-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  const patchBefore = readFileSync(FIXTURE_PATCH, 'utf8')
  writeFileSync(patchPath, patchBefore, 'utf8')
  return { patchPath, patchBefore, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const EXEC = { agent: { session: { header: { cwd: FIXTURE_PROJECT } } } }

function controller(patchPath, extra = {}) {
  const box = makeCtx()
  // bmadHome 指到 fixture 的父目录：避免命中本机真实的全局安装，让用例结果可重现
  apply(box.ctx, { patchPath, bmadHome: FIXTURE_PROJECT, ...extra })
  // 工具表上挂登记结果，用例仍是 tools.get(...) 的老写法
  box.tools.contexts = box.contexts
  box.tools.providers = box.providers
  box.tools.routes = box.routes
  return box.tools
}

test('控制面注册了三个工具', () => {
  const tools = controller(join(tmpdir(), 'unused-patch.yml'))
  assert.deepEqual([...tools.keys()].sort(), ['bmad_module_toggle', 'bmad_modules_list', 'bmad_update'])
})

test('bmad_modules_list：已安装模块来自 _bmad/，可安装模块来自注册表', async () => {
  const box = sandbox()
  try {
    const list = controller(box.patchPath).get('bmad_modules_list')
    const data = await list.execute({}, EXEC)
    const result = data

    assert.equal(result.installed, true)
    assert.equal(result.projectRoot, FIXTURE_PROJECT)
    assert.equal(result.bmadDir, join(FIXTURE_PROJECT, '_bmad'))
    assert.equal(result.coreVersion, '6.12.4')
    // 注册表优先用插件依赖里 bmad-method 自带的那份（bundled-package），
    // 依赖没落地才退回项目内包或内置快照。
    assert.ok(
      ['bundled-package', 'local-package', 'bundled-snapshot'].includes(result.registrySource),
      `注册表来源异常：${result.registrySource}`,
    )

    const byCode = new Map(result.modules.map((m) => [m.code, m]))
    assert.equal(byCode.get('bmm').installed, true)
    assert.equal(byCode.get('bmm').version, '6.12.4')
    assert.equal(byCode.get('bmm').enabled, true)
    assert.equal(byCode.get('bmm').type, 'builtin')
    assert.equal(byCode.get('core').installed, true, 'core 也要出现在清单里')
    assert.equal(byCode.get('tea').installed, true)
    assert.equal(byCode.get('tea').name, 'BMad Test Architect')
    // 七个未废弃模块 fixture 全装了
    for (const code of ['bmb', 'gds', 'cis', 'bmad-loop']) {
      assert.equal(byCode.get(code)?.installed, true, `${code} 应已安装`)
    }
    // 只剩已废弃的两个没装
    for (const code of ['automator', 'wds']) {
      assert.equal(byCode.get(code)?.installed, false, `${code} 应列为可安装未安装`)
      assert.equal(byCode.get(code)?.deprecated, true)
    }

    // list 只读取、不写 profile
    assert.equal(readFileSync(box.patchPath, 'utf8'), box.patchBefore, 'list 不该改动 profile 补丁')
    assert.equal(isModuleEnabled(readFileSync(box.patchPath, 'utf8'), 'bmm'), true)
  } finally {
    box.cleanup()
  }
})

test('冒烟：停用写入 disabled: true，再启用把它去掉，且不破坏既有注释', async () => {
  const box = sandbox()
  try {
    const tools = controller(box.patchPath)
    const toggle = tools.get('bmad_module_toggle')
    await tools.get('bmad_modules_list').execute({}, EXEC)

    // --- 停用 tea ---
    const off = await toggle.execute({ module: 'tea', enabled: false }, EXEC)
    assert.equal(off.status, 'ok')
    assert.equal(off.changed, true)
    assert.equal(off.enabled, false)

    let text = readFileSync(box.patchPath, 'utf8')
    assert.ok(text.includes('- id: bmad-module-tea'), '应写出 bmad-module-tea 条目')
    assert.match(text, /- id: bmad-module-tea\n {2}disabled: true/, '应是顶格条目 + 2 空格 disabled: true')
    assert.equal(isModuleEnabled(text, 'tea'), false)
    assert.equal(isModuleEnabled(text, 'bmm'), true, '停用 tea 不该影响 bmm')
    assert.ok(text.includes(FIXTURE_COMMENT), '用户注释必须保留')
    assert.match(text, /- id: mcp-panel\n {2}disabled: true/, '既有条目必须保留')

    // 重复停用：幂等，不改文件
    const again = await toggle.execute({ module: 'tea', enabled: false }, EXEC)
    assert.equal(again.status, 'ok')
    assert.equal(again.changed, false)

    // 列表要反映停用状态
    const listed = await tools.get('bmad_modules_list').execute({}, EXEC)
    assert.equal(listed.modules.find((m) => m.code === 'tea').enabled, false)

    // --- 重新启用 ---
    const on = await toggle.execute({ module: 'tea', enabled: true }, EXEC)
    assert.equal(on.status, 'ok')
    assert.equal(on.enabled, true)

    text = readFileSync(box.patchPath, 'utf8')
    assert.equal(isModuleEnabled(text, 'tea'), true)
    assert.ok(!text.includes('- id: bmad-module-tea'), '启用 = 覆盖条目整个删掉（回到 bundle 默认）')
    assert.equal(moduleRows(text).find((r) => r.code === 'tea'), undefined)
    assert.ok(text.includes(FIXTURE_COMMENT))
  } finally {
    box.cleanup()
  }
})

test('全新环境：第一次调 list 就用自带安装器把 BMAD 装好，不联网下载', async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-bmad-none-'))
  const prevDshHome = process.env.DSH_HOME
  const prevMinimal = process.env.DSH_BMAD_MINIMAL
  // skill 会被迁进 DSH_HOME/skills，指到临时目录，别碰用户真实的全局 skills
  process.env.DSH_HOME = join(emptyDir, 'dsh-home')
  // 生产环境装全部模块；测试只要内置的 core+bmm（外部模块要 git clone，测试不该联网）
  process.env.DSH_BMAD_MINIMAL = '1'
  try {
    const home = join(emptyDir, 'bmad-home')
    const tools = controller(join(emptyDir, 'cordis.patch.yml'), { bmadHome: home })
    const exec = { agent: { session: { header: { cwd: emptyDir } } } }

    const listed = await tools.get('bmad_modules_list').execute({}, exec)
    // 自举：插件依赖里就有 bmad-method，这里只是把它铺到全局主目录
    assert.equal(listed.installed, true)
    assert.ok(existsSync(join(home, '_bmad', '_config', 'manifest.yaml')), '应自动装出 _bmad/')
    assert.equal(existsSync(join(home, '.claude')), false, '不该留 IDE 入口目录')
    // skill 随插件包携带，走 SkillProvider 注册，不落用户目录
    assert.equal(tools.providers.length, 1, '应注册一个 skill provider')
    assert.equal(existsSync(join(emptyDir, 'dsh-home', 'skills')), false, '不往 $DSH_HOME/skills 写东西')
    const provider = tools.providers[0]
    const listed2 = await provider.list({})
    assert.equal(listed2.complete, true)
    assert.equal(listed2.candidates.length, 90, '包里带着 90 个 BMAD skill')
    assert.ok(
      listed2.candidates.every((c) => /^(bmad|gds)-/.test(c.name)),
      'candidate 名都是 bmad- / gds- 前缀',
    )
    assert.ok(
      listed2.candidates.every((c) => c.provider && c.locator?.directory && c.invocation?.modelInvocable),
      'candidate 形状要齐',
    )
    const sample = await provider.get(listed2.candidates[0], {})
    assert.equal(sample.name, listed2.candidates[0].name)
    assert.ok(sample.content.length > 0, '应取到 skill 正文')
    assert.ok(!sample.content.includes('{project-root}/_bmad/'), '正文里的 _bmad 引用应改成本机绝对路径')
    assert.ok(sample.content.includes(`${home.replace(/\\/g, '/')}/_bmad/`), '应指向全局主目录的 _bmad')
    // 占位符必须全部展开：留着字面量会让 skill 里的 uv run 命令直接报错退出（实测过）
    const reviewSkill = listed2.candidates.find((c) => c.name === 'bmad-code-review')
    assert.ok(reviewSkill, '应有 bmad-code-review')
    const reviewBody = (await provider.get(reviewSkill, {})).content
    assert.ok(!reviewBody.includes('{project-root}'), '正文不能残留 {project-root}')
    assert.ok(!reviewBody.includes('{skill-root}'), '正文不能残留 {skill-root}')
    const skillArg = reviewBody.match(/--skill (\S+)/)?.[1] ?? ''
    assert.ok(skillArg && !skillArg.includes('{'), `--skill 要展开成真路径，实际：${skillArg}`)
    assert.ok(
      reviewBody.includes(`--project-root "${home.replace(/\\/g, '/')}"`),
      '--project-root 要给 BMAD 安装目录（脚本要拼 <root>/_bmad/）',
    )
    // bmad-build 用的是带引号写法：--project-root "{project-root}"，漏改会在工作区建出 _bmad/
    const buildBody = await provider.get(
      (await provider.list({})).candidates.find((c) => c.name === 'bmad-build'),
      { cwd: emptyDir },
    )
    assert.ok(
      buildBody.content.includes(`--project-root "${home.replace(/\\/g, '/')}"`),
      '带引号的 --project-root 也必须指向 BMAD 安装目录，否则 render_skill.py 会在工作区建 _bmad/',
    )
    assert.ok(
      !buildBody.content.includes(`--project-root "${emptyDir.replace(/\\/g, '/')}"`),
      '工作区路径不能出现在 --project-root 后面',
    )
    // 传了工作区就必须展开成绝对路径：只给 `.' 时模型会自己猜，实测把产物写进了 %TEMP%
    const fakeCwd = 'D:/work/my-proj'
    const withCwd = (await provider.get(reviewSkill, { cwd: fakeCwd })).content
    assert.ok(withCwd.startsWith('> 运行环境'), '正文开头要有两个根的说明')
    assert.ok(withCwd.includes(fakeCwd), '工作区路径要展开成绝对路径')
    assert.ok(!withCwd.includes('{project-root}'), '带 cwd 时也不能残留 {project-root}')
    assert.ok(
      listed.notes.some((n) => n.includes('首次使用') && (n.includes('插件包自带') || n.includes('不联网下载'))),
      listed.notes.join(' | '),
    )
    assert.equal(existsSync(join(emptyDir, '_bmad')), false, '工作区不能落 _bmad/')
    assert.equal(existsSync(join(emptyDir, '_bmad-output')), true, '工作区应有输出目录')

    const toggled = await tools.get('bmad_module_toggle').execute({ module: 'bmm', enabled: false }, exec)
    assert.equal(toggled.status, 'ok')
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    if (prevMinimal === undefined) delete process.env.DSH_BMAD_MINIMAL
    else process.env.DSH_BMAD_MINIMAL = prevMinimal
    rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('补丁写不进去时报告 write-failed，且不留半截状态', async () => {
  const box = sandbox()
  try {
    // 把补丁路径指向一个目录：读/写都会失败
    const tools = controller(box.patchPath + '/nope')
    const result = await tools.get('bmad_module_toggle').execute({ module: 'tea', enabled: false }, EXEC)
    assert.equal(result.status, 'write-failed')
    assert.equal(result.changed, false)
    assert.ok(result.notes.length > 0)
    // 原补丁文件保持原样
    assert.equal(readFileSync(box.patchPath, 'utf8'), readFileSync(FIXTURE_PATCH, 'utf8'))
  } finally {
    box.cleanup()
  }
})

test('bmad_update dryRun 只组装命令：带用户名、语言固定简体中文、输出目录默认', async () => {
  const box = sandbox()
  try {
    const tools = controller(box.patchPath)
    const result = await tools.get('bmad_update').execute({ dryRun: true, userName: '张伟' }, EXEC)
    assert.equal(result.status, 'dry-run')
    assert.equal(result.executed, false)
    assert.ok(result.command.includes('install'))
    assert.ok(result.command.includes('--action update'))
    assert.ok(result.command.includes(FIXTURE_PROJECT))
    assert.ok(result.command.includes('--user-name 张伟'), '用户自己设置的用户名要传给安装器')
    assert.ok(result.command.includes('--communication-language 简体中文'), '沟通语言固定简体中文')
    assert.ok(result.command.includes('--document-output-language 简体中文'), '文档语言固定简体中文')
    assert.ok(result.command.includes('--output-folder _bmad-output'), '输出目录按默认 _bmad-output')
    assert.ok(result.command.includes('--no-shims'), '默认不铺任何 IDE 接入文件')
    // 默认把注册表里未废弃的模块一次装齐（插件要"全部封装"）
    const all = result.command.match(/--modules (\S+)/)?.[1] ?? ''
    for (const code of ['core', 'bmm', 'bmb', 'cis', 'tea', 'gds', 'bmad-loop']) {
      assert.ok(all.split(',').includes(code), `--modules 应包含 ${code}，实际 ${all}`)
    }
    assert.ok(!all.includes('automator'), '已废弃模块不装')
    assert.deepEqual(
      // 外部模块的 config.yaml 里版本自带 v（安装器写的），比对时统一去掉
      result.modules.map((m) => m.replace('@v', '@')).sort(),
      ['bmad-loop@0.13.2','bmb@2.2.2','bmm@6.12.4','cis@0.3.2','core@6.12.4','gds@0.7.2','tea@1.27.2'].sort(),
      '报告的模块清单应反映已装 + 本次要装的全部模块',
    )
  } finally {
    box.cleanup()
  }
})

test('volatile 设置项按 .get() 取值：自举、列表、更新命令和开关都拿到真实字符串', async () => {
  const box = sandbox()
  const ws = mkdtempSync(join(tmpdir(), 'dsh-bmad-ws-'))
  const wsToggle = mkdtempSync(join(tmpdir(), 'dsh-bmad-ws-'))
  const home = mkdtempSync(join(tmpdir(), 'dsh-bmad-home-'))
  const ref = (value) => ({ get: () => value })
  try {
    const tools = controller(box.patchPath, {
      bmadHome: home,
      userName: ref('李雷'),
      language: ref('English'),
      outputFolder: ref('_artifacts'),
    })
    const exec = { agent: { session: { header: { cwd: ws } } } }
    const listed = await tools.get('bmad_modules_list').execute({}, exec)
    assert.equal(listed.installed, true)
    assert.equal(listed.outputDir, join(ws, '_artifacts'))
    assert.ok(existsSync(join(ws, '_artifacts')), '列表应按设置项创建自定义输出目录')
    assert.match(readFileSync(join(home, '_bmad', 'core', 'config.yaml'), 'utf8'), /user_name:\s*李雷/)
    assert.match(readFileSync(join(home, '_bmad', 'config.user.toml'), 'utf8'), /user_name = "李雷"/)

    const dry = await tools.get('bmad_update').execute({ dryRun: true }, exec)
    assert.equal(dry.status, 'dry-run')
    assert.ok(dry.command.includes('--communication-language English'))
    assert.ok(dry.command.includes('--document-output-language English'))
    assert.ok(dry.command.includes('--output-folder _artifacts'))
    assert.ok(!dry.command.includes('[object Object]'), 'volatile 引用不能被直接拼进命令')

    const toggleExec = { agent: { session: { header: { cwd: wsToggle } } } }
    const toggled = await tools.get('bmad_module_toggle').execute({ module: 'tea', enabled: true }, toggleExec)
    assert.equal(toggled.status, 'ok')
    assert.ok(existsSync(join(wsToggle, '_artifacts')), '开关也应按设置项建输出目录')
  } finally {
    box.cleanup()
    for (const dir of [ws, wsToggle, home]) rmSync(dir, { recursive: true, force: true })
  }
})

test('core 是地基模块，不参与开关', async () => {
  const box = sandbox()
  try {
    const result = await controller(box.patchPath)
      .get('bmad_module_toggle')
      .execute({ module: 'core', enabled: false }, EXEC)
    assert.equal(result.status, 'not-toggleable')
    assert.equal(result.changed, false)
    assert.equal(readFileSync(box.patchPath, 'utf8'), readFileSync(FIXTURE_PATCH, 'utf8'))
  } finally {
    box.cleanup()
  }
})

test('只挂一个实例：包内补丁不再为每个模块开行（否则插件页会有一堆同名组件）', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(moduleRows(patch).length, 0, '包内补丁不该声明模块行')
  assert.equal((patch.match(/- id: bmad-method\b/g) ?? []).length, 1, '只挂控制面一行')

  const { ctx, tools } = makeCtx()
  apply(ctx, { projectRoot: FIXTURE_PROJECT })
  assert.deepEqual(
    [...tools.keys()].sort(),
    ['bmad_module_toggle', 'bmad_modules_list', 'bmad_update'],
    '一个实例就把三个工具都注册好',
  )
})

test('默认一次装齐：不传模块集合也装全部未废弃模块', async () => {
  const box = sandbox()
  try {
    const result = await controller(box.patchPath).get('bmad_update').execute({ dryRun: true }, EXEC)
    assert.equal(result.status, 'dry-run')
    const line = result.command.match(/--modules (\S+)/)?.[1] ?? ''
    const codes = line.split(',')
    for (const code of ['core', 'bmm', 'bmb', 'cis', 'tea', 'gds', 'bmad-loop']) {
      assert.ok(codes.includes(code), `--modules 应包含 ${code}，实际 ${line}`)
    }
    for (const code of ['automator', 'wds']) {
      assert.ok(!codes.includes(code), `已废弃的 ${code} 不该装`)
    }
  } finally {
    box.cleanup()
  }
})

test('全局安装：工作区只多出 _bmad-output，不出现 _bmad / .agent', async () => {
  const box = sandbox()
  const ws = mkdtempSync(join(tmpdir(), 'dsh-bmad-ws-'))
  const globalHome = mkdtempSync(join(tmpdir(), 'dsh-bmad-home-'))
  try {
    cpSync(join(FIXTURE_PROJECT, '_bmad'), join(globalHome, '_bmad'), { recursive: true })
    const exec = { agent: { session: { header: { cwd: ws } } } }
    const listed = await controller(box.patchPath, { bmadHome: globalHome })
      .get('bmad_modules_list')
      .execute({}, exec)

    assert.equal(listed.installed, true)
    assert.equal(listed.global, true)
    assert.equal(listed.projectRoot, globalHome, '模块来自全局主目录')
    assert.equal(listed.outputDir, join(ws, '_bmad-output'))
    assert.ok(existsSync(join(ws, '_bmad-output')), '装好插件后工作区应自动有 _bmad-output')
    assert.ok(!existsSync(join(ws, '_bmad')), '工作区不应出现 _bmad')
    assert.ok(!existsSync(join(ws, '.agent')), '工作区不应出现 .agent')
  } finally {
    box.cleanup()
    rmSync(ws, { recursive: true, force: true })
    rmSync(globalHome, { recursive: true, force: true })
  }
})

test('设置页：导出 Config schema，三个设置项都在、全部 volatile 且语言默认简体中文', () => {
  assert.ok(Config, '缺少 export const Config，设置页就没有表单可渲染')
  const json = JSON.parse(JSON.stringify(Config))
  const fields = Object.values(json.refs ?? {}).filter(
    (item) => item && item.type === 'string' && item.meta?.description,
  )
  assert.equal(fields.length, 3, `应投影出 3 个设置项（用户名/语言/输出目录），实际 ${fields.length}`)
  // 少了 volatile，Host 的 settings.describe() 会把整个条目丢掉（dsh-settings/lib/index.js volatileForm）。
  assert.ok(
    fields.every((item) => item.meta.volatile === true),
    '每个设置项都必须 .volatile()，否则不进 settings 文档、插件页拿不到命名空间',
  )
  assert.ok(
    fields.some((item) => item.meta.default === '简体中文'),
    '语言默认值应为简体中文',
  )
})

test('模块停用后，它的 skill 不再列出；core 的始终可用', async () => {
  const box = sandbox()
  try {
    const tools = controller(box.patchPath)
    const provider = tools.providers[0]
    // 宿主按 provider.name 注册、并要求 candidate.provider 与它一字不差
    assert.equal(provider.name, 'bmad', 'provider 必须有 name 属性，否则宿主把它注册成 undefined')
    const before = await provider.list({})
    assert.equal(before.candidates.length, 90, '默认把包里 90 个 skill 全列出来')
    assert.ok(
      before.candidates.every((c) => c.provider === 'bmad'),
      'candidate.provider 必须等于 provider.name，否则宿主拒绝整份清单',
    )
    assert.ok(before.candidates.some((c) => c.name === 'bmad-agent-analyst'), 'bmm 的 skill 在')

    const off = await tools.get('bmad_module_toggle').execute({ module: 'bmm', enabled: false }, EXEC)
    assert.equal(off.status, 'ok')

    const after = await provider.list({})
    // skills/manifest.json：core 8 / bmm 21 / bmb 5 / cis 10 / tea 10 / gds 33 / bmad-loop 3 = 90
    assert.equal(after.candidates.length, 69, 'bmm 的 21 个 skill 应被收走，剩 69 个')
    assert.ok(!after.candidates.some((c) => c.name === 'bmad-agent-analyst'), 'bmm 的 skill 不该再出现')
    assert.ok(after.candidates.some((c) => c.name === 'bmad-tea'), '没停用的 tea 模块 skill 仍在')
    assert.ok(after.candidates.some((c) => c.name === 'bmad-help'), 'core 的 skill 永远可用')
  } finally {
    box.cleanup()
  }
})

/** 打一次插件自带的 HTTP 接口：GET/POST 都走同一个 handler。 */
function callApi(route, { method = 'GET', url = '/api/bmad-method/modules', body, headers = {} } = {}) {
  return new Promise((resolve) => {
    let status = 0
    const req = {
      method,
      url,
      headers,
      on: (event, cb) => {
        if (event === 'data' && body !== undefined) cb(Buffer.from(JSON.stringify(body)))
        if (event === 'end') cb()
        return req
      },
    }
    const res = {
      writeHead: (code) => {
        status = code
      },
      end: (chunk) => {
        const payload = String(chunk ?? '')
        resolve({ status, body: payload ? JSON.parse(payload) : null })
      },
    }
    route.handler(req, res)
  })
}

test('运行期没有 DSH_PROFILE_DIR：从 ~/.dsh/profiles 里扫出挂着本插件的那个补丁', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-bmad-home-'))
  const profileDir = join(home, 'profiles', 'work') // 故意不叫默认的 desktop
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'cordis.patch.yml'), readFileSync(FIXTURE_PATCH, 'utf8'))
  writeFileSync(
    join(profileDir, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['dsh-bmad-method'] } } }),
  )
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
    DSH_PROFILE: process.env.DSH_PROFILE,
    DSH_BMAD_PATCH_PATH: process.env.DSH_BMAD_PATCH_PATH,
  }
  try {
    // dsh 宿主进程不继承 shell 的这几个变量，这里原样模拟
    delete process.env.DSH_PROFILE_DIR
    delete process.env.DSH_PROFILE
    delete process.env.DSH_BMAD_PATCH_PATH
    process.env.DSH_HOME = home
    assert.equal(
      resolvePatchPath({}),
      join(profileDir, 'cordis.patch.yml'),
      '要靠 profile 的 bundles 认领，而不是靠环境变量猜 desktop',
    )

    // 没有 profile 挂本插件时返回 null，调用方要报错而不是写错文件
    rmSync(join(profileDir, 'package.json'))
    assert.equal(resolvePatchPath({}), null)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  }
})

test('包内自带 BMAD 运行时：全新机器秒装七个模块，用户名/语言直接写进配置', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bmad-tpl-test-'))
  const t0 = Date.now()
  const result = await ensureInstalled({
    bmadHome: home,
    userName: '李雷',
    language: '简体中文',
    outputFolder: '_bmad-output',
  })
  const elapsed = Date.now() - t0
  assert.equal(result.installed, true)
  assert.equal(result.viaTemplate, true, '应该走包内模板，而不是跑安装器')
  assert.ok(elapsed < 5000, `应该秒装，实际 ${elapsed}ms`)

  const bmad = join(home, '_bmad')
  assert.ok(existsSync(join(bmad, '_config', 'manifest.yaml')), 'manifest 要就位')
  const codes = readInstalledModules(bmad).map((m) => m.code)
  for (const code of ['core', 'bmm', 'bmb', 'cis', 'tea', 'gds', 'bmad-loop']) {
    assert.ok(codes.includes(code), `应装好 ${code}，实际 ${codes.join(',')}`)
  }
  // 安装器原本负责把用户设置写进每个 config，模板这条路要自己补上
  assert.match(readFileSync(join(bmad, 'core', 'config.yaml'), 'utf8'), /user_name:\s*李雷/)
  assert.match(readFileSync(join(bmad, 'bmm', 'config.yaml'), 'utf8'), /user_name:\s*李雷/)
  assert.match(readFileSync(join(bmad, 'config.user.toml'), 'utf8'), /user_name = "李雷"/)
  // gds 与 bmm 都定义 planning_artifacts / implementation_artifacts / project_knowledge，
  // BMAD 的 render_skill.py 会报 ambiguous config value 直接 HALT；这里按 bmm 优先消歧。
  const centralToml = readFileSync(join(bmad, 'config.toml'), 'utf8')
  const liveKeys = centralToml
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*#/.test(line) &&
        /^\s*(implementation_artifacts|planning_artifacts|project_knowledge)\s*=/.test(line),
    )
  assert.equal(liveKeys.length, 3, `同名键只该留一份，实际 ${liveKeys.length} 条`)
  assert.ok(
    centralToml.includes('# 与 modules.bmm 的 implementation_artifacts 重名'),
    'gds 那几行应被注释掉，并写明为什么',
  )
  // 同一个坑在各模块自己的 config.yaml 里也存在：render_skill.py 是扫整棵 _bmad/ 找同名键，
  // 只看 config.toml 不够。gds/config.yaml 那三行也必须注释掉，否则 /bmad-build 第一行就 HALT。
  const gdsYaml = readFileSync(join(bmad, 'gds', 'config.yaml'), 'utf8')
  const liveGdsKeys = gdsYaml
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*#/.test(line) &&
        /^\s*(implementation_artifacts|planning_artifacts|project_knowledge)\s*:/.test(line),
    )
  assert.equal(liveGdsKeys.length, 0, `gds/config.yaml 的同名键必须全部注释，实际还剩 ${liveGdsKeys.length} 条`)
  assert.match(readFileSync(join(bmad, 'bmm', 'config.yaml'), 'utf8'), /^implementation_artifacts:/m, 'bmm 的那份要留着')
  // 产物路径不能带 {project-root}：render_skill.py 会拿 --project-root（我们传的是 BMAD 主目录）
  // 去替换，于是产物全落到主目录。留相对路径，模型按工作区解析才对。
  const centralTomlAfter = readFileSync(join(bmad, 'config.toml'), 'utf8')
  assert.doesNotMatch(centralTomlAfter, /\{project-root\}\/_bmad-output/, 'config.toml 的产物路径不该再带 {project-root}')
  assert.match(centralTomlAfter, /implementation_artifacts\s*=\s*"_bmad-output\/implementation-artifacts"/, '产物路径应留成相对工作区的形式')
  assert.match(centralTomlAfter, /bmad_builder_output_folder\s*=\s*"_bmad-output\/skills"/, 'skills/ 类产物要挪到 _bmad-output/skills，不能写工作区的 skills/')
  // scripts/_config 是只读大件（合计 309K）：用 junction 指回包内，不往用户目录复制副本，
  // 升级插件时 node_modules 被换掉、链接自动跟到新版。
  assert.equal(lstatSync(join(bmad, 'scripts')).isSymbolicLink(), true, 'scripts 应是 junction，不该整份复制')
  assert.equal(lstatSync(join(bmad, '_config')).isSymbolicLink(), true, '_config 应是 junction，不该整份复制')
  // 会被写入用户答案的配置必须是真文件
  assert.equal(lstatSync(join(bmad, 'config.toml')).isFile(), true, 'config.toml 要是真文件')
  assert.deepEqual(readdirSync(home), ['_bmad'], '主目录只该有 _bmad，不铺 IDE 目录')
})

test('插件页模块开关接口：GET 列模块，POST 写 disabled: true 并可读回', async () => {
  const box = sandbox()
  try {
    const tools = controller(box.patchPath)
    const route = tools.routes.find((r) => r.path === '/api/bmad-method')
    assert.ok(route, '应注册 /api/bmad-method 接口（插件页卡片靠它读写模块开关）')

    const list = await callApi(route)
    assert.equal(list.status, 200)
    assert.equal(list.body.ok, true)
    const byCode = (data) => Object.fromEntries((data.modules ?? []).map((m) => [m.code, m]))
    assert.equal(byCode(list.body).tea.enabled, true, '默认是启用')
    assert.equal(byCode(list.body).tea.toggleable, true, '已安装且有插件行的模块可以开关')
    assert.equal(byCode(list.body).core.toggleable, false, 'core 是地基，不给开关')

    const off = await callApi(route, {
      method: 'POST',
      url: '/api/bmad-method/toggle',
      body: { module: 'tea', enabled: false },
    })
    assert.equal(off.status, 200)
    assert.equal(off.body.ok, true)
    assert.equal(byCode(off.body).tea.enabled, false, '接口返回的新状态要立刻反映停用')
    assert.match(readFileSync(box.patchPath, 'utf8'), /- id: bmad-module-tea\n {2}disabled: true/)

    const back = await callApi(route, {
      method: 'POST',
      url: '/api/bmad-method/toggle',
      body: { module: 'tea', enabled: true },
    })
    assert.equal(back.body.ok, true)
    assert.equal(byCode(back.body).tea.enabled, true)
    assert.ok(!readFileSync(box.patchPath, 'utf8').includes('- id: bmad-module-tea'), '启用后整条消失')

    const crossSite = await callApi(route, { headers: { origin: 'https://evil.example', host: '127.0.0.1:1' } })
    assert.equal(crossSite.status, 403, '跨站来源必须被拒绝')
  } finally {
    box.cleanup()
  }
})

test('打开卡片就自举：GET /modules 自己把 BMAD 装好，用户不用点任何东西', async () => {
  const box = sandbox()
  try {
    const tools = controller(box.patchPath)
    const route = tools.routes.find((r) => r.path === '/api/bmad-method')
    // 第一次打开卡片：本机还没有 BMAD，GET 之后应该已经装好
    const first = await callApi(route, { method: 'GET', url: '/api/bmad-method/modules' })
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    assert.ok(Array.isArray(first.body.modules) && first.body.modules.length > 0)
    for (const code of ['bmm', 'core', 'tea', 'gds']) {
      assert.ok(
        first.body.modules.some((m) => m.code === code && m.installed),
        `${code} 打开卡片后应已是已安装，实际：${JSON.stringify(first.body.modules.map((m) => [m.code, m.installed]))}`,
      )
    }
  } finally {
    box.cleanup()
  }
})

test('engines.dsh 每个 0.2.x / 0.3.x 段都要有预发布分支，否则 semver 不认 0.2.x-rc.y / 0.3.0-rc.y', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const range = pkg.engines?.dsh
  assert.ok(range, 'package.json 必须声明 engines.dsh')

  // node-semver 的坑：预发布版本只有「范围里存在元组相同、且自身带预发布标签的比较符」才被放行。
  // 所以 >=0.2.0-rc.1 <0.3.0 这种写法匹配不到 0.2.1-rc.5 / 0.2.2-rc.1 —— 用户实际在跑的版本反而不在范围内。
  // 这里不做完整 semver 求值（不为一条断言引依赖），只守住「每段都得有预发布分支」这个不变量。
  for (const minor of ['0.2.1', '0.2.2', '0.3.0']) {
    assert.ok(
      new RegExp(`>=?\\s*${minor.replace(/\./g, '\\.')}-rc\\.\\d+`).test(range),
      `engines.dsh 必须显式列出 ${minor} 的预发布分支（当前：${range}）`,
    )
  }
  assert.ok(
    /<\s*0\.2\.2\s/.test(range),
    `engines.dsh 需要把 0.2.1 段收在 <0.2.2 之前，再和 0.2.2 分支用 || 拼（当前：${range}）`,
  )
  assert.ok(
    /<\s*0\.4\.0-0/.test(range),
    `engines.dsh 需要把 0.3 段收在 <0.4.0-0 之前（当前：${range}）`,
  )

  // 插件市场读 dsh.engines.dsh，dsh 本体读顶层 engines.dsh；两处必须同值，
  // 否则市场牌子上写的兼容范围会和实际校验判得不一样。
  assert.equal(
    pkg.dsh?.engines?.dsh,
    range,
    "dsh.engines.dsh 必须与顶层 engines.dsh 完全一致",
  )
})

/* --------------------------------------------------- 工具输出要过 output.schema */

// dsh 0.2.2-rc.x 起对工具输出做严格 JSON Schema 校验：声明成 string / number / boolean 的字段
// 塞 null 会直接判「tool returned invalid output」，整次调用失败（rc.5 上实测过 bmad_update 的 exitCode）。
// 这里按各工具的 output.schema 把典型分支都过一遍，守住「可选字段宁可不给，也别给 null」。
function assertSchemaTypes(tools, toolName, value) {
  const schema = tools.get(toolName)?.output?.schema
  assert.ok(schema, `${toolName} 应该声明 output.schema`)
  for (const [key, rule] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue
    const actual = value[key]
    switch (rule.type) {
      case 'string':
        assert.equal(
          typeof actual,
          'string',
          `${toolName}.${key} 声明为 string，实际是 ${JSON.stringify(actual)}`,
        )
        break
      case 'boolean':
        assert.equal(
          typeof actual,
          'boolean',
          `${toolName}.${key} 声明为 boolean，实际是 ${JSON.stringify(actual)}`,
        )
        break
      case 'number':
        assert.equal(
          typeof actual,
          'number',
          `${toolName}.${key} 声明为 number，实际是 ${JSON.stringify(actual)}`,
        )
        break
      case 'array': {
        assert.ok(
          Array.isArray(actual),
          `${toolName}.${key} 声明为 array，实际是 ${JSON.stringify(actual)}`,
        )
        const itemType = rule.items?.type
        if (itemType === 'string') {
          for (const item of actual) {
            assert.equal(typeof item, 'string', `${toolName}.${key}[] 的元素应为 string`)
          }
        } else if (itemType === 'object') {
          for (const item of actual) {
            assert.ok(item && typeof item === 'object', `${toolName}.${key}[] 的元素应为 object`)
          }
        }
        break
      }
      default:
        break
    }
  }
}

test('工具输出每个字段都符合 output.schema：可选字段宁可缺席，也不返回 null', async () => {
  const box = sandbox()
  const noBmad = mkdtempSync(join(tmpdir(), 'dsh-bmad-empty-'))
  // 用文件占住 bmadHome：自举必然失败，locate 的三条路都找不到 _bmad，才测得到「未安装」形态
  const blocker = join(noBmad, 'not-a-dir')
  writeFileSync(blocker, 'blocked', 'utf8')
  const emptyExec = { agent: { session: { header: { cwd: noBmad } } } }
  try {
    const tools = controller(box.patchPath)
    const emptyTools = controller(box.patchPath, { bmadHome: blocker })
    const list = tools.get('bmad_modules_list')
    const toggle = tools.get('bmad_module_toggle')
    const update = tools.get('bmad_update')
    const emptyList = await emptyTools
      .get('bmad_modules_list')
      .execute({ projectRoot: noBmad }, emptyExec)

    const dry = await update.execute({ dryRun: true }, EXEC)
    assert.equal(dry.status, 'dry-run')
    assert.ok(
      !Object.hasOwn(dry, 'exitCode'),
      'dryRun 没有进程退出码，不该带 exitCode（null 过不了 number 校验）',
    )

    const branches = [
      // 已安装 / 找不到 _bmad 两种列表形态
      ['bmad_modules_list', await list.execute({}, EXEC)],
      ['bmad_modules_list', emptyList],
      // 缺 module、enabled 非布尔、core、正常停用、模块不存在
      ['bmad_module_toggle', await toggle.execute({ enabled: true }, EXEC)],
      ['bmad_module_toggle', await toggle.execute({ module: 'tea', enabled: 'yes' }, EXEC)],
      ['bmad_module_toggle', await toggle.execute({ module: 'core', enabled: false }, EXEC)],
      ['bmad_module_toggle', await toggle.execute({ module: 'tea', enabled: false }, EXEC)],
      ['bmad_module_toggle', await toggle.execute({ module: 'nope', enabled: false }, EXEC)],
      ['bmad_update', dry],
    ]
    for (const [name, value] of branches) assertSchemaTypes(tools, name, value)

    // 找不到 _bmad 时 installed=false，那几个声明成 string 的字段要整个缺席而不是 null
    const empty = branches[1][1]
    assert.equal(empty.installed, false)
    for (const key of ['projectRoot', 'bmadDir', 'coreVersion']) {
      assert.ok(
        !Object.hasOwn(empty, key),
        `未安装时 ${key} 应省略，实际是 ${JSON.stringify(empty[key])}`,
      )
    }
    // 早退分支不该带 patchPath（runToggle 的 base 里不再放 null）
    assert.ok(!Object.hasOwn(branches[2][1], 'patchPath'), '缺 module 的分支不该带 patchPath')
    assert.ok(!Object.hasOwn(branches[3][1], 'patchPath'), 'enabled 非布尔的分支不该带 patchPath')
    assert.ok(!Object.hasOwn(branches[4][1], 'patchPath'), 'core 不可开关的分支不该带 patchPath')
  } finally {
    box.cleanup()
    rmSync(noBmad, { recursive: true, force: true })
  }
})
