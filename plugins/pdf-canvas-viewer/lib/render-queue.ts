export type RenderJob = (signal: AbortSignal) => Promise<void>;
/** Lower runs first; read when a slot frees up, so it reflects the current scroll. */
export type RenderPriority = () => number;

interface Entry {
  job: RenderJob;
  priority: RenderPriority;
  controller: AbortController;
}

/**
 * Runs page renders one (or a few) at a time, the page closest to the screen
 * first. Cancelling a queued job drops it; cancelling a running one aborts
 * its signal, which the job uses to cancel the pdf.js render task. This keeps
 * a fast fling through a long document from starting dozens of renders, and
 * the page on screen from waiting behind pages above it.
 */
export class RenderQueue {
  readonly #concurrency: number;
  #pending: Entry[] = [];
  #running = 0;
  #scheduled = false;

  constructor(concurrency = 1) {
    this.#concurrency = Math.max(1, concurrency);
  }

  get size(): number {
    return this.#pending.length;
  }

  get running(): number {
    return this.#running;
  }

  /** Queues a job; the returned function cancels it. */
  enqueue(job: RenderJob, priority: RenderPriority = () => 0): () => void {
    const entry: Entry = { job, priority, controller: new AbortController() };
    this.#pending.push(entry);
    // Start on the next microtask: every page enqueued in the same React
    // commit is then in the list, and the closest one wins.
    if (!this.#scheduled) {
      this.#scheduled = true;
      queueMicrotask(() => {
        this.#scheduled = false;
        this.#pump();
      });
    }
    return () => {
      entry.controller.abort();
      const index = this.#pending.indexOf(entry);
      if (index !== -1) this.#pending.splice(index, 1);
    };
  }

  /**
   * Drops every queued job. Running jobs are cancelled by their owners; the
   * queue keeps accepting work, so a remounted viewer can reuse it.
   */
  clear(): void {
    for (const entry of this.#pending) entry.controller.abort();
    this.#pending = [];
  }

  #takeNext(): Entry | undefined {
    let best = -1;
    let bestPriority = Number.POSITIVE_INFINITY;
    for (let index = 0; index < this.#pending.length; index += 1) {
      let priority: number;
      try {
        priority = this.#pending[index]!.priority();
      } catch {
        priority = Number.POSITIVE_INFINITY;
      }
      if (best === -1 || priority < bestPriority) {
        best = index;
        bestPriority = priority;
      }
    }
    return best === -1 ? undefined : this.#pending.splice(best, 1)[0];
  }

  #pump(): void {
    while (this.#running < this.#concurrency && this.#pending.length > 0) {
      const entry = this.#takeNext()!;
      if (entry.controller.signal.aborted) continue;
      this.#running += 1;
      let run: Promise<void>;
      try {
        run = entry.job(entry.controller.signal);
      } catch (error) {
        run = Promise.reject(error);
      }
      run
        .catch(() => {
          // Jobs report their own failures; a rejection must not stall the queue.
        })
        .finally(() => {
          this.#running -= 1;
          this.#pump();
        });
    }
  }
}
