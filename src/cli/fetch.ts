import { mkdir, stat, writeFile } from "fs/promises";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from "http";
import { join } from "path";
import type { SupportedLanguage } from "../interface";
import { CONFIG_FILENAME, DEFAULT_TIMEOUT_MS } from "../utils";
import { getDefaultEntryFile, initProject } from "./init";

export const COMPANION_PORTS = [10045, 10043, 10042, 6174, 4244, 1327, 27121];
const MAX_PROBLEM_BYTES = 32 * 1024 * 1024;
const MAX_FOLDER_LENGTH = 60;
const MAX_TIME_LIMIT_MS = 10 * 60 * 1000;
const LOCAL_ADDRESSES = ["127.0.0.1", "::1"];
const UNAVAILABLE_ADDRESS_CODES = new Set([
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EINVAL",
]);
const SEPARATOR_LINE = /^\s*---\s*$/m;

export interface Problem {
  name: string;
  url: string;
  timeLimitMs: number;
  samples: { input: string; output: string }[];
  batch: { id: string; size: number };
}

export interface SavedProblem {
  name: string;
  folder: string;
  sampleCount: number;
  skippedSamples: number;
  timeLimitMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseProblem(content: string): Problem {
  const data: unknown = JSON.parse(content);

  if (!isRecord(data) || typeof data.name !== "string") {
    throw new Error("The browser sent something that is not a problem.");
  }

  const batch = isRecord(data.batch) ? data.batch : {};
  const tests = Array.isArray(data.tests) ? data.tests : [];
  const timeLimit = Number(data.timeLimit);

  return {
    name: data.name,
    url: typeof data.url === "string" ? data.url : "",
    timeLimitMs:
      Number.isFinite(timeLimit) && timeLimit > 0
        ? Math.min(Math.round(timeLimit), MAX_TIME_LIMIT_MS)
        : DEFAULT_TIMEOUT_MS,
    samples: tests.filter(isRecord).map(({ input, output }) => ({
      input: typeof input === "string" ? input : "",
      output: typeof output === "string" ? output : "",
    })),
    batch: {
      id: typeof batch.id === "string" ? batch.id : "",
      size:
        typeof batch.size === "number" && batch.size > 0
          ? Math.floor(batch.size)
          : 1,
    },
  };
}

export function getFolderName(name: string, position: number) {
  const folder = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_FOLDER_LENGTH)
    .replace(/^-+|-+$/g, "");
  return folder || `problem-${position}`;
}

async function exists(path: string) {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

function joinSamples(samples: string[]) {
  return samples.map((sample) => `${sample.trimEnd()}\n`).join("---\n");
}

export async function saveProblem(
  problem: Problem,
  {
    cwd,
    language,
    position,
  }: { cwd: string; language: SupportedLanguage; position: number },
): Promise<SavedProblem> {
  const folder = getFolderName(problem.name, position);
  const directory = join(cwd, folder);

  if (!(await exists(join(directory, getDefaultEntryFile(language))))) {
    await mkdir(directory, { recursive: true });
    await initProject({
      cwd: directory,
      language,
      preset: "test",
      force: true,
    });
  }

  const usable = problem.samples.filter(
    ({ input, output }) =>
      !SEPARATOR_LINE.test(input) && !SEPARATOR_LINE.test(output),
  );
  await writeFile(
    join(directory, "input.txt"),
    joinSamples(usable.map(({ input }) => input)),
  );
  await writeFile(
    join(directory, "output.txt"),
    joinSamples(usable.map(({ output }) => output)),
  );

  const configPath = join(directory, CONFIG_FILENAME);
  if (
    problem.timeLimitMs !== DEFAULT_TIMEOUT_MS &&
    !(await exists(configPath))
  ) {
    await writeFile(
      configPath,
      `${JSON.stringify({ timeout: problem.timeLimitMs }, null, 2)}\n`,
    );
  }

  return {
    name: problem.name,
    folder,
    sampleCount: usable.length,
    skippedSamples: problem.samples.length - usable.length,
    timeLimitMs: problem.timeLimitMs,
  };
}

function isFromWebsite({ headers }: IncomingMessage) {
  const { origin = "", host = "" } = headers;
  const isLocalHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(
    host,
  );
  return !isLocalHost || /^https?:|^null$/i.test(origin);
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    size += (chunk as Buffer).length;

    if (size > MAX_PROBLEM_BYTES) {
      throw new Error("The problem is too large.");
    }

    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function listenOn(server: Server, port: number, host: string) {
  return await new Promise<string | null>((resolvePromise) => {
    const fail = ({ code = "" }: NodeJS.ErrnoException) => resolvePromise(code);
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      resolvePromise(null);
    });
  });
}

async function listen(handle: RequestListener, port: number) {
  const servers: Server[] = [];
  let isBusy = false;

  for (const host of LOCAL_ADDRESSES) {
    const server = createServer(handle);
    const errorCode = await listenOn(server, port, host);

    if (errorCode === null) {
      servers.push(server);
    } else if (!UNAVAILABLE_ADDRESS_CODES.has(errorCode)) {
      isBusy = true;
    }
  }

  if (isBusy || servers.length === 0) {
    servers.forEach((server) => server.close());
    return null;
  }

  return servers;
}

export async function receiveProblems({
  ports,
  abortSignal,
  onReady,
  onProblem,
}: {
  ports: number[];
  abortSignal: AbortSignal;
  onReady: (port: number) => void;
  onProblem: (problem: Problem, position: number) => Promise<void>;
}) {
  let finish: () => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const finished = new Promise<void>((resolvePromise, rejectPromise) => {
    finish = resolvePromise;
    fail = rejectPromise;
  });
  finished.catch(() => undefined);
  let received = 0;
  let queue = Promise.resolve();

  const handle: RequestListener = (request, response) => {
    const answer = (status: number) => {
      response.writeHead(status, { connection: "close" }).end();
    };

    if (isFromWebsite(request)) {
      answer(403);
      return;
    }

    if (
      request.method !== "POST" ||
      !request.headers["content-type"]?.startsWith("application/json")
    ) {
      answer(405);
      return;
    }

    readBody(request)
      .then(parseProblem)
      .then((problem) => {
        answer(200);
        received += 1;
        const position = received;
        queue = queue
          .then(() => onProblem(problem, position))
          .then(() => {
            if (position >= problem.batch.size) {
              finish();
            }
          })
          .catch(fail);
      })
      .catch(() => answer(400));
  };

  let servers: Server[] | null = null;
  let port: number | undefined;
  for (const candidate of ports) {
    servers = await listen(handle, candidate);

    if (servers) {
      port = candidate;
      break;
    }
  }

  if (port === undefined) {
    throw new Error(
      `Port ${ports.join(", ")} is in use. Close the other tool, or choose a port with --port.`,
    );
  }

  abortSignal.addEventListener("abort", () => finish(), { once: true });
  onReady(port);

  try {
    await finished;
  } finally {
    servers?.forEach((server) => {
      server.close();
      server.closeAllConnections();
    });
  }

  return received;
}
