import { describe, expect, test } from "bun:test";
import {
  parseAllowedNetwork,
  parseAllowedNetworks,
  parseMount,
  parsePort,
} from "./config-value-parsing.js";

test.each([
  ["/tmp", "/tmp:/tmp:ro"],
  ["/tmp:rw", "/tmp:/tmp:rw"],
  ["/data:ro", "/data:/data:ro"],
  ["~/data:rw", "~/data:~/data:rw"],
  ["./output:rw", "./output:./output:rw"],
  ["/src:/dst", "/src:/dst:ro"],
  ["/src:/dst:rw", "/src:/dst:rw"],
  ["/src:/dst:ro", "/src:/dst:ro"],
  ["/path with spaces:/dest", "/path with spaces:/dest:ro"],
  ["/src:/data/rw", "/src:/data/rw:ro"],
  ["C:\\Users\\foo", "C:\\Users\\foo:/mnt/c/Users/foo:ro"],
  ["C:\\Users\\foo:rw", "C:\\Users\\foo:/mnt/c/Users/foo:rw"],
  ["C:\\Users\\foo:ro", "C:\\Users\\foo:/mnt/c/Users/foo:ro"],
  ["C:\\data:/container", "C:\\data:/container:ro"],
  ["C:\\data:/container:rw", "C:\\data:/container:rw"],
  ["d:\\projects:/app:rw", "d:\\projects:/app:rw"],
  [
    "C:\\Program Files\\App",
    "C:\\Program Files\\App:/mnt/c/Program Files/App:ro",
  ],
  ["\\\\server\\share:/data:ro", "\\\\server\\share:/data:ro"],
  ["C:/Users/foo", "C:/Users/foo:/mnt/c/Users/foo:ro"],
  ["C:/Users/foo:rw", "C:/Users/foo:/mnt/c/Users/foo:rw"],
  ["C:/data:/container:rw", "C:/data:/container:rw"],
  [
    "C:/projects/20 - LoKeyFlow/app",
    "C:/projects/20 - LoKeyFlow/app:/mnt/c/projects/20 - LoKeyFlow/app:ro",
  ],
] as const)("parseMount %s", (input, expected) => {
  expect(parseMount(input)).toBe(expected);
});

test.each([
  ["8080", "8080:8080"],
  ["8080:3000", "8080:3000"],
  ["127.0.0.1:8080:3000", "127.0.0.1:8080:3000"],
  ["3000", "3000:3000"],
  ["9000:8080", "9000:8080"],
  ["[::1]:8080:3000", "[::1]:8080:3000"],
  ["192.168.1.1:8080:3000", "192.168.1.1:8080:3000"],
] as const)("parsePort %s", (input, expected) => {
  expect(parsePort(input)).toBe(expected);
});

describe("allow_network", () => {
  test("accepts bracketed IPv6 and preserves default ports and port sets", () => {
    expect(
      parseAllowedNetworks(
        ["[2001:db8::1]:{22, 443}", "*.example.org", "db.example.org:{*}"],
        "microsandbox",
      ),
    ).toEqual([
      { host: "2001:db8::1", wildcard: false, ports: [22, 443] },
      { host: "example.org", wildcard: true, ports: [80, 443] },
      { host: "db.example.org", wildcard: false, ports: "*" },
    ]);
  });

  test("rejects IPv6 when the guest firewall cannot enforce it", () => {
    expect(() => parseAllowedNetworks(["[::1]:443"], "docker")).toThrow("IPv6");
  });

  test.each([
    "host:443:22",
    "host:443/udp",
    "host:{22,443x}",
    "host:80.2",
    "host:80-90",
    "host:443,80",
    "2001:db8::1",
    "[example.org]:22",
    "[2001:db8:::1]:443",
    "[1:2]:443",
    "[::1]:80a",
  ])("does not silently reinterpret %s", (value) => {
    for (const runtime of ["microsandbox", "docker"] as const) {
      expect(() => parseAllowedNetworks([value], runtime)).toThrow(
        "allow_network",
      );
    }
  });
});

describe("parseAllowedNetwork", () => {
  test.each([
    ["github.com", "github.com", [80, 443]],
    ["github.com:443", "github.com", [443]],
    ["github.com:{22,443}", "github.com", [22, 443]],
    ["api.example.com:{80, 443, 8080}", "api.example.com", [80, 443, 8080]],
    ["localhost:8080", "localhost", [8080]],
    ["*.example.com", "example.com", [80, 443]],
    ["*.example.com:443", "example.com", [443]],
    ["*.example.com:{80,443}", "example.com", [80, 443]],
    ["example.com:*", "example.com", "*"],
    ["example.com:{*}", "example.com", "*"],
    ["*.example.com:*", "example.com", "*"],
    ["*.example.com:{*}", "example.com", "*"],
  ] satisfies [string, string, number[] | "*"][])(
    "parses %s",
    (value, host, ports) => {
      expect(parseAllowedNetwork(value)).toEqual({
        host,
        ports,
        wildcard: value.startsWith("*."),
      });
    },
  );

  for (const value of [
    "example.com:{443,*}",
    "example.com:{*,443}",
    "example.com:{*,*}",
  ]) {
    test(`rejects mixed wildcard port set: ${value}`, () => {
      expect(() => parseAllowedNetwork(value)).toThrow(
        `Invalid wildcard port set in '${value}': '*' must be the only port`,
      );
    });
  }

  test("error: mid-string wildcard", () => {
    expect(() => parseAllowedNetwork("foo.*.com")).toThrow("Invalid wildcard");
  });

  test("error: trailing wildcard", () => {
    expect(() => parseAllowedNetwork("foo.com.*")).toThrow("Invalid wildcard");
  });

  test("error: invalid port number", () => {
    expect(() => parseAllowedNetwork("github.com:invalid")).toThrow(
      "Invalid port number",
    );
  });

  test("error: port out of range (too high)", () => {
    expect(() => parseAllowedNetwork("github.com:99999")).toThrow(
      "Invalid port number",
    );
  });

  test("error: port out of range (zero)", () => {
    expect(() => parseAllowedNetwork("github.com:0")).toThrow(
      "Invalid port number",
    );
  });

  test("error: empty port list", () => {
    expect(() => parseAllowedNetwork("github.com:{}")).toThrow(
      "Empty port list",
    );
  });

  test("error: invalid port in list", () => {
    expect(() => parseAllowedNetwork("github.com:{22,invalid}")).toThrow(
      "Invalid port number",
    );
  });

  test("single port in braces: github.com:{443}", () => {
    expect(parseAllowedNetwork("github.com:{443}")).toEqual({
      host: "github.com",
      ports: [443],
      wildcard: false,
    });
  });
});
