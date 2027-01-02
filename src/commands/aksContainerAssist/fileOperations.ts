import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import { constants, Stats } from "fs";
import { ExistingFilesCheckResult } from "./types";
import { logger } from "./logger";

export const DEFAULT_K8S_MANIFESTS_FOLDER = "k8s";

export function getK8sManifestFolder(): string {
    const config = vscode.workspace.getConfiguration("aks.containerAssist");
    if (!vscode.workspace.isTrusted) {
        const setting = config.inspect<string>("k8sManifestFolder");
        return setting?.globalValue ?? setting?.defaultValue ?? DEFAULT_K8S_MANIFESTS_FOLDER;
    }
    return config.get<string>("k8sManifestFolder", DEFAULT_K8S_MANIFESTS_FOLDER);
}

function isOutsideRoot(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

// Avoid Windows aliases (trailing dots/spaces, devices, ADS) on every platform,
// so a checked-in setting has the same meaning for all developers.
function isUnsafePathSegment(segment: string): boolean {
    return (
        [...segment].some((character) => character.charCodeAt(0) < 32) ||
        /[:<>"|?*]/.test(segment) ||
        /[. ]$/.test(segment) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
    );
}

/** Reject links below the chosen root, including dangling links and junctions. */
async function validateManifestPath(root: string, target: string): Promise<void> {
    if (isOutsideRoot(root, target)) throw new Error("Invalid k8sManifestFolder: path escapes the module.");
    const canonicalRoot = await fs.realpath(root);
    const relative = path.relative(root, target);
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        let stat;
        try {
            stat = await fs.lstat(current);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
        if (stat.isSymbolicLink() || isOutsideRoot(canonicalRoot, await fs.realpath(current))) {
            throw new Error("Invalid k8sManifestFolder: symbolic links and junctions are not supported.");
        }
        if (current !== target && !stat.isDirectory()) {
            throw new Error("Invalid k8sManifestFolder: an ancestor is not a directory.");
        }
    }
}

/** Resolve a module-relative folder before any creation, scan, or write. */
export async function resolveK8sManifestFolder(
    modulePath: string,
    folderName: string = getK8sManifestFolder(),
    repositoryPath: string = modulePath,
): Promise<string> {
    if (
        typeof folderName !== "string" ||
        !folderName.trim() ||
        /[\0:]/.test(folderName) ||
        path.posix.isAbsolute(folderName) ||
        path.win32.isAbsolute(folderName)
    ) {
        throw new Error("Invalid k8sManifestFolder: expected a relative folder within the module.");
    }
    // Interpret either platform's separators consistently, even on a Unix host.
    const segments = folderName.replace(/\\/g, "/").split("/");
    if (segments.includes("..")) throw new Error("Invalid k8sManifestFolder: parent traversal is not allowed.");
    if (segments.some((segment) => segment !== "." && isUnsafePathSegment(segment))) {
        throw new Error("Invalid k8sManifestFolder: unsupported path segment.");
    }
    const moduleRoot = path.resolve(modulePath);
    await validateManifestPath(path.resolve(repositoryPath), moduleRoot);
    if (!(await fs.stat(moduleRoot)).isDirectory()) {
        throw new Error("Invalid k8sManifestFolder: module is not a directory.");
    }
    const folder = path.resolve(moduleRoot, ...segments);
    if (folder === moduleRoot) throw new Error("Invalid k8sManifestFolder: expected a subfolder of the module.");
    await validateManifestPath(moduleRoot, folder);
    try {
        if (!(await fs.lstat(folder)).isDirectory()) {
            throw new Error("Invalid k8sManifestFolder: expected a directory.");
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return folder;
}

function validateWritableManifest(stat: Stats): void {
    if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error("Invalid Kubernetes manifest destination: expected a regular file with a single link.");
    }
    if ((stat.mode & 0o222) === 0) throw new Error("Kubernetes manifest destination is read-only.");
}

/** Preflight a generated filename and its destination without changing the filesystem. */
export async function resolveK8sManifestPath(
    modulePath: string,
    folderName: string,
    filename: string,
    repositoryPath: string = modulePath,
): Promise<string> {
    const basename = path.posix.basename(filename.replace(/\\/g, "/"));
    if (!basename || isUnsafePathSegment(basename)) {
        throw new Error("Invalid Kubernetes manifest filename.");
    }
    const folder = await resolveK8sManifestFolder(modulePath, folderName, repositoryPath);
    const destination = path.join(folder, basename);
    await validateManifestPath(path.resolve(modulePath), destination);
    try {
        validateWritableManifest(await fs.lstat(destination));
        await fs.access(destination, constants.W_OK);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return destination;
}

/** Preserve existing inode access controls; refuse links before modifying content. */
export async function writeK8sManifest(
    modulePath: string,
    folderName: string,
    filename: string,
    content: string,
    repositoryPath: string = modulePath,
): Promise<string> {
    const destination = await resolveK8sManifestPath(modulePath, folderName, filename, repositoryPath);
    const folder = path.dirname(destination);
    await ensureDirectory(folder);
    await resolveK8sManifestFolder(modulePath, folderName, repositoryPath);
    let created = false;
    let written = false;
    let handle: fs.FileHandle | undefined;
    try {
        try {
            handle = await fs.open(destination, "wx", 0o600);
            created = true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            await resolveK8sManifestPath(modulePath, folderName, filename, repositoryPath);
            // No O_TRUNC: verify the opened inode before any content changes.
            handle = await fs.open(destination, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        }
        validateWritableManifest(await handle.stat());
        await handle.writeFile(content, "utf8");
        await handle.truncate(Buffer.byteLength(content, "utf8"));
        await handle.close();
        handle = undefined;
        written = true;
    } finally {
        await handle?.close().catch(() => logger.warn("Unable to close manifest file."));
        if (created && !written) {
            await fs.unlink(destination).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") logger.warn("Unable to remove incomplete manifest file.");
            });
        }
    }
    return destination;
}

export async function writeFile(filePath: string, content: string): Promise<void> {
    await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(content, "utf-8"));
}

export async function ensureDirectory(dirPath: string): Promise<void> {
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(dirPath));
}

export async function fileExists(filePath: string): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
        return true;
    } catch {
        return false;
    }
}

