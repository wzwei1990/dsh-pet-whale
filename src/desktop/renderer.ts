/**
 * 桌面端渲染入口：全屏透明覆盖层里播精灵桌宠。
 *
 * 窗口固定为工作区大小、不再移动；"散步"是在层内移动宠物，避免透明窗口移动时
 * 被 Windows 重算尺寸（实测逐帧移动会让窗口变大）。
 *
 * 动作规则与网页端一致：播完一圈再换、每 3 轮一次自娱、洗牌袋去重、点击/悬停池、
 * 空闲 20 秒打瞌睡、睡 1 分钟自动醒。会话状态由主进程通过 IPC 推来。
 */
import { createSpritePlayer } from '../client/pets/sprite/player'
import type { SpritePack } from '../client/pets/sprite/manifest'
import { avoidSame, createPoolPicker, decideIdleRotation } from '../client/pets/sprite/pick'

interface DesktopBridge {
  onCommand?: (handler: (command: { type: string; payload?: unknown }) => void) => void
  ready?: (info: { pack: string }) => void
  openMenu?: () => void
  setInteractive?: (inside: boolean) => void
  dragTo?: (x: number, y: number) => void
  dragEnd?: () => void
}

declare global {
  interface Window {
    petDesktop?: DesktopBridge
  }
}

const canvas = document.getElementById('pet') as HTMLCanvasElement | null
if (canvas === null) throw new Error('desktop renderer: missing #pet canvas')

const params = new URLSearchParams(location.search)
const packId = params.get('pack') ?? 'dafeiyu-sprite'
const baseUrl = `/sprite/${encodeURIComponent(packId)}/`

const SLEEP_MS = 20_000
const NAP_WAKE_MS = 60_000
const IDLE_FALLBACK_MS = 30_000
const MARGIN = 24

