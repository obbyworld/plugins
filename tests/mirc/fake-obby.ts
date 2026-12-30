import type {
  MemberInfo,
  MenuItem,
  PageAction,
  PageForm,
  PluginEvents,
} from "@obby/plugin-sdk";
import { vi } from "vitest";
import { setup } from "../../plugins/mirc/src/setup";
import { FakeHost } from "../fake-host";

export class FakeObby extends FakeHost {
  constructor() {
    super();
    this.isupport.set("NETWORK", "TestNet");
  }

  get menu(): MenuItem[] {
    return this.menus.get("member") ?? [];
  }

  /** Starts the plugin on this storage, as after a restart of Obby. */
  async start(): Promise<void> {
    await setup(this.api);
    await this.settle();
  }

  settle(milliseconds = 50): Promise<unknown> {
    return vi.advanceTimersByTimeAsync(milliseconds);
  }

  override async emit<E extends keyof PluginEvents>(
    event: E,
    payload: PluginEvents[E],
  ): Promise<void> {
    await super.emit(event, payload);
    await this.settle();
  }

  say(
    nick: string,
    text: string,
    details: Partial<PluginEvents["message"]> = {},
  ): Promise<void> {
    return this.emit("message", {
      serverId: "s1",
      channel: "#chan",
      nick,
      text,
      isAction: false,
      isOwn: false,
      ...details,
    });
  }

  get form(): PageForm {
    const form = this.page.find((section) => section.form)?.form;
    if (!form) throw new Error("The page has no form");
    return form;
  }

  get pageText(): string {
    return this.page
      .flatMap(({ title, description, rows = [] }) => [
        title,
        description ?? "",
        ...rows.flatMap(({ text, detail }) => [text, detail ?? ""]),
      ])
      .join("\n");
  }

  action(label: string): PageAction {
    const action = this.page
      .flatMap(({ actions = [], rows = [] }) => [
        ...actions,
        ...rows.flatMap((row) => row.actions ?? []),
      ])
      .find((candidate) => candidate.label === label);
    if (!action) throw new Error(`The page has no button ${label}`);
    return action;
  }

  async press(label: string): Promise<void> {
    this.action(label).run();
    await this.settle();
  }

  async submit(name: string, source: string): Promise<void> {
    this.form.run({ name, source });
    await this.settle();
  }

  async addScript(source: string, name = "test"): Promise<void> {
    await this.submit(name, source);
    await this.press("Add script");
  }

  async runCommand(name: string, text = "", target = "#chan"): Promise<void> {
    const command = this.commands.find((candidate) => candidate.name === name);
    if (!command) throw new Error(`There is no /${name}`);
    command.run({ serverId: "s1", target, text });
    await this.settle();
  }

  async pickMenu(label: string, nick: string, channel?: string) {
    const item = this.menu.find((candidate) => candidate.label === label);
    if (!item) throw new Error(`There is no menu item ${label}`);
    item.run({ serverId: "s1", nick, channel });
    await this.settle();
  }
}

export const MEMBERS: MemberInfo[] = [
  { nick: "me", prefix: "@", host: "my.host.example" },
  { nick: "bob", prefix: "", host: "~bob@dsl.isp.example" },
  { nick: "vic", prefix: "+", host: "203.0.113.7" },
  { nick: "olga", prefix: "~" },
];

/** Starts the plugin with one script, in a channel where `me` is op. */
export async function withScript(source: string): Promise<FakeObby> {
  const obby = new FakeObby();
  obby.members.set("#chan", MEMBERS);
  await obby.start();
  await obby.addScript(source);
  return obby;
}

/** The value of one expression, as `/echo` shows it. */
export async function evaluate(
  expression: string,
  params = "",
): Promise<string> {
  const obby = await withScript(
    `alias show { echo # < $+ ${expression} $+ > }`,
  );
  await obby.runCommand("show", params);
  const shown = obby.lines[0];
  if (shown === undefined) throw new Error(`Nothing shown. ${obby.pageText}`);
  return shown.slice("#chan <".length, -1);
}
