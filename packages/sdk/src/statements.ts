/**
 * The leading keyword of each statement of a query, and the refusal of a batch that holds its own
 * `BEGIN`, `COMMIT` or `CANCEL` (decision 11, ruled at the first milestone review).
 *
 * This is the one place the SDK reads SurrealQL text, and it is not a parser. It knows enough of
 * the lexical structure to find where a statement starts: strings, quoted identifiers, regex
 * literals and comments are skipped, and a `;` ends a statement only outside every `{}`, `()` and
 * `[]`. So a `COMMIT` in a string, a comment or a block is not one. It is 2.2.2's scan
 * (`sdk/src/internal/scan-statements.ts`), with its rules, and with regex literals, which 2.2.2
 * did not know: a bracket inside one counted as nesting, so the statements after it were not
 * seen.
 *
 * A regex literal is lexed as SurrealQL lexes it: from a `/` where a value may start to the next
 * `/` that a `\` does not escape. A `/` in a character class ends it too, as it does on the
 * server (`/[/]/` is a parse error there). A `/` is a regex where a value may start: at the start
 * of a statement, after an operator or an opening bracket, and after a keyword that a value
 * follows (`RETURN`, `WHERE`, `AND` and the others of `valueKeywords`). After a name, a number, a
 * string or a closing bracket it divides.
 *
 * Pure: no Effect, no state between calls.
 *
 * Internal: not exported from the entry.
 */

const whitespace = /\s/;
const wordStart = /[A-Za-z_]/;
const wordPart = /[A-Za-z0-9_]/;

/**
 * The words a value may follow, so that a `/` after one starts a regex literal. After any other
 * word, a name such as `value` included (the server reads `RETURN value / 2` as a division), a
 * `/` divides.
 */
const valueKeywords: ReadonlySet<string> = new Set([
    "ALLINSIDE",
    "AND",
    "ANYINSIDE",
    "ASSERT",
    "CONTAINS",
    "CONTAINSALL",
    "CONTAINSANY",
    "CONTAINSNONE",
    "CONTAINSNOT",
    "ELSE",
    "IF",
    "IN",
    "INSIDE",
    "INTERSECTS",
    "IS",
    "LIMIT",
    "NONEINSIDE",
    "NOT",
    "NOTINSIDE",
    "OR",
    "OUTSIDE",
    "RETURN",
    "START",
    "THEN",
    "THROW",
    "WHEN",
    "WHERE",
]);

/** The words a value follows wherever they stand: a statement's or a clause's first word. */
const prefixKeywords: ReadonlySet<string> = new Set(["IF", "RETURN", "THROW"]);

/** Line feed, carriage return, line separator and paragraph separator. */
const lineBreaks: ReadonlySet<number> = new Set([0x0a, 0x0d, 0x2028, 0x2029]);

/** The index just past a quoted run that starts at `start` and is closed by `close`. */
const skipQuoted = (source: string, start: number, close: string): number => {
    let i = start + 1;
    while (i < source.length) {
        const char = source[i];
        if (char === "\\") i += 2;
        else if (char === close) return i + 1;
        else i += 1;
    }
    return source.length;
};

/** The index of the line break that ends a line comment starting at `start`. */
const skipLine = (source: string, start: number): number => {
    let i = start;
    while (i < source.length && !lineBreaks.has(source.charCodeAt(i))) i += 1;
    return i;
};

/**
 * The first keyword of each top-level statement of `source`, upper-cased, in order. A statement
 * that does not start with a word, such as `(1 + 2)` or `'text'`, is reported as `""`. An empty
 * statement is not reported.
 */
export const leadingKeywords = (source: string): ReadonlyArray<string> => scan(source, false);

/**
 * For batch admission on servers where a statement RETURN can end the transaction.
 * Report RETURN in place of the enclosing keyword, keeping one result per top-level
 * statement. A branch may run even though the scanner cannot evaluate its condition.
 */
export const transactionKeywords = (source: string): ReadonlyArray<string> => scan(source, true);

// Writes, stored bodies and inner bindings consume their own result.
// Ordinary operands, call arguments and some SELECT projections and filters
// propagate a block RETURN. Do not try to predict the query plan here.
const localResults: ReadonlySet<string> = new Set([
    "CREATE",
    "DEFINE",
    "DELETE",
    "FUNCTION",
    "INSERT",
    "LET",
    "RELATE",
    "UPDATE",
    "UPSERT",
    "|", // closure parameters
    "|...|", // closure body
]);

