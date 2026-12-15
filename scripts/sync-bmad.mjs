#!/usr/bin/env node
/**
 * 同步 BMAD 7.x 快照（skills/ + lib/registry/bmad-modules.yaml）。
 *
 * v7 的 skill 是各模块仓库里的独立目录，官方通过 skills CLI 拉取：
 *   npx skills add <owner/repo/skills/模块> -s '*' -a claude-code -y
 * 本脚本对 bmad-method 包内 modules.yaml 的每个带 source 的模块跑一遍官方 skills CLI
 * （在 mkdtemp 建的一次性临时项目里），把装出来的 .claude/skills 收进仓库 skills/，
 * 再把 modules.yaml 拷成离线兜底注册表。
 *
 * 用法：
 *   node scripts/sync-bmad.mjs             # 只检查：本地安装版本 / npm 最新版本 / 模块来源
 *   node scripts/sync-bmad.mjs --apply     # 重建快照 + npm test 门禁
 *   node scripts/sync-bmad.mjs --publish   # 重建 + 门禁 + 发版（patch 版本；周一定时任务通道）
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FLAGS = new Set(process.argv.slice(2))
const APPLY = FLAGS.has('--apply') || FLAGS.has('--publish')
const PUBLISH = FLAGS.has('--publish')
const NPM_REGISTRY = 'https://registry.npmjs.org/'
const NODE_MODULES = join(ROOT, 'node_modules')
const SKILLS_DIR = join(ROOT, 'skills')
const REGISTRY_OUT = join(ROOT, 'lib', 'registry', 'bmad-modules.yaml')
const MODULES_YAML = join(NODE_MODULES, 'bmad-method', 'modules.yaml')
const SKILLS_CLI = join(NODE_MODULES, 'skills', 'bin', 'cli.mjs')
const IS_WIN = process.platform === 'win32'

function log(message) {
  console.log(`[sync-bmad] ${message}`)
}

function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: IS_WIN && /\.(cmd|bat)$/i.test(command),
    ...options,
  })
  return result.status === 0
}

function installedVersion() {
  try {
    return JSON.parse(readFileSync(join(NODE_MODULES, 'bmad-method', 'package.json'), 'utf8')).version ?? ''
  } catch {
    return ''
  }
}

async function latestVersion() {
  try {
    const res = await fetch(`${NPM_REGISTRY}bmad-method/latest`, { signal: AbortSignal.timeout(20000) })
    if (res.ok) return (await res.json()).version ?? ''
  } catch {
    /* 退回 npm view */
  }
  const out = spawnSync('npm', ['view', 'bmad-method', 'version', '--registry', NPM_REGISTRY], {
    encoding: 'utf8',
    shell: IS_WIN,
  })
  return out.status === 0 ? out.stdout.trim() : ''
}

function readModules() {
  const doc = parse(readFileSync(MODULES_YAML, 'utf8'))
  return Array.isArray(doc?.modules) ? doc.modules : []
}

/**
 * 用官方 skills CLI 在一次性临时项目里装出全部模块的 skill，再整体替换仓库 skills/。
 * 临时目录只删自己 mkdtemp 出来的那个；仓库 skills/ 先备份到另一个 mkdtemp，门禁失败回滚。
 */
