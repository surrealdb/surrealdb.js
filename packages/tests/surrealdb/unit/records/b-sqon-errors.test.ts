/**
 * The error classes of `@surrealdb/sqon` the ported error tests did not construct: each is a
 * `SqonError` that carries its own name, and the two with a constructor of their own keep what
 * they were given.
 */
import { describe, expect, test } from "bun:test";
import {
    InvalidNumberError,
    InvalidRegexError,
    ShapedFrameError,
    SqonError,
    TextParseError,
} from "@surrealdb/sqon";

describe("sqon errors not covered by the port", () => {
    test("each is a SqonError named for its class", () => {
        const errors = [
            new InvalidNumberError("n"),
            new TextParseError("t", 3),
            new ShapedFrameError("s"),
            new InvalidRegexError("r"),
        ];
        for (const error of errors) expect(error).toBeInstanceOf(SqonError);
        expect(errors.map((e) => e.name)).toEqual([
            "InvalidNumberError",
            "TextParseError",
            "ShapedFrameError",
            "InvalidRegexError",
        ]);
    });

    test("a text parse error keeps its offset, and a shaped frame error says what it is", () => {
        const parse = new TextParseError("unexpected end", 7);
        expect(parse.offset).toBe(7);
        expect(parse.message).toBe("unexpected end (at offset 7)");
        expect(new ShapedFrameError("short row").message).toBe("Invalid shaped frame: short row");
    });
});
