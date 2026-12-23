import { spawn, type ChildProcess } from "child_process";
import { rmSync } from "fs";
import { constants } from "os";
import { isAbsolute } from "path";
import { CONFIG_FILENAME } from "../utils";

export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const LEFTOVER_PROCESS_GRACE_MS = 250;
const PIPE_CLOSE_GRACE_MS = 1000;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface ProcessRunOptions {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  envPathPrepend?: string;
  inputText?: string;
  inputStream?: NodeJS.ReadableStream | null;
  stdoutStream?: NodeJS.WritableStream | null;
  stderrStream?: NodeJS.WritableStream | null;
  maxOutputBytes?: number;
  abortSignal?: AbortSignal;
}

export interface ProcessRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timeoutMs: number;
  timedOut: boolean;
  outputLimitExceeded: boolean;
}

const activePids = new Set<number>();
const temporaryPaths = new Set<string>();

function terminateProcessTree(pid: number) {
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ignore failures when the process is already gone.
        }
      });
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore failures when the process is already gone.
      }
    }

    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore failures when the process is already gone.
    }
  }
}

function cleanUpBeforeExit() {
  for (const pid of activePids) {
    terminateProcessTree(pid);
  }
  activePids.clear();

  for (const path of temporaryPaths) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      continue;
    }
  }
  temporaryPaths.clear();
}

function exitOnSignal(signal: NodeJS.Signals) {
  cleanUpBeforeExit();
  process.exit(128 + constants.signals[signal]);
}

function updateExitHandlers() {
  const isNeeded = activePids.size > 0 || temporaryPaths.size > 0;
  const isInstalled = process.listeners("exit").includes(cleanUpBeforeExit);

  if (isNeeded === isInstalled) {
    return;
  }

  if (isNeeded) {
    process.on("exit", cleanUpBeforeExit);
    for (const signal of FORWARDED_SIGNALS) {
      process.on(signal, exitOnSignal);
    }
    return;
  }

  process.off("exit", cleanUpBeforeExit);
  for (const signal of FORWARDED_SIGNALS) {
    process.off(signal, exitOnSignal);
  }
}

export function trackTemporaryPath(path: string) {
  temporaryPaths.add(path);
  updateExitHandlers();
}

export function untrackTemporaryPath(path: string) {
  temporaryPaths.delete(path);
  updateExitHandlers();
}

function getCommandNotFoundMessage(command: string) {
  const isExplicitPath =
    isAbsolute(command) ||
    /^[A-Za-z]:[\\/]/.test(command) ||
    /[\\/]/.test(command);

  if (isExplicitPath) {
    return `Required command not found: "${command}". Verify the path exists or use a PATH command such as "g++" in ${CONFIG_FILENAME}.`;
  }

  return `Required command not found on PATH: "${command}". Install the toolchain, add it to PATH, or override it in ${CONFIG_FILENAME}.`;
}

function getCommandStartFailureMessage(
  command: string,
  error: NodeJS.ErrnoException,
) {
  if (error.code === "ENOENT") {
    return getCommandNotFoundMessage(command);
  }

  if (error.code === "EPERM" || error.code === "UNKNOWN") {
    return `Failed to start required command "${command}" (${error.code}). Verify the toolchain is installed, compatible with this system, and available on PATH or override it in ${CONFIG_FILENAME}.`;
  }

  return `Failed to start "${command}": ${error.message}`;
}

export function prependToPath(
  env: NodeJS.ProcessEnv,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const isWindows = platform === "win32";
  const pathKey = isWindows
    ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  const currentPath = env[pathKey];

  return {
    ...env,
    [pathKey]: currentPath
      ? `${directory}${isWindows ? ";" : ":"}${currentPath}`
      : directory,
  };
}