export async function checkExistingFiles(folderPath: string): Promise<ExistingFilesCheckResult> {
    const result: ExistingFilesCheckResult = {
        hasDockerfile: false,
        hasK8sManifests: false,
    };

    try {
        // Search recursively so Dockerfiles in subdirectories (e.g. src/web/Dockerfile) are found.
        const dockerfilePaths = await scanForDockerfiles(folderPath);
        if (dockerfilePaths.length > 0) {
            result.hasDockerfile = true;
            result.dockerfilePath = dockerfilePaths[0];
        }

        // Check for K8s manifests
        const manifests = await scanForK8sManifests(folderPath);

        if (manifests.length > 0) {
            result.hasK8sManifests = true;
            result.k8sManifestPaths = manifests;
        }
    } catch (error) {
        logger.error("Error checking existing files", error);
    }

    return result;
}

/** Directories to skip during recursive scans (build artifacts, dependencies, etc.) */
export const EXCLUDED_DIRS = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    "out",
    "vendor",
    ".vscode",
    "coverage",
    "target",
    ".next",
    ".nuxt",
    "__pycache__",
    "venv",
    ".env",
    "bin",
    "obj",
    ".terraform",
    ".gradle",
    ".idea",
    ".settings",
    ".mvn",
]);

/** Maximum directory depth for Dockerfile and manifest scanning. */
const SCAN_MAX_DEPTH = 3;

/**
 * Parses `<rootPath>/.gitignore` and returns the plain, single-segment directory
 * names it lists (e.g. `dist/`, `/build`, `.next`). Globs, negations, comments, and
 * nested paths are ignored, matching the basename-based `EXCLUDED_DIRS` model.
 * A missing or unreadable `.gitignore` yields an empty set.
 */
export async function loadGitignoreDirs(rootPath: string): Promise<Set<string>> {
    const dirs = new Set<string>();

    try {
        const ignorePath = path.join(rootPath, ".gitignore");
        await validateManifestPath(path.resolve(rootPath), path.resolve(ignorePath));
        if (!(await fs.lstat(ignorePath)).isFile()) return dirs;
        // Bound metadata reads; never open a pre-existing link, device, or FIFO.
        const limit = 64 * 1024;
        const handle = await fs.open(ignorePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let content: string;
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) return dirs;
            const buffer = Buffer.alloc(limit + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
                if (bytesRead === 0) break;
                length += bytesRead;
            }
            if (length > limit) {
                logger.warn(".gitignore exceeds 64 KiB; remaining rules were skipped.");
                const prefix = buffer.subarray(0, limit);
                content = prefix.subarray(0, prefix.lastIndexOf(10) + 1).toString("utf8");
            } else {
                content = buffer.subarray(0, length).toString("utf8");
            }
        } finally {
            await handle.close();
        }

        for (const raw of content.split(/\r?\n/)) {
            const line = raw.trim();

            // Skip blanks, comments, and negations.
            if (line === "" || line.startsWith("#") || line.startsWith("!")) {
                continue;
            }

            // Skip glob patterns.
            if (/[*?[\]]/.test(line)) {
                continue;
            }

            // Strip anchoring/trailing slashes; keep single-segment names only.
            const name = line.replace(/^\/+/, "").replace(/\/+$/, "");
            if (name !== "" && !name.includes("/")) {
                dirs.add(name);
            }
        }
    } catch {
        // No/unreadable .gitignore: fall back to the static set.
    }

    return dirs;
}

