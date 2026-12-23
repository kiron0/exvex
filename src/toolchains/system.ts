import { spawn } from "child_process";
import type { SupportedLanguage } from "../interface";
import { findOnPath } from "./resolve";

type SystemLanguage = "php" | "ruby";

const MANAGERS: {
  command: string;
  args: string[];
  needsRoot: boolean;
  packages: Record<SystemLanguage, string[]>;
}[] = [
  {
    command: "brew",
    args: ["install"],
    needsRoot: false,
    packages: { php: ["php"], ruby: ["ruby"] },
  },
  {
    command: "winget",
    args: ["install", "--exact", "--source", "winget", "--id"],
    needsRoot: false,
    packages: { php: ["PHP.PHP.8.4"], ruby: ["RubyInstallerTeam.Ruby.3.4"] },
  },
  {
    command: "apt-get",
    args: ["install", "-y"],
    needsRoot: true,
    packages: { php: ["php-cli"], ruby: ["ruby"] },
  },
  {
    command: "dnf",
    args: ["install", "-y"],
    needsRoot: true,
    packages: { php: ["php-cli"], ruby: ["ruby"] },
  },
  {
    command: "pacman",
    args: ["-S", "--needed", "--noconfirm"],
    needsRoot: true,
    packages: { php: ["php"], ruby: ["ruby"] },
  },
  {
    command: "zypper",
    args: ["--non-interactive", "install"],
    needsRoot: true,
    packages: { php: ["php-cli"], ruby: ["ruby"] },
  },
  {
    command: "apk",
    args: ["add"],
    needsRoot: true,
    packages: { php: ["php"], ruby: ["ruby"] },
  },
];

export function isSystemLanguage(
  language: SupportedLanguage,
): language is SystemLanguage {
  return language === "php" || language === "ruby";
}

export async function getSystemInstallCommand(language: SystemLanguage) {
  for (const { command, args, needsRoot, packages } of MANAGERS) {
    if (!(await findOnPath(command))) {
      continue;
    }

    const isRoot = process.getuid?.() === 0;
    const prefix =
      needsRoot && !isRoot && (await findOnPath("sudo")) ? ["sudo"] : [];
    return [...prefix, command, ...args, ...packages[language]];
  }

  return null;
}

export async function runInTerminal(command: string[]) {
  return await new Promise<number>((resolvePromise, rejectPromise) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: "inherit" });
    child.once("error", rejectPromise);
    child.once("close", (code) => resolvePromise(code ?? 1));
  });
}
