import { LIMITS } from "@obby/plugin-sdk";
import { isActionName } from "./actions";
import type {
  Alias,
  EventHandler,
  MenuEntry,
  Place,
  Program,
  Statement,
} from "./ast";
import { eventRule, isEventName } from "./events";
import type { ParseScope } from "./expressions";
import { isIdentifierName } from "./identifiers";
import { type Line, readLines, type Token, tokenize } from "./lexer";
import { SCRIPT_LIMITS } from "./limits";
import { compileSimpleRegex, compileWildcard, type Pattern } from "./pattern";
import { type Finding, Report, SyntaxProblem } from "./report";
import { StatementParser } from "./statements";
import { byteLength, fold, isReadable } from "./text";

export interface ParsedScript {
  program: Program;
  errors: readonly Finding[];
  warnings: readonly Finding[];
}

const DEFINITION = /^(?:on|alias|menu) /i;
const ALIAS = /^alias (-l )?\/?([^\s$%{}|:]+) ?(.*)$/i;
const MAX_MATCH_LENGTH = 400;

const MENU_PLACES: Record<string, string | null> = {
  nicklist: null,
  query: null,
  channel: "Obby has no plugin menu on a channel, so these items are left out",
};

export function parseScript(source: string): ParsedScript {
  const report = new Report();
  if (byteLength(source) > SCRIPT_LIMITS.scriptBytes) {
    report.error(
      1,
      `Keep the script under ${SCRIPT_LIMITS.scriptBytes / 1_000} KB`,
    );
    return {
      program: { handlers: [], aliases: new Map(), menu: [] },
      errors: report.errors,
      warnings: [],
    };
  }
  return new ScriptParser(readLines(source, report), report).parse();
}

class ScriptParser {
  private position = 0;
  private readonly aliasNames: ReadonlySet<string>;
  private readonly handlers: EventHandler[] = [];
  private readonly aliases = new Map<string, Alias>();
  private readonly menu: MenuEntry[] = [];

  constructor(
    private readonly lines: readonly Line[],
    private readonly report: Report,
  ) {
    this.aliasNames = new Set(
      lines.flatMap(({ text }) => {
        const name = ALIAS.exec(text)?.[2];
        return name ? [fold(name)] : [];
      }),
    );
  }

  parse(): ParsedScript {
    for (;;) {
      const line = this.lines[this.position];
      if (!line) break;
      this.position += 1;
      this.parseDefinition(line);
    }
    const { errors, warnings } = this.report;
    const isEmpty =
      this.handlers.length + this.aliases.size + this.menu.length === 0;
    if (isEmpty && errors.length === 0)
      this.report.error(
        1,
        "Write an on event, an alias or a menu that Obby can run",
      );
    return {
      program: {
        handlers: this.handlers,
        aliases: this.aliases,
        menu: this.menu,
      },
      errors,
      warnings,
    };
  }

  private parseDefinition(line: Line): void {
    const keyword = fold(line.text.split(" ", 1)[0] ?? "");
    switch (keyword) {
      case "on":
        this.parseEvent(line);
        break;
      case "alias":
        this.parseAlias(line);
        break;
      case "menu":
        this.parseMenu(line);
        break;
      case "ctcp":
      case "raw":
        this.report.warn(
          line.number,
          `Obby has no ${keyword} events, so this part never runs`,
        );
        this.readBody(line, line.text);
        break;
      case "dialog":
        this.report.error(line.number, "Obby has no script windows or dialogs");
        this.readBody(line, line.text);
        break;
      default:
        this.report.error(line.number, this.describeUnknown(line.text));
        this.readBody(line, line.text);
    }
  }

