# Show Properties, Show in Azure Portal

## Show in Azure Portal

Right-click your AKS cluster > **Show In Azure Portal** to navigate to AKS cluster overview page in Azure Portal.

## Show Properties

Right-click your AKS cluster > **Show Properties** to display AKS cluster and agent pool properties such as provisioning state, FQDN, Kubernetes version, node version, VM type and size, operating system, disk size, and node provisioning state.

This page also enables cluster and node pool operations such as `Abort Last Operation` and `Reconcile`.

The version information identifies available Kubernetes upgrades and whether the current version is out of support. If upgrade-profile data is temporarily unavailable, core cluster properties remain visible, unknown values are identified, and the page offers a retry instead of enabling operations without enough state.

![Abort operation](../resources/show-properties-abort.png)
![Reconcile operation](../resources/show-properties-reconcile.png)
![Kubernetes version information](../resources/show-properties-page-k8s-available-versions.png)

## Create cluster from Azure Portal

Right-click your Azure subscription > **Create Cluster** > **Create Cluster From Azure Portal** to navigate to AKS create cluster page in Azure Portal.

## Create cluster

Right-click your Azure subscription > **Create Cluster** > **Create Cluster From VS Code** to start a two-step wizard where you enter a valid cluster name and select an existing resource group. The deployment page keeps the selected cluster details visible, shows creation progress and any loading, preparation, or deployment errors, and retries transient status errors. If creating a new resource group fails, cluster creation stops and its error remains visible.

**View deployment in Azure portal** is available only after Azure accepts deployment submission and remains available if later status tracking fails. Explicit submission rejections appear in the panel without a link to a nonexistent deployment. If a transport or server error leaves submission status unclear, the panel checks the deployment status before treating creation as failed and warns to verify the resource group in Azure Portal before retrying if acceptance cannot be confirmed. After successful creation, you can navigate to the cluster in the portal or merge it directly into your kubeconfig.

On confirmed failure, **Create in Azure Portal** opens a new creation flow with additional configuration options. It does not resume or clean up the failed attempt. If status tracking is lost, check the existing deployment before starting another creation.

If a cluster filter is active, the new cluster is added only after creation succeeds. Failed or cancelled creation and lost status tracking leave the filter unchanged.

![Step 1: Create Cluster Name](../resources/vscode-create-cluster-step-1.png)

![Step 2: Select ResourceGroup Name](../resources/vscode-create-cluster-step-2.png)

![Creation message notification](../resources/vscode-creating-notification.png)

![Successful Creation](../resources/vscode-creation-successful.png)

## Start or Stop AKS cluster

Right-click your AKS cluster > **Show Properties** to display the AKS cluster properties. Within the page there will be **Stop/Start Cluster** button to perform the start or stop the cluster operation.

![Start and stop buttons on the cluster properties page](../resources/aks-startstop-cluster.png)
