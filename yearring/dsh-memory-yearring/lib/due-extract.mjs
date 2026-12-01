/**
 * lib/due-extract.mjs —— 主动提醒 due-v1 抽取器（读 claims，不重扫 chunks）
 * =====================================================================
 * 设计依据：plans/2026-11-14-主动提醒-跨层设计.md §4.1/§4.2/§15
 *
 * 分工（2.2 原型已验证）：
 *   · LLM 只抽 kind/title/dateText/quote/evidenceClaimId/confidence
 *   · owner 从 claim.speaker 直接映射（§15，不重新推断）
 *   · 绝对日期交 lib/due-date.mjs 确定性解析（不让模型算）
 *
 * 纪律：
 *   · 不自动调用；只有工具带 confirm=true 才花 token
 *   · 一次批量一次调用，不自动重试
 *   · 没有逐字 quote / 没有合法日期 → 丢弃（fail-closed）
 */
import { callLlm, parseClaimsJson } from './llm.mjs'
import { parseDueDate } from './due-date.mjs'
import { YearError } from './errors.mjs'

export const DUE_SYS = `你是「主动提醒」抽取器 due-v1。输入是一批已经提炼好的 claims（每条带 claimId、锚点时间、说话人、原话 quote）。从中找出**未来会到期、到时候值得提醒**的事，输出 JSON 数组。

硬约束（全部必须遵守）：
1. 只抽这五类：承诺（答应要做什么）、约定（约好时间/地点做什么）、借还（借了或要还东西）、截止日（某天前必须完成）、续费（到期要续）。
   - 到某天要做的**具体事**也算（如"腊月十二是爸生日，那天打电话/寄杯子""除夕爸妈去西安""正月初四猫舍开门去买猫砂"），只要 claim 给了日期、且是将来要做或要发生的事。
2. 不抽：普通日期、**纯**生日/节日信息（只提日期本身、没说那天要做什么）、假设、梦、否定句、已经做完的事、纯闲聊。
   - 转述家人朋友的**具体日程安排**（如"我爸说除夕他和妈去西安"）可抽；转述闲聊/评价不抽。
3. dateText 必须逐字取自 claim.quote 里的日期说法（如"后天""下周二""这个月27号""春节前五天""腊月十二"），**绝不要自己换算成公历日期**。
   - 必须取原文里**最具体**的日期说法：既有"生日那天"又有"农历腊月十二"，就写"腊月十二"。
4. quote 必须是 claim.quote 的逐字片段，不得改写或概括。没有逐字原句就不要这条。
5. 同一件事多次提及只输出一条，取最后一次的日期说法。
6. 每条必须带 evidenceClaimId：这条抽自哪个 claim 的 id。
7. confidence 取 0~1；拿不准就给低分，但仍然输出。

输出格式（严格 JSON 数组，不要 markdown 代码块，不要解释）：
[{"kind":"commit|appointment|borrow_return|deadline|renewal","title":"一句话概括要提醒的事","dateText":"原话日期说法","quote":"逐字原句","evidenceClaimId":"claimId","confidence":0.8}]`

const OWNER_OF_SPEAKER = { user: 'user', assistant: 'assistant' }

function renderClaims(claims) {
  return claims.map((c) => {
    const t = c?.anchor?.t || c?.t || ''
    const sp = c?.speaker || 'unknown'
    const q = String(c?.anchor?.quote || c?.quote || '').replace(/\s+/g, ' ').slice(0, 500)
    return `[${c.claimId}] ${t} [${sp}] ${q}`
  }).join('\n')
}

function chunk(arr, n) {
  const out = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}

/**
 * 从一批 claims 里抽 due 记录。
 * @param {object} o
 * @param {object} o.llmCtx   宿主 ctx.llm
 * @param {Array}  o.claims   年轮 claims（含 claimId/title/speaker/anchor.quote/anchor.t）
 * @param {string} [o.provider]
 * @param {string} [o.model]
 * @param {number} [o.maxTokens]
 * @param {number} [o.timeoutMs]
 * @param {number} [o.batchSize=40]
 * @returns {{ok, records, dropped, usage, batches, error?}}
 */
export async function extractDue({
  llmCtx, claims, provider = 'deepseek-account', model = 'deepseek-flash',
  maxTokens = 8000, timeoutMs = 90000, batchSize = 40,
}) {
  const list = Array.isArray(claims) ? claims.filter((c) => c && c.claimId) : []
  if (!list.length) return { ok: true, records: [], dropped: [], usage: null, batches: 0, note: '没有待处理 claims' }

  const byId = new Map(list.map((c) => [String(c.claimId), c]))
  const records = []
  const dropped = []
  let usage = { promptTokens: 0, outputTokens: 0, estimated: false }
  let batches = 0

  for (const part of chunk(list, Math.max(5, Number(batchSize) || 40))) {
    batches++
    const r = await callLlm(llmCtx, {
      provider, model, system: DUE_SYS,
      user: `claims（每条一行：claimId 锚点时间 [说话人] 原话）：\n${renderClaims(part)}\n\n只输出 JSON 数组。`,
      maxTokens, timeoutMs,
    })
    usage.promptTokens += Number(r.usage?.promptTokens || 0)
    usage.outputTokens += Number(r.usage?.outputTokens || 0)
    if (r.usage?.estimated) usage.estimated = true

    let arr = []
    try { arr = parseClaimsJson(r.text) } catch (e) {
      throw new YearError('DUE_INVALID', `模型输出解析失败：${e.message}`, { batch: batches })
    }

    for (const item of arr) {
      const src = byId.get(String(item?.evidenceClaimId || ''))
      if (!src) { dropped.push({ title: item?.title, reason: 'evidenceClaimId 不在本批 claims 里' }); continue }
      if (!item.title || !String(item.title).trim()) { dropped.push({ title: '(无标题)', reason: '缺 title' }); continue }
      if (!item.dateText) { dropped.push({ title: item.title, reason: '缺 dateText' }); continue }
      const quote = String(item.quote || '')
      const srcQuote = String(src?.anchor?.quote || src?.quote || '')
      if (!quote || (srcQuote && !srcQuote.includes(quote))) {
        dropped.push({ title: item.title, reason: 'quote 不是 claim.quote 的逐字片段' }); continue
      }
      const parsed = parseDueDate(item.dateText, src?.anchor?.t || '')
      if (!parsed.date) { dropped.push({ title: item.title, reason: `日期解析不了：${item.dateText}` }); continue }
      const speaker = String(src?.speaker || 'unknown')
      const owner = OWNER_OF_SPEAKER[speaker] || 'unknown'
      if (!['commit', 'appointment', 'borrow_return', 'deadline', 'renewal'].includes(item.kind)) {
        dropped.push({ title: item.title, reason: `kind 非法：${item.kind}` }); continue
      }
      records.push({
        kind: item.kind,
        title: String(item.title).slice(0, 200),
        owner,
        dateText: String(item.dateText).slice(0, 80),
        dueDate: parsed.date,
        datePrecision: parsed.precision,
        confidence: Math.max(0, Math.min(1, Number(item.confidence ?? 0.6))),
        anchors: [{ claimId: String(src.claimId), quote, time: src?.anchor?.t || null }],
      })
    }
  }

  return {
    ok: true, records, dropped, usage,
    batches,
    counts: { input: list.length, extracted: records.length, dropped: dropped.length },
  }
}
