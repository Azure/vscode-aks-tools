import { getErrorMessage } from "./errorable";

const MAX_RAW_BODY_CHARS = 256 * 1024;
const MAX_TRAVERSAL_DEPTH = 32;
const MAX_TRAVERSAL_NODES = 200;
const MAX_ENTRIES_SCANNED = 500;
const MAX_MESSAGES = 20;
const MAX_CODE_LENGTH = 256;
const MAX_MESSAGE_LENGTH = 2048;
const MAX_OUTPUT_LENGTH = 8192;
const MAX_DETAILS_LENGTH = 32 * 1024;

export function getDeploymentErrorMessage(ex: unknown, responseBody?: unknown): string {
    const messages: string[] = [];
    const seenMessages = new Set<string>();
    let hasReadableError = false;
    let hasUnexplainedError = false;
    for (const body of [...getDeploymentErrorBodies(ex), responseBody]) {
        const root = getDeploymentErrorRoot(body);
        if (!root) {
            continue;
        }
        const collected = collectLeafMessages(root, messages, seenMessages);
        hasReadableError = hasReadableError || collected.hasReadable;
        hasUnexplainedError = hasUnexplainedError || collected.hasUnexplainedBranch;
    }
    if (!hasReadableError || hasUnexplainedError) {
        const outerMessage = getOuterErrorMessage(ex);
        if (outerMessage && !seenMessages.has(outerMessage)) {
            seenMessages.add(outerMessage);
            messages.push(outerMessage);
        }
    }
    if (messages.length > 0) {
        return joinMessagesWithinBudget(messages);
    }
    return safeFallbackErrorMessage(ex);
}

export function getDeploymentErrorDetails(ex: unknown): string | undefined {
    try {
        const body = getDeploymentErrorBodies(ex).find((candidate) => getDeploymentErrorRoot(candidate) !== undefined);
        if (!body) {
            return undefined;
        }
        const sanitized = sanitizeForDetails(body);
        const serialized = JSON.stringify(sanitized, null, 2);
        return serialized ? truncateText(serialized, MAX_DETAILS_LENGTH) : undefined;
    } catch {
        return undefined;
    }
}

function getDeploymentErrorRoot(body: unknown): Record<string, unknown> | undefined {
    if (!isRecord(body)) {
        return undefined;
    }
    const error = safeGet(body, "error");
    if (isRecord(error)) {
        return error;
    }
    const properties = safeGet(body, "properties");
    if (isRecord(properties)) {
        const propertiesError = safeGet(properties, "error");
        if (isRecord(propertiesError)) {
            return propertiesError;
        }
    }
    return undefined;
}

function getDeploymentErrorBodies(ex: unknown): unknown[] {
    if (!isRecord(ex)) {
        return [];
    }
    const rawResponse = safeGet(ex, "response");
    const response = isRecord(rawResponse) ? rawResponse : undefined;
    const bodyAsText = response ? safeGet(response, "bodyAsText") : undefined;
    return [
        safeGet(ex, "details"),
        response ? safeGet(response, "parsedBody") : undefined,
        typeof bodyAsText === "string" ? tryParseJson(bodyAsText) : undefined,
    ];
}

function tryParseJson(text: string): unknown {
    if (text.length > MAX_RAW_BODY_CHARS) {
        return undefined;
    }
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

type TraversalBudget = {
    nodesVisited: number;
    entriesScanned: number;
};

type TraversalFrame = {
    node: Record<string, unknown>;
    depth: number;
    children: Record<string, unknown>[];
    childIndex: number;
    hasReadableChild: boolean;
    hasUnexplainedChild: boolean;
    truncated: boolean;
};

// Iteratively collects leaf error messages within depth/node/output budgets, keeping ancestors when a child branch lacks an explanation.
function collectLeafMessages(
    root: Record<string, unknown>,
    acc: string[],
    seenMessages: Set<string>,
): CollectedMessages {
    const visited = new Set<Record<string, unknown>>([root]);
    const budget: TraversalBudget = { nodesVisited: 1, entriesScanned: 0 };
    const stack: TraversalFrame[] = [createTraversalFrame(root, 0, visited, budget)];
    let hasRetainedReadable = false;

    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.childIndex < frame.children.length) {
            const child = frame.children[frame.childIndex++];
            stack.push(createTraversalFrame(child, frame.depth + 1, visited, budget));
            continue;
        }

        stack.pop();
        let result: CollectedMessages;
        if (frame.hasReadableChild && !frame.hasUnexplainedChild && !frame.truncated) {
            result = { hasReadable: true, hasUnexplainedBranch: false };
        } else {
            const formatted = formatNode(frame.node);
            const nodeHasReadableMessage = hasReadableText(safeGet(frame.node, "message"));
            let retained = false;
            if (formatted) {
                const forceAppend = nodeHasReadableMessage && !hasRetainedReadable;
                retained = addBoundedMessage(acc, seenMessages, formatted, forceAppend);
            }
            const hasOwnReadable = nodeHasReadableMessage && retained;
            if (hasOwnReadable) {
                hasRetainedReadable = true;
            }
            result = {
                hasReadable: frame.hasReadableChild || hasOwnReadable,
                hasUnexplainedBranch:
                    !hasOwnReadable && (frame.hasUnexplainedChild || formatted.length > 0 || frame.truncated),
            };
        }

        if (stack.length === 0) {
            return result;
        }
        const parent = stack[stack.length - 1];
        parent.hasReadableChild = parent.hasReadableChild || result.hasReadable;
        parent.hasUnexplainedChild = parent.hasUnexplainedChild || result.hasUnexplainedBranch;
    }

    return { hasReadable: false, hasUnexplainedBranch: false };
}

