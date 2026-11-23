import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clampToWorkArea, computeWindowRect } from '../runtime/desktop/window-fit.mjs'

const work = { x: 0, y: 0, width: 1920, height: 1040 }

test('窗口默认贴右下角且在工作区内', () => {
  const rect = computeWindowRect({ w: 640, h: 360 }, work, 0.5)
  assert.ok(rect.width > 0 && rect.height > 0)
  assert.ok(rect.x + rect.width <= work.x + work.width)
  assert.ok(rect.y + rect.height <= work.y + work.height)
})

test('小屏幕不会超出工作区', () => {
  const small = { x: 0, y: 0, width: 800, height: 600 }
  const rect = computeWindowRect({ w: 640, h: 360 }, small, 0.5)
  assert.ok(rect.width <= small.width)
  assert.ok(rect.height <= small.height)
})

test('窗口跑到屏幕外时被钳回工作区', () => {
  const rect = clampToWorkArea({ x: -500, y: 5000, width: 400, height: 300 }, work)
  assert.ok(rect.x >= work.x)
  assert.ok(rect.y + rect.height <= work.y + work.height)
})

import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

test('桌面端文件齐全且 package 脚本已声明', () => {
  for (const file of [
    'runtime/desktop/main.mjs',
    'runtime/desktop/preload.cjs',
    'runtime/desktop/index.html',
    'runtime/desktop/window-fit.mjs',
    'src/desktop/renderer.ts',
    'scripts/ensure-electron.mjs',
    'scripts/start-desktop.mjs',
    'docs/desktop.md',
  ]) {
    assert.ok(existsSync(join(repo, file)), `缺少 ${file}`)
  }
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.desktop, 'node scripts/start-desktop.mjs')
  assert.ok(pkg.files.includes('runtime/desktop'))
})

test('Electron 应用清单与关键防护存在', () => {
  const app = JSON.parse(readFileSync(join(repo, 'runtime/desktop/package.json'), 'utf8'))
  assert.equal(app.main, 'main.mjs', 'Electron 需要 main 入口')
  const main = readFileSync(join(repo, 'runtime/desktop/main.mjs'), 'utf8')
  assert.match(main, /requestSingleInstanceLock/, '必须有单实例锁，避免重复启动两只')
  assert.match(main, /setIgnoreMouseEvents/, '必须有点击穿透')
  assert.match(main, /pet-whale\/api\/presence/, '必须轮询网页端状态')
  const client = readFileSync(join(repo, 'lib/client.js'), 'utf8')
  assert.match(client, /\/pet-whale\/api\/desktop/, '网页端要有桌面端开关接口')
  assert.match(client, /desktop-hidden/, '网页端要能在桌面端运行时收起自己')
})

test('发布清单包含桌面端启动脚本（git 安装会按 files 过滤）', () => {
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  for (const file of ['scripts/ensure-electron.mjs', 'scripts/start-desktop.mjs', 'runtime/desktop', 'lib/desktop-renderer.js']) {
    assert.ok(pkg.files.includes(file), `files 缺少 ${file}，git 安装后桌面端会起不来`)
  }
})

test('拖动与状态桥接代码存在', () => {
  const main = readFileSync(join(repo, 'runtime/desktop/main.mjs'), 'utf8')
  assert.match(main, /pet:drag/, '主进程要处理拖动 IPC')
  assert.match(main, /writePid/, '主进程要写 pid 文件（供宿主互认）')
  const renderer = readFileSync(join(repo, 'lib/desktop-renderer.js'), 'utf8')
  assert.match(renderer, /pointerdown/, '渲染层要能按住人物拖动')
  assert.match(renderer, /wander/, '渲染层要处理主进程下发的散步指令')
  const host = readFileSync(join(repo, 'src/index.mjs'), 'utf8')
  assert.match(host, /desktop\.pid/, '宿主要用 pid 文件识别外部启动的桌面端')
})

import { overlayRect, randomWanderRect } from '../runtime/desktop/window-fit.mjs'

test('散步目标落在工作区内、且与当前位置有距离', () => {
  const work = { x: 0, y: 0, width: 1920, height: 1040 }
  const current = { x: 1500, y: 760, width: 416, height: 276 }
  let seed = 0.1
  const rng = () => (seed = (seed * 9301 + 49297) % 233280 / 233280)
  for (let i = 0; i < 20; i++) {
    const next = randomWanderRect(current, work, rng)
    assert.ok(next.x >= work.x && next.x + next.width <= work.x + work.width)
    assert.ok(next.y >= work.y && next.y + next.height <= work.y + work.height)
    assert.equal(next.width, current.width)
  }
  const moved = randomWanderRect(current, work, rng)
  assert.ok(Math.hypot(moved.x - current.x, moved.y - current.y) >= 120, '至少挪动 120px')
})

test('桌面端自带行为菜单（散步/大小/跟随状态）', () => {
  const main = readFileSync(join(repo, 'runtime/desktop/main.mjs'), 'utf8')
  for (const label of ['自己走走（散步）', '大小', '跟随 DSH 会话状态']) {
    assert.ok(main.includes(label), `缺少菜单项：${label}`)
  }
  assert.match(main, /overlayRect/, '窗口应为全屏透明覆盖层')
  assert.match(main, /sendCommand\('wander'/, '散步应由主进程下发指令给渲染层')
  assert.match(main, /desktop-settings\.json/, '行为设置要持久化')
})


test('覆盖层固定为工作区大小', () => {
  const work = { x: 0, y: 0, width: 1920, height: 1040 }
  assert.deepEqual(overlayRect(work), work)
})


test('桌面端散步会播走路动画并按方向镜像', () => {
  const renderer = readFileSync(join(repo, 'lib/desktop-renderer.js'), 'utf8')
  assert.match(renderer, /leftAnimationId/, '散步要播 movement.leftAnimationId')
  assert.match(renderer, /scaleX\(-1\)/, '朝右时要镜像')
  assert.match(renderer, /dragAnimationId/, '拖动时要播 drag 动作')
})
