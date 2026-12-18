import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, normalize, posix, relative, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths to Windows paths, matching Pi 1.7.0 `normalizeWindowsShellPath`. */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/** Infer the session's home directory from `sessionCwd` when replaying cross-platform sessions, falling back to `homedir()` only on matching OS. */
function inferSessionHomeDir(sessionCwd: string | null, isWinSession: boolean): string | null {
  if (isWinSession) {
    const winUser = sessionCwd
      ? /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)(?:[\\/]|$)/i.exec(sessionCwd)
      : null;
    if (winUser) return win32.normalize(winUser[1]);
    return process.platform === "win32" ? homedir() : null;
  }
  if (sessionCwd) {
    const posixUser = /^(\/(?:home|Users)\/[^/]+)(?:\/|$)/.exec(sessionCwd);
    if (posixUser) return posixUser[1];
    if (sessionCwd === "/root" || sessionCwd.startsWith("/root/")) return "/root";
  }
  return process.platform !== "win32" ? homedir() : null;
}

function resolveSessionPath(
  rawPath: string,
  sessionCwd: string | null,
): { display: string; key: string; baseName: string } {
  const isCwdWin = Boolean(
    sessionCwd && (/^[A-Za-z]:[\\/]/.test(sessionCwd) || sessionCwd.startsWith("\\\\")),
  );
  const isCwdPosix = Boolean(sessionCwd?.startsWith("/") && !/^[A-Za-z]:/.test(sessionCwd));
  const isWinSession = isCwdWin || (!isCwdPosix && process.platform === "win32");

  // Match Pi 1.7.0 `normalizePath` (`resolveToCwd` / `resolveReadPath`):
  // Unicode space normalization -> `@` prefix strip -> Windows shell path -> `~` home expansion -> `file://` URL.
  let cleaned = rawPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (cleaned.startsWith("@")) {
    cleaned = cleaned.slice(1);
  }
  if (isWinSession) {
    cleaned = normalizeWindowsShellPath(cleaned);
  }
  let unresolvedTilde = false;
  if (cleaned === "~" || cleaned.startsWith("~/") || (isWinSession && cleaned.startsWith("~\\"))) {
    const sessionHome = inferSessionHomeDir(sessionCwd, isWinSession);
    if (sessionHome !== null) {
      cleaned =
        cleaned === "~"
          ? sessionHome
          : isWinSession
            ? win32.join(sessionHome, cleaned.slice(2))
            : posix.join(sessionHome, cleaned.slice(2));
    } else {
      unresolvedTilde = true;
      const tail = cleaned === "~" ? "" : cleaned.slice(2);
      cleaned =
        tail === ""
          ? "~"
          : isWinSession
            ? `~\\${win32.normalize(tail)}`
            : `~/${posix.normalize(tail)}`;
    }
  }
  if (/^file:\/\//.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned, { windows: isWinSession });
    } catch {
      // Keep raw input if URL is malformed or incompatible with the session platform.
    }
  }
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\");
  const isPosixAbs = cleaned.startsWith("/") && !/^[A-Za-z]:/.test(cleaned);

  let resolved: string;
  let caseSensitive = false;
  let useWinBasename = false;
  if (unresolvedTilde) {
    resolved = cleaned;
    caseSensitive = !isWinSession;
    useWinBasename = isWinSession;
  } else if (isCwdWin && sessionCwd) {
    // Windows session: `win32.resolve` handles absolute (`C:\...`, `\\...`), drive-rooted (`/src/a.ts`), and relative paths.
    resolved = win32.resolve(sessionCwd, cleaned);
    useWinBasename = true;
  } else if (isCwdPosix && sessionCwd) {
    // POSIX session: preserve case sensitivity and literal backslashes/colons (e.g. `C:\a.ts` is a relative filename under `/repo`).
    resolved = posix.resolve(sessionCwd, cleaned);
    caseSensitive = true;
  } else if (isWinAbs) {
    resolved = win32.normalize(cleaned);
    useWinBasename = true;
  } else if (isPosixAbs) {
    resolved = posix.normalize(cleaned);
    caseSensitive = true;
  } else if (isAbsolute(cleaned) || !sessionCwd) {
    resolved = normalize(cleaned);
  } else {
    resolved = join(sessionCwd, cleaned);
  }
  const baseName = useWinBasename
    ? win32.basename(resolved)
    : caseSensitive
      ? posix.basename(resolved)
      : basename(resolved);
  return { display: resolved, key: caseSensitive ? resolved : resolved.toLowerCase(), baseName };
}

function collectJsonl(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) collectJsonl(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b: unknown) => {
        if (
          typeof b === "object" &&
          b !== null &&
          "type" in b &&
          b.type === "text" &&
          "text" in b
        ) {
          return String(b.text ?? "");
        }
        return "";
      })
      .join("");
  }
  return "";
}

function resolvePiAgentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!raw) return join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

const root = join(resolvePiAgentDir(), "sessions");
const files = collectJsonl(root).map((f) => ({ f, m: statSync(f).mtimeMs }));
const maxM = files.length > 0 ? Math.max(...files.map((x) => x.m)) : 0;
const recent = files
  .filter(
    (x) =>
      x.m >= maxM - 30 * 86_400_000 &&
      !relative(root, x.f).toLowerCase().includes("pi-hashline-edit"),
  )
  .map((x) => x.f);

// 1. Dissect ALL avoidable turn-count sinks + exact token cost of those turns!
interface TurnSink {
  turns: number;
  inputPlusCacheTokens: number;
  outputTokens: number;
  costUsd: number;
}
const sinks: Record<string, TurnSink> = {};
function addSink(name: string, u: any) {
  const s = sinks[name] ?? { turns: 0, inputPlusCacheTokens: 0, outputTokens: 0, costUsd: 0 };
  s.turns++;
  s.inputPlusCacheTokens += (u?.input || 0) + (u?.cacheRead || 0) + (u?.cacheWrite || 0);
  // Pi defines `usage.reasoning` as a subset of `usage.output`; never add them together.
  s.outputTokens += u?.output || 0;
  s.costUsd += Number(u?.cost?.total || 0);
  sinks[name] = s;
}

// 2. Dissect codemode content sources (what's inside the 50.3M chars / 3.225B weighted)
const cmBuckets: Record<string, { calls: number; raw: number; w: number }> = {};
function addCm(k: string, raw: number, w: number, incrementCalls = true) {
  const b = cmBuckets[k] ?? { calls: 0, raw: 0, w: 0 };
  if (incrementCalls) b.calls++;
  b.raw += raw;
  b.w += w;
  cmBuckets[k] = b;
}

function classifyCodemodeBucket(m: any): string {
  const det = m?.details || {};
  const nc = Array.isArray(det.nestedCalls?.calls)
    ? det.nestedCalls.calls
    : Array.isArray(det.calls)
      ? det.calls
      : [];
  const names = new Set<string>(nc.map((x: any) => String(x?.name || "")));
  if (
    names.has("fetch_content") ||
    names.has("get_search_content") ||
    names.has("web_search") ||
    names.has("google_search")
  ) {
    return "web_research";
  }
  if (
    names.size > 0 &&
    [...names].every((n) => n === "read" || n === "grep" || n === "find" || n === "ls")
  ) {
    return "pure_code_read_grep";
  }
  if (names.has("read") && (names.has("bash") || names.has("powershell"))) {
    return "mixed_shell_and_read";
  }
  if (names.size > 0 && [...names].every((n) => n === "bash" || n === "powershell")) {
    return "pure_shell_batch";
  }
  if (names.has("edit") || names.has("replace") || names.has("write")) {
    return "mutations_batch";
  }
  return "other_codemode";
}

// 3. Replay simulation: Cache-Safe Read Dedup Guard (direct read + AGENTS.md)
// + Stale Folding at Cold-Cache (>5min idle) or Pre-Compaction boundaries
let totalToolResultW = 0;
let dedupExactReadCalls = 0;
let dedupExactReadSavedRaw = 0;
let dedupExactReadSavedW = 0;
let dedupSameFileNoEditCalls = 0;
let dedupAgentsMdCalls = 0;
let dedupAgentsMdSavedW = 0;
let coldBoundaryStaleReadSavedW = 0;
let coldBoundaryStaleShellSavedW = 0;
let coldBoundaryEvents = 0;
let totalSessions = 0;
let totalTurns = 0;
let totalTokensAll = 0;
let totalCostAll = 0;

