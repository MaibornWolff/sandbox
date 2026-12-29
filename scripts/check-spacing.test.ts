import { expect, test } from "bun:test";
import { checkSpacing } from "./check-spacing.js";

test("separates declarations while keeping comments attached and preserving CRLF", () => {
  const declarations = [
    "const a = 1; // trailing",
    "/** Returns a. */\r\nfunction getA() { return a; }",
    "export const b = getA();",
  ];
  const { fixed, lines } = checkSpacing(declarations.join("\r\n"));
  expect(lines).toEqual([2, 4]);
  expect(fixed).toBe(declarations.join("\r\n\r\n"));
  expect(checkSpacing(fixed).lines).toEqual([]);
});

test("leaves imports, overloads and local declarations together", () => {
  const input = `import 'a';
import 'b';

function parse(x: string): number;
function parse(x: number): number;
function parse(x: string | number) {
  const n = Number(x);
  const result = Math.floor(n);
  return result;
}`;
  expect(checkSpacing(input).fixed).toBe(input);
});

test("separates sibling tests and suites inside nested describes", () => {
  const input = `describe('outer', () => {
  describe('inner', () => {
    test.each([1])('a', () => {});
    it.skip('b', () => {});
  });
  describe('other', () => {});
});`;
  expect(checkSpacing(input).fixed).toBe(
    input
      .replace("    it.skip", "\n    it.skip")
      .replace("  describe('other'", "\n  describe('other'"),
  );
});
