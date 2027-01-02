import * as assert from "assert";
import fsSync from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { createServer } from "http";
import * as sinon from "sinon";
import { create, WriteEntry } from "tar-v8";
import { gzipSync } from "zlib";
import metadata from "../../../package.json";
import * as download from "../../commands/utils/download/download";
import {
    extractFileFromTarball,
    getToolBinaryPath,
    isValidToolVersion,
} from "../../commands/utils/helper/binaryDownloadHelper";

describe("binary download version validation", () => {
    afterEach(() => sinon.restore());

    it("accepts release tags and the nested kubectl cache key", () => {
        for (const version of ["v0.17.14", "v1.2.3-rc.1+build.5", "latest", "linux-amd64/v1.34.2"]) {
            assert.strictEqual(isValidToolVersion(version), true, version);
        }
    });

    it("rejects filesystem and URL traversal syntax", () => {
        for (const version of [
            "",
            "../other",
            "v1/../../other",
            "./v1",
            "/v1",
            "C:\\temp\\v1",
            "..\\other",
            "%2e%2e/%2e%2e/attacker/repo/releases/download/v1",
            "v1%2fother",
            "v1?asset=other",
            "v1#fragment",
            "v1//other",
            "v1.",
            "...",
        ]) {
            assert.strictEqual(isValidToolVersion(version), false, version);
        }
    });

    it("rejects an unsafe version before checking the cache or network", async () => {
        const existsSync = sinon.stub(fsSync, "existsSync");
        const downloadOnce = sinon.stub(download, "once");

        const result = await getToolBinaryPath(
            "draft",
            "%2e%2e/%2e%2e/%2e%2e/%2e%2e/attacker/repo/releases/download/v1",
            "draft",
            { downloadUrl: "https://example.invalid/draft", isCompressed: false },
        );

        assert.deepStrictEqual(result, { succeeded: false, error: "Invalid version for draft." });
        sinon.assert.notCalled(existsSync);
        sinon.assert.notCalled(downloadOnce);
    });
});

describe("binary download workspace trust", () => {
    it("ignores workspace-defined executable release tags in Restricted Mode", () => {
        assert.strictEqual(metadata.capabilities.untrustedWorkspaces.supported, "limited");
        for (const setting of [
            "azure.kubelogin.releaseTag",
            "azure.kubectlgadget.releaseTag",
            "aks.drafttool.releaseTag",
            "aks.retinatool.releaseTag",
            "aks.aksmcpserver.releaseTag",
        ]) {
            assert.ok(metadata.capabilities.untrustedWorkspaces.restrictedConfigurations.includes(setting));
        }
    });
});

