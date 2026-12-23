type Scope = Map<string, bigint>;
type Expression = (scope: Scope) => bigint;
type Writer = (context: WriterContext) => string;

interface WriterContext {
  scope: Scope;
  random: () => number;
  size: number;
}

interface Range {
  low: Expression;
  high: Expression;
}

export interface Recipe {
  write: (options: { size: number; random?: () => number }) => string;
}

const MAX_ITEMS = 5_000_000n;
const MIN_SPREAD = 4n;
const SIZE_STEPS = 1_000_000;
const TOKEN_PATTERN =
  /\s*(?:(\d+(?:[eE]\d+)?)|([A-Za-z_]\w*)|(\.\.|[-+*/%^(),=]))/y;

class RecipeError extends Error {
  constructor(message: string, line: string) {
    super(`Invalid input recipe: ${message} In "${line.trim()}".`);
  }
}

function toCount(value: bigint, label: string, line: string) {
  if (value < 0n || value > MAX_ITEMS) {
    throw new RecipeError(
      `${label} needs a length from 0 to ${MAX_ITEMS}, but got ${value}.`,
      line,
    );
  }

  return Number(value);
}

function randomBetween(low: bigint, high: bigint, random: () => number) {
  const span = high - low + 1n;

  if (span <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return low + BigInt(Math.floor(random() * Number(span)));
  }

  let value = 0n;
  for (let bits = 0; bits < 128; bits += 32) {
    value = (value << 32n) | BigInt(Math.floor(random() * 2 ** 32));
  }
  return low + (value % span);
}

function limitRange(low: bigint, high: bigint, size: number) {
  if (size >= 1) {
    return { low, high };
  }

  const scale = (distance: bigint) => {
    const scaled =
      (distance * BigInt(Math.ceil(size * SIZE_STEPS))) / BigInt(SIZE_STEPS);
    const smallest = distance < MIN_SPREAD ? distance : MIN_SPREAD;
    return scaled > smallest ? scaled : smallest;
  };

  if (low >= 0n) {
    return { low, high: low + scale(high - low) };
  }

  if (high <= 0n) {
    return { low: high - scale(high - low), high };
  }

  return { low: -scale(-low), high: scale(high) };
}

class LineParser {
  private position = 0;

  constructor(private readonly line: string) {}

  fail(message: string): never {
    throw new RecipeError(message, this.line);
  }

  private read() {
    TOKEN_PATTERN.lastIndex = this.position;
    const match = TOKEN_PATTERN.exec(this.line);
    return match
      ? {
          text: match[0].trim(),
          number: match[1],
          name: match[2],
          end: TOKEN_PATTERN.lastIndex,
          hasSpaceBefore: /^\s/.test(match[0]),
        }
      : null;
  }

  getRest() {
    return this.line.slice(this.position);
  }

  isDone() {
    return this.getRest().trim() === "";
  }

  accept(text: string) {
    const token = this.read();

    if (token?.text !== text) {
      return false;
    }

    this.position = token.end;
    return true;
  }

  expect(text: string) {
    if (!this.accept(text)) {
      this.fail(`Expected "${text}".`);
    }
  }

  acceptName(isFollowedBy: string) {
    const start = this.position;
    const token = this.read();

    if (!token?.name) {
      return null;
    }

    this.position = token.end;

    if (this.line[this.position] === isFollowedBy) {
      this.position += 1;
      return token.name;
    }

    this.position = start;
    return null;
  }

  readCharacters() {
    const end = this.line.indexOf(")", this.position);

    if (end < 0) {
      this.fail('Expected ")".');
    }

    const text = this.line.slice(this.position, end).trim();
    this.position = end;
    const characters = text.replace(/(.)-(.)/g, (_match, from, to) => {
      const first = String(from).codePointAt(0)!;
      const last = String(to).codePointAt(0)!;

      if (last < first) {
        this.fail(`"${from}-${to}" is in the wrong order.`);
      }

      return Array.from({ length: last - first + 1 }, (_value, index) =>
        String.fromCodePoint(first + index),
      ).join("");
    });

    if (!characters) {
      this.fail("List the characters to use, such as a-z.");
    }

    return [...characters];
  }

