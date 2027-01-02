import * as vscode from "vscode";
import * as fs from "fs/promises";
import { fileSync } from "tmp";
import { join } from "path";
import { tmpdir } from "os";
import { protectWindowsTempDirectory } from "./privateTempDirectory";

/** Keep sensitive command input in a private directory for only the callback's lifetime. */
export async function withPrivateTempFile<T>(content: string, fn: (filename: string) => Promise<T>): Promise<T> {
    // mkdtemp creates an unpredictable directory with mode 0700 on POSIX.
    const directory = await fs.mkdtemp(join(tmpdir(), "aks-private-"));
    try {
        if (process.platform === "win32") await protectWindowsTempDirectory(directory);
        const filename = join(directory, "input");
        // Exclusive creation also refuses a pre-existing symlink at the leaf.
        const handle = await fs.open(filename, "wx", 0o600);
        try {
            await handle.writeFile(content, "utf8");
        } finally {
            await handle.close();
        }
        return await fn(filename);
    } finally {
        // Covers partial writes, failed opens and callback rejection as well as success.
        await fs.rm(directory, { recursive: true, force: true });
    }
}

export async function withOptionalTempFile<T>(
    content: string,
    extension: string,
    fn: (filename: string) => Promise<T>,
): Promise<T> {
    const tempFile = await createTempFile(content, extension);

    try {
        return await fn(tempFile.filePath);
    } finally {
        tempFile.dispose();
    }
}

export async function createTempFile(content: string, extension: string): Promise<TempFile> {
    // TODO: try/catch and return errorable?
    const tempFile = fileSync({ prefix: "aks-", postfix: `.${extension}` });
    await fs.writeFile(tempFile.name, content);
    return new TempFile(tempFile);
}

export async function createTempFileWithPrefix(content: string, extension: string, prefix: string): Promise<TempFile> {
    // TODO: try/catch and return errorable?
    const tempFile = fileSync({ prefix: prefix || "aks-vscodetemfileprefix-", postfix: `.${extension}` });
    await fs.writeFile(tempFile.name, content);
    return new TempFile(tempFile);
}

export class TempFile extends vscode.Disposable {
    public readonly filePath: string;

    constructor(reference: TempFileReference) {
        super(() => reference.removeCallback());
        this.filePath = reference.name;
    }
}

interface TempFileReference {
    name: string;
    removeCallback(): void;
}
