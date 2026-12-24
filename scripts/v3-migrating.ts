/**
 * `bun run v3:migrating`: `MIGRATING.md` maps every 2.x call in `v3/PARITY.md` (`v3/GOAL.md`,
 * check 12). Every row of the parity table but the test files, each export, method, property,
 * option and member, must have a line of the guide that names it. It fails when one has none,
 * and when an entry of `gaps` below is no longer a gap.
 *
 * A line names `Class#member` (or `Class.member`, or `Options.field`) when one of these holds:
 *
 * - a code span is that name, `Class.*`, `Class#*`, or the name followed by `(`, `<` or `:`;
 * - a code span is `Class`, and the line says it names an option group;
 * - a code span is `Base#member`, and another is `Variant…`, for `VariantBase#member`;
 * - a code span in the same cell is `Class.other` or `Class#other`, and a later span of that cell
 *   is the bare member, or `#member`, as in `` `DriverOptions.codecs`, `codecOptions` ``;
 * - a code span is the bare member, or the member followed by `(`, and the line names the class:
 *   by its name, by its name without `Promise`, or, for a builder, by "every builder" (less any
 *   builder named after "but"), "every builder that has it" or "the record builders".
 *
 * An export, or an export of an engine, is named by a code span that is its name, or its name
 * followed by `(`, `<` or `.`. The guide's code blocks are not read: only its prose and tables.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Row, rowsIn } from "./v3-parity.ts";

const root = resolve(import.meta.dir, "..");

/**
 * The parts with no line yet whose feature another lane is building now, each with its reason.
 * The gate fails when one of them gains a line, so that the list only shrinks.
 */
export const gaps: ReadonlyMap<string, string> = new Map<string, string>([]);

/** The builders of 2.x whose clauses became options of a record operation. */
export const recordBuilders = [
    "CreatePromise",
    "DeletePromise",
    "InsertPromise",
    "RelatePromise",
    "SelectPromise",
    "UpdatePromise",
    "UpsertPromise",
] as const;

/** The builders of 2.x: each is a `DispatchedPromise`. */
export const builders = [
    ...recordBuilders,
    "RunPromise",
    "Query",
    "AuthPromise",
    "ApiPromise",
    "ExportPromise",
    "ExportModelPromise",
    "ImportPromise",
    "ManagedLivePromise",
] as const;

/** The guide's lines, without its code blocks. */
export const proseLines = (guide: string): ReadonlyArray<string> =>
    guide.replace(/^```[\s\S]*?^```$/gm, "").split("\n");

