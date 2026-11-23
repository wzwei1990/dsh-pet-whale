/**
 * pet-whale 桌面端主进程。
 *
 * 形态参考 PC2005-cloud/dsh-pet 的 runtime/electron-helper：
 * 透明无边框窗口 + alwaysOnTop('screen-saver') + 置顶看门狗 + 托盘 + 点击穿透。
 *
 * 页面由本进程起一个只监听 127.0.0.1 的静态服务提供（sprite 素材 + 渲染 bundle），
 * 避免 file:// 下 fetch 被拦。
 *
 * 与网页端的关系：
 * - 网页端把聚合状态 POST 到 DSH 的 /pet-whale/api/presence；这里轮询它跟随动画
 * - 两者同时开时，网页端会自动收起自己的桌宠（见 client/index.ts）
 * - 单实例锁：重复启动直接退出，避免两只桌面桌宠
 */
import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, screen } from 'electron'
import { createServer } from 'node:http'
import { createReadStream, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampToWorkArea, computeWindowRect, randomWanderRect } from './window-fit.mjs'

const here = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]+$/, '')
const root = resolve(process.env.PET_WHALE_ROOT ?? join(here, '..', '..'))
const appDir = here
const dshUrl = (process.env.PET_WHALE_DSH_URL ?? 'http://127.0.0.1:3080').replace(/\/$/, '')
const pidFile = process.env.PET_WHALE_PID_FILE ?? ''
const readFileSyncSafe = (file) => readFileSync(file, 'utf8')

const writePid = () => { if (pidFile !== '') { try { writeFileSync(pidFile, String(process.pid)) } catch { /* 忽略 */ } } }
const clearPid = () => { if (pidFile !== '') { try { unlinkSync(pidFile) } catch { /* 忽略 */ } } }

const TRAY_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAxklEQVR4nO2XYQ7CIAyF2xfvpCdwV9ITzCu5E7hTzfDHbAswCqU10feLrPR9pTCyEf26uCbpenstqdj0uIg8WQPaUgx6wUvzuAdY0g1YwHN+sIDnfEHOgtXqU/6whMc4IGedpAnP8fwZD/dZHN+LS9u/Nt4rgI7iqbsB5Cx4F8DSN0DzDIQtEBegqf8ZCELtl4xG+zcFeAlfVcBktA1rDnLB3vBoAdZC7GGvLsR8IZmsDQ8qgrRc00cLgYZJSx7XGGv+G7rrDdBnXSu8uMOzAAAAAElFTkSuQmCC'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
}

const serveDir = (base) => (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  let rel = decodeURIComponent(url.pathname)
  if (rel === '/' || rel === '') rel = '/index.html'
  const target = normalize(join(base, rel))
  if (!target.startsWith(base + sep) && target !== base) {
    res.writeHead(403).end('forbidden')
    return
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404).end('not found')
    return
  }
  res.writeHead(200, {
    'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  })
  createReadStream(target).pipe(res)
}

const startServer = () =>
  new Promise((resolvePromise, reject) => {
    const handlers = {
      '/sprite/': serveDir(join(root, 'assets', 'sprite')),
      '/renderer/': serveDir(join(root, 'lib')),
      '/app/': serveDir(appDir),
    }
    const server = createServer((req, res) => {
      const path = req.url ?? '/'
      for (const [prefix, handler] of Object.entries(handlers)) {
        if (path.startsWith(prefix)) {
          req.url = path.slice(prefix.length - 1)
          handler(req, res)
          return
        }
      }
      res.writeHead(404).end('not found')
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('static server has no port'))
        return
      }
      resolvePromise({ server, port: address.port })
    })
  })

let win = null
let tray = null
let watchdog = 0
let server = null
let presenceTimer = 0
let lastState = ''
let lastPresenceAt = 0
const settingsFile = pidFile === '' ? '' : join(pidFile, '..', 'desktop-settings.json')
const DEFAULT_SETTINGS = { wander: true, scale: 0.5, follow: true }
let settings = { ...DEFAULT_SETTINGS }
let wanderTimer = 0
let wanderTween = 0

const loadSettings = () => {
  if (settingsFile === '') return
  try {
    const raw = JSON.parse(readFileSyncSafe(settingsFile))
    if (typeof raw === 'object' && raw !== null) settings = { ...DEFAULT_SETTINGS, ...raw }
  } catch {
    // 用默认值
  }
}
const saveSettings = () => {
  if (settingsFile === '') return
  try {
    writeFileSync(settingsFile, JSON.stringify(settings))
  } catch {
    // 忽略
  }
}

