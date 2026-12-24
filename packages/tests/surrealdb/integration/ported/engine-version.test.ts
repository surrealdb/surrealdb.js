/**
 * Ported from 2.x `integration/engine-version.test.ts`: the Node engine reports the version of
 * SurrealDB its addon embeds, which is the addon this repository is tested against.
 */
import { expect } from "bun:test";
import { NodeEngine } from "@surrealdb/node";
import * as Effect from "effect/Effect";
import nodePackage from "../../../../node/package.json";
import { run, suite } from "../harness.ts";

run(
    suite({
        name: "NodeEngine.version",
        targets: ["node"],
        tests: [
            {
                name: "reports the engine this repo is tested against",
                run: Effect.gen(function* () {
                    expect(yield* NodeEngine.version).toBe(
                        nodePackage.devDependencies["@surrealdb/node-native"],
                    );
                }),
            },
        ],
    }),
);
