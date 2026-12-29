import type { Command } from "commander";
import type { JsonRegistry } from "../json.js";
import { registerNetworkAllowCommand } from "./network-allow/command.js";
import { registerNetworkLogsCommand } from "./network-logs/command.js";

export function registerNetworkCommands(
  program: Command,
  json: JsonRegistry,
): void {
  const network = program
    .command("network")
    .description("Network diagnostics")
    .addHelpText(
      "after",
      `
Examples:
  $ sandbox network logs              # Show blocked requests
  $ sandbox network logs --status=all # Show all requests (blocked + allowed)
  $ sandbox network allow             # Interactively add domains to config
`,
    );

  registerNetworkLogsCommand(network, json);
  registerNetworkAllowCommand(network, json);
}
