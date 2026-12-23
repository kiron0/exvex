import type * as ClackPrompts from "@clack/prompts";
import pkg from "../../package.json";
import { realpathSync, statSync } from "fs";
import { basename, relative, resolve } from "path";
import type { Readable, Writable } from "stream";
import { fileURLToPath, pathToFileURL } from "url";
import type { JudgeSummary, RunRequest, StressSummary } from "../interface";
import {
  INIT_LANGUAGES,
  initProject,
  type InitLanguage,
  type InitPreset,
  type InitSummary,
} from "./init";
import { formatArg } from "./commands";
import { formatDurationMs, runFile, runJudge, runStress } from "../lib";
import { MissingToolError } from "../toolchains/resolve";
import { CONFIG_FILENAME, describeExitCode } from "../utils";

const CANCEL_MESSAGE = "Thanks for using exvex.";
const MAX_SHOWN_INPUT_LENGTH = 600;
const MAX_SHOWN_INPUT_LINES = 12;
const MAX_INSTALL_ROUNDS = 4;
const MAX_SHOWN_ERROR_LINES = 3;

export type PromptModule = typeof ClackPrompts;

type CliLogger = Pick<Console, "error" | "log">;

type ParsedCliArgs =
  | {
      help: true;
    }
  | {
      help: false;
      version: true;
    }
  | {
      help: false;
      json?: boolean;
      command: "run";
      install?: boolean;
      entryFile: string;
      inputFile?: string;
      timeoutMs?: number;
      useCache: boolean;
    }
  | {
      help: false;
      json?: boolean;
      command: "test";
      install?: boolean;
      entryFile?: string;
      inputDir?: string;
      outputDir?: string;
      timeoutMs?: number;
      jobs?: number;
      useCache: boolean;
    }
  | {
      help: false;
      json?: boolean;
      command: "stress";
      install?: boolean;
      solutionFile: string;
      bruteFile: string;
      generatorFile?: string;
      recipe?: string;
      findSmallest?: boolean;
      iterations?: number;
      timeoutMs?: number;
      jobs?: number;
      useCache: boolean;
    }
  | {
      help: false;
      command: "init";
      json?: boolean;
      language?: InitLanguage;
      path?: string;
      preset?: InitPreset;
      force: boolean;
      yes: boolean;
      contest: boolean;
      vscode: boolean;
      gitignore: boolean;
      inputDir?: string;
      outputDir?: string;
      entryFile?: string;
      solutionFile?: string;
      bruteFile?: string;
      generatorFile?: string;
    };

type ParsedCliVersionArgs = Extract<ParsedCliArgs, { version: true }>;
type ParsedCliCommandArgs = Extract<ParsedCliArgs, { command: string }>;

export interface CliDependencies {
  cwd: () => string;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  isTty: boolean;
  canPrompt?: boolean;
  logger: CliLogger;
  runFile: typeof runFile;
  runJudge: typeof runJudge;
  runStress: typeof runStress;
  initProject: typeof initProject;
  promptForArgs?: () => Promise<string[] | null>;
  promptForInitArgs?: () => Promise<string[] | null>;
}

const defaultCliDependencies: CliDependencies = {
  cwd: () => process.cwd(),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  isTty: Boolean(process.stdout.isTTY),
  canPrompt: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  logger: console,
  runFile,
  runJudge,
  runStress,
  initProject,
};

let promptModulePromise: Promise<PromptModule> | undefined;
let promptModuleLoader: () => Promise<PromptModule> = () =>
  import("@clack/prompts");

async function loadPrompts(): Promise<PromptModule> {
  promptModulePromise ??= promptModuleLoader().catch((error) => {
    promptModulePromise = undefined;
    throw error;
  });
  return promptModulePromise;
}

export function setPromptModuleLoaderForTests(
  loader: (() => Promise<PromptModule>) | undefined,
) {
  promptModuleLoader = loader ?? (() => import("@clack/prompts"));
  promptModulePromise = undefined;
}

function assertPromptString(value: string | symbol, fieldName: string): string {
  if (typeof value !== "string") {
    throw new Error(`Prompt cancelled while reading ${fieldName}.`);
  }

  return value;
}

function assertInitLanguage(value: string | symbol): InitLanguage {
  if (
    typeof value !== "string" ||
    !INIT_LANGUAGES.includes(value as InitLanguage)
  ) {
    throw new Error(`Unsupported init language: ${String(value)}`);
  }

  return value as InitLanguage;
}

function getDefaultInitEntryFile(language: InitLanguage) {
  if (language === "java" || language === "kotlin") {
    return `Main${language === "java" ? ".java" : ".kt"}`;
  }

  const extensions: Record<InitLanguage, string> = {
    c: ".c",
    cpp: ".cpp",
    python: ".py",
    java: ".java",
    javascript: ".js",
    go: ".go",
    rust: ".rs",
    kotlin: ".kt",
    php: ".php",
    ruby: ".rb",
  };

  return `main${extensions[language]}`;
}

function getDefaultInitStressFiles(language: InitLanguage) {
  const extensionMap: Record<InitLanguage, string> = {
    c: ".c",
    cpp: ".cpp",
    python: ".py",
    java: ".java",
    javascript: ".js",
    go: ".go",
    rust: ".rs",
    kotlin: ".kt",
    php: ".php",
    ruby: ".rb",
  };
  const extension = extensionMap[language];

  if (language === "java" || language === "kotlin") {
    return {
      solution: `Solution${extension}`,
      brute: `Brute${extension}`,
      generator: `Gen${extension}`,
    };
  }

  return {
    solution: `solution${extension}`,
    brute: `brute${extension}`,
    generator: `gen${extension}`,
  };
}

