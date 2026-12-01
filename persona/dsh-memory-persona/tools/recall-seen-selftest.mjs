#!/usr/bin/env node
/**
 * tools/recall-seen-selftest.mjs —— 自动召回「已提过」持久化去重自测（v1.1 · L2）
 * 覆盖：落盘回读 / TTL 过期 / 不同指纹互不影响 / 无文件降级 / 只存指纹不存正文
 * 用法：node tools/recall-seen-selftest.mjs
 */
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createRecallSeenStore, SEEN_TTL_MS } from '../lib/recall-seen.mjs'

let pass = 0, fail = 0
const results = []
async function check(name, fn) {
  try { await fn(); pass++; results.push(['ok  ', name]) }
  catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
}

const root = await mkdtemp(join(tmpdir(), 'recall-seen-selftest-'))
const file = join(root, 'auto-recall-seen.jsonl')

await check('空库：没有文件也能正常 load / has=false', async () => {
  const st = createRecallSeenStore({ file })
  const r = await st.load()
  assert.equal(r.ok, true)
  assert.equal(r.rows, 0)
  assert.equal(st.has('abc'), false)
})

await check('add 后 has=true，且落盘为 JSONL（只含指纹/sid/时间）', async () => {
  const st = createRecallSeenStore({ file })
  await st.load()
  await st.add('fp-aaa', { sid: 'session-123456789' })
  assert.equal(st.has('fp-aaa'), true)
  const raw = await readFile(file, 'utf8')
  const rows = raw.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].fp, 'fp-aaa')
  assert.ok(rows[0].t > 0)
  assert.equal(raw.includes('那家店'), false, '绝不能写正文')
})

await check('新实例 load 能读回（跨会话/重启生效）', async () => {
  const st2 = createRecallSeenStore({ file })
  const r = await st2.load()
  assert.equal(r.rows >= 1, true)
  assert.equal(st2.has('fp-aaa'), true)
})

await check('TTL 过期后 has=false', async () => {
  const st = createRecallSeenStore({ file, ttlMs: 1000 })
  await st.load(Date.now() - 5000) // 读回时时间戳是旧的
  await st.add('fp-old', {}, Date.now() - 3000)
  assert.equal(st.has('fp-old', Date.now()), false, '超过 ttl 应视为未提')
})

await check('不同指纹互不影响', async () => {
  const st = createRecallSeenStore({ file })
  await st.load()
  await st.add('fp-x')
  assert.equal(st.has('fp-x'), true)
  assert.equal(st.has('fp-y'), false)
})

await check('空指纹 add 返回 false、has 返回 false', async () => {
  const st = createRecallSeenStore({ file })
  assert.equal(await st.add(''), false)
  assert.equal(st.has(''), false)
})

await check('无 file 时不落盘也不抛（纯内存降级）', async () => {
  const st = createRecallSeenStore({ file: '' })
  const r = await st.load()
  assert.equal(r.skipped, 'no-file')
  await st.add('fp-mem')
  assert.equal(st.has('fp-mem'), true)
})

await check('maxRows 超限按时间淘汰最老的一半', async () => {
  const st = createRecallSeenStore({ file: '', maxRows: 4 })
  for (let i = 0; i < 6; i++) await st.add(`fp-${i}`, {}, Date.now() + i)
  assert.ok(st.size() <= 4, `size=${st.size()}`)
})

await rm(root, { recursive: true, force: true })

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
