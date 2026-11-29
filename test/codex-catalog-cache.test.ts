import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexCapabilities,
  lookupCodexModelEfforts,
  resetCapabilitiesCache,
} from "../src/agent/providers/codex/capabilities.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-codex.mjs");

function catalog(efforts: string[]) {
  return JSON.stringify({
    models: [
      {
        slug: "gpt-test",
        supported_reasoning_levels: efforts.map((effort) => ({ effort })),
        default_reasoning_level: efforts[0],
      },
    ],
  });
}

let previousBin: string | undefined;
let previousCatalogFile: string | undefined;
let catalogPath: string;

before(() => {
  previousBin = process.env.CODEX_BIN;
  previousCatalogFile = process.env.FAKE_CODEX_CATALOG_FILE;
  process.env.CODEX_BIN = FAKE;
  catalogPath = join(mkdtempSync(join(tmpdir(), "fake-codex-catalog-")), "models.json");
  process.env.FAKE_CODEX_CATALOG_FILE = catalogPath;
  resetCapabilitiesCache();
});

after(() => {
  resetCapabilitiesCache();
  if (previousBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = previousBin;
  if (previousCatalogFile === undefined) delete process.env.FAKE_CODEX_CATALOG_FILE;
  else process.env.FAKE_CODEX_CATALOG_FILE = previousCatalogFile;
});

test("codexCapabilities(force) refreshes model catalog; lookupCodexModelEfforts keeps cache within TTL", async () => {
  writeFileSync(catalogPath, catalog(["low", "high"]));
  resetCapabilitiesCache();

  const first = await codexCapabilities(true, { model: "gpt-test", effort: "low" });
  assert.equal(first.ok, true);
  assert.deepEqual(first.models?.find((m) => m.slug === "gpt-test")?.efforts, ["low", "high"]);

  writeFileSync(catalogPath, catalog(["low", "medium", "high"]));

  // Force refresh must see the new catalog (regression: modelCatalogCache ignored force).
  const refreshed = await codexCapabilities(true, { model: "gpt-test", effort: "medium" });
  assert.equal(refreshed.ok, true);
  assert.deepEqual(refreshed.models?.find((m) => m.slug === "gpt-test")?.efforts, [
    "low",
    "medium",
    "high",
  ]);

  // Claim-time lookup must keep using the cached catalog (no force).
  writeFileSync(catalogPath, catalog(["low"]));
  const cached = await lookupCodexModelEfforts("gpt-test");
  assert.deepEqual(cached, ["low", "medium", "high"]);
});
