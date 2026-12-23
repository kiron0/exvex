import { createHash } from "crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "path";
import {
  createBuildDirectory,
  discardBuildDirectory,
  markBuildAsUsed,
  saveBuild,
} from "./cache";
import { getDefaultJobs, mapInParallel } from "./parallel";
import {
  MAX_OUTPUT_BYTES,
  runProcess,
  trackTemporaryPath,
  untrackTemporaryPath,
  type ProcessRunResult,
} from "./process";
import { getCompilationSourceFiles, getSignatureSourceFiles } from "./sources";
import {
  findOnPath,
  MissingToolError,
  resolveTool,
} from "../toolchains/resolve";
import { getShimsDirectory } from "../toolchains/home";
import type { ToolCommand } from "../toolchains/types";
import { getCppSupport, isPrecompiledHeaderProblem } from "./cpp";
import { parseRecipe, type Recipe } from "./recipe";
import type {
  ExvexConfig,
  JudgeCase,
  JudgeCaseResult,
  JudgeSummary,
  ResolvedExvexConfig,
  RunRequest,
  RunResult,
  StressRequest,
  StressSummary,
  SupportedLanguage,
} from "../interface";
import {
  CONFIG_FILENAME,
  DEFAULT_STRESS_ITERATIONS,
  detectLanguageFromPath,
  formatDurationMs,
  isSameOutput,
  MAIN_FILE_NAMES,
  normalizeOutput,
  resolveConfig,
  sortCaseNames,
  splitCommand,
  SUPPORTED_SOURCE_EXTENSIONS,
  describeExitCode,
} from "../utils";

interface PreparedExecution {
  command: string[];
  artifactPath?: string;
  cleanupPath?: string;
  envPathPrepend?: string;
  env?: Record<string, string>;
}

type NativeLanguage = "c" | "cpp" | "go" | "rust";
const DETECTION_BYTES = 8192;
const RECIPE_EXTENSION = ".gen";
const SMALLEST_SEARCH_ATTEMPTS = 200;
const SMALLEST_SEARCH_MS = 3000;
const MIN_COMPILE_TIMEOUT_MS = 30000;
const COMPILE_CACHE_VERSION = "compile-v3";

interface StressArtifactMetadata {
  failureReason:
    | "mismatch"
    | "generator-error"
    | "solution-error"
    | "brute-error"
    | "timeout";
  failingIteration: number;
  message: string;
}

