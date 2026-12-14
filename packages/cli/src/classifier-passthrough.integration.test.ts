// HTTP-level integration test for classifier passthrough. Drives the REAL proxy
// server over loopback and stubs the outbound `fetch` so NativeHandler's call to
// api.anthropic.com is intercepted — no real network, no credentials. Validates
// the routing short-circuit end to end: reroute to native, model rewrite,
// `thinking` preservation, and verbatim forwarding of the system array (incl.
// the billing block) and the inbound OAuth header.
//
// The stub REJECTS payloads the real API rejects (see anthropicStubResponse).
// A stub that answered 200 to everything would stay green while claudish sent
// bodies Anthropic 400s — which is precisely how the `thinking`-deletion bug
// survived: the old fixture asserted the field was gone and nothing checked
// what that meant on the wire.

import { afterEach, describe, expect, test } from "bun:test";
import type { SlimModelEntry } from "./providers/all-models-cache.js";
import { _resetCatalogClient, _setCatalogEntriesForTest } from "./providers/catalog-client.js";
import { createProxyServer } from "./proxy-server.js";

const realFetch = globalThis.fetch.bind(globalThis);

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Stand-in for api.anthropic.com's request validation on the 5-family models
 * this passthrough rewrites onto. Only the rules that bite here are modelled:
 *   - `thinking: {type:"enabled", budget_tokens}` was removed → 400
 *   - non-default `temperature` / `top_p` / `top_k` → 400
 * Everything else gets the canned allow-verdict a classifier call would return.
 */
