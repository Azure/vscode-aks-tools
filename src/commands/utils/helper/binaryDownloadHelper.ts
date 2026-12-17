import * as download from "../download/download";
import * as os from "os";
import * as fs from "fs";
import { moveFile } from "move-file";
import { Errorable, failed, getErrorMessage } from "../errorable";
import path from "path";
import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";
import * as tar from "tar-v8";
import * as yauzl from "yauzl";
import { createGunzip } from "zlib";
import { longRunning } from "../host";
import { createHash, randomUUID } from "crypto";

const maximumTarEntries = 10_000;
const maximumTarContentBytes = 512 * 1024 * 1024;
const maximumBinaryBytes = 512 * 1024 * 1024;
const maximumArchiveBytes = 128 * 1024 * 1024;
const safeVersionSegment = /^[A-Za-z0-9._+-]*[A-Za-z0-9_+-]$/;
const toolInstallOperations = new Map<string, { requestKey: string; operation: Promise<Errorable<string>> }>();

function getToolBaseInstallFolder(toolName: string): string {
    return path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
}

export function isValidToolVersion(version: string): boolean {
    const segments = version.split("/");
    return (
        version.length > 0 &&
        segments.every((segment) => segment !== "." && segment !== ".." && safeVersionSegment.test(segment))
    );
}

function getToolBinaryFolder(toolName: string, version: string): Errorable<string> {
    // Callers also interpolate this value into a URL. The per-segment allowlist
    // blocks both filesystem traversal and URL-normalized encoded dot segments.
    if (!isValidToolVersion(version)) {
        return { succeeded: false, error: `Invalid version for ${toolName}.` };
    }

    const baseFolder = path.resolve(getToolBaseInstallFolder(toolName));
    const binaryFolder = path.resolve(baseFolder, ...version.split("/"));
    const relativeFolder = path.relative(baseFolder, binaryFolder);
    if (relativeFolder === "" || relativeFolder === ".." || relativeFolder.startsWith(`..${path.sep}`)) {
        return { succeeded: false, error: `Invalid version for ${toolName}.` };
    }

    return { succeeded: true, result: binaryFolder };
}

function getToolDownloadFolder(toolName: string): string {
    return path.join(getToolBaseInstallFolder(toolName), "download");
}

type CommonDownloadSpec = {
    downloadUrl: string;
};

export type BinaryDownloadSpec = CommonDownloadSpec & {
    isCompressed: false;
    expectedSha256?: string;
};

export type ArchiveDownloadSpec = CommonDownloadSpec & {
    isCompressed: true;
    pathToBinaryInArchive: string;
    expectedSha256?: string;
};

export type DownloadSpec = BinaryDownloadSpec | ArchiveDownloadSpec;

function isArchive(downloadSpec: DownloadSpec): downloadSpec is ArchiveDownloadSpec {
    return downloadSpec.isCompressed;
}

function getToolInstallRequestKey(downloadSpec: DownloadSpec): string {
    return isArchive(downloadSpec)
        ? JSON.stringify([
              "archive",
              downloadSpec.downloadUrl,
              downloadSpec.pathToBinaryInArchive,
              downloadSpec.expectedSha256?.toLowerCase() ?? null,
          ])
        : JSON.stringify(["binary", downloadSpec.downloadUrl, downloadSpec.expectedSha256?.toLowerCase() ?? null]);
}

export async function fileMatchesSha256(filePath: string, expectedSha256: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
        throw new Error("Expected SHA-256 digest is invalid.");
    }

    return (await getFileSha256(filePath)) === expectedSha256.toLowerCase();
}

async function getFileSha256(filePath: string): Promise<string> {
    const hash = createHash("sha256");
    await pipeline(fs.createReadStream(filePath), hash);
    return hash.digest("hex");
}

async function archiveInstallMatchesSha256(
    binaryFilePath: string,
    integrityFilePath: string,
    expectedArchiveSha256: string,
): Promise<boolean> {
    if (!fs.existsSync(integrityFilePath)) {
        return false;
    }

    let integrity: unknown;
    try {
        integrity = JSON.parse(fs.readFileSync(integrityFilePath, "utf8"));
    } catch (error) {
        if (error instanceof SyntaxError) {
            return false;
        }
        throw error;
    }

    if (
        typeof integrity !== "object" ||
        integrity === null ||
        !("archiveSha256" in integrity) ||
        typeof integrity.archiveSha256 !== "string" ||
        integrity.archiveSha256.toLowerCase() !== expectedArchiveSha256.toLowerCase() ||
        !("binarySha256" in integrity) ||
        typeof integrity.binarySha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(integrity.binarySha256)
    ) {
        return false;
    }

    return await fileMatchesSha256(binaryFilePath, integrity.binarySha256);
}