describe("binary download integrity", () => {
    it("rejects a downloaded binary that does not match its expected SHA-256 digest", async () => {
        const toolName = `checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        const server = createServer((_request, response) => {
            response.writeHead(200);
            response.end("untrusted binary");
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");

            const result = await getToolBinaryPath(toolName, "v1.0.0", "tool", {
                downloadUrl: `http://127.0.0.1:${address.port}/tool`,
                isCompressed: false,
                expectedSha256: "0".repeat(64),
            });

            assert.ok(!result.succeeded);
            assert.match(result.error, /failed SHA-256 verification/);
            await assert.rejects(fs.access(path.join(toolFolder, "v1.0.0", "tool")));
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
        }
    });

    it("verifies both a new download and an existing cached binary", async () => {
        const trustedBinary = "trusted binary";
        const expectedSha256 = createHash("sha256").update(trustedBinary).digest("hex");
        const toolName = `checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        let requestCount = 0;
        const server = createServer((_request, response) => {
            requestCount += 1;
            response.writeHead(200);
            response.end(trustedBinary);
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const downloadSpec = {
                downloadUrl: `http://127.0.0.1:${address.port}/tool`,
                isCompressed: false as const,
                expectedSha256,
            };

            const first = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(first.succeeded, first.succeeded ? "" : first.error);
            assert.strictEqual(await fs.readFile(first.result, "utf8"), trustedBinary);
            assert.strictEqual(requestCount, 1);

            const cached = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(cached.succeeded, cached.succeeded ? "" : cached.error);
            assert.strictEqual(await fs.readFile(cached.result, "utf8"), trustedBinary);
            assert.strictEqual(requestCount, 1);

            await fs.writeFile(first.result, "tampered cache");
            const second = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(second.succeeded, second.succeeded ? "" : second.error);
            assert.strictEqual(await fs.readFile(second.result, "utf8"), trustedBinary);
            assert.strictEqual(requestCount, 2);
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
        }
    });

    it("coalesces concurrent cold starts through verification and installation", async () => {
        const trustedBinary = Buffer.alloc(8 * 1024 * 1024, 0x61);
        const expectedSha256 = createHash("sha256").update(trustedBinary).digest("hex");
        const toolName = `checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        let requestCount = 0;
        const server = createServer((_request, response) => {
            requestCount += 1;
            response.writeHead(200);
            response.end(trustedBinary);
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const downloadSpec = {
                downloadUrl: `http://127.0.0.1:${address.port}/tool`,
                isCompressed: false as const,
                expectedSha256,
            };

            const [first, second] = await Promise.all([
                getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec),
                getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec),
            ]);

            assert.ok(first.succeeded, first.succeeded ? "" : first.error);
            assert.ok(second.succeeded, second.succeeded ? "" : second.error);
            assert.strictEqual(first.result, second.result);
            assert.strictEqual(await fs.readFile(first.result, "utf8"), trustedBinary.toString());
            assert.strictEqual(requestCount, 1);
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
        }
    });

    it("returns a failure when temporary-file cleanup fails", async () => {
        const toolName = `checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        const server = createServer((_request, response) => {
            response.writeHead(200);
            response.end("untrusted binary");
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const remove = sinon.stub(fsSync, "rmSync").throws(new Error("cleanup denied"));

            const result = await getToolBinaryPath(toolName, "v1.0.0", "tool", {
                downloadUrl: `http://127.0.0.1:${address.port}/tool`,
                isCompressed: false,
                expectedSha256: "0".repeat(64),
            });

            assert.ok(!result.succeeded);
            assert.match(result.error, /Failed to clean up temporary tool files/);
            assert.match(result.error, /cleanup denied/);
            sinon.assert.calledOnce(remove);
        } finally {
            sinon.restore();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
        }
    });

    it("does not cache a binary when chmod fails", async () => {
        const trustedBinary = "trusted binary";
        const expectedSha256 = createHash("sha256").update(trustedBinary).digest("hex");
        const toolName = `checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        const finalPath = path.join(toolFolder, "v1.0.0", "tool");
        let requestCount = 0;
        const server = createServer((_request, response) => {
            requestCount += 1;
            response.writeHead(200);
            response.end(trustedBinary);
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const downloadSpec = {
                downloadUrl: `http://127.0.0.1:${address.port}/tool`,
                isCompressed: false as const,
                expectedSha256,
            };
            const chmod = sinon.stub(fsSync, "chmodSync").throws(new Error("chmod denied"));

            const first = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(!first.succeeded);
            assert.match(first.error, /chmod denied/);
            await assert.rejects(fs.access(finalPath));

            chmod.restore();
            const second = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(second.succeeded, second.succeeded ? "" : second.error);
            assert.strictEqual(await fs.readFile(second.result, "utf8"), trustedBinary);
            assert.strictEqual(requestCount, 2);
        } finally {
            sinon.restore();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
        }
    });
});

