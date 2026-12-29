import type { Command } from "commander";
import type { JsonRegistry } from "../json.js";
import { registerConfigSchemaCommand } from "./config-schema/command.js";
import { registerConfigShowCommand } from "./config-show/command.js";
import { registerConfigUpdateCommand } from "./config-update/command.js";

export function registerConfigCommands(
  program: Command,
  json: JsonRegistry,
): void {
  const config = program
    .command("config")
    .description("Configuration management")
    .addHelpText(
      "after",
      "\nRun 'sandbox config schema' to see all configuration fields with types and defaults.\n",
    );

  registerConfigShowCommand(config, json);
  registerConfigSchemaCommand(config, json);
  registerConfigUpdateCommand(config, json);
}
