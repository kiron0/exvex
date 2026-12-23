import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { once } from "events";
import { createServer, request } from "http";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getFolderName,
  parseProblem,
  receiveProblems,
  saveProblem,
  type Problem,
} from "../src/cli/fetch";
import { watchAndJudge } from "../src/cli/watch";
import type { JudgeSummary } from "../src/interface";
import { runJudge } from "../src/lib";

const PORT = 28431;
const directories: string[] = [];
const problem = {
  name: "A. Sum",
  url: "https://example.com",
  timeLimit: 1500,
  tests: [
    { input: "1 2\n", output: "3\n" },
    { input: "4 5", output: "9" },
  ],
  batch: { id: "x", size: 1 },
};

async function createDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "exvex-live-"));
  directories.push(directory);
  return directory;
}

function send(
  body: string,
  headers: Record<string, string> = {},
  host = "127.0.0.1",
) {
  return new Promise<number | undefined>((resolve, reject) => {
    const call = request(
      {
        host,
        port: PORT,
        method: "POST",
        headers: {
          host: `localhost:${PORT}`,
          "content-type": "application/json",
          ...headers,
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    call.on("error", reject);
    call.end(body);
  });
}

async function waitFor(isDone: () => boolean) {
  for (let attempt = 0; attempt < 150 && !isDone(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  expect(isDone()).toBe(true);
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("problems from the browser", () => {
  it("accepts the extension and refuses websites", async () => {
    const received: Problem[] = [];
    let isReady = false;
    const done = receiveProblems({
      ports: [PORT],
      abortSignal: new AbortController().signal,
      onReady: () => {
        isReady = true;
      },
      onProblem: async (item) => {
        received.push(item);
      },
    });
    await waitFor(() => isReady);
    const body = JSON.stringify(problem);

    expect(await send(body, { origin: "https://evil.example" })).toBe(403);
    expect(await send(body, { origin: "null" })).toBe(403);
    expect(await send(body, { host: "evil.example" })).toBe(403);
    expect(await send(body, { "content-type": "text/plain" })).toBe(405);
    expect(await send("[]")).toBe(400);
    expect(received).toHaveLength(0);
    expect(await send(body, { origin: "chrome-extension://abc" })).toBe(200);
    expect(await done).toBe(1);
    expect(received[0]?.name).toBe("A. Sum");
  });

  it("skips a port that another tool uses", async () => {
    const other = createServer().listen(PORT + 1, "127.0.0.1");
    await once(other, "listening");
    const controller = new AbortController();
    let openPort = 0;

    try {
      await receiveProblems({
        ports: [PORT + 1, PORT + 2],
        abortSignal: controller.signal,
        onReady: (port) => {
          openPort = port;
          setImmediate(() => controller.abort());
        },
        onProblem: async () => undefined,
      });
    } finally {
      other.close();
    }

    expect(openPort).toBe(PORT + 2);
  });

  it("saves the samples and the time limit", async () => {
    const cwd = await createDirectory();

    const saved = await saveProblem(parseProblem(JSON.stringify(problem)), {
      cwd,
      language: "python",
      position: 1,
    });

    expect(saved).toMatchObject({ folder: "a-sum", sampleCount: 2 });
    const read = (name: string) => readFile(join(cwd, "a-sum", name), "utf8");
    expect(await read("input.txt")).toBe("1 2\n---\n4 5\n");
    expect(await read("output.txt")).toBe("3\n---\n9\n");
    expect(JSON.parse(await read("exvex.config.json"))).toEqual({
      timeout: 1500,
    });
  });

  it("never replaces a solution you already wrote", async () => {
    const cwd = await createDirectory();
    const save = () =>
      saveProblem(parseProblem(JSON.stringify(problem)), {
        cwd,
        language: "python",
        position: 1,
      });
    await save();
    await writeFile(join(cwd, "a-sum/main.py"), "mine");

    await save();

    expect(await readFile(join(cwd, "a-sum/main.py"), "utf8")).toBe("mine");
  });

  it.each([
    ["../../etc/passwd", "etc-passwd"],
    ["C. Évil & Co.", "c-evil-co"],
    ["問題", "problem-7"],
    ["a".repeat(200), "a".repeat(60)],
  ])("turns %j into a safe folder name", (name, folder) => {
    expect(getFolderName(name, 7)).toBe(folder);
  });
});

describe("watch", () => {
  it("tests again after a change and stops when asked", async () => {
    const cwd = await createDirectory();
    await writeFile(join(cwd, "main.js"), "console.log(1)");
    await writeFile(join(cwd, "input.txt"), "\n");
    await writeFile(join(cwd, "output.txt"), "2\n");
    const summaries: JudgeSummary[] = [];
    const controller = new AbortController();
    const watching = watchAndJudge({
      cwd,
      isTty: false,
      judge: runJudge,
      log: () => undefined,
      logSummary: (summary) => summaries.push(summary),
      abortSignal: controller.signal,
    });

    await waitFor(() => summaries.length === 1);
    expect(summaries[0]?.passed).toBe(0);
    await writeFile(join(cwd, "main.js"), "console.log(2)");
    await waitFor(() => summaries.at(-1)?.passed === 1);
    controller.abort();
    await watching;
  }, 15000);
});
