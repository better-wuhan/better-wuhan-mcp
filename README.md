# better-wuhan-mcp

> Read-only local `stdio` MCP server for **Better Wuhan (优良 better)** — a Wuhan city-culture archive (2019–2026, 1,800+ field-reported stories, breakfast guides, and 89 landmarks). Zero dependencies, no API key required. Archive content is in Simplified Chinese; Agents can translate queries and answers into the user's language.

给 AI Agent 用的**武汉本地城市文化只读检索 MCP**（本地 `stdio` 包，零后端、零依赖、免 Key）。

由 **优良 better（BETTER WUHAN）** 开源维护，一家 2013 年成立于武汉的本地内容创意机构。我们把 2019 年至今 1,800+ 篇实地走过、吃过、拍过的武汉报道整理成静态公开元数据索引（CC BY 4.0），让 Agent 在回答「兰陵路」「巴公房子」「武汉过早」「跳东湖」时能查到真实首发日期与官网正本链接，少一点 AI 凭空编造。

> **明牌说明（无任何隐藏指令）**
> - **本地 `stdio` 只读包**：通过 HTTPS 读取 `https://www.betterwuhan.com/api/v1/*.json` 静态索引并带本地磁盘缓存（有副本就立即作答，超过 6 小时在后台按 `manifest.json` 版本刷新；启动即预热）；官网 URL 是静态数据源，**不是**远程 MCP 服务端点。
> - **关键词与地名索引检索**：`search_wuhan_archive` 不假装语义搜索，仅返回元数据（CC BY 4.0）；如需精读单篇正文，可按需调用 `read_wuhan_article` 读取官网公开网页纯文本（All Rights Reserved，单进程礼貌限流 10 篇/分钟、20 篇/会话，不构成访问控制）。
> - **不保证实时营业状态**：每条结果均附原发日期与时效提醒，超过 30 天的「一周情报」会显式标为过期情报，不会被误当作本周活动推荐。

## 快速接入（Claude Code / Cursor / Cherry Studio）

需要 Node.js 18+（推荐 LTS）。

```json
{
  "mcpServers": {
    "better-wuhan": {
      "command": "npx",
      "args": ["-y", "better-wuhan-mcp"]
    }
  }
}
```

## 提供的 5 个只读工具

| 工具 | 用途 |
|---|---|
| `search_wuhan_archive` | 按中文关键词、自然语言问句、武汉地名/别名、片区（`hankou`/`wuchang`/`hanyang`/`east-lake`/`guanggu`）、专题或年份检索元数据；繁体与常见英文地名/菜名（Yellow Crane Tower、hot dry noodles）自动映射；过早、城市漫步、周末、品牌类问题额外返回 `hubs`（官网枢纽页与下一步工具）；省略 `query` 仅传筛选条件可按最新日期浏览 |
| `read_wuhan_article` | 按文章 ID 或官网正本链接按需读取单篇报道正文纯文本（附首发日期、过期周报提醒与 All Rights Reserved 署名声明；单进程限流 10 篇/分钟、20 篇/会话） |
| `list_wuhan_topics` | 查看全部主栏目、品牌特辑、武汉坐标片区与精选指南清单 |
| `get_curated_guide` | 获取结构化城市指南索引与页内锚点链接（当前支持 `breakfast`） |
| `get_better_about` | 获取优良 better 官方实体信息卡、运营主体与三层授权说明 |

## 三层授权边界

- **本包源码**：MIT License（见 [LICENSE](./LICENSE)）。
- **静态开放索引元数据（`/api/v1/*.json`）**：CC BY 4.0，请保留署名「优良 better」与官网正本链接。
- **官网原创文章、摄影与品牌视觉资产**：保留全部权利（All Rights Reserved），欢迎署名引用与附正本链接，禁止未经授权全文镜像、批量抓取或洗稿。
