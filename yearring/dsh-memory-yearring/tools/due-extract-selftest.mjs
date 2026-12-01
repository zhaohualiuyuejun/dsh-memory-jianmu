#!/usr/bin/env node
/**
 * tools/due-extract-selftest.mjs —— 抽取器自测（mock 宿主 LLM，不花钱、不碰生产）
 * 用法：node tools/due-extract-selftest.mjs
 */
import assert from 'node:assert/strict'
import { extractDue } from '../lib/due-extract.mjs'

let pass = 0, fail = 0
const results = []
async function check(name, fn) {
  try { await fn(); pass++; results.push(['ok  ', name]) }
  catch (e) { fail++; results.push(['FAIL', `${name} → ${e.message}`]) }
}

/** mock ctx.llm：返回固定文本，模拟一次流 */
function mockLlm(text) {
  return {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', text }
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 60 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const claims = [
  {
    claimId: 'c_user_1', speaker: 'user', title: '小赵欠五十',
    anchor: { t: '2026-11-13T15:04:47+08:00', quote: '我借了他五十，说下周三还我，还专门设了个闹钟怕自己忘' },
  },
  {
    claimId: 'c_asst_1', speaker: 'assistant', title: '答应提醒生日',
    anchor: { t: '2027-01-12T19:35:50+08:00', quote: '行，腊月十二那天我提醒你给我爸打电话，保温杯记得让妈在饭桌上拆' },
  },
]

await check('空 claims → 不调模型、返回 0', async () => {
  let called = false
  const ctx = { stream() { called = true; return (async function* () {})() } }
  const r = await extractDue({ llmCtx: ctx, claims: [] })
  assert.equal(r.ok, true)
  assert.equal(r.records.length, 0)
  assert.equal(called, false)
})

await check('正常抽取：owner 从 speaker 映射 + 日期确定性解析', async () => {
  const reply = JSON.stringify([
    { kind: 'borrow_return', title: '小赵下周三还五十', dateText: '下周三', quote: '说下周三还我', evidenceClaimId: 'c_user_1', confidence: 0.9 },
    { kind: 'commit', title: '腊月十二提醒给爸打电话', dateText: '腊月十二', quote: '腊月十二那天我提醒你给我爸打电话', evidenceClaimId: 'c_asst_1', confidence: 0.8 },
  ])
  const r = await extractDue({ llmCtx: mockLlm(reply), claims })
  assert.equal(r.ok, true)
  assert.equal(r.records.length, 2)
  const byTitle = Object.fromEntries(r.records.map((x) => [x.title, x]))
  assert.equal(byTitle['小赵下周三还五十'].owner, 'user')
  assert.equal(byTitle['小赵下周三还五十'].dueDate, '2026-11-18')
  assert.equal(byTitle['腊月十二提醒给爸打电话'].owner, 'assistant', 'assistant 说话 → owner=assistant（§15）')
  assert.equal(byTitle['腊月十二提醒给爸打电话'].dueDate, '2027-01-19')
  assert.equal(r.records[0].anchors[0].claimId, 'c_user_1')
})

await check('丢弃：quote 不逐字 / evidenceClaimId 不存在 / 日期解析不了', async () => {
  const reply = JSON.stringify([
    { kind: 'commit', title: 'A', dateText: '下周三', quote: '这句话原文里没有', evidenceClaimId: 'c_user_1', confidence: 0.9 },
    { kind: 'commit', title: 'B', dateText: '下周三', quote: '说下周三还我', evidenceClaimId: 'c_missing', confidence: 0.9 },
    { kind: 'commit', title: 'C', dateText: '某天', quote: '说下周三还我', evidenceClaimId: 'c_user_1', confidence: 0.9 },
    { kind: 'mystery', title: 'D', dateText: '下周三', quote: '说下周三还我', evidenceClaimId: 'c_user_1', confidence: 0.9 },
  ])
  const r = await extractDue({ llmCtx: mockLlm(reply), claims })
  assert.equal(r.records.length, 0)
  assert.equal(r.dropped.length, 4)
  const reasons = r.dropped.map((d) => d.reason).join(' | ')
  assert.ok(reasons.includes('逐字片段'))
  assert.ok(reasons.includes('不在本批'))
  assert.ok(reasons.includes('日期解析不了'))
  assert.ok(reasons.includes('kind 非法'))
})

await check('模型输出带 ```json 围栏也能解析', async () => {
  const reply = '```json\n[{"kind":"deadline","title":"月底交房租","dateText":"月底","quote":"说下周三还我","evidenceClaimId":"c_user_1","confidence":0.7}]\n```'
  const r = await extractDue({ llmCtx: mockLlm(reply), claims })
  assert.equal(r.records.length, 1)
  assert.equal(r.records[0].datePrecision, 'day')
})

/** mock ctx.llm：按调用次数返回不同文本 */
function mockLlmSeq(texts) {
  let i = 0
  return {
    stream() {
      const text = texts[Math.min(i++, texts.length - 1)]
      return (async function* () {
        yield { type: 'text-delta', text }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

await check('分批：batchSize 有 5 的下限；6 条 claims / batchSize=5 → 2 批', async () => {
  const six = [...claims]
  for (let i = 0; i < 4; i++) {
    six.push({ claimId: `c_extra_${i}`, speaker: 'user', anchor: { t: '2026-11-20T10:00:00+08:00', quote: `下周三还钱 ${i}` } })
  }
  const replies = [
    JSON.stringify([{ kind: 'borrow_return', title: '小赵还五十', dateText: '下周三', quote: '说下周三还我', evidenceClaimId: 'c_user_1', confidence: 0.9 }]),
    JSON.stringify([{ kind: 'borrow_return', title: '尾批的事', dateText: '下周三', quote: '下周三还钱 3', evidenceClaimId: 'c_extra_3', confidence: 0.7 }]),
  ]
  const r = await extractDue({ llmCtx: mockLlmSeq(replies), claims: six, batchSize: 5 })
  assert.equal(r.batches, 2)
  assert.equal(r.records.length, 2)
  assert.equal(r.usage.promptTokens, 20)
  assert.deepEqual(r.records.map((x) => x.owner), ['user', 'user'])

  const r1 = await extractDue({ llmCtx: mockLlmSeq(replies), claims, batchSize: 1 })
  assert.equal(r1.batches, 1, 'batchSize=1 被 Math.max(5) 抬到 5')
})

await check('usage 汇总', async () => {
  const reply = JSON.stringify([{ kind: 'commit', title: 'X', dateText: '下周三', quote: '说下周三还我', evidenceClaimId: 'c_user_1', confidence: 0.9 }])
  const r = await extractDue({ llmCtx: mockLlm(reply), claims })
  assert.equal(r.usage.promptTokens, 120)
  assert.equal(r.usage.outputTokens, 60)
})

for (const [tag, name] of results) console.log(`  ${tag} ${name}`)
console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${pass + fail}`)
process.exit(fail ? 1 : 0)
