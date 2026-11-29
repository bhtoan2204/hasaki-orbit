import { test } from "node:test";
import assert from "node:assert/strict";
import { trustedProductionReturn } from "../web/src/pages/prodErrors/routes.ts";

test("incident return navigation only accepts trusted production paths", () => {
  for (const value of [
    null,
    "https://evil.test",
    "//evil.test",
    "/prod-errors/../account",
    "/prod-errors\\evil",
    "/insights/quality",
    "/prod-errors#//evil",
  ]) {
    assert.equal(trustedProductionReturn(value), "/prod-errors/incidents");
  }
  assert.equal(
    trustedProductionReturn("/prod-errors/service?service=oms&from=2026-11-01"),
    "/prod-errors/service?service=oms&from=2026-11-01",
  );
  // The former /insights/health address is not a production destination any more.
  assert.equal(
    trustedProductionReturn("/insights/health?view=service&service=oms"),
    "/prod-errors/incidents",
  );
});
