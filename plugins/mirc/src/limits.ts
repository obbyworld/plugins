import { LimitError } from "./errors";

/** What one script may use. The limits of Obby itself are `LIMITS` in the SDK. */
export const SCRIPT_LIMITS = {
  scripts: 10,
  scriptBytes: 40_000,
  scriptNameLength: 40,
  nesting: 25,
  stepsPerRun: 10_000,
  actionsPerRun: 20,
  aliasDepth: 25,
  textLength: 4_000,
  nameLength: 100,
  variables: 200,
  variableBytes: 40_000,
  timers: 20,
  repeatingTimerMs: 1_000,
  singleTimerMs: 100,
  timerMs: 24 * 60 * 60 * 1_000,
  banDays: 30,
  queuedRuns: 50,
} as const;

export function checkLength(length: number): void {
  if (length > SCRIPT_LIMITS.textLength)
    throw new LimitError(
      `Stopped: a text grew over ${SCRIPT_LIMITS.textLength} characters`,
    );
}

export function limitText(text: string): string {
  checkLength(text.length);
  return text;
}

const COMPARISONS_PER_STEP = 2_000;

export class Budget {
  private steps = 0;
  private actions = 0;

  spend(steps = 1): void {
    this.steps += steps;
    if (this.steps > SCRIPT_LIMITS.stepsPerRun)
      throw new LimitError(
        `Stopped after ${SCRIPT_LIMITS.stepsPerRun} steps. Check the while loops`,
      );
  }

  spendSearch(wanted: number, length: number): void {
    this.spend(
      Math.min(
        SCRIPT_LIMITS.stepsPerRun,
        Math.ceil((wanted * length) / COMPARISONS_PER_STEP),
      ),
    );
  }

  spendAction(): void {
    this.actions += 1;
    if (this.actions > SCRIPT_LIMITS.actionsPerRun)
      throw new LimitError(
        `Stopped after ${SCRIPT_LIMITS.actionsPerRun} messages or other actions in one run`,
      );
  }
}
