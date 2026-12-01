#!/usr/bin/env node
/**
 * backfill-claim-vec.mjs —— 补齐年轮 claim 的向量缓存（星图只画「有向量」的 claim）
 *
 * 用法：
 *   node tools/starmap/backfill-claim-vec.mjs                 # 只报告（默认，0 网络）
 *   node tools/starmap/backfill-claim-vec.mjs --apply         # 真正嵌入并写桶
 *   node tools/starmap/backfill-claim-vec.mjs --apply alice # 只补某个人格
 *
 * 只读：<dataRoot>/year/<p>/claims.jsonl、旧 claim-vec 桶
 * 只写：$JIANMU_CLAIM_VEC（默认 ~/.dsh/session-recall/claim-vec）下的
 *       claim-vec-<model>-d4096-<tag>.f32 + .json —— 与 dsh-semantic-recall 同格式，
 *       星图按「所有桶的并集」读，所以两边可共存。
 *
 * 嵌入配置（按优先级）：
 *   1) $JIANMU_EMBED_CONFIG 指向的 JSON
 *   2) ~/.dsh/session-recall/config.json
 *   字段：provider=cloud|local、model、apiKey、apiBase、localBase
 *   provider=cloud → OpenAI 兼容 POST {apiBase}/embeddings（Authorization: Bearer）
 *   provider=local → Ollama POST {localBase}/api/embed
 *
 * 退出码：0 = 全部补齐（或本来就不缺）；1 = 配置缺失/嵌入失败/维度不符
 * 安全：默认不写盘；写前不删任何旧桶——完全被新键覆盖的旧桶只「移动」到归档目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const DIM = 4096 // 星图格式写死 4096 维；换底座要么改这里+Python，要么别用
const BATCH = 16
const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const personasArg = args.filter((a) => a !== '--apply')

const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex')
const home = os.homedir()
const DATA_ROOT = process.env.JIANMU_DATA_ROOT || path.join(home, '.dsh', 'memory-jianmu')
const VEC_DIR = process.env.JIANMU_CLAIM_VEC || path.join(home, '.dsh', 'session-recall', 'claim-vec')
const ARCHIVE_DIR = process.env.JIANMU_CLAIM_VEC_ARCHIVE
  || process.env.JIANMU_ARCHIVE_DIR
  || path.join(DATA_ROOT, '_archive', 'claim-vec')
const EMBED_CFG = process.env.JIANMU_EMBED_CONFIG || path.join(home, '.dsh', 'session-recall', 'config.json')

const log = (s) => console.log(s)
const fail = (s) => { console.error(`[backfill] ${s}`); process.exitCode = 1 }

// ── 读嵌入配置 ────────────────────────────────────────────────
function readEmbedCfg() {
  let cfg = null
  try { cfg = JSON.parse(fs.readFileSync(EMBED_CFG, 'utf8')) } catch { /* 缺失下面报 */ }
  if (!cfg || typeof cfg !== 'object') {
    throw new Error(`找不到嵌入配置：${EMBED_CFG}。先在「记忆检索」里配置嵌入服务（云端 API Key 或本机 Ollama），再来补向量。`)
  }
  const provider = String(cfg.provider || '').trim().toLowerCase()
  const norm = provider === 'siliconflow' ? 'cloud' : provider === 'ollama' ? 'local' : provider
  if (norm !== 'cloud' && norm !== 'local') {
    throw new Error(`嵌入来源不可用（provider=${provider || '空'}）。请改成 cloud（云端）或 local（本机 Ollama）。`)
  }
  const model = String(cfg.model || '').trim() || (norm === 'cloud' ? 'Qwen/Qwen3-Embedding-8B' : 'bge-m3')
  const base = norm === 'cloud'
    ? String(cfg.apiBase || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '')
    : String(cfg.localBase || 'http://127.0.0.1:11434').replace(/\/+$/, '')
  if (norm === 'cloud' && !cfg.apiKey) throw new Error('云端嵌入缺少 apiKey（config.json 里的 apiKey）')
  return { provider: norm, model, apiKey: String(cfg.apiKey || ''), base }
}

const normVec = (v) => {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n)
  return n ? v.map((x) => x / n) : v
}

// 去掉落单 UTF-16 代理项：否则 JSON.stringify 写出 \ud83d，服务端 400 并连坐整批
const sanitize = (s) => String(s ?? '').replace(
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
  '\uFFFD',
)

async function postJson(url, body, headers = {}, timeoutMs = 120000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) {
    let detail = text.slice(0, 300)
    try { detail = JSON.parse(text)?.error?.message || JSON.parse(text)?.message || detail } catch { /* 原样 */ }
    const e = new Error(`HTTP ${res.status}：${detail}`)
    e.status = res.status
    throw e
  }
  return JSON.parse(text)
}

