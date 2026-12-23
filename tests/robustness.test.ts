import { execFileSync, spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { setTimeout as delay } from "timers/promises";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import { initProject } from "../src/cli/init";
import { resolveEntryFile, runFile, runJudge, runStress } from "../src/lib";
import { prependToPath, runProcess } from "../src/lib/process";
import { getSignatureSourceFiles } from "../src/lib/sources";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const posixIt = process.platform === "win32" ? it.skip : it;
const directories: string[] = [];

async function createWorkspace(files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "exvex-robust-"));
  directories.push(directory);

  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), content);
  }

  return directory;
}

function getFakeCompiler(outputFlag: "-o" | "-d") {
  return [
    'const { appendFileSync, chmodSync, writeFileSync } = require("fs");',
    'appendFileSync(require("path").join(__dirname, "builds.log"), "build\\n");',
    'if (process.env.EXVEX_FAKE_FAIL === "1") process.exit(1);',
    `const output = process.argv[process.argv.indexOf("${outputFlag}") + 1];`,
    'writeFileSync(output, "#!/bin/sh\\ncat\\n");',
    "chmodSync(output, 0o755);",
  ].join("\n");
}

function countBuilds(directory: string) {
  const log = join(directory, "builds.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0;
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(isDone: () => boolean) {
  for (let attempt = 0; attempt < 100 && !isDone(); attempt += 1) {
    await delay(50);
  }
  expect(isDone()).toBe(true);
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("program output", () => {
  it("keeps characters that arrive in two parts", async () => {
    const cwd = await createWorkspace({
      "main.js":
        'const b = Buffer.from("é"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 100);',
      "input.txt": "",
      "output.txt": "é\n",
    });

    const summary = await runJudge({ cwd });

    expect(summary.passed).toBe(1);
  });

  it("stops a program that prints too much", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: ["-e", 'for (;;) require("fs").writeSync(1, "x".repeat(1000))'],
      cwd: tmpdir(),
      timeoutMs: 10000,
      maxOutputBytes: 100000,
    });

    expect(result.outputLimitExceeded).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toHaveLength(100000);
  });

  it("treats longer dashed lines as output, not as a separator", async () => {
    const cwd = await createWorkspace({
      "main.js": 'console.log("-----")',
      "input.txt": "",
      "output.txt": "-----\n",
    });

    expect((await runJudge({ cwd })).passed).toBe(1);
  });
});

