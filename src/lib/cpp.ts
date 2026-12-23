import { createHash } from "crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { dirname, join } from "path";
import { getExvexHome } from "../toolchains/home";
import type { ToolCommand } from "../toolchains/types";
import { runProcess } from "./process";
import { getSignatureSourceFiles } from "./sources";

const EVERYTHING_PATTERN = /^[ \t]*#[ \t]*include[ \t]*<bits\/stdc\+\+\.h>/m;
const PRECOMPILED_PROBLEM_PATTERN = /\bpch\b|precompiled|module file/i;
const PRECOMPILE_TIMEOUT_MS = 60000;
const VERSION_TIMEOUT_MS = 10000;
const MAX_PRECOMPILED_HEADERS = 4;
const STANDARD_HEADERS =
  "cassert cctype cerrno cfenv cfloat cinttypes climits clocale cmath csetjmp csignal cstdarg cstddef cstdint cstdio cstdlib cstring ctime cwchar cwctype algorithm any array atomic barrier bit bitset charconv chrono codecvt compare complex concepts condition_variable coroutine deque exception execution expected filesystem flat_map flat_set forward_list fstream functional future generator initializer_list iomanip ios iosfwd iostream istream iterator latch limits list locale map mdspan memory memory_resource mutex new numbers numeric optional ostream print queue random ranges ratio regex scoped_allocator semaphore set shared_mutex source_location span spanstream sstream stack stdexcept stop_token streambuf string string_view syncstream system_error thread tuple type_traits typeindex typeinfo unordered_map unordered_set utility valarray variant vector version";

const HEADER = [
  "#pragma once",
  ...STANDARD_HEADERS.split(" ").flatMap((name) => [
    `#if __has_include(<${name}>)`,
    `#include <${name}>`,
    "#endif",
  ]),
  "",
].join("\n");

const pendingHeaders = new Map<string, Promise<string | null>>();

export interface CppSupport {
  args: string[];
  precompiledArgs: string[];
}

export function isPrecompiledHeaderProblem(message: string) {
  return PRECOMPILED_PROBLEM_PATTERN.test(message);
}

async function includesEverything(
  entryPath: string,
  compileArgs: string[],
  cwd: string,
) {
  const files = await getSignatureSourceFiles(
    entryPath,
    "cpp",
    compileArgs,
    cwd,
  );

  for (const file of files) {
    if (EVERYTHING_PATTERN.test(await readFile(file, "utf8"))) {
      return true;
    }
  }

  return false;
}

async function writeHeader(includeDirectory: string) {
  const path = join(includeDirectory, "bits/stdc++.h");
  const current = await readFile(path, "utf8").catch(() => null);

  if (current !== HEADER) {
    await mkdir(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${process.pid}`;
    await writeFile(temporaryPath, HEADER);
    await rename(temporaryPath, path);
  }

  return path;
}

async function removeOldHeaders(directory: string) {
  const names = await readdir(directory);
  const files = await Promise.all(
    names.map(async (name) => ({
      path: join(directory, name),
      modifiedAt: (await stat(join(directory, name))).mtimeMs,
    })),
  );

  await Promise.all(
    files
      .sort((left, right) => right.modifiedAt - left.modifiedAt)
      .slice(MAX_PRECOMPILED_HEADERS)
      .map(({ path }) => rm(path, { force: true })),
  );
}

async function precompileHeader(
  tool: ToolCommand,
  compileArgs: string[],
  headerPath: string,
  cwd: string,
) {
  const [command = "", ...toolArgs] = tool.command;
  const run = (args: string[], timeoutMs: number) =>
    runProcess({
      command,
      args: [...toolArgs, ...args],
      cwd,
      timeoutMs,
      env: { ...process.env, ...tool.env },
      envPathPrepend: tool.pathPrepend,
    });
  const version = await run(["--version"], VERSION_TIMEOUT_MS);

  if (version.exitCode !== 0 || !version.stdout.includes("clang")) {
    return null;
  }

  const key = createHash("sha1")
    .update(
      [version.stdout, ...tool.command, ...compileArgs, HEADER].join("\0"),
    )
    .digest("hex")
    .slice(0, 16);
  const directory = join(getExvexHome(), "headers");
  const path = join(directory, `${key}.pch`);

  if (await stat(path).catch(() => null)) {
    return path;
  }

  await mkdir(directory, { recursive: true });
  const temporaryPath = `${path}.${process.pid}`;
  const result = await run(
    [...compileArgs, "-x", "c++-header", headerPath, "-o", temporaryPath],
    PRECOMPILE_TIMEOUT_MS,
  );

  if (result.exitCode !== 0) {
    await rm(temporaryPath, { force: true });
    return null;
  }

  await rename(temporaryPath, path);
  await removeOldHeaders(directory);
  return path;
}

export async function getCppSupport({
  entryPath,
  tool,
  compileArgs,
  cwd,
}: {
  entryPath: string;
  tool: ToolCommand;
  compileArgs: string[];
  cwd: string;
}): Promise<CppSupport> {
  const support: CppSupport = { args: [], precompiledArgs: [] };

  if (!(await includesEverything(entryPath, compileArgs, cwd))) {
    return support;
  }

  try {
    const includeDirectory = join(getExvexHome(), "include");
    const headerPath = await writeHeader(includeDirectory);
    support.args = ["-idirafter", includeDirectory];
    const key = [...tool.command, ...compileArgs].join("\0");
    const pending =
      pendingHeaders.get(key) ??
      precompileHeader(tool, compileArgs, headerPath, cwd).catch(() => null);
    pendingHeaders.set(key, pending);
    const precompiledPath = await pending;

    if (precompiledPath) {
      support.precompiledArgs = ["-include-pch", precompiledPath];
    }
  } catch {
    return support;
  }

  return support;
}
