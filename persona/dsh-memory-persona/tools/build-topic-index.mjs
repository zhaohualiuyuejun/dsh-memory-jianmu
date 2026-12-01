/**
 * build-topic-index.mjs —— 主题描述向量索引的建/刷/试
 *
 * 用法：
 *   node tools/build-topic-index.mjs <dataRoot> <memoryRoot> <scope>            # 建/刷（增量）
 *   node tools/build-topic-index.mjs <dataRoot> <memoryRoot> <scope> --query "…" # 建完顺手查一句
 *   node tools/build-topic-index.mjs <dataRoot> <memoryRoot> <scope> --force     # 全量重嵌
 */
import { refreshTopicIndex, searchTopicsSemantic, loadEmbeddingConfig } from '../lib/topic-index.mjs'

const args = process.argv.slice(2)
const [dataRoot, memoryRoot, scope] = args.filter((a) => !a.startsWith('--'))
const qi = args.indexOf('--query')
const query = qi >= 0 ? args[qi + 1] : ''
const force = args.includes('--force')

if (!dataRoot || !memoryRoot || !scope) {
  console.error('用法: node tools/build-topic-index.mjs <dataRoot> <memoryRoot> <scope> [--query "..."] [--force]')
  process.exit(2)
}

const cfg = loadEmbeddingConfig()
console.log(`嵌入配置: ${cfg.ok ? `${cfg.source} ${cfg.apiBase}` : `不可用(${cfg.code})`}`)

const r = await refreshTopicIndex({ dataRoot, memoryRoot, scope, cfg, force })
console.log(JSON.stringify(r, null, 2))
if (!r.ok) process.exit(1)

if (query) {
  const s = await searchTopicsSemantic({ dataRoot, memoryRoot, scope, query, topN: 5, minScore: 0.3 })
  console.log(`\n查询: ${query}`)
  if (!s.ok) console.log(`  失败: ${s.code}`)
  else for (const h of s.hits) console.log(`  ${h.score.toFixed(3)}  ${h.key}  ${h.title === h.key ? '' : h.title}`)
}
