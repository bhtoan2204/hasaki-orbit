import { test } from "node:test";
import assert from "node:assert/strict";
import { planKnowledge, requestTerms, scoreKnowledge } from "../src/context/plan.ts";

// The shape knowledge.list() returns: a registry row with its version, never a resolution `reason`.
const row = {
  key: "rules.refund",
  title: "Refund amount",
  category: "business_rule",
  scope_type: "GLOBAL",
  content: "Refund uses platform_price, not line_amount.",
  metadata: {},
};

test("regression: scoring a registry row without resolution output does not throw (Cannot read properties of undefined (reading 'startsWith'))", () => {
  assert.doesNotThrow(() => scoreKnowledge(row, "refund amount", "agent"));
  assert.ok(scoreKnowledge(row, "refund amount", "agent").score > 0);
  assert.equal(
    scoreKnowledge({ ...row, scope_type: "REPOSITORY" }, "refund", "agent").score -
      scoreKnowledge(row, "refund", "agent").score,
    2,
    "repository scope still ranks higher (from scope_type, not from parsing a reason string)",
  );
  // Resolved items keep working in the disclosure planner.
  const plan = planKnowledge([{ ...row, reason: "GLOBAL scope" }], {
    requestText: "refund",
    stepType: "agent",
    inlineTokens: 100,
    indexSize: 3,
  });
  assert.equal(plan[0].disclosure, "inline", "a relevant business rule is mandatory inline");
});

test("bilingual business terms: Vietnamese and English requests find knowledge written in the other language", () => {
  const vi = {
    ...row,
    key: "rules.hoan-tien",
    title: "Quy tắc hoàn tiền",
    content: "Hoàn tiền dùng platform_price cho đơn hàng.",
  };
  assert.ok(scoreKnowledge(vi, "How is the refund amount computed?", "agent").score > 0);
  assert.ok(scoreKnowledge(row, "tính tiền hoàn tiền thế nào", "agent").score > 0);
  assert.ok(
    scoreKnowledge({ ...row, title: "Warranty orders", content: "" }, "tạo đơn bảo hành", "agent")
      .score > 0,
  );
  assert.ok(requestTerms("refunds").has("refund"), "synonyms of a concept");
  assert.equal(
    scoreKnowledge({ ...row, title: "Payment gateway", content: "" }, "khách hàng Huy hỏi", "agent")
      .score,
    0,
    "no spurious concept from names",
  );
});

test("a chat suggestion needs more than one shared word in an item's text", async () => {
  const { namedByRequest } = await import("../src/chat/knowledge.ts");
  const skill = {
    key: "skill.yagni",
    title: "Skill: yagni",
    category: "agent_skill",
    scope_type: "ORGANIZATION",
    metadata: { description: "Do not build what is not needed yet" },
    content:
      "Before adding an abstraction, check that a request actually needs it. Delete speculative code.",
  };
  // What used to suggest it: the message and the skill's text share the word "request".
  const casual = scoreKnowledge(skill, "bạn đọc được pull request rồi à", "agent");
  assert.ok(casual.score > 0);
  assert.deepEqual(casual.matched, { title: 0, description: 0, content: 1 });
  assert.equal(namedByRequest(casual.matched), false);
  // Named in the title or description, or several words of its text: still suggested.
  assert.equal(namedByRequest(scoreKnowledge(skill, "apply yagni here", "agent").matched), true);
  assert.equal(
    namedByRequest(
      scoreKnowledge(skill, "should we delete this speculative abstraction code", "agent").matched,
    ),
    true,
  );
});

test("tool citations in an answer name the tool and what it read", async () => {
  const { expandToolCitations } = await import("../web/src/pages/Chat/toolCitations.ts");
  const calls = [
    {
      seq: 4,
      tool: "code.read_file",
      arguments: { repo: "oms-background", path: "app/merchants/tiktok/tiktok.go", line: 493 },
    },
    { seq: 5, tool: "code.search", arguments: { query: "TIKTOK_API_VERSION_202212" } },
    { seq: 6, tool: "repo.list", arguments: {} },
  ];
  assert.equal(
    expandToolCitations("Gọi cứng 202212 [tool #4]. Test chạy cả hai [tool #5, #6].", calls),
    "Gọi cứng 202212 `#4 code.read_file · app/merchants/tiktok/tiktok.go:493`. Test chạy cả hai `#5 code.search · TIKTOK_API_VERSION_202212` `#6 repo.list`.",
  );
  // A number that matches no call of the turn is left exactly as the model wrote it.
  assert.equal(expandToolCitations("xem [tool #9]", calls), "xem [tool #9]");
  assert.equal(expandToolCitations("không có trích dẫn", calls), "không có trích dẫn");
});