  parseRange(): Range {
    const low = this.parseExpression();
    this.expect("..");
    return { low, high: this.parseExpression() };
  }

  parseExpression(): Expression {
    let left = this.parseProduct();

    for (;;) {
      const token = this.read();

      if (
        (token?.text !== "+" && token?.text !== "-") ||
        this.startsNewItem(token.end, token.hasSpaceBefore)
      ) {
        return left;
      }

      this.position = token.end;
      const [first, second] = [left, this.parseProduct()];
      left =
        token.text === "+"
          ? (scope) => first(scope) + second(scope)
          : (scope) => first(scope) - second(scope);
    }
  }

  private startsNewItem(end: number, hasSpaceBefore: boolean) {
    return hasSpaceBefore && !/\s/.test(this.line[end] ?? " ");
  }

  private parseProduct(): Expression {
    let left = this.parsePower();

    for (;;) {
      const operator = ["*", "/", "%"].find((text) => this.accept(text));

      if (!operator) {
        return left;
      }

      const [first, second] = [left, this.parsePower()];
      left = (scope) => {
        const divisor = second(scope);

        if (operator === "*") {
          return first(scope) * divisor;
        }

        if (divisor === 0n) {
          this.fail("Division by zero.");
        }

        return operator === "/"
          ? first(scope) / divisor
          : first(scope) % divisor;
      };
    }
  }

  private parsePower(): Expression {
    const base = this.parseValue();

    if (!this.accept("^")) {
      return base;
    }

    const exponent = this.parsePower();
    return (scope) => base(scope) ** exponent(scope);
  }

  private parseValue(): Expression {
    if (this.accept("-")) {
      const value = this.parseValue();
      return (scope) => -value(scope);
    }

    if (this.accept("(")) {
      const value = this.parseExpression();
      this.expect(")");
      return value;
    }

    const token = this.read();

    if (token?.number) {
      this.position = token.end;
      const [digits = "0", zeros = "0"] = token.number.toLowerCase().split("e");
      const value = BigInt(digits) * 10n ** BigInt(zeros);
      return () => value;
    }

    if (!token?.name) {
      return this.fail("Expected a number or a name.");
    }

    this.position = token.end;
    const { name } = token;

    if ((name === "min" || name === "max") && this.accept("(")) {
      const first = this.parseExpression();
      this.expect(",");
      const second = this.parseExpression();
      this.expect(")");
      return (scope) => {
        const [left, right] = [first(scope), second(scope)];
        return left < right === (name === "min") ? left : right;
      };
    }

    return (scope) =>
      scope.get(name) ?? this.fail(`"${name}" has no value yet.`);
  }
}

function createPicker(range: Range, parser: LineParser) {
  return ({ scope, random, size }: WriterContext) => {
    const [fullLow, fullHigh] = [range.low(scope), range.high(scope)];

    if (fullLow > fullHigh) {
      parser.fail(`The range ${fullLow}..${fullHigh} is empty.`);
    }

    const { low, high } = limitRange(fullLow, fullHigh, size);
    return () => randomBetween(low, high, random);
  };
}

function shuffle<Item>(items: Item[], random: () => number) {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [items[index], items[other]] = [items[other]!, items[index]!];
  }

  return items;
}

const compareBigInts = (left: bigint, right: bigint) =>
  left < right ? -1 : left > right ? 1 : 0;

