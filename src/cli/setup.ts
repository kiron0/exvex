import type { SupportedLanguage } from "../interface";
import { LANGUAGE_TOOLCHAINS, TOOLCHAINS } from "../toolchains/catalog";
import { getExvexHome } from "../toolchains/home";
import {
  getMissingToolchains,
  getToolStatus,
  installToolchain,
  removeToolchain,
  type InstallProgress,
} from "../toolchains/install";
import {
  addToPath,
  isOnPath,
  removeFromPath,
  writeShims,
  type PathResult,
} from "../toolchains/path";
import {
  getSystemInstallCommand,
  isSystemLanguage,
  runInTerminal,
} from "../toolchains/system";
import type { ToolchainId, ToolStatus } from "../toolchains/types";
import type { CliDependencies, PromptModule } from "./index";
import { INIT_LANGUAGES } from "./init";
import { parseOptions } from "./options";

const LANGUAGE_NAMES: Record<SupportedLanguage, string> = {
  c: "C",
  cpp: "C++",
  python: "Python",
  java: "Java",
  javascript: "JavaScript",
  go: "Go",
  rust: "Rust",
  kotlin: "Kotlin",
  php: "PHP",
  ruby: "Ruby",
};
const LANGUAGE_ALIASES: Record<string, SupportedLanguage> = {
  "c++": "cpp",
  js: "javascript",
  node: "javascript",
  py: "python",
  rs: "rust",
  kt: "kotlin",
  rb: "ruby",
};
const STEP_TEXT: Record<InstallProgress["step"], string> = {
  find: "Finding the latest version",
  download: "Downloading",
  unpack: "Unpacking",
  prepare: "Getting ready for fast builds",
};
const PROGRESS_INTERVAL_MS = 100;
const MEGABYTE = 1024 * 1024;

export interface SetupContext {
  dependencies: CliDependencies;
  canPrompt: boolean;
  loadPrompts: () => Promise<PromptModule>;
}

interface SetupRequest {
  languages: SupportedLanguage[];
  isConfirmed: boolean;
  changesPath: boolean;
  isQuiet: boolean;
  skipsUnavailable?: boolean;
}

function parseLanguage(value: string): SupportedLanguage {
  const name = value.toLowerCase();
  const language = LANGUAGE_ALIASES[name] ?? name;

  if (!INIT_LANGUAGES.includes(language as SupportedLanguage)) {
    throw new Error(
      `Unsupported init language: ${value}. Use one of: ${INIT_LANGUAGES.join(", ")}.`,
    );
  }

  return language as SupportedLanguage;
}

function formatMegabytes(bytes: number) {
  return `${Math.max(1, Math.round(bytes / MEGABYTE))} MB`;
}

function createProgressWriter(
  { dependencies }: SetupContext,
  isQuiet: boolean,
) {
  const { stderr, isTty, logger } = dependencies;
  let lastText = "";
  let lastWrittenAt = 0;

  return {
    show({ label, step, version, receivedBytes, totalBytes }: InstallProgress) {
      const name = version ? `${label} ${version}` : label;
      const heading = `${STEP_TEXT[step]}: ${name}`;

      if (isQuiet) {
        return;
      }

      if (!isTty) {
        if (heading !== lastText) {
          lastText = heading;
          logger.log(heading);
        }
        return;
      }

      const now = performance.now();
      if (
        step === "download" &&
        receivedBytes !== totalBytes &&
        now - lastWrittenAt < PROGRESS_INTERVAL_MS
      ) {
        return;
      }

      lastWrittenAt = now;
      const amount =
        receivedBytes === undefined
          ? ""
          : totalBytes
            ? `  ${formatMegabytes(receivedBytes)} of ${formatMegabytes(totalBytes)}`
            : `  ${formatMegabytes(receivedBytes)}`;
      stderr.write(`\r\u001b[2K${heading}${amount}`);
    },
    clear() {
      if (isTty && !isQuiet) {
        stderr.write("\r\u001b[2K");
      }
    },
  };
}

