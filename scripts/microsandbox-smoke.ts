import "core-js/stable/disposable-stack/index.js";
import "core-js/stable/async-disposable-stack/index.js";
import assert from "node:assert/strict";
import { loadMicrosandbox } from "../src/platform/container-runtime/microsandbox/sdk.js";
import { runWithDependencies } from "../src/platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "../src/platform/environment/index.js";

const host = readProcessEnvironment();
assert(host.variables.MSB_HOME, "Set MSB_HOME to an isolated store.");
const [first, second] = await runWithDependencies(
  [provideHostEnvironment(host)],
  () => Promise.all([loadMicrosandbox(), loadMicrosandbox()]),
);
assert.equal(first, second);
assert.equal(first.context.kind, "local");
console.log({
  version: first.version,
  msbPath: first.msbPath,
  libkrunfwPath: first.libkrunfwPath,
});
