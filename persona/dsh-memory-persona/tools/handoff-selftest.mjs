#!/usr/bin/env node
/**
 * tools/handoff-selftest.mjs —— 交接卡纯逻辑自测（v1.1 · D4 · 2026-11-29）
 *
 * 只测 lib/handoff.mjs（不启宿主、不读真机数据）：
 *   A. 锚点/时间/分组
 *   B. 选「上一次会话」（当前会话排除 / TTL / 最少 claims）
 *   C. 装配三桶（上次在做 / 未完成 / 你说过）+ 每行锚点 + 无锚点不入卡
 *   D. 渲染预算（整行放不下就跳过，绝不截半行）
 *   E. 会话状态机（前 N 轮才注入、只第 1 轮预取、TTL 过期）
 *   F. 缓存可用性（版本/会话/TTL/指纹）
 *   G. 观测日志行不含正文
 */
import {
  anchorsOf, claimTime, groupBySession, pickPreviousSession, normalizeSessionId, buildHandoffCard,
  renderHandoffBlock, renderHandoffLine, createHandoffState, cacheUsable,
  handoffCacheRecord, fingerprintIds, renderHandoffLogRow, sameWorkspace, wsKey,
  HANDOFF_HEADER, HANDOFF_FOOTER, HANDOFF_VERSION,
} from '../lib/handoff.mjs'

let pass = 0
let fail = 0
const failures = []
function check(name, cond, detail = null) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) } else {
    fail += 1
    failures.push(name)
    console.log(`  ✗ ${name}${detail === null ? '' : ` → ${JSON.stringify(detail)}`}`)
  }
}
const section = (t) => console.log(`\n── ${t}`)

const DAY = 24 * 3600 * 1000
const now = Date.parse('2026-11-29T10:00:00+08:00')

/** 服务层（apiClaims）形状 */
const svcClaim = (o = {}) => ({
  claimId: o.claimId || `c-${Math.random().toString(16).slice(2, 10)}`,
  kind: o.kind || 'event',
  epistemic: o.epistemic || 'fact',
  speaker: o.speaker || 'assistant',
  status: o.status || 'active',
  title: o.title || '某件事',
  body: o.body || '',
  createdAt: o.createdAt ?? (now - 2 * DAY),
  anchors: o.anchors || [{
    chunkId: o.chunkId || 'ch-1', session: o.session || 's-prev', seq: o.seq ?? 1,
    t: o.t ?? (now - 2 * DAY), quote: o.quote || '原话片段',
  }],
})
/** 原始 claims.jsonl 形状 */
const rawClaim = (o = {}) => ({
  claimId: o.claimId || 'raw-1', kind: o.kind || 'fact', title: o.title || '原始标题',
  createdAt: o.createdAt ?? now,
  derivedFrom: o.derivedFrom || [{ chunkId: 'ch-raw', session: 's-raw', seq: 9, t: now - DAY, quote: '原始原话' }],
})

section('A. 锚点 / 时间 / 分组')
{
  const a = svcClaim({})
  check('A1 服务层 anchors 可读', anchorsOf(a).length === 1 && anchorsOf(a)[0].session === 's-prev')
  const r = rawClaim({})
  check('A2 原始层 derivedFrom 可读（兼容老数据）', anchorsOf(r).length === 1 && anchorsOf(r)[0].chunkId === 'ch-raw')
  check('A3 无锚点 → 空数组（不是 undefined）', Array.isArray(anchorsOf({})) && anchorsOf({}).length === 0)
  check('A4 claimTime 用锚点 t（不是 createdAt）',
    claimTime(svcClaim({ t: now - DAY, createdAt: now - 10 * DAY })) === now - DAY)
  check('A5 锚点没有 t 时退回 createdAt', claimTime({ ...svcClaim({}), anchors: [{ session: 's-x' }], createdAt: 12345 }) === 12345)
  const groups = groupBySession([
    svcClaim({ session: 's-a', t: now - 3 * DAY }),
    svcClaim({ session: 's-b', t: now - 1 * DAY }),
    svcClaim({ session: 's-a', t: now - 2 * DAY }),
    { claimId: 'no-anchor', title: '没有会话锚点' },
  ])
  check('A6 按 session 分组、忽略无 session 的 claim', groups.size === 2 && groups.get('s-a').length === 2)
  check('A7 组内按证据时间升序', claimTime(groups.get('s-a')[0]) < claimTime(groups.get('s-a')[1]))
}

