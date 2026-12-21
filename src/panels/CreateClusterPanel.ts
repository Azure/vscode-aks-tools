import { ContainerServiceClient, KubernetesVersion } from "@azure/arm-containerservice";
import { ResourceGroup as ARMResourceGroup, ResourceManagementClient } from "@azure/arm-resources";
import { Uri, commands, window } from "vscode";
import { getEnvironment } from "../auth/azureAuth";
import { AzureAuthenticationSession, ReadyAzureSessionProvider } from "../auth/types";
import { getAksClient, getResourceManagementClient } from "../commands/utils/arm";
import { getDeploymentPortalUrl, getPortalResourceUrl, getPortalCreateUrl } from "../commands/utils/env";
import { failed, getErrorMessage } from "../commands/utils/errorable";
import { getDeploymentErrorMessage } from "../commands/utils/deploymentErrors";
import { getResourceGroups } from "../commands/utils/resourceGroups";
import { MessageHandler, MessageSink } from "../webview-contract/messaging";
import {
    InitialState,
    PresetType,
    ProgressEventType,
    ToVsCodeMsgDef,
    ToWebViewMsgDef,
    ResourceGroup as WebviewResourceGroup,
} from "../webview-contract/webviewDefinitions/createCluster";
import { TelemetryDefinition } from "../webview-contract/webviewTypes";
import { BasePanel, PanelDataProvider } from "./BasePanel";
import { ClusterDeploymentBuilder, ClusterSpec } from "./utilities/ClusterSpecCreationBuilder";
import { reporter } from "../commands/utils/reporter";
import { getFilteredClusters } from "../commands/utils/config";
import { addItemToClusterFilter } from "../commands/utils/clusterfilter";
import { getClusterKubeconfig } from "../commands/utils/clusters";
import * as l10n from "@vscode/l10n";

export class CreateClusterPanel extends BasePanel<"createCluster"> {
    constructor(extensionUri: Uri) {
        super(extensionUri, "createCluster", {
            getLocationsResponse: null,
            getResourceGroupsResponse: null,
            progressUpdate: null,
            mergeKubeconfigResponse: null,
        });
    }
}

// Shared by all create cluster panels: the Kubernetes extension's merge isn't safe to run concurrently.
let isMergingKubeconfig = false;
let submissionTrackerId = 0;

export class CreateClusterDataProvider implements PanelDataProvider<"createCluster"> {
    private readonly resourceManagementClient: ResourceManagementClient;
    private readonly containerServiceClient: ContainerServiceClient;
    private readonly commandId: string;
    public constructor(
        readonly sessionProvider: ReadyAzureSessionProvider,
        readonly subscriptionId: string,
        readonly subscriptionName: string,
        readonly refreshTree: () => void,
        commandId: string,
    ) {
        this.resourceManagementClient = getResourceManagementClient(sessionProvider, this.subscriptionId);
        this.containerServiceClient = getAksClient(sessionProvider, this.subscriptionId);
        this.commandId = commandId;
    }

    getTitle(): string {
        return l10n.t(`Create Cluster in {0}`, this.subscriptionName);
    }

    getInitialState(): InitialState {
        return {
            subscriptionId: this.subscriptionId,
            subscriptionName: this.subscriptionName,
            portalCreateUrl: getPortalCreateUrl(getEnvironment(), "create/microsoft.aks"),
        };
    }

    getTelemetryDefinition(): TelemetryDefinition<"createCluster"> {
        return {
            getResourceGroupsRequest: false,
            getLocationsRequest: false,
            createClusterRequest: true,
            mergeKubeconfigRequest: true,
        };
    }

    getMessageHandler(webview: MessageSink<ToWebViewMsgDef>): MessageHandler<ToVsCodeMsgDef> {
        return {
            getLocationsRequest: () =>
                this.handleInitializationRequest(webview, l10n.t("Retrieving locations"), () =>
                    this.handleGetLocationsRequest(webview),
                ),
            getResourceGroupsRequest: () =>
                this.handleInitializationRequest(webview, l10n.t("Retrieving resource groups"), () =>
                    this.handleGetResourceGroupsRequest(webview),
                ),
            createClusterRequest: (args) =>
                this.handleCreateClusterRequest(
                    args.isNewResourceGroup,
                    args.resourceGroupName,
                    args.location,
                    args.name,
                    args.preset,
                    webview,
                ),
            mergeKubeconfigRequest: (args) =>
                this.handleMergeKubeconfigRequest(args.resourceGroupName, args.name, webview),
        };
    }

