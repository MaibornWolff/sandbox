import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { runInHostTestScope } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { DEFAULT_CONTAINER_RUNTIME_OPTIONS } from "../runtime-options.js";
import type { SandboxImageBuildRequest } from "../sandbox-contract.js";
import type { BuilderHost } from "./builder-host.js";
import { createMicrosandboxImages } from "./images.js";
import { withBuilderVm } from "./vm-builder.js";

const digest = `sha256:${"a".repeat(64)}`;

const manifestDigest = `sha256:${"b".repeat(64)}`;

const secret = "private-test-material";

type Failure =
  | "boot"
  | "cancel"
  | "space"
  | "copy-space"
  | "export"
  | "copy"
  | "import"
  | "stale"
  | "changed"
  | "symlink"
  | "build";

async function scenario(failure?: Failure, auto = false, silent = false) {
  using cleanup = new DisposableStack();
  const root = createTestDir("msb-builder");
  cleanup.defer(() => cleanupTestDir(root));
  const work = path.join(root, "jobs");
  mkdirSync(work);
  const foreign = path.join(work, `sb-build-${randomUUID()}`);
  mkdirSync(foreign);
  const oldName = `sb-build-${randomUUID()}`;
  const old = path.join(work, oldName);
  const oldToken = randomUUID();
  mkdirSync(old);
  writeFileSync(path.join(old, "owner"), oldToken);
  writeFileSync(path.join(old, "id"), "local:1");
  writeFileSync(path.join(old, "image.tar"), "leftover");
  const ctx = path.join(root, "context");
  mkdirSync(ctx);
  const dockerfilePath = path.join(root, "Dockerfile");
  writeFileSync(dockerfilePath, "FROM scratch");
  writeFileSync(`${dockerfilePath}.dockerignore`, "private");
  if (failure === "symlink") {
    symlinkSync(dockerfilePath, path.join(root, "link"));
  }
  const layers: SandboxImageBuildRequest[] = [
    "sandbox-base:latest",
    "sandbox-user:latest",
    "sandbox-project:latest",
  ].map(
    (tag, i): SandboxImageBuildRequest => ({
      contextDirectory: ctx,
      dockerfilePath:
        failure === "symlink" ? path.join(root, "link") : dockerfilePath,
      tag,
      buildArguments: { REGISTRY: "packages.example.org" },
      labels: { "dockerfile.hash": tag, "sandbox.managed": "true" },
      output: silent ? "silent" : "interactive",
      cachePolicy: i === 2 ? "bypass" : "use",
      secrets:
        i === 1
          ? [{ id: "token", environmentVariable: "SECRET_VARIABLE" }]
          : [],
    }),
  );
  const builds: string[][] = [];
  const commands: string[][] = [];
  const hostCalls: string[] = [];
  const files = new Map<string, string>();
  let creates = 0,
    loads = 0,
    destroys = 0;
  let live = false;
  let exported = "",
    tag = "",
    archive = "";
  const { stdout, stderr } = await runInHostTestScope(
    { root, variables: { SECRET_VARIABLE: secret }, verbose: true },
    async ({ processes }) => {
      const options = {
        ...DEFAULT_CONTAINER_RUNTIME_OPTIONS.microsandbox,
        builder: auto ? ("auto" as const) : ("vm" as const),
      };
      const host: BuilderHost = {
        root: work,
        check(bytes, stage) {
          if (failure === "copy-space" && stage === "copy" && bytes > 0) {
            throw new Error("low host space");
          }
          if (failure === "space" && stage === "export" && bytes > 0) {
            throw new Error("low space");
          }
        },
        async lookup(name) {
          if (name === oldName) {
            return {
              token: oldToken,
              id: failure === "changed" ? "local:3" : "local:1",
              async destroy() {
                expect(failure).not.toBe("changed");
              },
            };
          }
          expect(failure).toBe("boot");
          return {
            id: "local:2",
            token: readFileSync(path.join(work, name, "owner"), "utf8"),
            async destroy() {
              live = false;
            },
          };
        },
        async create(_name, _token, mounts) {
          expect(existsSync(old)).toBe(false);
          expect([...new Set(mounts.values())]).toEqual(
            [ctx, dockerfilePath, `${dockerfilePath}.dockerignore`].map((p) =>
              realpathSync(p),
            ),
          );
          creates++;
          live = true;
          if (failure === "boot") {
            throw new Error("boot failed");
          }
          return {
            id: "local:2",
            async destroy() {
              live = false;
              tag = "";
              destroys++;
            },
            fs: {
              async write(name, value) {
                files.set(name, String(value));
              },
              async remove(name) {
                files.delete(name);
              },
              async stat() {
                return {
                  kind: "file",
                  size: exported.length,
                  mode: 0,
                  readonly: false,
                  created: null,
                  modified: null,
                };
              },
              async copyToHost(_file, dest) {
                expect(live).toBe(true);
                archive = dest;
                writeFileSync(dest, failure === "copy" ? "short" : exported);
              },
            },
            async run(args, output) {
              expect(live).toBe(true);
              commands.push(args);
              const script = args[1] ?? "";
              if (args[3] === "build") {
                builds.push(args);
                expect(files.size).toBe(builds.length === 2 ? 1 : 0);
                if (files.size) {
                  expect([...files.values()]).toEqual([secret]);
                }
                if (files.size || silent) {
                  expect(script).toContain(">/dev/null");
                  expect(output).toBeNull();
                } else {
                  expect(script).not.toContain(">");
                  output?.stdout.write("build output\n");
                  output?.stderr.write("build progress\n");
                }
                if (failure === "build") return { code: 71, stdout: secret };
                if (failure === "cancel") {
                  processes.emitTermination("SIGINT");
                  await Bun.sleep(0);
                  throw new Error("exec session ended without exit event");
                }
              }
              if (script.includes("image inspect")) {
                return {
                  code: 0,
                  stdout: `${digest} 100 linux/${transfer.architecture} true sandbox-project:latest`,
                };
              }
              if (script.includes("docker tag")) {
                expect(args[3]).toBe(digest);
                tag = args[4] ?? "";
              }
              if (script.includes("docker save")) {
                expect(args.at(-1)).toBe(tag);
                exported = tag;
                if (failure === "export") {
                  return { code: 19, stdout: "binary archive" };
                }
              }
              return { code: 0, stdout: "" };
            },
          };
        },
      };
      const store = {
        async list() {
          return loads ? [{ reference: exported, manifestDigest }] : [];
        },
        async load(file: string) {
          expect(live).toBe(false);
          expect(destroys).toBe(1);
          expect(files.size).toBe(0);
          expect(readFileSync(file, "utf8")).toBe(exported);
          loads++;
          if (failure === "import") {
            throw new Error("import failed");
          }
          return this.list();
        },
        async inspect(reference: string) {
          return {
            handle: {
              reference,
              manifestDigest,
              architecture: transfer.architecture,
              os: "linux",
            },
            config: {
              labels: {
                "sandbox.managed": "true",
                "dockerfile.hash":
                  failure === "stale" ? "other" : "sandbox-project:latest",
              },
            },
          };
        },
        async remove() {
          throw new Error("Unexpected removal");
        },
      };
      const { imageTransfer } = createMicrosandboxImages(
        async (engine) => {
          hostCalls.push(engine);
          throw new Error("not installed");
        },
        options,
        {
          store: async () => store,
          space: () => 50 * 1024 ** 3,
          withVm: (layers, transfer) =>
            withBuilderVm(options, layers, transfer, async () => host),
        },
      );
      if (!imageTransfer) {
        throw new Error("Missing transfer");
      }
      const transfer = imageTransfer;
      const result = transfer.buildAndImport(layers);
      if (failure) {
        const messages = {
          boot: "boot failed",
          cancel: "build cancelled",
          space: "low space",
          "copy-space": "low host space",
          export: "Image export",
          copy: "Incomplete",
          import: "import failed",
          stale: "Cannot verify",
          changed: "Cannot verify ownership",
          symlink: "approved build",
          build: "exit 71",
        };
        await expect(result).rejects.toThrow(
          new RegExp(messages[failure], "i"),
        );
        if (failure === "cancel") {
          await expect(result).rejects.toMatchObject({ exitCode: 130 });
        }
      } else {
        const built = await result;
        expect(built).toEqual({
          image: { reference: exported, digest: manifestDigest },
          builder: "vm",
          sources: [],
        });
        expect(
          await transfer.findImported(built.image, "sandbox-project:latest"),
        ).toEqual(built.image);
        expect(builds.map((a) => a[a.indexOf("-t") + 1])).toEqual(
          layers.map((l) => l.tag),
        );
        expect(builds[1]).toContain("id=token,src=/run/build-secrets/0");
        expect(builds[2]).toContain("REGISTRY=packages.example.org");
        expect(builds[2]).toContain("dockerfile.hash=sandbox-project:latest");
        expect(builds.filter((a) => a.includes("--no-cache"))).toHaveLength(1);
      }
    },
  );
  expect(hostCalls.length > 0).toBe(auto);
  expect(live).toBe(false);
  expect(tag).toBe("");
  expect(files.size).toBe(0);
  expect(creates).toBe(failure === "changed" || failure === "symlink" ? 0 : 1);
  expect(destroys).toBe(failure === "boot" ? 0 : creates);
  expect(loads).toBe(
    !failure || failure === "import" || failure === "stale" ? 1 : 0,
  );
  if (archive) {
    expect(existsSync(archive)).toBe(false);
  }
  expect(existsSync(foreign)).toBe(true);
  expect(
    readdirSync(work).filter((n) => n.startsWith("sb-build-")).length,
  ).toBe(creates ? 1 : 2);
  expect(stdout + stderr + JSON.stringify(commands)).not.toContain(secret);
  expect(JSON.stringify(commands)).not.toContain("SECRET_VARIABLE");
  expect(stderr).not.toContain("binary archive");
  if (!failure || failure === "cancel" || failure === "build") {
    const builds = failure ? 1 : 2;
    const count = silent ? 0 : builds;
    expect(stdout).toBe("build output\n".repeat(count));
    expect(stderr.match(/build progress/g) ?? []).toHaveLength(count);
    expect(stderr).not.toContain("build output");
  }
}

test("silent VM builds do not forward either output stream", () =>
  scenario(undefined, false, true));

test("explicit VM builds stream stdout and stderr separately except for secret stages", () =>
  scenario());

test("automatic selection uses the same VM transfer when no host engine is installed", () =>
  scenario(undefined, true));

test.each([
  "boot",
  "cancel",
  "space",
  "copy-space",
  "export",
  "copy",
  "import",
  "stale",
  "changed",
  "symlink",
  "build",
] as const)(
  "%s failure leaves no new builder, temporary secret, tag or archive",
  (failure) => scenario(failure),
);
