import { describe, expect, it } from "vitest";

import { classifyLocally } from "../../src/focus/localClassifier";
import type { PageContext } from "../../src/core/types";

describe("classifyLocally", () => {
  it("allows tangential SQL learning through conservative topic expansion", () => {
    const ctx: PageContext = {
      url: "https://www.youtube.com/watch?v=example",
      title: "Relational vs non-relational databases explained",
      headings: ["Database fundamentals"],
      summary: "A comparison of relational databases, schemas, and NoSQL stores.",
      video: {
        platform: "youtube",
        title: "Relational vs non-relational databases explained",
        channel: "Database School",
      },
    };

    const verdict = classifyLocally("learn SQL joins", ctx);

    expect(["allow", "tangential"]).toContain(verdict.verdict);
  });

  it("blocks unrelated content with low alignment", () => {
    const ctx: PageContext = {
      url: "https://example.com/celebrity-news",
      title: "Celebrity vacation photos",
      headings: ["Entertainment"],
      summary: "A gallery of celebrity vacation photos and gossip.",
    };

    const verdict = classifyLocally("learn SQL joins", ctx);

    expect(verdict.verdict).toBe("block");
  });

  it("allows Kafka content for backend interview prep", () => {
    const ctx: PageContext = {
      url: "https://example.com/apache-kafka-explained",
      title: "Apache Kafka explained for backend engineers",
      headings: ["Kafka topics, partitions, producers, and consumers"],
      summary:
        "This guide explains Kafka brokers, event streaming, distributed systems, and backend messaging architecture.",
    };

    const verdict = classifyLocally("study kafka for backend interviews", ctx);

    expect(["allow", "tangential"]).toContain(verdict.verdict);
  });
});
