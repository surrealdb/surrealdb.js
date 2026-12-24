import { describe, expect, test } from "bun:test";
import { controlIn, leadingKeywords, transactionKeywords } from "../../../../sdk/src/statements.ts";

describe("transactionKeywords, a nested RETURN that can end a batch", () => {
    for (const source of [
        "IF true { RETURN 1 }",
        "SELECT n FROM probe:counter WHERE (IF true { RETURN true })",
        "(SELECT n, (IF true { RETURN 1 }) AS val FROM probe:counter)",
        "SELECT VALUE (IF true { RETURN 1 }) FROM [1]",
        "1 + (IF true { RETURN 9 })",
        "!(IF true { RETURN false })",
        "<int>(IF true { RETURN 1 })",
        "1 + { RETURN 1 }",
        "math::abs((IF true { RETURN 1 }))",
        "array::len([IF true { RETURN 1 }])",
        "array::add([], IF true { RETURN 1 })",
        "fn::call(|$x| { RETURN $x }, IF true { RETURN 1 })",
        "LET $x = 1 + (IF true { RETURN 9 })",
        "LET $x: int = IF true { RETURN 9 }",
        "false OR (IF true { RETURN 1 })",
        "false OR IF true THEN RETURN 1 END",
        "IF true { 2 + (IF true { RETURN 1 }) }",
        "LET $r = [IF true { RETURN 1 }]",
        "LET $r = { a: IF true { RETURN 1 } }",
        "IF (RETURN true) { 1 } ELSE { 2 }",
        "LET $r = [0, { a: 1, b: [IF true { RETURN 1 }] }]",
        "LET $r = { 'a' /* gap */ : IF true { RETURN 1 } }",
        "LET $r = { return: 1, nested: IF true { RETURN 1 } }",
        "IF false { 2 } ELSE { rEtUrN 1 }",
        "IF true { IF true { RETURN 1 } }",
        "IF true { LET $x = 1; /* keyword */ RETURN $x; }",
        "IF true THEN RETURN 1 END",
        "IF true THEN 1 ELSE (RETURN 2) END",
        "IF true THEN /**/ { RETURN 1 } END",
        "FOR $v IN [1] { IF true { RETURN $v } }",
        "FOR $v IN [1] { RETURN $v }",
        "LET $a = { RETURN 1 }",
        "LET $a = IF true { RETURN 1 }",
        "(IF true { RETURN 1 })",
        "{ RETURN 1 }",
        "{ ; /* braces } */ # comment\n ReTuRn(1) }",
        "IF true { LET $r = /[;{]/; RETURN $r }",
        "IF true { UPDATE a SET n = 1 RETURN NONE; RETURN 2 }",
        "IF true { RETURN $bound }",
        "IF true { LET $return = 8; $return / 2; RETURN 1 }",
        "IF true { LET $x = { return: 6 }; $x.return / 2; RETURN 1 }",
        "IF true { LET $x = { return: 6 }; $x. /* name */ return / 2; RETURN 1 }",
    ]) {
        test(source, () => {
            const batch = `UPDATE a RETURN NONE; ${source};; UPDATE b RETURN AFTER`;
            expect(transactionKeywords(batch)).toStrictEqual(["UPDATE", "RETURN", "UPDATE"]);
            expect(transactionKeywords(source)).toStrictEqual(["RETURN"]);
            expect(leadingKeywords(source)).not.toContain("RETURN");
            expect(controlIn([source])).toBeUndefined();
        });
    }
    for (const source of [
        "UPDATE a SET n=1 RETURN AFTER",
        "UPDATE a SET n = IF true { RETURN 1 } RETURN VALUE n",
        "LET $f = |$x: int| -> int { RETURN $x }",
        "array::map([1], |$x| { RETURN $x })",
        "array::fold([1,2], 0, |$a, $b| { RETURN $a + $b })",
        "1 + (IF true { 2 })",
        "1 + math::abs($return)",
        "IF true { LET $t = (IF true {RETURN 1}); $t + 1 }",
        "CREATE probe:hidden SET n = IF true { RETURN 1 }",
        "IF true { UPDATE probe:return SET n = 1 RETURN NONE }",
        "LET $r = [{ return: 1 }, { a: 2, return: 3 }]",
        "LET $r = { a: 1, b: $x.return }",
        "LET $r = [1, $return, $x.return, 'RETURN 1']",
        "IF true { UPDATE a SET return = 1 RETURN NONE }",
        "IF true { LET $v = { RETURN 1 }; $v }",
        "IF true { LET $v = 1; $v }",
        "LET $v = { LET $x = 1; $x }",
        "LET $f = |$x| { RETURN $x }",
        "DEFINE FUNCTION fn::one() { RETURN 1 }",
        "IF true { { return /* note */ : 1 } }",
        "IF true { SELECT return, a.return FROM x }",
        "IF true { $return; $x.return; RETURNING }",
        "IF true { 'RETURN 1'; \"RETURN 2\"; `RETURN`; ⟨RETURN⟩ }",
        "IF true { /[;{}] RETURN 1/; 8 / 2 }",
        "IF true { // RETURN 1\n 1; -- RETURN 2\r 3 }",
        "IF true THEN 1 ELSE 2 END",
        "FOR $x IN [1] { UPDATE a SET n=$x RETURN VALUE n }",
    ]) {
        test(source, () => {
            expect(transactionKeywords(source)).toStrictEqual(leadingKeywords(source));
        });
    }
    test("the control guard still sees a later COMMIT", () => {
        const text = "IF true { RETURN 1 }; COMMIT";
        expect(controlIn([text])).toStrictEqual({
            reason: "transaction-control",
            index: 0,
            statement: "COMMIT",
        });
    });
});
