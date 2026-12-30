import type { Condition, Part, Phrase, Word } from "./ast";
import {
  type IdentifierName,
  identifierRule,
  isIdentifierName,
  refusedIdentifier,
} from "./identifiers";
import { SCRIPT_LIMITS } from "./limits";
import { isOperatorName, OPERATORS, operatorRule } from "./operators";
import { type Report, SyntaxProblem } from "./report";
import { closingBracket, fold, splitOutsideBrackets } from "./text";

export interface ParseScope {
  aliases: ReadonlySet<string>;
  report: Report;
  line: number;
  depth: number;
}

export function nested<T>(
  scope: ParseScope,
  work: (inner: ParseScope) => T,
): T {
  if (scope.depth >= SCRIPT_LIMITS.nesting)
    throw new SyntaxProblem(
      `Nest at most ${SCRIPT_LIMITS.nesting} brackets or blocks`,
    );
  return work({ ...scope, depth: scope.depth + 1 });
}

const PARAMETER = /(\d+)(?:(-)(\d*))?/y;
const NAME = /[a-z][a-z0-9_]*/iy;
const PROPERTY = /\.[a-z]+/iy;
const VARIABLE = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/uy;
const MID_WORD = /\$(?:\d|[a-z]+)|%[\p{L}_]+/iu;

function matchAt(
  pattern: RegExp,
  text: string,
  index: number,
): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

const REFUSED_FORMS: Record<string, string> = {
  "(": "Obby never runs text as script, so $( ) is refused",
  "?": "Scripts cannot ask for text with $?. Use $1 in a slash command",
  "!": "Obby fills in the values when the timer is set. Remove the ! after $",
  "&": "Put $& at the end of the line",
};

interface Reading {
  part: Part;
  end: number;
}

function readParameter(text: string, index: number): Reading | null {
  const found = matchAt(PARAMETER, text, index);
  if (!found) return null;
  const [all, first = "", dash, last] = found;
  const end = index + all.length;
  if (first === "0") return { part: { kind: "parameter-count" }, end };
  return {
    part: {
      kind: "parameter",
      first: Number(first),
      last: last ? Number(last) : dash ? "end" : Number(first),
    },
    end,
  };
}

function choice(args: string[], scope: ParseScope): Part {
  const [condition = "", yes = "", no = "", ...rest] = args;
  if (args.length < 2 || rest.length > 0)
    throw new SyntaxProblem("Write $iif as $iif(test, yes, no)");
  return {
    kind: "choice",
    condition: parseCondition(condition, scope),
    yes: parsePhrase(yes, scope),
    no: parsePhrase(no, scope),
  };
}

function builtIn(
  name: IdentifierName,
  written: string[],
  scope: ParseScope,
): Part {
  const { minArgs, maxArgs } = identifierRule(name);
  const args = written.length === 0 && minArgs === 1 ? [""] : written;
  if (args.length < minArgs || args.length > maxArgs) {
    const wanted =
      maxArgs === minArgs
        ? String(minArgs)
        : Number.isFinite(maxArgs)
          ? `${minArgs} to ${maxArgs}`
          : `at least ${minArgs}`;
    throw new SyntaxProblem(
      maxArgs === 0
        ? `Obby reads $${name} without brackets only`
        : `Give $${name} ${wanted} values, it has ${args.length}`,
    );
  }
  return {
    kind: "identifier",
    name,
    args: args.map((arg) => parsePhrase(arg, scope)),
  };
}

