#!/usr/bin/env node
/**
 * tools/due-cursor-selftest.mjs —— due 抽取游标自测（临时目录，不碰生产数据）
 * 覆盖：读写回环 / 原子写 / 坏文件容错 / 显式排序 / 游标选材 / 同批不重抽
 * 用法：node tools/due-cursor-selftest.mjs
 */
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import * as cursor from '../lib/due-cursor.mjs'

const PERSONA = 'testpersona'
let pass = 0, fail = 0
const results = []
function check(name, fn) {
  return (async () => {
    try { await fn(); pass++; results.push(['ok  ', name]) }
    catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
  })()
}

const root = await mkdtemp(join(tmpdir(), 'due-cursor-selftest-'))
const base = { dataRoot: root, personaId: PERSONA }

const mk = (id, at) => ({ claimId: id, createdAt: at, speaker: 'user', anchor: { quote: `原话-${id}`, t: '2026-11-20T10:00:00+08:00' } })
const claims = [
  mk('c3', 3000),
  mk('c1', 1000),
  mk('c5', 5000),
  mk('c2', 2000),
  mk('c4', 4000),
]

await check('首次读：没有游标文件 → exists=false, cursor=null, 不算损坏', async () => {
  const r = await cursor.readDueCursor(base)
  assert.equal(r.ok, true)
  assert.equal(r.exists, false)
  assert.equal(r.cursor, null)
  assert.equal(r.corrupt, false)
})

await check('写游标 → 回读一致（原子写落盘）', async () => {
  const w = await cursor.writeDueCursor({ ...base, lastCreatedAt: 3000, lastClaimId: 'c3', lastRunId: 'run-1' })
  assert.equal(w.ok, true)
  assert.equal(w.cursor.lastCreatedAt, 3000)
  const r = await cursor.readDueCursor(base)
  assert.equal(r.exists, true)
  assert.equal(r.corrupt, false)
  assert.equal(r.cursor.lastCreatedAt, 3000)
  assert.equal(r.cursor.lastClaimId, 'c3')
  assert.equal(r.cursor.lastRunId, 'run-1')
  const raw = JSON.parse(await readFile(cursor.dueCursorFile(root, PERSONA), 'utf8'))
  assert.equal(raw.schemaVersion, cursor.CURSOR_SCHEMA)
  assert.equal(raw.lastCreatedAt, 3000)
})

await check('坏 JSON：当作不存在（corrupt=true），绝不抛错', async () => {
  const f = cursor.dueCursorFile(root, PERSONA)
  await writeFile(f, '{"lastCreatedAt": 30', 'utf8')
  const r = await cursor.readDueCursor(base)
  assert.equal(r.ok, true)
  assert.equal(r.exists, false)
  assert.equal(r.cursor, null)
  assert.equal(r.corrupt, true)
  assert.ok(r.code)
})

await check('坏字段（lastCreatedAt 非数字）：判损坏并按从头开始', async () => {
  const f = cursor.dueCursorFile(root, PERSONA)
  await writeFile(f, JSON.stringify({ lastCreatedAt: 'abc', lastClaimId: 'c1' }), 'utf8')
  const r = await cursor.readDueCursor(base)
  assert.equal(r.corrupt, true)
  assert.equal(r.cursor, null)
  const sel = cursor.selectClaimsByCursor({ claims, cursor: r.cursor, limit: 2 })
  assert.deepEqual(sel.claims.map((c) => c.claimId), ['c1', 'c2'], '坏游标 = 从最早开始，limit 封顶')
})

await check('排序：createdAt 升序 + claimId tie-break', async () => {
  const sorted = cursor.sortClaimsByCreatedAt([
    mk('b', 1000), mk('a', 1000), mk('z0', 0), mk('c', 2000),
  ])
  assert.deepEqual(sorted.map((c) => c.claimId), ['z0', 'a', 'b', 'c'])
})

