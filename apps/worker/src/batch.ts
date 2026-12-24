import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";

/** One request in a Message Batch. `params` is a normal Messages request body. */
export interface BatchRequest { custom_id: string; params: Anthropic.MessageCreateParamsNonStreaming }
export interface BatchResultItem { custom_id: string; type: "succeeded" | "errored" | "canceled" | "expired"; message?: { content: Anthropic.ContentBlock[]; stop_reason: string | null; usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } }; error?: string }

/** Minimal surface of the Batches API; injectable so tests never touch the network. */
export interface BatchApi {
  create(requests: BatchRequest[]): Promise<{ id: string }>;
  status(id: string): Promise<{ done: boolean; counts: Record<string, number> }>;
  results(id: string): AsyncIterable<BatchResultItem>;
}

export function anthropicBatchApi(client = new Anthropic()): BatchApi {
  return {
    async create(requests) {
      const b = await client.messages.batches.create({ requests });
      return { id: b.id };
    },
    async status(id) {
      const b = await client.messages.batches.retrieve(id);
      return { done: b.processing_status === "ended", counts: { ...b.request_counts } as Record<string, number> };
    },
    async *results(id) {
      for await (const r of await client.messages.batches.results(id)) {
        yield {
          custom_id: r.custom_id, type: r.result.type,
          message: r.result.type === "succeeded" ? { content: r.result.message.content, stop_reason: r.result.message.stop_reason, usage: r.result.message.usage } : undefined,
          error: r.result.type === "errored" ? JSON.stringify(r.result.error).slice(0, 300) : undefined,
        };
      }
    },
  };
}

export const MAX_BATCH_REQUESTS = 10_000;

/** Submit (chunked), wait, and collect every result. `onSubmitted` lets callers persist batch ids so a crash can resume. */
export async function runBatches(api: BatchApi, requests: BatchRequest[], opts: { pollMs?: number; sleep?: (ms: number) => Promise<void>; onSubmitted?: (ids: string[]) => Promise<void>; resumeIds?: string[]; maxWaitMs?: number } = {}): Promise<{ batchIds: string[]; results: Map<string, BatchResultItem> }> {
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const ids = opts.resumeIds ?? [];
  if (!opts.resumeIds) {
    for (let i = 0; i < requests.length; i += MAX_BATCH_REQUESTS) ids.push((await api.create(requests.slice(i, i + MAX_BATCH_REQUESTS))).id);
    await opts.onSubmitted?.(ids);
  }
  const started = Date.now();
  for (const id of ids) {
    for (;;) {
      let done = false;
      for (let tries = 0; ; tries++) {          // a transient network error while polling must not abandon a paid, still-running batch
        try { done = (await api.status(id)).done; break; } catch (e) { if (tries >= 40) throw e; await sleep(Math.min(60_000, 5_000 * (tries + 1))); }
      }
      if (done) break;
      if (Date.now() - started > (opts.maxWaitMs ?? 24 * 3600_000)) throw new Error(`batch ${id} not finished in time`);
      await sleep(opts.pollMs ?? 30_000);
    }
  }
  const results = new Map<string, BatchResultItem>();
  for (const id of ids) for await (const r of api.results(id)) results.set(r.custom_id, r);
  return { batchIds: ids, results };
}

export const textOf = (content: Anthropic.ContentBlock[] | undefined): string | undefined => content?.find((b): b is Anthropic.TextBlock => b.type === "text")?.text;

/** Batch custom_ids must match [a-zA-Z0-9_-]{1,64}; posting ids ("greenhouse:acme:123") don't. Stable hash, recomputable on resume. */
export const batchKey = (id: string) => `p${createHash("sha1").update(id).digest("hex").slice(0, 40)}`;
