/**
 * `bun run v3:parity`: every part of the 2.x SDK has a row in `v3/PARITY.md` (phase 0, task 4).
 *
 * The parts are read, not listed by hand:
 *
 * - every export of `packages/sdk/src/index.ts`, read with the TypeScript checker, so that the
 *   names `export *` passes on from `@surrealdb/sqon` count too;
 * - every public member of `Surreal`, the session, the transaction, the queryable they share,
 *   the request scope, the API builder, each builder a call returns and the SDK's own base
 *   classes of the builders and the streams, as each class declares it, so that a member shared
 *   by several classes has one row, under the class that declares it;
 * - every field of each exported `...Options` interface or type, the configuration of 2.x;
 * - every export of `@surrealdb/node` and `@surrealdb/wasm`, the embedded engines;
 * - the classes and types whose members 2.x code reads and no row above lists, the error
 *   classes with members of their own, `Frame`, `Publisher`, `QueryStats`, `QueryTrace` and
 *   `SurrealEvents`, one row each, and the package's export conditions;
 * - every test file and type-test file at 2.2.2, commit `00f3b28`, read from git.
 *
 * The 2.x source is read from git at `frozen`, the last commit before the switch deleted it, as
 * it stood there. It differs from 2.2.2 only in the eight lines the TypeScript 7.1 merge changed
 * in `engine/rpc.ts`.
 *
 * The check fails on a part with no row, on a row for a part that does not exist, on a part
 * with two rows, on a lane that is not one of `v3/GOAL.md`, on a status other than `todo`,
 * `done` or `removed: <reason>`, on a `done` row that names no 3.0 form, and on a `done` row of
 * an export or an engine whose 3.0 form names an export that the built entries do not export
 * (`unexported`). `--write` adds a row for each missing part, marked `todo`, and
 * leaves every existing row as it is.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

export const release = "00f3b28";

/** The last commit with the 2.x source, before the switch deleted it. */
export const frozen = "37ed3c6";

/**
 * Writes the 2.x source at `frozen` into a new temporary directory and gives its path, so that
 * `inventory` reads it with the checker as it read the checkout before the switch.
 */
export const frozenTree = (root: string): string => {
    // Inside the checkout's `node_modules`, so that the tree resolves the packages it imports.
    const cache = join(root, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, "v3-parity-"));
    const paths = [
        "packages/sdk/src",
        "packages/sqon/src",
        "packages/node/src-ts",
        "packages/wasm/src-ts",
    ];
    const archive = Bun.spawnSync(["git", "archive", "--format=tar", frozen, "--", ...paths], {
        cwd: root,
    });
    if (archive.exitCode !== 0) throw new Error(archive.stderr.toString());
    const unpack = Bun.spawnSync(["tar", "-x", "-C", dir], { stdin: archive.stdout });
    if (unpack.exitCode !== 0) throw new Error(unpack.stderr.toString());
    return dir;
};

export const lanes = [
    "values",
    "machine",
    "transport",
    "client",
    "promise",
    "engines",
    "tests",
    "driver",
] as const;
export type Lane = (typeof lanes)[number];

export const sections = {
    export: "Exports of `surrealdb`",
    engine: "Exports of `@surrealdb/node` and `@surrealdb/wasm`",
    member: "Methods and properties",
    option: "Configuration options",
    detail: "Members of other classes and types",
    test: "Test files",
} as const;
export type Kind = keyof typeof sections;

export interface Part {
    readonly kind: Kind;
    /** What the row is keyed by: a name, `Class.member`, `Options.field` or a path. */
    readonly name: string;
    /** Where 2.x declares it. */
    readonly source: string;
}

export interface Row {
    readonly kind: Kind;
    readonly name: string;
    /**
     * The form of the part the row is about, written after the name in the first cell, as in
     * `` `SurrealQueryable#run`, the versioned form ``: a part with two forms, one built and one
     * not, has a row for each. Empty for a row about the whole part.
     */
    readonly variant: string;
    readonly form: string;
    readonly lane: string;
    readonly status: string;
    readonly line: number;
}

export interface Problem {
    readonly line: number;
    readonly message: string;
}

/**
 * The classes and types whose members have one row for the whole class or type, by the file that
 * declares them: each row names, for every member, its 3.0 form, or why it has none.
 */
