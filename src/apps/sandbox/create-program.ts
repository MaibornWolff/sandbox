import { Command } from "commander";
import {
  execInSession,
  runCommand,
  runShell,
} from "#modules/sandbox-containers/index.js";
import {
  getVersion,
  warnIfUpdateAvailable,
} from "#modules/self-update/index.js";
import { getLogger } from "#platform/logging/index.js";
import { registerAssistCommand } from "./commands/assist-command.js";
import {
  configureGlobalOptions,
  mergeCliOptions,
  validateRunOptions,
} from "./commands/cli-options.js";
import { registerConfigCommands } from "./commands/config-command.js";
import { registerContainerCommands } from "./commands/container-command.js";
import { registerDiscoveryCommands } from "./commands/discovery-command.js";
import { registerEscapeCommand } from "./commands/escape-command.js";
import { registerLifecycleCommands } from "./commands/lifecycle-command.js";
import { registerNetworkCommands } from "./commands/network-command.js";
import { registerTrustCommand } from "./commands/trust/command.js";
import { rejectUnknownCommand } from "./commands/unknown-command.js";
import {
  displaySandboxInfo,
  isInsideSandbox,
  requireHost,
} from "./host-environment.js";
import type { JsonRegistry } from "./json.js";

/**
 * Register all CLI subcommands
 */
function registerCommands(program: Command, json: JsonRegistry): void {
  program.action(async (options, cmd) => {
    const unknownArgs = cmd.args.filter((arg: string) => !arg.startsWith("-"));
    if (unknownArgs.length > 0) {
      rejectUnknownCommand(cmd, unknownArgs[0]);
    }
    if (isInsideSandbox()) {
      displaySandboxInfo();
      return;
    }
    warnIfUpdateAvailable();
    await runShell(options);
  });

  program
    .command("run")
    .description("Run command in sandbox")
    .argument("<command...>", "Command to run")
    .option(
      "-s, --silent",
      "Suppress Sandbox logs while preserving command output",
    )
    .allowUnknownOption()
    .addHelpText(
      "after",
      `
Examples:
  $ sandbox run claude
  $ sandbox run --no-build claude
  $ sandbox run -- sh -c 'echo "$HOME"'
  $ sandbox run -- curl -fsS https://example.com

Note:
  Use '--' before commands that include flags (for example: '-c').
`,
    )
    .action(async (command, options, cmd) => {
      requireHost("run");
      const globalOpts = cmd.parent.opts();
      const mergedOptions = mergeCliOptions(globalOpts, options);
      validateRunOptions(mergedOptions, cmd);
      if (mergedOptions.silent) {
        getLogger().setSilent(true);
      }
      if (!mergedOptions.silent) warnIfUpdateAvailable();
      await runCommand(command, mergedOptions);
    });

  program
    .command("exec")
    .description(
      "Run a command in an existing sandbox without a TTY or a new session",
    )
    .requiredOption(
      "--session <id>",
      "Running session ID or unique prefix (at least 6 characters)",
    )
    .argument("<command...>", "Command and arguments after --")
    .action(async (command: string[], options: { session: string }) => {
      requireHost("exec");
      getLogger().setSilent(true);
      await execInSession(options.session, command);
    });

  registerEscapeCommand(program);
  registerLifecycleCommands(program, json);
  registerConfigCommands(program, json);
  registerAssistCommand(program);
  registerNetworkCommands(program, json);
  registerContainerCommands(program);
  registerDiscoveryCommands(program, json);
  registerTrustCommand(program, json);
}

/**
 * Run the CLI program
 */
export function buildProgram(json: JsonRegistry): Command {
  const program = new Command();

  program
    .name("sandbox")
    .description("Container sandbox CLI for coding agents")
    .version(getVersion())
    .allowExcessArguments();
  program.configureHelp({ showGlobalOptions: true });

  program.hook("preAction", (thisCommand) => {
    const opts = thisCommand.opts();
    if (opts.verbose) {
      getLogger().setVerbose(true);
    }
  });

  configureGlobalOptions(program);
  registerCommands(program, json);

  if (isInsideSandbox()) {
    program.addHelpText(
      "after",
      "\nRunning inside sandbox. Some commands are host-only. Run 'sandbox' for info.\n",
    );
  }

  return program;
}