/**
 * Archive entry paths are always '/'-separated, but `pathToBinaryInArchive` is
 * built with `path.join`, which yields '\' on Windows. Compare in one form.
 */
function toArchiveEntryPath(filePath: string): string {
    return filePath.split(path.sep).join("/").replace(/^\.\//, "");
}

/**
 * Extracts a single known entry from a zip, streaming it straight to `destPath`.
 *
 * Only the entry we asked for is written, and it is written to a path we
 * computed ourselves, so a malicious archive cannot direct a write elsewhere
 * (the Zip Slip / hardlink class of bug).
 */
function extractFileFromZip(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const wantedEntry = toArchiveEntryPath(entryPath);

    return new Promise((resolve, reject) => {
        yauzl.open(archivePath, { lazyEntries: true }, (openError, zipFile) => {
            if (openError || !zipFile) {
                reject(openError ?? new Error("Failed to open archive."));
                return;
            }

            // Settle exactly once, always closing the archive first. An open handle
            // leaks a file descriptor and, on Windows, blocks the caller from
            // deleting the archive afterwards.
            let settled = false;
            const finish = (error?: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    zipFile.close();
                } catch {
                    // Already closed, or never fully opened; nothing to release.
                }
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            zipFile.on("error", finish);

            zipFile.on("entry", (entry: yauzl.Entry) => {
                if (toArchiveEntryPath(entry.fileName) !== wantedEntry) {
                    zipFile.readEntry();
                    return;
                }

                // First match wins: we stop requesting entries, so a duplicate name
                // later in the archive is never read.
                zipFile.openReadStream(entry, (streamError, readStream) => {
                    if (streamError || !readStream) {
                        finish(streamError ?? new Error(`Failed to read ${wantedEntry} from archive.`));
                        return;
                    }

                    pipeline(readStream, fs.createWriteStream(destPath)).then(() => finish(), finish);
                });
            });

            // Only reached when no entry matched, since a match stops the iteration.
            zipFile.on("end", () => finish(new Error(`Archive does not contain an entry named ${wantedEntry}.`)));

            zipFile.readEntry();
        });
    });
}

function getMaximumDecompressionRatio(archiveSize: number): number {
    return Math.max(1, Math.min(100, Math.floor(maximumTarContentBytes / archiveSize)));
}

async function validateGzipArchive(archive: Buffer, maximumDecompressionRatio: number): Promise<void> {
    let decompressedBytes = 0;
    const maximumDecompressedBytes = Math.min(maximumTarContentBytes, archive.byteLength * maximumDecompressionRatio);
    const gunzip = createGunzip();

    await pipeline(
        Readable.from([archive]),
        gunzip,
        new Writable({
            write(chunk, _encoding, callback) {
                decompressedBytes += chunk.byteLength;
                callback(
                    decompressedBytes > maximumDecompressedBytes
                        ? new Error("Archive exceeds the decompression ratio or size limit.")
                        : undefined,
                );
            },
        }),
    );

    if (gunzip.bytesWritten !== archive.byteLength) {
        throw new Error("Archive contains data after the gzip stream.");
    }
    if (decompressedBytes % 512 !== 0) {
        throw new Error("Archive ends with a partial tar block.");
    }
}

async function readArchiveSnapshot(archivePath: string): Promise<Buffer> {
    const archiveFile = await fs.promises.open(archivePath, "r");

    try {
        const initialSize = (await archiveFile.stat()).size;
        if (initialSize > maximumArchiveBytes) {
            throw new Error("Archive exceeds the compressed size limit.");
        }

        const archive = Buffer.allocUnsafe(initialSize);
        let offset = 0;
        while (offset < archive.byteLength) {
            const { bytesRead } = await archiveFile.read(archive, offset, archive.byteLength - offset, offset);
            if (bytesRead === 0) {
                throw new Error("Archive changed while it was being read.");
            }
            offset += bytesRead;
        }

        if ((await archiveFile.stat()).size !== initialSize) {
            throw new Error("Archive changed while it was being read.");
        }
        return archive;
    } finally {
        await archiveFile.close();
    }
}

/**
 * Extracts a single known entry from a gzipped tarball. Same guarantee as
 * `extractFileFromZip`: one entry, written only to `destPath`.
 */
export async function extractFileFromTarball(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const wantedEntry = toArchiveEntryPath(entryPath);
    let extracted = false;
    let entryCount = 0;
    let totalContentBytes = 0;
    const archive = await readArchiveSnapshot(archivePath);
    const maximumDecompressionRatio = getMaximumDecompressionRatio(archive.byteLength);

    // tar stops at its end marker, which can occur before gzip validates its
    // trailer. Drain the bounded gzip stream through EOF before writing anything.
    await validateGzipArchive(archive, maximumDecompressionRatio);

    await tar.list({
        input: archive,
        file: archivePath,
        maxDecompressionRatio: maximumDecompressionRatio,
        strict: true,
        filter: (_entryPath, entry) => {
            entryCount += 1;
            totalContentBytes += entry.size;
            if (entryCount > maximumTarEntries || totalContentBytes > maximumTarContentBytes) {
                throw new Error("Archive exceeds the extraction safety limits.");
            }
            return true;
        },
        onEntry: async (entry) => {
            if (extracted || toArchiveEntryPath(entry.path) !== wantedEntry) {
                return;
            }
            if (!new Set(["File", "OldFile", "ContiguousFile"]).has(entry.type)) {
                throw new Error(`Archive entry ${wantedEntry} is not a regular file.`);
            }
            if (entry.size > maximumBinaryBytes) {
                throw new Error(`Archive entry ${wantedEntry} exceeds the binary size limit.`);
            }

            extracted = true;
            await pipeline(entry.body, fs.createWriteStream(destPath));
        },
    });

    if (!extracted) {
        throw new Error(`Archive does not contain an entry named ${wantedEntry}.`);
    }
}

async function extractBinaryFromArchive(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const lowerCaseArchivePath = archivePath.toLowerCase();

    if (lowerCaseArchivePath.endsWith(".zip")) {
        await extractFileFromZip(archivePath, entryPath, destPath);
        return;
    }

    if (lowerCaseArchivePath.endsWith(".tar.gz") || lowerCaseArchivePath.endsWith(".tgz")) {
        await extractFileFromTarball(archivePath, entryPath, destPath);
        return;
    }

    throw new Error(`Unsupported archive format: ${path.basename(archivePath)}. Expected .zip, .tar.gz or .tgz.`);
}

export async function getToolBinaryPath(
    toolName: string,
    version: string,
    binaryFilename: string,
    downloadSpec: DownloadSpec,
): Promise<Errorable<string>> {
    const binaryFolderResult = getToolBinaryFolder(toolName, version);
    if (failed(binaryFolderResult)) {
        return binaryFolderResult;
    }

    const binaryFolder = binaryFolderResult.result;
    const binaryFilePath = path.join(binaryFolder, binaryFilename);
    const requestKey = getToolInstallRequestKey(downloadSpec);
    const existingInstall = toolInstallOperations.get(binaryFilePath);
    if (existingInstall) {
        if (existingInstall.requestKey === requestKey) {
            return await existingInstall.operation;
        }

        await existingInstall.operation;
        return await getToolBinaryPath(toolName, version, binaryFilename, downloadSpec);
    }

    const operation = getOrDownloadToolBinary(toolName, binaryFolder, binaryFilePath, downloadSpec);
    toolInstallOperations.set(binaryFilePath, { requestKey, operation });
    try {
        return await operation;
    } finally {
        if (toolInstallOperations.get(binaryFilePath)?.operation === operation) {
            toolInstallOperations.delete(binaryFilePath);
        }
    }
}

async function getOrDownloadToolBinary(
    toolName: string,
    binaryFolder: string,
    binaryFilePath: string,
    downloadSpec: DownloadSpec,
): Promise<Errorable<string>> {
    const expectedSha256 = downloadSpec.expectedSha256;
    const integrityFilePath = `${binaryFilePath}.integrity.json`;

    if (fs.existsSync(binaryFilePath)) {
        if (!expectedSha256) {
            return { succeeded: true, result: binaryFilePath };
        }

        try {
            const matchesExpectedSha256 = isArchive(downloadSpec)
                ? await archiveInstallMatchesSha256(binaryFilePath, integrityFilePath, expectedSha256)
                : await fileMatchesSha256(binaryFilePath, expectedSha256);
            if (matchesExpectedSha256) {
                return { succeeded: true, result: binaryFilePath };
            }
            fs.rmSync(binaryFilePath, { force: true });
            fs.rmSync(integrityFilePath, { force: true });
        } catch (error) {
            return { succeeded: false, error: `Failed to verify cached ${toolName} binary: ${error}` };
        }
    }

    return await longRunning(`Downloading ${toolName} to ${binaryFilePath}.`, () =>
        downloadTool(toolName, binaryFolder, binaryFilePath, downloadSpec),
    );
}

async function downloadTool(
    toolName: string,
    binaryFolder: string,
    binaryFilePath: string,
    downloadSpec: DownloadSpec,
): Promise<Errorable<string>> {
    const downloadFileName = downloadSpec.downloadUrl.substring(downloadSpec.downloadUrl.lastIndexOf("/") + 1);
    const downloadFolder = getToolDownloadFolder(toolName);
    const operationId = randomUUID();
    const partialFilePath = path.join(binaryFolder, `.${path.basename(binaryFilePath)}.${operationId}.partial`);
    const integrityFilePath = `${binaryFilePath}.integrity.json`;
    const downloadFilePath = isArchive(downloadSpec)
        ? path.join(downloadFolder, `${operationId}-${downloadFileName}`)
        : partialFilePath;
    const cleanupPaths = new Set([downloadFilePath, partialFilePath]);
    let result: Errorable<string>;

    try {
        const downloadResult = await download.to(downloadSpec.downloadUrl, downloadFilePath);
        if (failed(downloadResult)) {
            result = {
                succeeded: false,
                error: `Failed to download binary from ${downloadSpec.downloadUrl}: ${downloadResult.error}`,
            };
        } else if (
            downloadSpec.expectedSha256 &&
            !(await fileMatchesSha256(downloadFilePath, downloadSpec.expectedSha256))
        ) {
            result = {
                succeeded: false,
                error: `Downloaded ${toolName} ${isArchive(downloadSpec) ? "archive" : "binary"} failed SHA-256 verification.`,
            };
        } else {
            if (isArchive(downloadSpec)) {
                fs.mkdirSync(binaryFolder, { recursive: true });
                await extractBinaryFromArchive(downloadFilePath, downloadSpec.pathToBinaryInArchive, partialFilePath);
            }

            fs.chmodSync(partialFilePath, "0755");
            await moveFile(partialFilePath, binaryFilePath);
            if (isArchive(downloadSpec) && downloadSpec.expectedSha256) {
                // The install is incomplete until its receipt is written. Roll back
                // both final paths if hashing or writing the receipt fails.
                cleanupPaths.add(binaryFilePath);
                cleanupPaths.add(integrityFilePath);
                fs.writeFileSync(
                    integrityFilePath,
                    `${JSON.stringify({
                        archiveSha256: downloadSpec.expectedSha256.toLowerCase(),
                        binarySha256: await getFileSha256(binaryFilePath),
                    })}\n`,
                    { encoding: "utf8", mode: 0o600 },
                );
                cleanupPaths.delete(binaryFilePath);
                cleanupPaths.delete(integrityFilePath);
            }
            result = { succeeded: true, result: binaryFilePath };
        }
    } catch (error) {
        result = {
            succeeded: false,
            error: `Failed to install ${toolName} binary: ${getErrorMessage(error)}`,
        };
    }

    const cleanupErrors: string[] = [];
    for (const temporaryFilePath of cleanupPaths) {
        try {
            fs.rmSync(temporaryFilePath, { force: true });
        } catch (error) {
            cleanupErrors.push(`${temporaryFilePath}: ${getErrorMessage(error)}`);
        }
    }
    if (cleanupErrors.length > 0) {
        return {
            succeeded: false,
            error: `${failed(result) ? `${result.error}\n` : ""}Failed to clean up temporary tool files: ${cleanupErrors.join("; ")}`,
        };
    }

    return result;
}
