import * as vscode from "vscode";
import * as path from "path";
import { Errorable, failed } from "../utils/errorable";
import {
    AnalyzeRepositoryResult,
    DeploymentArtifacts,
    DeploymentResult,
    ExistingFilesCheckResult,
    ModuleAnalysisResult,
} from "./types";
import { logger } from "./logger";
import * as l10n from "@vscode/l10n";
import {
    analyzeRepo,
    generateDockerfile as sdkGenerateDockerfile,
    generateK8sManifests as sdkGenerateK8sManifests,
    formatErrorForLLM,
    type RepositoryAnalysis,
    type DockerfilePlan,
    type ManifestPlan,
} from "containerization-assist-mcp/sdk";

import { LMClient } from "./lmClient";
import { extractContent, parseManifestsFromLMResponse, fixManifestImageReferences } from "./contentParser";
import {
    checkExistingFiles,
    writeFile,
    getK8sManifestFolder,
    resolveK8sManifestFolder,
    resolveK8sManifestPath,
    writeK8sManifest,
    isExcludedModulePath,
    getEffectiveExcludedDirs,
} from "./fileOperations";
import {
    DOCKERFILE_SYSTEM_PROMPT,
    K8S_MANIFEST_SYSTEM_PROMPT,
    buildDockerfileUserPrompt,
    buildK8sManifestUserPrompt,
} from "./prompts";
import { PROJECT_TOOLS, handleToolCall } from "./tools";

export class ContainerAssistService {
    readonly lmClient: LMClient;

    constructor() {
        this.lmClient = new LMClient();
    }

    private handleSdkError(operation: string, error: unknown): Errorable<never> {
        logger.error(`${operation} exception`, error);
        return {
            succeeded: false,
            error: l10n.t("Failed to {0}: {1}", operation, String(error)),
        };
    }

    async isAvailable(): Promise<Errorable<boolean>> {
        try {
            const config = vscode.workspace.getConfiguration("aks");
            const isEnabled = config.get<boolean>("containerAssistEnabledPreview", true);

            if (!isEnabled) {
                const errorMsg = l10n.t(
                    "Container Assist is not enabled. Please enable 'aks.containerAssistEnabledPreview' in settings.",
                );
                return { succeeded: false, error: errorMsg };
            }

            return { succeeded: true, result: true };
        } catch (error) {
            logger.error("Failed to check availability", error);
            return {
                succeeded: false,
                error: l10n.t("Failed to check Container Assist availability: {0}", String(error)),
            };
        }
    }

    async checkExistingFiles(folderPath: string): Promise<ExistingFilesCheckResult> {
        return checkExistingFiles(folderPath);
    }

    async analyzeRepository(folderPath: string, signal?: AbortSignal): Promise<Errorable<AnalyzeRepositoryResult>> {
        try {
            const requestParams = { repositoryPath: folderPath };
            logger.toolRequest("analyzeRepo", requestParams);

            const result = await analyzeRepo(requestParams, { signal });

            if (!result.ok) {
                const errorMessage = formatErrorForLLM(result.error, result.guidance);
                logger.error("analyzeRepo failed", { error: result.error, guidance: result.guidance });
                return { succeeded: false, error: errorMessage };
            }

            const analysis: RepositoryAnalysis = result.value;
            logger.toolResponse("analyzeRepo", analysis);

            // Exclude static dirs plus the repo's .gitignore entries, so build-output
            // modules (e.g. Next.js `.next/`) from the SDK walker are filtered out.
            const excludedDirs = await getEffectiveExcludedDirs(folderPath);

            const modules: ModuleAnalysisResult[] = (analysis.modules || [])
                .filter((module) => {
                    if (isExcludedModulePath(module.modulePath, folderPath, excludedDirs)) {
                        logger.info(`Skipping module in excluded directory: ${module.modulePath}`);
                        return false;
                    }
                    return true;
                })
                .map((module) => ({
                    name: module.name,
                    modulePath: module.modulePath,
                    language: module.language,
                    framework: module.frameworks?.[0]?.name,
                    port: module.ports?.[0],
                    buildCommand: module.buildSystems?.[0]?.type,
                    dependencies: module.dependencies,
                    entryPoint: module.entryPoint,
                }));

            const isMonorepo = analysis.isMonorepo ?? modules.length > 1;

            return {
                succeeded: true,
                result: { modules, isMonorepo },
            };
        } catch (error) {
            return this.handleSdkError("analyze repository", error);
        }
    }

