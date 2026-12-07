# 数据库设计

本文描述 Academic RSS Reader v1.9.2 的有效 schema 7。schema 事实源为
`src/database/schema.ts`，业务 SQL 事实源为 `src/repositories/`。

## 存储位置与运行参数

```text
<Vault>/<dataDirectory>/
├── rss-reader.sqlite3
└── backups/
```

连接使用 `node:sqlite` `DatabaseSync`，运行参数包括：

- `foreign_keys=ON`
- `journal_mode=WAL`
- `busy_timeout=5000`
- 写事务使用 `BEGIN IMMEDIATE`
- 所有写入经过单一写队列

数据库面向单个 Obsidian 桌面实例，不设计为多人或多进程共享写入。

## 关系模型

```mermaid
erDiagram
    feeds ||--o{ item_feeds : contains
    items ||--o{ item_feeds : appears_in
    items ||--o| recommendation_scores : receives
    items ||--o{ translations : has
    recommendation_models ||..o{ recommendation_keywords : describes
    recommendation_models ||..o{ recommendation_scores : produces

    feeds {
      INTEGER id PK
      TEXT url UK
      TEXT name
      TEXT journal_name
    }
    items {
      INTEGER id PK
      TEXT stable_guid UK
      TEXT title_norm
      TEXT article_journal
      TEXT image_url
      TEXT item_status
    }
    item_feeds {
      INTEGER item_id PK,FK
      INTEGER feed_id PK,FK
    }
    translations {
      INTEGER item_id PK,FK
      TEXT field PK
      TEXT target_language PK
    }
    recommendation_scores {
      INTEGER item_id PK,FK
      TEXT model_version
      TEXT final_tier
    }
```

推荐模型与关键词/评分通过 `model_version` 形成逻辑关系，不使用外键，以允许清理旧模型时
保留当前可解释结果。实际删除和替换由 Repository 在事务中维护。

## 数据所有权

| 数据 | 写入入口 | 主要读取方 |
|---|---|---|
| 订阅、文献、订阅关联、更新摘要 | `FeedService` → `RssRepository` | 阅读器、订阅管理、推荐 |
| 文献阅读状态 | `RssReaderView` → `RssRepository` | 阅读器、推荐、分析 |
| 推荐模型、关键词、评分 | `RecommendationService` → `RssRepository` | 阅读器、推荐管理 |
| LLM 复核结果 | `LlmService` → `RssRepository` | 阅读器 |
| 翻译任务与译文 | `TranslationService` → `RssRepository` | 阅读器 |
| schema、备份、恢复文件 | `RssDatabase` | 插件生命周期与设置页 |

用户设置不存入业务数据库：普通设置由 Obsidian 保存在插件 `data.json`，LLM API Key
保存在 SecretStorage。数据库中不应新增设置页偏好或明文密钥。

## 表设计

### `feeds`

订阅定义、HTTP 条件请求缓存和自动更新健康状态。

| 字段组 | 字段 |
|---|---|
| 身份 | `id`, `url`（唯一） |
| 展示 | `name`, `journal_name`, `enabled` |
| 时间 | `created_at`, `updated_at`, `last_checked_at`, `last_success_at` |
| HTTP 缓存 | `etag`, `last_modified` |
| 健康状态 | `last_error`, `consecutive_failures`, `health_status`, `next_auto_update_at` |

`name` 是订阅名称；`journal_name` 是可编辑的默认期刊名。修改订阅不会批量修改文章。
订阅管理界面只显示并编辑一个期刊字段，保存时同步写入 `name` 与 `journal_name`；保留两个
数据库列仅用于兼容现有 schema、OPML 和更新服务。
读取历史异常 OPML 数据时保留这两个原始字段供更新服务识别和自动修复；UI 的派生显示值
优先采用该订阅已有文章中出现最多的 `article_journal`，无法推断时回退到订阅 URL 域名。

### `items`

全局去重后的文献主体。

| 字段组 | 字段 |
|---|---|
| 身份 | `id`, `stable_guid`（唯一）, `title_norm`, `doi`, `link` |
| 原始内容 | `title`, `authors`, `article_journal`, `year`, `pub_date`, `summary`, `image_url` |
| 状态 | `item_status` |
| 观察时间 | `first_seen_at`, `last_seen_at` |

`item_status` 的领域值为 `unread`、`interested`、`archived`、`hidden`、`expired`。
`article_journal` 只保存 RSS 明确提供的文章级期刊，不保存订阅默认值。

