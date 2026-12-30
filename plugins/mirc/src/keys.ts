export const isKeyOf = <T extends object>(
  table: T,
  name: PropertyKey,
): name is keyof T => Object.hasOwn(table, name);
