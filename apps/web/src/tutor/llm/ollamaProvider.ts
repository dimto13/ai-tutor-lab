import type { LlmProvider, LlmRequest, LlmResponse, LlmStructuredOutputSchema } from "./provider";
import type { LlmProviderConfig } from "./config";

type FetchLike = typeof fetch;

interface OpenAiChatCompletionResponse {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function responseFormat(structuredOutput: LlmRequest["structuredOutput"]): unknown {
  if (structuredOutput === true) return { type: "json_object" };
  if (!structuredOutput) return undefined;
  const definition = structuredOutput as LlmStructuredOutputSchema;
  return {
    type: "json_schema",
    json_schema: {
      name: definition.name,
      strict: definition.strict ?? true,
      schema: definition.schema,
    },
  };
}

export class OllamaProvider implements LlmProvider {
  readonly id = "ollama";
  private readonly config: LlmProviderConfig;
  private readonly fetchImpl: FetchLike;

  constructor(config: LlmProviderConfig, fetchImpl: FetchLike = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  estimateMaximumCostMicros(_request: LlmRequest): number {
    // Operator subscription accounting has no configured per-token tariff here.
    // Zero is a budget estimate, not a claim that cloud inference is free.
    return 0;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const response = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.config.apiKey}`,
        ...(request.correlation
          ? {
              "x-trainlabs-request-id": request.correlation.requestId,
              "x-trainlabs-tenant-ref": request.correlation.tenantRef,
            }
          : {}),
      },
      body: JSON.stringify({
        model: this.config.model,
        messages: request.messages,
        temperature: request.temperature ?? 0,
        ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
        ...(request.structuredOutput
          ? { response_format: responseFormat(request.structuredOutput) }
          : {}),
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`LLM provider request failed (${response.status}): ${body}`);
    }

    const payload = (await response.json()) as OpenAiChatCompletionResponse;
    const choice = payload.choices?.[0];
    const text = choice?.message?.content;
    if (
      !choice?.message ||
      !("content" in choice.message) ||
      (text !== null && typeof text !== "string")
    ) {
      throw new Error("LLM provider returned no message content");
    }

    return {
      // An empty/null content after a token limit is a model result, not a missing HTTP response.
      // The Tutor's strict parser rejects it while retaining model/usage/finish diagnostics.
      text: text ?? "",
      model: payload.model || this.config.model,
      usage: {
        inputTokens: tokenCount(payload.usage?.prompt_tokens),
        outputTokens: tokenCount(payload.usage?.completion_tokens),
        costMicros: 0,
      },
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    };
  }
}