const detailedTypes: ReadonlyArray<readonly [string, string]> = [
    ["errors.ts", "ValidationError"],
    ["errors.ts", "ConfigurationError"],
    ["errors.ts", "QueryError"],
    ["errors.ts", "SerializationError"],
    ["errors.ts", "NotAllowedError"],
    ["errors.ts", "NotFoundError"],
    ["errors.ts", "HttpConnectionError"],
    ["errors.ts", "UnsupportedVersionError"],
    ["errors.ts", "SchemaValidationError"],
    ["utils/frame.ts", "Frame"],
    ["utils/publisher.ts", "Publisher"],
    ["types/surreal.ts", "QueryStats"],
    ["types/trace.ts", "QueryTrace"],
    ["api/surreal.ts", "SurrealEvents"],
];

/** The classes whose members have rows, by the file that declares them. */
const memberClasses: ReadonlyArray<readonly [string, string]> = [
    // The SDK's own base classes, whose members every builder and stream has.
    ["internal/dispatched-promise.ts", "DispatchedPromise"],
    ["utils/stream-views.ts", "StreamView"],
    ["api/surreal.ts", "Surreal"],
    ["api/session.ts", "SurrealSession"],
    ["api/transaction.ts", "SurrealTransaction"],
    ["api/queryable.ts", "SurrealQueryable"],
    ["api/request-scope.ts", "SurrealRequestScope"],
    ["api/api.ts", "SurrealApi"],
    ["api/export.ts", "ExportPromise"],
    ["api/export.ts", "ExportModelPromise"],
    ["api/import.ts", "ImportPromise"],
    ["query/api.ts", "ApiPromise"],
    ["query/auth.ts", "AuthPromise"],
    ["query/create.ts", "CreatePromise"],
    ["query/delete.ts", "DeletePromise"],
    ["query/insert.ts", "InsertPromise"],
    ["query/live.ts", "ManagedLivePromise"],
    ["query/live.ts", "UnmanagedLivePromise"],
    ["query/query.ts", "Query"],
    ["query/relate.ts", "RelatePromise"],
    ["query/run.ts", "RunPromise"],
    ["query/select.ts", "SelectPromise"],
    ["query/update.ts", "UpdatePromise"],
    ["query/upsert.ts", "UpsertPromise"],
    ["utils/live.ts", "LiveSubscription"],
    ["utils/live.ts", "ManagedLiveSubscription"],
    ["utils/live.ts", "UnmanagedLiveSubscription"],
    ["utils/stream-views.ts", "RowStream"],
    ["utils/stream-views.ts", "StatementStream"],
];

const isPublic = (declaration: ts.Declaration): boolean => {
    const modifiers = ts.canHaveModifiers(declaration) ? (ts.getModifiers(declaration) ?? []) : [];
    if (
        modifiers.some(
            (m) =>
                m.kind === ts.SyntaxKind.PrivateKeyword ||
                m.kind === ts.SyntaxKind.ProtectedKeyword,
        )
    ) {
        return false;
    }
    const name = ts.getNameOfDeclaration(declaration);
    return name === undefined || !ts.isPrivateIdentifier(name);
};