// 4. Web/Markdown HTML-chrome bloat check inside codemode + fetch_content/get_search_content
let webChromeCalls = 0;
let webChromeRawChars = 0;
let webChromeW = 0;

// 5. Collect top read files that exist on disk right now (for real pi-code-map benchmark!)
const existingReadFiles = new Map<
  string,
  { path: string; calls: number; rawChars: number; w: number; edited: boolean }
>();
const allEditedFiles = new Set<string>();

interface SessionNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly firstKeptEntryId?: string;
  readonly targetId?: string;
  readonly isDelete?: boolean;
  readonly replacementContent?: unknown;
  readonly message?: any;
  parentNode?: SessionNode;
  readonly children: SessionNode[];
}

interface IndexedListNode<T> {
  readonly id: string;
  value: T;
  prev: IndexedListNode<T> | null;
  next: IndexedListNode<T> | null;
}

/** Insertion-ordered doubly-linked list indexed by entry ID for strictly O(1) push, delete, and tail lookup. */
class IndexedList<T> {
  private readonly byId = new Map<string, IndexedListNode<T>>();
  private head: IndexedListNode<T> | null = null;
  private tail: IndexedListNode<T> | null = null;

  get size(): number {
    return this.byId.size;
  }

  last(): { id: string; value: T } | undefined {
    return this.tail ? { id: this.tail.id, value: this.tail.value } : undefined;
  }

  push(id: string, value: T): void {
    if (this.byId.has(id)) this.delete(id);
    const node: IndexedListNode<T> = { id, value, prev: this.tail, next: null };
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
    this.byId.set(id, node);
  }

  delete(id: string): boolean {
    const node = this.byId.get(id);
    if (!node) return false;
    this.byId.delete(id);
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    return true;
  }

  *entries(): IterableIterator<{ id: string; value: T }> {
    for (let cur = this.head; cur !== null; cur = cur.next) {
      yield { id: cur.id, value: cur.value };
    }
  }

  clone(cloneValue: (v: T) => T): IndexedList<T> {
    const copy = new IndexedList<T>();
    for (let cur = this.head; cur !== null; cur = cur.next) {
      copy.push(cur.id, cloneValue(cur.value));
    }
    return copy;
  }
}

interface ReadEntryMeta {
  readonly pathKey: string;
  readonly exactArgsKey: string;
  readonly agentsDigest?: string;
}

interface StaleReadDetail {
  readonly pathKey: string;
  readonly start: number;
  readonly end: number;
  readonly len: number;
  readonly writeEpoch: number;
  readonly seq: number;
}

interface ActiveReadRange {
  readonly start: number;
  readonly end: number;
  readonly len: number;
  readonly seq: number;
}

interface ReadTreeNode {
  readonly id: string;
  readonly value: ActiveReadRange;
  readonly prio: number;
  maxStart: number;
  minEnd: number;
  left: ReadTreeNode | null;
  right: ReadTreeNode | null;
}

let treapRngState = 0x9e3779b9;
function nextTreapPrio(): number {
  let x = treapRngState | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  treapRngState = x;
  return x >>> 0;
}

function pullReadNode(n: ReadTreeNode): void {
  n.maxStart = n.right ? n.right.maxStart : n.value.start;
  let me = n.value.end;
  if (n.left && n.left.minEnd < me) me = n.left.minEnd;
  if (n.right && n.right.minEnd < me) me = n.right.minEnd;
  n.minEnd = me;
}

function cmpReadKey(a: ActiveReadRange, b: ActiveReadRange): number {
  return a.start !== b.start ? a.start - b.start : a.seq - b.seq;
}

function mergeReadNodes(a: ReadTreeNode | null, b: ReadTreeNode | null): ReadTreeNode | null {
  if (!a) return b;
  if (!b) return a;
  if (a.prio > b.prio) {
    a.right = mergeReadNodes(a.right, b);
    pullReadNode(a);
    return a;
  }
  b.left = mergeReadNodes(a, b.left);
  pullReadNode(b);
  return b;
}

function splitReadNode(
  n: ReadTreeNode | null,
  key: ActiveReadRange,
): [ReadTreeNode | null, ReadTreeNode | null] {
  if (!n) return [null, null];
  if (cmpReadKey(n.value, key) < 0) {
    const [rl, rr] = splitReadNode(n.right, key);
    n.right = rl;
    pullReadNode(n);
    return [n, rr];
  }
  const [ll, lr] = splitReadNode(n.left, key);
  n.left = lr;
  pullReadNode(n);
  return [ll, n];
}

function cloneReadNode(n: ReadTreeNode | null): ReadTreeNode | null {
  if (!n) return null;
  return {
    id: n.id,
    value: { ...n.value },
    prio: n.prio,
    maxStart: n.maxStart,
    minEnd: n.minEnd,
    left: cloneReadNode(n.left),
    right: cloneReadNode(n.right),
  };
}

/**
 * Treap keyed by `(start, seq)` storing subtree `maxStart` and `minEnd` so ordinary sequential
 * read containment queries (`old.start >= rangeStart && old.end <= rangeEnd`) run in O(log N + K)
 * instead of scanning all active ranges per read.
 */
class ActiveReadTree {
  private root: ReadTreeNode | null = null;
  private readonly byId = new Map<string, ActiveReadRange>();

  get size(): number {
    return this.byId.size;
  }

  push(id: string, value: ActiveReadRange): void {
    if (this.byId.has(id)) this.delete(id);
    this.byId.set(id, value);
    const node: ReadTreeNode = {
      id,
      value,
      prio: nextTreapPrio(),
      maxStart: value.start,
      minEnd: value.end,
      left: null,
      right: null,
    };
    const [l, r] = splitReadNode(this.root, value);
    this.root = mergeReadNodes(mergeReadNodes(l, node), r);
  }

  delete(id: string): boolean {
    const val = this.byId.get(id);
    if (!val) return false;
    this.byId.delete(id);
    const erase = (n: ReadTreeNode | null): ReadTreeNode | null => {
      if (!n) return null;
      const c = cmpReadKey(val, n.value);
      if (c === 0) return mergeReadNodes(n.left, n.right);
      if (c < 0) n.left = erase(n.left);
      else n.right = erase(n.right);
      pullReadNode(n);
      return n;
    };
    this.root = erase(this.root);
    return true;
  }

  collectContained(
    rangeStart: number,
    rangeEnd: number,
  ): Array<{ id: string; value: ActiveReadRange }> {
    const out: Array<{ id: string; value: ActiveReadRange }> = [];
    const visit = (n: ReadTreeNode | null): void => {
      if (!n || n.maxStart < rangeStart || n.minEnd > rangeEnd) return;
      if (n.value.start >= rangeStart) {
        visit(n.left);
        if (n.value.end <= rangeEnd) {
          out.push({ id: n.id, value: n.value });
        }
      }
      visit(n.right);
    };
    visit(this.root);
    return out;
  }

  *entries(): IterableIterator<{ id: string; value: ActiveReadRange }> {
    for (const [id, value] of this.byId) {
      yield { id, value };
    }
  }

  clone(): ActiveReadTree {
    const copy = new ActiveReadTree();
    copy.root = cloneReadNode(this.root);
    for (const [id, value] of this.byId) {
      copy.byId.set(id, { ...value });
    }
    return copy;
  }
}

interface BranchState {
  callInfo: Map<string, { name: string; args: any }>;
  activeExactReads: Map<string, Map<string, IndexedList<string>>>;
  readEntryMeta: Map<string, ReadEntryMeta>;
  seenAgentsDigests: Map<string, Set<string>>;
  activeFileReads: Map<string, ActiveReadTree>;
  readCoveredBy: Map<string, string[]>;
  staleReadDetails: Map<string, StaleReadDetail>;
  writeEpochByPath: Map<string, number>;
  readSeq: number;
  activeCmdRuns: Map<string, IndexedList<number>>;
  shellEntryCmd: Map<string, string>;
  staleReadEntries: Map<string, number>;
  staleShellEntries: Map<string, number>;
  staleReadPool: number;
  staleShellPool: number;
  prevTurnTools: string[];
  currentTurnErrorIds: Set<string>;
  currentTurnOriginalErrorIds: Set<string>;
  prevTurnEditFile: string | null;
  prevTurnReadFile: string | null;
  prevTs: number | null;
}

