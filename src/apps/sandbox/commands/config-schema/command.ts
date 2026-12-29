import type { Command } from "commander";
import {
  formatConfigReference,
  getConfigFields,
} from "#modules/configuration/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerConfigSchemaCommand(
  config: Command,
  json: JsonRegistry,
) {
  const command = config
    .command("schema")
    .allowExcessArguments(false)
    .description(
      "Show all configuration fields with types, defaults, and merge rules",
    );

  json.report(command, schema, {
    host: false,
    text: () => {
      getTerminal().stdout.write(`${formatConfigReference("text")}\n`);
    },
    json: () => ({ fields: getConfigFields() }),
  });
}
