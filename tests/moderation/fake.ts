import type { MemberContext, MenuPoint } from "@obby/plugin-sdk";
import { vi } from "vitest";
import manifest from "../../plugins/moderation/obby-plugin.json";
import { RENDER_DELAY, setup } from "../../plugins/moderation/src/setup";
import { FakeHost } from "../fake-host";

export const UNREAL = "~,aAcCfGjmnOpqrStT";
export const SOLANUM = "$,ajrxz";
export const INSPIRCD = ",ACNOQRSTUcmnprsz";
export const ERGO = ",m";

export const bob = {
  nick: "bob",
  host: "b.example",
  account: "bobby",
  prefix: "",
};

/** Obby with the moderation plugin, in `#c` where `me` is op. */
export class ModerationHost extends FakeHost {
  constructor() {
    super({
      settings: Object.fromEntries(
        manifest.settings.map((setting) => [setting.key, setting.default]),
      ),
    });
    this.members.set("#c", [{ nick: "me", prefix: "@" }, bob]);
  }

  async start(): Promise<this> {
    await setup(this.api);
    await vi.advanceTimersByTimeAsync(0);
    return this;
  }

  async restart(): Promise<ModerationHost> {
    const restarted = new ModerationHost();
    for (const [key, value] of this.stored) restarted.stored.set(key, value);
    return restarted.start();
  }

  labels(point: MenuPoint): string[] {
    return (this.menus.get(point) ?? []).map((item) => item.label);
  }

  async click(
    point: MenuPoint,
    label: string,
    context: Partial<MemberContext> = {},
  ): Promise<void> {
    const item = this.menus.get(point)?.find((each) => each.label === label);
    if (!item) throw new Error(`No menu item ${label}`);
    await item.run({ serverId: "s1", channel: "#c", nick: "bob", ...context });
    await vi.advanceTimersByTimeAsync(RENDER_DELAY);
  }

  get pendingRows() {
    return this.section("Timed bans")?.rows ?? [];
  }

  async press(label: string): Promise<void> {
    const actions = this.page.flatMap(({ actions = [], rows = [] }) => [
      ...actions,
      ...rows.flatMap((row) => row.actions ?? []),
    ]);
    const action = actions.find((each) => each.label === label);
    if (!action) throw new Error(`No button ${label}`);
    await action.run();
    await vi.advanceTimersByTimeAsync(RENDER_DELAY);
  }

  async search(query: string): Promise<string[]> {
    await this.section("Seen as")?.form?.run({ query });
    return (this.section("Seen as")?.rows ?? []).map(
      (row) => `${row.text}: ${row.detail}`,
    );
  }
}
