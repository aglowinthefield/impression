import {
  type EmbeddingProvider,
  type Fetch,
  type LlmProvider,
  ProviderError,
  postModel,
  type UsageSink,
} from "./types.js";

export interface OllamaOptions {
  baseUrl?: string;
  fetch?: Fetch;
  onUsage?: UsageSink;
}

export function ollamaEmbeddings(
  opts: OllamaOptions & {
    model: string;
    dimensions: number;
    minSimilarity?: number;
  },
): EmbeddingProvider {
  const fetchFn = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "http://localhost:11434";
  return {
    model: opts.model,
    dimensions: opts.dimensions,
    minSimilarity: opts.minSimilarity,
    async embed(texts) {
      if (texts.length === 0) return [];
      const json = await postModel<{
        embeddings?: number[][];
        prompt_eval_count?: number;
      }>(
        opts.onUsage,
        { kind: "embedding", provider: "ollama", model: opts.model },
        (j) => ({ inputTokens: j.prompt_eval_count }),
        `${baseUrl}/api/embed`,
        fetchFn,
        {},
        {
          model: opts.model,
          input: texts,
        },
      );
      if (!json.embeddings || json.embeddings.length !== texts.length) {
        throw new ProviderError("ollama", "unexpected embed response");
      }
      return json.embeddings;
    },
  };
}

export function ollamaLlm(
  opts: OllamaOptions & { model: string },
): LlmProvider {
  const fetchFn = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "http://localhost:11434";
  return {
    model: opts.model,
    provider: "ollama",
    async complete({ system, prompt, maxTokens, signal, onCutOff }) {
      const json = await postModel<{
        message?: { content?: string };
        done_reason?: string;
        prompt_eval_count?: number;
        eval_count?: number;
      }>(
        opts.onUsage,
        { kind: "completion", provider: "ollama", model: opts.model },
        (j) => ({
          inputTokens: j.prompt_eval_count,
          outputTokens: j.eval_count,
        }),
        `${baseUrl}/api/chat`,
        fetchFn,
        {},
        {
          model: opts.model,
          stream: false,
          options: { num_predict: maxTokens ?? 1024 },
          messages: [
            ...(system ? [{ role: "system", content: system }] : []),
            { role: "user", content: prompt },
          ],
        },
        signal,
      );
      const text = json.message?.content;
      if (text === undefined)
        throw new ProviderError("ollama", "unexpected chat response");
      if (json.done_reason === "length") onCutOff?.();
      return text;
    },
  };
}
