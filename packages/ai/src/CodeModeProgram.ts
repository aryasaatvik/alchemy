/**
 * Programs as function bodies, parsed with acorn. A module of its own, so a
 * Worker that never wraps a program never loads the parser: the code mode
 * layers import it while they build.
 *
 * @module
 */
import { parse, type Program as SyntaxTree } from "acorn";

/** A program as a function body, and how many lines of the body are the program's own. */
export type ProgramBody = (source: string) => {
  readonly body: string;
  readonly module: boolean;
  readonly lines: number;
};

const lineCount = (text: string) => text.split("\n").length;

/** A fence a model put around its program, which the input should not have. */
const FENCE = /^\s*```[a-zA-Z]*\n([\s\S]*?)\n```\s*$/;

/** Where a parse stopped, and why, with the line and column taken off the message. */
interface ParseFailure {
  readonly message: string;
  readonly pos: number;
  readonly line: number;
  readonly column: number;
}

const parseFailure = (cause: unknown): ParseFailure => {
  const error = cause as {
    readonly message?: unknown;
    readonly pos?: unknown;
    readonly loc?: { readonly line?: unknown; readonly column?: unknown };
  };
  return {
    message: String(error?.message ?? cause).replace(/ \(\d+:\d+\)$/, ""),
    pos: typeof error?.pos === "number" ? error.pos : 0,
    line: typeof error?.loc?.line === "number" ? error.loc.line : 1,
    column: typeof error?.loc?.column === "number" ? error.loc.column : 0,
  };
};

const parseProgram = (
  code: string,
  sourceType: "module" | "script",
): { readonly program: SyntaxTree } | { readonly failure: ParseFailure } => {
  try {
    return {
      program: parse(code, {
        ecmaVersion: "latest",
        sourceType,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      }),
    };
  } catch (cause) {
    return { failure: parseFailure(cause) };
  }
};

/** What wraps a body to parse it as one: `yield*` and `return` are legal inside. */
const BODY_PREFIX = "async function* __alchemyBody() {\n";

const nameOf = (node: {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
}) => (node.type === "Identifier" ? node.name! : String(node.value));

/** An exported or imported name as a property key. */
const keyOf = (node: { readonly type: string; readonly name?: string; readonly value?: unknown }) =>
  node.type === "Identifier" ? node.name! : JSON.stringify(node.value);

/**
 * What a module's default export is assigned to. With its `=` it is as
 * wide as `export default`, which it replaces.
 */
const DEFAULT = "__alchemyOut";

/**
 * A program as the body of a function. A program written as a module
 * returns its default export, its imports become lookups, and its other
 * exports plain declarations; any other program is already a body.
 *
 * The program is parsed, so only its own `import` and `export` statements
 * change. Each stays on the lines it was written on, and what replaces
 * `export` is as wide as what it replaces, so a line and column of the
 * body is the same line and column of the program. One that is neither a
 * module nor a body becomes a body that throws the `SyntaxError`, with
 * the line and column in the program.
 */
export const programBody = (
  source: string,
): { readonly body: string; readonly module: boolean } => {
  const { body, module } = programBodyLines(source);
  return { body, module };
};

/** `programBody`, and how many lines of the body are the program's own. */
export const programBodyLines: ProgramBody = (
  source: string,
): { readonly body: string; readonly module: boolean; readonly lines: number } => {
  const code = source.replace(FENCE, "$1");
  const parsed = parseProgram(code, "module");
  if ("failure" in parsed) {
    // `yield*` is not legal in a module: the body of a generator parses inside one.
    const body = parseProgram(`${BODY_PREFIX}${code}\n}`, "script");
    if ("program" in body) return { body: code, module: false, lines: lineCount(code) };
    // Whichever reading got further is the one the program meant.
    const failure =
      body.failure.pos - BODY_PREFIX.length > parsed.failure.pos
        ? { ...body.failure, line: body.failure.line - 1 }
        : parsed.failure;
    const message = `${failure.message} (${failure.line}:${failure.column})`;
    // The message says where the program stops; the `throw` is not a line of it.
    return { body: `throw new SyntaxError(${JSON.stringify(message)});`, module: false, lines: 0 };
  }
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  /** Replace a statement, keeping the lines it was written on. */
  const replace = (start: number, end: number, text: string) =>
    edits.push({
      start,
      end,
      text: `${text}${"\n".repeat(code.slice(start, end).split("\n").length - 1)}`,
    });
  /** Replace the keywords in front of a declaration, keeping where it starts. */
  const overwrite = (start: number, end: number, text: string) => {
    const written = code.slice(start, end);
    const blank = written.replace(/[^\s]/g, " ");
    // Text wider than the keywords, or keywords over two lines, moves what follows.
    if (text.length > written.length || written.slice(0, text.length).includes("\n")) {
      return replace(start, end, text);
    }
    return edits.push({ start, end, text: `${text}${blank.slice(text.length)}` });
  };
  let module = false;
  for (const node of parsed.program.body) {
    if (node.type === "ImportDeclaration") {
      const from = `__alchemyImport(${JSON.stringify(node.source.value)})`;
      const named = node.specifiers.flatMap((specifier) =>
        specifier.type === "ImportSpecifier"
          ? [
              nameOf(specifier.imported) === specifier.local.name
                ? specifier.local.name
                : `${keyOf(specifier.imported)}: ${specifier.local.name}`,
            ]
          : [],
      );
      const text = [
        ...node.specifiers.flatMap((specifier) =>
          specifier.type === "ImportSpecifier" ? [] : [`const ${specifier.local.name} = ${from};`],
        ),
        ...(named.length > 0 ? [`const { ${named.join(", ")} } = ${from};`] : []),
        ...(node.specifiers.length === 0 ? [`${from};`] : []),
      ].join(" ");
      replace(node.start, node.end, text);
    } else if (node.type === "ExportDefaultDeclaration") {
      module = true;
      const declared = node.declaration;
      if (
        (declared.type === "FunctionDeclaration" || declared.type === "ClassDeclaration") &&
        declared.id != null
      ) {
        // A named declaration keeps its name, which the rest of the program may use.
        overwrite(node.start, declared.start, "");
        edits.push({
          start: node.end,
          end: node.end,
          text: ` ${DEFAULT} = ${declared.id.name};`,
        });
      } else {
        overwrite(node.start, declared.start, `${DEFAULT} =`);
        // A function or class expression ends without one.
        if (code[node.end - 1] !== ";") edits.push({ start: node.end, end: node.end, text: ";" });
      }
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.declaration != null) {
        overwrite(node.start, node.declaration.start, "");
      } else if (node.source != null) {
        replace(node.start, node.end, `__alchemyImport(${JSON.stringify(node.source.value)});`);
      } else {
        const exported = node.specifiers.find(
          (specifier) => nameOf(specifier.exported) === "default",
        );
        if (exported !== undefined) module = true;
        replace(
          node.start,
          node.end,
          exported === undefined ? "" : `${DEFAULT} = ${nameOf(exported.local)};`,
        );
      }
    } else if (node.type === "ExportAllDeclaration") {
      replace(node.start, node.end, `__alchemyImport(${JSON.stringify(node.source.value)});`);
    }
  }
  const body = edits.reduceRight(
    (text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`,
    code,
  );
  const lines = lineCount(code);
  // A `var` is in scope from the body's first line, wherever it is declared.
  return module
    ? { body: `${body}\nvar ${DEFAULT}; return ${DEFAULT};`, module, lines }
    : { body, module, lines };
};
