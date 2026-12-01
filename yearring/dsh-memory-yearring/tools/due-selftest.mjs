#!/usr/bin/env node
/**
 * tools/due-selftest.mjs —— 主动提醒 due store 自测（临时目录，不碰生产数据）
 * 用法：node tools/due-selftest.mjs
 */
import { mkdtemp, rm, readFile, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import * as due from '../lib/due.mjs'

const PERSONA = 'testpersona'
let pass = 0, fail = 0
const results = []
function check(name, fn) {
  return (async () => {
    try { await fn(); pass++; results.push(['ok  ', name]) }
    catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
  })()
}

const root = await mkdtemp(join(tmpdir(), 'due-selftest-'))
const base = { dataRoot: root, personaId: PERSONA }
const rec = {
  kind: 'borrow_return', title: '把田恬的软木瑜伽砖还回去', detail: '被猫抓出印子',
  owner: 'user', dateText: '这周六', dueDate: '2026-12-12', datePrecision: 'day',
  confidence: 0.85, anchors: [{ claimId: 'c1', quote: '说这周六还她就行', turn: 4048, time: '2026-12-10T12:58:12+08:00' }],
}

await check('空库：list 返回 0 条且不报错', async () => {
  const r = await due.listDue({ ...base })
  assert.equal(r.ok, true)
  assert.equal(r.total, 0)
  assert.equal(r.items.length, 0)
})

await check('append 1 条 → 折叠出 1 条 open', async () => {
  const w = await due.appendDue({ ...base, records: [rec] })
  assert.equal(w.ok, true)
  assert.equal(w.accepted, 1)
  const r = await due.listDue({ ...base, status: 'open' })
  assert.equal(r.total, 1)
  assert.equal(r.items[0].title, rec.title)
  assert.equal(r.items[0].dueDate, '2026-12-12')
  assert.equal(r.items[0].owner, 'user')
})

await check('同标题同日期再 append → 不重复，锚点去重累加', async () => {
  const w = await due.appendDue({
    ...base,
    records: [{ ...rec, anchors: [{ claimId: 'c2', quote: '田恬说这周六还她就行', turn: 4049 }] }],
  })
  assert.equal(w.accepted, 1)
  const r = await due.listDue({ ...base, includeAll: true, limit: 100 })
  assert.equal(r.total, 1, '同 dueId 不应变两条')
  assert.equal(r.items[0].anchors.length, 2, '两条锚点应累加')
})

await check('坏记录 fail-closed：缺 owner / 缺日期 / 非法 kind', async () => {
  const w = await due.appendDue({
    ...base,
    records: [
      { ...rec, owner: undefined },
      { ...rec, dueDate: '明天' },
      { ...rec, kind: 'mystery' },
      { ...rec, title: '' },
    ],
  })
  assert.equal(w.accepted, 0)
  assert.equal(w.rejected, 4)
})

await check('状态 open→done → list(open) 不再包含，list(done) 包含', async () => {
  const before = await due.listDue({ ...base, status: 'open', limit: 100 })
  const id = before.items[0].dueId
  const s = await due.setDueState({ ...base, dueId: id, status: 'done', note: '还了', actor: 'user' })
  assert.equal(s.ok, true)
  assert.equal(s.previous, 'open')
  const open = await due.listDue({ ...base, status: 'open', limit: 100 })
  assert.equal(open.items.some((d) => d.dueId === id), false)
  const done = await due.listDue({ ...base, status: 'done', limit: 100 })
  assert.equal(done.items.some((d) => d.dueId === id), true)
})

await check('非法状态 / 不存在 dueId → 报错', async () => {
  await assert.rejects(() => due.setDueState({ ...base, dueId: 'due_nope', status: 'weird' }), /非法状态/)
  await assert.rejects(() => due.setDueState({ ...base, dueId: 'due_nope', status: 'done' }), /找不到 dueId/)
})

await check('日期过滤：窗口内能查到、窗口外查不到', async () => {
  const w = await due.appendDue({
    ...base,
    records: [{ ...rec, title: '月底交房租', dueDate: '2026-11-30', dateText: '月底' }],
  })
  assert.equal(w.accepted, 1)
  const inWin = await due.listDue({ ...base, status: 'open', dueDateFrom: '2026-11-29', dueDateTo: '2026-12-01', limit: 100 })
  assert.equal(inWin.items.some((d) => d.dueDate === '2026-11-30'), true)
  const outWin = await due.listDue({ ...base, status: 'open', dueDateFrom: '2026-12-20', dueDateTo: '2026-12-31', limit: 100 })
  assert.equal(outWin.items.some((d) => d.dueDate === '2026-11-30'), false)
})

await check('dueCandidates：只取到期窗口 + 置信度达标 + 冷却未过', async () => {
  const c = await due.dueCandidates({ ...base, nowYmd: '2026-11-30', windowDays: 1 })
  assert.equal(c.ok, true)
  assert.equal(c.window.from, '2026-11-29')
  assert.equal(c.window.to, '2026-12-01')
  assert.equal(c.items.some((d) => d.dueDate === '2026-11-30'), true)
})

await check('recordRemind → lastRemindedAt 写入，冷却内不再候选', async () => {
  const list = await due.listDue({ ...base, status: 'open', dueDateFrom: '2026-11-30', dueDateTo: '2026-11-30', limit: 10 })
  const id = list.items[0].dueId
  const now = Date.parse('2026-11-30T09:00:00+08:00')
  await due.recordRemind({ ...base, dueIds: [id], now: new Date(now) })
  const c = await due.dueCandidates({ ...base, nowYmd: '2026-11-30', windowDays: 1, now })
  assert.equal(c.items.some((d) => d.dueId === id), false, '冷却 12h 内不应再候选')
  const c2 = await due.dueCandidates({ ...base, nowYmd: '2026-11-30', windowDays: 1, now: now + 13 * 3600 * 1000 })
  assert.equal(c2.items.some((d) => d.dueId === id), true, '过了冷却应重新候选')
})

await check('A3/A4：snooze 未到期不候选、到期复活，且不改 due.jsonl 状态', async () => {
  const w = await due.appendDue({
    ...base,
    records: [{ ...rec, title: '给爸寄保温杯', dueDate: '2026-12-01', dateText: '下周二' }],
  })
  assert.equal(w.accepted, 1)
  const list = await due.listDue({ ...base, status: 'open', dueDateFrom: '2026-12-01', dueDateTo: '2026-12-01', limit: 10 })
  const id = list.items[0].dueId
  await due.setDueState({ ...base, dueId: id, status: 'snoozed', snoozedUntil: '2026-12-02T09:00:00+08:00' })
  const all = await due.listDue({ ...base, includeAll: true, limit: 100 })
  assert.equal(all.items.find((d) => d.dueId === id).status, 'snoozed')

  const during = await due.dueCandidates({
    ...base, nowYmd: '2026-12-01', windowDays: 3,
    now: Date.parse('2026-12-01T10:00:00+08:00'),
  })
  assert.equal(during.items.some((d) => d.dueId === id), false, 'snooze 未到期不应候选')

  const after = await due.dueCandidates({
    ...base, nowYmd: '2026-12-01', windowDays: 3,
    now: Date.parse('2026-12-03T10:00:00+08:00'),
  })
  assert.equal(after.items.some((d) => d.dueId === id), true, 'snooze 到期应复活候选（A3 修复点）')

  const still = await due.listDue({ ...base, includeAll: true, limit: 100 })
  assert.equal(still.items.find((d) => d.dueId === id).status, 'snoozed', '复活只在候选层放行，状态不变')
})

await check('snooze 脏数据（没带 snoozedUntil）不永久静默', async () => {
  const w = await due.appendDue({
    ...base,
    records: [{ ...rec, title: '续借图书', dueDate: '2026-12-03', dateText: '下周三' }],
  })
  assert.equal(w.accepted, 1)
  const list = await due.listDue({ ...base, status: 'open', dueDateFrom: '2026-12-03', dueDateTo: '2026-12-03', limit: 10 })
  const id = list.items[0].dueId
  await due.setDueState({ ...base, dueId: id, status: 'snoozed' })
  const c = await due.dueCandidates({
    ...base, nowYmd: '2026-12-03', windowDays: 1,
    now: Date.parse('2026-12-03T10:00:00+08:00'),
  })
  assert.equal(c.items.some((d) => d.dueId === id), true, '没有 until 的 snooze 视为未生效')
})

await check('tornTail：末行坏掉不吞掉前面的有效记录', async () => {
  const f = due.dueFile(root, PERSONA)
  await appendFile(f, '{"op":"create","due":{"dueId":"half', 'utf8')
  const r = await due.listDue({ ...base, includeAll: true, limit: 100 })
  assert.equal(r.tornTail, true)
  assert.ok(r.total >= 2, '有效记录仍应读出')
})

await check('shiftYmd 跨月/跨年', async () => {
  assert.equal(due.shiftYmd('2026-11-30', 1), '2026-12-01')
  assert.equal(due.shiftYmd('2026-12-31', 1), '2027-01-01')
  assert.equal(due.shiftYmd('2027-01-01', -1), '2026-12-31')
})

await check('dueStats 计数与 owner 分布', async () => {
  const st = await due.dueStats({ ...base })
  assert.equal(st.ok, true)
  assert.ok(st.unique >= 2)
  assert.equal(typeof st.byStatus, 'object')
})

await rm(root, { recursive: true, force: true })

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