function anthropicStubResponse(body: Record<string, unknown>): Response {
  const reject = (message: string) =>
    new Response(
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      }
    );

  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  if (thinking?.type === "enabled" || thinking?.budget_tokens !== undefined) {
    return reject("thinking.budget_tokens is not supported on this model");
  }
  for (const p of ["temperature", "top_p", "top_k"]) {
    if (body[p] !== undefined) return reject(`${p} is not supported on this model`);
  }

  return new Response(
    JSON.stringify({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "allow" }],
      stop_reason: "end_turn",
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

/** Replace global fetch: capture + canned-answer api.anthropic.com, neutralize everything else. */
function stubFetch(): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    if (url.includes("api.anthropic.com")) {
      const headers: Record<string, string> = {};
      const h = (init?.headers ?? {}) as Record<string, string>;
      for (const k of Object.keys(h)) headers[k.toLowerCase()] = h[k];
      const body = JSON.parse(init?.body as string);
      calls.push({ url, headers, body });
      return anthropicStubResponse(body);
    }
    // Neutralize background warmers (pricing / recommended / catalog) and anything else.
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

/**
 * Shape of a real auto-mode classifier request, from a live capture at Claude
 * Code 2.1.226: non-streaming, tool-less, `max_tokens: 64`, thinking explicitly
 * DISABLED, no sampling params, and a multi-block system array whose first
 * block is the billing header. Content is redacted; only structure matters here.
 *
 * Note the arriving model is already `claude-sonnet-5` — the classifier stopped
 * carrying the session model id. It is still misrouted without the passthrough,
 * because a bare Claude id is resolved by ROLE to whatever that tier maps to.
 */
const CLASSIFIER_BODY = {
  model: "claude-sonnet-5",
  thinking: { type: "disabled" },
  max_tokens: 64,
  system: [
    { type: "text", text: "x-anthropic-billing-header: opaque-billing-token" },
    {
      type: "text",
      text: "You are a security monitor for autonomous AI coding agents. Decide whether the tool call is safe.",
    },
    { type: "text", text: "\n\n## Session Context\n\n[…redacted…]" },
  ],
  messages: [{ role: "user", content: "[…redacted…]" }],
};

function sonnet(modelId: string, releaseDate: string): SlimModelEntry {
  return { modelId, aliases: [], releaseDate };
}

describe("classifier passthrough (HTTP)", () => {
  let proxy: Awaited<ReturnType<typeof createProxyServer>> | null = null;

  afterEach(async () => {
    globalThis.fetch = realFetch;
    _resetCatalogClient();
    if (proxy) await proxy.shutdown();
    proxy = null;
  });

  test("reroutes classifier → native: rewrites model, preserves thinking + system + OAuth", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model: "claude-sonnet-5" },
    });

    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-oauth-token",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(CLASSIFIER_BODY),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    const fwd = calls[0];
    expect(fwd.url).toContain("api.anthropic.com/v1/messages");
    // Model rewritten to the configured classifier model.
    expect(fwd.body.model).toBe("claude-sonnet-5");
    // thinking PRESERVED as sent. Deleting it would omit the field, and an
    // omitted `thinking` makes Claude 5 models run adaptive thinking — which
    // with max_tokens:64 would consume the budget and truncate the verdict.
    expect(fwd.body.thinking).toEqual({ type: "disabled" });
    // No sampling params reach the model (they are rejected on 5-family models).
    expect(fwd.body.temperature).toBeUndefined();
    // system array forwarded VERBATIM, including the x-anthropic-billing-header block.
    expect(fwd.body.system).toEqual(CLASSIFIER_BODY.system);
    // Inbound Claude Max OAuth + anthropic-beta forwarded to Anthropic.
    expect(fwd.headers.authorization).toBe("Bearer test-oauth-token");
    expect(fwd.headers["anthropic-beta"]).toContain("claude-code-20250219");
  });

  test("does NOT rewrite a non-classifier request (model + thinking preserved)", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model: "claude-sonnet-5" },
    });

    // Main-loop shape from the same capture: adaptive thinking, streaming-sized
    // budget. `enabled`+budget_tokens would be rejected by the stub, correctly —
    // Claude Code does not send that shape to a 5-family model.
    const normalBody = {
      model: "claude-opus-4-8",
      thinking: { type: "adaptive" },
      system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64000,
    };
    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
      body: JSON.stringify(normalBody),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1); // claude-opus-4-8 is itself native → still hits Anthropic...
    expect(calls[0].body.model).toBe("claude-opus-4-8"); // ...but NOT rewritten
    expect(calls[0].body.thinking).toEqual(normalBody.thinking); // and thinking preserved
  });

  test("opt-in off: classifier-shaped request is NOT rewritten", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: false, model: "claude-sonnet-5" },
    });

    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
      body: JSON.stringify(CLASSIFIER_BODY),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    // Compared against the fixture rather than a literal: the point is "byte-for-byte
    // what the client sent", which stays true when the captured shape drifts again.
    expect(calls[0].body.model).toBe(CLASSIFIER_BODY.model); // untouched — gate is off
    expect(calls[0].body.thinking).toEqual(CLASSIFIER_BODY.thinking); // untouched
  });

  /** A proxy with the passthrough on; `model` is the one the user named, if any. */
  async function startProxy(model?: string) {
    const started = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model },
    });
    proxy = started;
    // The catalog tests below need a request that names no native Claude model;
    // one that does is kept as sent (see the test after this helper).
    return (body: unknown = { ...CLASSIFIER_BODY, model: "sonnet" }) =>
      realFetch(`${started.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
        body: JSON.stringify(body),
      });
  }

  test("no named model: the native Claude model Claude Code asked for is kept", async () => {
    // Claude Code shapes the request for its own model (`thinking: disabled`,
    // which claude-sonnet-5-5 rejects), so a newer catalog Sonnet must not replace it.
    const calls = stubFetch();
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5-5", "2026-09-28")]);
    const post = await startProxy();

    expect((await post(CLASSIFIER_BODY)).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual([CLASSIFIER_BODY.model]);
    expect(calls[0].body.thinking).toEqual({ type: "disabled" });
  });

  test("no named model: sends the newest Sonnet, never an opt-in id", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([
      sonnet("claude-sonnet-5", "2026-06-30"),
      sonnet("claude-sonnet-5-5", "2026-09-28"),
      sonnet("claude-sonnet-6-contributor", "2027-01-01"),
      sonnet("claude-opus-6", "2027-01-01"),
    ]);
    const post = await startProxy();

    const res = await post();
    expect(res.status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5-5"]);
    // Preserved, not stripped: deleting it turns adaptive thinking on.
    expect(calls[0].body.thinking).toEqual({ type: "disabled" });
  });

  test("no named model: follows a catalog replaced between two requests", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5", "2026-06-30")]);
    const post = await startProxy();

    expect((await post()).status).toBe(200);
    _setCatalogEntriesForTest([
      sonnet("claude-sonnet-5", "2026-06-30"),
      sonnet("claude-sonnet-5-5", "2026-09-28"),
    ]);
    expect((await post()).status).toBe(200);

    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5", "claude-sonnet-5-5"]);
  });

  test("no named model and no catalog: 400 naming both settings, nothing sent upstream", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy();

    const res = await post();
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("--classifier-model");
    expect(body.error.message).toContain("CLAUDISH_CLASSIFIER_MODEL");
    expect(calls).toEqual([]);

    // Once a catalog exists the same proxy serves the next request.
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5-5", "2026-09-28")]);
    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5-5"]);
  });

  test("no catalog: a request that is not the classifier is unaffected", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy();

    const res = await post({ ...CLASSIFIER_BODY, system: "You are Claude Code." });
    expect(res.status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual([CLASSIFIER_BODY.model]);
  });

  test("a named model is sent unchanged with no catalog", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy("claude-haiku-4-5");

    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-haiku-4-5"]);
  });

  test("a named model wins over a newer Sonnet in the catalog", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5-5", "2026-09-28")]);
    const post = await startProxy("claude-haiku-4-5");

    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-haiku-4-5"]);
  });
});
