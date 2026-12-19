$shortTimeout = 120
$longTimeout = 3600

Write-Host "Bootstrapping Kubernetes Cluster..."

############################################
# 1. Namespaces
############################################

Write-Host "Creating namespaces..."
kubectl apply -R -f .\namespaces\

############################################
# 2. Install Monitoring (Helm)
############################################

Write-Host "Installing kube-prometheus-stack..."

helm repo add prometheus-community https://prometheus-community.github.io/helm-charts 2>$null
helm repo update

helm upgrade --install monitoring prometheus-community/kube-prometheus-stack `
  --namespace monitoring `
  --create-namespace `
  -f .\monitoring\values.yaml

Write-Host "Waiting for monitoring pods..."
kubectl wait --for=condition=Ready pods --all -n monitoring --timeout=${shortTimeout}s

############################################
# 3. Deploy App
############################################

Write-Host "Deploying Shared configuration..."
kubectl apply -R -f .\app\config\

Write-Host "Deploying Storage..."
kubectl apply -R -f .\app\infrastructure\storage\

Write-Host "Deploying Postgres..."
kubectl apply -R -f .\app\infrastructure\postgres\

Write-Host "Deploying Jobs..."
kubectl apply -R -f .\app\jobs\

kubectl wait --for=condition=Complete jobs --all -n app --timeout=${longTimeout}s

Write-Host "Deploying Application..."
kubectl apply -R -f .\app\

Write-Host "Waiting for application deployments..."

$deployments = kubectl get deployments -n app -o name

foreach ($deployment in $deployments) {
    Write-Host "Waiting for $deployment..."

    kubectl rollout status $deployment `
        -n app `
        --timeout=${longTimeout}s

    if ($LASTEXITCODE -ne 0) {
        Write-Error "$deployment failed to become ready."
        exit 1
    }
}

Write-Host "Waiting for application StatefulSets..."

$statefulSets = kubectl get statefulsets -n app -o name

foreach ($statefulSet in $statefulSets) {
    Write-Host "Waiting for $statefulSet..."

    kubectl rollout status $statefulSet `
        -n app `
        --timeout=${longTimeout}s

    if ($LASTEXITCODE -ne 0) {
        Write-Error "$statefulSet failed to become ready."
        exit 1
    }
}


############################################
# 4. Verify Persistent Volume Claims
############################################

Write-Host "Checking Persistent Volume Claims..."

$expectedPVCs = @(
    "llm-model-data",
    "postgres-storage-postgres-0"
)

$pvcTimeout = 180
$interval = 5
$elapsed = 0

do {
    $pendingPVCs = @()

    foreach ($pvc in $expectedPVCs) {
        $status = kubectl get pvc $pvc `
            -n app `
            -o jsonpath='{.status.phase}' 2>$null

        if ($status -ne "Bound") {
            $pendingPVCs += "$pvc ($status)"
        }
    }

    if ($pendingPVCs.Count -eq 0) {
        break
    }

    Write-Host "Waiting for PVCs: $($pendingPVCs -join ', ')"

    Start-Sleep -Seconds $interval
    $elapsed += $interval

} while ($elapsed -lt $pvcTimeout)

if ($pendingPVCs.Count -gt 0) {
    Write-Error "The following PVCs failed to become Bound:"
    $pendingPVCs | ForEach-Object { Write-Host "  $_" }

    Write-Host "`nPVC details:"
    kubectl describe pvc -n app

    exit 1
}

Write-Host "All expected PVCs are successfully Bound."

############################################
# 5. Install KEDA and deploy ScaledObject
############################################
Write-Host "Installing KEDA..."

helm repo add kedacore https://kedacore.github.io/charts 2>$null
helm repo update

helm upgrade --install keda kedacore/keda `
  --namespace keda `
  --create-namespace

Write-Host "Waiting for KEDA operator..."
kubectl wait --for=condition=Available deployment/keda-operator -n keda --timeout=${shortTimeout}s

Write-Host "Deploying KEDA ScaledObject..."
kubectl apply -R -f .\keda\

############################################
# 6. Apply Monitoring Resources
############################################

Write-Host "Applying ServiceMonitors and dashboards..."
kubectl apply -R -f .\monitoring\monitors\
kubectl apply -R -f .\monitoring\dashboards\

############################################
# 7. Install Ingress Controller
############################################

Write-Host "Installing ingress controller..."
kubectl apply -f .\ingress\controller.yaml

Write-Host "Waiting for ingress controller deployment..."

kubectl wait --namespace ingress-nginx `
  --for=condition=available deployment/ingress-nginx-controller `
  --timeout=120s

if ($LASTEXITCODE -ne 0) {
    Write-Error "Ingress controller failed to become ready."
    exit 1
}

Write-Host "Ingress controller is ready."

Write-Host "Waiting for admission webhook service endpoints..."

$timeoutSeconds = 60
$interval = 3
$elapsed = 0

do {
    $endpoints = kubectl get endpoints ingress-nginx-controller-admission `
        -n ingress-nginx `
        -o jsonpath='{.subsets[*].addresses[*].ip}'

    if ($endpoints) { break }

    Start-Sleep -Seconds $interval
    $elapsed += $interval

} while ($elapsed -lt $timeoutSeconds)

if (-not $endpoints) {
    Write-Error "Admission webhook endpoints not ready."
    exit 1
}

Write-Host "Admission webhook is ready."

############################################
# 8. Apply Ingress Resource
############################################

Write-Host "Applying ingress resources..."

$interval = 5
$elapsed = 0
$success = $false

do {
    kubectl apply -f .\ingress\api-ingress.yaml 2>$null
    kubectl apply -f .\ingress\frontend-ingress.yaml 2>$null

    if ($LASTEXITCODE -eq 0) {
        $success = $true
        break
    }

    Write-Host "Webhook not ready yet, retrying..."
    Start-Sleep -Seconds $interval
    $elapsed += $interval

} while ($elapsed -lt $shortTimeout)

if (-not $success) {
    Write-Error "Failed to apply ingress resources after waiting."
    exit 1
}

Write-Host "Ingress resources applied successfully."

Write-Host "Cluster bootstrap complete"