const scan = (source: string, batch: boolean): ReadonlyArray<string> => {
    const statements: Array<string> = [];
    let current: string | undefined;
    let depth = 0;
    let i = 0;
    // Whether the last token ends a value, so that a `/` after it divides.
    let afterValue = false;
    // Whether the last token is one of `valueKeywords` read as an operator or a clause.
    let afterOperator = false;
    let nameFollows = false;
    // The stack contains only expressions whose result reaches the batch.
    const parents: Array<{ head: string; open: string; object: boolean }> = [];
    let possibleKey = false;
    let head: string | undefined;
    let branch = false;
    let pendingReturn = false;
    const begin = (keyword: string, punctuation?: string) => {
        current ??= keyword;
        if (!batch || depth !== parents.length) return;
        const parent = parents[depth - 1];
        const colon = possibleKey && punctuation === ":" && parent?.open === "{";
        possibleKey = head === undefined && parent?.open === "{" && punctuation === undefined;
        if (keyword === "RETURN" && (head === undefined || branch)) pendingReturn = true;
        const local = head !== undefined && localResults.has(head);
        if (!local && (punctuation === "{" || punctuation === "(" || punctuation === "[")) {
            parents.push({ head: head ?? "", open: punctuation, object: false });
            head = undefined;
        } else if (colon) {
            // Only a colon directly after the first token can open an object
            // value. A record ID in UPDATE person:return is not such a field.
            parent.object = true;
            head = undefined;
        } else if (
            punctuation === "," &&
            (!local || head === "|...|") &&
            (parent?.open === "[" || parent?.open === "(" || parent?.object)
        ) {
            head = undefined;
        } else if (head === "|" && punctuation === "|") {
            // Only commas after the closing pipe can separate call arguments.
            head = "|...|";
        } else if (depth === 0 && head === "LET" && punctuation === "=") {
            // A top-level binding can propagate RETURN from its right-hand side.
            head = undefined;
        } else {
            head ??= punctuation === "|" ? "|" : keyword;
        }
        branch = !local && (keyword === "THEN" || keyword === "ELSE");
    };
    while (i < source.length) {
        const char = source[i] ?? "";
        const next = source[i + 1];
        if (whitespace.test(char)) {
            i += 1;
            continue;
        } else if (
            char === "#" ||
            (char === "-" && next === "-") ||
            (char === "/" && next === "/")
        ) {
            i = skipLine(source, i);
            continue;
        } else if (char === "/" && next === "*") {
            const end = source.indexOf("*/", i + 2);
            i = end === -1 ? source.length : end + 2;
            continue;
        }
        // Comments and whitespace do not separate a parameter or field from
        // its name. After $return or .return a slash divides, even in a block.
        const name = nameFollows;
        nameFollows = char === "$" || char === ".";
        if (pendingReturn) {
            // The first key of an object can be named return, even before a comment.
            if (char !== ":") current = "RETURN";
            pendingReturn = false;
        }
        if (char === "/" && !afterValue) {
            begin("");
            i = skipQuoted(source, i, "/");
            afterValue = true;
        } else if (char === "'" || char === '"' || char === "`") {
            begin("");
            i = skipQuoted(source, i, char);
            afterValue = true;
        } else if (char === "⟨") {
            begin("");
            i = skipQuoted(source, i, "⟩");
            afterValue = true;
        } else if (char === ";" && depth === 0) {
            if (current !== undefined) statements.push(current);
            current = undefined;
            head = undefined;
            possibleKey = false;
            branch = false;
            i += 1;
            afterValue = false;
        } else if (char === "{" || char === "(" || char === "[") {
            begin("", char);
            depth += 1;
            i += 1;
            afterValue = false;
        } else if (char === "}" || char === ")" || char === "]") {
            if (depth > 0 && depth === parents.length) head = parents.pop()?.head;
            possibleKey = false;
            branch = false;
            depth = Math.max(0, depth - 1);
            i += 1;
            afterValue = true;
        } else if (char === ";" && depth === parents.length) {
            head = undefined;
            possibleKey = false;
            branch = false;
            i += 1;
            afterValue = false;
        } else if (wordPart.test(char)) {
            const start = i;
            while (i < source.length && wordPart.test(source[i] ?? "")) i += 1;
            const word = source.slice(start, i).toUpperCase();
            begin(!name && wordStart.test(char) ? word : "");
            // A value follows `IF`, `RETURN` and `THROW` wherever they stand. Any other of the
            // words does so only as an operator or a clause: after a value, or after another of
            // them, as in `NOT IN`. Where a value goes it is a name, as the server reads
            // `RETURN AND / 2`, and a `/` after it divides.
            const operator: boolean =
                !name &&
                (prefixKeywords.has(word) ||
                    (valueKeywords.has(word) && (afterValue || afterOperator)));
            afterOperator = operator && !prefixKeywords.has(word);
            afterValue = !operator;
            continue;
        } else {
            begin("", char);
            i += 1;
            afterValue = false;
        }
        // Whitespace, a comment and a word went on above; any other token ends an operator.
        afterOperator = false;
    }
    if (current !== undefined) statements.push(current);
    return statements;
};

/** The statements that begin or end a transaction. Their long forms start with the same word. */
export const transactionControl = ["BEGIN", "COMMIT", "CANCEL"] as const;
export type TransactionControlKeyword = (typeof transactionControl)[number];

const isControl = (keyword: string): keyword is TransactionControlKeyword =>
    transactionControl.some((control) => control === keyword);

/**
 * Why a batch was refused before it was sent: a query of it, at `index`, holds a statement that
 * begins or ends a transaction, which the batch supplies itself. A `COMMIT` among the queries
 * would commit what came before it, and a failure after it would leave that applied.
 */
export interface TransactionControl {
    readonly reason: "transaction-control";
    readonly index: number;
    readonly statement: TransactionControlKeyword;
}

/** The first query of `queries` that holds a statement beginning or ending a transaction. */
export const controlIn = (queries: ReadonlyArray<string>): TransactionControl | undefined => {
    for (const [index, query] of queries.entries()) {
        const statement = leadingKeywords(query).find(isControl);
        if (statement !== undefined) {
            return Object.freeze({ reason: "transaction-control", index, statement });
        }
    }
    return undefined;
};
