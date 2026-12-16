#!/usr/bin/env bash
# Poll until npm can install one version of @facthouse/mcp: `npm view`
# resolves the version AND its tarball URL returns HTTP 200.
#
# Why both halves. 0.60.0 (2026-12-16): the canonical tarball answered 200
# after 304s while `npm view` still printed nothing for the version. The wait
# passed on the tarball alone and `npm install` failed with notarget 0.6s
# later. Install resolves the version through the same packument metadata
# that npm view reads (npm 12 even reuses the copy npm view cached), so the
# metadata is the lagging signal and the one to wait for. A 200 for the bytes
# is necessary but not sufficient.
#
# Resolved means the exact version string appears somewhere in the
# `npm view --json` output. Unresolved npm view is not always empty: npm 12
# prints {"error":{"code":"E404",...}} on stdout and exits 1. Empty, invalid
# JSON, an error object or another version are all "not resolved yet", and
# no tarball probe is made for them.
#
# The verify job installs npm@latest before this probe. That is npm 12 on
# current runners, and npm 12 always prints `npm view --json` as an array,
# including when one version matches. npm 10 (the npm that ships with Node 22,
# and the npm that prints a single object for this query locally) does not.
# A jq filter that keeps only type == "object" therefore drops the runner's
# payload. Read either JSON shape. When a resolved version still yields no
# https URL (output we could not parse), request the registry path:
#   https://registry.npmjs.org/@facthouse/mcp/-/mcp-<version>.tgz
# The fallback is for "printed something we could not parse", never for
# "printed nothing": conflating the two is what let 0.60.0 through.
#
# The final failure names which half failed on the last attempt:
#   unresolved  npm view never resolved the version (also: no attempt ran)
#   tarball     npm view resolved it, the tarball was probed and was not 200
#   unprobed    npm view resolved it, but no time was left to probe the tarball
# npm's output from the last probe is printed. Earlier probes stay quiet.
#
# Usage: wait_for_npm_tarball.sh VERSION MAX_WAIT_SECONDS
# Writes resolved=, state= and waited= to GITHUB_OUTPUT when that variable is
# set. `sleep` and `npm` and `curl` are the commands on PATH.

set -euo pipefail

