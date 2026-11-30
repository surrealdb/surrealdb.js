/**
 * Ported from 2.x `packages/tests/surrealdb/unit/utilities/jsonify.test.ts`, against
 * `@surrealdb/sqon`. 2.x compared with a snapshot file; the value it held is written out here,
 * with a value range's text bound as a string (D35).
 */
import { describe, expect, test } from "bun:test";
import { jsonify } from "@surrealdb/sqon";
import { mockValue } from "./mock-value.ts";

describe("jsonify()", () => {
    test("gives each value its JSON form, and drops a field that is NONE", () => {
        expect(jsonify(mockValue())).toEqual({
            rid: "⟨some:thing⟩:under_score",
            id_looks_like_number: "⟨some:thing⟩:⟨123⟩",
            id_almost_a_number: "⟨some:thing⟩:⟨1e23⟩",
            id_is_a_number: "⟨some:thing⟩:123",
            str_rid: "⟨some:thing⟩:under_score",
            rng_rid: "bla:a..z",
            range: 'r"bla:a"..s"z"',
            range_unbounded: '..s"z"',
            dec: "3.333333",
            dur: "1d2h",
            geo: {
                type: "GeometryCollection",
                geometries: [
                    {
                        type: "Point",
                        coordinates: [1, 2],
                    },
                    {
                        type: "MultiPolygon",
                        coordinates: [
                            [
                                [
                                    [1, 2],
                                    [3, 4],
                                    [1, 2],
                                ],
                                [
                                    [5, 6],
                                    [7, 8],
                                    [5, 6],
                                ],
                            ],
                        ],
                    },
                    {
                        type: "Polygon",
                        coordinates: [
                            [
                                [1, 2],
                                [3, 4],
                                [1, 2],
                            ],
                            [
                                [5, 6],
                                [7, 8],
                                [5, 6],
                            ],
                        ],
                    },
                ],
            },
            tb: "⟨some super _ cool table⟩",
            uuid: "92b84bde-39c8-4b4b-92f7-626096d6c4d9",
            date: "2024-05-06T17:44:57.085Z",
            file: "my\\ bucket:/file/name",
            null: null,
            num: 123,
            float: 123.456,
            true: true,
            false: false,
            string: "I am a string",
        });
    });
});
