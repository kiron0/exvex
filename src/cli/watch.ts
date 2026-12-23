import { watch, type FSWatcher } from "fs";
import { readdir, stat } from "fs/promises";
import { dirname, extname, join, relative } from "path";
import type { JudgeSummary } from "../interface";
import { resolveEntryFile, type runJudge } from "../lib";
import { CONFIG_FILENAME, SUPPORTED_SOURCE_EXTENSIONS } from "../utils";

const SETTLE_MS = 30;
const CLEAR_SCREEN = "\u001b[2J\u001b[3J\u001b[H";
const WATCHED_EXTENSIONS = new Set([
  ...SUPPORTED_SOURCE_EXTENSIONS,
  ".h",
  ".hh",
  ".hpp",
  ".txt",
]);

export interface WatchRequest {
  cwd: string;
  entryFile?: string;
  timeoutMs?: number;
  jobs?: number;
  isTty: boolean;
  judge: typeof runJudge;
  log: (message: string) => void;
  logSummary: (summary: JudgeSummary) => void;
  abortSignal: AbortSignal;
}

function isWatched(name: string) {
  return (
    name === CONFIG_FILENAME ||
    (!name.startsWith(".") && WATCHED_EXTENSIONS.has(extname(name)))
  );
}

async function getSnapshot(directories: string[]) {
  const files = await Promise.all(
    directories.map(async (directory) => {
      const names = await readdir(directory).catch(() => [] as string[]);
      return await Promise.all(
        names.filter(isWatched).map(async (name) => {
          const path = join(directory, name);
          const info = await stat(path).catch(() => null);
          return `${path}:${info?.mtimeMs}:${info?.size}`;
        }),
      );
    }),
  );
  return files.flat().sort().join("\n");
}

export async function watchAndJudge({
  cwd,
  entryFile,
  timeoutMs,
  jobs,
  isTty,
  judge: judgeSamples,
  log,
  logSummary,
  abortSignal,
}: WatchRequest) {
  const entryPath = await resolveEntryFile(cwd, entryFile);
  const folder = dirname(entryPath);
  const directories = [
    ...new Set([folder, join(folder, "input"), join(folder, "output"), cwd]),
  ];
  let running: AbortController | undefined;
  let settleTimer: NodeJS.Timeout | undefined;
  let lastSnapshot = "";
  let isChecking = false;

  const judge = async () => {
    running?.abort();
    const controller = new AbortController();
    running = controller;
    lastSnapshot = await getSnapshot(directories);
    const startedAt = performance.now();
    let report: () => void;

    try {
      const summary = await judgeSamples({
        cwd,
        entryFile: entryPath,
        timeoutMs,
        jobs,
        abortSignal: controller.signal,
      });
      report = () => logSummary(summary);
    } catch (error) {
      report = () => log((error as Error).message);
    }

    if (controller.signal.aborted || abortSignal.aborted) {
      return;
    }

    const seconds = ((performance.now() - startedAt) / 1000).toFixed(2);
    if (isTty) {
      log(CLEAR_SCREEN);
    }
    report();
    log(
      `\nDone in ${seconds} s. Watching ${relative(cwd, entryPath)}. Press Ctrl+C to stop.`,
    );
  };

  const check = async () => {
    if (isChecking) {
      return;
    }

    isChecking = true;
    const snapshot = await getSnapshot(directories);
    isChecking = false;

    if (snapshot !== lastSnapshot && !abortSignal.aborted) {
      await judge();
    }
  };

  const watchers = directories.flatMap((directory): FSWatcher[] => {
    try {
      return [
        watch(directory, (_event, name) => {
          if (name === null || isWatched(name)) {
            clearTimeout(settleTimer);
            settleTimer = setTimeout(() => void check(), SETTLE_MS);
          }
        }).on("error", () => undefined),
      ];
    } catch {
      return [];
    }
  });

  const stopped = new Promise<void>((resolvePromise) => {
    abortSignal.addEventListener("abort", () => resolvePromise(), {
      once: true,
    });
  });
  await judge();
  await stopped;
  running?.abort();
  clearTimeout(settleTimer);
  watchers.forEach((watcher) => watcher.close());
}