await check('createdAt 缺失 → 0，排最前（不当作最新）', async () => {
  const sorted = cursor.sortClaimsByCreatedAt([mk('c1', 1000), { claimId: 'cX' }])
  assert.deepEqual(sorted.map((c) => c.claimId), ['cX', 'c1'])
  assert.equal(cursor.claimCreatedAt({ claimId: 'cX' }), 0)
})

await check('compareClaimToCursor：毫秒相等时用 claimId 字典序', async () => {
  const cur = { lastCreatedAt: 2000, lastClaimId: 'c2' }
  assert.equal(cursor.compareClaimToCursor(mk('c1', 1000), cur), -1)
  assert.equal(cursor.compareClaimToCursor(mk('c3', 3000), cur), 1)
  assert.equal(cursor.compareClaimToCursor(mk('c2', 2000), cur), 0)
  assert.equal(cursor.compareClaimToCursor(mk('c2a', 2000), cur), 1)
  assert.equal(cursor.compareClaimToCursor(mk('c1a', 2000), cur), -1)
})

await check('游标选材：只取游标之后的前 limit 条（追平语义）', async () => {
  const sel = cursor.selectClaimsByCursor({
    claims, cursor: { lastCreatedAt: 2000, lastClaimId: 'c2' }, limit: 2,
  })
  assert.equal(sel.cursorUsed, true)
  assert.deepEqual(sel.claims.map((c) => c.claimId), ['c3', 'c4'])
  assert.equal(sel.pending, 3)
  assert.equal(sel.hasMore, true)
})

await check('A2 核心：把选出的这批推进游标后，同批二次选材 = 0', async () => {
  const first = cursor.selectClaimsByCursor({ claims, cursor: null, limit: 2 })
  assert.deepEqual(first.claims.map((c) => c.claimId), ['c1', 'c2'])
  const last = first.claims[first.claims.length - 1]
  await cursor.writeDueCursor({ ...base, lastCreatedAt: last.createdAt, lastClaimId: last.claimId })
  const back = await cursor.readDueCursor(base)
  const second = cursor.selectClaimsByCursor({ claims, cursor: back.cursor, limit: 2 })
  assert.deepEqual(second.claims.map((c) => c.claimId), ['c3', 'c4'], '已抽过的 c1/c2 不再出现')
})

await check('追到最新：pending=0 且 claims 为空', async () => {
  const sorted = cursor.sortClaimsByCreatedAt(claims)
  const top = sorted[sorted.length - 1]
  assert.equal(top.claimId, 'c5', 'createdAt 最大的应排最后')
  await cursor.writeDueCursor({ ...base, lastCreatedAt: top.createdAt, lastClaimId: top.claimId })
  const sel = cursor.selectClaimsByCursor({ claims, cursor: (await cursor.readDueCursor(base)).cursor, limit: 10 })
  assert.equal(sel.claims.length, 0)
  assert.equal(sel.pending, 0)
  assert.equal(sel.hasMore, false)
})

await check('limit 兜底：0/NaN 走默认 200（不截断）、负数兜底到 1', async () => {
  const zero = cursor.selectClaimsByCursor({ claims, cursor: null, limit: 0 })
  assert.equal(zero.claims.length, 5, 'limit=0 视为未填 → 默认 200')
  const nan = cursor.selectClaimsByCursor({ claims, cursor: null, limit: NaN })
  assert.equal(nan.claims.length, 5, 'limit=NaN 视为未填 → 默认 200')
  const neg = cursor.selectClaimsByCursor({ claims, cursor: null, limit: -5 })
  assert.equal(neg.claims.length, 1, 'limit=-5 兜底到 1')
})

await check('空 claims：不报错、返回空', async () => {
  const sel = cursor.selectClaimsByCursor({ claims: [], cursor: null })
  assert.equal(sel.ok, true)
  assert.equal(sel.claims.length, 0)
  assert.equal(sel.total, 0)
})

await rm(root, { recursive: true, force: true })

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
