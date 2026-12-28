export interface EmbeddingProvider {
  /** Recorded on each memory, so a model change means a re-embed. */
  readonly model: string;
  readonly dimensions: number;
  /** Search similarity floor tuned for this model. Cosine scores differ a lot between models. */
  readonly minSimilarity?: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface CompleteRequest {
  system?: string;
  prompt: string;
  maxTokens?: number;
  /** Aborts the call, for a caller with a deadline. */
  signal?: AbortSignal;
  /** Called when the reply stopped at a token limit instead of finishing. */
  onCutOff?: () => void;
}

export interface LlmProvider {
  readonly model: string;
  /** Who serves the model, for pricing a call before it is made. */
  readonly provider?: ModelUsage["provider"];
  complete(req: CompleteRequest): Promise<string>;
}

/**
 * Room for a reply of at most a few hundred words. The model's thinking counts
 * towards it and takes most of it: replies this short have used over 3,000 tokens.
 */
export const SHORT_REPLY_TOKENS = 8000;

/** The model answered, and was paid for it, but the answer can't be used. */
export class UnusableReply extends Error {
  override name = "UnusableReply";
}

/**
 * Asks for a short reply. Throws `UnusableReply` when it was cut off, which can
 * leave no text at all and must not be taken for an answer.
 */
export async function completeShort(
  llm: LlmProvider,
  req: Omit<CompleteRequest, "maxTokens" | "onCutOff">,
): Promise<string> {
  let cutOff = false;
  const reply = await llm.complete({
    ...req,
    maxTokens: SHORT_REPLY_TOKENS,
    onCutOff: () => {
      cutOff = true;
    },
  });
  if (cutOff)
    throw new UnusableReply(
      `the model's reply was cut off before it finished (limit ${SHORT_REPLY_TOKENS} tokens)`,
    );
  return reply;
}

export type Fetch = typeof fetch;

/** Tokens one model call used, as the provider reported them. */
export interface ModelUsage {
  kind: "embedding" | "completion";
  provider: "openai" | "anthropic" | "ollama";
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Receives the usage of every model call, failed ones included. */
export type UsageSink = (usage: ModelUsage) => void;

export class ProviderError extends Error {
  constructor(provider: string, message: string) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
  }
}

export async function postJson(
  provider: string,
  fetchFn: Fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  read: (res: Response) => Promise<unknown> = (res) => res.json(),
): Promise<unknown> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    throw new ProviderError(provider, `HTTP ${res.status} ${text}`);
  }
  return read(res);
}

/**
 * Makes a model call with `postJson` and reports its usage whether or not it
 * succeeds: the tokens the response names, or none when no response body came
 * back (an HTTP error, a network failure, an abort). Callers check the
 * response's shape afterwards, so a malformed but billed reply is still counted.
 */
export async function postModel<T>(
  onUsage: UsageSink | undefined,
  call: Pick<ModelUsage, "kind" | "provider" | "model">,
  tokens: (json: T) => { inputTokens?: number; outputTokens?: number },
  url: string,
  fetchFn: Fetch,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  read?: (res: Response) => Promise<T>,
): Promise<T> {
  let json: T | undefined;
  try {
    json = (await postJson(
      call.provider,
      fetchFn,
      url,
      headers,
      body,
      signal,
      read,
    )) as T;
    return json;
  } finally {
    // Bookkeeping never changes the call's outcome or masks its error.
    try {
      const t = json && typeof json === "object" ? tokens(json) : {};
      onUsage?.({
        ...call,
        inputTokens: count(t.inputTokens),
        outputTokens: count(t.outputTokens),
      });
    } catch (e) {
      console.error(`${call.provider}: recording usage failed: ${String(e)}`);
    }
  }
}

/** A token count from a response: a whole number of at least 0, else 0. */
function count(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}
