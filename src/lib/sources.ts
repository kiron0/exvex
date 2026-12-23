import type { Dirent } from "fs";
import { readdir, readFile, stat } from "fs/promises";
import { dirname, isAbsolute, join, resolve } from "path";
import type { SupportedLanguage } from "../interface";

const IGNORED_DIRECTORIES = new Set(["node_modules", "target"]);
const UNREADABLE_CODES = new Set(["EACCES", "EPERM", "ENOENT"]);
const INCLUDE_PATTERN = /^[ \t]*#[ \t]*include[ \t]*(["<])([^">\r\n]+)[">]/gm;
const INCLUDE_PATH_FLAGS = ["-iquote", "-isystem", "-I"];
const MULTI_FILE_EXTENSIONS: Partial<Record<SupportedLanguage, string>> = {
  java: ".java",
  go: ".go",
  kotlin: ".kt",
};

async function readDirectory(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (UNREADABLE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
      return [];
    }

    throw error;
  }
}

async function listFiles(
  directory: string,
  extension: string,
  isRecursive: boolean,
): Promise<string[]> {
  const files: string[] = [];

  for (const entry of await readDirectory(directory)) {
    const path = join(directory, entry.name);

    if (entry.isFile() && entry.name.endsWith(extension)) {
      files.push(path);
      continue;
    }

    if (
      isRecursive &&
      entry.isDirectory() &&
      !entry.name.startsWith(".") &&
      !IGNORED_DIRECTORIES.has(entry.name)
    ) {
      files.push(...(await listFiles(path, extension, isRecursive)));
    }
  }

  return files;
}

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function getIncludeDirectories(compileArgs: string[], cwd: string) {
  const directories: string[] = [];

  compileArgs.forEach((arg, index) => {
    const flag = INCLUDE_PATH_FLAGS.find((prefix) => arg.startsWith(prefix));

    if (!flag) {
      return;
    }

    const value = arg.slice(flag.length) || compileArgs[index + 1];

    if (value) {
      directories.push(resolve(cwd, value));
    }
  });

  return directories;
}

async function getIncludedFiles(
  entryPath: string,
  compileArgs: string[],
  cwd: string,
) {
  const includeDirectories = getIncludeDirectories(compileArgs, cwd);
  const files = new Set([entryPath]);

  for (const file of files) {
    const content = await readFile(file, "utf8");

    for (const [, delimiter, name] of content.matchAll(INCLUDE_PATTERN)) {
      const candidates = isAbsolute(name!)
        ? [name!]
        : [
            ...(delimiter === '"' ? [dirname(file)] : []),
            ...includeDirectories,
          ].map((directory) => join(directory, name!));

      for (const candidate of candidates) {
        if (files.has(candidate) || (await isFile(candidate))) {
          files.add(candidate);
          break;
        }
      }
    }
  }

  return [...files].sort();
}

export async function getCompilationSourceFiles(
  entryPath: string,
  language: SupportedLanguage,
) {
  const extension = MULTI_FILE_EXTENSIONS[language];

  if (!extension) {
    return [entryPath];
  }

  const files = (
    await listFiles(dirname(entryPath), extension, language !== "go")
  ).filter((file) => language !== "go" || !file.endsWith("_test.go"));

  return [...new Set([...files, entryPath])].sort();
}

export async function getSignatureSourceFiles(
  entryPath: string,
  language: SupportedLanguage,
  compileArgs: string[],
  cwd: string,
) {
  if (language === "c" || language === "cpp") {
    return await getIncludedFiles(entryPath, compileArgs, cwd);
  }

  if (language === "rust") {
    const files = await listFiles(dirname(entryPath), ".rs", true);
    return [...new Set([...files, entryPath])].sort();
  }

  return await getCompilationSourceFiles(entryPath, language);
}
