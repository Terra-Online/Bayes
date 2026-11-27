import { DurableObject } from "cloudflare:workers";

import { submissionSchema, type SubmissionInput } from "@/services/feedback/contract/input";

import { postSuggestion, type DiscordSettings } from "./discord";

interface Env extends DiscordSettings {
  SUBMISSIONS: DurableObjectNamespace<Submission>;
}

type Receipt = { fingerprint: string; threadId?: string };
type Attachment = { name: string; type: string; body: ReadableStream<Uint8Array> };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

export class Submission extends DurableObject<Env> {
  async deliver(input: SubmissionInput, attachment?: Attachment): Promise<Response> {
    const bytes = attachment ? await new Response(attachment.body).arrayBuffer() : null;
    const image =
      attachment && bytes
        ? new File([bytes], attachment.name, { type: attachment.type })
        : undefined;
    const imageDigest = bytes
      ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
      : null;
    const identity = [input.body, input.author?.uid ?? null];
    // Keep the text-only fingerprint compatible with receipts issued before attachments.
    const parts = image ? [...identity, image.name, image.type, imageDigest] : identity;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(parts)),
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

    const result = await postSuggestion(this.env, input, image);
    if (result.status === "rejected" || result.status === "imageTooLarge") {
      await storage.delete("receipt");
      return new Response(null, { status: result.status === "imageTooLarge" ? 413 : 502 });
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
    let input: unknown;
    let file: File | undefined;
    try {
      if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
        const form = await request.formData();
        const payload = form.get("payload");
        const image = form.get("file");
        if (typeof payload !== "string" || !(image instanceof File)) {
          return new Response(null, { status: 422 });
        }
        input = JSON.parse(payload) as unknown;
        file = image;
      } else {
        input = await request.json();
      }
    } catch {
      return new Response(null, { status: 422 });
    }
    const parsed = submissionSchema.safeParse(input);
    if (!parsed.success) {
      return new Response(null, { status: 422 });
    }
    return env.SUBMISSIONS.getByName(parsed.data.submissionId).deliver(
      parsed.data,
      file && { name: file.name, type: file.type, body: file.stream() },
    );
  },
} satisfies ExportedHandler<Env>;