    private async handleMergeKubeconfigRequest(
        resourceGroupName: string,
        name: string,
        webview: MessageSink<ToWebViewMsgDef>,
    ) {
        if (isMergingKubeconfig) {
            window.showInformationMessage(
                l10n.t("Another kubeconfig merge is in progress. Try again when it finishes."),
            );
            webview.postMergeKubeconfigResponse();
            return;
        }

        isMergingKubeconfig = true;
        try {
            await commands.executeCommand("kubernetes.cloudExplorer.mergeIntoKubeconfig", {
                nodeType: "contributed",
                provider: { getKubeconfigYaml: getClusterKubeconfig },
                value: { subscriptionId: this.subscriptionId, resourceGroupName, name },
            });
        } catch (e) {
            window.showErrorMessage(
                l10n.t(`Failed to merge cluster {0} into kubeconfig: {1}`, name, getErrorMessage(e)),
            );
        } finally {
            isMergingKubeconfig = false;
            webview.postMergeKubeconfigResponse();
        }
    }

    private async handleInitializationRequest(
        webview: MessageSink<ToWebViewMsgDef>,
        operationDescription: string,
        load: () => Promise<void>,
    ) {
        try {
            await load();
        } catch (ex) {
            webview.postProgressUpdate({
                event: ProgressEventType.Failed,
                operationDescription,
                errorMessage: describeError(ex),
                deploymentPortalUrl: null,
                createdCluster: null,
            });
        }
    }

    private async handleGetLocationsRequest(webview: MessageSink<ToWebViewMsgDef>) {
        const provider = await this.resourceManagementClient.providers.get("Microsoft.ContainerService");
        const resourceTypes = provider.resourceTypes?.filter((t) => t.resourceType === "managedClusters") || [];
        if (resourceTypes.length !== 1) {
            throw new Error(
                l10n.t("Unexpected number of managedClusters resource types for provider ({0}).", resourceTypes.length),
            );
        }

        const resourceType = resourceTypes[0];
        if (!resourceType.locations || resourceType.locations.length === 0) {
            throw new Error(l10n.t("No locations for managedClusters resource type."));
        }

        webview.postGetLocationsResponse({ locations: resourceType.locations });
    }

    private async handleGetResourceGroupsRequest(webview: MessageSink<ToWebViewMsgDef>) {
        const groups = await getResourceGroups(this.sessionProvider, this.subscriptionId);
        if (failed(groups)) {
            throw new Error(groups.error);
        }

        const usableGroups = groups.result
            .filter(isValidResourceGroup)
            .map((g) => ({
                label: `${g.name} (${g.location})`,
                name: g.name,
                location: g.location,
            }))
            .sort((a, b) => (a.name > b.name ? 1 : -1));

        webview.postGetResourceGroupsResponse({ groups: usableGroups });
    }

    private async handleCreateClusterRequest(
        isNewResourceGroup: boolean,
        groupName: string,
        location: string,
        name: string,
        preset: PresetType,
        webview: MessageSink<ToWebViewMsgDef>,
    ) {
        if (isNewResourceGroup) {
            const group = {
                name: groupName,
                location,
            };
            if (!(await createResourceGroup(group, webview, this.resourceManagementClient))) {
                return;
            }
        }

        const created = await createCluster(
            this.sessionProvider,
            this.subscriptionId,
            groupName,
            location,
            name,
            preset,
            webview,
            this.containerServiceClient,
            this.resourceManagementClient,
            this.commandId,
        );
        if (!created) {
            return;
        }

        try {
            const filteredClusters = getFilteredClusters();
            if (filteredClusters.length === 0) {
                this.refreshTree();
            } else {
                await addItemToClusterFilter(this.subscriptionName, this.subscriptionId, name, this.sessionProvider);
            }
        } catch (ex) {
            window.showWarningMessage(
                l10n.t("The cluster was created, but the cluster list couldn't be updated: {0}", describeError(ex)),
            );
        }
    }
}

