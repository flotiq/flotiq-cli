import fs from "fs/promises";
import os from "os";
import path from "path";
import { loadObjectsFromBackup, loadObjectsFromCsv } from "../../src/csv-sync/source.js";
import { readBackup, writeBackup } from "../../src/csv-sync/backup.js";

async function tmpDir() {
    return fs.mkdtemp(path.join(os.tmpdir(), "csv-sync-"));
}

describe("csv-sync source", () => {
    it("reads a pipe-delimited CSV with BOM and CRLF through a mapping", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "stores.csv"), "﻿StoreID|Name|Lat|Lon\r\n1|Α|38.1|23.2\r\n2|Β|38.2|23.3\r\n");
        await fs.writeFile(path.join(dir, "mapping.json"), JSON.stringify({
            delimiter: "|",
            fields: {
                id: { from: "StoreID", type: "trim" },
                Name: "Name",
                Location: { type: "geo", lat: "Lat", lon: "Lon" },
            },
        }));

        const objects = await loadObjectsFromCsv({
            filePath: path.join(dir, "stores.csv"),
            mappingPath: path.join(dir, "mapping.json"),
        });

        expect(objects).toEqual([
            { id: "1", Name: "Α", Location: { lat: 38.1, lon: 23.2 } },
            { id: "2", Name: "Β", Location: { lat: 38.2, lon: 23.3 } },
        ]);
    });

    it("requires the matchBy field instead of id and reports duplicates of it", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "data.csv"), "ExternalId,title\nS1,A\nS2,B\nS1,C\n,D\n");

        const error = await loadObjectsFromCsv({ filePath: path.join(dir, "data.csv"), matchBy: "ExternalId" }).catch((e) => e);

        expect(error.message).toContain("2 invalid row(s)");
        expect(error.message).toContain('line 4: duplicated ExternalId "S1" (first seen in line 2)');
        expect(error.message).toContain('line 5: object has no "ExternalId"');

        await fs.writeFile(path.join(dir, "ok.csv"), "ExternalId,title\nS1,A\n");
        await expect(loadObjectsFromCsv({ filePath: path.join(dir, "ok.csv"), matchBy: "ExternalId" }))
            .resolves.toEqual([{ ExternalId: "S1", title: "A" }]);
    });

    it("copies columns 1:1 without a mapping", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "data.csv"), "id,title\nx,Hello\n");

        await expect(loadObjectsFromCsv({ filePath: path.join(dir, "data.csv") }))
            .resolves.toEqual([{ id: "x", title: "Hello" }]);
    });

    it("reports every invalid row with its line before anything is sent", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "data.csv"), "id,lat\n1,1.5\n1,2\n,3\n4,abc\n");
        await fs.writeFile(path.join(dir, "mapping.json"), JSON.stringify({
            fields: { id: "id", lat: { from: "lat", type: "number" } },
        }));

        const error = await loadObjectsFromCsv({
            filePath: path.join(dir, "data.csv"),
            mappingPath: path.join(dir, "mapping.json"),
        }).catch((e) => e);

        expect(error.message).toContain("3 invalid row(s)");
        expect(error.message).toContain('line 3: duplicated id "1" (first seen in line 2)');
        expect(error.message).toContain('line 4: object has no "id"');
        expect(error.message).toContain('line 5: lat: expected a number, got "abc"');
    });

    it("fails when the CSV lacks columns used by the mapping", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "data.csv"), "id\n1\n");
        await fs.writeFile(path.join(dir, "mapping.json"), JSON.stringify({ fields: { id: "id", name: "Name" } }));

        await expect(loadObjectsFromCsv({
            filePath: path.join(dir, "data.csv"),
            mappingPath: path.join(dir, "mapping.json"),
        })).rejects.toThrow("no columns required by the mapping: Name");
    });
});

describe("csv-sync backup", () => {
    const definition = { id: "ctd-id", name: "store_locator", label: "Store", createdAt: "x" };
    const objects = [
        { id: "b", name: "B", internal: { contentType: "store_locator" } },
        { id: "a", name: "A", internal: { contentType: "store_locator" } },
    ];

    it("writes the flotiq export layout and reads it back without metadata", async () => {
        const dir = path.join(await tmpDir(), "backup");

        const info = await writeBackup(dir, definition, objects);

        expect(info.count).toBe(2);
        expect(info.file).toBe(path.join(dir, "ContentTypeStoreLocator", "contentObjectStoreLocator.json"));
        const savedDefinition = JSON.parse(await fs.readFile(path.join(dir, "ContentTypeStoreLocator", "ContentTypeDefinition.json"), "utf-8"));
        expect(savedDefinition).toEqual({ name: "store_locator", label: "Store" });

        const backup = await readBackup(dir);
        expect(backup.objects.map((object) => object.id)).toEqual(["a", "b"]);
        expect(backup.objects[0].internal).toEqual({ contentType: "store_locator" });

        await expect(loadObjectsFromBackup({ backupDir: dir })).resolves.toEqual({
            ctdName: "store_locator",
            objects: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
        });
    });

    it("refuses to write into a non-empty directory", async () => {
        const dir = await tmpDir();
        await fs.writeFile(path.join(dir, "file.txt"), "x");

        await expect(writeBackup(dir, definition, objects)).rejects.toThrow("exists and is not empty");
    });

    it("requires the CTD name to match the backup", async () => {
        const dir = path.join(await tmpDir(), "backup");
        await writeBackup(dir, definition, objects);

        await expect(readBackup(dir, "other")).rejects.toThrow('has no CTD "other"');
    });
});
