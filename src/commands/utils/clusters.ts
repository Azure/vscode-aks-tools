import * as azcs from "@azure/arm-containerservice";
import * as fs from "fs";
import * as yaml from "js-yaml";
import * as path from "path";
import { dirSync } from "tmp";
import { AuthenticationSession, QuickPickItem, authentication } from "vscode";
import * as vscode from "vscode";
import {
    API,
    APIAvailable,
    CloudExplorerV1,
    ClusterExplorerV1,
    ConfigurationV1,
    KubectlV1,
    extension,
} from "vscode-kubernetes-tools-api";
import { getReadySessionProvider, getTokenInfo } from "../../auth/azureAuth";
import { ReadyAzureSessionProvider, TokenInfo } from "../../auth/types";
import { AksClusterTreeNode } from "../../tree/aksClusterTreeItem";
import { SubscriptionTreeNode, isSubscriptionTreeNode } from "../../tree/subscriptionTreeItem";
import { getAksClient, getMonitorClient, listAll } from "./arm";
import { Errorable, map as errmap, failed, getErrorMessage, succeeded } from "./errorable";
import { getKubeloginBinaryPath } from "./helper/kubeloginDownload";
import { longRunning } from "./host";
import { invokeKubectlCommandArgs } from "./kubectl";
import { isValidK8sName, validateK8sName, validateK8sNames } from "./kubernetesNames";
import { withOptionalTempFile } from "./tempfile";
import { getResources } from "./azureResources";
import { ClusterFilter } from "./config";
import { DiagnosticSettingsResource } from "@azure/arm-monitor";
import { parseResource } from "../../azure-api-utils";
import * as k8s from "vscode-kubernetes-tools-api";
import * as l10n from "@vscode/l10n";
import {
    createKubernetesClient,
    normalizeArmKubeconfigUserAuth,
    replaceKubeconfigUserAuthWithToken,
} from "./kubernetesClient";
import { CoreV1Api, Observable, type ObservableMiddleware, type V1Namespace } from "@kubernetes/client-node";

export interface KubernetesClusterInfo {
    readonly name: string;
    readonly kubeconfigYaml: string;
}

// First-party AKS server application ID, shared across Azure environments.
const aksServerApplicationId = "6dae42f8-4368-4678-94ff-3960e28e3630";

/**
 * A managed cluster with the name and location properties guaranteed to be defined.
 */
export type DefinedManagedCluster = azcs.ManagedCluster &
    Required<Pick<azcs.ManagedCluster, "id" | "name" | "location">>;

export type ClusterQuickPickItem = QuickPickItem & { Cluster: ClusterFilter };

export async function getKubernetesClusterInfo(
    sessionProvider: ReadyAzureSessionProvider,
    commandTarget: unknown,
    cloudExplorer: APIAvailable<CloudExplorerV1>,
    clusterExplorer: APIAvailable<ClusterExplorerV1>,
): Promise<Errorable<KubernetesClusterInfo>> {
    // See if this is an AKS cluster, and if so, download the credentials for it.
    const clusterNode = getAksClusterTreeNode(commandTarget, cloudExplorer);
    if (succeeded(clusterNode)) {
        const properties = await longRunning(`Getting properties for cluster ${clusterNode.result.name}.`, () =>
            getManagedCluster(
                sessionProvider,
                clusterNode.result.subscriptionId,
                clusterNode.result.resourceGroupName,
                clusterNode.result.name,
            ),
        );
        if (failed(properties)) {
            return properties;
        }

        const kubeconfigYaml = await getKubeconfigYaml(
            sessionProvider,
            clusterNode.result.subscriptionId,
            clusterNode.result.resourceGroupName,
            properties.result,
        );
        if (failed(kubeconfigYaml)) {
            return kubeconfigYaml;
        }

        const result = {
            name: clusterNode.result.name,
            kubeconfigYaml: kubeconfigYaml.result,
        };

        return { succeeded: true, result };
    }

    const configuration = await extension.configuration.v1;
    if (!configuration.available) {
        return { succeeded: false, error: "Unable to retrieve kubeconfig: configuration API unavailable." };
    }

    // Not an AKS cluster. This should be a cluster-explorer node. Verify:
    const explorerCluster = clusterExplorer.api.resolveCommandTarget(
        commandTarget,
    ) as ClusterExplorerV1.ClusterExplorerContextNode;
    if (explorerCluster === undefined) {
        return { succeeded: false, error: "This command should only apply to active cluster nodes." };
    }

    const kubeconfigPath = getPath(await configuration.api.getKubeconfigPath());
    const resolvedKubeconfigPath = resolveKubeconfigPathForCluster(kubeconfigPath, explorerCluster.name);
    if (failed(resolvedKubeconfigPath)) {
        return resolvedKubeconfigPath;
    }

    const result = {
        name: explorerCluster.name,
        kubeconfigYaml: fs.readFileSync(resolvedKubeconfigPath.result, "utf8"),
    };

    return { succeeded: true, result };
}

function getPath(kubeconfigPath: ConfigurationV1.KubeconfigPath): string {
    // Get the path of the kubeconfig file used by the cluster explorer.
    // See: https://github.com/vscode-kubernetes-tools/vscode-kubernetes-tools/blob/master/docs/extending/configuration.md#detecting-the-kubernetes-configuration
    switch (kubeconfigPath.pathType) {
        case "host":
            return kubeconfigPath.hostPath;
        case "wsl":
            return kubeconfigPath.wslPath;
    }
}

