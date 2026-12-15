#!/usr/bin/env node
/**
 * 无 uv 时给 BMAD 7.x skill 用的 Python 启动器：
 *   node lib/bmad-python.mjs <script.py> [上游脚本参数...]
 * 首次运行按需准备插件自备的 venv（jinja2 / PyYAML / tiktoken），之后直接复用。
 */
import { spawn } from 'node:child_process'

import { ensurePythonScriptRunner } from './bmad.js'

const args = process.argv.slice(2)
if (!args.length) {
  console.error('用法：node lib/bmad-python.mjs <script.py> [args...]')
  process.exit(2)
}

const support = await ensurePythonScriptRunner()
if (!support.ok) {
  console.error(`[bmad] ${support.error}`)
  process.exit(1)
}

const runner = support.runner
const child = spawn(runner.command, [...runner.prefix, ...args], { stdio: 'inherit', windowsHide: true })
child.on('error', (error) => {
  console.error(`[bmad] 启动 Python 失败：${error?.message ?? error}`)
  process.exit(1)
})
child.on('exit', (code) => {
  process.exit(code ?? 1)
})