section('B. 选「上一次会话」')
{
  const claims = [
    svcClaim({ session: 's-old', t: now - 20 * DAY }),
    svcClaim({ session: 's-prev', t: now - 2 * DAY }),
    svcClaim({ session: 's-prev', t: now - 1 * DAY }),
    svcClaim({ session: 's-cur', t: now - 60000 }),
  ]
  const p = pickPreviousSession(claims, { currentSessionId: 's-cur', ttlDays: 7, minClaims: 1, now })
  check('B1 排除当前会话，选最近的上一场', p.ok === true && p.sessionId === 's-prev' && p.total === 2, p)
  const p2 = pickPreviousSession(claims, { currentSessionId: '', ttlDays: 7, minClaims: 1, now })
  check('B2 没有当前会话时取最新会话', p2.sessionId === 's-cur', p2.sessionId)
  const p3 = pickPreviousSession(claims, { currentSessionId: 's-cur', ttlDays: 7, minClaims: 3, now })
  check('B3 claims 数不足 minClaims → 不选', p3.ok === false && p3.code === 'NO_PREV_SESSION', p3.code)
  const old = [svcClaim({ session: 's-prev', t: now - 30 * DAY }), svcClaim({ session: 's-prev', t: now - 29 * DAY })]
  const p4 = pickPreviousSession(old, { currentSessionId: '', ttlDays: 7, minClaims: 1, now })
  check('B4 超过 TTL 不选（7 天前的会话不交接）', p4.ok === false && p4.code === 'NO_PREV_SESSION', p4.code)
  const p5 = pickPreviousSession([{ claimId: 'x', title: '无锚点' }], { currentSessionId: '', minClaims: 1, now })
  check('B5 全都没有 session 锚点 → 空', p5.ok === false)
  check('B6 坏输入不抛（claims=null）', pickPreviousSession(null, {}).ok === false)

  // B7–B10（2026-11-29 B 止血）：sessionFilter 按工作区过滤原料
  const mixed = [
    svcClaim({ session: 'session-r18-1111', t: now - 1 * DAY }),
    svcClaim({ session: 'session-r18-1111', t: now - 1 * DAY + 1000 }),
    svcClaim({ session: 'session-zzz-2222', t: now - 2 * DAY }),
    svcClaim({ session: 'session-zzz-2222', t: now - 2 * DAY + 1000 }),
  ]
  const pf = pickPreviousSession(mixed, { currentSessionId: 'session-cur-0000', ttlDays: 7, minClaims: 1, now, sessionFilter: new Set(['r18-1111']) })
  check('B7 sessionFilter 只选同工作区会话（归一化 session- 前缀）', pf.ok === true && normalizeSessionId(pf.sessionId) === 'r18-1111', pf.sessionId)
  const pf2 = pickPreviousSession(mixed, { currentSessionId: '', ttlDays: 7, minClaims: 1, now, sessionFilter: new Set(['zzz-2222']) })
  check('B8 sessionFilter 指向另一场时选那场', pf2.ok === true && normalizeSessionId(pf2.sessionId || '') === 'zzz-2222', pf2.sessionId)
  const pf3 = pickPreviousSession(mixed, { currentSessionId: '', ttlDays: 7, minClaims: 1, now, sessionFilter: new Set(['nobody']) })
  check('B9 过滤后没有候选 → NO_PREV_SESSION', pf3.ok === false && pf3.code === 'NO_PREV_SESSION', pf3.code)
  const pf4 = pickPreviousSession(mixed, { currentSessionId: '', ttlDays: 7, minClaims: 1, now })
  check('B10 不传 sessionFilter → 行为不变（取最新）', pf4.ok === true && normalizeSessionId(pf4.sessionId) === 'r18-1111', pf4.sessionId)

  // B11–B15（D5.5 方案 A，2026-11-30）：claim.ws 工作区过滤（数据层根治）
  // 原料：alice 两条（一条大小写/分隔符/尾斜杠都不同）、R18 一条、无 ws 的老 claim 一条
  const wsClaims = [
    { ...svcClaim({ session: 's-prev', t: now - 2 * DAY }), ws: 'C:\\work\\alice' },
    { ...svcClaim({ session: 's-prev', t: now - 2 * DAY + 1000 }), ws: 'c:/WORK/alice/' },
    { ...svcClaim({ session: 's-r18', t: now - 3 * DAY }), ws: 'C:\\work\\tattoo' },
    svcClaim({ session: 's-legacy', t: now - 4 * DAY }), // 旧 claim：没有 ws
  ]
  const pw = pickPreviousSession(wsClaims, { currentSessionId: 's-cur', minClaims: 1, now, workspace: 'C:\\work\\alice' })
  check('B11 ws 过滤：只认同工作区（大小写/分隔符/尾斜杠归一算同一区）',
    pw.ok === true && pw.sessionId === 's-prev' && pw.total === 2 && pw.wsFiltered === 2, pw)
  const pw2 = pickPreviousSession(wsClaims, { currentSessionId: '', minClaims: 1, now, workspace: 'C:/work/tattoo' })
  check('B12 ws 过滤：R18 会话的 claim 只在 R18 工作区可用', pw2.ok === true && pw2.sessionId === 's-r18', pw2)
  const pw3 = pickPreviousSession(wsClaims, { currentSessionId: '', minClaims: 1, now, workspace: 'D:\\other' })
  check('B13 全被工作区挡掉 → NO_WS_CLAIMS（不冒充「没有上一次会话」）',
    pw3.ok === false && pw3.code === 'NO_WS_CLAIMS' && pw3.wsFiltered === 4, pw3)
  const pw4 = pickPreviousSession(wsClaims, { currentSessionId: '', minClaims: 1, now })
  check('B14 不传 workspace → 不过滤（兼容直读 claims.jsonl / 历史调用）', pw4.ok === true && pw4.sessionId === 's-prev', pw4.sessionId)
  check('B15 旧 claim 无 ws 不参与（宁缺毋滥）',
    !pickPreviousSession([svcClaim({ session: 's-legacy', t: now - DAY })], { currentSessionId: '', minClaims: 1, now, workspace: 'C:\\work\\alice' }).ok)
  check('B16 sameWorkspace/wsKey：空值永不相等，路径归一后相等',
    sameWorkspace('', 'H:\\x') === false && sameWorkspace('H:\\x', null) === false
      && sameWorkspace('H:\\x', 'h:/X/') === true && wsKey(' C:\\work\\alice\\ ') === 'c:/work/alice')
}