/**
 * Handles multi-path kubeconfig strings (e.g. path1:path2 on Linux, path1;path2 on Windows).
 * Returns the path to the file containing the specified cluster context.
 */
function resolveKubeconfigPathForCluster(kubeconfigPath: string, clusterName: string): Errorable<string> {
    const paths = kubeconfigPath.split(path.delimiter);

    for (const p of paths) {
        const trimmedPath = p.trim();
        if (!trimmedPath || !fs.existsSync(trimmedPath)) {
            continue;
        }

        try {
            const content = fs.readFileSync(trimmedPath, "utf8");
            const config = yaml.load(content) as { contexts?: Array<{ name: string }> };

            if (config?.contexts?.some((ctx) => ctx.name === clusterName)) {
                return { succeeded: true, result: trimmedPath };
            }
        } catch {
            continue;
        }
    }

    return {
        succeeded: false,
        error: `No kubeconfig file containing context "${clusterName}" found in paths: ${kubeconfigPath}`,
    };
}

export function getAksClusterTreeNode(
    commandTarget: unknown,
    cloudExplorer: API<CloudExplorerV1>,
): Errorable<AksClusterTreeNode> {
    if (!cloudExplorer.available) {
        return { succeeded: false, error: "Cloud explorer is unavailable." };
    }

    const cloudTarget = cloudExplorer.api.resolveCommandTarget(
        commandTarget,
    ) as CloudExplorerV1.CloudExplorerResourceNode;

    const isClusterTarget =
        cloudTarget !== undefined &&
        cloudTarget.cloudName === "Azure" &&
        cloudTarget.cloudResource?.nodeType === "cluster";

    if (!isClusterTarget) {
        return { succeeded: false, error: "This command only applies to AKS clusters." };
    }

    return { succeeded: true, result: cloudTarget.cloudResource };
}

export function getAksClusterSubscriptionNode(
    commandTarget: unknown,
    cloudExplorer: API<CloudExplorerV1>,
): Errorable<SubscriptionTreeNode> {
    if (isSubscriptionTreeNode(commandTarget)) {
        return { succeeded: true, result: commandTarget };
    }

    if (!cloudExplorer.available) {
        return { succeeded: false, error: "Cloud explorer is unavailable." };
    }

    const cloudTarget = cloudExplorer.api.resolveCommandTarget(
        commandTarget,
    ) as CloudExplorerV1.CloudExplorerResourceNode;

    const isAKSSubscriptionTarget =
        cloudTarget !== undefined &&
        cloudTarget.cloudName === "Azure" &&
        cloudTarget.cloudResource?.nodeType === "subscription";

    if (!isAKSSubscriptionTarget) {
        return { succeeded: false, error: "This command only applies to AKS subscription." };
    }

    return { succeeded: true, result: cloudTarget.cloudResource };
}

export async function getKubeconfigYaml(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    managedCluster: DefinedManagedCluster,
): Promise<Errorable<string>> {
    const client = getAksClient(sessionProvider, subscriptionId);
    return managedCluster.aadProfile
        ? getAadKubeconfig(client, resourceGroup, managedCluster.name)
        : getNonAadKubeconfig(client, resourceGroup, managedCluster.name);
}

export async function getKubernetesClientKubeconfigYaml(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    managedCluster: DefinedManagedCluster,
): Promise<Errorable<string>> {
    const client = getAksClient(sessionProvider, subscriptionId);
    const aadProfile = managedCluster.aadProfile;
    if (aadProfile && aadProfile.managed !== true) {
        return { succeeded: false, error: "Direct Kubernetes API access does not support legacy AKS AAD clusters." };
    }
    if (aadProfile?.tenantID && aadProfile.tenantID.toLowerCase() !== sessionProvider.selectedTenant.id.toLowerCase()) {
        return { succeeded: false, error: "The AKS cluster belongs to a different Microsoft Entra tenant." };
    }

    const kubeconfig = managedCluster.aadProfile
        ? await getRawAadKubeconfig(client, resourceGroup, managedCluster.name)
        : await getNonAadKubeconfig(client, resourceGroup, managedCluster.name);
    if (failed(kubeconfig)) return kubeconfig;
    if (!managedCluster.aadProfile) return normalizeArmKubeconfigUserAuth(kubeconfig.result);

    const session = await sessionProvider.getAuthSession({ scopes: [`${aksServerApplicationId}/.default`] });
    if (failed(session)) {
        return {
            succeeded: false,
            error: `Failed to retrieve Microsoft authentication session for AKS: ${session.error}`,
        };
    }

    return replaceKubeconfigUserAuthWithToken(kubeconfig.result, session.result.accessToken);
}

export async function getClusterKubeconfig(
    treeNode: Pick<AksClusterTreeNode, "subscriptionId" | "resourceGroupName" | "name">,
): Promise<string | undefined> {
    const sessionProvider = await getReadySessionProvider();
    if (failed(sessionProvider)) {
        vscode.window.showErrorMessage(sessionProvider.error);
        return;
    }

    const properties = await longRunning(l10n.t(`Getting properties for cluster {0}.`, treeNode.name), () =>
        getManagedCluster(sessionProvider.result, treeNode.subscriptionId, treeNode.resourceGroupName, treeNode.name),
    );
    if (failed(properties)) {
        vscode.window.showErrorMessage(properties.error);
        return undefined;
    }

    const kubeconfig = await longRunning(l10n.t(`Retrieving kubeconfig for cluster {0}.`, treeNode.name), () =>
        getKubeconfigYaml(
            sessionProvider.result,
            treeNode.subscriptionId,
            treeNode.resourceGroupName,
            properties.result,
        ),
    );

    if (failed(kubeconfig)) {
        vscode.window.showErrorMessage(kubeconfig.error);
        return undefined;
    }

    return kubeconfig.result;
}

