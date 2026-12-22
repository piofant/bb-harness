import { describe, expect, it } from "vitest";
import { RenderQueue } from "../lib/render-queue";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("RenderQueue", () => {
  it("runs one job at a time in request order", async () => {
    const queue = new RenderQueue(1);
    const order: string[] = [];
    const first = deferred();
    queue.enqueue(async () => {
      order.push("a:start");
      await first.promise;
      order.push("a:end");
    });
    queue.enqueue(async () => {
      order.push("b");
    });
    await tick();
    expect(order).toEqual(["a:start"]);
    expect(queue.running).toBe(1);
    expect(queue.size).toBe(1);
    first.resolve();
    await tick();
    expect(order).toEqual(["a:start", "a:end", "b"]);
  });

  it("drops a cancelled queued job and aborts a running one", async () => {
    const queue = new RenderQueue(1);
    const ran: string[] = [];
    let runningSignal: AbortSignal | null = null;
    const gate = deferred();
    const cancelRunning = queue.enqueue(async (signal) => {
      runningSignal = signal;
      await gate.promise;
    });
    const cancelQueued = queue.enqueue(async () => {
      ran.push("queued");
    });
    await tick(); // jobs start on the next microtask
    expect(runningSignal).not.toBeNull();
    cancelQueued();
    cancelRunning();
    expect(runningSignal!.aborted).toBe(true);
    gate.resolve();
    await tick();
    expect(ran).toEqual([]);
    expect(queue.running).toBe(0);
  });

  it("keeps going after a job fails or throws synchronously", async () => {
    const queue = new RenderQueue(1);
    const ran: string[] = [];
    queue.enqueue(async () => {
      throw new Error("boom");
    });
    queue.enqueue((() => {
      throw new Error("sync boom");
    }) as never);
    queue.enqueue(async () => {
      ran.push("after");
    });
    await tick();
    await tick();
    expect(ran).toEqual(["after"]);
  });

  it("clear() drops queued work but still accepts new jobs", async () => {
    const queue = new RenderQueue(1);
    const gate = deferred();
    const ran: string[] = [];
    let runningSignal: AbortSignal | null = null;
    queue.enqueue((signal) => {
      runningSignal = signal;
      return gate.promise;
    });
    await tick(); // the first job is running now
    queue.enqueue(async () => {
      ran.push("dropped");
    });
    queue.clear();
    expect(runningSignal!.aborted).toBe(false); // clear() leaves the running job to its owner
    queue.enqueue(async () => {
      ran.push("new");
    });
    gate.resolve();
    await tick();
    await tick();
    expect(ran).toEqual(["new"]);
  });
});

describe("RenderQueue priority", () => {
  it("starts the job closest to the screen first, read when a slot frees", async () => {
    const queue = new RenderQueue(1);
    const order: string[] = [];
    const distances: Record<string, number> = { far: 900, near: 0, mid: 300 };
    for (const name of ["far", "near", "mid"]) {
      queue.enqueue(async () => {
        order.push(name);
      }, () => distances[name]!);
    }
    await tick();
    await tick();
    expect(order).toEqual(["near", "mid", "far"]);
  });

  it("treats a throwing priority as lowest", async () => {
    const queue = new RenderQueue(1);
    const order: string[] = [];
    queue.enqueue(async () => {
      order.push("broken");
    }, () => {
      throw new Error("detached");
    });
    queue.enqueue(async () => {
      order.push("ok");
    }, () => 10);
    await tick();
    await tick();
    expect(order).toEqual(["ok", "broken"]);
  });
});
