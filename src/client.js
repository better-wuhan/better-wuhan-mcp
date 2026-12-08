// Read-only client for https://www.betterwuhan.com/api/v1/*.json and /articles/*.html.
// Handles disk cache + manifest version check, soft-404 guards, rate caps, and stale fallback.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const DEFAULT_ORIGIN = 'https://www.betterwuhan.com'
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 8000
const MAX_BYTES = 2 * 1024 * 1024
const USER_AGENT = `better-wuhan-mcp/${PKG_VERSION}`

const REQUIRED_FIELDS = {
  '/api/v1/manifest.json': (d) => d.brand && d.endpoints,
  '/api/v1/articles-index.json': (d) => Array.isArray(d.articles),
  '/api/v1/places-index.json': (d) => Array.isArray(d.places),
  '/api/v1/topics.json': (d) => Array.isArray(d.topics),
  '/api/v1/curated/breakfast.json': (d) => Array.isArray(d.entries),
}

const ARTICLE_PATH_RE = /^\/articles\/\d+-\d+\.html$/
const ENTITY_MAP = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" }

export class OpenApiError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'OpenApiError'
    this.code = code
    this.detail = detail
  }
}

export function normalizeArticlePath(idOrUrl) {
  const raw = String(idOrUrl || '').trim()
  const m = raw.match(/^(\d+)[_-](\d+)$/)
  if (m) return `/articles/${m[1]}-${m[2]}.html`
  if (ARTICLE_PATH_RE.test(raw)) return raw
  try {
    const u = new URL(raw)
    if ((u.hostname === 'www.betterwuhan.com' || u.hostname === 'betterwuhan.com') && ARTICLE_PATH_RE.test(u.pathname)) {
      return u.pathname
    }
  } catch { /* fall through */ }
  throw new OpenApiError(
    'INVALID_ARTICLE_ID',
    `Invalid article id or URL "${raw}". Expected "<appmsgid>_<idx>" or "https://www.betterwuhan.com/articles/<appmsgid>-<idx>.html".`
  )
}

const decodeHtml = (s) =>
  s.replace(/&(nbsp|amp|lt|gt|quot|#39|#x27|#\d+|#x[0-9a-fA-F]+);/g, (m, k) => {
    if (ENTITY_MAP[k] !== undefined) return ENTITY_MAP[k]
    const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1))
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
  })

export function extractArticleFromHtml(html, expectedPath) {
  if (/<meta\s+name="robots"\s+content="noindex"/i.test(html)) {
    throw new OpenApiError('ARTICLE_NOT_FOUND', `Article not found (soft-404 noindex): ${expectedPath}`)
  }
  const canonicalUrl = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i)?.[1] || ''
  if (!canonicalUrl.endsWith(expectedPath)) {
    throw new OpenApiError('ARTICLE_NOT_FOUND', `Canonical mismatch for ${expectedPath} (got "${canonicalUrl || 'none'}")`)
  }
  const rawTitle = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || ''
  const publishedDate = html.match(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})[^"]*"/i)?.[1] || ''
  const rawBody =
    html.match(/<div[^>]*class="[^"]*\bprose\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<section|<footer|<nav|<div class="return)/i)?.[1] ||
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ||
    html
  const cleaned = decodeHtml(
    rawBody
      .replace(/<(script|style|nav|footer|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\/(p|h[1-6]|li|blockquote|div|section|br)\s*>|<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
  return {
    title: decodeHtml(rawTitle.replace(/<[^>]+>/g, '')).trim(),
    published_date: publishedDate,
    canonical_url: canonicalUrl,
    topics: /<div[^>]*class="[^"]*\btopic-pills\b[^"]*"[^>]*>[\s\S]*?topics\/weekly\.html[\s\S]*?<\/div>/i.test(html) ? ['weekly'] : [],
    content_text: cleaned,
  }
}

function resolveOrigin(raw) {
  const input = (raw || DEFAULT_ORIGIN).trim().replace(/\/+$/, '')
  let parsed
  try { parsed = new URL(input) } catch { throw new OpenApiError('INVALID_ORIGIN', `Invalid API base URL: ${input}`) }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new OpenApiError('INVALID_ORIGIN', `Unsupported protocol: ${parsed.protocol}`)
  }
  return parsed.origin
}

function validateEnvelope(data, endpointPath) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.schema_version !== 'string' || typeof data.dataset_version !== 'string' || data.license !== 'CC-BY-4.0' || !REQUIRED_FIELDS[endpointPath]?.(data)) {
    throw new OpenApiError('INVALID_SCHEMA', `Invalid schema or license in ${endpointPath}`)
  }
}