/**
 * Takes a raw kubeconfig YAML string (e.g. from `kubectl config view --minify --flatten`)
 * and, if its exec credential block is an AKS kubelogin block, replaces the
 * Azure CLI credential with a VS Code-managed cached token. This allows kubectl
 * commands to work without requiring `az` or a system `kubelogin` on the PATH.
 *
 * If the kubeconfig has no exec block, or no AKS-specific `--server-id` argument,
 * the original YAML is returned unchanged.
 */
export async function getAuthenticatedKubeconfigYaml(rawKubeconfigYaml: string): Promise<Errorable<string>> {
    let kubeconfigObj: KubeConfig;
    try {
        kubeconfigObj = yaml.load(rawKubeconfigYaml) as KubeConfig;
    } catch (e) {
        return { succeeded: false, error: `Failed to parse kubeconfig YAML: ${e}` };
    }

    const execBlock = kubeconfigObj?.users?.[0]?.user?.exec;
    if (!execBlock?.args?.includes("--server-id")) {
        // Not an AKS AAD kubelogin config — return unchanged.
        return { succeeded: true, result: rawKubeconfigYaml };
    }

    const execOptions = readExecOptions(execBlock.args);
    if (!execOptions.serverId || !execOptions.tenantId) {
        return { succeeded: true, result: rawKubeconfigYaml };
    }

    const scopes = [`${execOptions.serverId}/.default`, `VSCODE_TENANT:${execOptions.tenantId}`];
    let session: AuthenticationSession;
    try {
        session = await authentication.getSession("microsoft", scopes, { createIfNone: true });
    } catch (e) {
        return {
            succeeded: false,
            error: `Failed to retrieve Microsoft authentication session for AKS: ${getErrorMessage(e)}`,
        };
    }

    const tokenInfo = getTokenInfo(session);
    if (failed(tokenInfo)) return tokenInfo;

    const cacheDir = storeCachedAadToken(tokenInfo.result, execOptions);
    if (failed(cacheDir)) return cacheDir;

    const kubeloginPath = await getKubeloginBinaryPath();
    if (failed(kubeloginPath)) return kubeloginPath;

    execBlock.command = kubeloginPath.result;
    execBlock.args = buildExecOptionsWithCache(execOptions, cacheDir.result);

    return { succeeded: true, result: yaml.dump(kubeconfigObj) };
}

async function getNonAadKubeconfig(
    client: azcs.ContainerServiceClient,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    let clusterUserCredentials: azcs.CredentialResults;

    try {
        clusterUserCredentials = await client.managedClusters.listClusterUserCredentials(resourceGroup, clusterName);
    } catch (e) {
        return {
            succeeded: false,
            error: `Failed to retrieve user credentials for non-AAD cluster ${clusterName}: ${e}`,
        };
    }

    return getClusterUserKubeconfig(clusterUserCredentials, clusterName);
}

async function getRawAadKubeconfig(
    client: azcs.ContainerServiceClient,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    try {
        const credentials = await client.managedClusters.listClusterUserCredentials(resourceGroup, clusterName, {
            format: azcs.KnownFormat.Exec,
        });
        return getClusterUserKubeconfig(credentials, clusterName);
    } catch (error) {
        return {
            succeeded: false,
            error: `Failed to retrieve user credentials for AAD cluster ${clusterName}: ${getErrorMessage(error)}`,
        };
    }
}

type KubeConfigExecBlock = {
    command: string;
    args: string[];
};

type KubeConfigUser = {
    user: {
        exec: KubeConfigExecBlock;
    };
};

type KubeConfig = {
    users: KubeConfigUser[];
};

async function getAadKubeconfig(
    client: azcs.ContainerServiceClient,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    let clusterUserCredentials: azcs.CredentialResults;

    try {
        // For AAD clusters, force the credentials to be in 'exec' format.
        clusterUserCredentials = await client.managedClusters.listClusterUserCredentials(resourceGroup, clusterName, {
            format: azcs.KnownFormat.Exec,
        });
    } catch (e) {
        return {
            succeeded: false,
            error: `Failed to retrieve user credentials for AAD cluster ${clusterName}: ${e}`,
        };
    }

    // The initial credentials contain an 'exec' section that calls kubelogin with devicecode authentication.
    const unauthenticatedKubeconfig = getClusterUserKubeconfig(clusterUserCredentials, clusterName);
    if (failed(unauthenticatedKubeconfig)) {
        return unauthenticatedKubeconfig;
    }

    // Parse the kubeconfig YAML into an object so that we can read and update exec options.
    let kubeconfigYaml: KubeConfig;
    try {
        kubeconfigYaml = yaml.load(unauthenticatedKubeconfig.result) as KubeConfig;
    } catch (e) {
        return { succeeded: false, error: `Failed to parse kubeconfig YAML for ${clusterName}: ${e}` };
    }

    // We expect there will be just one user in the kubeconfig. Read the 'exec' arguments for it.
    const execBlock = kubeconfigYaml.users[0].user.exec;
    const execOptions = readExecOptions(execBlock.args);

    // Get a token whose audience is the AKS server ID.
    const scopes = [`${execOptions.serverId}/.default`, `VSCODE_TENANT:${execOptions.tenantId}`];
    let session: AuthenticationSession;
    try {
        session = await authentication.getSession("microsoft", scopes, { createIfNone: true });
    } catch (e) {
        return {
            succeeded: false,
            error: `Failed to retrieve Microsoft authentication session for scopes [${scopes.join(",")}]: ${getErrorMessage(e)}`,
        };
    }

    const tokenInfo = getTokenInfo(session);
    if (failed(tokenInfo)) {
        return tokenInfo;
    }

    // Now we have a token the user can use to access their cluster, but kubelogin doesn't support that being passed as an
    // argument directly. Instead, we can save it to a temp directory and instruct kubelogin to use that as its cache directory.
    const cacheDir = storeCachedAadToken(tokenInfo.result, execOptions);
    if (failed(cacheDir)) {
        return cacheDir;
    }

    // This extension controls the version of kubelogin used, so that:
    // 1. We don't need to rely on the user having previously downloaded it, and
    // 2. This workflow doesn't get broken by kubelogin behaviour changes between versions
    const kubeloginPath = await getKubeloginBinaryPath();
    if (failed(kubeloginPath)) {
        return kubeloginPath;
    }

    // Update the kubeconfig YAML with the new kubelogin options, and return the serialized output as a string.
    execBlock.command = kubeloginPath.result;
    execBlock.args = buildExecOptionsWithCache(execOptions, cacheDir.result);
    const authenticatedKubeConfig = yaml.dump(kubeconfigYaml);
    return { succeeded: true, result: authenticatedKubeConfig };
}

