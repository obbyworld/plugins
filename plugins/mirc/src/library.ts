import type { Json, PluginApi } from "@obby/plugin-sdk";
import { messageOf } from "./errors";
import type { EventName, Occurrence } from "./events";
import { SCRIPT_LIMITS } from "./limits";
import { type ParsedScript, parseScript } from "./parser";
import { ScriptRuntime, type ScriptServices } from "./script-runtime";
import { isReadable, isSameText } from "./text";

interface SavedScript {
  id: number;
  name: string;
  source: string;
  isOn: boolean;
}

export interface Script extends SavedScript {
  parsed: ParsedScript;
  runtime: ScriptRuntime | null;
}

const SCRIPT_KEY = "script:";
const VARIABLES_KEY = "variables:";
const SAVE_DELAY_MS = 1_000;

function readSaved(value: Json | null): SavedScript | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const { id, name, source, isOn } = value;
  return typeof id === "number" &&
    typeof name === "string" &&
    typeof source === "string" &&
    typeof isOn === "boolean"
    ? { id, name, source, isOn }
    : null;
}

export interface Draft {
  id: number | null;
  name: string;
  source: string;
}

export class ScriptLibrary {
  private list: Script[] = [];
  private readonly saveTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();

  constructor(
    private readonly storage: PluginApi["storage"],
    private readonly services: ScriptServices,
    private readonly onProblem: () => void,
  ) {}

  get scripts(): readonly Script[] {
    return this.list;
  }

  get running(): { script: Script; runtime: ScriptRuntime }[] {
    return this.list.flatMap((script) =>
      script.runtime ? [{ script, runtime: script.runtime }] : [],
    );
  }

  async load(): Promise<void> {
    const keys = await this.storage.list(SCRIPT_KEY);
    const values = await Promise.all(
      keys.map((key) => this.storage.get<Json>(key)),
    );
    const saved = values.flatMap((value) => readSaved(value) ?? []);
    saved.sort((a, b) => a.id - b.id);
    for (const script of saved)
      this.list.push(await this.prepare(script, parseScript(script.source)));
  }

  findDraftProblem({ id, name, source }: Draft): string | null {
    if (!isReadable(name)) return "Write a name for the script";
    if (name.length > SCRIPT_LIMITS.scriptNameLength)
      return `Keep the name under ${SCRIPT_LIMITS.scriptNameLength} characters`;
    if (!source.trim()) return "Paste the script text";
    if (
      this.list.some(
        (script) => script.id !== id && isSameText(script.name, name),
      )
    )
      return "Pick another name, a script already has this one";
    if (id === null && this.list.length >= SCRIPT_LIMITS.scripts)
      return `Remove a script first. ${SCRIPT_LIMITS.scripts} scripts fit`;
    return null;
  }

  async save({ id, name, source }: Draft, parsed: ParsedScript): Promise<void> {
    const known = this.list.find((script) => script.id === id);
    const nextId = Math.max(0, ...this.list.map((script) => script.id)) + 1;
    const saved: SavedScript = {
      id: known?.id ?? nextId,
      name,
      source,
      isOn: true,
    };
    await this.store(saved);
    if (known) await this.stop(known);
    const script = await this.prepare(saved, parsed);
    this.list = known
      ? this.list.map((other) => (other === known ? script : other))
      : [...this.list, script];
    if (!known) await script.runtime?.runEvent("load");
    await script.runtime?.runEvent("start");
  }

  async setOn(id: number, isOn: boolean): Promise<void> {
    const script = this.list.find((candidate) => candidate.id === id);
    if (!script || script.isOn === isOn) return;
    await this.store({ ...script, isOn });
    if (script.runtime) await this.stop(script);
    const next = await this.prepare({ ...script, isOn }, script.parsed);
    this.list = this.list.map((other) => (other === script ? next : other));
    await next.runtime?.runEvent("start");
  }

  async remove(id: number): Promise<void> {
    const script = this.list.find((candidate) => candidate.id === id);
    if (!script) return;
    script.runtime?.stop();
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    this.list = this.list.filter((other) => other !== script);
    await this.storage.delete(SCRIPT_KEY + id);
    await this.storage.delete(VARIABLES_KEY + id);
  }

  listensTo(event: EventName): boolean {
    return this.running.some(({ runtime }) => runtime.listensTo(event));
  }

  async dispatch(occurrence: Occurrence): Promise<void> {
    for (const { runtime } of this.running) await runtime.handle(occurrence);
  }

  async startAll(): Promise<void> {
    for (const { runtime } of this.running) await runtime.runEvent("start");
  }

  private store({ id, name, source, isOn }: SavedScript): Promise<void> {
    return this.storage.set(SCRIPT_KEY + id, { id, name, source, isOn });
  }

  private async prepare(
    saved: SavedScript,
    parsed: ParsedScript,
  ): Promise<Script> {
    const { id, name, source, isOn } = saved;
    const canRun = isOn && parsed.errors.length === 0;
    const runtime = canRun
      ? new ScriptRuntime({
          script: parsed,
          savedVariables: await this.storage.get<Json>(VARIABLES_KEY + id),
          ...this.services,
          onVariablesChange: () => this.scheduleSave(id),
          onProblem: this.onProblem,
        })
      : null;
    return { id, name, source, isOn, parsed, runtime };
  }

  private async stop({ id, runtime }: Script): Promise<void> {
    runtime?.stop();
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    if (runtime) await this.saveVariables(id, runtime);
  }

  private saveVariables(id: number, runtime: ScriptRuntime): Promise<void> {
    return this.storage.set(VARIABLES_KEY + id, runtime.variablesToJson());
  }

  private scheduleSave(id: number): void {
    if (this.saveTimers.has(id)) return;
    this.saveTimers.set(
      id,
      setTimeout(async () => {
        this.saveTimers.delete(id);
        const runtime = this.list.find((script) => script.id === id)?.runtime;
        if (!runtime) return;
        try {
          await this.saveVariables(id, runtime);
        } catch (error) {
          runtime.reportProblem(0, messageOf(error));
        }
      }, SAVE_DELAY_MS),
    );
  }
}
