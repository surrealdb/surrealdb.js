/**
 * Type tests of the expression, target, live and patch rows of `v3/PARITY.md`: each 2.2.2 type
 * and the 3.0 form its row names, imported from `surrealdb` and used. Each constant is named
 * after the 2.2.2 name. Nothing runs.
 */

import {
    type AddPatch,
    type ChangePatch,
    type CopyPatch,
    type CreateTarget,
    type Expr,
    type ExprCtx,
    type ExprLike,
    type LiveEvent,
    type LiveResource,
    type MovePatch,
    type Patch,
    RecordId,
    type RecordTarget,
    type RemovePatch,
    type ReplacePatch,
    type Session,
    StringRecordId,
    Table,
    type TestPatch,
} from "@surrealdb/effect";
import type { Types } from "effect";

declare const db: Session;
const person = new Table("person");
const id = new RecordId("person", "ada");
const text = new StringRecordId("person:ada");

/** `def` binds a value; `fail` is optional. */
export const exprCtx: Types.Equals<
    ExprCtx,
    {
        readonly def: (value: unknown) => string;
        readonly fail?: (reason: string) => string;
    }
> = true;

/** Structural: any object with `toSQL` is one, as in 2.x. */
export const ExprShape: Expr = { toSQL: (ctx) => `a = ${ctx.def(1)}` };

export const exprLike: ReadonlyArray<ExprLike> = [ExprShape, null, undefined, false];
// @ts-expect-error `true` writes nothing either, and is not an expression
export const trueIsNoExpr: ExprLike = true;

/** A record id or its text is a target; there is no alias. */
export const AnyRecordId: {
    readonly target: ReadonlyArray<RecordTarget>;
    readonly create: ReadonlyArray<CreateTarget>;
    readonly relate: unknown;
} = { target: [id, text, person], create: [id, text, person], relate: db.relate(id, person, id) };
// @ts-expect-error `relate` takes a `RecordId` only, not its text
export const relateText: unknown = db.relate(text, person, id);
// @ts-expect-error `live` takes a `RecordId` only, not its text
export const liveText: unknown = db.live(text);

export const liveResource: ReadonlyArray<LiveResource> = [person, id];
// @ts-expect-error what `live` watches is a table or a record, not a name
export const liveName: LiveResource = "person";

/** An event of a record, or the `GAP` of a restart. */
export const LiveMessage: ReadonlyArray<LiveEvent<{ readonly name: string }>> = [
    { action: "CREATE", id, value: { name: "Ada" } },
    { action: "GAP" },
];
// @ts-expect-error a `GAP` carries no record
export const gapWithRecord: LiveEvent<unknown> = { action: "GAP", id, value: 1 };

export const addPatch: AddPatch = { op: "add", path: "/a", value: 1 };
export const removePatch: RemovePatch = { op: "remove", path: "/a" };
export const replacePatch: ReplacePatch = { op: "replace", path: "/a", value: 1 };
export const changePatch: ChangePatch = { op: "change", path: "/a", value: "@@ -1 +1 @@" };
// @ts-expect-error a change is a text diff
export const changeNumber: ChangePatch = { op: "change", path: "/a", value: 1 };
export const copyPatch: CopyPatch = { op: "copy", path: "/b", from: "/a" };
export const movePatch: MovePatch = { op: "move", path: "/b", from: "/a" };
export const testPatch: TestPatch = { op: "test", path: "/a", value: 1 };

/** Each patch has 2.2.2's fields exactly: a value or a source is required where 2.2.2 required it. */
export const patchShapes: [
    Types.Equals<AddPatch, { readonly op: "add"; readonly path: string; readonly value: unknown }>,
    Types.Equals<RemovePatch, { readonly op: "remove"; readonly path: string }>,
    Types.Equals<
        ReplacePatch,
        { readonly op: "replace"; readonly path: string; readonly value: unknown }
    >,
    Types.Equals<
        ChangePatch,
        { readonly op: "change"; readonly path: string; readonly value: string }
    >,
    Types.Equals<CopyPatch, { readonly op: "copy"; readonly path: string; readonly from: string }>,
    Types.Equals<MovePatch, { readonly op: "move"; readonly path: string; readonly from: string }>,
    Types.Equals<
        TestPatch,
        { readonly op: "test"; readonly path: string; readonly value: unknown }
    >,
] = [true, true, true, true, true, true, true];

export const PatchUnion: ReadonlyArray<Patch> = [
    addPatch,
    removePatch,
    replacePatch,
    changePatch,
    copyPatch,
    movePatch,
    testPatch,
];
export const patchReadOnly = (patch: AddPatch): void => {
    // @ts-expect-error a patch is read-only
    patch.path = "/b";
};
