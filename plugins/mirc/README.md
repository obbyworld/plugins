# mIRC Scripts

mIRC Scripts is an [Obby](https://github.com/obbyworld/obby) plugin that runs scripts written for [mIRC](https://www.mirc.com), a Windows IRC client with its own scripting language.

![The page of the mIRC Scripts plugin, reviewing a script before it is added](../../screenshots/mirc-review.webp)

## Add a script

1. Open **Plugins** in Obby, install **mIRC Scripts** and click it.
2. Give the script a name and paste its code. This one greets everyone who joins `#lobby`, and adds a `/dice` command:

   ```
   on !*:JOIN:#lobby:msg # Welcome $nick
   alias dice msg # rolled $rand(1,6)
   ```

3. Click **Review script**. Obby shows what the script reacts to and what it can send as you.
4. Click **Add script**. It runs right away, and you can turn it off, edit it or remove it on the same page.

Two permissions start off. Turn on the one for private messages if a script should react to those, and the one for moderation if it should kick, ban or change modes.

## What works

| Part        | Supported                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------- |
| Events      | `TEXT`, `ACTION`, `NOTICE`, `JOIN`, `PART`, `QUIT`, `KICK`, `NICK`, `MODE`, `BAN`, `OP`, `CONNECT`, `LOAD`, `START` |
| Commands    | `/msg`, `/say`, `/me`, `/describe`, `/notice`, `/join`, `/part`, `/kick`, `/ban`, `/mode`, `/echo`, `/timer`      |
| Variables   | `/set`, `/unset`, `/var`, `/inc`, `/dec`                                                                        |
| Control     | `if`, `elseif`, `else`, `while`, `return`, `halt`                                                               |
| Menus       | `menu nicklist`                                                                                                 |
| Identifiers | Nicks, channels, text, tokens, `$calc`, `$rand`, `$time` and `$date`                                             |

An alias becomes a slash command in Obby.

## Differences from mIRC

- Files, sockets, dialogs, windows and `/run` do not work. Obby lists the lines you have to change before you can add the script, and it skips events that it does not know.
- Each script keeps its own variables, so two scripts cannot share one.
- Text from chat is never run as code.
- A script can keep a timed `/ban -u` for up to 30 days. It lifts the ban while Obby is open and you are an operator.
- A script stops after 10,000 steps or 20 messages in one run, and repeating timers wait at least one second.
