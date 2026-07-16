import { describe, expect, it } from "vitest";

import { expandGoal, extractLearnedTerms } from "../../src/focus/goalExpansion";
import {
  classifyPageFromScore,
  classifyWithTerms,
  isSensitiveDomain,
  scorePageRelevance,
} from "../../src/focus/semanticRelevance";
import type { FocusSession, GoalExpansion, PageContext } from "../../src/core/types";

async function kafkaSession(): Promise<FocusSession> {
  const expansion: GoalExpansion = await expandGoal("Study Kafka");
  return {
    intent: "Study Kafka",
    startedAt: 0,
    endsAt: 60 * 60_000,
    active: true,
    mode: "hard",
    ...expansion,
  };
}

function page(partial: Partial<PageContext> & { title: string }): PageContext {
  return {
    url: "https://example.com/article",
    headings: [],
    summary: "",
    ...partial,
  };
}

describe("classifyPageFromScore", () => {
  it("maps scores to the four relevance bands", () => {
    expect(classifyPageFromScore(4)).toBe("aligned");
    expect(classifyPageFromScore(2)).toBe("useful_tangent");
    expect(classifyPageFromScore(0.5)).toBe("risky_tangent");
    expect(classifyPageFromScore(0.49)).toBe("distraction");
    expect(classifyPageFromScore(-3)).toBe("distraction");
  });
});

describe("scorePageRelevance + classifyWithTerms", () => {
  it("1. exact primary term + adjacent term is aligned", async () => {
    const session = await kafkaSession();
    const ctx = page({ title: "Kafka Consumer Groups Explained" });

    const scored = scorePageRelevance(session, ctx);
    expect(scored.matchedPrimaryTerms).toContain("kafka");
    expect(scored.score).toBeGreaterThanOrEqual(4);
    expect(classifyWithTerms(session, ctx).verdict).toBe("allow");
  });

  it("2. adjacent + primary (Kafka vs RabbitMQ) is at least a useful tangent", async () => {
    const session = await kafkaSession();
    const ctx = page({ title: "RabbitMQ vs Kafka" });

    const cls = classifyPageFromScore(scorePageRelevance(session, ctx).score);
    expect(["useful_tangent", "aligned"]).toContain(cls);
    // Allowed to stay on the page (allow or tangential).
    expect(["allow", "tangential"]).toContain(classifyWithTerms(session, ctx).verdict);
  });

  it("3. a lone weak adjacent match is only a risky tangent", async () => {
    const session = await kafkaSession();
    const ctx = page({ title: "RabbitMQ job market thread" });

    const scored = scorePageRelevance(session, ctx);
    expect(scored.matchedPrimaryTerms).toHaveLength(0);
    expect(classifyPageFromScore(scored.score)).toBe("risky_tangent");
    // Risky tangent surfaces as a soft "uncertain" nudge, never a hard allow.
    expect(classifyWithTerms(session, ctx).verdict).toBe("uncertain");
  });

  it("4. unrelated content is a distraction and blocked in hard mode", async () => {
    const session = await kafkaSession();
    const ctx = page({ title: "Qiyana montage" });

    expect(classifyPageFromScore(scorePageRelevance(session, ctx).score)).toBe("distraction");
    expect(classifyWithTerms(session, ctx).verdict).toBe("block");
  });

  it("5. negative terms pull a topic keyword back down", async () => {
    const session = await kafkaSession();
    const ctx = page({ title: "Kafka meme compilation" });

    const scored = scorePageRelevance(session, ctx);
    expect(scored.matchedNegativeTerms.length).toBeGreaterThan(0);
    expect(["risky_tangent", "distraction"]).toContain(
      classifyPageFromScore(scored.score)
    );
  });

  it("adjacent matches raise but never guarantee an allow", async () => {
    const session = await kafkaSession();
    // A single adjacent term (+1.5) cannot reach the aligned band (>= 4).
    const ctx = page({ title: "message queue overview" });
    const scored = scorePageRelevance(session, ctx);
    expect(scored.matchedPrimaryTerms).toHaveLength(0);
    expect(scored.score).toBeLessThan(4);
  });

  it("treats reddit as risky: on-topic passes, off-topic is blocked", async () => {
    const session = await kafkaSession();

    const onTopic: PageContext = {
      url: "https://reddit.com/r/apachekafka/comments/abc",
      title: "Kafka consumer groups and partitions explained",
      headings: [],
      summary: "",
    };
    const offTopic: PageContext = {
      url: "https://reddit.com/r/funny",
      title: "Cat pictures thread",
      headings: [],
      summary: "",
    };

    const onScore = scorePageRelevance(session, onTopic);
    expect(onScore.matchedDomains).toContain("reddit.com"); // risky penalty applied
    expect(["allow", "tangential"]).toContain(classifyWithTerms(session, onTopic).verdict);

    expect(classifyWithTerms(session, offTopic).verdict).toBe("block");
  });

  it("soft mode turns distractions into a dismissible interstitial", async () => {
    const session = { ...(await kafkaSession()), mode: "soft" as const };
    const ctx = page({ title: "Qiyana montage" });
    expect(classifyWithTerms(session, ctx).verdict).toBe("uncertain");
  });

  it("never hard-blocks a video on low overlap (uncertain, not block)", async () => {
    const session = await kafkaSession(); // hard mode
    const ctx = page({
      title: "Cooking pasta - YouTube",
      video: { platform: "youtube", title: "How to cook pasta" },
    });
    // A non-video page with this content would block; a video stays soft.
    expect(classifyPageFromScore(scorePageRelevance(session, ctx).score)).toBe(
      "distraction"
    );
    expect(classifyWithTerms(session, ctx).verdict).toBe("uncertain");
  });

  it("still allows an on-topic video via its title", async () => {
    const session = await kafkaSession();
    const ctx = page({
      title: "Apache Kafka in 100 Seconds - YouTube",
      video: { platform: "youtube", title: "Apache Kafka in 100 Seconds" },
    });
    expect(["allow", "tangential"]).toContain(
      classifyWithTerms(session, ctx).verdict
    );
  });
});

