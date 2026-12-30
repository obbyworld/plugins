import {
  type Command,
  type Json,
  LIMITS,
  type MemberInfo,
  type MenuItem,
  type MenuPoint,
  type PageAction,
  type PageSection,
  type PluginApi,
  type PluginEvents,
  type ServerInfo,
  type SettingValue,
} from "@obby/plugin-sdk";

const RESERVED = ["me", "msg", "join", "part", "nick", "away", "identify"];
// biome-ignore lint/suspicious/noControlCharactersInRegex: Obby refuses these characters
const FORBIDDEN = /[\0\x01\r\n]/;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,30}$/;
const WORD = /^[^\s:]\S{0,299}$/;
const NICK = /^[^\s:!@*?$#,&+~%.][^\s:!@*?$#,]{0,99}$/;
const encoder = new TextEncoder();

type Listeners = {
  [E in keyof PluginEvents]: ((payload: PluginEvents[E]) => unknown)[];
};

function check(isValid: boolean, problem: string): void {
  if (!isValid) throw new Error(problem);
}

function checkLabel(value: string, limit: number = LIMITS.label): void {
  const { length } = value.replace(INVISIBLE, "").trim();
  check(length > 0 && length <= limit, `Invalid label ${value}`);
}

function checkText(text: string): void {
  check(!!text.trim() && !FORBIDDEN.test(text), "Invalid text");
  check(
    encoder.encode(text).length <= LIMITS.messageBytes,
    `Text is longer than ${LIMITS.messageBytes} bytes`,
  );
}

function checkCount(items: readonly unknown[], limit: number): void {
  check(items.length <= limit, `Use at most ${limit}`);
}

function checkCall(args: unknown): void {
  check(JSON.stringify(args).length <= LIMITS.callLength, "Call is too long");
}

function checkActions(actions: readonly PageAction[] = []): void {
  checkCount(actions, LIMITS.actions);
  for (const { label } of actions) checkLabel(label);
}

function checkSection(section: PageSection): void {
  const { title, description, rows = [], form, actions } = section;
  checkLabel(title);
  if (description !== undefined) checkLabel(description, LIMITS.text);
  checkCount(rows, LIMITS.rows);
  for (const row of rows) {
    checkLabel(row.text, LIMITS.text);
    if (row.detail !== undefined) checkLabel(row.detail, LIMITS.text);
    checkActions(row.actions);
  }
  if (form) {
    checkCount(form.fields, LIMITS.fields);
    checkLabel(form.submitLabel);
    for (const { name, label, value = "" } of form.fields) {
      checkLabel(name);
      checkLabel(label);
      check(value.length <= LIMITS.fieldValue, "Invalid field value");
    }
  }
  checkActions(actions);
}

class Allowance {
  private available: number;
  private refilledAt = performance.now();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {
    this.available = burst;
  }

  take(): void {
    const now = performance.now();
    const refill = ((now - this.refilledAt) / 1_000) * this.perSecond;
    this.available = Math.min(this.burst, this.available + refill);
    this.refilledAt = now;
    check(this.available >= 1, "Too many calls, try again in a second");
    this.available -= 1;
  }
}

/** Stands in for Obby and refuses what Obby refuses. */
export class FakeHost {
  /** One entry per call that reached IRC, such as `kick #chan bob reason`. */
  readonly sent: string[] = [];
  readonly lines: string[] = [];
  readonly stored = new Map<string, string>();
  /** The joined channels, by lowercase name. */
  readonly members = new Map<string, MemberInfo[]>();
  /** Names of `irc` calls the user gave no permission for. */
  readonly denied = new Set<string>();
  readonly isupport = new Map<string, string>();
  readonly menus = new Map<MenuPoint, MenuItem[]>();
  servers: ServerInfo[];
  settings: Record<string, SettingValue>;
  /** Turn off for a server that drops our bans and unbans without a word. */
  confirmsBans = true;
  commands: Command[] = [];
  page: PageSection[] = [];

  private readonly sends = new Allowance(
    LIMITS.sendBurst,
    LIMITS.sendsPerSecond,
  );
  private readonly shownLines = new Allowance(
    LIMITS.lineBurst,
    LIMITS.linesPerSecond,
  );
  private readonly surfaces = new Allowance(
    LIMITS.surfaceBurst,
    LIMITS.surfacesPerSecond,
  );
  private readonly listeners: Listeners = {
    message: [],
    notice: [],
    join: [],
    part: [],
    kick: [],
    mode: [],
    topic: [],
    quit: [],
    nick: [],
    connect: [],
    settings: [],
  };

  constructor({
    servers = [{ id: "s1", name: "Test", nick: "me" }],
    settings = {},
  }: {
    servers?: ServerInfo[];
    settings?: Record<string, SettingValue>;
  } = {}) {
    this.servers = servers;
    this.settings = settings;
  }

  readonly api: PluginApi = {
    on: (event, listener) => {
      const listeners = this.listeners[event];
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
    irc: {
      servers: async () => this.servers,
      channels: async (serverId) => {
        this.checkServer(serverId);
        return [...this.members.keys()];
      },
      members: async (serverId, channel) =>
        this.membersOf(serverId, channel).map((member) => ({ ...member })),
      isupport: async (serverId, key) => {
        this.checkServer(serverId);
        return this.isupport.get(key) ?? null;
      },
      say: async (serverId, target, text) =>
        this.sendText("say", serverId, target, text),
      action: async (serverId, target, text) =>
        this.sendText("action", serverId, target, text),
      notice: async (serverId, target, text) =>
        this.sendText("notice", serverId, target, text),
      join: async (serverId, channel) => {
        check(WORD.test(channel), "Invalid channel");
        this.send("join", serverId, channel);
      },
      part: async (serverId, channel) =>
        this.moderate("part", serverId, channel),
      warn: async (serverId, nick, reason) => {
        check(NICK.test(nick), "Invalid nick");
        checkText(reason);
        this.send("warn", serverId, nick, reason);
      },
      kick: async (serverId, channel, nick, reason) => {
        check(NICK.test(nick), "Invalid nick");
        if (reason) checkText(reason);
        const ending = reason ? [reason] : [];
        this.moderate("kick", serverId, channel, nick, ...ending);
      },
      ban: async (serverId, channel, mask) => {
        check(WORD.test(mask), "Invalid ban mask");
        this.moderate("ban", serverId, channel, mask);
        this.confirmBan(serverId, channel, "+b", mask);
      },
      unban: async (serverId, channel, mask) => {
        check(WORD.test(mask), "Invalid ban mask");
        this.moderate("unban", serverId, channel, mask);
        this.confirmBan(serverId, channel, "-b", mask);
      },
      mode: async (serverId, channel, modes, ...args) => {
        for (const arg of args) check(WORD.test(arg), "Invalid mode argument");
        this.moderate("mode", serverId, channel, modes, ...args);
      },
    },
    storage: {
      get: async (key) => JSON.parse(this.stored.get(key) ?? "null"),
      set: async (key, value) => this.store(key, value),
      delete: async (key) => {
        this.stored.delete(key);
      },
      list: async (prefix = "") =>
        [...this.stored.keys()].filter((key) => key.startsWith(prefix)),
    },
    settings: { get: async () => this.settings },
    menus: {
      set: async (point, items) => {
        this.surfaces.take();
        checkCount(items, LIMITS.menuItems);
        for (const { label } of items) checkLabel(label);
        this.menus.set(point, items);
      },
    },
    commands: {
      set: async (commands) => {
        this.surfaces.take();
        checkCount(commands, LIMITS.commands);
        for (const { description } of commands)
          checkLabel(description, LIMITS.text);
        const isUsable = ({ name }: Command) =>
          COMMAND_NAME.test(name) && !RESERVED.includes(name);
        this.commands = commands.filter(isUsable);
        return commands
          .filter((command) => !isUsable(command))
          .map(({ name }) => name);
      },
    },
    page: {
      set: async (sections) => {
        checkCall(sections);
        this.surfaces.take();
        checkCount(sections, LIMITS.sections);
        sections.forEach(checkSection);
        checkCount(
          sections.flatMap(({ rows = [] }) => rows),
          LIMITS.pageRows,
        );
        this.page = sections;
      },
    },
    lines: {
      show: async (serverId, target, text) => {
        this.checkServer(serverId);
        checkText(text);
        this.shownLines.take();
        this.lines.push(`${target} ${text}`);
      },
    },
  };

  /** Resolves once every listener is done. */
  async emit<E extends keyof PluginEvents>(
    event: E,
    payload: PluginEvents[E],
  ): Promise<void> {
    await this.deliver(event, payload);
  }

  store(key: string, value: Json): void {
    checkCall([key, value]);
    check(!!key && key.length <= LIMITS.storageKey, "Invalid storage key");
    const text = JSON.stringify(value);
    check(text.length <= LIMITS.storageValue, "Value is too long to store");
    let total = key.length + text.length;
    for (const [other, saved] of this.stored)
      if (other !== key) total += other.length + saved.length;
    check(total <= LIMITS.storageTotal, "Plugin storage is full");
    this.stored.set(key, text);
  }

  section(title: string): PageSection | undefined {
    return this.page.find((section) => section.title === title);
  }

  private checkServer(serverId: string): void {
    check(
      this.servers.some(({ id }) => id === serverId),
      "Server is not connected",
    );
  }

  private membersOf(serverId: string, channel: string): MemberInfo[] {
    this.checkServer(serverId);
    const members = this.members.get(channel.toLowerCase());
    if (!members) throw new Error("Not in that channel");
    return members;
  }

  private send(name: string, serverId: string, ...args: string[]): void {
    check(!this.denied.has(name), `Permission for ${name} is not granted`);
    this.checkServer(serverId);
    this.sends.take();
    this.sent.push([name, ...args].join(" "));
  }

  private confirmBan(
    serverId: string,
    channel: string,
    modes: string,
    mask: string,
  ): void {
    const nick = this.servers.find(({ id }) => id === serverId)?.nick ?? "";
    if (this.confirmsBans)
      this.deliver("mode", { serverId, channel, nick, modes, args: [mask] });
  }

  private deliver<E extends keyof PluginEvents>(
    event: E,
    payload: PluginEvents[E],
  ): Promise<unknown> {
    return Promise.all(
      this.listeners[event].map(async (listener) => listener(payload)),
    );
  }

  private sendText(
    name: string,
    serverId: string,
    target: string,
    text: string,
  ): void {
    checkText(text);
    if (target.startsWith("#")) this.membersOf(serverId, target);
    else check(NICK.test(target), "Invalid nick");
    this.send(name, serverId, target, text);
  }

  private moderate(
    name: string,
    serverId: string,
    channel: string,
    ...args: string[]
  ): void {
    this.membersOf(serverId, channel);
    this.send(name, serverId, channel, ...args);
  }
}
