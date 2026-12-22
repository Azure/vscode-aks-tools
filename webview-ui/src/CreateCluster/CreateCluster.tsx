import { useEffect } from "react";
import { CreateClusterInput } from "./CreateClusterInput";
import { Success } from "./Success";
import { InitialState, PresetType } from "../../../src/webview-contract/webviewDefinitions/createCluster";
import { Stage, stateUpdater, vscode } from "./helpers/state";
import { useStateManagement } from "../utilities/state";
import { ProgressRing } from "../components/ProgressRing";
import styles from "./CreateCluster.module.css";
import * as l10n from "@vscode/l10n";

export function CreateCluster(initialState: InitialState) {
    const { state, eventHandlers } = useStateManagement(stateUpdater, initialState, vscode);

    useEffect(() => {
        if (state.stage === Stage.Uninitialized) {
            vscode.postGetLocationsRequest();
            vscode.postGetResourceGroupsRequest();
            eventHandlers.onSetInitializing();
        }
    });

    useEffect(() => {
        if (state.stage === Stage.Loading && state.locations !== null && state.resourceGroups !== null) {
            eventHandlers.onSetInitialized();
        }
    }, [state.stage, state.locations, state.resourceGroups, eventHandlers]);

    function getSummary() {
        if (!state.createParams || state.stage === Stage.CollectingInput) {
            return null;
        }

        const { name, resourceGroupName, location, preset } = state.createParams;
        return (
            <div className={styles.summary}>
                <span>
                    {l10n.t("Cluster name:")} {name}
                </span>
                <span>
                    {l10n.t("Resource group:")} {resourceGroupName}
                </span>
                <span>
                    {l10n.t("Region:")} {location}
                </span>
                <span>
                    {l10n.t("Preset:")}{" "}
                    {preset === PresetType.Automatic ? l10n.t("Automatic (preview)") : l10n.t("Dev/Test")}
                </span>
            </div>
        );
    }

    function getDeploymentLink() {
        return (
            state.deploymentPortalUrl && (
                <p>
                    <a href={state.deploymentPortalUrl} target="_blank" rel="noopener noreferrer">
                        {l10n.t("View deployment in Azure portal")}
                    </a>
                </p>
            )
        );
    }

    function getBody() {
        switch (state.stage) {
            case Stage.Uninitialized:
            case Stage.Loading:
                return <p>{l10n.t("Loading...")}</p>;
            case Stage.CollectingInput:
                return (
                    <CreateClusterInput
                        locations={state.locations!}
                        resourceGroups={state.resourceGroups!}
                        portalCreateUrl={state.portalCreateUrl}
                        eventHandlers={eventHandlers}
                        vscode={vscode}
                    />
                );
            case Stage.Creating:
                return (
                    <>
                        <h3>{l10n.t("Creating Cluster")}</h3>
                        <p role="status" aria-live="polite">
                            {state.message}
                        </p>
                        {getDeploymentLink()}
                        <ProgressRing />
                    </>
                );
            case Stage.Failed:
                return (
                    <>
                        <h3>{l10n.t("Error Creating Cluster")}</h3>
                        <p role="alert" className={styles.errorMessage}>
                            {state.message}
                        </p>
                        {getDeploymentLink()}
                        <p>
                            <a href={state.portalCreateUrl} target="_blank" rel="noopener noreferrer">
                                {l10n.t("Create in Azure Portal")}
                            </a>
                        </p>
                        <p>
                            {l10n.t(
                                "Starts a new cluster creation flow with more configuration options. It does not resume or clean up this attempt.",
                            )}
                        </p>
                    </>
                );
            case Stage.TrackingLost:
                return (
                    <>
                        <h3>{l10n.t("Couldn't Get Cluster Creation Status")}</h3>
                        <p>
                            {state.deploymentPortalUrl
                                ? l10n.t("The deployment may still be running. Check its status in the Azure portal.")
                                : l10n.t(
                                      "Couldn't confirm whether Azure accepted the deployment. Check your resource group in the Azure portal before starting another attempt.",
                                  )}
                        </p>
                        <p role="alert" className={styles.errorMessage}>
                            {state.message}
                        </p>
                        {getDeploymentLink()}
                    </>
                );
            case Stage.Succeeded:
                return (
                    <Success
                        portalClusterUrl={state.createdCluster?.portalUrl || ""}
                        name={state.createParams?.name || ""}
                        isMergingKubeconfig={state.isMergingKubeconfig}
                        onMergeKubeconfig={() => {
                            if (!state.createParams) return;
                            eventHandlers.onSetMergingKubeconfig();
                            vscode.postMergeKubeconfigRequest({
                                resourceGroupName: state.createParams.resourceGroupName,
                                name: state.createParams.name,
                            });
                        }}
                    />
                );
            default:
                throw new Error(`Unexpected stage ${state.stage}`);
        }
    }

    return (
        <>
            <h1>{l10n.t("Create AKS Cluster")}</h1>
            <label>
                {l10n.t("Subscription:")} {state.subscriptionName}
            </label>
            {getSummary()}
            {getBody()}
        </>
    );
}
