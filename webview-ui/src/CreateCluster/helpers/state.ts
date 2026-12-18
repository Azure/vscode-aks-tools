import {
    CreateClusterParams,
    CreatedCluster,
    InitialState,
    ProgressEventType,
    ResourceGroup,
} from "../../../../src/webview-contract/webviewDefinitions/createCluster";
import { WebviewStateUpdater } from "../../utilities/state";
import { getWebviewMessageContext } from "../../utilities/vscode";
import * as l10n from "@vscode/l10n";

export enum Stage {
    Uninitialized,
    Loading,
    CollectingInput,
    Creating,
    Failed,
    Succeeded,
    TrackingLost,
}

export type CreateClusterState = InitialState & {
    stage: Stage;
    message: string | null;
    locations: string[] | null;
    resourceGroups: ResourceGroup[] | null;
    createParams: CreateClusterParams | null;
    deploymentPortalUrl: string | null;
    createdCluster: CreatedCluster | null;
    isMergingKubeconfig: boolean;
};

export type EventDef = {
    setInitializing: void;
    setInitialized: void;
    setCreating: {
        parameters: CreateClusterParams;
    };
    setMergingKubeconfig: void;
};

export const stateUpdater: WebviewStateUpdater<"createCluster", EventDef, CreateClusterState> = {
    createState: (initialState) => ({
        ...initialState,
        stage: Stage.Uninitialized,
        message: null,
        locations: null,
        resourceGroups: null,
        createParams: null,
        deploymentPortalUrl: null,
        createdCluster: null,
        isMergingKubeconfig: false,
    }),
    vscodeMessageHandler: {
        getLocationsResponse: (state, args) => ({ ...state, locations: args.locations }),
        getResourceGroupsResponse: (state, args) => ({ ...state, resourceGroups: args.groups }),
        progressUpdate: (state, args) => ({
            ...state,
            ...getStageAndMessage(args.operationDescription, args.event, args.errorMessage),
            deploymentPortalUrl: args.deploymentPortalUrl,
            createdCluster: args.createdCluster,
        }),
        mergeKubeconfigResponse: (state) => ({ ...state, isMergingKubeconfig: false }),
    },
    eventHandler: {
        setInitializing: (state) => ({ ...state, stage: Stage.Loading }),
        setInitialized: (state) => ({ ...state, stage: Stage.CollectingInput }),
        setCreating: (state, args) => ({
            ...state,
            stage: Stage.Creating,
            createParams: args.parameters,
            message: l10n.t("Sending create cluster request"),
            deploymentPortalUrl: null,
            createdCluster: null,
        }),
        setMergingKubeconfig: (state) => ({ ...state, isMergingKubeconfig: true }),
    },
};

function getStageAndMessage(
    operationDescription: string,
    event: ProgressEventType,
    errorMessage: string | null,
): Pick<CreateClusterState, "stage" | "message"> {
    switch (event) {
        case ProgressEventType.InProgress:
            return { stage: Stage.Creating, message: operationDescription };
        case ProgressEventType.Cancelled:
            return { stage: Stage.Failed, message: l10n.t("Operation was cancelled.") };
        case ProgressEventType.Failed:
            return { stage: Stage.Failed, message: errorMessage };
        case ProgressEventType.Success:
            return { stage: Stage.Succeeded, message: null };
        case ProgressEventType.TrackingLost:
            return { stage: Stage.TrackingLost, message: errorMessage };
    }
}

export const vscode = getWebviewMessageContext<"createCluster">({
    createClusterRequest: null,
    getLocationsRequest: null,
    getResourceGroupsRequest: null,
    mergeKubeconfigRequest: null,
});
