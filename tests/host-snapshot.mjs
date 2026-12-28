import test from 'node:test'
import assert from 'node:assert/strict'
import { chatSliceOf, currentSessionId, partialTextOf, partialHasToolCall, sessionStatusSourceOf } from '../src/client/host-snapshot.ts'

test('0.1.5 current 包含未选中状态，优先于主视图持有记录', () => {
  const byId = { a: { retainedBy: { mainView: 1 } } }
  assert.equal(currentSessionId({ current: 'b', byId }), 'b')
  assert.equal(currentSessionId({ current: undefined, byId }), undefined)
})

test('0.1.7 只接受 mainView 的正持有计数', () => {
  assert.equal(currentSessionId({ byId: {
    a: undefined, b: { retainedBy: { other: 1, mainView: 0 } },
    c: { retainedBy: { mainView: -1 } }, d: { retainedBy: { mainView: 2 } },
  } }), 'd')
  assert.equal(currentSessionId({}), undefined)
  assert.equal(currentSessionId({ byId: { a: {} } }), undefined)
})

test('缺失或损坏的流式输入返回空结果', () => {
  for (const partial of [null, undefined, 3, 'text', {}, { blocks: null }, { blocks: {} }]) {
    assert.equal(partialTextOf(partial), '')
    assert.equal(partialHasToolCall(partial), false)
  }
})

test('混合流式块只拼文本与推理，独立识别工具块', () => {
  const partial = { blocks: [null, 1, 'ignored', { kind: 'text', text: '正文' },
    { kind: 'reasoning', text: '思考' }, { kind: 'text', text: 42 },
    { kind: 'image', text: '忽略' }, { kind: 'tool-call' }] }
  assert.equal(partialTextOf(partial), '正文 思考')
  assert.equal(partialHasToolCall(partial), true)
  assert.equal(partialHasToolCall({ blocks: [{ kind: 'text', text: 'tool-call' }] }), false)
})

test('chatSliceOf：0.3 的 legacy 切片原样返回；0.4 从 nodes / timeline 推导 partial / runningCalls / turnEnds', () => {
  const legacy = {
    partial: { blocks: [{ kind: 'text', text: '旧版' }] },
    runningCalls: [{ callId: 'old' }],
    turnEnds: new Map([[1, 9]]),
  }
  assert.equal(chatSliceOf({ legacy }), legacy)

  const snap04 = {
    nodes: {
      values: () => [
        { kind: 'assistant-step', data: { status: 'running', blocks: [
          { kind: 'reasoning', text: '想' },
          { kind: 'text', text: '答' },
          { kind: 'tool-call', callId: 'c1' },
        ] } },
        { kind: 'assistant-step', data: { status: 'settled', blocks: [{ kind: 'text', text: '旧回合' }] } },
        { kind: 'tool-call', data: { root: { callId: 'c1', phase: 'start', name: 'cua_run_code' } } },
        { kind: 'tool-call', data: { root: { kind: 'tool-result', callId: 'old', result: [] } } },
      ],
    },
    timeline: {
      turns: new Map([
        [1, { end: { seq: 5 } }],
        [2, { end: undefined }],
      ]),
    },
  }
  const slice = chatSliceOf(snap04)
  assert.ok(slice !== undefined)
  assert.equal(partialTextOf(slice.partial), '想 答')
  assert.equal(partialHasToolCall(slice.partial), true)
  assert.equal(slice.runningCalls.length, 1)
  assert.equal(slice.runningCalls[0].callId, 'c1')
  assert.equal(slice.turnEnds.size, 1)
  assert.equal(slice.turnEnds.get(1), 5)
  assert.equal(slice.turnEnds.has(2), false)

  // 没有进行中的 assistant / tool 时返回安全的空值，不抛错
  const idle = chatSliceOf({ nodes: { values: () => [] }, timeline: { turns: new Map() } })
  assert.equal(idle.partial, null)
  assert.deepEqual(idle.runningCalls, [])
  assert.equal(idle.turnEnds.size, 0)
  assert.equal(chatSliceOf(null), undefined)
  assert.equal(chatSliceOf({}), undefined)
})

test('sessionStatusSourceOf：0.3 原样返回 sessionStatus；0.4 用 pendingInteractions + sessions.list.running 合成并正确退订', () => {
  const oldSource = { getSnapshot: () => new Map(), subscribe: () => () => {} }
  assert.equal(sessionStatusSourceOf(undefined, { sessionStatus: oldSource }), oldSource)

  let listRows = { a: { running: true }, b: { running: false } }
  let pendingMap = new Map([['b', { key: 'question', kind: 'ask', sessionId: 'b' }]])
  const listSubs = new Set()
  const pendingSubs = new Set()
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: listRows }),
      subscribe: (fn) => { listSubs.add(fn); return () => listSubs.delete(fn) },
    },
  }
  const uiSession = {
    pendingInteractions: {
      getSnapshot: () => pendingMap,
      subscribe: (fn) => { pendingSubs.add(fn); return () => pendingSubs.delete(fn) },
    },
  }
  const source = sessionStatusSourceOf(sessions, uiSession)
  assert.ok(source !== undefined)
  let snap = source.getSnapshot()
  assert.equal(snap.get('a').running, true)
  assert.equal(snap.get('a').pendingInteraction, undefined)
  assert.equal(snap.get('b').running, false)
  assert.equal(snap.get('b').pendingInteraction.key, 'question')
  // 只有待确认交互、尚未进入 list 的会话也要能看到
  pendingMap = new Map([...pendingMap, ['c', { key: 'approval', sessionId: 'c' }]])
  snap = source.getSnapshot()
  assert.equal(snap.get('c').pendingInteraction.key, 'approval')
  assert.equal(snap.get('c').running, false)

  let changes = 0
  const off = source.subscribe(() => { changes += 1 })
  listRows = { a: { running: false }, b: { running: false } }
  for (const fn of listSubs) fn()
  pendingMap = new Map()
  for (const fn of pendingSubs) fn()
  assert.equal(changes, 2)
  off()
  assert.equal(listSubs.size, 0)
  assert.equal(pendingSubs.size, 0)
  assert.equal(sessionStatusSourceOf(sessions, { pendingInteractions: undefined }), undefined)
})
