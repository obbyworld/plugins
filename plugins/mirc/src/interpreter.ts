import type { TimedBans } from "../../../shared/timed-bans";
import { actionRule } from "./actions";
import type { Phrase, Program, SimpleCommand, Statement, Word } from "./ast";
import type { Chat, ChatDirectory } from "./chat";
import { CommandError, HaltSignal, LimitError } from "./errors";
import { Budget, SCRIPT_LIMITS } from "./limits";
import type { Outbox } from "./outbox";
import { formatNumber, splitWords, toNumber } from "./text";
import type { Timers } from "./timers";
import { type Frame, ValueReader } from "./values";
import { Variables } from "./variables";

interface ScriptScope {
  program: Program;
  variables: Variables;
  timers: Timers;
  directory: ChatDirectory;
  outbox: Outbox;
  timedBans: TimedBans;
  isStopped: () => boolean;
  reportProblem: (line: number, message: string) => void;
  runCommand: (command: SimpleCommand, chat: Chat) => void;
}

type Outcome = { returned: string } | null;

const plainWord = (value: string): Word => [{ kind: "text", value }];

// We only ever read the parsed form of a script here, so chat text can never become script again.
export class Interpreter {
  private readonly budget = new Budget();
  private readonly values: ValueReader;
  line = 0;

  constructor(
    private readonly script: ScriptScope,
    private readonly chat: Chat,
  ) {
    this.values = new ValueReader({
      chat,
      directory: script.directory,
      globals: script.variables,
      budget: this.budget,
      callAlias: (...call) => this.callAlias(...call),
    });
  }

  async run(
    body: readonly Statement[],
    params: readonly string[],
  ): Promise<void> {
    await this.execute(body, this.openFrame(params));
  }

  private openFrame(
    params: readonly string[],
    caller?: Frame,
    isCalledAsIdentifier = false,
  ): Frame {
    const depth = (caller?.depth ?? 0) + 1;
    if (depth > SCRIPT_LIMITS.aliasDepth)
      throw new LimitError(
        `Stopped: aliases called each other ${SCRIPT_LIMITS.aliasDepth} times deep`,
      );
    return { params, locals: new Variables(), isCalledAsIdentifier, depth };
  }

  private checkIsRunning = (): void => {
    if (this.script.isStopped()) throw new HaltSignal();
  };

  private async execute(
    statements: readonly Statement[],
    frame: Frame,
  ): Promise<Outcome> {
    for (const statement of statements) {
      this.checkIsRunning();
      this.budget.spend();
      this.line = statement.line;
      const outcome = await this.executeOne(statement, frame);
      if (outcome) return outcome;
    }
    return null;
  }

  private async executeOne(
    statement: Statement,
    frame: Frame,
  ): Promise<Outcome> {
    switch (statement.kind) {
      case "if": {
        for (const { condition, body } of statement.branches)
          if (await this.values.test(condition, frame))
            return this.execute(body, frame);
        return this.execute(statement.otherwise, frame);
      }
      case "while": {
        while (await this.values.test(statement.condition, frame)) {
          this.budget.spend();
          const outcome = await this.execute(statement.body, frame);
          if (outcome) return outcome;
        }
        return null;
      }
      case "return":
        return { returned: await this.values.read(statement.value, frame) };
      case "halt":
        throw new HaltSignal();
      case "timer":
        await this.tolerate(statement.line, () =>
          this.startTimer(statement, frame),
        );
        return null;
      case "stop-timer":
        if (statement.name === "all") this.script.timers.stopAll();
        else
          this.script.timers.stopMatching(
            await this.timerName(statement.name, frame),
            this.budget,
          );
        return null;
      case "action":
      case "call":
      case "assign":
      case "adjust":
      case "unset":
        await this.tolerate(statement.line, () =>
          this.executeCommand(statement, frame),
        );
        return null;
    }
  }

