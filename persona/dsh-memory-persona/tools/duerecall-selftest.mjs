#!/usr/bin/env node
/**
 * tools/duerecall-selftest.mjs —— 到期提醒注入段渲染自测（纯函数，不碰数据）
 * 用法：node tools/duerecall-selftest.mjs
 */
import assert from 'node:assert/strict'
import { renderDueBlock, ymdOf } from '../lib/dueRecall.mjs'

let pass = 0, fail = 0
const results = []
async function check(name, fn) {
  try { await fn(); pass++; results.push(['ok  ', name]) }
  catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
}

await check('空列表 → 空字符串（调用方据此不加段）', async () => {
  assert.equal(renderDueBlock([]), '')
  assert.equal(renderDueBlock(null), '')
})

await check('单条 user：日期 + 标题', async () => {
  const s = renderDueBlock([{ dueDate: '2026-12-12', title: '把田恬的软木瑜伽砖还回去', owner: 'user' }])
  assert.match(s, /^【到期提醒】/)
  assert.match(s, /12-12 把田恬的软木瑜伽砖还回去/)
})

await check('owner=assistant 加「我答应过：」前缀', async () => {
  const s = renderDueBlock([{ dueDate: '2026-12-25', title: '桐桐生日，送积木', owner: 'assistant' }])
  assert.match(s, /我答应过：桐桐生日，送积木/)
})

await check('maxItems 生效（默认 2，传 1 只出 1 条）', async () => {
  const items = [
    { dueDate: '2026-12-01', title: 'A', owner: 'user' },
    { dueDate: '2026-12-02', title: 'B', owner: 'user' },
  ]
  const s = renderDueBlock(items, { maxItems: 1 })
  assert.ok(s.includes('A'))
  assert.ok(!s.includes('B'))
})

await check('maxChars 预算：超预算的条目不进', async () => {
  const long = '很长'.repeat(100)
  const s = renderDueBlock([{ dueDate: '2026-12-01', title: long, owner: 'user' }], { maxChars: 80 })
  assert.equal(s, '', '单条超预算 → 空段，不硬塞')
})

await check('缺 dueDate/title 的条目被跳过', async () => {
  const s = renderDueBlock([
    { dueDate: null, title: 'A', owner: 'user' },
    { dueDate: '2026-12-01', title: '', owner: 'user' },
    { dueDate: '2026-12-02', title: 'B', owner: 'user' },
  ])
  assert.ok(s.includes('B'))
  assert.ok(!s.includes('A'))
})

await check('ymdOf 用本地日期', async () => {
  assert.equal(ymdOf(new Date(2026, 10, 21)), '2026-11-21')
  assert.equal(ymdOf(new Date(2027, 0, 1)), '2027-01-01')
})

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
