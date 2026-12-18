import { contentText } from "@earendil-works/pi-ai";

export function launchedSessions(result: { content: Parameters<typeof contentText>[0] }): string[] {
  const text = contentText(result.content);
  const sessions = Array.from(text.matchAll(/^- .*: session (\S+)$/gm), (match) => match[1]);
  if (sessions.length === 0) throw new Error(`No launched session IDs in receipt: ${text}`);
  return sessions;
}
