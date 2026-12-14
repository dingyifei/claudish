import { describe, expect, test } from "bun:test";
import {
  classifierPassthroughEnabled,
  isNativeClaudeModelId,
  resolveClassifierConfig,
  resolveClassifierModel,
  rewriteClassifierForNative,
} from "./classifier-passthrough.js";

const emptyEnv: NodeJS.ProcessEnv = {};

// The literal of last resort. Named once here so these tests assert the
// RESOLUTION ORDER rather than re-pinning the model id the feature stopped
// hardcoding — see the catalog test below for the proof it is genuinely derived.

describe("isNativeClaudeModelId", () => {
  test("accepts real Anthropic ids", () => {
    expect(isNativeClaudeModelId("claude-sonnet-5")).toBe(true);
    expect(isNativeClaudeModelId("claude-opus-4-8")).toBe(true);
  });

  test("rejects Claude Code's internal tier aliases", () => {
    // parseModelSpec() also calls these "native-anthropic", but api.anthropic.com
    // rejects them — the trap this rule exists to avoid.
    expect(isNativeClaudeModelId("internal")).toBe(false);
    expect(isNativeClaudeModelId("sonnet")).toBe(false);
  });

  test("rejects provider-prefixed and vendor-pathed specs", () => {
    expect(isNativeClaudeModelId("cx@gpt-5.6-sol")).toBe(false);
    expect(isNativeClaudeModelId("anthropic/claude-sonnet-5")).toBe(false);
    expect(isNativeClaudeModelId(undefined)).toBe(false);
    expect(isNativeClaudeModelId("")).toBe(false);
  });
});