身份字段有意并存，不是同一值的重复副本：

- `stable_guid` 是入库后保持稳定的内部身份；命中兼容候选时保留旧值，避免阅读状态和关联断裂。
- `doi` 是最强的出版物身份候选；`link` 保留可打开的原文地址，并参与旧记录兼容查找。
- `title_norm` 是规范化后的标题，只用于查找和弱身份候选；展示使用清理标签后的 `title`。
- `year` 是可独立提取的粗粒度身份字段；`pub_date` 是用于展示和排序的完整发布日期。RSS
  只提供年份或完整日期无法解析时，仍需保留 `year`。

展示期刊在查询时派生：

1. 文章级 `article_journal`；
2. 若文章级值为空，使用按 `item_feeds.first_seen_at`、`feeds.id` 排序后的第一个非空
   `feeds.journal_name`。

卡片始终只显示一个期刊名。订阅更新提供新的非空文章级期刊时会刷新
`article_journal`；空值不会覆盖已有文章级期刊。

`items.first_seen_at` 和 `items.last_seen_at` 是文献跨全部订阅的全局观察时间，用于列表排序、
隐藏文献过期和身份兼容整理；`item_feeds` 中的同名字段记录每个订阅各自的观察时间。全局值
通常分别对应关联记录的最早和最晚时间，但二者服务于不同查询层级，不能只保留其中一组。

`image_url` 只保存 RSS item 提供的可空 HTTP(S) 图片地址。没有图片的文章保持 `NULL`；
空值不代表字段失效，后续订阅更新仍可补充图片。

### `item_feeds`

文献与订阅的多对多关联，复合主键为 `(item_id, feed_id)`。

- 两个外键均启用 `ON DELETE CASCADE`。
- `first_seen_at` 表示首次从该订阅观察到文献。
- `last_seen_at` 表示最近一次仍在该订阅中出现。
- 删除订阅后，Repository 额外清理没有任何订阅关联的孤立文献。

### `recommendation_scores`

每篇文献最多一条当前推荐结果，主键和外键均为 `item_id`。

- 本地模型：`keyword_score` 是连续分数，`keyword_tier` 是按阈值产生的分层，
  `matched_keywords` 是用于解释结果的关键词快照。
- LLM 覆盖：`llm_tier` 只记录待判断层的复核结果，`llm_error` 和 `llm_reviewed_at`
  记录复核状态。
- 最终结果：`final_tier` 等于有效的 LLM 覆盖，否则回退到 `keyword_tier`。虽然可以在读取时
  派生，但数据库将其物化并建立索引，以统一阅读器筛选和批量操作查询。
- 可追溯性：`model_version`, `content_hash`, `scored_at`。

重新进行本地评分会清除旧 LLM 覆盖，避免基于旧内容的 LLM 结果继续生效。
`content_hash` 用于判断文章内容是否变化，`model_version` 和 `scored_at` 用于定位产生当前
结果的模型与评分时间，因此不应从当前模型或文章内容临时反推。

### `recommendation_keywords`

当前模型的词项、IDF、自动权重和正负样本出现数。主键为 `keyword`。

`is_disabled` 是当前唯一人工控制字段。`manual_direction` 和 `manual_weight` 仅为旧 schema
兼容保留，推荐计算不读取它们，新功能也不得重新赋予这两个字段业务含义。它们可以在未来
提高 schema 版本并完成迁移验证后删除。

完整字段为 `keyword`、`auto_weight`、`positive_count`、`negative_count`、
`manual_direction`、`manual_weight`、`is_disabled`、`model_version`、`updated_at` 和
`idf`。模型替换时删除未停用的旧词项，保留人工停用项。

`model_version` 记录生成或最后刷新词项的模型版本；`updated_at` 在自动权重刷新或人工停用
状态改变时更新。二者当前不参与打分，但用于追踪词项来源和维护动作。`idf`、自动权重与
正负样本计数属于当前模型词表，不能因为没有直接显示在界面中而视为冗余。

### `recommendation_models`

推荐训练运行记录，主键为 `model_version`。

保存样本数量、截距、训练 hash、验证准确率、建议阈值、`feature_version` 和错误状态。
按 `created_at DESC, rowid DESC` 选择最新模型，只保留最近 10 条。