  private async tolerate(
    line: number,
    work: () => Promise<void>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      this.script.reportProblem(line, error.message);
    }
  }

  private async executeCommand(
    command: SimpleCommand,
    frame: Frame,
  ): Promise<void> {
    switch (command.kind) {
      case "action":
        return this.runAction(command, frame);
      case "call": {
        const text = await this.values.read(command.words, frame);
        await this.callAlias(command.name, splitWords(text), frame, false);
        return;
      }
      case "assign": {
        const value = await this.values.readAssigned(command.value, frame);
        this.scopeOf(command.scope, command.variable, frame).set(
          command.variable,
          value,
          command.seconds,
        );
        return;
      }
      case "adjust": {
        const amount =
          toNumber(await this.values.read(command.amount, frame)) ?? 0;
        const variables = this.scopeOf("nearest", command.variable, frame);
        const known = toNumber(variables.get(command.variable)) ?? 0;
        variables.set(
          command.variable,
          formatNumber(known + command.direction * amount),
          command.seconds,
        );
        return;
      }
      case "unset":
        for (const pattern of command.variables) {
          frame.locals.delete(pattern, this.budget);
          this.script.variables.delete(pattern, this.budget);
        }
        return;
    }
  }

  private scopeOf(
    scope: "local" | "global" | "nearest",
    name: string,
    { locals }: Frame,
  ): Variables {
    const isLocal =
      scope === "local" || (scope === "nearest" && locals.has(name));
    return isLocal ? locals : this.script.variables;
  }

  private async runAction(
    command: Extract<SimpleCommand, { kind: "action" }>,
    frame: Frame,
  ): Promise<void> {
    const { name, switches } = command;
    const target =
      command.target === "current"
        ? (this.chat.current ?? "")
        : await this.values.readWord(command.target, frame);
    const words = await this.values.readWords(command.words, frame);
    const { serverId } = this.chat;
    const rule = actionRule(name);
    if (serverId === null)
      throw new CommandError(
        `Run /${name} from a chat, or connect to one network only`,
      );
    if (!target)
      throw new CommandError(
        rule.target === "current"
          ? `Use /msg with a nick or #channel, /${name} has no chat here`
          : `Give /${name} a nick or #channel, it got none`,
      );
    if (rule.acceptsList ? /\s/.test(target) : /[\s,]/.test(target))
      throw new CommandError(
        `Give /${name} one nick or #channel, it got "${target}"`,
      );
    await rule.run(target, words, {
      chat: this.chat,
      serverId,
      switches,
      directory: this.script.directory,
      timedBans: this.script.timedBans,
      perform: (kind, call) => {
        this.budget.spendAction();
        return this.script.outbox.perform(kind, this.checkIsRunning, call);
      },
    });
  }

  private async callAlias(
    name: string,
    params: readonly string[],
    caller: Frame,
    isIdentifier: boolean,
  ): Promise<string> {
    const alias = this.script.program.aliases.get(name);
    if (!alias) throw new CommandError(`Add the alias ${name} to the script`);
    const callLine = this.line;
    const outcome = await this.execute(
      alias.body,
      this.openFrame(params, caller, isIdentifier),
    );
    this.line = callLine;
    return outcome?.returned ?? "";
  }

  private async timerName(word: Word, frame: Frame): Promise<string> {
    const name = await this.values.readWord(word, frame);
    if (name.length > SCRIPT_LIMITS.nameLength)
      throw new CommandError("Use a shorter timer name");
    return name;
  }

  private async startTimer(
    timer: Extract<Statement, { kind: "timer" }>,
    frame: Frame,
  ): Promise<void> {
    const amount = async (word: Word): Promise<number> => {
      const text = await this.values.readWord(word, frame);
      const value = toNumber(text);
      if (value === null)
        throw new CommandError(`Give the timer a number, it got "${text}"`);
      return value;
    };
    const command = await this.freeze(timer.command, frame);
    this.script.timers.start({
      name: await this.timerName(timer.name, frame),
      repetitions: await amount(timer.repetitions),
      milliseconds:
        (await amount(timer.interval)) * (timer.isMilliseconds ? 1 : 1_000),
      run: () => this.script.runCommand(command, this.chat),
    });
  }

  // We fill in every value when the timer is set, so it later runs plain text.
  private async freeze(
    command: SimpleCommand,
    frame: Frame,
  ): Promise<SimpleCommand> {
    const freezePhrase = async (phrase: Phrase): Promise<Phrase> =>
      (await this.values.readWords(phrase, frame)).map(plainWord);
    switch (command.kind) {
      case "action":
        return {
          ...command,
          target:
            command.target === "current"
              ? "current"
              : plainWord(await this.values.readWord(command.target, frame)),
          words: await freezePhrase(command.words),
        };
      case "call":
        return { ...command, words: await freezePhrase(command.words) };
      case "assign": {
        const value = await this.values.readAssigned(command.value, frame);
        return {
          ...command,
          value: { kind: "phrase", phrase: [plainWord(value)] },
        };
      }
      case "adjust":
        return { ...command, amount: await freezePhrase(command.amount) };
      case "unset":
        return command;
    }
  }
}
