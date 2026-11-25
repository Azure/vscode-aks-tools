import { getErrorMessage } from "./errorable";

export function getDeploymentErrorMessage(ex: unknown, responseBody?: unknown): string {
    const messages: string[] = [];
    let hasExplainedError = false;
    for (const body of [...getDeploymentErrorBodies(ex), responseBody]) {
        const root = getDeploymentErrorRoot(body);
        if (!root) {
            continue;
        }
        const collected = collectLeafMessages(root, messages);
        if (collected.hasReadable && !collected.hasUnexplainedBranch) {
            hasExplainedError = true;
        }
    }
    if (!hasExplainedError) {
        const outerMessage = getOuterErrorMessage(ex);
        if (outerMessage) {
            messages.push(outerMessage);
        }
    }
    return messages.length > 0 ? [...new Set(messages)].join("\n") : getErrorMessage(ex);
}

export function getDeploymentErrorDetails(ex: unknown): string | undefined {
    const body = getDeploymentErrorBodies(ex).find((candidate) => getDeploymentErrorRoot(candidate) !== undefined);
    if (!body) {
        return undefined;
    }
    try {
        return JSON.stringify(body, null, 2);
    } catch {
        return undefined;
    }
}

function getDeploymentErrorRoot(body: unknown): Record<string, unknown> | undefined {
    if (!isRecord(body)) {
        return undefined;
    }
    if (isRecord(body.error)) {
        return body.error;
    }
    if (isRecord(body.properties) && isRecord(body.properties.error)) {
        return body.properties.error;
    }
    return undefined;
}

function getDeploymentErrorBodies(ex: unknown): unknown[] {
    if (!isRecord(ex)) {
        return [];
    }
    const response = isRecord(ex.response) ? ex.response : undefined;
    return [
        ex.details,
        response?.parsedBody,
        typeof response?.bodyAsText === "string" ? tryParseJson(response.bodyAsText) : undefined,
    ];
}

function tryParseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

type CollectedMessages = {
    hasReadable: boolean;
    hasUnexplainedBranch: boolean;
};

// Collects leaf error messages, keeping ancestor messages when any nonempty child branch lacks one.
function collectLeafMessages(node: Record<string, unknown>, acc: string[]): CollectedMessages {
    const children = Array.isArray(node.details) ? node.details.filter(isRecord) : [];
    let hasReadableChild = false;
    let hasUnexplainedChild = false;
    for (const child of children) {
        const childResult = collectLeafMessages(child, acc);
        hasReadableChild = hasReadableChild || childResult.hasReadable;
        hasUnexplainedChild = hasUnexplainedChild || childResult.hasUnexplainedBranch;
    }
    if (hasReadableChild && !hasUnexplainedChild) {
        return { hasReadable: true, hasUnexplainedBranch: false };
    }
    const formatted = formatNode(node);
    if (formatted) {
        acc.push(formatted);
    }
    const hasOwnReadable = typeof node.message === "string" && node.message.trim().length > 0;
    return {
        hasReadable: hasReadableChild || hasOwnReadable,
        hasUnexplainedBranch: !hasOwnReadable && (hasUnexplainedChild || formatted.length > 0),
    };
}

function getOuterErrorMessage(ex: unknown): string {
    if (typeof ex === "string") {
        return ex.trim();
    }
    if (isRecord(ex) && typeof ex.message === "string") {
        return ex.message.trim();
    }
    return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatNode(node: Record<string, unknown>): string {
    const code = typeof node.code === "string" ? node.code.trim() : "";
    const message = typeof node.message === "string" ? node.message.trim() : "";
    if (code.length > 0 && message.length > 0) {
        return `${code}: ${message}`;
    }
    return message.length > 0 ? message : code;
}
