/**
 * v7 桥接层测试：node --test（离线可跑；provider.get / bmad_modules_list 会真实调本机
 * Python 3.11+ 跑官方 setup.py 生成 _bmad/，全部在 mkdtemp 出来的临时工作区里，不碰真实用户目录）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

import { apply } from '../index.js'
import {
  ALWAYS_MODULES,
  buildAnswersToml,
  listModules,
  locateBmad,
  readBundledModules,
  resolveModuleCode,
  buildCliInvocation,
  ensurePythonScriptRunner,
  venvPython,
} from '../lib/bmad.js'
import { isModuleEnabled } from '../lib/patch.js'
import { bundledSkillsDir, rewriteBody } from '../lib/skills.js'

const FIXTURE_PATCH = new URL('../fixtures/cordis.patch.yml', import.meta.url)

function tempDir(t, prefix = 'bmad7-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    const target = resolve(dir)
    const root = resolve(tmpdir()) + sep
    assert.ok(target.startsWith(root) && target !== resolve(tmpdir()), `拒绝清理意外路径：${target}`)
    rmSync(target, { recursive: true, force: true })
  })
  return dir
}

function harness(t, { patch, patchPath } = {}) {
  const dir = tempDir(t)
  const file = patchPath ?? join(dir, 'cordis.patch.yml')
  if (patch !== undefined && patchPath === undefined) writeFileSync(file, patch, 'utf8')
  else if (patchPath === undefined) cpSync(FIXTURE_PATCH, file)

  const tools = new Map()
  const routes = []
  const state = { provider: null, invalidations: 0 }
  const ctx = {
    effect(fn) {
      return fn()
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => {}
      },
    },
    skills: {
      registerProvider(factory) {
        state.provider = factory({
          invalidate() {
            state.invalidations += 1
          },
        })
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  apply(ctx, { patchPath: file })
  return { dir, patchPath: file, tools, routes, provider: state.provider, state }
}

const exec = (cwd) => ({ agent: { session: { header: { cwd } } } })

async function serve(t, routes) {
  const server = http.createServer((req, res) => {
    const route = routes.find((r) => String(req.url).startsWith(r.path))
    if (!route) {
      res.statusCode = 404
      res.end()
      return
    }
    void route.handler(req, res)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  return `http://127.0.0.1:${server.address().port}`
}

test('快照：6 个模块记录、39 个 skill、注册表 7 个模块（founder 未随包）', () => {
  const mods = readBundledModules(bundledSkillsDir())
  assert.deepEqual(
    mods.map((m) => m.code).sort(),
    ['bmad-loop', 'core-tools', 'creative', 'method', 'tea', 'toolsmith'],
  )
  const byCode = Object.fromEntries(mods.map((m) => [m.code, m]))
  assert.equal(byCode.method.version, '7.2.1')
  assert.equal(byCode.tea.version, '4.10.3')
  assert.equal(mods.reduce((n, m) => n + m.skills.length, 0), 39)
  assert.ok(byCode.method.skills.includes('bmad-build'))
  assert.ok(byCode['core-tools'].skills.includes('bmad'))
  assert.ok(ALWAYS_MODULES.has('core-tools'))

  const data = listModules({ skillsRoot: bundledSkillsDir() })
  assert.equal(data.installed, true)
  assert.equal(data.registrySource, 'bundled-package')
  const map = Object.fromEntries(data.modules.map((m) => [m.code, m]))
  assert.deepEqual(Object.keys(map).sort(), ['bmad-loop', 'core-tools', 'creative', 'founder', 'method', 'tea', 'toolsmith'])
  assert.equal(map.founder.installed, false)
  assert.equal(map['core-tools'].always, true)
  assert.equal(map['core-tools'].enabled, true)
  assert.equal(map.method.toggleable, true)
  assert.equal(resolveModuleCode({ modules: data.modules }, 'bmm'), 'method')
  assert.equal(resolveModuleCode({ modules: data.modules }, 'cis'), 'creative')
})

test('注册：三个工具 + provider + 设置卡片 API', (t) => {
  const h = harness(t)
  assert.deepEqual([...h.tools.keys()].sort(), ['bmad_module_toggle', 'bmad_modules_list', 'bmad_update'])
  assert.equal(h.provider?.name, 'bmad')
  assert.equal(h.routes.length, 1)
  assert.equal(h.routes[0].path, '/api/bmad-method')
})

test('skill 清单：无 uv 也能用；只列 39 个可调用 skill，不列 bmod-* 记录', async (t) => {
  const h = harness(t)
  const listed = await h.provider.list({})
  assert.equal(listed.complete, true)
  assert.equal(listed.candidates.length, 39)
  assert.ok(listed.candidates.every((c) => !c.name.startsWith('bmod-')))
  const names = listed.candidates.map((c) => c.name)
  assert.ok(names.includes('bmad-build'))
  assert.ok(names.includes('bmad-creative-agent-director'))
  assert.ok(names.includes('bmad-tea'))
  assert.ok(names.includes('bmad-loop-setup'))
})

test('skill 正文：占位符展开 + 工作区运行时按需生成（真实 setup.py）', { timeout: 180000 }, async (t) => {
  const h = harness(t)
  const workspace = tempDir(t, 'bmad7-ws-')
  const listed = await h.provider.list({})
  const candidate = listed.candidates.find((c) => c.name === 'bmad-build')
  const got = await h.provider.get(candidate, { cwd: workspace })
  assert.ok(got.content.length > 200)
  assert.ok(!got.content.includes('{project-root}'))
  assert.ok(!got.content.includes('{skill-root}'))
  const ws = workspace.replace(/\\/g, '/').replace(/\/+$/, '')
  assert.ok(got.content.startsWith('> 运行环境：BMAD 7.x 项目根'), '正文开头应有运行环境提示')
  assert.ok(got.content.includes(`\`${ws}\``), '工作区路径应展开为正斜杠绝对路径')

  // 首次 get 触发官方 setup.py：<workspace>/_bmad/config.toml 落盘
  const configPath = join(workspace, '_bmad', 'config.toml')
  assert.ok(existsSync(configPath), `应生成 ${configPath}`)
  const config = readFileSync(configPath, 'utf8')
  assert.ok(config.includes('[core]'), 'config.toml 应含 [core] 表')
  assert.ok(config.length > 20)

  // 第二次 get：不再重复生成，且正文仍完整
  const again = await h.provider.get(candidate, { cwd: workspace })
  assert.ok(again.content.length > 200)

  // 其它模块的 skill 自己的 scripts 目录也在
  const tea = listed.candidates.find((c) => c.name === 'bmad-tea')
  const teaGot = await h.provider.get(tea, { cwd: workspace })
  assert.ok(teaGot.content.includes('bmad-tea'), 'skill 目录路径应指向包内自己的目录')
})

test('模块开关：停用 method 后其 13 个 skill 消失，其它模块不受影响；重新启用恢复', async (t) => {
  const h = harness(t)
  const before = await h.provider.list({})
  assert.equal(before.candidates.length, 39)

  const off = await h.tools.get('bmad_module_toggle').execute({ module: 'method', enabled: false }, exec(h.dir))
  assert.equal(off.status, 'ok')
  assert.equal(off.changed, true)
  assert.equal(off.enabled, false)
  assert.equal(off.restartRequired, false)
  const patch = readFileSync(h.patchPath, 'utf8')
  assert.ok(patch.includes('- id: bmad-module-method'))
  assert.equal(isModuleEnabled(patch, 'method'), false)
  // 原补丁首行注释必须保留
  assert.ok(patch.split('\n')[0].startsWith('#'), '用户注释应保留')
  assert.ok(h.state.invalidations >= 1, '写完应让宿主清单缓存失效')

  const after = await h.provider.list({})
  assert.equal(after.candidates.length, 39 - 13)
  const names = after.candidates.map((c) => c.name)
  assert.ok(!names.includes('bmad-build'))
  assert.ok(names.includes('bmad-tea'), 'tea 不应受影响')
  assert.ok(names.includes('bmad-creative-agent-director'), 'creative 不应受影响')

  const noop = await h.tools.get('bmad_module_toggle').execute({ module: 'method', enabled: false }, exec(h.dir))
  assert.equal(noop.status, 'ok')
  assert.equal(noop.changed, false)

  const on = await h.tools.get('bmad_module_toggle').execute({ module: 'bmm', enabled: true }, exec(h.dir))
  assert.equal(on.status, 'ok')
  assert.equal(on.module, 'method', '别名 bmm 应解析成 method')
  assert.equal(on.changed, true)
  assert.equal(isModuleEnabled(readFileSync(h.patchPath, 'utf8'), 'method'), true)
  assert.equal((await h.provider.list({})).candidates.length, 39)
})

test('模块开关边界：core-tools 不可停用、未随包模块报 module-not-installed、写失败报 write-failed', async (t) => {
  const h = harness(t)
  const core = await h.tools.get('bmad_module_toggle').execute({ module: 'core-tools', enabled: false }, exec(h.dir))
  assert.equal(core.status, 'not-toggleable')
  const coreOld = await h.tools.get('bmad_module_toggle').execute({ module: 'core', enabled: false }, exec(h.dir))
  assert.equal(coreOld.status, 'not-toggleable')
  assert.equal(coreOld.module, 'core-tools')
  const missing = await h.tools.get('bmad_module_toggle').execute({ module: 'founder', enabled: true }, exec(h.dir))
  assert.equal(missing.status, 'module-not-installed')
  const invalid = await h.tools.get('bmad_module_toggle').execute({ module: 'method', enabled: 'no' }, exec(h.dir))
  assert.equal(invalid.status, 'invalid')

  const dir = tempDir(t)
  const badTarget = join(dir, 'patch-is-a-directory')
  const blockedH = harness(t, { patchPath: badTarget })
  // 造一个同名目录让 patch 写入失败
  const { mkdirSync } = await import('node:fs')
  mkdirSync(badTarget)
  const failed = await blockedH.tools.get('bmad_module_toggle').execute({ module: 'method', enabled: false }, exec(dir))
  assert.equal(failed.status, 'write-failed')
  assert.equal(failed.changed, false)
  assert.ok(failed.notes.length >= 1)
})

test('bmad_modules_list 工具：在工作区用官方 setup.py 生成 _bmad/ 并报告模块/版本', { timeout: 180000 }, async (t) => {
  const h = harness(t)
  const workspace = tempDir(t, 'bmad7-list-')
  const result = await h.tools.get('bmad_modules_list').execute({}, exec(workspace))
  assert.equal(result.installed, true)
  assert.equal(result.projectRoot, workspace)
  assert.equal(result.bmadDir, join(workspace, '_bmad'))
  assert.ok(result.coreVersion)
  assert.equal(result.registrySource, 'bundled-package')
  const byCode = Object.fromEntries(result.modules.map((m) => [m.code, m]))
  assert.equal(byCode.method.version, '7.2.1')
  assert.equal(byCode.founder.installed, false)
  assert.equal(byCode['core-tools'].enabled, true)
  assert.equal(byCode['core-tools'].toggleable, false)
  assert.ok(result.notes.some((n) => n.includes('首次使用')), '首次生成应提示')
  assert.ok(existsSync(join(workspace, '_bmad', 'config.toml')))
  assert.ok(existsSync(join(workspace, '_bmad', 'scripts', 'resolve_customization.py')))

  const second = await h.tools.get('bmad_modules_list').execute({}, exec(workspace))
  assert.ok(!second.notes.some((n) => n.includes('首次使用')), '已有运行时不应再报首次')
  assert.equal(locateBmad({ cwd: workspace })?.projectRoot, workspace)

  // 也支持显式 projectRoot 指定另一个目录
  const other = tempDir(t, 'bmad7-other-')
  const explicit = await h.tools.get('bmad_modules_list').execute({ projectRoot: other }, exec(workspace))
  assert.equal(explicit.projectRoot, other)
  assert.ok(existsSync(join(other, '_bmad', 'config.toml')))
})

test('bmad_update：dryRun 只组装 v7 CLI 命令，不执行、不删任何目录', { timeout: 60000 }, async (t) => {
  const h = harness(t)
  const workspace = tempDir(t, 'bmad7-upd-')
  const tool = h.tools.get('bmad_update')
  const dry = await tool.execute({ action: 'install', modules: 'method, creative', dryRun: true }, exec(workspace))
  assert.equal(dry.status, 'dry-run')
  assert.equal(dry.executed, false)
  assert.equal(dry.via, 'bundled-package')
  assert.equal(dry.projectRoot, workspace)
  assert.ok(dry.command.includes(' install --directory '))
  assert.ok(dry.command.includes('--modules method,creative'))
  assert.ok(dry.command.includes('--tools claude-code'))
  assert.ok(dry.command.includes('--yes'))
  assert.ok(dry.modules.some((m) => m.startsWith('method@')))

  const upd = await tool.execute({ dryRun: true }, exec(workspace))
  assert.equal(upd.status, 'dry-run')
  assert.ok(upd.command.includes(' update --directory '))
  assert.ok(!existsSync(join(workspace, '.claude')), 'dryRun 不应产生安装产物')

  const bad = await tool.execute({ action: 'quick-update', dryRun: true }, exec(workspace))
  assert.equal(bad.status, 'invalid')
  assert.equal(bad.executed, false)

  // buildCliInvocation 直测：status 不带 --yes；install 的模块为空时不写 --modules
  const inv = buildCliInvocation({ action: 'status', targetDir: workspace })
  assert.ok(inv.args.includes('status') && !inv.args.includes('--yes'))
  const noMods = buildCliInvocation({ action: 'install', targetDir: workspace, modules: [] })
  assert.ok(!noMods.args.includes('--modules'))
  assert.throws(() => buildCliInvocation({ action: 'nope', targetDir: workspace }))
})

test('设置卡片 API：GET modules / POST toggle 同源校验 / 写 profile 补丁', async (t) => {
  const h = harness(t)
  const base = await serve(t, h.routes)
  const get = await fetch(`${base}/api/bmad-method/modules`)
  assert.equal(get.status, 200)
  const data = await get.json()
  assert.equal(data.ok, true)
  assert.equal(data.global, false)
  const method = data.modules.find((m) => m.code === 'method')
  assert.equal(method.enabled, true)
  assert.equal(method.toggleable, true)
  const core = data.modules.find((m) => m.code === 'core-tools')
  assert.equal(core.always, true)
  assert.equal(core.toggleable, false)
  const founder = data.modules.find((m) => m.code === 'founder')
  assert.equal(founder.installed, false)
  assert.equal(founder.toggleable, false)

  const res = await fetch(`${base}/api/bmad-method/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ module: 'tea', enabled: false }),
  })
  assert.equal(res.status, 200)
  const toggled = await res.json()
  assert.equal(toggled.ok, true)
  assert.equal(toggled.toggleStatus, 'ok')
  assert.equal(toggled.modules.find((m) => m.code === 'tea').enabled, false)
  assert.equal(isModuleEnabled(readFileSync(h.patchPath, 'utf8'), 'tea'), false)

  const evil = await fetch(`${base}/api/bmad-method/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ module: 'tea', enabled: true }),
  })
  assert.equal(evil.status, 403)

  await fetch(`${base}/api/bmad-method/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ module: 'tea', enabled: true }),
  })
  assert.equal(isModuleEnabled(readFileSync(h.patchPath, 'utf8'), 'tea'), true)

  const nf = await fetch(`${base}/api/bmad-method/nope`)
  assert.equal(nf.status, 404)
})

test('纯函数：rewriteBody 占位符与无 uv 提示、buildAnswersToml、LO 自带补丁只一行控制面', () => {
  const withUv = rewriteBody('先读 {skill-root}/references/a.md，再跑 {skill-root}/scripts/x.py', 'C:\\pkg\\skills\\tea', 'D:\\work\\proj', {
    uvAvailable: true,
  })
  assert.ok(withUv.startsWith('> 运行环境：BMAD 7.x 项目根 `D:/work/proj`'))
  assert.ok(withUv.includes('C:/pkg/skills/tea/references/a.md'))
  assert.ok(withUv.includes('C:/pkg/skills/tea/scripts/x.py'))
  assert.ok(withUv.includes('本 skill 的脚本目录是 `C:/pkg/skills/tea`'))
  assert.ok(!withUv.includes('没有检测到 uv'))

  const noUv = rewriteBody('跑 `uv run --no-cache "{skill-root}/scripts/y.py"`', '/pkg/skills/tea', '/ws', { uvAvailable: false })
  assert.ok(noUv.includes('没有检测到 uv'))
  assert.ok(noUv.includes('/pkg/skills/tea/scripts/y.py'))
  assert.ok(!noUv.includes('{skill-root}'))
  const managed = rewriteBody('跑脚本', '/pkg/skills/tea', '/ws', {
    uvAvailable: false,
    nodeCommand: 'C:\\Program Files\\nodejs\\node.exe',
    pythonLauncher: 'C:\\pkg\\lib\\bmad-python.mjs',
  })
  assert.ok(managed.includes('"C:/Program Files/nodejs/node.exe" "C:/pkg/lib/bmad-python.mjs" "/pkg/skills/tea/scripts/x.py"'))
  assert.ok(managed.includes('jinja2 / PyYAML / tiktoken'))

  const toml = buildAnswersToml([
    { module: 'method', key: 'user_name', default: '张三 "x"' },
    { module: 'method', key: 'project_name', default: 'demo' },
    { module: 'core', key: 'communication_language', default: '简体中文' },
  ])
  assert.ok(toml.includes('[modules."method"]'))
  assert.ok(toml.includes('"user_name" = "张三 \\"x\\""'))
  assert.ok(toml.includes('[modules."core"]'))
  assert.ok(toml.includes('"communication_language" = "简体中文"'))

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(/^7\./.test(pkg.dependencies['bmad-method']), 'bmad-method 依赖应是 7.x')
  assert.ok(!pkg.files.includes('bmad-home'), 'v6 的 bmad-home 运行时应已从发布文件里移除')
  const enginesDsh = pkg.engines.dsh
  assert.equal(pkg.dsh.engines.dsh, enginesDsh)
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(patch.match(/^\s*- id:/gm)?.length, 1)
  assert.ok(patch.includes('bmad-method'))
})

test('无 uv 启动器：缺依赖时建受管 venv 并装齐 jinja2 / PyYAML / tiktoken，已有环境直接复用', async (t) => {
  const root = tempDir(t, 'bmad7-venv-test-')
  const envDir = join(root, 'python-env')
  const py = venvPython(envDir)
  let ready = false
  const calls = []
  const fakeRun = async (command, args) => {
    calls.push({ command, args })
    if (args[1] === 'pip') {
      mkdirSync(dirname(py), { recursive: true })
      writeFileSync(py, '')
      for (const dep of ['jinja2>=3.1', 'pyyaml>=6.0.2,<7', 'tiktoken']) assert.ok(args.includes(dep), `应安装 ${dep}`)
      ready = true
    }
    return { ok: true, timedOut: false, exitCode: 0, stdout: '', stderr: '' }
  }
  const result = await ensurePythonScriptRunner({ base: { command: 'python', prefix: [], via: 'python' }, envDir, probe: () => ready, run: fakeRun })
  assert.equal(result.ok, true)
  assert.equal(result.runner.via, 'managed-python')
  assert.equal(result.runner.command, py)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, ['-m', 'venv', envDir])
  assert.equal(calls[1].command, py)

  calls.length = 0
  const again = await ensurePythonScriptRunner({ base: { command: 'python', prefix: [], via: 'python' }, envDir, probe: () => ready, run: fakeRun })
  assert.equal(again.ok, true)
  assert.equal(calls.length, 0, '已有可用环境不应重复创建或安装')

  const uv = await ensurePythonScriptRunner({ base: { command: 'uv', prefix: ['run', '--no-cache', 'python'], via: 'uv' } })
  assert.equal(uv.ok, true)
  assert.equal(uv.runner.via, 'uv')
  const none = await ensurePythonScriptRunner({ base: null })
  assert.equal(none.ok, false)
  assert.equal(none.runner, null)
})