function createStressArtifactDirectoryName(iteration: number) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${timestamp}-iter-${String(iteration).padStart(4, "0")}`;
}

interface DetectedSourceFile {
  name: string;
  path: string;
  language: SupportedLanguage;
}

function getJavaDeclaredMainClassName(content: string) {
  const typeMatch = stripJavaAnnotationsForSignatureMatching(content).match(
    /^\s*(?:public\s+)?(?:(?:abstract|final|sealed|non-sealed|static)\s+)*(?:class|record|enum|interface)\s+([A-Za-z_]\w*)/m,
  );

  return typeMatch?.[1] ?? null;
}

function stripJavaAnnotationsForSignatureMatching(content: string) {
  return content.replace(
    /^\s*(?:@[A-Za-z_][\w.]*(?:\([^)\r\n]*\))?\s*)+/gm,
    "",
  );
}

function resolveFrom(baseDir: string, filePath: string) {
  return isAbsolute(filePath) ? filePath : resolve(baseDir, filePath);
}

async function pathExists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function ensureFileExists(path: string, label: string) {
  if (!(await pathExists(path))) {
    throw new Error(`${label} not found: ${path}`);
  }

  const pathStats = await stat(path);

  if (!pathStats.isFile()) {
    throw new Error(`${label} must be a file: ${path}`);
  }
}

async function ensureDirectoryExists(path: string, label: string) {
  if (!(await pathExists(path))) {
    throw new Error(`${label} not found: ${path}`);
  }

  const pathStats = await stat(path);

  if (!pathStats.isDirectory()) {
    throw new Error(`${label} must be a directory: ${path}`);
  }
}

function ensureNonNegativeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
}

function ensurePositiveInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
}

const INLINE_JUDGE_CASE_SEPARATOR = /^\s*---\s*$/;

function splitInlineJudgeCases(content: string) {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  if (lines.at(-1) === "") {
    lines.pop();
  }

  const chunks: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (INLINE_JUDGE_CASE_SEPARATOR.test(line)) {
      chunks.push(current.join("\n"));
      current = [];
      continue;
    }

    current.push(line);
  }

  chunks.push(current.join("\n"));

  return chunks;
}

async function discoverInlineJudgeCases(
  inputPath: string,
  outputPath: string,
  caseNamePrefix?: string,
): Promise<JudgeCase[]> {
  await ensureFileExists(inputPath, "Input file");
  await ensureFileExists(outputPath, "Output file");

  const [inputContent, outputContent] = await Promise.all([
    readFile(inputPath, "utf8"),
    readFile(outputPath, "utf8"),
  ]);
  const inputCases = splitInlineJudgeCases(inputContent);
  const outputCases = splitInlineJudgeCases(outputContent);

  if (inputCases.length !== outputCases.length) {
    throw new Error(
      `Judge case files are incomplete: found ${inputCases.length} input case${inputCases.length === 1 ? "" : "s"} and ${outputCases.length} output case${outputCases.length === 1 ? "" : "s"}.`,
    );
  }

  if (inputCases.length === 0) {
    throw new Error(
      `No matching judge cases found in ${inputPath} and ${outputPath}.`,
    );
  }

  return inputCases.map((inputText, index) => ({
    name:
      caseNamePrefix && inputCases.length > 1
        ? `${caseNamePrefix}.${index + 1}`
        : (caseNamePrefix ?? String(index + 1)),
    inputPath,
    outputPath,
    inputText,
    outputText: outputCases[index]!,
  }));
}

function detectLanguageFromContent(content: string): SupportedLanguage | null {
  const trimmed = content.trimStart();
  const shebang = content.split("\n", 1)[0] ?? "";
  const javaLikeContent = stripJavaAnnotationsForSignatureMatching(content);

  if (shebang.startsWith("#!")) {
    if (/\bnode(\s|$)/.test(shebang)) {
      return "javascript";
    }

    if (/\bpython(?:3)?(\s|$)/.test(shebang)) {
      return "python";
    }

    if (/\bruby(\s|$)/.test(shebang)) {
      return "ruby";
    }

    if (/\bphp(\s|$)/.test(shebang)) {
      return "php";
    }
  }

  if (/^\s*<\?php\b/m.test(content)) {
    return "php";
  }

  if (
    /^\s*package\s+main\b/m.test(content) &&
    /^\s*func\s+main\s*\(/m.test(content)
  ) {
    return "go";
  }

  if (/^\s*fn\s+main\s*\(/m.test(content)) {
    return "rust";
  }

  if (/^\s*fun\s+main\s*\(/m.test(content)) {
    return "kotlin";
  }

  if (
    /^\s*(?:public\s+)?(?:(?:abstract|final|sealed|non-sealed|static)\s+)*(?:class|record|enum|interface)\s+\w+/m.test(
      javaLikeContent,
    ) &&
    /^\s*(?:(?:public|protected|private|static|final|synchronized|strictfp)\s+)*void\s+main\s*\(\s*String(?:\s*\[\s*\]|\s*\.\.\.)\s+\w+\s*\)/m.test(
      javaLikeContent,
    )
  ) {
    return "java";
  }

  if (
    /#include\s*<(?:iostream|bits\/stdc\+\+\.h|vector|string|map|set|unordered_map|unordered_set|queue|stack|deque|algorithm|numeric|tuple|optional)>/.test(
      content,
    ) ||
    /#include\s*<(?:cstdio|cstdlib|cstring|cmath)>/.test(content) ||
    /\bstd::/.test(content) ||
    /^\s*using\s+namespace\s+std\s*;/m.test(content)
  ) {
    return "cpp";
  }

  if (/#include\s*<stdio\.h>/.test(content)) {
    return "c";
  }

  if (
    /^\s*#include\s*<(?:stdlib|string|stdint|stdbool|stddef|errno|signal|math|ctype|time|limits|assert)\.h>/m.test(
      content,
    ) &&
    /\bint\s+main\s*\(/.test(content)
  ) {
    return "c";
  }

  if (
    /__name__\s*==\s*["']__main__["']/.test(content) ||
    /^\s*from\s+[A-Za-z_][\w.]*\s+import\s+/m.test(content) ||
    /^\s*def\s+\w+\s*\([^)]*\)\s*:/m.test(content) ||
    /^\s*class\s+\w+(?:\([^)]*\))?\s*:/m.test(content)
  ) {
    return "python";
  }

  if (
    /^\s*import\s+(?:[\w*\s{},]*\s+from\s+)?["'][^"']+["'];?/m.test(content) ||
    /^\s*require\s*\(\s*["'][^"']+["']\s*\)\s*;?/m.test(content) ||
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|\{)/m.test(
      content,
    ) ||
    /^\s*(const|let|var)\s+\w+/m.test(content) ||
    /\bconsole\.(log|error|warn)\s*\(/.test(content) ||
    /\bmodule\.exports\b/.test(content) ||
    /\bprocess\.(argv|env|exit|stdout|stdin|stderr)\b/.test(content)
  ) {
    return "javascript";
  }

  if (
    /^\s*(puts|require|require_relative|load)\b/m.test(content) &&
    !trimmed.startsWith("<?") &&
    !/^\s*require\s*\(/.test(content)
  ) {
    return "ruby";
  }

  return null;
}

async function readFileStart(filePath: string) {
  const file = await open(filePath, "r");

  try {
    const buffer = Buffer.alloc(DETECTION_BYTES);
    const { bytesRead } = await file.read(buffer, 0, DETECTION_BYTES, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function detectLanguageForFile(filePath: string) {
  const extensionLanguage = detectLanguageFromPath(filePath);

  if (extensionLanguage) {
    return extensionLanguage;
  }

  try {
    return detectLanguageFromContent(await readFileStart(filePath));
  } catch {
    return null;
  }
}

async function getDetectedSourceFiles(cwd: string) {
  const entries = await readdir(cwd, { withFileTypes: true });
  const detected: DetectedSourceFile[] = [];

  for (const entry of entries) {
    const isSourceName =
      detectLanguageFromPath(entry.name) !== null || extname(entry.name) === "";

    if (!entry.isFile() || !isSourceName) {
      continue;
    }

    const entryPath = resolve(cwd, entry.name);
    const language = await detectLanguageForFile(entryPath);

    if (!language) {
      continue;
    }

    detected.push({
      name: entry.name,
      path: entryPath,
      language,
    });
  }

  return detected;
}

function getProcessFailureMessage(
  action: string,
  command: string[],
  result: ProcessRunResult,
) {
  const header = result.timedOut
    ? `${action} timed out after ${result.timeoutMs}ms.`
    : `${action} failed: ${describeExitCode(result.exitCode, result.signal)}.`;
  const details = [header, `Command: ${formatCommandForDisplay(command)}`];

  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();

  if (stderr) {
    details.push(stderr);
  } else if (stdout) {
    details.push(stdout);
  }

  return details.join("\n");
}

function formatCommandForDisplay(command: string[]) {
  return command
    .map((part) =>
      /[\s"]/u.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part,
    )
    .join(" ");
}

function getRuntimeEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DEBUG: "true",
    CPH: "true",
  };
}

function getCompileTimeoutMs(timeoutMs: number) {
  return timeoutMs === 0 ? 0 : Math.max(timeoutMs, MIN_COMPILE_TIMEOUT_MS);
}

function isWindowsCompilerFallbackCandidate(
  language: NativeLanguage,
  command: string,
) {
  if (
    process.platform !== "win32" ||
    (language !== "c" && language !== "cpp")
  ) {
    return false;
  }

  const lowerCommand = command.toLowerCase();
  return (
    (language === "cpp" &&
      (lowerCommand === "g++" || lowerCommand === "g++.exe")) ||
    (language === "c" && (lowerCommand === "gcc" || lowerCommand === "gcc.exe"))
  );
}

function shouldTryWindowsCompilerFallback(
  language: NativeLanguage,
  command: string,
  error: unknown,
) {
  if (!isWindowsCompilerFallbackCandidate(language, command)) {
    return false;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.message.includes(`Failed to start required command "${command}"`) &&
    (error.message.includes("(UNKNOWN)") || error.message.includes("(EPERM)"))
  );
}

async function getWindowsCompilerFallback(
  language: "c" | "cpp",
): Promise<{ command: string; envPathPrepend: string } | null> {
  const compilerName = language === "cpp" ? "g++.exe" : "gcc.exe";
  const candidates = [
    `C:/msys64/ucrt64/bin/${compilerName}`,
    `C:/msys64/mingw64/bin/${compilerName}`,
    `C:/msys64/clang64/bin/${compilerName}`,
  ];

  for (const command of candidates) {
    if (!(await isFile(command))) {
      continue;
    }

    const envPathPrepend = dirname(command);
    try {
      await runProcess({
        command,
        args: ["--version"],
        cwd: process.cwd(),
        timeoutMs: 2000,
        envPathPrepend,
      });
      return { command, envPathPrepend };
    } catch {
      // Try the next known MSYS2 environment.
    }
  }

  return null;
}

async function resolveNativeCompilerExecutable({
  language,
  command,
  cwd,
  timeoutMs,
}: {
  language: NativeLanguage;
  command: string;
  cwd: string;
  timeoutMs: number;
}): Promise<{ command: string; envPathPrepend?: string }> {
  if (!isWindowsCompilerFallbackCandidate(language, command)) {
    return { command };
  }

  try {
    await runProcess({
      command,
      args: ["--version"],
      cwd,
      timeoutMs: timeoutMs === 0 ? 0 : 2000,
    });
    return { command };
  } catch (error) {
    if (!shouldTryWindowsCompilerFallback(language, command, error)) {
      throw error;
    }

    const fallback =
      language === "c" || language === "cpp"
        ? await getWindowsCompilerFallback(language)
        : null;
    if (!fallback) {
      throw error;
    }

    return fallback;
  }
}

async function getSourceSignature(
  entryPath: string,
  language: SupportedLanguage,
  compileArgs: string[],
  cwd: string,
) {
  const sourceFiles = await getSignatureSourceFiles(
    entryPath,
    language,
    compileArgs,
    cwd,
  );
  const signatures: string[] = [];

  for (const file of sourceFiles) {
    const contentHash = createHash("sha1")
      .update(await readFile(file))
      .digest("hex");
    signatures.push(`${file}:${contentHash}`);
  }

  return signatures.join("|");
}

export async function getCompilationSourceFilesForTests(
  entryPath: string,
  language: SupportedLanguage,
) {
  return await getCompilationSourceFiles(entryPath, language);
}

async function stageMultiFileSourcesWithExtension({
  entryPath,
  sourceFiles,
  artifactDir,
  requiredExtension,
  resolveExtensionlessTargetBaseName,
}: {
  entryPath: string;
  sourceFiles: string[];
  artifactDir: string;
  requiredExtension: ".java" | ".kt";
  resolveExtensionlessTargetBaseName?: (
    sourceFile: string,
    sourceContent: string,
  ) => string | null;
}) {
  const sourceRoot = dirname(entryPath);
  const stagedSourceDir = join(
    artifactDir,
    requiredExtension === ".java" ? "java-src" : "kotlin-src",
  );
  await rm(stagedSourceDir, { recursive: true, force: true });
  await mkdir(stagedSourceDir, { recursive: true });

  const stagedSourceFiles: string[] = [];

  for (const sourceFile of sourceFiles) {
    const relativeSourcePath = relative(sourceRoot, sourceFile);
    const extensionlessTargetBaseName =
      sourceFile.endsWith(requiredExtension) ||
      !resolveExtensionlessTargetBaseName
        ? null
        : resolveExtensionlessTargetBaseName(
            sourceFile,
            await readFile(sourceFile, "utf8"),
          );
    const targetRelativePath = sourceFile.endsWith(requiredExtension)
      ? relativeSourcePath
      : join(
          dirname(relativeSourcePath),
          `${extensionlessTargetBaseName ?? basename(relativeSourcePath)}${requiredExtension}`,
        );
    const stagedPath = join(stagedSourceDir, targetRelativePath);

    await mkdir(dirname(stagedPath), { recursive: true });
    await copyFile(sourceFile, stagedPath);
    stagedSourceFiles.push(stagedPath);
  }

  return {
    stagedSourceDir,
    stagedSourceFiles,
  };
}

function getBinaryName(entryPath: string) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return `${basename(entryPath, extname(entryPath))}${suffix}`;
}

async function removeTemporaryBuild(directory: string, isRetained: boolean) {
  if (isRetained) {
    untrackTemporaryPath(directory);
    return;
  }

  await discardBuildDirectory(directory);
}

async function buildArtifact({
  label,
  language,
  entryPath,
  compileParts,
  compileCommand,
  config,
  cwd,
  useCache,
  getArtifactPath,
  compile,
}: {
  label: "native" | "java" | "kotlin";
  language: SupportedLanguage;
  entryPath: string;
  compileParts: string[];
  compileCommand: string;
  config: ResolvedExvexConfig;
  cwd: string;
  useCache: boolean;
  getArtifactPath: (directory: string) => string;
  compile: (
    directory: string,
  ) => Promise<{ command: string[]; result: ProcessRunResult }>;
}): Promise<{ directory: string; cleanupPath?: string }> {
  let cacheDirectory: string | undefined;

  if (useCache) {
    cacheDirectory = join(
      resolve(cwd, config.cacheDir),
      buildCacheKey({
        entryPath,
        sourceSignature: await getSourceSignature(
          entryPath,
          language,
          compileParts.slice(1),
          cwd,
        ),
        compileCommand,
      }),
    );

    if (await pathExists(getArtifactPath(cacheDirectory))) {
      await markBuildAsUsed(cacheDirectory);
      return { directory: cacheDirectory };
    }
  }

  let directory: string;

  if (cacheDirectory) {
    directory = await createBuildDirectory(cacheDirectory);
  } else {
    directory = await mkdtemp(join(tmpdir(), `exvex-${label}-`));
    trackTemporaryPath(directory);
  }

  const isRetained = !cacheDirectory && config.retainTempArtifactsOnFailure;

  try {
    const { command, result } = await compile(directory);

    if (result.timedOut || result.exitCode !== 0) {
      throw new Error(
        getProcessFailureMessage(`Compilation (${language})`, command, result),
      );
    }
  } catch (error) {
    await removeTemporaryBuild(directory, isRetained);
    throw error;
  }

  if (!cacheDirectory) {
    return { directory, cleanupPath: directory };
  }

  await saveBuild(directory, cacheDirectory);
  return { directory: cacheDirectory };
}

async function prepareNativeExecution({
  entryPath,
  language,
  config,
  cwd,
  timeoutMs,
  useCache,
}: {
  entryPath: string;
  language: "c" | "cpp" | "go" | "rust";
  config: ResolvedExvexConfig;
  cwd: string;
  timeoutMs: number;
  useCache: boolean;
}): Promise<PreparedExecution> {
  const compileCommand =
    language === "c"
      ? config.c
      : language === "cpp"
        ? config.cpp
        : language === "go"
          ? config.go
          : config.rust;
  const compileParts = splitCommand(compileCommand);

  if (compileParts.length === 0) {
    throw new Error(`Invalid compile command for ${language}.`);
  }
  const tool = await resolveNativeTool({
    language,
    parts: compileParts,
    cwd,
    timeoutMs,
  });
  const [compileExecutable = "", ...compileFlags] = tool.command;

  const compileTimeoutMs = getCompileTimeoutMs(timeoutMs);
  const getArtifactPath = (directory: string) =>
    join(directory, getBinaryName(entryPath));

  const { directory, cleanupPath } = await buildArtifact({
    label: "native",
    language,
    entryPath,
    compileParts,
    compileCommand: tool.command.join(" "),
    config,
    cwd,
    useCache,
    getArtifactPath,
    compile: async (buildDirectory) => {
      const outputPath = getArtifactPath(buildDirectory);
      let compileTarget = entryPath;
      let compileCwd = cwd;

      if (language === "go") {
        compileCwd = await stageGoSources(entryPath);
        compileTarget = ".";
      }

      const run = async (compileArgs: string[]) => ({
        command: [compileExecutable, ...compileArgs],
        result: await runProcess({
          command: compileExecutable,
          args: compileArgs,
          cwd: compileCwd,
          timeoutMs: compileTimeoutMs,
          env: { ...process.env, ...tool.env },
          envPathPrepend: tool.pathPrepend,
        }),
      });

      try {
        if (language === "go") {
          return await run([...compileFlags, "-o", outputPath, compileTarget]);
        }

        if (language === "rust") {
          return await run([
            ...compileFlags,
            ...(await getRustLinkerArgs(compileFlags)),
            compileTarget,
            "-o",
            outputPath,
          ]);
        }

        const definitions = ["-D", "DEBUG", "-D", "CPH"];
        const args = [
          ...compileFlags,
          compileTarget,
          "-o",
          outputPath,
          ...definitions,
        ];

        if (language === "c") {
          return await run(args);
        }

        const support = await getCppSupport({
          entryPath,
          tool: { ...tool, command: getCompilerCommand(tool, compileParts) },
          compileArgs: [...compileParts.slice(1), ...definitions],
          cwd,
        });
        const compiled = await run([
          ...args,
          ...support.args,
          ...support.precompiledArgs,
        ]);

        return compiled.result.exitCode !== 0 &&
          support.precompiledArgs.length > 0 &&
          isPrecompiledHeaderProblem(compiled.result.stderr)
          ? await run([...args, ...support.args])
          : compiled;
      } finally {
        if (language === "go") {
          await discardBuildDirectory(compileCwd);
        }
      }
    },
  });
  const artifactPath = getArtifactPath(directory);

  return {
    command: [artifactPath],
    artifactPath,
    cleanupPath,
    envPathPrepend: tool.pathPrepend,
  };
}

function getCompilerCommand(tool: ToolCommand, compileParts: string[]) {
  return tool.command.slice(0, tool.command.length - compileParts.length + 1);
}

async function resolveNativeTool({
  language,
  parts,
  cwd,
  timeoutMs,
}: {
  language: NativeLanguage;
  parts: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<ToolCommand> {
  const tool = await resolveTool(language, parts);

  if (tool.command[0] !== parts[0]) {
    return tool;
  }

  const { command, envPathPrepend } = await resolveNativeCompilerExecutable({
    language,
    command: parts[0]!,
    cwd,
    timeoutMs,
  });
  return {
    command: [command, ...parts.slice(1)],
    pathPrepend: envPathPrepend,
  };
}

async function getRustLinkerArgs(compileFlags: string[]) {
  if (
    process.platform === "win32" ||
    compileFlags.some((flag) => flag.includes("linker=")) ||
    (await findOnPath("cc"))
  ) {
    return [];
  }

  const linker = join(getShimsDirectory(), "gcc");

  if (!(await isFile(linker))) {
    throw new MissingToolError("rust", "cc");
  }

  return ["-C", `linker=${linker}`];
}

async function stageGoSources(entryPath: string) {
  const directory = await mkdtemp(join(tmpdir(), "exvex-go-src-"));
  trackTemporaryPath(directory);

  try {
    const sourceFiles = await getCompilationSourceFiles(entryPath, "go");
    let syntheticIndex = 0;

    for (const sourceFile of sourceFiles) {
      const stagedName = sourceFile.endsWith(".go")
        ? basename(sourceFile)
        : `exvex_${(syntheticIndex += 1)}.go`;
      await copyFile(sourceFile, join(directory, stagedName));
    }

    await writeFile(join(directory, "go.mod"), "module solution\n\ngo 1.21\n");
  } catch (error) {
    await discardBuildDirectory(directory);
    throw error;
  }

  return directory;
}

async function prepareKotlinExecution({
  entryPath,
  config,
  cwd,
  timeoutMs,
  useCache,
}: {
  entryPath: string;
  config: ResolvedExvexConfig;
  cwd: string;
  timeoutMs: number;
  useCache: boolean;
}): Promise<PreparedExecution> {
  const compileParts = splitCommand(config.kotlinCompiler);
  const runtimeParts = splitCommand(config.kotlinRuntime);

  if (compileParts.length === 0) {
    throw new Error("Invalid compile command for kotlin.");
  }

  if (runtimeParts.length === 0) {
    throw new Error("Invalid runtime command for kotlin.");
  }

  const compiler = await resolveTool("kotlin", compileParts);
  const runtime = await resolveTool("kotlin", runtimeParts);
  const [compileExecutable = "", ...compileFlags] = compiler.command;
  const compileTimeoutMs = getCompileTimeoutMs(timeoutMs);
  const getArtifactPath = (directory: string) =>
    join(directory, `${basename(entryPath, extname(entryPath))}.jar`);

  const { directory, cleanupPath } = await buildArtifact({
    label: "kotlin",
    language: "kotlin",
    entryPath,
    compileParts,
    compileCommand: compiler.command.join(" "),
    config,
    cwd,
    useCache,
    getArtifactPath,
    compile: async (buildDirectory) => {
      const sourceFiles = await getCompilationSourceFiles(entryPath, "kotlin");
      const compileInput = sourceFiles.some((file) => !file.endsWith(".kt"))
        ? await stageMultiFileSourcesWithExtension({
            entryPath,
            sourceFiles,
            artifactDir: buildDirectory,
            requiredExtension: ".kt",
          })
        : null;
      const compileArgs = [
        ...compileFlags,
        ...(compileInput?.stagedSourceFiles ?? sourceFiles),
        "-include-runtime",
        "-d",
        getArtifactPath(buildDirectory),
      ];

      try {
        return {
          command: [compileExecutable, ...compileArgs],
          result: await runProcess({
            command: compileExecutable,
            env: { ...process.env, ...compiler.env },
            envPathPrepend: compiler.pathPrepend,
            args: compileArgs,
            cwd: compileInput?.stagedSourceDir ?? cwd,
            timeoutMs: compileTimeoutMs,
          }),
        };
      } finally {
        if (compileInput) {
          await rm(compileInput.stagedSourceDir, {
            recursive: true,
            force: true,
          });
        }
      }
    },
  });
  const artifactPath = getArtifactPath(directory);

  return {
    env: runtime.env,
    envPathPrepend: runtime.pathPrepend,
    command: [...runtime.command, "-jar", artifactPath],
    artifactPath,
    cleanupPath,
  };
}

async function prepareJavaExecution({
  entryPath,
  config,
  cwd,
  timeoutMs,
  useCache,
}: {
  entryPath: string;
  config: ResolvedExvexConfig;
  cwd: string;
  timeoutMs: number;
  useCache: boolean;
}): Promise<PreparedExecution> {
  const compileParts = splitCommand(config.javaCompiler);
  const runtimeParts = splitCommand(config.javaRuntime);

  if (compileParts.length === 0) {
    throw new Error("Invalid compile command for java.");
  }

  if (runtimeParts.length === 0) {
    throw new Error("Invalid runtime command for java.");
  }

  const compiler = await resolveTool("java", compileParts);
  const runtime = await resolveTool("java", runtimeParts);
  const [compileExecutable = "", ...compileFlags] = compiler.command;
  const compileTimeoutMs = getCompileTimeoutMs(timeoutMs);
  const sourceContent = await readFile(entryPath, "utf8");
  const packageName =
    sourceContent.match(
      /^\s*package\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*;/m,
    )?.[1] ?? "";
  const declaredMainClass = getJavaDeclaredMainClassName(sourceContent);
  const mainClass = declaredMainClass ?? basename(entryPath, ".java");
  const runtimeMainClass = packageName
    ? `${packageName}.${mainClass}`
    : mainClass;
  const classPathSegments = runtimeMainClass.split(".");

  const { directory, cleanupPath } = await buildArtifact({
    label: "java",
    language: "java",
    entryPath,
    compileParts,
    compileCommand: compiler.command.join(" "),
    config,
    cwd,
    useCache,
    getArtifactPath: (buildDirectory) =>
      `${join(buildDirectory, ...classPathSegments)}.class`,
    compile: async (buildDirectory) => {
      const sourceFiles = await getCompilationSourceFiles(entryPath, "java");
      const compileInput = sourceFiles.some((file) => !file.endsWith(".java"))
        ? await stageMultiFileSourcesWithExtension({
            entryPath,
            sourceFiles,
            artifactDir: buildDirectory,
            requiredExtension: ".java",
            resolveExtensionlessTargetBaseName: (_sourceFile, sourceText) =>
              getJavaDeclaredMainClassName(sourceText),
          })
        : null;
      const compileArgs = [
        ...compileFlags,
        "-d",
        buildDirectory,
        ...(compileInput?.stagedSourceFiles ?? sourceFiles),
      ];

      try {
        return {
          command: [compileExecutable, ...compileArgs],
          result: await runProcess({
            command: compileExecutable,
            env: { ...process.env, ...compiler.env },
            envPathPrepend: compiler.pathPrepend,
            args: compileArgs,
            cwd: compileInput?.stagedSourceDir ?? cwd,
            timeoutMs: compileTimeoutMs,
          }),
        };
      } finally {
        if (compileInput) {
          await rm(compileInput.stagedSourceDir, {
            recursive: true,
            force: true,
          });
        }
      }
    },
  });

  return {
    env: runtime.env,
    envPathPrepend: runtime.pathPrepend,
    command: [...runtime.command, "-cp", directory, runtimeMainClass],
    artifactPath: directory,
    cleanupPath,
  };
}

async function prepareExecution({
  entryPath,
  language,
  config,
  cwd,
  timeoutMs,
  useCache,
}: {
  entryPath: string;
  language: SupportedLanguage;
  config: ResolvedExvexConfig;
  cwd: string;
  timeoutMs: number;
  useCache: boolean;
}): Promise<PreparedExecution> {
  if (
    language === "javascript" ||
    language === "python" ||
    language === "php" ||
    language === "ruby"
  ) {
    const runtimeParts = splitCommand(config[language]);

    if (runtimeParts.length === 0) {
      throw new Error(`Invalid runtime command for ${language}.`);
    }

    const runtime = await resolveTool(language, runtimeParts);
    return {
      command: [...runtime.command, entryPath],
      env: runtime.env,
      envPathPrepend: runtime.pathPrepend,
    };
  }

  if (language === "java") {
    return await prepareJavaExecution({
      entryPath,
      config,
      cwd,
      timeoutMs,
      useCache,
    });
  }

  if (language === "kotlin") {
    return await prepareKotlinExecution({
      entryPath,
      config,
      cwd,
      timeoutMs,
      useCache,
    });
  }

  return await prepareNativeExecution({
    entryPath,
    language,
    config,
    cwd,
    timeoutMs,
    useCache,
  });
}

export function buildCacheKey({
  entryPath,
  sourceSignature,
  compileCommand,
}: {
  entryPath: string;
  sourceSignature: string;
  compileCommand: string;
}) {
  return createHash("sha1")
    .update(
      `${COMPILE_CACHE_VERSION}\0${entryPath}\0${sourceSignature}\0${compileCommand}`,
    )
    .digest("hex")
    .slice(0, 16);
}

export function describeFirstDifference(expected: string, actual: string) {
  const normalizedExpected = normalizeOutput(expected);
  const normalizedActual = normalizeOutput(actual);

  if (normalizedExpected === normalizedActual) {
    return "Outputs match.";
  }

  const expectedLines = normalizedExpected.split("\n");
  const actualLines = normalizedActual.split("\n");
  const lineCount = Math.max(expectedLines.length, actualLines.length);

  for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
    const expectedLine = expectedLines[lineIndex] ?? "";
    const actualLine = actualLines[lineIndex] ?? "";

    if (expectedLine === actualLine) {
      continue;
    }

    let column = 1;
    const maxCommonLength = Math.min(expectedLine.length, actualLine.length);

    while (
      column <= maxCommonLength &&
      expectedLine[column - 1] === actualLine[column - 1]
    ) {
      column += 1;
    }

    return `First difference at line ${lineIndex + 1}, column ${column}: expected ${JSON.stringify(expectedLine)}, received ${JSON.stringify(actualLine)}.`;
  }

  throw new Error(
    "Internal error: outputs differ but no differing line was found.",
  );
}

export async function loadConfig(cwd: string = process.cwd()) {
  const configPath = resolve(cwd, CONFIG_FILENAME);

  if (!(await pathExists(configPath))) {
    return resolveConfig();
  }

  const configStat = await stat(configPath);

  if (!configStat.isFile()) {
    throw new Error(`${CONFIG_FILENAME} must be a file, not a directory.`);
  }

  let parsed: ExvexConfig;

  try {
    const rawConfig = await readFile(configPath, "utf8");
    const configText = rawConfig.startsWith("\uFEFF")
      ? rawConfig.slice(1)
      : rawConfig;
    parsed = JSON.parse(configText) as ExvexConfig;
  } catch (error) {
    throw new Error(
      `Failed to parse ${CONFIG_FILENAME}: ${(error as Error).message}`,
      { cause: error },
    );
  }

  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error(
      `Failed to parse ${CONFIG_FILENAME}: top-level JSON value must be an object.`,
    );
  }

  return resolveConfig(parsed);
}

export async function resolveEntryFile(
  cwd: string,
  requestedEntry?: string,
): Promise<string> {
  return (await resolveEntryFileWithLanguage(cwd, requestedEntry)).path;
}

async function resolveEntryFileWithLanguage(
  cwd: string,
  requestedEntry?: string,
): Promise<{ path: string; language: SupportedLanguage }> {
  if (requestedEntry !== undefined) {
    if (requestedEntry.trim() === "") {
      throw new Error("Entry file must not be empty.");
    }

    const entryPath = resolveFrom(cwd, requestedEntry);
    await ensureFileExists(entryPath, "Entry file");

    const detectedLanguage = await detectLanguageForFile(entryPath);

    if (!detectedLanguage) {
      throw new Error(
        `Could not detect a supported language for ${entryPath}. Supported extensions: ${SUPPORTED_SOURCE_EXTENSIONS.join(", ")}. For extensionless scripts, add a shebang such as #!/usr/bin/env node or #!/usr/bin/env python3.`,
      );
    }

    return { path: entryPath, language: detectedLanguage };
  }

  const detectedFiles = await getDetectedSourceFiles(cwd);
  const candidateFiles = detectedFiles.map((entry) => entry.name);

  const mainMatches = MAIN_FILE_NAMES.filter((name) =>
    candidateFiles.includes(name),
  );

  if (mainMatches.length === 1) {
    const matched = detectedFiles.find((f) => f.name === mainMatches[0])!;
    return { path: matched.path, language: matched.language };
  }

  if (mainMatches.length > 1) {
    throw new Error(
      `Multiple main.* files found: ${mainMatches.join(", ")}. Please specify an entry file explicitly.`,
    );
  }

  if (candidateFiles.length === 1) {
    return {
      path: detectedFiles[0]!.path,
      language: detectedFiles[0]!.language,
    };
  }

  if (candidateFiles.length === 0) {
    throw new Error(
      `No supported source files found in ${cwd}. Supported extensions: ${SUPPORTED_SOURCE_EXTENSIONS.join(", ")}. Extensionless scripts are supported when they include a recognizable shebang.`,
    );
  }

  throw new Error(
    `Multiple runnable files found: ${detectedFiles
      .map((entry) => `${entry.name} (${entry.language})`)
      .join(", ")}. Please specify an entry file explicitly.`,
  );
}

