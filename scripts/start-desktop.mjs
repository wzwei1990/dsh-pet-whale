#!/usr/bin/env node
/** 启动桌面端桌宠：确保 Electron → 起 runtime/desktop。 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureElectron } from './ensure-electron.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const appDir = join(root, 'runtime', 'desktop')

const stateDir = join(homedir(), '.dsh', 'dsh-pet')
mkdirSync(stateDir, { recursive: true })
const pidFile = join(stateDir, 'desktop.pid')
const binary = ensureElectron()
const child = spawn(binary, [appDir, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, PET_WHALE_ROOT: root, PET_WHALE_PID_FILE: pidFile },
})
child.on('exit', (code) => process.exit(code ?? 0))
