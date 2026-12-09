// Zero-dependency MCP stdio server (JSON-RPC 2.0 over newline-delimited UTF-8 stdin/stdout).
// Strict stdout hygiene: ONLY JSON-RPC messages go to stdout; diagnostics go to stderr.

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { BetterWuhanClient, OpenApiError } from './client.js'
import { buildStaleNotice, searchArchive } from './search.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const SERVER_INFO = { name: PKG.name, version: PKG.version }
const SUPPORTED_PROTOCOL_VERSION = '2025-03-26'
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

export const TOOLS = [
  {
    name: 'search_wuhan_archive',
    description: 'Search Better Wuhan (优良 better) 2019-2026 Wuhan city-culture metadata index by keyword, landmark, district, topic, or year. Accepts natural-language questions; breakfast, city-walk, weekend and brand questions also return `hubs` (official landing pages and the tool to call next). Omit query with filters to browse recent articles.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Chinese keywords, place names or a question (e.g. 巴公房子, 兰陵路, 跳东湖, 武汉过早吃什么). Traditional Chinese and common English names (Yellow Crane Tower, hot dry noodles) are mapped. Optional when using filters.' },
        district: { type: 'string', enum: ['hankou', 'wuchang', 'hanyang', 'east-lake', 'guanggu'], description: 'Filter by Wuhan district' },
        topic: { type: 'string', description: 'Filter by topic or area ID from list_wuhan_topics (food, city, art, people, stage, weekly, donghu, hankou, ...); unknown IDs return UNKNOWN_TOPIC with the valid list' },
        year_from: { type: 'integer', description: 'Start year (e.g. 2023)' },
        year_to: { type: 'integer', description: 'End year (e.g. 2026)' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 8, description: 'Max results (1-20, default 8)' },
      },
    },
    annotations: RO,
  },
  {
    name: 'list_wuhan_topics',
    description: 'List all Better Wuhan (优良 better) columns, brand features, Wuhan districts, and curated guides with article counts and canonical URLs.',
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['all', 'theme', 'feature', 'area'], default: 'all', description: 'Filter kind (all/theme/feature/area)' } },
    },
    annotations: RO,
  },
  {
    name: 'get_curated_guide',
    description: 'Get structured Better Wuhan (优良 better) curated city guide entries with page anchors and source URLs (editorial summary, not full text). Supports id="breakfast".',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', enum: ['breakfast'], description: 'Curated guide ID (currently: breakfast)' } },
      required: ['id'],
    },
    annotations: RO,
  },
  {
    name: 'get_better_about',
    description: 'Get Better Wuhan (优良 better) official entity card, operator info, business contact, archive coverage, and three-layer license.',
    inputSchema: { type: 'object', properties: {} },
    annotations: RO,
  },
  {
    name: 'read_wuhan_article',
    description: 'Fetch plain text of a single public Better Wuhan (优良 better) article on demand by ID or canonical URL (All Rights Reserved; rate-limited for single-article reading, not bulk export).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Article ID (e.g. 2247579073_1) or canonical URL (https://www.betterwuhan.com/articles/2247579073-1.html)' },
        max_chars: { type: 'integer', minimum: 500, maximum: 12000, default: 4000, description: 'Max characters to return (500-12000, default 4000)' },
      },
      required: ['id'],
    },
    annotations: RO,
  },
]

const okTool = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
const errTool = (code, message) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }] })
const cacheMeta = (res) => ({ cache_status: res.cacheStatus, ...(res.cacheWarning ? { cache_warning: res.cacheWarning } : {}) })