async function embedBatch(texts, cfg) {
  const part = texts.map(sanitize)
  if (cfg.provider === 'cloud') {
    const d = await postJson(`${cfg.base}/embeddings`, { model: cfg.model, input: part }, { Authorization: `Bearer ${cfg.apiKey}` })
    if (!Array.isArray(d?.data)) throw new Error(`返回里没有 data：${JSON.stringify(d).slice(0, 200)}`)
    return [...d.data].sort((a, b) => a.index - b.index).map((r) => normVec(r.embedding))
  }
  const d = await postJson(`${cfg.base}/api/embed`, { model: cfg.model, input: part }, {}, 300000)
  if (!Array.isArray(d?.embeddings)) {
    throw new Error(`本机嵌入没返回 embeddings（Ollama 需带 --embeddings 启动）：${JSON.stringify(d).slice(0, 200)}`)
  }
  return d.embeddings.map(normVec)
}

// ── 读年轮 claim（latest-wins；只要 active + 有锚点，与星图一致）────────
function loadClaims(persona) {
  const file = path.join(DATA_ROOT, 'year', persona, 'claims.jsonl')
  const latest = new Map()
  const order = []
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let c
    try { c = JSON.parse(line) } catch { continue }
    if (!c?.claimId) continue
    if (!latest.has(c.claimId)) order.push(c.claimId)
    latest.set(c.claimId, c)
  }
  const list = []
  for (const id of order) {
    const c = latest.get(id)
    if (c?.status !== 'active') continue
    if (!Array.isArray(c.derivedFrom) || !c.derivedFrom.length) continue
    list.push({
      claimId: c.claimGroupId || c.claimId,
      title: c.title || '',
      body: c.body || '',
    })
  }
  return list
}

function discoverPersonas() {
  const base = path.join(DATA_ROOT, 'year')
  try {
    return fs.readdirSync(base).filter((n) => fs.existsSync(path.join(base, n, 'claims.jsonl')))
  } catch {
    return []
  }
}

// ── 旧桶并集：文本 sha1(20) → 向量（跨人格共享，同一个 key 不重复嵌）─────
function loadReusable() {
  const map = new Map()
  const buckets = []
  let files = []
  try { files = fs.readdirSync(VEC_DIR) } catch { return { map, buckets } }
  for (const fn of files) {
    if (!fn.endsWith('.f32.json')) continue
    const bin = path.join(VEC_DIR, fn.slice(0, -5))
    if (!fs.existsSync(bin)) continue
    let m
    try { m = JSON.parse(fs.readFileSync(path.join(VEC_DIR, fn), 'utf8')) } catch { continue }
    if (m.dim !== DIM || !Array.isArray(m.keys)) continue
    let buf
    try { buf = fs.readFileSync(bin) } catch { continue }
    if (buf.length !== m.keys.length * DIM * 4) continue
    const ab = new ArrayBuffer(buf.byteLength)
    new Uint8Array(ab).set(buf)
    const f = new Float32Array(ab)
    const keys = new Set(m.keys)
    buckets.push({ file: fn, bin, keys, bytes: buf.length })
    m.keys.forEach((k, i) => { if (!map.has(k)) map.set(k, f.subarray(i * DIM, (i + 1) * DIM)) })
  }
  return { map, buckets }
}

/** 只归档「每个 key 都被新桶覆盖」的旧桶；含未覆盖 key 的一律留着。 */
function pruneCovered(buckets, keptKeys) {
  let moved = 0, kept = 0
  for (const b of buckets) {
    let covered = true
    for (const k of b.keys) {
      if (!keptKeys.has(k)) { covered = false; break }
    }
    if (!covered) { kept++; continue }
    try {
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true })
      // b.bin 是 `…-tag.f32`，b.file 是 `…-tag.f32.json`；归档必须保留这两个原名，
      // 否则二进制会被写成 .f32.json、meta 变成 .json.json（2026-11-16 首版踩过）。
      const dstBin = path.join(ARCHIVE_DIR, path.basename(b.bin))
      fs.renameSync(b.bin, dstBin)
      fs.renameSync(path.join(b.bin + '.json'), dstBin + '.json')
      moved++
    } catch { kept++ }
  }
  return { moved, kept }
}

function vecFileName(model, claimIds) {
  const slug = String(model).replace(/[^A-Za-z0-9._-]+/g, '_')
  const pidTag = sha1(claimIds.join(',')).slice(0, 8)
  return `claim-vec-${slug}-d${DIM}-${pidTag}.f32`
}