let lastWarnAt = 0

const sendState = (state) => {
  if (win === null || win.isDestroyed()) return
  win.webContents.send('pet:command', { type: 'state', payload: { state } })
}

const pollPresence = async () => {
  try {
    const response = await fetch(`${dshUrl}/pet-whale/api/presence`, { signal: AbortSignal.timeout(2500) })
    if (!response.ok) throw new Error(String(response.status))
    const data = await response.json()
    lastPresenceAt = Date.now()
    if (data.state !== lastState) {
      console.log('[pet-whale desktop] presence:', lastState || '(none)', '->', data.state)
      lastState = data.state
      sendState(data.state)
    }
  } catch (error) {
    // DSH 没开/路由不可用：超过 8 秒没更新就回 idle，避免一直保持 thinking
    if (Date.now() - lastWarnAt > 10000) {
      lastWarnAt = Date.now()
      console.warn('[pet-whale desktop] presence poll failed:', error instanceof Error ? error.message : String(error))
    }
    if (lastState !== '' && Date.now() - lastPresenceAt > 8000) {
      lastState = 'idle'
      sendState('idle')
    }
  }
}

const applyScale = (scale) => {
  if (win === null || win.isDestroyed()) return
  settings.scale = scale
  saveSettings()
  const display = screen.getDisplayNearestPoint(win.getPosition().length === 2 ? { x: win.getPosition()[0], y: win.getPosition()[1] } : { x: 0, y: 0 })
  const bounds = win.getBounds()
  const rect = computeWindowRect({ w: 640, h: 360 }, display.workArea, scale)
  const next = clampToWorkArea({ ...rect, x: bounds.x, y: bounds.y }, display.workArea)
  win.setBounds(next)
}

const startWander = () => {
  stopWander()
  if (!settings.wander) return
  wanderTimer = setTimeout(() => {
    wanderTimer = 0
    if (win === null || win.isDestroyed() || !settings.wander) return
    if (dragLast !== null) {
      startWander()
      return
    }
    const display = screen.getDisplayMatching(win.getBounds())
    const from = win.getBounds()
    const target = randomWanderRect(from, display.workArea)
    const started = Date.now()
    const duration = 900
    wanderTween = setInterval(() => {
      if (win === null || win.isDestroyed()) return
      const t = Math.min(1, (Date.now() - started) / duration)
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      win.setPosition(Math.round(from.x + (target.x - from.x) * ease), Math.round(from.y + (target.y - from.y) * ease))
      if (t >= 1) {
        clearInterval(wanderTween)
        wanderTween = 0
        startWander()
      }
    }, 16)
  }, 9000 + Math.random() * 6000)
}

const stopWander = () => {
  if (wanderTimer !== 0) {
    clearTimeout(wanderTimer)
    wanderTimer = 0
  }
  if (wanderTween !== 0) {
    clearInterval(wanderTween)
    wanderTween = 0
  }
}

const behaviorItems = () => [
  {
    label: '自己走走（散步）',
    type: 'checkbox',
    checked: settings.wander,
    click: () => {
      settings.wander = !settings.wander
      saveSettings()
      if (settings.wander) startWander()
      else stopWander()
    },
  },
  {
    label: '大小',
    submenu: [
      { label: '小', type: 'radio', checked: Math.abs(settings.scale - 0.35) < 0.01, click: () => applyScale(0.35) },
      { label: '中', type: 'radio', checked: Math.abs(settings.scale - 0.5) < 0.01, click: () => applyScale(0.5) },
      { label: '大', type: 'radio', checked: Math.abs(settings.scale - 0.7) < 0.01, click: () => applyScale(0.7) },
    ],
  },
  {
    label: '跟随 DSH 会话状态',
    type: 'checkbox',
    checked: settings.follow,
    click: () => {
      settings.follow = !settings.follow
      saveSettings()
      if (!settings.follow) {
        lastState = 'idle'
        sendState('idle')
      }
    },
  },
]

const showContextMenu = () => {
  if (win === null || win.isDestroyed()) return
  const menu = Menu.buildFromTemplate([
    ...behaviorItems(),
    { type: 'separator' },
    {
      label: '置顶',
      type: 'checkbox',
      checked: win.isAlwaysOnTop(),
      click: () => win?.setAlwaysOnTop(!win.isAlwaysOnTop(), 'screen-saver'),
    },
    { label: '重新载入', click: () => win?.webContents.reload() },
    { type: 'separator' },
    { label: '退出桌宠', click: () => app.quit() },
  ])
  menu.popup({ window: win })
}

