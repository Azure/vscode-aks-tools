import * as assert from "assert";
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import fsp from "fs/promises";
import * as os from "os";
import * as sinon from "sinon";
import { execFileSync } from "child_process";
import * as fileOperations from "../../../commands/aksContainerAssist/fileOperations";
import {
    isBlockedFile,
    handleReadProjectFile,
    handleListDirectory,
    handleToolCall,
    PROJECT_TOOLS,
    READ_PROJECT_FILE_TOOL,
    LIST_DIRECTORY_TOOL,
} from "../../../commands/aksContainerAssist/tools";

describe("Container Assist tool canonical boundaries", () => {
    let temp: string;
    let root: string;
    let outside: string;
    let directoryLinks: string[];
    beforeEach(() => {
        directoryLinks = [];
        temp = fs.mkdtempSync(path.join(os.tmpdir(), "tool-boundary-"));
        root = path.join(temp, "workspace");
        outside = path.join(temp, "workspace-other");
        fs.mkdirSync(root);
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, "host-config.txt"), "OUTSIDE_SENTINEL");
        fs.writeFileSync(path.join(root, "index.ts"), "SAFE_PROJECT_CONTENT");
    });
    afterEach(() => {
        sinon.restore();
        for (const link of directoryLinks.reverse()) fs.unlinkSync(link);
        fs.rmSync(temp, { recursive: true, force: true });
    });

    function linkDirectory(target: string, link: string) {
        fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
        directoryLinks.push(link);
    }

    it("rejects external directory links for reads and listings through the tool dispatcher", async () => {
        linkDirectory(outside, path.join(root, "docs"));
        for (const [name, inputPath] of [
            ["readProjectFile", "docs/host-config.txt"],
            ["listDirectory", "docs"],
        ]) {
            const result = await handleToolCall(
                { name, callId: "sentinel", input: { path: inputPath } } as vscode.LanguageModelToolCallPart,
                root,
            );
            assert.ok(result.startsWith("Refused: path traversal"), result);
            assert.ok(!result.includes("OUTSIDE_SENTINEL"));
        }
    });

    it("omits external links during recursive listings", async () => {
        fs.mkdirSync(path.join(root, "docs"));
        linkDirectory(outside, path.join(root, "docs", "external"));
        const result = await handleListDirectory({ path: ".", maxDepth: 3 }, root);
        assert.ok(result.includes("index.ts"));
        assert.ok(!result.includes("external"));
        assert.ok(!result.includes("host-config.txt"));
    });

    it("rejects case-distinct canonical siblings even with Windows-style case folding", async () => {
        // Model realpath output from a case-sensitive filesystem on every CI OS,
        // including Windows runners whose temp directory is case-insensitive.
        const realRoot = await fsp.realpath(root);
        const sibling = path.join(path.dirname(realRoot), "WORKSPACE");
        const realpath = fsp.realpath;
        sinon.stub(fsp, "realpath").callsFake(async (target) => {
            if (String(target) === path.join(root, "alias")) return sibling;
            if (String(target) === path.join(root, "alias", "config.txt")) return path.join(sibling, "config.txt");
            return realpath(target);
        });
        assert.ok(
            (await handleReadProjectFile({ path: "alias/config.txt" }, root)).startsWith("Refused: path traversal"),
        );
        assert.ok((await handleListDirectory({ path: "alias" }, root)).startsWith("Refused: path traversal"));
        assert.ok((await handleReadProjectFile({ path: "index.ts" }, root)).includes("SAFE_PROJECT_CONTENT"));
    });

    it("rejects a real link to a case-distinct sibling on case-sensitive filesystems", async function () {
        const sibling = path.join(temp, "WORKSPACE");
        try {
            fs.mkdirSync(sibling);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") this.skip();
            throw error;
        }
        fs.writeFileSync(path.join(sibling, "config.txt"), "CASE_SIBLING_SENTINEL");
        linkDirectory(sibling, path.join(root, "alias"));
        assert.ok(
            (await handleReadProjectFile({ path: "alias/config.txt" }, root)).startsWith("Refused: path traversal"),
        );
        assert.ok((await handleListDirectory({ path: "alias" }, root)).startsWith("Refused: path traversal"));
        assert.ok(!(await handleListDirectory({ path: "." }, root)).includes("config.txt"));
    });

    it("allows safe directory aliases and bounds cycles", async () => {
        fs.mkdirSync(path.join(root, "src"));
        fs.writeFileSync(path.join(root, "src", "app.ts"), "SAFE_ALIAS_CONTENT");
        linkDirectory(path.join(root, "src"), path.join(root, "alias"));
        linkDirectory(root, path.join(root, "src", "loop"));
        assert.ok((await handleReadProjectFile({ path: "alias/app.ts" }, root)).includes("SAFE_ALIAS_CONTENT"));
        const listing = await handleListDirectory({ path: ".", maxDepth: 3 }, root);
        assert.ok(listing.includes("app.ts"));
        assert.strictEqual(listing.split("app.ts").length - 1, 1);
    });

    it("accepts a symlinked workspace root as the canonical boundary", async () => {
        const alias = path.join(temp, "root-alias");
        linkDirectory(root, alias);
        assert.ok((await handleReadProjectFile({ path: "index.ts" }, alias)).includes("SAFE_PROJECT_CONTENT"));
        assert.ok((await handleListDirectory({ path: "." }, alias)).includes("index.ts"));
    });

    it("does not reject legitimate dot-prefixed names", async () => {
        fs.writeFileSync(path.join(root, "..foo.ts"), "SAFE_DOT_CONTENT");
        assert.ok((await handleReadProjectFile({ path: "..foo.ts" }, root)).includes("SAFE_DOT_CONTENT"));
        fs.mkdirSync(path.join(root, "..docs"));
        assert.ok((await handleListDirectory({ path: "..docs" }, root)).startsWith("Directory:"));
    });

    it("supports colons in POSIX project file and directory names", async function () {
        if (process.platform === "win32") this.skip();
        fs.mkdirSync(path.join(root, "api:v1"));
        fs.writeFileSync(path.join(root, "api:v1", "schema:v1.md"), "COLON_CONTENT");
        assert.ok((await handleReadProjectFile({ path: "api:v1/schema:v1.md" }, root)).includes("COLON_CONTENT"));
        assert.ok((await handleListDirectory({ path: "api:v1" }, root)).includes("schema:v1.md"));
    });

    it("revisits a canonical directory when a later path has more remaining depth", async () => {
        fs.mkdirSync(path.join(root, "a"));
        fs.mkdirSync(path.join(root, "z", "sub"), { recursive: true });
        fs.writeFileSync(path.join(root, "z", "sub", "main.ts"), "safe");
        linkDirectory(path.join(root, "z"), path.join(root, "a", "alias"));
        const result = await handleListDirectory({ path: ".", maxDepth: 2 }, root);
        assert.ok(result.includes("main.ts"), result);
    });

    it("counts rejected links against a shared traversal budget", async () => {
        for (const directory of ["a", "b"]) {
            fs.mkdirSync(path.join(root, directory));
            for (let index = 0; index < 120; index++) {
                linkDirectory(outside, path.join(root, directory, `external-${index}`));
            }
        }
        const realpath = sinon.spy(fsp, "realpath");
        const result = await handleListDirectory({ path: ".", maxDepth: 3 }, root);
        assert.ok(result.includes("truncated at 200 entries examined"), result);
        assert.ok(realpath.callCount <= 205, `unexpected path lookups: ${realpath.callCount}`);
        assert.ok(!result.includes("host-config.txt"));
    });

    it("does not hide source directories with sensitive-looking names", async () => {
        fs.mkdirSync(path.join(root, "credentials-service"));
        fs.writeFileSync(path.join(root, "credentials-service", "main.ts"), "safe");
        fs.writeFileSync(path.join(root, "credentials.json"), "secret");
        const result = await handleListDirectory({ path: "." }, root);
        assert.ok(result.includes("credentials-service/"));
        assert.ok(result.includes("main.ts"));
        assert.ok(!result.includes("credentials.json"));
    });

    it("lists explicitly requested build outputs but excludes aliases to ignored directories", async () => {
        fs.mkdirSync(path.join(root, "bin", "Release", "net8.0"), { recursive: true });
        fs.writeFileSync(path.join(root, "bin", "Release", "net8.0", "app.dll"), "safe");
        linkDirectory(path.join(root, "bin"), path.join(root, "alias"));
        const direct = await handleListDirectory({ path: "bin/Release" }, root);
        assert.ok(direct.includes("net8.0/"), direct);
        assert.ok(direct.includes("app.dll"));
        const fromRoot = await handleListDirectory({ path: "." }, root);
        assert.ok(!fromRoot.includes("alias/"));
        assert.ok(!fromRoot.includes("app.dll"));
    });

    it("retains readable siblings when an aliased child cannot be listed", async () => {
        fs.mkdirSync(path.join(root, "denied"));
        linkDirectory(path.join(root, "denied"), path.join(root, "alias"));
        const realDenied = await fsp.realpath(path.join(root, "denied"));
        const readdir = fsp.readdir;
        sinon.stub(fsp, "readdir").callsFake((async (...args: Parameters<typeof fsp.readdir>) => {
            if (args[0] === realDenied) throw Object.assign(new Error("denied"), { code: "EACCES" });
            return readdir(...args);
        }) as typeof fsp.readdir);
        const result = await handleListDirectory({ path: "." }, root);
        assert.ok(result.startsWith("Directory:"));
        assert.ok(result.includes("index.ts"));
        assert.ok((await handleListDirectory({ path: "denied" }, root)).startsWith("Directory not found:"));
    });

    it("retains lexical rejection for absolute, parent, drive-relative, and UNC paths", async () => {
        for (const inputPath of [
            "../workspace-other/host-config.txt",
            outside,
            "C:host-config.txt",
            "C:\\host-config.txt",
            "\\\\server\\share",
            "\\host-config.txt",
        ]) {
            assert.ok((await handleReadProjectFile({ path: inputPath }, root)).startsWith("Refused:"));
            assert.ok((await handleListDirectory({ path: inputPath }, root)).startsWith("Refused:"));
        }
    });

    it("avoids per-file canonical lookups for ordinary directory entries", async () => {
        for (let index = 0; index < 150; index++) {
            fs.writeFileSync(path.join(root, `file-${index}.ts`), "safe");
        }
        const realpath = sinon.spy(fsp, "realpath");
        const stat = sinon.spy(fsp, "stat");
        const result = await handleListDirectory({ path: ".", maxDepth: 0 }, root);
        assert.ok(result.includes("file-149.ts"));
        assert.ok(result.includes("index.ts"));
        assert.ok(realpath.callCount <= 3, `unexpected path lookups: ${realpath.callCount}`);
        sinon.assert.notCalled(stat);
    });

    it("still resolves and stats linked entries alongside ordinary files", async () => {
        fs.mkdirSync(path.join(root, "src"));
        linkDirectory(path.join(root, "src"), path.join(root, "alias"));
        linkDirectory(outside, path.join(root, "external"));
        const realAlias = await fsp.realpath(path.join(root, "src"));
        const realpath = sinon.spy(fsp, "realpath");
        const stat = sinon.spy(fsp, "stat");
        const result = await handleListDirectory({ path: ".", maxDepth: 0 }, root);
        assert.ok(result.includes("alias/"));
        assert.ok(!result.includes("external"));
        assert.ok(realpath.args.some(([target]) => path.basename(String(target)) === "external"));
        sinon.assert.calledWith(stat, realAlias);
    });

    it("does not read a linked gitignore while preparing a directory listing", async () => {
        linkDirectory(outside, path.join(root, ".gitignore"));
        const readMetadata = sinon.spy(fileOperations, "getEffectiveExcludedDirs");
        const result = await handleListDirectory({ path: "." }, root);
        assert.ok(result.includes("index.ts"));
        sinon.assert.notCalled(readMetadata);
    });

    it("rejects direct external file links and chained links", async function () {
        if (process.platform === "win32") this.skip();
        fs.symlinkSync(path.join(outside, "host-config.txt"), path.join(root, "readme.txt"));
        fs.symlinkSync("readme.txt", path.join(root, "notes.txt"));
        for (const filename of ["readme.txt", "notes.txt"]) {
            const result = await handleReadProjectFile({ path: filename }, root);
            assert.ok(result.startsWith("Refused: path traversal"), result);
            assert.ok(!result.includes("OUTSIDE_SENTINEL"));
        }
    });

    it("blocks benign aliases to sensitive in-workspace files", async function () {
        if (process.platform === "win32") this.skip();
        for (const [index, secret] of [".env", "id_rsa", "credentials.json", "key.pem"].entries()) {
            fs.writeFileSync(path.join(root, secret), "SECRET_SENTINEL");
            const alias = `notes-${index}.txt`;
            fs.symlinkSync(secret, path.join(root, alias));
            const result = await handleReadProjectFile({ path: alias }, root);
            assert.ok(result.startsWith("Refused: reading sensitive files"), result);
            assert.ok(!result.includes("SECRET_SENTINEL"));
            assert.ok(!(await handleListDirectory({ path: "." }, root)).includes(alias));
        }
    });

    it("allows ordinary in-workspace file aliases but still blocks sensitive alias names", async function () {
        if (process.platform === "win32") this.skip();
        fs.symlinkSync("index.ts", path.join(root, "notes.txt"));
        fs.symlinkSync("index.ts", path.join(root, "credentials.json"));
        assert.ok((await handleReadProjectFile({ path: "notes.txt" }, root)).includes("SAFE_PROJECT_CONTENT"));
        assert.ok((await handleReadProjectFile({ path: "credentials.json" }, root)).startsWith("Refused:"));
    });

    it("handles dangling links without leaking target paths or breaking listings", async function () {
        if (process.platform === "win32") this.skip();
        fs.symlinkSync(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
        const result = await handleReadProjectFile({ path: "dangling.txt" }, root);
        assert.ok(result.startsWith("File not found:"));
        assert.ok(!result.includes(outside));
        assert.ok((await handleListDirectory({ path: "." }, root)).includes("index.ts"));
    });

    it("refuses FIFO reads and skips FIFO gitignore metadata without blocking", async function () {
        if (process.platform === "win32") this.skip();
        execFileSync("mkfifo", [path.join(root, "pipe.txt")]);
        execFileSync("mkfifo", [path.join(root, ".gitignore")]);
        assert.ok((await handleReadProjectFile({ path: "pipe.txt" }, root)).startsWith("Refused:"));
        assert.ok((await handleListDirectory({ path: "." }, root)).includes("index.ts"));
    });
});