export function createMcpHandler(client = new BetterWuhanClient()) {
  const handlers = {
    async get_better_about() {
      const res = await client.getJson('/api/v1/manifest.json')
      const { dataset_version, brand, coverage, three_layer_license, mcp_client, freshness_note } = res.data
      return okTool({ dataset_version, ...cacheMeta(res), brand, coverage, three_layer_license, mcp_client, freshness_note })
    },
    async list_wuhan_topics(args) {
      const [topicsRes, manifestRes] = await Promise.all([client.getJson('/api/v1/topics.json'), client.getJson('/api/v1/manifest.json')])
      const kind = args?.kind || 'all'
      const topics = kind === 'all' ? topicsRes.data.topics : topicsRes.data.topics.filter((t) => t.kind === kind)
      return okTool({
        dataset_version: topicsRes.data.dataset_version,
        ...cacheMeta(topicsRes),
        license: topicsRes.data.license,
        attribution: topicsRes.data.attribution,
        topics,
        curated_guides: manifestRes.data.coverage?.curated_guides || [],
      })
    },
    async get_curated_guide(args) {
      const guideId = String(args?.id || '').trim()
      if (guideId !== 'breakfast') return errTool('UNKNOWN_GUIDE', `Unknown curated guide "${guideId}". Currently available: breakfast`)
      const res = await client.getJson('/api/v1/curated/breakfast.json')
      return okTool({ ...res.data, ...cacheMeta(res), full_text_hint: '每条均附 anchor_url 与 source_canonical_url；如需单篇正文可调用 read_wuhan_article，完整图文请访问官网正本链接。' })
    },
    async search_wuhan_archive(args) {
      const [articlesRes, placesRes, topicsRes] = await Promise.all([
        client.getJson('/api/v1/articles-index.json'),
        client.getJson('/api/v1/places-index.json'),
        client.getJson('/api/v1/topics.json'),
      ])
      const result = searchArchive({
        query: typeof args?.query === 'string' ? args.query : '',
        district: args?.district,
        topic: args?.topic,
        yearFrom: args?.year_from,
        yearTo: args?.year_to,
        limit: args?.limit,
        articlesData: articlesRes.data,
        placesData: placesRes.data,
        topicsData: topicsRes.data,
      })
      return okTool({ ...result, ...cacheMeta(articlesRes) })
    },
    async read_wuhan_article(args) {
      const res = await client.getArticle(args?.id)
      const maxChars = Math.max(500, Math.min(12000, Number.isFinite(Number(args?.max_chars)) ? Math.floor(Number(args.max_chars)) : 4000))
      const fullText = res.data.content_text || ''
      const truncated = fullText.length > maxChars
      return okTool({
        title: res.data.title,
        published_date: res.data.published_date,
        canonical_url: res.data.canonical_url,
        ...cacheMeta(res),
        stale_notice: buildStaleNotice(res.data),
        copyright_notice: '本文原创文字与图片保留全部权利（All Rights Reserved · 优良 better）；引用时请注明来源「优良 better」并附 canonical_url，禁止全文镜像或批量搬运。',
        total_chars: fullText.length,
        truncated,
        content_text: truncated ? `${fullText.slice(0, maxChars)}\n…（已截断，完整图文请访问 canonical_url）` : fullText,
      })
    },
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params } = msg
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
    if (method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || SUPPORTED_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
    if (method === 'tools/call') {
      const fn = handlers[params?.name]
      if (!fn) return { jsonrpc: '2.0', id, result: errTool('UNKNOWN_TOOL', `Unknown tool: ${params?.name}`) }
      try {
        return { jsonrpc: '2.0', id, result: await fn(params?.arguments || {}) }
      } catch (err) {
        return { jsonrpc: '2.0', id, result: err instanceof OpenApiError ? errTool(err.code, err.message) : errTool('INTERNAL_ERROR', err?.message || String(err)) }
      }
    }
    return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }
}

export function startStdioServer(options = {}) {
  const client = options.client || new BetterWuhanClient(options)
  client.warm?.() // load disk cache / start fetching before the first tool call arrives
  const handleMessage = createMcpHandler(client)
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
  let pending = 0
  let closed = false
  // Let an in-flight cache refresh finish its disk write (bounded by the fetch timeout) so the next process starts fresh.
  const maybeExit = () => closed && pending === 0 && Promise.resolve(client.idle?.()).then(() => process.exit(0))
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
    pending += 1
    try {
      const reply = await handleMessage(msg)
      if (reply !== null) send(reply)
    } catch (err) {
      process.stderr.write(`[better-wuhan-mcp] unhandled error: ${err?.stack || err}\n`)
      if (msg?.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error' } })
    } finally {
      pending -= 1
      maybeExit()
    }
  })
  rl.on('close', () => { closed = true; maybeExit() })
}