interface ExecOptions {
    subcommand: string;
    environment: string;
    serverId: string;
    clientId: string;
    tenantId: string;
    loginMethod: string;
}

function readExecOptions(execArgs: string[]): ExecOptions {
    // The 'exec' command args are made up of a subcommand (get-token) and a number of name/value options.
    const [subcommand, ...options] = execArgs;

    // Extract the options into an object for convenient lookup.
    // The options look like "--<name1> <value1> --<name2> <value2> ...", so we iterate through the array in steps of 2, and at each stop:
    // - extract the option name and value for that index
    // - merge them into an object that we iteratively build up
    const optionLookup: { [name: string]: string } = options.reduce(
        (result: { [name: string]: string }, _arg: string, index: number) => {
            return index % 2 === 0 ? { ...result, [options[index]]: options[index + 1] } : result;
        },
        {},
    );

    return {
        subcommand,
        environment: optionLookup["--environment"] || optionLookup["-e"],
        serverId: optionLookup["--server-id"],
        clientId: optionLookup["--client-id"],
        tenantId: optionLookup["--tenant-id"],
        loginMethod: optionLookup["--login"] || optionLookup["-l"],
    };
}

function buildExecOptionsWithCache(execOptions: ExecOptions, cacheDir: string) {
    return [
        execOptions.subcommand,
        "--environment",
        execOptions.environment,
        "--server-id",
        execOptions.serverId,
        "--client-id",
        execOptions.clientId,
        "--tenant-id",
        execOptions.tenantId,
        // Counter-intuitively, the most appropriate login-type here is 'interactive'. This will run silently with a cached credential, and
        // if the credential is missing or expired it will launch a web-browser, which is more applicable to a GUI environment than a device
        // code that needs to be copied from a command line.
        "--login",
        "interactive",
        "--token-cache-dir",
        cacheDir,
    ];
}

function storeCachedAadToken(tokenInfo: TokenInfo, execOptions: ExecOptions): Errorable<string> {
    // kubelogin supports an extra option '--token-cache-dir' where it expects to find cached credentials.
    // If our credential is found in there, it won't initiate an interactive login.
    // It will look for a file with a specific name based on the options supplied:
    const expectedFilename = `${execOptions.environment}-${execOptions.serverId}-${execOptions.clientId}-${execOptions.tenantId}.json`;
    const cacheDirObj = dirSync();
    const cacheFilePath = path.join(cacheDirObj.name, expectedFilename);

    const nowTimestamp = Math.floor(new Date().getTime() / 1000);
    const expiryTimestamp = Math.floor(tokenInfo.expiry.getTime() / 1000);
    const cachedTokenData = {
        access_token: tokenInfo.token,
        refresh_token: "",
        expires_in: expiryTimestamp - nowTimestamp,
        expires_on: expiryTimestamp,
        not_before: 0,
        resource: execOptions.serverId,
        token_type: "",
    };

    try {
        fs.writeFileSync(cacheFilePath, JSON.stringify(cachedTokenData));
        return { succeeded: true, result: cacheDirObj.name };
    } catch (e) {
        return { succeeded: false, error: `Unable to save ${cacheFilePath}: ${e}` };
    }
}

function getClusterUserKubeconfig(credentialResults: azcs.CredentialResults, clusterName: string): Errorable<string> {
    const kubeconfigCredResult = credentialResults.kubeconfigs!.find((kubeInfo) => kubeInfo.name === "clusterUser");
    if (kubeconfigCredResult === undefined) {
        return { succeeded: false, error: `No "clusterUser" kubeconfig found for cluster ${clusterName}.` };
    }

    const kubeconfig = kubeconfigCredResult.value?.toString();
    if (kubeconfig === undefined) {
        return { succeeded: false, error: `Empty kubeconfig for cluster ${clusterName}.` };
    }

    return { succeeded: true, result: kubeconfig };
}

export async function getManagedCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<DefinedManagedCluster>> {
    const client = getAksClient(sessionProvider, subscriptionId);
    try {
        const managedCluster = await client.managedClusters.get(resourceGroup, clusterName);
        if (isDefinedManagedCluster(managedCluster)) {
            return { succeeded: true, result: managedCluster };
        }
        return {
            succeeded: false,
            error: `Failed to retrieve Cluster ${clusterName}`,
        };
    } catch (e) {
        return { succeeded: false, error: `Failed to retrieve cluster ${clusterName}: ${e}` };
    }
}

