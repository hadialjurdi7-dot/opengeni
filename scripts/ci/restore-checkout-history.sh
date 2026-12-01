#!/usr/bin/env bash
# Restore the full history of a shallow CI checkout from origin without listing
# every ref. Callers pass the identity the checkout must have:
#   EXPECTED_CHECKOUT_SHA       commit the checked-out HEAD must equal
#   EXPECTED_CHECKOUT_REF       ref that must point at the checked-out HEAD
#   EXPECTED_SELECTED_PULL_REF  refs/pull/<n>/head that must point at it too
set -euo pipefail

checked_out_sha="$(git rev-parse HEAD 2>/dev/null)"
selected_fetch="$checked_out_sha"
if [ -n "${EXPECTED_SELECTED_PULL_REF:-}" ]; then
  if [[ ! "$EXPECTED_SELECTED_PULL_REF" =~ ^refs/pull/[0-9]+/head$ ]]; then
    echo "::error::Selected checkout identity changed"
    exit 1
  fi
  selected_fetch="+$EXPECTED_SELECTED_PULL_REF:refs/remotes/origin/selected-pull"
fi

# A fetch that names a ref origin does not have fails as a whole, and a fork of
# this repository has no production branch. Ask for that one ref first and add
# its refspec only when origin has it. ls-remote exits 2 when nothing matches.
# A fetch occasionally stalls on GitHub's side; a normal one takes about a
# minute. Bound each attempt and try again a few times.
fetched=false
for attempt in 1 2 3; do
  production_state=0
  timeout --kill-after=10s 20s git ls-remote --exit-code --heads origin production >/dev/null 2>&1 ||
    production_state=$?
  if [ "$production_state" != 0 ] && [ "$production_state" != 2 ]; then
    echo "::warning::Repository history fetch attempt $attempt failed or stalled"
    continue
  fi
  refspecs=('+refs/heads/main:refs/remotes/origin/main')
  if [ "$production_state" = 0 ]; then
    refspecs+=('+refs/heads/production:refs/remotes/origin/production')
  fi
  refspecs+=('+refs/tags/*:refs/tags/*' "$selected_fetch")
  fetch_args=()
  if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = true ]; then
    fetch_args+=(--unshallow)
  fi
  if timeout --kill-after=10s 120s git fetch --quiet --no-tags --prune --no-recurse-submodules \
    "${fetch_args[@]}" origin "${refspecs[@]}" >/dev/null 2>&1; then
    fetched=true
    break
  fi
  echo "::warning::Repository history fetch attempt $attempt failed or stalled"
done
if [ "$fetched" != true ]; then
  echo "::error::Could not restore complete repository history"
  exit 1
fi
if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" != false ] ||
  [ "$(git rev-parse HEAD 2>/dev/null)" != "$checked_out_sha" ]; then
  echo "::error::Repository history or source identity changed"
  exit 1
fi
if [ -n "${EXPECTED_SELECTED_PULL_REF:-}" ] &&
  [ "$(git rev-parse refs/remotes/origin/selected-pull 2>/dev/null)" != "$checked_out_sha" ]; then
  echo "::error::Selected checkout identity changed"
  exit 1
fi
if [ -n "${EXPECTED_CHECKOUT_SHA:-}" ] &&
  [ "$checked_out_sha" != "$EXPECTED_CHECKOUT_SHA" ]; then
  echo "::error::Selected checkout identity changed"
  exit 1
fi
if [ -n "${EXPECTED_CHECKOUT_REF:-}" ] &&
  [ "$(git rev-parse "$EXPECTED_CHECKOUT_REF" 2>/dev/null)" != "$checked_out_sha" ]; then
  echo "::error::Selected checkout identity changed"
  exit 1
fi
