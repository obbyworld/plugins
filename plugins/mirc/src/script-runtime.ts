import type { Json } from "@obby/plugin-sdk";
import type { TimedBans } from "../../../shared/timed-bans";
import type { Program, SimpleCommand, Statement } from "./ast";
import { type Chat, type ChatDirectory, EMPTY_CHAT } from "./chat";
import { HaltSignal, messageOf } from "./errors";
import { type EventName, isTriggeredBy, type Occurrence } from "./events";
import { Interpreter } from "./interpreter";
import { SCRIPT_LIMITS } from "./limits";
import type { Outbox } from "./outbox";
import type { ParsedScript } from "./parser";
import { sleep } from "./sleep";
import { splitWords } from "./text";
import { Timers } from "./timers";
import { Variables } from "./variables";

interface Problem {
  line: number;
  message: string;
  count: number;
}

const KEPT_PROBLEMS = 5;

/** What all scripts share. */
export interface ScriptServices {
  directory: ChatDirectory;
  outbox: Outbox;
  timedBans: TimedBans;
}

interface RuntimeOptions extends ScriptServices {
  script: ParsedScript;
  savedVariables: Json | null;
  onVariablesChange: () => void;
  onProblem: () => void;
}

export class ScriptRuntime {
  readonly problems: Problem[] = [];
  private readonly variables: Variables;
  private readonly timers = new Timers();
  private lastRun: Promise<void> = Promise.resolve();
  private waiting = 0;
  private isStopped = false;

  constructor(private readonly options: RuntimeOptions) {
    this.variables = new Variables(options.onVariablesChange);
    this.variables.load(options.savedVariables);
  }

  get program(): Program {
    return this.options.script.program;
  }

  variablesToJson(): Json {
    return this.variables.toJson();
  }

  stop(): void {
    this.isStopped = true;
    this.timers.stopAll();
  }

  listensTo(event: EventName): boolean {
    return this.program.handlers.some((handler) => handler.event === event);
  }

  async handle(occurrence: Occurrence): Promise<void> {
    const { chat, text } = occurrence;
    for (const handler of this.program.handlers) {
      if (!isTriggeredBy(handler, occurrence)) continue;
      if (handler.needsOp && !(await this.amOp(chat, handler.line))) continue;
      void this.start(handler.line, handler.body, splitWords(text), chat);
      // mIRC runs only the first event of a script that fits, so we stop here too.
      return;
    }
  }

  async runEvent(event: "load" | "start"): Promise<void> {
    if (!this.listensTo(event)) return;
    const serverId = await this.options.directory.onlyServerId();
    const chat = { ...EMPTY_CHAT, event, serverId };
    await this.handle({ event, chat, isOwn: true, text: "" });
  }

  runAlias(name: string, text: string, chat: Chat): Promise<void> {
    const alias = this.program.aliases.get(name);
    return alias
      ? this.start(alias.line, alias.body, splitWords(text), chat)
      : Promise.resolve();
  }

  runMenuEntry(index: number, chat: Chat): Promise<void> {
    const entry = this.program.menu[index];
    return entry
      ? this.start(entry.line, entry.body, [chat.nick], chat)
      : Promise.resolve();
  }

  private async amOp(chat: Chat, line: number): Promise<boolean> {
    const { directory } = this.options;
    try {
      return await directory.isOp(chat, await directory.ownNick(chat));
    } catch (error) {
      this.reportProblem(line, messageOf(error));
      return false;
    }
  }

  private runCommand = (command: SimpleCommand, chat: Chat): void => {
    void this.start(command.line, [command], [], chat);
  };

  private start(
    line: number,
    body: readonly Statement[],
    params: readonly string[],
    chat: Chat,
  ): Promise<void> {
    if (this.waiting >= SCRIPT_LIMITS.queuedRuns) {
      this.reportProblem(
        line,
        "Make this run less often, too much happened at once",
      );
      return Promise.resolve();
    }
    this.waiting += 1;
    this.lastRun = this.lastRun.then(async () => {
      await this.run(body, params, chat);
      this.waiting -= 1;
      // We leave a gap between runs so the worker can answer the pings of Obby.
      await sleep(0);
    });
    return this.lastRun;
  }

  private async run(
    body: readonly Statement[],
    params: readonly string[],
    chat: Chat,
  ): Promise<void> {
    if (this.isStopped) return;
    const { directory, outbox, timedBans } = this.options;
    const interpreter = new Interpreter(
      {
        program: this.program,
        variables: this.variables,
        timers: this.timers,
        directory,
        outbox,
        timedBans,
        isStopped: () => this.isStopped,
        reportProblem: this.reportProblem,
        runCommand: this.runCommand,
      },
      chat,
    );
    try {
      await interpreter.run(body, params);
    } catch (error) {
      if (!(error instanceof HaltSignal))
        this.reportProblem(interpreter.line, messageOf(error));
    }
  }

  readonly reportProblem = (line: number, message: string): void => {
    const known = this.problems.find(
      (problem) => problem.line === line && problem.message === message,
    );
    if (known) known.count += 1;
    else {
      this.problems.push({ line, message, count: 1 });
      if (this.problems.length > KEPT_PROBLEMS) this.problems.shift();
    }
    this.options.onProblem();
  };
}