/** The parts of the 2.x SDK, read from the source and from git. */
export const inventory = (root: string, repository: string = root): ReadonlyArray<Part> => {
    const sdk = join(root, "packages/sdk/src");
    const program = ts.createProgram([join(sdk, "index.ts")], {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
        paths: { "@surrealdb/sqon": [join(root, "packages/sqon/src")] },
    });
    const checker = program.getTypeChecker();
    const where = (declaration: ts.Declaration | undefined) =>
        declaration === undefined
            ? "?"
            : relative(root, declaration.getSourceFile().fileName).replaceAll("\\", "/");
    const parts: Array<Part> = [];

    const entry = program.getSourceFile(join(sdk, "index.ts"));
    const module = entry === undefined ? undefined : checker.getSymbolAtLocation(entry);
    if (module === undefined) throw new Error("cannot read packages/sdk/src/index.ts");
    const exported = checker.getExportsOfModule(module);
    for (const symbol of exported) {
        const target =
            symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        parts.push({ kind: "export", name: symbol.name, source: where(target.declarations?.[0]) });

        // The configuration: every field of an exported interface or type named `...Options`.
        const declaration = target.declarations?.[0];
        if (
            symbol.name.endsWith("Options") &&
            declaration !== undefined &&
            (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration))
        ) {
            const type = checker.getDeclaredTypeOfSymbol(target);
            for (const field of checker.getPropertiesOfType(type)) {
                parts.push({
                    kind: "option",
                    name: `${symbol.name}.${field.name}`,
                    source: where(field.declarations?.[0]),
                });
            }
        }
    }

    for (const [file, name] of memberClasses) {
        const source = program.getSourceFile(join(sdk, file));
        const declaration = source?.statements.find(
            (statement): statement is ts.ClassDeclaration =>
                ts.isClassDeclaration(statement) && statement.name?.text === name,
        );
        if (declaration === undefined) throw new Error(`no class ${name} in ${file}`);
        const seen = new Set<string>();
        for (const member of declaration.members) {
            if (ts.isConstructorDeclaration(member) || ts.isClassStaticBlockDeclaration(member)) {
                continue;
            }
            if (!isPublic(member) || member.name === undefined) continue;
            const text = ts.isComputedPropertyName(member.name)
                ? member.name.expression.getText(source)
                : member.name.getText(source);
            if (seen.has(text)) continue;
            seen.add(text);
            const isStatic =
                ts.canHaveModifiers(member) &&
                (ts.getModifiers(member) ?? []).some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
            parts.push({
                kind: "member",
                name: `${name}${isStatic ? "." : "#"}${text}`,
                source: `packages/sdk/src/${file}`,
            });
        }
    }

    // The engines: each export of the entry of `@surrealdb/node` and `@surrealdb/wasm`.
    for (const [name, entry] of [
        ["@surrealdb/node", "packages/node/src-ts/index.ts"],
        ["@surrealdb/wasm", "packages/wasm/src-ts/index.ts"],
    ] as const) {
        const engines = ts.createProgram([join(root, entry)], {
            target: ts.ScriptTarget.ESNext,
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            allowImportingTsExtensions: true,
            noEmit: true,
            skipLibCheck: true,
            paths: { surrealdb: [sdk], "@surrealdb/sqon": [join(root, "packages/sqon/src")] },
        });
        const file = engines.getSourceFile(join(root, entry));
        const symbol =
            file === undefined ? undefined : engines.getTypeChecker().getSymbolAtLocation(file);
        if (symbol === undefined) throw new Error(`cannot read ${entry}`);
        for (const exported of engines.getTypeChecker().getExportsOfModule(symbol)) {
            parts.push({ kind: "engine", name: `${name}.${exported.name}`, source: entry });
        }
    }

    const tests = Bun.spawnSync(
        ["git", "ls-tree", "-r", "--name-only", release, "--", "packages"],
        {
            cwd: repository,
        },
    );
    if (tests.exitCode !== 0) throw new Error(tests.stderr.toString());
    for (const path of tests.stdout.toString().split("\n")) {
        // The test files, and the files of type tests, which run when they are type-checked.
        if (path.endsWith(".test.ts") || /\/typecheck\/[^/]+\.ts$/.test(path)) {
            parts.push({ kind: "test", name: path, source: path });
        }
    }

    for (const [file, name] of detailedTypes) {
        const source = `packages/sdk/src/${file}`;
        const text = readFileSync(join(root, source), "utf8");
        if (!new RegExp(`export (class|interface|type) ${name}\\b`).test(text)) {
            throw new Error(`${source} declares no ${name}`);
        }
        parts.push({ kind: "detail", name, source });
    }
    // The export conditions of the package, beside its entries: `require` and `node`.
    parts.push({
        kind: "detail",
        name: "package.json#exports",
        source: "packages/sdk/package.json",
    });

    return parts;
};

const statusPattern = /^(todo|done|removed: \S.*)$/;

