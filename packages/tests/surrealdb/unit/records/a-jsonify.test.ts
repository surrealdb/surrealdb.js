/**
 * `jsonify`, re-exported from `@surrealdb/sqon` as 2.2.2 has it: each value its JSON form, at
 * any depth, inside an object, an array, a `Map` or a `Set`, and a field that is NONE dropped
 * from an object and a `Map`, not kept as `undefined`.
 */
import { describe, expect, test } from "bun:test";
import { jsonify, RecordId } from "@surrealdb/sqon";

describe("jsonify", () => {
    const id = new RecordId("person", 1);
    const text = id.toJSON();

    test("drops a field that is NONE from an object and a map, not keeping the key", () => {
        expect(Object.keys(jsonify({ a: 1, gone: undefined }))).toEqual(["a"]);
        expect([
            ...jsonify(
                new Map<string, unknown>([
                    ["a", 1],
                    ["gone", undefined],
                ]),
            ).keys(),
        ]).toEqual(["a"]);
    });

    test("gives a value its JSON form inside an array, a map and a set", () => {
        const inArray: unknown = jsonify([id]);
        const inMap: unknown = [...jsonify(new Map([["id", id]])).values()];
        const inSet: unknown = [...jsonify(new Set([id]))];
        expect(inArray).toStrictEqual([text]);
        expect(inMap).toStrictEqual([text]);
        expect(inSet).toStrictEqual([text]);
    });
});