function createFreshBranchState(): BranchState {
  return {
    callInfo: new Map(),
    activeExactReads: new Map(),
    readEntryMeta: new Map(),
    seenAgentsDigests: new Map(),
    activeFileReads: new Map(),
    readCoveredBy: new Map(),
    staleReadDetails: new Map(),
    writeEpochByPath: new Map(),
    readSeq: 0,
    activeCmdRuns: new Map(),
    shellEntryCmd: new Map(),
    staleReadEntries: new Map(),
    staleShellEntries: new Map(),
    staleReadPool: 0,
    staleShellPool: 0,
    prevTurnTools: [],
    currentTurnErrorIds: new Set(),
    currentTurnOriginalErrorIds: new Set(),
    prevTurnEditFile: null,
    prevTurnReadFile: null,
    prevTs: null,
  };
}

function cloneBranchState(s: BranchState): BranchState {
  return {
    callInfo: new Map(s.callInfo),
    activeExactReads: new Map(
      [...s.activeExactReads].map(([k, m]) => [
        k,
        new Map([...m].map(([ek, list]) => [ek, list.clone((v) => v)])),
      ]),
    ),
    readEntryMeta: new Map(s.readEntryMeta),
    seenAgentsDigests: new Map([...s.seenAgentsDigests].map(([d, ids]) => [d, new Set(ids)])),
    activeFileReads: new Map([...s.activeFileReads].map(([k, tree]) => [k, tree.clone()])),
    readCoveredBy: new Map([...s.readCoveredBy].map(([k, arr]) => [k, [...arr]])),
    staleReadDetails: new Map([...s.staleReadDetails].map(([k, v]) => [k, { ...v }])),
    writeEpochByPath: new Map(s.writeEpochByPath),
    readSeq: s.readSeq,
    activeCmdRuns: new Map([...s.activeCmdRuns].map(([k, list]) => [k, list.clone((len) => len)])),
    shellEntryCmd: new Map(s.shellEntryCmd),
    staleReadEntries: new Map(s.staleReadEntries),
    staleShellEntries: new Map(s.staleShellEntries),
    staleReadPool: s.staleReadPool,
    staleShellPool: s.staleShellPool,
    prevTurnTools: [...s.prevTurnTools],
    currentTurnErrorIds: new Set(s.currentTurnErrorIds),
    currentTurnOriginalErrorIds: new Set(s.currentTurnOriginalErrorIds),
    prevTurnEditFile: s.prevTurnEditFile,
    prevTurnReadFile: s.prevTurnReadFile,
    prevTs: s.prevTs,
  };
}

/**
 * Apply a `context_edit` targeting `targetId` in strictly O(1) without walking ancestors or disturbing
 * unrelated turn state. Distinguishes `replacement: null` deletion from non-null content replacement
 * (including restoring `isError` if a later replacement undoes a deletion), and un-stales surviving
 * predecessors when a covering read or newest shell run is deleted.
 */
function applyContextEditInPlace(state: BranchState, targetId: string, isDelete: boolean): void {
  if (isDelete) {
    state.currentTurnErrorIds.delete(targetId);
  } else if (state.currentTurnOriginalErrorIds.has(targetId)) {
    state.currentTurnErrorIds.add(targetId);
  }

  const staleReadLen = state.staleReadEntries.get(targetId);
  if (staleReadLen !== undefined) {
    state.staleReadPool = Math.max(0, state.staleReadPool - staleReadLen);
    state.staleReadEntries.delete(targetId);
  }
  state.staleReadDetails.delete(targetId);

  const staleShellLen = state.staleShellEntries.get(targetId);
  if (staleShellLen !== undefined) {
    state.staleShellPool = Math.max(0, state.staleShellPool - staleShellLen);
    state.staleShellEntries.delete(targetId);
  }

  const readMeta = state.readEntryMeta.get(targetId);
  if (readMeta) {
    state.readEntryMeta.delete(targetId);
    const pathExactMap = state.activeExactReads.get(readMeta.pathKey);
    if (pathExactMap) {
      const list = pathExactMap.get(readMeta.exactArgsKey);
      if (list) {
        list.delete(targetId);
        if (list.size === 0) pathExactMap.delete(readMeta.exactArgsKey);
      }
      if (pathExactMap.size === 0) state.activeExactReads.delete(readMeta.pathKey);
    }
    if (readMeta.agentsDigest) {
      const ids = state.seenAgentsDigests.get(readMeta.agentsDigest);
      if (ids) {
        ids.delete(targetId);
        if (ids.size === 0) state.seenAgentsDigests.delete(readMeta.agentsDigest);
      }
    }
    const ranges = state.activeFileReads.get(readMeta.pathKey);
    if (ranges) {
      ranges.delete(targetId);
      if (ranges.size === 0) state.activeFileReads.delete(readMeta.pathKey);
    }
  }

  // If this deleted read had superseded earlier reads, un-stale any surviving covered reads that
  // were NOT invalidated by a later write (`writeEpoch`) and are NOT covered by any strictly newer
  // surviving read (either pre-existing active or restored in the same batch). Combine both sets
  // into a single O((A + C) log(A + C)) descending-`seq` prefix-max Fenwick sweep per file path.
  const coveredReads = state.readCoveredBy.get(targetId);
  if (coveredReads) {
    state.readCoveredBy.delete(targetId);
    const byPath = new Map<
      string,
      Array<{ id: string; det: StaleReadDetail; oldStaleLen: number }>
    >();
    for (const oldId of coveredReads) {
      const oldStaleLen = state.staleReadEntries.get(oldId);
      const det = state.staleReadDetails.get(oldId);
      if (oldStaleLen === undefined || !det) continue;
      if ((state.writeEpochByPath.get(det.pathKey) ?? 0) !== det.writeEpoch) continue;
      let arr = byPath.get(det.pathKey);
      if (!arr) {
        arr = [];
        byPath.set(det.pathKey, arr);
      }
      arr.push({ id: oldId, det, oldStaleLen });
    }
    const finalRestore: Array<{ id: string; det: StaleReadDetail; oldStaleLen: number }> = [];
    type SweepItem =
      | {
          readonly kind: "active";
          readonly id: string;
          readonly start: number;
          readonly end: number;
          readonly seq: number;
        }
      | {
          readonly kind: "cand";
          readonly id: string;
          readonly start: number;
          readonly end: number;
          readonly seq: number;
          readonly det: StaleReadDetail;
          readonly oldStaleLen: number;
        };
    for (const [pathKey, candidates] of byPath) {
      const existingRanges = state.activeFileReads.get(pathKey);
      if ((!existingRanges || existingRanges.size === 0) && candidates.length === 1) {
        finalRestore.push(candidates[0]);
        continue;
      }
      const events: SweepItem[] = [];
      if (existingRanges && existingRanges.size > 0) {
        for (const active of existingRanges.entries()) {
          events.push({
            kind: "active",
            id: active.id,
            start: active.value.start,
            end: active.value.end,
            seq: active.value.seq,
          });
        }
      }
      for (const c of candidates) {
        events.push({
          kind: "cand",
          id: c.id,
          start: c.det.start,
          end: c.det.end,
          seq: c.det.seq,
          det: c.det,
          oldStaleLen: c.oldStaleLen,
        });
      }
      events.sort((a, b) => b.seq - a.seq);
      const uniqStarts = [...new Set(events.map((e) => e.start))].sort((a, b) => a - b);
      const startRank = new Map<number, number>();
      for (let i = 0; i < uniqStarts.length; i++) startRank.set(uniqStarts[i], i + 1);
      const m = uniqStarts.length;
      const bitEnd = new Array<number>(m + 1).fill(-Infinity);
      const bitId = new Array<string>(m + 1).fill("");
      const bitQueryMax = (idx: number): { maxEnd: number; coverId: string } => {
        let bestEnd = -Infinity;
        let bestId = "";
        for (let i = idx; i > 0; i -= i & -i) {
          if (bitEnd[i] > bestEnd) {
            bestEnd = bitEnd[i];
            bestId = bitId[i];
          }
        }
        return { maxEnd: bestEnd, coverId: bestId };
      };
      const bitUpdateMax = (idx: number, endVal: number, idVal: string): void => {
        for (let i = idx; i <= m; i += i & -i) {
          if (endVal > bitEnd[i]) {
            bitEnd[i] = endVal;
            bitId[i] = idVal;
          }
        }
      };
      for (const ev of events) {
        const r = startRank.get(ev.start)!;
        if (ev.kind === "active") {
          bitUpdateMax(r, ev.end, ev.id);
        } else {
          const { maxEnd, coverId } = bitQueryMax(r);
          if (maxEnd >= ev.end && coverId) {
            const list = state.readCoveredBy.get(coverId);
            if (list) list.push(ev.id);
            else state.readCoveredBy.set(coverId, [ev.id]);
          } else {
            finalRestore.push({ id: ev.id, det: ev.det, oldStaleLen: ev.oldStaleLen });
            bitUpdateMax(r, ev.end, ev.id);
          }
        }
      }
    }
    for (const { id: oldId, det, oldStaleLen } of finalRestore) {
      state.staleReadPool = Math.max(0, state.staleReadPool - oldStaleLen);
      state.staleReadEntries.delete(oldId);
      state.staleReadDetails.delete(oldId);
      let ranges = state.activeFileReads.get(det.pathKey);
      if (!ranges) {
        ranges = new ActiveReadTree();
        state.activeFileReads.set(det.pathKey, ranges);
      }
      ranges.push(oldId, { start: det.start, end: det.end, len: det.len, seq: det.seq });
    }
  }

  const cmdKey = state.shellEntryCmd.get(targetId);
  if (cmdKey !== undefined) {
    state.shellEntryCmd.delete(targetId);
    const runs = state.activeCmdRuns.get(cmdKey);
    if (runs) {
      const wasLatest = runs.last()?.id === targetId;
      runs.delete(targetId);
      if (runs.size === 0) {
        state.activeCmdRuns.delete(cmdKey);
      } else if (wasLatest) {
        const survivingLatest = runs.last();
        if (survivingLatest) {
          const prevStaleLen = state.staleShellEntries.get(survivingLatest.id);
          if (prevStaleLen !== undefined) {
            state.staleShellPool = Math.max(0, state.staleShellPool - prevStaleLen);
            state.staleShellEntries.delete(survivingLatest.id);
          }
        }
      }
    }
  }
}

