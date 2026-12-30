"use strict";
(() => {
  // sdk/index.js
  var definePlugin = (setup2) => globalThis.obbyDefinePlugin(setup2);
  var LIMITS = Object.freeze({
    label: 60,
    text: 300,
    menuItems: 20,
    commands: 50,
    sections: 10,
    rows: 100,
    pageRows: 300,
    actions: 5,
    fields: 10,
    fieldValue: 4e4,
    messageBytes: 400,
    sendBurst: 10,
    sendsPerSecond: 1,
    lineBurst: 30,
    linesPerSecond: 5,
    surfaceBurst: 20,
    surfacesPerSecond: 4,
    callLength: 128 * 1024,
    callBurst: 1e3,
    callsPerSecond: 300,
    storageKey: 100,
    storageValue: 1e5,
    storageTotal: 1e6
  });

  // shared/modes.ts
  var DEFAULT_PREFIX = "(qaohv)~&@%+";
  var DEFAULT_MODES = "beI,k,l,imnpst";
  function toChannelModes(prefix, modes) {
    const [, letters = "", symbols = ""] = /^\(([^)]*)\)(.*)$/.exec(prefix ?? DEFAULT_PREFIX) ?? [];
    const [lists = "", always = "", whenSet = ""] = (modes ?? DEFAULT_MODES).split(",");
    return {
      ranks: new Map(
        [...letters].map((letter, index) => [letter, symbols[index] ?? ""])
      ),
      withValue: letters + lists + always,
      withValueWhenSet: whenSet
    };
  }
  function ranksDownTo({ ranks }, symbol) {
    const all = [...ranks];
    const lowest = all.findIndex(([, each]) => each === symbol);
    return new Map(all.slice(0, lowest + 1));
  }
  function splitModes(modes, args, { withValue, withValueWhenSet }) {
    const values = [...args];
    const changes = [];
    let sign = "+";
    for (const letter of modes) {
      if (letter === "+" || letter === "-") {
        sign = letter;
        continue;
      }
      const hasValue = withValue.includes(letter) || sign === "+" && withValueWhenSet.includes(letter);
      changes.push({
        sign,
        letter,
        value: hasValue ? values.shift() ?? null : null
      });
    }
    return changes;
  }

  // shared/timed-bans.ts
  var TIMED_BANS_KEY = "timed-bans";
  var MAX_TIMED_BANS = LIMITS.rows;
  var DAY = 864e5;
  var FIRST_RETRY = 5e3;
  var LAST_RETRY = 36e5;
  var ECHO_WAIT = 3e4;
  var LIFT_EVERY = 2e3 / LIMITS.sendsPerSecond;
  var isSame = (a, b) => a.toLowerCase() === b.toLowerCase();
  var keyOf = ({ serverId, channel, mask }) => JSON.stringify([serverId, channel.toLowerCase(), mask.toLowerCase()]);
  function readSavedBan(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    const { serverId, channel, mask, due } = value;
    return typeof serverId === "string" && typeof channel === "string" && typeof mask === "string" && typeof due === "number" ? { serverId, channel, mask, due } : null;
  }
  var newEntry = (ban2, isSeen) => ({
    ban: ban2,
    tryAt: ban2.due,
    refusals: 0,
    unanswered: 0,
    isSeen
  });
  var ranksThatBan = (modes) => ranksDownTo(modes, [...modes.ranks.values()].includes("%") ? "%" : "@");
  var TimedBans = class {
    constructor(irc, storage, onChange) {
      this.irc = irc;
      this.storage = storage;
      this.onChange = onChange;
    }
    irc;
    storage;
    onChange;
    entries = /* @__PURE__ */ new Map();
    queue = Promise.resolve();
    timer;
    lastLiftAt = Number.NEGATIVE_INFINITY;
    list() {
      return [...this.entries.values()].map(({ ban: ban2, problem }) => ({ ...ban2, problem })).sort((a, b) => a.due - b.due);
    }
    async load() {
      const saved = await this.storage.get(TIMED_BANS_KEY);
      for (const value of Array.isArray(saved) ? saved : []) {
        const ban2 = readSavedBan(value);
        if (ban2) this.entries.set(keyOf(ban2), newEntry(ban2, true));
      }
      this.schedule();
    }
    /** `null` bans for good, also when the mask was banned for some time before. */
    place(ban2, durationMs) {
      return this.inTurn(async () => {
        const { serverId, channel, mask } = ban2;
        const previous = this.entries.get(keyOf(ban2));
        if (durationMs === null) {
          await this.irc.ban(serverId, channel, mask);
          if (previous) await this.replace(ban2, void 0);
          return;
        }
        if (!await this.canLift(ban2))
          throw new Error(`Get op in ${channel} to ban for some time`);
        if (!previous && this.entries.size >= MAX_TIMED_BANS)
          throw new Error(
            `Lift some timed bans first, ${MAX_TIMED_BANS} of them fit`
          );
        const due = Math.max(Date.now() + durationMs, previous?.ban.due ?? 0);
        try {
          await this.replace(ban2, newEntry({ ...ban2, due }, false));
          await this.irc.ban(serverId, channel, mask);
        } catch (error) {
          await this.replace(ban2, previous);
          throw error;
        }
      });
    }
    liftNow(ban2) {
      return this.inTurn(async () => {
        const entry = this.entries.get(keyOf(ban2));
        if (!entry) return;
        const due = Math.min(entry.ban.due, Date.now());
        await this.replace(ban2, newEntry({ ...entry.ban, due }, entry.isSeen));
      });
    }
    /** Leaves the ban in place for good. */
    forget(ban2) {
      return this.inTurn(async () => {
        if (this.entries.has(keyOf(ban2))) await this.replace(ban2, void 0);
      });
    }
    onConnect({ serverId }) {
      this.retryNow((ban2) => ban2.serverId === serverId);
    }
    onMode(event) {
      const { serverId, channel, modes, args } = event;
      return this.inTurn(async () => {
        const isHere = (ban2) => ban2.serverId === serverId && isSame(ban2.channel, channel);
        if (![...this.entries.values()].some(({ ban: ban2 }) => isHere(ban2))) return;
        const channelModes = await this.modesOf(serverId);
        const lifters = ranksThatBan(channelModes);
        for (const change of splitModes(modes, args, channelModes)) {
          const { sign, letter, value } = change;
          if (value === null) continue;
          if (letter === "b") {
            const ban2 = { serverId, channel, mask: value };
            await this.onBanChange(ban2, sign === "+");
          } else if (sign === "+" && lifters.has(letter)) {
            if (isSame(value, await this.ownNick(serverId)))
              this.retryNow(isHere);
          }
        }
      });
    }
    async onBanChange(ban2, isBanned) {
      const entry = this.entries.get(keyOf(ban2));
      if (!entry) return;
      if (isBanned) entry.isSeen = true;
      else if (entry.isSeen || entry.unanswered > 0)
        await this.replace(ban2, void 0);
    }
    retryNow(isWanted) {
      for (const entry of this.entries.values()) {
        if (!isWanted(entry.ban)) continue;
        entry.tryAt = entry.ban.due;
        entry.refusals = 0;
        entry.unanswered = Math.min(entry.unanswered, 1);
      }
      this.schedule();
    }
    async replace(ban2, entry) {
      if (entry) this.entries.set(keyOf(ban2), entry);
      else this.entries.delete(keyOf(ban2));
      this.schedule();
      this.onChange();
      if (this.entries.size === 0) await this.storage.delete(TIMED_BANS_KEY);
      else
        await this.storage.set(
          TIMED_BANS_KEY,
          [...this.entries.values()].map(({ ban: saved }) => ({ ...saved }))
        );
    }
    schedule() {
      clearTimeout(this.timer);
      if (this.entries.size === 0) return;
      const next = Math.max(
        Math.min(...[...this.entries.values()].map(({ tryAt }) => tryAt)),
        this.lastLiftAt + LIFT_EVERY
      );
      const wait = Math.min(Math.max(next - Date.now(), 0), DAY);
      this.timer = setTimeout(() => this.inTurn(() => this.liftFirstDue()), wait);
    }
    async liftFirstDue() {
      const now = Date.now();
      const entry = [...this.entries.values()].filter(({ tryAt }) => tryAt <= now).sort((a, b) => a.tryAt - b.tryAt)[0];
      if (entry) await this.lift(entry);
      this.schedule();
    }
    async lift(entry) {
      const problem = await this.tryToLift(entry.ban);
      const now = Date.now();
      if (problem === null) {
        this.lastLiftAt = now;
        entry.tryAt = now + Math.min(ECHO_WAIT * 2 ** entry.unanswered, DAY);
        entry.unanswered += 1;
        entry.problem = "Waiting for the server to lift this ban. Forget it if it is gone.";
      } else {
        entry.tryAt = now + Math.min(FIRST_RETRY * 2 ** entry.refusals, LAST_RETRY);
        entry.refusals += 1;
        entry.problem = problem;
      }
      this.onChange();
    }
    async tryToLift(ban2) {
      const { serverId, channel, mask } = ban2;
      try {
        if (!await this.canLift(ban2))
          return `Get op in ${channel} to lift this ban`;
        await this.irc.unban(serverId, channel, mask);
        return null;
      } catch (error) {
        if (error instanceof Error) return `Retrying: ${error.message}`;
        throw error;
      }
    }
    async canLift({ serverId, channel }) {
      const [nick, members, modes] = await Promise.all([
        this.ownNick(serverId),
        this.irc.members(serverId, channel),
        this.modesOf(serverId)
      ]);
      const prefix = members.find((each) => isSame(each.nick, nick))?.prefix ?? "";
      return [...ranksThatBan(modes).values()].some(
        (symbol) => prefix.includes(symbol)
      );
    }
    async ownNick(serverId) {
      const servers = await this.irc.servers();
      return servers.find(({ id }) => id === serverId)?.nick ?? "";
    }
    async modesOf(serverId) {
      const [prefix, modes] = await Promise.all([
        this.irc.isupport(serverId, "PREFIX"),
        this.irc.isupport(serverId, "CHANMODES")
      ]);
      return toChannelModes(prefix, modes);
    }
    inTurn(task) {
      const done = this.queue.then(task);
      this.queue = Promise.allSettled([done]);
      return done;
    }
  };

  // shared/timed-bans-page.ts
  var shorten = (text) => text.length > LIMITS.text ? `${text.slice(0, LIMITS.text - 3)}...` : text;
  var formatTime = (time) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  var timedBanRows = (bans) => bans.list().map((ban2) => ({
    text: shorten(`${ban2.mask} in ${ban2.channel}`),
    detail: shorten(ban2.problem ?? `Lifts ${formatTime(ban2.due)}`),
    actions: [
      { label: "Unban now", run: () => bans.liftNow(ban2) },
      { label: "Forget", run: () => bans.forget(ban2) }
    ]
  }));

  // plugins/moderation/src/coalesce.ts
  function coalesce(task, delay) {
    let isWaiting = false;
    return () => {
      if (isWaiting) return;
      isWaiting = true;
      setTimeout(() => {
        isWaiting = false;
        return task();
      }, delay);
    };
  }

  // plugins/moderation/src/text.ts
  var fold = (value) => value.toLowerCase();
  var shorten2 = (value, limit) => value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
  var encoder = new TextEncoder();
  function cutToBytes(value, limit) {
    const { read } = encoder.encodeInto(value, new Uint8Array(limit));
    return value.slice(0, read);
  }

  // plugins/moderation/src/config.ts
  var UNIT_MINUTES = {
    m: 1,
    h: 60,
    d: 1440,
    w: 10080
  };
  var MAX_MINUTES = 365 * 1440;
  var INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\s]/gu;
  function parseDuration(value) {
    const match = /^([1-9]\d{0,5})([mhdw])$/.exec(value.trim());
    if (!match) return null;
    const [label, amount, unit = ""] = match;
    const minutes = Number(amount) * (UNIT_MINUTES[unit] ?? Number.NaN);
    return minutes <= MAX_MINUTES ? { label, minutes } : null;
  }
  function cleanReason(value) {
    const line = value.replace(/\p{Cc}+/gu, " ").trim();
    return line.replace(INVISIBLE, "") ? cutToBytes(line, LIMITS.messageBytes) : "";
  }
  var readList = (value) => Array.isArray(value) ? [...new Set(value.map(cleanReason).filter(Boolean))] : [];
  function readConfig(values) {
    const banReason = values.banReason;
    return {
      kickReasons: readList(values.kickReasons),
      warnReasons: readList(values.warnReasons),
      banLengths: readList(values.banLengths).map(parseDuration).filter((duration) => duration !== null),
      banReason: typeof banReason === "string" ? cleanReason(banReason) : ""
    };
  }

  // plugins/moderation/src/mask.ts
  var UNSAFE = /[\s\p{Cc},*?!@]/u;
  var MAX_NICK_LENGTH = 64;
  var MAX_HOST_LENGTH = 128;
  var UNREAL_MAX_MINUTES = 9999;
  var LOOPBACK = /^(localhost(\.localdomain)?|(::ffff:)?127(\.\d+){3}|[0:]+:0*1)$/i;
  var isToken = (value, limit) => value.length > 0 && value.length <= limit && !UNSAFE.test(value) && !/^[:$~]/.test(value);
  var isSafeNick = (nick) => isToken(nick, MAX_NICK_LENGTH);
  var isKnownHost = (host) => host !== void 0 && host.length <= MAX_HOST_LENGTH && !UNSAFE.test(host) && !LOOPBACK.test(host) && /[\p{L}\p{N}]/u.test(host) && host.toLowerCase() !== "unknown";
  function hostMask(nick, host) {
    if (isKnownHost(host)) return `*!*@${host}`;
    if (isSafeNick(nick)) return `${nick}!*@*`;
    throw new Error(
      "Set this ban by hand, a safe ban mask cannot hold this nick"
    );
  }
  function parseExtban(isupport) {
    const match = /^([^,]?),([A-Za-z]+)$/.exec(isupport ?? "");
    return match ? { prefix: match[1] ?? "", letters: match[2] ?? "" } : null;
  }
  function accountMask(isupport, account) {
    const extban = parseExtban(isupport);
    if (!extban || !account || account === "0") return null;
    if (!isToken(account, MAX_NICK_LENGTH)) return null;
    const { prefix, letters } = extban;
    if ((prefix === "~" || prefix === "$") && letters.includes("a"))
      return `${prefix}a:${account}`;
    if (prefix === "" && letters.includes("R")) return `R:${account}`;
    return null;
  }
  function serverTimedMask(isupport, minutes, mask) {
    const extban = parseExtban(isupport);
    return extban?.prefix === "~" && extban.letters.includes("t") && minutes <= UNREAL_MAX_MINUTES ? `~t:${minutes}:${mask}` : null;
  }

  // plugins/moderation/src/ban.ts
  async function identify({ api, roster }, serverId, channel, nick) {
    const known = roster.get(serverId, nick);
    const members = await api.irc.members(serverId, channel);
    const member = members.find((each) => fold(each.nick) === fold(nick));
    return {
      host: member?.host ?? known?.host,
      account: member?.account ?? known?.account
    };
  }
  async function ban(deps, { serverId, channel, nick }, kind, reason) {
    if (!channel) return;
    const { api, timedBans, notify } = deps;
    const { host, account } = await identify(deps, serverId, channel, nick);
    const extban = await api.irc.isupport(serverId, "EXTBAN");
    if (kind === "account") {
      const byAccount = accountMask(extban, account);
      const mask = byAccount ?? hostMask(nick, host);
      await timedBans.place({ serverId, channel, mask }, null);
      if (!byAccount)
        notify(
          `Banned ${mask} in ${channel}. Ban by account needs a logged in member and server support.`
        );
    } else {
      const mask = hostMask(nick, host);
      const timed = serverTimedMask(extban, kind.minutes, mask);
      if (timed) await api.irc.ban(serverId, channel, timed);
      else
        await timedBans.place({ serverId, channel, mask }, kind.minutes * 6e4);
    }
    await api.irc.kick(serverId, channel, nick, reason);
  }

  // plugins/moderation/src/menus.ts
  var item = (label, run, danger = true) => ({
    label: shorten2(label, LIMITS.label),
    danger,
    run
  });
  async function setMenus(deps, { kickReasons, warnReasons, banLengths, banReason }) {
    const { api } = deps;
    const banItem = (label, kind) => item(
      label,
      (context) => ban(deps, context, kind, banReason)
    );
    const kicks = kickReasons.map(
      (reason) => item(
        reason,
        ({ serverId, channel, nick }) => channel ? api.irc.kick(serverId, channel, nick, reason) : void 0
      )
    );
    const warnings = warnReasons.map(
      (reason) => item(
        reason,
        ({ serverId, nick }) => api.irc.warn(serverId, nick, reason),
        false
      )
    );
    const bans = [
      banItem("Ban by account", "account"),
      ...banLengths.map((length) => banItem(`Ban for ${length.label}`, length))
    ];
    await Promise.all([
      api.menus.set("member.kick", kicks.slice(0, LIMITS.menuItems)),
      api.menus.set("member.warn", warnings.slice(0, LIMITS.menuItems)),
      api.menus.set("member.ban", bans.slice(0, LIMITS.menuItems))
    ]);
  }

  // plugins/moderation/src/page.ts
  var MAX_RESULTS = 50;
  var clip = (text) => shorten2(text, LIMITS.text);
  function searchHint(query, results) {
    if (!query) return "Enter a nick or a host to find other nicks.";
    return results.length === 0 ? "Try another nick or host." : void 0;
  }
  function buildPage(state) {
    const { timedBans, query, results, notice } = state;
    const sections = [
      {
        title: "Timed bans",
        description: timedBans.length === 0 ? "Ban someone for a set time from the member menu." : void 0,
        rows: timedBans
      },
      {
        title: "Seen as",
        description: searchHint(query, results),
        form: {
          fields: [{ name: "query", label: "Nick or host", value: query }],
          submitLabel: "Find other nicks",
          run: (values) => state.search(values.query ?? "")
        },
        rows: results.slice(0, MAX_RESULTS).map(({ host, nicks, isShared }) => ({
          text: clip(host),
          detail: clip(
            `${isShared ? "Many people use this host: " : ""}${nicks.join(", ")}`
          )
        })),
        actions: [
          { label: "Forget all hosts", danger: true, run: state.forgetHosts }
        ]
      }
    ];
    if (notice)
      sections.unshift({ title: "Last notice", description: clip(notice) });
    return sections;
  }

  // plugins/moderation/src/roster.ts
  var Roster = class {
    servers = /* @__PURE__ */ new Map();
    get(serverId, nick) {
      return this.servers.get(serverId)?.get(fold(nick));
    }
    set(serverId, nick, identity) {
      const nicks = this.servers.get(serverId) ?? /* @__PURE__ */ new Map();
      this.servers.set(serverId, nicks.set(fold(nick), identity));
    }
    delete(serverId, nick) {
      this.servers.get(serverId)?.delete(fold(nick));
    }
    clear(serverId) {
      this.servers.delete(serverId);
    }
  };

  // plugins/moderation/src/seen.ts
  var SEEN_LIMITS = {
    age: 90 * 864e5,
    entries: 1e3,
    // We leave room for 25 servers in what Obby stores for a plugin.
    characters: LIMITS.storageTotal / 25,
    nicksPerHost: 30
  };
  var isSighting = (value) => Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "string" && typeof value[2] === "number";
  var SeenIndex = class {
    servers = /* @__PURE__ */ new Map();
    record(serverId, sighting) {
      const [host, nick, seenAt] = sighting;
      if (!isKnownHost(host) || !isSafeNick(nick)) return false;
      const entries = this.servers.get(serverId) ?? /* @__PURE__ */ new Map();
      this.servers.set(serverId, entries);
      const key = `${fold(host)} ${fold(nick)}`;
      if ((entries.get(key)?.[2] ?? -1) > seenAt) return false;
      entries.delete(key);
      entries.set(key, sighting);
      const oldest = entries.keys().next().value;
      if (entries.size > SEEN_LIMITS.entries && oldest !== void 0)
        entries.delete(oldest);
      return true;
    }
    restore(serverId, stored) {
      if (!Array.isArray(stored)) return;
      const current = [...this.servers.get(serverId)?.values() ?? []];
      this.servers.delete(serverId);
      const all = [...stored.filter(isSighting), ...current];
      for (const sighting of all.sort((a, b) => a[2] - b[2]))
        this.record(serverId, sighting);
    }
    clear() {
      this.servers.clear();
    }
    pruneAndList(serverId, now) {
      const entries = this.servers.get(serverId) ?? /* @__PURE__ */ new Map();
      let size = JSON.stringify([...entries.values()]).length;
      for (const [key, sighting] of entries) {
        const isExpired = now - sighting[2] > SEEN_LIMITS.age;
        if (!isExpired && size <= SEEN_LIMITS.characters) continue;
        size -= JSON.stringify(sighting).length + 1;
        entries.delete(key);
      }
      return [...entries.values()];
    }
    search(query, now) {
      const wanted = fold(query.trim());
      if (!wanted) return [];
      const results = [];
      for (const [serverId, entries] of this.servers) {
        const hosts = /* @__PURE__ */ new Map();
        for (const sighting of entries.values()) {
          if (now - sighting[2] > SEEN_LIMITS.age) continue;
          const key = fold(sighting[0]);
          hosts.set(key, [...hosts.get(key) ?? [], sighting]);
        }
        for (const [key, sightings] of hosts) {
          const isMatch = key === wanted || sightings.some(([, nick]) => fold(nick) === wanted);
          if (!isMatch) continue;
          results.push({
            serverId,
            host: sightings[0]?.[0] ?? key,
            nicks: sightings.map(([, nick]) => nick).reverse().slice(0, SEEN_LIMITS.nicksPerHost),
            isShared: sightings.length > SEEN_LIMITS.nicksPerHost
          });
        }
      }
      return results;
    }
  };

  // plugins/moderation/src/setup.ts
  var SEEN_PREFIX = "seen:";
  var SAVE_DELAY = 5e3;
  var RENDER_DELAY = 500;
  var MAX_QUERY_LENGTH = 128;
  async function setup(api) {
    const roster = new Roster();
    const seen = new SeenIndex();
    const unsaved = /* @__PURE__ */ new Set();
    let query = "";
    let notice;
    const render = () => api.page.set(
      buildPage({
        timedBans: timedBanRows(timedBans),
        query,
        results: seen.search(query, Date.now()),
        notice,
        forgetHosts,
        search: (value) => {
          query = shorten2(value.trim(), MAX_QUERY_LENGTH);
          return render();
        }
      })
    );
    const refresh = coalesce(render, RENDER_DELAY);
    const timedBans = new TimedBans(api.irc, api.storage, refresh);
    const deps = {
      api,
      roster,
      timedBans,
      notify: (text) => {
        notice = text;
        refresh();
      }
    };
    const saveSeen = (serverId) => {
      const sightings = seen.pruneAndList(serverId, Date.now());
      const key = SEEN_PREFIX + serverId;
      return sightings.length > 0 ? api.storage.set(key, sightings) : api.storage.delete(key);
    };
    const loadSeen = async () => {
      for (const key of await api.storage.list(SEEN_PREFIX)) {
        const serverId = key.slice(SEEN_PREFIX.length);
        seen.restore(serverId, await api.storage.get(key));
        await saveSeen(serverId);
      }
    };
    const loaded = loadSeen();
    const save = async () => {
      await loaded;
      const servers = [...unsaved];
      unsaved.clear();
      for (const serverId of servers) await saveSeen(serverId);
    };
    const scheduleSave = coalesce(save, SAVE_DELAY);
    const forgetHosts = async () => {
      seen.clear();
      unsaved.clear();
      for (const key of await api.storage.list(SEEN_PREFIX))
        await api.storage.delete(key);
      await render();
    };
    const recordSighting = (serverId, nick, host) => {
      if (!host || !seen.record(serverId, [host, nick, Date.now()])) return;
      unsaved.add(serverId);
      scheduleSave();
    };
    const onJoin = ({ serverId, nick, host, account }) => {
      roster.set(serverId, nick, { host, account });
      recordSighting(serverId, nick, host);
    };
    const onNick = ({ serverId, nick, newNick }) => {
      const identity = roster.get(serverId, nick);
      roster.delete(serverId, nick);
      roster.delete(serverId, newNick);
      if (!identity) return;
      roster.set(serverId, newNick, identity);
      recordSighting(serverId, nick, identity.host);
      recordSighting(serverId, newNick, identity.host);
    };
    const applySettings = (values) => setMenus(deps, readConfig(values));
    api.on("join", onJoin);
    api.on("nick", onNick);
    api.on("quit", ({ serverId, nick }) => roster.delete(serverId, nick));
    api.on("mode", (event) => timedBans.onMode(event));
    api.on("connect", (event) => {
      roster.clear(event.serverId);
      timedBans.onConnect(event);
    });
    api.on("settings", applySettings);
    await timedBans.load();
    await loaded;
    await render();
    void api.settings.get().then(applySettings);
  }

  // plugins/moderation/src/plugin.ts
  definePlugin(setup);
})();
