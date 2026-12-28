#!/bin/bash

# Unified Cloud Run Deployment Script
# Usage: ./deploy.sh <target>
#   ./deploy.sh aspect   — deploy to aspect-agents project
#   ./deploy.sh freeda   — deploy to menopause-bot project
#   ./deploy.sh staging  — deploy to lybi-staging (Lybi's own project, Tel Aviv; task #913)
#       Builds the pushed commit, not the working folder (deploy/lybi/prepare-build.js).
#       --dry-run      check and list what would be uploaded; deploys nothing
#       --no-traffic   deploy beside the live revision, under a tagged URL (--tag <name>, default "candidate")

set -e

TARGET="${1}"

if [ -z "$TARGET" ]; then
  echo "Usage: ./deploy.sh <aspect|freeda|staging>"
  exit 1
fi

# ── Target configuration ───────────────────────────────────────────────────
# Defaults = production sizing. A target overrides only what differs.

REGION="europe-west1"
SERVICE_ACCOUNT=""         # empty = Cloud Run's default identity
CLEAN_SOURCE=""            # set = build the pushed commit instead of the working folder (Lybi environments)
MIN_INSTANCES=1
MAX_INSTANCES=3
CPU=2
MEMORY=4Gi

case "$TARGET" in
  aspect)
    # Aspect's own server (2026-11-11). The Origin service it replaced,
    # aspect-agent-server, stays frozen as Lybi's benchmark: no target deploys it.
    # Half the production size: by day the old 2 vCPU / 4 GiB box used under
    # 30% CPU and 15% memory; only the nightly imports fill it, and they still
    # finish before morning on one vCPU (30-day metrics, 2026-11-11).
    PROJECT_ID="aspect-agents"
    SERVICE_NAME="aspect-server"
    CLOUD_SQL_INSTANCES="aspect-agents:europe-west1:aspect-agents-db,aspect-agents:europe-west1:aspect-data-db"
    ENV_FILE=".env.production.aspect"
    CPU=1
    MEMORY=2Gi
    ;;
  freeda)
    PROJECT_ID="menopause-bot"
    SERVICE_NAME="freeda-agent-server"
    CLOUD_SQL_INSTANCES="menopause-bot:me-west1:lybi-db,aspect-agents:europe-west1:aspect-agents-db"
    ENV_FILE=".env.production.freeda"
    ;;
  staging)
    # Lybi staging: everything in Tel Aviv, same machine size as production
    # (so load tests compare), but scales to zero when nobody uses it.
    PROJECT_ID="lybi-staging"
    SERVICE_NAME="lybi-server"
    REGION="me-west1"
    CLOUD_SQL_INSTANCES="lybi-staging:me-west1:lybi-staging-db"
    ENV_FILE=".env.production.staging"
    MIN_INSTANCES=0  # sleeps when idle (Ido gift period ended, Shlomi 2026-12-25)
    # Its own identity: only Cloud SQL client + logs/metrics/traces. The org does
    # not grant the default compute account anything automatically.
    SERVICE_ACCOUNT="lybi-server@lybi-staging.iam.gserviceaccount.com"
    CLEAN_SOURCE=1
    ;;
  *)
    echo "Unknown target: $TARGET"
    echo "Available targets: aspect, freeda, staging"
    exit 1
    ;;
esac

# ── Options (Lybi environments only) ────────────────────────────────────────

DRY_RUN=""
NO_TRAFFIC=""
TAG="candidate"
if [ -n "$CLEAN_SOURCE" ]; then
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run)    DRY_RUN=1 ;;
      --no-traffic) NO_TRAFFIC=1 ;;
      --tag)        TAG="${2:?--tag needs a name}"; shift ;;
      *) echo "Unknown option: $1"; exit 1 ;;
    esac
    shift
  done
fi

# ── Load environment variables ─────────────────────────────────────────────

if [ ! -f "$ENV_FILE" ]; then
  echo "Error: $ENV_FILE not found!"
  exit 1
fi

echo "Deploying to Cloud Run..."
echo "   Target:    $TARGET"
echo "   Project:   $PROJECT_ID"
echo "   Service:   $SERVICE_NAME"
echo "   Region:    $REGION"
echo "   Cloud SQL: $CLOUD_SQL_INSTANCES"
echo "   Env file:  $ENV_FILE"
echo ""

