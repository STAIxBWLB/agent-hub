export const specAck = { type: "array", maxItems: 20, items: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 160 }, reason: { type: "string", minLength: 1, maxLength: 1000 } }, required: ["id", "reason"], additionalProperties: false } } as const;

export const specAckDescription = "Owner or configured conductor: add public reasons for unchanged covering specs at the filed head. The existing review and approval remain bound.";
export const specAckFields = { id: { type: "integer", minimum: 1 }, head: { type: "string", pattern: "^[a-f0-9]{40}$" }, spec_ack: { ...specAck, minItems: 1 } };