function buildSessionTree(lines: readonly string[]): {
  roots: SessionNode[];
  sessionCwd: string | null;
} {
  let sessionCwd: string | null = null;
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
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (r.type === "session" && typeof r.cwd === "string" && r.cwd.trim().length > 0) {
        // Preserve exact POSIX cwd (including significant trailing/leading spaces) after validating non-blankness.
        sessionCwd = r.cwd;
      } else if (
        r.type === "compaction" ||
        r.type === "context_edit" ||
        (r.type === "message" && r.message) ||
        typeof r.id === "string" ||
        "parentId" in r
      ) {
        const isEdit = r.type === "context_edit";
        const isDelete = isEdit ? r.replacement === null || r.replacement === undefined : undefined;
        const replacementContent =
          isEdit && !isDelete && typeof r.replacement === "object"
            ? r.replacement.content
            : undefined;
        parsed.push({
          id: typeof r.id === "string" ? r.id : undefined,
          hasParentId: "parentId" in r,
          parentId: typeof r.parentId === "string" ? r.parentId : null,
          type: String(r.type ?? ""),
          firstKeptEntryId: typeof r.firstKeptEntryId === "string" ? r.firstKeptEntryId : undefined,
          targetId: typeof r.targetId === "string" ? r.targetId : undefined,
          isDelete,
          replacementContent,
          message: r.message,
        });
      }
    } catch {}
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
    if (parent && parent !== node) {
      node.parentNode = parent;
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return { roots, sessionCwd };
}

/**
 * Iterative O(N log N) versioned descendant assistant count honoring Pi's `compaction.firstKeptEntryId`
 * and chained `context_edit` deletions/replacements (`buildSessionProjection`).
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

/**
 * Infer effective `[start, end]` read range from call arguments + Pi truncation/continuation footers.
 * Returns `null` when Pi emitted only its oversized-first-line warning (`firstLineExceedsLimit`),
 * which contains zero lines of file content and must contribute no coverage.
 */
function inferReadRange(
  args: any,
  raw: string,
  details?: any,
): { start: number; end: number } | null {
  const rangeStart =
    typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 1
      ? Math.floor(args.offset)
      : 1;
  if (details?.truncation?.firstLineExceedsLimit === true) {
    return null;
  }
  // Match Pi 1.7.0 `read.js:250` & `truncate.js:formatSize` exact `firstLineExceedsLimit` warning:
  // `DEFAULT_MAX_BYTES = 51200 = 50.0KB`, canonical decimal with no leading zeros (`[1-9]\d*\.\d`),
  // `KB` in `[50.0, 1024.0]` (switches to `MB` at 1 MiB), `MB >= 1.0`, exact `50.0KB limit`, `head -c 51200`,
  // canonical matching line numbers (`=== rangeStart`), and matching `args.path`.
  const firstLineMatch =
    /^\[Line ([1-9]\d*) is ([1-9]\d*\.\d)(KB|MB), exceeds 50\.0KB limit\. Use bash: sed -n '([1-9]\d*)p' ([^\r\n]+) \| head -c 51200\]$/.exec(
      raw,
    );
  if (firstLineMatch) {
    const lineNo = Number.parseInt(firstLineMatch[1], 10);
    const sizeNum = Number.parseFloat(firstLineMatch[2]);
    const sizeUnit = firstLineMatch[3];
    const sedLineNo = Number.parseInt(firstLineMatch[4], 10);
    const noticePath = firstLineMatch[5];
    const validPiSize = sizeUnit === "MB" ? sizeNum >= 1.0 : sizeNum >= 50.0 && sizeNum <= 1024.0;
    const pathMatches = typeof args.path !== "string" || noticePath === args.path;
    if (lineNo === rangeStart && sedLineNo === rangeStart && validPiSize && pathMatches) {
      return null;
    }
  }
  if (
    typeof args.limit === "number" &&
    Number.isFinite(args.limit) &&
    Math.floor(args.limit) === 0
  ) {
    // Pi 1.7.0 `read` with `limit: 0` returns zero lines of file content (negative limits slice from EOF).
    return null;
  }
  if (details?.truncation?.truncated === true && details.truncation.outputLines === 0) {
    return null;
  }
  const hasNegativeLimit =
    typeof args.limit === "number" && Number.isFinite(args.limit) && Math.floor(args.limit) < 0;
  const requestedEnd =
    typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit >= 1
      ? rangeStart + Math.floor(args.limit) - 1
      : Infinity;
  let footerEnd = Infinity;
  // Match Pi 1.7.0 `read.js` exact continuation footers (`DEFAULT_MAX_LINES = 2000`, `DEFAULT_MAX_BYTES = 50.0KB`):
  // canonical non-zero-padded line numbers (`[1-9]\d*`), exact `(50.0KB limit)` for byte truncation,
  // ASCII hyphen, and no trailing whitespace.
  const showingFooter =
    /\n\n\[Showing lines ([1-9]\d*)-([1-9]\d*) of ([1-9]\d*)( \(50\.0KB limit\))?\. Use offset=([1-9]\d*) to continue\.\]$/.exec(
      raw,
    );
  const offsetFooter =
    /\n\n\[([1-9]\d*) more lines in file\. Use offset=([1-9]\d*) to continue\.\]$/.exec(raw);
  const negLimitFooter = hasNegativeLimit
    ? /\n\n\[([1-9]\d*) more lines in file\. Use offset=(-?\d+) to continue\.\]$/.exec(raw)
    : null;
  if (
    details?.truncation?.truncated === true &&
    typeof details.truncation.outputLines === "number" &&
    Number.isFinite(details.truncation.outputLines) &&
    details.truncation.outputLines >= 1
  ) {
    footerEnd = rangeStart + Math.floor(details.truncation.outputLines) - 1;
  } else if (showingFooter) {
    const sStart = Number.parseInt(showingFooter[1], 10);
    const sEnd = Number.parseInt(showingFooter[2], 10);
    const sTotal = Number.parseInt(showingFooter[3], 10);
    const hasByteLimit = Boolean(showingFooter[4]);
    const nextOffset = Number.parseInt(showingFooter[5], 10);
    const payload = raw.slice(0, showingFooter.index);
    const payloadLines = payload.split("\n").length;
    const validLimitShape = hasByteLimit
      ? payloadLines <= 2000 && Buffer.byteLength(payload, "utf8") <= 50 * 1024
      : payloadLines === 2000;
    if (
      validLimitShape &&
      sStart === rangeStart &&
      sEnd >= sStart &&
      sTotal > sEnd &&
      nextOffset === sEnd + 1 &&
      payloadLines === sEnd - sStart + 1
    ) {
      footerEnd = sEnd;
    } else {
      footerEnd = rangeStart + Math.max(1, raw.split("\n").length) - 1;
    }
  } else if (hasNegativeLimit && negLimitFooter) {
    // Pi 1.7.0 `read.js` with negative `limit` slices `lines.slice(startLine, limit)` while computing
    // `nextOffset = startLine + limit + 1` (e.g. `offset=0` for `limit=-1`). Coverage equals the returned payload lines.
    const nextOffset = Number.parseInt(negLimitFooter[2], 10);
    const payload = raw.slice(0, negLimitFooter.index);
    const payloadLines = payload.length === 0 ? 0 : payload.split("\n").length;
    if (
      nextOffset === rangeStart + Math.floor(args.limit) ||
      payloadLines === nextOffset - rangeStart
    ) {
      if (payloadLines === 0) return null;
      footerEnd = rangeStart + payloadLines - 1;
    } else {
      footerEnd = rangeStart + Math.max(1, raw.split("\n").length) - 1;
    }
  } else if (requestedEnd < Infinity && offsetFooter) {
    const remaining = Number.parseInt(offsetFooter[1], 10);
    const nextOffset = Number.parseInt(offsetFooter[2], 10);
    const payload = raw.slice(0, offsetFooter.index);
    const payloadLines = payload.length === 0 ? 0 : payload.split("\n").length;
    if (
      remaining >= 1 &&
      nextOffset === requestedEnd + 1 &&
      payloadLines === nextOffset - rangeStart
    ) {
      footerEnd = nextOffset - 1;
    } else {
      footerEnd = rangeStart + Math.max(1, raw.split("\n").length) - 1;
    }
  } else {
    // Complete read reaching EOF (no genuine Pi continuation footer): exact covered end line matches returned line count.
    footerEnd = rangeStart + Math.max(1, raw.split("\n").length) - 1;
  }
  return { start: rangeStart, end: Math.min(requestedEnd, footerEnd) };
}

