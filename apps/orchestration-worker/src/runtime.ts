export interface WorkerFlags {
  dispatch: boolean;
  loop: boolean;
  taskReminders: boolean;
  scheduledTasks: boolean;
}

interface RuntimeDependencies {
  flags: WorkerFlags;
  publishOutbox(): Promise<unknown>;
  dispatch(): Promise<unknown>;
  scheduleScheduledTasks(): Promise<unknown>;
  scheduleLoops(): Promise<unknown>;
  recover(): Promise<unknown>;
  deliverTaskReminders(): Promise<unknown>;
  maintenance?(signal: AbortSignal): Promise<unknown>;
  onMaintenanceError?(failureType: string): void;
  signal?: AbortSignal;
}

export function createWorkerIteration(input: RuntimeDependencies) {
  const controller = new AbortController();
  let inFlight: Promise<void> | undefined;
  let nextMaintenanceAt = 0;
  const abort = () => controller.abort();
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const iteration = async () => {
    if (controller.signal.aborted) return;
    if (input.flags.loop && input.maintenance && !inFlight && Date.now() >= nextMaintenanceAt) {
      inFlight = Promise.resolve().then(() => input.maintenance!(controller.signal))
        .then(() => undefined, () => {
          // Never include dependency errors: HTTP responses can contain secrets.
          try { input.onMaintenanceError?.("knowledge_index_dispatch_failed"); } catch { /* keep the task collected */ }
        }).finally(() => {
          inFlight = undefined;
          nextMaintenanceAt = Date.now() + 5_000;
        });
    }
    await input.publishOutbox();
    if (input.flags.taskReminders) await input.deliverTaskReminders();
    if (input.flags.dispatch) await input.dispatch();
    if (input.flags.scheduledTasks) await input.scheduleScheduledTasks();
    if (input.flags.loop) await input.scheduleLoops();
    await input.recover();
  };
  return Object.assign(iteration, {
    close: async () => {
      abort();
      input.signal?.removeEventListener("abort", abort);
      // Cancellation is cooperative; a non-cooperative dependency must settle
      // before shutdown can finish. Never detach it or permit an overlapping run.
      await inFlight;
    },
  });
}

function isEnabled(value: string | undefined): boolean {
  return value?.toLowerCase() === "true";
}

export function readWorkerFlags(environment: NodeJS.ProcessEnv = process.env): WorkerFlags {
  return {
    dispatch: isEnabled(environment.HUMANTHREAD_ORCHESTRATION_DISPATCH),
    loop: isEnabled(environment.HUMANTHREAD_ORCHESTRATION_LOOP),
    taskReminders: isEnabled(environment.HUMANTHREAD_TASK_REMINDERS),
    scheduledTasks: isEnabled(environment.HUMANTHREAD_ORCHESTRATION_SCHEDULED_TASKS),
  };
}
