/**
 * lib/onboarding.mjs —— 首装 3 步引导的只读数据层（v1.1 · D5 · E2 · 2026-11-29）
 * ============================================================================
 * 产品闭环要解决的问题：新用户装完建木，不知道「还差哪一步」。
 * 设计稿（2026-11-15 §P0-1）要求面板按状态显示：
 *   ① 配嵌入 → ② 建索引 → ③ 打开注入
 *
 * 责任边界（刻意做窄）：
 *   · 只读：不写配置、不触发重建、不调嵌入；失败一律降级成「待办 + 怎么去办」。
 *   · 不替别的插件做主：嵌入配在寻枝、索引/数据在根藏；镜台只读它们的产物（index_meta.json /
 *     chunks.jsonl）并给出「下一步去哪个页面」。
 *   · 证据优先：每个状态都带 evidence（文件路径 / 计数 / builtAt），不靠猜。
 */
import { readFileSync, statSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'

/** 数 JSONL 行数（空文件/不存在 → null；不抛） */
export function countLines(file) {
  return new Promise((resolve) => {
    try {
      const st = statSync(file)
      if (!st.isFile() || st.size === 0) { resolve(0); return }
    } catch { resolve(null); return }
    let n = 0
    let endsWithNewline = true // 空文件已在上面返回 0；有内容时以最后一个块为准
    const s = createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 })
    s.on('data', (buf) => {
      for (let i = 0; i < buf.length; i++) if (buf.charCodeAt(i) === 10) n += 1
      if (buf.length) endsWithNewline = buf.charCodeAt(buf.length - 1) === 10
    })
    s.on('error', () => resolve(null))
    s.on('end', () => resolve(endsWithNewline ? n : n + 1))
  })
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function step(id, title, status, detail, hint, action = null) {
  return { id, title, status, detail, hint, action }
}

/**
 * @param {object} p
 * @param {string} p.dataRoot
 * @param {string|null} p.personaId   年轮/根藏用的 personaId（不是卡名）
 * @param {string|null} p.scope       记忆作用域（卡名）
 * @param {boolean} p.injectEnabled
 * @param {boolean} p.hasCard         当前工作区有没有命中人格卡
 * @param {boolean} p.hasMemoryCore   记忆根里 core.md 是否存在且非空
 * @param {number}  p.cardCount       镜台一共几张人格卡（全局视角，给 ③ 兜底判断用）
 * @returns {Promise<{ok:boolean, steps:object[], evidence:object, generatedAt:number}>}
 */
