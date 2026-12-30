import type { Report } from "./report";

export interface Line {
  number: number;
  text: string;
}

export type Token =
  | { kind: "text"; line: number; text: string }
  | { kind: "open"; line: number }
  | { kind: "close"; line: number }
  | { kind: "separator"; line: number };

export function readLines(source: string, report: Report): Line[] {
  const lines: Line[] = [];
  let commentStart = 0;
  let unfinished: Line | null = null;
  for (const [index, raw] of source.split(/\r\n|\r|\n/).entries()) {
    const number = index + 1;
    let text = raw.replace(/\s+/g, " ").trim();
    if (commentStart || (!unfinished && text.startsWith("/*"))) {
      commentStart ||= number;
      const end = text.indexOf("*/", commentStart === number ? 2 : 0);
      if (end === -1) continue;
      commentStart = 0;
      text = text.slice(end + 2).trim();
    }
    if (unfinished) {
      unfinished.text += ` ${text}`;
      text = unfinished.text;
    } else if (text.startsWith(";")) continue;
    const line: Line = unfinished ?? { number, text };
    const isContinued = text === "$&" || text.endsWith(" $&");
    line.text = isContinued ? text.slice(0, -2).trim() : text;
    unfinished = isContinued ? line : null;
    if (!isContinued && line.text) lines.push(line);
  }
  if (commentStart) report.error(commentStart, "Close this comment with */");
  if (unfinished?.text) lines.push(unfinished);
  return lines;
}

export function tokenize({ number: line, text }: Line): Token[] {
  const tokens: Token[] = [];
  let words: string[] = [];
  const finishText = () => {
    if (words.length > 0)
      tokens.push({ kind: "text", line, text: words.join(" ") });
    words = [];
  };
  for (const word of text.split(" ")) {
    if (words.length === 0 && word.startsWith(";")) break;
    if (word === "{" || word === "}" || word === "|") {
      finishText();
      tokens.push({
        kind: word === "{" ? "open" : word === "}" ? "close" : "separator",
        line,
      });
    } else if (word) words.push(word);
  }
  finishText();
  tokens.push({ kind: "separator", line });
  return tokens;
}
