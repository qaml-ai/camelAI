/** Only coalesce identical values. The normal tool validator still checks the result. */
function aliasedValue(args: Record<string, unknown>, canonical: string, aliases: string[]) {
  const names = [canonical, ...aliases].filter(key => Object.hasOwn(args, key) && args[key] !== undefined);
  if (!names.length) return undefined;
  const value = args[names[0]];
  if (names.some(key => args[key] !== value)) {
    throw new Error(`Conflicting values for ${names.join(" and ")}. They must match.`);
  }
  return value;
}

export function aliasedString(args: Record<string, unknown>, canonical: string, ...aliases: string[]) {
  const value = aliasedValue(args, canonical, aliases);
  if (value !== undefined && typeof value !== "string") throw new Error(`${canonical} must be a string`);
  return value;
}

export function aliasedNumber(args: Record<string, unknown>, canonical: string, ...aliases: string[]) {
  const value = aliasedValue(args, canonical, aliases);
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error(`${canonical} must be a finite number`);
  }
  return value;
}
