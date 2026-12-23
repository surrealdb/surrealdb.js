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
 * The 2.x source is read from git at `frozen`, 2.2.2 as released on `main`. The six exports
 * of the strict wire check, which the port added to the 2.x code before the switch, are not
 * parts of it.
 *
 * The check fails on a part with no row, on a row for a part that does not exist, on a part
 * with two rows, on a lane that is not one of `v3/GOAL.md`, on a status other than `todo`,
 * `done` or `removed: <reason>`, on a `done` row that names no 3.0 form, and on a `done` row of
 * an export or an engine whose 3.0 form names an export that the built entries do not export
 * (`unexported`). It also fails on a `done` row whose 3.0 form cites no test, type test, fault or
 * conformance scenario (`unproven`), and on a cited path that is not there or a quoted title that
 * no cited file holds (`missingProofs`); `--no-require-proof` turns those two checks off, and
 * `--require-proof`, their flag before they were the default, is still accepted. `--write` adds a row for each missing part, marked `todo`, and
 * leaves every existing row as it is.
 */

import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { proofEvidence } from "./v3-parity-proofs.ts";

export const release = "00f3b28";

/** The commit whose 2.x source is read: 2.2.2 as released, on `main`, the same commit as `release`. */
export const frozen = release;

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

/**
 * A path a `done` row cites as its proof: a test file, a type-test file, a fault scenario or a
 * conformance scenario. Read from the 3.0 form only, so a row for a 2.x test file does not count
 * its own name.
 */
export const proofPattern =
    /\.test\.ts|\.server\.ts|\.integration\.ts|typecheck\/|fault\/|conformance\//;

/** The `done` rows whose 3.0 form cites no proof (`--require-proof`). */
export const unproven = (rows: ReadonlyArray<Row>): Array<Problem> =>
    rows
        .filter((row) => row.status === "done" && !proofPattern.test(row.form))
        .map((row) => ({
            line: row.line,
            message: `\`${row.name}\` is done and cites no proof: name the test that exercises it`,
        }));

/**
 * The titles a 3.0 form quotes. A title is in double quotes in the prose, and may hold backticks;
 * a quote inside a code span, `kind === "rows"`, is not one. A title opens after a space, a colon
 * or a bracket, and closes before one, a comma, a colon, a semicolon or a stop. `\"` is a quote inside it.
 */
export const titlesIn = (form: string): Array<string> => {
    const titles: Array<string> = [];
    let state: "prose" | "code" | "title" = "prose";
    let start = 0;
    for (let at = 0; at < form.length; at += 1) {
        const char = form[at];
        if (state === "code") {
            if (char === "`") state = "prose";
        } else if (state === "prose") {
            if (char === "`") state = "code";
            else if (char === '"' && (at === 0 || /[\s(:]/.test(form[at - 1] ?? ""))) {
                state = "title";
                start = at + 1;
            }
        } else if (char === "\\" && form[at + 1] === '"') {
            // A quote inside a title is written `\"`.
            at += 1;
        } else if (
            char === '"' &&
            (at + 1 === form.length || /[\s,;:.)]/.test(form[at + 1] ?? ""))
        ) {
            titles.push(form.slice(start, at).replaceAll('\\"', '"'));
            state = "prose";
        }
    }
    return titles;
};

/**
 * The values `code` writes: the text of each string literal with no slot, each number, and each
 * key of an object literal. A slot of a templated title can give only one of them: a table's or a
 * loop's case is written so.
 */
const writtenValues = (code: string): ReadonlySet<string> => {
    const values = new Set<string>();
    for (const match of code.matchAll(/(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g)) {
        const body = match[2] ?? "";
        if (match[1] === "`" && body.includes("${")) {
            // The literals in its slots are written too: `${a ? "x" : "y"}` gives "x" or "y".
            for (const slot of body.matchAll(/\$\{([^}]*)\}/g))
                for (const value of writtenValues(slot[1] ?? "")) values.add(value);
            continue;
        }
        values.add(body.replace(/\\(.)/g, "$1"));
    }
    for (const match of code.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g)) values.add(match[0]);
    // The key of an object literal, as `Object.keys` or `Object.entries` of it gives it.
    for (const match of code.matchAll(/(?:^|[{,])\s*([A-Za-z_$][\w$]*)\s*:(?!:)/gm))
        values.add(match[1] ?? "");
    values.delete("");
    return values;
};

