import { execFileSync } from "child_process";
import { createHash } from "crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { deflateRawSync } from "zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type CliDependencies } from "../src/cli";
import { extractArchive } from "../src/toolchains/archive";
import {
  getMissingToolchains,
  installToolchain,
  removeToolchain,
} from "../src/toolchains/install";
import { addToPath, removeFromPath, writeShims } from "../src/toolchains/path";
import { findInstalledTool, resolveTool } from "../src/toolchains/resolve";

const posixIt = process.platform === "win32" ? it.skip : it;
let home = "";

function createZip(files: Record<string, string>) {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const data = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE((0o755 << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    entries.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }

  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function serveKotlin(
  archive: Buffer,
  sha256 = createHash("sha256").update(archive).digest("hex"),
) {
  const url = "https://github.com/JetBrains/kotlin/releases";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (target: string) => {
      const response = target.endsWith("/latest")
        ? new Response("")
        : target.endsWith(".sha256")
          ? new Response(sha256)
          : new Response(new Uint8Array(archive));
      Object.defineProperty(response, "url", {
        value: target.endsWith("/latest") ? `${url}/tag/v9.8.7` : target,
      });
      return response;
    }),
  );
}

async function installFakeGo() {
  const root = join(home, "exvex/toolchains/go");
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(join(root, "bin/go"), '#!/bin/sh\necho "go $*"\n', {
    mode: 0o755,
  });
  await writeFile(
    join(root, "exvex.json"),
    JSON.stringify({
      id: "go",
      version: "1.0.0",
      tools: { go: { command: ["{root}/bin/go"], env: { "GO NAME": "it's" } } },
    }).replace("GO NAME", "GO_NAME"),
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "exvex-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("ZDOTDIR", "");
  vi.stubEnv("EXVEX_HOME", join(home, "exvex"));
  vi.stubEnv("PATH", join(home, "nothing"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe("downloads", () => {
  it("installs a verified download", async () => {
    serveKotlin(createZip({ "kotlinc/lib/kotlin-compiler.jar": "jar" }));
    const steps = new Set<string>();

    const installed = await installToolchain("kotlin", ({ step }) =>
      steps.add(step),
    );

    expect(installed.version).toBe("9.8.7");
    expect([...steps]).toEqual(["find", "download", "unpack"]);
    const jar = installed.tools.kotlinc!.command.find((part) =>
      part.endsWith(".jar"),
    )!;
    expect(await readFile(jar, "utf8")).toBe("jar");
    expect(await readdir(join(home, "exvex/toolchains"))).toEqual(["kotlin"]);
    expect(await removeToolchain("kotlin")).toBe(true);
    expect(await removeToolchain("kotlin")).toBe(false);
  });

  it("tries again when the connection fails", async () => {
    serveKotlin(createZip({ "kotlinc/lib/kotlin-compiler.jar": "jar" }));
    const answer = fetch;
    let failures = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (target: string) => {
        if (target.endsWith(".zip") && failures < 2) {
          failures += 1;
          throw new TypeError("fetch failed");
        }
        return await answer(target);
      }),
    );

    expect((await installToolchain("kotlin")).version).toBe("9.8.7");
    expect(failures).toBe(2);
  }, 15000);

  it("refuses a download that does not match its checksum", async () => {
    serveKotlin(createZip({ "kotlinc/a": "a" }), "0".repeat(64));

    await expect(installToolchain("kotlin")).rejects.toThrow(
      "does not match its published checksum",
    );
    expect(await readdir(join(home, "exvex/toolchains"))).toEqual([]);
  });

  it("refuses an archive that writes outside its folder", async () => {
    const path = join(home, "bad.zip");
    await writeFile(path, createZip({ "a/../../escaped.txt": "x" }));

    await expect(extractArchive(path, join(home, "deep/out"))).rejects.toThrow(
      "unsafe path",
    );
    await expect(stat(join(home, "deep/escaped.txt"))).rejects.toThrow();
  });

  it("explains a missing connection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    await expect(installToolchain("go")).rejects.toThrow(
      "Could not reach go.dev. Check your internet connection",
    );
  });
});

describe("finding compilers", () => {
  it("asks for a setup when a language is missing", async () => {
    await expect(resolveTool("go", ["go", "build"])).rejects.toThrow(
      'Run "npx exvex setup go" to install it',
    );
    expect(await getMissingToolchains("kotlin")).toEqual(["java", "kotlin"]);
  });

  it("leaves commands from the config file alone", async () => {
    expect(await resolveTool("cpp", ["my-compiler", "-O2"])).toEqual({
      command: ["my-compiler", "-O2"],
    });
  });

  it("uses the running Node.js when node is not on the PATH", async () => {
    expect((await resolveTool("javascript", ["node"])).command).toEqual([
      process.execPath,
    ]);
  });

  posixIt("uses an installed language, then the system one", async () => {
    await installFakeGo();
    expect((await resolveTool("go", ["go", "build"])).command).toEqual([
      join(home, "exvex/toolchains/go/bin/go"),
      "build",
    ]);

    await mkdir(join(home, "system"));
    await writeFile(join(home, "system/go"), "", { mode: 0o755 });
    vi.stubEnv("PATH", join(home, "system"));
    expect((await resolveTool("go", ["go", "build"])).command).toEqual([
      "go",
      "build",
    ]);
  });
});

