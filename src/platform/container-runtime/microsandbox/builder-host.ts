import path from "node:path";
import type { Sandbox } from "microsandbox";
import {
  ensureDirectory,
  getPathType,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import type { Terminal } from "#platform/terminal/index.js";
import type { MicrosandboxOptions } from "../runtime-options.js";
import { allocation, checkCapacity } from "./capacity.js";
import { consume } from "./execution.js";
import { loadMicrosandbox } from "./sdk.js";
import { catalog, MiB, size } from "./storage.js";

// Microsandbox reports the platform manifest digest, not the multi-platform index digest.
const builderImages = {
  amd64:
    "docker.io/library/docker:28.5.2-dind@sha256:9a06753d2401cd049b34cd27dbbc3e0db717d4c1db7bc7f2efad1c187e00bf5a",
  arm64:
    "docker.io/library/docker:28.5.2-dind@sha256:145184796e8717376e73eaf29e16ede8ede2fd75e947a3fae7c05298e5e20d28",
};
const owner = "sb.builder.v1";
export const data = "/var/lib/docker";
export const secrets = "/run/build-secrets";

export interface BuilderGuest {
  id: string;
  run(
    args: string[],
    output: Pick<Terminal, "stdout" | "stderr"> | null,
  ): Promise<{ code: number; stdout: string }>;
  fs: Pick<
    ReturnType<Sandbox["fs"]>,
    "write" | "remove" | "copyToHost" | "stat"
  >;
  destroy(): Promise<void>;
}
export interface BuilderHost {
  root: string;
  check(extra: number): void;
  create(
    name: string,
    token: string,
    mounts: Map<string, string>,
  ): Promise<BuilderGuest>;
  lookup(name: string): Promise<{
    id: string;
    token: string | undefined;
    destroy(): Promise<void>;
  } | null>;
}

export async function builderHost(
  options: MicrosandboxOptions,
  architecture: string,
): Promise<BuilderHost> {
  if (architecture !== "amd64" && architecture !== "arm64") {
    throw new Error(
      `Unsupported Microsandbox builder architecture: ${architecture}`,
    );
  }
  const image = builderImages[architecture];
  const digest = image.split("@")[1];
  const { context, sdk } = await loadMicrosandbox();
  const metadata = await catalog(context);
  const root = path.join(metadata, "builders");
  ensureDirectory(root);
  if ((await resolveRealPath(root)) !== root) {
    throw new Error("Invalid Microsandbox builder store.");
  }
  const home = path.dirname(path.dirname(metadata));
  const sandboxes = path.join(home, "sandboxes");
  const rootBytes = Math.min(options.rootDiskBytes, 512 * MiB);
  const diskBytes = options.containerEngineDiskBytes;
  async function destroy(vm: Sandbox) {
    try {
      await vm.destroy({ force: true, timeoutMs: 10000 });
    } catch (error) {
      if (!(error instanceof sdk.SandboxNotFoundError)) {
        throw error;
      }
    }
  }
  function check(archiveBytes: number, bootstrapBytes = 0) {
    // Build and export are sequential. Docker can stage layers and write one tar
    // during export. The VM is gone before the host expands that tar.
    const growth = archiveBytes
      ? Math.min(diskBytes, 2 * archiveBytes)
      : diskBytes;
    checkCapacity(
      [
        allocation(root, archiveBytes),
        allocation(home, bootstrapBytes),
        allocation(
          getPathType(sandboxes) === null ? home : sandboxes,
          rootBytes + growth + 64 * MiB,
        ),
      ],
      "VM builder",
    );
  }
  return {
    root,
    check,
    async lookup(name) {
      try {
        const vm = await context.sandboxes.get(name);
        const config = await vm.config();
        if (
          vm.name !== name ||
          config.kind !== "local" ||
          config.spec.name !== name
        ) {
          throw new Error(`Cannot verify ownership of builder ${name}.`);
        }
        return {
          id: vm.id,
          token: config.spec.labels[owner],
          destroy: () => destroy(vm),
        };
      } catch (error) {
        if (error instanceof sdk.SandboxNotFoundError) return null;
        throw error;
      }
    },
    async create(name, token, mounts) {
      const cached = (await sdk.Image.list()).find(
        (entry) => entry.reference === image,
      );
      if (cached && cached.manifestDigest !== digest) {
        throw new Error(
          `Cached manifest does not match the builder image ${image}.`,
        );
      }
      check(0, cached ? 0 : 1536 * MiB);
      const b = context.sandboxes
        .builder(name)
        .nestedVirt(false)
        .image(image)
        .pullPolicy(cached ? "never" : "if-missing")
        .user("root")
        .label(owner, token)
        .ephemeral(true)
        .cpus(options.cpus)
        .memory(size(options.memoryBytes))
        .rootDisk(size(rootBytes))
        .maxDurationSeconds(7200)
        .volume(data, (m) =>
          m.owned({ kind: "disk", sizeMib: size(diskBytes) }),
        )
        .volume(secrets, (m) => m.tmpfs().size(4))
        .network((n) =>
          n
            .enabled(true)
            .strict(false)
            .dns((d) => d.rebindProtection(true))
            .policy({
              defaultIngress: "deny",
              defaultEgress: "deny",
              rules: [
                sdk.Rule.allowDns(),
                {
                  action: "allow",
                  direction: "egress",
                  protocols: ["tcp"],
                  destination: { kind: "group", group: "public" },
                  ports: [
                    { start: 80, end: 80 },
                    { start: 443, end: 443 },
                  ],
                },
              ],
            }),
        )
        .envs({
          DOCKER_BUILDKIT: "1",
          BUILDX_NO_DEFAULT_ATTESTATIONS: "1",
          DOCKER_HOST: "unix:///var/run/docker.sock",
        })
        .init("/bin/sh", [
          "-c",
          "exec dockerd --host=unix:///var/run/docker.sock --storage-driver=overlay2 --log-level=error >/dev/null 2>&1",
        ]);
      for (const [target, source] of mounts) {
        b.volume(target, (m) =>
          m.bind(source).hostPermissions("private").readonly(),
        );
      }
      const vm = await b.create();
      return {
        id: vm.id,
        fs: vm.fs(),
        async run(args, output) {
          const configure: Parameters<Sandbox["execWith"]>[1] = (o) =>
            o.args(args).user("root").stdinNull();
          if (output) {
            await using handle = await vm.execStreamWith("/bin/sh", configure);
            const { exitCode } = await consume(
              handle,
              output.stdout,
              output.stderr,
            );
            return { code: exitCode, stdout: "" };
          }
          const result = await vm.execWith("/bin/sh", configure);
          return { code: result.code, stdout: result.stdout() };
        },
        destroy: () => destroy(vm),
      };
    },
  };
}
