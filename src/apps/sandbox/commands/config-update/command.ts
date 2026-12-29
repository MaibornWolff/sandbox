import type { Command } from "commander";
import {
  configUpdateCommand,
  configUpdateReport,
} from "#modules/workspace-setup/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerConfigUpdateCommand(
  config: Command,
  json: JsonRegistry,
) {
  const command = config
    .command("update")
    .description("Update configuration from latest templates")
    .option("--project", "Update project-level config (instead of user-level)")
    .option("--apply <hash>", "JSON: apply a reviewed plan")
    .option("--files <ids>", "JSON: comma-separated file IDs to write")
    .option("--tools <ids>", "JSON: comma-separated tool IDs", (value) =>
      value.split(",").map((id: string) => id.trim()),
    );

  json.report(command, schema, {
    text: async () => {
      const options = command.opts();
      if (
        options.apply !== undefined ||
        options.files !== undefined ||
        options.tools
      )
        throw new Error("Use --json with --apply, --files or --tools.");
      await configUpdateCommand(options);
    },
    json: () => configUpdateReport(command.opts()),
  });
}
