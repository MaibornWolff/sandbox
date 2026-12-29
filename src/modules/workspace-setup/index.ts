/** @lintignore Public workspace setup agent configuration model. */
export type { DetectedConfig } from "./agent-config-copying.js";
/** @lintignore Public workspace setup command API. */
/** @lintignore Public workspace setup command API. */
export { configUpdateCommand } from "./config-update-command.js";
export { configUpdateReport } from "./config-update-report.js";
/** @lintignore Public workspace setup template update API. */
export {
  detectExistingRuntime,
  detectExistingTools,
  getUserFileDefinitions,
} from "./files/generated-file-definition.js";
export {
  computeTemplateHashes,
  haveTemplatesChanged,
  saveTemplateHashes,
} from "./files/template-hashing.js";
/** @lintignore Public workspace setup command API. */
export { initCommand } from "./init-command.js";
export { initReport } from "./init-report.js";
/** @lintignore Public workspace setup asset path API. */
export {
  getTemplatesDirectory,
  getToolRegistryPath,
} from "./workspace-asset-paths.js";