function isValidResourceGroup(group: ARMResourceGroup): group is WebviewResourceGroup {
    if (!group.name || !group.id) return false;
    if (group.name?.startsWith("MC_")) return false;

    return true;
}

async function createResourceGroup(
    group: WebviewResourceGroup,
    webview: MessageSink<ToWebViewMsgDef>,
    resourceManagementClient: ResourceManagementClient,
) {
    const operationDescription = l10n.t(`Creating resource group {0}`, group.name);
    webview.postProgressUpdate({
        event: ProgressEventType.InProgress,
        operationDescription,
        errorMessage: null,
        deploymentPortalUrl: null,
        createdCluster: null,
    });

    try {
        await resourceManagementClient.resourceGroups.createOrUpdate(group.name, group);
        return true;
    } catch (ex) {
        webview.postProgressUpdate({
            event: ProgressEventType.Failed,
            operationDescription,
            errorMessage: describeError(ex),
            deploymentPortalUrl: null,
            createdCluster: null,
        });
        return false;
    }
}

async function createCluster(
    sessionProvider: ReadyAzureSessionProvider,
    subscriptionId: string,
    groupName: string,
    location: string,
    name: string,
    preset: PresetType,
    webview: MessageSink<ToWebViewMsgDef>,
    containerServiceClient: ContainerServiceClient,
    resourceManagementClient: ResourceManagementClient,
    commandId: string,
): Promise<boolean> {
    const operationDescription = l10n.t(`Creating cluster {0}`, name);
    webview.postProgressUpdate({
        event: ProgressEventType.InProgress,
        operationDescription: l10n.t("Checking available Kubernetes versions"),
        errorMessage: null,
        deploymentPortalUrl: null,
        createdCluster: null,
    });

    let deploymentPortalUrl: string | null = null;
    let deploymentResourceId: string | null = null;
    let deploymentSubmitted = false;
    let submissionStarted = false;
    let submissionPipelineEntered = false;
    let submissionAttempts = 0;
    let submissionResponseBody: unknown;
    let environment: ReturnType<typeof getEnvironment> | undefined;
    const eventName = commandId === "aks.createCluster" ? "command" : "aks.ghcp";
    try {
        // kubernetes version is required to create a cluster via deployments
        const kubernetesVersionsResult = await containerServiceClient.managedClusters.listKubernetesVersions(location);
        const kubernetesVersions = kubernetesVersionsResult.values || [];
        const hasDefaultVersion = kubernetesVersions.some(isDefaultK8sVersion);
        const [kubernetesVersion] = hasDefaultVersion
            ? kubernetesVersions.filter(isDefaultK8sVersion)
            : kubernetesVersions;
        if (!kubernetesVersion?.version) {
            window.showErrorMessage(l10n.t(`No Kubernetes versions available for location {0}`, location));
            webview.postProgressUpdate({
                event: ProgressEventType.Failed,
                operationDescription,
                errorMessage: l10n.t("No Kubernetes versions available for location"),
                deploymentPortalUrl: null,
                createdCluster: null,
            });
            return false;
        }

        webview.postProgressUpdate({
            event: ProgressEventType.InProgress,
            operationDescription: l10n.t("Getting authentication session"),
            errorMessage: null,
            deploymentPortalUrl: null,
            createdCluster: null,
        });
        const session = await sessionProvider.getAuthSession();
        if (failed(session)) {
            window.showErrorMessage(l10n.t(`Error getting authentication session: {0}`, session.error));
            webview.postProgressUpdate({
                event: ProgressEventType.Failed,
                operationDescription,
                errorMessage: session.error,
                deploymentPortalUrl: null,
                createdCluster: null,
            });
            return false;
        }

        // if automatic preset, we need role assignments for the cluster RBAC admin role which requires service principal id
        let servicePrincipalId = "";
        if (preset === PresetType.Automatic) {
            servicePrincipalId = getServicePrincipalId(session.result);
            if (!servicePrincipalId) {
                window.showErrorMessage(l10n.t("No service principal id available for logged in user."));
                webview.postProgressUpdate({
                    event: ProgressEventType.Failed,
                    operationDescription,
                    errorMessage: l10n.t("No service principal id available for logged in user."),
                    deploymentPortalUrl: null,
                    createdCluster: null,
                });
                return false;
            }
        }

        const clusterSpec: ClusterSpec = {
            location,
            name,
            resourceGroupName: groupName,
            subscriptionId: subscriptionId,
            kubernetesVersion: kubernetesVersion.version,
            username: session.result.account.label, // Account label seems to be email address
            servicePrincipalId: servicePrincipalId,
        };

        // Create a unique deployment name.
        const deploymentName = `${name}-${Math.random().toString(36).substring(5)}`;
        const deploymentSpec = new ClusterDeploymentBuilder()
            .buildCommonParameters(clusterSpec, preset)
            .buildTemplate(preset)
            .getDeployment();

        environment = getEnvironment();

        deploymentResourceId = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}/providers/Microsoft.Resources/deployments/${deploymentName}`;
        webview.postProgressUpdate({
            event: ProgressEventType.InProgress,
            operationDescription: l10n.t("Submitting cluster deployment to Azure"),
            errorMessage: null,
            deploymentPortalUrl: null,
            createdCluster: null,
        });

        submissionStarted = true;
        // Track wire PUT attempts so hidden SDK retries are never mistaken for a first-attempt rejection.
        const trackerId = ++submissionTrackerId;
        const enterPolicyName = `aksTrackSubmissionEnter-${trackerId}`;
        const attemptPolicyName = `aksTrackSubmissionAttempts-${trackerId}`;
        const deploymentPathSegment = `/deployments/${deploymentName.toLowerCase()}`;
        const encodedDeploymentPathSegment = `/deployments/${encodeURIComponent(deploymentName).toLowerCase()}`;
        const matchesSubmissionRequest = (method: string, url: string) => {
            if (method.toUpperCase() !== "PUT") {
                return false;
            }
            const lowerUrl = url.toLowerCase();
            return lowerUrl.includes(deploymentPathSegment) || lowerUrl.includes(encodedDeploymentPathSegment);
        };
        const pipeline = resourceManagementClient.pipeline;
        if (pipeline?.addPolicy) {
            pipeline.addPolicy(
                {
                    name: enterPolicyName,
                    sendRequest: async (request, next) => {
                        if (matchesSubmissionRequest(request.method, request.url)) {
                            submissionPipelineEntered = true;
                        }
                        return next(request);
                    },
                },
                { phase: "Serialize" },
            );
            pipeline.addPolicy(
                {
                    name: attemptPolicyName,
                    sendRequest: async (request, next) => {
                        if (matchesSubmissionRequest(request.method, request.url)) {
                            submissionAttempts++;
                        }
                        return next(request);
                    },
                },
                { afterPhase: "Retry" },
            );
        }

        // Create deployment using the generic resources API with deployment resource type
        let poller: DeploymentPoller;
        try {
            poller = await resourceManagementClient.resources.beginCreateOrUpdateById(
                deploymentResourceId,
                "2021-04-01", // API version for Microsoft.Resources/deployments
                {
                    properties: deploymentSpec.properties,
                },
                {
                    onResponse: (response) => {
                        submissionResponseBody = response.parsedBody;
                    },
                },
            );
        } finally {
            pipeline?.removePolicy?.({ name: enterPolicyName });
            pipeline?.removePolicy?.({ name: attemptPolicyName });
        }
        deploymentSubmitted = true;
        deploymentPortalUrl = getDeploymentPortalUrl(environment, deploymentResourceId);
        webview.postProgressUpdate({
            event: ProgressEventType.InProgress,
            operationDescription,
            errorMessage: null,
            deploymentPortalUrl,
            createdCluster: null,
        });

        const state = await waitForDeployment(poller, async () => {
            const deployment = await resourceManagementClient.resources.getById(deploymentResourceId!, "2021-04-01");
            submissionResponseBody = deployment;
            return deployment;
        });
        if (state.status === "canceled") {
            webview.postProgressUpdate({
                event: ProgressEventType.Cancelled,
                operationDescription,
                errorMessage: null,
                deploymentPortalUrl,
                createdCluster: null,
            });
        } else if (state.status === "failed") {
            reporter.sendTelemetryEvent(eventName, { command: commandId, clusterCreationSuccess: "false" });
            const initialError = getDeploymentErrorMessage(state.error ?? "", submissionResponseBody).trim();
            let errorMessage = initialError || describeError(state.error);
            webview.postProgressUpdate({
                event: ProgressEventType.Failed,
                operationDescription,
                errorMessage,
                deploymentPortalUrl,
                createdCluster: null,
            });
            try {
                // Reads nested errors omitted by the poller.
                const deployment = await resourceManagementClient.resources.getById(deploymentResourceId, "2021-04-01");
                const deploymentError = getDeploymentErrorMessage("", deployment).trim();
                if (deploymentError) {
                    const merged = initialError
                        ? [...new Set([...initialError.split("\n"), ...deploymentError.split("\n")])].join("\n")
                        : deploymentError;
                    if (merged !== errorMessage) {
                        errorMessage = merged;
                        webview.postProgressUpdate({
                            event: ProgressEventType.Failed,
                            operationDescription,
                            errorMessage,
                            deploymentPortalUrl,
                            createdCluster: null,
                        });
                    }
                }
            } catch (ex) {
                window.showWarningMessage(
                    l10n.t(
                        "The deployment failed, but its error details couldn't be retrieved: {0}",
                        describeError(ex),
                    ),
                );
            }
            window.showErrorMessage(l10n.t(`Error creating AKS cluster {0}: {1}`, name, errorMessage));
        } else if (state.status === "succeeded") {
            reportClusterCreationSuccess(
                webview,
                environment,
                subscriptionId,
                groupName,
                name,
                operationDescription,
                deploymentPortalUrl,
                eventName,
                commandId,
            );
            return true;
        } else {
            throw new Error(l10n.t("Unexpected deployment status: {0}", state.status));
        }
    } catch (ex) {
        const responseBody =
            !deploymentSubmitted && getHttpStatusCode(ex) !== undefined ? submissionResponseBody : undefined;
        const errorMessage = describeError(ex, responseBody);
        if (deploymentSubmitted) {
            reportTrackingLost(webview, name, operationDescription, errorMessage, deploymentPortalUrl);
            return false;
        }

        const failedBeforeWire = submissionPipelineEntered && submissionAttempts === 0;
        const isFirstAttemptExplicitRejection =
            failedBeforeWire || (submissionAttempts <= 1 && isExplicitSubmissionRejection(ex));
        if (submissionStarted && deploymentResourceId && environment && !isFirstAttemptExplicitRejection) {
            return reconcileAmbiguousSubmission(
                resourceManagementClient,
                webview,
                environment,
                subscriptionId,
                groupName,
                name,
                operationDescription,
                deploymentResourceId,
                errorMessage,
                eventName,
                commandId,
            );
        }

        window.showErrorMessage(l10n.t(`Error creating AKS cluster {0}: {1}`, name, errorMessage));
        webview.postProgressUpdate({
            event: ProgressEventType.Failed,
            operationDescription,
            errorMessage,
            deploymentPortalUrl,
            createdCluster: null,
        });
    }
    return false;
}

function reportClusterCreationSuccess(
    webview: MessageSink<ToWebViewMsgDef>,
    environment: ReturnType<typeof getEnvironment>,
    subscriptionId: string,
    groupName: string,
    name: string,
    operationDescription: string,
    deploymentPortalUrl: string,
    eventName: string,
    commandId: string,
) {
    reporter.sendTelemetryEvent(eventName, { command: commandId, clusterCreationSuccess: "true" });
    window.showInformationMessage(l10n.t(`Successfully created AKS cluster {0}.`, name));
    const armId = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}/providers/Microsoft.ContainerService/managedClusters/${name}`;
    webview.postProgressUpdate({
        event: ProgressEventType.Success,
        operationDescription,
        errorMessage: null,
        deploymentPortalUrl,
        createdCluster: {
            portalUrl: getPortalResourceUrl(environment, armId),
        },
    });
}

