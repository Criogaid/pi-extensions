import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  distillCodemodeOutput,
  hasCompleteMarkerSequenceAcrossRuns,
  parseCallerMaxOutputTokens,
} from "../src/core/codemode-unwrap.ts";
import { distillShellOutput } from "../src/core/shell-distill.ts";
import { stripShellFooter } from "../src/core/shell-footer.ts";
import {
  createSpillBatch,
  fileContainsBody,
  isReadableRegularFile,
  planSpillPath,
  type SpillBatch,
} from "../src/core/spill.ts";

function collectJsonl(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectJsonl(full, out);
    else if (entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

/**
 * Create a per-result SpillBatch that stores temporary replay files inside `replaySpillDir`
 * while reporting production-length `DEFAULT_SPILL_DIR` references so replay savings match the live hook.
 */
function createReplaySpillBatch(replaySpillDir: string): SpillBatch {
  const inner = createSpillBatch("codemode-shell", replaySpillDir);
  const prodPath = planSpillPath("codemode-shell");
  const remapRef = (ref: string) =>
    ref.startsWith(inner.path) ? prodPath + ref.slice(inner.path.length) : ref;
  return {
    path: prodPath,
    peekNextRef: () => remapRef(inner.peekNextRef()),
    stage: (content: string) => {
      const staged = inner.stage(content);
      return { path: prodPath, sectionIndex: staged.sectionIndex, rawRef: remapRef(staged.rawRef) };
    },
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
}

function formatSavedPct(raw: number, dist: number): string {
  if (raw <= 0) return "n/a";
  const pct = ((raw - dist) / raw) * 100;
  return `${pct >= 0 ? "-" : "+"}${Math.abs(pct).toFixed(1)}%`;
}

function splitTextRuns(content: unknown): { runs: string[]; hasNonText: boolean } {
  if (typeof content === "string") return { runs: [content], hasNonText: false };
  if (!Array.isArray(content)) return { runs: [], hasNonText: false };
  const runs: string[] = [];
  let hasNonText = false;
  let cur: string[] = [];
  for (const b of content) {
    if (
      b &&
      typeof b === "object" &&
      (b as { type?: unknown }).type === "text" &&
      typeof (b as { text?: unknown }).text === "string"
    ) {
      cur.push((b as { text: string }).text);
    } else {
      hasNonText = true;
      if (cur.length > 0) {
        runs.push(cur.join(""));
        cur = [];
      }
    }
  }
  if (cur.length > 0) runs.push(cur.join(""));
  return { runs, hasNonText };
}

function resolvePiAgentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!raw) return join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

const sessionsRoot = join(resolvePiAgentDir(), "sessions");
const allFiles = collectJsonl(sessionsRoot).map((f) => ({ path: f, mtime: statSync(f).mtimeMs }));
const maxMtime = allFiles.length > 0 ? Math.max(...allFiles.map((f) => f.mtime)) : 0;
const cutoff = maxMtime - 30 * 86_400_000;
const recentReal = allFiles
  .filter(
    (f) =>
      f.mtime >= cutoff &&
      !relative(sessionsRoot, f.path).toLowerCase().includes("pi-hashline-edit"),
  )
  .map((f) => f.path);

interface Bucket {
  calls: number;
  changed: number;
  rawChars: number;
  distilledChars: number;
  rawWeighted: number;
  distilledWeighted: number;
  escapeRemoved: number;
}

const buckets: Record<string, Bucket> = {};
const stageCounts: Record<string, number> = {};
const replaySpillDir = mkdtempSync(join(tmpdir(), "pi-shell-distill-replay-"));
const t0 = performance.now();

interface SessionNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly firstKeptEntryId?: string;
  readonly targetId?: string;
  readonly isDelete?: boolean;
  readonly replacementContent?: unknown;
  readonly message?: any;
  readonly children: SessionNode[];
}

function buildSessionTree(lines: readonly string[]): SessionNode[] {
  const parsed: Array<{
    id?: string;
    hasParentId: boolean;
    parentId: string | null;
    type: string;
    firstKeptEntryId?: string;
    targetId?: string;
    isDelete?: boolean;
    replacementContent?: unknown;
    message?: any;
  }> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type === "session") continue;
      if (
        rec.type === "compaction" ||
        rec.type === "context_edit" ||
        (rec.type === "message" && rec.message) ||
        typeof rec.id === "string" ||
        "parentId" in rec
      ) {
        const isEdit = rec.type === "context_edit";
        const isDelete = isEdit
          ? rec.replacement === null || rec.replacement === undefined
          : undefined;
        const replacementContent =
          isEdit && !isDelete && typeof rec.replacement === "object"
            ? rec.replacement.content
            : undefined;
        parsed.push({
          id: typeof rec.id === "string" ? rec.id : undefined,
          hasParentId: "parentId" in rec,
          parentId: typeof rec.parentId === "string" ? rec.parentId : null,
          type: String(rec.type ?? ""),
          firstKeptEntryId:
            typeof rec.firstKeptEntryId === "string" ? rec.firstKeptEntryId : undefined,
          targetId: typeof rec.targetId === "string" ? rec.targetId : undefined,
          isDelete,
          replacementContent,
          message: rec.message,
        });
      }
    } catch {
      // skip malformed line
    }
  }
  const nodes: SessionNode[] = [];
  const byId = new Map<string, SessionNode>();
  let prevId: string | null = null;
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    const id = p.id ?? `__seq_${i}`;
    // Preserve explicit `parentId` (including `null` branch roots) and explicit-ID roots;
    // chain entries lacking both `id` and `parentId` linearly onto the preceding entry.
    const parentId = p.hasParentId ? p.parentId : p.id !== undefined ? null : prevId;
    const node: SessionNode = {
      id,
      parentId,
      type: p.type,
      ...(p.firstKeptEntryId !== undefined ? { firstKeptEntryId: p.firstKeptEntryId } : {}),
      ...(p.targetId !== undefined ? { targetId: p.targetId } : {}),
      ...(p.isDelete !== undefined ? { isDelete: p.isDelete } : {}),
      ...(p.replacementContent !== undefined ? { replacementContent: p.replacementContent } : {}),
      message: p.message,
      children: [],
    };
    nodes.push(node);
    byId.set(id, node);
    prevId = id;
  }
  const roots: SessionNode[] = [];
  for (const node of nodes) {
    const parent = node.parentId !== null ? byId.get(node.parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * Iterative O(N log N) versioned descendant assistant count honoring Pi's `compaction.firstKeptEntryId`
 * and chained `context_edit` deletions/replacements (`buildSessionProjection`). Each message node receives
 * the turn count where its original content is projected, and each non-delete `context_edit` receives the
 * turn count where its replacement content is projected (including restorations after an earlier deletion).
 */
function computeDescendantAsstCounts(roots: readonly SessionNode[]): {
  counts: Map<SessionNode, number>;
  editTargets: Map<SessionNode, SessionNode>;
} {
  let nodeCount = 0;
  {
    const counted = new Set<SessionNode>();
    const st: SessionNode[] = [...roots];
    while (st.length > 0) {
      const cur = st.pop()!;
      if (counted.has(cur)) continue;
      counted.add(cur);
      nodeCount++;
      for (const ch of cur.children) {
        if (!counted.has(ch)) st.push(ch);
      }
    }
  }

  // 1-indexed Fenwick tree (BIT) supporting range +1 over active path depths and O(log N) point queries.
  const bit = new Int32Array(nodeCount + 3);
  const bitAdd = (pos1: number, delta: number): void => {
    for (let i = pos1; i < bit.length; i += i & -i) bit[i] += delta;
  };
  const bitRangeAdd = (l: number, r: number, delta: number): void => {
    if (l > r) return;
    bitAdd(l + 1, delta);
    bitAdd(r + 2, -delta);
  };
  const bitQuery = (depth: number): number => {
    let sum = 0;
    for (let i = depth + 1; i > 0; i -= i & -i) sum += bit[i];
    return sum;
  };

  const counts = new Map<SessionNode, number>();
  const editTargets = new Map<SessionNode, SessionNode>();
  const overriddenTurns = new Map<SessionNode, number>();
  const ownerStackByTarget = new Map<SessionNode, SessionNode[]>();
  const seen = new Set<SessionNode>();
  const path: SessionNode[] = [];
  const compactionStack: Array<{ idx: number; kIdx: number | undefined }> = [];
  const indexById = new Map<string, number>();
  const stack: Array<{
    node: SessionNode;
    phase: "enter" | "exit";
    enterVal?: number;
    prevIdIdx?: number;
    overrideTarget?: SessionNode;
    overridePrevOwner?: SessionNode;
    overrideTargetIdx?: number;
    overrideStartVal?: number;
  }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({ node: roots[i], phase: "enter" });
  }
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.phase === "exit") {
      const d = path.length - 1;
      const node = path.pop()!;
      if (top.overrideTarget !== undefined) {
        const subTurns = bitQuery(top.overrideTargetIdx!) - (top.overrideStartVal ?? 0);
        const ownTurns = Math.max(0, subTurns - (overriddenTurns.get(node) ?? 0));
        if (!node.isDelete && ownTurns > 0) {
          counts.set(node, ownTurns);
        }
        if (subTurns > 0 && top.overridePrevOwner !== undefined) {
          overriddenTurns.set(
            top.overridePrevOwner,
            (overriddenTurns.get(top.overridePrevOwner) ?? 0) + subTurns,
          );
        }
        const oStack = ownerStackByTarget.get(top.overrideTarget);
        if (oStack) {
          oStack.pop();
          if (oStack.length === 0) ownerStackByTarget.delete(top.overrideTarget);
        }
      } else {
        const totalKept = bitQuery(d) - (top.enterVal ?? 0);
        counts.set(node, Math.max(0, totalKept - (overriddenTurns.get(node) ?? 0)));
      }
      if (node.type === "compaction") compactionStack.pop();
      if (top.prevIdIdx !== undefined) indexById.set(node.id, top.prevIdIdx);
      else indexById.delete(node.id);
      continue;
    }
    const node = top.node;
    if (seen.has(node)) continue;
    seen.add(node);
    const d = path.length;
    const enterVal = bitQuery(d);
    const prevIdIdx = indexById.get(node.id);
    path.push(node);
    indexById.set(node.id, d);
    let overrideTarget: SessionNode | undefined;
    let overridePrevOwner: SessionNode | undefined;
    let overrideTargetIdx: number | undefined;
    let overrideStartVal: number | undefined;

    if (node.type === "compaction") {
      const firstKept = node.firstKeptEntryId;
      const rawK = firstKept !== undefined ? indexById.get(firstKept) : undefined;
      const kIdx = rawK !== undefined && rawK < d ? rawK : undefined;
      compactionStack.push({ idx: d, kIdx });
    } else if (node.type === "context_edit" && node.targetId !== undefined) {
      const tIdx = indexById.get(node.targetId);
      if (tIdx !== undefined && tIdx < d) {
        const targetNode = path[tIdx];
        editTargets.set(node, targetNode);
        let oStack = ownerStackByTarget.get(targetNode);
        if (!oStack) {
          oStack = [];
          ownerStackByTarget.set(targetNode, oStack);
        }
        overrideTarget = targetNode;
        overridePrevOwner = oStack.length > 0 ? oStack[oStack.length - 1] : targetNode;
        overrideTargetIdx = tIdx;
        overrideStartVal = bitQuery(tIdx);
        oStack.push(node);
      }
    } else if (node.type === "message" && node.message?.role === "assistant" && d > 0) {
      if (compactionStack.length === 0) {
        bitRangeAdd(0, d - 1, 1);
      } else {
        const latestComp = compactionStack[compactionStack.length - 1];
        const cIdx = latestComp.idx;
        const kIdx = latestComp.kIdx;
        if (cIdx + 1 <= d - 1) bitRangeAdd(cIdx + 1, d - 1, 1);
        if (kIdx !== undefined && kIdx <= cIdx - 1) bitRangeAdd(kIdx, cIdx - 1, 1);
      }
    }
    stack.push({
      node,
      phase: "exit",
      enterVal,
      prevIdIdx,
      overrideTarget,
      overridePrevOwner,
      overrideTargetIdx,
      overrideStartVal,
    });
    for (let i = node.children.length - 1; i >= 0; i--) {
      const ch = node.children[i];
      if (!seen.has(ch)) stack.push({ node: ch, phase: "enter" });
    }
  }
  return { counts, editTargets };
}