/** Static {@link EXCLUDED_DIRS} plus any plain directory entries in the root's `.gitignore`. */
export async function getEffectiveExcludedDirs(rootPath: string): Promise<Set<string>> {
    const gitignoreDirs = await loadGitignoreDirs(rootPath);
    return new Set([...EXCLUDED_DIRS, ...gitignoreDirs]);
}

export function isExcludedModulePath(
    modulePath: string,
    rootPath: string,
    excluded: Set<string> = EXCLUDED_DIRS,
): boolean {
    const relative = path.relative(rootPath, modulePath);

    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return false;
    }

    return relative.split(path.sep).some((segment) => excluded.has(segment));
}

/**
 * Searches recursively (up to 3 levels deep) for Dockerfiles under rootPath.
 * Returns absolute paths sorted shallowest-first; excluded dirs are skipped.
 */
export async function scanForDockerfiles(rootPath: string): Promise<string[]> {
    const dockerfiles: string[] = [];
    const excluded = await getEffectiveExcludedDirs(rootPath);

    const isDockerfile = (_filePath: string, fileName: string): boolean => fileName === "Dockerfile";

    await walkDirectory(
        rootPath,
        SCAN_MAX_DEPTH,
        0,
        (filePath, fileName) => {
            if (isDockerfile(filePath, fileName)) {
                dockerfiles.push(filePath);
            }
        },
        excluded,
    );

    return dockerfiles.sort((left, right) => left.split(path.sep).length - right.split(path.sep).length);
}

/**
 * Scans for K8s manifests up to 3 levels deep under rootPath.
 * Validates each .yaml/.yml file has apiVersion + kind to avoid false positives.
 * Returns absolute paths.
 */
export async function scanForK8sManifests(rootPath: string): Promise<string[]> {
    const manifests: string[] = [];
    const excluded = await getEffectiveExcludedDirs(rootPath);

    const isYamlFile = (fileName: string): boolean => fileName.endsWith(".yaml") || fileName.endsWith(".yml");

    await walkDirectory(
        rootPath,
        SCAN_MAX_DEPTH,
        0,
        async (filePath, fileName) => {
            if (!isYamlFile(fileName)) {
                return;
            }

            if (await isKubernetesManifest(filePath)) {
                manifests.push(filePath);
            }
        },
        excluded,
    );

    return manifests;
}

/**
 * Scans for Kubernetes manifests under each module's `<modulePath>/<k8sFolder>`
 * directory and returns a map of `modulePath -> absolute manifest paths`.
 *
 * Modules with no manifests are still represented (empty array) so callers can
 * decide whether to prompt (Browse / Manual / Skip) for missing services.
 */
export async function scanManifestsForModulePaths(
    modulePaths: string[],
    k8sFolder: string = getK8sManifestFolder(),
    repositoryPath?: string,
): Promise<Map<string, string[]>> {
    const uniqueModules = Array.from(new Set(modulePaths));
    const results = await Promise.all(
        uniqueModules.map(async (modulePath) => {
            try {
                const scanRoot = await resolveK8sManifestFolder(modulePath, k8sFolder, repositoryPath);
                const hits = await scanForK8sManifests(scanRoot);
                return [modulePath, hits] as const;
            } catch (error) {
                logger.warn(`Skipping unsafe or inaccessible manifest folder: ${String(error)}`);
                return [modulePath, [] as string[]] as const;
            }
        }),
    );
    return new Map(results);
}

/**
 * Generic depth-limited directory walker. Calls `onFile` for each file found.
 * Skips excluded directories. The callback can be async.
 * Uses Node.js fs/promises for reliable performance across all environments.
 */
async function walkDirectory(
    dirPath: string,
    maxDepth: number,
    currentDepth: number,
    onFile: (filePath: string, name: string) => void | Promise<void>,
    excluded: Set<string> = EXCLUDED_DIRS,
): Promise<void> {
    if (currentDepth > maxDepth) {
        return;
    }

    try {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });

        for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name);

            if (entry.isFile()) {
                await onFile(fullPath, entry.name);
            } else if (entry.isDirectory() && !excluded.has(entry.name)) {
                await walkDirectory(fullPath, maxDepth, currentDepth + 1, onFile, excluded);
            }
        }
    } catch {
        // Directory doesn't exist or can't be read — skip silently
    }
}