export enum SelectionType {
    Filtered,
    All,
    AllIfNoFilters,
}

export async function getAllManagedCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<DefinedManagedCluster>> {
    const client = getAksClient(sessionProvider, subscriptionId);
    try {
        const managedCluster = await client.managedClusters.get(resourceGroup, clusterName);
        if (isDefinedManagedCluster(managedCluster)) {
            return { succeeded: true, result: managedCluster };
        }
        return {
            succeeded: false,
            error: `Failed to retrieve Cluster ${clusterName}`,
        };
    } catch (e) {
        return { succeeded: false, error: `Failed to retrieve cluster ${clusterName}: ${e}` };
    }
}

export async function getKubernetesVersionInfo(
    client: azcs.ContainerServiceClient,
    location: string,
): Promise<Errorable<azcs.KubernetesVersionListResult>> {
    try {
        const managedCluster = await client.managedClusters.listKubernetesVersions(location);
        return { succeeded: true, result: managedCluster };
    } catch (e) {
        return { succeeded: false, error: `Failed to list Kubernetes versions in ${location}: ${getErrorMessage(e)}` };
    }
}

export async function getClusterUpgradeProfile(
    containerClient: azcs.ContainerServiceClient,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<azcs.ManagedClusterUpgradeProfile>> {
    if (!resourceGroup || resourceGroup.trim() === "") {
        return { succeeded: false, error: "Resource group name cannot be empty." };
    }

    if (!clusterName || clusterName.trim() === "") {
        return { succeeded: false, error: "Cluster name cannot be empty." };
    }

    try {
        const upgradeProfile = await containerClient.managedClusters.getUpgradeProfile(resourceGroup, clusterName, {
            onResponse: (response) => normalizeUpgradeProfileResponse(response.parsedBody),
        });
        return { succeeded: true, result: upgradeProfile };
    } catch (e) {
        return {
            succeeded: false,
            error: `Failed to retrieve upgrade profile for cluster ${clusterName}: ${getErrorMessage(e)}`,
        };
    }
}

export function normalizeUpgradeProfileResponse(body: unknown): void {
    if (!isRecord(body) || !isRecord(body.properties)) {
        return;
    }

    // The service can return null here, but the generated SDK deserializer assumes an array and throws.
    if (body.properties.agentPoolProfiles === null || body.properties.agentPoolProfiles === undefined) {
        body.properties.agentPoolProfiles = [];
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function getWindowsNodePoolKubernetesVersions(
    containerClient: azcs.ContainerServiceClient,
    resourceGroupName: string,
    clusterName: string,
): Promise<Errorable<string[]>> {
    try {
        const k8sVersions: string[] = [];
        for await (const page of containerClient.agentPools.list(resourceGroupName, clusterName).byPage()) {
            for (const nodePool of page) {
                if (!nodePool.osType) {
                    return {
                        succeeded: false,
                        error: `OS type not available for node pool ${nodePool.name} for cluster ${clusterName}`,
                    };
                }

                if (nodePool.osType.toUpperCase() === "WINDOWS") {
                    if (!nodePool.currentOrchestratorVersion) {
                        return {
                            succeeded: false,
                            error: `Kubernetes version not available for node pool ${nodePool.name} for cluster ${clusterName}`,
                        };
                    }

                    k8sVersions.push(nodePool.currentOrchestratorVersion);
                }
            }
        }

        return { succeeded: true, result: k8sVersions };
    } catch (ex) {
        return {
            succeeded: false,
            error: `Error retrieving Windows node pool Kubernetes versions for ${clusterName}: ${ex}`,
        };
    }
}

export interface NamespaceWithType {
    namespace: string;
    name: string;
    type: "system" | "user" | "managed" | "unknown";
    labels?: { [key: string]: string };
    annotations?: { [key: string]: string };
}

export function getNamespaceType(
    name: string,
    labels: { [key: string]: string },
): Exclude<NamespaceWithType["type"], "unknown"> {
    if (isSystemNamespace(name)) return "system";
    return isManagedNamespace(labels) ? "managed" : "user";
}

export async function getClusterNamespaces(
    sessionProvider: ReadyAzureSessionProvider,
    kubectl: APIAvailable<KubectlV1>,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string[]>> {
    const cluster = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(cluster)) {
        return cluster;
    }

    const kubeconfig = await getKubeconfigYaml(sessionProvider, subscriptionId, resourceGroup, cluster.result);
    if (failed(kubeconfig)) {
        return kubeconfig;
    }

    return await withOptionalTempFile(kubeconfig.result, "yaml", async (kubeconfigPath) => {
        const args = ["get", "namespace", "--no-headers", "-o", "custom-columns=:metadata.name"];
        const output = await invokeKubectlCommandArgs(kubectl, kubeconfigPath, args);
        if (failed(output)) {
            return output;
        }
        return validateK8sNames(output.result.stdout.trimEnd().split("\n"), "label", "namespace");
    });
}

export async function getClusterNamespacesWithTypes(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<NamespaceWithType[]>> {
    const cluster = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(cluster)) {
        return cluster;
    }

    const kubeconfig = await getKubernetesClientKubeconfigYaml(
        sessionProvider,
        subscriptionId,
        resourceGroup,
        cluster.result,
    );
    if (failed(kubeconfig)) {
        return kubeconfig;
    }

    const client = createKubernetesClient(kubeconfig.result, CoreV1Api);
    if (failed(client)) return client;

    const namespaces = await listAllNamespaces(client.result);
    if (failed(namespaces)) return namespaces;

    const result: NamespaceWithType[] = [];
    for (const namespace of namespaces.result) {
        const name = namespace.metadata?.name ?? "";
        if (!validateNamespaceName(name)) {
            return {
                succeeded: false,
                error: `Kubernetes API returned an invalid namespace name: ${JSON.stringify(name)}`,
            };
        }

        const labels = namespace.metadata?.labels ?? {};
        result.push({
            namespace: name,
            name,
            type: getNamespaceType(name, labels),
            labels,
            annotations: namespace.metadata?.annotations ?? {},
        });
    }

    return { succeeded: true, result };
}

export async function listAllNamespaces(
    client: Pick<CoreV1Api, "listNamespace">,
    deadlineMs = 60_000,
): Promise<Errorable<V1Namespace[]>> {
    const maximumPages = 20;
    const maximumNamespaces = 10_000;
    const namespaces: V1Namespace[] = [];
    const continuationTokens = new Set<string>();
    let continueToken: string | undefined;
    let pageCount = 0;
    const abortController = new AbortController();
    const deadline = setTimeout(() => abortController.abort(), deadlineMs);
    const middleware = createAbortMiddleware(abortController.signal);

    try {
        do {
            if (pageCount >= maximumPages) {
                return {
                    succeeded: false,
                    error: `Kubernetes API returned more than ${maximumPages} namespace pages.`,
                };
            }
            pageCount++;

            const page = await client.listNamespace(
                { _continue: continueToken, limit: 500, timeoutSeconds: 30 },
                { middleware: [middleware] },
            );
            namespaces.push(...page.items);
            if (namespaces.length > maximumNamespaces) {
                return {
                    succeeded: false,
                    error: `Kubernetes API returned more than ${maximumNamespaces} namespaces.`,
                };
            }

            // The generated model follows the Kubernetes `_continue` wire name.
            // eslint-disable-next-line no-underscore-dangle
            const nextToken = page.metadata?._continue;
            if (nextToken && continuationTokens.has(nextToken)) {
                return { succeeded: false, error: "Kubernetes API repeated a namespace continuation token." };
            }
            if (nextToken) continuationTokens.add(nextToken);
            continueToken = nextToken;
        } while (continueToken);

        return { succeeded: true, result: namespaces };
    } catch (error) {
        return { succeeded: false, error: getKubernetesApiErrorMessage(error) };
    } finally {
        clearTimeout(deadline);
    }
}

function createAbortMiddleware(signal: AbortSignal): ObservableMiddleware {
    return {
        pre: (context) => {
            context.setSignal(signal);
            return new Observable(Promise.resolve(context));
        },
        post: (context) => new Observable(Promise.resolve(context)),
    };
}

function getKubernetesApiErrorMessage(error: unknown): string {
    if (typeof error !== "object" || error === null) return getErrorMessage(error);

    const code = "code" in error && typeof error.code === "number" ? error.code : undefined;
    const body = "body" in error ? error.body : undefined;
    const bodyMessage = getKubernetesApiBodyMessage(body);
    const message = bodyMessage ?? getErrorMessage(error);
    return code === undefined ? message : `Kubernetes API returned ${code}: ${message}`;
}

function getKubernetesApiBodyMessage(body: unknown): string | undefined {
    if (isRecord(body) && typeof body.message === "string") return body.message;
    if (typeof body !== "string" || body.length === 0) return undefined;

    try {
        const parsedBody: unknown = JSON.parse(body);
        if (isRecord(parsedBody) && typeof parsedBody.message === "string") return parsedBody.message;
    } catch {
        // Preserve non-JSON API responses as useful error text.
    }

    return body;
}

function isSystemNamespace(name: string): boolean {
    const systemNamespaces = ["kube-system", "kube-public", "kube-node-lease", "default", "kube-lease"];
    return systemNamespaces.includes(name);
}

function isManagedNamespace(labels: { [key: string]: string }): boolean {
    return labels["kubernetes.azure.com/managedByArm"] === "true";
}

export async function createClusterNamespace(
    sessionProvider: ReadyAzureSessionProvider,
    kubectl: APIAvailable<KubectlV1>,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
    namespace: string,
): Promise<Errorable<string>> {
    if (!validateNamespaceName(namespace)) {
        return { succeeded: false, error: `Invalid namespace name: ${namespace}` };
    }

    const cluster = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(cluster)) {
        return cluster;
    }

    const kubeconfig = await getKubeconfigYaml(sessionProvider, subscriptionId, resourceGroup, cluster.result);
    if (failed(kubeconfig)) {
        return kubeconfig;
    }

    return await withOptionalTempFile(kubeconfig.result, "yaml", async (kubeconfigPath) => {
        const output = await invokeKubectlCommandArgs(kubectl, kubeconfigPath, ["create", "namespace", namespace]);

        if (output.succeeded) {
            return { succeeded: true, result: `Namespace ${namespace} created` };
        }

        //Check For Namespace Already Exists
        if (output.error.includes("AlreadyExists")) {
            return { succeeded: true, result: "Namespace already exists" };
        }

        return output;
    });
}

export async function listManagedNamespacesByCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string[]>> {
    const client = getAksClient(sessionProvider, subscriptionId);
    const result = await listAll(client.managedNamespaces.listByManagedCluster(resourceGroup, clusterName));
    if (!result.succeeded) {
        return result;
    }
    return { succeeded: true, result: result.result.map((ns) => ns.name).filter((n): n is string => !!n) };
}

export async function deleteCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    try {
        const containerClient = getAksClient(sessionProvider, subscriptionId);
        await containerClient.managedClusters.beginDeleteAndWait(resourceGroup, clusterName);

        return { succeeded: true, result: "Delete cluster succeeded." };
    } catch (ex) {
        return { succeeded: false, error: `Error invoking ${clusterName} managed cluster: ${getErrorMessage(ex)}` };
    }
}

export async function reconcileUsingUpdateInCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    const clusterInfo = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(clusterInfo)) {
        return clusterInfo;
    }

    try {
        // Pleaset note: here is in the only place this way of reconcile is documented: https://learn.microsoft.com/en-us/cli/azure/aks?view=azure-cli-latest#az-aks-update()-examples
        const containerClient = getAksClient(sessionProvider, subscriptionId);
        await containerClient.managedClusters.beginCreateOrUpdateAndWait(resourceGroup, clusterName, {
            location: clusterInfo.result.location,
        });

        return { succeeded: true, result: "Reconcile/Update cluster succeeded." };
    } catch (ex) {
        return {
            succeeded: false,
            error: `Error invoking ${clusterName} managed cluster: ${getErrorMessage(ex)}`,
        };
    }
}