describe("tools", () => {
    let tempDir: string;

    before(() => {
        // Create a temp directory as our fake workspace root
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-test-"));

        // Create test files and directories
        fs.writeFileSync(path.join(tempDir, "index.ts"), "const x = 1;\nconsole.log(x);\n");
        fs.writeFileSync(path.join(tempDir, "package.json"), '{"name": "test", "scripts": {"start": "node index.js"}}');

        // Create a file with many lines for truncation testing
        const manyLines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
        fs.writeFileSync(path.join(tempDir, "big-file.ts"), manyLines);

        // Create src directory with a file
        fs.mkdirSync(path.join(tempDir, "src"));
        fs.writeFileSync(path.join(tempDir, "src", "main.ts"), "export function main() {}");

        // Create nested directories
        fs.mkdirSync(path.join(tempDir, "src", "utils"));
        fs.writeFileSync(path.join(tempDir, "src", "utils", "helper.ts"), "export const helper = true;");

        // Create a node_modules dir (should be excluded from listing)
        fs.mkdirSync(path.join(tempDir, "node_modules"));
        fs.writeFileSync(path.join(tempDir, "node_modules", "foo.js"), "module.exports = {};");

        // Create a .git dir (should be excluded from listing)
        fs.mkdirSync(path.join(tempDir, ".git"));
        fs.writeFileSync(path.join(tempDir, ".git", "config"), "[core]");

        // Create a .env file (should be blocked from reading)
        fs.writeFileSync(path.join(tempDir, ".env"), "SECRET=abc123");
    });

    after(() => {
        // Clean up temp directory
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    describe("isBlockedFile", () => {
        it("blocks .env files", () => {
            assert.strictEqual(isBlockedFile(".env"), true);
            assert.strictEqual(isBlockedFile(".env.local"), true);
            assert.strictEqual(isBlockedFile(".env.production"), true);
            assert.strictEqual(isBlockedFile(".env.staging"), true);
        });

        it("blocks key and certificate files", () => {
            assert.strictEqual(isBlockedFile("server.pem"), true);
            assert.strictEqual(isBlockedFile("private.key"), true);
            assert.strictEqual(isBlockedFile("cert.pfx"), true);
            assert.strictEqual(isBlockedFile("cert.p12"), true);
        });

        it("blocks credential files", () => {
            assert.strictEqual(isBlockedFile("credentials.json"), true);
            assert.strictEqual(isBlockedFile("secret.yaml"), true);
            assert.strictEqual(isBlockedFile("secrets.json"), true);
            assert.strictEqual(isBlockedFile(".secrets"), true);
        });

        it("blocks SSH key files", () => {
            assert.strictEqual(isBlockedFile("id_rsa"), true);
            assert.strictEqual(isBlockedFile("id_ed25519"), true);
        });

        it("allows normal project files", () => {
            assert.strictEqual(isBlockedFile("package.json"), false);
            assert.strictEqual(isBlockedFile("tsconfig.json"), false);
            assert.strictEqual(isBlockedFile("src/index.ts"), false);
            assert.strictEqual(isBlockedFile("Dockerfile"), false);
            assert.strictEqual(isBlockedFile("README.md"), false);
        });
    });

    describe("PROJECT_TOOLS", () => {
        it("contains expected tools", () => {
            assert.strictEqual(PROJECT_TOOLS.length, 2);
            assert.strictEqual(PROJECT_TOOLS[0], READ_PROJECT_FILE_TOOL);
            assert.strictEqual(PROJECT_TOOLS[1], LIST_DIRECTORY_TOOL);
        });

        it("readProjectFile has correct schema", () => {
            assert.strictEqual(READ_PROJECT_FILE_TOOL.name, "readProjectFile");
            assert.ok(READ_PROJECT_FILE_TOOL.description);
            assert.ok(READ_PROJECT_FILE_TOOL.inputSchema);
        });

        it("listDirectory has correct schema", () => {
            assert.strictEqual(LIST_DIRECTORY_TOOL.name, "listDirectory");
            assert.ok(LIST_DIRECTORY_TOOL.description);
            assert.ok(LIST_DIRECTORY_TOOL.inputSchema);
        });
    });

    describe("handleReadProjectFile", () => {
        it("rejects path traversal", async () => {
            const result = await handleReadProjectFile({ path: "../../../etc/passwd" }, tempDir);
            assert.ok(result.includes("Refused"));
            assert.ok(result.includes("path traversal"));
        });

        it("rejects absolute paths", async () => {
            const result = await handleReadProjectFile({ path: "/etc/passwd" }, tempDir);
            assert.ok(result.includes("Refused"));
            assert.ok(result.includes("path traversal"));
        });

        it("rejects blocked files", async () => {
            const result = await handleReadProjectFile({ path: ".env" }, tempDir);
            assert.ok(result.includes("Refused"));
            assert.ok(result.includes("sensitive files"));
        });

        it("rejects blocked files in subdirectories", async () => {
            const result = await handleReadProjectFile({ path: "config/.env.local" }, tempDir);
            assert.ok(result.includes("Refused"));
            assert.ok(result.includes("sensitive files"));
        });

        it("returns file not found for missing files", async () => {
            const result = await handleReadProjectFile({ path: "nonexistent.ts" }, tempDir);
            assert.ok(result.includes("File not found"));
        });

        it("reads file successfully", async () => {
            const result = await handleReadProjectFile({ path: "index.ts" }, tempDir);
            assert.ok(result.includes("File: index.ts"));
            assert.ok(result.includes("const x = 1;"));
            assert.ok(result.includes("console.log(x);"));
        });

        it("reads nested file successfully", async () => {
            const result = await handleReadProjectFile({ path: "src/main.ts" }, tempDir);
            assert.ok(result.includes("File: src/main.ts"));
            assert.ok(result.includes("export function main()"));
        });

        it("truncates to maxLines", async () => {
            const result = await handleReadProjectFile({ path: "big-file.ts", maxLines: 10 }, tempDir);
            assert.ok(result.includes("Truncated"));
            assert.ok(result.includes("showing 10 of 300"));
        });

        it("caps maxLines at 200", async () => {
            const result = await handleReadProjectFile({ path: "big-file.ts", maxLines: 500 }, tempDir);
            assert.ok(result.includes("showing 200 of 300"));
        });
    });

    describe("handleListDirectory", function () {
        this.timeout(10_000);
        it("rejects path traversal", async () => {
            const result = await handleListDirectory({ path: "../../" }, tempDir);
            assert.ok(result.includes("Refused"));
            assert.ok(result.includes("path traversal"));
        });

        it("returns directory not found for missing dirs", async () => {
            const result = await handleListDirectory({ path: "nonexistent" }, tempDir);
            assert.ok(result.includes("Directory not found"));
        });

        it("lists directory entries", async () => {
            const result = await handleListDirectory({ path: ".", maxDepth: 0 }, tempDir);
            assert.ok(result.includes("Directory: ."));
            assert.ok(result.includes("src/"));
            assert.ok(result.includes("package.json"));
            assert.ok(result.includes("index.ts"));
        });

        it("skips excluded directories", async () => {
            const result = await handleListDirectory({ path: ".", maxDepth: 0 }, tempDir);
            assert.ok(!result.includes("node_modules"));
            assert.ok(!result.includes(".git/"));
            assert.ok(result.includes("src/"));
        });

        it("recurses into subdirectories", async () => {
            const result = await handleListDirectory({ path: ".", maxDepth: 2 }, tempDir);
            assert.ok(result.includes("src/"));
            assert.ok(result.includes("main.ts"));
            assert.ok(result.includes("utils/"));
            assert.ok(result.includes("helper.ts"));
        });

        it("caps maxDepth at hard limit", async () => {
            const [resultAtCap, resultOverCap] = await Promise.all([
                handleListDirectory({ path: ".", maxDepth: 3 }, tempDir),
                handleListDirectory({ path: ".", maxDepth: 100 }, tempDir),
            ]);
            assert.strictEqual(resultAtCap, resultOverCap);
        }).timeout(10_000);
    });

    describe("handleToolCall", () => {
        it("routes readProjectFile correctly", async () => {
            const call = {
                callId: "test-1",
                name: "readProjectFile",
                input: { path: "index.ts" },
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("File: index.ts"));
            assert.ok(result.includes("const x = 1;"));
        });

        it("routes listDirectory correctly", async () => {
            const call = {
                callId: "test-2",
                name: "listDirectory",
                input: { path: "src" },
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("Directory: src"));
        });

        it("returns unknown tool message for unrecognized tools", async () => {
            const call = {
                callId: "test-3",
                name: "unknownTool",
                input: {},
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("Unknown tool"));
            assert.ok(result.includes("unknownTool"));
        });

        it("returns error when readProjectFile input.path is missing", async () => {
            const call = {
                callId: "test-4",
                name: "readProjectFile",
                input: {},
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("Error"));
            assert.ok(result.includes("required"));
        });

        it("returns error when listDirectory input.path is missing", async () => {
            const call = {
                callId: "test-5",
                name: "listDirectory",
                input: {},
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("Error"));
            assert.ok(result.includes("required"));
        });

        it("returns error when input.path is null", async () => {
            const call = {
                callId: "test-6",
                name: "readProjectFile",
                input: { path: null },
            } as unknown as vscode.LanguageModelToolCallPart;

            const result = await handleToolCall(call, tempDir);
            assert.ok(result.includes("Error"));
            assert.ok(result.includes("required"));
        });
    });
});
