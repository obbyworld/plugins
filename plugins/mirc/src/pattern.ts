import { SyntaxProblem } from "./report";
import { fold } from "./text";

type PatternToken =
  | { kind: "text"; character: string }
  | { kind: "one" }
  | { kind: "many" }
  | { kind: "word" };

export interface Pattern {
  source: string;
  tokens: readonly PatternToken[];
  isCaseSensitive: boolean;
}

export function compileWildcard(source: string): Pattern {
  const tokens: PatternToken[] = [];
  const folded = fold(source);
  for (let index = 0; index < folded.length; index += 1) {
    const character = folded[index] ?? "";
    const isAlone =
      (folded[index - 1] ?? " ") === " " && (folded[index + 1] ?? " ") === " ";
    if (character === "*") {
      if (tokens.at(-1)?.kind !== "many") tokens.push({ kind: "many" });
    } else if (character === "?") tokens.push({ kind: "one" });
    else if (character === "&" && isAlone) tokens.push({ kind: "word" });
    else tokens.push({ kind: "text", character });
  }
  return { source, tokens, isCaseSensitive: false };
}

const REGEX = /^\s*m?\/(\^?)(.*?)(\$?)\/([a-z]*)\s*$/i;

const REFUSED_REGEX =
  "Obby runs only simple patterns such as /^!slap .*/i here. Use a wildcard such as *word*";

export function compileSimpleRegex(source: string): Pattern {
  const [, start, body = "", end, flags = ""] = REGEX.exec(source) ?? [];
  if (!body || /[^i]/i.test(flags)) throw new SyntaxProblem(REFUSED_REGEX);
  const isCaseSensitive = flags === "";
  const tokens: PatternToken[] = start ? [] : [{ kind: "many" }];
  const text = isCaseSensitive ? body : fold(body);
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (character === "\\" && /[^a-z0-9\s]/i.test(next)) {
      tokens.push({ kind: "text", character: next });
      index += 1;
    } else if (character === ".") {
      if (next === "*") tokens.push({ kind: "many" });
      else if (next === "+") tokens.push({ kind: "one" }, { kind: "many" });
      else tokens.push({ kind: "one" });
      if (next === "*" || next === "+") index += 1;
    } else if ("\\^$|?*+()[]{}".includes(character)) {
      throw new SyntaxProblem(REFUSED_REGEX);
    } else tokens.push({ kind: "text", character });
  }
  if (!end) tokens.push({ kind: "many" });
  return { source, tokens, isCaseSensitive };
}

function step(token: PatternToken, text: string, index: number): number {
  switch (token.kind) {
    case "text":
      return text[index] === token.character ? index + 1 : -1;
    case "one":
      return index < text.length ? index + 1 : -1;
    case "word": {
      const space = text.indexOf(" ", index);
      const end = space === -1 ? text.length : space;
      return end > index ? end : -1;
    }
    case "many":
      return index;
  }
}

// We go back only to the last `*`, so a hostile text cannot make us retry without end.
export function isMatch(pattern: Pattern, rawText: string): boolean {
  const text = pattern.isCaseSensitive ? rawText : fold(rawText);
  const { tokens } = pattern;
  let token = 0;
  let index = 0;
  let retry: { token: number; index: number } | null = null;
  while (index < text.length || token < tokens.length) {
    const current = tokens[token];
    if (current?.kind === "many") {
      retry = { token: token + 1, index };
      token += 1;
      continue;
    }
    const next = current ? step(current, text, index) : -1;
    if (next !== -1) {
      token += 1;
      index = next;
      continue;
    }
    if (!retry || retry.index >= text.length) return false;
    retry = { token: retry.token, index: retry.index + 1 };
    token = retry.token;
    index = retry.index;
  }
  return true;
}
