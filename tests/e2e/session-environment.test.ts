import { afterAll, beforeAll, expect, test } from "bun:test";
import { getRepoRootPath } from "#platform/git/index.js";
import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import {
  assertSandboxSuccess,
  createSandbox,
  type SandboxInstance,
} from "./utils/sandbox.js";

const sessionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let projectDir: string;

let sb: SandboxInstance;

beforeAll(async () => {
  projectDir = await createTempProject("session-environment");
  await writeProjectFile(
    projectDir,
    ".sandbox/config.toml",
    'env = ["HERDR_PANE_ID", "SESSION_IMAGE_DEFAULT"]\n',
  );
  await writeProjectFile(
    projectDir,
    ".sandbox/docker/Dockerfile",
    "FROM sandbox-base:latest\nENV SESSION_IMAGE_DEFAULT=image-default SANDBOX_IDLE_TIMEOUT_SECONDS=30\n",
  );
  await writeProjectFile(
    projectDir,
    "observe-environment.mjs",
    `import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";

const releasePath = "/tmp/session-environment-release";
const instancePath = "/tmp/session-environment-instance";
function readMarker() {
  const fields = readFileSync("/tmp/sandbox-sessions/" + process.pid, "utf8").split("\\0");
  if (fields.pop() !== "") throw new Error("Session marker is not zero-terminated");
  const [markerId, ...markerCommand] = fields;
  return { markerId, markerCommand };
}
function report(phase) {
  console.log(JSON.stringify({
    phase,
    instanceMarker: readFileSync(instancePath, "utf8"),
    pid: process.pid,
    pane: process.env.HERDR_PANE_ID ?? null,
    imageDefault: process.env.SESSION_IMAGE_DEFAULT,
    sessionId: process.env.SANDBOX_SESSION_ID ?? null,
    ...readMarker(),
  }));
}
if (process.argv[2] === "hold") {
  writeFileSync(instancePath, randomUUID());
  const watcher = watch("/tmp", () => {
    if (!existsSync(releasePath)) return;
    watcher.close();
    report("released");
  });
  report("ready");
} else if (process.argv[2] === "release") {
  writeFileSync(releasePath, "release");
} else {
  report("session");
}
`,
  );
  sb = createSandbox({ cwd: projectDir, timeoutSeconds: 120 });
  assertSandboxSuccess(await sb.build());
});

afterAll(async () => {
  await cleanupProject(projectDir, sb);
});

interface Observation {
  phase: string;
  instanceMarker: string;
  pid: number;
  pane: string | null;
  imageDefault: string;
  sessionId: string | null;
  markerId: string;
  markerCommand: string[];
}

function observations(output: string): Observation[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

test("concurrent sessions share a container without sharing configured environment", async () => {
  const held = sb.start(
    ["--no-build", "run", "--", "node", "observe-environment.mjs", "hold"],
    {
      env: { HERDR_PANE_ID: "pane-A", SESSION_IMAGE_DEFAULT: "override-A" },
    },
  );
  await using release = new AsyncDisposableStack();
  release.defer(async () => {
    assertSandboxSuccess(
      await sb.exec([
        "--no-build",
        "run",
        "--",
        "node",
        "observe-environment.mjs",
        "release",
      ]),
    );
    assertSandboxSuccess(await held.result);
  });
  const heldReady = observations(
    await held.waitForOutput('"phase":"ready"'),
  )[0];
  if (!heldReady)
    throw new Error("Missing the observation of the held session");

  const status = await sb.exec([
    "status",
    "--json",
    "--session",
    heldReady.sessionId ?? "",
  ]);
  assertSandboxSuccess(status);
  expect(JSON.parse(status.stdout)).toMatchObject({
    schemaVersion: 1,
    containers: [
      {
        project: { dir: await getRepoRootPath(projectDir) },
        ready: true,
        sessions: [
          {
            id: heldReady.sessionId,
            pid: heldReady.pid,
            command: ["node", "observe-environment.mjs", "hold"],
          },
        ],
      },
    ],
  });

  const second = await sb.exec(
    ["--no-build", "run", "--", "node", "observe-environment.mjs"],
    {
      env: { HERDR_PANE_ID: "pane-B", SESSION_IMAGE_DEFAULT: "override-B" },
    },
  );
  assertSandboxSuccess(second);
  const secondObservation = observations(second.stdout)[0];
  if (!secondObservation)
    throw new Error(`Missing environment observation: ${second.stdout}`);
  expect(secondObservation.sessionId ?? "").toMatch(sessionIdPattern);
  expect(secondObservation).toMatchObject({
    markerId: secondObservation.sessionId,
    markerCommand: ["node", "observe-environment.mjs"],
    pane: "pane-B",
    imageDefault: "override-B",
  });

  const omitted = await sb.exec(
    ["--no-build", "run", "--", "node", "observe-environment.mjs"],
    {
      env: { HERDR_PANE_ID: undefined, SESSION_IMAGE_DEFAULT: undefined },
    },
  );
  assertSandboxSuccess(omitted);
  const omittedObservation = observations(omitted.stdout)[0];
  expect(omittedObservation?.sessionId ?? "").toMatch(sessionIdPattern);
  expect(omittedObservation?.sessionId).not.toBe(secondObservation.sessionId);
  expect(omittedObservation).toMatchObject({
    markerId: omittedObservation?.sessionId,
    markerCommand: ["node", "observe-environment.mjs"],
    phase: "session",
    instanceMarker: secondObservation.instanceMarker,
    pane: null,
    imageDefault: "image-default",
  });

  await release.disposeAsync();
  const first = await held.result;
  const firstObservations = observations(first.stdout);
  expect(firstObservations[0]?.sessionId ?? "").toMatch(sessionIdPattern);
  expect(firstObservations[0]?.sessionId).not.toBe(secondObservation.sessionId);
  expect(firstObservations[0]?.sessionId).not.toBe(
    omittedObservation?.sessionId,
  );
  expect(firstObservations[1]?.sessionId).toBe(firstObservations[0]?.sessionId);
  expect(firstObservations).toMatchObject([
    {
      markerId: firstObservations[0]?.sessionId,
      markerCommand: ["node", "observe-environment.mjs", "hold"],
      phase: "ready",
      instanceMarker: secondObservation.instanceMarker,
      pane: "pane-A",
      imageDefault: "override-A",
    },
    {
      markerId: firstObservations[0]?.sessionId,
      markerCommand: ["node", "observe-environment.mjs", "hold"],
      phase: "released",
      instanceMarker: secondObservation.instanceMarker,
      pane: "pane-A",
      imageDefault: "override-A",
    },
  ]);
  expect(secondObservation.instanceMarker).not.toBe("");
}, 180_000);