interface PreparedProgram {
  entryPath: string;
  language: SupportedLanguage;
  execution: PreparedExecution;
  cwd: string;
  timeoutMs: number;
}

interface ProgramInput {
  inputText?: string;
  stdin?: RunRequest["stdin"];
  stdout?: RunRequest["stdout"];
  stderr?: RunRequest["stderr"];
  abortSignal?: AbortSignal;
}

async function runPreparedProgram(
  { entryPath, language, execution, cwd, timeoutMs }: PreparedProgram,
  { inputText, stdin, stdout, stderr, abortSignal }: ProgramInput,
): Promise<RunResult> {
  const result = await runProcess({
    command: execution.command[0]!,
    args: execution.command.slice(1),
    cwd,
    timeoutMs,
    env: { ...getRuntimeEnvironment(), ...execution.env },
    envPathPrepend: execution.envPathPrepend,
    inputText,
    inputStream: inputText === undefined ? stdin : null,
    stdoutStream: stdout,
    stderrStream: stderr,
    abortSignal,
  });

  return {
    entryFile: entryPath,
    language,
    command: execution.command,
    exitCode: result.exitCode,
    ...(result.signal ? { signal: result.signal } : {}),
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    timeoutMs,
    timedOut: result.timedOut,
    ...(result.outputLimitExceeded ? { outputLimitExceeded: true } : {}),
    artifactPath: execution.artifactPath,
  };
}

