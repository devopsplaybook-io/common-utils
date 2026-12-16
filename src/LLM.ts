import axios, { AxiosInstance } from "axios";
import { sanitizeHttpError } from "./HttpError";
import { HttpRetry, HttpRetryOptions } from "./HttpRetry";

/**
 * A single chat message in OpenAI-compatible format.
 */
export interface LLMMessage {
  /** Message role, e.g. "system", "user", "assistant" */
  role: string;
  /** Message content */
  content: string;
}

/**
 * Minimal logger interface expected by the LLM client.
 * Matches the subset of the OTel logger used by devopsplaybook.io projects.
 */
export interface LLMLogger {
  info(message: string): void;
  warn?(message: string): void;
  error(message: string, err?: unknown): void;
}

/**
 * Configuration for {@link LLMClient}.
 */
export interface LLMClientConfig {
  /** API key used for Bearer authentication */
  apiKey: string;
  /** Chat completions endpoint URL (e.g., "https://api.deepseek.com/chat/completions") */
  apiUrl: string;
  /** Model name to use (e.g., "deepseek-chat") */
  model: string;
  /** Request timeout in milliseconds (defaults to 120000; `0` disables it) */
  timeoutMs?: number;
  /**
   * Optional bounded retry for network errors, HTTP 429 and 5xx responses.
   * Disabled by default: retrying a completion can duplicate work and
   * billing on non-idempotent providers.
   */
  retry?: HttpRetryOptions;
  /** Optional logger; falls back to console when omitted */
  logger?: LLMLogger;
}

/**
 * Per-request options for {@link LLMClient.request}.
 */
export interface LLMRequestOptions {
  /** Request JSON output (`response_format: json_object`). Defaults to false. */
  jsonMode?: boolean;
  /** Override the configured model for this call */
  model?: string;
  /**
   * Override the configured timeout for this call, in milliseconds.
   * Set `0` to disable the timeout entirely, for slow models or very large
   * completions that legitimately exceed the client-level timeout.
   * Non-finite or negative values are ignored and the client-level
   * `timeoutMs` applies, as when the option is omitted.
   */
  timeoutMs?: number;
}

/**
 * Token usage reported by the provider for a single completion call.
 */
export interface LLMUsage {
  /** Prompt (input) tokens, cached tokens included */
  promptTokens: number;
  /** Completion (output) tokens */
  completionTokens: number;
  /** Prompt tokens served from the provider cache (subset of promptTokens) */
  cachedTokens: number;
  /** Total tokens billed (prompt + completion) */
  totalTokens: number;
  /** Model that actually served the request (after any per-request override) */
  model: string;
}

/**
 * Normalized response from a chat completion call.
 */
export interface LLMResponse {
  /** Content of the first choice (empty string when the model returned none) */
  content: string;
  /** Total tokens used, as reported by the provider (0 when unavailable) */
  totalTokens: number;
  /**
   * Detailed usage when the provider reports one; undefined otherwise.
   * Callers doing cost metering should treat `usage === undefined` as
   * "unmetered" rather than guessing the token counts.
   */
  usage?: LLMUsage;
}

/**
 * A timeout is valid when it is a finite, non-negative number; `0` disables
 * the timeout.
 */
function isValidTimeoutMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Console fallback used when no logger is injected. */
const consoleLogger: LLMLogger = {
  info: (message: string) => console.log(message),
  warn: (message: string) => console.warn(message),
  error: (message: string, err?: unknown) => console.error(message, err),
};

/**
 * Client for OpenAI-compatible chat completions APIs (DeepSeek, Moonshot,
 * Ollama, etc.).
 *
 * The client follows the same fail-safe pattern as {@link NotificationsClient}:
 *
 * - It is disabled when `apiKey`, `apiUrl` or `model` is missing, so a
 *   partially configured parent application still starts.
 * - The integration status is logged exactly once, at construction time.
 * - Calling `request` on a disabled client throws, since an LLM call that
 *   silently returns nothing is rarely what the caller wants. Check
 *   `isEnabled()` before relying on the client.
 * - Provider errors are rethrown as `Error` with the provider message when
 *   available, so callers get actionable failure reasons.
 * - `retry` optionally retries transient failures (network errors, HTTP 429
 *   and 5xx) with exponential backoff; it is disabled by default.
 *
 * @example
 * ```ts
 * const llm = new LLMClient({
 *   apiKey: config.LLM_API_KEY,
 *   apiUrl: config.LLM_API_URL,
 *   model: config.LLM_MODEL,
 *   logger: OTelLogger().createModuleLogger("llm"),
 * });
 *
 * if (llm.isEnabled()) {
 *   const response = await llm.request([
 *     { role: "system", content: "You summarize text." },
 *     { role: "user", content: someText },
 *   ]);
 *   console.log(response.content, response.totalTokens);
 * }
 * ```
 */
