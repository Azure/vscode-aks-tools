import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { ContainerServiceClient } from "@azure/arm-containerservice";
import { ResourceManagementClient } from "@azure/arm-resources";
import { RestError } from "@azure/storage-blob";
import { Environment } from "@azure/ms-rest-azure-env";
import { TelemetryReporter } from "@vscode/extension-telemetry";
import { ReadyAzureSessionProvider } from "../../auth/types";
import * as azureAuth from "../../auth/azureAuth";
import * as arm from "../../commands/utils/arm";
import * as config from "../../commands/utils/config";
import * as clusterfilter from "../../commands/utils/clusterfilter";
import * as resourceGroups from "../../commands/utils/resourceGroups";
import { getDeploymentErrorDetails, getDeploymentErrorMessage } from "../../commands/utils/deploymentErrors";
import * as telemetry from "../../commands/utils/reporter";
import { CreateClusterDataProvider } from "../../panels/CreateClusterPanel";
import { MessageSink } from "../../webview-contract/messaging";
import {
    CreateClusterParams,
    PresetType,
    ProgressEventType,
    ToWebViewMsgDef,
} from "../../webview-contract/webviewDefinitions/createCluster";

describe("Create cluster panel", () => {
    const parameters: CreateClusterParams = {
        isNewResourceGroup: false,
        resourceGroupName: "rg",
        location: "westus3",
        name: "cluster",
        preset: PresetType.Dev,
    };

    type DeploymentPoller = Awaited<ReturnType<ResourceManagementClient["resources"]["beginCreateOrUpdateById"]>>;

    function createPoller(status: ReturnType<DeploymentPoller["getOperationState"]>["status"]): DeploymentPoller {
        const state = { status, error: status === "failed" ? new Error("Deployment failed") : undefined };
        return {
            isDone: () => status !== "running",
            getOperationState: () => state,
            getResult: () => ({}),
            poll: async () => state,
            pollUntilDone: async () => {
                if (state.error) throw state.error;
                return {};
            },
            onProgress: () => () => undefined,
            serialize: async () => "",
            submitted: async () => undefined,
            toString: () => "",
            stopPolling: () => undefined,
            isStopped: () => false,
        };
    }

    function setup(resourceOptions?: ConstructorParameters<typeof ResourceManagementClient>[2]) {
        const credential = {
            getToken: async () => ({ token: "test-token", expiresOnTimestamp: Date.now() + 60000 }),
        };
        const aksClient = new ContainerServiceClient(credential, "subscription");
        const resourcesClient = new ResourceManagementClient(credential, "subscription", resourceOptions);
        sinon.stub(arm, "getAksClient").returns(aksClient);
        sinon.stub(arm, "getResourceManagementClient").returns(resourcesClient);
        const versions = sinon.stub(aksClient.managedClusters, "listKubernetesVersions");
        versions.resolves({ values: [{ version: "1.31", isDefault: true }] });
        const submit = sinon.stub(resourcesClient.resources, "beginCreateOrUpdateById");
        const getDeployment = sinon.stub(resourcesClient.resources, "getById").resolves({});
        const createGroup = sinon.stub(resourcesClient.resourceGroups, "createOrUpdate");
        const getProvider = sinon.stub(resourcesClient.providers, "get").resolves({
            resourceTypes: [{ resourceType: "managedClusters", locations: ["West US 3"] }],
        });
        const getGroups = sinon.stub(resourceGroups, "getResourceGroups").resolves({ succeeded: true, result: [] });
        const getAuthSession = sinon.stub().resolves({
            succeeded: true,
            result: {
                account: { id: "tenant/user", label: "test-user" },
            },
        });
        const sessionProvider: ReadyAzureSessionProvider = {
            signIn: async () => undefined,
            signInStatus: "SignedIn",
            availableTenants: [],
            selectedTenant: { id: "tenant", name: "tenant", countryCode: "US" },
            signInStatusChangeEvent: () => new vscode.Disposable(() => undefined),
            getAuthSession,
            dispose: () => undefined,
        };
        const updates: ToWebViewMsgDef["progressUpdate"][] = [];
        const postLocations = sinon.stub();
        const postGroups = sinon.stub();
        const webview: MessageSink<ToWebViewMsgDef> = {
            postGetLocationsResponse: postLocations,
            postGetResourceGroupsResponse: postGroups,
            postProgressUpdate: (update) => updates.push(update),
            postMergeKubeconfigResponse: () => undefined,
        };
        const showError = sinon.stub(vscode.window, "showErrorMessage");
        sinon.stub(vscode.window, "showInformationMessage");
        const showWarning = sinon.stub(vscode.window, "showWarningMessage");
        sinon.stub(telemetry, "reporter").value(sinon.createStubInstance(TelemetryReporter));
        const filteredClusters = sinon
            .stub(config, "getFilteredClusters")
            .returns([{ subscriptionId: "subscription", clusterName: "existing-cluster" }]);
        const updateFilter = sinon.stub(clusterfilter, "addItemToClusterFilter").resolves();
        const refreshTree = sinon.stub();
        const provider = new CreateClusterDataProvider(
            sessionProvider,
            "subscription",
            "Test subscription",
            refreshTree,
            "aks.createCluster",
        );
        const handler = provider.getMessageHandler(webview);
        return {
            versions,
            submit,
            getDeployment,
            createGroup,
            getProvider,
            getGroups,
            postLocations,
            postGroups,
            getAuthSession,
            updates,
            showError,
            showWarning,
            handler,
            filteredClusters,
            updateFilter,
            refreshTree,
            sessionProvider,
            provider,
        };
    }

    afterEach(() => sinon.restore());

    it("uses the configured Azure cloud for the portal creation recovery link", () => {
        const { provider } = setup();
        sinon.stub(azureAuth, "getEnvironment").returns(Environment.USGovernment);

        const url = new URL(provider.getInitialState().portalCreateUrl);

        assert.strictEqual(url.origin, new URL(Environment.USGovernment.portalUrl).origin);
        assert.ok(url.hash.startsWith("#create/microsoft.aks?"));
    });

    it("loads locations and allows an empty resource-group list", async () => {
        const { handler, postLocations, postGroups, updates } = setup();

        await handler.getLocationsRequest(undefined, "getLocationsRequest");
        await handler.getResourceGroupsRequest(undefined, "getResourceGroupsRequest");

        assert.ok(postLocations.calledOnceWithExactly({ locations: ["West US 3"] }));
        assert.ok(postGroups.calledOnceWithExactly({ groups: [] }));
        assert.deepStrictEqual(updates, []);
    });

    for (const failure of ["request rejected", "missing resource type", "missing locations"] as const) {
        it(`ends initial loading when location discovery has ${failure}`, async () => {
            const { getProvider, handler, updates, postLocations } = setup();
            if (failure === "request rejected") {
                getProvider.rejects(new Error("Location lookup denied"));
            } else {
                getProvider.resolves({
                    resourceTypes: failure === "missing resource type" ? [] : [{ resourceType: "managedClusters" }],
                });
            }

            await handler.getLocationsRequest(undefined, "getLocationsRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.ok(update.errorMessage);
            assert.strictEqual(update.deploymentPortalUrl, null);
            assert.ok(postLocations.notCalled);
        });
    }

    for (const throws of [false, true]) {
        it(`reports resource-group lookup ${throws ? "exceptions" : "failures"} in the panel`, async () => {
            const { getGroups, handler, updates, postGroups } = setup();
            if (throws) {
                getGroups.rejects(new Error("Resource-group lookup denied"));
            } else {
                getGroups.resolves({ succeeded: false, error: "Resource-group lookup denied" });
            }

            await handler.getResourceGroupsRequest(undefined, "getResourceGroupsRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.strictEqual(update.errorMessage, "Resource-group lookup denied");
            assert.strictEqual(update.deploymentPortalUrl, null);
            assert.ok(postGroups.notCalled);
        });
    }

    it("preserves resource-group creation errors and does not start cluster creation", async () => {
        const { createGroup, versions, submit, updates, handler, updateFilter } = setup();
        createGroup.rejects(new Error("Resource-group creation failed"));

        await handler.createClusterRequest({ ...parameters, isNewResourceGroup: true }, "createClusterRequest");

        const update = updates.at(-1);
        assert.strictEqual(update?.event, ProgressEventType.Failed);
        assert.strictEqual(update.errorMessage, "Resource-group creation failed");
        assert.ok(versions.notCalled);
        assert.ok(submit.notCalled);
        assert.ok(updateFilter.notCalled);
    });

    it("creates an Automatic cluster after successfully creating its resource group", async () => {
        const { createGroup, submit, handler, updates, updateFilter } = setup();
        createGroup.resolves({ name: parameters.resourceGroupName, location: parameters.location });
        submit.resolves(createPoller("succeeded"));

        await handler.createClusterRequest(
            { ...parameters, isNewResourceGroup: true, preset: PresetType.Automatic },
            "createClusterRequest",
        );

        assert.ok(createGroup.calledOnce);
        assert.ok(submit.calledOnce);
        assert.ok(createGroup.calledBefore(submit));
        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
        assert.ok(updateFilter.calledOnce);
    });

    for (const step of ["versions", "authentication"] as const) {
        it(`ends the spinner when ${step} throws before submission`, async () => {
            const { versions, getAuthSession, submit, updates, showError, handler, updateFilter } = setup();
            const failure = new Error(`${step} request failed`);
            (step === "versions" ? versions : getAuthSession).rejects(failure);

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.strictEqual(update.errorMessage, failure.message);
            assert.strictEqual(update.deploymentPortalUrl, null);
            assert.ok(showError.calledOnce);
            assert.ok(submit.notCalled);
            assert.ok(updateFilter.notCalled);
        });
    }

    it("does not link to a deployment before Azure accepts submission or after rejection", async () => {
        const { submit, getDeployment, updates, handler, updateFilter } = setup();
        let rejectSubmission: (reason: Error) => void = () => assert.fail("Submission was not started");
        submit.callsFake(
            () =>
                new Promise((_resolve, reject) => {
                    rejectSubmission = reject;
                }),
        );

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await new Promise<void>((resolve) => setImmediate(resolve));

        assert.ok(submit.calledOnce);
        const pending = updates.at(-1);
        assert.strictEqual(pending?.event, ProgressEventType.InProgress);
        assert.strictEqual(pending.deploymentPortalUrl, null);
        assert.strictEqual(pending.operationDescription, "Submitting cluster deployment to Azure");
        assert.ok(updateFilter.notCalled);

        rejectSubmission(new RestError("Deployment submission failed", { statusCode: 400 }));
        await creation;

        const failed = updates.at(-1);
        assert.strictEqual(failed?.event, ProgressEventType.Failed);
        assert.strictEqual(failed.errorMessage, "Deployment submission failed");
        assert.strictEqual(failed.deploymentPortalUrl, null);
        assert.ok(getDeployment.notCalled);
        assert.ok(updateFilter.notCalled);
    });

    it("shows the deployment link once accepted while provisioning is still running", async () => {
        const { submit, updates, handler } = setup();
        const poller = createPoller("succeeded");
        let finish: () => void = () => assert.fail("Polling did not start");
        sinon.stub(poller, "pollUntilDone").callsFake(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({});
                }),
        );
        submit.resolves(poller);

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await new Promise<void>((resolve) => setImmediate(resolve));

        const update = updates.at(-1);
        assert.strictEqual(update?.event, ProgressEventType.InProgress);
        assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
        finish();
        await creation;
        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
    });

    for (const failure of [
        {
            name: "InvalidTemplateDeployment without details",
            error: new RestError("Template rejected", { code: "InvalidTemplateDeployment", statusCode: 400 }),
            message: "Template rejected",
        },
        {
            name: "empty SDK message",
            error: new RestError("", { code: "AuthorizationFailed", statusCode: 403 }),
            message: "No error details were returned (error code: AuthorizationFailed).",
        },
        {
            name: "legacy nested SDK details",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        details: [null, { details: [{ code: "QuotaExceeded", message: "Insufficient vCPU quota" }] }],
                    },
                },
            }),
            message: "QuotaExceeded: Insufficient vCPU quota",
        },
        {
            name: "malformed SDK details",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: { error: { details: [null, "invalid", {}], message: 123 } },
            }),
            message: "Template rejected",
        },
        {
            name: "empty nested details with a readable parent",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        message: "Top-level deployment error",
                        details: [{ code: "PolicyDenied", message: "Entra authentication required", details: [{}] }],
                    },
                },
            }),
            message: "PolicyDenied: Entra authentication required",
        },
        {
            name: "empty sibling alongside a readable child detail",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        message: "Generic parent error",
                        details: [{}, { code: "QuotaExceeded", message: "Insufficient vCPU quota" }],
                    },
                },
            }),
            message: "QuotaExceeded: Insufficient vCPU quota",
        },
        {
            name: "code-only child details with a readable parent",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        message: "Entra authentication required",
                        details: [{ code: "PolicyDenied" }],
                    },
                },
            }),
            message: "PolicyDenied\nEntra authentication required",
        },
        {
            name: "code-only descendants with a readable ancestor",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        message: "Entra authentication required",
                        details: [{ code: "DeploymentFailed", details: [{ code: "PolicyDenied" }, null, {}] }],
                    },
                },
            }),
            message: "PolicyDenied\nDeploymentFailed\nEntra authentication required",
        },
        {
            name: "mixed code-only and readable child details with a readable parent",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: {
                    error: {
                        message: "Entra authentication required",
                        details: [
                            { code: "PolicyDenied" },
                            { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
                        ],
                    },
                },
            }),
            message: "PolicyDenied\nQuotaExceeded: Insufficient vCPU quota\nEntra authentication required",
        },
        {
            name: "mixed child details with a code-only parent and readable outer exception",
            error: Object.assign(new RestError("Entra authentication required", { statusCode: 400 }), {
                details: {
                    error: {
                        code: "DeploymentFailed",
                        details: [
                            { code: "PolicyDenied" },
                            { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
                        ],
                    },
                },
            }),
            message:
                "PolicyDenied\nQuotaExceeded: Insufficient vCPU quota\nDeploymentFailed\nEntra authentication required",
        },
        {
            name: "readable details from multiple SDK response sources with a code-only source",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: { error: { code: "DeploymentFailed" } },
                response: {
                    parsedBody: { error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" } },
                    bodyAsText: JSON.stringify({
                        error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
                    }),
                },
            }),
            message: "DeploymentFailed\nQuotaExceeded: Insufficient vCPU quota\nTemplate rejected",
        },
        {
            name: "readable first source with a code-only second source and readable outer exception",
            error: Object.assign(new RestError("actual explanation", { statusCode: 400 }), {
                details: { error: { code: "Generic", message: "generic" } },
                response: {
                    parsedBody: { error: { code: "PolicyDenied" } },
                },
            }),
            message: "Generic: generic\nPolicyDenied\nactual explanation",
        },
        {
            name: "invalid response JSON",
            error: Object.assign(new RestError("Invalid server response", { statusCode: 400 }), {
                response: { bodyAsText: "not JSON" },
            }),
            message: "Invalid server response",
        },
        {
            name: "malformed details with a readable parsed response",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: { error: null },
                response: { parsedBody: { error: { code: "PolicyDenied", message: "Authentication required" } } },
            }),
            message: "PolicyDenied: Authentication required",
        },
        {
            name: "empty details with a readable response body",
            error: Object.assign(new RestError("Template rejected", { statusCode: 400 }), {
                details: { error: {} },
                response: {
                    bodyAsText: JSON.stringify({ error: { code: "PolicyDenied", message: "Authentication required" } }),
                },
            }),
            message: "PolicyDenied: Authentication required",
        },
        {
            name: "code-only details with a readable outer exception",
            error: Object.assign(new RestError("Microsoft Entra ID authentication is required.", { statusCode: 400 }), {
                details: { error: { code: "PolicyDenied" } },
            }),
            message: "PolicyDenied\nMicrosoft Entra ID authentication is required.",
        },
        {
            name: "code-only details with an empty outer exception",
            error: Object.assign(new RestError("", { statusCode: 400 }), {
                details: { error: { code: "PolicyDenied" } },
            }),
            message: "PolicyDenied",
        },
    ]) {
        it(`reports ${failure.name} without crashing or changing the filter`, async () => {
            const { submit, getDeployment, updates, handler, showError, updateFilter } = setup();
            submit.rejects(failure.error);

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.strictEqual(update.errorMessage, failure.message);
            assert.strictEqual(update.deploymentPortalUrl, null);
            assert.ok(getDeployment.notCalled);
            assert.ok(showError.calledOnce);
            assert.ok(updateFilter.notCalled);
        });
    }

    it("bounds cyclic, deeply nested, wide, and oversized deployment errors without throwing", async () => {
        const cyclicNode: Record<string, unknown> = { code: "CyclicError" };
        cyclicNode.details = [cyclicNode];
        const cyclicError = Object.assign(new RestError("Outer cyclic explanation", { statusCode: 400 }), {
            details: { error: cyclicNode },
        });
        assert.strictEqual(getDeploymentErrorMessage(cyclicError), "CyclicError\nOuter cyclic explanation");
        assert.ok(getDeploymentErrorDetails(cyclicError)?.includes("[Circular]"));

        const depth = 12000;
        const deepJson = `{"error":${'{"details":['.repeat(depth)}{"code":"DeepLeaf","message":"Deep failure"}${"]}".repeat(depth)}}`;
        const deepError = Object.assign(new RestError("Outer deep explanation", { statusCode: 400 }), {
            response: { bodyAsText: deepJson },
        });
        const deepMessage = getDeploymentErrorMessage(deepError);
        assert.strictEqual(deepMessage, "Outer deep explanation");
        assert.ok((getDeploymentErrorDetails(deepError)?.length ?? 0) <= 32 * 1024);

        const wideChildren = Array.from({ length: 10000 }, (_, i) => ({
            code: `Err${i}`,
            message: `Failure number ${i}`,
        }));
        const wideError = Object.assign(new RestError("Outer wide explanation", { statusCode: 400 }), {
            details: { error: { code: "Parent", message: "Parent summary", details: wideChildren } },
        });
        const wideMessage = getDeploymentErrorMessage(wideError);
        assert.ok(wideMessage.includes("Err0: Failure number 0"));
        assert.ok(wideMessage.split("\n").length <= 21);
        assert.ok(wideMessage.length <= 8192);

        const eightMiB = "x".repeat(8 * 1024 * 1024);
        const oversizedError = Object.assign(new RestError(eightMiB, { statusCode: 400 }), {
            details: { error: { code: "Oversized", message: eightMiB } },
        });
        const oversizedMessage = getDeploymentErrorMessage(oversizedError);
        assert.ok(oversizedMessage.startsWith("Oversized: "));
        assert.ok(oversizedMessage.endsWith("..."));
        assert.ok(oversizedMessage.length <= 2048);
        assert.ok((getDeploymentErrorDetails(oversizedError)?.length ?? 0) <= 32 * 1024);

        const codeOnlyFlood = Object.assign(new RestError("Outer fallback", { statusCode: 400 }), {
            details: {
                error: {
                    code: "DeploymentFailed",
                    message: "Parent readable explanation",
                    details: Array.from({ length: 20 }, (_, i) => ({ code: `Code${i}` })),
                },
            },
        });
        assert.ok(getDeploymentErrorMessage(codeOnlyFlood).includes("DeploymentFailed: Parent readable explanation"));

        const paddedMessage = Object.assign(
            new RestError(`${" ".repeat(5000)}Real outer failure`, { statusCode: 400 }),
            {
                details: { error: { code: "Err", message: `${" ".repeat(5000)}Real detail failure` } },
            },
        );
        assert.strictEqual(getDeploymentErrorMessage(paddedMessage), "Err: Real detail failure");

        const throwingError = {
            message: "Readable outer message",
            get details(): unknown {
                throw new Error("getter boom");
            },
        };
        assert.strictEqual(getDeploymentErrorMessage(throwingError), "Readable outer message");
        assert.strictEqual(getDeploymentErrorDetails(throwingError), undefined);
        assert.strictEqual(getDeploymentErrorMessage(Object.create(null)), "");

        const { submit, updates, handler, showError, updateFilter } = setup();
        submit.rejects(deepError);
        await handler.createClusterRequest(parameters, "createClusterRequest");
        const update = updates.at(-1);
        assert.strictEqual(update?.event, ProgressEventType.Failed);
        assert.strictEqual(update.errorMessage, "Outer deep explanation");
        assert.ok(showError.calledOnce);
        assert.ok(updateFilter.notCalled);
    });

    for (const failure of [
        {
            status: 400,
            body: {
                error: {
                    code: "InvalidTemplateDeployment",
                    message: "The template deployment failed because of policy violation.",
                    details: [
                        {
                            code: "RequestDisallowedByPolicy",
                            message: "Microsoft Entra ID authentication is required.",
                        },
                        null,
                    ],
                },
            },
            message: "RequestDisallowedByPolicy: Microsoft Entra ID authentication is required.",
        },
        {
            status: 403,
            body: { error: { code: "AuthorizationFailed", message: "Missing deployment permissions" } },
            message: "AuthorizationFailed: Missing deployment permissions",
        },
        {
            status: 409,
            body: { error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" } },
            message: "QuotaExceeded: Insufficient vCPU quota",
        },
    ]) {
        it(`surfaces the rejection through the real SDK for HTTP ${failure.status}`, async () => {
            const requests: string[] = [];
            const { submit, getDeployment, updates, handler, showError, updateFilter } = setup({
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        return {
                            request,
                            status: failure.status,
                            headers: request.headers,
                            bodyAsText: JSON.stringify(failure.body),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.strictEqual(update.errorMessage, failure.message);
            assert.ok(updates.every((progress) => progress.deploymentPortalUrl === null));
            assert.deepStrictEqual(requests, ["PUT"]);
            assert.ok(showError.calledOnce);
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const outcome of [
        {
            name: "running deployment",
            provisioningState: "Running",
            expectedEvent: ProgressEventType.TrackingLost,
            updatesFilter: false,
            expectsWarning: true,
            expectsError: false,
        },
        {
            name: "succeeded deployment",
            provisioningState: "Succeeded",
            expectedEvent: ProgressEventType.Success,
            updatesFilter: true,
            expectsWarning: false,
            expectsError: false,
        },
        {
            name: "failed deployment",
            provisioningState: "Failed",
            deploymentError: { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
            expectedEvent: ProgressEventType.Failed,
            expectedMessage: "QuotaExceeded: Insufficient vCPU quota",
            updatesFilter: false,
            expectsWarning: false,
            expectsError: true,
        },
        {
            name: "canceled deployment",
            provisioningState: "Canceled",
            expectedEvent: ProgressEventType.Cancelled,
            updatesFilter: false,
            expectsWarning: false,
            expectsError: false,
        },
    ]) {
        it(`reconciles a submission transport error when Azure reports a ${outcome.name}`, async () => {
            const requests: string[] = [];
            const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
                retryOptions: { maxRetries: 0 },
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        if (request.method === "PUT") {
                            throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
                        }
                        return {
                            request,
                            status: 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                properties: {
                                    provisioningState: outcome.provisioningState,
                                    ...(outcome.deploymentError ? { error: outcome.deploymentError } : {}),
                                },
                            }),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.deepStrictEqual(requests, ["PUT", "GET"]);
            assert.strictEqual(update?.event, outcome.expectedEvent);
            assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
            if (outcome.expectedMessage) {
                assert.strictEqual(update.errorMessage, outcome.expectedMessage);
            }
            assert.strictEqual(showWarning.called, outcome.expectsWarning);
            assert.strictEqual(showError.called, outcome.expectsError);
            assert.strictEqual(updateFilter.called, outcome.updatesFilter);
        });
    }

    for (const recovered of [
        {
            name: "Running",
            expectedEvent: ProgressEventType.TrackingLost,
            updatesFilter: false,
            expectsWarning: true,
        },
        {
            name: "Succeeded",
            expectedEvent: ProgressEventType.Success,
            updatesFilter: true,
            expectsWarning: false,
        },
    ]) {
        it(`retries 404 during reconciliation and handles 404 -> ${recovered.name}`, async () => {
            const requests: string[] = [];
            let getCount = 0;
            const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
                retryOptions: { maxRetries: 0 },
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        if (request.method === "PUT") {
                            throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
                        }
                        getCount++;
                        if (getCount < 3) {
                            return {
                                request,
                                status: 404,
                                headers: request.headers,
                                bodyAsText: JSON.stringify({
                                    error: { code: "DeploymentNotFound", message: "Deployment not found" },
                                }),
                            };
                        }
                        return {
                            request,
                            status: 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                properties: { provisioningState: recovered.name },
                            }),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();
            const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

            const creation = handler.createClusterRequest(parameters, "createClusterRequest");
            await clock.tickAsync(6000);
            await creation;

            const update = updates.at(-1);
            assert.deepStrictEqual(requests, ["PUT", "GET", "GET", "GET"]);
            assert.strictEqual(update?.event, recovered.expectedEvent);
            assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
            assert.strictEqual(showWarning.called, recovered.expectsWarning);
            assert.ok(showError.notCalled);
            assert.strictEqual(updateFilter.called, recovered.updatesFilter);
        });
    }

    it("reports tracking lost rather than failed when reconciliation gets persistent 404s", async () => {
        const requests: string[] = [];
        const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
            retryOptions: { maxRetries: 0 },
            httpClient: {
                sendRequest: async (request) => {
                    requests.push(request.method);
                    if (request.method === "PUT") {
                        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
                    }
                    return {
                        request,
                        status: 404,
                        headers: request.headers,
                        bodyAsText: JSON.stringify({
                            error: { code: "DeploymentNotFound", message: "Deployment not found" },
                        }),
                    };
                },
            },
        });
        submit.restore();
        getDeployment.restore();
        const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await clock.tickAsync(14000);
        await creation;

        const update = updates.at(-1);
        assert.deepStrictEqual(requests, ["PUT", "GET", "GET", "GET", "GET"]);
        assert.strictEqual(update?.event, ProgressEventType.TrackingLost);
        assert.strictEqual(update.errorMessage, "socket hang up");
        assert.strictEqual(update.deploymentPortalUrl, null);
        assert.ok(showWarning.calledOnce);
        assert.ok(showError.notCalled);
        assert.ok(updateFilter.notCalled);
    });

    for (const retryStatus of [429, 400, 403]) {
        it(`reconciles instead of failing definitely when a retried PUT returns HTTP ${retryStatus}`, async () => {
            const requests: string[] = [];
            let putCount = 0;
            const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
                retryOptions: { maxRetries: 1, retryDelayInMs: 1, maxRetryDelayInMs: 1 },
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        if (request.method === "PUT") {
                            putCount++;
                            if (putCount === 1) {
                                throw new RestError("socket hang up", { code: "ECONNRESET", request });
                            }
                            return {
                                request,
                                status: retryStatus,
                                headers: request.headers,
                                bodyAsText: JSON.stringify({
                                    error: {
                                        code: `RetryStatus${retryStatus}`,
                                        message: `Retry returned ${retryStatus}`,
                                    },
                                }),
                            };
                        }
                        return {
                            request,
                            status: 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                properties: { provisioningState: "Running" },
                            }),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.deepStrictEqual(requests, ["PUT", "PUT", "GET"]);
            assert.strictEqual(update?.event, ProgressEventType.TrackingLost);
            assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
            assert.ok(showWarning.calledOnce);
            assert.ok(showError.notCalled);
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const scenario of [
        {
            name: "submission transport error and failed reconciliation GET",
            putError: () => {
                throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
            },
            getStatus: 503,
            expectedMessage: "socket hang up",
        },
        {
            name: "ambiguous HTTP 503 submission response and unavailable reconciliation GET",
            putStatus: 503,
            getStatus: 503,
            expectedMessage: "Service unavailable",
        },
    ]) {
        it(`reports tracking lost without a deployment link on ${scenario.name}`, async () => {
            const requests: string[] = [];
            const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
                retryOptions: { maxRetries: 0 },
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        if (request.method === "PUT" && scenario.putError) {
                            scenario.putError();
                        }
                        const status = request.method === "PUT" ? scenario.putStatus! : scenario.getStatus;
                        return {
                            request,
                            status,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                error: { code: "ServiceUnavailable", message: "Service unavailable" },
                            }),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.deepStrictEqual(requests, ["PUT", "GET"]);
            assert.strictEqual(update?.event, ProgressEventType.TrackingLost);
            assert.ok(update.errorMessage?.includes(scenario.expectedMessage));
            assert.strictEqual(update.deploymentPortalUrl, null);
            assert.ok(showWarning.calledOnce);
            assert.ok(showError.notCalled);
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const status of [200, 201]) {
        it(`completes creation through the real SDK after HTTP ${status}`, async () => {
            const requests: string[] = [];
            const { submit, updates, handler, updateFilter } = setup({
                httpClient: {
                    sendRequest: async (request) => {
                        requests.push(request.method);
                        return {
                            request,
                            status: request.method === "PUT" ? status : 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                properties: {
                                    provisioningState:
                                        status === 201 && request.method === "PUT" ? "Running" : "Succeeded",
                                },
                            }),
                        };
                    },
                },
            });
            submit.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
            assert.ok(updates.some((update) => update.deploymentPortalUrl?.includes("DeploymentDetailsBlade")));
            assert.ok(updateFilter.calledOnce);
            assert.deepStrictEqual(requests, status === 201 ? ["PUT", "GET"] : ["PUT"]);
        });
    }

    for (const status of ["Failed", "Canceled"]) {
        it(`handles a terminal ${status} result through the real SDK`, async () => {
            const { submit, updates, handler, updateFilter } = setup({
                httpClient: {
                    sendRequest: async (request) => {
                        if (request.method === "PUT") {
                            request.headers.set("azure-asyncoperation", "https://management.azure.com/operations/test");
                        }
                        return {
                            request,
                            status: request.method === "PUT" ? 201 : 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify(
                                request.method === "PUT"
                                    ? { properties: { provisioningState: "Running" } }
                                    : {
                                          status,
                                          error: { code: "DeploymentFailed", message: "Cluster provisioning failed" },
                                      },
                            ),
                        };
                    },
                },
            });
            submit.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.strictEqual(
                update?.event,
                status === "Failed" ? ProgressEventType.Failed : ProgressEventType.Cancelled,
            );
            assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
            if (status === "Failed") {
                assert.match(update.errorMessage || "", /Cluster provisioning failed/);
            }
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const source of ["status", "resource"] as const) {
        it(`preserves nested terminal errors from the SDK's ${source} response`, async () => {
            const error = {
                code: "DeploymentFailed",
                message: "One or more resource deployments failed.",
                details: [{ code: "QuotaExceeded", message: "Insufficient vCPU quota" }],
            };
            const { submit, getDeployment, updates, handler, updateFilter } = setup({
                httpClient: {
                    sendRequest: async (request) => {
                        if (source === "status" && request.method === "PUT") {
                            request.headers.set("azure-asyncoperation", "https://management.azure.com/operations/test");
                        }
                        return {
                            request,
                            status: request.method === "PUT" ? 201 : 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify(
                                request.method === "PUT"
                                    ? { properties: { provisioningState: "Running" } }
                                    : request.url.includes("/operations/test")
                                      ? { status: "Failed", error }
                                      : { properties: { provisioningState: "Failed", error } },
                            ),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const update = updates.at(-1);
            assert.strictEqual(update?.event, ProgressEventType.Failed);
            assert.ok(update.errorMessage);
            assert.ok(update.errorMessage.includes("QuotaExceeded: Insufficient vCPU quota"));
            assert.strictEqual(
                update.errorMessage.split("\n").filter((line) => line === "QuotaExceeded: Insufficient vCPU quota")
                    .length,
                1,
            );
            assert.ok(update.deploymentPortalUrl);
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const lookup of [
        { name: "no details", error: undefined, extraMessage: undefined },
        {
            name: "only a parent error",
            error: { code: "DeploymentFailed", message: "Cluster creation failed" },
            extraMessage: "DeploymentFailed: Cluster creation failed",
        },
        {
            name: "the same nested details",
            error: {
                code: "DeploymentFailed",
                message: "Cluster creation failed",
                details: [{ code: "QuotaExceeded", message: "Insufficient vCPU quota" }],
            },
            extraMessage: undefined,
        },
        {
            name: "a different rejection reason",
            error: { code: "PolicyDenied", message: "Entra authentication required" },
            extraMessage: "PolicyDenied: Entra authentication required",
        },
    ]) {
        it(`keeps the submission's nested failure when the deployment lookup has ${lookup.name}`, async () => {
            const { submit, getDeployment, updates, handler, showError, updateFilter } = setup({
                httpClient: {
                    sendRequest: async (request) => ({
                        request,
                        status: 200,
                        headers: request.headers,
                        bodyAsText: JSON.stringify({
                            properties: {
                                provisioningState: "Failed",
                                error: {
                                    code: "DeploymentFailed",
                                    message: "Cluster creation failed",
                                    details: [{ code: "QuotaExceeded", message: "Insufficient vCPU quota" }],
                                },
                            },
                        }),
                    }),
                },
            });
            submit.restore();
            getDeployment.resolves({ properties: { error: lookup.error } });

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const expected = [
                "QuotaExceeded: Insufficient vCPU quota",
                ...(lookup.extraMessage ? [lookup.extraMessage] : []),
            ];
            for (const update of updates.filter((update) => update.event === ProgressEventType.Failed)) {
                assert.ok(update.errorMessage?.includes(expected[0]));
                assert.ok(update.deploymentPortalUrl);
            }
            assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Failed);
            assert.deepStrictEqual(updates.at(-1)?.errorMessage?.split("\n"), expected);
            assert.ok(showError.calledOnce);
            assert.ok(showError.firstCall.args[0].includes(expected.join("\n")));
            assert.ok(updateFilter.notCalled);
        });
    }

    it("shows terminal failure before fetching details and preserves it if that lookup fails", async () => {
        const { submit, getDeployment, updates, handler, showWarning, updateFilter } = setup();
        submit.resolves(createPoller("failed"));
        let rejectDetails: (error: Error) => void = () => assert.fail("Error-details lookup did not start");
        getDeployment.callsFake(
            () =>
                new Promise((_resolve, reject) => {
                    rejectDetails = reject;
                }),
        );

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await new Promise<void>((resolve) => setImmediate(resolve));

        assert.ok(getDeployment.calledOnce);
        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Failed);
        assert.ok(updates.at(-1)?.deploymentPortalUrl);
        rejectDetails(new Error("Cannot read deployment details"));
        await creation;

        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Failed);
        assert.strictEqual(updates.at(-1)?.errorMessage, "Deployment failed");
        assert.ok(showWarning.calledOnce);
        assert.match(showWarning.firstCall.args[0], /Cannot read deployment details/);
        assert.ok(updateFilter.notCalled);
    });

    it("replaces an empty terminal fallback when the deployment lookup returns error details", async () => {
        const { submit, getDeployment, updates, handler } = setup();
        const poller = createPoller("failed");
        sinon.stub(poller, "getOperationState").returns({ status: "failed" });
        submit.resolves(poller);
        getDeployment.resolves({
            properties: { error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" } },
        });

        await handler.createClusterRequest(parameters, "createClusterRequest");

        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Failed);
        assert.strictEqual(updates.at(-1)?.errorMessage, "QuotaExceeded: Insufficient vCPU quota");
    });

    for (const transientFailure of [
        {
            name: "plain error",
            fail: () => {
                throw new Error("Temporary status request failure");
            },
        },
        {
            name: "RestError transport failure",
            fail: () => {
                throw new RestError("socket hang up", { code: "ECONNRESET" });
            },
        },
        {
            name: "HTTP 503 poll response",
            fail: (
                request: Parameters<
                    NonNullable<
                        NonNullable<ConstructorParameters<typeof ResourceManagementClient>[2]>["httpClient"]
                    >["sendRequest"]
                >[0],
            ) => ({
                request,
                status: 503,
                headers: request.headers,
                bodyAsText: JSON.stringify({ error: { code: "ServiceUnavailable", message: "Busy" } }),
            }),
        },
    ]) {
        it(`recovers from a transient ${transientFailure.name} during polling through the real SDK`, async () => {
            let requests = 0;
            const { submit, getDeployment, updates, handler, updateFilter } = setup({
                retryOptions: { maxRetries: 0 },
                httpClient: {
                    sendRequest: async (request) => {
                        requests++;
                        if (requests === 2) {
                            return transientFailure.fail(request);
                        }
                        return {
                            request,
                            status: request.method === "PUT" ? 201 : 200,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({
                                properties: { provisioningState: request.method === "PUT" ? "Running" : "Succeeded" },
                            }),
                        };
                    },
                },
            });
            submit.restore();
            getDeployment.restore();
            const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

            const creation = handler.createClusterRequest(parameters, "createClusterRequest");
            await clock.tickAsync(10000);
            await creation;

            assert.strictEqual(requests, 3);
            assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
            assert.ok(updates.every((update) => update.event !== ProgressEventType.Failed));
            assert.ok(updateFilter.calledOnce);
        });
    }

    it("reports tracking lost rather than failed when polling keeps returning HTTP 503 through the real SDK", async () => {
        let requests = 0;
        const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
            retryOptions: { maxRetries: 0 },
            httpClient: {
                sendRequest: async (request) => {
                    requests++;
                    if (request.method === "PUT") {
                        return {
                            request,
                            status: 201,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({ properties: { provisioningState: "Running" } }),
                        };
                    }
                    return {
                        request,
                        status: 503,
                        headers: request.headers,
                        bodyAsText: JSON.stringify({ error: { code: "ServiceUnavailable", message: "Busy" } }),
                    };
                },
            },
        });
        submit.restore();
        getDeployment.restore();
        const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await clock.tickAsync(30000);
        await creation;

        assert.strictEqual(requests, 5);
        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.TrackingLost);
        assert.ok(updates.at(-1)?.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
        assert.ok(showWarning.calledOnce);
        assert.ok(showError.notCalled);
        assert.ok(updateFilter.notCalled);
    });

    it("preserves a recovered terminal quota failure after HTTP 503 polling when details lookup fails", async () => {
        let requests = 0;
        const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup({
            retryOptions: { maxRetries: 0 },
            httpClient: {
                sendRequest: async (request) => {
                    requests++;
                    if (requests === 1) {
                        return {
                            request,
                            status: 201,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({ properties: { provisioningState: "Running" } }),
                        };
                    }
                    if (requests === 2 || requests === 4) {
                        return {
                            request,
                            status: 503,
                            headers: request.headers,
                            bodyAsText: JSON.stringify({ error: { code: "ServiceUnavailable", message: "Busy" } }),
                        };
                    }
                    return {
                        request,
                        status: 200,
                        headers: request.headers,
                        bodyAsText: JSON.stringify({
                            properties: {
                                provisioningState: "Failed",
                                error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
                            },
                        }),
                    };
                },
            },
        });
        submit.restore();
        getDeployment.restore();
        const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await clock.tickAsync(10000);
        await creation;

        const update = updates.at(-1);
        assert.strictEqual(requests, 4);
        assert.strictEqual(update?.event, ProgressEventType.Failed);
        assert.strictEqual(update.errorMessage, "QuotaExceeded: Insufficient vCPU quota");
        assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
        assert.ok(showWarning.calledOnce);
        assert.ok(showError.calledOnce);
        assert.ok(showError.firstCall.args[0].includes("QuotaExceeded: Insufficient vCPU quota"));
        assert.ok(updateFilter.notCalled);
    });

    it("refreshes a stale 503 response body during fallback polling so recovered quota errors stay visible", async () => {
        const { submit, getDeployment, updates, handler, showWarning, showError, updateFilter } = setup();
        const poller = createPoller("running");
        sinon.stub(poller, "pollUntilDone").rejects(new RestError("Busy", { statusCode: 503 }));
        submit.callsFake(async (_id, _apiVersion, _params, options) => {
            options?.onResponse?.(
                {
                    status: 503,
                    headers: {} as never,
                    request: {} as never,
                    parsedBody: { error: { code: "ServiceUnavailable", message: "Busy" } } as never,
                },
                {},
            );
            return poller;
        });
        getDeployment
            .onFirstCall()
            .resolves({
                properties: {
                    provisioningState: "Failed",
                    error: { code: "QuotaExceeded", message: "Insufficient vCPU quota" },
                },
            })
            .onSecondCall()
            .rejects(new Error("Details lookup failed"));
        const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await clock.tickAsync(10000);
        await creation;

        const update = updates.at(-1);
        assert.strictEqual(update?.event, ProgressEventType.Failed);
        assert.strictEqual(update.errorMessage, "QuotaExceeded: Insufficient vCPU quota");
        assert.ok(update.deploymentPortalUrl?.includes("DeploymentDetailsBlade"));
        assert.ok(showWarning.calledOnce);
        assert.ok(showError.calledOnce);
        assert.ok(showError.firstCall.args[0].includes("QuotaExceeded: Insufficient vCPU quota"));
        assert.ok(updateFilter.notCalled);
    });

    for (const step of ["no-versions", "no-session", "no-principal"] as const) {
        it(`leaves the active filter unchanged when preparation returns ${step}`, async () => {
            const { versions, getAuthSession, submit, updates, handler, updateFilter } = setup();
            if (step === "no-versions") {
                versions.resolves({ values: [] });
            } else if (step === "no-session") {
                getAuthSession.resolves({ succeeded: false, error: "No authentication session" });
            } else {
                getAuthSession.resolves({ succeeded: true, result: { account: { id: "", label: "test-user" } } });
            }

            await handler.createClusterRequest({ ...parameters, preset: PresetType.Automatic }, "createClusterRequest");

            assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Failed);
            assert.ok(submit.notCalled);
            assert.ok(updateFilter.notCalled);
        });
    }

    for (const status of ["failed", "canceled", "running"] as const) {
        it(`does not update the active filter when the deployment reports ${status}`, async () => {
            const { submit, updates, handler, updateFilter, refreshTree } = setup();
            submit.resolves(createPoller(status));

            await handler.createClusterRequest(parameters, "createClusterRequest");

            const expectedEvent =
                status === "failed"
                    ? ProgressEventType.Failed
                    : status === "canceled"
                      ? ProgressEventType.Cancelled
                      : ProgressEventType.TrackingLost;
            assert.strictEqual(updates.at(-1)?.event, expectedEvent);
            assert.ok(updateFilter.notCalled);
            assert.ok(refreshTree.notCalled);
        });
    }

    it("leaves the active filter unchanged when status tracking fails after retries", async () => {
        const { submit, updates, handler, updateFilter } = setup();
        const poller = createPoller("running");
        const poll = sinon.stub(poller, "pollUntilDone").rejects(new Error("Status request failed"));
        submit.resolves(poller);
        const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });

        const creation = handler.createClusterRequest(parameters, "createClusterRequest");
        await clock.tickAsync(30000);
        await creation;

        assert.strictEqual(poll.callCount, 4);
        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.TrackingLost);
        assert.ok(updates.at(-1)?.deploymentPortalUrl);
        assert.ok(updateFilter.notCalled);
    });

    it("adds a successfully created cluster to the active filter", async () => {
        const { submit, updates, handler, updateFilter, refreshTree, sessionProvider } = setup();
        submit.resolves(createPoller("succeeded"));

        await handler.createClusterRequest(parameters, "createClusterRequest");

        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
        assert.ok(
            updateFilter.calledOnceWithExactly("Test subscription", "subscription", parameters.name, sessionProvider),
        );
        assert.ok(refreshTree.notCalled);
    });

    it("refreshes the tree after successful creation when no filter is active", async () => {
        const { submit, handler, filteredClusters, updateFilter, refreshTree } = setup();
        filteredClusters.returns([]);
        submit.resolves(createPoller("succeeded"));

        await handler.createClusterRequest(parameters, "createClusterRequest");

        assert.ok(refreshTree.calledOnce);
        assert.ok(updateFilter.notCalled);
    });

    it("preserves creation success and warns when the cluster-filter update fails", async () => {
        const { submit, handler, updates, updateFilter, showWarning } = setup();
        submit.resolves(createPoller("succeeded"));
        updateFilter.rejects(new Error("Settings are read-only"));

        await handler.createClusterRequest(parameters, "createClusterRequest");

        assert.strictEqual(updates.at(-1)?.event, ProgressEventType.Success);
        assert.ok(showWarning.calledOnce);
        assert.match(showWarning.firstCall.args[0], /Settings are read-only/);
    });
});
