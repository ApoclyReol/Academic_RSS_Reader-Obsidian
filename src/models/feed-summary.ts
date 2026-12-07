function normalize(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** Compare evidence quality without mistaking import metadata for article text. */
export function feedSummaryQuality(summary: string, title: string): number {
  const text = normalize(summary);
  const heading = normalize(title);
  if (!text || text === heading) {
    return 0;
  }
  if (/^publication date:/iu.test(text) &&
      !/\b(?:abstract|background|purpose)\s*:/iu.test(text)) {
    return 0;
  }
  if (/,\s*(?:earlyview|early view|table of contents)\.?$/iu.test(text)) {
    return 0;
  }
  const body = text.match(/\bdoi\s*:\s*10\.\S+\s+(.+)$/iu)?.[1];
  if (body && body === heading) {
    return 0;
  }
  return /(?:…|\.{3})\s*$/u.test(text) ? 1 : 2;
}

/** Keep a usable existing summary when a refresh supplies weaker text. */
export function preferredFeedSummary(
  existing: string,
  incoming: string,
  title: string,
): string {
  if (!incoming.trim()) {
    return existing;
  }
  if (!existing.trim()) {
    return incoming;
  }
  if (feedSummaryQuality(incoming, title) < feedSummaryQuality(existing, title)) {
    return existing;
  }
  const short = normalize(incoming).replace(/(?:…|\.{3})$/u, "").trim();
  const full = normalize(existing);
  if (short && full.length > short.length && full.startsWith(short)) {
    return existing;
  }
  return incoming;
}
