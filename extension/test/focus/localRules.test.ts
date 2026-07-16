import { describe, expect, it } from "vitest";

import { evaluateRules } from "../../src/focus/localRules";

describe("evaluateRules", () => {
  it("blocks obvious unrelated distractions", () => {
    const verdict = evaluateRules({
      intent: "learn SQL joins",
      url: "https://tiktok.com/@someone/video/123",
      title: "Funny memes",
    });

    expect(verdict?.verdict).toBe("block");
    expect(verdict?.source).toBe("rule");
  });

  it("defers forum/Q&A sites (reddit) to the semantic scorer", () => {
    // Reddit is no longer hard-blocked by rules; it should return null so the
    // page can be scored on its actual content (risky domain, not a hard block).
    const offTopic = evaluateRules({
      intent: "study kafka for backend interviews",
      url: "https://reddit.com/r/funny",
      title: "Funny memes",
    });
    expect(offTopic).toBeNull();

    const onTopic = evaluateRules({
      intent: "study kafka for backend interviews",
      url: "https://reddit.com/r/apachekafka",
      title: "Kafka consumer group rebalancing explained",
    });
    expect(onTopic).toBeNull();
  });

  it("allows matching search queries instantly", () => {
    const verdict = evaluateRules({
      intent: "learn SQL joins",
      url: "https://www.google.com/search?q=sql+joins+tutorial",
      title: "sql joins tutorial - Google Search",
    });

    expect(verdict?.verdict).toBe("allow");
  });

  it("does not blanket-allow productive domains without intent overlap", () => {
    const verdict = evaluateRules({
      intent: "write a history essay",
      url: "https://github.com/trending",
      title: "Trending repositories on GitHub",
    });

    expect(verdict).toBeNull();
  });

  it("allows YouTube home as a focused search launchpad", () => {
    const verdict = evaluateRules({
      intent: "study kafka for backend interviews",
      url: "https://www.youtube.com/",
      title: "YouTube",
    });

    expect(verdict).toMatchObject({
      verdict: "allow",
      source: "rule",
    });
  });
});
