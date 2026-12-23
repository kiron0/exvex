import { setTimeout } from "timers/promises";

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const TEMPORARY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class ResponseError extends Error {
  constructor(readonly status: number) {
    super(`the server answered with status ${status}`);
  }
}

function canRetry(error: unknown) {
  return (
    !(error instanceof ResponseError) || TEMPORARY_STATUSES.has(error.status)
  );
}

export async function withRetries<Result>(
  run: () => Promise<Result>,
): Promise<Result> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !canRetry(error)) {
        throw error;
      }

      await setTimeout(RETRY_DELAY_MS * attempt);
    }
  }
}
