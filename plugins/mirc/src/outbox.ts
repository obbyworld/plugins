import { LIMITS, type PluginApi } from "@obby/plugin-sdk";
import type { SendKind } from "./actions";
import { CommandError, messageOf } from "./errors";
import { sleep } from "./sleep";

class Throttle {
  private readyAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly burst: number,
    private readonly periodMs: number,
  ) {}

  async take(): Promise<void> {
    const now = performance.now();
    const turn = Math.max(this.readyAt, now - (this.burst - 1) * this.periodMs);
    this.readyAt = turn + this.periodMs;
    if (turn > now) await sleep(turn - now);
  }
}

// We stay under the limits of Obby, so it has no reason to refuse a call.
const SHARE = 0.8;

const throttleFor = (burst: number, perSecond: number): Throttle =>
  new Throttle(Math.floor(burst * SHARE), 1_000 / (perSecond * SHARE));

export class Outbox {
  private readonly throttles: Record<SendKind, Throttle> = {
    sends: throttleFor(LIMITS.sendBurst, LIMITS.sendsPerSecond),
    lines: throttleFor(LIMITS.lineBurst, LIMITS.linesPerSecond),
  };

  constructor(private readonly obby: PluginApi) {}

  async perform(
    kind: SendKind,
    checkIsRunning: () => void,
    call: (obby: PluginApi) => Promise<void>,
  ): Promise<void> {
    await this.throttles[kind].take();
    checkIsRunning();
    try {
      await call(this.obby);
    } catch (error) {
      throw new CommandError(messageOf(error));
    }
  }
}