/**
 * Rebuild branch read/call/turn state from the active Pi context slice at a `compaction` boundary,
 * honoring `firstKeptEntryId`, `context_edit` removals, historical cold-cache pool resets, turn history,
 * and identical footer range inference.
 */
function rebuildBranchStateAtNode(
  boundaryNode: SessionNode,
  sessionCwd: string | null,
  coldClearedNodes: ReadonlySet<SessionNode>,
): BranchState {
  const next = createFreshBranchState();
  if (!boundaryNode.firstKeptEntryId) return next;

  // Walk backwards from the compaction boundary and STOP immediately once `firstKeptEntryId` is reached
  // so discarded prefix history is never scanned.
  const revKept: SessionNode[] = [];
  let foundKept = false;
  let cur: SessionNode | undefined = boundaryNode.parentNode;
  while (cur) {
    revKept.push(cur);
    if (cur.id === boundaryNode.firstKeptEntryId) {
      foundKept = true;
      break;
    }
    cur = cur.parentNode;
  }
  if (!foundKept) return next;
  revKept.reverse();
  const activeSlice = revKept;

  // Resolve the latest effective `context_edit` per target in `activeSlice` (so a later replacement restores an earlier deletion).
  const latestEditByTarget = new Map<string, SessionNode>();
  for (const kn of activeSlice) {
    if (kn.type === "context_edit" && kn.targetId) {
      latestEditByTarget.set(kn.targetId, kn);
    }
  }
  for (const kn of activeSlice) {
    if (kn.type !== "message" || !kn.message) continue;
    const effectiveEdit = latestEditByTarget.get(kn.id);
    const m = kn.message;
    if (effectiveEdit?.isDelete) {
      if (m.role === "toolResult") {
        // Preserve original error identity across compaction so a post-compaction non-null replacement can reactivate `isError`.
        if (m.isError) {
          next.currentTurnOriginalErrorIds.add(kn.id);
        } else {
          // A successful disk write still occurred even if its result message was deleted from context.
          const tn = String(m.toolName || "");
          const ci = m.toolCallId ? next.callInfo.get(m.toolCallId) : undefined;
          const args = ci?.args || {};
          if (["edit", "replace", "write"].includes(tn) && typeof args.path === "string") {
            const np = resolveSessionPath(args.path, sessionCwd).key;
            next.writeEpochByPath.set(np, (next.writeEpochByPath.get(np) ?? 0) + 1);
            next.activeExactReads.delete(np);
            const existing = next.activeFileReads.get(np);
            if (existing) {
              for (const old of existing.entries()) {
                next.staleReadPool += old.value.len;
                next.staleReadEntries.set(old.id, old.value.len);
              }
              next.activeFileReads.delete(np);
            }
          }
        }
      }
      continue;
    }
    if (m.role === "assistant") {
      const ts = typeof m.timestamp === "number" ? m.timestamp : null;
      if (
        coldClearedNodes.has(kn) ||
        (ts !== null && next.prevTs !== null && ts - next.prevTs > 300_000)
      ) {
        next.staleReadPool = 0;
        next.staleReadEntries.clear();
        next.staleReadDetails.clear();
        next.readCoveredBy.clear();
        next.staleShellPool = 0;
        next.staleShellEntries.clear();
      }
      next.prevTs = ts;
      const tools: Array<{ name: string; args: any }> = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === "toolCall") {
            const tn = String(b.name || "");
            const ta = b.arguments || {};
            tools.push({ name: tn, args: ta });
            if (b.id) next.callInfo.set(b.id, { name: tn, args: ta });
          }
        }
      }
      const tNames = tools.map((t) => t.name);
      if (tNames.length === 1 && tNames[0] === "read" && typeof tools[0].args?.path === "string") {
        next.prevTurnReadFile = resolveSessionPath(tools[0].args.path, sessionCwd).key;
      } else {
        next.prevTurnReadFile = null;
      }
      if (tNames.length === 1 && ["edit", "replace", "write"].includes(tNames[0])) {
        next.prevTurnEditFile =
          typeof tools[0].args?.path === "string"
            ? resolveSessionPath(tools[0].args.path, sessionCwd).key
            : null;
      } else {
        next.prevTurnEditFile = null;
      }
      next.prevTurnTools = tNames;
      next.currentTurnErrorIds.clear();
      next.currentTurnOriginalErrorIds.clear();
    } else if (m.role === "toolResult") {
      if (m.isError) {
        next.currentTurnErrorIds.add(kn.id);
        next.currentTurnOriginalErrorIds.add(kn.id);
      }
      const tn = String(m.toolName || "");
      const ci = m.toolCallId ? next.callInfo.get(m.toolCallId) : undefined;
      const args = ci?.args || {};
      if (
        ["edit", "replace", "write"].includes(tn) &&
        !m.isError &&
        typeof args.path === "string"
      ) {
        // Apply write invalidation even when the write result's displayed content was replaced via `context_edit`.
        const np = resolveSessionPath(args.path, sessionCwd).key;
        next.writeEpochByPath.set(np, (next.writeEpochByPath.get(np) ?? 0) + 1);
        next.activeExactReads.delete(np);
        const existing = next.activeFileReads.get(np);
        if (existing) {
          for (const old of existing.entries()) {
            next.staleReadPool += old.value.len;
            next.staleReadEntries.set(old.id, old.value.len);
          }
          next.activeFileReads.delete(np);
        }
        continue;
      }
      if (effectiveEdit !== undefined) continue;
      if (tn === "read" && !m.isError && typeof args.path === "string") {
        const { key: np, baseName } = resolveSessionPath(args.path, sessionCwd);
        const exactArgsKey = `${args.offset ?? 1}|${args.limit ?? "def"}|${args.anchors ?? true}`;
        const contentDigest = createHash("sha256")
          .update(JSON.stringify(m.content ?? ""))
          .digest("hex");
        const isAgents = baseName.toLowerCase() === "agents.md";
        if (isAgents) {
          let ids = next.seenAgentsDigests.get(contentDigest);
          if (!ids) {
            ids = new Set<string>();
            next.seenAgentsDigests.set(contentDigest, ids);
          }
          ids.add(kn.id);
        }
        next.readEntryMeta.set(kn.id, {
          pathKey: np,
          exactArgsKey,
          ...(isAgents ? { agentsDigest: contentDigest } : {}),
        });
        let pathExactMap = next.activeExactReads.get(np);
        if (!pathExactMap) {
          pathExactMap = new Map<string, IndexedList<string>>();
          next.activeExactReads.set(np, pathExactMap);
        }
        let exactList = pathExactMap.get(exactArgsKey);
        if (!exactList) {
          exactList = new IndexedList<string>();
          pathExactMap.set(exactArgsKey, exactList);
        }
        exactList.push(kn.id, contentDigest);
        const raw = textOf(m.content);
        const inferredRange = inferReadRange(args, raw, m.details);
        if (inferredRange !== null) {
          const { start: rangeStart, end: rangeEnd } = inferredRange;
          const seq = ++next.readSeq;
          let ranges = next.activeFileReads.get(np);
          if (ranges && ranges.size > 0) {
            const covered = ranges.collectContained(rangeStart, rangeEnd);
            const coveredIds: string[] = [];
            const curWriteEpoch = next.writeEpochByPath.get(np) ?? 0;
            for (const old of covered) {
              next.staleReadPool += old.value.len;
              next.staleReadEntries.set(old.id, old.value.len);
              next.staleReadDetails.set(old.id, {
                pathKey: np,
                start: old.value.start,
                end: old.value.end,
                len: old.value.len,
                writeEpoch: curWriteEpoch,
                seq: old.value.seq,
              });
              coveredIds.push(old.id);
            }
            for (const id of coveredIds) ranges.delete(id);
            if (coveredIds.length > 0) next.readCoveredBy.set(kn.id, coveredIds);
            ranges.push(kn.id, { start: rangeStart, end: rangeEnd, len: raw.length, seq });
          } else {
            ranges = new ActiveReadTree();
            ranges.push(kn.id, { start: rangeStart, end: rangeEnd, len: raw.length, seq });
            next.activeFileReads.set(np, ranges);
          }
        }
      } else if ((tn === "bash" || tn === "powershell") && typeof args.command === "string") {
        const ck = args.command.trim();
        const clen = textOf(m.content).length;
        next.shellEntryCmd.set(kn.id, ck);
        let runs = next.activeCmdRuns.get(ck);
        if (!runs) {
          runs = new IndexedList<number>();
          next.activeCmdRuns.set(ck, runs);
        }
        const prevLatest = runs.last();
        if (prevLatest) {
          next.staleShellPool += prevLatest.value;
          next.staleShellEntries.set(prevLatest.id, prevLatest.value);
        }
        runs.push(kn.id, clen);
      }
    }
  }
  return next;
}

