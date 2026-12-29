import { type Command, Option } from "commander";
import {
  networkAllowCommand,
  networkAllowReport,
} from "#modules/network-diagnostics/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerNetworkAllowCommand(
  network: Command,
  json: JsonRegistry,
) {
  const command = network
    .command("allow")
    .description("Add domains from blocked requests to config")
    .option("--domain <value...>", "JSON: exact values from the selection")
    .addOption(
      new Option("--target <scope>", "JSON: configuration to update").choices([
        "project",
        "global",
      ]),
    );

  json.report(command, schema, {
    project: true,
    text: async () => {
      const options = command.opts();
      if (options.domain || options.target)
        throw new Error("Use --json with --target or --domain.");
      const globalOpts = network.parent?.opts() ?? {};
      await networkAllowCommand(globalOpts);
    },
    json: () => networkAllowReport(command.optsWithGlobals()),
  });
}
