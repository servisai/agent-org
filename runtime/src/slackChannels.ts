import { WebClient } from "@slack/web-api";

const channelNameCache = new Map<string, string>();

/** Resolve a Slack channel name (#name or name) to its ID using cursor pagination + cache. */
export async function resolveSlackChannelId(
  client: WebClient,
  channelName: string
): Promise<string | null> {
  const clean = channelName.replace(/^#/, "");
  if (channelNameCache.has(clean)) {
    return channelNameCache.get(clean)!;
  }

  let cursor: string | undefined;
  do {
    const res = await client.conversations.list({
      types: "public_channel,private_channel",
      limit: 200,
      cursor,
    });
    for (const ch of res.channels ?? []) {
      if (ch.name && ch.id) {
        channelNameCache.set(ch.name, ch.id);
      }
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);

  return channelNameCache.get(clean) ?? null;
}