export class BetterWuhanClient {
  constructor(options = {}) {
    this.origin = resolveOrigin(options.baseUrl || process.env.BETTER_WUHAN_API_BASE)
    this.ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl || globalThis.fetch
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
    this.cacheDir = options.cacheDir === false ? null : (options.cacheDir || (!options.fetchImpl ? join(tmpdir(), `better-wuhan-mcp-cache-${uid}`) : null))
    this.manifestCheck = options.manifestCheck ?? Boolean(this.cacheDir)
    this.maxArticlesPerMin = options.maxArticlesPerMin ?? 10
    this.maxArticlesPerSession = options.maxArticlesPerSession ?? 20
    this.cache = new Map()
    this.articleCache = new Map()
    this.inflight = new Map()
    this.articleHits = []
    this.sessionArticleCount = 0
  }

  _diskPath(key) {
    if (!this.cacheDir) return null
    const id = createHash('sha256').update(`v1:${this.origin}${key}`).digest('hex').slice(0, 16)
    return join(this.cacheDir, `${id}.json`)
  }

  _readDisk(key) {
    const file = this._diskPath(key)
    if (!file) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed.fetchedAt !== 'number' || !Number.isFinite(parsed.fetchedAt) || parsed.fetchedAt > Date.now() + 60_000) {
        return null
      }
      validateEnvelope(parsed.data, key)
      return parsed
    } catch { return null }
  }

  _writeDisk(key, entry) {
    const file = this._diskPath(key)
    if (!file) return
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
      renameSync(tmp, file)
    } catch { /* disk cache is best-effort */ }
  }

  async _fetchText(path, accept, expectType, etag) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers = { Accept: accept, 'User-Agent': USER_AGENT }
      if (etag) headers['If-None-Match'] = etag
      const res = await this.fetchImpl(`${this.origin}${path}`, { headers, signal: controller.signal })
      if (res.status === 304) return { notModified: true }
      if (res.status === 429) throw new OpenApiError('RATE_LIMITED', `Rate limited (429) fetching ${path}`, { status: 429 })
      if (!res.ok) throw new OpenApiError('HTTP_ERROR', `HTTP ${res.status} fetching ${path}`, { status: res.status })
      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (!contentType.includes(expectType)) {
        const code = expectType === 'application/json' ? 'SOFT_404_OR_NON_JSON' : 'UNEXPECTED_CONTENT_TYPE'
        throw new OpenApiError(code, `Expected ${expectType} from ${path}, got "${contentType || 'unknown'}"`, { contentType })
      }
      const text = await res.text()
      const byteLength = Buffer.byteLength(text, 'utf8')
      if (byteLength > MAX_BYTES) throw new OpenApiError('PAYLOAD_TOO_LARGE', `${path} exceeds ${MAX_BYTES} bytes`, { byteLength })
      return { text, etag: res.headers.get('etag') || undefined }
    } catch (err) {
      if (err instanceof OpenApiError) throw err
      if (err?.name === 'AbortError') throw new OpenApiError('TIMEOUT', `Timed out after ${this.timeoutMs}ms fetching ${path}`)
      throw new OpenApiError('NETWORK_ERROR', `Network error fetching ${path}: ${err?.message || String(err)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  _dedup(key, fn) {
    if (this.inflight.has(key)) return this.inflight.get(key)
    const p = fn().finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    return p
  }

  async getJson(endpointPath) {
    if (!REQUIRED_FIELDS[endpointPath]) throw new OpenApiError('UNKNOWN_ENDPOINT', `Unsupported endpoint: ${endpointPath}`)
    const now = Date.now()
    let cached = this.cache.get(endpointPath)
    if (cached && now - cached.fetchedAt < this.ttlMs) return { data: cached.data, cacheStatus: 'fresh' }
    if (!cached) {
      const disk = this._readDisk(endpointPath)
      if (disk) {
        this.cache.set(endpointPath, disk)
        cached = disk
        if (now - disk.fetchedAt < this.ttlMs) return { data: disk.data, cacheStatus: 'disk_fresh' }
      }
    }
    return this._dedup(endpointPath, async () => {
      try {
        if (this.manifestCheck && cached?.data?.dataset_version && endpointPath !== '/api/v1/manifest.json') {
          const manifestRes = await this._fetchText('/api/v1/manifest.json', 'application/json', 'application/json')
          let manifestData
          try { manifestData = JSON.parse(manifestRes.text) } catch (e) { throw new OpenApiError('INVALID_JSON', `Failed to parse manifest: ${e.message}`) }
          validateEnvelope(manifestData, '/api/v1/manifest.json')
          const mEntry = { data: manifestData, etag: manifestRes.etag, fetchedAt: Date.now() }
          this.cache.set('/api/v1/manifest.json', mEntry)
          this._writeDisk('/api/v1/manifest.json', mEntry)
          if (manifestData.dataset_version === cached.data.dataset_version) {
            cached.fetchedAt = Date.now()
            this._writeDisk(endpointPath, cached)
            return { data: cached.data, cacheStatus: 'manifest_unchanged' }
          }
        }
        const res = await this._fetchText(endpointPath, 'application/json', 'application/json', cached?.etag)
        if (res.notModified && cached) {
          cached.fetchedAt = Date.now()
          this._writeDisk(endpointPath, cached)
          return { data: cached.data, cacheStatus: 'revalidated_304' }
        }
        let data
        try { data = JSON.parse(res.text) } catch (e) { throw new OpenApiError('INVALID_JSON', `Failed to parse JSON from ${endpointPath}: ${e.message}`) }
        validateEnvelope(data, endpointPath)
        const entry = { data, etag: res.etag, fetchedAt: Date.now() }
        this.cache.set(endpointPath, entry)
        this._writeDisk(endpointPath, entry)
        return { data, cacheStatus: 'fetched' }
      } catch (err) {
        if (cached) return { data: cached.data, cacheStatus: 'stale_fallback', cacheWarning: `${err.code}: ${err.message}` }
        throw err
      }
    })
  }

  async getArticle(idOrUrl) {
    const articlePath = normalizeArticlePath(idOrUrl)
    const now = Date.now()
    const cached = this.articleCache.get(articlePath)
    if (cached && now - cached.fetchedAt < this.ttlMs) return { data: cached.data, cacheStatus: 'fresh' }
    this.articleHits = this.articleHits.filter((t) => now - t < 60000)
    if (this.articleHits.length >= this.maxArticlesPerMin || this.sessionArticleCount >= this.maxArticlesPerSession) {
      throw new OpenApiError('ARTICLE_RATE_LIMITED', `Article read limit reached (${this.maxArticlesPerMin}/min, ${this.maxArticlesPerSession}/session). Visit https://www.betterwuhan.com${articlePath} directly.`)
    }
    return this._dedup(articlePath, async () => {
      try {
        this.articleHits.push(Date.now())
        this.sessionArticleCount += 1
        const res = await this._fetchText(articlePath, 'text/html,application/xhtml+xml', 'text/html')
        const data = extractArticleFromHtml(res.text, articlePath)
        this.articleCache.set(articlePath, { data, fetchedAt: Date.now() })
        return { data, cacheStatus: 'fetched' }
      } catch (err) {
        if (cached) return { data: cached.data, cacheStatus: 'stale_fallback', cacheWarning: `${err.code}: ${err.message}` }
        throw err
      }
    })
  }
}
