export interface ParsedOptions {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

export function parseOptions(
  args: string[],
  { flags = [], values = [] }: { flags?: string[]; values?: string[] },
): ParsedOptions {
  const parsed: ParsedOptions = {
    positionals: [],
    flags: new Set(),
    values: new Map(),
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === "--") {
      parsed.positionals.push(...args.slice(index + 1));
      break;
    }

    if (flags.includes(arg)) {
      parsed.flags.add(arg);
      continue;
    }

    const separator = arg.indexOf("=");
    const name = separator < 0 ? arg : arg.slice(0, separator);

    if (values.includes(name)) {
      const value = separator < 0 ? args[index + 1] : arg.slice(separator + 1);

      if (!value || (separator < 0 && value.startsWith("-"))) {
        throw new Error(`${name} must not be empty.`);
      }

      parsed.values.set(name, value);
      index += separator < 0 ? 1 : 0;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    parsed.positionals.push(arg);
  }

  return parsed;
}

export function readInteger(
  { values }: ParsedOptions,
  name: string,
  { min, max = Number.MAX_SAFE_INTEGER }: { min: number; max?: number },
) {
  const value = values.get(name);

  if (value === undefined) {
    return undefined;
  }

  const number = Number(value);

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(`${name} must be an integer.`);
  }

  if (number < min || number > max) {
    throw new Error(
      number < min
        ? `${name} must be at least ${min}.`
        : `${name} must be at most ${max}.`,
    );
  }

  return number;
}