describe("process lifetime", () => {
  it("does not wait for processes the program leaves behind", async () => {
    const cwd = await createWorkspace({
      "main.js":
        'const child = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" }); child.unref(); console.log(child.pid);',
    });
    const startedAt = Date.now();

    const result = await runFile({
      cwd,
      entryFile: "main.js",
      timeoutMs: 5000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(4000);
    if (process.platform !== "win32") {
      await waitFor(() => !isRunning(Number(result.stdout)));
    }
  });

  posixIt(
    "stops the program when exvex is interrupted",
    async () => {
      const cwd = await createWorkspace({
        "main.js":
          'require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);',
        "start.ts": `import { runFile } from ${JSON.stringify(join(rootDir, "src/lib/index.ts"))}; void runFile({ entryFile: "main.js", timeoutMs: 0 });`,
      });
      const pidPath = join(cwd, "pid.txt");
      const runner = spawn(
        process.execPath,
        [join(rootDir, "node_modules/jiti/lib/jiti-cli.mjs"), "start.ts"],
        { cwd, stdio: "ignore" },
      );
      const exitCode = new Promise((resolve) => runner.once("exit", resolve));

      await waitFor(
        () => existsSync(pidPath) && readFileSync(pidPath, "utf8") !== "",
      );
      const pid = Number(readFileSync(pidPath, "utf8"));
      expect(isRunning(pid)).toBe(true);
      runner.kill("SIGINT");

      expect(await exitCode).toBe(130);
      await waitFor(() => !isRunning(pid));
    },
    20000,
  );

  posixIt("explains a crash by its signal", async () => {
    const cwd = await createWorkspace({
      "main.js":
        'process.kill(process.pid, "SIGSEGV"); setInterval(() => {}, 1000);',
      "gen.js": "console.log(1)",
      "input.txt": "",
      "output.txt": "",
    });

    const judged = await runJudge({ cwd, entryFile: "main.js" });
    const stressed = await runStress({
      cwd,
      solutionFile: "main.js",
      bruteFile: "gen.js",
      generatorFile: "gen.js",
    });

    expect(judged.cases[0]?.diff).toBe(
      "Program failed: segmentation fault (SIGSEGV).",
    );
    expect(stressed.message).toBe(
      "Solution crashed: segmentation fault (SIGSEGV).",
    );
  });
});

describe("builds", () => {
  posixIt("compiles once for every sample without the cache", async () => {
    const cwd = await createWorkspace({
      "main.cpp": "int main() {}",
      "compiler.js": getFakeCompiler("-o"),
      "exvex.config.json": JSON.stringify({ cpp: "node compiler.js" }),
      "input.txt": "1\n---\n2\n---\n3\n",
      "output.txt": "1\n---\n2\n---\n3\n",
    });

    const summary = await runJudge({
      cwd,
      entryFile: "main.cpp",
      useCache: false,
    });

    expect(summary.passed).toBe(3);
    expect(countBuilds(cwd)).toBe(1);
  });

  posixIt("compiles each stress program once without the cache", async () => {
    const cwd = await createWorkspace({
      "a.cpp": "int main() {}",
      "b.cpp": "int main() {}",
      "gen.cpp": "int main() {}",
      "compiler.js": getFakeCompiler("-o"),
      "exvex.config.json": JSON.stringify({ cpp: "node compiler.js" }),
    });

    const summary = await runStress({
      cwd,
      solutionFile: "a.cpp",
      bruteFile: "b.cpp",
      generatorFile: "gen.cpp",
      iterations: 5,
      useCache: false,
    });

    expect(summary.success).toBe(true);
    expect(countBuilds(cwd)).toBe(3);
  });

  posixIt("leaves nothing in the cache when compiling fails", async () => {
    const cwd = await createWorkspace({
      "main.cpp": "int main() {}",
      "compiler.js": "process.exit(1)",
      "exvex.config.json": JSON.stringify({ cpp: "node compiler.js" }),
    });

    await expect(runFile({ cwd, entryFile: "main.cpp" })).rejects.toThrow(
      "Compilation (cpp) failed",
    );

    expect(await readdir(join(cwd, ".exvex/cache"))).toEqual([]);
  });

  posixIt("removes old builds but nothing else from the cache", async () => {
    const cwd = await createWorkspace({
      "main.cpp": "int main() {}",
      "compiler.js": getFakeCompiler("-o"),
      "exvex.config.json": JSON.stringify({
        cpp: "node compiler.js",
        cacheDir: "cache",
      }),
      "cache/keep-me/notes.txt": "mine",
    });
    for (let index = 0; index < 60; index += 1) {
      const path = join(cwd, "cache", index.toString(16).padStart(16, "0"));
      await mkdir(path);
      await utimes(path, 1000 + index, 1000 + index);
    }

    await runFile({ cwd, entryFile: "main.cpp" });

    const names = await readdir(join(cwd, "cache"));
    expect(names).toContain("keep-me");
    expect(names).toContain((59).toString(16).padStart(16, "0"));
    expect(names).not.toContain("0".repeat(16));
    expect(names).toHaveLength(51);
  });

  posixIt.each([
    { language: "go", file: "main.go", key: "go", flag: "-o" as const },
    {
      language: "kotlin",
      file: "Main.kt",
      key: "kotlinCompiler",
      flag: "-d" as const,
    },
  ])("builds and reuses $language programs", async ({ file, key, flag }) => {
    const cwd = await createWorkspace({
      [file]: "main",
      "compiler.js": getFakeCompiler(flag),
      "runtime.js": "process.stdin.pipe(process.stdout)",
    });
    await writeFile(
      join(cwd, "exvex.config.json"),
      JSON.stringify({
        [key]: `node ${join(cwd, "compiler.js")}`,
        kotlinRuntime: "node runtime.js",
      }),
    );

    for (let run = 0; run < 2; run += 1) {
      const result = await runFile({ cwd, entryFile: file, inputText: "hi" });
      expect(result.stdout).toBe("hi");
    }

    expect(countBuilds(cwd)).toBe(1);
  });

  it("tracks included files of any kind and skips unrelated headers", async () => {
    const cwd = await createWorkspace({
      "main.cpp": '#include "a.hpp"\n#include <lib.h>\n#include <vector>\n',
      "a.hpp": '#include "deep/solve.cpp"\n',
      "deep/solve.cpp": '#include "../a.hpp"\n',
      "vendor/lib.h": "",
      "node_modules/x/unrelated.h": "",
      "unused.h": "",
    });

    const files = await getSignatureSourceFiles(
      join(cwd, "main.cpp"),
      "cpp",
      ["-O2", "-Ivendor"],
      cwd,
    );

    expect(files).toEqual(
      ["a.hpp", "deep/solve.cpp", "main.cpp", "vendor/lib.h"].map((name) =>
        join(cwd, name),
      ),
    );
  });

  it("does not collect sources from hidden or dependency folders", async () => {
    const cwd = await createWorkspace({
      "Main.java": "",
      "util/Helper.java": "",
      ".backup/Old.java": "",
      "node_modules/x/Other.java": "",
    });

    expect(
      await getSignatureSourceFiles(join(cwd, "Main.java"), "java", [], cwd),
    ).toEqual([join(cwd, "Main.java"), join(cwd, "util/Helper.java")]);
  });
});

function hasCompiler() {
  try {
    execFileSync("g++", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasCompiler())("C++ starter files", () => {
  const everything = "#include <bits/stdc++.h>\nusing namespace std;\n";

  it("runs the file that init creates", async () => {
    const cwd = await createWorkspace({});
    await initProject({ cwd, language: "cpp", preset: "test" });

    const result = await runFile({ cwd, entryFile: "main.cpp", inputText: "" });

    expect(result.exitCode).toBe(0);
  }, 90000);

  it("still reports mistakes and keeps -D definitions", async () => {
    const cwd = await createWorkspace({
      "main.cpp": `${everything}int main() { map<int, int> m; m[1] = 2;\n#ifdef DEBUG\ncout << m[1] << VALUE;\n#endif\n}`,
      "bad.cpp": `${everything}int main() { return missing; }`,
      "exvex.config.json": JSON.stringify({
        cpp: "g++ -O2 -std=c++17 -DVALUE=7",
      }),
    });

    const result = await runFile({ cwd, entryFile: "main.cpp", inputText: "" });

    expect(result.stdout).toBe("27");
    await expect(runFile({ cwd, entryFile: "bad.cpp" })).rejects.toThrow(
      "missing",
    );
  }, 90000);
});

describe("workspace", () => {
  it("ignores text files when it looks for the solution", async () => {
    const cwd = await createWorkspace({
      "solve.py": "print(1)",
      "notes.txt": "#include <iostream>\n",
    });

    expect(await resolveEntryFile(cwd)).toBe(join(cwd, "solve.py"));
  });

  posixIt("creates contest launchers that work from any folder", async () => {
    const cwd = await createWorkspace({
      "bin/npx": '#!/bin/sh\necho "$(basename "$PWD") $*"\n',
    });
    await chmod(join(cwd, "bin/npx"), 0o755);
    await initProject({
      cwd,
      language: "python",
      preset: "test",
      contest: true,
    });

    const run = (command: string, from: string) =>
      execFileSync(command, [], {
        cwd: from,
        encoding: "utf8",
        env: prependToPath(process.env, join(cwd, "bin")),
      }).trim();
    const expected = "a exvex@latest test main.py";

    expect(run("./test", join(cwd, "a"))).toBe(expected);
    expect(run("./a/test", cwd)).toBe(expected);
  });

  it("keeps the existing PATH on Windows, whatever its spelling", () => {
    expect(prependToPath({ Path: "C:/tools" }, "C:/msys64", "win32")).toEqual({
      Path: "C:/msys64;C:/tools",
    });
    expect(prependToPath({ PATH: "/bin" }, "/opt", "linux")).toEqual({
      PATH: "/opt:/bin",
    });
  });
});
