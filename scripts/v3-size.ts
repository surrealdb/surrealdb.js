/**
 * `bun run v3:size`: writes `v3/SIZE.md`, the gzipped size of three programs, each beside the
 * same program written for 2.2.2 (decision 28; `v3/GOAL.md`, check 10). No budget is assumed.
 *
 * Each 3.0 program is bundled for the browser and minified, with everything it imports inside it,
 * Effect included, and then gzipped. It imports the built `surrealdb`: run `bun run build:sdk`
 * first. The 2.x code is no longer on this branch, so the 2.2.2 figures are not measured again:
 * they are read from the committed `v3/SIZE.md`, where they were measured from that code before
 * the switch, and written back unchanged.
 *
 * Each 3.0 program is what a caller writes: a client over the WebSocket layer that runs a query,
 * so the bundler keeps what that program reaches and no more.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Program {
    readonly name: string;
    /** The source of the program for 3.0, and for 2.2.2, which the 2.2.2 figures measured. */
    readonly current: string;
    readonly legacy: string;
    /** What the 3.0 program measures while the client is being built. */
    readonly note: string;
}

const person = `export const Person = Schema.Struct({ name: Schema.String, age: Schema.Number });`;
const legacyClient = `import { Surreal } from "@surrealdb/effect";
export const connect = () => new Surreal().connect("wss://db.example.com/rpc");`;

const coreClient = `import * as Effect from "effect/Effect";
import { Surreal } from "@surrealdb/effect";
const live = Surreal.layerWebSocket("wss://db.example.com/rpc");`;

export const programs: ReadonlyArray<Program> = [
    {
        name: "A minimal WebSocket client",
        current: `${coreClient}
export const program = Effect.provide(
    Effect.gen(function* () {
        const db = yield* Surreal;
        return yield* db.query("RETURN 1");
    }),
    live,
);`,
        legacy: legacyClient,
        note: "`Surreal.layerWebSocket` and one `query`: the WebSocket transport, the connection machine and the client.",
    },
    {
        name: "The same with a schema",
        current: `${coreClient}
import * as Schema from "effect/Schema";
${person}
export const program = Effect.provide(
    Effect.gen(function* () {
        const db = yield* Surreal;
        return yield* db.query("SELECT * FROM person", {
            decoder: Schema.Tuple([Schema.Array(Person)]),
        });
    }),
    live,
);`,
        legacy: `${legacyClient}
import * as Schema from "effect/Schema";
${person}
export const decoder = Schema.toStandardSchemaV1(Person);`,
        note: "The same client, decoding the answer with an Effect Schema, which the decoder loads with `effect/SchemaParser` when it first runs. 2.2.2 takes the same schema as a Standard Schema.",
    },
    {
        name: "The Promise facade",
        current: `import { connect } from "@surrealdb/effect/promise";
import { Surreal } from "@surrealdb/effect";
export const open = async () => {
    const db = await connect(Surreal.layerWebSocket("wss://db.example.com/rpc"));
    return db.query("RETURN 1");
};`,
        legacy: legacyClient,
        note: "`connect` of `surrealdb/promise` over the WebSocket layer, and one `query`. Every call of 2.2.2 returns a Promise, so its minimal client is the comparison.",
    },
];

export interface Measured {
    readonly minified: number;
    readonly gzipped: number;
}

const kilobytes = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;

/** The text of `v3/SIZE.md`. */
export const report = (
    rows: ReadonlyArray<{
        readonly program: Program;
        readonly current: Measured;
        readonly legacy: Measured;
    }>,
    versions: { readonly bun: string; readonly effect: string },
): string =>
    [
        "# Size",
        "",
        `Written by \`bun run v3:size\` (decision 28). Each program is bundled for the browser and minified by Bun ${versions.bun}, with everything it imports inside it, Effect ${versions.effect} included, and then gzipped at level 9. The 2.2.2 column is the same program written for 2.2.2, measured from the 2.x code of this branch before it was removed, and carried over from the previous report. No budget is assumed.`,
        "",
        "| Program | 3.0 gzipped | 3.0 minified | 2.2.2 gzipped | 2.2.2 minified | What the 3.0 program holds |",
        "| --- | --- | --- | --- | --- | --- |",
        ...rows.map(
            ({ program, current, legacy }) =>
                `| ${program.name} | ${kilobytes(current.gzipped)} | ${kilobytes(current.minified)} | ${kilobytes(legacy.gzipped)} | ${kilobytes(legacy.minified)} | ${program.note} |`,
        ),
        "",
    ].join("\n");

/** Reads a size as `report` writes it, in bytes, to the nearest tenth of a KiB. */
const bytesOf = (cell: string): number => {
    const match = /^([0-9]+(?:\.[0-9]+)?) KiB$/.exec(cell.trim());
    if (match === null) throw new Error(`not a size: ${cell}`);
    return Math.round(Number(match[1]) * 1024);
};

/** The 2.2.2 figures of each program, from a report `report` wrote. */
export const legacyOf = (text: string, program: Program): Measured => {
    const row = text.split("\n").find((line) => line.startsWith(`| ${program.name} |`));
    if (row === undefined) throw new Error(`v3/SIZE.md has no row for ${program.name}`);
    const cells = row.split("|").slice(1, -1);
    const [gzipped, minified] = [cells[3], cells[4]];
    if (gzipped === undefined || minified === undefined) {
        throw new Error(`the row for ${program.name} has no 2.2.2 figures`);
    }
    return { minified: bytesOf(minified), gzipped: bytesOf(gzipped) };
};

const measure = async (directory: string, name: string, source: string): Promise<Measured> => {
    const entry = join(directory, `${name}.ts`);
    writeFileSync(entry, source);
    const built = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        format: "esm",
        minify: true,
    });
    if (!built.success) {
        for (const log of built.logs) console.error(log);
        throw new Error(`${name} did not bundle`);
    }
    const bytes = new Uint8Array(
        (await Promise.all(built.outputs.map((output) => output.arrayBuffer()))).flatMap(
            (buffer) => [...new Uint8Array(buffer)],
        ),
    );
    return { minified: bytes.length, gzipped: Bun.gzipSync(bytes, { level: 9 }).length };
};

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    // Under the workspace's node_modules, so that `surrealdb` and `effect` resolve as they do
    // for an application of the workspace, and git ignores the files.
    const directory = join(root, "node_modules", ".v3-size");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    // A configuration of its own, with no `paths`, so that Bun does not take the root one's and
    // bundle the sources: the packages resolve through `node_modules` to what they build.
    writeFileSync(join(directory, "tsconfig.json"), "{}\n");
    const committed = await Bun.file(join(root, "v3/SIZE.md")).text();
    try {
        const rows = [];
        for (const [index, program] of programs.entries()) {
            rows.push({
                program,
                current: await measure(directory, `core-${index}`, program.current),
                legacy: legacyOf(committed, program),
            });
        }
        const effect = (await Bun.file(join(root, "node_modules/effect/package.json")).json())
            .version;
        const text = report(rows, { bun: Bun.version, effect });
        writeFileSync(join(root, "v3/SIZE.md"), text);
        console.log(text);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
