import fs from "fs/promises";
import path from "path";
import { pathToFileURL } from "url";

const FIELD_TYPES = ["string", "trim", "number", "boolean", "list", "geo", "object", "array", "js"];
const DEFAULT_TRUE_VALUES = ["1", "true", "yes"];
const VALUE_PLACEHOLDER = "$value";

class RowMappingError extends Error {
    constructor(message, field) {
        super(field ? `${field}: ${message}` : message);
        this.name = "RowMappingError";
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEmpty(value) {
    return value === undefined
        || value === null
        || (typeof value === "string" && value.trim() === "")
        || (Array.isArray(value) && value.length === 0);
}

/**
 * Turns the short forms of a field spec into the full object form:
 *  "Column"           -> { from: "Column", type: "string" }
 *  { const: x }       -> stays as is
 *  { from: "Column" } -> { from: "Column", type: "string" }
 */
function normalizeSpec(spec) {
    if (typeof spec === "string") {
        return { type: "string", from: spec };
    }
    if (!isPlainObject(spec)) {
        return spec;
    }
    if ("const" in spec || spec.type) {
        return spec;
    }
    return { ...spec, type: "string" };
}

/**
 * Checks the mapping structure and collects every CSV column it reads.
 * Throws an Error listing all problems found.
 */
function validateMapping(mapping) {
    const errors = [];
    const columns = new Set();

    if (!isPlainObject(mapping)) {
        throw new Error("Mapping must be a JSON object");
    }
    if (!isPlainObject(mapping.fields) || Object.keys(mapping.fields).length === 0) {
        errors.push("\"fields\" must be a non-empty object");
    }
    if (mapping.delimiter !== undefined && (typeof mapping.delimiter !== "string" || mapping.delimiter.length === 0)) {
        errors.push("\"delimiter\" must be a non-empty string");
    }

    const requireColumn = (where, column) => {
        if (typeof column !== "string" || column === "") {
            errors.push(`${where}: column name must be a non-empty string`);
            return;
        }
        columns.add(column);
    };

    const checkSpec = (where, rawSpec) => {
        const spec = normalizeSpec(rawSpec);

        if (!isPlainObject(spec)) {
            errors.push(`${where}: field spec must be a column name or an object`);
            return;
        }

        if (spec.skipIfEmpty !== undefined) {
            const skipColumns = Array.isArray(spec.skipIfEmpty) ? spec.skipIfEmpty : [spec.skipIfEmpty];
            skipColumns.forEach((column) => requireColumn(`${where}.skipIfEmpty`, column));
        }

        if ("const" in spec) {
            return;
        }

        if (!FIELD_TYPES.includes(spec.type)) {
            errors.push(`${where}: unknown type "${spec.type}" (allowed: ${FIELD_TYPES.join(", ")}, or "const")`);
            return;
        }

        switch (spec.type) {
            case "string":
            case "trim":
            case "number":
                requireColumn(where, spec.from);
                break;
            case "boolean":
                requireColumn(where, spec.from);
                if (spec.trueValues !== undefined && !Array.isArray(spec.trueValues)) {
                    errors.push(`${where}: "trueValues" must be an array`);
                }
                break;
            case "list":
                requireColumn(where, spec.from);
                if (spec.separator !== undefined && (typeof spec.separator !== "string" || spec.separator === "")) {
                    errors.push(`${where}: "separator" must be a non-empty string`);
                }
                break;
            case "geo":
                requireColumn(`${where}.lat`, spec.lat);
                requireColumn(`${where}.lon`, spec.lon);
                break;
            case "object":
                if (!isPlainObject(spec.fields)) {
                    errors.push(`${where}: "fields" must be an object`);
                    break;
                }
                Object.entries(spec.fields).forEach(([key, child]) => checkSpec(`${where}.${key}`, child));
                break;
            case "array":
                if (!Array.isArray(spec.items)) {
                    errors.push(`${where}: "items" must be an array`);
                    break;
                }
                spec.items.forEach((child, index) => checkSpec(`${where}[${index}]`, child));
                break;
            case "js":
                if (typeof spec.module !== "string" || spec.module === "") {
                    errors.push(`${where}: "module" must be a path to a JS file`);
                }
                if (spec.columns !== undefined) {
                    if (!Array.isArray(spec.columns)) {
                        errors.push(`${where}: "columns" must be an array`);
                    } else {
                        spec.columns.forEach((column) => requireColumn(`${where}.columns`, column));
                    }
                }
                break;
        }
    };

    if (isPlainObject(mapping.fields)) {
        Object.entries(mapping.fields).forEach(([key, spec]) => checkSpec(key, spec));
    }

    if (errors.length > 0) {
        throw new Error(`Invalid mapping:\n - ${errors.join("\n - ")}`);
    }

    return { columns: [...columns] };
}

/**
 * Loads a mapping JSON file and imports the JS modules it references
 * (paths are resolved relative to the mapping file).
 */
async function loadMapping(mappingPath) {
    const absolutePath = path.resolve(mappingPath);
    let mapping;
    try {
        mapping = JSON.parse(await fs.readFile(absolutePath, "utf-8"));
    } catch (e) {
        throw new Error(`Cannot read mapping file ${mappingPath}: ${e.message}`);
    }

    validateMapping(mapping);

    const functions = {};
    const baseDir = path.dirname(absolutePath);

    const collect = async (where, rawSpec) => {
        const spec = normalizeSpec(rawSpec);
        if (!isPlainObject(spec)) {
            return;
        }
        if (spec.type === "js") {
            const modulePath = path.resolve(baseDir, spec.module);
            const exportName = spec.export || "default";
            const key = `${modulePath}#${exportName}`;
            if (!functions[key]) {
                let module;
                try {
                    module = await import(pathToFileURL(modulePath).href);
                } catch (e) {
                    const hint = /Unexpected token 'export'|Cannot use import statement/.test(e.message)
                        ? " (use the .mjs extension for ES modules)"
                        : "";
                    throw new Error(`${where}: cannot import ${spec.module}: ${e.message}${hint}`);
                }
                if (typeof module[exportName] !== "function") {
                    throw new Error(`${where}: ${spec.module} has no exported function "${exportName}"`);
                }
                functions[key] = module[exportName];
            }
        }
        if (spec.type === "object" && isPlainObject(spec.fields)) {
            for (const [key, child] of Object.entries(spec.fields)) {
                await collect(`${where}.${key}`, child);
            }
        }
        if (spec.type === "array" && Array.isArray(spec.items)) {
            for (const [index, child] of spec.items.entries()) {
                await collect(`${where}[${index}]`, child);
            }
        }
    };

    for (const [key, spec] of Object.entries(mapping.fields)) {
        await collect(key, spec);
    }

    return { ...mapping, baseDir, functions };
}

/**
 * Returns the columns the mapping reads that are missing in the CSV header.
 */
function findMissingColumns(mapping, headers) {
    const { columns } = validateMapping(mapping);
    return columns.filter((column) => !headers.includes(column));
}

function fillTemplate(template, value) {
    if (template === VALUE_PLACEHOLDER) {
        return value;
    }
    if (Array.isArray(template)) {
        return template.map((item) => fillTemplate(item, value));
    }
    if (isPlainObject(template)) {
        return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, fillTemplate(item, value)]));
    }
    return template;
}

