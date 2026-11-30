import type { DispatchedTask } from "./dispatcher";

export interface TaskStore {
  get(taskId: string): Promise<DispatchedTask | null>;
  put(task: DispatchedTask): Promise<void>;
  list(): Promise<readonly DispatchedTask[]>;
}

export function createMemoryTaskStore(): TaskStore {
  const tasks = new Map<string, DispatchedTask>();
  return {
    async get(taskId) {
      const task = tasks.get(taskId);
      return task ? structuredClone(task) : null;
    },
    async put(task) {
      tasks.set(task.taskId, structuredClone(task));
    },
    async list() {
      return [...tasks.values()].map((task) => structuredClone(task));
    },
  };
}
