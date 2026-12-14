import fs from "fs/promises";
import os from "os";
import path from "path";
import { createMapper, findMissingColumns, loadMapping, validateMapping } from "../../src/csv-sync/mapping.js";

const row = {
    StoreID: " 60-1 ",
    StoreName: "Ploom store",
    Status: "1",
    Latitude: "38.0446",
    Longitude: "23.7902",
    Services: "Buy,Support",
    Flavours: "",
    Colors: "Black,Blue",
};

describe("csv-sync mapping", () => {
    it("maps strings, trim, boolean, number, geo and const", () => {
        const map = createMapper({
            fields: {
                id: { from: "StoreID", type: "trim" },
                StoreName: "StoreName",
                Status: { from: "Status", type: "boolean", trueValues: ["1"] },
                lat: { from: "Latitude", type: "number" },
                Location: { type: "geo", lat: "Latitude", lon: "Longitude" },
                source: { const: "csv" },
            },
        });

        expect(map(row)).toEqual({
            id: "60-1",
            StoreName: "Ploom store",
            Status: true,
            lat: 38.0446,
            Location: { lat: 38.0446, lon: 23.7902 },
            source: "csv",
        });
    });

    it("maps lists with item templates and omits empty ones on demand", () => {
        const map = createMapper({
            fields: {
                services: { from: "Services", type: "list", item: { key: "$value", is_available: "true" } },
                flavours: { from: "Flavours", type: "list", omitEmpty: true },
                flavoursKept: { from: "Flavours", type: "list" },
            },
        });

        expect(map(row)).toEqual({
            services: [
                { key: "Buy", is_available: "true" },
                { key: "Support", is_available: "true" },
            ],
            flavoursKept: [],
        });
    });

    it("builds arrays of nested objects and skips items with empty source columns", () => {
        const map = createMapper({
            fields: {
                product_attributes: {
                    type: "array",
                    items: [
                        {
                            type: "object",
                            skipIfEmpty: "Flavours",
                            fields: {
                                category: { const: "Stick" },
                                values: { from: "Flavours", type: "list", item: { value: "$value" } },
                            },
                        },
                        {
                            type: "object",
                            skipIfEmpty: "Colors",
                            fields: {
                                category: { const: "PloomDevice" },
                                values: { from: "Colors", type: "list", item: { value: "$value" } },
                            },
                        },
                    ],
                },
            },
        });

        expect(map(row)).toEqual({
            product_attributes: [
                { category: "PloomDevice", values: [{ value: "Black" }, { value: "Blue" }] },
            ],
        });
    });

    it("reports invalid numbers with the field name", () => {
        const map = createMapper({ fields: { Location: { type: "geo", lat: "Latitude", lon: "Longitude" } } });

        expect(() => map({ ...row, Longitude: "abc" })).toThrow('Location.lon: expected a number, got "abc"');
        expect(() => map({ ...row, Latitude: "" })).toThrow("Location.lat: expected a number, got empty value");
    });

    it("rejects unknown types and lists every problem", () => {
        expect(() => validateMapping({
            fields: {
                a: { type: "date", from: "A" },
                b: { type: "geo", lat: "Lat" },
            },
        })).toThrow(/unknown type "date"[\s\S]*b\.lon: column name must be a non-empty string/);
    });

    it("finds columns missing in the CSV header", () => {
        const mapping = {
            fields: {
                id: "StoreID",
                Location: { type: "geo", lat: "Latitude", lon: "Longitude" },
                hours: { type: "js", module: "./hours.js", columns: ["OpenMonday"] },
            },
        };

        expect(findMissingColumns(mapping, ["StoreID", "Latitude"])).toEqual(["Longitude", "OpenMonday"]);
    });

    it("loads JS functions relative to the mapping file", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "csv-sync-mapping-"));
        await fs.writeFile(path.join(dir, "fns.mjs"), "export function upper(row, options) { return row.StoreName.toUpperCase() + options.suffix; }");
        await fs.writeFile(path.join(dir, "mapping.json"), JSON.stringify({
            delimiter: "|",
            fields: {
                name: { type: "js", module: "./fns.mjs", export: "upper", options: { suffix: "!" } },
            },
        }));

        const mapping = await loadMapping(path.join(dir, "mapping.json"));

        expect(mapping.delimiter).toBe("|");
        expect(createMapper(mapping)(row)).toEqual({ name: "PLOOM STORE!" });
    });

    it("fails when the JS module has no such export", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "csv-sync-mapping-"));
        await fs.writeFile(path.join(dir, "fns.mjs"), "export const x = 1;");
        await fs.writeFile(path.join(dir, "mapping.json"), JSON.stringify({
            fields: { name: { type: "js", module: "./fns.mjs", export: "missing" } },
        }));

        await expect(loadMapping(path.join(dir, "mapping.json"))).rejects.toThrow('has no exported function "missing"');
    });
});