interface ColdFoldItem {
  readonly entryId: string;
  readonly len: number;
  readonly kind: "read" | "shell";
}

/**
 * Score exact cold-boundary stale folding savings in strictly O(N log N) via a Fenwick tree so each
 * stale entry is weighted ONLY over the turns from its cold assistant turn onward where THAT specific
 * entry actually stays in projected context (stopping if a later compaction drops it or an edit modifies it).
 */
function scoreColdBoundarySavings(
  roots: readonly SessionNode[],
  coldEventsAtNode: ReadonlyMap<SessionNode, readonly ColdFoldItem[]>,
): { readSavedW: number; shellSavedW: number } {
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

  let readSavedW = 0;
  let shellSavedW = 0;
  const cancelledForTarget = new Map<SessionNode, number>();
  const activeEditTargets = new Set<SessionNode>();
  const seen = new Set<SessionNode>();
  const path: SessionNode[] = [];
  const compactionStack: Array<{ idx: number; kIdx: number | undefined }> = [];
  const indexById = new Map<string, number>();

  interface PendingColdCheck {
    readonly targetNode: SessionNode;
    readonly tIdx: number;
    readonly len: number;
    readonly kind: "read" | "shell";
    readonly startVal: number;
    readonly cancelStart: number;
  }

  const stack: Array<{
    node: SessionNode;
    phase: "enter" | "exit";
    prevIdIdx?: number;
    coldChecks?: PendingColdCheck[];
    editTarget?: SessionNode;
    editTargetIdx?: number;
    editStartVal?: number;
  }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({ node: roots[i], phase: "enter" });
  }
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.phase === "exit") {
      const node = path.pop()!;
      if (top.coldChecks) {
        for (const c of top.coldChecks) {
          const postTurns = Math.max(
            0,
            bitQuery(c.tIdx) -
              c.startVal -
              ((cancelledForTarget.get(c.targetNode) ?? 0) - c.cancelStart),
          );
          const totalTurns = 1 + postTurns;
          if (c.kind === "read") readSavedW += c.len * totalTurns;
          else shellSavedW += c.len * totalTurns;
        }
      }
      if (top.editTarget !== undefined) {
        const subTurns = bitQuery(top.editTargetIdx!) - (top.editStartVal ?? 0);
        if (subTurns > 0) {
          cancelledForTarget.set(
            top.editTarget,
            (cancelledForTarget.get(top.editTarget) ?? 0) + subTurns,
          );
        }
        activeEditTargets.delete(top.editTarget);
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
    const prevIdIdx = indexById.get(node.id);
    path.push(node);
    indexById.set(node.id, d);

    let coldChecks: PendingColdCheck[] | undefined;
    let editTarget: SessionNode | undefined;
    let editTargetIdx: number | undefined;
    let editStartVal: number | undefined;

    if (node.type === "compaction") {
      const firstKept = node.firstKeptEntryId;
      const rawK = firstKept !== undefined ? indexById.get(firstKept) : undefined;
      const kIdx = rawK !== undefined && rawK < d ? rawK : undefined;
      compactionStack.push({ idx: d, kIdx });
    } else if (node.type === "context_edit" && node.targetId !== undefined) {
      const tIdx = indexById.get(node.targetId);
      if (tIdx !== undefined && tIdx < d) {
        const targetNode = path[tIdx];
        if (!activeEditTargets.has(targetNode)) {
          activeEditTargets.add(targetNode);
          editTarget = targetNode;
          editTargetIdx = tIdx;
          editStartVal = bitQuery(tIdx);
        }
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
      const events = coldEventsAtNode.get(node);
      if (events && events.length > 0) {
        coldChecks = [];
        for (const ev of events) {
          const tIdx = indexById.get(ev.entryId);
          if (tIdx !== undefined && tIdx < d) {
            const targetNode = path[tIdx];
            coldChecks.push({
              targetNode,
              tIdx,
              len: ev.len,
              kind: ev.kind,
              startVal: bitQuery(tIdx),
              cancelStart: cancelledForTarget.get(targetNode) ?? 0,
            });
          } else {
            if (ev.kind === "read") readSavedW += ev.len;
            else shellSavedW += ev.len;
          }
        }
      }
    }
    stack.push({
      node,
      phase: "exit",
      prevIdIdx,
      coldChecks,
      editTarget,
      editTargetIdx,
      editStartVal,
    });
    for (let i = node.children.length - 1; i >= 0; i--) {
      const ch = node.children[i];
      if (!seen.has(ch)) stack.push({ node: ch, phase: "enter" });
    }
  }
  return { readSavedW, shellSavedW };
}

for (const fp of recent) {
  totalSessions++;
  const lines = readFileSync(fp, "utf8").split("\n");
  const { roots, sessionCwd } = buildSessionTree(lines);
  const { counts: descendantAsst, editTargets } = computeDescendantAsstCounts(roots);
  const visited = new Set<SessionNode>();
  const coldClearedNodes = new Set<SessionNode>();
  const coldEventsAtNode = new Map<SessionNode, ColdFoldItem[]>();

  const walkStack: Array<{ node: SessionNode; state: BranchState }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    walkStack.push({ node: roots[i], state: createFreshBranchState() });
  }

  while (walkStack.length > 0) {
    const { node, state } = walkStack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);

    let nextState = state;
    if (node.type === "compaction") {
      nextState = rebuildBranchStateAtNode(node, sessionCwd, coldClearedNodes);
    } else if (node.type === "context_edit") {
      if (node.targetId) {
        applyContextEditInPlace(nextState, node.targetId, node.isDelete !== false);
      }
      if (!node.isDelete) {
        const target = editTargets.get(node);
        if (target?.type === "message" && target.message?.role === "toolResult") {
          const rem = descendantAsst.get(node) ?? 0;
          if (rem > 0) {
            const replText = textOf(node.replacementContent);
            const replW = replText.length * rem;
            totalToolResultW += replW;
            if (String(target.message.toolName || "") === "codemode") {
              const bucket = classifyCodemodeBucket(target.message);
              addCm(bucket, 0, replW, false);
              if (
                bucket === "web_research" &&
                (replText.includes("__codelineno") ||
                  replText.includes("[Home](../") ||
                  replText.includes("Skip to content"))
              ) {
                webChromeW += replW;
              }
            }
          }
        }
      }
    } else if (node.type === "message" && node.message) {
      const m = node.message;
      const rem = descendantAsst.get(node) ?? 0;

      if (m.role === "assistant") {
        totalTurns++;
        const u = m.usage || {};
        // Pi defines `usage.reasoning` as a subset of `usage.output`; never double-count reasoning tokens.
        totalTokensAll +=
          (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
        totalCostAll += Number(u.cost?.total || 0);

        // Detect natural cold-cache boundary (>5 min idle gap)
        const ts = typeof m.timestamp === "number" ? m.timestamp : null;
        if (ts !== null && nextState.prevTs !== null && ts - nextState.prevTs > 300_000) {
          coldClearedNodes.add(node);
          if (nextState.staleReadPool > 0 || nextState.staleShellPool > 0) {
            coldBoundaryEvents++;
            const items: ColdFoldItem[] = [];
            for (const [entryId, len] of nextState.staleReadEntries) {
              if (len > 0) items.push({ entryId, len, kind: "read" });
            }
            for (const [entryId, len] of nextState.staleShellEntries) {
              if (len > 0) items.push({ entryId, len, kind: "shell" });
            }
            if (items.length > 0) coldEventsAtNode.set(node, items);
            nextState.staleReadPool = 0;
            nextState.staleReadEntries.clear();
            nextState.staleReadDetails.clear();
            nextState.readCoveredBy.clear();
            nextState.staleShellPool = 0;
            nextState.staleShellEntries.clear();
          }
        }
        nextState.prevTs = ts;

        const tools: Array<{ name: string; args: any }> = [];
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b?.type === "toolCall") {
              const tn = String(b.name || "");
              const ta = b.arguments || {};
              tools.push({ name: tn, args: ta });
              if (b.id) nextState.callInfo.set(b.id, { name: tn, args: ta });
            }
          }
        }
        const tNames = tools.map((t) => t.name);

        // Classify avoidable turn sinks!
        if (nextState.currentTurnErrorIds.size > 0) {
          addSink("retry_after_tool_error", u);
        }
        if (tNames.length === 1 && tNames[0] === "subagent_control") {
          const act = String(tools[0].args?.action || "").toLowerCase();
          if (["wait", "peek", "list", "status"].includes(act)) {
            addSink("subagent_wait_peek_poll", u);
          }
        }
        if (
          tNames.length > 0 &&
          tNames.every((t) => t === "read" || t === "grep" || t === "find" || t === "ls") &&
          nextState.prevTurnTools.length > 0 &&
          nextState.prevTurnTools.every(
            (t) => t === "read" || t === "grep" || t === "find" || t === "ls",
          )
        ) {
          addSink("consecutive_explore_turn", u);
        }
        // Sequential chunked read of the SAME file on consecutive turns!
        if (
          tNames.length === 1 &&
          tNames[0] === "read" &&
          typeof tools[0].args?.path === "string"
        ) {
          const p = resolveSessionPath(tools[0].args.path, sessionCwd).key;
          if (nextState.prevTurnReadFile === p) {
            addSink("same_file_chunked_read_turn", u);
          }
          nextState.prevTurnReadFile = p;
        } else {
          nextState.prevTurnReadFile = null;
        }

        // Sequential single-file edits across consecutive turns (multi-file edit batch opportunity!)
        if (tNames.length === 1 && ["edit", "replace", "write"].includes(tNames[0])) {
          const p =
            typeof tools[0].args?.path === "string"
              ? resolveSessionPath(tools[0].args.path, sessionCwd).key
              : null;
          if (nextState.prevTurnEditFile !== null) {
            addSink(
              nextState.prevTurnEditFile === p
                ? "consecutive_same_file_edit_turn"
                : "consecutive_multi_file_edit_turn",
              u,
            );
          }
          nextState.prevTurnEditFile = p;
        } else {
          // Missed action fusion: edit -> next turn bash/powershell
          if (
            nextState.prevTurnEditFile !== null &&
            tNames.some((t) => t === "bash" || t === "powershell")
          ) {
            addSink("edit_then_shell_no_fusion", u);
          }
          nextState.prevTurnEditFile = null;
        }

        nextState.prevTurnTools = tNames;
        nextState.currentTurnErrorIds.clear();
        nextState.currentTurnOriginalErrorIds.clear();
      } else if (m.role === "toolResult") {
        const tn = String(m.toolName || "");
        const raw = textOf(m.content);
        const clen = raw.length;
        const wlen = clen * rem;
        totalToolResultW += wlen;
        if (m.isError) {
          nextState.currentTurnErrorIds.add(node.id);
          nextState.currentTurnOriginalErrorIds.add(node.id);
        }

        const ci = m.toolCallId ? nextState.callInfo.get(m.toolCallId) : undefined;
        const args = ci?.args || {};

        if (tn === "read" && !m.isError && typeof args.path === "string") {
          const {
            display: displayPath,
            key: np,
            baseName,
          } = resolveSessionPath(args.path, sessionCwd);
          const bname = baseName.toLowerCase();

          // Track existing local code/doc files for pi-code-map benchmark
          if (
            !np.toLowerCase().includes("appdata") &&
            [".ts", ".tsx", ".js", ".py", ".go", ".cpp", ".h", ".cs", ".md"].includes(
              extname(np).toLowerCase(),
            )
          ) {
            const curF = existingReadFiles.get(np) ?? {
              path: displayPath,
              calls: 0,
              rawChars: 0,
              w: 0,
              edited: allEditedFiles.has(np),
            };
            curF.calls++;
            curF.rawChars += clen;
            curF.w += wlen;
            if (allEditedFiles.has(np)) curF.edited = true;
            existingReadFiles.set(np, curF);
          }

          const exactArgsKey = `${args.offset ?? 1}|${args.limit ?? "def"}|${args.anchors ?? true}`;
          const contentDigest = createHash("sha256")
            .update(JSON.stringify(m.content ?? ""))
            .digest("hex");

          const isAgents = bname === "agents.md";
          if (isAgents) {
            // Only count AGENTS.md reads as redundant once identical content has already been established.
            const existingIds = nextState.seenAgentsDigests.get(contentDigest);
            if (existingIds && existingIds.size > 0) {
              dedupAgentsMdCalls++;
              dedupAgentsMdSavedW += Math.max(0, clen - 90) * rem;
              existingIds.add(node.id);
            } else {
              nextState.seenAgentsDigests.set(contentDigest, new Set([node.id]));
            }
          }

          nextState.readEntryMeta.set(node.id, {
            pathKey: np,
            exactArgsKey,
            ...(isAgents ? { agentsDigest: contentDigest } : {}),
          });

          let pathExactMap = nextState.activeExactReads.get(np);
          let exactList = pathExactMap?.get(exactArgsKey);
          const prevDigest = exactList?.last()?.value;
          const isExactUnchanged = prevDigest !== undefined && prevDigest === contentDigest;
          if (isExactUnchanged) {
            dedupExactReadCalls++;
            dedupExactReadSavedRaw += Math.max(0, clen - 100);
            dedupExactReadSavedW += Math.max(0, clen - 100) * rem;
          }
          if (!pathExactMap) {
            pathExactMap = new Map<string, IndexedList<string>>();
            nextState.activeExactReads.set(np, pathExactMap);
          }
          if (!exactList) {
            exactList = new IndexedList<string>();
            pathExactMap.set(exactArgsKey, exactList);
          }
          exactList.push(node.id, contentDigest);

          const inferredRange = inferReadRange(args, raw, m.details);
          if (inferredRange !== null) {
            const { start: rangeStart, end: rangeEnd } = inferredRange;
            const seq = ++nextState.readSeq;

            let existingRanges = nextState.activeFileReads.get(np);
            if (existingRanges && existingRanges.size > 0) {
              if (!isExactUnchanged) {
                dedupSameFileNoEditCalls++;
              }
              // Mark earlier reads stale ONLY when the newer read covers their entire range (O(log N + K)).
              const covered = existingRanges.collectContained(rangeStart, rangeEnd);
              const coveredIds: string[] = [];
              const curWriteEpoch = nextState.writeEpochByPath.get(np) ?? 0;
              for (const old of covered) {
                nextState.staleReadPool += old.value.len;
                nextState.staleReadEntries.set(old.id, old.value.len);
                nextState.staleReadDetails.set(old.id, {
                  pathKey: np,
                  start: old.value.start,
                  end: old.value.end,
                  len: old.value.len,
                  writeEpoch: curWriteEpoch,
                  seq: old.value.seq,
                });
                coveredIds.push(old.id);
              }
              for (const id of coveredIds) existingRanges.delete(id);
              if (coveredIds.length > 0) nextState.readCoveredBy.set(node.id, coveredIds);
              existingRanges.push(node.id, { start: rangeStart, end: rangeEnd, len: clen, seq });
            } else {
              existingRanges = new ActiveReadTree();
              existingRanges.push(node.id, { start: rangeStart, end: rangeEnd, len: clen, seq });
              nextState.activeFileReads.set(np, existingRanges);
            }
          }
        } else if (
          ["edit", "replace", "write"].includes(tn) &&
          !m.isError &&
          typeof args.path === "string"
        ) {
          const np = resolveSessionPath(args.path, sessionCwd).key;
          allEditedFiles.add(np);
          const existingRead = existingReadFiles.get(np);
          if (existingRead) existingRead.edited = true;
          // Invalidate exact reads on edit, advance path write epoch, & move prior reads to stale pool
          nextState.writeEpochByPath.set(np, (nextState.writeEpochByPath.get(np) ?? 0) + 1);
          nextState.activeExactReads.delete(np);
          const existing = nextState.activeFileReads.get(np);
          if (existing) {
            for (const old of existing.entries()) {
              nextState.staleReadPool += old.value.len;
              nextState.staleReadEntries.set(old.id, old.value.len);
            }
            nextState.activeFileReads.delete(np);
          }
        } else if ((tn === "bash" || tn === "powershell") && typeof args.command === "string") {
          const ck = args.command.trim();
          nextState.shellEntryCmd.set(node.id, ck);
          let runs = nextState.activeCmdRuns.get(ck);
          if (!runs) {
            runs = new IndexedList<number>();
            nextState.activeCmdRuns.set(ck, runs);
          }
          const prevLatest = runs.last();
          if (prevLatest) {
            nextState.staleShellPool += prevLatest.value;
            nextState.staleShellEntries.set(prevLatest.id, prevLatest.value);
          }
          runs.push(node.id, clen);
        } else if (tn === "codemode") {
          const bucket = classifyCodemodeBucket(m);
          addCm(bucket, clen, wlen);
          if (
            bucket === "web_research" &&
            (raw.includes("__codelineno") ||
              raw.includes("[Home](../") ||
              raw.includes("Skip to content"))
          ) {
            webChromeCalls++;
            webChromeRawChars += clen;
            webChromeW += wlen;
          }
        }
      }
    }

    for (let i = node.children.length - 1; i >= 0; i--) {
      const ch = node.children[i];
      if (node.children.length === 1 || i === 0) {
        walkStack.push({ node: ch, state: nextState });
      } else {
        walkStack.push({ node: ch, state: cloneBranchState(nextState) });
      }
    }
  }

  if (coldEventsAtNode.size > 0) {
    const scored = scoreColdBoundarySavings(roots, coldEventsAtNode);
    coldBoundaryStaleReadSavedW += scored.readSavedW;
    coldBoundaryStaleShellSavedW += scored.shellSavedW;
  }
}