    async generateDockerfile(
        modulePath: string,
        moduleInfo: ModuleAnalysisResult,
        signal?: AbortSignal,
        token?: vscode.CancellationToken,
    ): Promise<Errorable<string>> {
        const lmResult = await this.lmClient.ensureModel();
        if (failed(lmResult)) {
            return lmResult;
        }

        try {
            const requestParams = {
                repositoryPath: modulePath,
                modulePath: modulePath,
                language: moduleInfo.language,
                framework: moduleInfo.framework,
                detectedDependencies: moduleInfo.dependencies,
            };
            logger.toolRequest("generateDockerfile", requestParams);

            const result = await sdkGenerateDockerfile(requestParams, { signal });

            if (!result.ok) {
                const errorMessage = formatErrorForLLM(result.error, result.guidance);
                logger.error("generateDockerfile failed", { error: result.error, guidance: result.guidance });
                return { succeeded: false, error: errorMessage };
            }

            const plan: DockerfilePlan = result.value;
            logger.toolResponse("generateDockerfile", plan);

            const dockerfileContent = await this.generateDockerfileWithLM(plan, modulePath, token);
            if (failed(dockerfileContent)) {
                return dockerfileContent;
            }

            const dockerfilePath = path.join(modulePath, "Dockerfile");
            await writeFile(dockerfilePath, dockerfileContent.result);

            return { succeeded: true, result: dockerfilePath };
        } catch (error) {
            return this.handleSdkError("generate Dockerfile", error);
        }
    }

    private async generateDockerfileWithLM(
        plan: DockerfilePlan,
        workspaceRoot: string,
        token?: vscode.CancellationToken,
    ): Promise<Errorable<string>> {
        const userPrompt = buildDockerfileUserPrompt(plan);
        const response = await this.lmClient.sendRequestWithTools(
            DOCKERFILE_SYSTEM_PROMPT,
            userPrompt,
            {
                tools: PROJECT_TOOLS,
                toolHandler: (call) => handleToolCall(call, workspaceRoot),
            },
            token,
        );

        if (failed(response)) {
            return response;
        }

        return {
            succeeded: true,
            result: extractContent(response.result, "dockerfile"),
        };
    }

    async generateManifests(
        modulePath: string,
        appName: string,
        moduleInfo: ModuleAnalysisResult,
        namespace: string,
        imageRepository?: string,
        signal?: AbortSignal,
        token?: vscode.CancellationToken,
        repositoryPath?: string,
    ): Promise<Errorable<string[]>> {
        const lmResult = await this.lmClient.ensureModel();
        if (failed(lmResult)) {
            return lmResult;
        }

        try {
            const targetNamespace = namespace || "default";
            const manifestFolder = getK8sManifestFolder();
            await resolveK8sManifestFolder(modulePath, manifestFolder, repositoryPath);

            const requestParams = {
                manifestType: "kubernetes" as const,
                repositoryPath: repositoryPath || modulePath,
                modulePath,
                name: appName,
                namespace: targetNamespace,
                language: moduleInfo.language as
                    "java" | "dotnet" | "javascript" | "typescript" | "python" | "rust" | "go" | "other" | undefined,
                ports: moduleInfo.port ? [moduleInfo.port] : undefined,
                detectedDependencies: moduleInfo.dependencies,
                entryPoint: moduleInfo.entryPoint,
            };
            logger.toolRequest("generateK8sManifests", requestParams);

            const result = await sdkGenerateK8sManifests(requestParams, { signal });

            if (!result.ok) {
                const errorMessage = formatErrorForLLM(result.error, result.guidance);
                logger.error("generateK8sManifests failed", { error: result.error, guidance: result.guidance });
                return { succeeded: false, error: errorMessage };
            }

            const plan: ManifestPlan = result.value;
            logger.toolResponse("generateK8sManifests", plan);

            const manifestsContent = await this.generateManifestsWithLM(
                plan,
                appName,
                targetNamespace,
                imageRepository,
                modulePath,
                token,
            );
            if (failed(manifestsContent)) {
                return manifestsContent;
            }

            // Reject the complete set before replacing any existing manifest.
            for (const manifest of manifestsContent.result) {
                await resolveK8sManifestPath(modulePath, manifestFolder, manifest.filename, repositoryPath);
            }
            const manifestPaths: string[] = [];
            for (const manifest of manifestsContent.result) {
                const manifestPath = await writeK8sManifest(
                    modulePath,
                    manifestFolder,
                    manifest.filename,
                    manifest.content,
                    repositoryPath,
                );
                manifestPaths.push(manifestPath);
            }

            return { succeeded: true, result: manifestPaths };
        } catch (error) {
            return this.handleSdkError("generate Kubernetes manifests", error);
        }
    }

    private async generateManifestsWithLM(
        plan: ManifestPlan,
        appName: string,
        namespace: string,
        imageRepository: string | undefined,
        workspaceRoot: string,
        token?: vscode.CancellationToken,
    ): Promise<Errorable<Array<{ filename: string; content: string }>>> {
        const userPrompt = buildK8sManifestUserPrompt(plan, appName, namespace, imageRepository);
        const response = await this.lmClient.sendRequestWithTools(
            K8S_MANIFEST_SYSTEM_PROMPT,
            userPrompt,
            {
                tools: PROJECT_TOOLS,
                toolHandler: (call) => handleToolCall(call, workspaceRoot),
            },
            token,
        );

        if (failed(response)) {
            return response;
        }

        const manifests = parseManifestsFromLMResponse(response.result, appName);
        const finalManifests = imageRepository ? fixManifestImageReferences(manifests, imageRepository) : manifests;
        return { succeeded: true, result: finalManifests };
    }