export async function rotateClusterCert(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
): Promise<Errorable<string>> {
    try {
        const containerClient = getAksClient(sessionProvider, subscriptionId);
        await containerClient.managedClusters.beginRotateClusterCertificatesAndWait(resourceGroup, clusterName);

        return { succeeded: true, result: `Rotate cluster certificate for ${clusterName} succeeded.` };
    } catch (ex) {
        return {
            succeeded: false,
            error: `Error invoking ${clusterName} managed cluster: ${getErrorMessage(ex)}`,
        };
    }
}

export async function filterPodName(
    sessionProvider: ReadyAzureSessionProvider,
    kubectl: APIAvailable<KubectlV1>,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
    podNameStartsWith: string,
): Promise<Errorable<string[]>> {
    const cluster = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(cluster)) {
        return cluster;
    }

    const kubeconfig = await getKubeconfigYaml(sessionProvider, subscriptionId, resourceGroup, cluster.result);
    if (failed(kubeconfig)) {
        return kubeconfig;
    }

    const result = await withOptionalTempFile(kubeconfig.result, "yaml", async (kubeconfigPath) => {
        const args = ["get", "pods", "--all-namespaces", "--no-headers", "-o", "custom-columns=:metadata.name"];
        const output = await invokeKubectlCommandArgs(kubectl, kubeconfigPath, args);
        return errmap(output, (sr) => sr.stdout.trim().split("\n"));
    });

    let filterPodName: string[] = [];
    if (succeeded(result)) {
        filterPodName = result.result.filter((podName) => podName.includes(podNameStartsWith));
    }

    return { succeeded: true, result: filterPodName };
}