function createOutputCollector(maxBytes: number, onLimit: () => void) {
  const chunks: Buffer[] = [];
  let size = 0;

  return {
    add(chunk: Buffer) {
      const available = maxBytes - size;

      if (available > 0) {
        chunks.push(
          chunk.length > available ? chunk.subarray(0, available) : chunk,
        );
      }

      size += chunk.length;

      if (size > maxBytes) {
        onLimit();
      }
    },
    getText() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function forwardOutput(
  source: NodeJS.ReadableStream | null,
  target: NodeJS.WritableStream | null | undefined,
  onChunk: (chunk: Buffer) => void,
) {
  let isWaiting = false;
  const resume = () => {
    isWaiting = false;
    source?.resume();
  };

  source?.on("data", (chunk: Buffer) => {
    onChunk(chunk);

    if (target && !target.write(chunk) && !isWaiting) {
      isWaiting = true;
      source.pause();
      target.once("drain", resume);
    }
  });

  return {
    isWaiting: () => isWaiting,
    stop: () => target?.removeListener("drain", resume),
  };
}

export async function runProcess({
  command,
  args,
  cwd,
  timeoutMs,
  env,
  envPathPrepend,
  inputText,
  inputStream,
  stdoutStream,
  stderrStream,
  maxOutputBytes = MAX_OUTPUT_BYTES,
  abortSignal,
}: ProcessRunOptions): Promise<ProcessRunResult> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const startedAt = performance.now();
    const processEnv = env ?? process.env;
    let child: ChildProcess;

    try {
      child = spawn(command, args, {
        cwd,
        env: envPathPrepend
          ? prependToPath(processEnv, envPathPrepend)
          : processEnv,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      rejectPromise(
        new Error(
          getCommandStartFailureMessage(
            command,
            error as NodeJS.ErrnoException,
          ),
        ),
      );
      return;
    }

    const { pid } = child;
    let timedOut = false;
    let outputLimitExceeded = false;
    let settled = false;
    let finishedAt: number | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    if (pid !== undefined) {
      activePids.add(pid);
      updateExitHandlers();
    }

    const terminate = () => {
      if (pid !== undefined) {
        terminateProcessTree(pid);
      }
      waitForPipes();
    };

    const limitOutput = (isStreamed: boolean) => () => {
      if (isStreamed || outputLimitExceeded || timedOut) {
        return;
      }

      outputLimitExceeded = true;
      terminate();
    };

    const stdout = createOutputCollector(
      maxOutputBytes,
      limitOutput(Boolean(stdoutStream)),
    );
    const stderr = createOutputCollector(
      maxOutputBytes,
      limitOutput(Boolean(stderrStream)),
    );
    const outputs = [
      forwardOutput(child.stdout, stdoutStream, stdout.add),
      forwardOutput(child.stderr, stderrStream, stderr.add),
    ];

    const waitForPipes = () => {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (outputs.some((output) => output.isWaiting())) {
          waitForPipes();
          return;
        }

        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_CLOSE_GRACE_MS);
    };

    const timeoutHandle =
      timeoutMs > 0
        ? setTimeout(() => {
            if (finishedAt !== undefined) {
              return;
            }

            timedOut = true;
            terminate();
          }, timeoutMs)
        : undefined;

    abortSignal?.addEventListener("abort", terminate, { once: true });

    const finish = (callback: () => void) => {
      if (settled) {
        return;
      }

      settled = true;
      abortSignal?.removeEventListener("abort", terminate);
      clearTimeout(timeoutHandle);
      clearTimeout(closeTimer);
      outputs.forEach((output) => output.stop());

      if (pid !== undefined) {
        activePids.delete(pid);
        updateExitHandlers();
      }

      if (inputStream && child.stdin) {
        inputStream.unpipe(child.stdin);
        inputStream.pause();
      }

      callback();
    };

    child.once("error", (error) => {
      if (pid !== undefined) {
        terminateProcessTree(pid);
      }
      finish(() => {
        rejectPromise(
          new Error(
            getCommandStartFailureMessage(
              command,
              error as NodeJS.ErrnoException,
            ),
          ),
        );
      });
    });

    child.stdin?.on("error", (error) => {
      const { code } = error as NodeJS.ErrnoException;

      if (code === "EPIPE" || code === "ECONNRESET" || code === "EOF") {
        return;
      }

      if (pid !== undefined) {
        terminateProcessTree(pid);
      }
      finish(() => rejectPromise(error));
    });

    child.once("exit", () => {
      finishedAt = performance.now();

      if (timedOut || outputLimitExceeded) {
        return;
      }

      closeTimer = setTimeout(terminate, LEFTOVER_PROCESS_GRACE_MS);
    });

    child.once("close", (exitCode, signal) => {
      finish(() => {
        resolvePromise({
          exitCode,
          signal,
          stdout: stdout.getText(),
          stderr: stderr.getText(),
          durationMs: (finishedAt ?? performance.now()) - startedAt,
          timeoutMs,
          timedOut,
          outputLimitExceeded,
        });
      });
    });

    if (inputText !== undefined) {
      child.stdin?.end(inputText);
      return;
    }

    if (inputStream && child.stdin) {
      inputStream.pipe(child.stdin);
      return;
    }

    child.stdin?.end();
  });
}
