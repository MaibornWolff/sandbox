import { z } from "zod/v4";

export function sizeBytes(value: string): number {
  const unit = value.toUpperCase().endsWith("G") ? 1024 ** 3 : 1024 ** 2;
  return Number(value.slice(0, -1)) * unit;
}

export const sizeInput = z
  .string()
  .regex(/^[1-9]\d*[MG]$/i, 'Use a positive size such as "512M" or "4G".')
  .refine(
    (value) => sizeBytes(value) <= 0xffffffff * 1024 ** 2,
    "Size cannot exceed 4294967295M.",
  );