describe("PATH", () => {
  posixIt("creates commands that work in a shell", async () => {
    await installFakeGo();

    expect(await writeShims()).toEqual(["go"]);
    expect(
      execFileSync(join(home, "exvex/bin/go"), ["run", "a b"], {
        encoding: "utf8",
      }),
    ).toBe("go run a b\n");

    await removeToolchain("go");
    expect(await writeShims()).toEqual([]);
    expect(await readdir(join(home, "exvex/bin"))).toEqual([]);
    expect(await findInstalledTool("go")).toBeNull();
  });

  posixIt("links Rust without the option Clang rejects", async () => {
    const root = join(home, "exvex/toolchains/zig");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "zig"), '#!/bin/sh\nprintf "%s|" "$@"\n', {
      mode: 0o755,
    });
    await writeFile(
      join(root, "exvex.json"),
      JSON.stringify({
        id: "zig",
        version: "1.0.0",
        tools: { gcc: { command: ["{root}/zig", "cc"] } },
      }),
    );
    await writeShims();

    expect(
      execFileSync(
        join(home, "exvex/linker/cc"),
        ["-Wl,--fix-cortex-a53-843419", "a b.o", "-o", "out"],
        { encoding: "utf8" },
      ),
    ).toBe("cc|a b.o|-o|out|");
  });

  posixIt.each([
    { shell: "/bin/zsh", profile: ".zshrc" },
    { shell: "/usr/bin/fish", profile: ".config/fish/conf.d/exvex.fish" },
    { shell: "/bin/sh", profile: ".profile" },
  ])("adds one line to $profile and removes it", async ({ shell, profile }) => {
    vi.stubEnv("SHELL", shell);
    vi.stubEnv("XDG_CONFIG_HOME", "");
    const path = join(home, profile);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "export MINE=1\n");

    expect(await addToPath()).toEqual({ state: "added", location: path });
    expect((await addToPath()).state).toBe("already-added");
    const content = await readFile(path, "utf8");
    expect(content.startsWith("export MINE=1\n")).toBe(true);
    expect(content.split("\n")).toHaveLength(3);
    expect(content).toContain("$HOME/exvex/bin");

    expect((await removeFromPath()).state).toBe("removed");
    expect(await readFile(path, "utf8")).toBe("export MINE=1\n");
  });
});

describe("installing while running", () => {
  function createDependencies(overrides: Partial<CliDependencies>) {
    const messages: string[] = [];
    const log = (message: unknown) => messages.push(String(message));
    return {
      messages,
      dependencies: {
        cwd: () => home,
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        isTty: false,
        logger: { log, error: log },
        runFile: vi.fn(),
        runJudge: vi.fn(),
        runStress: vi.fn(),
        initProject: vi.fn(),
        ...overrides,
      } as CliDependencies,
    };
  }

  posixIt("never installs without a yes", async () => {
    const { dependencies, messages } = createDependencies({});

    expect(await runCli(["setup", "go"], dependencies)).toBe(1);
    expect(messages.join("\n")).toContain("Nothing was installed.");
    expect(messages.join("\n")).toContain("Go, from go.dev");
  });

  posixIt("installs and continues with --install", async () => {
    serveKotlin(createZip({ "kotlinc/lib/kotlin-compiler.jar": "jar" }));
    await mkdir(join(home, "system"));
    for (const tool of ["java", "javac"]) {
      await writeFile(join(home, "system", tool), "", { mode: 0o755 });
    }
    vi.stubEnv("PATH", join(home, "system"));
    const runFile = vi.fn(async () => {
      await resolveTool("kotlin", ["kotlinc"]);
      return { exitCode: 0, timedOut: false };
    });
    const { dependencies } = createDependencies({
      runFile: runFile as unknown as CliDependencies["runFile"],
    });

    expect(await runCli(["Main.kt", "--install"], dependencies)).toBe(0);
    expect(runFile).toHaveBeenCalledTimes(2);
  });

  posixIt("lists every language", async () => {
    await installFakeGo();
    const { dependencies, messages } = createDependencies({});

    expect(await runCli(["doctor"], dependencies)).toBe(0);
    expect(messages.join("\n")).toMatch(
      /Go +ready +installed by exvex, 1\.0\.0/,
    );
    expect(messages.join("\n")).toMatch(
      /Kotlin +missing +npx exvex setup kotlin/,
    );
  });
});