async function main() {
  let cfg
  try { cfg = readEmbedCfg() } catch (e) { fail(e.message); return }
  log(`[backfill] 配置：${cfg.provider} / ${cfg.model} / ${DIM} 维`)
  if (!APPLY) log('[backfill] 预览模式（只统计，不联网、不写盘）。加 --apply 才补。')

  const personas = personasArg.length ? personasArg : discoverPersonas()
  if (!personas.length) { fail(`没有可补的人格：${path.join(DATA_ROOT, 'year')} 下没有 claims.jsonl`); return }

  const { map: reuse, buckets } = loadReusable()
  log(`[backfill] 可复用向量：${reuse.size} 条（${buckets.length} 个旧桶）`)

  let totalMissing = 0
  let totalChars = 0
  const results = []
  for (const persona of personas) {
    const list = loadClaims(persona)
    if (!list) { log(`[backfill] 跳过 ${persona}：没有 claims.jsonl`); continue }
    const texts = list.map((c) => `${c.title}\n${c.body}`.slice(0, 1200))
    const keys = texts.map((t) => sha1(t).slice(0, 20))
    const miss = []
    for (let i = 0; i < list.length; i++) if (!reuse.has(keys[i])) miss.push(i)
    const missChars = miss.reduce((n, i) => n + texts[i].length, 0)
    totalMissing += miss.length
    totalChars += missChars
    results.push({ persona, list, texts, keys, miss, missChars })
    log(`[backfill] ${persona}：claims=${list.length} 已有=${list.length - miss.length} 缺=${miss.length}（${missChars} 字）`)
    if (miss.length && !APPLY) {
      const samples = miss.slice(0, 3).map((i) => `「${(list[i].title || list[i].body).slice(0, 40)}」`)
      log(`[backfill]   例：${samples.join(' ')}`)
    }
  }
  log(`[backfill] 合计缺 ${totalMissing} 条 / ${totalChars} 字`)

  if (!APPLY || totalMissing === 0) {
    // 预览或本来就不缺：还要报告「每个桶的覆盖率」，避免旧桶无限膨胀
    log(`[backfill] 旧桶 ${buckets.length} 个，共 ${(buckets.reduce((n, b) => n + b.bytes, 0) / 1048576).toFixed(1)}MB`)
    console.log('[backfill] BACKFILL_OK missing=' + totalMissing + ' applied=' + (APPLY ? 1 : 0))
    return
  }

  // ── 真补：逐人格嵌入缺失 → 写新桶 → 归档完全被覆盖的旧桶 ─────────
  for (const r of results) {
    if (!r.miss.length) continue
    const vec = new Float32Array(r.list.length * DIM)
    // 先填复用的，再嵌缺失
    for (let i = 0; i < r.list.length; i++) {
      const hit = reuse.get(r.keys[i])
      if (hit) vec.set(hit, i * DIM)
    }
    for (let i = 0; i < r.miss.length; i += BATCH) {
      const idx = r.miss.slice(i, i + BATCH)
      const batch = idx.map((j) => r.texts[j])
      let out = null
      for (let a = 1; a <= 3; a++) {
        try { out = await embedBatch(batch, cfg); break } catch (e) {
          if (a === 3) { fail(`${r.persona} 嵌入失败：${e?.message || e}`); return }
          log(`[backfill]   第 ${a} 次重试（${e?.message || e}）`)
          await new Promise((res) => setTimeout(res, 800 * a))
        }
      }
      out.forEach((v, k) => {
        if (v.length !== DIM) throw new Error(`嵌入维度 ${v.length} ≠ ${DIM}：当前模型 ${cfg.model} 与星图格式不兼容`)
        vec.set(v, idx[k] * DIM)
      })
      process.stdout.write(`\r[backfill]   ${r.persona} 嵌入 ${Math.min(i + BATCH, r.miss.length)}/${r.miss.length}`)
    }
    process.stdout.write('\n')

    const binFile = path.join(VEC_DIR, vecFileName(cfg.model, r.list.map((c) => c.claimId)))
    const metaFile = `${binFile}.json`
    const hash = sha1(`${cfg.model}|${DIM}|${r.texts.join('\u0001')}`).slice(0, 20)
    fs.mkdirSync(VEC_DIR, { recursive: true })
    fs.writeFileSync(binFile, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength))
    fs.writeFileSync(metaFile, JSON.stringify({
      hash, count: r.list.length, dim: DIM, model: cfg.model, keys: r.keys,
      reused: r.list.length - r.miss.length, builtAt: new Date().toISOString(),
    }))
    const size = fs.statSync(binFile).size
    if (size !== r.list.length * DIM * 4) { fail(`桶写入大小不符：${size}`); return }
    log(`[backfill] ${r.persona} ✔ ${path.basename(binFile)} ${(size / 1048576).toFixed(1)}MB`)
    // 归档「已被新桶完全覆盖」的旧桶（可逆；含未覆盖 key 的一律保留）
    const keptKeys = new Set(r.keys)
    const pr = pruneCovered(buckets, keptKeys)
    if (pr.moved || pr.kept) log(`[backfill]   旧桶：归档 ${pr.moved} / 保留 ${pr.kept}（→ ${ARCHIVE_DIR}）`)
  }
  log(`[backfill] 完成：补 ${totalMissing} 条`)
  console.log('[backfill] BACKFILL_OK missing=0 applied=1')
}

main().catch((e) => { fail(e?.stack || e?.message || e) })