async function getPlan(
  languages: SupportedLanguage[],
  skipsUnavailable = false,
) {
  const toolchains = new Set<ToolchainId>();
  const systemCommands: { language: SupportedLanguage; command: string[] }[] =
    [];

  for (const language of languages) {
    if ((await getToolStatus(language)).state !== "missing") {
      continue;
    }

    if (isSystemLanguage(language)) {
      const command = await getSystemInstallCommand(language);

      if (!command && skipsUnavailable) {
        continue;
      }

      if (!command) {
        throw new Error(
          process.platform === "darwin"
            ? `${LANGUAGE_NAMES[language]} is installed through Homebrew on a Mac. Install Homebrew from https://brew.sh, then try again.`
            : `No supported package manager was found. Install ${LANGUAGE_NAMES[language]} yourself, then try again.`,
        );
      }

      systemCommands.push({ language, command });
      continue;
    }

    (await getMissingToolchains(language)).forEach((id) => toolchains.add(id));
  }

  return { toolchains: [...toolchains], systemCommands };
}

async function confirmPlan(
  { toolchains, systemCommands }: Awaited<ReturnType<typeof getPlan>>,
  context: SetupContext,
) {
  const { dependencies, canPrompt, loadPrompts } = context;
  const lines = [
    ...toolchains.map(
      (id) => `  ${TOOLCHAINS[id].label}, from ${TOOLCHAINS[id].publisher}`,
    ),
    ...systemCommands.map(
      ({ language, command }) =>
        `  ${LANGUAGE_NAMES[language]}, with: ${command.join(" ")}`,
    ),
  ];
  dependencies.logger.log(
    [
      "This will install:",
      ...lines,
      ...(toolchains.length > 0
        ? [`Everything goes into ${getExvexHome()}. No admin rights needed.`]
        : []),
    ].join("\n"),
  );

  if (!canPrompt) {
    throw new Error(
      'Nothing was installed. Add "--yes" to install without a question.',
    );
  }

  const { confirm, isCancel } = await loadPrompts();
  const answer = await confirm({ message: "Install now?", initialValue: true });
  return !isCancel(answer) && answer;
}

async function choosePath(
  { isConfirmed, changesPath }: SetupRequest,
  { canPrompt, loadPrompts }: SetupContext,
  tools: string[],
) {
  if (!changesPath || tools.length === 0 || isOnPath()) {
    return false;
  }

  if (isConfirmed) {
    return true;
  }

  if (!canPrompt) {
    return false;
  }

  const { confirm, isCancel } = await loadPrompts();
  const answer = await confirm({
    message: `Use ${tools.join(", ")} in every terminal too? This changes your PATH.`,
    initialValue: true,
  });
  return !isCancel(answer) && answer;
}

export interface SetupResult {
  installed: { id: ToolchainId; version: string }[];
  statuses: ToolStatus[];
  path?: PathResult;
}

export async function installLanguages(
  request: SetupRequest,
  context: SetupContext,
): Promise<SetupResult | null> {
  const { languages, isConfirmed, isQuiet } = request;
  const plan = await getPlan(languages, request.skipsUnavailable);
  const result: SetupResult = { installed: [], statuses: [] };

  if (plan.toolchains.length + plan.systemCommands.length > 0) {
    if (!isConfirmed && !(await confirmPlan(plan, context))) {
      return null;
    }

    const progress = createProgressWriter(context, isQuiet);

    try {
      for (const id of plan.toolchains) {
        const { version } = await installToolchain(id, progress.show);
        result.installed.push({ id, version });
      }
    } finally {
      progress.clear();
    }

    for (const { language, command } of plan.systemCommands) {
      if ((await runInTerminal(command)) !== 0) {
        throw new Error(
          `${LANGUAGE_NAMES[language]} could not be installed. This command failed: ${command.join(" ")}`,
        );
      }
    }
  }

  const tools = await writeShims();

  if (await choosePath(request, context, tools)) {
    result.path = await addToPath();
  }

  result.statuses = await Promise.all(languages.map(getToolStatus));
  return result;
}

function logPathChange(
  { path }: SetupResult,
  { dependencies: { logger } }: SetupContext,
) {
  if (path?.state === "added") {
    logger.log(
      `Added to your PATH in ${path.location}. Open a new terminal to use the commands there.`,
    );
  }
}