  private describeUnknown(text: string): string {
    if (/^(?:\[\w+\]$|n\d+=)/i.test(text))
      return "Paste the script as mIRC shows it, not the .ini file";
    if (/^#\S+ (?:on|off|end)$/i.test(text))
      return "Obby has no script groups. Remove the # lines";
    return "Start each part with on, alias or menu";
  }

  private readBody(line: Line, rawText: string): Token[] {
    const text = rawText.replace(/:\{$/, ": {");
    const tokens = tokenize({ number: line.number, text });
    const depthOf = (added: readonly Token[]) =>
      added.reduce(
        (depth, { kind }) =>
          depth + (kind === "open" ? 1 : kind === "close" ? -1 : 0),
        0,
      );
    let depth = depthOf(tokens);
    while (depth > 0) {
      const next = this.lines[this.position];
      if (!next || DEFINITION.test(next.text)) {
        this.report.error(line.number, "Close the { of this part with a }");
        break;
      }
      this.position += 1;
      const added = tokenize(next);
      tokens.push(...added);
      depth += depthOf(added);
    }
    return tokens;
  }

  private parseBody(line: Line, text: string): Statement[] {
    const scope: ParseScope = {
      aliases: this.aliasNames,
      report: this.report,
      line: line.number,
      depth: 0,
    };
    return new StatementParser(this.readBody(line, text), scope).parseBody();
  }

  private parseAlias(line: Line): void {
    const [, local, written = "", text = ""] = ALIAS.exec(line.text) ?? [];
    const name = fold(written);
    if (!name) {
      this.report.error(line.number, "Name the alias, as in alias slap { }");
      this.readBody(line, line.text);
      return;
    }
    const body = this.parseBody(line, text);
    if (isActionName(name) || isIdentifierName(name))
      this.report.warn(
        line.number,
        `Rename this alias. In a script, ${name} runs the built-in one`,
      );
    if (this.aliases.has(name)) {
      this.report.error(
        line.number,
        `Rename this alias, /${name} exists twice`,
      );
      return;
    }
    this.aliases.set(name, {
      line: line.number,
      name,
      isLocal: local !== undefined,
      body,
    });
  }

  private parseEvent(line: Line): void {
    const header = this.report.attempt(line.number, () =>
      parseEventHeader(line, this.report),
    );
    if (!header) {
      this.readBody(line, line.text);
      return;
    }
    const { handler, commands } = header;
    const body = this.parseBody(line, commands);
    this.handlers.push({ ...handler, body });
  }

  private parseMenu(line: Line): void {
    const [, names = "", rest = ""] =
      /^menu ([^{]*?) ?\{ ?(.*)$/i.exec(line.text) ?? [];
    const places = names.split(",").map((name) => fold(name.trim()));
    if (!names || rest) {
      this.report.error(
        line.number,
        "Write menu nicklist { and put every item on its own line",
      );
      this.readBody(line, line.text);
      return;
    }
    let isShown = false;
    for (const place of places) {
      const problem = Object.hasOwn(MENU_PLACES, place)
        ? MENU_PLACES[place]
        : `Obby has no ${place} menu, so these items are left out`;
      if (problem) this.report.warn(line.number, problem);
      else isShown = true;
    }
    const entries = this.parseMenuItems(line);
    if (isShown) this.menu.push(...entries);
  }

  private parseMenuItems(menu: Line): MenuEntry[] {
    const entries: MenuEntry[] = [];
    const titles: string[] = [];
    for (;;) {
      const line = this.lines[this.position];
      if (!line || DEFINITION.test(line.text)) {
        this.report.error(menu.number, "Close the { of this menu with a }");
        return entries;
      }
      this.position += 1;
      if (line.text === "}") return entries;
      const dots = /^\.*/.exec(line.text)?.[0].length ?? 0;
      const content = line.text.slice(dots);
      const end = content.search(/[:{]/);
      const label = (end === -1 ? content : content.slice(0, end)).trim();
      if (label === "-") continue;
      titles.length = Math.min(titles.length, dots);
      titles[dots] = label;
      if (end === -1) continue;
      const body = this.parseBody(
        line,
        content.slice(content[end] === ":" ? end + 1 : end),
      );
      if (!isReadable(label) || /[$%]/.test(label)) {
        this.report.error(
          line.number,
          "Write the menu label as plain text, without $ or %",
        );
        continue;
      }
      entries.push({
        line: line.number,
        label: titles.filter(Boolean).join(" > ").slice(0, LIMITS.label),
        body,
      });
    }
  }
}

interface EventHeader {
  handler: Omit<EventHandler, "body">;
  commands: string;
}

function takeField(text: string): [field: string, rest: string] {
  const colon = text.indexOf(":");
  if (colon === -1)
    throw new SyntaxProblem(
      "Write the event as on *:TEXT:hello*:#:commands, with a : after each part",
    );
  return [text.slice(0, colon).trim(), text.slice(colon + 1)];
}

const LEVEL = /^([!@^&+$]*)(.*)$/;

function parseEventHeader(
  { number, text }: Line,
  report: Report,
): EventHeader | null {
  let rest = text.slice("on ".length);
  const next = (): string => {
    const [field, after] = takeField(rest);
    rest = after;
    return field;
  };
  const first = next();
  const isOnlyMe = fold(first) === "me";
  const [, prefixes = "", level = ""] =
    LEVEL.exec(isOnlyMe ? next() : first) ?? [];
  const written = next();
  const event = fold(written);
  if (!isEventName(event)) {
    report.warn(
      number,
      `Obby has no on ${written} event, so this part never runs`,
    );
    return null;
  }
  const { format } = eventRule(event);
  const match =
    format === "text" ? parseMatch(next(), prefixes.includes("$")) : null;
  const place =
    format === "none" ? NOWHERE : parsePlace(next(), format === "text");
  if (prefixes.includes("^"))
    report.warn(
      number,
      "Obby always shows the original line, so ^ does nothing",
    );
  if (prefixes.includes("@") && format === "none")
    throw new SyntaxProblem(`Remove the @, on ${written} has no channel`);
  if (!/^(?:\*|[01]|)$/.test(level)) {
    report.warn(
      number,
      `Obby has no user levels, so the event for level ${level} never runs. Use on *`,
    );
    return null;
  }
  return {
    handler: {
      line: number,
      event,
      trigger: isOnlyMe ? "me" : prefixes.includes("!") ? "others" : "anyone",
      needsOp: prefixes.includes("@"),
      match,
      place,
    },
    commands: rest,
  };
}

const NOWHERE: Place = { channels: [], isPrivate: false };

function parseMatch(text: string, isRegex: boolean): Pattern {
  if (!text) throw new SyntaxProblem("Write the text to match, or * for any");
  if (text.length > MAX_MATCH_LENGTH)
    throw new SyntaxProblem(
      `Keep the match text under ${MAX_MATCH_LENGTH} characters`,
    );
  if (isRegex) return compileSimpleRegex(text);
  if (/^%|\$\(/.test(text))
    throw new SyntaxProblem(
      "Write the match text out, so you can see what starts the script",
    );
  return compileWildcard(text);
}

function parsePlace(text: string, allowsPrivate: boolean): Place {
  const channels: string[] = [];
  let isAnyChannel = false;
  let isPrivate = false;
  for (const name of text.split(",").map((part) => part.trim())) {
    if (name === "*" || name === "#") isAnyChannel = true;
    if ((name === "*" || name === "?") && allowsPrivate) isPrivate = true;
    else if (/^[#&+!][^\s*?]+$/.test(name)) channels.push(name);
    else if (name !== "*" && name !== "#")
      throw new SyntaxProblem(
        allowsPrivate
          ? "Write the place as #, #channel, ? or *"
          : "Write the place as # or #channel",
      );
  }
  return { channels: isAnyChannel ? "any" : channels, isPrivate };
}