function reportTrackingLost(
    webview: MessageSink<ToWebViewMsgDef>,
    name: string,
    operationDescription: string,
    errorMessage: string,
    deploymentPortalUrl: string | null,
) {
    const warning = deploymentPortalUrl
        ? l10n.t(`Couldn't get the status of AKS cluster {0}. Check the deployment in the Azure portal.`, name)
        : l10n.t(
              `Couldn't confirm whether AKS cluster {0} deployment was accepted. Check the Azure portal before trying again.`,
              name,
          );
    window.showWarningMessage(warning);
    webview.postProgressUpdate({
        event: ProgressEventType.TrackingLost,
        operationDescription,
        errorMessage,
        deploymentPortalUrl,
        createdCluster: null,
    });
}

const reconciliation404RetryDelaysMs = [2000, 4000, 8000];

// Reconciles an ambiguous submission error by checking whether the deployment exists in Azure.
async function reconcileAmbiguousSubmission(
    resourceManagementClient: ResourceManagementClient,
    webview: MessageSink<ToWebViewMsgDef>,
    environment: ReturnType<typeof getEnvironment>,
    subscriptionId: string,
    groupName: string,
    name: string,
    operationDescription: string,
    deploymentResourceId: string,
    submissionErrorMessage: string,
    eventName: string,
    commandId: string,
): Promise<boolean> {
    webview.postProgressUpdate({
        event: ProgressEventType.InProgress,
        operationDescription: l10n.t("Checking cluster deployment status"),
        errorMessage: null,
        deploymentPortalUrl: null,
        createdCluster: null,
    });

    for (let attempt = 0; ; attempt++) {
        try {
            const deployment = await resourceManagementClient.resources.getById(deploymentResourceId, "2021-04-01");
            const deploymentPortalUrl = getDeploymentPortalUrl(environment, deploymentResourceId);
            const provisioningState = getDeploymentProvisioningState(deployment);
            if (provisioningState === "succeeded") {
                reportClusterCreationSuccess(
                    webview,
                    environment,
                    subscriptionId,
                    groupName,
                    name,
                    operationDescription,
                    deploymentPortalUrl,
                    eventName,
                    commandId,
                );
                return true;
            }
            if (provisioningState === "canceled") {
                webview.postProgressUpdate({
                    event: ProgressEventType.Cancelled,
                    operationDescription,
                    errorMessage: null,
                    deploymentPortalUrl,
                    createdCluster: null,
                });
                return false;
            }
            if (provisioningState === "failed") {
                reporter.sendTelemetryEvent(eventName, { command: commandId, clusterCreationSuccess: "false" });
                const deploymentError = getDeploymentErrorMessage("", deployment).trim();
                const errorMessage = deploymentError || submissionErrorMessage;
                window.showErrorMessage(l10n.t(`Error creating AKS cluster {0}: {1}`, name, errorMessage));
                webview.postProgressUpdate({
                    event: ProgressEventType.Failed,
                    operationDescription,
                    errorMessage,
                    deploymentPortalUrl,
                    createdCluster: null,
                });
                return false;
            }

            reportTrackingLost(webview, name, operationDescription, submissionErrorMessage, deploymentPortalUrl);
            return false;
        } catch (reconcileEx) {
            if (getHttpStatusCode(reconcileEx) === 404 && attempt < reconciliation404RetryDelaysMs.length) {
                await new Promise((resolve) => setTimeout(resolve, reconciliation404RetryDelaysMs[attempt]));
                continue;
            }
            reportTrackingLost(webview, name, operationDescription, submissionErrorMessage, null);
            return false;
        }
    }
}

