import { hasRelationshipConstraints } from "../../src/import/importer.js";

const ctd = () => ({
    name: "interaction_run",
    schemaDefinition: {
        type: "object",
        allOf: [
            { $ref: "#/components/schemas/AbstractContentTypeSchemaDefinition" },
            {
                type: "object",
                properties: {
                    tenantId: { type: "array", items: { $ref: "#/components/schemas/DataSource" }, minItems: 1 },
                    status: { type: "string", minLength: 1 },
                    steps: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                job: { type: "array", items: { $ref: "#/components/schemas/DataSource" } },
                                label: { type: "string" },
                            },
                            required: ["job", "label"],
                        },
                    },
                },
            },
        ],
        required: ["tenantId", "status"],
    },
    metaDefinition: {
        order: ["tenantId", "status", "steps"],
        propertiesConfig: {
            tenantId: { inputType: "datasource", validation: { relationContenttype: "tenant" } },
            status: { inputType: "text" },
            steps: {
                inputType: "object",
                items: {
                    order: ["job", "label"],
                    propertiesConfig: {
                        job: { inputType: "datasource", validation: { relationContenttype: "interaction_job" } },
                        label: { inputType: "text" },
                    },
                },
            },
        },
    },
});

describe("hasRelationshipConstraints", () => {
    it("drops required relation fields, also inside list items, and keeps other required fields", () => {
        const definition = ctd();

        expect(hasRelationshipConstraints(definition)).toBe(true);
        expect(definition.schemaDefinition.required).toEqual(["status"]);
        expect(definition.schemaDefinition.allOf[1].properties.steps.items.required).toEqual(["label"]);
        expect(definition.schemaDefinition.allOf[1].properties.tenantId.minItems).toBe(0);
        expect(definition.metaDefinition.propertiesConfig.tenantId.validation.relationContenttype).toBe("");
    });

    it("reports constraints when the only one is a required relation", () => {
        const definition = ctd();
        definition.metaDefinition.propertiesConfig.tenantId.validation.relationContenttype = "";
        definition.metaDefinition.propertiesConfig.steps.items.propertiesConfig.job.validation.relationContenttype = "";
        delete definition.schemaDefinition.allOf[1].properties.tenantId.minItems;

        expect(hasRelationshipConstraints(definition)).toBe(true);
        expect(definition.schemaDefinition.required).toEqual(["status"]);
    });

    it("leaves definitions without relations untouched", () => {
        const definition = {
            name: "migrations",
            schemaDefinition: {
                type: "object",
                allOf: [{}, { type: "object", properties: { name: { type: "string" } } }],
                required: ["name"],
            },
            metaDefinition: { propertiesConfig: { name: { inputType: "text", unique: true } } },
        };

        expect(hasRelationshipConstraints(definition)).toBe(false);
        expect(definition.schemaDefinition.required).toEqual(["name"]);
    });
});
