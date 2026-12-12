import { Window as HappyWindow } from "happy-dom";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { RssDatabase } from "../src/database/database";
import { DEFAULT_SETTINGS } from "../src/models/settings";
import { RssRepository } from "../src/repositories/rss-repository";
import { DatabaseOperationCoordinator } from "../src/infrastructure/database-operation-coordinator";
import {
  buildFeatures,
  buildRecommendationDocument,
  extractRecommendationTerms,
  FEATURE_VERSION,
  RecommendationService,
  trainLogisticCore,
} from "../src/services/recommendation-service";
import type {
  TranslationProvider,
  TranslationResult,
} from "../src/services/translation-provider";
import { TranslationService } from "../src/services/translation-service";
import { MemoryAdapter } from "./helpers/memory-adapter";

const timerWindow = new HappyWindow() as unknown as Pick<
  Window,
  "setTimeout"
>;

describe("database lifecycle coordination", () => {
  const databases: Array<{
    database: RssDatabase;
    adapter: MemoryAdapter;
  }> = [];

  afterEach(() => {
    for (const { database, adapter } of databases) {
      database.close();
      adapter.dispose();
    }
    databases.length = 0;
  });

  it("rejects transitions while operations are active", () => {
    const coordinator = new DatabaseOperationCoordinator();
    for (const kind of [
      "database-write",
      "feed-update",
      "translation",
      "llm-review",
      "recommendation",
    ] as const) {
      const releaseOperation = coordinator.acquireOperation(kind);
      expect(() => coordinator.acquireTransition()).toThrow(
        "后台任务正在执行",
      );
      releaseOperation();
    }

    const releaseTransition = coordinator.acquireTransition();
    expect(() => coordinator.acquireOperation("feed-update")).toThrow(
      "数据库正在切换或恢复",
    );
    releaseTransition();
    expect(() => coordinator.acquireTransition()).not.toThrow();
  });

  it("prevents recommendation and LLM review from changing shared results concurrently", () => {
    const coordinator = new DatabaseOperationCoordinator();
    const releaseRecommendation = coordinator.acquireOperation("recommendation");
    expect(() => coordinator.acquireOperation("llm-review")).toThrow(
      "推荐更新与 LLM 复核不能同时进行",
    );
    releaseRecommendation();

    const releaseLlmReview = coordinator.acquireOperation("llm-review");
    expect(() => coordinator.acquireOperation("recommendation")).toThrow(
      "推荐更新与 LLM 复核不能同时进行",
    );
    releaseLlmReview();
    expect(coordinator.isOperationActive("recommendation")).toBe(false);
    expect(coordinator.isOperationActive("llm-review")).toBe(false);
  });

  it("drains an in-flight save before allowing close", async () => {
    const adapter = new MemoryAdapter();
    const database = new RssDatabase(
      adapter,
      "Data/rss-reader.sqlite3",
    );
    await database.initialize();
    let markStarted!: () => void;
    let releaseOperation!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const operationGate = new Promise<void>((resolve) => {
      releaseOperation = resolve;
    });
    const writing = database.write(async (db) => {
      markStarted();
      await operationGate;
      db.run(
        "INSERT INTO feeds(name,url,enabled) VALUES ('Drain','https://example.com/drain',1)",
      );
    });
    await started;

    let drained = false;
    const draining = database.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(() => database.close()).toThrow("保存任务正在进行");

    releaseOperation();
    await writing;
    await draining;
    expect(drained).toBe(true);
    database.close();
    adapter.dispose();
  });

  it("cancels recommendation training before its first database write", async () => {
    const coordinator = new DatabaseOperationCoordinator();
    const { database, repository, itemIds, adapter } = await createRepository(
      coordinator,
      4,
    );
    databases.push({ database, adapter });
    await repository.setItemStatus(itemIds.slice(0, 2), "interested");
    await repository.setItemStatus(itemIds.slice(2), "hidden");

    let markStarted!: () => void;
    let releaseTraining!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const trainingGate = new Promise<void>((resolve) => {
      releaseTraining = resolve;
    });
    const service = new RecommendationService(
      repository,
      coordinator,
      async () => {
        markStarted();
        await trainingGate;
      },
    );

    const rebuilding = service.rebuild();
    await started;
    expect(service.isBusy()).toBe(true);
    await expect(service.rebuild()).rejects.toThrow(
      "关键词推荐更新已经在进行中",
    );
    const stopping = service.stop();
    releaseTraining();
    await stopping;
    await expect(rebuilding).rejects.toThrow(/取消|cancel/i);
    expect(database.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM recommendation_models",
    )?.count).toBe(0);
  });

  it("fits a fresh production model on every reading decision when rebuilt", async () => {
    const coordinator = new DatabaseOperationCoordinator();
    const { database, repository, itemIds, adapter } = await createRepository(coordinator, 12);
    databases.push({ database, adapter });
    await repository.setItemStatus(itemIds.slice(0, 3), "interested");
    await repository.setItemStatus(itemIds.slice(3, 5), "archived");
    await repository.setItemStatus(itemIds.slice(5, 8), "hidden");
    await repository.setItemStatus(itemIds.slice(8, 10), "expired");
    await database.write(db => {
      db.run("UPDATE items SET summary='Cognitive offloading' WHERE id <= 5 OR id=11");
      db.run("UPDATE items SET summary='Clinical outcomes' WHERE id BETWEEN 6 AND 10 OR id=12");
    });

    const service = new RecommendationService(repository, coordinator);
    expect(service.isModelStale()).toBe(true);
    const run = await service.rebuild();
    const summary = repository.getRecommendationSummary();
    expect(summary.featureVersion).toBe(FEATURE_VERSION);
    expect(summary.validationAccuracy).toBeNull();
    expect(summary.suggestedLowThreshold).toBe(30);
    expect(summary.suggestedHighThreshold).toBe(70);
    expect(run.positiveCount).toBe(5);
    expect(run.negativeCount).toBe(5);
    expect(run.unscoredCount).toBe(0);
    const unread = repository.listItems({ status: "unread", sort: "relevance" });
    expect(unread.map(item => item.id)).toEqual([itemIds[10], itemIds[11]]);
    expect(unread[0]?.keywordScore ?? 0).toBeGreaterThan(unread[1]?.keywordScore ?? 0);

    const documents = repository.listTrainingItems().map(buildRecommendationDocument);
    const labels = documents.map((_, index) => Number(index < 5));
    const { vectors, vocabulary } = await buildFeatures(documents, labels, new Map(), async () => {}, extractRecommendationTerms);
    const expected = trainLogisticCore(vectors, labels, labels.map((_, i) => i));
    const keywords = repository.listKeywords(5000);
    for (const keyword of keywords) {
      expect(keyword.autoWeight).toBe(expected.weights[vocabulary.indexOf(keyword.keyword)]);
    }
    expect(service.isModelStale()).toBe(false);
    const rebuilt = await service.rebuild();
    expect(rebuilt.modelVersion).not.toBe(run.modelVersion);
    expect(rebuilt).toMatchObject({ positiveCount: 5, negativeCount: 5, unscoredCount: 0 });
  });

  it("waits for an in-flight translation and prevents post-stop writes", async () => {
    const coordinator = new DatabaseOperationCoordinator();
    const { database, repository, itemIds, adapter } = await createRepository(
      coordinator,
      1,
    );
    databases.push({ database, adapter });

    let markStarted!: () => void;
    let resolveTranslation!: (result: TranslationResult) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const provider: TranslationProvider = {
      id: "google-web",
      translate: () => {
        markStarted();
        return new Promise<TranslationResult>((resolve) => {
          resolveTranslation = resolve;
        });
      },
    };
    const service = new TranslationService(
      repository,
      provider,
      () => DEFAULT_SETTINGS,
      timerWindow,
      coordinator,
    );
    await service.initialize();
    await service.requestManual(itemIds[0]!, "title");
    await started;

    let stopped = false;
    const stopping = service.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    resolveTranslation({
      translatedText: "译文",
      detectedSourceLanguage: "en",
    });
    await stopping;

    const record = repository.getTranslation(
      itemIds[0]!,
      "title",
      "zh-CN",
    );
    expect(record?.status).toBe("translating");
    expect(record?.translatedText).toBeNull();
  });

  it("normalizes and resumes pending translations after restore", async () => {
    const coordinator = new DatabaseOperationCoordinator();
    const { database, repository, itemIds, adapter } = await createRepository(
      coordinator,
      3,
    );
    databases.push({ database, adapter });
    for (const [index, status] of [
      "pending",
      "translating",
      "failed",
    ].entries()) {
      await repository.upsertTranslationTask({
        itemId: itemIds[index]!,
        field: "title",
        sourceText: `English title ${index}`,
        translatedText: null,
        sourceLanguage: null,
        targetLanguage: "zh-CN",
        provider: "google-web",
        sourceHash: `hash-${index}`,
        status: status as "pending" | "translating" | "failed",
        attemptCount: 0,
        lastError: status === "failed" ? "failed" : null,
        translatedAt: null,
      });
    }
    const restorePath = "Data/translation-restore.sqlite3";
    await database.backup(restorePath);
    const translatedTexts: string[] = [];
    const provider: TranslationProvider = {
      id: "google-web",
      translate: async (text) => {
        translatedTexts.push(text);
        return {
          translatedText: `译文 ${translatedTexts.length}`,
          detectedSourceLanguage: "en",
        };
      },
    };
    const service = new TranslationService(
      repository,
      provider,
      () => DEFAULT_SETTINGS,
      timerWindow,
      coordinator,
    );

    const releaseTransition = coordinator.acquireTransition();
    await database.restoreFromFile(restorePath);
    await service.initialize();
    expect(
      repository.listTranslationsByStatus(["pending"]),
    ).toHaveLength(2);
    expect(
      repository.listTranslationsByStatus(["failed"]),
    ).toHaveLength(1);
    releaseTransition();
    service.resume();

    await vi.waitFor(
      () => {
        expect(translatedTexts).toHaveLength(2);
        expect(
          repository.listTranslationsByStatus(["succeeded"]),
        ).toHaveLength(2);
      },
      { timeout: 2_500 },
    );
    await service.stop();
  });
});

async function createRepository(
  coordinator: DatabaseOperationCoordinator,
  itemCount: number,
): Promise<{
  database: RssDatabase;
  repository: RssRepository;
  itemIds: number[];
  adapter: MemoryAdapter;
}> {
  const adapter = new MemoryAdapter();
  const database = new RssDatabase(
    adapter,
    "Data/rss-reader.sqlite3",
    coordinator,
  );
  await database.initialize();
  const repository = new RssRepository(database);
  const feedId = await repository.addFeed({
    name: "Journal",
    url: "https://example.com/rss",
    enabled: true,
  });
  const stored = await repository.upsertParsedItems(
    feedId,
    Array.from({ length: itemCount }, (_, index) => ({
      stableGuid: `guid-${index}`,
      title: `English title ${index}`,
      titleNorm: `english title ${index}`,
      authors: "Author",
      journal: "Journal",
      year: "2026",
      doi: "",
      link: "",
      pubDate: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      summary: "",
    })),
  );
  return {
    database,
    repository,
    itemIds: stored.insertedIds,
    adapter,
  };
}
