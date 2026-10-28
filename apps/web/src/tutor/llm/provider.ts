export type LlmRole = "system" | "user" | "assistant";

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

/** Provider-neutral JSON Schema request for a single structured model response. */
export interface LlmStructuredOutputSchema {
  name: string;
  schema: Readonly<Record<string, unknown>>;
  strict?: boolean;
}

export interface LlmRequest {
  messages: LlmMessage[];
  temperature?: number;
  /** `true` retains generic JSON mode; a schema requests constrained structured output. */
  structuredOutput?: boolean | LlmStructuredOutputSchema;
  maxOutputTokens?: number;
  correlation?: LlmCorrelation;
}

/** Ties one request together across server and provider logs; carries no user content (#482). */
export interface LlmCorrelation {
  requestId: string;
  tenantRef: string;
}

export interface LlmUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costMicros: number;
}

export interface LlmResponse {
  text: string;
  model: string;
  usage: LlmUsage;
  /** Provider-neutral termination signal for diagnostics; never contains prompt or answer text. */
  finishReason?: string | null;
}

/**
 * Provider-neutral server boundary. A provider must expose a conservative maximum cost estimate
 * before execution so the caller can enforce a server-side session budget without provider
 * branches in the guardrail layer.
 */
export interface LlmProvider {
  readonly id: string;
  estimateMaximumCostMicros(request: LlmRequest): number;
  complete(request: LlmRequest): Promise<LlmResponse>;
}
