# Academic RSS Reader v1.10.0

## English

After refreshing feeds, open **Personalized recommendations** and select **Rebuild recommendations**. The local model learns from all past reading decisions and sorts papers to screen by relevance. Interested and archived papers provide positive feedback. Skipped and expired papers provide negative feedback.

- Extract terms from titles and abstracts separately and filter feed placeholders. Keep hyphenated English words and favor terms that distinguish positive and negative feedback.
- Tokenize each training paper once and reuse the vocabulary index throughout each scoring batch to speed up rebuilds.
- Update `fast-xml-parser` to 5.12.1 to address XML parser and validator denial-of-service advisories. Update the development dependency `cross-spawn` to 7.1.2.

Desktop Obsidian 1.13.0 or later is required.

## 中文

刷新订阅后，打开「个性化推荐」并点击「重新推荐」。插件用已有阅读标记重新训练本地模型，并按相关度排列待筛文献。这一版还修正了提词和筛词、加快了重训，并更新了 XML 解析依赖。详见[中文说明](https://github.com/ApoclyReol/Academic_RSS_Reader-Obsidian/blob/1.10.0/docs/V1_10_0_RELEASE.zh-CN.md)。