describe("binary download archive extraction", () => {
    for (const archiveExtension of ["zip", "tar.gz"]) {
        for (const partialReceipt of [false, true]) {
            it(`rolls back a ${archiveExtension} install when receipt writing fails ${partialReceipt ? "after a partial write" : "before writing"} and retries successfully`, async () => {
                const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-receipt-failure-"));
                const toolName = `receipt-test-${randomUUID()}`;
                const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
                const binaryFolder = path.join(toolFolder, "v1.0.0");
                const binaryPath = path.join(binaryFolder, "tool");
                const receiptPath = `${binaryPath}.integrity.json`;

                try {
                    // ZIP_STORED fixture containing bin/tool with contents "trusted tool".
                    let archive = Buffer.from(
                        "UEsDBBQAAAAAAAAAIVC3WR6BDAAAAAwAAAAIAAAAYmluL3Rvb2x0cnVzdGVkIHRvb2xQSwECFAMUAAAAAAAAACFQt1kegQwAAAAMAAAACAAAAAAAAAAAAAAAgAEAAAAAYmluL3Rvb2xQSwUGAAAAAAEAAQA2AAAAMgAAAAAA",
                        "base64",
                    );
                    if (archiveExtension === "tar.gz") {
                        const archivePath = path.join(tempDirectory, "tool.tar.gz");
                        await create({ file: archivePath, gzip: true }, [
                            new WriteEntry({ path: "bin/tool" }, "trusted tool"),
                        ]);
                        archive = await fs.readFile(archivePath);
                    }
                    const downloadTo = sinon.stub(download, "to").callsFake(async (_url, destination) => {
                        await fs.mkdir(path.dirname(destination), { recursive: true });
                        await fs.writeFile(destination, archive);
                        return { succeeded: true, result: null };
                    });
                    const writeFile = fsSync.writeFileSync;
                    const receiptWrite = sinon.stub(fsSync, "writeFileSync").callsFake((file, data, options) => {
                        if (file !== receiptPath) {
                            return writeFile(file, data, options);
                        }
                        assert.strictEqual(fsSync.readFileSync(binaryPath, "utf8"), "trusted tool");
                        if (partialReceipt) {
                            writeFile(file, '{"archiveSha256":', options);
                        }
                        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
                    });
                    const spec = {
                        downloadUrl: `https://example.invalid/tool.${archiveExtension}`,
                        isCompressed: true as const,
                        pathToBinaryInArchive: "bin/tool",
                        expectedSha256: createHash("sha256").update(archive).digest("hex"),
                    };

                    const first = await getToolBinaryPath(toolName, "v1.0.0", "tool", spec);

                    assert.ok(!first.succeeded);
                    assert.match(first.error, /ENOSPC/);
                    sinon.assert.calledOnce(receiptWrite);
                    assert.deepStrictEqual(await fs.readdir(binaryFolder), []);
                    assert.deepStrictEqual(await fs.readdir(path.join(toolFolder, "download")), []);

                    receiptWrite.restore();
                    const retry = await getToolBinaryPath(toolName, "v1.0.0", "tool", spec);
                    assert.ok(retry.succeeded, retry.succeeded ? "" : retry.error);
                    assert.strictEqual(await fs.readFile(retry.result, "utf8"), "trusted tool");
                    assert.deepStrictEqual(JSON.parse(await fs.readFile(receiptPath, "utf8")), {
                        archiveSha256: spec.expectedSha256,
                        binarySha256: createHash("sha256").update("trusted tool").digest("hex"),
                    });
                    sinon.assert.calledTwice(downloadTo);
                    const cached = await getToolBinaryPath(toolName, "v1.0.0", "tool", spec);
                    assert.deepStrictEqual(cached, retry);
                    sinon.assert.calledTwice(downloadTo);
                } finally {
                    sinon.restore();
                    await fs.rm(toolFolder, { recursive: true, force: true });
                    await fs.rm(tempDirectory, { recursive: true, force: true });
                }
            });
        }
    }

    it("verifies an archive before extraction and invalidates unverified or tampered caches", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-verified-archive-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const toolName = `archive-checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        const binaryPath = path.join(toolFolder, "v1.0.0", "tool");
        let requestCount = 0;

        await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "trusted tool")]);
        const archive = await fs.readFile(archivePath);
        const archiveSha256 = createHash("sha256").update(archive).digest("hex");
        const server = createServer((_request, response) => {
            requestCount += 1;
            response.writeHead(200);
            response.end(archive);
        });

        try {
            await fs.mkdir(path.dirname(binaryPath), { recursive: true });
            await fs.writeFile(binaryPath, "legacy unverified tool");
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const downloadSpec = {
                downloadUrl: `http://127.0.0.1:${address.port}/tool.tar.gz`,
                isCompressed: true as const,
                pathToBinaryInArchive: "bin/tool",
                expectedSha256: archiveSha256,
            };

            const first = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(first.succeeded, first.succeeded ? "" : first.error);
            assert.strictEqual(await fs.readFile(first.result, "utf8"), "trusted tool");
            assert.strictEqual(requestCount, 1);

            const integrity = JSON.parse(await fs.readFile(`${first.result}.integrity.json`, "utf8")) as {
                archiveSha256: string;
                binarySha256: string;
            };
            assert.strictEqual(integrity.archiveSha256, archiveSha256);
            assert.strictEqual(integrity.binarySha256, createHash("sha256").update("trusted tool").digest("hex"));

            const cached = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(cached.succeeded, cached.succeeded ? "" : cached.error);
            assert.strictEqual(requestCount, 1);

            await fs.writeFile(
                `${first.result}.integrity.json`,
                JSON.stringify({ archiveSha256, binarySha256: "not-a-digest" }),
            );
            const repairedReceipt = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(repairedReceipt.succeeded, repairedReceipt.succeeded ? "" : repairedReceipt.error);
            assert.strictEqual(await fs.readFile(repairedReceipt.result, "utf8"), "trusted tool");
            assert.strictEqual(requestCount, 2);

            await fs.writeFile(first.result, "tampered tool");
            const repaired = await getToolBinaryPath(toolName, "v1.0.0", "tool", downloadSpec);
            assert.ok(repaired.succeeded, repaired.succeeded ? "" : repaired.error);
            assert.strictEqual(await fs.readFile(repaired.result, "utf8"), "trusted tool");
            assert.strictEqual(requestCount, 3);
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects an archive that does not match its expected SHA-256 digest", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-rejected-archive-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const toolName = `archive-checksum-test-${randomUUID()}`;
        const toolFolder = path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
        const binaryPath = path.join(toolFolder, "v1.0.0", "tool");

        await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "untrusted tool")]);
        const archive = await fs.readFile(archivePath);
        const server = createServer((_request, response) => {
            response.writeHead(200);
            response.end(archive);
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address !== "string");

            const result = await getToolBinaryPath(toolName, "v1.0.0", "tool", {
                downloadUrl: `http://127.0.0.1:${address.port}/tool.tar.gz`,
                isCompressed: true,
                pathToBinaryInArchive: "bin/tool",
                expectedSha256: "0".repeat(64),
            });

            assert.ok(!result.succeeded);
            assert.match(result.error, /archive failed SHA-256 verification/);
            await assert.rejects(fs.access(binaryPath));
            await assert.rejects(fs.access(`${binaryPath}.integrity.json`));
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            await fs.rm(toolFolder, { recursive: true, force: true });
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("extracts only the first matching file from a gzipped tarball", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-v8-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");
        const archiveEntryPath = path.join("bin", "tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "unrelated" }, "ignored"),
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "bin/tool" }, "duplicate contents"),
            ]);

            await extractFileFromTarball(archivePath, archiveEntryPath, destinationPath);

            assert.strictEqual(await fs.readFile(destinationPath, "utf8"), "tool contents");
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects an archive that does not contain the requested file", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-missing-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "unrelated" }, "ignored")]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /Archive does not contain an entry named bin\/tool/,
            );
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects invalid gzip data", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-invalid-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await fs.writeFile(archivePath, "not a gzip archive");

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a valid gzip containing a truncated tar entry", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-truncated-"));
        const tarPath = path.join(tempDirectory, "tool.tar");
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: tarPath }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const tarBytes = await fs.readFile(tarPath);
            await fs.writeFile(archivePath, gzipSync(tarBytes.subarray(0, 512 + 5)));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a partial header after a complete selected entry", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-partial-header-"));
        const tarPath = path.join(tempDirectory, "tool.tar");
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: tarPath }, [
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "later-entry" }, "later contents"),
            ]);
            const tarBytes = await fs.readFile(tarPath);
            const secondHeaderOffset = tarBytes.indexOf(Buffer.from("later-entry"));
            assert.ok(secondHeaderOffset > 0);
            assert.strictEqual(secondHeaderOffset % 512, 0);
            await fs.writeFile(archivePath, gzipSync(tarBytes.subarray(0, secondHeaderOffset + 100)));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath), /partial tar block/);
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects gzip truncation after a complete tar payload", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-gzip-truncated-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const archiveBytes = await fs.readFile(archivePath);
            await fs.writeFile(archivePath, archiveBytes.subarray(0, -4));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a hidden gzip member after zero padding", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-gzip-suffix-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const archiveBytes = await fs.readFile(archivePath);
            const hiddenMember = gzipSync(Buffer.from("hidden suffix"));
            await fs.writeFile(archivePath, Buffer.concat([archiveBytes, Buffer.from([0]), hiddenMember]));

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /data after the gzip stream/,
            );
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects an archive with an excessive decompression ratio", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-ratio-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "unrelated" }, Buffer.alloc(2 * 1024 * 1024)),
            ]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /decompression ratio or size limit/,
            );
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a matching archive entry that is not a regular file", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-link-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "bin/tool", type: "SymbolicLink", linkpath: "../elsewhere" }),
            ]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /is not a regular file/,
            );
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });
});
