import { expect, test } from "bun:test";
import { reviewChanges, reviewPermissions } from "./project-review.js";

test("shows references in assignments without disclosing literal or escaped content", () => {
  const permissions = reviewPermissions(
    { env: [`TOKEN=secret=$USER:\${KEY}:\\$ignored`] },
    [],
    {},
  );
  expect(JSON.stringify(permissions)).not.toContain("secret");
  expect(permissions).toMatchObject({
    env: ["TOKEN"],
    env_sources: [
      { name: "TOKEN", source: "assignment", references: ["USER", "KEY"] },
    ],
  });
});

test("does not infer permission changes from snapshots without source information", () => {
  const previous = {
    files: {},
    permissions: { mounts: [], dockerfiles: [], env: ["TOKEN"] },
  };
  const permissions = reviewPermissions({ env: ["TOKEN"] }, [], {});
  expect(
    reviewChanges(previous, { version: 1, files: {}, permissions }),
  ).toBeNull();
});

test("reports a changed reference under the existing env permission", () => {
  const snapshot = (entry: string) => ({
    version: 1 as const,
    files: {},
    permissions: reviewPermissions({ env: [entry] }, [], {}),
  });
  const changes = reviewChanges(
    snapshot("TOKEN=$PUBLIC"),
    snapshot("TOKEN=$PRIVATE"),
  );
  expect(changes?.permissions).toEqual({
    added: [],
    removed: [],
    modified: ["env"],
  });
});
