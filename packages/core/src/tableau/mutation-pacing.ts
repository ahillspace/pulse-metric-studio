import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Bulk Tableau writes go out in small blocks. Each block must finish before a
 * short pause, then the next block starts, so a long batch never reaches
 * Tableau as one burst.
 */
export const TABLEAU_MUTATION_BLOCK_SIZE = 5;
export const TABLEAU_MUTATION_BLOCK_PAUSE_MS = 250;

/**
 * Response deadline for one dispatched Tableau write. Tableau caps writes per
 * site per minute and answers the excess with a 429 whose Retry-After ends
 * with that minute.
 *
 * Outside a mutation job this is also the whole write's deadline, so a single
 * write may wait out one full window and then be resent. Inside a job the wait
 * for permission to send has no deadline; each dispatched attempt still gets
 * only this long to answer.
 */
export const TABLEAU_MUTATION_TIMEOUT_MS = 90_000;

/**
 * Anomaly guard for one mutation job, and its only overall limit. A job that
 * reaches it stops exactly as if it had been cancelled.
 */
export const TABLEAU_MUTATION_JOB_LIMIT_MS = 2 * 60 * 60 * 1000;

export type TableauMutationStopReason = 'cancelled' | 'time_limit';

/**
 * A bulk write running as a server-side job. Writes sent inside it wait out
 * every Tableau throttle and resend until they succeed, fail for another
 * reason, or the job stops. Stopping never aborts a dispatched write: it only
 * keeps queued and later writes from being sent.
 */
export interface TableauMutationJob {
  /** Aborts when the job stops; its reason is the error each unsent write reports. */
  readonly signal: AbortSignal;
  /** Tableau answered a request in this job with a 429. */
  throttled(): void;
  /** The number of items the job reports on. */
  total(count: number): void;
  /** Items whose outcome is now final. */
  completed(count: number): void;
}

const jobs = new AsyncLocalStorage<TableauMutationJob>();

/** Runs `work` as a mutation job; every Tableau request it makes belongs to the job. */
export function runTableauMutationJob<T>(job: TableauMutationJob, work: () => Promise<T>): Promise<T> {
  return jobs.run(job, work);
}

export function currentTableauMutationJob(): TableauMutationJob | undefined {
  return jobs.getStore();
}

/** Progress reports for the current job; outside a job they do nothing. */
export const tableauMutationProgress = {
  total(count: number): void { jobs.getStore()?.total(count); },
  completed(count = 1): void { if (count > 0) jobs.getStore()?.completed(count); },
};

/** Waits `ms`, or less when the current job stops first. */
function pause(ms: number): Promise<void> {
  const signal = jobs.getStore()?.signal;
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Runs `worker` over `items` in blocks of {@link TABLEAU_MUTATION_BLOCK_SIZE},
 * waiting for every write in a block and then pausing before the next block.
 * Results keep input order. A stopped job or a local stop reported by
 * `isStopped` skips pauses only. Workers must report remaining items as
 * unsent without dispatching more writes.
 */
export async function runPacedMutationBlocks<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  isStopped?: () => boolean,
): Promise<R[]> {
  return new TableauMutationPacer().runBlocks(items, worker, isStopped);
}

/**
 * Shares one block limit across serial writes and groups of concurrent writes.
 * Await each call before starting the next.
 */
export class TableauMutationPacer {
  private scheduled = 0;

  private get pauseDue(): boolean {
    return this.scheduled > 0 && this.scheduled % TABLEAU_MUTATION_BLOCK_SIZE === 0;
  }

  async send<T>(write: () => Promise<T>): Promise<T> {
    if (this.pauseDue) await pause(TABLEAU_MUTATION_BLOCK_PAUSE_MS);
    this.scheduled++;
    return write();
  }

  /** Like runPacedMutationBlocks, filling any space left by earlier writes first. */
  async runBlocks<T, R>(
    items: readonly T[],
    worker: (item: T, index: number) => Promise<R>,
    isStopped?: () => boolean,
  ): Promise<R[]> {
    const results: R[] = [];
    while (results.length < items.length) {
      if (this.pauseDue && !isStopped?.()) await pause(TABLEAU_MUTATION_BLOCK_PAUSE_MS);
      const offset = results.length;
      const space = TABLEAU_MUTATION_BLOCK_SIZE - this.scheduled % TABLEAU_MUTATION_BLOCK_SIZE;
      const block = items.slice(offset, offset + space);
      this.scheduled += block.length;
      results.push(...await Promise.all(block.map((item, index) => worker(item, offset + index))));
    }
    return results;
  }
}
