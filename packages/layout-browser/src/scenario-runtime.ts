import { createTestClock } from "@paneform/layout/testing";
import { Effect, Fiber, Scheduler } from "effect";

type Task = { readonly priority: number; readonly run: () => void };

/** Step-controlled scheduler: queued tasks run only when `step()` is called. */
class ControlledScheduler implements Scheduler.Scheduler {
  readonly executionMode = "async" as const;
  private tasks: Task[] = [];

  shouldYield(_fiber: Fiber.Fiber<unknown, unknown>): boolean {
    return false;
  }

  makeDispatcher(): Scheduler.SchedulerDispatcher {
    return {
      scheduleTask: (run, priority) => {
        let index = this.tasks.length;
        while (index > 0 && this.tasks[index - 1]!.priority > priority) {
          index -= 1;
        }
        this.tasks.splice(index, 0, { priority, run });
      },
      flush: () => {
        while (this.tasks.length > 0) this.step();
      },
    };
  }

  step(): void {
    const tasks = this.tasks;
    this.tasks = [];
    for (const task of tasks) task.run();
  }

  hasPending(): boolean {
    return this.tasks.length > 0;
  }
}

/** Own all engine scheduling so deadline sleeps cannot race runnable work. */
export function createScenarioRuntime() {
  const clock = createTestClock();
  const scheduler = new ControlledScheduler();

  const drain = async (): Promise<void> => {
    const deadline = clock.now() + 120_000;
    for (let turn = 0; turn < 100_000; turn += 1) {
      scheduler.step();
      await Promise.resolve();
      if (scheduler.hasPending()) continue;
      const next = clock.nextWake();
      if (next === null) return;
      if (next > deadline) throw new Error("Scenario exceeded its virtual-time budget");
      clock.advanceTo(next);
    }
    throw new Error("Scenario did not settle within its scheduling budget");
  };

  const run = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
    const fiber = Effect.runFork(effect, { scheduler });
    try {
      await drain();
      const exit = fiber.pollUnsafe();
      if (exit === undefined) throw new Error("Scenario stalled while waiting for engine work");
      return Effect.runSync(exit);
    } catch (error) {
      const interruption = Effect.runFork(Fiber.interrupt(fiber), { scheduler });
      try {
        await drain();
        if (interruption.pollUnsafe() === undefined) throw new Error("Scenario cleanup stalled");
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Scenario execution and cleanup failed");
      }
      throw error;
    }
  };

  return { clock, run, drain };
}
