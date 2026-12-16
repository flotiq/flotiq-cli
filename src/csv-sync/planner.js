import { randomUUID } from "crypto";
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
 * Returns the value objects are matched by: `id`, or the `matchBy` field.
 */
function matchKey(object, matchBy) {
    const value = matchBy ? object[matchBy] : object.id;
    if (value === undefined || value === null) {
        return null;
    }
    const key = String(value).trim();
    return key === "" ? null : key;
}

/**
 * Builds the sync plan.
 *
 * Objects are matched by `id`, or by the `matchBy` field when given. With `matchBy` a matched object
 * keeps the id it has in Flotiq, and a new object gets the id from the source or a new UUID.
 *
 * @param {Array<Object>} desired objects which should exist after the sync (each with an id, or a `matchBy` value)
 * @param {Array<Object>} existing objects currently stored in Flotiq
 * @param {Object} options
 * @param {boolean} options.updateOnly do not delete objects missing in `desired`
 * @param {boolean} options.forceRecreate delete and create changed objects instead of updating them
 * @param {string} [options.matchBy] field used to match objects instead of `id`
 * @returns {{toDelete: string[], toUpdate: Object[], toAppend: Object[], unchanged: string[]}}
 */
function buildPlan(desired, existing, { updateOnly = false, forceRecreate = false, matchBy } = {}) {
    const desiredByKey = new Map(desired.map((object) => [matchKey(object, matchBy), object]));
    const matchedKeys = new Set();

    if (matchBy) {
        const seen = new Map();
        const duplicates = [];
        for (const remote of existing) {
            const key = matchKey(remote, matchBy);
            if (key === null) {
                continue;
            }
            if (seen.has(key)) {
                duplicates.push(`"${key}" (${seen.get(key)}, ${remote.id})`);
            } else {
                seen.set(key, remote.id);
            }
        }
        if (duplicates.length > 0) {
            const shown = duplicates.slice(0, 20).join(", ");
            const more = duplicates.length > 20 ? ` and ${duplicates.length - 20} more` : "";
            throw new Error(
                `${duplicates.length} object(s) in Flotiq share a "${matchBy}" value, cannot match them: ${shown}${more}`
            );
        }
    }

    const plan = { toDelete: [], toUpdate: [], toAppend: [], unchanged: [] };

    for (const remote of existing) {
        const key = matchKey(remote, matchBy);
        const source = key === null ? undefined : desiredByKey.get(key);

        if (!source) {
            if (!updateOnly) {
                plan.toDelete.push(remote.id);
            }
            continue;
        }

        matchedKeys.add(key);
        const wanted = matchBy ? { ...source, id: remote.id } : source;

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
        if (!matchedKeys.has(matchKey(object, matchBy))) {
            plan.toAppend.push(matchBy && !object.id ? { ...object, id: randomUUID() } : object);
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

export { buildPlan, matchKey, objectsEqual, stripMetadata, resolveDeleteLimit };
