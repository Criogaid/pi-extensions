// Own the optional Codex reasoning-effort rewrite of a finished OpenAI Responses payload.
import type { Api } from "@earendil-works/pi-ai";
import {
  CODEX_API,
  isCompactionType,
  isObject,
  isObjectArray,
  type JsonObject,
  PI_COMPACTION_SUMMARY_PREFIX,
  PI_COMPACTION_SUMMARY_SUFFIX,
} from "./protocol.ts";
import {
  applyPublicPersistentReasoning,
  codexInput,
  type PersistentRequest,
} from "./persistent.ts";

export function selectReasoningMode(
  persistent: PersistentRequest | undefined,
  codexUpdates: boolean,
) {
  if (persistent?.protocol === "codex") return { ...persistent, preservePiPrefix: !codexUpdates };
  return persistent ?? (codexUpdates ? "codex" : "pi");
}

export type ReasoningMode = ReturnType<typeof selectReasoningMode>;

// A compacted window's first update survives only as reasoning.effort. A second
// ordinary payload hook must not promote the next change to the baseline.
const rewritten = new WeakSet<object>();

export function applyRequestReasoning(
  payload: unknown,
  api: Api | undefined,
  mode: ReasoningMode,
): unknown {
  if (mode === "pi" || api === CODEX_API) return payload;
  if (!isObject(payload)) return payload;
  if (mode === "codex") {
    if (rewritten.has(payload)) return payload;
    const result = applyCodexEffortUpdates(payload);
    if (result !== payload) rewritten.add(result);
    return result;
  }
  if (payload.model !== mode.modelId || !isObjectArray(payload.input)) return payload;
  if (mode.protocol === "responses")
    return applyPublicPersistentReasoning(payload, payload.input, mode.history);
  const { input, prefixLength } = codexInput(payload.input, mode);
  const active =
    mode.sample?.mode === "on" ||
    [...mode.history.values()].some(({ sample }) => sample.mode === "on");
  const include: unknown[] = Array.isArray(payload.include) ? payload.include : [];
  const withInclude =
    active && !include.includes("reasoning.encrypted_content")
      ? { ...payload, input, include: [...include, "reasoning.encrypted_content"] }
      : { ...payload, input };
  return applyCodexEffortUpdates(withInclude, mode.preservePiPrefix ? prefixLength : 0);
}

function updateEffort(item: JsonObject): string | undefined {
  if (item.type !== "configuration_update") return undefined;
  const { reasoning } = item;
  if (!isObject(reasoning)) return undefined;
  const { effort } = reasoning;
  return typeof effort === "string" ? effort : undefined;
}

// Pi puts the current selection in the final update when mid-conversation
// effort is supported. Otherwise only the request carries the selection.
export function selectedEffort(payload: unknown): string | undefined {
  if (!isObject(payload)) return;
  const last: unknown = Array.isArray(payload.input) ? payload.input.at(-1) : undefined;
  if (isObject(last) && last.type === "configuration_update") return updateEffort(last);
  if (isObject(payload.reasoning) && typeof payload.reasoning.effort === "string")
    return payload.reasoning.effort;
}

/** Codex starts a fresh context window after any compaction, remote or local. */
function startsCompactedWindow(item: JsonObject): boolean {
  const { type } = item;
  if (isCompactionType(type) || type === "context_compaction") return true;
  const { content } = item;
  if (item.role !== "user" || !Array.isArray(content) || content.length !== 1) return false;
  const part: unknown = content[0];
  if (!isObject(part) || part.type !== "input_text" || typeof part.text !== "string") return false;
  const { text } = part;
  // A user pasting the exact summary as one text part is indistinguishable on the wire.
  return (
    text.length >= PI_COMPACTION_SUMMARY_PREFIX.length + PI_COMPACTION_SUMMARY_SUFFIX.length &&
    text.startsWith(PI_COMPACTION_SUMMARY_PREFIX) &&
    text.endsWith(PI_COMPACTION_SUMMARY_SUFFIX)
  );
}

/**
 * Rewrite Pi's per-output updates into Codex's sparse history.
 *
 * Codex (`core/src/session/reasoning_effort.rs`) keeps effort changes within each
 * window and sends the window's baseline as `reasoning.effort`. The first update
 * after compaction sets that baseline without appearing in the history.
 * A shared history prefix rewrites identically in later requests, except that a
 * `compaction_trigger` drops the run of retained updates immediately before it.
 * Everything before that run stays stable for prompt caching.
 * When chat used Pi's dense updates, keep them up to the first Persistent
 * sample. They still establish the baseline and the latest effort.
 */
function applyCodexEffortUpdates(payload: JsonObject, preserveUntil = 0): JsonObject {
  if (!Array.isArray(payload.input)) return payload;
  const input: unknown[] = payload.input;
  if (!input.some((item) => isObject(item) && updateEffort(item) !== undefined)) return payload;

  type WindowState = "fresh" | "compacted" | { baseline: string; latest: string };
  let windowState: WindowState = "fresh";
  let droppedCompactedBaseline = false;
  const kept: unknown[] = [];
  let runStart = 0;
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    const item = isObject(raw) ? raw : undefined;
    if (item && startsCompactedWindow(item)) {
      windowState = "compacted";
      droppedCompactedBaseline = false;
    }
    const effort = item && updateEffort(item);
    if (effort === undefined) {
      // The extension trims the preceding run of retained updates to mirror Codex V2,
      // which sends the existing history plus the trigger before the next sampling update.
      // The window keeps its recorded effort.
      if (item?.type === "compaction_trigger") kept.length = runStart;
      runStart = kept.push(raw);
      continue;
    }
    if (typeof windowState === "string") {
      const compacted = windowState === "compacted";
      windowState = { baseline: effort, latest: effort };
      if (compacted && i >= preserveUntil) {
        droppedCompactedBaseline = true;
        continue;
      }
    } else {
      if (effort === windowState.latest && i >= preserveUntil) continue;
      windowState.latest = effort;
    }
    kept.push(raw);
  }

  const changed = kept.length !== input.length;
  const baseline = typeof windowState === "string" ? undefined : windowState.baseline;
  const reasoning =
    baseline !== undefined && isObject(payload.reasoning)
      ? payload.reasoning.effort !== baseline
        ? { ...payload.reasoning, effort: baseline }
        : payload.reasoning
      : baseline !== undefined && droppedCompactedBaseline
        ? { effort: baseline }
        : payload.reasoning;
  if (!changed && reasoning === payload.reasoning) return payload;
  return { ...payload, input: changed ? kept : input, reasoning };
}