function pickDistinct(
  count: number,
  range: Range,
  context: WriterContext,
  parser: LineParser,
) {
  const { scope, random, size } = context;
  const [fullLow, fullHigh] = [range.low(scope), range.high(scope)];
  const needed = BigInt(count);

  if (fullHigh - fullLow + 1n < needed) {
    parser.fail(
      `${fullLow}..${fullHigh} does not hold ${count} different numbers.`,
    );
  }

  const limited = limitRange(fullLow, fullHigh, size);
  const { low, high } =
    limited.high - limited.low + 1n < needed * 2n
      ? {
          low: limited.low,
          high:
            limited.low + needed * 2n > fullHigh
              ? fullHigh
              : limited.low + needed * 2n,
        }
      : limited;

  if (high - low + 1n <= needed * 4n) {
    const all = Array.from(
      { length: Number(high - low + 1n) },
      (_value, index) => low + BigInt(index),
    );
    return shuffle(all, random).slice(0, count);
  }

  const chosen = new Set<bigint>();
  while (chosen.size < count) {
    chosen.add(randomBetween(low, high, random));
  }
  return [...chosen];
}

function createEdgeWriter(
  parser: LineParser,
  getEdges: (context: WriterContext) => [number, number][],
): Writer {
  const weight = parser.accept(",")
    ? createPicker(parser.parseRange(), parser)
    : null;
  parser.expect(")");

  return (context) => {
    const pickWeight = weight?.(context);
    return getEdges(context)
      .map(([from, to]) => {
        const edge = context.random() < 0.5 ? [from, to] : [to, from];
        return [...edge, ...(pickWeight ? [pickWeight()] : [])].join(" ");
      })
      .join("\n");
  };
}

type Builder = (parser: LineParser, line: string) => Writer;

function buildNumbers(
  order: (numbers: bigint[]) => bigint[],
  isDistinct: boolean,
): Builder {
  return (parser, line) => {
    const count = parser.parseExpression();
    parser.expect(",");
    const range = parser.parseRange();
    parser.expect(")");
    const picker = createPicker(range, parser);

    return (context) => {
      const length = toCount(count(context.scope), "A list", line);

      if (length === 0) {
        return "";
      }

      if (isDistinct) {
        return order(pickDistinct(length, range, context, parser)).join(" ");
      }

      const pick = picker(context);
      return order(Array.from({ length }, pick)).join(" ");
    };
  };
}

const BUILDERS: Record<string, Builder> = {
  list: buildNumbers((numbers) => numbers, false),
  sorted: buildNumbers((numbers) => numbers.sort(compareBigInts), false),
  distinct: buildNumbers((numbers) => numbers, true),
  perm: (parser, line) => {
    const count = parser.parseExpression();
    parser.expect(")");
    return ({ scope, random }) => {
      const length = toCount(count(scope), "A permutation", line);
      return shuffle(
        Array.from({ length }, (_value, index) => index + 1),
        random,
      ).join(" ");
    };
  },
  string: (parser, line) => {
    const count = parser.parseExpression();
    parser.expect(",");
    const characters = parser.readCharacters();
    parser.expect(")");
    return ({ scope, random }) =>
      Array.from(
        { length: toCount(count(scope), "A string", line) },
        () => characters[Math.floor(random() * characters.length)],
      ).join("");
  },
  grid: (parser, line) => {
    const rows = parser.parseExpression();
    parser.expect(",");
    const columns = parser.parseExpression();
    parser.expect(",");
    const characters = parser.readCharacters();
    parser.expect(")");
    return ({ scope, random }) => {
      const width = toCount(columns(scope), "A grid", line);
      return Array.from({ length: toCount(rows(scope), "A grid", line) }, () =>
        Array.from(
          { length: width },
          () => characters[Math.floor(random() * characters.length)],
        ).join(""),
      ).join("\n");
    };
  },
  tree: (parser, line) => {
    const count = parser.parseExpression();
    return createEdgeWriter(parser, ({ scope, random }) => {
      const nodes = toCount(count(scope), "A tree", line);
      const names = shuffle(
        Array.from({ length: nodes }, (_value, index) => index + 1),
        random,
      );
      return names
        .slice(1)
        .map((name, index) => [
          names[Math.floor(random() * (index + 1))]!,
          name,
        ]);
    });
  },
  graph: (parser, line) => {
    const count = parser.parseExpression();
    parser.expect(",");
    const edgeCount = parser.parseExpression();
    return createEdgeWriter(parser, ({ scope, random }) => {
      const nodes = toCount(count(scope), "A graph", line);
      const edges = toCount(edgeCount(scope), "A graph", line);
      const possible = (nodes * (nodes - 1)) / 2;

      if (edges > possible) {
        parser.fail(
          `${nodes} nodes can have at most ${possible} edges, not ${edges}.`,
        );
      }

      const chosen = new Set<number>();
      if (edges * 2 > possible) {
        const all = Array.from({ length: possible }, (_value, index) => index);
        shuffle(all, random)
          .slice(0, edges)
          .forEach((index) => chosen.add(index));
      }
      while (chosen.size < edges) {
        chosen.add(Math.floor(random() * possible));
      }

      return [...chosen].map((index) => {
        const high = Math.floor((1 + Math.sqrt(1 + 8 * index)) / 2);
        return [index - (high * (high - 1)) / 2 + 1, high + 1];
      });
    });
  },
  intervals: (parser, line) => {
    const count = parser.parseExpression();
    parser.expect(",");
    const picker = createPicker(parser.parseRange(), parser);
    parser.expect(")");
    return (context) => {
      const pick = picker(context);
      return Array.from(
        { length: toCount(count(context.scope), "A list", line) },
        () => [pick(), pick()].sort(compareBigInts).join(" "),
      ).join("\n");
    };
  },
};

