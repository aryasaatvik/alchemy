import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@alchemy.run/test";

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Where a specifier inside the AI and Pi packages resolves to, or `undefined` outside them. */
const resolveSpecifier = (from: string, specifier: string): string | undefined => {
  const workspace = /^@alchemy\.run\/(ai|pi)(?:\/(.+))?$/.exec(specifier);
  const base = specifier.startsWith(".")
    ? resolve(dirname(from), specifier)
    : workspace !== null
      ? resolve(packages, workspace[1]!, "src", workspace[2] ?? "index")
      : undefined;
  if (base === undefined) return;
  for (const file of [base, `${base}.ts`, resolve(base, "index.ts")])
    if (existsSync(file) && file.endsWith(".ts")) return file;
  throw new Error(`${specifier} from ${from} does not resolve`);
};

/** The value imports and re-exports of a module: what loads with it. Type-only ones load nothing. */
const staticImports = (source: string): string[] =>
  Array.from(
    source.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm),
    (match) => match[1]!,
  );

/** Every external package a module loads when it is evaluated, following the AI and Pi sources. */
const startupPackages = (entry: string): Set<string> => {
  const seen = new Set<string>();
  const external = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of staticImports(readFileSync(file, "utf8"))) {
      const target = resolveSpecifier(file, specifier);
      if (target === undefined) external.add(specifier);
      else visit(target);
    }
  };
  visit(resolveSpecifier(packages, entry)!);
  return external;
};

describe("code mode at startup", { tags: ["unit"] }, () => {
  // A Worker that imports the AI or Pi package evaluates its static graph when it starts; the
  // parser loads only when a code mode layer builds.
  for (const entry of ["@alchemy.run/ai", "@alchemy.run/pi", "@alchemy.run/pi/Harness"])
    it(`${entry} does not load acorn`, () => {
      const loaded = [...startupPackages(entry)];
      expect(loaded.filter((name) => name === "acorn" || name.startsWith("acorn/"))).toEqual([]);
    });

  it("the program parser does load acorn", () => {
    expect(startupPackages("@alchemy.run/ai/CodeModeProgram")).toContain("acorn");
  });
});
