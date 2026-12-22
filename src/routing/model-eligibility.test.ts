import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog } from "../catalog/model-catalog.ts";
import { INSTALLED_MODEL_IDS } from "../fixtures/installed-models.ts";
import { INSTALLED_MODEL_INFO } from "../fixtures/installed-model-info.ts";
import { OWNER_BAN_LISTS, useOwnerBanLists } from "../fixtures/owner-ban-lists.ts";
import { eligibleRoutingModels } from "../init/setup.ts";
import type { ModelInfo } from "../models/model-info.ts";
import { resolveDelegationModel } from "../policy/model-resolution.ts";
import { authorizeRecipient, emptyAuthorization, grantOwnerApproval } from "../recipients/authorization.ts";
import { NO_BUDGET_CONSTRAINT } from "../recipients/authorized-delegation.ts";
import { loadClassifierChain } from "./tier-classifier.ts";
import { tierMapFromSettings } from "./tier-map.ts";
import { routeTier, type RouterEvidence } from "./tier-router.ts";

// Owner decision (bean pi-orchestrator-lhu0): a configured, installed model
// is eligible whatever its name. The subagent ban list is the only rule that
// excludes a model by name; there is no internal allow list. Every seam here
// uses its defaults, the way production calls it, so a hidden name policy at
// any layer turns these tests red.

const NOW = new Date("2026-10-23T12:00:00.000Z");

/** The owner's elevated and critical rung: a dotted version no internal list named. */
const SOL_61 = "openai-codex/gpt-6.1-sol";
/** A model family the package has never heard of. */
const NEW_CLAUDE = "anthropic/claude-mythos-1";
const OPUS = "anthropic/claude-opus-5";
const ASTRA = "openai-codex/gpt-6-astra"; // on the owner's ban list ("astra")

function installedLike(baseFullId: string, fullId: string): ModelInfo {
  const base = INSTALLED_MODEL_INFO.find((model) => model.fullId === baseFullId);
  assert.ok(base, `fixture has ${baseFullId}`);
  const slash = fullId.indexOf("/");
  return { ...base, provider: fullId.slice(0, slash), id: fullId.slice(slash + 1), fullId };
}

const INSTALLED: readonly ModelInfo[] = [
  ...INSTALLED_MODEL_INFO,
  installedLike("openai-codex/gpt-6-sol", SOL_61),
  installedLike(OPUS, NEW_CLAUDE),
];

function personal(tiers: Record<string, readonly string[]>, subagentBanList: readonly string[] = OWNER_BAN_LISTS.subagentBanList) {
  return { orchestrator: { subagentBanList, routing: { enabled: true, tiers: {
    mechanical: ["openai-codex/gpt-6-luna:low"],
    standard: ["openai-codex/gpt-6-luna:medium"],
    ...tiers,
  } } } };
}

function evidence(): RouterEvidence {
  let authorization = emptyAuthorization();
  for (const provider of ["anthropic", "openai-codex"]) {
    authorization = authorizeRecipient(authorization, provider, grantOwnerApproval({
      approvedBy: "owner (test fixture)",
      scope: "data-recipient",
      acknowledgement: `test approves ${provider}`,
      grantedAt: NOW.toISOString(),
    }));
  }
  return {
    providerUsage: {},
    catalog: buildCatalog({ modelIds: [...INSTALLED_MODEL_IDS], now: NOW }),
    estimatedPromptTokens: 20_000,
    allowance: NO_BUDGET_CONSTRAINT,
    authorization,
    banLists: OWNER_BAN_LISTS,
  };
}

useOwnerBanLists();

