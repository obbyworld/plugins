import {
  type ActionName,
  actionRule,
  isActionName,
  refusedCommand,
} from "./actions";
import { isArithmeticOperator } from "./arithmetic";
import type {
  AssignedValue,
  SimpleCommand,
  Statement,
  Switches,
  VariableScope,
  Word,
} from "./ast";
import { literalOf, type ParseScope, parsePhrase } from "./expressions";
import { isKeyOf } from "./keys";
import { SCRIPT_LIMITS } from "./limits";
import { compileWildcard } from "./pattern";
import { SyntaxProblem } from "./report";
import { fold, splitOutsideBrackets } from "./text";

function takeWord(text: string): [word: string, rest: string] {
  const words = splitOutsideBrackets(text, " ").filter(Boolean);
  let count = Math.min(1, words.length);
  while (words[count] === "$+" && count + 1 < words.length) count += 2;
  return [words.slice(0, count).join(" "), words.slice(count).join(" ")];
}

const SWITCHES = /^-((?:[a-z]\d*)+)$/i;

function takeSwitches(
  text: string,
  allowed: string,
  command: string,
): [Switches, string] {
  const switches = new Map<string, number | null>();
  const [word, rest] = takeWord(text);
  const letters = SWITCHES.exec(word)?.[1];
  if (!allowed || !letters) return [switches, text];
  for (const [, letter = "", number] of letters.matchAll(/([a-z])(\d*)/gi)) {
    if (!allowed.includes(letter))
      throw new SyntaxProblem(`Remove -${letter} from /${command}`);
    switches.set(letter, number ? Number(number) : null);
  }
  return [switches, rest];
}

const wordOf = (text: string, scope: ParseScope): Word =>
  parsePhrase(text, scope).flat();

// We read the name from the script itself, so chat text can never choose a variable.
function takeVariable(
  text: string,
  scope: ParseScope,
): [name: string, rest: string] {
  const [word, rest] = takeWord(text);
  const [part, ...others] = wordOf(word, scope);
  if (part?.kind !== "variable" || others.length > 0)
    throw new SyntaxProblem(
      word.startsWith("%")
        ? `Write the whole variable name out, ${word} is put together from parts`
        : "Write a variable such as %count here",
    );
  return [part.name, rest];
}

function parseValue(
  text: string,
  isPlain: boolean,
  scope: ParseScope,
): AssignedValue {
  const phrase = parsePhrase(text, scope);
  const [left, middle, right, ...rest] = phrase;
  const operator = literalOf(middle) ?? "";
  return !isPlain &&
    left &&
    right &&
    rest.length === 0 &&
    isArithmeticOperator(operator)
    ? { kind: "arithmetic", operator, left, right }
    : { kind: "phrase", phrase };
}

function secondsOf(switches: Switches, command: string): number | null {
  const seconds = switches.get("u");
  if (seconds === null || seconds === 0)
    throw new SyntaxProblem(
      `Add the seconds to /${command} -u, as in /${command} -u60`,
    );
  return seconds ?? null;
}

const MAX_BAN_SECONDS = SCRIPT_LIMITS.banDays * 24 * 60 * 60;

function checkBanTime(switches: Switches): void {
  if ((secondsOf(switches, "ban") ?? 0) > MAX_BAN_SECONDS)
    throw new SyntaxProblem(
      `Set /ban -u to ${SCRIPT_LIMITS.banDays} days or less, which is -u${MAX_BAN_SECONDS}`,
    );
}

function assignment(
  text: string,
  switches: Switches,
  command: "set" | "var",
  scope: ParseScope,
): SimpleCommand {
  const [variable, rest] = takeVariable(text, scope);
  const variableScope: VariableScope = switches.has("g")
    ? "global"
    : command === "var" || switches.has("l")
      ? "local"
      : "nearest";
  return {
    kind: "assign",
    line: scope.line,
    scope: variableScope,
    variable,
    value: parseValue(rest.replace(/^= ?/, ""), switches.has("n"), scope),
    seconds: secondsOf(switches, command),
  };
}

function parseVar(text: string, scope: ParseScope): Statement[] {
  const [switches, rest] = takeSwitches(text, "gnsu", "var");
  const definitions: string[] = [];
  for (const piece of splitOutsideBrackets(rest, ",")) {
    if (definitions.length === 0 || piece.trim().startsWith("%"))
      definitions.push(piece.trim());
    else definitions.push(`${definitions.pop()},${piece}`);
  }
  return definitions.map((definition) =>
    assignment(definition, switches, "var", scope),
  );
}

function parseSet(text: string, scope: ParseScope): SimpleCommand {
  const [switches, rest] = takeSwitches(text, "glnsu", "set");
  return assignment(rest, switches, "set", scope);
}

const parseAdjust =
  (command: "inc" | "dec") =>
  (text: string, scope: ParseScope): SimpleCommand => {
    const [switches, afterSwitches] = takeSwitches(text, "su", command);
    const [variable, amount] = takeVariable(afterSwitches, scope);
    return {
      kind: "adjust",
      line: scope.line,
      variable,
      direction: command === "inc" ? 1 : -1,
      amount: parsePhrase(amount || "1", scope),
      seconds: secondsOf(switches, command),
    };
  };

