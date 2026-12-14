import { readCsv } from "./csv.js";
import { createMapper, findMissingColumns, loadMapping } from "./mapping.js";
import { readBackup } from "./backup.js";
import { stripMetadata } from "./planner.js";

const MAX_REPORTED_ERRORS = 20;

function identityMapping(headers) {
    return { fields: Object.fromEntries(headers.map((header) => [header, header])) };
}

function throwCollected(title, errors) {
    const shown = errors.slice(0, MAX_REPORTED_ERRORS);
    const more = errors.length > shown.length ? `\n ... and ${errors.length - shown.length} more` : "";
    throw new Error(`${title}:\n - ${shown.join("\n - ")}${more}`);
}

/**
 * Reads the CSV file and maps every row to a Flotiq object.
 * Every problem (missing columns, bad values, missing or duplicated ids) is collected
 * and reported at once, before anything is sent to Flotiq.
 */
async function loadObjectsFromCsv({ filePath, mappingPath, delimiter }) {
    const mapping = mappingPath ? await loadMapping(mappingPath) : null;
    const { headers, rows } = await readCsv(filePath, delimiter || mapping?.delimiter || ",");
    const effectiveMapping = mapping || identityMapping(headers);

    const missingColumns = findMissingColumns(effectiveMapping, headers);
    if (missingColumns.length > 0) {
        throw new Error(
            `CSV file ${filePath} has no columns required by the mapping: ${missingColumns.join(", ")}`
            + ` (found: ${headers.join(", ")})`
        );
    }

    const mapRow = createMapper(effectiveMapping);
    const errors = [];
    const objects = [];
    const lineById = new Map();

    for (const row of rows) {
        let object;
        try {
            object = mapRow(row);
        } catch (e) {
            errors.push(`line ${row.__line}: ${e.message}`);
            continue;
        }

        if (typeof object.id !== "string" || object.id.trim() === "") {
            errors.push(`line ${row.__line}: object has no "id"`);
            continue;
        }
        if (lineById.has(object.id)) {
            errors.push(`line ${row.__line}: duplicated id "${object.id}" (first seen in line ${lineById.get(object.id)})`);
            continue;
        }

        lineById.set(object.id, row.__line);
        objects.push(object);
    }

    if (errors.length > 0) {
        throwCollected(`CSV file ${filePath} has ${errors.length} invalid row(s), nothing was changed`, errors);
    }

    return objects;
}

/**
 * Reads objects from a backup directory, without Flotiq metadata.
 */
async function loadObjectsFromBackup({ backupDir, ctdName }) {
    const { definition, objects } = await readBackup(backupDir, ctdName);
    return { ctdName: definition.name, objects: objects.map(stripMetadata) };
}

export { loadObjectsFromCsv, loadObjectsFromBackup };
