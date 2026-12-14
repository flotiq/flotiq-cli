#!/usr/bin/env node

import fs from "fs/promises";
import globModule from "glob";
import path from "path";
import traverse from "traverse";
import { fileURLToPath } from "url";
import { promisify } from "util";
import config from "../configuration/config.js";
import { getFlotiqApi } from "@flotiq/api";
import logger from "@flotiq/api/logger.js";
import { mediaImporter } from "../media.js";
import { readCTDs, shouldUpdate } from "../util.js";

const glob = promisify(globModule);
const __filename = fileURLToPath(import.meta.url);

const WEBHOOKS_MESSAGE_403 = 'It looks like the api key does not have access to webhooks, it continues without deactivating webhooks';

/**
 * Relation values are stripped from objects in pass 3 and only restored in pass 4,
 * so a relation field that stays required makes pass 3 fail validation.
 * Drops relation (datasource) fields from `required`, also inside list fields;
 * the original definitions, restored in pass 5, bring `required` back.
 */
function dropRequiredRelations(schemaNode, propertiesConfig) {
    if (!schemaNode || !propertiesConfig) {
        return false;
    }

    let changed = false;
    const properties = schemaNode.allOf?.[1]?.properties ?? schemaNode.properties ?? {};
    const requiredHolders = [schemaNode, schemaNode.allOf?.[1]]
        .filter(holder => Array.isArray(holder?.required));

    for (const [name, config] of Object.entries(propertiesConfig)) {
        if (config?.inputType === 'datasource') {
            for (const holder of requiredHolders) {
                if (holder.required.includes(name)) {
                    holder.required = holder.required.filter(field => field !== name);
                    changed = true;
                }
            }
        }

        if (config?.items?.propertiesConfig && properties[name]?.items) {
            changed = dropRequiredRelations(properties[name].items, config.items.propertiesConfig) || changed;
        }
    }

    return changed;
}

function hasRelationshipConstraints(contentTypeDefinition) {
    const droppedRequired = dropRequiredRelations(
        contentTypeDefinition.schemaDefinition,
        contentTypeDefinition.metaDefinition?.propertiesConfig
    );

    return traverse(contentTypeDefinition)
        .reduce(function (haveConstraints, node) {
            if (this.key === 'minItems') {
                if (node > 0) {
                    haveConstraints = true;
                    this.update(0)
                }
            }

            if (this.key === 'relationContenttype') {
                if (node !== '') {
                    this.update('');
                    haveConstraints = true;
                }
            }

            return haveConstraints;
        }, droppedRequired);
}

async function restoreDefinitions(remoteContentTypeDefinitions, brokenConstraints, flotiqApi, pass = '5') {
    logger.info(`Pass ${pass} – restore relationships in definitions`)

    for (const contentTypeDefinition of traverse.clone(remoteContentTypeDefinitions)) {
        if (contentTypeDefinition.internal) {
            continue;
        }

        if (brokenConstraints.includes(contentTypeDefinition.name)) {
            logger.info(`Updating ${contentTypeDefinition.name}`)

            try {
                await flotiqApi.updateContentTypeDefinition(contentTypeDefinition.name, contentTypeDefinition);
            } catch (e) {
                contentTypeDefinition.featuredImage = [];
                await flotiqApi.updateContentTypeDefinition(contentTypeDefinition.name, contentTypeDefinition);
            }
        }
    }
}

function fixRelationsInCTDs(remoteContentTypeDefinitions, CTDs) {
    return remoteContentTypeDefinitions.map(rCTD => {
        const newCTD = CTDs.find(ctd => ctd.name === rCTD.name);
        if (newCTD) {
            newCTD.featuredImage = [];
            return newCTD;
        }
        return rCTD;
    });
}