// Returns true when Azure explicitly rejected the deployment request with a non-timeout 4xx response.
function isExplicitSubmissionRejection(ex: unknown): boolean {
    const status = getHttpStatusCode(ex);
    if (status === undefined || status < 400 || status >= 500 || status === 408) {
        return false;
    }
    return !(status === 409 && getErrorCode(ex) === "DeploymentActive");
}

function getHttpStatusCode(ex: unknown): number | undefined {
    if (typeof ex !== "object" || ex === null) {
        return undefined;
    }
    if ("statusCode" in ex && typeof ex.statusCode === "number") {
        return ex.statusCode;
    }
    if ("response" in ex && typeof ex.response === "object" && ex.response !== null && "status" in ex.response) {
        const status = ex.response.status;
        if (typeof status === "number") {
            return status;
        }
    }
    return undefined;
}

function getErrorCode(ex: unknown): string | undefined {
    if (typeof ex === "object" && ex !== null && "code" in ex && typeof ex.code === "string") {
        return ex.code;
    }
    return undefined;
}

function getDeploymentProvisioningState(deployment: unknown): string | undefined {
    if (typeof deployment !== "object" || deployment === null || !("properties" in deployment)) {
        return undefined;
    }
    const properties = deployment.properties;
    if (typeof properties !== "object" || properties === null || !("provisioningState" in properties)) {
        return undefined;
    }
    return typeof properties.provisioningState === "string" ? properties.provisioningState.toLowerCase() : undefined;
}

