/**
 * embedding-client -- thin HTTP client for OpenAI-compatible embedding
 * endpoints (ollama /v1/embeddings, vLLM, TEI, OpenAI itself).
 *
 * The built-in profiles support Jina v5 Nano via Ollama (768-dim, local),
 * Jina v5 Omni Nano (768-dim, cloud API), and Qwen3-Embedding 0.6B via
 * Ollama (1024-dim). Default is ollama/jina-v5-nano (local, offline capable).
 *
 * Env overrides:
 *   VAULT_MIND_EMBED_URL    default http://localhost:11434/v1/embeddings
 *   VAULT_MIND_EMBED_PROFILE default ollama/jina-v5-nano
 *   VAULT_MIND_EMBED_MODEL   optional explicit model override
 *
 * This module intentionally has no dependency on the adapters layer --
 * it's just a fetch wrapper. Adapters and tools that need embeddings
 * call embed() directly with whatever text they have.
 */

import {
  embeddingFingerprint,
  resolveEmbeddingProfile,
  validateEmbeddingVector,
  type BuiltInEmbeddingProfileId,
  type EmbeddingFingerprint,
} from "./embedding/profile.js";

const DEFAULT_PROFILE: BuiltInEmbeddingProfileId = "ollama/jina-v5-nano";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface EmbedOpts {
  profileId?: string;
  url?: string;
  model?: string;
  dimensions?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EmbeddingResult {
  vector: number[];
  fingerprint: EmbeddingFingerprint;
}

interface OpenAIEmbeddingResponse {
  data?: Array<{ embedding?: number[] }>;
}

export async function embed(
  text: string,
  opts?: EmbedOpts,
): Promise<number[]> {
  return (await embedWithProfile(text, opts)).vector;
}

export async function embedWithProfile(
  text: string,
  opts?: EmbedOpts,
): Promise<EmbeddingResult> {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("embed: empty text");
  }
  const profile = resolveEmbeddingProfile({
    profileId:
      opts?.profileId ??
      process.env.VAULT_MIND_EMBED_PROFILE ??
      DEFAULT_PROFILE,
    endpoint: opts?.url ?? process.env.VAULT_MIND_EMBED_URL,
    model: opts?.model ?? process.env.VAULT_MIND_EMBED_MODEL,
    dimensions: opts?.dimensions,
    defaultProfileId: DEFAULT_PROFILE,
  });
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const ctrl = new AbortController();
  function abort(): void {
    ctrl.abort();
  }
  if (opts?.signal?.aborted) ctrl.abort();
  else opts?.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(profile.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: text, model: profile.model }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`embed: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const body = (await res.json()) as OpenAIEmbeddingResponse;
    const vec = body.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error("embed: response missing data[0].embedding");
    }
    validateEmbeddingVector(vec, profile);
    return { vector: vec, fingerprint: embeddingFingerprint(profile) };
  } catch (e) {
    if ((e as { name?: string })?.name === "AbortError") {
      if (opts?.signal?.aborted) throw new Error("embed: aborted");
      throw new Error(`embed: timeout after ${timeoutMs}ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", abort);
  }
}
