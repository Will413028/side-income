import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Inventory defect 4: every business module carries its own tests.
describe("module layout", () => {
  it("has at least one *.test.ts in every src/modules/* directory", () => {
    const root = path.resolve(import.meta.dirname, "../src/modules");
    const missing = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
      .filter((d) => !readdirSync(path.join(root, d.name)).some((f) => f.endsWith(".test.ts"))).map((d) => d.name);
    expect(missing).toEqual([]);
  });
});

// Plan step 4: every source directory carries its own tests (its fixtures are read by them).
describe("source layout", () => {
  it("has at least one *.test.ts in every src/modules/sources/* directory", () => {
    const root = path.resolve(import.meta.dirname, "../src/modules/sources");
    const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
    expect(dirs.length).toBeGreaterThan(0);
    const missing = dirs.filter((d) => !readdirSync(path.join(root, d.name)).some((f) => f.endsWith(".test.ts"))).map((d) => d.name);
    expect(missing).toEqual([]);
  });
});

// Another project's site shows this data (2026-12-27): a page here would be a second place to keep right.
describe("app", () => {
  it("has route handlers only, no pages", () => {
    const files = readdirSync(path.resolve(import.meta.dirname, "../src/app"), { recursive: true }) as string[];
    expect(files.filter((f) => path.basename(f) === "route.ts").length).toBeGreaterThan(0);
    expect(files.filter((f) => /\.(tsx|jsx|css)$/.test(f))).toEqual([]);
  });
});