interface ProgramSettings {
  config: ResolvedExvexConfig;
  cwd: string;
  timeoutMs: number;
  useCache: boolean;
}

interface Program {
  run: (input: ProgramInput) => Promise<RunResult>;
  release: () => Promise<void>;
}

async function openProgram(
  entry: { path: string; language: SupportedLanguage },
  { config, cwd, timeoutMs, useCache }: ProgramSettings,
): Promise<Program> {
  const execution = await prepareExecution({
    entryPath: entry.path,
    language: entry.language,
    config,
    cwd,
    timeoutMs,
    useCache,
  });
  let hasFailed = false;

  return {
    run: async (input) => {
      try {
        const result = await runPreparedProgram(
          {
            entryPath: entry.path,
            language: entry.language,
            execution,
            cwd,
            timeoutMs,
          },
          input,
        );
        hasFailed ||=
          !input.abortSignal?.aborted &&
          (result.timedOut || result.exitCode !== 0);
        return result;
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    },
    release: async () => {
      if (!execution.cleanupPath) {
        return;
      }

      await removeTemporaryBuild(
        execution.cleanupPath,
        hasFailed
          ? config.retainTempArtifactsOnFailure
          : config.retainTempArtifactsOnSuccess,
      );
    },
  };
}

async function openPrograms(
  entries: { path: string; language: SupportedLanguage }[],
  settings: ProgramSettings,
  jobs: number,
) {
  const opened: Program[] = [];

  try {
    return await mapInParallel(entries, jobs, async (entry) => {
      const program = await openProgram(entry, settings);
      opened.push(program);
      return program;
    });
  } catch (error) {
    await Promise.all(opened.map((program) => program.release()));
    throw error;
  }
}

function describeProgramFailure(result: RunResult) {
  if (result.outputLimitExceeded) {
    return `printed more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MB and was stopped`;
  }

  return result.signal
    ? `crashed: ${describeExitCode(result.exitCode, result.signal)}`
    : `exited with code ${result.exitCode}`;
}

export async function runFile(request: RunRequest): Promise<RunResult> {
  const cwd = resolve(request.cwd ?? process.cwd());
  const config = await loadConfig(cwd);
  const entry = await resolveEntryFileWithLanguage(cwd, request.entryFile);
  const timeoutMs = request.timeoutMs ?? config.timeout;
  ensureNonNegativeInteger(timeoutMs, "timeoutMs");
  let inputText = request.inputText;

  if (inputText === undefined && request.inputFile) {
    const resolvedInputFile = resolveFrom(cwd, request.inputFile);
    await ensureFileExists(resolvedInputFile, "Input file");
    inputText = await readFile(resolvedInputFile, "utf8");
  }

  const program = await openProgram(entry, {
    config,
    cwd,
    timeoutMs,
    useCache: request.useCache ?? true,
  });

  try {
    return await program.run({
      inputText,
      stdin: request.stdin,
      stdout: request.stdout,
      stderr: request.stderr,
    });
  } finally {
    await program.release();
  }
}

export async function discoverJudgeCases({
  cwd,
  inputDir,
  outputDir,
}: {
  cwd: string;
  inputDir: string;
  outputDir: string;
}): Promise<JudgeCase[]> {
  const resolvedInputDir = resolveFrom(cwd, inputDir);
  const resolvedOutputDir = resolveFrom(cwd, outputDir);
  const inputIsFile = await isFile(resolvedInputDir);
  const outputIsFile = await isFile(resolvedOutputDir);
  const inputIsDirectory = await isDirectory(resolvedInputDir);
  const outputIsDirectory = await isDirectory(resolvedOutputDir);
  const usesSingleFilePath =
    resolvedInputDir.endsWith(".txt") || resolvedOutputDir.endsWith(".txt");

  if (inputIsFile || outputIsFile || usesSingleFilePath) {
    if (inputIsFile && outputIsDirectory) {
      throw new Error(
        `Input directory must be a directory: ${resolvedInputDir}`,
      );
    }

    if (inputIsDirectory && outputIsFile) {
      throw new Error(
        `Output directory must be a directory: ${resolvedOutputDir}`,
      );
    }

    return discoverInlineJudgeCases(resolvedInputDir, resolvedOutputDir);
  }

  if (
    !(await pathExists(resolvedInputDir)) &&
    !(await pathExists(resolvedOutputDir))
  ) {
    const fallbackInputFile = join(dirname(resolvedInputDir), "input.txt");
    const fallbackOutputFile = join(dirname(resolvedOutputDir), "output.txt");

    if (
      (await isFile(fallbackInputFile)) &&
      (await isFile(fallbackOutputFile))
    ) {
      return discoverInlineJudgeCases(fallbackInputFile, fallbackOutputFile);
    }
  }

  await ensureDirectoryExists(resolvedInputDir, "Input directory");
  await ensureDirectoryExists(resolvedOutputDir, "Output directory");

  const inputEntries = await readdir(resolvedInputDir, { withFileTypes: true });
  const outputEntries = await readdir(resolvedOutputDir, {
    withFileTypes: true,
  });
  const outputByBaseName = new Map(
    outputEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".txt"))
      .map((entry) => [
        basename(entry.name, ".txt"),
        join(resolvedOutputDir, entry.name),
      ]),
  );
  const inputCaseNames = inputEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".txt"))
    .map((entry) => basename(entry.name, ".txt"));
  const missingOutputs = inputCaseNames.filter(
    (name) => !outputByBaseName.has(name),
  );
  const inputCaseNameSet = new Set(inputCaseNames);
  const missingInputs = [...outputByBaseName.keys()].filter(
    (name) => !inputCaseNameSet.has(name),
  );

  if (missingOutputs.length > 0 || missingInputs.length > 0) {
    const problems: string[] = [];

    if (missingOutputs.length > 0) {
      problems.push(
        `missing expected outputs for: ${sortCaseNames(missingOutputs).join(", ")}`,
      );
    }

    if (missingInputs.length > 0) {
      problems.push(
        `missing inputs for: ${sortCaseNames(missingInputs).join(", ")}`,
      );
    }

    throw new Error(
      `Judge case directories are incomplete: ${problems.join("; ")}.`,
    );
  }

  const matchedCases = inputCaseNames.filter((name) =>
    outputByBaseName.has(name),
  );

  if (matchedCases.length === 0) {
    throw new Error(
      `No matching judge cases found in ${resolvedInputDir} and ${resolvedOutputDir}.`,
    );
  }

  const cases = await Promise.all(
    sortCaseNames(matchedCases).map((name) =>
      discoverInlineJudgeCases(
        join(resolvedInputDir, `${name}.txt`),
        outputByBaseName.get(name)!,
        name,
      ),
    ),
  );

  return cases.flat();
}

