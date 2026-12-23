import { sentSchema, type SubmissionInput } from "@/services/feedback/contract/input";
import { discordFeedbackGuild } from "@/services/feedback/contract/reply";

export interface DiscordSettings {
  DISCORD_BOT_TOKEN?: string;
  DISCORD_FORUM_ID: string;
  DISCORD_ISSUE_CHANNEL_ID: string;
}

type Delivery =
  | { status: "sent"; threadId: string }
  | { status: "rejected" }
  | { status: "imageTooLarge" }
  | { status: "unconfirmed" };

// Never forward a failure report to the public suggestion forum as a fallback.
// A failed read has not sent a message, so it remains safe to retry.
async function issueDestination(channel: string, headers: Headers) {
  if (!/^\d{17,20}$/.test(channel)) {
    return null;
  }
  try {
    const response = await fetch(`https://discord.com/api/v10/channels/${channel}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return null;
    }
    const target = await response.json<{ id?: string; guild_id?: string; type?: number }>();
    if (target.id !== channel || target.guild_id !== discordFeedbackGuild) {
      return null;
    }
    if (target.type === 15) {
      return "threads";
    }
    if (target.type === 0) {
      return "messages";
    }
    return null;
  } catch {
    return null;
  }
}

function literal(value: string) {
  return "```\n" + value.replaceAll("`", "ʼ") + "\n```";
}

export async function postFeedback(
  settings: DiscordSettings,
  input: SubmissionInput,
  images: File[],
): Promise<Delivery> {
  const { ticket, body, author } = input;
  const issue = "issue" in input ? input.issue : null;
  const headers = new Headers({ authorization: `Bot ${settings.DISCORD_BOT_TOKEN}` });
  const channel = issue ? settings.DISCORD_ISSUE_CHANNEL_ID : settings.DISCORD_FORUM_ID;
  if (issue && channel === settings.DISCORD_FORUM_ID) {
    return { status: "rejected" };
  }
  const endpoint = issue ? await issueDestination(channel, headers) : "threads";
  if (!endpoint) {
    return { status: "rejected" };
  }
  const suggestion = ticket ? `[OEM Suggestion] ${ticket}` : "[OEM Suggestion]";
  const name = issue ? `[OEM Issue]${ticket}` : suggestion;
  const embed = issue
    ? {
        description: literal(body),
        fields: Object.entries(issue).map(([key, value]) => ({ name: key, value: literal(value) })),
      }
    : {
        description: body,
        author: { name: author ? `${author.nickname} | OEM ID ${author.uid}` : "Guest" },
      };
  const message = {
    allowed_mentions: { parse: [] },
    embeds: [embed],
    ...(images.length
      ? { attachments: images.map((image, id) => ({ id, filename: image.name })) }
      : {}),
  };
  const payload = JSON.stringify(
    endpoint === "threads" ? { name, message } : { content: name, ...message },
  );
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
    response = await fetch(`https://discord.com/api/v10/channels/${channel}/${endpoint}`, {
      method: "POST",
      headers,
      body: requestBody,
      redirect: "manual",
      signal: AbortSignal.timeout(images.length ? 30_000 : 10_000),
    });
  } catch (error) {
    console.warn("Discord feedback request did not return a response", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return { status: "unconfirmed" };
  }

  if (!response.ok) {
    console.warn("Discord feedback request failed", { status: response.status });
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
    channel_id?: unknown;
    parent_id?: unknown;
    message?: { id?: unknown; attachments?: unknown };
  } | null;
  const sent = sentSchema.safeParse({ threadId: result?.id });
  const attachments = result?.message?.attachments;
  if (
    !sent.success ||
    (endpoint === "threads"
      ? result?.parent_id !== channel || result?.message?.id !== result?.id
      : result?.channel_id !== channel) ||
    (images.length && (!Array.isArray(attachments) || attachments.length !== images.length))
  ) {
    console.warn("Discord did not confirm the feedback post");
    return { status: "unconfirmed" };
  }
  // eslint-disable-next-line no-console -- Record confirmed deliveries without logging the draft or author.
  console.info("OEM feedback posted", { threadId: sent.data.threadId });
  return { status: "sent", threadId: sent.data.threadId };
}
