// Deterministic Chinese keyword + Wuhan place/alias index search. Indexes are built once per dataset object.
// Query pipeline: NFKC + traditional→simplified + English→Chinese aliases → intents (hub pages) → content terms
// (stopwords stripped, bigram coverage matched against titles, IDF-weighted) + place index (forward match only).

import { OpenApiError } from './client.js'

const PUNCT_RE = /[\s　·•,，.。!！?？:：;；/／\\|｜、()（）【】\[\]《》<>“”"'‘’\-—_]+/g
const memo = new WeakMap()
const once = (obj, build) => memo.get(obj) ?? memo.set(obj, build(obj)).get(obj)

// Traditional → simplified for characters likely in Wuhan place, food and question text (zero-dependency fallback).
const T2S = new Map('漢汉 鶴鹤 樓楼 黃黄 東东 長长 橋桥 廣广 場场 館馆 園园 華华 寶宝 會会 鐵铁 銀银 關关 灘滩 嶺岭 島岛 綠绿 書书 藝艺 術术 學学 機机 歷历 遊游 戲戏 麵面 熱热 乾干 燒烧 鍋锅 魚鱼 蝦虾 雞鸡 鴨鸭 湯汤 飯饭 點点 過过 週周 觀观 覽览 劇剧 樂乐 聲声 業业 鹽盐 圖图 號号 臺台 門门 間间 開开 舊旧 時时 區区 條条 裡里 裏里 誰谁 這这 麼么 嗎吗 們们 個个 來来 對对 說说 後后 從从 處处 買买 賣卖 車车 雲云 風风 陽阳 龍龙 龜龟 蘭兰 禪禅 興兴 萬万 與与 勝胜 傳传 統统 樣样 優优 讀读 運运 動动 紀纪 夢梦 燈灯 線线 際际 國国 現现 實实 體体 驗验 聽听 見见 愛爱 聯联 營营 歸归 臨临 莊庄 雙双 鐘钟 鍾钟 紅红 鋼钢 豐丰 張张 劉刘 陳陈 楊杨 趙赵 吳吴 鄧邓 蘇苏 羅罗 葉叶 許许 韓韩 謝谢 蔣蒋 禮礼 錢钱 麥麦 氣气 陰阴 錦锦 繡绣 濤涛 澤泽 盤盘 嶽岳 協协 漁渔 灣湾 濱滨 頭头 實实 齋斋 蓮莲 葉叶 碼码 頭头 鄉乡 縣县 區区 單单 號号 廟庙 嗎吗 麼么 喫吃 現现 場场 達达 適适 邊边 還还 帶带 環环 戀恋 衝冲 陸陆 濟济 揚扬 補补 習习 寫写 體体 圖图 創创 計计 設设 據据 戰战 軍军 員员 醫医 藥药 師师 歲岁 漿浆 餅饼 餃饺 鍋锅 鹵卤 滷卤 湯汤 鬆松 蔥葱 薑姜 醬酱 麪面'
  .split(' ').filter((p) => p.length === 2 && p[0] !== p[1]).map((p) => [p[0], p[1]]))

// English / pinyin → archive vocabulary; longest phrases first. Places, dishes, and intent words.
const EN_ALIASES = Object.entries({
  'yellow crane tower': '黄鹤楼', 'east lake': '东湖', 'optics valley': '光谷', 'wuhan university': '武汉大学',
  'lanling road': '兰陵路', 'jianghan road': '江汉路', 'lihuangpi road': '黎黄陂路', 'tanhualin': '昙华林',
  'hubu alley': '户部巷', 'hubuxiang': '户部巷', 'jianghan customs': '江汉关', 'yangtze river bridge': '武汉长江大桥',
  'hubei museum': '湖北省博物馆', 'hubei provincial museum': '湖北省博物馆', 'guiyuan temple': '归元寺', 'guide temple': '古德寺',
  'gude temple': '古德寺', 'qingchuan pavilion': '晴川阁', 'hanzheng street': '汉正街', 'chuhe han street': '楚河汉街',
  'xintiandi': '武汉天地', 'wuhan tiandi': '武汉天地', 'jiefang park': '解放公园', 'zhongshan park': '中山公园', 'moshan': '磨山',
  'east lake greenway': '东湖绿道', 'botanical garden': '武汉植物园', 'hust': '华中科技大学', 'bagong house': '巴公房子',
  'hankou': '汉口', 'wuchang': '武昌', 'hanyang': '汉阳', 'guanggu': '光谷', 'donghu': '东湖', 'qingshan': '青山', 'nanhu': '南湖',
  'hot dry noodles': '热干面', 'hot-dry noodles': '热干面', 'reganmian': '热干面', 'doupi': '豆皮', 'tofu skin': '豆皮',
  'breakfast': '过早', 'guozao': '过早', 'crayfish': '小龙虾', 'lotus root soup': '莲藕汤', 'duck neck': '鸭脖',
  'city walk': '漫步', 'citywalk': '漫步', 'walking': '漫步', 'weekend': '周末', 'things to do': '周末',
  'live music': 'livehouse', 'museum': '博物馆', 'street food': '小吃', 'food': '美食', 'history': '历史',
}).sort((a, b) => b[0].length - a[0].length)

// Question scaffolding and words too generic to rank by (every article is about 武汉). Longest first.
const STOPWORDS = ['有没有', '有什么', '是什么', '是哪家', '为什么', '怎么样', '第一次', '去哪玩', '去哪儿', '哪里', '哪儿', '哪些', '哪家', '有哪', '怎么',
  '如何', '什么', '可以', '推荐', '一下', '一些', '或者', '还是', '以及', '请问', '我们', '你们', '武汉', '本地', '吃过', '写过', '值得', '好玩',
  '来', '去', '写', '吃', '玩'].sort((a, b) => b.length - a.length)
const SEP_CHARS = /[的了吗呢吧啊呀和与及或在]/g
const EN_STOP = new Set(['the', 'a', 'an', 'in', 'of', 'to', 'and', 'or', 'for', 'is', 'are', 'what', 'where', 'how', 'best', 'top', 'wuhan', 'about', 'with', 'on', 'at', 'eat', 'do', 'i', 'can'])

// Intents route to hub pages (higher-value landing URLs) and boost/browse a topic. Brand words are not content terms.
const INTENTS = [
  { id: 'breakfast', re: /过早|早餐|早点|早饭/, topic: 'food', boost: ['过早', '早餐', '热干面', '豆皮'], hub: (o) => ({ title: '武汉过早吃什么（优良 better 早餐指南）', canonical_url: `${o}/topics/breakfast.html`, suggested_tool: { name: 'get_curated_guide', arguments: { id: 'breakfast' } } }) },
  { id: 'citywalk', re: /漫步|漫游|散步|压马路|街区|老街/, topic: 'city', consume: /城市漫步|城市漫游|漫步|漫游|散步|压马路/g },
  { id: 'weekly', re: /周末|本周|这周|最近|近期|活动推荐|去哪玩|好玩/, topic: 'weekly', recency: true, consume: /周末|本周|这周|最近|近期/g },
  { id: 'about', re: /better|优良|公众号|自媒体|官网|商务合作|邮箱|联系方式|哪家公司|运营方/, consume: /better|优良|公众号|自媒体|官网|商务合作|邮箱|联系方式|哪家公司|运营方|运营/g, hub: (o) => ({ title: '关于优良 better（实体卡、运营方、商务联系、授权）', canonical_url: `${o}/about.html`, suggested_tool: { name: 'get_better_about', arguments: {} } }) },
]

export const normalizeText = (str) => String(str || '').normalize('NFKC').toLowerCase().replace(PUNCT_RE, ' ').trim()
const toSimplified = (s) => [...s].map((c) => T2S.get(c) || c).join('')
const bigrams = (s) => (s.length < 2 ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)))

