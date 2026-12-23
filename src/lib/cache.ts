import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "fs/promises";
import { basename, dirname, join } from "path";
import { setTimeout } from "timers/promises";
import { trackTemporaryPath, untrackTemporaryPath } from "./process";

const MAX_CACHED_BUILDS = 50;
const ABANDONED_BUILD_AGE_MS = 24 * 60 * 60 * 1000;
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 60;
const LOCKED_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const CACHED_BUILD_PATTERN = /^[0-9a-f]{16}$/;
const UNFINISHED_BUILD_PATTERN = /^[0-9a-f]{16}\.tmp-/;

export async function createBuildDirectory(cacheDirectory: string) {
  await mkdir(dirname(cacheDirectory), { recursive: true });
  const directory = await mkdtemp(`${cacheDirectory}.tmp-`);
  trackTemporaryPath(directory);
  return directory;
}

export async function discardBuildDirectory(directory: string) {
  await rm(directory, { recursive: true, force: true });
  untrackTemporaryPath(directory);
}

async function moveBuild(directory: string, cacheDirectory: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(directory, cacheDirectory);
      return true;
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;

      if (await hasFiles(cacheDirectory)) {
        return false;
      }

      if (!LOCKED_CODES.has(code) || attempt === RENAME_ATTEMPTS) {
        throw error;
      }

      await setTimeout(RENAME_RETRY_MS * attempt);
    }
  }
}

export async function saveBuild(directory: string, cacheDirectory: string) {
  if (!(await moveBuild(directory, cacheDirectory))) {
    await discardBuildDirectory(directory);
    return;
  }

  untrackTemporaryPath(directory);
  await removeOldBuilds(dirname(cacheDirectory), basename(cacheDirectory));
}

async function hasFiles(directory: string) {
  try {
    return (await readdir(directory)).length > 0;
  } catch {
    return false;
  }
}

export async function markBuildAsUsed(directory: string) {
  const now = new Date();
  await utimes(directory, now, now).catch(() => undefined);
}

async function getModifiedTime(path: string) {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

async function removeOldBuilds(cacheBaseDir: string, newestName: string) {
  const entries = await readdir(cacheBaseDir, { withFileTypes: true }).catch(
    () => [],
  );
  const builds = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== newestName &&
          (CACHED_BUILD_PATTERN.test(entry.name) ||
            UNFINISHED_BUILD_PATTERN.test(entry.name)),
      )
      .map(async ({ name }) => ({
        name,
        modifiedAt: await getModifiedTime(join(cacheBaseDir, name)),
      })),
  );
  const abandoned = builds.filter(
    ({ name, modifiedAt }) =>
      UNFINISHED_BUILD_PATTERN.test(name) &&
      Date.now() - modifiedAt > ABANDONED_BUILD_AGE_MS,
  );
  const outdated = builds
    .filter(({ name }) => CACHED_BUILD_PATTERN.test(name))
    .sort((left, right) => right.modifiedAt - left.modifiedAt)
    .slice(MAX_CACHED_BUILDS - 1);

  await Promise.all(
    [...abandoned, ...outdated].map(({ name }) =>
      rm(join(cacheBaseDir, name), { recursive: true, force: true }).catch(
        () => undefined,
      ),
    ),
  );
}
