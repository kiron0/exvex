import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs } from "../src/cli";
import { runJudge, runStress } from "../src/lib";
import { getDefaultJobs, mapInParallel } from "../src/lib/parallel";

const directories: string[] = [];
const ECHO = "process.stdin.pipe(process.stdout);";
const COUNT_UP = [
  'const { existsSync, readFileSync, writeFileSync } = require("fs");',
  'const count = existsSync("count") ? Number(readFileSync("count", "utf8")) + 1 : 1;',
  'writeFileSync("count", String(count));',
  "console.log(count);",
].join("\n");
const WRITE_THEN_READ = [
  'const { readFileSync, writeFileSync } = require("fs");',
  'const input = readFileSync(0, "utf8");',
  'writeFileSync("shared.txt", input);',
  'setTimeout(() => process.stdout.write(readFileSync("shared.txt", "utf8")), 40);',
].join("\n");

async function createWorkspace(files: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), "exvex-parallel-"));
  directories.push(cwd);
  await Promise.all(
    Object.entries(files).map(([name, content]) =>
      writeFile(join(cwd, name), content),
    ),
  );
  return cwd;
}

function stress(cwd: string, jobs: number, iterations = 12) {
  return runStress({
    cwd,
    solutionFile: "solution.js",
    bruteFile: "brute.js",
    generatorFile: "gen.js",
    iterations,
    jobs,
  });
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("mapInParallel", () => {
  it("keeps the order and never exceeds the limit", async () => {
    let running = 0;
    let highest = 0;

    const results = await mapInParallel([30, 5, 20, 1, 10], 2, async (ms) => {
      running += 1;
      highest = Math.max(highest, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      return ms * 2;
    });

    expect(results).toEqual([60, 10, 40, 2, 20]);
    expect(highest).toBe(2);
  });

  it("uses half of the cores, within limits", () => {
    expect([1, 2, 8, 64].map(getDefaultJobs)).toEqual([1, 1, 4, 8]);
  });
});

describe("parallel stress tests", () => {
  it.each([1, 4])(
    "reports the first failing round with %i jobs",
    async (jobs) => {
      const cwd = await createWorkspace({
        "gen.js": COUNT_UP,
        "brute.js": ECHO,
        "solution.js": [
          'const value = Number(require("fs").readFileSync(0, "utf8"));',
          "const wait = value === 5 ? 200 : 0;",
          "setTimeout(() => console.log(value >= 5 ? 0 : value), wait);",
        ].join("\n"),
      });

      const summary = await stress(cwd, jobs);

      expect(summary).toMatchObject({
        success: false,
        failureReason: "mismatch",
        failingIteration: 5,
        completedIterations: 4,
      });
      expect(
        await readFile(join(cwd, ".exvex/stress/failing-input.txt"), "utf8"),
      ).toBe("5\n");
    },
  );

  it("gives every round its own input", async () => {
    const cwd = await createWorkspace({
      "gen.js": COUNT_UP,
      "brute.js": ECHO,
      "solution.js": ECHO,
    });

    expect((await stress(cwd, 4)).success).toBe(true);
    expect(await readFile(join(cwd, "count"), "utf8")).toBe("12");
  });

  it("does not blame a solution that shares a file between runs", async () => {
    const cwd = await createWorkspace({
      "gen.js": COUNT_UP,
      "brute.js": ECHO,
      "solution.js": WRITE_THEN_READ,
    });

    expect(await stress(cwd, 4)).toEqual({
      totalIterations: 12,
      completedIterations: 12,
      success: true,
    });
  });

  it("reports a failing generator after the rounds before it", async () => {
    const cwd = await createWorkspace({
      "gen.js": `${COUNT_UP}\nif (count === 3) process.exit(7);`,
      "brute.js": ECHO,
      "solution.js": ECHO,
    });

    expect(await stress(cwd, 4)).toMatchObject({
      failureReason: "generator-error",
      failingIteration: 3,
      message: "Generator exited with code 7.",
    });
  });

  it.skipIf(process.platform === "win32")(
    "reports a generator that can no longer start",
    async () => {
      const cwd = await createWorkspace({
        "gen.py": "",
        "runner.sh":
          "#!/bin/sh\necho x >> count\n[ $(wc -l < count) -ge 3 ] && rm runner.sh\necho 1\n",
        "exvex.config.json": JSON.stringify({ python: "./runner.sh" }),
        "brute.js": ECHO,
        "solution.js": ECHO,
      });
      await chmod(join(cwd, "runner.sh"), 0o755);

      await expect(
        runStress({
          cwd,
          solutionFile: "solution.js",
          bruteFile: "brute.js",
          generatorFile: "gen.py",
          iterations: 10,
          jobs: 4,
        }),
      ).rejects.toThrow("Required command not found");
      expect(await readFile(join(cwd, "count"), "utf8")).toBe("x\nx\nx\n");
    },
  );

  it("retries a generator timeout before it reports one", async () => {
    const cwd = await createWorkspace({
      "gen.js": `${COUNT_UP}\nif (count === 3) setInterval(() => {}, 1000);`,
      "brute.js": ECHO,
      "solution.js": ECHO,
    });

    const summary = await runStress({
      cwd,
      solutionFile: "solution.js",
      bruteFile: "brute.js",
      generatorFile: "gen.js",
      iterations: 6,
      timeoutMs: 1500,
      jobs: 4,
    });

    expect(summary).toMatchObject({ success: true, completedIterations: 6 });
  });

  it("stops the remaining rounds after a failure", async () => {
    const cwd = await createWorkspace({
      "gen.js": COUNT_UP,
      "brute.js": ECHO,
      "solution.js":
        'if (Number(require("fs").readFileSync(0, "utf8")) > 1) setInterval(() => {}, 1000); else console.log("wrong");',
    });
    const startedAt = Date.now();

    const summary = await runStress({
      cwd,
      solutionFile: "solution.js",
      bruteFile: "brute.js",
      generatorFile: "gen.js",
      timeoutMs: 0,
      jobs: 4,
    });

    expect(summary.failingIteration).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(8000);
  }, 15000);
});

describe("parallel sample tests", () => {
  const samples = [1, 2, 3, 4, 5, 6].join("\n---\n");

  it("keeps the order of the samples", async () => {
    const cwd = await createWorkspace({
      "main.js":
        'const n = Number(require("fs").readFileSync(0, "utf8")); setTimeout(() => console.log(n === 4 ? 0 : n), 120 - n * 20);',
      "input.txt": samples,
      "output.txt": samples,
    });

    const summary = await runJudge({ cwd, jobs: 4 });

    expect(summary.cases.map(({ name }) => name).join("")).toBe("123456");
    expect(summary.cases.map(({ passed }) => passed)).toEqual([
      true,
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it("does not fail a solution that shares a file between runs", async () => {
    const cwd = await createWorkspace({
      "main.js": WRITE_THEN_READ,
      "input.txt": samples,
      "output.txt": samples,
    });

    expect((await runJudge({ cwd, jobs: 4 })).passed).toBe(6);
  });

  it("rejects an invalid number of jobs", async () => {
    await expect(runJudge({ jobs: 0 })).rejects.toThrow(
      "jobs must be a positive integer.",
    );
  });
});

describe("--jobs", () => {
  it.each([
    ["test", "--jobs", "3"],
    ["stress", "a.py", "b.py", "g.py", "--jobs=3"],
  ])("is read by %s", (...args) => {
    expect(parseCliArgs(args)).toMatchObject({ jobs: 3 });
  });

  it("must be at least 1", () => {
    expect(() => parseCliArgs(["test", "--jobs=0"])).toThrow(
      "--jobs must be at least 1.",
    );
  });
});