# A Lybi environment is built from the pushed commit: an export with no
# git-ignored file in it, checked for secrets. The others upload the folder.
SOURCE_DIR="."
if [ -n "$CLEAN_SOURCE" ]; then
  echo "Checking the build:"
  if [ -n "$DRY_RUN" ]; then
    node deploy/lybi/prepare-build.js --env-file "$ENV_FILE" --project "$PROJECT_ID" --dry-run
    exit $?
  fi
  SOURCE_DIR=$(node deploy/lybi/prepare-build.js --env-file "$ENV_FILE" --project "$PROJECT_ID")
  if [ ! -f "$SOURCE_DIR/server.js" ]; then
    echo "Error: the build export is missing"
    exit 1
  fi
  trap 'rm -rf "$SOURCE_DIR"' EXIT
  echo ""
fi

# Origin's targets (aspect, freeda) keep the old behaviour (set the active
# project). Every Lybi environment (staging, lybi-<customer>, …) names its
# project per command, so the active gcloud project and account — what the
# origin deploys rely on — are never changed.
if [ "$TARGET" = "aspect" ] || [ "$TARGET" = "freeda" ]; then
  gcloud config set project $PROJECT_ID
  PROJECT_FLAG=""
else
  PROJECT_FLAG="--project=$PROJECT_ID"
fi

# Generate a YAML env vars file
ENV_YAML_FILE=$(mktemp /tmp/env-vars-XXXXXX.yaml)
if [ -n "$CLEAN_SOURCE" ]; then
  trap 'rm -f "$ENV_YAML_FILE"; rm -rf "$SOURCE_DIR"' EXIT
else
  trap "rm -f $ENV_YAML_FILE" EXIT
fi

while IFS= read -r line; do
  line=$(echo "$line" | tr -d '\r')
  [[ -z "$line" || "$line" =~ ^# ]] && continue

  key="${line%%=*}"
  value="${line#*=}"

  echo "$key: '$value'" >> "$ENV_YAML_FILE"
done < "$ENV_FILE"

echo "   Environment variables loaded from $ENV_FILE"

# ── Deploy ─────────────────────────────────────────────────────────────────

gcloud run deploy $SERVICE_NAME \
  $PROJECT_FLAG \
  --source "$SOURCE_DIR" \
  --platform managed \
  --region $REGION \
  --allow-unauthenticated \
  --min-instances $MIN_INSTANCES \
  --max-instances $MAX_INSTANCES \
  --cpu $CPU \
  --memory $MEMORY \
  --timeout 3600 \
  --no-cpu-throttling \
  --set-cloudsql-instances $CLOUD_SQL_INSTANCES \
  --env-vars-file "$ENV_YAML_FILE" \
  ${SERVICE_ACCOUNT:+--service-account=$SERVICE_ACCOUNT} \
  ${NO_TRAFFIC:+--no-traffic --tag=$TAG}

# Aspect's nightly data loads run on their own service, aspect-reload-worker
# (2026-12-28): one instance that autoscaling never removes. On aspect-server
# the loads ran in the background of whichever of the 1-3 instances took the
# scheduler tick, and Cloud Run shut the extra ones down mid-run — 53 failed
# runs in 30 days. The worker runs the same image, so it moves with every deploy.
# Cloud Scheduler's data-loader-tick calls it with an OIDC token; it is not public.
if [ "$TARGET" = "aspect" ]; then
  IMAGE=$(gcloud run services describe $SERVICE_NAME --region $REGION --format 'value(spec.template.spec.containers[0].image)')
  gcloud run services update aspect-reload-worker \
    --region $REGION \
    --image "$IMAGE" \
    --env-vars-file "$ENV_YAML_FILE"
fi

echo ""
if [ -n "$NO_TRAFFIC" ]; then
  echo "Deployed WITHOUT traffic, under the tag '$TAG'. After checking it:"
  echo "   gcloud run services update-traffic $SERVICE_NAME --region=$REGION --project=$PROJECT_ID --to-latest"
  echo "Until then every later deploy also gets no traffic (Cloud Run pins the live revision)."
fi
echo "Deployment complete! ($TARGET)"
