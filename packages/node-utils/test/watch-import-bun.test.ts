import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { trackBunImports } from "../src/watch/bun-import-tracker.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("trackBunImports", () => {
  it("records project-local modules and reports changes to them", async () => {
    const temporaryDirectory = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), "alchemy-import-bun-")),
    );
    temporaryDirectories.push(temporaryDirectory);
    const directory = path.join(temporaryDirectory, "project");
    mkdirSync(directory);
    const entry = path.join(directory, "entry.ts");
    const dependency = path.join(directory, "dependency.ts");
    const external = path.join(temporaryDirectory, "external.ts");
    writeFileSync(
      entry,
      [
        'import { text } from "./dependency.ts";',
        'import { externalText } from "../external.ts";',
        "interface Result { text: string; externalText: string }",
        "export const result: Result = { text, externalText };",
      ].join("\n"),
    );
    writeFileSync(dependency, 'export const text: string = "original";\n');
    writeFileSync(external, 'export const externalText: string = "external";\n');

    // The project root is wider than the entrypoint directory, as it is in a
    // stack with `infra/alchemy.run.ts` importing from sibling `src/` trees.
    const tracker = trackBunImports({
      root: temporaryDirectory,
      debounceMs: 10,
    });
    try {
      const module = (await import(entry)) as {
        result: { text: string; externalText: string };
      };
      expect(module.result).toEqual({
        text: "original",
        externalText: "external",
      });
      expect(tracker.dependencies).toEqual(new Set([entry, dependency, external]));

      const unchanged: ReadonlySet<string>[] = [];
      const unsubscribeUnchanged = tracker.subscribe(({ paths }) => unchanged.push(paths));
      // Give chokidar a moment to arm the file watchers before writing.
      await new Promise((resolve) => setTimeout(resolve, 200));
      writeFileSync(dependency, 'export const text: string = "original";\n');
      await new Promise((resolve) => setTimeout(resolve, 100));
      unsubscribeUnchanged();
      expect(unchanged).toEqual([]);

      const changed = new Promise<ReadonlySet<string>>((resolve) =>
        tracker.subscribe(({ paths }) => resolve(paths)),
      );
      writeFileSync(dependency, 'export const text: string = "changed";\n');
      const paths = await Promise.race([
        changed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("watch timed out")), 3000),
        ),
      ]);
      expect(paths).toEqual(new Set([dependency]));
    } finally {
      await tracker.close();
    }
  });

  it("leaves dependencies in the root's own node_modules alone", async () => {
    const temporaryDirectory = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), "alchemy-import-bun-nm-")),
    );
    temporaryDirectories.push(temporaryDirectory);
    const packageDirectory = path.join(temporaryDirectory, "node_modules", "cjs-dep");
    mkdirSync(packageDirectory, { recursive: true });
    const dependency = path.join(packageDirectory, "index.js");
    writeFileSync(
      path.join(packageDirectory, "package.json"),
      '{"name":"cjs-dep","version":"1.0.0","main":"index.js"}\n',
    );
    // CommonJS: Bun cannot hand this back through `onLoad` without losing its
    // exports (oven-sh/bun#19279), so intercepting it breaks the import.
    writeFileSync(dependency, 'function hi() { return "hi"; }\nmodule.exports = hi;\n');
    const entry = path.join(temporaryDirectory, "entry.ts");
    writeFileSync(
      entry,
      ['import hi from "cjs-dep";', "export const greeting: string = hi();"].join("\n"),
    );

    const tracker = trackBunImports({
      root: temporaryDirectory,
      debounceMs: 10,
    });
    try {
      const module = (await import(entry)) as { greeting: string };
      expect(module.greeting).toBe("hi");
      expect(tracker.dependencies).toEqual(new Set([entry]));
    } finally {
      await tracker.close();
    }
  });

  it("reports every way an editor or Git replaces a loaded file, and nothing else", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "alchemy-import-bun-save-")));
    temporaryDirectories.push(root);
    const nested = path.join(root, "src", "deep");
    mkdirSync(nested, { recursive: true });
    const entry = path.join(root, "entry.ts");
    const leaf = path.join(nested, "leaf.ts");
    writeFileSync(entry, 'export { value } from "./src/deep/leaf.ts";\n');
    writeFileSync(leaf, "export const value: number = 1;\n");

    // A different spelling of the root must still match the real paths Bun reports.
    const tracker = trackBunImports({ root: `${root}${path.sep}src${path.sep}..`, debounceMs: 20 });
    const batches: string[][] = [];
    tracker.subscribe(({ paths }) => batches.push([...paths]));
    const next = async (change: () => void) => {
      const before = batches.length;
      change();
      const deadline = Date.now() + 3000;
      while (batches.length === before && Date.now() < deadline) await Bun.sleep(10);
      return batches.slice(before).flat();
    };
    try {
      expect(((await import(entry)) as { value: number }).value).toBe(1);
      expect(tracker.dependencies).toEqual(new Set([entry, leaf]));
      await Bun.sleep(200);

      // An edit straight after a load is seen without waiting for a per-file watch.
      expect(await next(() => writeFileSync(leaf, "export const value = 2;\n"))).toEqual([leaf]);

      // Atomic save: write a sibling, rename it over the file. Twice, since a
      // watch bound to the first inode misses the second.
      for (const value of [3, 4]) {
        expect(
          await next(() => {
            writeFileSync(`${leaf}.tmp`, `export const value = ${value};\n`);
            renameSync(`${leaf}.tmp`, leaf);
          }),
        ).toEqual([leaf]);
      }

      // Deleting and recreating the file are both changes.
      expect(await next(() => unlinkSync(leaf))).toEqual([leaf]);
      expect(await next(() => writeFileSync(leaf, "export const value = 5;\n"))).toEqual([leaf]);

      // Moving a parent away changes the files below it.
      const away = path.join(root, "away");
      expect(await next(() => renameSync(path.join(root, "src"), away))).toEqual([leaf]);
      expect(await next(() => renameSync(away, path.join(root, "src")))).toEqual([leaf]);

      // Files nobody loaded, and rewrites with the same bytes, are not changes.
      const before = batches.length;
      writeFileSync(path.join(nested, "unloaded.ts"), "export const other = 1;\n");
      writeFileSync(leaf, "export const value = 5;\n");
      await Bun.sleep(300);
      expect(batches.slice(before)).toEqual([]);
    } finally {
      await tracker.close();
    }
    writeFileSync(leaf, "export const value = 6;\n");
    await Bun.sleep(100);
    expect(batches.flat().length).toBe(7);
  });

  it("reports a change in the last of thousands of loaded modules", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "alchemy-import-bun-many-")));
    temporaryDirectories.push(root);
    const count = 2_000;
    for (let index = 0; index < count; index++) {
      const directory = path.join(root, `m${index % 50}`);
      if (index < 50) mkdirSync(directory);
      writeFileSync(path.join(directory, `${index}.ts`), `export const v${index} = ${index};\n`);
    }
    const entry = path.join(root, "entry.ts");
    writeFileSync(
      entry,
      Array.from({ length: count }, (_, i) => `import "./m${i % 50}/${i}.ts";`).join("\n"),
    );
    const tracker = trackBunImports({ root, debounceMs: 10 });
    try {
      await import(entry);
      expect(tracker.dependencies.size).toBe(count + 1);
      const last = path.join(root, `m${(count - 1) % 50}`, `${count - 1}.ts`);
      const changed = new Promise<ReadonlySet<string>>((resolve) =>
        tracker.subscribe(({ paths }) => resolve(paths)),
      );
      await Bun.sleep(200);
      writeFileSync(last, "export const edited = true;\n");
      expect(await Promise.race([changed, Bun.sleep(5000).then(() => "watch timed out")])).toEqual(
        new Set([last]),
      );
    } finally {
      await tracker.close();
    }
  }, 30_000);
});
