import { isLongOptionPrefix } from "./options.ts";

export interface CommandSegment {
  readonly exe: string;
  readonly args: readonly string[];
  /** Unquoted input-redirection target paths (kept separate from positional args for spill-read detection). */
  readonly inputRedirectTargets: readonly string[];
  /** True when a command wrapper (e.g. `env -S` with `${VAR}` expansion) cannot be resolved statically. */
  readonly unresolvedWrapper?: boolean;
}

const WRAPPER_EXES = new Set(["env", "command", "time", "sudo", "npx", "pnpx", "bunx"]);

function normalizeExe(token: string): string {
  const unquoted = token.replace(/^['"]|['"]$/g, "").replace(/\\/g, "/");
  const base = unquoted.split("/").pop() ?? unquoted;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

/**
 * Tokenize a single shell segment into command words while stripping unquoted shell redirections
 * and their target words (`2>&1`, `>out.log`, `2> err.log`, `< input.txt`, `&>/dev/null`) so
 * redirection tokens are never mistaken for positional command arguments. Input-redirection targets
 * are returned separately so spill-file reads (`cat < pi-sd-bash-...log`) still bypass distillation.
 */
function tokenizeShellSegment(segment: string): {
  words: string[];
  inputRedirectTargets: string[];
} {
  const words: string[] = [];
  const inputRedirectTargets: string[] = [];
  let cur = "";
  let curHadQuote = false;
  let quote: "'" | '"' | null = null;

  const flushCur = () => {
    if (cur.length > 0 || curHadQuote) {
      words.push(cur);
      cur = "";
      curHadQuote = false;
    }
  };

  const isAsciiShellWs = (c: string): boolean =>
    c === " " || c === "\t" || c === "\n" || c === "\r";

  const readRedirTarget = (start: number): { end: number; target: string } => {
    let k = start;
    while (k < segment.length && isAsciiShellWs(segment[k])) k++;
    let q: "'" | '"' | null = null;
    let target = "";
    while (k < segment.length) {
      const c = segment[k];
      if (q) {
        if (c === "\\" && q === '"' && k + 1 < segment.length) {
          const next = segment[k + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            target += next;
            k += 2;
          } else {
            target += c;
            k++;
          }
          continue;
        }
        if (c === q) {
          q = null;
          k++;
          continue;
        }
        target += c;
        k++;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        k++;
        continue;
      }
      if (
        c === "\\" &&
        k + 1 < segment.length &&
        (segment[k + 1] === " " || segment[k + 1] === "\t")
      ) {
        target += segment[k + 1];
        k += 2;
        continue;
      }
      if (isAsciiShellWs(c) || c === "<" || c === ">") break;
      target += c;
      k++;
    }
    return { end: k, target };
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        const next = segment[i + 1];
        // Unescape POSIX double-quote escapes (`\"`, `\\`, `\$`, `` \` ``) so `"A\\"` closes its quote cleanly
        // while keeping single-backslash Windows paths (`"C:\Temp\pi-bash-abc.log"`) intact.
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += segment[++i];
        } else {
          cur += ch;
        }
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      curHadQuote = true;
    } else if (
      ch === "\\" &&
      i + 1 < segment.length &&
      (segment[i + 1] === " " ||
        segment[i + 1] === "\t" ||
        segment[i + 1] === '"' ||
        segment[i + 1] === "'" ||
        segment[i + 1] === "<" ||
        segment[i + 1] === ">" ||
        (segment[i + 1] === "\\" &&
          i + 2 < segment.length &&
          (segment[i + 2] === '"' ||
            segment[i + 2] === "'" ||
            segment[i + 2] === " " ||
            segment[i + 2] === "\t")))
    ) {
      // Preserve POSIX escaped whitespace/quotes/redirections (`one\ file.txt`, `TEST=A\"B`) without altering Windows paths (`src\a.ts`, `\\server\share`).
      cur += segment[++i];
    } else if (isAsciiShellWs(ch)) {
      flushCur();
    } else if (
      ch === "<" ||
      ch === ">" ||
      (ch === "&" && segment[i + 1] === ">" && cur.length === 0 && !curHadQuote)
    ) {
      // Unquoted fd prefix (`2>&1`, `1>out`) belongs to the redirection; other attached prefixes (`foo>out`) flush first.
      if (cur.length > 0 && (curHadQuote || !/^\d+$/.test(cur))) {
        flushCur();
      } else {
        cur = "";
        curHadQuote = false;
      }

      if (ch === "<") {
        if (segment[i + 1] === "(") {
          // Process substitution `<(...)`: collect inner command words & redirections (including
          // pure-redirection `<(<"$file")` and escaped parens `\(logs`) into `inputRedirectTargets`.
          let depth = 1;
          let k = i + 2;
          let q: "'" | '"' | null = null;
          while (k < segment.length && depth > 0) {
            const c = segment[k];
            if (q) {
              if (c === "\\" && q === '"' && k + 1 < segment.length) {
                k += 2;
                continue;
              }
              if (c === q) q = null;
            } else if (c === "\\" && k + 1 < segment.length) {
              k += 2;
              continue;
            } else if (c === "'" || c === '"') {
              q = c;
            } else if (c === "(") {
              depth++;
            } else if (c === ")") {
              depth--;
            }
            k++;
          }
          const innerCmd = segment.slice(i + 2, depth === 0 ? k - 1 : k).trim();
          if (innerCmd.length > 0 && innerCmd.length < segment.length) {
            const innerTok = tokenizeShellSegment(innerCmd);
            for (const w of innerTok.words) inputRedirectTargets.push(w);
            for (const t of innerTok.inputRedirectTargets) inputRedirectTargets.push(t);
            for (const subSeg of parseCommandSegments(innerCmd)) {
              for (const a of subSeg.args) inputRedirectTargets.push(a);
              for (const t of subSeg.inputRedirectTargets) inputRedirectTargets.push(t);
            }
          }
          i = k - 1;
          continue;
        }
        let opEnd = i + 1;
        let isFileInput = true;
        if (segment.startsWith("<<<", i) || segment.startsWith("<<-", i)) {
          opEnd = i + 3;
          isFileInput = false;
        } else if (segment.startsWith("<<", i) || segment.startsWith("<&", i)) {
          opEnd = i + 2;
          isFileInput = false;
        } else if (segment.startsWith("<>", i)) {
          opEnd = i + 2;
        }
        const { end, target } = readRedirTarget(opEnd);
        if (isFileInput && target.length > 0) {
          inputRedirectTargets.push(target);
        }
        i = end - 1;
      } else {
        let opEnd = i + 1;
        if (segment.startsWith("&>>", i)) opEnd = i + 3;
        else if (
          segment.startsWith("&>", i) ||
          segment.startsWith(">>", i) ||
          segment.startsWith(">&", i) ||
          segment.startsWith(">|", i)
        ) {
          opEnd = i + 2;
        }
        i = readRedirTarget(opEnd).end - 1;
      }
    } else {
      cur += ch;
    }
  }
  flushCur();
  return { words, inputRedirectTargets };
}

/**
 * Tokenize GNU `env -S` / `--split-string` argument strings, handling `\_` separators,
 * comments (`#`), `\c` truncation, backslash escapes, quotes, and flagging runtime `${VAR}` expansion as unresolved.
 */
function tokenizeEnvSplitString(str: string): { words: string[]; unresolved: boolean } {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let unresolved = false;

  const flush = () => {
    if (inWord) {
      words.push(cur);
      cur = "";
      inWord = false;
    }
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else if (ch === "\\" && i + 1 < str.length && (str[i + 1] === "'" || str[i + 1] === "\\")) {
        cur += str[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "$" && str[i + 1] === "{") {
        unresolved = true;
        cur += ch;
      } else if (ch === "\\" && i + 1 < str.length) {
        const next = str[++i];
        if (next === "_") cur += " ";
        else if (next === "t") cur += "\t";
        else if (next === "n") cur += "\n";
        else if (next === "r") cur += "\r";
        else if (next === "f") cur += "\f";
        else if (next === "v") cur += "\v";
        else if (next === "c") break;
        else cur += next;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "#" && !inWord) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "$" && str[i + 1] === "{") {
      unresolved = true;
      inWord = true;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      const next = str[++i];
      // In GNU `env -S`, only unquoted `\_` separates words; `\t`, `\n`, `\r`, `\f`, `\v` append decoded control characters to the current word.
      if (next === "_") {
        flush();
      } else if (next === "c") {
        break;
      } else {
        if (next === "t") cur += "\t";
        else if (next === "n") cur += "\n";
        else if (next === "r") cur += "\r";
        else if (next === "f") cur += "\f";
        else if (next === "v") cur += "\v";
        else cur += next;
        inWord = true;
      }
      continue;
    }
    // GNU `env -S` splits only on C-locale ASCII whitespace (`isspace`), NOT Unicode NBSP (U+00A0).
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      flush();
      continue;
    }
    cur += ch;
    inWord = true;
  }
  flush();
  return { words, unresolved };
}

