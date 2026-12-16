import { buildPlan, resolveDeleteLimit } from "./planner.js";
import { executePlan } from "./executor.js";
import { writeBackup, defaultBackupDir } from "./backup.js";

const READ_PAGE_SIZE = 1000;

async function fetchDefinition(http, ctdName) {
    const response = await http.get(`/internal/contenttype/${encodeURIComponent(ctdName)}`, {
        validateStatus: () => true,
    });
    if (response.status === 404) {
        throw new Error(`Content Type Definition "${ctdName}" does not exist`);
    }
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`Cannot fetch Content Type Definition "${ctdName}": HTTP ${response.status}`);
    }
    return response.data;
}

/**
 * Fetches every object of the CTD and checks the result against total_count,
 * so a broken pagination never ends up as a wrong plan or an incomplete backup.
 */
async function fetchAllObjects(http, ctdName, { pageSize = READ_PAGE_SIZE, onPage = () => {} } = {}) {
    const objects = [];
    let page = 1;
    let totalPages = 1;
    let totalCount = 0;

    do {
        const response = await http.get(`/content/${encodeURIComponent(ctdName)}`, {
            params: { page, limit: pageSize, order_by: "id", order_direction: "asc" },
        });
        totalPages = response.data.total_pages;
        totalCount = response.data.total_count;
        objects.push(...response.data.data);
        onPage({ page, totalPages, fetched: objects.length, totalCount });
        page += 1;
    } while (page <= totalPages);

    const ids = new Set(objects.map((object) => object.id));
    if (objects.length !== totalCount || ids.size !== objects.length) {
        throw new Error(
            `Fetched ${objects.length} objects (${ids.size} unique) but Flotiq reports ${totalCount}. `
            + "The CTD may have changed during the fetch, run the command again."
        );
    }

    return objects;
}

function formatPlan(plan, showDetails) {
    const lines = [
        `DELETE[${plan.toDelete.length}]`,
        `UPDATE[${plan.toUpdate.length}]`,
        `APPEND[${plan.toAppend.length}]`,
        `LEAVE[${plan.unchanged.length}]`,
    ];
    if (showDetails) {
        lines[0] += `: ${plan.toDelete.join(", ")}`;
        lines[1] += `: ${plan.toUpdate.map((object) => object.id).join(", ")}`;
        lines[2] += `: ${plan.toAppend.map((object) => object.id).join(", ")}`;
    }
    return lines.join("\n");
}

/**
 * Synchronizes a CTD with the desired list of objects.
 *
 * @param {Object} params
 * @param {import("axios").AxiosInstance} params.http
 * @param {string} params.ctdName
 * @param {Object[]} params.desired objects which should exist after the sync
 * @param {Object} params.options
 * @param {Function} params.confirm async (plan) => boolean, asked before any change
 * @param {Object} params.log logger with info/warn/error
 * @returns {Promise<{plan, backup, result, aborted, dryRun}>}
 */
async function runSync({ http, ctdName, desired, options = {}, confirm, log }) {
    const {
        dryRun = false,
        showPlan = false,
        updateOnly = false,
        forceRecreate = false,
        matchBy,
        batchSize = 100,
        maxFailedBatches = 1,
        maxDelete,
        backup = true,
        backupDir,
    } = options;

    log.info(`Fetching Content Type Definition "${ctdName}"...`);
    const definition = await fetchDefinition(http, ctdName);

    log.info(`Fetching existing objects of "${ctdName}"...`);
    const existing = await fetchAllObjects(http, ctdName, {
        onPage: ({ page, totalPages, fetched }) => log.info(`Page ${page} of ${totalPages}, ${fetched} objects fetched`),
    });

    const plan = buildPlan(desired, existing, { updateOnly, forceRecreate, matchBy });
    if (matchBy) {
        log.info(`Objects matched by "${matchBy}"`);
    }
    log.info(`Plan for "${ctdName}" (${existing.length} objects in Flotiq, ${desired.length} in source):\n${formatPlan(plan, showPlan)}`);

    const deleteLimit = resolveDeleteLimit(maxDelete, existing.length);
    if (plan.toDelete.length > deleteLimit) {
        log.error(`Plan deletes ${plan.toDelete.length} objects, more than --maxDelete ${maxDelete} (${deleteLimit}). Nothing was changed.`);
        return { plan, backup: null, result: null, aborted: true, dryRun };
    }

    const hasChanges = plan.toDelete.length + plan.toUpdate.length + plan.toAppend.length > 0;

    let backupInfo = null;
    const backupWanted = dryRun ? Boolean(backupDir) : backup && hasChanges;

    if (dryRun && !backupWanted) {
        log.info("Dry run, nothing was changed.");
        return { plan, backup: null, result: null, aborted: false, dryRun };
    }

    if (!dryRun && !hasChanges) {
        log.info("Nothing to do, Flotiq is up to date.");
        return { plan, backup: null, result: null, aborted: false, dryRun };
    }

    if (!dryRun && !(await confirm(plan))) {
        log.warn("Aborted, nothing was changed.");
        return { plan, backup: null, result: null, aborted: true, dryRun };
    }

    if (backupWanted) {
        const directory = backupDir || defaultBackupDir(ctdName);
        log.info(`Writing backup of ${existing.length} objects to ${directory}...`);
        backupInfo = await writeBackup(directory, definition, existing);
        log.info(`Backup verified: ${backupInfo.count} objects in ${backupInfo.file}`);
    } else if (!dryRun) {
        log.warn("Backup disabled (--no-backup), changes cannot be restored with --restore.");
    }

    if (dryRun) {
        log.info("Dry run, nothing was changed.");
        return { plan, backup: backupInfo, result: null, aborted: false, dryRun };
    }

    const result = await executePlan(http, ctdName, plan, {
        batchSize,
        maxFailedBatches,
        onProgress: ({ step, batch, batches }) => log.info(`${step}: batch ${batch} of ${batches}`),
    });

    log.info(`Finished: ${result.deleted} deleted, ${result.updated} updated, ${result.appended} appended.`);
    if (result.errors.length > 0) {
        log.error(`${result.errors.length} batch(es) failed:`);
        for (const error of result.errors) {
            log.error(`${error.step} batch ${error.batch} (${error.ids.length} objects, first: ${error.ids[0]}): ${error.error}`);
        }
    }
    if (result.stopped) {
        log.error(
            `Stopped after ${result.errors.length} failed batch(es), ${result.notSent} objects were not sent. `
            + "Fix the problem and run the command again (use --maxFailedBatches 0 to send every batch regardless of errors)."
        );
    }
    if (backupInfo) {
        log.info(`To undo, run: flotiq csv-sync ${ctdName} --restore "${backupInfo.directory}"`);
    }

    return { plan, backup: backupInfo, result, aborted: false, dryRun };
}

export { runSync, fetchAllObjects, fetchDefinition, formatPlan };
