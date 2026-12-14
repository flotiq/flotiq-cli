import { buildPlan, objectsEqual, resolveDeleteLimit } from "../../src/csv-sync/planner.js";

const existing = [
    { id: "a", name: "A", internal: { createdAt: "x" } },
    { id: "b", name: "B", internal: { createdAt: "x" } },
    { id: "c", name: "C", internal: { createdAt: "x" } },
];

describe("csv-sync planner", () => {
    it("splits objects into delete, update, append and unchanged", () => {
        const plan = buildPlan(
            [{ id: "a", name: "A" }, { id: "b", name: "B2" }, { id: "d", name: "D" }],
            existing
        );

        expect(plan.toDelete).toEqual(["c"]);
        expect(plan.toUpdate).toEqual([{ id: "b", name: "B2" }]);
        expect(plan.toAppend).toEqual([{ id: "d", name: "D" }]);
        expect(plan.unchanged).toEqual(["a"]);
    });

    it("does not delete with updateOnly", () => {
        const plan = buildPlan([{ id: "a", name: "A" }], existing, { updateOnly: true });

        expect(plan.toDelete).toEqual([]);
        expect(plan.unchanged).toEqual(["a"]);
    });

    it("recreates changed objects with forceRecreate", () => {
        const plan = buildPlan([{ id: "a", name: "A" }, { id: "b", name: "B2" }, { id: "c", name: "C" }], existing, {
            forceRecreate: true,
        });

        expect(plan.toDelete).toEqual(["b"]);
        expect(plan.toAppend).toEqual([{ id: "b", name: "B2" }]);
        expect(plan.toUpdate).toEqual([]);
    });

    it("compares objects ignoring key order but not array order", () => {
        expect(objectsEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
        expect(objectsEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
        expect(objectsEqual({ a: "" }, {})).toBe(false);
    });

    it("resolves --maxDelete as a number or a percentage", () => {
        expect(resolveDeleteLimit(undefined, 100)).toBe(Infinity);
        expect(resolveDeleteLimit("10", 100)).toBe(10);
        expect(resolveDeleteLimit("10%", 5408)).toBe(540);
        expect(() => resolveDeleteLimit("ten", 100)).toThrow("Invalid --maxDelete");
    });
});