// Returns pods that start with given image name
export async function filterPodImage(
    sessionProvider: ReadyAzureSessionProvider,
    kubectl: APIAvailable<KubectlV1>,
    subscriptionId: string,
    resourceGroup: string,
    clusterName: string,
    imageNameStartsWith: string,
): Promise<Errorable<{ nameSpace: string; podName: string; imageName: string }[]>> {
    const cluster = await getManagedCluster(sessionProvider, subscriptionId, resourceGroup, clusterName);
    if (failed(cluster)) {
        return cluster;
    }

    const kubeconfig = await getKubeconfigYaml(sessionProvider, subscriptionId, resourceGroup, cluster.result);
    if (failed(kubeconfig)) {
        return kubeconfig;
    }

    const result = await withOptionalTempFile(kubeconfig.result, "yaml", async (kubeconfigPath) => {
        const args = ["get", "pods", "-A", "-o", "json"];
        const output = await invokeKubectlCommandArgs(kubectl, kubeconfigPath, args);
        if (failed(output)) {
            vscode.window.showErrorMessage(output.error);
            return [];
        }

        try {
            const list = JSON.parse(output.result.stdout) as {
                items?: Array<{
                    metadata?: { namespace?: unknown; name?: unknown };
                    spec?: { containers?: Array<{ image?: unknown }> };
                }>;
            };
            if (!Array.isArray(list.items)) return [];
            return list.items.flatMap((pod) => {
                const nameSpace = pod.metadata?.namespace;
                const podName = pod.metadata?.name;
                const images = pod.spec?.containers?.map((container) => container.image) ?? [];
                if (typeof nameSpace !== "string" || typeof podName !== "string") return [];
                return images
                    .filter((image): image is string => typeof image === "string")
                    .map((imageName) => ({ nameSpace, podName, imageName }));
            });
        } catch {
            return [];
        }
    });

    const matchingPods = result.filter((pod) => pod.imageName.startsWith(imageNameStartsWith));
    const validatedPods = [];

    // These reach later kubectl arguments.
    for (const pod of matchingPods) {
        const validNamespace = validateK8sName(pod.nameSpace, "label", "namespace");
        if (failed(validNamespace)) {
            return validNamespace;
        }

        const validPodName = validateK8sName(pod.podName, "subdomain", "pod");
        if (failed(validPodName)) {
            return validPodName;
        }

        validatedPods.push({
            ...pod,
            nameSpace: validNamespace.result,
            podName: validPodName.result,
        });
    }

    return { succeeded: true, result: validatedPods };
}

//Must meet RFC 1123: https://kubernetes.io/docs/concepts/overview/working-with-objects/names/#names
export function validateNamespaceName(namespace: string): boolean {
    return isValidK8sName(namespace, "label");
}

