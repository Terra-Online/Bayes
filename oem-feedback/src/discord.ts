import { sentSchema, type SubmissionInput } from "@/services/feedback/contract/input";

export interface DiscordSettings {
  DISCORD_BOT_TOKEN?: string;
  DISCORD_FORUM_ID: string;
}

type Delivery =
  | { status: "sent"; threadId: string }
  | { status: "rejected" }
  | { status: "imageTooLarge" }
  | { status: "unconfirmed" };

export async function postSuggestion(
  settings: DiscordSettings,
  { body, author }: SubmissionInput,
  images: File[],
): Promise<Delivery> {
  const title = body
    .split(/[\r\n]/, 1)[0]!
    .trim()
    .slice(0, 75)
    .replace(/[\uD800-\uDBFF]$/u, "");
  const payload = JSON.stringify({
    name: `OEM Suggestion · ${title}`,
    message: {
      allowed_mentions: { parse: [] },
      embeds: [
        {
          description: body,
          author: { name: author ? `${author.nickname} · OEM UID ${author.uid}` : "Guest" },
        },
      ],
      ...(images.length
        ? { attachments: images.map((image, id) => ({ id, filename: image.name })) }
        : {}),
    },
  });
  const headers = new Headers({ authorization: `Bot ${settings.DISCORD_BOT_TOKEN}` });
  let requestBody: FormData | string = payload;
  if (images.length) {
    const form = new FormData();
    form.set("payload_json", payload);
    images.forEach((image, id) => form.set(`files[${id}]`, image));
    requestBody = form;
  } else {
    headers.set("content-type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(
      `https://discord.com/api/v10/channels/${settings.DISCORD_FORUM_ID}/threads`,
      {
        method: "POST",
        headers,
        body: requestBody,
        redirect: "manual",
        signal: AbortSignal.timeout(images.length ? 30_000 : 10_000),
      },
    );
  } catch (error) {
    console.warn("Discord forum request did not return a response", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return { status: "unconfirmed" };
  }

  if (!response.ok) {
    console.warn("Discord forum request failed", { status: response.status });
    if (images.length && response.status === 400) {
      const error = (await response.json().catch(() => null)) as { code?: unknown } | null;
      if (error?.code === 40005) {
        return { status: "imageTooLarge" };
      }
    } else {
      await response.body?.cancel();
    }
    if (images.length && response.status === 413) {
      return { status: "imageTooLarge" };
    }
    // A definitive rejection permits a retry. A timeout or server error can
    // occur after the forum post already exists.
    return {
      status: response.status < 500 && response.status !== 408 ? "rejected" : "unconfirmed",
    };
  }

  const result = (await response.json().catch(() => null)) as {
    id?: unknown;
    parent_id?: unknown;
    message?: { id?: unknown; attachments?: unknown };
  } | null;
  const sent = sentSchema.safeParse({ threadId: result?.id });
  const attachments = result?.message?.attachments;
  if (
    !sent.success ||
    result?.parent_id !== settings.DISCORD_FORUM_ID ||
    result?.message?.id !== result.id ||
    (images.length && (!Array.isArray(attachments) || attachments.length !== images.length))
  ) {
    console.warn("Discord did not confirm the forum post and starter message");
    return { status: "unconfirmed" };
  }
  // eslint-disable-next-line no-console -- Record confirmed deliveries without logging the draft or author.
  console.info("OEM suggestion posted", { threadId: sent.data.threadId });
  return { status: "sent", threadId: sent.data.threadId };
}