完整字段为 `model_version`、`positive_count`、`negative_count`、`unread_count`、
`created_at`、`error_message`、`intercept`、`training_hash`、`validation_accuracy`、
`suggested_low_threshold`、`suggested_high_threshold` 和 `feature_version`。

### `translations`

翻译任务与缓存，Google 和 LLM 共用单份结果，不按服务或模型分库存储。`provider` 记录最新结果来源（`google-web` 或 `llm`），本次功能不新增 schema 版本。复合主键为：

```text
(item_id, field, target_language)
```

`field` 只允许 `title` 或 `abstract`；`status` 只允许 `pending`、`translating`、
`succeeded`、`failed`。`source_hash` 防止源文本变化后复用旧译文。

其他字段包括 `source_text`、`translated_text`、`source_language`、`provider`、
`attempt_count`、`last_error`、`translated_at` 和 `source_normalized`。

`source_text` 保存创建或刷新翻译任务时的源文本快照，不能简单地用文章当前标题或摘要替代；
`source_hash` 用于比较源版本。`source_language`、`provider` 和 `translated_at` 是翻译来源
与完成时间的追溯信息，即使当前只配置一个提供方也继续保留。`attempt_count` 与
`last_error` 用于失败重试和问题诊断。

`source_normalized` 保存来源快照的可复用文本：标题解码并清理 HTML，摘要保持原文。
卡片和译文搜索只连接它与当前标题或摘要相符的缓存；已变化的来源不会继续显示旧译文。
旧来源快照的标签清理不改写 `source_text`、`source_hash` 或 `translated_at`。任务执行前复核当前
来源，迟到响应通过来源 hash 条件写入，不能覆盖新来源任务。

数据库打开时会把遗留的 `translating` 重置为 `pending`，由 Translation Service 恢复队列。

### `app_metadata`

轻量键值元数据，不存用户设置。目前包括：

- `last_update_summary`：最近一次实际执行的订阅更新摘要。
- `legacy_identity_repair_v3`：旧身份兼容整理是否已完成。
- `title_markup_repair_v1`：Repository 在服务启动前完成历史标题/缓存标签整理后写入 `completed`；恢复到无此标记的备份后重新执行。

新增 key 时需要在代码和本文说明用途、写入方和失效条件。

### `schema_migrations`

记录已应用 schema 版本和时间。当前最新版本为 7。`PRAGMA user_version` 同步写入，但迁移
判断以 `schema_migrations` 为主。

## 索引

| 索引 | 用途 |
|---|---|
| `idx_items_title_norm` | 标题兼容查找 |
| `idx_items_status` | 五篮子过滤 |
| `idx_items_doi` | DOI 去重 |
| `idx_items_link` | 链接兼容查找 |
| `idx_items_identity_fallback` | 标题、作者、年份身份查找 |
| `idx_items_identity_fallback_journal` | 无强身份时增加期刊限定 |
| `idx_item_feeds_feed` | 按订阅查询文献 |
| `idx_recommendation_scores_tier` | 推荐层级过滤 |
| `idx_translations_status` | 恢复待处理翻译任务 |

`idx_items_identity_fallback` 是
`idx_items_identity_fallback_journal` 的三字段前缀，也是已发布 schema 4 的迁移产物。
schema 6 暂时保留二者不代表它们必须永久并存；只有在真实查询上完成
`EXPLAIN QUERY PLAN`、读写基准和身份兼容回归测试后，才可通过新 migration 删除前者。

新增高频查询前先检查现有索引；索引变化必须通过 migration 追加。

## 文献身份与兼容查找

新抓取文献生成稳定身份的优先级：

```text
DOI
→ 标题 + 年份 + 作者
→ 出版商稳定 ID（如 ScienceDirect PII）
→ 标题 + 年份 + 派生期刊
```

入库时不是只比较新 `stable_guid`，还依次使用：

1. 完全相同的 `stable_guid`；
2. DOI；
3. 规范化链接与标题；
4. URL、出版商 ID、标题/作者/年份和期刊的兼容候选。

只有候选唯一且没有强身份冲突时才复用旧记录。双方都有不同 PII 时禁止弱合并。命中旧记录
后保留原 `id`、`stable_guid` 和阅读状态，并用 `COALESCE(NULLIF(...))` 只补充非空字段。

这套兼容层用于解决 v3 升级后第一次更新时 RSS 字段变化造成的重复，不能随意删除。

## Schema 迁移