async function promptForInitCommandArgs(): Promise<string[] | null> {
  const { confirm, isCancel, outro, select, text } = await loadPrompts();

  const jsonOutput = await confirm({
    message: "Emit JSON output?",
    initialValue: false,
  });
  if (isCancel(jsonOutput)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const preset = await select({
    message: "Preset",
    initialValue: "test",
    options: [
      { value: "test", label: "Sample judge workspace", hint: "recommended" },
      { value: "run", label: "Single-file run workspace" },
      { value: "stress", label: "Stress-test workspace" },
    ],
  });

  if (isCancel(preset)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const language = await select({
    message: "Language",
    initialValue: "cpp",
    options: INIT_LANGUAGES.map((value) => ({
      value,
      label: value,
    })),
  });

  if (isCancel(language)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const selectedLanguage = assertInitLanguage(language);

  const force = await confirm({
    message: "Overwrite scaffold files if they already exist?",
    initialValue: false,
  });
  if (isCancel(force)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const contest = await confirm({
    message: "Create contest folders a/, b/, c/?",
    initialValue: false,
  });
  if (isCancel(contest)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const vscode = await confirm({
    message: "Generate .vscode/tasks.json?",
    initialValue: false,
  });
  if (isCancel(vscode)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const gitignore = await confirm({
    message: 'Append ".exvex/" to .gitignore?',
    initialValue: false,
  });
  if (isCancel(gitignore)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const rawTargetPath = await text({
    message: "Target path",
    placeholder: "blank for current directory",
  });
  if (isCancel(rawTargetPath)) {
    outro(CANCEL_MESSAGE);
    return null;
  }
  const targetPath = assertPromptString(rawTargetPath, "target path").trim();

  if (preset === "stress") {
    const defaults = getDefaultInitStressFiles(selectedLanguage);

    const solution = await text({
      message: "Solution file",
      initialValue: defaults.solution,
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (isCancel(solution)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const brute = await text({
      message: "Brute-force file",
      initialValue: defaults.brute,
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (isCancel(brute)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const generator = await text({
      message: "Generator file",
      initialValue: defaults.generator,
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (isCancel(generator)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    return [
      "init",
      ...(jsonOutput ? ["--json"] : []),
      selectedLanguage,
      "--preset=stress",
      ...(force ? ["--force"] : []),
      ...(contest ? ["--contest"] : []),
      ...(vscode ? ["--vscode"] : []),
      ...(gitignore ? ["--gitignore"] : []),
      `--solution=${solution}`,
      `--brute=${brute}`,
      `--generator=${generator}`,
      ...(targetPath ? [targetPath] : []),
    ];
  }

  const entryFile = await text({
    message: "Entry file",
    initialValue: getDefaultInitEntryFile(selectedLanguage),
    validate: (value) => (!value ? "Required." : undefined),
  });
  if (isCancel(entryFile)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const selectedEntryFile = assertPromptString(entryFile, "entry file");

  let inputDir: string | undefined;
  let outputDir: string | undefined;

  if (preset === "test") {
    const rawInputDir = await text({
      message: "Input path",
      initialValue: "input.txt",
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (isCancel(rawInputDir)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    inputDir = assertPromptString(rawInputDir, "input path");

    const rawOutputDir = await text({
      message: "Output path",
      initialValue: "output.txt",
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (isCancel(rawOutputDir)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    outputDir = assertPromptString(rawOutputDir, "output path");
  }

  return [
    "init",
    ...(jsonOutput ? ["--json"] : []),
    selectedLanguage,
    `--preset=${preset}`,
    ...(force ? ["--force"] : []),
    ...(contest ? ["--contest"] : []),
    ...(vscode ? ["--vscode"] : []),
    ...(gitignore ? ["--gitignore"] : []),
    ...(inputDir ? [`--input-dir=${inputDir}`] : []),
    ...(outputDir ? [`--output-dir=${outputDir}`] : []),
    `--entry=${selectedEntryFile}`,
    ...(targetPath ? [targetPath] : []),
  ];
}

async function promptForInteractiveArgs(cwd: string): Promise<string[] | null> {
  const { confirm, intro, isCancel, log, outro, select, text } =
    await loadPrompts();

  intro(`exvex  v${pkg.version}`);
  log.message(pkg.description);

  const mode = await select({
    message: "Mode",
    options: [
      { value: "run", label: "Run a file", hint: "exvex <entry>" },
      {
        value: "test",
        label: "Judge against sample cases",
        hint: "exvex test [entry]",
      },
      {
        value: "stress",
        label: "Stress test against brute-force",
        hint: "exvex stress <solution> <brute> <generator>",
      },
      {
        value: "init",
        label: "Initialize workspace",
        hint: "exvex init",
      },
      {
        value: "fetch",
        label: "Fetch a problem from your browser",
        hint: "exvex fetch",
      },
      {
        value: "watch",
        label: "Test again whenever a file changes",
        hint: "exvex watch",
      },
      {
        value: "setup",
        label: "Install languages",
        hint: "exvex setup",
      },
      { value: "help", label: "Show help" },
      { value: "exit", label: "Exit" },
    ],
  });

  if (isCancel(mode) || mode === "exit") {
    outro(CANCEL_MESSAGE);
    return null;
  }

  if (mode === "help") {
    return [];
  }

  if (mode === "init") {
    return await promptForInitCommandArgs();
  }

  if (mode === "fetch" || mode === "watch" || mode === "setup") {
    return [mode];
  }

  const validateInteger =
    (min: number) =>
    (val: string | undefined): string | undefined => {
      if (!val) return undefined;
      if (!/^\d+$/.test(val)) return "Must be a whole number.";
      if (Number(val) < min) return `Must be at least ${min}.`;
      return undefined;
    };

  const statOf = (p: string) => {
    try {
      return statSync(resolve(cwd, p));
    } catch {
      return null;
    }
  };

  const validateRequiredFile = (v: string | undefined): string | undefined => {
    if (!v) return "Required.";
    const s = statOf(v);
    if (!s) return `File not found: "${v}"`;
    if (!s.isFile()) return `Not a file: "${v}"`;
    return undefined;
  };

  const validateOptionalFile = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    const s = statOf(v);
    if (!s) return `File not found: "${v}"`;
    if (!s.isFile()) return `Not a file: "${v}"`;
    return undefined;
  };

  const validateOptionalSamplePath = (
    v: string | undefined,
  ): string | undefined => {
    if (!v) return undefined;
    const s = statOf(v);
    if (!s) return `Path not found: "${v}"`;
    if (!s.isDirectory() && !s.isFile()) {
      return `Not a file or directory: "${v}"`;
    }
    return undefined;
  };

  const jsonOutput = await confirm({
    message: "Emit JSON output?",
    initialValue: false,
  });
  if (isCancel(jsonOutput)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  if (mode === "stress") {
    const solution = await text({
      message: "Solution file",
      validate: validateRequiredFile,
    });
    if (isCancel(solution)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const brute = await text({
      message: "Brute-force file",
      validate: validateRequiredFile,
    });
    if (isCancel(brute)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const generator = await text({
      message: "Generator file",
      validate: validateRequiredFile,
    });
    if (isCancel(generator)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const iterations = await text({
      message: "Iterations",
      placeholder: "blank for default",
      validate: validateInteger(1),
    });
    if (isCancel(iterations)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const timeout = await text({
      message: "Timeout in ms",
      placeholder: "blank for default",
      validate: validateInteger(0),
    });
    if (isCancel(timeout)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const noCache = await confirm({
      message: "Disable compile cache?",
      initialValue: false,
    });
    if (isCancel(noCache)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    return [
      "stress",
      ...(jsonOutput ? ["--json"] : []),
      ...(iterations ? [`--iterations=${iterations}`] : []),
      ...(timeout ? [`--timeout=${timeout}`] : []),
      ...(noCache ? ["--no-cache"] : []),
      "--",
      solution,
      brute,
      generator,
    ];
  }

  if (mode === "test") {
    const entry = await text({
      message: "Entry file",
      placeholder: "blank for auto-detect",
      validate: validateOptionalFile,
    });
    if (isCancel(entry)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const inputDir = await text({
      message: "Input path",
      placeholder: "blank for default",
      validate: validateOptionalSamplePath,
    });
    if (isCancel(inputDir)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const outputDir = await text({
      message: "Output path",
      placeholder: "blank for default",
      validate: validateOptionalSamplePath,
    });
    if (isCancel(outputDir)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const timeout = await text({
      message: "Timeout in ms",
      placeholder: "blank for default",
      validate: validateInteger(0),
    });
    if (isCancel(timeout)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    const noCache = await confirm({
      message: "Disable compile cache?",
      initialValue: false,
    });
    if (isCancel(noCache)) {
      outro(CANCEL_MESSAGE);
      return null;
    }

    return [
      "test",
      ...(jsonOutput ? ["--json"] : []),
      ...(inputDir ? [`--input-dir=${inputDir}`] : []),
      ...(outputDir ? [`--output-dir=${outputDir}`] : []),
      ...(timeout ? [`--timeout=${timeout}`] : []),
      ...(noCache ? ["--no-cache"] : []),
      ...(entry ? ["--", entry] : []),
    ];
  }

  const entry = await text({
    message: "Entry file",
    validate: validateRequiredFile,
  });
  if (isCancel(entry)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const inputFile = await text({
    message: "Input file",
    placeholder: "blank to use stdin",
    validate: validateOptionalFile,
  });
  if (isCancel(inputFile)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const timeout = await text({
    message: "Timeout in ms",
    placeholder: "blank for default",
    validate: validateInteger(0),
  });
  if (isCancel(timeout)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  const noCache = await confirm({
    message: "Disable compile cache?",
    initialValue: false,
  });
  if (isCancel(noCache)) {
    outro(CANCEL_MESSAGE);
    return null;
  }

  return [
    ...(jsonOutput ? ["--json"] : []),
    ...(inputFile ? [`--input=${inputFile}`] : []),
    ...(timeout ? [`--timeout=${timeout}`] : []),
    ...(noCache ? ["--no-cache"] : []),
    "--",
    entry,
  ];
}

function parseIntegerOption(
  optionName: string,
  value: string,
  { min = 0 }: { min?: number } = {},
) {
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`${optionName} must be an integer.`);
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${optionName} must be a safe integer.`);
  }

  if (parsed < min) {
    throw new Error(`${optionName} must be at least ${min}.`);
  }

  return parsed;
}

function parseOptionValue(
  args: string[],
  index: number,
  optionName: string,
  {
    allowDashPrefixed = false,
    reservedOptions = [],
  }: { allowDashPrefixed?: boolean; reservedOptions?: string[] } = {},
) {
  const arg = args[index]!;
  const inlinePrefix = `${optionName}=`;

  if (arg === optionName) {
    const nextValue = args[index + 1];

    if (
      !nextValue ||
      nextValue === "--" ||
      (!allowDashPrefixed && nextValue.startsWith("-")) ||
      (allowDashPrefixed && reservedOptions.includes(nextValue))
    ) {
      throw new Error(`${optionName} must not be empty.`);
    }

    return {
      value: nextValue,
      nextIndex: index + 1,
    };
  }

  if (arg.startsWith(inlinePrefix)) {
    const value = arg.slice(inlinePrefix.length);

    if (!value) {
      throw new Error(`${optionName} must not be empty.`);
    }

    return {
      value,
      nextIndex: index,
    };
  }

  return null;
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function colorize(
  value: string,
  color: "green" | "red" | "yellow" | "cyan",
  enabled: boolean,
) {
  if (!enabled) {
    return value;
  }

  const colors = {
    green: "\u001b[32m",
    red: "\u001b[31m",
    yellow: "\u001b[33m",
    cyan: "\u001b[36m",
  } as const;

  return `${colors[color]}${value}\u001b[0m`;
}

function parseRunArgs(args: string[]): ParsedCliArgs {
  let entryFile: string | undefined;
  let inputFile: string | undefined;
  let timeoutMs: number | undefined;
  let useCache = true;
  let json = false;
  let install = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === "--") {
      const remaining = args.slice(index + 1);

      if (!entryFile) {
        if (remaining.length === 0) {
          throw new Error("An entry file is required.");
        }

        entryFile = remaining[0];

        if (remaining.length > 1) {
          throw new Error(`Unexpected argument: ${remaining[1]}`);
        }
      } else if (remaining.length > 0) {
        throw new Error(`Unexpected argument: ${remaining[0]}`);
      }

      break;
    }

    if (arg === "--no-cache") {
      useCache = false;
      continue;
    }

    if (arg === "--install") {
      install = true;
      continue;
    }

    if (arg === "--json") {
      json = true;
      continue;
    }

    const inputOption = parseOptionValue(args, index, "--input", {
      allowDashPrefixed: true,
      reservedOptions: ["--input", "--timeout", "--json", "--no-cache", "--"],
    });
    if (inputOption) {
      inputFile = inputOption.value;
      index = inputOption.nextIndex;
      continue;
    }

    const timeoutOption = parseOptionValue(args, index, "--timeout", {
      allowDashPrefixed: true,
      reservedOptions: ["--input", "--timeout", "--json", "--no-cache", "--"],
    });
    if (timeoutOption) {
      timeoutMs = parseIntegerOption("--timeout", timeoutOption.value);
      index = timeoutOption.nextIndex;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!entryFile) {
      entryFile = arg;
      continue;
    }

    throw new Error(`Unexpected argument: ${arg}`);
  }

  if (!entryFile) {
    throw new Error("An entry file is required.");
  }

  return {
    help: false,
    command: "run",
    entryFile,
    inputFile,
    timeoutMs,
    useCache,
    ...(install ? { install: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parseTestArgs(args: string[]): ParsedCliArgs {
  let entryFile: string | undefined;
  let inputDir: string | undefined;
  let outputDir: string | undefined;
  let timeoutMs: number | undefined;
  let jobs: number | undefined;
  let useCache = true;
  let json = false;
  let install = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === "--") {
      const remaining = args.slice(index + 1);
      const hadEntryBefore = Boolean(entryFile);

      if (!entryFile && remaining.length > 0) {
        entryFile = remaining[0];
      }

      if (hadEntryBefore ? remaining.length > 0 : remaining.length > 1) {
        throw new Error(
          `Unexpected argument: ${hadEntryBefore ? remaining[0] : remaining[1]}`,
        );
      }

      break;
    }

    if (arg === "--no-cache") {
      useCache = false;
      continue;
    }

    if (arg === "--install") {
      install = true;
      continue;
    }

    if (arg === "--json") {
      json = true;
      continue;
    }

    const inputDirOption = parseOptionValue(args, index, "--input-dir", {
      allowDashPrefixed: true,
      reservedOptions: [
        "--input-dir",
        "--output-dir",
        "--timeout",
        "--jobs",
        "--json",
        "--no-cache",
        "--",
      ],
    });
    if (inputDirOption) {
      inputDir = inputDirOption.value;
      index = inputDirOption.nextIndex;
      continue;
    }

    const outputDirOption = parseOptionValue(args, index, "--output-dir", {
      allowDashPrefixed: true,
      reservedOptions: [
        "--input-dir",
        "--output-dir",
        "--timeout",
        "--jobs",
        "--json",
        "--no-cache",
        "--",
      ],
    });
    if (outputDirOption) {
      outputDir = outputDirOption.value;
      index = outputDirOption.nextIndex;
      continue;
    }

    const timeoutOption = parseOptionValue(args, index, "--timeout", {
      allowDashPrefixed: true,
      reservedOptions: [
        "--input-dir",
        "--output-dir",
        "--timeout",
        "--jobs",
        "--json",
        "--no-cache",
        "--",
      ],
    });
    if (timeoutOption) {
      timeoutMs = parseIntegerOption("--timeout", timeoutOption.value);
      index = timeoutOption.nextIndex;
      continue;
    }

    const jobsOption = parseOptionValue(args, index, "--jobs");
    if (jobsOption) {
      jobs = parseIntegerOption("--jobs", jobsOption.value, { min: 1 });
      index = jobsOption.nextIndex;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!entryFile) {
      entryFile = arg;
      continue;
    }

    throw new Error(`Unexpected argument: ${arg}`);
  }

  return {
    help: false,
    command: "test",
    entryFile,
    inputDir,
    outputDir,
    timeoutMs,
    ...(jobs === undefined ? {} : { jobs }),
    useCache,
    ...(install ? { install: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parseStressArgs(args: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  let iterations: number | undefined;
  let timeoutMs: number | undefined;
  let jobs: number | undefined;
  let useCache = true;
  let json = false;
  let install = false;
  let recipe: string | undefined;
  let findSmallest = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg === "--no-cache") {
      useCache = false;
      continue;
    }

    if (arg === "--smallest") {
      findSmallest = true;
      continue;
    }

    const recipeOption = parseOptionValue(args, index, "--gen");
    if (recipeOption) {
      recipe = recipeOption.value;
      index = recipeOption.nextIndex;
      continue;
    }

    if (arg === "--install") {
      install = true;
      continue;
    }

    if (arg === "--json") {
      json = true;
      continue;
    }

    const iterationsOption = parseOptionValue(args, index, "--iterations", {
      allowDashPrefixed: true,
      reservedOptions: [
        "--iterations",
        "--timeout",
        "--jobs",
        "--json",
        "--no-cache",
        "--",
      ],
    });
    if (iterationsOption) {
      iterations = parseIntegerOption("--iterations", iterationsOption.value, {
        min: 1,
      });
      index = iterationsOption.nextIndex;
      continue;
    }

    const timeoutOption = parseOptionValue(args, index, "--timeout", {
      allowDashPrefixed: true,
      reservedOptions: [
        "--iterations",
        "--timeout",
        "--jobs",
        "--json",
        "--no-cache",
        "--",
      ],
    });
    if (timeoutOption) {
      timeoutMs = parseIntegerOption("--timeout", timeoutOption.value);
      index = timeoutOption.nextIndex;
      continue;
    }

    const jobsOption = parseOptionValue(args, index, "--jobs");
    if (jobsOption) {
      jobs = parseIntegerOption("--jobs", jobsOption.value, { min: 1 });
      index = jobsOption.nextIndex;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    positionals.push(arg);
  }

  if (recipe !== undefined && positionals.length !== 2) {
    throw new Error(
      "With --gen, stress mode requires exactly two files: <solution> <brute>.",
    );
  }

  if (recipe === undefined && positionals.length !== 3) {
    throw new Error(
      "Stress mode requires exactly three files: <solution> <brute> <generator>.",
    );
  }

  return {
    help: false,
    command: "stress",
    solutionFile: positionals[0]!,
    bruteFile: positionals[1]!,
    ...(recipe === undefined ? { generatorFile: positionals[2] } : { recipe }),
    ...(findSmallest ? { findSmallest: true } : {}),
    iterations,
    timeoutMs,
    ...(jobs === undefined ? {} : { jobs }),
    useCache,
    ...(install ? { install: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parsePresetValue(value: string): InitPreset {
  if (value === "run" || value === "test" || value === "stress") {
    return value;
  }

  throw new Error(`Invalid init preset: "${value}".`);
}

function parseInitLanguage(value: string): InitLanguage {
  if (INIT_LANGUAGES.includes(value as InitLanguage)) {
    return value as InitLanguage;
  }

  throw new Error(`Unsupported init language: "${value}".`);
}

function looksLikeInitPath(value: string) {
  return (
    value.startsWith(".") ||
    value.startsWith("~") ||
    value.includes("/") ||
    value.includes("\\")
  );
}

const INIT_VALUE_RESERVED_OPTIONS = [
  "--entry",
  "--input-dir",
  "--output-dir",
  "--solution",
  "--brute",
  "--generator",
  "--preset",
  "--run",
  "--test",
  "--stress",
  "--contest",
  "--vscode",
  "--gitignore",
  "--json",
  "--yes",
  "--force",
  "--",
];

function parseInitArgs(args: string[]): ParsedCliArgs {
  let language: InitLanguage | undefined;
  let path: string | undefined;
  let preset: InitPreset | undefined;
  let force = false;
  let yes = false;
  let json = false;
  let contest = false;
  let vscode = false;
  let gitignore = false;
  let inputDir: string | undefined;
  let outputDir: string | undefined;
  let entryFile: string | undefined;
  let solutionFile: string | undefined;
  let bruteFile: string | undefined;
  let generatorFile: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === "--") {
      const remaining = args.slice(index + 1);

      if (remaining.length > 1) {
        throw new Error(`Unexpected argument: ${remaining[1]}`);
      }

      if (remaining.length === 1) {
        if (!language) {
          if (looksLikeInitPath(remaining[0]!)) {
            path = remaining[0]!;
            break;
          }

          language = parseInitLanguage(remaining[0]!);
          break;
        }

        if (path) {
          throw new Error(`Unexpected argument: ${remaining[0]}`);
        }

        path = remaining[0]!;
      }

      break;
    }

    if (arg === "--force") {
      force = true;
      continue;
    }

    if (arg === "--yes") {
      yes = true;
      continue;
    }

    if (arg === "--json") {
      json = true;
      continue;
    }

    if (arg === "--contest") {
      contest = true;
      continue;
    }

    if (arg === "--vscode") {
      vscode = true;
      continue;
    }

    if (arg === "--gitignore") {
      gitignore = true;
      continue;
    }

    if (arg === "--run") {
      preset = "run";
      continue;
    }

    if (arg === "--test") {
      preset = "test";
      continue;
    }

    if (arg === "--stress") {
      preset = "stress";
      continue;
    }

    const presetOption = parseOptionValue(args, index, "--preset");
    if (presetOption) {
      preset = parsePresetValue(presetOption.value);
      index = presetOption.nextIndex;
      continue;
    }

    const entryOption = parseOptionValue(args, index, "--entry", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (entryOption) {
      entryFile = entryOption.value;
      index = entryOption.nextIndex;
      continue;
    }

    const inputDirOption = parseOptionValue(args, index, "--input-dir", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (inputDirOption) {
      inputDir = inputDirOption.value;
      index = inputDirOption.nextIndex;
      continue;
    }

    const outputDirOption = parseOptionValue(args, index, "--output-dir", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (outputDirOption) {
      outputDir = outputDirOption.value;
      index = outputDirOption.nextIndex;
      continue;
    }

    const solutionOption = parseOptionValue(args, index, "--solution", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (solutionOption) {
      solutionFile = solutionOption.value;
      index = solutionOption.nextIndex;
      continue;
    }

    const bruteOption = parseOptionValue(args, index, "--brute", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (bruteOption) {
      bruteFile = bruteOption.value;
      index = bruteOption.nextIndex;
      continue;
    }

    const generatorOption = parseOptionValue(args, index, "--generator", {
      allowDashPrefixed: true,
      reservedOptions: INIT_VALUE_RESERVED_OPTIONS,
    });
    if (generatorOption) {
      generatorFile = generatorOption.value;
      index = generatorOption.nextIndex;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!language) {
      if (looksLikeInitPath(arg)) {
        path = arg;
        continue;
      }

      language = parseInitLanguage(arg);
      continue;
    }

    if (!path) {
      path = arg;
      continue;
    }

    throw new Error(`Unexpected argument: ${arg}`);
  }

  const resolvedPreset = preset;

  if (resolvedPreset === "stress" && entryFile) {
    throw new Error("--entry cannot be used with stress init.");
  }

  if (resolvedPreset === "stress" && (inputDir || outputDir)) {
    throw new Error(
      "--input-dir and --output-dir cannot be used with stress init.",
    );
  }

  if (resolvedPreset === "run" && (inputDir || outputDir)) {
    throw new Error("--input-dir and --output-dir require --preset=test.");
  }

  if (
    resolvedPreset !== "stress" &&
    (solutionFile || bruteFile || generatorFile)
  ) {
    throw new Error(
      "--solution, --brute, and --generator require --preset=stress.",
    );
  }

  if (
    resolvedPreset === "stress" &&
    [solutionFile, bruteFile, generatorFile].some(
      (value) => value === undefined,
    ) &&
    [solutionFile, bruteFile, generatorFile].some(
      (value) => value !== undefined,
    )
  ) {
    throw new Error(
      "Stress init requires --solution, --brute, and --generator together when any of them is provided.",
    );
  }

  return {
    help: false,
    command: "init",
    language,
    path,
    preset: resolvedPreset,
    force,
    yes,
    contest,
    vscode,
    gitignore,
    ...(json ? { json: true } : {}),
    inputDir,
    outputDir,
    entryFile,
    solutionFile,
    bruteFile,
    generatorFile,
  };
}

export function getHelpText() {
  return `
Usage:
  exvex <entry> [--input=FILE] [--timeout=MS] [--no-cache]
  exvex test [entry] [--input-dir=DIR] [--output-dir=DIR] [--timeout=MS] [--jobs=N] [--no-cache]
  exvex watch [entry] [--timeout=MS] [--jobs=N]
  exvex stress <solution> <brute> <generator> [--iterations=N] [--timeout=MS] [--jobs=N] [--smallest] [--no-cache]
  exvex stress <solution> <brute> --gen=RECIPE
  exvex fetch [language] [--watch] [--port=N]
  exvex init [language] [path] [--preset=run|test|stress] [--contest] [--vscode] [--gitignore] [--yes] [--force] [--json]
  exvex setup [language...] [--all] [--yes] [--no-path] [--remove]
  exvex doctor
  exvex --version
  exvex --help

Commands:
  <entry>          Run a supported source file directly
  test             Run sample tests from input/output paths
  watch            Run the sample tests again whenever a file changes
  stress           Compare a solution against a brute-force implementation
  fetch            Save problems sent by the Competitive Companion browser extension
  init             Scaffold a ready-to-use workspace in current dir or target path
  setup            Install missing languages and add them to your PATH
  doctor           Show which languages are ready

Options:
  --input=FILE     Feed input from a file in run mode (also: --input FILE)
  --input-dir=DIR  Input path for judge mode (also: --input-dir DIR)
  --output-dir=DIR Output path for judge mode (also: --output-dir DIR)
  --iterations=N   Number of stress iterations (default: 100; also: --iterations N)
  --gen=RECIPE     Describe stress inputs instead of writing a generator, such as "n=1..8; list(n, 1..100)" or a .gen file
  --smallest       Keep looking for a shorter failing input (always on with --gen)
  --jobs=N         Programs to run at once in test and stress mode (default: half of the CPU cores)
  --install        Install a missing language without asking
  --preset=NAME    Init preset: run, test, or stress
  --json           Print machine-readable JSON summaries for run, test, stress, init, setup, or doctor
  --timeout=MS     Override execution timeout in milliseconds; use 0 to disable timeout
  [path]           Target directory for init; defaults to current directory
  --entry=FILE     Entry filename for init run/test presets
  --input-dir=DIR  Input path for judge mode and init test preset
  --output-dir=DIR Output path for judge mode and init test preset
  --solution=FILE  Solution filename for init stress preset
  --brute=FILE     Brute filename for init stress preset
  --generator=FILE Generator filename for init stress preset
  --contest        Init a/, b/, c/ problem folders instead of one workspace
  --vscode         Generate .vscode/tasks.json for scaffolded workflow
  --gitignore      Append .exvex/ to .gitignore during init
  --yes            Accept init defaults, or install languages, without prompting
  --all            Install every missing language
  --no-path        Leave your PATH alone during setup
  --remove         Remove languages that exvex installed
  --watch          Start watching the problem as soon as it is fetched
  --port=N         Port for problems from the browser
  --               Stop option parsing; treat following args as positional values
  --no-cache       Disable compile cache for this invocation (.exvex/cache by default)
  --force          Overwrite init scaffold files if they already exist
  --version, -v    Print CLI version
  --help, -h       Show this help

Supported extensions:
  .c, .cpp, .py, .java, .js, .go, .rs, .kt, .php, .rb

Configuration:
  exvex reads exvex.config.json from current working directory when present.
  Default judge paths: input.txt and output.txt. Also supports input/ and output/ directories.
  Languages installed by exvex live in ~/.exvex, or in EXVEX_HOME when it is set.
`.trim();
}

function emitJson(logger: CliLogger, payload: unknown) {
  logger.log(JSON.stringify(payload, null, 2));
}

function getJsonErrorCode(message: string) {
  const normalizedMessage = message.toLowerCase();

  if (message.startsWith("Compilation (")) {
    return "CLI_ERROR";
  }

  if (
    message.includes("Unknown option:") ||
    message.includes("Unexpected argument:") ||
    message.includes("must not be empty") ||
    message.includes("must be an integer") ||
    message.includes("must be a safe integer") ||
    message.includes("must be at least") ||
    message.includes("requires exactly three files") ||
    message.includes("requires exactly two files") ||
    message.startsWith("Invalid input recipe:") ||
    message.includes("must be at most") ||
    message.includes("An entry file is required.") ||
    message.includes("Unsupported init language:") ||
    message.includes("Invalid init preset:") ||
    message.includes("must be relative to current directory.") ||
    message.includes("must stay inside current directory.") ||
    message.includes('must end with "') ||
    message.includes("must use a valid Java class name before") ||
    message.includes("must both be .txt files or both be directories.") ||
    normalizedMessage.includes("stress init") ||
    normalizedMessage.includes("require --preset=stress") ||
    normalizedMessage.includes("require --preset=test") ||
    normalizedMessage.includes("cannot be used with stress init")
  ) {
    return "ARG_PARSE_ERROR";
  }

  if (message.includes("Required command not found")) {
    return "COMMAND_NOT_FOUND";
  }

  if (
    message.includes(CONFIG_FILENAME) ||
    message.startsWith("Invalid config:")
  ) {
    return "CONFIG_ERROR";
  }

  return "CLI_ERROR";
}

function wantsJsonOutput(args: string[]) {
  const endOfOptionsIndex = args.indexOf("--");
  const argsForJsonCheck =
    endOfOptionsIndex >= 0 ? args.slice(0, endOfOptionsIndex) : args;
  return hasStandaloneTopLevelFlag(argsForJsonCheck, ["--json"]);
}

function isVersionArgs(parsed: ParsedCliArgs): parsed is ParsedCliVersionArgs {
  return "version" in parsed && parsed.version === true;
}

function isCommandArgs(parsed: ParsedCliArgs): parsed is ParsedCliCommandArgs {
  return "command" in parsed;
}

const SPACE_SEPARATED_VALUE_OPTIONS = new Set([
  "--input",
  "--timeout",
  "--input-dir",
  "--output-dir",
  "--iterations",
  "--jobs",
  "--gen",
  "--port",
  "--preset",
  "--entry",
  "--solution",
  "--brute",
  "--generator",
]);

function hasStandaloneTopLevelFlag(args: string[], flags: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (!flags.includes(arg)) {
      continue;
    }

    const previousArg = args[index - 1];
    if (previousArg && SPACE_SEPARATED_VALUE_OPTIONS.has(previousArg)) {
      continue;
    }

    return true;
  }

  return false;
}

export function parseCliArgs(args: string[]): ParsedCliArgs {
  if (args.length === 0) {
    return { help: true };
  }

  const endOfOptionsIndex = args.indexOf("--");
  const argsForFlagCheck =
    endOfOptionsIndex >= 0 ? args.slice(0, endOfOptionsIndex) : args;
  if (hasStandaloneTopLevelFlag(argsForFlagCheck, ["--help", "-h"])) {
    return { help: true };
  }
  if (hasStandaloneTopLevelFlag(argsForFlagCheck, ["--version", "-v"])) {
    return { help: false, version: true };
  }

  const [command, ...rest] = args;

  if (command === "test") {
    return parseTestArgs(rest);
  }

  if (command === "stress") {
    return parseStressArgs(rest);
  }

  if (command === "init") {
    return parseInitArgs(rest);
  }

  return parseRunArgs(args);
}

function getLastLines(text: string) {
  return text
    .trimEnd()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-MAX_SHOWN_ERROR_LINES);
}

function logJudgeSummary(
  summary: JudgeSummary,
  logger: CliLogger,
  isTty: boolean,
) {
  logger.log(
    `Testing ${basename(summary.entryFile)} against ${summary.total} case${
      summary.total === 1 ? "" : "s"
    }.`,
  );

  for (const result of summary.cases) {
    logger.log(
      `${colorize(result.passed ? "PASS" : "FAIL", result.passed ? "green" : "red", isTty)} ${result.name} (${formatDurationMs(result.durationMs)})`,
    );

    if (!result.passed && result.diff) {
      logger.log(`  ${result.diff}`);
    }

    if (!result.passed && result.runResult.exitCode !== 0) {
      getLastLines(result.runResult.stderr).forEach((line) =>
        logger.log(`    ${line}`),
      );
    }
  }

  logger.log(
    `Summary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`,
  );
}

function logStressSummary(
  summary: StressSummary,
  logger: CliLogger,
  isTty: boolean,
  cwd: string,
) {
  if (summary.success) {
    logger.log(
      `${colorize("PASS", "green", isTty)} ${summary.completedIterations}/${summary.totalIterations} iteration(s) completed without mismatches.`,
    );
    return;
  }

  logger.log(
    `${colorize("FAIL", "red", isTty)} Stress test stopped at iteration ${summary.failingIteration}.`,
  );

  if (summary.message) {
    logger.log(`  ${summary.message}`);
  }

  logFailingInput(summary, logger);

  if (summary.artifactDir) {
    logger.log(
      `  Artifacts: ${relative(cwd, summary.artifactDir) || summary.artifactDir}`,
    );
  }
}

function logFailingInput(
  { failingInput = "", comparedFailures = 1 }: StressSummary,
  logger: CliLogger,
) {
  const input = failingInput.trimEnd();
  const lines = input.split("\n");

  if (
    input === "" ||
    input.length > MAX_SHOWN_INPUT_LENGTH ||
    lines.length > MAX_SHOWN_INPUT_LINES
  ) {
    return;
  }

  logger.log(
    comparedFailures > 1
      ? `  Smallest of ${comparedFailures} failing inputs:`
      : "  Failing input:",
  );
  lines.forEach((line) => logger.log(`    ${line}`));
}

function logRunFailure(
  result: Awaited<ReturnType<typeof runFile>>,
  logger: CliLogger,
  isTty: boolean,
) {
  if (result.timedOut) {
    logger.error(
      colorize(`Timed out after ${result.timeoutMs}ms.`, "red", isTty),
    );
    return;
  }

  logger.error(
    colorize(
      `Process failed: ${describeExitCode(result.exitCode, result.signal)}.`,
      "red",
      isTty,
    ),
  );
}

function logInitSummary(
  summary: InitSummary,
  logger: CliLogger,
  targetPath?: string,
) {
  const heading =
    summary.overwrittenPaths.length > 0
      ? "Created/updated files:"
      : "Created files:";
  logger.log(heading);

  for (const path of summary.createdPaths) {
    logger.log(`  ${path}`);
  }

  for (const path of summary.overwrittenPaths) {
    logger.log(`  ${path}`);
  }

  logger.log("");
  logger.log("Next:");
  if (targetPath) {
    logger.log(`  cd ${formatArg(targetPath)}`);
  }
  logger.log(`  ${summary.nextCommand}`);
}

async function runToolCommand(
  [command, ...args]: string[],
  dependencies: CliDependencies,
  canPrompt: boolean,
): Promise<number | undefined> {
  if (hasStandaloneTopLevelFlag(args, ["--help", "-h"])) {
    return undefined;
  }

  if (command === "setup" || command === "doctor") {
    const { runDoctor, runSetup } = await import("./setup");
    return await (command === "setup" ? runSetup : runDoctor)(args, {
      dependencies,
      canPrompt,
      loadPrompts,
    });
  }

  if (command === "watch" || command === "fetch") {
    const { runFetch, runWatch } = await import("./live");
    return await (command === "watch" ? runWatch : runFetch)(args, {
      dependencies,
      logSummary: (summary) =>
        logJudgeSummary(summary, dependencies.logger, dependencies.isTty),
      withLanguages: (run) =>
        withMissingLanguages(run, { dependencies, canPrompt }),
    });
  }

  return undefined;
}

async function withMissingLanguages<Result>(
  run: () => Promise<Result>,
  {
    dependencies,
    canPrompt,
    isConfirmed = false,
    isJson = false,
  }: {
    dependencies: CliDependencies;
    canPrompt: boolean;
    isConfirmed?: boolean;
    isJson?: boolean;
  },
): Promise<Result> {
  for (let round = 1; ; round += 1) {
    try {
      return await run();
    } catch (error) {
      const canInstall = isConfirmed || (canPrompt && !isJson);

      if (
        !(error instanceof MissingToolError) ||
        !canInstall ||
        round > MAX_INSTALL_ROUNDS
      ) {
        throw error;
      }

      const { offerMissingLanguage } = await import("./setup");
      const isInstalled = await offerMissingLanguage(
        error.language,
        isConfirmed,
        {
          dependencies: isJson
            ? { ...dependencies, isTty: false, logger: silentLogger }
            : dependencies,
          canPrompt,
          loadPrompts,
        },
      );

      if (!isInstalled) {
        throw error;
      }
    }
  }
}

const silentLogger: CliLogger = {
  log: () => undefined,
  error: () => undefined,
};

export async function runCli(
  args: string[],
  dependencies: CliDependencies = defaultCliDependencies,
) {
  const { logger } = dependencies;
  const canPrompt = dependencies.canPrompt ?? dependencies.isTty;
  let parsedArgs: string[] | undefined;

  try {
    if (args.length === 0 && canPrompt) {
      const interactiveArgs = await (dependencies.promptForArgs
        ? dependencies.promptForArgs()
        : promptForInteractiveArgs(dependencies.cwd()));

      if (interactiveArgs === null) {
        return 0;
      }

      parsedArgs = interactiveArgs;
    }

    if (
      (parsedArgs ?? args).length === 1 &&
      (parsedArgs ?? args)[0] === "init" &&
      canPrompt
    ) {
      const initArgs = await (dependencies.promptForInitArgs
        ? dependencies.promptForInitArgs()
        : promptForInitCommandArgs());

      if (initArgs === null) {
        return 0;
      }

      parsedArgs = initArgs;
    }

    const toolExitCode = await runToolCommand(
      parsedArgs ?? args,
      dependencies,
      canPrompt,
    );

    if (toolExitCode !== undefined) {
      return toolExitCode;
    }

    const parsed = parseCliArgs(parsedArgs ?? args);

    if (parsed.help) {
      logger.log(getHelpText());
      return 0;
    }

    if (isVersionArgs(parsed)) {
      logger.log(pkg.version);
      return 0;
    }

    if (!isCommandArgs(parsed)) {
      throw new Error("Internal CLI parse error: expected command arguments.");
    }

    if (parsed.command === "run") {
      const jsonMode = parsed.json === true;
      const runRequest: RunRequest = {
        entryFile: parsed.entryFile,
        cwd: dependencies.cwd(),
        inputFile: parsed.inputFile,
        timeoutMs: parsed.timeoutMs,
        useCache: parsed.useCache,
        stdin: parsed.inputFile ? null : dependencies.stdin,
        stdout: jsonMode ? null : dependencies.stdout,
        stderr: jsonMode ? null : dependencies.stderr,
      };
      const result = await withMissingLanguages(
        () => dependencies.runFile(runRequest),
        {
          dependencies,
          canPrompt,
          isConfirmed: parsed.install,
          isJson: jsonMode,
        },
      );

      if (jsonMode) {
        emitJson(logger, result);
      }

      if (result.timedOut || result.exitCode !== 0) {
        if (!jsonMode) {
          logRunFailure(result, logger, dependencies.isTty);
        }
        return 1;
      }

      return 0;
    }

    if (parsed.command === "test") {
      const jsonMode = parsed.json === true;
      const summary = await withMissingLanguages(
        () =>
          dependencies.runJudge({
            entryFile: parsed.entryFile,
            cwd: dependencies.cwd(),
            inputDir: parsed.inputDir,
            outputDir: parsed.outputDir,
            timeoutMs: parsed.timeoutMs,
            jobs: parsed.jobs,
            useCache: parsed.useCache,
          }),
        {
          dependencies,
          canPrompt,
          isConfirmed: parsed.install,
          isJson: jsonMode,
        },
      );

      if (jsonMode) {
        emitJson(logger, summary);
      } else {
        logJudgeSummary(summary, logger, dependencies.isTty);
      }
      return summary.failed === 0 ? 0 : 1;
    }

    if (parsed.command === "init") {
      const initCwd = parsed.path
        ? resolve(dependencies.cwd(), parsed.path)
        : dependencies.cwd();
      const summary = await dependencies.initProject({
        cwd: initCwd,
        language: parsed.language ?? "cpp",
        preset: parsed.preset ?? "test",
        force: parsed.force,
        contest: parsed.contest,
        vscode: parsed.vscode,
        gitignore: parsed.gitignore,
        inputDir: parsed.inputDir,
        outputDir: parsed.outputDir,
        entryFile: parsed.entryFile,
        solutionFile: parsed.solutionFile,
        bruteFile: parsed.bruteFile,
        generatorFile: parsed.generatorFile,
      });

      if (parsed.json) {
        emitJson(logger, summary);
      } else {
        logInitSummary(summary, logger, parsed.path);
      }
      return 0;
    }

    const jsonMode = parsed.json === true;
    const summary = await withMissingLanguages(
      () =>
        dependencies.runStress({
          solutionFile: parsed.solutionFile,
          bruteFile: parsed.bruteFile,
          generatorFile: parsed.generatorFile,
          recipe: parsed.recipe,
          findSmallest: parsed.findSmallest,
          cwd: dependencies.cwd(),
          iterations: parsed.iterations,
          timeoutMs: parsed.timeoutMs,
          jobs: parsed.jobs,
          useCache: parsed.useCache,
        }),
      {
        dependencies,
        canPrompt,
        isConfirmed: parsed.install,
        isJson: jsonMode,
      },
    );

    if (jsonMode) {
      emitJson(logger, summary);
    } else {
      logStressSummary(summary, logger, dependencies.isTty, dependencies.cwd());
    }
    return summary.success ? 0 : 1;
  } catch (error) {
    if (wantsJsonOutput(parsedArgs ?? args)) {
      emitJson(logger, {
        success: false,
        error: {
          code: getJsonErrorCode(getErrorMessage(error)),
          message: getErrorMessage(error),
        },
      });
    } else {
      logger.error(`Error: ${getErrorMessage(error)}`);
    }
    return 1;
  }
}

async function flushOutput(stream: Writable) {
  if (!stream.writable) {
    return;
  }

  await new Promise<void>((resolvePromise) => {
    stream.write("", () => resolvePromise());
  });
}

function exitWhenOutputCloses(stream: NodeJS.WriteStream) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      process.exit(0);
    }

    throw error;
  });
}

export async function main(
  args: string[] = process.argv.slice(2),
  dependencies: CliDependencies = defaultCliDependencies,
) {
  const exitCode = await runCli(args, dependencies);
  await Promise.all([
    flushOutput(dependencies.stdout),
    flushOutput(dependencies.stderr),
  ]);

  if (exitCode !== 0) {
    process.exit(exitCode);
  }

  if (dependencies.stdin === process.stdin) {
    process.stdin.destroy();
  }
}

export function isCliEntrypoint(
  argv: string[] = process.argv,
  moduleUrl: string = import.meta.url,
) {
  const entryPath = argv[1];

  if (!entryPath) {
    return false;
  }

  const normalizePathToHref = (path: string) => {
    try {
      return pathToFileURL(realpathSync(path)).href;
    } catch {
      return pathToFileURL(path).href;
    }
  };

  try {
    const modulePath = moduleUrl.startsWith("file:")
      ? fileURLToPath(moduleUrl)
      : moduleUrl;

    return normalizePathToHref(entryPath) === normalizePathToHref(modulePath);
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  exitWhenOutputCloses(process.stdout);
  exitWhenOutputCloses(process.stderr);
  void main();
}
