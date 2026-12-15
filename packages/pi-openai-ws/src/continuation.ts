import { isDeepStrictEqual } from "node:util";
import { record, type Body } from "./request.ts";

export interface Continuation {
  readonly body: Body;
  readonly id: string;
  readonly output: readonly unknown[];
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

export function continuationBody(body: Body, last?: Continuation): Body {
  if (!last || body.previous_response_id !== undefined) return body;
  const { input, ...settings } = body;
  const { input: prefix, ...previous } = last.body;
  const start = prefix.length + last.output.length;
  if (
    input.length < start ||
    !isDeepStrictEqual(settings, previous) ||
    !prefix.every((item, i) => isDeepStrictEqual(item, input[i])) ||
    !last.output.every((item, i) => replayed(item, input[prefix.length + i]))
  )
    return body;
  return { ...body, previous_response_id: last.id, input: input.slice(start) };
}
