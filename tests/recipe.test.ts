import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { parseCliArgs } from "../src/cli";
import { runStress } from "../src/lib";
import { parseRecipe } from "../src/lib/recipe";

const ROUNDS = 200;

function writeMany(recipe: string, size = 1) {
  const { write } = parseRecipe(recipe);
  return Array.from({ length: ROUNDS }, () => write({ size }).trimEnd());
}

const toNumbers = (line: string) => line.split(" ").filter(Boolean).map(Number);

describe("input recipes", () => {
  it("uses earlier values as limits and lengths", () => {
    for (const text of writeMany("n=1..8 k=1..n; list(n, -3..100)")) {
      const [head = "", list = ""] = text.split("\n");
      const [n = 0, k = 0] = toNumbers(head);
      expect(k).toBeGreaterThanOrEqual(1);
      expect(k).toBeLessThanOrEqual(n);
      expect(toNumbers(list)).toHaveLength(n);
      expect(Math.min(...toNumbers(list))).toBeGreaterThanOrEqual(-3);
      expect(Math.max(...toNumbers(list))).toBeLessThanOrEqual(100);
    }
  });

  it("reaches both ends of a range", () => {
    expect(new Set(writeMany("1..3"))).toEqual(new Set(["1", "2", "3"]));
  });

  it("calculates with the usual order of operations", () => {
    expect(
      writeMany("n=6; 2+3*n-(4-2) n/4 n%4 2^10 1e3 -n min(n,2) max(n, 9)")[0],
    ).toBe("6\n18 1 2 1024 1000 -6 2 9");
  });

  it("handles numbers beyond the safe integer range", () => {
    for (const text of writeMany("1e18..10^18+2")) {
      expect(["0", "1", "2"]).toContain(text.slice(-1));
      expect(text).toHaveLength(19);
    }
  });

  it("writes sorted, distinct and shuffled lists", () => {
    for (const text of writeMany(
      "sorted(5, 1..9); distinct(5, 1..5); perm(4)",
    )) {
      const [sorted = [], distinct = [], order = []] = text
        .split("\n")
        .map(toNumbers);
      expect(sorted).toEqual([...sorted].sort((a, b) => a - b));
      expect([...distinct].sort()).toEqual([1, 2, 3, 4, 5]);
      expect([...order].sort()).toEqual([1, 2, 3, 4]);
    }
  });

  it("writes trees and graphs that are valid", () => {
    for (const text of writeMany(
      "n=2..7 m=0..n*(n-1)/2; tree(n); graph(n, m, 1..9)",
    )) {
      const [head = "", ...lines] = text.split("\n");
      const [n = 0, m = 0] = toNumbers(head);
      const parents = Array.from({ length: n + 1 }, (_value, index) => index);
      const find = (node: number): number =>
        parents[node] === node ? node : find(parents[node]!);

      for (const line of lines.slice(0, n - 1)) {
        const [from = 0, to = 0] = toNumbers(line);
        expect(find(from)).not.toBe(find(to));
        parents[find(from)] = find(to);
      }

      const edges = lines
        .slice(n - 1)
        .filter(Boolean)
        .map(toNumbers);
      expect(edges).toHaveLength(m);
      const names = edges.map(([from = 0, to = 0]) =>
        [from, to].sort((a, b) => a - b).join("-"),
      );
      expect(new Set(names).size).toBe(m);
      edges.forEach(([from, to]) => expect(from).not.toBe(to));
    }
  });

  it("repeats a block with new values", () => {
    const [text = ""] = writeMany("t=3; repeat t; n=1..4; string(n, a-c); end");
    const lines = text.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[2]).toHaveLength(Number(lines[1]));
    expect(lines[2]).toMatch(/^[abc]+$/);
  });

  it("starts small when asked to", () => {
    for (const text of writeMany("n=1..100000", 0.0001)) {
      expect(Number(text)).toBeLessThanOrEqual(11);
    }
  });

  it.each([
    ["", "it is empty"],
    ["list(n, 1..2)", '"n" has no value yet'],
    ["lst(3)", '"lst" is unknown'],
    ["n=5..2", "The range 5..2 is empty"],
    ["repeat 2; 1", 'Close the block with "end"'],
    ["distinct(4, 1..3)", "does not hold 4 different numbers"],
    ["list(1e12, 1..2)", "needs a length from 0"],
    ["1/0", "Division by zero"],
  ])("explains what is wrong with %j", (recipe, message) => {
    expect(() => parseRecipe(recipe)).toThrow(message);
  });
});

describe("stress tests with a recipe", () => {
  async function stress(request: { recipe?: string; generatorFile?: string }) {
    const cwd = await mkdtemp(join(tmpdir(), "exvex-recipe-"));

    try {
      await writeFile(
        join(cwd, "solution.js"),
        'const [, list] = require("fs").readFileSync(0, "utf8").split("\\n"); console.log(list.split(" ")[0]);',
      );
      await writeFile(
        join(cwd, "brute.js"),
        'const [, list] = require("fs").readFileSync(0, "utf8").split("\\n"); console.log(Math.max(...list.split(" ").map(Number)));',
      );
      await writeFile(join(cwd, "input.gen"), "n=1..30\nlist(n, 1..1000)\n");
      const summary = await runStress({
        cwd,
        solutionFile: "solution.js",
        bruteFile: "brute.js",
        ...request,
      });
      return {
        summary,
        saved: await readFile(
          join(cwd, ".exvex/stress/failing-input.txt"),
          "utf8",
        ),
      };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  it.each([
    { recipe: "n=1..30; list(n, 1..1000)" },
    { generatorFile: "input.gen" },
  ])(
    "finds a small failing input with %o",
    async (request) => {
      const { summary, saved } = await stress(request);

      expect(summary.failureReason).toBe("mismatch");
      expect(summary.failingInput).toBe(saved);
      expect(Number(saved.split("\n")[0])).toBeLessThanOrEqual(8);
      expect(summary.generatorResult).toBeUndefined();
    },
    15000,
  );

  it("reads the recipe from the command line", () => {
    expect(
      parseCliArgs(["stress", "a.py", "b.py", "--gen", "1..5"]),
    ).toMatchObject({
      recipe: "1..5",
    });
    expect(() => parseCliArgs(["stress", "a.py", "--gen=1..5"])).toThrow(
      "exactly two files",
    );
  });
});