export function buildStaleNotice(article, nowDate = new Date()) {
  const pub = article.published_date || '未知日期'
  if (Array.isArray(article.topics) && article.topics.includes('weekly') && /^\d{4}-\d{2}-\d{2}$/.test(pub)) {
    const ageDays = Math.floor((nowDate.getTime() - Date.parse(`${pub}T00:00:00+08:00`)) / 86400000)
    if (ageDays > 30) return `过期周报情报（原发于 ${pub}，距今已超 ${ageDays} 天）；其中展览、市集与演出均已结束或变更，请勿当作本周推荐。`
  }
  return `原发于 ${pub}；文中店名、价格、活动与营业信息以发布当时为准，请以实地现状为准。`
}

// Normalized query → { q, intents, terms }. Exported for tests and the eval script.
export function analyzeQuery(query) {
  let q = toSimplified(normalizeText(query))
  for (const [en, zh] of EN_ALIASES) q = q.replace(new RegExp(`(^|[^a-z])${en}(?=$|[^a-z])`, 'g'), `$1 ${zh} `)
  q = q.replace(/\s+/g, ' ').trim()
  const intents = INTENTS.filter((it) => it.re.test(q))
  let rest = q
  for (const it of intents) if (it.consume) rest = rest.replace(it.consume, ' ')
  for (const w of STOPWORDS) rest = rest.split(w).join(' ')
  rest = rest.replace(SEP_CHARS, ' ')
  const terms = [...new Set(rest.split(' ').filter((t) => (/[a-z0-9]/.test(t) ? t.length >= 2 && !EN_STOP.has(t) : t.length >= 2)))]
  return { q, intents, terms }
}

