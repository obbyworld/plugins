export const fold = (value: string): string => value.toLowerCase();

export const shorten = (value: string, limit: number): string =>
  value.length > limit ? `${value.slice(0, limit - 3)}...` : value;

const encoder = new TextEncoder();

export function cutToBytes(value: string, limit: number): string {
  const { read } = encoder.encodeInto(value, new Uint8Array(limit));
  return value.slice(0, read);
}
