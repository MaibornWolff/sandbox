import type { Command } from "commander";
import { displayEnvironmentCheck } from "#modules/diagnostics/index.js";
import {
  initCommand,
  initReport,
  NETWORK_POLICIES,
} from "#modules/workspace-setup/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

function parseIds(value: string) {
  return value.split(",").map((id) => id.trim());
}

export function registerInitCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("init")
    .description("Initialize sandbox configuration")
    .option("--review", "Preview setup changes without writing files")
    .option("--config-only", "Set up project config without changing the image")
    .option("--skip-files", "Keep config and Dockerfile during text setup")
    .option(
      "--copy-settings <ids>",
      "Copy host settings for selected agents (may include credentials)",
      parseIds,
    )
    .option(
      "--skip-permissions <ids>",
      "Disable permission prompts for selected agents inside Sandbox",
      parseIds,
    )
    .option(
      "--overwrite-settings",
      "Allow replacing existing agent settings in Sandbox",
    )
    .option("--apply <hash>", "Approve a reviewed JSON setup plan")
    .option(
      "--overwrite [files]",
      "Regenerate selected files (config,dockerfile)",
    )
    .option(
      "--add-missing [file]",
      "Add missing tool requirements to config without replacing it",
    )
    .option(
      "--project",
      "Initialize project-level config (instead of user-level)",
    )
    .option(
      "--tools <ids>",
      "Set the entire tool selection (comma-separated IDs, e.g. node,mise-env)",
      parseIds,
    )
    .option(
      "--add-tools <ids>",
      "Add tools to the current selection without replacing custom edits",
      parseIds,
    )
    .option(
      "--network-preset <name>",
      `Network preset for user-level config (${NETWORK_POLICIES.join(", ")})`,
    )
    .option(
      "--runtime <id>",
      "Container runtime for user-level config (docker, podman, apple-container, microsandbox, or auto)",
    );

  json.report(command, schema, {
    text: async () => {
      const options = command.opts();
      const result = await initCommand(options);
      if (result === "user") await displayEnvironmentCheck();
    },
    json: () => initReport(command.opts()),
  });
}
