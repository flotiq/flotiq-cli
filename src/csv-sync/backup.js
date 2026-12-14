import fs from "fs/promises";
import path from "path";
import glob from "glob";
import { camelize } from "../util.js";

const DEFINITION_FILE = "ContentTypeDefinition.json";
const DEFINITION_SKIPPED_KEYS = ["id", "deletedAt", "createdAt", "updatedAt"];

function defaultBackupDir(ctdName, date = new Date()) {
    const stamp = date.toISOString().replace(/[:]/g, "").replace(/\..+$/, "");
    return `backup-${ctdName}-${stamp}`;
}

async function ensureEmptyDir(directory) {
    try {
        const files = await fs.readdir(directory);
        if (files.length > 0) {
            throw new Error(`Backup directory ${directory} exists and is not empty`);
        }
    } catch (e) {
        if (e.code !== "ENOENT") {
            throw e;
        }
    }
    await fs.mkdir(directory, { recursive: true });
}

/**
 * Writes a CTD and its objects in the same layout as `flotiq export`:
 *   <dir>/ContentType<Name>/ContentTypeDefinition.json
 *   <dir>/ContentType<Name>/contentObject<Name>.json (one JSON object per line)
 * and verifies that the written file contains every object.
 *
 * @returns {Promise<{directory: string, file: string, count: number}>}
 */
async function writeBackup(directory, definition, objects) {
    await ensureEmptyDir(directory);

    const ctdDir = path.join(directory, `ContentType${camelize(definition.name)}`);
    await fs.mkdir(ctdDir, { recursive: true });

    const definitionToPersist = Object.fromEntries(
        Object.entries(definition).filter(([key]) => !DEFINITION_SKIPPED_KEYS.includes(key))
    );
    await fs.writeFile(path.join(ctdDir, DEFINITION_FILE), JSON.stringify(definitionToPersist, null, 2));

    const file = path.join(ctdDir, `contentObject${camelize(definition.name)}.json`);
    const sorted = [...objects].sort((a, b) => (a.id < b.id ? -1 : 1));
    await fs.writeFile(file, sorted.map((object) => JSON.stringify(object)).join("\n"));

    const { objects: written } = await readObjectsFile(file);
    const writtenIds = new Set(written.map((object) => object.id));
    const missing = objects.filter((object) => !writtenIds.has(object.id));
    if (written.length !== objects.length || missing.length > 0) {
        throw new Error(
            `Backup verification failed: expected ${objects.length} objects in ${file}, found ${written.length}`
        );
    }

    return { directory, file, count: written.length };
}

async function readObjectsFile(file) {
    const content = await fs.readFile(file, "utf-8");
    const objects = content
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line, index) => {
            try {
                return JSON.parse(line);
            } catch (e) {
                throw new Error(`${file}: invalid JSON in line ${index + 1}: ${e.message}`);
            }
        });
    return { file, objects };
}

/**
 * Reads a backup made by csv-sync (or a `flotiq export` directory) for one CTD.
 * `directory` may point at the backup root or directly at the ContentType<Name> folder.
 */
async function readBackup(directory, ctdName) {
    const definitionFiles = glob.sync(`${directory}/**/${DEFINITION_FILE}`);
    if (definitionFiles.length === 0) {
        throw new Error(`No ${DEFINITION_FILE} found in ${directory}`);
    }

    const candidates = [];
    for (const definitionFile of definitionFiles) {
        const definition = JSON.parse(await fs.readFile(definitionFile, "utf-8"));
        candidates.push({ definitionFile, definition });
    }

    let selected;
    if (ctdName) {
        selected = candidates.find(({ definition }) => definition.name === ctdName);
        if (!selected) {
            throw new Error(
                `Backup ${directory} has no CTD "${ctdName}" (found: ${candidates.map(({ definition }) => definition.name).join(", ")})`
            );
        }
    } else if (candidates.length === 1) {
        [selected] = candidates;
    } else {
        throw new Error(
            `Backup ${directory} contains several CTDs (${candidates.map(({ definition }) => definition.name).join(", ")}), choose one with ctdName`
        );
    }

    const ctdDir = path.dirname(selected.definitionFile);
    const objectsFile = path.join(ctdDir, `contentObject${camelize(selected.definition.name)}.json`);
    let objects = [];
    try {
        ({ objects } = await readObjectsFile(objectsFile));
    } catch (e) {
        if (e.code !== "ENOENT") {
            throw e;
        }
    }

    return { definition: selected.definition, objects, file: objectsFile };
}

export { writeBackup, readBackup, defaultBackupDir };
