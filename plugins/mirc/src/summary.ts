import { actionRule } from "./actions";
import type { EventHandler, Place, Program, Statement, Word } from "./ast";
import { eventRule } from "./events";
import { literalOf } from "./expressions";

/** One thing a script does, and everything it does that to. */
export interface Fact {
  lead: string;
  items: string[];
}

interface ScriptSummary {
  effects: Fact[];
  starts: Fact[];
}

class Facts {
  private readonly byLead = new Map<string, Set<string>>();

  add(lead: string, ...items: string[]): void {
    const known = this.byLead.get(lead) ?? new Set();
    for (const item of items) known.add(item);
    this.byLead.set(lead, known);
  }

  toList(): Fact[] {
    return [...this.byLead].map(([lead, items]) => ({
      lead,
      items: [...items],
    }));
  }
}

const WHO: Record<EventHandler["trigger"], string> = {
  anyone: "someone",
  others: "someone else",
  me: "your own nick",
};

function describePlace({ channels, isPrivate }: Place): string {
  const names = channels === "any" ? ["a channel"] : channels;
  return [...names, ...(isPrivate ? ["a private chat"] : [])].join(" or ");
}

function describeStart(handler: EventHandler): [lead: string, item?: string] {
  const { event, trigger, place, match, needsOp } = handler;
  const { format, describe } = eventRule(event);
  const start = needsOp ? "While you are op there, runs" : "Runs";
  const lead = `${start} ${describe(WHO[trigger])}`;
  if (format === "none") return [lead];
  if (!match) return [lead, describePlace(place)];
  const text = match.source === "*" ? "anything" : `"${match.source}"`;
  return [lead, `${text} in ${describePlace(place)}`];
}

function describeTargets(target: Word | "current"): string[] {
  if (target === "current") return ["that chat"];
  const [first, ...others] = target;
  const literal = literalOf(target);
  if (literal)
    return literal
      .split(",")
      .filter(Boolean)
      .map((name) => (/^\w/.test(name) ? `"${name}"` : name));
  if (first?.kind === "identifier" && others.length === 0) {
    if (first.name === "chan") return ["that channel"];
    if (first.name === "nick") return ["the person it is about"];
  }
  return ["a chat the script picks while it runs"];
}

function* walk(statements: readonly Statement[]): Generator<Statement> {
  for (const statement of statements) {
    yield statement;
    switch (statement.kind) {
      case "if":
        for (const { body } of statement.branches) yield* walk(body);
        yield* walk(statement.otherwise);
        break;
      case "while":
        yield* walk(statement.body);
        break;
      case "timer":
        yield* walk([statement.command]);
        break;
      case "action":
      case "call":
      case "assign":
      case "adjust":
      case "unset":
      case "return":
      case "halt":
      case "stop-timer":
        break;
    }
  }
}

export const slashCommandsOf = ({ aliases }: Program): string[] =>
  [...aliases.values()]
    .filter(({ isLocal }) => !isLocal)
    .map(({ name }) => name);

export function summarize(program: Program): ScriptSummary {
  const { handlers, aliases, menu } = program;
  const effects = new Facts();
  const starts = new Facts();

  const parts = [...handlers, ...aliases.values(), ...menu];
  const statements = parts.flatMap(({ body }) => [...walk(body)]);
  const actions = statements.filter((statement) => statement.kind === "action");
  const hasPrivateHandler = handlers.some(({ place }) => place.isPrivate);
  const hasModeration = actions.some(
    ({ name }) => actionRule(name).needsModeration,
  );
  for (const { name, target, switches } of actions)
    effects.add(
      actionRule(name).describe(switches),
      ...describeTargets(target),
    );
  if (statements.some(({ kind }) => kind === "timer"))
    effects.add("Runs commands later with a timer");
  if (hasPrivateHandler)
    effects.add("Needs the permission to read private messages");
  if (hasModeration)
    effects.add("Needs the permission to kick, ban and change modes");

  for (const handler of handlers) {
    const [lead, ...items] = describeStart(handler);
    starts.add(lead, ...items.filter((item) => item !== undefined));
  }
  for (const name of slashCommandsOf(program)) starts.add("Adds", `/${name}`);
  for (const { label } of menu)
    starts.add("Adds to the member menu", `"${label}"`);
  return { effects: effects.toList(), starts: starts.toList() };
}
