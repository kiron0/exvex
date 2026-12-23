import { chmod, mkdir, readdir, readFile, rm, writeFile } from "fs/promises";
import { homedir } from "os";
import { basename, delimiter, dirname, join, resolve } from "path";
import { runProcess } from "../lib/process";
import { getRustLinkerPath, getShimsDirectory } from "./home";
import { findInstalledTool } from "./resolve";
import type { ToolCommand, ToolName } from "./types";

const PROFILE_MARKER = "# added by exvex";
const UNSUPPORTED_LINKER_ARGS = ["-Wl,--fix-cortex-a53-843419"];
const POWERSHELL_TIMEOUT_MS = 30000;
const SHIMMED_TOOLS: ToolName[] = [
  "gcc",
  "g++",
  "python3",
  "javac",
  "java",
  "go",
  "rustc",
  "cargo",
  "kotlinc",
];

export interface PathResult {
  state: "added" | "already-added" | "removed" | "unchanged";
  location: string;
}

const isWindows = process.platform === "win32";

function quoteForShell(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function renderShim(
  { command, env = {}, pathPrepend }: ToolCommand,
  droppedArgs: string[] = [],
) {
  if (isWindows) {
    return [
      "@echo off",
      "setlocal",
      ...Object.entries(env).map(([key, value]) => `set "${key}=${value}"`),
      ...(pathPrepend ? [`set "PATH=${pathPrepend};%PATH%"`] : []),
      `${command.map((part) => `"${part}"`).join(" ")} %*`,
      "",
    ].join("\r\n");
  }

  return [
    "#!/bin/sh",
    ...Object.entries(env).map(
      ([key, value]) => `export ${key}=${quoteForShell(value)}`,
    ),
    ...(pathPrepend
      ? [`export PATH=${quoteForShell(pathPrepend)}:"$PATH"`]
      : []),
    ...(droppedArgs.length > 0
      ? [
          "for arg do",
          "  shift",
          '  case "$arg" in',
          `    ${droppedArgs.join("|")}) ;;`,
          '    *) set -- "$@" "$arg" ;;',
          "  esac",
          "done",
        ]
      : []),
    `exec ${command.map(quoteForShell).join(" ")} "$@"`,
    "",
  ].join("\n");
}

async function writeRustLinker() {
  const path = getRustLinkerPath();
  const compiler = isWindows ? null : await findInstalledTool("gcc");

  if (!compiler) {
    await rm(path, { force: true });
    return;
  }

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, renderShim(compiler, UNSUPPORTED_LINKER_ARGS));
  await chmod(path, 0o755);
}

export async function writeShims() {
  const directory = getShimsDirectory();
  const written = new Set<string>();
  await mkdir(directory, { recursive: true });
  await writeRustLinker();

  for (const tool of SHIMMED_TOOLS) {
    const command = await findInstalledTool(tool);

    if (!command) {
      continue;
    }

    const names = tool === "python3" ? ["python3", "python"] : [tool];
    for (const name of names) {
      const fileName = isWindows ? `${name}.cmd` : name;
      const path = join(directory, fileName);
      await writeFile(path, renderShim(command));
      await chmod(path, 0o755);
      written.add(fileName);
    }
  }

  const known = [...SHIMMED_TOOLS, "python"].map((name) =>
    isWindows ? `${name}.cmd` : name,
  );
  await Promise.all(
    known
      .filter((name) => !written.has(name))
      .map((name) => rm(join(directory, name), { force: true })),
  );

  return [...written].map((name) => name.replace(/\.cmd$/, ""));
}

export function isOnPath(directory = getShimsDirectory()) {
  return (process.env.PATH ?? process.env.Path ?? "")
    .split(delimiter)
    .some((entry) => entry !== "" && resolve(entry) === directory);
}

async function getProfile() {
  const home = homedir();
  const shell = basename(process.env.SHELL ?? "");

  if (shell === "zsh") {
    return { path: join(process.env.ZDOTDIR || home, ".zshrc"), shell };
  }

  if (shell === "fish") {
    const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
    return { path: join(config, "fish/conf.d/exvex.fish"), shell };
  }

  if (shell === "bash" && process.platform !== "darwin") {
    return { path: join(home, ".bashrc"), shell };
  }

  if (shell === "bash") {
    const names = await readdir(home).catch(() => [] as string[]);
    const existing = [".bash_profile", ".bash_login", ".profile"].find((name) =>
      names.includes(name),
    );
    return { path: join(home, existing ?? ".bash_profile"), shell };
  }

  return { path: join(home, ".profile"), shell };
}

function renderProfileLine(shell: string) {
  const directory = getShimsDirectory();
  const home = homedir();
  const portable = directory.startsWith(`${home}/`)
    ? `$HOME${directory.slice(home.length)}`
    : directory;
  const quoted = `"${portable.replace(/["\\`]/g, "\\$&")}`;

  return shell === "fish"
    ? `fish_add_path --prepend ${quoted}" ${PROFILE_MARKER}`
    : `export PATH=${quoted}:$PATH" ${PROFILE_MARKER}`;
}

async function runPowerShell(script: string) {
  const result = await runProcess({
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    cwd: homedir(),
    timeoutMs: POWERSHELL_TIMEOUT_MS,
    env: { ...process.env, EXVEX_BIN: getShimsDirectory() },
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `Your PATH could not be changed: ${result.stderr.trim() || "PowerShell failed"}`,
    );
  }

  return result.stdout.trim();
}

const OPEN_USER_PATH = [
  "$ErrorActionPreference = 'Stop'",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
  "$value = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
  "$rest = @($value -split ';' | Where-Object { $_ -and $_ -ne $env:EXVEX_BIN })",
].join("; ");
const ANNOUNCE_CHANGE =
  "[Environment]::SetEnvironmentVariable('EXVEX_PATH_UPDATE', $null, 'User')";

export async function addToPath(): Promise<PathResult> {
  if (isWindows) {
    const output = await runPowerShell(
      [
        OPEN_USER_PATH,
        "if (($value -split ';') -contains $env:EXVEX_BIN) { 'already-added'; exit }",
        "$key.SetValue('Path', ((@($env:EXVEX_BIN) + $rest) -join ';'), 'ExpandString')",
        ANNOUNCE_CHANGE,
        "'added'",
      ].join("; "),
    );
    return {
      state: output === "already-added" ? "already-added" : "added",
      location: "your user PATH",
    };
  }

  const { path, shell } = await getProfile();
  const content = await readFile(path, "utf8").catch(() => "");
  const line = renderProfileLine(shell);

  if (content.split("\n").includes(line)) {
    return { state: "already-added", location: path };
  }

  const kept = content
    .split("\n")
    .filter((existing) => !existing.endsWith(PROFILE_MARKER))
    .join("\n");
  const separator = kept === "" || kept.endsWith("\n") ? "" : "\n";
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${kept}${separator}${line}\n`);
  return { state: "added", location: path };
}

export async function removeFromPath(): Promise<PathResult> {
  if (isWindows) {
    await runPowerShell(
      [
        OPEN_USER_PATH,
        "$key.SetValue('Path', ($rest -join ';'), 'ExpandString')",
        ANNOUNCE_CHANGE,
      ].join("; "),
    );
    return { state: "removed", location: "your user PATH" };
  }

  const { path } = await getProfile();
  const content = await readFile(path, "utf8").catch(() => "");
  const kept = content
    .split("\n")
    .filter((line) => !line.endsWith(PROFILE_MARKER))
    .join("\n");

  if (kept === content) {
    return { state: "unchanged", location: path };
  }

  await writeFile(path, kept);
  return { state: "removed", location: path };
}