/**
 * Whether `title` is what a templated title of `text` gives: a test named by a template literal,
 * `${name} sends ...`, or by `test.each`'s `%s`. A slot matches only a value the file writes
 * (`writtenValues`), and a slot of `test.each` with a table written in place only a value of that
 * table, so a citation cannot match a case no table or loop has. `%%` is a percent sign. The
 * template as written, its slots unfilled, names the test itself.
 */
export const templatedTitleOf = (text: string, title: string): boolean => {
    const literal = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const everywhere = writtenValues(text);
    const templates = [
        ...[...text.matchAll(/\b(?:test|it|describe)(?:\.\w+)*\(\s*`([^`]*)`/g)].map((m) => ({
            template: m[1] ?? "",
            values: everywhere,
        })),
        ...[...text.matchAll(/\b(?:test|it|describe)\.each\(([\s\S]*?)\)\(\s*"([^"]*)"/g)].map(
            (m) => ({
                template: (m[2] ?? "").replaceAll("%%", "\u0000"),
                // A table written in place gives its own values; one held by a name or made by a
                // call, `Object.keys(table)`, is looked for in the whole file.
                values: /^\s*\[/.test(m[1] ?? "") ? writtenValues(m[1] ?? "") : everywhere,
            }),
        ),
    ];
    return templates.some(({ template, values }) => {
        // The template as written names the test itself, every case of it.
        if (title === template.replaceAll("\u0000", "%%")) return /\$\{|%[sdifjop#]/.test(title);
        const parts = template
            .split(/\$\{[^}]*\}|%[sdifjop#]/)
            .map((part) => part.replaceAll("\u0000", "%"));
        if (parts.length < 2 || values.size === 0) return false;
        const slot = `(?:${[...values]
            .sort((a, b) => b.length - a.length)
            .map(literal)
            .join("|")})`;
        return new RegExp(`^${parts.map(literal).join(slot)}$`, "s").test(title);
    });
};

/**
 * The titles `text` declares: the title of each `test`, `it` or `describe` call (and of their
 * members, `test.skipIf(...)`), written as a string or a template with no slot, and the reason
 * after each `@ts-expect-error` mark of a type test. A title met anywhere else, in a comment or
 * in a value, is not one.
 */
export const declaredTitlesOf = (text: string): ReadonlySet<string> => {
    const titles = new Set<string>();
    // A runner is `test`, `it` or `describe`, or a name the file binds to an expression of one:
    // `const on40 = test.skipIf(...)`, `const testOn = (c) => test.skipIf(...)`.
    const code = withoutComments(text);
    const runners = new Set(
        [...code.matchAll(/\b(?:test|it|describe)\w*\b/g)].map((match) => match[0]),
    );
    for (let pass = 0; pass < 2; pass += 1)
        for (const match of code.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*([^;]*)/g))
            if ([...(match[2] ?? "").matchAll(/\b\w+\b/g)].some((word) => runners.has(word[0])))
                runners.add(match[1] ?? "");
    for (const match of code.matchAll(/\b\w+\b/g)) {
        const before = code[(match.index ?? 0) - 1] ?? "";
        if (!runners.has(match[0]) || /[.\w]/.test(before)) continue;
        // Past the runner's members and calls, to the call that takes the title.
        let at = (match.index ?? 0) + match[0].length;
        let title: string | undefined;
        for (;;) {
            const member = /^\s*\.\s*\w+/.exec(code.slice(at));
            if (member) {
                at += member[0].length;
                continue;
            }
            if (!/^\s*\(/.test(code.slice(at))) break;
            at = code.indexOf("(", at) + 1;
            const literal = /^\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*,/.exec(code.slice(at));
            const end = closing(code, at);
            // A title held by a name: `const early = "..."; test(early, ...)`.
            const named = /^\s*(\w+)\s*,/.exec(code.slice(at))?.[1];
            const bound = named
                ? new RegExp(
                      `\\bconst\\s+${named}\\s*=\\s*(["'])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`,
                  ).exec(code)
                : null;
            if (literal && end > at) title = literal[2] ?? "";
            else if (bound && end > at) title = bound[2] ?? "";
            if (end < 0) break;
            at = end + 1;
        }
        if (title !== undefined && !/\$\{|%[sdifjop#]/.test(title))
            titles.add(title.replace(/\\(.)/g, "$1"));
    }
    // A case of a table the file runs, `{ name: "...", run }`, is titled by its `name`.
    for (const match of code.matchAll(/\bname:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g))
        if (!(match[2] ?? "").includes("${")) titles.add((match[2] ?? "").replace(/\\(.)/g, "$1"));
    for (const match of text.matchAll(/@ts-expect-error[ \t]+([^\n]*?)[ \t]*(?:\*\/)?[ \t]*$/gm))
        titles.add(match[1] ?? "");
    return titles;
};

/** `text` with each comment blanked, strings kept: a title in a comment declares nothing. */
const withoutComments = (text: string): string =>
    text.replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (token) =>
        token.startsWith("/") ? token.replace(/[^\n]/g, " ") : token,
    );

/** The index of the bracket that closes the one opened just before `from`, or -1. */
const closing = (code: string, from: number): number => {
    let depth = 1;
    const tokens = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|[()]/g;
    tokens.lastIndex = from;
    for (let match = tokens.exec(code); match; match = tokens.exec(code)) {
        if (match[0] === "(") depth += 1;
        else if (match[0] === ")") depth -= 1;
        if (depth === 0) return match.index;
    }
    return -1;
};

/** Whether `text` declares `title`, as a title it holds (`declaredTitlesOf`) or one a template gives. */
export const declaresTitle = (text: string, title: string): boolean =>
    declaredTitlesOf(text).has(title) || templatedTitleOf(withoutComments(text), title);

/** Where a cited path is looked for: as written, then under the SDK's tests. */
const citedRoots = [".", "packages/tests/surrealdb"] as const;

/**
 * The proofs a `done` row cites that are not there (`--require-proof`): a cited path that names
 * no file or directory, and a quoted title that no file the row cites holds. `read` gives a
 * file's text, or `undefined` when there is none at that path; a directory reads as `""`.
 */
export const missingProofs = (
    rows: ReadonlyArray<Row>,
    read: (path: string) => string | undefined,
): Array<Problem> => {
    const problems: Array<Problem> = [];
    for (const row of rows) {
        if (row.status !== "done") continue;
        const cited = [...row.form.matchAll(/`([^`\s]+)`/g)]
            .map((match) => match[1] ?? "")
            .filter((path) => proofPattern.test(path));
        const texts: Array<string> = [];
        for (const path of cited) {
            const text = citedRoots
                .map((base) => read(base === "." ? path : `${base}/${path}`))
                .find((each) => each !== undefined);
            if (text === undefined) {
                problems.push({
                    line: row.line,
                    message: `\`${row.name}\` cites \`${path}\`, which names no one file`,
                });
            } else texts.push(text);
        }
        for (const title of titlesIn(row.form)) {
            if (texts.some((text) => declaresTitle(text, title))) continue;
            problems.push({
                line: row.line,
                message: `\`${row.name}\` quotes "${title}", which no file it cites holds`,
            });
        }
    }
    return problems;
};