function rebuildSnapshot() {
  if (!existsSync(SKILLS_CLI)) {
    console.error(`找不到官方 skills CLI：${SKILLS_CLI}\n先执行 npm install（并确认 bmad-method 装的是 7.x）。`)
    return null
  }
  if (!existsSync(MODULES_YAML)) {
    console.error(`找不到 ${MODULES_YAML}，先 npm install bmad-method@7。`)
    return null
  }
  const modules = readModules()
  const stage = mkdtempSync(join(tmpdir(), 'bmad-sync-stage-'))
  const errors = []
  let pulled = 0
  for (const module of modules) {
    if (!module?.source) {
      log(`跳过 ${module?.code}：modules.yaml 里没有 source（未随快照携带）`)
      continue
    }
    log(`拉取 ${module.code} ← ${module.source}`)
    const ok = run(process.execPath, [SKILLS_CLI, 'add', module.source, '-s', '*', '-a', 'claude-code', '-y'], {
      cwd: stage,
      timeout: 300000,
    })
    if (ok) pulled += 1
    else errors.push(`${module.code}（${module.source}）`)
  }
  const stagedSkills = join(stage, '.claude', 'skills')
  if (!pulled || !existsSync(stagedSkills) || readdirSync(stagedSkills).length === 0) {
    console.error(`没有任何模块拉取成功：${errors.join('、') || '原因未知'}`)
    rmSync(stage, { recursive: true, force: true })
    return null
  }
  if (errors.length) log(`以下模块拉取失败（快照里将缺它们的 skill）：${errors.join('、')}`)

  const backup = mkdtempSync(join(tmpdir(), 'bmad-sync-backup-'))
  const hadSkills = existsSync(SKILLS_DIR)
  if (hadSkills) cpSync(SKILLS_DIR, join(backup, 'skills'), { recursive: true })
  mkdirSync(dirname(REGISTRY_OUT), { recursive: true })
  writeFileSync(REGISTRY_OUT, readFileSync(MODULES_YAML, 'utf8'), 'utf8')
  rmSync(SKILLS_DIR, { recursive: true, force: true })
  cpSync(stagedSkills, SKILLS_DIR, { recursive: true })
  rmSync(stage, { recursive: true, force: true })
  log(`快照已替换：${readdirSync(SKILLS_DIR).length} 个目录（拉取成功 ${pulled} 个模块）`)
  return { backup, hadSkills, registryBackup: null }
}

function restoreSnapshot(saved) {
  if (!saved) return
  try {
    if (saved.hadSkills && existsSync(join(saved.backup, 'skills'))) {
      rmSync(SKILLS_DIR, { recursive: true, force: true })
      cpSync(join(saved.backup, 'skills'), SKILLS_DIR, { recursive: true })
      log('已回滚 skills/ 快照')
    }
    rmSync(saved.backup, { recursive: true, force: true })
  } catch (error) {
    console.error(`回滚失败（备份保留在 ${saved.backup}）：${error?.message ?? error}`)
  }
}

function publish(newVersion) {
  const tag = `v${newVersion}`
  log(`发版 ${newVersion}：commit → lightweight tag ${tag} → push → npm publish`)
  if (!run('git', ['add', '-A'])) return false
  if (!run('git', ['commit', '-m', `chore(release): bmad-method 快照同步 ${tag}`])) return false
  // 必须 lightweight tag（不要 -a）：插件市场按 tag 指向的 commit SHA 匹配版本
  if (!run('git', ['tag', tag])) return false
  if (!run('git', ['push', 'origin', 'main', tag])) return false
  return run('npm', ['publish', '--registry', NPM_REGISTRY])
}

async function main() {
  const local = installedVersion()
  const latest = await latestVersion()
  log(`本地 bmad-method：${local || '未安装'}；npm 最新：${latest || '查询失败'}`)
  if (!local) {
    if (!APPLY) {
      log('未安装 bmad-method，先 npm install。')
      process.exitCode = 1
    }
    return
  }
  if (!APPLY) {
    if (latest && local !== latest) log('本地不是最新：npm install bmad-method@latest 后再 --apply（或直接 --publish）')
    else log('本地已是最新。')
    return
  }

  const saved = rebuildSnapshot()
  if (!saved) {
    process.exitCode = 1
    return
  }
  const tested = run('npm', ['test'])
  if (!tested) {
    console.error('npm test 未通过，快照回滚。')
    restoreSnapshot(saved)
    process.exitCode = 1
    return
  }
  rmSync(saved.backup, { recursive: true, force: true })
  if (!PUBLISH) {
    log('快照已更新且 npm test 通过（未发布；发版请用 --publish 或手动流程）。')
    return
  }
  const bumped = spawnSync('npm', ['version', 'patch', '--no-git-tag-version'], { cwd: ROOT, encoding: 'utf8', shell: IS_WIN })
  if (bumped.status !== 0) {
    console.error(`npm version patch 失败：${bumped.stderr || bumped.stdout}`)
    process.exitCode = 1
    return
  }
  const next = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  if (!publish(next)) {
    console.error('发版流程中断，请检查上一步输出。')
    process.exitCode = 1
    return
  }
  log(`已发布 dsh-bmad-method@${next}`)
}

await main()