console.log(
  `=== 30-DAY REAL CORPUS (${totalSessions} sessions, ${totalTurns} turns, ${(totalTokensAll / 1e9).toFixed(2)}B tok, $${totalCostAll.toFixed(0)}) ===\n`,
);

console.log("=== 1. AVOIDABLE TURN-COUNT SINKS (sorted by USD cost) ===");
for (const [k, s] of Object.entries(sinks).sort((a, b) => b[1].costUsd - a[1].costUsd)) {
  const pctTurns = totalTurns > 0 ? ((s.turns / totalTurns) * 100).toFixed(1) : "0.0";
  const pctCost = totalCostAll > 0 ? ((s.costUsd / totalCostAll) * 100).toFixed(1) : "0.0";
  console.log(
    `  ${k.padEnd(34)} turns=${String(s.turns).padStart(5)} (${pctTurns.padStart(4)}%) | ` +
      `in+cache=${(s.inputPlusCacheTokens / 1e6).toFixed(1).padStart(6)}M tok | cost=$${s.costUsd.toFixed(0).padStart(4)} (${pctCost.padStart(4)}%)`,
  );
}

const measuredCmW = Object.values(cmBuckets).reduce((a, b) => a + b.w, 0);
const totCmW = measuredCmW || 1;
console.log(
  `\n=== 2. CODEMODE CONTENT BREAKDOWN (${(measuredCmW / 1e9).toFixed(3)}B weighted) ===`,
);
for (const [k, b] of Object.entries(cmBuckets).sort((a, b) => b[1].w - a[1].w)) {
  console.log(
    `  ${k.padEnd(24)} calls=${String(b.calls).padStart(4)} raw=${(b.raw / 1e6).toFixed(2).padStart(5)}M | w=${(b.w / 1e9).toFixed(3)}B (${((b.w / totCmW) * 100).toFixed(1)}%)`,
  );
}
console.log(
  `  web_chrome_noise (codelineno/nav): calls=${webChromeCalls}, raw=${(webChromeRawChars / 1e6).toFixed(2)}M, w=${(webChromeW / 1e9).toFixed(3)}B`,
);