function readIdentifier(
  text: string,
  index: number,
  scope: ParseScope,
): Reading | null {
  const isConcatenation = text.startsWith("+(", index);
  const found = isConcatenation ? ["+"] : matchAt(NAME, text, index);
  if (!found) return null;
  const [written = ""] = found;
  const name = fold(written);
  const refusal = refusedIdentifier(name);
  if (refusal) throw new SyntaxProblem(`$${name} is refused. ${refusal}`);

  let end = index + written.length;
  let args: string[] = [];
  if (text[end] === "(") {
    const close = closingBracket(text, end);
    if (close === -1)
      throw new SyntaxProblem(`Close the bracket after $${name}(`);
    const inner = text.slice(end + 1, close);
    args = inner.trim() ? splitOutsideBrackets(inner, ",") : [];
    end = close + 1;
    const property = matchAt(PROPERTY, text, end);
    if (property) {
      scope.report.warn(
        scope.line,
        `Obby does not know $${name}()${property[0]}, so it stays empty`,
      );
      return {
        part: { kind: "text", value: "" },
        end: end + property[0].length,
      };
    }
  }
  const part = nested(scope, (inner): Part => {
    if (name === "iif") return choice(args, inner);
    if (isIdentifierName(name)) return builtIn(name, args, inner);
    if (scope.aliases.has(name))
      return {
        kind: "alias",
        name,
        args: args.map((arg) => parsePhrase(arg, inner)),
      };
    scope.report.warn(
      scope.line,
      `Obby does not know $${name}, so it stays empty`,
    );
    return { kind: "text", value: "" };
  });
  return { part, end };
}

function readDollar(
  text: string,
  start: number,
  scope: ParseScope,
): Reading | null {
  const isRequired = text[start + 1] === "$";
  const index = start + (isRequired ? 2 : 1);
  const refusal = REFUSED_FORMS[text[index] ?? ""];
  if (refusal) throw new SyntaxProblem(refusal);
  const reading =
    readParameter(text, index) ?? readIdentifier(text, index, scope);
  return reading && isRequired
    ? { ...reading, part: { kind: "required", part: reading.part } }
    : reading;
}

function readVariable(text: string, start: number): Reading | null {
  const found = matchAt(VARIABLE, text, start + 1);
  if (found && found[0].length > SCRIPT_LIMITS.nameLength)
    throw new SyntaxProblem("Use a shorter variable name");
  return found
    ? {
        part: { kind: "variable", name: fold(found[0]) },
        end: start + 1 + found[0].length,
      }
    : null;
}

const isJoinAt = (text: string, index: number): boolean =>
  text.startsWith("$+", index) && text[index + 2] !== "(";

function readWord(
  text: string,
  start: number,
  scope: ParseScope,
): { word: Part[]; end: number } {
  const word: Part[] = [];
  let index = start;
  while (index < text.length && text[index] !== " ") {
    if (isJoinAt(text, index)) {
      index += 2;
      continue;
    }
    const character = text[index];
    if (character === "#" && index === start) {
      index += 1;
      const isAlone = index === text.length || text[index] === " ";
      word.push(
        isAlone
          ? { kind: "identifier", name: "chan", args: [] }
          : { kind: "text", value: "#" },
      );
      continue;
    }
    const reading =
      character === "$"
        ? readDollar(text, index, scope)
        : character === "%"
          ? readVariable(text, index)
          : null;
    if (reading) {
      word.push(reading.part);
      index = reading.end;
      continue;
    }
    const space = text.indexOf(" ", index);
    const end = space === -1 ? text.length : space;
    const value = text.slice(index, end);
    const unread = MID_WORD.exec(value)?.[0];
    if (unread)
      scope.report.warn(
        scope.line,
        `${unread} stays plain text here. Write $+ with spaces before it to fill it in`,
      );
    word.push({ kind: "text", value });
    index = end;
  }
  return { word, end: index };
}

export function parsePhrase(text: string, scope: ParseScope): Phrase {
  const words: Part[][] = [];
  let index = 0;
  let isJoined = false;
  while (index < text.length) {
    if (text[index] === " ") {
      index += 1;
      continue;
    }
    isJoined ||= isJoinAt(text, index);
    const { word, end } = readWord(text, index, scope);
    index = end;
    if (word.length === 0) continue;
    const literal = literalOf(word);
    if (literal === "[" || literal === "]")
      throw new SyntaxProblem(
        "Obby never runs text as script, so [ ] evaluation brackets are refused",
      );
    const previous = words.at(-1);
    if (isJoined && previous) previous.push(...word);
    else words.push(word);
    isJoined = false;
  }
  return words;
}

export function literalOf(word: Word | undefined): string | null {
  if (!word) return null;
  let literal = "";
  for (const part of word) {
    if (part.kind !== "text") return null;
    literal += part.value;
  }
  return literal;
}

