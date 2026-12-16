import inquirer from "inquirer";
import logger from "@flotiq/api/logger.js";
import config from "../configuration/config.js";
import { createHttpClient } from "./http.js";
import { loadObjectsFromBackup, loadObjectsFromCsv } from "./source.js";
import { runSync } from "./sync.js";

function resolveApiKey(argv) {
    return argv.flotiqApiKey || process.env.FLOTIQ_API_KEY || null;
}

function createConfirm(argv) {
    return async (plan) => {
        if (argv.yes) {
            return true;
        }
        if (!process.stdin.isTTY) {
            throw new Error("Not an interactive terminal: review the plan with --dryRun and run again with --yes");
        }
        const { confirmed } = await inquirer.prompt([{
            type: "confirm",
            name: "confirmed",
            default: false,
            message: `Delete ${plan.toDelete.length}, update ${plan.toUpdate.length} and append ${plan.toAppend.length} objects?`,
        }]);
        return confirmed;
    };
}

async function handler(argv) {
    try {
        await sync(argv);
    } catch (e) {
        logger.error(e.message);
        process.exitCode = 1;
    }
}

async function sync(argv) {
    if (argv.restore && argv.filePath && !argv.flotiqApiKey) {
        // `flotiq csv-sync <ctd> --restore <dir> <apiKey>`: there is no CSV file, so the second positional is the key
        argv = { ...argv, flotiqApiKey: argv.filePath, filePath: undefined };
    }
    const apiKey = resolveApiKey(argv);
    if (!apiKey) {
        throw new Error("Api key not found, pass it as an argument or set FLOTIQ_API_KEY");
    }
    if (!argv.restore && !argv.filePath) {
        throw new Error("Pass the CSV file path, or --restore <backupDir>");
    }
    if (argv.restore && argv.filePath) {
        throw new Error("Use either a CSV file or --restore, not both");
    }
    if (argv.matchBy !== undefined && (typeof argv.matchBy !== "string" || argv.matchBy.trim() === "")) {
        throw new Error("--matchBy needs a field name, e.g. --matchBy ExternalId");
    }
    if (argv.restore && argv.matchBy) {
        throw new Error("--matchBy cannot be used with --restore, a backup is restored by id");
    }
    if (!Number.isInteger(argv.maxFailedBatches) || argv.maxFailedBatches < 0) {
        throw new Error("--maxFailedBatches must be 0 or a positive integer");
    }
    if (argv.batchLimit !== undefined && (!Number.isInteger(argv.batchLimit) || argv.batchLimit < 1)) {
        throw new Error("--batchLimit must be a positive integer");
    }

    let ctdName = argv.ctdName;
    let desired;

    if (argv.restore) {
        const backup = await loadObjectsFromBackup({ backupDir: argv.restore, ctdName });
        ctdName = backup.ctdName;
        desired = backup.objects;
        logger.info(`Restoring "${ctdName}" from ${argv.restore} (${desired.length} objects)`);
    } else {
        if (!ctdName) {
            throw new Error("Pass the API name of the Content Type Definition");
        }
        desired = await loadObjectsFromCsv({
            filePath: argv.filePath,
            mappingPath: argv.mapping,
            delimiter: argv.delimiter,
            matchBy: argv.matchBy,
        });
        logger.info(`Loaded ${desired.length} objects from ${argv.filePath}`);
    }

    const http = createHttpClient(argv.flotiqApiUrl || config.apiUrl, apiKey);

    const { result, aborted } = await runSync({
        http,
        ctdName,
        desired,
        options: {
            dryRun: argv.dryRun,
            showPlan: argv.showPlan,
            updateOnly: argv.updateOnly,
            forceRecreate: argv.forceRecreate,
            matchBy: argv.matchBy,
            batchSize: argv.batchLimit,
            maxFailedBatches: argv.maxFailedBatches,
            maxDelete: argv.maxDelete,
            backup: argv.backup,
            backupDir: argv.backupDir,
        },
        confirm: createConfirm(argv),
        log: logger,
    });

    if (aborted || (result && result.errors.length > 0)) {
        process.exitCode = 1;
    }
}

const csvSyncCommand = {
    command: "csv-sync [ctdName] [filePath] [flotiqApiKey]",
    describe: "Synchronize Content Objects of a CTD with a CSV file (or restore them from a csv-sync backup)",
    builder: (yargs) => yargs
        .positional("ctdName", {
            describe: "API name of the Content Type Definition to synchronize",
            type: "string",
        })
        .positional("filePath", {
            describe: "CSV file with the desired state of the CTD",
            type: "string",
        })
        .positional("flotiqApiKey", {
            describe: "Flotiq API key (read only is enough for --dryRun), or FLOTIQ_API_KEY in .env",
            type: "string",
        })
        .option("mapping", {
            alias: ["m"],
            type: "string",
            describe: "JSON file mapping CSV columns to object fields; without it columns are copied 1:1 and an \"id\" column is required",
        })
        .option("delimiter", {
            alias: ["d"],
            type: "string",
            describe: "CSV delimiter (default: mapping's \"delimiter\" or \",\")",
        })
        .option("dryRun", {
            type: "boolean",
            default: false,
            describe: "Show the plan without changing anything",
        })
        .option("showPlan", {
            type: "boolean",
            default: false,
            describe: "List ids of objects to delete, update and append",
        })
        .option("updateOnly", {
            type: "boolean",
            default: false,
            describe: "Do not delete objects missing in the source",
        })
        .option("forceRecreate", {
            type: "boolean",
            default: false,
            describe: "Delete and create changed objects instead of updating them",
        })
        .option("matchBy", {
            type: "string",
            describe: "Match objects by this field instead of id (e.g. ExternalId); matched objects keep their ids, new ones get the id from the source or a new UUID",
        })
        .option("maxDelete", {
            type: "string",
            describe: "Abort when the plan deletes more objects than this number or percentage (e.g. 100 or 10%)",
        })
        .option("batchLimit", {
            alias: ["bl"],
            type: "number",
            default: 100,
            describe: "Number of objects sent per batch request",
        })
        .option("maxFailedBatches", {
            type: "number",
            default: 1,
            describe: "Stop after this many failed batch requests (0 = send every batch and report all errors)",
        })
        .option("backup", {
            type: "boolean",
            default: true,
            describe: "Save the current objects before any change (disable with --no-backup)",
        })
        .option("backupDir", {
            type: "string",
            describe: "Backup directory (default: ./backup-<ctd>-<date>); with --dryRun writes the backup anyway",
        })
        .option("restore", {
            type: "string",
            describe: "Restore the CTD from a backup directory made by csv-sync (or flotiq export)",
        })
        .option("yes", {
            alias: ["y"],
            type: "boolean",
            default: false,
            describe: "Do not ask for confirmation",
        })
        .option("flotiqApiUrl", {
            type: "string",
            describe: "Flotiq API URL (default: FLOTIQ_API_URL or https://api.flotiq.com)",
        }),
    handler,
};

export { csvSyncCommand, handler };

export default csvSyncCommand;
