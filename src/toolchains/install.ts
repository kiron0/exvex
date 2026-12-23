import { createHash } from "crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  writeFile,
} from "fs/promises";
import { basename, dirname, join } from "path";
import type { SupportedLanguage } from "../interface";
import {
  runProcess,
  trackTemporaryPath,
  untrackTemporaryPath,
} from "../lib/process";
import { extractArchive } from "./archive";
import {
  getRustTarget,
  LANGUAGE_TOOLCHAINS,
  TOOLCHAINS,
  type Release,
} from "./catalog";
import { getToolchainsDirectory } from "./home";
import { ResponseError, withRetries } from "./network";
import {
  findInstalledTool,
  findOnPath,
  LANGUAGE_TOOLS,
  MANIFEST_NAME,
  readInstalled,
} from "./resolve";
import type { InstalledToolchain, ToolchainId, ToolStatus } from "./types";

const STALLED_DOWNLOAD_MS = 60000;
const WARM_UP_TIMEOUT_MS = 180000;
const CPP_WARM_UP = "#include <iostream>\nint main() { std::cout << 1; }\n";

type InstallStep = "find" | "download" | "unpack" | "prepare";

export interface InstallProgress {
  label: string;
  step: InstallStep;
  version?: string;
  receivedBytes?: number;
  totalBytes?: number;
}

type OnProgress = (progress: InstallProgress) => void;

async function downloadOnce(
  { url, size }: Release,
  path: string,
  onBytes: (received: number, total?: number) => void,
) {
  const controller = new AbortController();
  let stallTimer: NodeJS.Timeout | undefined;
  const watchForStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), STALLED_DOWNLOAD_MS);
  };
  watchForStall();

  const file = await open(path, "w");
  const hash = createHash("sha256");
  let received = 0;

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (!response.ok || !response.body) {
      throw new ResponseError(response.status);
    }

    if (new URL(response.url).protocol !== "https:") {
      throw new Error("the server left the secure connection");
    }

    const total =
      size ?? (Number(response.headers.get("content-length")) || undefined);

    for await (const chunk of response.body) {
      watchForStall();
      hash.update(chunk);
      await file.write(chunk);
      received += chunk.byteLength;
      onBytes(received, total);
    }

    return hash.digest("hex");
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("the download stopped responding", { cause: error });
    }

    throw error instanceof TypeError
      ? new Error("the connection failed", { cause: error })
      : error;
  } finally {
    clearTimeout(stallTimer);
    await file.close();
  }
}

async function download(
  release: Release,
  path: string,
  onBytes: (received: number, total?: number) => void,
) {
  const { host } = new URL(release.url);
  let sha256: string;

  try {
    sha256 = await withRetries(() => downloadOnce(release, path, onBytes));
  } catch (error) {
    throw new Error(
      `Could not download from ${host}: ${(error as Error).message}. Check your internet connection and try again.`,
      { cause: error },
    );
  }

  if (sha256 !== release.sha256) {
    throw new Error(
      `The download from ${host} does not match its published checksum, so it was deleted. Try again.`,
    );
  }
}

async function runStep(
  command: string[],
  cwd: string,
  env?: Record<string, string>,
) {
  const result = await runProcess({
    command: command[0]!,
    args: command.slice(1),
    cwd,
    timeoutMs: WARM_UP_TIMEOUT_MS,
    env: { ...process.env, ...env },
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `${basename(command[0]!)} failed: ${(result.stderr || result.stdout).trim().slice(-600)}`,
    );
  }

  return result.stdout.trim();
}

async function installRust(installerPath: string, root: string) {
  await chmod(installerPath, 0o755);
  await runStep(
    [
      installerPath,
      "-y",
      "--no-modify-path",
      "--profile",
      "minimal",
      "--default-toolchain",
      `stable-${getRustTarget()}`,
      "--default-host",
      getRustTarget(),
    ],
    root,
    {
      RUSTUP_HOME: join(root, "rustup"),
      CARGO_HOME: join(root, "cargo"),
      RUSTUP_INIT_SKIP_PATH_CHECK: "yes",
    },
  );
}

async function warmUpCompiler(root: string) {
  const tool = await findInstalledTool("g++");

  if (!tool) {
    return;
  }

  const source = join(root, "warm-up.cpp");
  const output = join(root, "warm-up.exe");
  await writeFile(source, CPP_WARM_UP);

  try {
    await runStep(
      [...tool.command, "-O2", "-std=c++17", source, "-o", output],
      root,
      tool.env,
    );
  } finally {
    await rm(source, { force: true });
    await rm(output, { force: true });
  }
}

