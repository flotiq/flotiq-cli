import fs from "fs/promises";
import { parse } from "csv-parse/sync";

/**
 * Reads a CSV file into { headers, rows }. Rows are objects keyed by header;
 * each row also gets a non-enumerable __line with its line number in the file.
 */
async function readCsv(filePath, delimiter = ",") {
    let content;
    try {
        content = await fs.readFile(filePath, "utf-8");
    } catch (e) {
        throw new Error(`Cannot read CSV file ${filePath}: ${e.message}`);
    }

    let records;
    try {
        records = parse(content, {
            delimiter,
            bom: true,
            columns: false,
            skip_empty_lines: true,
            info: true,
        });
    } catch (e) {
        throw new Error(`Cannot parse CSV file ${filePath}: ${e.message}`);
    }

    if (records.length === 0) {
        throw new Error(`CSV file ${filePath} is empty`);
    }

    const headers = records[0].record.map((header) => header.trim());
    const duplicatedHeaders = headers.filter((header, index) => headers.indexOf(header) !== index);
    if (duplicatedHeaders.length > 0) {
        throw new Error(`CSV header has duplicated columns: ${[...new Set(duplicatedHeaders)].join(", ")}`);
    }

    const rows = records.slice(1).map(({ record, info }) => {
        const row = Object.fromEntries(headers.map((header, index) => [header, record[index] ?? ""]));
        Object.defineProperty(row, "__line", { value: info.lines, enumerable: false });
        return row;
    });

    return { headers, rows };
}

export { readCsv };
