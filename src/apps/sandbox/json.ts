import { type Command, Option } from "commander";
import { z } from "zod";
import {
  confirmationSchema,
  type ProjectConfirmation,
} from "#modules/configuration/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { requireHost } from "./host-environment.js";

const success = { schemaVersion: 1, type: "result" } as const;

const nonJson: Record<string, "text" | "interactive" | "passthrough"> = {
  "": "interactive",
  assist: "interactive",
  run: "passthrough",
  exec: "passthrough",
  escape: "passthrough",
  "container start": "passthrough",
  container: "text",
  network: "text",
  config: "text",
};

const registered = new WeakMap<Command, Options>();

function commandPath(cmd: Command): string {
  if (!cmd.parent) return "";
  return `${commandPath(cmd.parent)} ${cmd.name()}`.trim();
}

export function capabilities(program: Command) {
  const modes: Record<string, "json" | "passthrough" | "interactive" | "text"> =
    {};
  function visit(cmd: Command) {
    const mode = classification(cmd);
    if (!mode)
      throw new Error(`Missing output classification for ${commandPath(cmd)}`);
    modes[commandPath(cmd) || "sandbox"] = mode;
    if (registered.get(cmd)?.isDefault && cmd.parent)
      modes[commandPath(cmd.parent)] = mode;
    for (const alias of cmd.aliases()) {
      const parent = cmd.parent ? commandPath(cmd.parent) : "";
      modes[`${parent} ${alias}`.trim()] = mode;
    }
    for (const child of cmd.commands) visit(child);
  }
  visit(program);
  return modes;
}

export function classification(cmd: Command) {
  return (
    nonJson[commandPath(cmd)] ?? (registered.has(cmd) ? "json" : undefined)
  );
}

function schemaFor(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: "input" });
}

function write(value: unknown) {
  getTerminal().stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

type WithReview = <T>(
  run: () => Promise<T>,
) => Promise<T | ProjectConfirmation>;

interface Action<T> extends Options {
  text?: () => void | Promise<void>;
  json: () => T | Promise<T>;
}

type Payload<T> = T extends { type: "result" }
  ? Omit<T, "schemaVersion" | "type">
  : Omit<T, "schemaVersion">;

interface Options {
  host?: boolean;
  project?: boolean;
  isDefault?: boolean;
}

export function createJsonRegistry(withReview: WithReview) {
  const schemas = new Map<string, z.ZodType>();

  function attach(cmd: Command, schema: z.ZodType, action: Action<unknown>) {
    const path = commandPath(cmd);
    registered.set(cmd, action);
    schemas.set(path, schema);
    cmd
      .addOption(
        new Option("--json", "Print a JSON response").conflicts("jsonSchema"),
      )
      .option("--json-schema", "Print the JSON response schema")
      .action(async () => {
        if (cmd.opts().jsonSchema) return write(schemaFor(schema));
        if (action.host !== false) requireHost(path);
        if (!cmd.opts().json && action.text) return action.text();
        const document = schema.parse(await action.json());
        write(document);
        if (needsInput(document)) throw new InputRequired();
      });
  }

  function bind<T extends z.ZodType>(
    cmd: Command,
    schema: T,
    action: Action<z.output<T>>,
  ) {
    attach(cmd, schema, action);
  }

  function report<T extends z.ZodType>(
    cmd: Command,
    schema: T,
    action: Action<Payload<z.output<T>>>,
  ) {
    const execute = async () => ({ ...success, ...(await action.json()) });
    const response = action.project ? schema.or(confirmationSchema) : schema;
    const json = action.project ? () => withReview(execute) : execute;
    attach(cmd, response, { ...action, json });
  }

  return {
    bind,
    report,
    commands: () => [...schemas.keys()],
    schemas: () =>
      Object.fromEntries(
        [...schemas].map(([path, schema]) => [path, schemaFor(schema)]),
      ),
  };
}

export type JsonRegistry = ReturnType<typeof createJsonRegistry>;

class InputRequired extends Error {
  readonly reported = true;
  readonly exitCode = 2;
}

function needsInput(doc: unknown) {
  if (!doc || typeof doc !== "object" || !("type" in doc)) return false;
  return doc.type === "confirmation" || doc.type === "selection";
}