/**
 * Split a shell command into executable segments on `;`, `&&`, `&`, `||`, `|`, and `\n` (respecting quotes)
 * so executable identity is checked at command position rather than against filename arguments.
 */
export function parseCommandSegments(command: string, depth = 0): CommandSegment[] {
  if (depth > 2) return [];
  const rawSegs: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      // POSIX shell line continuation inside double quotes (`\\\n` / `\\\r\n`) deletes both characters.
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        if (command[i + 1] === "\n") {
          i += 1;
          continue;
        }
        if (command[i + 1] === "\r" && command[i + 2] === "\n") {
          i += 2;
          continue;
        }
      }
      if (
        ch === "\\" &&
        quote === '"' &&
        i + 1 < command.length &&
        (command[i + 1] === '"' || command[i + 1] === "\\")
      ) {
        cur += ch + command[++i];
      } else {
        if (ch === quote) quote = null;
        cur += ch;
      }
      continue;
    }
    // POSIX shell line continuation outside quotes (`\\\n` / `\\\r\n`) joins split tokens (`rg --pre\\\ntty` -> `rg --pretty`).
    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") {
        i += 1;
        continue;
      }
      if (command[i + 1] === "\r" && command[i + 2] === "\n") {
        i += 2;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (
      ch === "\\" &&
      i + 1 < command.length &&
      (command[i + 1] === "|" ||
        command[i + 1] === ";" ||
        command[i + 1] === "&" ||
        command[i + 1] === '"' ||
        command[i + 1] === "'" ||
        command[i + 1] === "\\")
    ) {
      // Keep shell-escaped operator metacharacters and literal quotes (`rg -e hit\|y`, `TEST=A\"B`) inside the current segment.
      cur += ch + command[++i];
    } else if (ch === ";" || ch === "\n" || ch === "|") {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = "";
      // `||` and Bash `|&` (pipe stdout and stderr) are one operator.
      if (ch === "|" && (command[i + 1] === "|" || command[i + 1] === "&")) i++;
    } else if (ch === "&") {
      // Keep shell redirections (`2>&1`, `&>`, `<&0`) intact; split on `&&` and standalone `&`.
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if (prev === ">" || prev === "<" || next === ">") {
        cur += ch;
      } else {
        if (cur.trim()) rawSegs.push(cur.trim());
        cur = "";
        if (next === "&") i++;
      }
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) rawSegs.push(cur.trim());

  /** Strip unquoted shell subshell/group delimiters (`(cmd)`, `{ cmd; }`) without touching balanced `<(...)` process substitutions. */
  function stripShellGroupDelimiters(raw: string): string {
    let s = raw.trim();
    while (s.startsWith("(") || s.startsWith("{")) {
      s = s.slice(1).trimStart();
    }
    while (s.endsWith(")") || s.endsWith("}")) {
      const closeCh = s[s.length - 1];
      const openCh = closeCh === ")" ? "(" : "{";
      let depth = 0;
      let quote: "'" | '"' | null = null;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          if (ch === "\\" && quote === '"' && i + 1 < s.length) {
            i++;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === "\\" && i + 1 < s.length) {
          i++;
          continue;
        }
        if (ch === "'" || ch === '"') quote = ch;
        else if (ch === openCh) depth++;
        else if (ch === closeCh) depth--;
      }
      // Strip trailing `)` / `}` only when unmatched (left over from an outer subshell/group).
      if (depth < 0) {
        s = s.slice(0, -1).trimEnd();
      } else {
        break;
      }
    }
    return s;
  }

  const segments: CommandSegment[] = [];
  for (const rawSeg of rawSegs) {
    const cleanedSeg = stripShellGroupDelimiters(rawSeg);
    const { words, inputRedirectTargets } = tokenizeShellSegment(cleanedSeg);
    let idx = 0;
    let envSplitCount = 0;
    let unresolvedWrapper = false;
    // Skip leading env assignments (`FOO=1`) and thin command wrappers (`env`, `sudo`, `npx`, etc.).
    while (idx < words.length) {
      const w = words[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        idx++;
        continue;
      }
      const exeNorm = normalizeExe(w);
      if (WRAPPER_EXES.has(exeNorm)) {
        const wrapperValOpts: ReadonlySet<string> =
          exeNorm === "env"
            ? new Set([
                "-C",
                "--chdir",
                "-u",
                "--unset",
                "--block-signal",
                "--default-signal",
                "--ignore-signal",
              ])
            : exeNorm === "sudo"
              ? new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"])
              : exeNorm === "time"
                ? new Set(["-f", "-o", "--format", "--output"])
                : exeNorm === "npx" || exeNorm === "pnpx" || exeNorm === "bunx"
                  ? new Set(["-p", "--package", "-c", "--call"])
                  : new Set();
        idx++;
        while (idx < words.length && words[idx].startsWith("-")) {
          const opt = words[idx];
          idx++;
          if (opt === "--") break;
          // GNU `env -S <str>` / `--split-string` supplies child options/executable/args inline; splice tokenized words ahead of remaining args.
          if (exeNorm === "env" && envSplitCount < 4) {
            let splitStr: string | undefined;
            if (opt === "-S") {
              if (idx < words.length) splitStr = words[idx++];
            } else if (opt.startsWith("--") && isLongOptionPrefix(opt, "--split-string", 4)) {
              const eq = opt.indexOf("=");
              if (eq !== -1) splitStr = opt.slice(eq + 1);
              else if (idx < words.length) splitStr = words[idx++];
            } else if (opt.startsWith("-") && !opt.startsWith("--")) {
              // Handle attached `-S...` or combined short flags like `-iS ...` / `-iC ...`.
              let handledShortVal = false;
              for (let j = 1; j < opt.length; j++) {
                const c = opt[j];
                if (c === "C" || c === "u") {
                  if (j === opt.length - 1 && idx < words.length) idx++;
                  handledShortVal = true;
                  break;
                }
                if (c === "S") {
                  if (j + 1 < opt.length) splitStr = opt.slice(j + 1);
                  else if (idx < words.length) splitStr = words[idx++];
                  break;
                }
              }
              if (handledShortVal) continue;
            }
            if (splitStr !== undefined) {
              envSplitCount++;
              const parsedSplit = tokenizeEnvSplitString(splitStr);
              if (parsedSplit.unresolved) {
                unresolvedWrapper = true;
              }
              if (parsedSplit.words.length > 0) {
                words.splice(idx, 0, ...parsedSplit.words);
              }
              continue;
            }
          }
          if (!opt.includes("=") && wrapperValOpts.has(opt) && idx < words.length) {
            idx++;
          }
        }
        continue;
      }
      break;
    }
    if (idx >= words.length) {
      if (unresolvedWrapper) {
        segments.push({
          exe: "env",
          args: [],
          inputRedirectTargets,
          unresolvedWrapper: true,
        });
      }
      continue;
    }
    const exe = normalizeExe(words[idx]);
    const args = words.slice(idx + 1);

    const inheritWrapperIO = (inner: CommandSegment[]): CommandSegment[] =>
      inner.map((s) => ({
        ...s,
        inputRedirectTargets:
          inputRedirectTargets.length > 0
            ? [...inputRedirectTargets, ...s.inputRedirectTargets]
            : s.inputRedirectTargets,
        ...(unresolvedWrapper || s.unresolvedWrapper ? { unresolvedWrapper: true } : {}),
      }));

    // Unwrap `ssh host '<cmd>'` and `bash/sh/zsh -c/-lc/-ec/-eoc pipefail/... '<cmd>'` into their inner command segments
    // while keeping the outer input redirections.
    if ((exe === "bash" || exe === "sh" || exe === "zsh") && args.length >= 2) {
      let sawC = false;
      let idx = 0;
      while (idx < args.length) {
        const a = args[idx];
        if (a === "--") {
          idx++;
          break;
        }
        if (
          a === "-o" ||
          a === "+o" ||
          a === "-O" ||
          a === "+O" ||
          a === "--rcfile" ||
          a === "--init-file"
        ) {
          idx += 2;
          continue;
        }
        if (a.startsWith("--")) {
          idx++;
          continue;
        }
        if (
          (a.startsWith("-") || a.startsWith("+")) &&
          a.length >= 2 &&
          /^[-+][A-Za-z]+$/.test(a)
        ) {
          let extraArgs = 0;
          for (let k = 1; k < a.length; k++) {
            const flag = a[k];
            if (flag === "o" || flag === "O") {
              extraArgs++;
              continue;
            }
            if (a[0] === "-" && flag === "c") sawC = true;
          }
          idx += 1 + extraArgs;
          continue;
        }
        break;
      }
      if (sawC && idx < args.length) {
        const inner = parseCommandSegments(args[idx], depth + 1);
        if (inner.length > 0) {
          segments.push(...inheritWrapperIO(inner));
          continue;
        }
      }
    }
    if (exe === "ssh" && args.length >= 2) {
      const remoteCmd = args[args.length - 1];
      if (remoteCmd && !remoteCmd.startsWith("-")) {
        const inner = parseCommandSegments(remoteCmd, depth + 1);
        if (inner.length > 0) {
          segments.push(...inheritWrapperIO(inner));
          continue;
        }
      }
    }
    segments.push({
      exe,
      args,
      inputRedirectTargets,
      ...(unresolvedWrapper ? { unresolvedWrapper: true } : {}),
    });
  }
  return segments;
}