export class LLMClient {
  private client: AxiosInstance | null = null;
  private readonly enabled: boolean;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly logger: LLMLogger;
  private readonly retry: HttpRetryOptions | undefined;

  constructor(config: LLMClientConfig) {
    this.enabled = !!(config.apiKey && config.apiUrl && config.model);
    this.model = config.model;
    // `timeoutMs: 0` is the documented way to disable the timeout; non-finite
    // or negative values fall back to the default like NotificationsClient.
    this.timeoutMs = isValidTimeoutMs(config.timeoutMs)
      ? config.timeoutMs
      : 120000;
    this.logger = config.logger || consoleLogger;
    this.retry = config.retry;

    if (this.enabled) {
      this.client = axios.create({
        baseURL: config.apiUrl,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        timeout: this.timeoutMs,
      });
      this.logger.info(`LLM integration enabled (model: ${this.model})`);
    } else {
      this.logger.info(
        "LLM integration disabled (apiKey, apiUrl or model not set)",
      );
    }
  }

  /**
   * Check whether the client is properly configured.
   */
  public isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Send a chat completion request.
   *
   * @param messages  The chat messages to send.
   * @param options   Optional per-request overrides (JSON mode, model,
   *                  timeout). `timeoutMs: 0` disables the request timeout.
   * @returns The first choice content and total token usage.
   * @throws When the client is disabled, the provider returns an error, or
   *         the response has no choices.
   */
  public async request(
    messages: LLMMessage[],
    options?: LLMRequestOptions,
  ): Promise<LLMResponse> {
    if (!this.enabled || !this.client) {
      throw new Error(
        "LLM integration disabled (apiKey, apiUrl or model not set)",
      );
    }

    const model = options?.model || this.model;
    const body: Record<string, any> = {
      model,
      messages,
      stream: false,
    };
    if (options?.jsonMode) {
      body.response_format = { type: "json_object" };
    }

    const requestTimeoutMs = isValidTimeoutMs(options?.timeoutMs)
      ? options.timeoutMs
      : undefined;

    try {
      const response = await HttpRetry(
        () =>
          requestTimeoutMs !== undefined
            ? this.client!.post("", body, { timeout: requestTimeoutMs })
            : this.client!.post("", body),
        this.retry,
        (attempt, delayMs, error) => {
          const status = (error as { response?: { status?: number } })
            .response?.status;
          this.logger.warn?.(
            `LLMClient: attempt ${attempt} failed${
              status ? ` (HTTP ${status})` : ""
            }; retrying in ${delayMs} ms`,
          );
        },
      );
      const choice = response.data?.choices?.[0];
      if (!choice) {
        throw new Error("LLM response has no choices");
      }
      const providerUsage = response.data?.usage;
      const usage: LLMUsage | undefined = providerUsage
        ? {
            promptTokens: providerUsage.prompt_tokens ?? 0,
            completionTokens: providerUsage.completion_tokens ?? 0,
            cachedTokens: providerUsage.prompt_tokens_details?.cached_tokens ?? 0,
            totalTokens: providerUsage.total_tokens ?? 0,
            model,
          }
        : undefined;
      return {
        content: choice.message?.content || "",
        totalTokens: providerUsage?.total_tokens || 0,
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      const message = this.extractErrorMessage(err);
      const sanitized = sanitizeHttpError(err);
      // Never hand the raw AxiosError to the logger or use it as the thrown
      // cause: its `config.headers.Authorization` carries the bearer API key.
      this.logger.error(`LLMClient: request failed (${message})`, sanitized);
      throw new Error(message, { cause: sanitized });
    }
  }

  /**
   * Extract a readable error message, preferring the provider's error
   * payload when the failure comes from an HTTP response.
   */
  private extractErrorMessage(err: unknown): string {
    if (axios.isAxiosError(err)) {
      const providerMessage = (err.response?.data as any)?.error?.message;
      if (providerMessage) {
        return providerMessage;
      }
    }
    return err instanceof Error ? err.message : String(err);
  }
}
