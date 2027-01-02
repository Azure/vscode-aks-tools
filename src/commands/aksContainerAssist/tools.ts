import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import { logger } from "./logger";
import { EXCLUDED_DIRS, getEffectiveExcludedDirs } from "./fileOperations";

// --- Tool Definitions ---

export const READ_PROJECT_FILE_TOOL: vscode.LanguageModelChatTool = {
    name: "readProjectFile",
    description:
        "Read a file from the project to verify entry points, build config, source structure, etc. Path is relative to project root.",
    inputSchema: {
        type: "object",
        properties: {
            path: {
                type: "string",
                description: "Relative file path (e.g., 'src/index.ts', 'tsconfig.json', 'Makefile')",
            },
            maxLines: {
                type: "number",
                description: "Max lines to return (default 150). Use smaller values for large files.",
            },
        },
        required: ["path"],
    },
};

export const LIST_DIRECTORY_TOOL: vscode.LanguageModelChatTool = {
    name: "listDirectory",
    description: "List files and subdirectories in a project directory to understand project structure.",
    inputSchema: {
        type: "object",
        properties: {
            path: {
                type: "string",
                description: "Relative directory path (e.g., '.', 'src', 'cmd')",
            },
            maxDepth: {
                type: "number",
                description: "Max recursion depth (default 2)",
            },
        },
        required: ["path"],
    },
};

export const PROJECT_TOOLS: vscode.LanguageModelChatTool[] = [READ_PROJECT_FILE_TOOL, LIST_DIRECTORY_TOOL];

// --- Security: Blocked File Patterns ---

const BLOCKED_FILE_PATTERNS = [
    /^\.env($|\.local|\.production|\.staging)/i,
    /\.pem$/i,
    /\.key$/i,
    /\.pfx$/i,
    /\.p12$/i,
    /^credentials/i,
    /^secrets?\./i,
    /^\.secrets/i,
    /^id_rsa/i,
    /^id_ed25519/i,
    /\.secret$/i,
];

export function isBlockedFile(relativePath: string): boolean {
    const filename = path.basename(relativePath);
    return BLOCKED_FILE_PATTERNS.some((p) => p.test(filename));
}

