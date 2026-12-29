import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createStatefulContainerRuntimeHarness } from "#platform/container-runtime/__test__/index.js";
import type {
  SandboxImage,
  SandboxImageBuildRequest,
  SandboxImageTransfer,
} from "#platform/container-runtime/index.js";
import { readState, writeState } from "#platform/state/index.js";
import { runInHostTestScope } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { removeUnusedManagedImages } from "../image-cleanup.js";
import { buildImages } from "./image-build-execution.js";

test("builder cleanup excludes current imports and shared or other architecture image identities", async () =>
  run(async ({ service }) => {
    const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
    const key = `${service.imageOwnershipKey}:builder:docker:project`;
    writeState({
      sandboxImages: {
        [key]: {
          reference: "project",
          digest: digest("1"),
          ownedDigests: [digest("2"), digest("3"), digest("4")],
        },
        "docker:base": { reference: "base", digest: digest("2") },
        "microsandbox:amd64:builder:docker:project": {
          reference: "other",
          digest: digest("3"),
        },
        [`${service.imageOwnershipKey}:project`]: {
          reference: "import",
          digest: digest("5"),
        },
      },
    });
    const stats = await removeUnusedManagedImages({
      ...service,
      imageBuilder: {
        ...service.imageBuilder,
        async removeUnused(request) {
          expect(request.builder).toBe("docker");
          expect(request.candidates).toEqual([digest("4")]);
          return {
            removed: [{ digest: digest("4"), estimatedReclaimedBytes: 512 }],
            skipped: [],
            estimatedReclaimedBytes: 512,
          };
        },
      },
    });
    expect(stats.removed).toBe(1);
    expect(readState().sandboxImages?.[key]?.ownedDigests).toEqual([
      digest("2"),
      digest("3"),
    ]);
  }));

