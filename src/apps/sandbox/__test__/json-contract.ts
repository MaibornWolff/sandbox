import { expect } from "bun:test";
import { z } from "zod";
import type { SandboxAppTest } from "./sandbox-app-test.js";

export const aliases: Readonly<Record<string, string>> = {
  config: "config show",
  "network l": "network logs",
};

export async function publishedSchemas(app: SandboxAppTest) {
  const result = await app.cli.run("schemas", "--json");
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout).schemas;
}

export async function contractClient(app: SandboxAppTest) {
  const schemas = await publishedSchemas(app);

  async function execute(exitCode: number, path: string, args: string[]) {
    const result = await app.cli.run(
      "--verbose",
      ...path.split(" "),
      ...args,
      "--json",
    );
    expect(result.exitCode, `${path}: ${result.stderr}`).toBe(exitCode);
    expect(result.stdout, path).not.toBe("");
    const doc: Record<string, unknown> = JSON.parse(result.stdout);
    z.fromJSONSchema(schemas[aliases[path] ?? path]).parse(doc);
    expect(doc.schemaVersion, path).toBe(1);
    return doc;
  }

  return {
    async run(path: string, ...args: string[]) {
      const doc = await execute(0, path, args);
      if (path === "status") expect(doc.type).toBeUndefined();
      else expect(doc.type, path).toBe("result");
      return doc;
    },
    async reject(path: string, diagnostic: string, ...args: string[]) {
      const result = await app.cli.run(...path.split(" "), "--json", ...args);
      expect(result, path).toMatchObject({ exitCode: 1, stdout: "" });
      expect(result.stderr).toContain(diagnostic);
    },
    async input(path: string, id: string, ...args: string[]) {
      const doc = await execute(2, path, args);
      expect(doc.id, path).toBe(id);
      expect(
        doc.type === "selection" || doc.type === "confirmation",
      ).toBeTrue();
      return doc;
    },
  };
}
