// Errors from a model request that agent.ts turns into a reason for stopping.
export class ModelError extends Error {}
export class ContextOverflow extends ModelError {}