export async function buildOnboarding({ dataRoot, personaId = null, scope = null, injectEnabled = false, hasCard = false, hasMemoryCore = false, cardCount = 0 } = {}) {
  const evidence = { dataRoot: String(dataRoot || ''), personaId, scope: scope || null }
  const steps = []
  try {
    const pid = String(personaId || '').trim()
    const scopeDir = pid ? join(String(dataRoot), 'scopes', pid) : null
    const metaFile = scopeDir ? join(scopeDir, 'index_meta.json') : null
    const chunksFile = scopeDir ? join(scopeDir, 'chunks.jsonl') : null
    const meta = metaFile ? readJson(metaFile) : null
    const chunks = chunksFile ? await countLines(chunksFile) : null
    const indexed = Number(meta?.count) || 0
    const missing = Array.isArray(meta?.missingVectors) ? meta.missingVectors.length : 0
    const badRows = Array.isArray(meta?.badVectorRows) ? meta.badVectorRows.length : 0
    evidence.indexMetaFile = metaFile
    evidence.chunksFile = chunksFile
    evidence.chunks = chunks
    evidence.indexed = indexed
    evidence.missingVectors = missing
    evidence.badVectorRows = badRows
    evidence.embedProvider = meta?.provider || null
    evidence.embedModel = meta?.model || null
    evidence.builtAt = meta?.builtAt || null

    // ① 配嵌入：以索引里记录的 provider/model 为证据（镜台读不到寻枝的实时配置，这里如实标注「按索引推断」）
    if (!pid) {
      steps.push(step('embed', '① 配嵌入', 'todo', '还没解析出人格：先在镜台给当前工作区绑定一张人格卡。', '镜台 → 人格卡 → 绑定'))
    } else if (!meta) {
      steps.push(step('embed', '① 配嵌入', 'todo', '根藏里还没有这个人的索引，判断不了嵌入有没有配好。', '先让根藏摄取几天对话，再来这一步'))
    } else if (meta.provider && meta.model) {
      steps.push(step('embed', '① 配嵌入', 'ok', `已配置（按索引推断）：${meta.provider} / ${meta.model}`, '想换嵌入模型：寻枝设置页 → provider / model，换完要重建索引'))
    } else {
      steps.push(step('embed', '① 配嵌入', 'todo', '索引里没有嵌入模型信息：嵌入还没配。', '寻枝设置页 → 配 provider / apiKey / model'))
    }

    // ② 建索引：比对「chunks 实际条数」与「索引里记录的条数」，落后就提示重建
    const chunkCount = Number.isFinite(chunks) ? chunks : 0
    if (!meta) {
      steps.push(step('index', '② 建索引', 'todo', '还没有索引文件（index_meta.json 不存在）。', '根藏页面 → 摄取/建索引；或跑 local-ai/memsearch 的重建脚本'))
    } else if (chunkCount === 0 || indexed === 0) {
      steps.push(step('index', '② 建索引', 'todo', `索引是空的（chunks=${chunkCount}，indexed=${indexed}）。`, '根藏页面 → 摄取/建索引'))
    } else if (chunkCount > indexed) {
      steps.push(step('index', '② 建索引', 'todo', `索引落后 ${chunkCount - indexed} 条（chunks=${chunkCount}，indexed=${indexed}）：语义检索会漏新记忆。`, '根藏页面 → 重建索引', 'reindex'))
    } else if (missing > 0 || badRows > 0) {
      steps.push(step('index', '② 建索引', 'todo', `索引有缺向量（missing=${missing}，bad=${badRows}）。`, '根藏页面 → 重嵌缺向量', 'reindex'))
    } else {
      const when = meta.builtAt ? `，建于 ${String(meta.builtAt).replace('T', ' ').slice(0, 16)}` : ''
      steps.push(step('index', '② 建索引', 'ok', `索引可用：${indexed} 条${when}`, '新记忆会自动增量；差得多再手动重建'))
    }

    // ③ 开注入（全局口径：开关 + 有没有卡；「当前工作区命中哪张卡」去注入预览里看）
    const cards = Math.max(0, Number(cardCount) || 0)
    evidence.cardCount = cards
    if (!injectEnabled) {
      steps.push(step('inject', '③ 打开注入', 'todo', '镜台没接管注入：现在对话里不会出现人格段与记忆段。', '点「打开接管注入」当场生效，不用重启', 'enable-inject'))
    } else if (cards === 0) {
      steps.push(step('inject', '③ 打开注入', 'todo', '注入是开的，但镜台还没有人格卡 → 人格段是空的。', '镜台 → 卡片 → 新建一张人格卡'))
    } else if (!hasCard) {
      steps.push(step('inject', '③ 打开注入', 'ok', `注入已开，镜台共 ${cards} 张卡；当前工作区没命中绑定（人格段这次是空的）。`, '镜台 → 默认与绑定 → 给当前工作区绑定一张卡（或在注入预览里填工作区查看）'))
    } else if (!hasMemoryCore) {
      steps.push(step('inject', '③ 打开注入', 'ok', '注入已开、人格卡命中；记忆段（core.md）还是空的，可以先用着。', '想让助手记住事：镜台 → 记忆 → 新建 core/topic'))
    } else {
      steps.push(step('inject', '③ 打开注入', 'ok', '注入已开：人格卡 + 记忆段都在注入。', '想调预算/召回：镜台 → 注入设置'))
    }

    const todo = steps.filter((s) => s.status !== 'ok').length
    return {
      ok: true,
      done: steps.filter((s) => s.status === 'ok').length,
      total: steps.length,
      todo,
      steps,
      evidence,
      generatedAt: Date.now(),
    }
  } catch (e) {
    return {
      ok: false,
      done: 0, total: 3, todo: 3, steps,
      evidence,
      generatedAt: Date.now(),
      error: { code: 'ONBOARDING_FAILED', message: String(e?.message || e).slice(0, 200) },
    }
  }
}
