/** The one model the web app calls (resume reading, tags for a new category). Without an API key both features say so. */
import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { costUsd, EXTRACT_MODEL, type TagLLM } from "@job-radar/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { signedRpc } from "./signed";

export function webModel(db: SupabaseClient, userId: string, maxTokens: number): TagLLM | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const client = new Anthropic({ timeout: 60_000, maxRetries: 1 });
  return async (system, user) => {
    const r = await client.messages.create({ model: EXTRACT_MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] });
    const usage = { input: r.usage.input_tokens, output: r.usage.output_tokens };
    const logged = await signedRpc(db, userId, "web_record_spend", { model: EXTRACT_MODEL, input_tokens: usage.input, output_tokens: usage.output, cost_usd: costUsd(EXTRACT_MODEL, usage, { batch: false }).toFixed(5) });
    if (!logged.ok) console.error("could not log model spend");
    return r.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  };
}