function createTraversalFrame(
    node: Record<string, unknown>,
    depth: number,
    visited: Set<Record<string, unknown>>,
    budget: TraversalBudget,
): TraversalFrame {
    const children: Record<string, unknown>[] = [];
    let truncated = false;
    const details = safeGet(node, "details");
    if (Array.isArray(details) && details.length > 0) {
        if (depth >= MAX_TRAVERSAL_DEPTH) {
            truncated = true;
        } else {
            for (const entry of details) {
                if (budget.entriesScanned >= MAX_ENTRIES_SCANNED) {
                    truncated = true;
                    break;
                }
                budget.entriesScanned++;
                if (!isRecord(entry)) {
                    continue;
                }
                if (visited.has(entry)) {
                    truncated = true;
                    continue;
                }
                if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
                    truncated = true;
                    break;
                }
                visited.add(entry);
                budget.nodesVisited++;
                children.push(entry);
            }
        }
    }

    return {
        node,
        depth,
        children,
        childIndex: 0,
        hasReadableChild: false,
        hasUnexplainedChild: false,
        truncated,
    };
}

function addBoundedMessage(acc: string[], seenMessages: Set<string>, message: string, forceAppend = false): boolean {
    if (seenMessages.has(message)) {
        return true;
    }
    if (!forceAppend && acc.length >= MAX_MESSAGES) {
        return false;
    }
    seenMessages.add(message);
    acc.push(message);
    return true;
}

function joinMessagesWithinBudget(messages: string[]): string {
    let output = "";
    for (const message of messages) {
        const next = output.length > 0 ? `${output}\n${message}` : message;
        if (next.length > MAX_OUTPUT_LENGTH) {
            return truncateText(next, MAX_OUTPUT_LENGTH);
        }
        output = next;
    }
    return output;
}

function getOuterErrorMessage(ex: unknown): string {
    if (typeof ex === "string") {
        return truncateText(ex, MAX_MESSAGE_LENGTH);
    }
    if (isRecord(ex)) {
        const message = safeGet(ex, "message");
        if (typeof message === "string") {
            return truncateText(message, MAX_MESSAGE_LENGTH);
        }
    }
    return "";
}

function safeFallbackErrorMessage(ex: unknown): string {
    try {
        return truncateText(getErrorMessage(ex), MAX_OUTPUT_LENGTH);
    } catch {
        return "";
    }
}

function safeGet(obj: Record<string, unknown>, key: string): unknown {
    try {
        return obj[key];
    } catch {
        return undefined;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasReadableText(value: unknown): boolean {
    return typeof value === "string" && truncateText(value, MAX_MESSAGE_LENGTH).length > 0;
}

function formatNode(node: Record<string, unknown>): string {
    const rawCode = safeGet(node, "code");
    const rawMessage = safeGet(node, "message");
    const code = typeof rawCode === "string" ? truncateText(rawCode, MAX_CODE_LENGTH) : "";
    const message = typeof rawMessage === "string" ? truncateText(rawMessage, MAX_MESSAGE_LENGTH) : "";
    if (code.length > 0 && message.length > 0) {
        return truncateText(`${code}: ${message}`, MAX_MESSAGE_LENGTH);
    }
    return message.length > 0 ? message : code;
}

function truncateText(text: string, maxLength: number): string {
    const trimmed = text.trim();
    if (trimmed.length <= maxLength) {
        return trimmed;
    }
    return `${trimmed.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

// Copies a server-provided error payload iteratively with depth, node, cycle, and string limits for safe serialization.
function sanitizeForDetails(root: unknown): unknown {
    if (typeof root === "string") {
        return truncateText(root, MAX_MESSAGE_LENGTH);
    }
    if (typeof root !== "object" || root === null) {
        return root;
    }

    const visited = new Set<object>([root]);
    let nodesVisited = 1;
    const rootTarget: unknown = Array.isArray(root) ? [] : {};
    const queue: Array<{ source: object; target: unknown; depth: number }> = [
        { source: root, target: rootTarget, depth: 0 },
    ];

    for (const { source, target, depth } of queue) {
        const visitEntry = (key: string, value: unknown) => {
            let sanitizedValue: unknown;
            if (typeof value === "string") {
                sanitizedValue = truncateText(value, MAX_MESSAGE_LENGTH);
            } else if (typeof value !== "object" || value === null) {
                sanitizedValue = value;
            } else if (visited.has(value)) {
                sanitizedValue = "[Circular]";
            } else if (depth >= MAX_TRAVERSAL_DEPTH || nodesVisited >= MAX_TRAVERSAL_NODES) {
                sanitizedValue = "[Truncated]";
            } else {
                visited.add(value);
                nodesVisited++;
                sanitizedValue = Array.isArray(value) ? [] : {};
                queue.push({ source: value, target: sanitizedValue, depth: depth + 1 });
            }

            if (Array.isArray(target)) {
                target.push(sanitizedValue);
            } else {
                (target as Record<string, unknown>)[key] = sanitizedValue;
            }
        };

        if (Array.isArray(source)) {
            const limit = Math.min(source.length, MAX_TRAVERSAL_NODES);
            for (let i = 0; i < limit; i++) {
                visitEntry(String(i), source[i]);
            }
        } else {
            let count = 0;
            for (const key in source) {
                if (!Object.prototype.hasOwnProperty.call(source, key)) {
                    continue;
                }
                if (count >= MAX_TRAVERSAL_NODES) {
                    break;
                }
                count++;
                visitEntry(key, safeGet(source as Record<string, unknown>, key));
            }
        }
    }

    return rootTarget;
}
