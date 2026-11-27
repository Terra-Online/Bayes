import { DurableObject } from "cloudflare:workers";

import { submissionSchema, type SubmissionInput } from "@/services/feedback/contract/input";

import { postSuggestion, type DiscordSettings } from "./discord";

interface Env extends DiscordSettings {
  SUBMISSIONS: DurableObjectNamespace<Submission>;
}

type Receipt = { fingerprint: string; threadId?: string };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

export class Submission extends DurableObject<Env> {
  async deliver(input: SubmissionInput): Promise<Response> {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([input.body, input.author?.uid ?? null])),
    );
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const storage = this.ctx.storage;
    const previous = await storage.transaction(async (txn) => {
      const receipt = await txn.get<Receipt>("receipt");
      if (!receipt) {
        // Forum post creation has no nonce. Record the attempt before Discord
        // receives it, including when the caller disconnects or the request times out.
        await txn.put("receipt", { fingerprint } satisfies Receipt);
        await txn.setAlarm(Date.now() + RECEIPT_TTL_MS);
      }
      return receipt;
    });

    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return new Response(null, { status: 422 });
      }
      return previous.threadId
        ? Response.json({ threadId: previous.threadId })
        : new Response(null, { status: 409 });
    }

    const result = await postSuggestion(this.env, input);
    if (result.status === "rejected") {
      await storage.delete("receipt");
      return new Response(null, { status: 502 });
    }
    if (result.status === "unconfirmed") {
      return new Response(null, { status: 409 });
    }
    await storage.put("receipt", { fingerprint, threadId: result.threadId } satisfies Receipt);
    return Response.json({ threadId: result.threadId });
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/submit") {
      return new Response(null, { status: 404 });
    }
    if (!env.DISCORD_BOT_TOKEN?.trim()) {
      return new Response(null, { status: 503 });
    }
    const parsed = submissionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return new Response(null, { status: 422 });
    }
    return env.SUBMISSIONS.getByName(parsed.data.submissionId).deliver(parsed.data);
  },
} satisfies ExportedHandler<Env>;
