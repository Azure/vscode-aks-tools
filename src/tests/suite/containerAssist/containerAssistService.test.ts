import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";
import * as sinon from "sinon";
import { ContainerAssistService } from "../../../commands/aksContainerAssist/containerAssistService";
import { ModuleAnalysisResult } from "../../../commands/aksContainerAssist/types";
import * as sdk from "containerization-assist-mcp/sdk";
import * as prompts from "../../../commands/aksContainerAssist/prompts";
import * as fileOperations from "../../../commands/aksContainerAssist/fileOperations";

describe("ContainerAssistService", () => {
    let sandbox: sinon.SinonSandbox;
    let service: ContainerAssistService;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        service = new ContainerAssistService();
    });

    afterEach(() => {
        sandbox.restore();
    });

    describe("isAvailable", () => {
        it("returns error when disabled", async () => {
            sandbox.stub(vscode.workspace, "getConfiguration").returns({
                get: sandbox.stub().returns(false),
            } as Partial<vscode.WorkspaceConfiguration> as vscode.WorkspaceConfiguration);

            const result = await service.isAvailable();

            assert.strictEqual(result.succeeded, false);
            assert.ok(result.error?.includes("Container Assist is not enabled"));
        });

        it("returns success when enabled", async () => {
            sandbox.stub(vscode.workspace, "getConfiguration").returns({
                get: sandbox.stub().returns(true),
            } as Partial<vscode.WorkspaceConfiguration> as vscode.WorkspaceConfiguration);

            const result = await service.isAvailable();

            assert.strictEqual(result.succeeded, true);
        });
    });

    describe("analyzeRepository", () => {
        it("returns error when SDK fails", async () => {
            const nonExistentPath = path.join(os.tmpdir(), "nonexistent-test-path");

            const result = await service.analyzeRepository(nonExistentPath);

            assert.strictEqual(result.succeeded, false);
            assert.ok(result.error);
        });
    });

    describe("generateDockerfile", () => {
        it("returns error when LM not available", async function () {
            this.timeout(10_000);
            sandbox.stub(vscode.lm, "selectChatModels").resolves([]);
            const moduleInfo: ModuleAnalysisResult = {
                name: "test-module",
                modulePath: "/test/path",
                language: "javascript",
                framework: "express",
            };

            const result = await service.generateDockerfile("/test/path", moduleInfo);

            assert.strictEqual(result.succeeded, false);
            assert.ok(
                result.error?.includes("Language Model") ||
                    result.error?.includes("Failed to") ||
                    result.error?.includes("Copilot"),
            );
        });
    });

    describe("generateManifests", () => {
        for (const mode of [
            "traversal",
            "directory-link",
            "folder-file",
            "file-link",
            "later-link",
            "later-directory",
            "safe",
        ] as const) {
            it(`contains generated writes for ${mode} destinations`, async function () {
                if (mode === "file-link" && process.platform === "win32") this.skip();
                const temp = fs.mkdtempSync(path.join(os.tmpdir(), "service-manifests-"));
                try {
                    const modulePath = path.join(temp, "module");
                    const outside = path.join(temp, "outside");
                    fs.mkdirSync(modulePath);
                    fs.mkdirSync(outside);
                    const sentinel = path.join(outside, "deployment.yaml");
                    fs.writeFileSync(sentinel, "outside sentinel");
                    if (mode === "directory-link") {
                        fs.symlinkSync(
                            outside,
                            path.join(modulePath, "k8s"),
                            process.platform === "win32" ? "junction" : "dir",
                        );
                    } else if (mode === "folder-file") {
                        fs.writeFileSync(path.join(modulePath, "k8s"), "not a directory");
                    } else if (mode === "later-link" || mode === "later-directory") {
                        fs.mkdirSync(path.join(modulePath, "k8s"));
                        fs.writeFileSync(path.join(modulePath, "k8s", "deployment.yaml"), "original deployment");
                        if (mode === "later-link") {
                            fs.symlinkSync(
                                outside,
                                path.join(modulePath, "k8s", "service.yaml"),
                                process.platform === "win32" ? "junction" : "dir",
                            );
                        } else {
                            fs.mkdirSync(path.join(modulePath, "k8s", "service.yaml"));
                        }
                    } else if (mode === "file-link") {
                        fs.mkdirSync(path.join(modulePath, "k8s"));
                        fs.symlinkSync(sentinel, path.join(modulePath, "k8s", "deployment.yaml"));
                    }
                    const folder = mode === "traversal" ? "../outside" : mode === "safe" ? "deploy/k8s" : "k8s";
                    sandbox.stub(vscode.workspace, "isTrusted").value(true);
                    sandbox.stub(vscode.workspace, "getConfiguration").returns({
                        get: (key: string, fallback: unknown) => (key === "k8sManifestFolder" ? folder : fallback),
                    } as unknown as vscode.WorkspaceConfiguration);
                    sandbox
                        .stub(service.lmClient, "ensureModel")
                        .resolves({ succeeded: true, result: {} as vscode.LanguageModelChat });
                    const generate = sandbox
                        .stub(sdk, "generateK8sManifests")
                        .resolves({ ok: true, value: {} } as never);
                    sandbox.stub(prompts, "buildK8sManifestUserPrompt").returns("test prompt");
                    sandbox.stub(service.lmClient, "sendRequestWithTools").resolves({
                        succeeded: true,
                        result: '<content filename="deployment.yaml">apiVersion: v1\nkind: ConfigMap\n</content><content filename="service.yaml">apiVersion: v1\nkind: Service\n</content>',
                    });
                    const result = await service.generateManifests(
                        modulePath,
                        "test",
                        { name: "test", modulePath },
                        "default",
                    );
                    if (mode === "safe") {
                        assert.ok(result.succeeded, result.succeeded ? "" : result.error);
                        assert.deepStrictEqual(result.result, [
                            path.join(modulePath, "deploy", "k8s", "deployment.yaml"),
                            path.join(modulePath, "deploy", "k8s", "service.yaml"),
                        ]);
                        assert.ok(fs.readFileSync(result.result[0], "utf8").includes("kind: ConfigMap"));
                    } else {
                        assert.ok(!result.succeeded);
                        assert.ok(
                            result.error.includes(
                                mode === "later-directory"
                                    ? "Invalid Kubernetes manifest destination"
                                    : "Invalid k8sManifestFolder",
                            ),
                        );
                        if (mode === "traversal" || mode === "directory-link" || mode === "folder-file") {
                            sinon.assert.notCalled(generate);
                        }
                        if (mode === "later-link" || mode === "later-directory") {
                            assert.strictEqual(
                                fs.readFileSync(path.join(modulePath, "k8s", "deployment.yaml"), "utf8"),
                                "original deployment",
                            );
                            assert.deepStrictEqual(fs.readdirSync(path.join(modulePath, "k8s")).sort(), [
                                "deployment.yaml",
                                "service.yaml",
                            ]);
                        }
                    }
                    assert.strictEqual(fs.readFileSync(sentinel, "utf8"), "outside sentinel");
                    assert.deepStrictEqual(fs.readdirSync(outside), ["deployment.yaml"]);
                } finally {
                    fs.rmSync(temp, { recursive: true, force: true });
                }
            });
        }

        it("returns error when LM not available", async function () {
            this.timeout(10_000);
            sandbox.stub(vscode.lm, "selectChatModels").resolves([]);
            const moduleInfo: ModuleAnalysisResult = {
                name: "test-module",
                modulePath: "/test/path",
            };

            const result = await service.generateManifests("/test/path", "test-app", moduleInfo, "default");

            assert.strictEqual(result.succeeded, false);
            assert.ok(
                result.error?.includes("Language Model") ||
                    result.error?.includes("Failed to") ||
                    result.error?.includes("Copilot"),
            );
        });
    });

    describe("selectModel (via lmClient)", () => {
        it("returns error when no models found", async () => {
            sandbox.stub(vscode.lm, "selectChatModels").resolves([]);

            const result = await service.lmClient.selectModel();

            assert.strictEqual(result.succeeded, false);
            assert.ok(result.error?.includes("No Language Model") || result.error?.includes("Copilot"));
        });

        it("returns model when available", async () => {
            const mockModel = {
                id: "test-model-id",
                name: "Test Model",
                vendor: "copilot",
                family: "gpt-4o",
            } as vscode.LanguageModelChat;
            sandbox.stub(vscode.lm, "selectChatModels").resolves([mockModel]);

            const result = await service.lmClient.selectModel(false);

            assert.strictEqual(result.succeeded, true);
            if (result.succeeded) {
                assert.strictEqual(result.result.id, "test-model-id");
            }
        });

        it("shows QuickPick for multiple models", async () => {
            const mockModels = [
                { id: "model-1", name: "Model 1", vendor: "copilot", family: "gpt-4o" },
                { id: "model-2", name: "Model 2", vendor: "copilot", family: "gpt-4" },
            ] as vscode.LanguageModelChat[];
            sandbox.stub(vscode.lm, "selectChatModels").resolves(mockModels);
            sandbox.stub(vscode.window, "showQuickPick").resolves({
                label: "Model 2",
                model: mockModels[1],
            } as unknown as vscode.QuickPickItem);

            const result = await service.lmClient.selectModel(true);

            assert.strictEqual(result.succeeded, true);
            if (result.succeeded) {
                assert.strictEqual(result.result.id, "model-2");
            }
        });
    });

    describe("generateDeploymentFiles workflow", () => {
        beforeEach(() => {
            // Existing orchestration fixtures use synthetic /test/path modules.
            sandbox.stub(fileOperations, "resolveK8sManifestFolder").resolves("/test/path/k8s");
        });

        it("validates every module folder before generating any Dockerfiles", async () => {
            (fileOperations.resolveK8sManifestFolder as sinon.SinonStub).callThrough();
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-preflight-"));
            try {
                const first = path.join(root, "first");
                const second = path.join(root, "second");
                fs.mkdirSync(first);
                fs.mkdirSync(second);
                fs.writeFileSync(path.join(second, "k8s"), "not a directory");
                sandbox.stub(vscode.workspace, "isTrusted").value(true);
                sandbox
                    .stub(vscode.workspace, "getConfiguration")
                    .returns({ get: () => "k8s" } as unknown as vscode.WorkspaceConfiguration);
                sandbox.stub(service, "checkExistingFiles").resolves({ hasDockerfile: false, hasK8sManifests: false });
                sandbox
                    .stub(service.lmClient, "ensureModel")
                    .resolves({ succeeded: true, result: {} as vscode.LanguageModelChat });
                sandbox.stub(service, "analyzeRepository").resolves({
                    succeeded: true,
                    result: {
                        modules: [
                            { name: "first", modulePath: first },
                            { name: "second", modulePath: second },
                        ],
                        isMonorepo: true,
                    },
                });
                const dockerfile = sandbox.stub(service, "generateDockerfile");
                const manifests = sandbox.stub(service, "generateManifests");
                const result = await service.generateDeploymentFiles(root);
                assert.ok(!result.succeeded);
                assert.ok(result.error.includes("expected a directory"));
                sinon.assert.notCalled(dockerfile);
                sinon.assert.notCalled(manifests);
                assert.deepStrictEqual(fs.readdirSync(first), []);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
        it("returns success when all files exist", async () => {
            sandbox.stub(service, "checkExistingFiles").resolves({
                hasDockerfile: true,
                hasK8sManifests: true,
                dockerfilePath: "/test/path/Dockerfile",
                k8sManifestPaths: ["/test/path/k8s/deployment.yaml"],
            });
            const infoStub = sandbox.stub(vscode.window, "showInformationMessage");

            const result = await service.generateDeploymentFiles("/test/path");

            assert.strictEqual(result.succeeded, true);
            if (result.succeeded) {
                assert.strictEqual(result.result.generatedFiles.length, 0);
            }
            assert.ok(infoStub.calledOnce);
        });

        it("preserves existing files and generates missing ones", async () => {
            sandbox.stub(service, "checkExistingFiles").resolves({
                hasDockerfile: true,
                hasK8sManifests: false,
                dockerfilePath: "/test/path/Dockerfile",
            });
            const infoStub = sandbox.stub(vscode.window, "showInformationMessage");
            const mockModel = {
                id: "test",
                name: "Test",
                vendor: "copilot",
                family: "gpt-4o",
            } as vscode.LanguageModelChat;
            sandbox.stub(service.lmClient, "selectModel").resolves({ succeeded: true, result: mockModel });
            sandbox.stub(service, "analyzeRepository").resolves({
                succeeded: true,
                result: {
                    modules: [{ name: "test", modulePath: "/test/path", language: "javascript" }],
                    isMonorepo: false,
                },
            });
            const dockerfileStub = sandbox.stub(service, "generateDockerfile");
            sandbox.stub(service, "generateManifests").resolves({
                succeeded: true,
                result: ["/test/path/k8s/deployment.yaml"],
            });

            const result = await service.generateDeploymentFiles("/test/path");

            assert.strictEqual(result.succeeded, true);
            assert.ok(infoStub.calledOnce);
            assert.ok(infoStub.firstCall.args[0].includes("preserved"));
            assert.ok(dockerfileStub.notCalled, "Dockerfile generation should be skipped");
        });

        it("stops on LM unavailable", async () => {
            sandbox.stub(service, "checkExistingFiles").resolves({
                hasDockerfile: false,
                hasK8sManifests: false,
            });
            sandbox.stub(service.lmClient, "selectModel").resolves({
                succeeded: false,
                error: "No LM available",
            });
            const analyzeStub = sandbox.stub(service, "analyzeRepository");

            const result = await service.generateDeploymentFiles("/test/path");

            assert.strictEqual(result.succeeded, false);
            assert.strictEqual(result.error, "No LM available");
            assert.ok(analyzeStub.notCalled);
        });

        it("stops on analysis failure", async () => {
            sandbox.stub(service, "checkExistingFiles").resolves({
                hasDockerfile: false,
                hasK8sManifests: false,
            });
            const mockModel = {
                id: "test",
                name: "Test",
                vendor: "copilot",
                family: "gpt-4o",
            } as vscode.LanguageModelChat;
            sandbox.stub(service.lmClient, "selectModel").resolves({ succeeded: true, result: mockModel });
            const analyzeStub = sandbox.stub(service, "analyzeRepository").resolves({
                succeeded: false,
                error: "Analysis failed",
            });
            const dockerfileStub = sandbox.stub(service, "generateDockerfile");

            const result = await service.generateDeploymentFiles("/test/path");

            assert.strictEqual(result.succeeded, false);
            assert.strictEqual(result.error, "Analysis failed");
            assert.ok(analyzeStub.calledOnce);
            assert.ok(dockerfileStub.notCalled);
        });

        it("stops on dockerfile failure", async () => {
            sandbox.stub(service, "checkExistingFiles").resolves({
                hasDockerfile: false,
                hasK8sManifests: false,
            });
            const mockModel = {
                id: "test",
                name: "Test",
                vendor: "copilot",
                family: "gpt-4o",
            } as vscode.LanguageModelChat;
            sandbox.stub(service.lmClient, "selectModel").resolves({ succeeded: true, result: mockModel });
            sandbox.stub(service, "analyzeRepository").resolves({
                succeeded: true,
                result: {
                    modules: [{ name: "test", modulePath: "/test/path", language: "javascript" }],
                    isMonorepo: false,
                },
            });
            sandbox.stub(service, "generateDockerfile").resolves({
                succeeded: false,
                error: "Dockerfile generation failed",
            });
            const manifestsStub = sandbox.stub(service, "generateManifests");

            const result = await service.generateDeploymentFiles("/test/path");

            assert.strictEqual(result.succeeded, false);
            assert.strictEqual(result.error, "Dockerfile generation failed");
            assert.ok(manifestsStub.notCalled);
        });
    });
});