/** The rows of the parity file, by section. */
export const rowsIn = (text: string): ReadonlyArray<Row> => {
    const rows: Array<Row> = [];
    let kind: Kind | undefined;
    const titles = Object.entries(sections) as ReadonlyArray<[Kind, string]>; // type assertion: `Object.entries` loses the key type of the literal
    text.split("\n").forEach((line, index) => {
        if (line.startsWith("## ")) {
            kind = titles.find(([, title]) => line === `## ${title}`)?.[0];
            return;
        }
        if (kind === undefined || !line.startsWith("| `")) return;
        // A pipe inside a cell is written `\|`, as Markdown wants.
        const cells = line
            .slice(1, -1)
            .split(/(?<!\\)\|/)
            .map((cell) => cell.trim());
        const first = /^`([^`]+)`(?:,? (\S.*))?$/.exec(cells[0] ?? "");
        rows.push({
            kind,
            name: first?.[1] ?? "",
            variant: first?.[2] ?? "",
            form: cells[1] ?? "",
            lane: cells[2] ?? "",
            status: cells[3] ?? "",
            line: index + 1,
        });
    });
    return rows;
};

/** What is wrong with the rows, given the parts. */
export const check = (parts: ReadonlyArray<Part>, rows: ReadonlyArray<Row>): Array<Problem> => {
    const problems: Array<Problem> = [];
    const key = (kind: Kind, name: string) => `${kind} ${name}`;
    const wanted = new Set(parts.map((part) => key(part.kind, part.name)));
    const seen = new Map<string, number>();
    for (const row of rows) {
        const id = key(row.kind, row.name);
        const variantId = `${id}\u0000${row.variant}`;
        const before = seen.get(variantId);
        if (before !== undefined) {
            problems.push({
                line: row.line,
                message: `\`${row.name}\`${row.variant === "" ? "" : `, ${row.variant},`} has a row already, on line ${before}`,
            });
        }
        seen.set(variantId, row.line);
        seen.set(id, row.line);
        if (!wanted.has(id)) {
            problems.push({
                line: row.line,
                message: `\`${row.name}\` is not a part of the 2.x SDK under "${sections[row.kind]}"`,
            });
        }
        if (!(lanes as ReadonlyArray<string>).includes(row.lane)) {
            problems.push({
                line: row.line,
                message: `\`${row.name}\` has the lane "${row.lane}", which is not a lane`,
            });
        }
        if (row.status === "done" && row.form.length === 0) {
            problems.push({
                line: row.line,
                message: `\`${row.name}\` is done and names no 3.0 form: say what it became`,
            });
        }
        if (!statusPattern.test(row.status)) {
            problems.push({
                line: row.line,
                message: `\`${row.name}\` has the status "${row.status}": write todo, done or removed: <reason>`,
            });
        }
    }
    for (const part of parts) {
        if (!seen.has(key(part.kind, part.name))) {
            problems.push({
                line: 0,
                message: `\`${part.name}\` (${part.source}) has no row under "${sections[part.kind]}"`,
            });
        }
    }
    return problems;
};

/** The entries of 3.0 whose exports a `done` row may name: built, where the build is ours. */
export const entries = [
    "packages/sdk/dist/index.d.ts",
    "packages/sdk/dist/schema.d.ts",
    "packages/sdk/dist/promise.d.ts",
    "packages/sdk/dist/testing.d.ts",
    // The engines' build needs their native packages; their 3.0 entries are read from source.
    "packages/node/src-ts/index.ts",
    "packages/wasm/src-ts/index.ts",
] as const;

/**
 * The names the entries export, with the members of each exported namespace, so that
 * `Transport.Call` counts as `Call`. A missing entry fails: an unbuilt SDK is not checked.
 */
export const exportedNames = (root: string): ReadonlySet<string> => {
    const files = entries.map((entry) => join(root, entry));
    const program = ts.createProgram(files, { noEmit: true, skipLibCheck: true });
    const checker = program.getTypeChecker();
    const names = new Set<string>();
    for (const file of files) {
        const source = program.getSourceFile(file);
        const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
        if (module === undefined)
            throw new Error(`${relative(root, file)} cannot be read: build it`);
        for (const each of checker.getExportsOfModule(module)) {
            names.add(each.name);
            const target =
                each.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(each) : each;
            target.exports?.forEach((_, name) => names.add(String(name)));
        }
    }
    return names;
};

/** Effect's modules, which a form names as types (`an Effect`, `a Schedule`), never as ours. */
const effectModules = new Set(["Effect", "Stream", "Schedule", "Layer", "Tracer", "Scope"]);