const statusRetryCount = 3;
const statusRetryDelayMs = 10000;

type DeploymentPoller = {
    pollUntilDone(): Promise<unknown>;
    isDone(): boolean;
    getOperationState(): { status: string; error?: Error };
};

const inProgressDeploymentStates = new Set([
    "notspecified",
    "accepted",
    "running",
    "ready",
    "creating",
    "created",
    "updating",
]);

// Retries status checks that fail before the deployment finishes (e.g. network errors or 5xx responses).
async function waitForDeployment(poller: DeploymentPoller, getDeployment: () => Promise<unknown>) {
    for (let attempt = 0; ; attempt++) {
        try {
            await poller.pollUntilDone();
        } catch (ex) {
            if (isRestError(ex)) {
                // @azure/core-lro marks the poller terminally failed on RestError, so continue via GET.
                return pollDeploymentById(getDeployment, ex, attempt + 1);
            }
            if (!poller.isDone()) {
                if (attempt >= statusRetryCount) {
                    throw ex;
                }
                await new Promise((resolve) => setTimeout(resolve, statusRetryDelayMs));
                continue;
            }
        }

        return poller.getOperationState();
    }
}

// Polls deployment status via GET after the SDK poller terminates on a status-request RestError.
async function pollDeploymentById(
    getDeployment: () => Promise<unknown>,
    initialError: unknown,
    initialFailures: number,
): Promise<{ status: string; error?: Error }> {
    let consecutiveFailures = initialFailures;
    let lastError: unknown = initialError;
    for (;;) {
        if (consecutiveFailures > statusRetryCount) {
            throw lastError;
        }
        await new Promise((resolve) => setTimeout(resolve, statusRetryDelayMs));
        let deployment: unknown;
        try {
            deployment = await getDeployment();
        } catch (ex) {
            lastError = ex;
            consecutiveFailures++;
            continue;
        }
        const provisioningState = getDeploymentProvisioningState(deployment);
        if (provisioningState === "succeeded") {
            return { status: "succeeded" };
        }
        if (provisioningState === "canceled") {
            return { status: "canceled" };
        }
        if (provisioningState === "failed") {
            const message = getDeploymentErrorMessage("", deployment).trim();
            return { status: "failed", error: message ? new Error(message) : undefined };
        }
        if (provisioningState && inProgressDeploymentStates.has(provisioningState)) {
            consecutiveFailures = 0;
            continue;
        }
        throw new Error(l10n.t("Unexpected deployment status: {0}", provisioningState ?? "unknown"));
    }
}

