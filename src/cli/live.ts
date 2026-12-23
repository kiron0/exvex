import { join } from "path";
import type { JudgeSummary, SupportedLanguage } from "../interface";
import type { CliDependencies } from "./index";
import {
  COMPANION_PORTS,
  receiveProblems,
  saveProblem,
  type SavedProblem,
} from "./fetch";
import { INIT_LANGUAGES } from "./init";
import { parseOptions, readInteger } from "./options";
import { watchAndJudge } from "./watch";

const MAX_PORT = 65535;

interface LiveContext {
  dependencies: CliDependencies;
  logSummary: (summary: JudgeSummary) => void;
  withLanguages: <Result>(run: () => Promise<Result>) => Promise<Result>;
}

async function untilInterrupted<Result>(
  run: (abortSignal: AbortSignal) => Promise<Result>,
) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    return await run(controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function startWatching(
  cwd: string,
  entryFile: string | undefined,
  options: { timeoutMs?: number; jobs?: number },
  { dependencies, logSummary, withLanguages }: LiveContext,
) {
  const { logger, isTty, runJudge } = dependencies;

  await untilInterrupted((abortSignal) =>
    watchAndJudge({
      cwd,
      entryFile,
      ...options,
      isTty,
      judge: (request) => withLanguages(() => runJudge(request)),
      log: (message) => logger.log(message),
      logSummary,
      abortSignal,
    }),
  );
  return 0;
}

export async function runWatch(args: string[], context: LiveContext) {
  const options = parseOptions(args, { values: ["--timeout", "--jobs"] });

  if (options.positionals.length > 1) {
    throw new Error(`Unexpected argument: ${options.positionals[1]}`);
  }

  return await startWatching(
    context.dependencies.cwd(),
    options.positionals[0],
    {
      timeoutMs: readInteger(options, "--timeout", { min: 0 }),
      jobs: readInteger(options, "--jobs", { min: 1 }),
    },
    context,
  );
}

function describeSaved({
  folder,
  sampleCount,
  skippedSamples,
  timeLimitMs,
}: SavedProblem) {
  const samples = `${sampleCount} sample${sampleCount === 1 ? "" : "s"}`;
  const skipped =
    skippedSamples > 0
      ? `, ${skippedSamples} skipped because they contain a line with only ---`
      : "";
  return `  ${folder}/  ${samples}, ${timeLimitMs / 1000} s${skipped}`;
}

export async function runFetch(args: string[], context: LiveContext) {
  const { logger, cwd } = context.dependencies;
  const options = parseOptions(args, {
    flags: ["--watch"],
    values: ["--port"],
  });
  const [language = "cpp", ...rest] = options.positionals;

  if (!INIT_LANGUAGES.includes(language as SupportedLanguage)) {
    throw new Error(`Unsupported init language: ${language}`);
  }

  if (rest.length > 0) {
    throw new Error(`Unexpected argument: ${rest[0]}`);
  }

  const port = readInteger(options, "--port", { min: 1, max: MAX_PORT });
  const saved: SavedProblem[] = [];

  await untilInterrupted((abortSignal) =>
    receiveProblems({
      ports: port === undefined ? COMPANION_PORTS : [port],
      abortSignal,
      onReady: (openPort) => {
        logger.log(
          [
            "Ready. Open a problem or contest and click the Competitive Companion button in your browser.",
            ...(port === undefined
              ? []
              : [`Add port ${openPort} in the extension's settings.`]),
            "Press Ctrl+C to stop.",
          ].join("\n"),
        );
      },
      onProblem: async (problem, position) => {
        const result = await saveProblem(problem, {
          cwd: cwd(),
          language: language as SupportedLanguage,
          position,
        });
        saved.push(result);
        logger.log(describeSaved(result));
      },
    }),
  );

  const [first] = saved;

  if (!first) {
    return 0;
  }

  if (options.flags.has("--watch") && saved.length === 1) {
    return await startWatching(
      join(cwd(), first.folder),
      undefined,
      {},
      context,
    );
  }

  logger.log(`\nNext:\n  cd ${first.folder}\n  npx exvex watch`);
  return 0;
}
