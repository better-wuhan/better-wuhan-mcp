// Read-only client for https://www.betterwuhan.com/api/v1/*.json and /articles/*.html.
// Stale-while-revalidate: a tool call waits on the network only when no copy exists in memory or on disk.
// Measured 2026-12-09: each origin request has ~1.3 s TTFB and no gzip/304, so blocking refreshes cost seconds.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const MANIFEST = '/api/v1/manifest.json'
const MAX_BYTES = 2 * 1024 * 1024
const REQUIRED = {
  [MANIFEST]: (d) => d.brand && d.endpoints,
  '/api/v1/articles-index.json': (d) => Array.isArray(d.articles),
  '/api/v1/places-index.json': (d) => Array.isArray(d.places),
  '/api/v1/topics.json': (d) => Array.isArray(d.topics),
  '/api/v1/curated/breakfast.json': (d) => Array.isArray(d.entries),
}
const ARTICLE_PATH_RE = /^\/articles\/\d+-\d+\.html$/
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" }

export class OpenApiError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OpenApiError'
    this.code = code
  }
}

const isValid = (d, path) => Boolean(d && typeof d === 'object' && !Array.isArray(d) && typeof d.schema_version === 'string' &&
  typeof d.dataset_version === 'string' && d.license === 'CC-BY-4.0' && REQUIRED[path]?.(d))

export function normalizeArticlePath(idOrUrl) {
  const raw = String(idOrUrl || '').trim()
  const m = raw.match(/^(\d+)[_-](\d+)$/)
  if (m) return `/articles/${m[1]}-${m[2]}.html`
  if (ARTICLE_PATH_RE.test(raw)) return raw
  try {
    const u = new URL(raw)
    if (['www.betterwuhan.com', 'betterwuhan.com'].includes(u.hostname) && ARTICLE_PATH_RE.test(u.pathname)) return u.pathname
  } catch { /* fall through */ }
  throw new OpenApiError('INVALID_ARTICLE_ID', `Invalid article id or URL "${raw}". Expected "<appmsgid>_<idx>" or "https://www.betterwuhan.com/articles/<appmsgid>-<idx>.html".`)
}

const decodeHtml = (s) => s.replace(/&(nbsp|amp|lt|gt|quot|#39|#x27|#\d+|#x[0-9a-fA-F]+);/g, (m, k) => {
  if (ENTITIES[k] !== undefined) return ENTITIES[k]
  const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1))
  return Number.isInteger(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
})

export function extractArticleFromHtml(html, expectedPath) {
  if (/<meta\s+name="robots"\s+content="noindex"/i.test(html)) throw new OpenApiError('ARTICLE_NOT_FOUND', `Article not found (soft-404 noindex): ${expectedPath}`)
  const canonicalUrl = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i)?.[1] || ''
  if (!canonicalUrl.endsWith(expectedPath)) throw new OpenApiError('ARTICLE_NOT_FOUND', `Canonical mismatch for ${expectedPath} (got "${canonicalUrl || 'none'}")`)
  const rawTitle = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || ''
  const rawBody =
    html.match(/<div[^>]*class="[^"]*\bprose\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<section|<footer|<nav|<div class="return)/i)?.[1] ||
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] || html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] || html
  const text = decodeHtml(rawBody
    .replace(/<(script|style|nav|footer|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|h[1-6]|li|blockquote|div|section|br)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
  return {
    title: decodeHtml(rawTitle.replace(/<[^>]+>/g, '')).trim(),
    published_date: html.match(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})[^"]*"/i)?.[1] || '',
    canonical_url: canonicalUrl,
    topics: /<div[^>]*class="[^"]*\btopic-pills\b[^"]*"[^>]*>[\s\S]*?topics\/weekly\.html[\s\S]*?<\/div>/i.test(html) ? ['weekly'] : [],
    content_text: text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n'),
  }
}

export class BetterWuhanClient {
  constructor({ baseUrl = process.env.BETTER_WUHAN_API_BASE, ttlMs = 6 * 3600_000, timeoutMs = 8000, fetchImpl, cacheDir,
    maxArticlesPerMin = 10, maxArticlesPerSession = 20 } = {}) {
    let url = null
    try { url = new URL((baseUrl || 'https://www.betterwuhan.com').trim()) } catch { /* rejected below */ }
    if (!['https:', 'http:'].includes(url?.protocol)) throw new OpenApiError('INVALID_ORIGIN', `Invalid API base URL: ${baseUrl}`)
    Object.assign(this, { origin: url.origin, ttlMs, timeoutMs, maxArticlesPerMin, maxArticlesPerSession })
    this.fetchImpl = fetchImpl || globalThis.fetch
    this.cacheDir = cacheDir === false ? null : cacheDir || (fetchImpl ? null : join(tmpdir(), `better-wuhan-mcp-cache-${process.getuid?.() ?? 'user'}`))
    this.entries = new Map() // endpoint -> { data, fetchedAt }
    this.inflight = new Map()
    this.articles = new Map()
    this.articleHits = []
    this.articleCount = 0
    this.warning = null // last background-refresh failure, surfaced on the next reply
  }

  _diskFile(path) {
    return this.cacheDir && join(this.cacheDir, `${createHash('sha256').update(`v1:${this.origin}${path}`).digest('hex').slice(0, 16)}.json`)
  }