function judgeResult(judgeCase: JudgeCase, runResult: RunResult) {
  const { outputText: expected = "" } = judgeCase;
  const passed =
    !runResult.timedOut &&
    runResult.exitCode === 0 &&
    isSameOutput(expected, runResult.stdout);
  let diff: string | undefined;

  if (runResult.timedOut) {
    diff = `Timed out after ${runResult.timeoutMs}ms.`;
  } else if (runResult.outputLimitExceeded) {
    diff = `Program ${describeProgramFailure(runResult)}.`;
  } else if (runResult.exitCode !== 0) {
    diff = `Program failed: ${describeExitCode(runResult.exitCode, runResult.signal)}.`;
  } else if (!passed) {
    diff = describeFirstDifference(expected, runResult.stdout);
  }

  return {
    ...judgeCase,
    passed,
    expected,
    actual: runResult.stdout,
    durationMs: runResult.durationMs,
    diff,
    runResult,
  };
}

async function confirmFailures(
  results: JudgeCaseResult[],
  judge: (judgeCase: JudgeCase) => Promise<JudgeCaseResult>,
) {
  const confirmedKinds = new Set<boolean>();
  let isUnreliable = false;

  for (const [index, result] of results.entries()) {
    const { timedOut } = result.runResult;

    if (result.passed || (confirmedKinds.has(timedOut) && !isUnreliable)) {
      continue;
    }

    const repeated = await judge(result);

    if (repeated.diff === result.diff) {
      confirmedKinds.add(timedOut);
      continue;
    }

    results[index] = repeated;

    if (!isUnreliable) {
      isUnreliable = true;

      for (let earlier = 0; earlier < index; earlier += 1) {
        if (!results[earlier]!.passed) {
          results[earlier] = await judge(results[earlier]!);
        }
      }
    }
  }
}