try {
  for (const file of recentReal) {
    const lines = readFileSync(file, "utf8").split("\n");
    const roots = buildSessionTree(lines);
    const { counts: descendantAsst, editTargets } = computeDescendantAsstCounts(roots);
    const visited = new Set<SessionNode>();

    const walkStack: Array<{
      node: SessionNode;
      callCmd: Map<string, string>;
      callCode: Map<string, string>;
    }> = [];
    for (let i = roots.length - 1; i >= 0; i--) {
      walkStack.push({ node: roots[i], callCmd: new Map(), callCode: new Map() });
    }

    while (walkStack.length > 0) {
      const item = walkStack.pop()!;
      const { node } = item;
      if (visited.has(node)) continue;
      visited.add(node);

      const callCmd = item.callCmd;
      const callCode = item.callCode;
      if (node.type === "context_edit" && !node.isDelete) {
        const target = editTargets.get(node);
        const tMsg = target?.type === "message" ? target.message : undefined;
        if (tMsg?.role === "toolResult") {
          const tn = String(tMsg.toolName ?? "");
          if (tn === "bash" || tn === "powershell" || tn === "codemode") {
            const rem = descendantAsst.get(node) ?? 0;
            if (rem > 0) {
              const { runs } = splitTextRuns(node.replacementContent);
              const replLen = runs.reduce((a, r) => a + r.length, 0);
              if (replLen > 0) {
                const b = buckets[tn] ?? {
                  calls: 0,
                  changed: 0,
                  rawChars: 0,
                  distilledChars: 0,
                  rawWeighted: 0,
                  distilledWeighted: 0,
                  escapeRemoved: 0,
                };
                buckets[tn] = b;
                b.rawWeighted += replLen * rem;
                b.distilledWeighted += replLen * rem;
              }
            }
          }
        }
      } else if (node.type !== "compaction") {
        const msg = node.type === "message" ? node.message : undefined;
        if (msg?.role === "assistant") {
          if (Array.isArray(msg.content)) {
            for (const blk of msg.content) {
              if (blk?.type === "toolCall" && blk.id) {
                if (blk.arguments?.command) callCmd.set(blk.id, String(blk.arguments.command));
                if (blk.arguments?.code) callCode.set(blk.id, String(blk.arguments.code));
              }
            }
          }
        } else if (msg?.role === "toolResult") {
          const tn = String(msg.toolName ?? "");
          if (tn === "bash" || tn === "powershell" || tn === "codemode") {
            const rem = descendantAsst.get(node) ?? 0;
            const { runs, hasNonText } = splitTextRuns(msg.content);
            const rawTotal = runs.reduce((a, r) => a + r.length, 0);
            if (runs.length > 0 && rawTotal > 0) {
              const b = buckets[tn] ?? {
                calls: 0,
                changed: 0,
                rawChars: 0,
                distilledChars: 0,
                rawWeighted: 0,
                distilledWeighted: 0,
                escapeRemoved: 0,
              };
              buckets[tn] = b;

              const rawFullPath =
                msg.details &&
                typeof msg.details === "object" &&
                typeof msg.details.fullOutputPath === "string"
                  ? msg.details.fullOutputPath
                  : undefined;
              const fullOutputPath =
                rawFullPath && isReadableRegularFile(rawFullPath) ? rawFullPath : undefined;
              const callerMaxOutputTokens =
                tn === "codemode" && msg.toolCallId
                  ? parseCallerMaxOutputTokens(callCode.get(msg.toolCallId))
                  : undefined;

              const outRuns: string[] = [];
              let changed = false;
              const stages: string[] = [];
              const replayBatch =
                tn === "codemode" ? createReplaySpillBatch(replaySpillDir) : undefined;
              const allowPartialMarkerSequence =
                tn === "codemode" && hasNonText && hasCompleteMarkerSequenceAcrossRuns(runs);

              for (let runIdx = 0; runIdx < runs.length; runIdx++) {
                const run = runs[runIdx];
                if (tn === "codemode") {
                  const res = distillCodemodeOutput(run, {
                    fullOutputPath: runIdx === 0 && !hasNonText ? fullOutputPath : undefined,
                    callerMaxOutputTokens,
                    spillDir: replaySpillDir,
                    spillBatch: replayBatch,
                    allowPartialMarkerSequence,
                  });
                  outRuns.push(res.text);
                  if (res.changed) {
                    changed = true;
                    stages.push(...res.stages);
                  }
                } else {
                  const res = distillShellOutput(run, {
                    command: msg.toolCallId ? callCmd.get(msg.toolCallId) : undefined,
                    isError: Boolean(msg.isError),
                  });
                  if (res.changed) {
                    if (res.lossy) {
                      if (!run.isWellFormed()) {
                        outRuns.push(run);
                        continue;
                      }
                      const verifiedFullPath =
                        fullOutputPath && fileContainsBody(fullOutputPath, stripShellFooter(run))
                          ? fullOutputPath
                          : undefined;
                      const spillRef = verifiedFullPath ?? planSpillPath(tn);
                      const savedPct = Math.round(
                        ((res.originalChars - res.distilledChars) / res.originalChars) * 100,
                      );
                      const notice = `\n[distilled ${res.stages.join("+")}: ${res.originalChars}→${res.distilledChars} chars (-${savedPct}%); raw: ${spillRef}]`;
                      const withNotice = `${res.text}${notice}`;
                      if (withNotice.length < run.length) {
                        outRuns.push(withNotice);
                        changed = true;
                        stages.push(...res.stages);
                      } else {
                        outRuns.push(run);
                      }
                    } else {
                      outRuns.push(res.text);
                      changed = true;
                      stages.push(...res.stages);
                    }
                  } else {
                    outRuns.push(run);
                  }
                }
              }

              const raw = runs.join("");
              const outText = outRuns.join("");

              b.calls++;
              if (changed) {
                b.changed++;
                const origEsc = (raw.match(/\\[nrt"]/g) ?? []).length;
                const nextEsc = (outText.match(/\\[nrt"]/g) ?? []).length;
                b.escapeRemoved += Math.max(0, origEsc - nextEsc);
              }
              b.rawChars += raw.length;
              b.distilledChars += outText.length;
              b.rawWeighted += raw.length * rem;
              b.distilledWeighted += outText.length * rem;
              for (const st of stages) stageCounts[st] = (stageCounts[st] ?? 0) + 1;
            }
          }
        }
      }

      for (let i = node.children.length - 1; i >= 0; i--) {
        const ch = node.children[i];
        if (node.children.length === 1 || i === 0) {
          walkStack.push({ node: ch, callCmd, callCode });
        } else {
          walkStack.push({ node: ch, callCmd: new Map(callCmd), callCode: new Map(callCode) });
        }
      }
    }
  }
} finally {
  rmSync(replaySpillDir, { recursive: true, force: true });
}

const elapsedMs = Math.round(performance.now() - t0);
console.log(`Replayed ${recentReal.length} real 30-day sessions in ${elapsedMs}ms\n`);

let totRaw = 0;
let totDist = 0;
let totRawW = 0;
let totDistW = 0;

for (const [tn, b] of Object.entries(buckets)) {
  totRaw += b.rawChars;
  totDist += b.distilledChars;
  totRawW += b.rawWeighted;
  totDistW += b.distilledWeighted;
  const rawPct = formatSavedPct(b.rawChars, b.distilledChars);
  const wPct = formatSavedPct(b.rawWeighted, b.distilledWeighted);
  console.log(
    `${tn.padEnd(11)} calls=${String(b.calls).padStart(5)} changed=${String(b.changed).padStart(4)} ` +
      `raw=${(b.rawChars / 1e6).toFixed(2)}M→${(b.distilledChars / 1e6).toFixed(2)}M (${rawPct}) | ` +
      `weighted=${(b.rawWeighted / 1e9).toFixed(3)}B→${(b.distilledWeighted / 1e9).toFixed(3)}B (${wPct}) | ` +
      `escapes_removed=${(b.escapeRemoved / 1e3).toFixed(1)}k`,
  );
}
console.log(
  `\nTOTAL       raw=${(totRaw / 1e6).toFixed(2)}M→${(totDist / 1e6).toFixed(2)}M (${formatSavedPct(totRaw, totDist)}) | ` +
    `weighted=${(totRawW / 1e9).toFixed(3)}B→${(totDistW / 1e9).toFixed(3)}B (${formatSavedPct(totRawW, totDistW)})`,
);
console.log("Stages fired:", stageCounts);