/** The code spans of a piece of text, in order. */
export const spansOf = (text: string): ReadonlyArray<string> =>
    [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");

/** The cells of a table line, or the whole line when it is not one. */
const cellsOf = (line: string): ReadonlyArray<string> =>
    line.startsWith("|") ? line.slice(1, -1).split(/(?<!\\)\|/) : [line];

const stem = (name: string): string => name.replace(/Promise$/, "");

/** The class and the member of a qualified name, or `undefined` for a plain export. */
export const split = (
    name: string,
): { readonly owner: string; readonly member: string } | undefined => {
    const hash = name.indexOf("#");
    if (hash > 0) return { owner: name.slice(0, hash), member: name.slice(hash + 1) };
    const dot = name.indexOf(".");
    if (dot > 0 && !name.startsWith("@")) {
        return { owner: name.slice(0, dot), member: name.slice(dot + 1) };
    }
    return undefined;
};

const isOrCalls = (span: string, name: string): boolean =>
    span === name || [..."(<:"].some((next) => span.startsWith(`${name}${next}`));

/** Whether a line names the class: by name, by its stem, or as one of "every builder". */
export const namesOwner = (line: string, owner: string): boolean => {
    // The builders a line excepts, "every builder but `ManagedLive`", are not named by it.
    const named = line.replace(/every builder but [^|]*/g, "every builder");
    const words = (word: string) => new RegExp(`(^|[^\\w])${word}([^\\w]|$)`).test(named);
    if (words(owner) || words(stem(owner))) return true;
    const builder = builders.some((name) => name === owner);
    if (!builder) return false;
    if (/every builder that has it/.test(line)) return true;
    if (recordBuilders.some((name) => name === owner) && /the record builders/.test(line)) {
        return true;
    }
    const every = /every builder(?: but ([^|]*))?/.exec(line);
    if (every === null) return false;
    const except = every[1] ?? "";
    return !spansOf(except).some((name) => name === owner || name === stem(owner));
};

/** Whether one line of the guide names the part of a row. */
export const lineNames = (line: string, name: string): boolean => {
    const qualified = split(name);
    if (qualified === undefined) {
        // A class is named by its name, or whole by `Class#*` or `Class.*`.
        return spansOf(line).some(
            (span) => isOrCalls(span, name) || span.startsWith(`${name}.`) || span === `${name}#*`,
        );
    }
    const { owner, member } = qualified;
    const spans = spansOf(line);
    // A group of options named whole, in a line that says it is one.
    if (/option group/.test(line) && spans.some((span) => span === owner)) return true;
    // `LiveSubscription#id`, and the same of `Managed…`: the member of each named variant.
    const variants = spans.flatMap((span) => {
        const variant = /^(.+)…$/.exec(span)?.[1];
        return variant !== undefined && owner.startsWith(variant) && owner !== variant
            ? [owner.slice(variant.length)]
            : [];
    });
    if ([owner, ...variants].some((name) => qualifiedIn(line, name, member))) return true;
    return (
        spans.some((span) => span === member || span.startsWith(`${member}(`)) &&
        namesOwner(line, owner)
    );
};

/**
 * Whether a line names `owner#member` by its qualified name, by `owner.*` or `owner#*`, or as a
 * later span of a cell that a qualified name of the owner begins: `member`, `#member` or
 * `.member`.
 */
const qualifiedIn = (line: string, owner: string, member: string): boolean => {
    const whole = spansOf(line).some(
        (span) =>
            isOrCalls(span, `${owner}#${member}`) ||
            isOrCalls(span, `${owner}.${member}`) ||
            span === `${owner}.*` ||
            span === `${owner}#*`,
    );
    if (whole) return true;
    return cellsOf(line).some((cell) => {
        const inCell = spansOf(cell);
        const first = inCell.findIndex(
            (span) => span.startsWith(`${owner}.`) || span.startsWith(`${owner}#`),
        );
        return (
            first >= 0 &&
            inCell
                .slice(first + 1)
                .some((span) => span === member || span === `#${member}` || span === `.${member}`)
        );
    });
};

/** The rows the guide must map: every row but a test file's. */
export const mapped = (rows: ReadonlyArray<Row>): ReadonlyArray<string> => [
    ...new Set(rows.filter((row) => row.kind !== "test").map((row) => row.name)),
];

export interface Finding {
    readonly name: string;
    readonly problem: "no-line" | "gap-closed";
}

/** What the gate finds: parts with no line, and listed gaps that have one now. */
export const check = (
    names: ReadonlyArray<string>,
    guide: string,
    open: ReadonlyMap<string, string> = gaps,
): ReadonlyArray<Finding> => {
    const lines = proseLines(guide);
    const findings: Array<Finding> = [];
    for (const name of names) {
        const named = lines.some((line) => lineNames(line, name));
        if (!named && !open.has(name)) findings.push({ name, problem: "no-line" });
        if (named && open.has(name)) findings.push({ name, problem: "gap-closed" });
    }
    for (const name of open.keys()) {
        if (!names.includes(name)) findings.push({ name, problem: "gap-closed" });
    }
    return findings;
};

if (import.meta.main) {
    const rows = rowsIn(readFileSync(join(root, "v3/PARITY.md"), "utf8"));
    const guide = readFileSync(join(root, "MIGRATING.md"), "utf8");
    const names = mapped(rows);
    const findings = check(names, guide);
    for (const finding of findings) {
        console.log(
            finding.problem === "no-line"
                ? `MIGRATING.md  \`${finding.name}\` has a row in v3/PARITY.md and no line here`
                : `scripts/v3-migrating.ts  \`${finding.name}\` is listed as a gap and is not one: take it off the list`,
        );
    }
    console.log(
        `v3:migrating  ${names.length} parts of v3/PARITY.md, ${gaps.size} listed gaps, ${findings.length} finding(s)`,
    );
    if (findings.length > 0) process.exit(1);
}