function isOutsideRoot(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function isPathTraversal(relativePath: string, workspaceRoot: string): boolean {
    return (
        relativePath.includes("\0") ||
        (process.platform === "win32" && relativePath.includes(":")) ||
        /^[a-zA-Z]:/.test(relativePath) ||
        path.posix.isAbsolute(relativePath) ||
        path.win32.isAbsolute(relativePath) ||
        isOutsideRoot(path.resolve(workspaceRoot), path.resolve(workspaceRoot, relativePath))
    );
}

/** The caller pins the canonical root once for the entire tool invocation. */
async function resolveWithinWorkspace(targetPath: string, realWorkspaceRoot: string): Promise<string | undefined> {
    const realPath = await fs.realpath(targetPath);
    // Both paths come from realpath, so compare their canonical spelling exactly.
    // Windows path.relative folds case even on case-sensitive NTFS directories,
    // incorrectly admitting a case-distinct sibling (e.g. app vs APP).
    const rootPrefix = realWorkspaceRoot.endsWith(path.sep) ? realWorkspaceRoot : `${realWorkspaceRoot}${path.sep}`;
    return realPath === realWorkspaceRoot || realPath.startsWith(rootPrefix) ? realPath : undefined;
}

async function toolExcludedDirs(realWorkspaceRoot: string): Promise<Set<string>> {
    try {
        // The shared scanner reads this metadata. Do not let a link or special
        // file turn directory discovery into a read outside the tool boundary.
        const metadata = await fs.lstat(path.join(realWorkspaceRoot, ".gitignore"));
        if (!metadata.isFile()) return EXCLUDED_DIRS;
        return await getEffectiveExcludedDirs(realWorkspaceRoot);
    } catch {
        return EXCLUDED_DIRS;
    }
}

// --- Tool Handlers ---

const DEFAULT_MAX_LINES = 150;
const HARD_CAP_MAX_LINES = 200;
const DEFAULT_MAX_DEPTH = 2;
const HARD_CAP_MAX_DEPTH = 3;
const MAX_ENTRIES = 200;

export async function handleReadProjectFile(
    input: { path: string; maxLines?: number },
    workspaceRoot: string,
): Promise<string> {
    const relativePath = input.path;

    if (isPathTraversal(relativePath, workspaceRoot)) {
        logger.warn(`Tool readProjectFile: path traversal rejected for "${relativePath}"`);
        return `Refused: path traversal is not allowed ("${relativePath}")`;
    }

    if (isBlockedFile(relativePath)) {
        logger.warn(`Tool readProjectFile: blocked file rejected for "${relativePath}"`);
        return `Refused: reading sensitive files is not allowed ("${relativePath}")`;
    }

    const maxLines = Math.min(input.maxLines ?? DEFAULT_MAX_LINES, HARD_CAP_MAX_LINES);
    const absolutePath = path.join(workspaceRoot, relativePath);

    try {
        const realRoot = await fs.realpath(workspaceRoot);
        const realPath = await resolveWithinWorkspace(absolutePath, realRoot);
        if (!realPath) return `Refused: path traversal is not allowed ("${relativePath}")`;
        if (isBlockedFile(realPath)) return `Refused: reading sensitive files is not allowed ("${relativePath}")`;
        if (!(await fs.stat(realPath)).isFile()) {
            return `Refused: only regular project files can be read ("${relativePath}")`;
        }
        const fileData = await vscode.workspace.fs.readFile(vscode.Uri.file(realPath));
        const content = Buffer.from(fileData).toString("utf-8");
        const lines = content.split("\n");
        const truncated = lines.length > maxLines;
        const resultLines = lines.slice(0, maxLines);
        let result = `File: ${relativePath}\n${resultLines.join("\n")}`;
        if (truncated) {
            result += `\n\n[Truncated: showing ${maxLines} of ${lines.length} lines]`;
        }
        return result;
    } catch {
        return `File not found: "${relativePath}"`;
    }
}

export async function handleListDirectory(
    input: { path: string; maxDepth?: number },
    workspaceRoot: string,
): Promise<string> {
    const relativePath = input.path;

    if (isPathTraversal(relativePath, workspaceRoot)) {
        logger.warn(`Tool listDirectory: path traversal rejected for "${relativePath}"`);
        return `Refused: path traversal is not allowed ("${relativePath}")`;
    }

    const maxDepth = Math.min(input.maxDepth ?? DEFAULT_MAX_DEPTH, HARD_CAP_MAX_DEPTH);
    const absolutePath = path.join(workspaceRoot, relativePath);

    try {
        const realRoot = await fs.realpath(workspaceRoot);
        const realPath = await resolveWithinWorkspace(absolutePath, realRoot);
        if (!realPath) return `Refused: path traversal is not allowed ("${relativePath}")`;
        const excluded = await toolExcludedDirs(realRoot);
        const entries: string[] = [];
        const budget = { examined: 0, truncated: false };
        await walkDirectory(vscode.Uri.file(realPath), "", maxDepth, 0, entries, realRoot, new Map(), budget, excluded);
        if (budget.truncated) entries.push(`... (truncated at ${MAX_ENTRIES} entries examined)`);

        if (entries.length === 0) {
            return `Directory: ${relativePath}\n(empty directory)`;
        }

        return `Directory: ${relativePath}\n${entries.join("\n")}`;
    } catch {
        return `Directory not found: "${relativePath}"`;
    }
}

async function walkDirectory(
    dirUri: vscode.Uri,
    prefix: string,
    maxDepth: number,
    currentDepth: number,
    entries: string[],
    realWorkspaceRoot: string,
    visited: Map<string, number>,
    budget: { examined: number; truncated: boolean },
    excluded: Set<string> = EXCLUDED_DIRS,
): Promise<void> {
    if (budget.truncated) {
        return;
    }

    const realDirectory = await resolveWithinWorkspace(dirUri.fsPath, realWorkspaceRoot);
    if (!realDirectory || (visited.get(realDirectory) ?? Infinity) <= currentDepth) return;
    const dirEntries = await fs.readdir(realDirectory, { withFileTypes: true });
    visited.set(realDirectory, currentDepth);

    // Sort: directories first, then files, alphabetically within each group
    dirEntries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
            return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
    });

    for (const entry of dirEntries) {
        const { name } = entry;
        if (budget.truncated || budget.examined >= MAX_ENTRIES) {
            budget.truncated = true;
            return;
        }
        budget.examined++;

        const requestedChild = path.join(realDirectory, name);
        let childPath = requestedChild;
        let isDirectory = entry.isDirectory();
        if (entry.isSymbolicLink()) {
            try {
                const resolved = await resolveWithinWorkspace(requestedChild, realWorkspaceRoot);
                if (!resolved) continue;
                childPath = resolved;
                const stat = await fs.stat(childPath);
                if (!stat.isDirectory() && !stat.isFile()) continue;
                isDirectory = stat.isDirectory();
            } catch {
                // Broken links and unreadable entries must not break safe listings.
                continue;
            }
        } else if (!isDirectory && !entry.isFile()) {
            continue;
        }
        // Ordinary Dirents are already children of the canonical directory.
        // Directory recursion still revalidates its root before listing it.
        if (!isDirectory && (isBlockedFile(name) || isBlockedFile(childPath))) continue;
        if (isDirectory) {
            if (
                excluded.has(name) ||
                (path.relative(requestedChild, childPath) !== "" &&
                    path
                        .relative(realWorkspaceRoot, childPath)
                        .split(path.sep)
                        .some((part) => excluded.has(part)))
            ) {
                continue;
            }
            entries.push(`${prefix}${name}/`);
            if (currentDepth < maxDepth) {
                try {
                    await walkDirectory(
                        vscode.Uri.file(childPath),
                        `${prefix}  `,
                        maxDepth,
                        currentDepth + 1,
                        entries,
                        realWorkspaceRoot,
                        visited,
                        budget,
                        excluded,
                    );
                } catch {
                    // An unreadable child must not discard readable siblings.
                    continue;
                }
            }
        } else {
            entries.push(`${prefix}${name}`);
        }
    }
}

// --- Tool Call Dispatcher ---

export async function handleToolCall(call: vscode.LanguageModelToolCallPart, workspaceRoot: string): Promise<string> {
    const input = call.input as Record<string, unknown>;

    switch (call.name) {
        case "readProjectFile": {
            if (typeof input.path !== "string" || input.path.trim() === "") {
                return `Error: "path" is required and must be a non-empty string for readProjectFile.`;
            }
            return handleReadProjectFile(
                { path: input.path, maxLines: input.maxLines as number | undefined },
                workspaceRoot,
            );
        }

        case "listDirectory": {
            if (typeof input.path !== "string" || input.path.trim() === "") {
                return `Error: "path" is required and must be a non-empty string for listDirectory.`;
            }
            return handleListDirectory(
                { path: input.path, maxDepth: input.maxDepth as number | undefined },
                workspaceRoot,
            );
        }

        default:
            logger.warn(`Tool call for unknown tool: "${call.name}"`);
            return `Unknown tool: "${call.name}"`;
    }
}
