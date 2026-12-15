import type { RuntimeId } from "#platform/container-runtime/index.js";
import type { Config } from "./config.js";
import { createCatalogDefaults } from "./config-field-catalog.js";

/** Create a Config object with fresh array values from the field catalog. */
export function createConfigFromDefaults(
  runtime: RuntimeId,
  overrides?: Partial<Config>,
): Config {
  return {
    ...createCatalogDefaults(runtime),
    ...overrides,
  };
}
