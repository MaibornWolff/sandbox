import { expect, test } from "bun:test";
import { z } from "zod/v4";
import { deprecatedFields } from "./config-deprecations.js";

test("finds deprecated fields in the supplied input, including false and nested array entries", () => {
  const legacy = z.boolean().optional().meta({ deprecated: true });
  const schema = z.object({
    old: legacy,
    missing: legacy,
    groups: z
      .array(
        z
          .object({
            items: z.array(z.union([z.string(), z.object({ legacy })])),
          })
          .transform(({ items }) => items),
      )
      .optional(),
  });
  expect(
    deprecatedFields(schema, {
      old: false,
      groups: [{ items: ["ok", {}, { legacy: true }] }],
    }),
  ).toEqual(["old is deprecated.", "groups[0].items[2].legacy is deprecated."]);
});