const boot = async (): Promise<void> => {
  const response = await fetch(`${baseUrl}manifest.json`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`manifest ${String(response.status)}`)
  const pack = (await response.json()) as SpritePack

  canvas.width = pack.canvasWidth
  canvas.height = pack.canvasHeight

  /** 显示倍率（由主进程的"大小"设置推来） */
  let uiScale = 0.5
  /** 宠物在覆盖层里的位置（左上角，CSS px） */
  const pos = { x: 0, y: 0 }
  let posReady = false
  let wanderRaf = 0

  const size = (): { w: number; h: number } => ({
    w: Math.round(pack.canvasWidth * uiScale),
    h: Math.round(pack.canvasHeight * uiScale),
  })
  const clampPos = (): void => {
    const { w, h } = size()
    pos.x = Math.min(Math.max(MARGIN, pos.x), Math.max(MARGIN, window.innerWidth - w - MARGIN))
    pos.y = Math.min(Math.max(MARGIN, pos.y), Math.max(MARGIN, window.innerHeight - h - MARGIN))
  }
  const applyLayout = (): void => {
    const { w, h } = size()
    canvas.style.width = `${String(w)}px`
    canvas.style.height = `${String(h)}px`
    if (!posReady) {
      pos.x = window.innerWidth - w - MARGIN
      pos.y = window.innerHeight - h - MARGIN
      posReady = true
    }
    clampPos()
    canvas.style.left = `${String(Math.round(pos.x))}px`
    canvas.style.top = `${String(Math.round(pos.y))}px`
  }
  applyLayout()
  window.addEventListener('resize', applyLayout)

  const player = await createSpritePlayer({ canvas, pack, baseUrl })
  const idleId = pack.idleAnimationId
  const pool = (pack.choreography?.periods?.day ?? pack.idleAnimationIds ?? [idleId]).filter((id) => id !== '')
  const activities = (pack.choreography?.activities ?? []).filter((id) => pack.animations.some((a) => a.id === id))
  const picker = createPoolPicker((id) => pack.animations.some((a) => a.id === id))
  const pickFresh = (ids: readonly string[] | undefined, key: string): string | undefined => picker.pick(ids, key)

  let rotations = 0
  let lastTarget = ''
  let sleeping = false
  let sleepTimer = 0
  let napTimer = 0
  let idleFallback = 0
  let remoteState = 'idle'

  const clearSleepTimers = (): void => {
    window.clearTimeout(sleepTimer)
    window.clearTimeout(napTimer)
    window.clearTimeout(idleFallback)
    sleepTimer = 0
    napTimer = 0
    idleFallback = 0
  }

  const playIdle = (id: string): void => {
    lastTarget = id
    player.play(id, false, false, 0, undefined, rotate)
  }
  const scheduleFallback = (): void => {
    window.clearTimeout(idleFallback)
    idleFallback = window.setTimeout(rotate, IDLE_FALLBACK_MS)
  }
  const rotate = (): void => {
    if (sleeping || remoteState !== 'idle') return
    const decision = decideIdleRotation({ lastTarget, pool, activities, rotations, idleId }, pickFresh)
    rotations = decision.rotations
    const chosen = avoidSame(decision.play, lastTarget, pool, pickFresh)
    if (chosen !== undefined && chosen !== lastTarget) playIdle(chosen)
    scheduleFallback()
  }
  const playRemote = (state: string): void => {
    if (state === remoteState && state !== 'idle') return
    remoteState = state
    if (state === 'idle') {
      rotate()
      return
    }
    const workingPool = state === 'working' ? pack.states?.workingPool : undefined
    const id = workingPool !== undefined && workingPool.length > 0 ? pickFresh(workingPool, 'working') : pack.states?.[state]
    if (id !== undefined && id !== '') {
      sleeping = false
      window.clearTimeout(sleepTimer)
      player.play(id, false, false, 0)
    }
  }

  const wake = (): void => {
    if (!sleeping) return
    sleeping = false
    window.clearTimeout(napTimer)
    const wakeId = pack.states?.wake
    if (wakeId !== undefined) player.play(wakeId, true, false, 0, () => { rotate() })
    else rotate()
  }
  const sleep = (): void => {
    if (sleeping || document.hidden) return
    sleeping = true
    window.clearTimeout(idleFallback)
    const sleepId = pack.states?.sleep
    if (sleepId !== undefined) player.play(sleepId, false, false, 0, undefined, () => undefined)
    napTimer = window.setTimeout(() => { if (sleeping) wake() }, NAP_WAKE_MS)
  }
  const markActive = (): void => {
    if (sleeping) wake()
    window.clearTimeout(sleepTimer)
    sleepTimer = window.setTimeout(sleep, SLEEP_MS)
  }
  const playOnce = (ids: readonly string[] | undefined, key: string): void => {
    const id = pickFresh(ids, key)
    if (id === undefined) return
    sleeping = false
    window.clearTimeout(sleepTimer)
    player.play(id, true, false, 0, () => { markActive(); rotate() })
  }

  // ── 散步：在覆盖层内移动（窗口不动）
  const wanderTo = (ratio: number): void => {
    // 睡觉 / 会话忙 / 正在拖动时不散步（等下一次指令）
    if (sleeping || dragging || document.hidden) return
    if (remoteState !== 'idle') return
    if (wanderRaf !== 0) cancelAnimationFrame(wanderRaf)
    const { w, h } = size()
    const maxX = Math.max(MARGIN, window.innerWidth - w - MARGIN)
    const maxY = Math.max(MARGIN, window.innerHeight - h - MARGIN)
    const from = { x: pos.x, y: pos.y }
    const target = {
      x: Math.round(MARGIN + ratio * (maxX - MARGIN)),
      y: Math.round(MARGIN + Math.min(1, Math.abs(ratio - 0.5) * 2) * (maxY - MARGIN)),
    }
    // 与网页版一致：移动时播 movement 动作，朝右时镜像
    const walking = pack.movement?.leftAnimationId
    if (walking !== undefined && walking !== '') player.play(walking, false, false, 0)
    const started = performance.now()
    const duration = 1600
    const frame = (now: number): void => {
      const t = Math.min(1, (now - started) / duration)
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      pos.x = from.x + (target.x - from.x) * ease
      pos.y = from.y + (target.y - from.y) * ease
      canvas.style.left = `${String(Math.round(pos.x))}px`
      canvas.style.top = `${String(Math.round(pos.y))}px`
      // 朝向：右行镜像（精灵默认朝左）
      canvas.style.transform = target.x >= from.x ? 'scaleX(-1)' : ''
      if (t >= 1) {
        wanderRaf = 0
        rotate()
      } else {
        wanderRaf = requestAnimationFrame(frame)
      }
    }
    wanderRaf = requestAnimationFrame(frame)
  }

  // ── 拖动（在覆盖层内挪宠物）
  let dragging = false
  let dragMoved = false
  let lastPointer = { x: 0, y: 0 }
  let alphaCtx: CanvasRenderingContext2D | null = null
  const hitPet = (event: PointerEvent): boolean => {
    const rect = canvas.getBoundingClientRect()
    const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width)
    const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height)
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return false
    alphaCtx ??= canvas.getContext('2d', { willReadFrequently: true })
    if (alphaCtx === null) return true
    return (alphaCtx.getImageData(x, y, 1, 1).data[3] ?? 0) > 8
  }
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !hitPet(event)) return
    dragging = true
    dragMoved = false
    lastPointer = { x: event.clientX, y: event.clientY }
    canvas.setPointerCapture(event.pointerId)
    const dragAnim = pack.movement?.dragAnimationId
    if (dragAnim !== undefined && dragAnim !== '') player.play(dragAnim, true, true)
  })
  canvas.addEventListener('pointermove', (event) => {
    if (!dragging) return
    const dx = event.clientX - lastPointer.x
    const dy = event.clientY - lastPointer.y
    lastPointer = { x: event.clientX, y: event.clientY }
    if (Math.abs(dx) + Math.abs(dy) > 0) dragMoved = true
    pos.x += dx
    pos.y += dy
    clampPos()
    canvas.style.left = `${String(Math.round(pos.x))}px`
    canvas.style.top = `${String(Math.round(pos.y))}px`
  })
  const endDrag = (event: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    markActive()
    rotate()
  }
  canvas.addEventListener('pointerup', endDrag)
  canvas.addEventListener('pointercancel', endDrag)

  // ── 点击穿透：按画布像素命中
  let lastInteractive = false
  let lastHitAt = 0
  window.addEventListener('mousemove', (event) => {
    const now = performance.now()
    if (now - lastHitAt < 80) return
    lastHitAt = now
    const rect = canvas.getBoundingClientRect()
    const insideRect = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
    let inside = false
    if (insideRect) {
      const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width)
      const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height)
      alphaCtx ??= canvas.getContext('2d', { willReadFrequently: true })
      inside = alphaCtx === null ? true : (alphaCtx.getImageData(x, y, 1, 1).data[3] ?? 0) > 8
    }
    if (inside !== lastInteractive) {
      lastInteractive = inside
      window.petDesktop?.setInteractive?.(inside)
    }
  })
  window.addEventListener('mouseleave', () => {
    if (lastInteractive) {
      lastInteractive = false
      window.petDesktop?.setInteractive?.(false)
    }
  })

  canvas.addEventListener('click', () => {
    if (dragMoved) {
      dragMoved = false
      return
    }
    markActive()
    playOnce(pack.click?.animationIds, 'click')
  })
  canvas.addEventListener('mouseenter', () => {
    window.clearTimeout(sleepTimer)
    sleepTimer = window.setTimeout(sleep, SLEEP_MS)
    playOnce(pack.hover?.animationIds, 'hover')
  })

  markActive()
  rotate()

  window.addEventListener('beforeunload', () => {
    clearSleepTimers()
    if (wanderRaf !== 0) cancelAnimationFrame(wanderRaf)
    player.destroy()
  })

  window.petDesktop?.ready?.({ pack: packId })
  window.petDesktop?.onCommand?.((command) => {
    if (command.type === 'play' && typeof command.payload === 'string') {
      player.play(command.payload, false, false, 0, rotate)
    }
    if (command.type === 'wake') wake()
    if (command.type === 'scale' && typeof command.payload === 'object' && command.payload !== null) {
      const scale = (command.payload as { scale?: unknown }).scale
      if (typeof scale === 'number' && scale > 0.1 && scale < 2) {
        uiScale = scale
        applyLayout()
      }
    }
    if (command.type === 'wander' && typeof command.payload === 'object' && command.payload !== null) {
      const ratio = (command.payload as { ratio?: unknown }).ratio
      if (typeof ratio === 'number') wanderTo(ratio)
    }
    if (command.type === 'state' && typeof command.payload === 'object' && command.payload !== null) {
      const state = (command.payload as { state?: unknown }).state
      if (typeof state === 'string') playRemote(state)
    }
  })
}

void boot().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  document.body.dataset.error = message
  console.error('[pet-whale desktop]', message)
})