  _load(path) {
    if (this.entries.has(path)) return this.entries.get(path)
    try {
      const e = JSON.parse(readFileSync(this._diskFile(path), 'utf8'))
      if (Number.isFinite(e?.fetchedAt) && e.fetchedAt <= Date.now() + 60_000 && isValid(e.data, path)) {
        this.entries.set(path, e)
        return e
      }
    } catch { /* missing or unreadable: treat as empty */ }
    return null
  }

  _store(path, data) {
    const entry = { data, fetchedAt: Date.now() }
    this.entries.set(path, entry)
    const file = this._diskFile(path)
    if (file) {
      try { // best-effort atomic write
        mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 })
        writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(entry), { mode: 0o600 })
        renameSync(`${file}.${process.pid}.tmp`, file)
      } catch { /* ignore */ }
    }
    return entry
  }

  _once(key, fn) {
    if (!this.inflight.has(key)) this.inflight.set(key, fn().finally(() => this.inflight.delete(key)))
    return this.inflight.get(key)
  }

  async _fetch(path, accept) {
    let res
    try {
      res = await this.fetchImpl(`${this.origin}${path}`, { headers: { Accept: accept, 'User-Agent': `better-wuhan-mcp/${VERSION}` }, signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new OpenApiError('TIMEOUT', `Timed out after ${this.timeoutMs}ms fetching ${path}`)
      throw new OpenApiError('NETWORK_ERROR', `Network error fetching ${path}: ${err?.message || err}`)
    }
    if (res.status === 429) throw new OpenApiError('RATE_LIMITED', `Rate limited (429) fetching ${path}`)
    if (!res.ok) throw new OpenApiError('HTTP_ERROR', `HTTP ${res.status} fetching ${path}`)
    const type = (res.headers.get('content-type') || '').toLowerCase()
    if (!type.includes(accept)) {
      throw new OpenApiError(accept === 'application/json' ? 'SOFT_404_OR_NON_JSON' : 'UNEXPECTED_CONTENT_TYPE', `Expected ${accept} from ${path}, got "${type || 'unknown'}"`)
    }
    const text = await res.text()
    if (Buffer.byteLength(text) > MAX_BYTES) throw new OpenApiError('PAYLOAD_TOO_LARGE', `${path} exceeds ${MAX_BYTES} bytes`)
    return text
  }

  _fetchJson(path) {
    return this._once(path, async () => {
      let data
      try { data = JSON.parse(await this._fetch(path, 'application/json')) } catch (err) {
        throw err instanceof OpenApiError ? err : new OpenApiError('INVALID_JSON', `Failed to parse JSON from ${path}: ${err.message}`)
      }
      if (!isValid(data, path)) throw new OpenApiError('INVALID_SCHEMA', `Invalid schema or license in ${path}`)
      return this._store(path, data)
    })
  }

  // One manifest request per refresh; refetch only cached endpoints whose dataset_version changed.
  refresh() {
    return this._once('refresh', async () => {
      try {
        const manifest = (await this._fetchJson(MANIFEST)).data
        await Promise.all([...this.entries].filter(([p]) => p !== MANIFEST).map(([p, e]) =>
          e.data.dataset_version === manifest.dataset_version ? this._store(p, e.data) : this._fetchJson(p)))
        this.warning = null
      } catch (err) {
        this.warning = `${err.code || 'INTERNAL_ERROR'}: ${err.message}`
      }
    })
  }

  async getJson(path) {
    if (!REQUIRED[path]) throw new OpenApiError('UNKNOWN_ENDPOINT', `Unsupported endpoint: ${path}`)
    const hit = this._load(path)
    if (!hit) return { data: (await this._fetchJson(path)).data, cacheStatus: 'fetched' }
    if (Date.now() - hit.fetchedAt < this.ttlMs) return { data: hit.data, cacheStatus: 'fresh' }
    const warning = this.warning
    this.refresh()
    return { data: hit.data, cacheStatus: 'stale_revalidating', ...(warning ? { cacheWarning: warning } : {}) }
  }

  // Load disk copies and start network work at startup, so the first tool call rarely waits.
  warm(paths = Object.keys(REQUIRED)) {
    return Promise.allSettled(paths.map((p) => this.getJson(p)))
  }

  idle() {
    return Promise.allSettled([...this.inflight.values()])
  }

  async getArticle(idOrUrl) {
    const path = normalizeArticlePath(idOrUrl)
    if (this.articles.has(path)) return { data: this.articles.get(path), cacheStatus: 'fresh' }
    const now = Date.now()
    this.articleHits = this.articleHits.filter((t) => now - t < 60_000)
    if (this.articleHits.length >= this.maxArticlesPerMin || this.articleCount >= this.maxArticlesPerSession) {
      throw new OpenApiError('ARTICLE_RATE_LIMITED', `Article read limit reached (${this.maxArticlesPerMin}/min, ${this.maxArticlesPerSession}/session). Visit https://www.betterwuhan.com${path} directly.`)
    }
    return this._once(path, async () => {
      this.articleHits.push(now)
      this.articleCount += 1
      const data = extractArticleFromHtml(await this._fetch(path, 'text/html'), path)
      this.articles.set(path, data)
      return { data, cacheStatus: 'fetched' }
    })
  }
}
