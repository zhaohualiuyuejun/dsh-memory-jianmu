#!/usr/bin/env node
/**
 * tools/inject-gate-selftest.mjs —— 统一注入闸门层自测（v1.1 · D3 · C1）
 * 覆盖：源开关 / 白名单与路径规则 / 资格闸五条出口 / 预算闸 / 信任边界 / 日志行 / 预览
 * 用法：node tools/inject-gate-selftest.mjs
 */
import assert from 'node:assert/strict'
import {
  GATE_SOURCES, sourceSwitches, matchWorkspaces, gateEligibility, gateBudget,
  wrapUntrusted, renderGateLogRow, previewGate, UNTRUSTED_HEADER,
} from '../lib/injectGate.mjs'

let pass = 0, fail = 0
const results = []
async function check(name, fn) {
  try { await fn(); pass++; results.push(['ok  ', name]) }
  catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
}

const LAB = 'C:\\work\\lab\\alice'
const PROD = 'C:\\work\\alice'

await check('GATE_SOURCES 含 due/conflict/autoRecall/handoff 四源', async () => {
  assert.deepEqual([...GATE_SOURCES], ['due', 'conflict', 'autoRecall', 'handoff'])
})

await check('sourceSwitches：due 默认关、labOnly 默认开', async () => {
  const sw = sourceSwitches('due', {})
  assert.equal(sw.on, false)
  assert.equal(sw.onKey, 'dueRecall')
  assert.equal(sw.labOnly, true)
})

await check('sourceSwitches：conflict 与 autoRecall 共用 lab 白名单', async () => {
  const cfg = { conflictCard: true, autoRecallLabOnly: true, autoRecallLabWorkspaces: LAB }
  assert.equal(sourceSwitches('conflict', cfg).workspaces, LAB)
  assert.equal(sourceSwitches('autoRecall', cfg).workspaces, LAB)
})

await check('sourceSwitches：handoff 键名已定好（D4 直接接）', async () => {
  const sw = sourceSwitches('handoff', { handoffCard: true, handoffLabOnly: false })
  assert.equal(sw.on, true)
  assert.equal(sw.onKey, 'handoffCard')
  assert.equal(sw.labOnly, false)
})

await check('matchWorkspaces：白名单子串 + 大小写不敏感', async () => {
  assert.equal(matchWorkspaces(LAB, 'C:\\work\\lab\\alice'), true)
  assert.equal(matchWorkspaces('C:\\WORK\\LAB\\Alice', 'c:\\work\\lab\\alice'), true)
  assert.equal(matchWorkspaces('D:\\lab', ''), true, '盘符:\\lab')
  assert.equal(matchWorkspaces('C:\\work\\lab\\proj', ''), true, '路径含 lab 段')
  assert.equal(matchWorkspaces('C:\\work\\lab.2026', ''), true, 'lab.xxx')
  assert.equal(matchWorkspaces('C:\\work\\tester', ''), true, '路径含 tester 段')
  assert.equal(matchWorkspaces(PROD, ''), false, '生产路径不放行')
  assert.equal(matchWorkspaces('C:\\work\\labor', ''), false, 'labor 不是 lab 段')
})

await check('gateEligibility：injectEnabled=false → INJECT_OFF', async () => {
  const g = gateEligibility({ source: 'due', cfg: { injectEnabled: false, dueRecall: true } })
  assert.equal(g.ok, false)
  assert.equal(g.code, 'INJECT_OFF')
})

await check('gateEligibility：子代理会话 → SUBAGENT_SKIP', async () => {
  const g = gateEligibility({
    source: 'due', cfg: { injectEnabled: true, subagentSkip: true, dueRecall: true },
    sessionHeader: { origin: 'subagent' },
  })
  assert.equal(g.code, 'SUBAGENT_SKIP')
})

await check('gateEligibility：源开关关着 → SOURCE_OFF 且不查 lab', async () => {
  const g = gateEligibility({ source: 'due', cfg: { injectEnabled: true, dueRecall: false }, workspace: PROD })
  assert.equal(g.code, 'SOURCE_OFF')
  assert.equal(g.labAllowed, true, '没开就不该报 lab 挡住')
})

