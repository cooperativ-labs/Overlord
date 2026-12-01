#!/usr/bin/env bash

# One-time GitHub setup for CI releases (.github/workflows/release.yml,
# contract/releases/README.md "One-time setup for CI releases"). Safe to run again:
# every step is skipped when it is already done.
#
#   scripts/setup-release-ci.sh            # do it
#   scripts/setup-release-ci.sh --dry-run  # print what it would do
#
# It needs the GitHub CLI logged in as a repository admin. It:
#   1. creates the `release` environment, usable only from `release` and `main`;
#   2. creates a deploy key with write access and stores its private half as the
#      environment secret RELEASE_DEPLOY_KEY (the key never stays on this machine);
#   3. creates the `release` branch at the last released commit (`prod`).
# It then lists the secrets only you can provide.

set -euo pipefail

ENVIRONMENT=release
RELEASE_BRANCH=release
DEPLOY_KEY_TITLE='Release workflow (prod and production tag)'
DEPLOY_KEY_SECRET=RELEASE_DEPLOY_KEY
DRY_RUN=false

for argument in "$@"; do
  case "$argument" in
    --dry-run) DRY_RUN=true ;;
    *)
      echo "Unknown argument: $argument" >&2
      exit 1
      ;;
  esac
done

command -v gh >/dev/null || { echo 'The GitHub CLI (gh) is required.' >&2; exit 1; }
cd "$(git rev-parse --show-toplevel)"
REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner)

step() { printf '\n→ %s\n' "$1"; }
run() {
  if [ "$DRY_RUN" = true ]; then
    printf '  would run: %s\n' "$*"
  else
    "$@"
  fi
}

step "Environment '$ENVIRONMENT' on $REPO, limited to the $RELEASE_BRANCH and main branches"
if [ "$DRY_RUN" = true ]; then
  echo "  would create or update the environment and its branch rules"
else
  echo '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' |
    gh api -X PUT "repos/$REPO/environments/$ENVIRONMENT" --input - >/dev/null
  existing=$(gh api "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" --jq '.branch_policies[].name')
  for branch in "$RELEASE_BRANCH" main; do
    if ! printf '%s\n' "$existing" | grep -qx "$branch"; then
      gh api -X POST "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" \
        -f name="$branch" -f type=branch >/dev/null
    fi
  done
  echo '  done'
fi

step "Deploy key '$DEPLOY_KEY_TITLE' and the $DEPLOY_KEY_SECRET secret"
has_secret=$(gh secret list --env "$ENVIRONMENT" --repo "$REPO" --json name --jq ".[] | select(.name == \"$DEPLOY_KEY_SECRET\") | .name" 2>/dev/null || true)
if [ -n "$has_secret" ]; then
  echo '  already configured'
elif [ "$DRY_RUN" = true ]; then
  echo '  would generate a key pair, add the public key as a write deploy key and store the private key as the secret'
else
  key_dir=$(mktemp -d)
  trap 'rm -rf "$key_dir"' EXIT
  ssh-keygen -q -t ed25519 -N '' -C "overlord-release-workflow" -f "$key_dir/key"
  gh repo deploy-key add "$key_dir/key.pub" --repo "$REPO" --allow-write --title "$DEPLOY_KEY_TITLE"
  gh secret set "$DEPLOY_KEY_SECRET" --env "$ENVIRONMENT" --repo "$REPO" < "$key_dir/key"
  rm -rf "$key_dir"
  echo '  done'
fi

step "Branch '$RELEASE_BRANCH'"
if git ls-remote --exit-code origin "refs/heads/$RELEASE_BRANCH" >/dev/null 2>&1; then
  echo '  already exists'
else
  released=$(git ls-remote origin refs/heads/prod | cut -f1)
  if [ -z "$released" ]; then
    echo '  origin has no prod branch; the first "git push origin main:release" will create the branch'
  else
    run git push origin "$released:refs/heads/$RELEASE_BRANCH"
  fi
fi

cat <<EOF

Still needed, from you (contract/releases/README.md lists what each one is):

  base64 -i DeveloperID.p12 | gh secret set CSC_LINK --env $ENVIRONMENT --repo $REPO
  gh secret set CSC_KEY_PASSWORD --env $ENVIRONMENT --repo $REPO
  gh secret set APPLE_API_KEY --env $ENVIRONMENT --repo $REPO < AuthKey_XXXXXXXXXX.p8
  gh secret set APPLE_API_KEY_ID --env $ENVIRONMENT --repo $REPO
  gh secret set APPLE_API_ISSUER --env $ENVIRONMENT --repo $REPO
  gh secret set RAILWAY_TOKEN --env $ENVIRONMENT --repo $REPO

and, on npmjs.com, the trusted publisher for overlord-cli:
  GitHub Actions, $REPO, workflow release.yml, environment $ENVIRONMENT.
EOF
