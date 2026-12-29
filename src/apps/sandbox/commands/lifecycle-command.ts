import type { Command } from "commander";
import type { JsonRegistry } from "../json.js";
import { registerBuildCommand } from "./build/command.js";
import { registerCleanCommand } from "./clean/command.js";
import { registerDoctorCommand } from "./doctor/command.js";
import { registerInitCommand } from "./init/command.js";
import { registerStatusCommand } from "./status/command.js";
import { registerStopCommand } from "./stop/command.js";
import { registerUpdateCommand } from "./update/command.js";
import { registerUpgradeCommand } from "./upgrade/command.js";

export function registerLifecycleCommands(
  program: Command,
  json: JsonRegistry,
): void {
  registerBuildCommand(program, json);
  registerUpgradeCommand(program, json);
  registerStatusCommand(program, json);
  registerStopCommand(program, json);
  registerInitCommand(program, json);
  registerCleanCommand(program, json);
  registerUpdateCommand(program, json);
  registerDoctorCommand(program, json);
}
