function chunk(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

function describeError(response) {
    const data = response.data;
    if (data && typeof data === "object") {
        if (Array.isArray(data.errors) || (data.errors && typeof data.errors === "object")) {
            return JSON.stringify(data.errors).slice(0, 2000);
        }
        if (data.message) {
            return String(data.message);
        }
    }
    return `${response.status} ${response.statusText || ""}`.trim();
}

/**
 * Sends one batch and returns { ok, succeeded, failed, error }.
 * Never throws for HTTP errors: they are reported, the caller decides what to do.
 */
async function sendBatch(http, url, body, kind = "upsert") {
    let response;
    try {
        response = await http.post(url, body, { validateStatus: () => true });
    } catch (e) {
        return { ok: false, succeeded: 0, failed: body.length, error: e.message };
    }

    const ok = response.status >= 200 && response.status < 300;
    const data = response.data || {};

    if (kind === "delete") {
        const deleted = ok ? (data.deletedCount ?? body.length) : 0;
        return {
            ok: ok && deleted === body.length,
            succeeded: deleted,
            failed: body.length - deleted,
            error: ok ? (deleted === body.length ? null : `deleted ${deleted} of ${body.length}`) : describeError(response),
        };
    }

    const succeeded = data.batch_success_count ?? (ok ? body.length : 0);
    const failed = data.batch_error_count ?? (ok ? 0 : body.length - succeeded);
    return {
        ok: ok && failed === 0,
        succeeded,
        failed,
        error: ok && failed === 0 ? null : describeError(response),
    };
}

/**
 * Executes the plan: deletes, then updates, then appends.
 * Stops after `maxFailedBatches` failed batches (0 = never stop, collect every error).
 *
 * @param {import("axios").AxiosInstance} http axios instance with baseURL `<api>/api/v1` and auth header
 * @param {string} ctdName
 * @param {{toDelete: string[], toUpdate: Object[], toAppend: Object[]}} plan
 * @param {{batchSize?: number, maxFailedBatches?: number, onProgress?: Function}} options
 * @returns {Promise<{deleted: number, updated: number, appended: number, errors: Object[], stopped: boolean, notSent: number}>}
 */
async function executePlan(http, ctdName, plan, { batchSize = 100, maxFailedBatches = 1, onProgress = () => {} } = {}) {
    const ctd = encodeURIComponent(ctdName);
    const result = {
        deleted: 0,
        updated: 0,
        appended: 0,
        errors: [],
        stopped: false,
        notSent: 0,
    };

    const steps = [
        { name: "delete", kind: "delete", items: plan.toDelete, url: `/content/${ctd}/batch-delete`, counter: "deleted" },
        { name: "update", kind: "upsert", items: plan.toUpdate, url: `/content/${ctd}/batch?updateExisting=true`, counter: "updated" },
        { name: "append", kind: "upsert", items: plan.toAppend, url: `/content/${ctd}/batch?updateExisting=true`, counter: "appended" },
    ];
    const totalItems = steps.reduce((sum, step) => sum + step.items.length, 0);
    let sentItems = 0;

    for (const step of steps) {
        const batches = chunk(step.items, batchSize);
        for (const [index, batch] of batches.entries()) {
            const outcome = await sendBatch(http, step.url, batch, step.kind);
            sentItems += batch.length;
            result[step.counter] += outcome.succeeded;
            if (!outcome.ok) {
                result.errors.push({
                    step: step.name,
                    batch: index + 1,
                    ids: batch.map((item) => (typeof item === "string" ? item : item.id)),
                    error: outcome.error,
                });
            }
            onProgress({ step: step.name, batch: index + 1, batches: batches.length, total: result[step.counter] });

            if (maxFailedBatches > 0 && result.errors.length >= maxFailedBatches) {
                result.stopped = true;
                result.notSent = totalItems - sentItems;
                return result;
            }
        }
    }

    return result;
}

export { executePlan, sendBatch };