const createTray = () => {
  const image = nativeImage.createFromDataURL(TRAY_ICON)
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
  tray.setToolTip('pet-whale 桌宠')
  const menu = Menu.buildFromTemplate([
    { label: '显示/隐藏', click: () => { if (win === null || win.isDestroyed()) return; win.isVisible() ? win.hide() : win.show() } },
    ...behaviorItems(),
    { type: 'separator' },
    { label: '重新载入', click: () => win?.webContents.reload() },
    { label: '退出桌宠', click: () => app.quit() },
  ])
  tray.setContextMenu(menu)
  tray.on('click', () => { if (win !== null && !win.isDestroyed()) win.isVisible() ? win.hide() : win.show() })
}

const createWindow = async (port) => {
  const display = screen.getPrimaryDisplay()
  const rect = clampToWorkArea(computeWindowRect({ w: 640, h: 360 }, display.workArea, settings.scale), display.workArea)
  win = new BrowserWindow({
    ...rect,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(appDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.webContents.on('console-message', (_event, _level, message) => {
    console.log('[renderer]', message)
  })
  await win.loadURL(`http://127.0.0.1:${String(port)}/app/index.html`)
  // 点击穿透：默认整窗穿透，渲染层按像素命中后手动切成可交互
  win.setIgnoreMouseEvents(true, { forward: true })
  watchdog = setInterval(() => {
    if (win === null || win.isDestroyed()) return
    if (!win.isAlwaysOnTop()) win.setAlwaysOnTop(true, 'screen-saver')
  }, 3000)
  presenceTimer = setInterval(() => { if (settings.follow) void pollPresence() }, 1200)
  if (settings.follow) void pollPresence()
  startWander()
}

const smoke = process.argv.includes('--smoke')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win !== null && !win.isDestroyed()) win.show()
  })
  app.whenReady().then(async () => {
    writePid()
    loadSettings()
    const started = await startServer()
    server = started.server
    await createWindow(started.port)
    createTray()
    if (smoke) {
      setTimeout(async () => {
        try {
          const image = await win.webContents.capturePage()
          const target = process.env.PET_WHALE_SMOKE_OUT ?? join(root, 'pet-whale-smoke.png')
          const { writeFileSync } = await import('node:fs')
          writeFileSync(target, image.toPNG())
          console.log('[pet-whale desktop] smoke screenshot:', target)
        } catch (error) {
          console.error('[pet-whale desktop] smoke failed:', error)
        } finally {
          app.quit()
        }
      }, 2500)
    }
  })
}

ipcMain.on('pet:menu', () => showContextMenu())
ipcMain.on('pet:quit', () => app.quit())
let dragLast = null
ipcMain.on('pet:drag', (_event, point) => {
  if (win === null || win.isDestroyed()) return
  if (typeof point?.x !== 'number' || typeof point?.y !== 'number') return
  if (dragLast === null) {
    dragLast = { x: point.x, y: point.y }
    return
  }
  const dx = Math.round(point.x - dragLast.x)
  const dy = Math.round(point.y - dragLast.y)
  dragLast = { x: point.x, y: point.y }
  if (dx === 0 && dy === 0) return
  const [wx, wy] = win.getPosition()
  win.setPosition(wx + dx, wy + dy)
})
ipcMain.on('pet:drag-end', () => { dragLast = null })

ipcMain.on('pet:interactive', (_event, inside) => {
  if (win === null || win.isDestroyed()) return
  win.setIgnoreMouseEvents(inside !== true, { forward: true })
})
ipcMain.on('pet:ready', (_event, payload) => {
  console.log('[pet-whale desktop] renderer ready', payload ?? '')
  // 渲染层就绪晚于第一次轮询：把当前状态补发一次，否则要等下一次状态变化才有动画
  if (lastState !== '') sendState(lastState)
})

app.on('before-quit', () => {
  stopWander()
  clearPid()
})
process.on('exit', clearPid)

app.on('window-all-closed', () => {
  if (watchdog !== 0) clearInterval(watchdog)
  if (presenceTimer !== 0) clearInterval(presenceTimer)
  server?.close()
  app.quit()
})