async function importer(
    directory,
    flotiqApi,
    skipDefinitions,
    skipContent,
    updateDefinitions,
    disableWebhooks,
    fixDefinitions,
    ctd,
    skipCtd
)
{
    const stats = {
        importedCtdCount: 0,
        importedContentObjectsCount: 0,
    };

    if (fixDefinitions) {
        updateDefinitions = true;
        skipContent = true;
        if (ctd || skipCtd) {
            throw new Error(`Cannot use --ctd or --skip-ctd with --fix-definitions`);
        }
    }

    let existingWebhooks = [];
    if (disableWebhooks) {
        try {
            let existingWebhooks = await flotiqApi.fetchContentObjects('_webhooks');
            logger.info(`Pass 1a - disable webhooks`);
            await flotiqApi.patchContentObjectBatch('_webhooks', existingWebhooks.map(webhook => ({
                id: webhook.id,
                enabled: false
            })));
        } catch (e) {
            logger.warn(WEBHOOKS_MESSAGE_403);
        }
    }

    let CTDs = await readCTDs(directory);

    if (ctd) {
        const flatCtds = (Array.isArray(ctd) ? ctd : [ctd])
            .map(a => a.split(','))
            .flat()
            .filter(c => !!c);

        CTDs = flatCtds
            .map(ctdName => {
                const ctd = CTDs.filter(c => c.name === ctdName).pop();
                if (ctd === undefined) {
                    throw new Error(`Invalid ctd "${ctd}"`)
                }
                return ctd;
            });
    }

    if (skipCtd) {
        const flatCtdsToSkip = (Array.isArray(skipCtd) ? skipCtd : [skipCtd])
            .map(c => c.split(','))
            .flat()
            .filter(c => !!c);

        flatCtdsToSkip.forEach(ctd => {
            if (!CTDs.map(d => d.name).includes(ctd)) {
                throw new Error(`Invalid ctd "${ctd}"`)
            }
        });

        CTDs = CTDs.filter(def => !flatCtdsToSkip.includes(def.name));
    }

    if (
        !(skipDefinitions || updateDefinitions) &&
        !(await flotiqApi.checkIfClear(CTDs))
    ) {
        process.exit(1);
    }
    let featuredImages = [];

    const brokenConstraints = [];
    if (skipDefinitions) {
        logger.info('Pass 1 – import content type definitions [skipped]')
    } else {
        logger.info('Pass 1 – import content type definitions')

        for (const contentTypeDefinition of traverse.clone(CTDs)) {
            if (contentTypeDefinition.internal) {
                logger.info(`Not importing internal CTD ${contentTypeDefinition.name}`);
                continue;
            }
            const remoteCtd = await flotiqApi.fetchContentTypeDefinition(contentTypeDefinition.name)
            if (remoteCtd?.id && !updateDefinitions) {
                throw new Error(`CTD exists and we are not updating`)
            }

            featuredImages.push(
                {
                    "ctdName": contentTypeDefinition.name,
                    "featuredImage": contentTypeDefinition.featuredImage
                }
            );
            contentTypeDefinition.featuredImage = [];
            let haveRelationshipConstraints = hasRelationshipConstraints(contentTypeDefinition);
            if (haveRelationshipConstraints) {
                brokenConstraints.push(contentTypeDefinition.name);
            }
            const response = await flotiqApi.createOrUpdate(remoteCtd, contentTypeDefinition);

            if (response.ok) {
                stats.importedCtdCount += 1;
                logger.info(
                    `${remoteCtd ? 'Updated' : 'Persisted'} contentTypeDefinition
                     ${contentTypeDefinition.name} ${(await response.json()).id}`
                );
            } else {
                let responseJson = await response.json();
                let errorMessage = `${response.statusText}: ${JSON.stringify(responseJson)}`;
                logger.error(errorMessage);
                throw new Error(errorMessage);
            }
        }
    }
    let remoteContentTypeDefinitions;

    const objectsToPublish = [];

    if (skipContent) {
        if(brokenConstraints.length) {
            remoteContentTypeDefinitions = await flotiqApi.fetchContentTypeDefs();
            remoteContentTypeDefinitions = fixRelationsInCTDs(remoteContentTypeDefinitions, CTDs)
            await restoreDefinitions(remoteContentTypeDefinitions, brokenConstraints, flotiqApi, '2');
        }
        logger.info('All done')
        return [featuredImages, CTDs, objectsToPublish, stats];
    }

    logger.info('Pass 2 – break relationships in content type definitions');

    if(!remoteContentTypeDefinitions) {
        remoteContentTypeDefinitions = await flotiqApi.fetchContentTypeDefs();
        remoteContentTypeDefinitions = fixRelationsInCTDs(remoteContentTypeDefinitions, CTDs)
    }

    /**
     * We need to clone this right now because we will be restoring them at the end.
     */
    for (const contentTypeDefinition of traverse.clone(remoteContentTypeDefinitions)) {
        if (contentTypeDefinition.internal) {
            continue;
        }

        let haveRelationshipConstraints = hasRelationshipConstraints(contentTypeDefinition);

        if (haveRelationshipConstraints) {
            logger.info(`Breaking constraints for contentType ${contentTypeDefinition.name}`);
            await flotiqApi.updateContentTypeDefinition(contentTypeDefinition.name, contentTypeDefinition);
            brokenConstraints.push(contentTypeDefinition.name);
        } else {
            logger.info(`No constraints to break for contentType ${contentTypeDefinition.name}`);
        }
    }


    const ContentObjectFiles = await glob(
        `${directory}/**/contentObject*.json`
    )

    const ContentObjects = await (
        await Promise.all(
            ContentObjectFiles.map(async fn => {
                const contentObjects = await fs
                    .readFile(fn, 'utf-8')
                    .then(f => f.split('\n'))
                    .then(f => f.filter(el => el !== ''))
                    .then(f => f.map(JSON.parse))
                    .then(f => f.flat())
                    .catch(e => {
                        logger.error(`Error processing ${fn}`);
                        throw e;
                    })

                const contentTypeDefinition = JSON.parse(
                    await fs.readFile(
                        path.join(path.dirname(fn), 'ContentTypeDefinition.json'),
                        'utf-8'
                    )
                )
                return {fn, contentObjects, contentTypeDefinition}
            })
        )
    ).reduce((acc, curr) => {
        acc[curr.contentTypeDefinition.name] = [
            ...(acc[curr.contentTypeDefinition.name] || []),
            ...curr.contentObjects
        ]
        return acc
    }, {});
    if (skipContent) {
        logger.info('Pass 3 – import content objects without relationship data [skipped]')
    } else {
        logger.info('Pass 3 – import content objects without relationship data')

        for (const contentTypeDefinition of CTDs) {
            if (ContentObjects[contentTypeDefinition.name] === undefined) {
                continue;
            }

            if (contentTypeDefinition.name === '_webhooks') {
                continue;
            }

            const objectsToPersist = traverse(traverse.clone(ContentObjects[contentTypeDefinition.name]))
                .forEach(function (node) {
                    if (node && Array.isArray(node)) {
                        this.update(node.filter(val => !(val && val.type === 'internal')))
                    }
                });
            if (!contentTypeDefinition.internal) {
                objectsToPublish.push(...objectsToPersist.filter((obj) => obj.internal?.status === 'public'));
            }

            logger.info(
                `Persisting ${contentTypeDefinition.name}
                 without relationships (${ContentObjects[contentTypeDefinition.name].length} items)`
            );

            await flotiqApi
                .persistContentObjectBatch(
                    contentTypeDefinition.name,
                    objectsToPersist
                );
        }

        logger.info('Pass 4 – import content objects with relationship data')

        for (const contentTypeDefinition of traverse.clone(CTDs)) {
            if (ContentObjects[contentTypeDefinition.name] === undefined) {
                continue;
            }

            if (contentTypeDefinition.name === '_webhooks') {
                continue;
            }

            logger.info(
                `Persisting ${contentTypeDefinition.name}
                 with relationships
                  (${ContentObjects[contentTypeDefinition.name].length} items)`
            );
            await flotiqApi
                .persistContentObjectBatch(
                    contentTypeDefinition.name,
                    ContentObjects[contentTypeDefinition.name]
                );
            stats.importedContentObjectsCount += ContentObjects[contentTypeDefinition.name].length;
        }

        logger.info('Pass 4a – import internals')

        for (const contentTypeDefinition of traverse.clone(CTDs)) {
            if (!contentTypeDefinition.internal) {
                continue;
            }

            if (ContentObjects[contentTypeDefinition.name] === undefined) {
                continue;
            }

            switch (contentTypeDefinition.name) {
                case '_media':
                case '_plugin_settings':
                    logger.info(`Persisting ${
                        contentTypeDefinition.name
                    } (${
                        ContentObjects[contentTypeDefinition.name].length
                    } items)`);

                    await flotiqApi
                        .persistContentObjectBatch(
                            contentTypeDefinition.name,
                            ContentObjects[contentTypeDefinition.name]
                        );
                    stats.importedContentObjectsCount += ContentObjects[contentTypeDefinition.name].length;
                    if (contentTypeDefinition.name === '_media') {
                        logger.warn(`Media content objects were uploaded into the database, but files were not.`)
                        logger.warn(`Remember to ensure that media files are present at the target location.`)
                    }
                    break;
                default:
                    logger.info(`Skipping ${contentTypeDefinition.name} (${ContentObjects[contentTypeDefinition.name].length} items)`);
                    break;
            }
        }
    }

    await restoreDefinitions(remoteContentTypeDefinitions, brokenConstraints, flotiqApi);

    if (disableWebhooks && existingWebhooks.length > 0) {
        // We should restore our webhooks even if we're importing webhooks,
        // so any webhooks not imported are restored correctly.
        logger.info('Pass 5a - Restoring webhooks');
        try {
            await flotiqApi
                .persistContentObjectBatch(
                    '_webhooks',
                    existingWebhooks
                );
        } catch (e) {
            logger.warn(WEBHOOKS_MESSAGE_403);
        }
    }

    if (CTDs.map(c => c.name).includes('_webhooks')) {
        logger.info('Pass 5a - Importing webhooks')
        for (const contentTypeDefinition of traverse.clone(CTDs)) {
            if (!contentTypeDefinition.internal) {
                continue;
            }

            if (ContentObjects[contentTypeDefinition.name] === undefined) {
                continue;
            }

            if (contentTypeDefinition.name === '_webhooks') {
                logger.info(
                    `Persisting ${contentTypeDefinition.name}
                     (${ContentObjects[contentTypeDefinition.name].length} items)`
                );
                if (disableWebhooks) {
                    ContentObjects[contentTypeDefinition.name].map(webhook => {
                        webhook.enabled = false;
                    });
                }
                await flotiqApi
                    .persistContentObjectBatch(
                        contentTypeDefinition.name,
                        ContentObjects[contentTypeDefinition.name]
                    );
                stats.importedContentObjectsCount += ContentObjects[contentTypeDefinition.name].length;
            }
        }
    }

    return [featuredImages, CTDs, objectsToPublish, stats];
}