/**
 * Where `v3/NOT-IN-3.0-ALPHA.md` and the rows disagree: a `todo` row it does not list, and a name
 * it lists, `` - `name` ``, that is no `todo` row. Each problem is on a line of that file's own.
 */
export const unlisted = (notIn: string, rows: ReadonlyArray<Row>): Array<Problem> => {
    const listed = new Map<string, number>();
    notIn.split("\n").forEach((line, index) => {
        const name = /^- `([^`]+)`/.exec(line)?.[1];
        if (name !== undefined) listed.set(name, index + 1);
    });
    const todo = rows.filter((row) => row.status === "todo");
    return [
        ...todo
            .filter((row) => !listed.has(row.name))
            .map((row) => ({
                line: row.line,
                message: `\`${row.name}\` is todo and v3/NOT-IN-3.0-ALPHA.md does not list it`,
            })),
        ...[...listed]
            .filter(([name]) => !todo.some((row) => row.name === name))
            .map(([name, line]) => ({
                line,
                message: `v3/NOT-IN-3.0-ALPHA.md:${line} lists \`${name}\`, which is no todo row`,
            })),
    ];
};

/** Whether the run checks that each `done` row cites a proof: always, unless `--no-require-proof`. */
export const requiresProof = (argv: ReadonlyArray<string>): boolean =>
    !argv.includes("--no-require-proof");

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