const UNSPACED_OPERATOR = /[^\s(][=!<>]=|==[^\s]/;

function parseComparison(text: string, scope: ParseScope): Condition {
  const words = splitOutsideBrackets(text, " ").filter(Boolean);
  const at = words.findIndex((word, index) => {
    const name = fold(word);
    return index > 0 && isOperatorName(name.replace(/^!(?=[a-z])/, ""));
  });
  if (at === -1) return parseTruth(text, words, scope);
  const written = fold(words[at] ?? "");
  const isNegated = /^![a-z]/.test(written);
  const operator = isNegated ? written.slice(1) : written;
  if (!isOperatorName(operator))
    throw new SyntaxProblem(`Obby does not know the test ${written}`);
  const right = words.slice(at + 1).join(" ");
  if (!right && operatorRule(operator).needsRight)
    throw new SyntaxProblem(`Write a value after ${written}`);
  const comparison: Condition = {
    kind: "compare",
    operator,
    left: parsePhrase(words.slice(0, at).join(" "), scope),
    right: right ? parsePhrase(right, scope) : null,
  };
  return isNegated ? { kind: "not", item: comparison } : comparison;
}

function parseTruth(
  text: string,
  words: string[],
  scope: ParseScope,
): Condition {
  const isNegated = /^![$%]/.test(text);
  const value = parsePhrase(isNegated ? text.slice(1) : text, scope);
  if (value.length !== 1 || isOperatorName(fold(words[0] ?? "")))
    throw new SyntaxProblem(
      `Write a test such as ($1 == hello). Obby knows ${Object.keys(OPERATORS).join(" ")}`,
    );
  if (UNSPACED_OPERATOR.test(text))
    scope.report.warn(
      scope.line,
      "Put spaces around the comparison, or it counts as one text",
    );
  const truth: Condition = { kind: "truthy", value };
  return isNegated ? { kind: "not", item: truth } : truth;
}

function parseTerm(rawText: string, scope: ParseScope): Condition {
  const text = rawText.trim();
  if (!text) throw new SyntaxProblem("Write a test between the brackets");
  const open = text.startsWith("(") ? 0 : text.startsWith("!(") ? 1 : -1;
  if (open === -1) return parseComparison(text, scope);
  if (closingBracket(text, open) !== text.length - 1)
    throw new SyntaxProblem("Check the brackets of this test");
  const item = parseCondition(text.slice(open + 1, -1), scope);
  return open === 1 ? { kind: "not", item } : item;
}

export function parseCondition(text: string, scope: ParseScope): Condition {
  return nested(scope, (inner) => {
    const either = splitOutsideBrackets(text, "||");
    const both = splitOutsideBrackets(text, "&&");
    if (either.length > 1 && both.length > 1)
      throw new SyntaxProblem(
        "Put brackets around the && part or the || part, so the order is clear",
      );
    const isEither = either.length > 1;
    const items = (isEither ? either : both).map((term) =>
      parseTerm(term, inner),
    );
    const [only] = items;
    return items.length === 1 && only
      ? only
      : { kind: isEither ? "any" : "all", items };
  });
}

const CONNECTOR = /^\s*(?:&&|\|\|)\s*(?=!?\()/;

export function splitCondition(
  text: string,
  isBlockNext: boolean,
): { condition: string; rest: string } {
  let end = 0;
  for (;;) {
    const open = text.startsWith("!", end) ? end + 1 : end;
    if (text[open] !== "(") break;
    const close = closingBracket(text, open);
    if (close === -1) throw new SyntaxProblem("Close the bracket of this test");
    end = close + 1;
    const connector = CONNECTOR.exec(text.slice(end));
    if (!connector) break;
    end += connector[0].length;
  }
  if (end === 0 && !isBlockNext)
    throw new SyntaxProblem("Put the test in brackets, as in if ($1 == hello)");
  const rest = text.slice(end).trim();
  if (/^(?:&&|\|\|)/.test(rest))
    throw new SyntaxProblem("Put every test in brackets, as in (%a) && (%b)");
  return end === 0
    ? { condition: text, rest: "" }
    : { condition: text.slice(0, end), rest };
}