test("configured installed versioned and new-family models survive the tier map; banned and uninstalled rungs are dropped", () => {
  const map = tierMapFromSettings(personal({
    elevated: [`${SOL_61}:high`, `${ASTRA}:high`, `${OPUS}:high`],
    critical: [`${SOL_61}:xhigh`, `${NEW_CLAUDE}:high`, "openai-codex/gpt-9-ghost:high"],
  }), undefined, { installedModels: INSTALLED });
  assert.ok(map);

  assert.deepEqual(map.tiers.elevated.map((rung) => rung.model), [SOL_61, OPUS]);
  assert.deepEqual(map.tiers.critical.map((rung) => rung.model), [SOL_61, NEW_CLAUDE]);
  assert.deepEqual(map.drops, [
    { tier: "elevated", rung: `${ASTRA}:high`, origin: "personal", reason: "subagent ban list" },
    { tier: "critical", rung: "openai-codex/gpt-9-ghost:high", origin: "personal", reason: "not installed" },
  ]);
});

test("the owner's ban list can still exclude a configured versioned model", () => {
  const map = tierMapFromSettings(personal({
    elevated: [`${SOL_61}:high`, `${OPUS}:high`],
    critical: [`${OPUS}:xhigh`],
  }, ["6.1-sol"]), undefined, { installedModels: INSTALLED });
  assert.ok(map);

  assert.deepEqual(map.tiers.elevated.map((rung) => rung.model), [OPUS]);
  assert.deepEqual(map.drops, [{ tier: "elevated", rung: `${SOL_61}:high`, origin: "personal", reason: "subagent ban list" }]);
});

test("the tier router keeps a configured versioned rung and removes only the banned one", () => {
  const map = tierMapFromSettings(personal({
    elevated: [`${SOL_61}:high`, `${OPUS}:high`],
    critical: [`${NEW_CLAUDE}:high`],
  }), undefined, { installedModels: INSTALLED });
  assert.ok(map);

  const elevated = routeTier({ tier: "elevated", tierMap: map, evidence: evidence() });
  assert.equal(elevated.ok && elevated.rung.model, SOL_61);
  assert.deepEqual(elevated.removed, []);

  const critical = routeTier({ tier: "critical", tierMap: map, evidence: evidence() });
  assert.equal(critical.ok && critical.rung.model, NEW_CLAUDE);
  assert.deepEqual(critical.removed, []);

  const banned = routeTier({ tier: "elevated", tierMap: map, evidence: { ...evidence(), banLists: { subagentBanList: ["6.1-sol"], sessionBanList: [] } } });
  assert.equal(banned.ok && banned.rung.model, OPUS);
  assert.deepEqual(banned.removed.map((removal) => [removal.model, removal.reason]), [[SOL_61, "subagent ban list"]]);
});

test("delegation resolution accepts any named provider/model and refuses only the ban list", () => {
  for (const model of [`${SOL_61}:high`, `${NEW_CLAUDE}:medium`, "openai-codex/gpt-7"]) {
    const decision = resolveDelegationModel({ model, source: "explicit" });
    assert.equal(decision.ok, true, `${model}: ${decision.ok ? "" : decision.message}`);
  }
  const banned = resolveDelegationModel({ model: `${ASTRA}:high`, source: "explicit" });
  assert.equal(banned.ok, false);
  assert.match(banned.ok ? "" : banned.message, /subagent ban list entry 'astra'/);
});

test("a classifier rung on a versioned or new-family model loads; a banned one is refused", () => {
  const chain = loadClassifierChain({ model: `${SOL_61}:low`, timeoutMs: 1_000, fallback: [`${NEW_CLAUDE}:low`, `${ASTRA}:low`] });
  assert.deepEqual(chain.refusals.map((refusal) => refusal.rung), [`${ASTRA}:low`]);
});

test("the init picker offers every installed model except the auto model and the banned ones", () => {
  const eligible = eligibleRoutingModels(INSTALLED, OWNER_BAN_LISTS);
  const ids = eligible.models.map((model) => model.fullId);
  assert.ok(ids.includes(SOL_61));
  assert.ok(ids.includes(NEW_CLAUDE));
  assert.ok(!ids.includes(ASTRA));
  assert.deepEqual(eligible.skipped.filter((line) => !line.endsWith(": subagent ban list")), []);
});
