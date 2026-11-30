import { z } from "zod";

const assignmentIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const taskShortIdSchema = z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u);
const taskShortIdPattern = /^[A-Z][A-Z0-9]{1,31}\d+$/u;
const taskPathSchema = z.string().trim().min(1).max(1_024).superRefine((value, context) => {
  const segments = value.split("/");
  if (
    !value.startsWith("/")
    || value.includes("\\")
    || segments.length !== 4
    || segments[0] !== ""
    || segments[1] !== "data"
    || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(segments[2] ?? "")
    || !taskShortIdPattern.test(segments[3] ?? "")
  ) {
    context.addIssue({
      code: "custom",
      message: "Task path must be /data/<project-slug>/<taskShortId>",
    });
  }
});
const modelEntrySchema = z.url()
  .trim()
  .max(1_024)
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  }, "Gateway model entry must be an HTTP(S) URL without credentials, query, or fragment");
const checkpointRefSchema = z.string().trim().min(1).max(512).refine((value) => (
  !value.startsWith("/")
  && !value.includes("\\")
  && !/^[a-z]:/iu.test(value)
  && value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
), "Checkpoint reference must remain inside the task workspace");

export const gatewayCapabilitySchema = z.string()
  .trim()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/u);

export const gatewayAssignmentSchema = z.object({
  version: z.literal(1),
  taskId: z.string().trim().min(1).max(191),
  slotId: assignmentIdSchema,
  taskShortId: taskShortIdSchema,
  taskPath: taskPathSchema,
  modelEntry: modelEntrySchema,
  capabilities: z.array(gatewayCapabilitySchema).max(128).transform((values) => (
    [...new Set(values)].sort()
  )),
  checkpointRef: checkpointRefSchema.nullable().optional(),
}).strict().superRefine((value, context) => {
  const shortId = value.taskPath.split("/").at(-1);
  if (shortId !== value.taskShortId) {
    context.addIssue({
      code: "custom",
      path: ["taskPath"],
      message: "Task path must end with the assignment task short ID",
    });
  }
});

export type GatewayAssignment = z.infer<typeof gatewayAssignmentSchema>;