async function replaceDirectory(from: string, to: string) {
  const previous = `${to}.old-${process.pid}`;
  const hadPrevious = await rename(to, previous).then(
    () => true,
    () => false,
  );

  try {
    await rename(from, to);
  } catch (error) {
    if (hadPrevious) {
      await rename(previous, to);
    }
    throw error;
  }

  await rm(previous, { recursive: true, force: true });
}

export async function installToolchain(
  id: ToolchainId,
  onProgress: OnProgress = () => undefined,
): Promise<InstalledToolchain> {
  const toolchain = TOOLCHAINS[id];
  const { label } = toolchain;
  onProgress({ label, step: "find" });
  const release = await toolchain.findRelease();
  const directory = join(getToolchainsDirectory(), id);
  await mkdir(dirname(directory), { recursive: true });
  const workspace = await mkdtemp(`${directory}.tmp-`);
  trackTemporaryPath(workspace);

  try {
    const { version } = release;
    const archivePath = join(
      workspace,
      basename(decodeURIComponent(new URL(release.url).pathname)),
    );
    const root = join(workspace, "root");
    await mkdir(root);
    await download(release, archivePath, (receivedBytes, totalBytes) =>
      onProgress({
        label,
        step: "download",
        version,
        receivedBytes,
        totalBytes,
      }),
    );
    onProgress({ label, step: "unpack", version });

    if (id === "rust") {
      await installRust(archivePath, root);
    } else {
      await extractArchive(archivePath, root);
    }

    const manifest: InstalledToolchain = {
      id,
      version,
      source: release.url,
      sha256: release.sha256,
      tools: toolchain.getTools(),
    };
    await writeFile(
      join(root, MANIFEST_NAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await replaceDirectory(root, directory);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    untrackTemporaryPath(workspace);
  }

  if (id === "zig") {
    onProgress({ label, step: "prepare", version: release.version });
    await warmUpCompiler(directory);
  }

  return (await readInstalled(id))!;
}

export async function removeToolchain(id: ToolchainId) {
  if (!(await readInstalled(id))) {
    return false;
  }

  await rm(join(getToolchainsDirectory(), id), {
    recursive: true,
    force: true,
  });
  return true;
}

export async function getToolStatus(
  language: SupportedLanguage,
): Promise<ToolStatus> {
  const commands: string[] = [];
  let isInstalledByExvex = false;

  for (const tool of LANGUAGE_TOOLS[language]) {
    const names =
      tool === "python3" && process.platform === "win32"
        ? ["python", "python3"]
        : tool === "g++"
          ? ["g++", "clang++"]
          : tool === "gcc"
            ? ["gcc", "clang"]
            : [tool];
    let path: string | null = null;

    for (const name of names) {
      path ??= await findOnPath(name);
    }

    if (path) {
      commands.push(path);
      continue;
    }

    if (tool === "node") {
      commands.push(process.execPath);
      continue;
    }

    const installed = await findInstalledTool(tool);

    if (!installed) {
      return { language, state: "missing", commands: [] };
    }

    isInstalledByExvex = true;
    commands.push(installed.command[0]!);
  }

  if (language === "rust" && !(await findLinker())) {
    return { language, state: "missing", commands: [] };
  }

  if (!isInstalledByExvex) {
    return { language, state: "system", commands };
  }

  const owner = LANGUAGE_TOOLCHAINS[language]?.at(-1);
  const version = owner ? (await readInstalled(owner))?.version : undefined;
  return { language, state: "exvex", commands, version };
}

async function findLinker() {
  return (
    process.platform === "win32" ||
    (await findOnPath("cc")) !== null ||
    (await readInstalled("zig")) !== null
  );
}

export async function getMissingToolchains(language: SupportedLanguage) {
  const missing: ToolchainId[] = [];

  for (const id of LANGUAGE_TOOLCHAINS[language] ?? []) {
    const isJavaReady =
      id === "java" && (await getToolStatus("java")).state !== "missing";

    const isRustReady = id === "rust" && (await findOnPath("rustc")) !== null;

    if (!isJavaReady && !isRustReady && !(await readInstalled(id))) {
      missing.push(id);
    }
  }

  if (language === "rust" && !(await findLinker())) {
    missing.push("zig");
  }

  return missing;
}
