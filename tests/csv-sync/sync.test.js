import fs from "fs/promises";
import os from "os";
import path from "path";
import { jest } from "@jest/globals";
import MockAdapter from "axios-mock-adapter";
import { createHttpClient } from "../../src/csv-sync/http.js";
import { runSync } from "../../src/csv-sync/sync.js";
import { readBackup } from "../../src/csv-sync/backup.js";

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

function setup(existing) {
    const http = createHttpClient("https://api.example.com", "key", { retryDelay: 1 });
    const mock = new MockAdapter(http);

    mock.onGet("/internal/contenttype/store").reply(200, { id: "ctd", name: "store", label: "Store" });
    mock.onGet("/content/store").reply((config) => {
        const { page, limit } = config.params;
        const data = existing.slice((page - 1) * limit, page * limit);
        return [200, {
            data,
            total_count: existing.length,
            total_pages: Math.max(1, Math.ceil(existing.length / limit)),
            current_page: page,
        }];
    });

    return { http, mock };
}

const existing = [
    { id: "a", name: "A", internal: { contentType: "store" } },
    { id: "b", name: "B", internal: { contentType: "store" } },
    { id: "c", name: "C", internal: { contentType: "store" } },
];

const desired = [{ id: "a", name: "A" }, { id: "b", name: "B2" }, { id: "d", name: "D" }];