async function featuredImagesImport(flotiqApi, contentTypeDefinitions, featuredImages, replacements ) {
    for (let contentTypeDefinition of contentTypeDefinitions) {
        for (const featuredImage of featuredImages) {
            if (contentTypeDefinition.name === featuredImage.ctdName) {
                contentTypeDefinition.featuredImage = featuredImage.featuredImage;
                if (replacements?.length) {
                    await shouldUpdate(contentTypeDefinition, replacements)
                }
                let response = await flotiqApi.updateContentTypeDefinition(
                    contentTypeDefinition.name,
                    contentTypeDefinition
                )
                    .catch((e)=>{return e.response});
                if (response.status === 200) {
                    logger.info(`Feature image for CTD ${contentTypeDefinition.name} - updated`);
                } else {
                    logger.error(`Feature image for CTD ${contentTypeDefinition.name} - not updated`);
                }
            }
        }
    }
}

async function publishObjects(flotiqApi, objectsToPublish) {
    for (let object of objectsToPublish) {
        try {
            await flotiqApi.publishContentObject(object.internal.contentType, object);
        } catch (e) {
            logger.error(`Couldn't publish ${object.internal.contentType}/${object.id} object`);
        }
    }
    logger.info('Objects published');
}

async function handler(argv) {
    let directory = argv.directory;
    if (!directory || !argv.flotiqApiKey) {
        logger.error(`Usage: ${__filename} <import_dir> <api_key>`)
        return false;
    }

    try {
        await fs.stat(path.resolve(directory))
    } catch (e) {
        logger.error(`Cannot open import dir ${directory}`)
        return false;
    }
    const flotiqApiUrl = argv.flotiqApiUrl || config.apiUrl;

    let writePerSecondLimit = 10;
    const flotiqApi = getFlotiqApi(`${flotiqApiUrl}/api/v1`,  argv.flotiqApiKey, {
        batchSize: 100,
        writePerSecondLimit,
    });


    let [featuredImages, CTDs, objectsToPublish, stats] = await importer(
        directory,
        flotiqApi,
        false,
        false,
        true,
        true,
        false
    );
    let replacements = await mediaImporter(
      directory,
            flotiqApi,
    );

    await featuredImagesImport(
        flotiqApi,
        CTDs,
        featuredImages,
        replacements
    );

    if (argv.publish) {
        await publishObjects(flotiqApi, objectsToPublish);
    }

    return {
        importedCtdCount: stats?.importedCtdCount ?? 0,
        importedContentObjectsCount: stats?.importedContentObjectsCount ?? 0,
    };

}

export { handler, importer, hasRelationshipConstraints };