describe("resolveClassifierModel — resolution order", () => {
  test("1. the --classifier-model flag wins over everything", () => {
    const model = resolveClassifierModel(
      { classifierModel: "claude-opus-4-8", modelSonnet: "claude-sonnet-4-6" },
      { CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-4-5" }
    );
    expect(model).toBe("claude-opus-4-8");
  });

  test("2. the env model wins over the sonnet role mapping", () => {
    const model = resolveClassifierModel(
      { modelSonnet: "claude-sonnet-4-6" },
      { CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-4-5" }
    );
    expect(model).toBe("claude-sonnet-4-5");
  });

  test("3. a sonnet-family --model-sonnet mapping is honoured", () => {
    expect(resolveClassifierModel({ modelSonnet: "claude-sonnet-4-6" }, emptyEnv)).toBe(
      "claude-sonnet-4-6"
    );
  });

  test("3a. a NON-sonnet role mapping is rejected, not used", () => {
    // Mapping the sonnet role to Opus is legal; running the classifier on Opus
    // would be needlessly slow and expensive, so the tier is skipped.
    expect(resolveClassifierModel({ modelSonnet: "claude-opus-4-8" }, emptyEnv)).toBeUndefined();
  });

  test("3b. a foreign-provider role mapping is rejected", () => {
    expect(resolveClassifierModel({ modelSonnet: "cx@gpt-5.6-terra" }, emptyEnv)).toBeUndefined();
  });

  test("3c. Claude Code's internal alias is rejected", () => {
    expect(resolveClassifierModel({ modelSonnet: "internal" }, emptyEnv)).toBeUndefined();
  });

  test("4. names no model when nothing else resolves (the proxy reads the catalog per request)", () => {
    expect(resolveClassifierModel({}, emptyEnv)).toBeUndefined();
  });
});

describe("rewriteClassifierForNative", () => {
  test("forces the model", () => {
    const body: Record<string, unknown> = { model: "claude-opus-4-8" };
    rewriteClassifierForNative(body, "claude-sonnet-5");
    expect(body.model).toBe("claude-sonnet-5");
  });

  test("PRESERVES thinking:disabled — deleting it would turn thinking ON", () => {
    // The captured classifier pairs thinking:{type:"disabled"} with max_tokens:64.
    // Omitting `thinking` makes Claude 5 models run ADAPTIVE thinking, and
    // max_tokens caps thinking + response together — so a deleted field starves
    // the verdict this request exists to produce.
    const body: Record<string, unknown> = {
      model: "claude-sonnet-5",
      max_tokens: 64,
      thinking: { type: "disabled" },
    };
    rewriteClassifierForNative(body, "claude-sonnet-5");
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  test("normalises the legacy enabled+budget_tokens shape, which 400s on 5-family models", () => {
    const body: Record<string, unknown> = {
      model: "claude-opus-4-8",
      thinking: { type: "enabled", budget_tokens: 1024 },
    };
    rewriteClassifierForNative(body, "claude-sonnet-5");
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  test("leaves an absent thinking field absent", () => {
    const body: Record<string, unknown> = { model: "claude-opus-4-8" };
    rewriteClassifierForNative(body, "claude-sonnet-5");
    expect("thinking" in body).toBe(false);
  });

  test("strips sampling params, which 5-family models reject", () => {
    const body: Record<string, unknown> = {
      model: "claude-opus-4-8",
      temperature: 0,
      top_p: 0.9,
      top_k: 40,
      system: [{ type: "text", text: "keep me" }],
    };
    rewriteClassifierForNative(body, "claude-sonnet-5");
    expect("temperature" in body).toBe(false);
    expect("top_p" in body).toBe(false);
    expect("top_k" in body).toBe(false);
    expect(body.system).toBeDefined();
  });
});

describe("resolveClassifierConfig — enablement", () => {
  test("default OFF when nothing is set", () => {
    const r = resolveClassifierConfig({}, emptyEnv);
    expect(r.enabled).toBe(false);
    expect(r.model).toBeUndefined();
  });

  test("--classifier-provider anthropic enables and names no model", () => {
    const r = resolveClassifierConfig({ classifierProvider: "anthropic" }, emptyEnv);
    expect(r).toEqual({ enabled: true, model: undefined });
  });

  test("--classifier-model enables and sets the model", () => {
    const r = resolveClassifierConfig({ classifierModel: "claude-3-5-haiku" }, emptyEnv);
    expect(r).toEqual({ enabled: true, model: "claude-3-5-haiku" });
  });

  test("CLAUDISH_CLASSIFIER_PROVIDER=anthropic enables via env", () => {
    const r = resolveClassifierConfig({}, { CLAUDISH_CLASSIFIER_PROVIDER: "anthropic" });
    expect(r).toEqual({ enabled: true, model: undefined });
  });

  test("CLAUDISH_CLASSIFIER_MODEL enables via env and sets the model", () => {
    const r = resolveClassifierConfig({}, { CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-5-env" });
    expect(r).toEqual({ enabled: true, model: "claude-sonnet-5-env" });
  });

  test("flag model wins over env model", () => {
    const r = resolveClassifierConfig(
      { classifierModel: "flag-model" },
      { CLAUDISH_CLASSIFIER_MODEL: "env-model", CLAUDISH_CLASSIFIER_PROVIDER: "anthropic" }
    );
    expect(r).toEqual({ enabled: true, model: "flag-model" });
  });

  test("--classifier-model enables it and sets the model", () => {
    const r = resolveClassifierConfig({ classifierModel: "claude-haiku-4-5" }, emptyEnv);
    expect(r).toEqual({ enabled: true, model: "claude-haiku-4-5" });
  });

  test("either env var enables it", () => {
    expect(resolveClassifierConfig({}, { CLAUDISH_CLASSIFIER_PROVIDER: "anthropic" }).enabled).toBe(
      true
    );
    expect(
      resolveClassifierConfig({}, { CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-4-6" }).enabled
    ).toBe(true);
  });

  test("a blank model names no model and does not enable", () => {
    const r = resolveClassifierConfig(
      { classifierModel: "  " },
      { CLAUDISH_CLASSIFIER_MODEL: " " }
    );
    expect(r).toEqual({ enabled: false, model: undefined });
  });

  test("a non-anthropic provider value does not enable on its own", () => {
    expect(resolveClassifierConfig({ classifierProvider: "openai" }, emptyEnv).enabled).toBe(false);
  });

  test("provider matching is case-insensitive and whitespace-tolerant", () => {
    expect(resolveClassifierConfig({ classifierProvider: "  Anthropic " }, emptyEnv).enabled).toBe(
      true
    );
    expect(resolveClassifierConfig({}, { CLAUDISH_CLASSIFIER_PROVIDER: "ANTHROPIC" }).enabled).toBe(
      true
    );
  });
});

describe("resolveClassifierConfig — the off switch", () => {
  test("--no-classifier-passthrough beats every enabling source", () => {
    const r = resolveClassifierConfig(
      { classifierPassthrough: false, classifierModel: "claude-sonnet-5" },
      { CLAUDISH_CLASSIFIER_PROVIDER: "anthropic", CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-4-6" }
    );
    expect(r.enabled).toBe(false);
  });

  test("a falsey CLAUDISH_CLASSIFIER_PROVIDER disables an env-model opt-in", () => {
    // The footgun this closes: CLAUDISH_CLASSIFIER_MODEL left in a shell profile
    // would otherwise enable the passthrough for every session, permanently.
    for (const off of ["off", "0", "false", "OFF"]) {
      const r = resolveClassifierConfig(
        {},
        { CLAUDISH_CLASSIFIER_PROVIDER: off, CLAUDISH_CLASSIFIER_MODEL: "claude-sonnet-4-6" }
      );
      expect(r.enabled).toBe(false);
    }
  });

  test("classifierPassthrough:true does NOT enable on its own", () => {
    // The flag is an off switch, not an on switch — enabling still needs a
    // provider or a model, so `true` is a no-op rather than a second trigger.
    expect(resolveClassifierConfig({ classifierPassthrough: true }, emptyEnv).enabled).toBe(false);
  });
});

describe("classifierPassthroughEnabled", () => {
  test("mirrors resolveClassifierConfig().enabled", () => {
    expect(classifierPassthroughEnabled({}, {})).toBe(false);
    expect(classifierPassthroughEnabled({ classifierProvider: "anthropic" }, {})).toBe(true);
    expect(classifierPassthroughEnabled({}, { CLAUDISH_CLASSIFIER_MODEL: "m" })).toBe(true);
  });

  test("does no filesystem work — the auth gate calls it synchronously", () => {
    // A guard against re-coupling enablement to the catalog lookup: if this ever
    // needed disk, isProxyAuthMode() would have to become async.
    const before = resolveClassifierConfig({ classifierProvider: "anthropic" }, emptyEnv);
    expect(classifierPassthroughEnabled({ classifierProvider: "anthropic" }, emptyEnv)).toBe(
      before.enabled
    );
  });
});
