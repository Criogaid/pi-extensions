import {
  CR_ERROR_SIGNAL_RE,
  hasStructuredErrorSignal,
  hasUnrecognizedOrSevereLogLevel,
} from "../ansi.ts";
import { isGoTestJsonEventRecord } from "../go-test-json.ts";
import { TEST_FAIL_SIGNAL_RE, TIMESTAMP_LOG_RE } from "../line-signals.ts";

/**
 * Inside detected test-runner output, collapse repeating non-error structured JSON logs
 * (e.g. request audit JSON lines lacking a `level` field) and repeating timestamped
 * `log.Printf` lines while keeping every test failure, assertion, panic, and error line.
 */
export function collapseTestLogFloods(lines: readonly string[]): {
  lines: string[];
  collapsed: number;
} {
  // Pass 1: identify repeating structured JSON log schemas (non-error/non-warn, never test-protocol events).
  const jsonMeta: Array<{ sig: string; label: string } | null> = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    if (TEST_FAIL_SIGNAL_RE.test(trimmed)) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      if (isGoTestJsonEventRecord(rec) || rec.reason === "compiler-message") {
        return null;
      }
      if (hasStructuredErrorSignal(rec) || hasUnrecognizedOrSevereLogLevel(rec)) {
        return null;
      }
      const keys = Object.keys(rec).sort();
      if (keys.length < 3) return null;
      const ev =
        typeof rec.event === "string"
          ? rec.event
          : typeof rec.component === "string"
            ? rec.component
            : "";
      const sig = `${keys.join(",")}|${ev}`;
      const label = ev ? `event=${ev}` : `keys=${keys.slice(0, 4).join(",")}`;
      return { sig, label };
    } catch {
      return null;
    }
  });

  const jsonCounts = new Map<string, { count: number; chars: number }>();
  for (let i = 0; i < lines.length; i++) {
    const m = jsonMeta[i];
    if (!m) continue;
    const prev = jsonCounts.get(m.sig) ?? { count: 0, chars: 0 };
    prev.count++;
    prev.chars += lines[i].length;
    jsonCounts.set(m.sig, prev);
  }
  const dropJsonSigs = new Set<string>();
  for (const [sig, stat] of jsonCounts) {
    if (stat.count >= 4 && stat.chars >= 1_000) {
      dropJsonSigs.add(sig);
    }
  }

  // Pass 2: identify repeating timestamped non-error/non-warn log.Printf lines.
  const tsMeta: Array<string | null> = lines.map((line) => {
    if (!TIMESTAMP_LOG_RE.test(line)) return null;
    if (
      TEST_FAIL_SIGNAL_RE.test(line) ||
      CR_ERROR_SIGNAL_RE.test(line) ||
      /\b(?:error|err|fatal|ftl|panic|crit|critical|emerg|emergency|alert|severe|fail|failed|exception|assert|warn|wrn|warning)\b/i.test(
        line,
      )
    ) {
      return null;
    }
    const stripped = line.replace(TIMESTAMP_LOG_RE, "");
    const normalized = stripped
      .replace(/=\S+/g, "=*")
      .replace(/\b0x[0-9a-f]+\b/gi, "#")
      .replace(/\b\d+(?:\.\d+)?\b/g, "#")
      .slice(0, 120);
    return normalized;
  });

  const tsCounts = new Map<string, { count: number; chars: number }>();
  for (let i = 0; i < lines.length; i++) {
    const k = tsMeta[i];
    if (!k) continue;
    const prev = tsCounts.get(k) ?? { count: 0, chars: 0 };
    prev.count++;
    prev.chars += lines[i].length;
    tsCounts.set(k, prev);
  }
  const dropTsKeys = new Set<string>();
  for (const [k, stat] of tsCounts) {
    if (stat.count >= 4 && stat.chars >= 600) {
      dropTsKeys.add(k);
    }
  }

  if (dropJsonSigs.size === 0 && dropTsKeys.size === 0) {
    return { lines: [...lines], collapsed: 0 };
  }

  const out: string[] = [];
  const seenJson = new Set<string>();
  const seenTs = new Set<string>();
  let pendingJson = 0;
  let pendingJsonLabel = "";
  let pendingTs = 0;
  let totalCollapsed = 0;

  const flushJson = () => {
    if (pendingJson > 0) {
      out.push(
        `[... ${pendingJson} structured JSON test log line${pendingJson === 1 ? "" : "s"} omitted (${pendingJsonLabel})]`,
      );
      totalCollapsed += pendingJson;
      pendingJson = 0;
      pendingJsonLabel = "";
    }
  };
  const flushTs = () => {
    if (pendingTs > 0) {
      out.push(
        `[... ${pendingTs} repeated timestamped test log line${pendingTs === 1 ? "" : "s"} omitted]`,
      );
      totalCollapsed += pendingTs;
      pendingTs = 0;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const jm = jsonMeta[i];
    if (jm && dropJsonSigs.has(jm.sig)) {
      flushTs();
      if (!seenJson.has(jm.sig)) {
        flushJson();
        seenJson.add(jm.sig);
        out.push(lines[i]);
      } else {
        pendingJson++;
        if (!pendingJsonLabel) pendingJsonLabel = jm.label;
      }
      continue;
    }

    const tk = tsMeta[i];
    if (tk && dropTsKeys.has(tk)) {
      flushJson();
      if (!seenTs.has(tk)) {
        flushTs();
        seenTs.add(tk);
        out.push(lines[i]);
      } else {
        pendingTs++;
      }
      continue;
    }

    flushJson();
    flushTs();
    out.push(lines[i]);
  }
  flushJson();
  flushTs();

  return { lines: out, collapsed: totalCollapsed };
}
