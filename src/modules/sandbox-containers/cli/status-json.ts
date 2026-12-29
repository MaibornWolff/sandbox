import { z } from "zod";
import type { ContainerSession } from "#platform/container-system/index.js";
import type {
  ContainerStatusInfo,
  SandboxStatus,
} from "../lifecycle/container-status.js";

// ---------------------------------------------------------------------------
// Contract of `sandbox status --json`
// ---------------------------------------------------------------------------

/**
 * A new field keeps the version. A rename, a removal, or a change of type or
 * meaning increments it.
 */
const STATUS_SCHEMA_VERSION = 1;

const sessionSchema = z.object({
  id: z.string().nullable(),
  pid: z.int(),
  startedAt: z.string(),
  command: z.array(z.string()).readonly().nullable(),
});

const containerSchema = z.object({
  containerId: z.string(),
  name: z.string(),
  project: z.object({ slug: z.string(), dir: z.string().nullable() }),
  image: z.string(),
  startedAt: z.string().nullable(),
  ready: z.boolean().nullable(),
  hash: z.string().nullable(),
  sessions: z.array(sessionSchema).nullable(),
});

export const statusSchema = z.object({
  schemaVersion: z.literal(STATUS_SCHEMA_VERSION),
  runtime: z.string(),
  containers: z.array(containerSchema),
});

type StatusDocument = z.infer<typeof statusSchema>;

type StatusDocumentContainer = z.infer<typeof containerSchema>;

type StatusDocumentSession = z.infer<typeof sessionSchema>;

function toSession(session: ContainerSession): StatusDocumentSession {
  return {
    id: session.id,
    pid: session.pid,
    startedAt: session.startedAt.toISOString(),
    command: session.command,
  };
}

function toContainer(container: ContainerStatusInfo): StatusDocumentContainer {
  return {
    containerId: container.id,
    name: container.name,
    project: { slug: container.projectSlug, dir: container.projectDir },
    image: container.image,
    startedAt: container.startedAt?.toISOString() ?? null,
    ready: container.ready,
    hash: container.hash,
    sessions: container.sessions?.map(toSession) ?? null,
  };
}

/** Map the internal status to the versioned document of `--json`. */
export function toStatusDocument(status: SandboxStatus): StatusDocument {
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    runtime: status.runtime,
    containers: status.containers.map(toContainer),
  };
}