function parseNumber(raw, field) {
    if (typeof raw !== "string" || raw.trim() === "") {
        throw new RowMappingError(`expected a number, got empty value`, field);
    }
    const value = Number(raw.trim());
    if (!Number.isFinite(value)) {
        throw new RowMappingError(`expected a number, got "${raw}"`, field);
    }
    return value;
}

function createMapper(mapping) {
    const functions = mapping.functions || {};
    const baseDir = mapping.baseDir || process.cwd();

    const mapSpec = (rawSpec, row, field) => {
        const spec = normalizeSpec(rawSpec);

        if (spec.skipIfEmpty !== undefined) {
            const skipColumns = Array.isArray(spec.skipIfEmpty) ? spec.skipIfEmpty : [spec.skipIfEmpty];
            if (skipColumns.every((column) => isEmpty(row[column]))) {
                return undefined;
            }
        }

        if ("const" in spec) {
            return structuredClone(spec.const);
        }

        switch (spec.type) {
            case "string":
                return row[spec.from];
            case "trim":
                return row[spec.from].trim();
            case "number":
                return parseNumber(row[spec.from], field);
            case "boolean": {
                const trueValues = spec.trueValues || DEFAULT_TRUE_VALUES;
                return trueValues.includes(row[spec.from].trim());
            }
            case "list": {
                const raw = row[spec.from];
                if (raw.trim() === "") {
                    return [];
                }
                const separator = spec.separator || ",";
                let items = raw.split(separator);
                if (spec.trimItems) {
                    items = items.map((item) => item.trim());
                }
                const template = spec.item === undefined ? VALUE_PLACEHOLDER : spec.item;
                return items.map((item) => fillTemplate(template, item));
            }
            case "geo":
                return {
                    lat: parseNumber(row[spec.lat], `${field}.lat`),
                    lon: parseNumber(row[spec.lon], `${field}.lon`),
                };
            case "object":
                return mapFields(spec.fields, row, field);
            case "array":
                return spec.items
                    .map((child, index) => mapSpec(child, row, `${field}[${index}]`))
                    .filter((value) => value !== undefined && value !== null);
            case "js": {
                const key = `${path.resolve(baseDir, spec.module)}#${spec.export || "default"}`;
                const fn = functions[key];
                if (!fn) {
                    throw new RowMappingError(`JS function ${key} was not loaded`, field);
                }
                try {
                    return fn(row, spec.options || {});
                } catch (e) {
                    throw new RowMappingError(e.message, field);
                }
            }
            default:
                throw new RowMappingError(`unknown type "${spec.type}"`, field);
        }
    };

    const mapFields = (fields, row, prefix) => {
        const result = {};
        for (const [key, rawSpec] of Object.entries(fields)) {
            const field = prefix ? `${prefix}.${key}` : key;
            const value = mapSpec(rawSpec, row, field);
            const spec = normalizeSpec(rawSpec);
            if (value === undefined) {
                continue;
            }
            if (spec.omitEmpty && isEmpty(value)) {
                continue;
            }
            result[key] = value;
        }
        return result;
    };

    return (row) => mapFields(mapping.fields, row, "");
}

export { loadMapping, validateMapping, findMissingColumns, createMapper, RowMappingError };
