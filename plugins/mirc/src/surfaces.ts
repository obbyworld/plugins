import {
  type Command,
  type CommandContext,
  LIMITS,
  type MemberContext,
  type MenuItem,
  type PluginApi,
} from "@obby/plugin-sdk";
import { type Chat, type ChatDirectory, EMPTY_CHAT } from "./chat";
import { messageOf } from "./errors";
import type { ScriptLibrary } from "./library";
import { slashCommandsOf } from "./summary";

interface Refusal {
  script: string;
  message: string;
}

interface OwnedCommand {
  script: string;
  command: Command;
}

export class Surfaces {
  refusals: Refusal[] = [];
  private lastSync: Promise<void> = Promise.resolve();

  constructor(
    private readonly obby: PluginApi,
    private readonly directory: ChatDirectory,
    private readonly library: ScriptLibrary,
  ) {}

  sync(): Promise<void> {
    const next = async () => {
      const refusals: Refusal[] = [];
      this.refusals = refusals;
      try {
        await this.registerCommands(refusals);
      } catch (error) {
        refusals.push({ script: "Commands", message: messageOf(error) });
      }
      try {
        await this.obby.menus.set("member", this.collectMenu(refusals));
      } catch (error) {
        refusals.push({ script: "Menu", message: messageOf(error) });
      }
    };
    this.lastSync = this.lastSync.then(next, next);
    return this.lastSync;
  }

  private async registerCommands(refusals: Refusal[]): Promise<void> {
    const commands = this.collectCommands(refusals);
    const leftOut = await this.obby.commands.set(
      [...commands.values()].map(({ command }) => command),
    );
    for (const name of leftOut)
      refusals.push({
        script: commands.get(name)?.script ?? "Commands",
        message: `Rename the alias ${name}. Obby or IRC uses /${name}, or a command cannot have that name`,
      });
  }

  private collectCommands(refusals: Refusal[]): Map<string, OwnedCommand> {
    const commands = new Map<string, OwnedCommand>();
    for (const { script, runtime } of this.library.running)
      for (const name of slashCommandsOf(runtime.program)) {
        const refusal = refuseCommand(name, commands);
        if (refusal) {
          refusals.push({ script: script.name, message: refusal });
          continue;
        }
        commands.set(name, {
          script: script.name,
          command: {
            name,
            description: `Run ${name} from the script ${script.name}`,
            run: async (context) =>
              runtime.runAlias(name, context.text, await this.chatOf(context)),
          },
        });
      }
    return commands;
  }

  private collectMenu(refusals: Refusal[]): MenuItem[] {
    const items: MenuItem[] = [];
    for (const { script, runtime } of this.library.running)
      for (const [index, { label }] of runtime.program.menu.entries()) {
        if (items.length >= LIMITS.menuItems) {
          refusals.push({
            script: script.name,
            message: `Left out the menu item ${label}. ${LIMITS.menuItems} items fit`,
          });
          continue;
        }
        items.push({
          label,
          run: (member) => runtime.runMenuEntry(index, memberChat(member)),
        });
      }
    return items;
  }

  private async chatOf({ serverId, target }: CommandContext): Promise<Chat> {
    if (!target) return { ...EMPTY_CHAT, serverId };
    const isChannel = await this.directory.isChannel(serverId, target);
    return {
      ...EMPTY_CHAT,
      serverId,
      channel: isChannel ? target : null,
      current: target,
      nick: isChannel ? "" : target,
    };
  }
}

function refuseCommand(
  name: string,
  taken: ReadonlyMap<string, OwnedCommand>,
): string | null {
  const owner = taken.get(name)?.script;
  if (owner) return `Rename /${name}, the script ${owner} already adds it`;
  if (taken.size >= LIMITS.commands)
    return `Left out /${name}. Obby takes ${LIMITS.commands} commands`;
  return null;
}

const memberChat = ({ serverId, channel, nick }: MemberContext): Chat => ({
  ...EMPTY_CHAT,
  serverId,
  channel: channel ?? null,
  current: channel ?? nick,
  nick,
});
