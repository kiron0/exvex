import { constants } from "fs";
import { access, readdir, readFile, stat } from "fs/promises";
import { homedir } from "os";
import { delimiter, isAbsolute, join } from "path";
import type { SupportedLanguage } from "../interface";
import { getToolchainsDirectory } from "./home";
import type {
  InstalledToolchain,
  ToolchainId,
  ToolCommand,
  ToolName,
} from "./types";

export const MANIFEST_NAME = "exvex.json";

const TOOL_OWNERS: Partial<Record<ToolName, ToolchainId>> = {
  gcc: "zig",
  "g++": "zig",
  python3: "python",
  javac: "java",
  java: "java",
  go: "go",
  rustc: "rust",
  cargo: "rust",
  kotlinc: "kotlin",
};

export const LANGUAGE_TOOLS: Record<SupportedLanguage, ToolName[]> = {
  c: ["gcc"],
  cpp: ["g++"],
  python: ["python3"],
  java: ["javac", "java"],
  javascript: ["node"],
  go: ["go"],
  rust: ["rustc"],
  kotlin: ["kotlinc", "java"],
  php: ["php"],
  ruby: ["ruby"],
};

const APPLE_DEVELOPER_TOOLS = new Set([
  "cc",
  "gcc",
  "g++",
  "clang",
  "clang++",
  "python3",
]);
const MSYS2_DIRECTORIES = [
  "C:/msys64/ucrt64/bin",
  "C:/msys64/mingw64/bin",
  "C:/msys64/clang64/bin",
];
const APPLE_JAVA_TOOLS = new Set(["java", "javac"]);

export class MissingToolError extends Error {
  constructor(
    readonly language: SupportedLanguage,
    readonly tool: string,
  ) {
    super(
      `Required command not found on PATH: "${tool}". Run "npx exvex setup ${language}" to install it, or set another command in exvex.config.json.`,
    );
  }
}

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFile(path: string) {
  try {
    if (!(await stat(path)).isFile()) {
      return false;
    }

    await access(
      path,
      process.platform === "win32" ? constants.F_OK : constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

async function hasAppleDeveloperTools() {
  return (
    (await exists("/var/db/xcode_select_link")) ||
    (await exists("/Library/Developer/CommandLineTools/usr/bin")) ||
    (await exists("/Applications/Xcode.app/Contents/Developer"))
  );
}

async function hasAppleJava() {
  const folders = await Promise.all(
    [
      "/Library/Java/JavaVirtualMachines",
      join(homedir(), "Library/Java/JavaVirtualMachines"),
    ].map((path) => readdir(path).catch(() => [])),
  );
  return folders.some((names) => names.some((name) => !name.startsWith(".")));
}

async function isApplePlaceholder(path: string, tool: string) {
  if (process.platform !== "darwin" || path !== `/usr/bin/${tool}`) {
    return false;
  }

  if (APPLE_DEVELOPER_TOOLS.has(tool)) {
    return !(await hasAppleDeveloperTools());
  }

  return APPLE_JAVA_TOOLS.has(tool) && !(await hasAppleJava());
}

export async function findOnPath(
  tool: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const isWindows = process.platform === "win32";
  const pathValue =
    env[
      Object.keys(env).find((key) =>
        isWindows ? key.toUpperCase() === "PATH" : key === "PATH",
      ) ?? "PATH"
    ] ?? "";
  const names = isWindows ? [`${tool}.exe`, `${tool}.com`] : [tool];

  for (const directory of pathValue.split(delimiter)) {
    if (!isAbsolute(directory)) {
      continue;
    }

    for (const name of names) {
      const path = join(directory, name);

      if (
        (await isExecutableFile(path)) &&
        !(await isApplePlaceholder(path, tool))
      ) {
        return path;
      }
    }
  }

  return null;
}

export async function readInstalled(
  id: ToolchainId,
): Promise<InstalledToolchain | null> {
  const root = join(getToolchainsDirectory(), id);

  try {
    const content = await readFile(join(root, MANIFEST_NAME), "utf8");
    return JSON.parse(content, (_key, value: unknown) =>
      typeof value === "string" ? value.replaceAll("{root}", root) : value,
    ) as InstalledToolchain;
  } catch {
    return null;
  }
}

export async function findInstalledTool(
  tool: ToolName,
): Promise<ToolCommand | null> {
  const owner = TOOL_OWNERS[tool];
  const installed = owner ? await readInstalled(owner) : null;
  const command = installed?.tools[tool];

  if (!command) {
    return null;
  }

  if (tool !== "kotlinc" || (await findOnPath("java"))) {
    return command;
  }

  const java = await findInstalledTool("java");
  return java
    ? { ...command, command: [java.command[0]!, ...command.command.slice(1)] }
    : null;
}

async function findOtherCompiler(tool: ToolName): Promise<ToolCommand | null> {
  if (tool !== "gcc" && tool !== "g++") {
    return null;
  }

  if (process.platform === "win32") {
    for (const directory of MSYS2_DIRECTORIES) {
      const path = `${directory}/${tool}.exe`;

      if (await isExecutableFile(path)) {
        return { command: [path], pathPrepend: directory };
      }
    }
  }

  const clang = tool === "gcc" ? "clang" : "clang++";
  return (await findOnPath(clang)) ? { command: [clang] } : null;
}

function getToolName(command: string): ToolName | null {
  const name = command.toLowerCase().replace(/\.exe$/, "");

  if (name === "python") {
    return "python3";
  }

  return Object.values(LANGUAGE_TOOLS).some((tools) =>
    tools.includes(name as ToolName),
  )
    ? (name as ToolName)
    : null;
}

export async function resolveTool(
  language: SupportedLanguage,
  parts: string[],
): Promise<ToolCommand> {
  const [command = "", ...args] = parts;
  const tool = getToolName(command);

  if (!tool || (await findOnPath(command.replace(/\.exe$/i, "")))) {
    return { command: parts };
  }

  if (tool === "node") {
    return { command: [process.execPath, ...args] };
  }

  const found =
    (await findInstalledTool(tool)) ?? (await findOtherCompiler(tool));

  if (!found) {
    throw new MissingToolError(language, command);
  }

  return { ...found, command: [...found.command, ...args] };
}
