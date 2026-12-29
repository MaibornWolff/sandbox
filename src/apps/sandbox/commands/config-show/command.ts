import type { Command } from "commander";
import { configReport, showConfig } from "../../config-display.js";
import type { JsonRegistry } from "../../json.js";
import { rejectUnknownCommand } from "../unknown-command.js";
import { schema } from "./schema.js";

export function registerConfigShowCommand(config: Command, json: JsonRegistry) {
  const options = { isDefault: true };
  const command = config
    .command("show", options)
    .description("Show merged configuration")
    .hook("preAction", () => {
      // As the default subcommand, `show` also receives mistyped subcommands.
      const requested: string | undefined = config.args[0];
      if (requested && requested !== "show" && !requested.startsWith("-")) {
        rejectUnknownCommand(config, requested);
      }
    });

  json.report(command, schema, {
    project: true,
    host: false,
    ...options,
    text: () => showConfig(config.parent?.opts() ?? {}),
    json: () => configReport(command.optsWithGlobals()),
  });
}