function parseItem(parser: LineParser, line: string): Writer {
  const builderName = /^\s*(?:min|max)\s*\(/.test(parser.getRest())
    ? null
    : parser.acceptName("(");

  if (builderName) {
    const build = BUILDERS[builderName];

    if (!build) {
      return parser.fail(
        `"${builderName}" is unknown. Use one of: ${Object.keys(BUILDERS).join(", ")}.`,
      );
    }

    return build(parser, line);
  }

  const variable = parser.acceptName("=");
  const low = parser.parseExpression();

  if (!parser.accept("..")) {
    return ({ scope }) => {
      const value = low(scope);
      if (variable) {
        scope.set(variable, value);
      }
      return String(value);
    };
  }

  const picker = createPicker({ low, high: parser.parseExpression() }, parser);
  return (context) => {
    const value = picker(context)();
    if (variable) {
      context.scope.set(variable, value);
    }
    return String(value);
  };
}

function parseLine(line: string): Writer {
  const parser = new LineParser(line);
  const items: Writer[] = [];

  while (!parser.isDone()) {
    items.push(parseItem(parser, line));
  }

  return (context) => items.map((write) => write(context)).join(" ");
}

function parseBlock(lines: string[], isNested: boolean): Writer {
  const writers: Writer[] = [];

  for (;;) {
    const line = lines.shift();

    if (line === undefined) {
      if (isNested) {
        throw new RecipeError('Close the block with "end".', "repeat");
      }
      break;
    }

    if (/^\s*end\s*$/.test(line)) {
      if (!isNested) {
        throw new RecipeError('"end" has no matching "repeat".', line);
      }
      break;
    }

    const repeat = line.match(/^\s*repeat\s+(.+)$/)?.[1];

    if (!repeat) {
      writers.push(parseLine(line));
      continue;
    }

    const parser = new LineParser(repeat);
    const count = parser.parseExpression();

    if (!parser.isDone()) {
      parser.fail("Write only a number or a name after repeat.");
    }

    const block = parseBlock(lines, true);
    writers.push((context) =>
      Array.from(
        { length: toCount(count(context.scope), "repeat", line) },
        () => block({ ...context, scope: new Map(context.scope) }),
      ).join("\n"),
    );
  }

  return (context) => writers.map((write) => write(context)).join("\n");
}

export function parseRecipe(text: string): Recipe {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split(/[\n;]/)
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("//"));

  if (lines.length === 0) {
    throw new Error(
      'Invalid input recipe: it is empty. Try "n=1..8; list(n, 1..100)".',
    );
  }

  const write = parseBlock(lines, false);
  const recipe: Recipe = {
    write: ({ size, random = Math.random }) =>
      `${write({ scope: new Map(), random, size })}\n`,
  };
  recipe.write({ size: 0 });
  return recipe;
}