/**
 * Validates if a YAML file is a Kubernetes manifest.
 * Handles both LF and CRLF line endings.
 * Uses Node.js fs/promises for reliable performance across all environments.
 */
async function isKubernetesManifest(filePath: string): Promise<boolean> {
    try {
        const handle = await fs.open(filePath, "r");
        let text: string;
        try {
            const buffer = Buffer.alloc(1024);
            const { bytesRead } = await handle.read(buffer, 0, 1024, 0);
            text = buffer.slice(0, bytesRead).toString("utf-8");
        } finally {
            await handle.close();
        }

        // Must have both apiVersion and kind (\r? handles CRLF)
        const hasApiVersion = /^apiVersion:\s*.+$/m.test(text);
        if (!hasApiVersion) {
            return false;
        }

        // Extract kind value — must be present and PascalCase
        const kindMatch = text.match(/^kind:\s*([A-Z]\w*)\r?$/m);
        if (!kindMatch) {
            return false;
        }

        const kind = kindMatch[1];
        return /^[A-Z][a-zA-Z0-9]*$/.test(kind);
    } catch {
        return false;
    }
}

/**
 * Ensures the .github/workflows directory exists
 * @param workspacePath Root path of the workspace
 * @returns Path to the workflows directory
 */
export async function ensureGitHubWorkflowsDirectory(workspacePath: string): Promise<string> {
    const githubDir = path.join(workspacePath, ".github");
    const workflowsDir = path.join(githubDir, "workflows");

    await ensureDirectory(githubDir);
    await ensureDirectory(workflowsDir);

    return workflowsDir;
}

/**
 * Checks if a workflow file already exists
 * @param workspacePath Root path of the workspace
 * @param workflowName Name of the workflow file (without .yml extension)
 * @returns True if the workflow file exists
 */
export async function workflowFileExists(workspacePath: string, workflowName: string): Promise<boolean> {
    const workflowPath = path.join(workspacePath, ".github", "workflows", `${workflowName}.yml`);
    return await fileExists(workflowPath);
}

/**
 * Writes a workflow file to the .github/workflows directory
 * @param workspacePath Root path of the workspace
 * @param workflowName Name of the workflow file (without .yml extension)
 * @param content Workflow YAML content
 * @returns Path to the created workflow file
 */
export async function writeWorkflowFile(workspacePath: string, workflowName: string, content: string): Promise<string> {
    const workflowsDir = await ensureGitHubWorkflowsDirectory(workspacePath);
    const workflowPath = path.join(workflowsDir, `${workflowName}.yml`);

    await writeFile(workflowPath, content);

    // Also create an OIDC setup guide
    await writeOIDCSetupGuide(workspacePath);

    return workflowPath;
}

/**
 * Writes an OIDC setup guide file to help users configure authentication
 * @param workspacePath Root path of the workspace
 */
async function writeOIDCSetupGuide(workspacePath: string): Promise<void> {
    const oidcGuidePath = path.join(workspacePath, "GITHUB-OIDC-SETUP.md");

    // Only create if it doesn't exist
    if (await fileExists(oidcGuidePath)) {
        return;
    }

    const oidcGuideContent = `# GitHub Actions OIDC Setup for Azure

Your GitHub workflow has been generated and is ready to deploy to Azure! However, it requires **OIDC authentication** to securely connect to Azure without storing secrets.

## 🔐 Required: Set up OIDC Authentication

### Option 1: Use AKS VS Code Extension (Recommended)
1. Open the Command Palette (\`Ctrl+Shift+P\` / \`Cmd+Shift+P\`)
2. Run: "AKS: Setup OIDC for GitHub Actions"
3. Follow the prompts to create a managed identity and federated credentials
4. Copy the generated secrets to your GitHub repository

### Option 2: Manual Setup
Follow the [official GitHub guide](https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/configuring-openid-connect-in-azure) to:

1. Create an Azure AD application
2. Create a managed identity or service principal  
3. Configure federated identity credentials
4. Add the following secrets to your GitHub repository:
   - \`AZURE_CLIENT_ID\`
   - \`AZURE_TENANT_ID\`
   - \`AZURE_SUBSCRIPTION_ID\`

## ⚠️ Without OIDC Setup

Your workflow **will fail** with authentication errors when trying to connect to Azure. The workflow uses \`azure/login@v2\` which requires these credentials.

## ✅ After OIDC Setup

Once configured, your workflow will:
- Build your container image
- Push to Azure Container Registry
- Deploy to your AKS cluster
- All without storing any secrets in your repository!

---
*This file was generated by the AKS VS Code Extension. You can delete it after setting up OIDC.*
`;

    await writeFile(oidcGuidePath, oidcGuideContent);
}
