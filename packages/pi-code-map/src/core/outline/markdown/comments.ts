/** CommonMark §6.6 raw HTML open tag (including valid quoted attributes) and close tag patterns. */
const CM_HTML_OPEN_TAG_RE =
  /^<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>/;

const CM_HTML_CLOSE_TAG_RE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>/;

/**
 * Mask closed inline HTML comments (`<!-- ... -->`) within a single CommonMark inline context
 * (one paragraph, one ATX heading, or the tail after a closing `-->`), respecting backslash
 * escapes and exact-run inline backtick code spans.
 */
export function maskInlineMdHtmlComments(text: string): string {
  const n = text.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < n && text[i + 1] !== "\n" && text[i + 1] !== "\r") {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = i;
      while (run < n && text[run] === "`") run++;
      const tickCount = run - i;
      let j = run;
      let closed = false;
      while (j < n) {
        if (text[j] === "`") {
          let closeRun = j;
          while (closeRun < n && text[closeRun] === "`") closeRun++;
          if (closeRun - j === tickCount) {
            out += text.slice(i, closeRun);
            i = closeRun;
            closed = true;
            break;
          }
          j = closeRun;
          continue;
        }
        j++;
      }
      if (!closed) {
        out += text.slice(i, run);
        i = run;
      }
      continue;
    }
    if (ch === "<") {
      if (text.startsWith("<!--", i)) {
        const closeIdx = text.indexOf("-->", i + 4);
        if (closeIdx !== -1) {
          const end = closeIdx + 3;
          for (let k = i; k < end; k++) {
            const c = text[k];
            out += c === "\r" || c === "\n" ? c : " ";
          }
          i = end;
          continue;
        }
      } else {
        // Match only valid CommonMark §6.6 HTML open/close tags so `<a title="<!-- sym -->">` stays
        // verbatim while an incomplete `<a <!-- TargetSymbol -->` never swallows the following comment.
        const slice = text.slice(i);
        const tagM = CM_HTML_OPEN_TAG_RE.exec(slice) ?? CM_HTML_CLOSE_TAG_RE.exec(slice);
        if (tagM) {
          out += tagM[0];
          i += tagM[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Masks `<!-- ... -->` comments in the consecutive lines of one CommonMark type 6 or 7 HTML block, keeping quoted tag
 * attributes such as `<div title="<!-- sym -->">`.
 */
export function createRawHtmlMasker(): (line: string) => string {
  let state: "text" | "tag" | "comment" = "text";
  let quote: string | null = null;
  return (line) => {
    let out = "";
    let pos = 0;
    while (pos < line.length) {
      const opensComment = quote === null && state !== "comment" && line.startsWith("<!--", pos);
      if (opensComment || state === "comment") {
        // A comment also ends an unclosed tag before it (`<div <!-- sym -->`).
        const close = line.indexOf("-->", opensComment ? pos + 4 : pos);
        state = close === -1 ? "comment" : "text";
        const end = close === -1 ? line.length : close + 3;
        out += " ".repeat(end - pos);
        pos = end;
        continue;
      }
      const ch = line[pos];
      if (state === "tag") {
        if (quote !== null) quote = ch === quote ? null : quote;
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") state = "text";
      } else if (ch === "<" && /^<[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/.test(line.slice(pos))) {
        state = "tag";
      }
      out += ch;
      pos++;
    }
    return out;
  };
}
