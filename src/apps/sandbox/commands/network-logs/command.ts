import { type Command, Option } from "commander";
import {
  networkBlockedCommand,
  networkReport,
} from "#modules/network-diagnostics/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerNetworkLogsCommand(
  network: Command,
  json: JsonRegistry,
) {
  const command = network
    .command("logs")
    .alias("l")
    .description("Show firewall logs")
    .addOption(
      new Option("--status <mode>", "Filter by status")
        .choices(["all", "blocked"])
        .default("blocked"),
    )
    .option("--raw", "Show full raw network diagnostic bundle")
    .option("--no-resolve", "Skip reverse DNS lookup");

  json.report(command, schema, {
    project: true,
    text: () =>
      networkBlockedCommand({ ...network.parent?.opts(), ...command.opts() }),
    json: () => networkReport(command.optsWithGlobals()),
  });
}
