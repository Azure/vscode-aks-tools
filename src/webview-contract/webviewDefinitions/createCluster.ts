import { WebviewDefinition } from "../webviewTypes";

export interface InitialState {
    subscriptionId: string;
    subscriptionName: string;
    portalCreateUrl: string;
}

export interface ResourceGroup {
    name: string;
    location: string;
}

export enum ProgressEventType {
    InProgress,
    Cancelled,
    Failed,
    Success,
    TrackingLost,
}

export type CreatedCluster = {
    portalUrl: string;
};

export interface CreateClusterParams {
    isNewResourceGroup: boolean;
    resourceGroupName: string;
    location: string;
    name: string;
    preset: PresetType;
}

export enum PresetType {
    Dev,
    Automatic,
}

export type ToVsCodeMsgDef = {
    getLocationsRequest: void;
    getResourceGroupsRequest: void;
    createClusterRequest: CreateClusterParams;
    mergeKubeconfigRequest: {
        resourceGroupName: string;
        name: string;
    };
};

export type ToWebViewMsgDef = {
    getLocationsResponse: {
        locations: string[];
    };
    getResourceGroupsResponse: {
        groups: ResourceGroup[];
    };
    progressUpdate: {
        operationDescription: string;
        event: ProgressEventType;
        errorMessage: string | null;
        deploymentPortalUrl: string | null;
        createdCluster: CreatedCluster | null;
    };
    mergeKubeconfigResponse: void;
};

export type CreateClusterDefinition = WebviewDefinition<InitialState, ToVsCodeMsgDef, ToWebViewMsgDef>;
