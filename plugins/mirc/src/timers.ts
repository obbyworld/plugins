import { CommandError } from "./errors";
import { type Budget, SCRIPT_LIMITS } from "./limits";
import { compileWildcard, isMatch } from "./pattern";
import { fold } from "./text";

interface TimerRequest {
  name: string;
  repetitions: number;
  milliseconds: number;
  run: () => void;
}

export class Timers {
  private readonly active = new Map<string, ReturnType<typeof setInterval>>();

  start({ name, repetitions, milliseconds, run }: TimerRequest): void {
    if (!Number.isInteger(repetitions) || repetitions < 0 || milliseconds < 0)
      throw new CommandError(
        "Set the timer to a whole number of times and 0 seconds or more",
      );
    if (milliseconds > SCRIPT_LIMITS.timerMs)
      throw new CommandError("Set the timer to one day or less");
    const key = fold(name) || this.freeNumber();
    if (!this.active.has(key) && this.active.size >= SCRIPT_LIMITS.timers)
      throw new CommandError(
        `Stop a timer first. A script runs ${SCRIPT_LIMITS.timers}`,
      );
    this.stop(key);
    let left = repetitions;
    const shortest =
      repetitions === 1
        ? SCRIPT_LIMITS.singleTimerMs
        : SCRIPT_LIMITS.repeatingTimerMs;
    const timer = setInterval(
      () => {
        left -= 1;
        if (left === 0) this.stop(key);
        run();
      },
      Math.max(milliseconds, shortest),
    );
    this.active.set(key, timer);
  }

  stopMatching(name: string, budget: Budget): void {
    const pattern = compileWildcard(name);
    for (const key of [...this.active.keys()]) {
      budget.spendSearch(name.length, key.length);
      if (isMatch(pattern, key)) this.stop(key);
    }
  }

  stopAll(): void {
    for (const key of [...this.active.keys()]) this.stop(key);
  }

  private stop(key: string): void {
    clearInterval(this.active.get(key));
    this.active.delete(key);
  }

  private freeNumber(): string {
    let number = 1;
    while (this.active.has(String(number))) number += 1;
    return String(number);
  }
}