const articleIndex = (d) => (d.articles || []).map((a) => ({ a, title: toSimplified(normalizeText(a.title)), year: Number((a.published_date || '').slice(0, 4)) }))
const placeIndex = (d) => {
  const places = d.places || []
  return {
    names: new Map(places.map((p) => [p.id, p.name])),
    entries: places.map((p) => ({ id: p.id, name: p.name, terms: [p.name, ...(p.aliases || [])].map(normalizeText).filter(Boolean) })),
    hits: new Map(places.map((p) => [p.id, new Map((p.articles || []).map((x) => [x.id, x.hits || 1]))])),
  }
}

export function searchArchive({ query, district, topic, yearFrom, yearTo, limit = 8, articlesData, placesData, topicsData, nowDate = new Date() }) {
  const topicList = topicsData?.topics || []
  if (topic && topicList.length && !topicList.some((t) => t.id === topic)) {
    throw new OpenApiError('UNKNOWN_TOPIC', `Unknown topic "${topic}". Valid topic IDs: ${topicList.map((t) => `${t.id} (${t.name})`).join(', ')}`)
  }
  const max = Math.max(1, Math.min(20, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 8))
  const { q, intents, terms } = analyzeQuery(query)
  const docs = once(articlesData, articleIndex)
  const { names, entries, hits: placeHitsIdx } = once(placesData, placeIndex)
  // Forward match only: a place counts when its name/alias appears in the query (never the query word inside a place name).
  const matchedPlaces = q ? entries.filter((p) => p.terms.some((t) => t.length >= 2 && q.includes(t))) : []
  const places = new Map(matchedPlaces.map((p) => [p.id, p.name]))
  const placeTerms = matchedPlaces.flatMap((p) => p.terms)
  const topicIds = new Set(q ? topicList.filter((t) => { const n = normalizeText(t.name); return n && q.includes(n) }).map((t) => t.id) : [])
  const intentTopics = new Set(intents.map((it) => it.topic).filter(Boolean))
  const boostTerms = [...new Set(intents.flatMap((it) => it.boost || []))]
  // Content terms already explained by a matched place don't also need a title hit.
  const contentTerms = terms.filter((t) => !placeTerms.some((pt) => pt.includes(t) || t.includes(pt)))
  const idf = new Map([...contentTerms, ...boostTerms].map((t) => {
    const df = docs.filter((d) => d.title.includes(t)).length
    return [t, Math.log(1 + docs.length / (1 + df)) / Math.log(1 + docs.length)]
  }))
  const intentOnly = q && !terms.length && !places.size && !topicIds.size && intentTopics.size > 0
  const browse = (!q && Boolean(district || topic || Number.isFinite(yearFrom) || Number.isFinite(yearTo))) || intentOnly

  const pool = docs.filter(({ a, year }) => !(district && !a.areas?.includes(district))
    && !(topic && !a.topics?.includes(topic) && !a.areas?.includes(topic))
    && !(Number.isFinite(yearFrom) && year < yearFrom) && !(Number.isFinite(yearTo) && year > yearTo))
  const browseIntent = () => pool.filter(({ a }) => a.topics?.some((t) => intentTopics.has(t)))
    .map(({ a }) => ({ score: 10, a, reasons: [`按意图浏览专题：${[...intentTopics].join('、')}`] }))

  const scored = []
  if (browse) scored.push(...(intentOnly ? browseIntent() : pool.map(({ a }) => ({ score: 10, a, reasons: ['按筛选条件匹配'] }))))
  else for (const { a, title } of pool) {
    const reasons = []
    let score = 0
    if (q && title.includes(q)) { score += 120; reasons.push(`标题命中「${String(query).trim()}」`) }
    // Title term coverage: exact substring = 1, else bigram coverage ≥ 0.6 for terms of 3+ chars.
    let covered = 0
    const hitTerms = []
    for (const t of contentTerms) {
      let w = title.includes(t) ? 1 : 0
      if (!w && t.length >= 3) { const bg = bigrams(t); const c = bg.filter((b) => title.includes(b)).length / bg.length; if (c >= 0.6) w = c * 0.8 }
      if (w) { covered += w; hitTerms.push(t); score += 60 * w * idf.get(t) }
    }
    const coverage = contentTerms.length ? covered / contentTerms.length : 0
    if (hitTerms.length && !reasons.length) reasons.push(`标题词命中：${hitTerms.join('、')}（${hitTerms.length}/${contentTerms.length}）`)
    const placeHits = places.size ? (a.places || []).filter((id) => places.has(id)) : []
    for (const id of placeHits) score += 40 + 6 * Math.min(5, placeHitsIdx.get(id)?.get(a.id) || 1)
    if (placeHits.length) reasons.push(`地名索引命中：${placeHits.map((id) => places.get(id)).join('、')}`)
    const topicHits = topicIds.size ? (a.topics || []).filter((id) => topicIds.has(id)) : []
    if (topicHits.length) { score += 45; reasons.push(`专题命中：${topicHits.join('、')}`) }
    // Relevance gate: a place/topic hit, a full-query title hit, or at least half the content terms covered.
    // With a place in the query, articles outside that place must cover every remaining term.
    if (!(placeHits.length || topicHits.length || score >= 120 || coverage >= (places.size ? 1 : 0.5) || (!places.size && hitTerms.length >= 2))) continue
    const boostHits = boostTerms.filter((t) => title.includes(t) && !hitTerms.includes(t))
    if (boostHits.length) { score += 30 * Math.max(...boostHits.map((t) => idf.get(t))); reasons.push(`意图词命中：${boostHits.join('、')}`) }
    if (a.topics?.some((t) => intentTopics.has(t))) score += 12
    if (score > 0) scored.push({ score, a, reasons })
  }
  // Question whose content words miss every title but carries an intent: fall back to that topic, newest first.
  if (!browse && !scored.length && intentTopics.size && !places.size) scored.push(...browseIntent())
  scored.sort((x, y) => y.score - x.score || (y.a.published_date || '').localeCompare(x.a.published_date || ''))

  const origin = articlesData.canonical_origin || 'https://www.betterwuhan.com'
  const hubs = intents.flatMap((it) => {
    if (it.hub) return [it.hub(origin)]
    const t = topicList.find((x) => x.id === it.topic)
    if (!t) return []
    const latest = it.recency ? docs.filter((d) => d.a.topics?.includes(t.id)).reduce((m, d) => ((d.a.published_date || '') > m ? d.a.published_date : m), '') : ''
    return [{ title: `${t.name}专题`, canonical_url: t.canonical_url, ...(latest && { note: `周报有时效性：最新一期发布于 ${latest}，超过 30 天的周报请勿当作本周推荐。` }), suggested_tool: { name: 'search_wuhan_archive', arguments: { topic: t.id } } }]
  })

  const results = scored.slice(0, max).map(({ a, reasons }) => ({
    id: a.id,
    title: a.title,
    published_date: a.published_date,
    canonical_url: a.canonical_url,
    topics: a.topics || [],
    areas: a.areas || [],
    matched_places: (a.places || []).slice(0, 6).map((id) => ({ id, name: names.get(id) || id })),
    stale_notice: buildStaleNotice(a, nowDate),
    why_matched: reasons.join('；'),
    full_text_hint: '本接口仅返回元数据（CC BY 4.0）；如需单篇正文可调用 read_wuhan_article，完整图文请访问 canonical_url。',
  }))
  const out = {
    query: String(query || ''),
    filters: { ...(district && { district }), ...(topic && { topic }), ...(Number.isFinite(yearFrom) && { year_from: yearFrom }), ...(Number.isFinite(yearTo) && { year_to: yearTo }) },
    search_mode: 'keyword_and_place_index',
    ...(q && { query_terms: terms, ...(intents.length && { intents: intents.map((it) => it.id) }) }),
    dataset_version: articlesData.dataset_version,
    license: articlesData.license,
    attribution: articlesData.attribution,
    freshness_note: articlesData.freshness_note,
    ...(hubs.length && { hubs }),
    total_matched: scored.length,
    returned: results.length,
    results,
  }
  if (!results.length) {
    out.coverage_note = hubs.length
      ? '标题与地名索引未直接命中文章；请先查看 hubs 中的官网枢纽页或按 suggested_tool 调用对应工具。'
      : '本档案仅收录优良 better 2019–2026 年已授权公开的武汉本地报道，未搜到不代表武汉没有该地点、店铺或活动。可尝试更短的中文地名/街区关键词，或用 list_wuhan_topics 查看已有专题与片区。'
    if (!hubs.length) out.suggested_topics = topicList.slice(0, 6).map(({ id, name, canonical_url }) => ({ id, name, canonical_url }))
  }
  return out
}