# shellcheck disable=SC2016 # jq uses $want; the program must not expand in bash.
JQ_FILTER='
def url_of:
  if type == "string" then .
  elif type == "object" then (.["dist.tarball"] // .dist.tarball // empty)
  else empty end;
if type == "string" then .
elif type == "object" then (url_of // empty)
elif type == "array" then
  (
    ([.[] | select(type == "object" and .version == $want) | url_of | select(type == "string" and . != "")] | .[0])
    //
    ([.[] | url_of | select(type == "string" and . != "")] | .[0])
    // empty
  )
else empty end
'

canonical_tarball_url() {
  printf 'https://registry.npmjs.org/@facthouse/mcp/-/mcp-%s.tgz\n' "$1"
}

# Seconds to sleep before the next probe. The interval is 30s, shortened so
# the sleep cannot run past the deadline.
poll_sleep_seconds() {
  local left="$1"
  local interval=30
  if [ "$left" -le 0 ]; then
    echo 0
    return
  fi
  if [ "$interval" -gt "$left" ]; then
    echo "$left"
  else
    echo "$interval"
  fi
}

# Curl --max-time for one probe. Cap at 20s, and at whatever time is left.
curl_max_seconds() {
  local left="$1"
  local cap=20
  if [ "$left" -lt 0 ]; then
    echo 0
  elif [ "$left" -lt "$cap" ]; then
    echo "$left"
  else
    echo "$cap"
  fi
}

# Print an https tarball URL from npm view --json, or nothing.
tarball_url_from_meta() {
  local version="$1"
  local meta="$2"
  local url=""
  if [ -n "$meta" ]; then
    url=$(printf '%s\n' "$meta" | jq -r --arg want "$version" "$JQ_FILTER" 2>/dev/null || true)
    url=${url%%$'\n'*}
  fi
  case "$url" in
    https://*) printf '%s\n' "$url" ;;
  esac
}

write_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  fi
}

# Exit 0 when npm view's output contains the exact version string. npm 10
# prints an object, npm 12 an array, an unresolved npm 12 view an E404 object
# (whose messages contain the version only inside longer strings), so match
# whole strings anywhere rather than one shape. Empty or invalid input is
# non-zero.
meta_resolves_version() {
  local version="$1"
  local meta="$2"
  [ -n "$meta" ] || return 1
  printf '%s\n' "$meta" | jq -e --arg want "$version" '[..|strings]|any(.==$want)' >/dev/null 2>&1
}

wait_for_tarball() {
  local version="$1"
  local max_wait="$2"
  local deadline=$((SECONDS + max_wait))
  local attempt=0
  local err_file
  err_file=$(mktemp)
  local meta="" url="" code="" left="" delay="" curl_max=""
  local used_fallback="" last_fallback="" last_meta="" last_url=""
  # Zero attempts (the deadline passed before the first probe) has proved
  # nothing resolves, so it reports as unresolved rather than a tarball claim.
  local state="unresolved"

  while [ "$SECONDS" -lt "$deadline" ]; do
    attempt=$((attempt + 1))
    meta=$(npm view "@facthouse/mcp@${version}" version dist.tarball --json 2>"$err_file" || true)
    last_meta="$meta"

    if ! meta_resolves_version "$version" "$meta"; then
      state="unresolved"
      left=$((deadline - SECONDS))
      echo "attempt ${attempt}: npm view does not resolve ${version} yet after ${SECONDS}s (${left}s left)"
      if [ "$left" -le 0 ]; then
        break
      fi
      delay=$(poll_sleep_seconds "$left")
      if [ "$delay" -gt 0 ]; then
        sleep "$delay"
      fi
      continue
    fi

    url=$(tarball_url_from_meta "$version" "$meta")
    used_fallback=""
    if [ -z "$url" ]; then
      url=$(canonical_tarball_url "$version")
      url=${url%$'\n'}
      used_fallback="1"
    fi
    last_fallback="$used_fallback"
    last_url="$url"

    # A probe with no time left cannot curl. Logging that as HTTP 000 looks
    # like the empty-URL failure this script exists to remove, and calling it
    # a tarball failure would claim a probe that never ran.
    curl_max=$(curl_max_seconds "$((deadline - SECONDS))")
    if [ "$curl_max" -le 0 ]; then
      state="unprobed"
      break
    fi
    state="tarball"
    code=$(curl -sS -L --max-time "$curl_max" -o /dev/null -w "%{http_code}" "$url" || true)
    code=$(printf '%s' "$code" | tr -cd '0-9')
    code=${code:-000}

    if [ "$code" = "200" ]; then
      write_output resolved true
      write_output waited "$SECONDS"
      echo "@facthouse/mcp@${version} resolves on npm and its tarball is HTTP 200 after ${SECONDS}s ($attempt attempt(s))."
      rm -f "$err_file"
      exit 0
    fi

    left=$((deadline - SECONDS))
    if [ "$used_fallback" = "1" ]; then
      echo "attempt ${attempt}: dist.tarball HTTP ${code} after ${SECONDS}s (${left}s left) url=${url} fallback=canonical"
    else
      echo "attempt ${attempt}: dist.tarball HTTP ${code} after ${SECONDS}s (${left}s left) url=${url}"
    fi
    if [ "$left" -le 0 ]; then
      break
    fi
    delay=$(poll_sleep_seconds "$left")
    if [ "$delay" -gt 0 ]; then
      sleep "$delay"
    fi
  done

  write_output resolved false
  write_output state "$state"
  write_output waited "$SECONDS"
  case "$state" in
    unresolved)
      if [ -s "$err_file" ]; then
        echo "npm view stderr on final attempt:"
        cat "$err_file"
      fi
      echo "npm view stdout on final attempt:"
      if [ -n "$last_meta" ]; then
        printf '%s\n' "$last_meta"
      else
        echo "(empty)"
      fi
      rm -f "$err_file"
      echo "::error::Release ${version} is not resolvable from npm after ${SECONDS}s: npm view does not resolve ${version} yet, and npm install reads the same metadata."
      ;;
    unprobed)
      rm -f "$err_file"
      echo "::error::Release ${version} resolved on npm but its tarball was not checked before the ${max_wait}s wait ran out."
      ;;
    *)
      if [ -s "$err_file" ]; then
        echo "npm view stderr on final attempt:"
        cat "$err_file"
      fi
      if [ "$last_fallback" = "1" ]; then
        echo "npm view stdout on final attempt had no dist.tarball; used ${last_url}"
        printf '%s\n' "$last_meta"
      fi
      rm -f "$err_file"
      echo "::error::Release ${version} tarball was not HTTP 200 after ${SECONDS}s. npm view can resolve while the tarball URL still 404s."
      ;;
  esac
  exit 1
}

main() {
  local version="${1:-}"
  local max_wait="${2:-}"
  if [ "$#" -ne 2 ]; then
    echo "usage: wait_for_npm_tarball.sh VERSION MAX_WAIT_SECONDS" >&2
    exit 2
  fi
  if ! [[ "$version" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]]; then
    echo "::error::Refusing tarball URL for version: ${version}" >&2
    exit 2
  fi
  if ! [[ "$max_wait" =~ ^[0-9]+$ ]]; then
    echo "::error::MAX_WAIT must be a non-negative integer" >&2
    exit 2
  fi
  wait_for_tarball "$version" "$max_wait"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
