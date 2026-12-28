/** DSH 快照兼容边界：只解析输入，不订阅服务、不操作 DOM。 */
export interface SessionRow {
  displayTitle?: string
  parentId?: string
  origin?: string
  running?: boolean
  retainedBy?: Partial<Record<string, number>>
}

export interface SessionListLike {
  current?: string
  byId?: Readonly<Record<string, SessionRow | undefined>>
}

/** 按会话的 running / 待确认（状态机与多会话角标的最小输入面）。 */
export interface SessionStatusLike {
  readonly running: boolean | undefined
  readonly pendingInteraction: unknown
}

export interface SessionStatusSource {
  getSnapshot(): ReadonlyMap<string, SessionStatusLike>
  subscribe(fn: () => void): () => void
}

interface SessionsListLike {
  list: {
    getSnapshot(): SessionListLike
    subscribe(fn: () => void): () => void
  }
}

/**
 * 按会话状态兼容层：
 * - DSH 0.3：直接使用 uiSession.sessionStatus；
 * - DSH 0.4：uiSession.sessionStatus 移除，改为
 *   uiSession.pendingInteractions（待确认交互 map）+ sessions.list 行的 running 合成同一读取面。
 */
export function sessionStatusSourceOf(sessions: SessionsListLike | undefined, uiSession: unknown): SessionStatusSource | undefined {
  const raw = uiSession as {
    sessionStatus?: SessionStatusSource
    pendingInteractions?: {
      getSnapshot?: () => ReadonlyMap<string, unknown>
      subscribe?: (fn: () => void) => () => void
    }
  } | undefined
  if (typeof raw?.sessionStatus?.getSnapshot === 'function' && typeof raw.sessionStatus.subscribe === 'function') {
    return raw.sessionStatus
  }
  const pending = raw?.pendingInteractions
  if (sessions === undefined || pending === undefined
    || typeof pending.getSnapshot !== 'function' || typeof pending.subscribe !== 'function') return undefined
  return {
    getSnapshot: () => {
      const map = new Map<string, SessionStatusLike>()
      const list = sessions.list.getSnapshot()
      const pendingMap = pending.getSnapshot!()
      const ids = new Set<string>(Object.keys(list.byId ?? {}))
      for (const id of pendingMap.keys()) ids.add(String(id))
      for (const id of ids) {
        const row = list.byId?.[id]
        map.set(id, {
          running: row?.running === true,
          pendingInteraction: pendingMap.get(id as never),
        })
      }
      return map
    },
    subscribe: (fn) => {
      let active = true
      const unsubList = sessions.list.subscribe(() => { if (active) fn() })
      const unsubPending = pending.subscribe!(() => { if (active) fn() })
      return () => {
        active = false
        unsubList()
        unsubPending()
      }
    },
  }
}

/** 0.1.5 的 current 优先；0.1.7 起由主视图的持有记录识别当前会话。 */
export function currentSessionId(list: SessionListLike): string | undefined {
  // current 存在但为 undefined 代表未选中，不能退回 retainedBy。
  if ('current' in list) return list.current
  const rows = list.byId ?? {}
  for (const id of Object.keys(rows)) {
    if ((rows[id]?.retainedBy?.mainView ?? 0) > 0) return id
  }
  return undefined
}

export function partialTextOf(partial: unknown): string {
  if (partial === null || typeof partial !== 'object') return ''
  const blocks = (partial as { blocks?: readonly unknown[] }).blocks
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { kind?: string; text?: unknown }
    if ((b.kind === 'text' || b.kind === 'reasoning') && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join(' ')
}

/** 短工具调用可能来不及进入 runningCalls，流式 tool-call 块也算活动。 */
export function partialHasToolCall(partial: unknown): boolean {
  if (partial === null || typeof partial !== 'object') return false
  const blocks = (partial as { blocks?: readonly unknown[] }).blocks
  if (!Array.isArray(blocks)) return false
  return blocks.some(block => block !== null && typeof block === 'object'
    && (block as { kind?: string }).kind === 'tool-call')
}

/** 状态机消费的旧版 chat 兼容切片（partial / runningCalls / turnEnds）。 */
export interface ChatCompatSlice {
  partial?: unknown
  runningCalls?: readonly unknown[]
  turnEnds?: ReadonlyMap<number, number>
}

/**
 * 把 chat 投影归一成状态机要的三个信号，兼容两代快照：
 * - DSH 0.3（及更早）：`ChatSnapshot.legacy` 直接带 partial / runningCalls / turnEnds；
 * - DSH 0.4：`legacy` 移除，改为从 `nodes`（assistant-step / tool-call）与 `timeline.turns` 推导。
 *
 * 任何字段缺失都返回安全默认值，不抛错——桌宠状态更新绝不能因宿主快照升级而中断。
 */
export function chatSliceOf(snapshot: unknown): ChatCompatSlice | undefined {
  if (snapshot === null || typeof snapshot !== 'object') return undefined
  const raw = snapshot as {
    legacy?: ChatCompatSlice
    nodes?: { values?: () => readonly unknown[] }
    timeline?: { turns?: ReadonlyMap<number, unknown> }
  }
  if (raw.legacy !== undefined) return raw.legacy

  const values = typeof raw.nodes?.values === 'function' ? raw.nodes.values() : undefined
  const turns = raw.timeline?.turns
  if (values === undefined && turns === undefined) return undefined

  const blocks: unknown[] = []
  const runningCalls: unknown[] = []
  let hasRunningAssistant = false
  for (const entry of values ?? []) {
    if (entry === null || typeof entry !== 'object') continue
    const node = entry as { kind?: unknown; data?: Record<string, unknown> | null }
    if (node.kind === 'assistant-step' && node.data !== null && node.data !== undefined) {
      if (node.data.status === 'running' && Array.isArray(node.data.blocks)) {
        hasRunningAssistant = true
        blocks.push(...node.data.blocks)
      }
      continue
    }
    if (node.kind === 'tool-call' && node.data !== null && node.data !== undefined) {
      const root = node.data.root
      if (root !== null && typeof root === 'object' && !('kind' in root)) {
        // 0.4 RunningToolCall：phase = 'preparing' | 'start'，尚无 result 的 kind 字段。
        const phase = (root as { phase?: unknown }).phase
        if (phase === 'preparing' || phase === 'start') runningCalls.push(root)
      }
    }
  }
  const turnEnds = new Map<number, number>()
  if (turns !== undefined) {
    for (const [turn, rawTurn] of turns) {
      if (rawTurn === null || typeof rawTurn !== 'object') continue
      const end = (rawTurn as { end?: { seq?: unknown } }).end
      if (end !== null && end !== undefined && typeof end.seq === 'number' && Number.isFinite(end.seq)) {
        turnEnds.set(Number(turn), end.seq)
      }
    }
  }
  return {
    partial: hasRunningAssistant ? { blocks } : null,
    runningCalls,
    turnEnds,
  }
}
