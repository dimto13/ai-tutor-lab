import assert from "node:assert/strict";
import test from "node:test";
import { loadLlmProviderConfig } from "../src/tutor/llm/config.ts";
import { OllamaProvider } from "../src/tutor/llm/ollamaProvider.ts";

function capturingProvider(captured: Array<Record<string, unknown>>): OllamaProvider {
  const mockFetch: typeof fetch = async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        model: "gemma4:e4b",
        choices: [{ message: { content: '{"answer":"ok"}' } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return new OllamaProvider(loadLlmProviderConfig({ LLM_MODEL: "gemma4:e4b" }), mockFetch);
}

test("sends an exact JSON Schema envelope for constrained structured output", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const provider = capturingProvider(requests);
  const schema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  } as const;

  await provider.complete({
    messages: [{ role: "user", content: "Antworte strukturiert." }],
    structuredOutput: { name: "answer", strict: true, schema },
  });

  assert.deepEqual(requests[0]?.["response_format"], {
    type: "json_schema",
    json_schema: { name: "answer", strict: true, schema },
  });
});

test("retains generic JSON mode for callers without a field schema", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const provider = capturingProvider(requests);

  await provider.complete({
    messages: [{ role: "user", content: "Antworte als JSON." }],
    structuredOutput: true,
  });

  assert.deepEqual(requests[0]?.["response_format"], { type: "json_object" });
});

test("retains diagnostics for empty visible content so the Tutor can fail closed", async () => {
  const provider = new OllamaProvider(
    loadLlmProviderConfig({}),
    async () =>
      new Response(
        JSON.stringify({
          model: "gemma4:e4b",
          choices: [{ finish_reason: "length", message: { content: "" } }],
          usage: { completion_tokens: 500 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  const response = await provider.complete({ messages: [{ role: "user", content: "Hallo" }] });
  assert.equal(response.text, "");
  assert.equal(response.model, "gemma4:e4b");
  assert.equal(response.usage.outputTokens, 500);
  assert.equal(response.finishReason, "length");
});
