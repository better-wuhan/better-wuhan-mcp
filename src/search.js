// Deterministic Chinese keyword + Wuhan place/alias index search with WeakMap pre-indexing.

const PUNCT_RE = /[\s\u3000·•,，.。!！?？:：;；/／\\|｜、()（）【】\[\]《》<>“”"'‘’\-—_]+/g
const articleIndexCache = new WeakMap()
const placeIndexCache = new WeakMap()

export const normalizeText = (str) => String(str || '').normalize('NFKC').toLowerCase().replace(PUNCT_RE, ' ').trim()
export const tokenizeQuery = (query) => {
  const norm = normalizeText(query)
  return norm ? [...new Set(norm.split(' ').filter(Boolean))] : []
}

export function buildStaleNotice(article, nowDate = new Date()) {
  const pub = article.published_date || '未知日期'
  if (Array.isArray(article.topics) && article.topics.includes('weekly') && /^\d{4}-\d{2}-\d{2}$/.test(pub)) {
    const ageDays = Math.floor((nowDate.getTime() - Date.parse(`${pub}T00:00:00+08:00`)) / 86400000)
    if (ageDays > 30) {
      return `过期周报情报（原发于 ${pub}，距今已超 ${ageDays} 天）；其中展览、市集与演出均已结束或变更，请勿当作本周推荐。`
    }
  }
  return `原发于 ${pub}；文中店名、价格、活动与营业信息以发布当时为准，请以实地现状为准。`
}

function getArticleIndex(articlesData) {
  let idx = articleIndexCache.get(articlesData)
  if (!idx) {
    idx = (articlesData.articles || []).map((a) => ({
      a,
      normTitle: normalizeText(a.title),
      pubYear: Number((a.published_date || '').slice(0, 4)),
    }))
    articleIndexCache.set(articlesData, idx)
  }
  return idx
}

function getPlaceIndex(placesData) {
  let idx = placeIndexCache.get(placesData)
  if (!idx) {
    const byId = new Map()
    const entries = (placesData.places || []).map((p) => {
      byId.set(p.id, p)
      return { id: p.id, name: p.name, terms: [p.name, ...(p.aliases || [])].map(normalizeText).filter(Boolean) }
    })
    idx = { byId, entries }
    placeIndexCache.set(placesData, idx)
  }
  return idx
}

export function searchArchive({ query, district, topic, yearFrom, yearTo, limit = 8, articlesData, placesData, topicsData, nowDate = new Date() }) {
  const clampedLimit = Math.max(1, Math.min(20, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 8))
  const normQuery = normalizeText(query)
  const tokens = tokenizeQuery(query)
  const { byId: placeById, entries: placeEntries } = getPlaceIndex(placesData)

  const matchedPlaceIds = new Map()
  if (normQuery) {
    for (const p of placeEntries) {
      if (p.terms.some((t) => normQuery === t || normQuery.includes(t) || tokens.some((tk) => tk === t || (tk.length >= 2 && t.includes(tk))))) {
        matchedPlaceIds.set(p.id, p.name)
      }
    }
  }

  const matchedTopicIds = new Set()
  if (normQuery) {
    for (const t of topicsData?.topics || []) {
      const tn = normalizeText(t.name)
      if (tn && (normQuery.includes(tn) || tokens.includes(tn))) matchedTopicIds.add(t.id)
    }
  }

  const hasFilter = Boolean(district || topic || Number.isFinite(yearFrom) || Number.isFinite(yearTo))
  const scored = []
  for (const { a, normTitle, pubYear } of getArticleIndex(articlesData)) {
    if (district && !(a.areas || []).includes(district)) continue
    if (topic && !(a.topics || []).includes(topic) && !(a.areas || []).includes(topic)) continue
    if (Number.isFinite(yearFrom) && pubYear < yearFrom) continue
    if (Number.isFinite(yearTo) && pubYear > yearTo) continue

    const reasons = []
    let score = 0
    if (normQuery && normTitle.includes(normQuery)) {
      score += 120
      reasons.push(`标题命中「${query.trim()}」`)
    }
    if (matchedPlaceIds.size > 0 && a.places?.length) {
      const hits = []
      for (const pid of a.places) {
        const pname = matchedPlaceIds.get(pid)
        if (pname) { score += 70; hits.push(pname) }
      }
      if (hits.length) reasons.push(`地名索引命中：${hits.join('、')}`)
    }
    if (matchedTopicIds.size > 0 && a.topics?.length) {
      const hits = a.topics.filter((tid) => matchedTopicIds.has(tid))
      if (hits.length) { score += 45; reasons.push(`专题命中：${hits.join('、')}`) }
    }
    if (tokens.length > 0) {
      let tokenHits = 0
      for (const tk of tokens) {
        if (tk.length >= 2 && normTitle.includes(tk)) { tokenHits += 1; score += 35 }
      }
      if (tokenHits > 0 && !reasons.some((r) => r.startsWith('标题命中'))) {
        reasons.push(`标题词命中（${tokenHits}/${tokens.length}）`)
      }
    }
    if (!normQuery && hasFilter) { score = 10; reasons.push('按筛选条件匹配') }
    if (score > 0) scored.push({ score, a, reasons })
  }

  scored.sort((x, y) => (y.score !== x.score ? y.score - x.score : (y.a.published_date || '').localeCompare(x.a.published_date || '')))
  const results = scored.slice(0, clampedLimit).map(({ a, reasons }) => ({
    id: a.id,
    title: a.title,
    published_date: a.published_date,
    canonical_url: a.canonical_url,
    topics: a.topics || [],
    areas: a.areas || [],
    matched_places: (a.places || []).slice(0, 6).map((pid) => ({ id: pid, name: placeById.get(pid)?.name || pid })),
    stale_notice: buildStaleNotice(a, nowDate),
    why_matched: reasons.join('；'),
    full_text_hint: '本接口仅返回元数据（CC BY 4.0）；如需单篇正文可调用 read_wuhan_article，完整图文请访问 canonical_url。',
  }))
  const out = {
    query: String(query || ''),
    filters: { ...(district ? { district } : {}), ...(topic ? { topic } : {}), ...(Number.isFinite(yearFrom) ? { year_from: yearFrom } : {}), ...(Number.isFinite(yearTo) ? { year_to: yearTo } : {}) },
    search_mode: 'keyword_and_place_index',
    dataset_version: articlesData.dataset_version,
    license: articlesData.license,
    attribution: articlesData.attribution,
    freshness_note: articlesData.freshness_note,
    total_matched: scored.length,
    returned: results.length,
    results,
  }
  if (results.length === 0) {
    out.coverage_note = '本档案仅收录优良 better 2019–2026 年已授权公开的武汉本地报道，未搜到不代表武汉没有该地点、店铺或活动。可尝试更短的中文地名/街区关键词，或用 list_wuhan_topics 查看已有专题与片区。'
    out.suggested_topics = (topicsData?.topics || []).slice(0, 6).map((t) => ({ id: t.id, name: t.name, canonical_url: t.canonical_url }))
  }
  return out
}
