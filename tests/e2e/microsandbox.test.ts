import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BASE_IMAGE,
  getProjectImageName,
  USER_IMAGE,
} from "#modules/sandbox-resources/index.js";
import { generateProjectSlug } from "#shared/text/index.js";

import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import { getE2eRuntime } from "./utils/runtime.js";
import { createSandbox, type SandboxInstance } from "./utils/sandbox.js";

describe.skipIf(getE2eRuntime() !== "microsandbox")(
  "Microsandbox package",
  () => {
    let store: string;
    let cwd: string;
    let sb: SandboxInstance;

    beforeAll(async () => {
      const root = process.env.SANDBOX_TEST_VM_ROOT;
      assert(root);
      store = join(root, "cold");
      cwd = await createTempProject("microsandbox");
      sb = createSandbox({
        cwd,
        env: {
          MSB_HOME: store,
          XDG_DATA_HOME: join(root, "cold-data"),
        },
      });
    });
    afterAll(async () => {
      await cleanupProject(cwd, sb);
    });

    test("checks trust, network policy and cold imports without starting a VM", async () => {
      const config = sb.configDir;
      await mkdir(store);
      async function cli(args: string[], expected = 0, blockSdk = false) {
        const result = await sb.exec(args, {
          env: {
            SANDBOX_TRUST_ALL: undefined,
            MSB_PATH: blockSdk ? "/not-allowed" : undefined,
          },
        });
        expect(result.exitCode, result.stderr).toBe(expected);
        return expected ? result.stderr : result.stdout;
      }
      const user = (settings: string, builder = "vm") =>
        writeFile(
          join(config, "config.toml"),
          `runtime = "microsandbox"\nclipboard = "disabled"\n[runtimes.microsandbox]\nbuilder = "${builder}"\n${settings}\n`,
        );
      const project = (settings: string) =>
        writeProjectFile(cwd, ".sandbox/config.toml", settings);

      const projectImage = getProjectImageName(generateProjectSlug(cwd));
      function expectMiss(error: string, name: string) {
        assert(
          error.includes(`No matching Microsandbox import for ${name}.`),
          error,
        );
      }

      await user("net_strict = true");
      await writeProjectFile(
        config,
        "docker/Dockerfile",
        "FROM sandbox-base:latest\nRUN sandbox-install-engines docker podman microsandbox\n",
      );
      await project('allow_network = ["example.org:443"]');
      assert.match(await cli(["config"], 1, true), /Untrusted project config/);
      const effective = await cli(["--trust", "config"], 0, true);
      for (const setting of [
        "Runtime: microsandbox",
        "Builder: vm",
        "rootless docker, rootless podman",
        "Passwordless sudo: disabled",
        "Nested virtualization: disabled",
        "strict (TLS inspection)",
        "example.org:443",
      ]) {
        assert(effective.includes(setting), effective);
      }
      await project('allow_network = ["example.org:22"]');
      assert.match(
        await cli(["run", "true"], 1, true),
        /Untrusted project config/,
      );
      for (const args of [["--trust", "run", "true"], ["build"], ["upgrade"]]) {
        const error = await cli(args, 1, true);
        assert.match(error, /net_strict/);
        assert.match(error, /example.org/);
      }
      for (const override of [
        "guest_root = true",
        "nested_virtualization = true",
      ]) {
        await user("");
        await project(`[runtimes.microsandbox]\n${override}`);
        const error = await cli(["--trust", "build"], 1, true);
        assert(
          error.includes(
            `${override.split(" ")[0]} conflicts with the user settings`,
          ),
          error,
        );
      }
      await rm(join(config, "docker/Dockerfile"));
      await user("nested_virtualization = true");
      await project("[runtimes.microsandbox]\nnested_virtualization = false");
      assert.match(
        await cli(["--trust", "config"], 0, true),
        /Nested virtualization: disabled/,
      );
      await project("");
      const nested = await cli(["--trust", "config"], 0, true);
      assert.match(nested, /Nested virtualization: enabled/);
      assert.match(nested, /Passwordless sudo: disabled/);
      assert.match(nested, /Container engines: none/);
      for (const runtime of ["docker", "podman", "apple-container"]) {
        await writeFile(join(config, "config.toml"), `runtime = "${runtime}"`);
        assert(
          (await cli(["--trust", "config"], 0, true)).includes(
            `Runtime: ${runtime}`,
          ),
        );
      }
      assert.deepEqual(await readdir(store), []);
      await user("");
      assert.match(
        await cli(["--no-build", "run", "true"], 1, true),
        /Unset MSB_PATH/,
      );
      const miss = await cli(["--no-build", "run", "true"], 1);
      expectMiss(miss, BASE_IMAGE);
      await writeProjectFile(
        config,
        "docker/Dockerfile",
        "FROM sandbox-base:latest\nRUN sandbox-install-engines docker podman microsandbox\n",
      );
      expectMiss(await cli(["--no-build", "run", "true"], 1), USER_IMAGE);
      await writeProjectFile(
        cwd,
        ".sandbox/docker/Dockerfile",
        "FROM sandbox-user:latest\n",
      );
      await cli(["--trust", "config"]);
      expectMiss(await cli(["--no-build", "run", "true"], 1), projectImage);
      const guests = join(store, "sandboxes");
      if (existsSync(guests)) {
        assert.deepEqual(await readdir(guests), []);
      }
      expect(JSON.parse(await cli(["status", "--json"]))).toMatchObject({
        runtime: "microsandbox",
        containers: [],
      });
    });
  },
);