console.log("\n=== 3. CACHE-SAFE DEDUP & COLD-BOUNDARY STALE FOLDING SIMULATION ===");
const exactReadPct =
  totalToolResultW > 0 ? ((dedupExactReadSavedW / totalToolResultW) * 100).toFixed(1) : "0.0";
console.log(
  `  Exact unchanged re-read dedup (0 cache bust): calls=${dedupExactReadCalls}, saved_raw=${(dedupExactReadSavedRaw / 1e6).toFixed(2)}M, saved_w=${(dedupExactReadSavedW / 1e9).toFixed(3)}B (${exactReadPct}%)`,
);
console.log(
  `  Redundant AGENTS.md read guard (0 cache bust): calls=${dedupAgentsMdCalls}, saved_w=${(dedupAgentsMdSavedW / 1e9).toFixed(3)}B`,
);
console.log(`  Same-file re-reads in same segment (non-exact): calls=${dedupSameFileNoEditCalls}`);
console.log(
  `  Natural cold-cache (>5m idle) stale folding: events=${coldBoundaryEvents}, read_saved_w=${(coldBoundaryStaleReadSavedW / 1e9).toFixed(3)}B, shell_saved_w=${(coldBoundaryStaleShellSavedW / 1e9).toFixed(3)}B`,
);

console.log("\n=== 4. TOP 12 MOST COSTLY READ FILES (for pi-code-map real benchmark) ===");
for (const f of [...existingReadFiles.values()].sort((a, b) => b.w - a.w).slice(0, 12)) {
  console.log(
    `  w=${(f.w / 1e6).toFixed(1).padStart(5)}M | calls=${String(f.calls).padStart(3)} | raw=${(f.rawChars / 1e3).toFixed(0).padStart(4)}KB | edited=${String(f.edited).padEnd(5)} | ${f.path}`,
  );
}
