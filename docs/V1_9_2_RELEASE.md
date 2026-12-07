# Academic RSS Reader v1.9.2

## English

This patch fixes feed parsing and data storage without changing the interface or recommendation algorithm.

- Preserve nested RSS/Atom abstracts and prefer article abstracts over placeholders. Blank, placeholder, or truncated text does not overwrite an existing full abstract.
- Prefer structured DOIs and recover explicit ScienceDirect online publication dates.
- Manual refresh retrieves the feed body again to repair entries still in the current feed.
- Archive successfully parsed raw XML locally. Identical payloads are stored once per feed and included in database backups, with no historical backfill or viewer.

The migration to schema 7 creates a protection backup first. The minimum Obsidian version remains 1.13.0, desktop only.

## 中文

这版修复摘要、DOI 和上线日期解析，并在后台保存原始 RSS／Atom 报文。不改界面或推荐算法。升级后手动刷新，可补齐还在订阅列表中的旧记录。数据库升级前自动备份。详见[中文说明](V1_9_2_RELEASE.zh-CN.md)。
