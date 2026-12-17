import { z } from "zod/v4";

function inputSchema(field: z.core.$ZodType, value: unknown) {
  if (
    field instanceof z.ZodOptional ||
    field instanceof z.ZodDefault ||
    field instanceof z.ZodLazy
  )
    return field.unwrap();
  if (field instanceof z.ZodPipe) return field.in;
  if (field instanceof z.ZodUnion) {
    return field.options.find((option) => z.safeParse(option, value).success);
  }
  return undefined;
}

export function deprecatedFields(
  field: z.core.$ZodType,
  value: unknown,
  path = "",
): string[] {
  const metadata = z.globalRegistry.get(field);
  if (metadata?.deprecated) {
    return [`${path} is deprecated. ${metadata.description ?? ""}`.trimEnd()];
  }
  const inner = inputSchema(field, value);
  if (inner) return deprecatedFields(inner, value, path);
  if (field instanceof z.ZodArray && Array.isArray(value)) {
    return value.flatMap((item, index) =>
      deprecatedFields(field.element, item, `${path}[${index}]`),
    );
  }
  if (field instanceof z.ZodObject && value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => {
      const child = field.shape[key];
      return child
        ? deprecatedFields(child, item, path ? `${path}.${key}` : key)
        : [];
    });
  }
  return [];
}