section('C. 装配三桶')
{
  const claims = [
    svcClaim({ claimId: 'c1', kind: 'event', title: '在改建木 D3 闸门', speaker: 'assistant', t: now - 3 * DAY, seq: 10 }),
    svcClaim({ claimId: 'c2', kind: 'preference', title: 'BOSS 要求所有日志只写元数据', speaker: 'user', t: now - 2 * DAY, seq: 20 }),
    svcClaim({ claimId: 'c3', kind: 'preference', title: 'BOSS 不喜欢英文界面', speaker: 'user', t: now - 2 * DAY + 1000, seq: 21 }),
    svcClaim({ claimId: 'c4', kind: 'conclusion', title: '交接卡不做自由总结', speaker: 'assistant', t: now - 1 * DAY, seq: 30 }),
  ]
  const dueItems = [
    { dueId: 'due-a', title: '把瑜伽砖还回去', dueDate: '2026-12-12', status: 'open', confidence: 0.9, anchors: [{ claimId: 'c2', quote: '要还砖' }] },
    { dueId: 'due-b', title: '给桐桐生日礼物', dueDate: '2026-12-02', status: 'open', confidence: 0.8, anchors: [{ claimId: 'c3', quote: '生日' }] },
    { dueId: 'due-done', title: '已办的事', dueDate: '2026-11-01', status: 'done', anchors: [{ claimId: 'c1' }] },
    { dueId: 'due-noanchor', title: '无锚点的待办', dueDate: '2026-12-01', status: 'open' },
  ]
  const card = buildHandoffCard({ claims, dueItems, prevSession: 's-prev', maxLines: 6, now })
  const buckets = card.lines.map((l) => l.bucket)
  check('C1 上次在做 = 最近的「事/事实」（event c1，不是最新的 conclusion）',
    card.lines[0]?.bucket === 'doing' && card.lines[0].text.includes('在改建木 D3 闸门'), card.lines[0])
  check('C2 未完成 = open due，按到期日近的优先（due-b 在 due-a 前）',
    buckets.filter((b) => b === 'todo').length === 2
      && card.lines.find((l) => l.bucket === 'todo').text.includes('12-02'), card.lines)
  check('C3 done 的 due 不入卡', !card.lines.some((l) => l.text.includes('已办的事')))
  check('C4 无锚点的 due 不入卡', !card.lines.some((l) => l.text.includes('无锚点的待办')))
  check('C5 你说过 = user 的 preference（≤2）', buckets.filter((b) => b === 'decision').length === 2, buckets)
  check('C6 每一行都带锚点', card.lines.every((l) => l.anchor && l.anchor.short && l.anchor.id), card.lines.map((l) => l.anchor))
  check('C7 锚点保留完整 claimId（预览可回溯）', card.lines.some((l) => l.anchor.id === 'c1'), card.lines.map((l) => l.anchor.id))
  check('C8 maxLines 生效', buildHandoffCard({ claims, dueItems, prevSession: 's', maxLines: 3, now }).lines.length === 3)
  check('C9 maxLines 夹在 3–6（传 0 → 6 行上限，不崩）', buildHandoffCard({ claims, dueItems, prevSession: 's', maxLines: 0, now }).lines.length <= 6)
  const noAnchorClaims = [{ claimId: 'z', title: '无锚点', kind: 'event', anchors: [] }]
  check('C10 所有 claim 都无锚点 → 空卡', buildHandoffCard({ claims: noAnchorClaims, dueItems: [], prevSession: 's' }).lines.length === 0)
  const dup = buildHandoffCard({ claims: [claims[1], claims[1]], dueItems: [], prevSession: 's' })
  check('C11 同文本去重', dup.lines.length === 2, dup.lines.map((l) => l.text))
  check('C12 空输入不抛', buildHandoffCard({}).lines.length === 0)
  check('C13 行渲染格式「- 标签：正文 〔#锚〕」',
    /^- 上次在做：.+〔#[0-9a-z]+〕$/.test(renderHandoffLine(card.lines[0])), renderHandoffLine(card.lines[0]))

  // 真机口径（2026-11-29）：上一个会话常常全是 assistant 的结论/事实 → ①②③ 只有 1 行。
  // 补位桶 note 必须把它补到 3 行，且不重复、仍带锚点。
  const onlyAssistant = [
    svcClaim({ claimId: 'k1', kind: 'event', title: '日报准点推送', speaker: 'assistant', t: now - 3 * DAY }),
    svcClaim({ claimId: 'k2', kind: 'conclusion', title: '推送前必须先过判据', speaker: 'assistant', t: now - 2 * DAY }),
    svcClaim({ claimId: 'k3', kind: 'knowledge', title: '搜索结果集会漂移', speaker: 'assistant', t: now - 1 * DAY }),
    svcClaim({ claimId: 'k4', kind: 'boundary', title: '只发一次不补发', speaker: 'assistant', t: now - 1 * DAY + 1 }),
  ]
  const thin = buildHandoffCard({ claims: onlyAssistant, dueItems: [], prevSession: 's-prev', maxLines: 6, now })
  check('C14 只有 assistant claims 时补位到 3 行（真机同款）', thin.lines.length === 3, thin.lines.map((l) => l.bucket + ':' + l.text))
  check('C15 补位优先 conclusion/knowledge', thin.lines.slice(1).every((l) => l.bucket === 'note')
    && thin.lines.some((l) => l.text.includes('推送前必须先过判据')), thin.lines.map((l) => l.text))
  check('C16 补位不重复 doing 那条', new Set(thin.lines.map((l) => l.anchor.id)).size === thin.lines.length, thin.lines.map((l) => l.anchor.id))
  check('C17 补位行也是「上次提到：」', thin.lines.find((l) => l.bucket === 'note') && /^- 上次提到：/.test(renderHandoffLine(thin.lines.find((l) => l.bucket === 'note'))))
}

section('D. 渲染预算')
{
  const line = (text, id) => ({ bucket: 'doing', text, anchor: { kind: 'claim', id, short: id.slice(0, 8) } })
  const card = { lines: [line('短行一', 'a1'), line('短行二', 'a2'), line('长'.repeat(200), 'a3')] }
  const block = renderHandoffBlock(card, { maxChars: 160 })
  check('D1 块含头尾', block.startsWith(HANDOFF_HEADER) && block.endsWith(HANDOFF_FOOTER), block)
  check('D2 放不下的整行被跳过（不截半行）', block.includes('短行一') && block.includes('短行二') && !block.includes('长长长'))
  const tiny = renderHandoffBlock(card, { maxChars: 10 })
  check('D3 预算太小放不下一行 → 空块（绝不注入只有标题的空卡）', tiny === '', tiny)
  check('D4 空卡 → 空串', renderHandoffBlock({ lines: [] }) === '')
  const big = renderHandoffBlock({ lines: [line('一行', 'b1')] }, { maxChars: 400 })
  check('D5 正常预算含完整一行 + 短锚点', big.includes('- 上次在做：一行〔#b1〕'), big)
}

section('E. 会话状态机')
{
  const st = createHandoffState({ getTtlMs: () => 60 * 1000, getMaxTurns: () => 2 })
  check('E1 第 1 轮：可以预取', st.beginTurn('s1').turn === 1 && st.shouldFetch('s1') === true)
  st.attach('s1', Promise.resolve())
  check('E2 同轮不重复预取（fetchedAt 已置）', st.shouldFetch('s1') === false)
  st.resolve('s1', { block: 'BLOCK-1', meta: { n: 2 } })
  check('E3 第 1 轮能拿到块', st.render('s1') === 'BLOCK-1')
  check('E4 第 2 轮仍能拿到（前 2 轮都给）', st.beginTurn('s1').turn === 2 && st.render('s1') === 'BLOCK-1')
  st.beginTurn('s1')
  check('E5 第 3 轮不再注入', st.render('s1') === '')
  check('E6 第 3 轮也不再预取', st.shouldFetch('s1') === false)

  const st2 = createHandoffState({ getTtlMs: () => 10, getMaxTurns: () => 2 })
  st2.beginTurn('s2'); st2.attach('s2', Promise.resolve()); st2.resolve('s2', { block: 'B' })
  await new Promise((r) => setTimeout(r, 30))
  check('E7 超过 TTL 块失效', st2.render('s2') === '')
  check('E8 dispose 后状态清空', (st2.dispose('s2'), st2.peek('s2') === null))

  const st3 = createHandoffState({ getMaxTurns: () => 1 })
  st3.beginTurn('s4'); st3.attach('s4', Promise.resolve()); st3.resolve('s4', { block: 'ONCE' })
  check('E9 maxTurns=1 时第 2 轮就不给', st3.beginTurn('s4').turn === 2 && st3.render('s4') === '')

  const st4 = createHandoffState()
  const slow = new Promise(() => {})
  st4.beginTurn('s5'); st4.attach('s5', slow)
  const t0 = Date.now()
  const waited = await st4.waitFor('s5', 30)
  check('E10 waitFor 有硬上限（不会等死）', waited === true && Date.now() - t0 < 500, Date.now() - t0)
  check('E11 同一个 pending 只等一次', await st4.waitFor('s5', 30) === false)
}

section('F. 缓存可用性')
{
  const claims = [svcClaim({ claimId: 'k1', session: 's-prev' }), svcClaim({ claimId: 'k2', session: 's-prev' })]
  // 夹具的 generatedAt 必须与断言用的 now 同源：以前 card 不传 now → generatedAt 取真实时钟，
  // 而断言用写死的 2026-11-29 → 真实时间走到 11-30 之后 F5 就必挂（定时炸弹，2026-12-01 抓到）。
  const card = buildHandoffCard({ claims, dueItems: [], prevSession: 's-prev', now })
  card.block = renderHandoffBlock(card, { maxChars: 400 })
  const rec = handoffCacheRecord({ personaId: 'alice', card, claims, ttlDays: 7 })
  const fp = fingerprintIds(claims)
  check('F1 缓存记录带版本/会话/指纹', rec.version === HANDOFF_VERSION && rec.prevSession === 's-prev' && rec.claimsFingerprint === fp)
  check('F1b 夹具时钟与断言同源（generatedAt === now）', rec.generatedAt === now, { generatedAt: rec.generatedAt, now })
  check('F2 同会话同指纹 → 命中', cacheUsable(rec, { personaId: 'alice', prevSession: 's-prev', claimsFingerprint: fp, ttlDays: 7, now }).ok === true)
  check('F3 会话变了 → 不命中', cacheUsable(rec, { personaId: 'alice', prevSession: 's-other', claimsFingerprint: fp, now }).ok === false)
  check('F4 指纹变了（上次会话又说了新话）→ 不命中',
    cacheUsable(rec, { personaId: 'alice', prevSession: 's-prev', claimsFingerprint: 'deadbeef', now }).code === 'CLAIMS_CHANGED')
  check('F5 TTL 过期 → 不命中',
    cacheUsable(rec, { personaId: 'alice', prevSession: 's-prev', claimsFingerprint: fp, ttlDays: 7, now: now + 8 * DAY }).code === 'TTL_EXPIRED')
  check('F5b TTL 边界内（6 天）→ 仍命中',
    cacheUsable(rec, { personaId: 'alice', prevSession: 's-prev', claimsFingerprint: fp, ttlDays: 7, now: now + 6 * DAY }).ok === true)
  check('F6 版本不符 → 不命中', cacheUsable({ ...rec, version: 99 }, { prevSession: 's-prev', claimsFingerprint: fp, now }).code === 'STALE_VERSION')
  check('F7 空卡 → 不命中', cacheUsable({ ...rec, block: '' }, { prevSession: 's-prev', claimsFingerprint: fp, now }).code === 'EMPTY_BLOCK')
  check('F8 坏缓存（null）不抛', cacheUsable(null, {}).ok === false)
}

section('G. 观测日志只写元数据')
{
  const row = renderHandoffLogRow({
    sid: 'session-123456789012', outcome: 'injected', turn: 1, n: 4, chars: 380,
    prevSession: 'session-abcdefabcdef', ms: 12, cache: 'hit', personaId: 'alice',
  })
  check('G1 带 source/outcome/计数/缓存命中', row.source === 'handoff' && row.outcome === 'injected' && row.n === 4 && row.cache === 'hit')
  check('G2 sid/prev 只留尾部（不写全量 id）', String(row.sid).length <= 12 && String(row.prev).length <= 12, { sid: row.sid, prev: row.prev })
  check('G3 不含正文/卡片文本字段', !('block' in row) && !('lines' in row) && !('text' in row))
}

console.log(`\n交接卡纯逻辑自测：${pass}/${pass + fail}` + (fail ? `（失败 ${fail} 条：${failures.join('、')}）` : ''))
process.exit(fail ? 1 : 0)