function parseUnset(text: string, scope: ParseScope): SimpleCommand {
  const [, rest] = takeSwitches(text, "s", "unset");
  const words = rest.split(" ").filter(Boolean);
  if (
    words.length === 0 ||
    words.some(
      (word) =>
        !/^%[\p{L}\p{N}_.*?-]+$/u.test(word) ||
        word.length > SCRIPT_LIMITS.nameLength + 1,
    )
  )
    throw new SyntaxProblem(
      "Write the variables to unset, as in /unset %count",
    );
  return {
    kind: "unset",
    line: scope.line,
    variables: words.map((word) => compileWildcard(word.slice(1))),
  };
}

const VARIABLE_COMMANDS = {
  set: parseSet,
  inc: parseAdjust("inc"),
  dec: parseAdjust("dec"),
  unset: parseUnset,
};

const isChannelWord = ([first]: Word): boolean =>
  first?.kind === "text"
    ? /^[#&]/.test(first.value)
    : first?.kind === "identifier" && first.name === "chan";

function skipColor(text: string, switches: Switches): string {
  const [word, rest] = takeWord(text);
  const isColor = switches.has("c") || /^\d{1,2}$/.test(word);
  return isColor && rest ? rest : text;
}

function parseAction(
  name: ActionName,
  text: string,
  scope: ParseScope,
): SimpleCommand {
  const rule = actionRule(name);
  const isEcho = name === "echo";
  const [switches, afterSwitches] = takeSwitches(
    isEcho ? skipColor(text, new Map()) : text,
    rule.switches,
    name,
  );
  if (name === "ban") checkBanTime(switches);
  const words = parsePhrase(
    isEcho && switches.has("c")
      ? skipColor(afterSwitches, switches)
      : afterSwitches,
    scope,
  );
  const [first, ...others] = words;
  const hasTarget =
    first !== undefined &&
    (rule.target === "first" ||
      rule.target === "first-or-current" ||
      (rule.target === "channel-or-current" && isChannelWord(first)));
  const rest = hasTarget ? others : words;
  if ((rule.target === "first" && !hasTarget) || rest.length < rule.minWords)
    throw new SyntaxProblem(`Write ${rule.usage}`);
  if (rule.ignoredWords && rest.length > 0)
    scope.report.warn(scope.line, rule.ignoredWords);
  return {
    kind: "action",
    line: scope.line,
    name,
    switches,
    target: hasTarget ? first : "current",
    words: rest,
  };
}

function parseTimer(
  text: string,
  scope: ParseScope,
): Extract<Statement, { kind: "timer" | "stop-timer" }> {
  const { line } = scope;
  const [written, afterName] = takeWord(text);
  const isAll = /^timers$/i.test(written);
  const name = wordOf(written.slice("timer".length), scope);
  if (/^off$/i.test(afterName)) {
    if (name.length === 0)
      throw new SyntaxProblem("Name the timer to stop, or write /timers off");
    return { kind: "stop-timer", line, name: isAll ? "all" : name };
  }
  const [switches, afterSwitches] = takeSwitches(afterName, "dhimo", "timer");
  const [repetitions, afterRepetitions] = takeWord(afterSwitches);
  const [interval, command] = takeWord(afterRepetitions);
  if (isAll || !command || /^\d+:\d+$/.test(repetitions))
    throw new SyntaxProblem(
      "Write /timer[name] <repetitions> <seconds> <command>",
    );
  const [later, ...others] = parseCommand(command, scope);
  if (!later || others.length > 0 || !isSimple(later))
    throw new SyntaxProblem(
      "A timer runs one command. Put the rest in an alias and run that",
    );
  return {
    kind: "timer",
    line,
    name,
    isMilliseconds: switches.has("m") || switches.has("h"),
    repetitions: wordOf(repetitions, scope),
    interval: wordOf(interval, scope),
    command: later,
  };
}

function isSimple(statement: Statement): statement is SimpleCommand {
  switch (statement.kind) {
    case "action":
    case "call":
    case "assign":
    case "adjust":
    case "unset":
      return true;
    case "if":
    case "while":
    case "return":
    case "halt":
    case "timer":
    case "stop-timer":
      return false;
  }
}

export function parseCommand(text: string, scope: ParseScope): Statement[] {
  const { line } = scope;
  if (text.startsWith("%")) return [assignmentLine(text, scope)];
  const [, written = "", rest = ""] = /^[/.!]*(\S*) ?(.*)$/.exec(text) ?? [];
  if (/[$%]/.test(written))
    throw new SyntaxProblem(
      "Write the command name out. Obby never takes one from a value",
    );
  const name = fold(written);
  const refusal = refusedCommand(name);
  if (refusal) throw new SyntaxProblem(`/${name} is refused. ${refusal}`);
  if (name === "var") return parseVar(rest, scope);
  if (name === "halt") return [{ kind: "halt", line }];
  if (name === "return")
    return [{ kind: "return", line, value: parsePhrase(rest, scope) }];
  if (isKeyOf(VARIABLE_COMMANDS, name))
    return [VARIABLE_COMMANDS[name](rest, scope)];
  if (isActionName(name)) return [parseAction(name, rest, scope)];
  if (scope.aliases.has(name))
    return [{ kind: "call", line, name, words: parsePhrase(rest, scope) }];
  if (name.startsWith("timer"))
    return [parseTimer(`${written} ${rest}`.trim(), scope)];
  throw new SyntaxProblem(
    name
      ? `Obby does not know /${name}, and this script has no alias with that name`
      : "Write a command here",
  );
}

function assignmentLine(text: string, scope: ParseScope): SimpleCommand {
  const [, rest] = takeWord(text);
  if (rest !== "=" && !rest.startsWith("= "))
    throw new SyntaxProblem(
      "Start with a command, or set the variable as in %count = 1",
    );
  return assignment(text, new Map(), "set", scope);
}
