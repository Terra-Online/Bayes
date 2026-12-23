import { sha256Hex } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import {
  claimTicket,
  dueTickets,
  finishTicket,
  lookupTicket,
  purgeTicket,
  reserveTicket,
  type Ticket,
} from "@/repositories/feedback";
import type { Bindings } from "@/types/app";

import { feedbackTicket, sentSchema, type SubmissionInput } from "./contract/input";

const day = 86400000;
type Attachment = { key: string; name: string; type: string; hash: string };
type Draft = { input: SubmissionInput; files: Attachment[] };
type Receipt = { ticket: string; threadId: string } | { ticket: string; queued: true };

function label(issue: boolean, id: number) {
  return issue ? `OEMIS-B${String(id).padStart(3, "0")}` : feedbackTicket(id);
}

function receipt(issue: boolean, row: Ticket): Receipt {
  const ticket = label(issue, row.id);
  if (row.threadId) {
    return { ticket, threadId: row.threadId };
  }
  if (row.delivery === "invalid") {
    throw new ApiError(422, "UPLOAD_SIZE_INVALID", "Discord rejected the upload.");
  }
  if (row.delivery === "pending") {
    return { ticket, queued: true };
  }
  throw new ApiError(409, "FEEDBACK_UNCONFIRMED", "Delivery requires confirmation.", { ticket });
}

async function requestBody(
  input: SubmissionInput,
  images: File[],
  files: Attachment[],
  bucket: R2Bucket | undefined,
): Promise<RequestInit> {
  const payload = JSON.stringify(input);
  if (!files.length) {
    return { method: "POST", headers: { "content-type": "application/json" }, body: payload };
  }
  const form = new FormData();
  form.set("payload", payload);
  for (const [i, file] of files.entries()) {
    const image = images[i];
    if (image) {
      form.append("file", image);
      continue;
    }
    const object = await bucket?.get(file.key);
    if (!object) {
      throw new Error("Missing ticket attachment");
    }
    const bytes = await object.arrayBuffer();
    if ((await sha256Hex(bytes)) !== file.hash) {
      throw new Error("Ticket attachment mismatch");
    }
    form.append("file", new File([bytes], file.name, { type: file.type }));
  }
  return { method: "POST", body: form };
}

async function deliver(
  env: Bindings,
  issue: boolean,
  row: Pick<Ticket, "id">,
  images: File[] = [],
): Promise<Ticket> {
  const ticket = label(issue, row.id);
  const current = await claimTicket(env.DB, issue, row.id, Date.now());
  if (!current) {
    throw new ApiError(409, "FEEDBACK_UNCONFIRMED", "Delivery already in progress.");
  }
  let state: Ticket["delivery"] = "review";
  let reason: string | null = "unknown";
  let thread: string | null = null;
  let started = false;
  try {
    const draft: Draft = JSON.parse(current.payload!);
    const init = await requestBody({ ...draft.input, ticket }, images, draft.files, env.TICKETS);
    if (!env.OEM_FEEDBACK) {
      throw new Error("Missing service");
    }
    started = true;
    const response = await env.OEM_FEEDBACK.fetch("https://feedback.internal/submit", init);
    reason = `relay_${response.status}`;
    if (response.ok) {
      const sent = sentSchema.safeParse(await response.json());
      if (sent.success) {
        state = "sent";
        thread = sent.data.threadId;
        reason = null;
      }
    } else if (response.status === 502 || response.status === 503) {
      state = "pending";
    } else if (response.status === 413) {
      state = "invalid";
    }
  } catch {
    // Once the relay has started, a broken connection cannot prove rejection.
    if (!started) {
      state = "pending";
      reason = "prepare_failed";
    }
  }
  if (state === "pending" && current.attempts >= 10) {
    state = "review";
  }
  if (state === "review" || (state === "pending" && [1, 3, 6].includes(current.attempts))) {
    console.error("feedback delivery alert", { ticket, reason, attempts: current.attempts, state });
  }
  const due =
    state === "pending" ? Date.now() + 60000 * Math.min(360, 2 ** (current.attempts - 1)) : null;
  await finishTicket(env.DB, issue, current, state, reason, due, thread);
  return { ...current, delivery: state, threadId: thread };
}

export async function submitTicket(
  env: Bindings,
  input: SubmissionInput,
  recipient: string | null,
  images: File[],
) {
  const issue = "issue" in input;
  const { submissionId } = input;
  const files: Attachment[] = [];
  const prefix = "attachments/" + crypto.randomUUID() + "/";
  for (const [i, image] of images.entries()) {
    files.push({
      key: prefix + i,
      name: image.name,
      type: image.type,
      hash: await sha256Hex(await image.arrayBuffer()),
    });
  }
  const fingerprint = await sha256Hex(
    JSON.stringify([
      input.body,
      recipient,
      issue ? input.issue : null,
      files.map((f) => [f.type, f.hash]),
    ]),
  );
  let row = await lookupTicket(env.DB, issue, submissionId);
  if (!row || (!row.delivery && !row.threadId && row.recipientUserId === recipient)) {
    const payload = JSON.stringify({ input, files } satisfies Draft);
    // Unique staging prefixes isolate racing uploads. Lifecycle expiry also covers
    // an interrupted upload or an ambiguous D1 commit.
    for (const [i, image] of images.entries()) {
      if (!(await env.TICKETS?.put(files[i]!.key, image.stream()))) {
        throw new ApiError(503, "FEEDBACK_UNAVAILABLE", "Attachment storage unavailable.");
      }
    }
    const now = Date.now();
    row = await reserveTicket(
      env.DB,
      issue,
      submissionId,
      recipient,
      payload,
      fingerprint,
      now,
      now + 30 * day - 3600000,
    );
    if (files.length && row.payload !== payload) {
      await env.TICKETS?.delete(files.map((f) => f.key));
    }
    if (row.payload === payload && row.delivery === "pending" && row.attempts === 0) {
      return receipt(issue, await deliver(env, issue, row, images));
    }
  }
  if (row.recipientUserId !== recipient || (row.fingerprint && row.fingerprint !== fingerprint)) {
    throw new ApiError(422, "VALIDATION_ERROR", "Use a new submission ID for changed feedback.");
  }
  return receipt(issue, row);
}

export async function maintainTickets(env: Bindings) {
  for (const issue of [true, false]) {
    const now = Date.now();
    const { due, expired, stale } = await dueTickets(env.DB, issue, now);
    for (const { id } of stale) {
      console.error("feedback delivery interrupted", { ticket: label(issue, id) });
    }
    for (const { id, payload } of expired) {
      const draft: Draft = JSON.parse(payload);
      if (draft.files.length) {
        if (!env.TICKETS) {
          throw new Error("Missing ticket bucket");
        }
        await env.TICKETS.delete(draft.files.map((f) => f.key));
      }
      await purgeTicket(env.DB, issue, id, now);
    }
    for (const row of due) {
      try {
        await deliver(env, issue, row);
      } catch (error) {
        // Another invocation may have claimed this row after the due scan.
        if (!(error instanceof ApiError && error.status === 409)) {
          console.error("feedback retry interrupted", { ticket: label(issue, row.id) });
        }
      }
    }
  }
}