function isRestError(ex: unknown): boolean {
    return typeof ex === "object" && ex !== null && "name" in ex && ex.name === "RestError";
}

// Returns a readable error message, with a fallback when the message is empty.
function describeError(ex: unknown, responseBody?: unknown): string {
    const message = getDeploymentErrorMessage(ex ?? "", responseBody);
    if (message.trim()) {
        return message;
    }

    const code = typeof ex === "object" && ex !== null && "code" in ex ? ex.code : undefined;
    return code
        ? l10n.t("No error details were returned (error code: {0}).", String(code))
        : l10n.t("No error details were returned.");
}

function isDefaultK8sVersion(version: KubernetesVersion): boolean {
    return "isDefault" in version && version.isDefault === true;
}
function getServicePrincipalId(result: AzureAuthenticationSession): string {
    // we need servicePrincipalId of the logged in user which is after slash
    if (!result?.account?.id) {
        return "";
    }
    // account id is in the format of tenantID/servicePrincipalId
    // sometimes in case of non aad auth it is in the format of servicePrincipalId.tenantID
    const accountId = result.account.id;
    if (accountId.includes("/")) {
        return accountId.split("/")[1];
    } else if (accountId.includes(".")) {
        return accountId.split(".")[0];
    } else {
        return "";
    }
}