async function scenario(
  root: string,
  runtime: "docker" | "podman" = "podman",
  withUser = true,
  withProject = true,
) {
  const harness = createStatefulContainerRuntimeHarness({ runtime });
  const shared = await harness.provider.resolve();
  for (let n = 1; n < 10; n++) {
    harness.images.givenNextBuild({ id: `sha256:${String(n).repeat(64)}` });
  }
  const plans: (readonly SandboxImageBuildRequest[])[] = [];
  const removed: SandboxImage[] = [];
  const imports = new Map<string, string>();
  let access = Promise.resolve();
  const transfer: SandboxImageTransfer = {
    architecture: "arm64",
    withExclusiveAccess(operation) {
      const result = access.then(operation);
      access = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async findImported(image) {
      return imports.get(image.reference) === image.digest ? image : null;
    },
    async removeObsolete(image) {
      if (imports.get(image.reference) !== image.digest) return false;
      removed.push(image);
      return imports.delete(image.reference);
    },
    async buildAndImport(layers, onBuild) {
      plans.push(layers);
      const sources = [];
      for (const request of layers) {
        const image = await shared.imageBuilder.build(request, onBuild);
        sources.push({ ...image, tag: request.tag });
      }
      const image = {
        reference: `import-${plans.length}`,
        digest: `sha256:${plans.length}`,
      };
      imports.set(image.reference, image.digest);
      return {
        image,
        builder: runtime,
        sources,
      };
    },
  };
  const projectRoot = path.join(root, "project");
  const project = path.join(projectRoot, ".sandbox/docker/Dockerfile");
  const user = path.join(root, "config/docker/Dockerfile");
  mkdirSync(projectRoot, { recursive: true });
  if (withUser) {
    mkdirSync(path.dirname(user), { recursive: true });
    writeFileSync(
      user,
      "FROM sandbox-base:latest\nRUN sandbox-install-engines docker podman\n",
    );
  }
  if (withProject) {
    mkdirSync(path.dirname(project), { recursive: true });
    writeFileSync(
      project,
      `FROM sandbox-${withUser ? "user" : "base"}:latest\nRUN echo project\n`,
    );
  }
  const service = {
    ...shared,
    imageOwnershipKey: "microsandbox:arm64",
    imageTransfer: transfer,
  };
  return {
    plans,
    removed,
    imports,
    service,
    projectRoot,
    project,
    user,
    harness,
    shared,
  };
}

async function run(
  run: (f: Awaited<ReturnType<typeof scenario>>) => Promise<void>,
  ...options: [
    runtime?: "docker" | "podman",
    withUser?: boolean,
    withProject?: boolean,
  ]
) {
  using cleanup = new DisposableStack();
  const root = createTestDir("image-planning");
  cleanup.defer(() => cleanupTestDir(root));
  await runInHostTestScope(
    {
      root,
      variables: {
        GITHUB_TOKEN: "secret",
        SANDBOX_HOST_UID: "501",
        SANDBOX_HOST_GID: "20",
      },
    },
    async () => run(await scenario(root, ...options)),
  );
}

test("warm and no-build paths check the import without discovery and stale imports cannot start a builder under --no-build", async () =>
  run(async ({ plans, service, projectRoot, imports, user }) => {
    const first = await buildImages(service, { projectRoot });
    expect(first.layers.every((layer) => layer.built)).toBeTrue();
    for (const noBuild of [false, true]) {
      const reused = await buildImages(service, { projectRoot, noBuild });
      expect(reused.image).toEqual(first.image);
      expect(reused.imageName).toBe(first.imageName);
      expect(reused.layers.some((layer) => layer.built)).toBeFalse();
    }
    const state = readState().sandboxImages ?? {};
    expect(
      state[`${service.imageOwnershipKey}:${first.imageName}`]?.digest,
    ).toBe(first.image.digest);
    expect(
      Object.values(state).some(
        (image) => image.digest === `sha256:${"3".repeat(64)}`,
      ),
    ).toBe(true);
    imports.clear();
    await expect(
      buildImages(service, { projectRoot, noBuild: true }),
    ).rejects.toThrow("No matching Microsandbox import");
    expect(plans).toHaveLength(1);
    expect(readFileSync(user, "utf8")).toContain("FROM sandbox-base:latest");
    expect(plans[0]?.[1]?.dockerfilePath).toBe(user);
    await buildImages(service, { projectRoot });
    expect(plans).toHaveLength(2);
  }));

test("parallel projects share one cold user image transfer", async () =>
  run(
    async ({ service, projectRoot, plans, removed }) => {
      const other = path.join(path.dirname(projectRoot), "other");
      mkdirSync(other);
      const [first, second] = await Promise.all([
        buildImages(service, { projectRoot }),
        buildImages(service, { projectRoot: other }),
      ]);
      expect(plans).toHaveLength(1);
      expect(second.image).toEqual(first.image);
      expect(removed).toEqual([]);
    },
    "podman",
    true,
    false,
  ));

test("project changes preserve all parent hashes and only replaced imports are cleaned", async () =>
  run(async ({ plans, service, projectRoot, project, removed }) => {
    const first = await buildImages(service, { projectRoot });
    appendFileSync(project, "RUN echo changed\n");
    await buildImages(service, { projectRoot });
    const hashes = plans.map((plan) =>
      plan.map((r) => r.labels["dockerfile.hash"]),
    );
    expect(hashes[0]?.slice(0, 2)).toEqual(hashes[1]?.slice(0, 2));
    expect(hashes[0]?.[2]).not.toBe(hashes[1]?.[2]);
    expect(removed.map((image) => image.reference)).toEqual([
      first.image.reference,
    ]);
    await buildImages(service, {
      projectRoot,
      targetLayer: "project",
      buildTrigger: "always",
      cacheStrategy: "none",
    });
    expect(plans.at(-1)?.map((r) => r.cachePolicy)).toEqual([
      "use",
      "use",
      "bypass",
    ]);
  }));

for (const runtime of ["docker", "podman"] as const) {
  for (const withUser of [false, true]) {
    for (const withProject of [false, true]) {
      const name = `${runtime} (user=${withUser}, project=${withProject})`;
      test(`Microsandbox reuses ${name} with identical build inputs`, () =>
        run(
          async ({ plans, service, shared, harness, projectRoot }) => {
            const ordinary = await buildImages(shared, { projectRoot });
            const built = harness.images.builds().map((build) => build.options);
            const imported = await buildImages(service, { projectRoot });
            expect(imported.imageName).toBe(ordinary.imageName);
            expect(imported.image.digest).not.toBe(ordinary.image.digest);
            expect(plans).toEqual([built]);
            expect(harness.images.builds()).toHaveLength(
              1 + Number(withUser) + Number(withProject),
            );
          },
          runtime,
          withUser,
          withProject,
        ));

      test(`${name} reuses immutable builder IDs after Microsandbox import, including --no-build`, () =>
        run(
          async ({ service, shared, harness, projectRoot }) => {
            const imported = await buildImages(service, { projectRoot });
            const count = harness.images.builds().length;
            const local = harness.images.find(imported.imageName);
            if (!local) {
              throw new Error("Missing local builder image");
            }
            for (const noBuild of [true, false]) {
              const ordinary = await buildImages(shared, {
                projectRoot,
                noBuild,
              });
              expect(ordinary.image.digest).toBe(local.id);
              expect(ordinary.image.reference).toBe(local.id);
            }
            expect(harness.images.builds()).toHaveLength(count);
          },
          runtime,
          withUser,
          withProject,
        ));
    }
  }
}

test("a verified cached final image does not require records or tags for intermediate layers", () =>
  run(async ({ service, shared, harness, projectRoot }) => {
    const built = await buildImages(service, { projectRoot });
    const key = `podman:${built.imageName}`;
    const final = readState().sandboxImages?.[key];
    if (!final) {
      throw new Error("Expected recorded builder image");
    }
    writeState({ sandboxImages: { [key]: final } });
    const before = harness.events().length;
    const local = await buildImages(shared, { projectRoot });
    expect(local.image.digest).toBe(final.digest);
    expect(harness.events().slice(before)).toEqual([
      { type: "image.inspect", reference: final.reference },
    ]);
  }));

test("a failed import never replaces a verified image record", async () =>
  run(async ({ service, projectRoot }) => {
    await buildImages(service, { projectRoot });
    const previous = readState();
    const failed = {
      ...service,
      imageTransfer: {
        ...service.imageTransfer,
        async buildAndImport(): Promise<never> {
          throw new Error("import failed");
        },
      },
    };
    await expect(
      buildImages(failed, { projectRoot, buildTrigger: "always" }),
    ).rejects.toThrow("import failed");
    expect(readState()).toEqual(previous);
  }));

test("cleanup reports obsolete import failures alongside successful removals", async () =>
  run(async ({ service }) => {
    const images = Object.fromEntries(
      ["old", "busy"].map((reference) => [
        `${service.imageOwnershipKey}:obsolete:${reference}`,
        {
          reference,
          digest: "sha256:1",
          labels: { "sandbox.managed": "true" },
        },
      ]),
    );
    writeState({ sandboxImages: images });
    const stats = await removeUnusedManagedImages({
      ...service,
      imageTransfer: {
        ...service.imageTransfer,
        async removeObsolete(image) {
          if (image.reference === "busy") throw new Error("in use");
          return true;
        },
      },
    });
    expect(stats).toMatchObject({
      removed: 1,
      failures: [{ resource: "busy", error: "Error: in use" }],
    });
  }));
