import { Errorable, failed } from "../errorable";

const repositories: Readonly<Record<string, string>> = {
    draft: "Azure/draft",
    "kubectl-retina": "microsoft/retina",
    kubelogin: "Azure/kubelogin",
    "kubectl-gadget": "inspektor-gadget/inspektor-gadget",
    "aks-mcp": "Azure/aks-mcp",
};

function isPortablePathSegment(value: string): boolean {
    return /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._+-]/.test(value) && !value.endsWith(".");
}

export function validateReleaseTag(value: unknown): Errorable<string> {
    if (typeof value !== "string" || value.length > 128 || !isPortablePathSegment(value)) {
        return {
            succeeded: false,
            error: "releaseTag must be a single path segment of 1-128 letters, digits, dots, underscores, pluses or hyphens, starting with a letter or digit and not ending with a dot.",
        };
    }
    return { succeeded: true, result: value };
}

export function validateToolDownload(toolName: string, version: string, downloadUrl: string): Errorable<void> {
    // kubectl has its own version validation and platform-qualified cache layout.
    if (toolName === "kubectl") {
        return { succeeded: true, result: undefined };
    }
    const repository = Object.hasOwn(repositories, toolName) ? repositories[toolName] : undefined;
    if (!repository) {
        return { succeeded: false, error: `Unknown download repository for tool ${toolName}.` };
    }
    const tag = validateReleaseTag(version);
    if (failed(tag)) {
        return tag;
    }

    const prefix = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag.result)}/`;
    const asset = downloadUrl.slice(prefix.length);
    if (!downloadUrl.startsWith(prefix) || !isPortablePathSegment(asset)) {
        return { succeeded: false, error: `Download URL must identify a release asset in ${repository}.` };
    }
    return { succeeded: true, result: undefined };
}
