import { isDeepStrictEqual } from "node:util";
import { record, type Body } from "./request.ts";
import type { WireEvent } from "./socket.ts";

export interface Continuation {
  readonly body: Body;
  readonly id: string;
  readonly output: readonly unknown[];
}

// Pi builds its replay from completed items. Some gateways omit them from
// the terminal response or report a different output there.
export function responseContinuation(
  body: Body,
  response: unknown,
  completed: readonly WireEvent[],
): Continuation | undefined {
  if (!record(response) || typeof response.id !== "string" || !response.id)
    return;
  const { id } = response;
  if (!completed.length) {
    const { output } = response;
    return Array.isArray(output) && output.length
      ? { body, id, output }
      : undefined;
  }

  const items = new Map<number, unknown>();
  for (const { output_index: index, item } of completed) {
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      items.has(index)
    )
      return;
    items.set(index, item);
  }
  const output = [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
  return { body, id, output };
}

function sameArguments(a: unknown, b: unknown) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    // Incomplete JSON is not safe to continue.
    return false;
  }
}

function replayed(output: unknown, input: unknown) {
  if (!record(output) || !record(input) || input.type !== output.type)
    return false;
  switch (output.type) {
    case "reasoning":
      return typeof output.id === "string" && output.id === input.id;
    case "message": {
      if (
        input.role !== "assistant" ||
        (input.phase ?? null) !== (output.phase ?? null) ||
        !Array.isArray(output.content) ||
        !Array.isArray(input.content) ||
        input.content.length !== 1
      )
        return false;
      const [part] = input.content;
      if (!record(part) || part.type !== "output_text") return false;
      let text = "";
      for (const block of output.content) {
        if (!record(block)) return false;
        const value =
          block.type === "output_text"
            ? block.text
            : block.type === "refusal"
              ? block.refusal
              : undefined;
        if (typeof value !== "string") return false;
        text += value;
      }
      return text === part.text;
    }
    case "function_call":
    case "custom_tool_call":
      return (
        typeof output.call_id === "string" &&
        input.call_id === output.call_id &&
        typeof output.name === "string" &&
        input.name === output.name &&
        input.namespace === output.namespace &&
        (output.type === "function_call"
          ? sameArguments(output.arguments, input.arguments)
          : typeof output.input === "string" && output.input === input.input)
      );
    default:
      return false;
  }
}

// Pi shrinks the output limit as context fills, and compaction omits it.
// Neither changes the input already cached on the socket.
function continuationSettings(body: Body) {
  const { input: _input, max_output_tokens: _limit, ...settings } = body;
  return settings;
}

export function continuationBody(body: Body, last?: Continuation): Body {
  if (!last || body.previous_response_id !== undefined) return body;
  const { input } = body;
  const prefix = last.body.input;
  const start = prefix.length + last.output.length;
  if (
    input.length < start ||
    !isDeepStrictEqual(
      continuationSettings(body),
      continuationSettings(last.body),
    ) ||
    !prefix.every((item, i) => isDeepStrictEqual(item, input[i])) ||
    !last.output.every((item, i) => replayed(item, input[prefix.length + i]))
  )
    return body;
  return { ...body, previous_response_id: last.id, input: input.slice(start) };
}