export async function runJudge({
  entryFile,
  cwd,
  inputDir,
  outputDir,
  timeoutMs,
  useCache = true,
  jobs = getDefaultJobs(),
  abortSignal,
}: {
  entryFile?: string;
  cwd?: string;
  inputDir?: string;
  outputDir?: string;
  timeoutMs?: number;
  useCache?: boolean;
  jobs?: number;
  abortSignal?: AbortSignal;
}): Promise<JudgeSummary> {
  ensurePositiveInteger(jobs, "jobs");
  const workingDirectory = resolve(cwd ?? process.cwd());
  const config = await loadConfig(workingDirectory);
  if (timeoutMs !== undefined) {
    ensureNonNegativeInteger(timeoutMs, "timeoutMs");
  }
  const entry = await resolveEntryFileWithLanguage(workingDirectory, entryFile);
  const resolvedEntryFile = entry.path;
  const entryDirectory = dirname(resolvedEntryFile);
  const defaultInputPath =
    config.inputDir === "input"
      ? relative(workingDirectory, join(entryDirectory, "input")) || "input"
      : config.inputDir === "input.txt"
        ? relative(workingDirectory, join(entryDirectory, "input.txt")) ||
          "input.txt"
        : config.inputDir;
  const defaultOutputPath =
    config.outputDir === "output"
      ? relative(workingDirectory, join(entryDirectory, "output")) || "output"
      : config.outputDir === "output.txt"
        ? relative(workingDirectory, join(entryDirectory, "output.txt")) ||
          "output.txt"
        : config.outputDir;
  let resolvedInputDir: string;
  let resolvedOutputDir: string;

  if (inputDir !== undefined || outputDir !== undefined) {
    resolvedInputDir = inputDir ?? defaultInputPath;
    resolvedOutputDir = outputDir ?? defaultOutputPath;
  } else if (
    config.inputDir === "input.txt" &&
    config.outputDir === "output.txt"
  ) {
    const entryInputDir = join(entryDirectory, "input");
    const entryOutputDir = join(entryDirectory, "output");

    if (
      (await pathExists(entryInputDir)) &&
      (await pathExists(entryOutputDir))
    ) {
      resolvedInputDir = relative(workingDirectory, entryInputDir) || "input";
      resolvedOutputDir =
        relative(workingDirectory, entryOutputDir) || "output";
    } else {
      resolvedInputDir = defaultInputPath;
      resolvedOutputDir = defaultOutputPath;
    }
  } else {
    resolvedInputDir = defaultInputPath;
    resolvedOutputDir = defaultOutputPath;
  }
  const cases = await discoverJudgeCases({
    cwd: workingDirectory,
    inputDir: resolvedInputDir,
    outputDir: resolvedOutputDir,
  });
  const program = await openProgram(entry, {
    config,
    cwd: workingDirectory,
    timeoutMs: timeoutMs ?? config.timeout,
    useCache,
  });
  let results: JudgeCaseResult[];

  try {
    const judge = async ({
      name,
      inputPath,
      outputPath,
      inputText,
      outputText,
    }: JudgeCase): Promise<JudgeCaseResult> =>
      judgeResult(
        { name, inputPath, outputPath, inputText, outputText },
        await program.run({ inputText: inputText ?? "", abortSignal }),
      );

    results = await mapInParallel(cases, jobs, judge);

    if (jobs > 1 && results.length > 1 && !abortSignal?.aborted) {
      await confirmFailures(results, judge);
    }
  } finally {
    await program.release();
  }

  const passed = results.filter((result) => result.passed).length;

  return {
    entryFile: resolvedEntryFile,
    total: results.length,
    passed,
    failed: results.length - passed,
    cases: results,
  };
}

