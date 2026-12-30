import { LIMITS, type SettingValue } from "@obby/plugin-sdk";
import { cutToBytes } from "./text";

export interface Duration {
  label: string;
  minutes: number;
}

export interface Config {
  kickReasons: string[];
  warnReasons: string[];
  banLengths: Duration[];
  banReason: string;
}

const UNIT_MINUTES: Record<string, number> = {
  m: 1,
  h: 60,
  d: 1440,
  w: 10080,
};
const MAX_MINUTES = 365 * 1440;
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\s]/gu;

export function parseDuration(value: string): Duration | null {
  const match = /^([1-9]\d{0,5})([mhdw])$/.exec(value.trim());
  if (!match) return null;
  const [label, amount, unit = ""] = match;
  const minutes = Number(amount) * (UNIT_MINUTES[unit] ?? Number.NaN);
  return minutes <= MAX_MINUTES ? { label, minutes } : null;
}

function cleanReason(value: string): string {
  const line = value.replace(/\p{Cc}+/gu, " ").trim();
  return line.replace(INVISIBLE, "")
    ? cutToBytes(line, LIMITS.messageBytes)
    : "";
}

const readList = (value: SettingValue | undefined): string[] =>
  Array.isArray(value)
    ? [...new Set(value.map(cleanReason).filter(Boolean))]
    : [];

export function readConfig(values: Record<string, SettingValue>): Config {
  const banReason = values.banReason;
  return {
    kickReasons: readList(values.kickReasons),
    warnReasons: readList(values.warnReasons),
    banLengths: readList(values.banLengths)
      .map(parseDuration)
      .filter((duration) => duration !== null),
    banReason: typeof banReason === "string" ? cleanReason(banReason) : "",
  };
}
