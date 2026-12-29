import type { Command } from "commander";
import { displayEnvironmentCheck } from "#modules/diagnostics/index.js";
import {
  initCommand,
  initReport,
  NETWORK_POLICIES,
} from "#modules/workspace-setup/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerInitCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("init")
    .description("Initialize sandbox configuration")
    .option("--review", "Preview file changes with --json before applying them")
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
      "Non-interactive tool selection (comma-separated IDs, e.g. node,mise-env)",
      (value: string) => value.split(",").map((s) => s.trim()),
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