export async function writeStressArtifacts({
  cwd,
  inputText,
  solutionOutput,
  bruteOutput,
  metadata,
  artifactMode = "overwrite",
}: {
  cwd: string;
  inputText: string;
  solutionOutput: string;
  bruteOutput: string;
  metadata?: StressArtifactMetadata;
  artifactMode?: "overwrite" | "timestamp";
}) {
  const artifactDir =
    artifactMode === "timestamp" && metadata
      ? resolve(
          cwd,
          ".exvex/stress",
          createStressArtifactDirectoryName(metadata.failingIteration),
        )
      : resolve(cwd, ".exvex/stress");
  await mkdir(artifactDir, { recursive: true });

  const failingInputPath = join(artifactDir, "failing-input.txt");
  const solutionOutputPath = join(artifactDir, "solution-output.txt");
  const bruteOutputPath = join(artifactDir, "brute-output.txt");
  const artifactMetadataPath = join(artifactDir, "metadata.json");

  await writeFile(failingInputPath, inputText);
  await writeFile(solutionOutputPath, solutionOutput);
  await writeFile(bruteOutputPath, bruteOutput);
  if (metadata) {
    await writeFile(
      artifactMetadataPath,
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
  } else {
    await rm(artifactMetadataPath, { force: true });
  }

  return {
    artifactDir,
    failingInputPath,
    solutionOutputPath,
    bruteOutputPath,
    artifactMetadataPath,
  };
}

interface ComparedRuns {
  solutionResult: RunResult;
  bruteResult: RunResult;
}

interface GeneratedInput {
  inputText: string;
  generatorResult?: RunResult;
}

interface FailedRound extends GeneratedInput {
  runs: ComparedRuns;
  failure: StressFailure;
}

interface StressRound extends GeneratedInput {
  iteration: number;
  comparison?: Promise<ComparedRuns>;
  abortController?: AbortController;
}

type StressFailure = Pick<StressArtifactMetadata, "failureReason" | "message">;

async function loadRecipe(
  { recipe, generatorFile }: StressRequest,
  cwd: string,
): Promise<Recipe | null> {
  if (recipe !== undefined && !recipe.endsWith(RECIPE_EXTENSION)) {
    return parseRecipe(recipe);
  }

  const file = recipe ?? generatorFile;

  if (!file?.endsWith(RECIPE_EXTENSION)) {
    return null;
  }

  const path = resolveFrom(cwd, file);
  await ensureFileExists(path, "Input recipe");
  return parseRecipe(await readFile(path, "utf8"));
}

function describeGeneratorFailure(result?: RunResult): StressFailure | null {
  if (!result) {
    return null;
  }

  if (result.timedOut) {
    return {
      failureReason: "timeout",
      message: `Generator timed out after ${result.timeoutMs}ms.`,
    };
  }

  if (result.exitCode !== 0) {
    return {
      failureReason: "generator-error",
      message: `Generator ${describeProgramFailure(result)}.`,
    };
  }

  return null;
}

function describeStressFailure({
  solutionResult,
  bruteResult,
}: ComparedRuns): StressFailure | null {
  if (solutionResult.timedOut || bruteResult.timedOut) {
    const subject =
      solutionResult.timedOut && bruteResult.timedOut
        ? "Solution and brute-force programs"
        : solutionResult.timedOut
          ? "Solution"
          : "Brute-force program";

    return {
      failureReason: "timeout",
      message: `${subject} timed out after ${solutionResult.timeoutMs}ms.`,
    };
  }

  if (solutionResult.exitCode !== 0) {
    return {
      failureReason: "solution-error",
      message: `Solution ${describeProgramFailure(solutionResult)}.`,
    };
  }

  if (bruteResult.exitCode !== 0) {
    return {
      failureReason: "brute-error",
      message: `Brute-force program ${describeProgramFailure(bruteResult)}.`,
    };
  }

  if (!isSameOutput(solutionResult.stdout, bruteResult.stdout)) {
    return {
      failureReason: "mismatch",
      message: describeFirstDifference(
        bruteResult.stdout,
        solutionResult.stdout,
      ),
    };
  }

  return null;
}

export async function runStress(
  request: StressRequest,
): Promise<StressSummary> {
  const cwd = resolve(request.cwd ?? process.cwd());
  const config = await loadConfig(cwd);
  const iterations = request.iterations ?? DEFAULT_STRESS_ITERATIONS;
  const timeoutMs = request.timeoutMs ?? config.timeout;
  ensurePositiveInteger(iterations, "iterations");
  ensureNonNegativeInteger(timeoutMs, "timeoutMs");
  const useCache = request.useCache ?? true;
  const solution = await resolveEntryFileWithLanguage(
    cwd,
    request.solutionFile,
  );
  const brute = await resolveEntryFileWithLanguage(cwd, request.bruteFile);
  const recipe = await loadRecipe(request, cwd);
  const generator = recipe
    ? null
    : await resolveEntryFileWithLanguage(cwd, request.generatorFile);
  const jobs = request.jobs ?? getDefaultJobs();
  ensurePositiveInteger(jobs, "jobs");
  const settings = { config, cwd, timeoutMs, useCache };

  const fail = async ({
    failureReason,
    iteration,
    message,
    inputText,
    comparedFailures,
    generatorResult,
    solutionResult,
    bruteResult,
  }: {
    failureReason: StressArtifactMetadata["failureReason"];
    iteration: number;
    message: string;
    inputText: string;
    comparedFailures?: number;
    generatorResult?: RunResult;
    solutionResult?: RunResult;
    bruteResult?: RunResult;
  }): Promise<StressSummary> => {
    const artifacts = await writeStressArtifacts({
      cwd,
      inputText,
      solutionOutput: solutionResult?.stdout ?? "",
      bruteOutput: bruteResult?.stdout ?? "",
      artifactMode: config.stressArtifactMode,
      metadata: { failureReason, failingIteration: iteration, message },
    });

    return {
      totalIterations: iterations,
      completedIterations: iteration - 1,
      success: false,
      failureReason,
      failingIteration: iteration,
      failingInput: inputText,
      ...(comparedFailures === undefined ? {} : { comparedFailures }),
      message,
      artifactDir: artifacts.artifactDir,
      artifactMetadataPath: artifacts.artifactMetadataPath,
      ...(generatorResult ? { generatorResult } : {}),
      ...(solutionResult ? { solutionResult } : {}),
      ...(bruteResult ? { bruteResult } : {}),
    };
  };

  const programs = await openPrograms(
    [solution, brute, ...(generator ? [generator] : [])],
    settings,
    jobs,
  );
  const [solutionProgram, bruteProgram, generatorProgram] = programs as [
    Program,
    Program,
    Program | undefined,
  ];

  const generate = async (
    size: number,
    abortSignal?: AbortSignal,
  ): Promise<GeneratedInput> => {
    if (recipe) {
      return { inputText: recipe.write({ size }) };
    }

    const generatorResult = await generatorProgram!.run({ abortSignal });
    return { inputText: generatorResult.stdout, generatorResult };
  };

  const getSize = (iteration: number) =>
    recipe ? Math.min(1, iteration / Math.max(1, iterations / 2)) : 1;

  const findSmallerFailure = async (
    first: FailedRound,
  ): Promise<FailedRound & { comparedFailures: number }> => {
    const deadline = performance.now() + SMALLEST_SEARCH_MS;
    let best = first;
    let comparedFailures = 1;

    for (
      let attempt = 0;
      attempt < SMALLEST_SEARCH_ATTEMPTS && performance.now() < deadline;
      attempt += jobs
    ) {
      const size = (0.3 * (attempt + 1)) / SMALLEST_SEARCH_ATTEMPTS;
      const inputs: GeneratedInput[] = [];

      for (let index = 0; index < jobs; index += 1) {
        const input = await generate(size);
        const isUsable =
          !input.generatorResult ||
          !describeGeneratorFailure(input.generatorResult);

        if (isUsable && input.inputText.length < best.inputText.length) {
          inputs.push(input);
        }
      }

      const compared = await mapInParallel(inputs, jobs, async (input) => {
        const runs = await compare(input.inputText);
        return { ...input, runs, failure: describeStressFailure(runs) };
      });

      for (const { failure, ...round } of compared) {
        if (failure?.failureReason !== first.failure.failureReason) {
          continue;
        }

        comparedFailures += 1;

        if (round.inputText.length < best.inputText.length) {
          best = { ...round, failure };
        }
      }
    }

    return { ...best, comparedFailures };
  };

  const compare = async (
    inputText: string,
    abortSignal?: AbortSignal,
  ): Promise<ComparedRuns> => {
    const solutionResult = await solutionProgram.run({
      inputText,
      abortSignal,
    });

    if (abortSignal?.aborted) {
      return { solutionResult, bruteResult: solutionResult };
    }

    return {
      solutionResult,
      bruteResult: await bruteProgram.run({ inputText, abortSignal }),
    };
  };

  let currentJobs = jobs;
  let generatedCount = 0;
  let hasGeneratorStopped = false;
  let generating: Promise<void> | undefined;
  let generatorError: { reason: unknown } | undefined;
  const generatorAbort = new AbortController();
  const rounds: StressRound[] = [];

  const startComparing = (round: StressRound) => {
    round.abortController = new AbortController();
    round.comparison = compare(round.inputText, round.abortController.signal);
    round.comparison.catch(() => undefined);
    return round.comparison;
  };

  const stopComparing = async () => {
    const running = rounds.map((round) => round.comparison);
    rounds.forEach((round) => {
      round.abortController?.abort();
      round.comparison = undefined;
    });
    await Promise.allSettled(running);
  };

  const generateRound = async () => {
    const iteration = generatedCount + 1;
    generatedCount = iteration;
    const round: StressRound = {
      iteration,
      ...(await generate(getSize(iteration), generatorAbort.signal)),
    };
    rounds.push(round);

    if (describeGeneratorFailure(round.generatorResult)) {
      hasGeneratorStopped = true;
    } else if (currentJobs > 1) {
      startComparing(round);
    }
  };

  const generateAhead = (limit: number) => {
    if (
      generating ||
      hasGeneratorStopped ||
      generatorAbort.signal.aborted ||
      rounds.length >= limit ||
      generatedCount >= iterations
    ) {
      return;
    }

    generating = generateRound()
      .catch((reason: unknown) => {
        hasGeneratorStopped = true;
        generatorError = { reason };
      })
      .then(() => {
        generating = undefined;

        if (currentJobs > 1) {
          generateAhead(currentJobs - 1);
        }
      });
  };

  const takeRound = async () => {
    generateAhead(currentJobs);

    while (rounds.length === 0) {
      if (!generating) {
        if (generatorError) {
          throw generatorError.reason;
        }
        return undefined;
      }

      await generating;
    }

    const round = rounds.shift();

    if (currentJobs > 1) {
      generateAhead(currentJobs - 1);
    }

    return round;
  };

  try {
    for (
      let round = await takeRound();
      round !== undefined;
      round = await takeRound()
    ) {
      const { iteration } = round;
      let generatorFailure = describeGeneratorFailure(round.generatorResult);

      if (round.generatorResult?.timedOut && currentJobs > 1) {
        Object.assign(round, await generate(getSize(iteration)));
        generatorFailure = describeGeneratorFailure(round.generatorResult);
        currentJobs = 1;
        hasGeneratorStopped = false;
      }

      const { generatorResult, inputText } = round;

      if (generatorFailure) {
        return await fail({
          ...generatorFailure,
          iteration,
          inputText,
          generatorResult,
        });
      }

      let runs = await (round.comparison ?? startComparing(round));
      let failure = describeStressFailure(runs);

      if (failure && currentJobs > 1) {
        currentJobs = 1;
        await stopComparing();
        runs = await compare(inputText);
        failure = describeStressFailure(runs);
      }

      if (failure) {
        const failed: FailedRound = {
          inputText,
          generatorResult,
          runs,
          failure,
        };

        if (!(request.findSmallest ?? recipe !== null)) {
          return await fail({
            ...failure,
            iteration,
            inputText,
            generatorResult,
            ...runs,
          });
        }

        currentJobs = 1;
        generatorAbort.abort();
        await generating;
        await stopComparing();
        const smallest = await findSmallerFailure(failed);
        return await fail({
          ...smallest.failure,
          iteration,
          inputText: smallest.inputText,
          comparedFailures: smallest.comparedFailures,
          generatorResult: smallest.generatorResult,
          ...smallest.runs,
        });
      }
    }

    return {
      totalIterations: iterations,
      completedIterations: iterations,
      success: true,
    };
  } finally {
    generatorAbort.abort();
    await generating;
    await stopComparing();
    await Promise.all(programs.map((program) => program.release()));
  }
}

export { formatDurationMs, normalizeOutput };
