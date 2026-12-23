import { availableParallelism } from "os";

const MAX_DEFAULT_JOBS = 8;

export function getDefaultJobs(cores = availableParallelism()) {
  return Math.min(MAX_DEFAULT_JOBS, Math.max(1, Math.floor(cores / 2)));
}

export async function mapInParallel<Item, Result>(
  items: readonly Item[],
  jobs: number,
  map: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let nextIndex = 0;
  let hasFailed = false;

  const work = async () => {
    while (!hasFailed && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;

      try {
        results[index] = await map(items[index]!);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    }
  };

  const outcomes = await Promise.allSettled(
    Array.from({ length: Math.min(jobs, items.length) }, work),
  );
  const failure = outcomes.find((outcome) => outcome.status === "rejected");

  if (failure) {
    throw failure.reason;
  }

  return results;
}