新数据库先执行版本 1 基线，再按 `SCHEMA_MIGRATIONS` 依次应用 2、3、4、5。已有数据库只执行
尚未登记的版本。

每个 migration：

1. 使用 `BEGIN IMMEDIATE`；
2. 顺序执行全部语句；
3. 写入 `schema_migrations`；
4. 成功后提交，失败则回滚。

schema 4 的主要变化：

- `feeds.journal_name`；
- `items.journal` 重命名为 `items.article_journal`；
- 旧订阅名回填为默认期刊；
- 清空旧文章期刊值，由订阅关联重新派生展示；
- 增加 DOI、link 和身份组合索引。

schema 5 的主要变化：

- 增加可空的 `items.image_url`，保存 RSS item 提供的 HTTP(S) 摘要图 URL；不保存图片二进制。
- 旧文章不回填图片，后续订阅更新发现图片时才更新对应文献。
- 无图值写入 `NULL`；订阅更新会把同一订阅历史遗留的空字符串规范化为 `NULL`。

schema 6 的主要变化：

- 增加 `translations.source_normalized`，初始回填来源快照；标题清理由 Repository 完成。
- 服务启动前扫描已有标题与所有目标语言缓存。需要修改时先创建 `before-title-cleanup-*` 备份，
  再在同一写事务中清理标题、规范化查找文本和缓存译文，并写入一次性完成标记。
- 保留文章 ID、GUID、状态与关联，保留翻译来源快照、hash 和完成时间；备份失败不写入，
  清理事务失败全部回滚。

schema 7 的变化：

- 新增 `feed_payloads`，保存更新时通过 RSS／Atom 解析的原始响应 XML 文本、该订阅 ID、内容 SHA-256 和首次采集时间。与文献写入同一事务；不保存 HTTP 头、304、无效响应或任何历史补录。
- 同一订阅的同一正文只存一次；不按时间自动清理。删除订阅时级联删除该订阅的报文。备份和恢复包含此表；报文不会被展现、推荐或翻译。

升级前通过 `VACUUM INTO` 在 `backups/` 创建对应版本的 `before-schema*` 快照。迁移失败时恢复该
快照。已发布 migration 不得修改、删除或重排；下一次变更应提高 `SCHEMA_VERSION` 并追加
新 migration。

## 备份、恢复与异常恢复

### 手动与保护备份

`RssDatabase.backup()` 先等待写队列结束，再调用 SQLite Backup API 写入临时文件。完成后执行
完整性与外键检查，再以临时文件替换目标；无效临时备份会被删除，已有目标备份只有在新文件
安装成功后才会替换。它使用 `waitForWrites()` 而不是会报告终态持久化错误的 `drain()`，因此
数据库出现写入错误后仍可尝试创建保护备份或执行恢复；备份目标不得是当前打开的数据库。

保护备份前缀包括：

- `before-schema*`：schema 迁移前；
- `before-title-cleanup-*`：历史标题与缓存文本清理前；
- `before-switch-*`：切换数据目录前；
- `before-restore-*`：恢复前；
- `manual-*`：用户手动创建。

### 恢复

```text
备份源
→ SQLite Backup API 写入 .incoming
→ 校验 incoming
→ WAL checkpoint 并关闭当前连接
→ 当前库改名为 .rollback
→ incoming 安装为正式库并校验
→ 成功打开新连接后删除 rollback；失败先关闭新连接，再恢复 rollback
```

恢复和切换期间由 `DatabaseOperationCoordinator` 阻止后台任务进入。

### 启动异常恢复

正式库无效或缺失时只检查受控候选：

- `.tmp`
- `.previous`
- `.incoming`
- `.rollback`

候选必须通过完整校验才能替换正式库。无法恢复时保留可诊断状态并要求用户从备份恢复，不会
创建独立“恢复数据库”继续运行。

## 修改 schema 的维护清单

1. 提高 `SCHEMA_VERSION`，只追加 migration。
2. 更新本文件中的表、字段、索引和关系。
3. 更新 Repository 类型映射与全部 SQL。
4. 增加“旧版数据库 → 新版”的迁移测试。
5. 验证迁移失败回滚、WAL 重开、备份恢复和外键检查。
6. 验证大数据量下的写入、列表查询与关闭重开。
7. 确认发布说明只保留用户需要知道的升级影响，不复制本文件的实现细节。

架构和生命周期见[架构设计](ARCHITECTURE.md)。
