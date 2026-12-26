import { createHash } from "node:crypto";
import { readFileSync, watch as watchDirectory, type FSWatcher as DirectoryWatcher } from "node:fs";
import path from "node:path";
import { watch, type ChokidarOptions, type FSWatcher } from "chokidar";

export interface DependencyChange {
  readonly paths: ReadonlySet<string>;
}

export type DependencyChangeListener = (change: DependencyChange) => void;

export interface DependencyWatcherOptions {
  /** Chokidar options passed to the file watcher. */
  readonly watch?: ChokidarOptions | undefined;
  /**
   * Real path of a directory holding most dependencies. Where the OS reports a
   * whole tree through one handle (macOS, Windows), dependencies below it share
   * a single recursive watch: registering thousands of files one by one takes
   * longer than importing them. Elsewhere, and outside it, each file is watched
   * on its own.
   */
  readonly recursiveRoot?: string | undefined;
  readonly debounceMs?: number | undefined;
}

/**
 * Watches an explicit set of absolute file paths and delivers debounced
 * batches only when their contents change. Chokidar follows editor atomic-save
 * replacements without polling by default. The set is replaced wholesale
 * with {@link set}, so the watcher always mirrors exactly the files the caller
 * currently depends on.
 */
export class DependencyWatcher {
  readonly #options: DependencyWatcherOptions;
  readonly #listeners = new Set<DependencyChangeListener>();
  readonly #watcher: FSWatcher;
  #tree: { readonly prefix: string; readonly watcher: DirectoryWatcher } | undefined;
  /** Directories between the tree's root and its dependencies. */
  readonly #parents = new Set<string>();
  #dependencies: Set<string> = new Set();
  #fingerprints = new Map<string, string | undefined>();
  #pending = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: DependencyWatcherOptions = {}) {
    this.#options = options;
    this.#watcher = watch([], {
      ...options.watch,
      ignoreInitial: true,
    });
    this.#watcher.on("all", (_event, changed) => {
      const absolute = path.resolve(this.#cwd(), changed);
      if (this.#dependencies.has(absolute)) this.#queue([absolute]);
    });
    if (options.recursiveRoot !== undefined) this.#watchTree(options.recursiveRoot);
  }

  get dependencies(): ReadonlySet<string> {
    return this.#dependencies;
  }

  subscribe(listener: DependencyChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Replace the watched set with `dependencies` (absolute paths). */
  set(dependencies: ReadonlySet<string>): void {
    if (this.#closed) return;
    const previous = this.#dependencies;
    this.#dependencies = new Set(dependencies);
    const removed = [...previous].filter((dependency) => !dependencies.has(dependency));
    const added = [...dependencies].filter((dependency) => !previous.has(dependency));
    if (removed.length > 0) {
      for (const dependency of removed) {
        this.#fingerprints.delete(dependency);
        this.#pending.delete(dependency);
      }
      void this.#watcher.unwatch(removed);
    }
    this.#register(added);
  }

  /** Watch one more file (absolute path) without replacing the set. */
  protected add(dependency: string): void {
    if (this.#closed || this.#dependencies.has(dependency)) return;
    this.#dependencies.add(dependency);
    this.#register([dependency]);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#tree?.watcher.close();
    await this.#watcher.close();
    this.#listeners.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #cwd(): string {
    return this.#options.watch?.cwd ?? process.cwd();
  }

  #register(added: ReadonlyArray<string>): void {
    const outside: string[] = [];
    for (const dependency of added) {
      this.#fingerprints.set(dependency, this.#fingerprint(dependency));
      if (this.#tree !== undefined && dependency.startsWith(this.#tree.prefix)) {
        for (
          let parent = path.dirname(dependency);
          parent.length >= this.#tree.prefix.length && !this.#parents.has(parent);
          parent = path.dirname(parent)
        ) {
          this.#parents.add(parent);
        }
      } else {
        outside.push(dependency);
      }
    }
    if (outside.length > 0) this.#watcher.add(outside);
  }

  #watchTree(root: string): void {
    // Linux has no recursive handle: the runtime would walk the whole tree,
    // `node_modules` included, and register every directory in it.
    if (process.platform !== "darwin" && process.platform !== "win32") return;
    if (this.#options.watch?.usePolling === true) return;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    let watcher: DirectoryWatcher;
    try {
      watcher = watchDirectory(root, { recursive: true }, (_event, changed) => {
        // No name means the OS dropped events, so any file may have changed.
        if (changed === null) return this.#queue(this.#below(prefix));
        const absolute = path.join(prefix, changed.toString());
        if (this.#dependencies.has(absolute)) this.#queue([absolute]);
        // A moved or removed directory is reported once, not per file in it.
        else if (this.#parents.has(absolute)) this.#queue(this.#below(absolute + path.sep));
      });
    } catch {
      // Without a tree watch, every file is watched on its own.
      return;
    }
    // Losing the tree watch must not lose changes: watch its files one by one,
    // and compare them all once, since some may have changed in between.
    watcher.on("error", () => {
      if (this.#closed || this.#tree?.watcher !== watcher) return;
      this.#tree = undefined;
      watcher.close();
      const below = this.#below(prefix);
      this.#watcher.add(below);
      this.#queue(below);
    });
    this.#tree = { prefix, watcher };
  }

  #below(prefix: string): string[] {
    return [...this.#dependencies].filter((dependency) => dependency.startsWith(prefix));
  }

  #queue(changed: ReadonlyArray<string>): void {
    if (changed.length === 0) return;
    for (const dependency of changed) this.#pending.add(dependency);
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const pending = this.#pending;
      this.#pending = new Set();
      const paths = new Set<string>();
      for (const dependency of pending) {
        const previous = this.#fingerprints.get(dependency);
        const current = this.#fingerprint(dependency);
        if (current === previous) continue;
        this.#fingerprints.set(dependency, current);
        paths.add(dependency);
      }
      if (paths.size === 0) return;
      for (const listener of this.#listeners) listener({ paths });
    }, this.#options.debounceMs ?? 50);
  }

  #fingerprint(file: string): string | undefined {
    try {
      return createHash("sha256").update(readFileSync(file)).digest("base64url");
    } catch {
      // Missing and unreadable are both materially different from the last
      // successfully read contents, while repeated missing-file events fold
      // onto the same value.
      return undefined;
    }
  }
}