/** Reads a cited path under the checkout: a file's text, `""` for a directory, else `undefined`. */
export const readCited =
    (root: string) =>
    (path: string): string | undefined => {
        // A bare file name is the one file of that name among the packages' tests.
        const found = path.includes("/")
            ? [path]
            : [...new Bun.Glob(`packages/**/${path}`).scanSync({ cwd: root })].filter(
                  (each) => !each.includes("node_modules/"),
              );
        if (found.length !== 1) return undefined;
        const full = join(root, found[0] ?? "");
        if (!existsSync(full)) return undefined;
        return statSync(full).isDirectory() ? "" : readFileSync(full, "utf8");
    };

// The checkout determines which files may be read. The ledger only
// compares its recorded hashes with this map, never opening a named path.
const proofFingerprints = (root: string): ReadonlyMap<string, string> => {
    const paths = new Bun.Glob("packages/**/*.ts").scanSync({ cwd: root, onlyFiles: true });
    const files = new Map<string, string>();
    for (const source of [
        "packages/sdk/package.json",
        "node_modules/@surrealdb/cbor/dist/index.mjs",
        ...paths,
    ]) {
        const name = source.replaceAll("\\", "/");
        if (
            name.includes("/node_modules/") ||
            (name.startsWith("packages/") && name.includes("/dist/"))
        )
            continue;
        const file = join(root, name);
        if (existsSync(file))
            files.set(name, createHash("sha256").update(readFileSync(file)).digest("hex"));
    }
    return files;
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
    const problems = [
        ...check(parts, rows),
        ...unexported(rows, exportedNames(root)),
        ...unlisted(readFileSync(join(root, "v3/NOT-IN-3.0-ALPHA.md"), "utf8"), rows),
        ...(requiresProof(process.argv)
            ? [
                  ...unproven(rows),
                  ...missingProofs(rows, readCited(root)),
                  ...proofEvidence(
                      rows,
                      readFileSync(join(root, "v3/PARITY-PROOFS.tsv"), "utf8"),
                      proofPattern,
                      proofFingerprints(root),
                  ),
              ]
            : []),
    ];
    for (const problem of problems)
        console.error(
            problem.message.startsWith("v3/")
                ? problem.message
                : `v3/PARITY.md:${problem.line}  ${problem.message}`,
        );
    const count = (status: string) => rows.filter((row) => row.status.startsWith(status)).length;
    console.log(
        `v3:parity  ${parts.length} parts of the 2.x SDK, ${rows.length} rows: ${count("todo")} todo, ${count("done")} done, ${count("removed")} removed`,
    );
    if (problems.length > 0) {
        console.error(`v3:parity  ${problems.length} problem(s)`);
        process.exit(1);
    }
}