function describeStatus({ language, state, commands, version }: ToolStatus) {
  const name = LANGUAGE_NAMES[language].padEnd(12);

  if (state === "missing") {
    return `${name}missing    npx exvex setup ${language}`;
  }

  return state === "exvex"
    ? `${name}ready      installed by exvex${version ? `, ${version}` : ""}`
    : `${name}ready      ${commands.join(", ")}`;
}

async function removeLanguages(
  languages: SupportedLanguage[],
  { dependencies: { logger } }: SetupContext,
) {
  const removed: string[] = [];

  for (const language of languages) {
    const id = LANGUAGE_TOOLCHAINS[language]?.at(-1);

    if (id && (await removeToolchain(id))) {
      removed.push(LANGUAGE_NAMES[language]);
    }
  }

  const tools = await writeShims();
  const path = tools.length === 0 ? await removeFromPath() : undefined;
  logger.log(
    removed.length > 0
      ? `Removed ${removed.join(", ")}.`
      : "exvex did not install any of these, so nothing was removed.",
  );

  if (path?.state === "removed") {
    logger.log(`Your PATH is back to how it was: ${path.location}`);
  }

  return 0;
}

async function chooseLanguages({ canPrompt, loadPrompts }: SetupContext) {
  const statuses = await Promise.all(INIT_LANGUAGES.map(getToolStatus));
  const missing = statuses.filter(({ state }) => state === "missing");

  if (missing.length === 0) {
    return [];
  }

  if (!canPrompt) {
    throw new Error(
      `Name a language, such as "npx exvex setup ${missing[0]!.language}". Missing here: ${missing.map(({ language }) => language).join(", ")}.`,
    );
  }

  const { isCancel, multiselect } = await loadPrompts();
  const chosen = await multiselect({
    message: "Which languages do you want?",
    options: missing.map(({ language }) => ({
      value: language,
      label: LANGUAGE_NAMES[language],
    })),
    required: false,
  });
  return isCancel(chosen) ? null : (chosen as SupportedLanguage[]);
}

export async function runSetup(args: string[], context: SetupContext) {
  const { logger } = context.dependencies;
  const { positionals, flags } = parseOptions(args, {
    flags: ["--all", "--yes", "--no-path", "--remove", "--json"],
  });
  const isJson = flags.has("--json");
  const named = positionals.map(parseLanguage);

  if (flags.has("--remove")) {
    if (named.length === 0) {
      throw new Error(
        'Name a language, such as "npx exvex setup go --remove".',
      );
    }
    return await removeLanguages(named, context);
  }

  const languages = flags.has("--all")
    ? INIT_LANGUAGES
    : named.length > 0
      ? named
      : await chooseLanguages(context);

  if (languages === null) {
    return 0;
  }

  if (languages.length === 0) {
    logger.log("Every language is ready.");
    return 0;
  }

  const result = await installLanguages(
    {
      languages,
      isConfirmed: flags.has("--yes"),
      changesPath: !flags.has("--no-path"),
      isQuiet: isJson,
      skipsUnavailable: flags.has("--all"),
    },
    isJson ? { ...context, canPrompt: false } : context,
  );

  if (!result) {
    logger.log("Nothing was installed.");
    return 0;
  }

  if (isJson) {
    logger.log(JSON.stringify(result, null, 2));
    return 0;
  }

  logger.log(result.statuses.map(describeStatus).join("\n"));

  logPathChange(result, context);
  return 0;
}

export async function runDoctor(args: string[], context: SetupContext) {
  const { logger } = context.dependencies;
  const { flags, positionals } = parseOptions(args, { flags: ["--json"] });

  if (positionals.length > 0) {
    throw new Error(`Unexpected argument: ${positionals[0]}`);
  }

  const statuses = await Promise.all(INIT_LANGUAGES.map(getToolStatus));

  if (flags.has("--json")) {
    logger.log(JSON.stringify(statuses, null, 2));
    return 0;
  }

  logger.log(statuses.map(describeStatus).join("\n"));
  return 0;
}

export async function offerMissingLanguage(
  language: SupportedLanguage,
  isConfirmed: boolean,
  context: SetupContext,
) {
  const result = await installLanguages(
    {
      languages: [language],
      isConfirmed,
      changesPath: !isConfirmed,
      isQuiet: false,
    },
    context,
  );

  if (result) {
    logPathChange(result, context);
  }

  return result !== null;
}
