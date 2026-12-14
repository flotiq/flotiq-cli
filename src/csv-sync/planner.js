import { isDeepStrictEqual } from "util";

/**
 * Removes Flotiq metadata which is not part of the object data.
 */
function stripMetadata(object) {
    // eslint-disable-next-line no-unused-vars
    const { internal, ...data } = object;
    return data;
}

function sortKeys(value) {
    if (Array.isArray(value)) {
        return value.map(sortKeys);
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
    }
    return value;
}

/**
 * Compares two objects ignoring key order (array order matters).
 */
function objectsEqual(a, b) {
    return isDeepStrictEqual(sortKeys(a), sortKeys(b));
}

/**
 * Builds the sync plan.
 *
 * @param {Array<Object>} desired objects which should exist after the sync (each with an id)
 * @param {Array<Object>} existing objects currently stored in Flotiq
 * @param {Object} options
 * @param {boolean} options.updateOnly do not delete objects missing in `desired`
 * @param {boolean} options.forceRecreate delete and create changed objects instead of updating them
 * @returns {{toDelete: string[], toUpdate: Object[], toAppend: Object[], unchanged: string[]}}
 */
function buildPlan(desired, existing, { updateOnly = false, forceRecreate = false } = {}) {
    const desiredById = new Map(desired.map((object) => [object.id, object]));
    const existingIds = new Set();

    const plan = { toDelete: [], toUpdate: [], toAppend: [], unchanged: [] };

    for (const remote of existing) {
        existingIds.add(remote.id);
        const wanted = desiredById.get(remote.id);

        if (!wanted) {
            if (!updateOnly) {
                plan.toDelete.push(remote.id);
            }
            continue;
        }

        if (objectsEqual(stripMetadata(remote), wanted)) {
            plan.unchanged.push(remote.id);
        } else if (forceRecreate) {
            plan.toDelete.push(remote.id);
            plan.toAppend.push(wanted);
        } else {
            plan.toUpdate.push(wanted);
        }
    }

    for (const object of desired) {
        if (!existingIds.has(object.id)) {
            plan.toAppend.push(object);
        }
    }

    return plan;
}

/**
 * Parses --maxDelete ("100" or "10%") into an absolute limit for the given number of existing objects.
 */
function resolveDeleteLimit(maxDelete, existingCount) {
    if (maxDelete === undefined || maxDelete === null || maxDelete === "") {
        return Infinity;
    }
    const raw = String(maxDelete).trim();
    const match = raw.match(/^(\d+(?:\.\d+)?)(%?)$/);
    if (!match) {
        throw new Error(`Invalid --maxDelete value "${maxDelete}", use a number (e.g. 100) or a percentage (e.g. 10%)`);
    }
    const value = Number(match[1]);
    return match[2] === "%" ? Math.floor((value / 100) * existingCount) : value;
}

export { buildPlan, objectsEqual, stripMetadata, resolveDeleteLimit };