    async generateDeploymentFiles(
        folderPath: string,
        imageRepositoryFor?: (moduleName: string) => string | undefined,
        namespace?: string,
        signal?: AbortSignal,
        token?: vscode.CancellationToken,
        onProgress?: (message: string) => void,
        artifacts: DeploymentArtifacts = { dockerfile: true, manifests: true },
    ): Promise<Errorable<DeploymentResult>> {
        const reportProgress = (message: string) => onProgress?.(message);

        const existingFiles = await this.checkExistingFiles(folderPath);

        // Skip an artifact if it wasn't requested, or if it already exists on disk.
        const skipDockerfile = !artifacts.dockerfile || existingFiles.hasDockerfile;
        const skipK8sManifests = !artifacts.manifests || existingFiles.hasK8sManifests;

        // Requested artifacts that already exist on disk are preserved (not regenerated).
        const preserved = [
            artifacts.dockerfile && existingFiles.hasDockerfile && "Dockerfile",
            artifacts.manifests && existingFiles.hasK8sManifests && "Kubernetes manifests",
        ].filter(Boolean) as string[];

        if (skipDockerfile && skipK8sManifests) {
            if (preserved.length > 0) {
                vscode.window.showInformationMessage(
                    l10n.t("Deployment files already exist ({0}). No new files generated.", preserved.join(", ")),
                );
            }
            return {
                succeeded: true,
                result: { generatedFiles: [] },
            };
        }

        if (preserved.length > 0) {
            vscode.window.showInformationMessage(l10n.t("Existing {0} will be preserved.", preserved.join(", ")));
        }

        const lmResult = await this.lmClient.ensureModel();
        if (failed(lmResult)) {
            logger.error("Language Model not available", lmResult.error);
            return lmResult;
        }

        const analysisResult = await this.analyzeRepository(folderPath, signal);
        if (failed(analysisResult)) {
            logger.error("Workflow failed at analysis step", analysisResult.error);
            return analysisResult;
        }

        const { modules } = analysisResult.result;

        if (modules.length === 0) {
            return {
                succeeded: false,
                error: l10n.t("No modules detected in repository. Unable to generate deployment files."),
            };
        }

        const allGeneratedFiles: string[] = [];
        const allManifestPaths: string[] = [];

        if (!skipK8sManifests) {
            try {
                const manifestFolder = getK8sManifestFolder();
                for (const module of modules) {
                    await resolveK8sManifestFolder(module.modulePath, manifestFolder, folderPath);
                }
            } catch (error) {
                return this.handleSdkError("validate Kubernetes manifest folders", error);
            }
        }

        if (!skipDockerfile) {
            for (const module of modules) {
                reportProgress(l10n.t("Generating Dockerfile for {0}...", module.name));
                const dockerfileResult = await this.generateDockerfile(module.modulePath, module, signal, token);
                if (failed(dockerfileResult)) {
                    logger.error(
                        `Workflow failed at Dockerfile step for module: ${module.name}`,
                        dockerfileResult.error,
                    );
                    return dockerfileResult;
                }
                allGeneratedFiles.push(dockerfileResult.result);
            }
        }

        if (!skipK8sManifests) {
            if (modules.length > 1 && imageRepositoryFor) {
                const resolvedRepos = modules.map((m) => imageRepositoryFor(m.name)).filter(Boolean);
                const allIdentical = resolvedRepos.length > 1 && new Set(resolvedRepos).size === 1;
                if (allIdentical) {
                    vscode.window.showWarningMessage(
                        l10n.t(
                            "Multiple modules were detected but a single image reference ({0}) will be used for all of them. Update the generated manifests if each module needs a distinct image.",
                            resolvedRepos[0]!,
                        ),
                    );
                }
            }

            for (const module of modules) {
                const manifestAppName = module.name;
                reportProgress(l10n.t("Generating Kubernetes manifests for {0}...", module.name));
                const manifestNamespace = namespace || "default";
                const imageRepository = imageRepositoryFor?.(manifestAppName);
                const manifestsResult = await this.generateManifests(
                    module.modulePath,
                    manifestAppName,
                    module,
                    manifestNamespace,
                    imageRepository,
                    signal,
                    token,
                    folderPath,
                );
                if (failed(manifestsResult)) {
                    logger.error(`Workflow failed at manifests step for module: ${module.name}`, manifestsResult.error);
                    return manifestsResult;
                }
                allGeneratedFiles.push(...manifestsResult.result);
                allManifestPaths.push(...manifestsResult.result);
            }
        }

        const primaryModuleName = modules[0]?.name;

        return {
            succeeded: true,
            result: {
                generatedFiles: allGeneratedFiles,
                manifestPaths: allManifestPaths,
                primaryModuleName,
            },
        };
    }
}
