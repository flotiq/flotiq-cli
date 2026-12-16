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

    it("matches objects by another field with matchBy and keeps their ids", () => {
        const remote = [
            { id: "uuid-1", ExternalId: "S1", name: "A", internal: {} },
            { id: "uuid-2", ExternalId: "S2", name: "B", internal: {} },
            { id: "uuid-3", ExternalId: "S3", name: "C", internal: {} },
            { id: "uuid-4", name: "no key", internal: {} },
        ];
        const plan = buildPlan(
            [
                { ExternalId: "S1", name: "A" },
                { ExternalId: "S2", name: "B2" },
                { ExternalId: "S5", name: "E" },
                { id: "S6", ExternalId: "S6", name: "F" },
            ],
            remote,
            { matchBy: "ExternalId" }
        );

        expect(plan.unchanged).toEqual(["uuid-1"]);
        expect(plan.toUpdate).toEqual([{ id: "uuid-2", ExternalId: "S2", name: "B2" }]);
        expect(plan.toDelete).toEqual(["uuid-3", "uuid-4"]);
        expect(plan.toAppend).toHaveLength(2);
        expect(plan.toAppend[0]).toMatchObject({ ExternalId: "S5", name: "E" });
        expect(plan.toAppend[0].id).toMatch(/^[0-9a-f-]{36}$/);
        expect(plan.toAppend[1]).toEqual({ id: "S6", ExternalId: "S6", name: "F" });
    });

    it("keeps the Flotiq id when the source sets a different id with matchBy", () => {
        const plan = buildPlan(
            [{ id: "S1", ExternalId: "S1", name: "A" }, { id: "S2", ExternalId: "S2", name: "B2" }],
            [
                { id: "uuid-1", ExternalId: "S1", name: "A", internal: {} },
                { id: "uuid-2", ExternalId: "S2", name: "B", internal: {} },
            ],
            { matchBy: "ExternalId", forceRecreate: true }
        );

        expect(plan.unchanged).toEqual(["uuid-1"]);
        expect(plan.toDelete).toEqual(["uuid-2"]);
        expect(plan.toAppend).toEqual([{ id: "uuid-2", ExternalId: "S2", name: "B2" }]);
    });

    it("refuses to match when Flotiq objects share a matchBy value", () => {
        expect(() => buildPlan(
            [{ ExternalId: "S1" }],
            [{ id: "u1", ExternalId: "S1" }, { id: "u2", ExternalId: " S1" }],
            { matchBy: "ExternalId" }
        )).toThrow('1 object(s) in Flotiq share a "ExternalId" value, cannot match them: "S1" (u1, u2)');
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