function isDefinedManagedCluster(cluster: azcs.ManagedCluster): cluster is DefinedManagedCluster {
    return (
        cluster.id !== undefined &&
        cluster.name !== undefined &&
        cluster.location !== undefined &&
        cluster.nodeResourceGroup !== undefined
    );
}

export type Cluster = {
    name: string;
    clusterId: string;
    resourceGroup: string;
    subscriptionId: string;
};

export async function getClusters(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
): Promise<Errorable<Cluster[]>> {
    const clusters = await getResources(sessionProvider, subscriptionId, "Microsoft.ContainerService/managedClusters");
    if (failed(clusters)) {
        return clusters;
    }

    return {
        succeeded: true,
        result: clusters.result.map((cluster) => {
            return {
                name: cluster.name,
                clusterId: cluster.id,
                resourceGroup: cluster.resourceGroup,
                subscriptionId: subscriptionId,
            };
        }),
    };
}

export async function getClusterDiagnosticSettings(
    sessionProvider: ReadyAzureSessionProvider,
    clusterNode: AksClusterTreeNode,
): Promise<DiagnosticSettingsResource[] | undefined> {
    try {
        // Get diagnostic setting via diagnostic monitor
        const client = getMonitorClient(sessionProvider, clusterNode.subscriptionId);
        const diagnosticSettings: DiagnosticSettingsResource[] = [];
        for await (const diagnosticSetting of client.diagnosticSettings.list(clusterNode.armId)) {
            diagnosticSettings.push(diagnosticSetting);
        }

        return diagnosticSettings;
    } catch (e) {
        vscode.window.showErrorMessage(`Error fetching cluster diagnostic settings: ${e}`);
        return undefined;
    }
}

export async function chooseStorageAccount(
    diagnosticSettings: DiagnosticSettingsResource[],
    placeholderText: string,
): Promise<string | void> {
    /*
        Check the diagnostic setting is 1 or more than 1:
          1. For the scenario of 1 storage account in diagnostic settings - Pick the storageId resource and get SAS.
          2. For the scenario for more than 1 then show VsCode quickPick to select and get SAS of selected.
    */
    if (!diagnosticSettings || diagnosticSettings.length === 0) return undefined;

    if (diagnosticSettings.length === 1) {
        // In case of only one storage account associated, use the one (1) as default storage account
        const selectedStorageAccount = diagnosticSettings[0].storageAccountId;
        if (!selectedStorageAccount) {
            vscode.window.showInformationMessage("Diagnostic setting does not have storage account associated.");
            return;
        }
        const storageAccountName = parseResource(selectedStorageAccount).name;
        if (!storageAccountName) {
            vscode.window.showInformationMessage(`Storage ID is malformed: ${selectedStorageAccount}`);
            return;
        }
        vscode.window.showInformationMessage(`Using the only available storage account: ${storageAccountName}`);
        return selectedStorageAccount;
    }

    const storageAccountNameToStorageIdArray: { id: string; label: string }[] = [];

    diagnosticSettings.forEach((item) => {
        if (item.storageAccountId) {
            const { name } = parseResource(item.storageAccountId);
            if (!name) {
                vscode.window.showInformationMessage(`Storage Id is malformed: ${item.storageAccountId}`);
                return;
            }
            storageAccountNameToStorageIdArray.push({ id: item.storageAccountId, label: name });
        }
    });

    // accounts is now an array of {id, name}
    const accountQuickPicks = storageAccountNameToStorageIdArray;

    // Create quick pick for more than 1 storage account scenario.
    const selectedQuickPick = await vscode.window.showQuickPick(accountQuickPicks, {
        placeHolder: placeholderText,
        ignoreFocusOut: true,
    });

    if (selectedQuickPick) {
        return selectedQuickPick.id;
    }
}

export interface ClusterValidationResult {
    kubectl: k8s.APIAvailable<k8s.KubectlV1>;
    cloudExplorer: k8s.APIAvailable<k8s.CloudExplorerV1>;
    clusterExplorer: k8s.APIAvailable<k8s.ClusterExplorerV1>;
    sessionProvider: ReadyAzureSessionProvider;
}

export async function validatePrerequisites(): Promise<Errorable<ClusterValidationResult>> {
    const kubectl = await k8s.extension.kubectl.v1;
    const cloudExplorer = await k8s.extension.cloudExplorer.v1;
    const clusterExplorer = await k8s.extension.clusterExplorer.v1;

    const sessionProvider = await getReadySessionProvider();
    if (failed(sessionProvider)) {
        return { succeeded: false, error: sessionProvider.error };
    }

    if (!kubectl.available) {
        return { succeeded: false, error: `Kubectl is unavailable.` };
    }

    if (!cloudExplorer.available) {
        return { succeeded: false, error: `Cloud explorer is unavailable.` };
    }

    if (!clusterExplorer.available) {
        return { succeeded: false, error: `Cluster explorer is unavailable.` };
    }

    return {
        succeeded: true,
        result: {
            kubectl,
            cloudExplorer,
            clusterExplorer,
            sessionProvider: sessionProvider.result,
        },
    };
}

export function getCopilotFlagMarkdownMessage(flagValue: boolean): vscode.MarkdownString {
    const message = `The AKS extension Copilot flag is currently set to ${flagValue}. Please set this flag to true in order to enable this functionality.`;
    return new vscode.MarkdownString(
        `${message} [Learn more](https://azure.github.io/vscode-aks-tools/features/aks-plugins-github-copilot.html#features).`,
    );
}