await check('gateEligibility：labOnly 开 + 生产工作区 → LAB_BLOCKED', async () => {
  const g = gateEligibility({
    source: 'due', cfg: { injectEnabled: true, dueRecall: true, dueRecallLabOnly: true, dueRecallLabWorkspaces: LAB },
    workspace: PROD,
  })
  assert.equal(g.code, 'LAB_BLOCKED')
  assert.equal(g.labAllowed, false)
})

await check('gateEligibility：白名单命中 → OK', async () => {
  const g = gateEligibility({
    source: 'due', cfg: { injectEnabled: true, dueRecall: true, dueRecallLabOnly: true, dueRecallLabWorkspaces: LAB },
    workspace: LAB,
  })
  assert.equal(g.ok, true)
  assert.equal(g.code, 'OK')
})

await check('gateEligibility：labOnly=false → 任何工作区都放行', async () => {
  const g = gateEligibility({
    source: 'autoRecall', cfg: { injectEnabled: true, autoRecall: true, autoRecallLabOnly: false },
    workspace: PROD,
  })
  assert.equal(g.ok, true)
})

await check('gateEligibility：conflict 也吃 lab 闸门（D3 补的裸奔源）', async () => {
  const g = gateEligibility({
    source: 'conflict',
    cfg: { injectEnabled: true, conflictCard: true, autoRecallLabOnly: true, autoRecallLabWorkspaces: '' },
    workspace: PROD,
  })
  assert.equal(g.code, 'LAB_BLOCKED')
})

await check('gateEligibility：不抛（坏 cfg 也返回结构化结果）', async () => {
  const g = gateEligibility({ source: 'due', cfg: null, workspace: null })
  assert.equal(typeof g.ok, 'boolean')
  assert.equal(g.code, 'INJECT_OFF')
})

await check('gateBudget：空/超预算/正常', async () => {
  assert.equal(gateBudget({ chars: 0, maxChars: 300 }).code, 'EMPTY')
  assert.equal(gateBudget({ chars: 500, maxChars: 300 }).code, 'OVER_BUDGET')
  assert.equal(gateBudget({ chars: 200, maxChars: 300 }).code, 'OK')
  assert.equal(gateBudget({ chars: 200, maxChars: 0 }).ok, true, '0 = 不限')
})

await check('wrapUntrusted：空返回空、正常加头、已带头幂等', async () => {
  assert.equal(wrapUntrusted(''), '')
  assert.equal(wrapUntrusted('  '), '')
  const once = wrapUntrusted('【到期提醒】明天还砖')
  assert.ok(once.startsWith(UNTRUSTED_HEADER))
  assert.ok(once.includes('【到期提醒】'))
  assert.equal(wrapUntrusted(once), once, '幂等：不能叠两层头')
})

await check('renderGateLogRow：含 source/at，不带正文', async () => {
  const row = renderGateLogRow({ source: 'due', sid: 's-1', outcome: 'injected', n: 2, chars: 88, extra: { personaId: 'alice' } })
  assert.equal(row.source, 'due')
  assert.equal(row.n, 2)
  assert.equal(row.chars, 88)
  assert.equal(row.personaId, 'alice')
  assert.ok(row.at)
  assert.equal(JSON.stringify(row).includes('明天还砖'), false, '日志不能带正文')
})

await check('previewGate：返回开关键与 lab 明细（预览与注入同源）', async () => {
  const p = previewGate({
    source: 'conflict',
    cfg: { injectEnabled: true, conflictCard: true, autoRecallLabOnly: true, autoRecallLabWorkspaces: LAB },
    workspace: LAB,
  })
  assert.equal(p.ok, true)
  assert.equal(p.switchKey, 'conflictCard')
  assert.equal(p.labOnly, true)
  assert.equal(p.workspaces, LAB)
})

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
