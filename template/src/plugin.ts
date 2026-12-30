import { definePlugin } from "@obby/plugin-sdk";

definePlugin((obby) =>
  obby.commands.set([
    {
      name: "roll",
      description: "Roll a die",
      run: ({ serverId, target }) => {
        if (!target) return;
        const number = Math.ceil(Math.random() * 6);
        return obby.irc.say(serverId, target, `rolled ${number}`);
      },
    },
  ]),
);