describe("csv-sync runSync", () => {
    it("makes no changes and no backup in dry run", async () => {
        const { http, mock } = setup(existing);
        const confirm = jest.fn();

        const { plan, backup, result } = await runSync({
            http, ctdName: "store", desired, options: { dryRun: true }, confirm, log,
        });

        expect(plan.toDelete).toEqual(["c"]);
        expect(backup).toBeNull();
        expect(result).toBeNull();
        expect(confirm).not.toHaveBeenCalled();
        expect(mock.history.post).toHaveLength(0);
    });

    it("writes a verified backup before the first change, then deletes, updates and appends", async () => {
        const { http, mock } = setup(existing);
        const backupDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "csv-sync-")), "backup");
        const calls = [];

        mock.onPost("/content/store/batch-delete").reply(async (config) => {
            const backup = await readBackup(backupDir);
            calls.push({ url: "delete", body: JSON.parse(config.data), backupCount: backup.objects.length });
            return [200, { deletedCount: 1 }];
        });
        mock.onPost("/content/store/batch?updateExisting=true").reply((config) => {
            const body = JSON.parse(config.data);
            calls.push({ url: "batch", body });
            return [200, { batch_success_count: body.length, batch_error_count: 0, errors: [] }];
        });

        const { result, backup } = await runSync({
            http, ctdName: "store", desired, options: { backupDir }, confirm: async () => true, log,
        });

        expect(backup.count).toBe(3);
        expect(calls).toEqual([
            { url: "delete", body: ["c"], backupCount: 3 },
            { url: "batch", body: [{ id: "b", name: "B2" }] },
            { url: "batch", body: [{ id: "d", name: "D" }] },
        ]);
        expect(result).toEqual({ deleted: 1, updated: 1, appended: 1, errors: [], stopped: false, notSent: 0 });
    });

    it("updates objects matched by matchBy under their Flotiq ids", async () => {
        const remote = [
            { id: "uuid-1", ExternalId: "S1", name: "A", internal: { contentType: "store" } },
            { id: "uuid-2", ExternalId: "S2", name: "B", internal: { contentType: "store" } },
        ];
        const { http, mock } = setup(remote);
        const bodies = [];
        mock.onPost("/content/store/batch?updateExisting=true").reply((config) => {
            const body = JSON.parse(config.data);
            bodies.push(body);
            return [200, { batch_success_count: body.length, batch_error_count: 0, errors: [] }];
        });

        const { plan } = await runSync({
            http,
            ctdName: "store",
            desired: [{ ExternalId: "S1", name: "A" }, { ExternalId: "S2", name: "B2" }],
            options: { matchBy: "ExternalId", backup: false, maxDelete: "0" },
            confirm: async () => true,
            log,
        });

        expect(plan.toDelete).toEqual([]);
        expect(plan.unchanged).toEqual(["uuid-1"]);
        expect(bodies).toEqual([[{ id: "uuid-2", ExternalId: "S2", name: "B2" }]]);
    });

    it("stops before the backup and any change when the user declines", async () => {
        const { http, mock } = setup(existing);
        const backupDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "csv-sync-")), "backup");

        const { aborted } = await runSync({
            http, ctdName: "store", desired, options: { backupDir }, confirm: async () => false, log,
        });

        expect(aborted).toBe(true);
        expect(mock.history.post).toHaveLength(0);
        await expect(fs.stat(backupDir)).rejects.toThrow();
    });

    it("aborts when the plan deletes more than --maxDelete", async () => {
        const { http, mock } = setup(existing);
        const confirm = jest.fn();

        const { aborted } = await runSync({
            http, ctdName: "store", desired: [{ id: "a", name: "A" }], options: { maxDelete: "50%" }, confirm, log,
        });

        expect(aborted).toBe(true);
        expect(confirm).not.toHaveBeenCalled();
        expect(mock.history.post).toHaveLength(0);
    });

    it("stops at the first failed batch by default", async () => {
        const { http, mock } = setup(existing);
        mock.onPost("/content/store/batch-delete").reply(200, { deletedCount: 1 });
        mock.onPost("/content/store/batch?updateExisting=true").reply(400, {
            batch_success_count: 0,
            batch_error_count: 1,
            errors: ["Content objects limit exceeded, current state: 1086, limit: 1000"],
        });

        const { result } = await runSync({
            http, ctdName: "store", desired, options: { backup: false }, confirm: async () => true, log,
        });

        expect(result).toMatchObject({ deleted: 1, updated: 0, appended: 0, stopped: true, notSent: 1 });
        expect(result.errors).toHaveLength(1);
        expect(mock.history.post.map((request) => request.url)).toEqual([
            "/content/store/batch-delete",
            "/content/store/batch?updateExisting=true",
        ]);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining("Stopped after 1 failed batch(es), 1 objects were not sent"));
    });

    it("collects failed batches and continues with maxFailedBatches 0", async () => {
        const { http, mock } = setup(existing);
        mock.onPost("/content/store/batch-delete").reply(200, { deletedCount: 1 });
        mock.onPost("/content/store/batch?updateExisting=true").replyOnce(400, {
            batch_success_count: 0,
            batch_error_count: 1,
            errors: [{ id: "b", errors: { name: ["invalid"] } }],
        }).onPost("/content/store/batch?updateExisting=true").reply(200, { batch_success_count: 1, batch_error_count: 0 });

        const { result } = await runSync({
            http, ctdName: "store", desired, options: { backup: false, maxFailedBatches: 0 }, confirm: async () => true, log,
        });

        expect(result.stopped).toBe(false);
        expect(result.updated).toBe(0);
        expect(result.appended).toBe(1);
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toMatchObject({ step: "update", ids: ["b"] });
        expect(result.errors[0].error).toContain("invalid");
    });

    it("fails when the fetched objects do not match total_count", async () => {
        const http = createHttpClient("https://api.example.com", "key", { retryDelay: 1 });
        const mock = new MockAdapter(http);
        mock.onGet("/internal/contenttype/store").reply(200, { name: "store" });
        mock.onGet("/content/store").reply(200, { data: existing.slice(0, 2), total_count: 3, total_pages: 1 });

        await expect(runSync({
            http, ctdName: "store", desired, options: {}, confirm: async () => true, log,
        })).rejects.toThrow("Fetched 2 objects (2 unique) but Flotiq reports 3");
        expect(mock.history.post).toHaveLength(0);
    });

    it("fails for a missing CTD", async () => {
        const http = createHttpClient("https://api.example.com", "key", { retryDelay: 1 });
        const mock = new MockAdapter(http);
        mock.onGet("/internal/contenttype/store").reply(404, {});

        await expect(runSync({
            http, ctdName: "store", desired, options: {}, confirm: async () => true, log,
        })).rejects.toThrow('Content Type Definition "store" does not exist');
    });
});
