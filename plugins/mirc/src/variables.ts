import type { Json } from "@obby/plugin-sdk";
import { LimitError } from "./errors";
import { type Budget, limitText, SCRIPT_LIMITS } from "./limits";
import { isMatch, type Pattern } from "./pattern";
import { byteLength, fold } from "./text";

interface Variable {
  value: string;
  expiresAt: number | null;
}

const storedBytes = (name: string, value: string): number =>
  byteLength(JSON.stringify([name, value]));

export class Variables {
  // We use a Map so a name such as %__proto__ stays an ordinary name.
  private readonly values = new Map<string, Variable>();
  private bytes = 0;

  constructor(private readonly onChange: () => void = () => {}) {}

  has(name: string): boolean {
    return this.read(name) !== undefined;
  }

  get(name: string): string {
    return this.read(name)?.value ?? "";
  }

  set(name: string, value: string, seconds: number | null = null): void {
    limitText(value);
    const known = this.read(name);
    const bytes =
      this.bytes +
      storedBytes(name, value) -
      (known ? storedBytes(name, known.value) : 0);
    if (!known && this.values.size >= SCRIPT_LIMITS.variables)
      throw new LimitError(
        `Unset some variables. A script keeps ${SCRIPT_LIMITS.variables}`,
      );
    if (bytes > SCRIPT_LIMITS.variableBytes)
      throw new LimitError(
        `Store less text. The variables of a script take ${SCRIPT_LIMITS.variableBytes / 1_000} KB`,
      );
    this.bytes = bytes;
    this.values.set(name, {
      value,
      expiresAt: seconds === null ? null : Date.now() + seconds * 1_000,
    });
    this.onChange();
  }

  delete(pattern: Pattern, budget: Budget): void {
    if (pattern.tokens.every(({ kind }) => kind === "text")) {
      this.remove(fold(pattern.source));
      return;
    }
    for (const name of [...this.values.keys()]) {
      budget.spendSearch(pattern.tokens.length, name.length);
      if (isMatch(pattern, name)) this.remove(name);
    }
  }

  toJson(): Json {
    return [...this.values].map(([name, { value, expiresAt }]) => [
      name,
      value,
      expiresAt,
    ]);
  }

  load(saved: Json | null): void {
    if (!Array.isArray(saved)) return;
    for (const entry of saved) {
      if (!Array.isArray(entry)) continue;
      const [name, value, expiresAt] = entry;
      if (typeof name !== "string" || typeof value !== "string") continue;
      this.values.set(name, {
        value,
        expiresAt: typeof expiresAt === "number" ? expiresAt : null,
      });
      this.bytes += storedBytes(name, value);
    }
  }

  private read(name: string): Variable | undefined {
    const known = this.values.get(name);
    if (!known || known.expiresAt === null || known.expiresAt > Date.now())
      return known;
    this.remove(name);
    return undefined;
  }

  private remove(name: string): void {
    const known = this.values.get(name);
    if (!known) return;
    this.values.delete(name);
    this.bytes -= storedBytes(name, known.value);
    this.onChange();
  }
}