describe("privacy: sensitive domains", () => {
  it("flags sensitive domains", () => {
    expect(isSensitiveDomain("mail.google.com")).toBe(true);
    expect(isSensitiveDomain("www.mail.google.com")).toBe(true);
    expect(isSensitiveDomain("my.bank.com")).toBe(true);
    expect(isSensitiveDomain("1password.com")).toBe(true);
    expect(isSensitiveDomain("example.com")).toBe(false);
  });

  it("6. does not inspect the body of a sensitive page", async () => {
    const session = await kafkaSession();
    const ctx: PageContext = {
      url: "https://mail.google.com/mail/u/0",
      title: "Inbox",
      headings: ["kafka partitions"],
      summary: "kafka kafka kafka consumer groups brokers",
    };

    const scored = scorePageRelevance(session, ctx);
    // The body mentions Kafka repeatedly, but sensitive pages are not read, so
    // no primary/adjacent terms are matched from headings/summary.
    expect(scored.matchedPrimaryTerms).toHaveLength(0);
    expect(scored.matchedAdjacentTerms).toHaveLength(0);
  });
});

describe("expandGoal", () => {
  it("derives conservative primary and adjacent terms", async () => {
    const expansion = await expandGoal("Study Kafka for backend interviews");

    expect(expansion.primaryTerms).toContain("kafka");
    // Generic/broad tokens are not primary signals.
    expect(expansion.primaryTerms).not.toContain("backend");

    const adjacentLower = expansion.adjacentTerms.map((t) => t.toLowerCase());
    expect(adjacentLower).toContain("rabbitmq");
    expect(adjacentLower).toContain("message queue");
    // No overly broad terms.
    for (const broad of ["software", "technology", "career", "productivity"]) {
      expect(adjacentLower).not.toContain(broad);
    }
  });
});

describe("extractLearnedTerms", () => {
  it("learns the new concept, skipping the goal and filler words", () => {
    // Goal is pytorch; "library" is filler; expect just "python".
    const learned = extractLearnedTerms("pytorch is a library of python", [
      "learn pytorch",
    ]);
    expect(learned).toEqual(["python"]);
  });

  it("does not re-learn already-known terms", () => {
    const learned = extractLearnedTerms("kafka brokers and rabbitmq", [
      "study kafka",
      "rabbitmq",
    ]);
    expect(learned).toContain("brokers");
    expect(learned).not.toContain("kafka");
    expect(learned).not.toContain("rabbitmq");
  });

  it("returns nothing for filler-only reasons", () => {
    expect(extractLearnedTerms("it is a kind of tool", ["learn kafka"])).toEqual([]);
  });
});
