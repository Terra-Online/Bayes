import { DurableObject } from "cloudflare:workers";

import { submissionSchema, type SubmissionInput } from "@/services/feedback/contract/input";

import { postFeedback, type DiscordSettings } from "./discord";

interface Env extends DiscordSettings {
  SUBMISSIONS: DurableObjectNamespace<Submission>;
}

type Receipt = { fingerprint: string; threadId?: string };
type Attachment = { name: string; type: string; body: ReadableStream<Uint8Array> };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

export class Submission extends DurableObject<Env> {
  async deliver(input: SubmissionInput, attachments: Attachment[]): Promise<Response> {
    const images: File[] = [];
    const fingerprints: [string, string, number[]][] = [];
    for (const { body, name, type } of attachments) {
      const bytes = await new Response(body).arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      images.push(new File([bytes], name, { type }));
      fingerprints.push([name, type, digest]);
    }
    const parts: unknown[] = [input.body, input.author?.uid ?? null];
    if ("issue" in input) {
      parts.push(input.issue);
    }
    // Keep both the text and single-attachment receipts compatible with the previous format.
    if (fingerprints.length === 1) {
      parts.push(...fingerprints[0]!);
    } else if (fingerprints.length) {
      parts.push(fingerprints);
    }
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
        if (input.confirmedThreadId) {
          // A legacy receipt can have expired, but Bayes already knows the post.
          return { fingerprint, threadId: input.confirmedThreadId } satisfies Receipt;
        }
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

    const result = await postFeedback(this.env, input, images);
    if (result.status === "rejected" || result.status === "imageTooLarge") {
      await storage.delete("receipt");
      return new Response(null, { status: result.status === "imageTooLarge" ? 413 : 502 });
    }
    if (result.status === "unconfirmed") {
      return new Response(null, { status: 409 });
    }
    await storage.transaction(async (txn) => {
      await txn.put("receipt", { fingerprint, threadId: result.threadId } satisfies Receipt);
      if (input.ticket) {
        await txn.deleteAlarm();
      }
    });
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
    let files: File[] = [];
    try {
      if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
        const form = await request.formData();
        const payload = form.get("payload");
        const images = form.getAll("file");
        if (
          typeof payload !== "string" ||
          !images.length ||
          !images.every((image) => image instanceof File)
        ) {
          return new Response(null, { status: 422 });
        }
        input = JSON.parse(payload) as unknown;
        files = images;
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
    const issue = "issue" in parsed.data;
    if (issue && files.length) {
      return new Response(null, { status: 422 });
    }
    const key = issue ? `issue:${parsed.data.submissionId}` : parsed.data.submissionId;
    return env.SUBMISSIONS.getByName(key).deliver(
      parsed.data,
      files.map((file) => ({ name: file.name, type: file.type, body: file.stream() })),
    );
  },
} satisfies ExportedHandler<Env>;