/**
 * The export a `done` row of an export or an engine names, or `undefined` when it names none of
 * ours: the row's own name when its form says it is re-exported, else the head of the first
 * name in backticks that begins with a capital and is no path.
 */
export const namedExport = (row: Row): string | undefined => {
    if (row.kind !== "export" && row.kind !== "engine") return undefined;
    if (row.form.includes("re-exported from")) return row.name.split(".").at(-1);
    if (row.form.includes("from `effect`")) return undefined;
    for (const match of row.form.matchAll(/`([^`]+)`/g)) {
        const code = match[1] ?? "";
        if (!/^[A-Z]/.test(code) || code.includes("/")) continue;
        const head = code.split(/[^\w$]/)[0] ?? "";
        return effectModules.has(head) ? undefined : head;
    }
    return undefined;
};

/** The `done` rows whose form names an export the entries do not export. */
export const unexported = (
    rows: ReadonlyArray<Row>,
    exported: ReadonlySet<string>,
): Array<Problem> => {
    const problems: Array<Problem> = [];
    for (const row of rows) {
        if (row.status !== "done") continue;
        const name = namedExport(row);
        if (name === undefined || exported.has(name)) continue;
        problems.push({
            line: row.line,
            message: `\`${row.name}\` is done and names \`${name}\`, which no 3.0 entry exports`,
        });
    }
    return problems;
};

/** The lane a new row starts in, by where 2.x declares the part. */
export const laneFor = (part: Part): Lane => {
    if (part.kind === "engine") return "engines";
    if (part.source.startsWith("packages/sqon/")) return "values";
    if (part.kind === "test") {
        if (part.name.includes("/sqon/")) return "values";
        if (part.name.startsWith("packages/tests/memory/")) return "driver";
        return "tests";
    }
    if (part.source.includes("/engine/")) return "transport";
    return "client";
};

/** The file with a row added for every part that has none. Existing rows are kept as they are. */
export const withMissingRows = (text: string, parts: ReadonlyArray<Part>): string => {
    const rows = rowsIn(text);
    const have = new Set(rows.map((row) => `${row.kind} ${row.name}`));
    let lines = text.split("\n");
    for (const kind of Object.keys(sections) as ReadonlyArray<Kind>) {
        // type assertion: as above
        const missing = parts.filter(
            (part) => part.kind === kind && !have.has(`${kind} ${part.name}`),
        );
        if (missing.length === 0) continue;
        const added = missing.map((part) => `| \`${part.name}\` | | ${laneFor(part)} | todo |`);
        const heading = lines.indexOf(`## ${sections[kind]}`);
        if (heading < 0) {
            lines = [
                ...lines,
                `## ${sections[kind]}`,
                "",
                "| 2.x | 3.0 | Lane | Status |",
                "| --- | --- | --- | --- |",
                ...added,
                "",
            ];
            continue;
        }
        let end = heading + 1;
        while (end < lines.length && !lines[end]?.startsWith("## ")) end += 1;
        while (end > heading + 1 && (lines[end - 1] ?? "").trim() === "") end -= 1;
        lines.splice(end, 0, ...added);
    }
    return lines.join("\n");
};

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    const path = join(root, "v3/PARITY.md");
    const tree = frozenTree(root);
    const parts = (() => {
        try {
            return inventory(tree, root);
        } finally {
            rmSync(tree, { recursive: true, force: true });
        }
    })();
    let text = readFileSync(path, "utf8");
    if (process.argv.includes("--write")) {
        text = withMissingRows(text, parts);
        writeFileSync(path, text);
    }
    const rows = rowsIn(text);
    const problems = [...check(parts, rows), ...unexported(rows, exportedNames(root))];
    for (const problem of problems)
        console.error(`v3/PARITY.md:${problem.line}  ${problem.message}`);
    const count = (status: string) => rows.filter((row) => row.status.startsWith(status)).length;
    console.log(
        `v3:parity  ${parts.length} parts of the 2.x SDK, ${rows.length} rows: ${count("todo")} todo, ${count("done")} done, ${count("removed")} removed`,
    );
    if (problems.length > 0) {
        console.error(`v3:parity  ${problems.length} problem(s)`);
        process.exit(1);
    }
}
