import { describe, expect, it, vi } from "vitest";

import {
  calibrateThresholds,
  buildFeatures,
  buildRecommendationDocument,
  extractRecommendationTerms,
  extractDocumentTerms,
  scoreToTier,
  sparseVectorWidth,
  stratifiedSplit,
  trainLogisticCore,
  trainLogisticWithWorker,
  trainLogisticSparse,
  tokenize,
  vectorizeDocument,
  vectorizeItem,
} from "../src/services/recommendation-service";
import type { RssItem } from "../src/models/domain";
import { parseTier } from "../src/services/relevance";

describe("recommendation contracts", () => {
  it("keeps stable score thresholds", () => {
    expect(scoreToTier(70)).toBe("high");
    expect(scoreToTier(69.9)).toBe("pending");
    expect(scoreToTier(31)).toBe("pending");
    expect(scoreToTier(30)).toBe("low");
  });

  it("tokenizes English and Chinese text", () => {
    const tokens = tokenize("Digital libraries 与人工智能知识组织");
    expect(tokens).toContain("digital");
    expect(tokens).toContain("libraries");
    expect(tokens.some((token) => /[\u3400-\u9fff]/.test(token))).toBe(true);
  });

  it("keeps segmented Chinese terms and only builds Latin bigrams", () => {
    const terms = extractDocumentTerms(
      "人工智能 知识组织 digital library",
    );
    expect(terms).toContain("digital library");
    expect(
      terms.some((term) =>
        /^[\u3400-\u9fff]+ [\u3400-\u9fff]+$/u.test(term),
      ),
    ).toBe(false);
  });

  it("trains sparse vectors with an intercept", async () => {
    const model = await trainLogisticSparse(
      [
        [{ index: 0, value: 1 }],
        [{ index: 0, value: 0.8 }],
        [{ index: 1, value: 1 }],
        [{ index: 1, value: 0.8 }],
      ],
      [1, 1, 0, 0],
      2,
      2,
    );
    expect(model.weights).toHaveLength(2);
    expect(Number.isFinite(model.intercept)).toBe(true);
  });

  it("keeps Worker and fallback training results identical", async () => {
    const vectors = [
      [{ index: 0, value: 1 }, { index: 2, value: 0.5 }],
      [{ index: 0, value: 0.8 }, { index: 1, value: 0.2 }],
      [{ index: 1, value: 1 }, { index: 2, value: 0.5 }],
      [{ index: 1, value: 0.8 }, { index: 2, value: 0.2 }],
    ];
    const labels = [1, 1, 0, 0];
    const trainingIndexes = [0, 1, 2, 3];
    const fallback = await trainLogisticSparse(
      vectors,
      labels,
      2,
      2,
      trainingIndexes,
    );
    expect(trainLogisticCore(vectors, labels, trainingIndexes)).toEqual(
      fallback,
    );

    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;

      postMessage(data: {
        v: typeof vectors;
        l: number[];
        ix: number[];
      }): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: trainLogisticCore(data.v, data.l, data.ix),
          });
        });
      }

      terminate(): void {}
    }

    vi.stubGlobal("Worker", FakeWorker);
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:academic-rss-reader-test");
    const revokeObjectUrl = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    try {
      await expect(
        trainLogisticWithWorker(
          vectors,
          labels,
          2,
          2,
          trainingIndexes,
        ),
      ).resolves.toEqual(fallback);
    } finally {
      createObjectUrl.mockRestore();
      revokeObjectUrl.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("calculates large sparse widths without spreading arguments", () => {
    const vectors = Array.from({ length: 5_000 }, (_, row) =>
      Array.from({ length: 120 }, (_, column) => ({
        index: (row * 97 + column * 37) % 5_000,
        value: 1,
      })),
    );
    expect(sparseVectorWidth(vectors)).toBe(5_000);
  });

  it("uses a deterministic stratified holdout and calibrated band", () => {
    const labels = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
    const split = stratifiedSplit(labels);
    expect(split.validation).toEqual([0, 5]);
    const calibrated = calibrateThresholds(
      labels.map((label) => [
        { index: 0, value: label ? 1 : -1 },
      ]),
      labels,
      { weights: [4], intercept: 0 },
      split.validation,
    );
    expect(calibrated.accuracy).toBe(1);
    expect(calibrated.highThreshold - calibrated.lowThreshold).toBe(20);
  });

  it("accepts only strict LLM tiers", () => {
    expect(parseTier(" high ")).toBe("high");
    expect(parseTier("LOW")).toBe("low");
    expect(() => parseTier("high relevance")).toThrow();
  });

  it("ranks recurring terms by their ability to distinguish feedback", async () => {
    const labels = Array.from({ length: 24 }, (_, i) => Number(i < 6));
    const documents = labels.map((label, i) =>
      `common widely ${i < 6 || i >= 8 ? "broad" : ""} ${i < 3 ? "offloading" : ""} ${label ? "cognitive" : "clinical"} ${i === 0 ? "rare" : ""}`);
    const extractTerms = vi.fn((text: string) => text.split(" ").filter(Boolean));
    const features = await buildFeatures(documents, labels, new Map(), async () => {}, extractTerms);
    expect(extractTerms).toHaveBeenCalledTimes(documents.length);
    expect(features.vectors).toEqual(
      documents.map(doc => vectorizeDocument(doc, features.vocabulary, features.idf, extractTerms)),
    );
    expect(features.vocabulary).not.toContain("common");
    expect(features.vocabulary).not.toContain("rare");
    expect(features.vocabulary.indexOf("offloading")).toBeLessThan(features.vocabulary.indexOf("broad"));
    const index = features.vocabulary.indexOf("offloading");
    expect(features.positivePresence[index]).toBe(3);
    expect(features.negativePresence[index]).toBe(0);
  });

  it("uses identical vectors for training documents and formal item scoring", () => {
    const item = {
      id: 1,
      stableGuid: "guid",
      title: "Digital library research",
      titleNorm: "digital library research",
      authors: "Alice",
      journal: "Journal A",
      feedNames: "Feed A",
      year: "2026",
      doi: "",
      link: "",
      pubDate: "2026-01-01T00:00:00.000Z",
      summary: "Knowledge organization methods",
      imageUrl: null,
      firstSeenAt: "",
      lastSeenAt: "",
      itemStatus: "unread",
      finalTier: null,
      keywordScore: null,
      llmTier: null,
      matchedKeywords: "{}",
      translatedTitle: null,
      translatedAbstract: null,
      titleTranslationStatus: null,
      abstractTranslationStatus: null,
    } satisfies RssItem;
    const terms = extractRecommendationTerms(buildRecommendationDocument({
      ...item,
      title: "Cognitive offloading and short-form video",
      summary: "Publication date: December. Source: Example journal. Abstract: Trust. Calibration insight",
    }));
    expect(terms).toEqual(expect.arrayContaining([
      "cognitive offloading", "short-form video", "calibration insight", "journal:journal",
    ]));
    for (const term of ["publication", "source", "offloading short-form", "video trust", "trust calibration", "journal"]) {
      expect(terms).not.toContain(term);
    }
    expect(extractRecommendationTerms(buildRecommendationDocument({
      ...item, title: "Trust", summary: "Calibration",
    }))).not.toContain("trust calibration");
    expect(extractRecommendationTerms(buildRecommendationDocument({
      ...item, title: "Trust", summary: "Publication date: December. Source: Noise.",
    }))).not.toContain("noise");

    const vocabulary = ["digital", "library", "journal:journal", "feed:feed"];
    const idf = [1, 1, 1, 1];
    expect(vectorizeItem(item, vocabulary, idf)).toEqual(
      vectorizeDocument(buildRecommendationDocument(item), vocabulary, idf, extractRecommendationTerms),
    );
  });
});
