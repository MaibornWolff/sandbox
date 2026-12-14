import { cpSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  getGlobalConfigPath,
  loadTomlConfig,
} from "#modules/configuration/index.js";
import { createSystemClock } from "#platform/clock/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "#platform/environment/index.js";
import { createLogger, provideLogger } from "#platform/logging/index.js";

export function stageVmProvider(dataHome: string) {
  const root = process.env.SANDBOX_RUNTIME_ROOT;
  if (!root || !existsSync(join(root, "native/microsandbox/provider.json"))) {
    return;
  }
  const modules = resolve(import.meta.dir, "../../../node_modules");
  const { version } = JSON.parse(
    readFileSync(join(modules, "microsandbox/package.json"), "utf8"),
  );
  const dest = join(
    dataHome,
    "sandbox",
    "microsandbox",
    version,
    "node_modules/@superradcompany",
  );
  if (!existsSync(dest)) {
    cpSync(join(modules, "@superradcompany"), dest, {
      recursive: true,
      dereference: true,
    });
  }
}

export function getE2eRuntime(): string | undefined {
  if (process.env.SANDBOX_TEST_RUNTIME !== undefined) {
    return process.env.SANDBOX_TEST_RUNTIME;
  }
  return runWithDependencies(
    [
      provideHostEnvironment(readProcessEnvironment()),
      provideLogger(createLogger(createSystemClock(), console.error)),
    ],
    () => loadTomlConfig(getGlobalConfigPath())?.runtime,
  );
}
