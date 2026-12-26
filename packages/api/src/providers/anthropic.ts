import {
  type Fetch,
  type LlmProvider,
  ProviderError,
  postModel,
  type UsageSink,
} from "./types.js";

export interface AnthropicOptions {
  apiKey: string;
  /** Defaults to a Haiku-class model: cheap and fast enough for extraction. */
  model?: string;
  baseUrl?: string;
  fetch?: Fetch;
  onUsage?: UsageSink;
}

/**
 * Replies allowed to be longer than this are streamed. Node's fetch gives up
 * after 5 minutes without response headers, and an unstreamed reply sends none
 * until it is finished.
 */
const STREAM_ABOVE_TOKENS = 16_000;

interface AnthropicMessage {
  content?: { type: string; text?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number };
  stop_reason?: string | null;
}

/** The parts of a stream event that `readStream` uses. */
interface StreamEvent {
  type: string;
  message?: AnthropicMessage;
  delta?: { type?: string; text?: string; stop_reason?: string | null };
  usage?: { output_tokens?: number };
  error?: { message?: string };
}

/**
 * Collects a streamed reply into the message an unstreamed call returns. If the
 * stream breaks or is aborted, `failure` says why and the usage reported so far is kept, so
 * the call is still counted.
 */
async function readStream(
  res: Response,
): Promise<AnthropicMessage & { failure?: unknown }> {
  let text = "";
  let usage: AnthropicMessage["usage"];
  let stopReason: string | null | undefined;
  let done = false;
  const take = (e: StreamEvent) => {
    if (e.type === "message_start") usage = e.message?.usage;
    if (e.delta?.type === "text_delta") text += e.delta.text ?? "";
    if (e.type === "message_delta") {
      stopReason = e.delta?.stop_reason;
      usage = { ...usage, output_tokens: e.usage?.output_tokens };
    }
    if (e.type === "message_stop") done = true;
    if (e.type === "error")
      throw new ProviderError("anthropic", e.error?.message ?? "stream error");
  };
  let failure: unknown;
  try {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of res.body ?? []) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) take(JSON.parse(line.slice(5)));
      }
      // The connection may stay open after the reply is complete.
      if (done) break;
    }
    if (!done)
      failure = new ProviderError("anthropic", "the reply stopped midway");
  } catch (err) {
    failure = err;
  }
  return {
    content: [{ type: "text", text }],
    usage,
    stop_reason: stopReason,
    failure,
  };
}

export function anthropicLlm(opts: AnthropicOptions): LlmProvider {
  const model = opts.model ?? "claude-haiku-5-5";
  const fetchFn = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "https://api.anthropic.com";
  return {
    model,
    provider: "anthropic",
    async complete({ system, prompt, maxTokens = 1024, signal, onCutOff }) {
      const stream = maxTokens > STREAM_ABOVE_TOKENS;
      const json = await postModel<AnthropicMessage & { failure?: unknown }>(
        opts.onUsage,
        { kind: "completion", provider: "anthropic", model },
        (j) => ({
          inputTokens: j.usage?.input_tokens,
          outputTokens: j.usage?.output_tokens,
        }),
        `${baseUrl}/v1/messages`,
        fetchFn,
        { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
        {
          model,
          max_tokens: maxTokens,
          ...(stream ? { stream } : {}),
          ...(system ? { system } : {}),
          messages: [{ role: "user", content: prompt }],
        },
        signal,
        stream ? readStream : undefined,
      );
      if (json.failure) throw json.failure;
      const text = json.content
        ?.filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      if (text === undefined)
        throw new ProviderError("anthropic", "unexpected messages response");
      if (
        json.stop_reason === "max_tokens" ||
        json.stop_reason === "model_context_window_exceeded"
      )
        onCutOff?.();
      return text;
    },
  };
}
