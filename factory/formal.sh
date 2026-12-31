#!/usr/bin/env bash
# Model check for specs/*.qnt. Exit 0 = PASS, anything else = FAIL.
#
#   bash factory/formal.sh         specs affected by this branch, compared with the base branch
#   bash factory/formal.sh --all   every spec
#
# A spec is affected when the branch changes it or a file it models. Each spec
# declares both in its header:
#   @models src/queue.js
#   @check <module> <invariant> pass|violation
# It needs at least one check of each result: a model that cannot show the bug
# it guards against proves nothing.
#
# TLC visits every state the model can reach, so models must be finite and small.
# A limit reached or a tool missing is a FAIL, never a skip.
set -euo pipefail

cd "$(dirname "$0")/.."

QUINT=$PWD/node_modules/.bin/quint
RUN_SECONDS=120
TOTAL_SECONDS=360

fail() {
  echo "formal: FAIL: $*" >&2
  exit 1
}

# declared <spec> <tag>: the rest of each "@tag" line in the spec's comments.
declared() {
  sed -nE "s/^[[:space:]]*(\*|\/\/)[[:space:]]*@$2([[:space:]]+(.*))?$/\3/p" "$1" | sed -E 's/[[:space:]]+$//'
}

# validate <spec>: every spec, every time. It is cheap and needs no Quint.
validate() {
  local spec=$1 models checks path module invariant result extra
  models=$(declared "$spec" models)
  checks=$(declared "$spec" check)
  [ -n "$models" ] || fail "$spec: no '@models <path>' line"
  while IFS= read -r path; do
    [ -n "$path" ] && [ -f "$path" ] || fail "$spec: models '$path', which does not exist"
  done <<<"$models"
  while read -r module invariant result extra; do
    [[ $module =~ ^[A-Za-z_][A-Za-z0-9_]*$ && $invariant =~ ^[A-Za-z_][A-Za-z0-9_]*$ && $result =~ ^(pass|violation)$ && -z $extra ]] ||
      fail "$spec: need '@check <module> <invariant> pass|violation', got '@check $module $invariant $result $extra'"
  done <<<"$checks"
  grep -q ' pass$' <<<"$checks" || fail "$spec: no '@check' that expects pass"
  grep -q ' violation$' <<<"$checks" || fail "$spec: no '@check' that expects violation"
}

shopt -s nullglob
specs=(specs/*.qnt)
if [ ${#specs[@]} -eq 0 ]; then
  echo "formal: no specs"
  exit 0
fi
for spec in "${specs[@]}"; do validate "$spec"; done

affected=()
if [ "${1:-}" = "--all" ]; then
  affected=("${specs[@]}")
else
  # Against the working tree, so a merge that is not committed yet is covered.
  # --no-renames lists a renamed file under its old path too; -z leaves paths unquoted.
  base_branch=$(node -p 'require("./factory/config.json").baseBranch || "main"') || fail "cannot read factory/config.json"
  # A CI checkout has only the remote branch.
  git rev-parse -q --verify "refs/heads/$base_branch" >/dev/null || base_branch=origin/$base_branch
  base=$(git merge-base "$base_branch" HEAD) || fail "cannot compare this branch with $base_branch"
  changed=$(git diff -z --name-only --no-renames "$base" | tr '\0' '\n') || fail "git diff failed"
  untracked=$(git ls-files -z --others --exclude-standard | tr '\0' '\n') || fail "git ls-files failed"
  for spec in "${specs[@]}"; do
    if grep -qxFf <(echo "$spec"; declared "$spec" models) <<<"$changed"$'\n'"$untracked"; then
      affected+=("$spec")
    fi
  done
fi

if [ ${#affected[@]} -eq 0 ]; then
  echo "formal: no model affected"
  exit 0
fi

[ -x "$QUINT" ] || fail "Quint is not installed: add @informalsystems/quint as a dev dependency"
command -v systemd-run >/dev/null || fail "systemd-run is missing, so memory cannot be limited"
[ -z "${JAVA_HOME:-}" ] || PATH=$JAVA_HOME/bin:$PATH
command -v java >/dev/null || fail "Java 21 or later is missing (sudo apt install openjdk-21-jre-headless)"
java_version=$(java -version 2>&1 | sed -nE 's/.* version "([0-9]+).*/\1/p' | head -1)
[ "${java_version:-0}" -ge 21 ] || fail "Java 21 or later is needed, found ${java_version:-an unknown version}"

# Quint writes its output to the working directory and Java's to java.io.tmpdir.
# Each check starts Java again for a few seconds of work. So it compiles lightly
# (TieredStopAtLevel) and keeps its loaded classes in $work for the next check.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export TMPDIR=$work JVM_ARGS="-Xmx1500m -XX:TieredStopAtLevel=1 -XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=$work/java.jsa -Djava.io.tmpdir=$work" JVM_GC_ARGS=-XX:+UseSerialGC
SECONDS=0
# A port per check. Quint reuses a server it finds on its port, and the last
# check's may still be shutting down there.
port=18822

# limited <quint args...>: one Quint run, output in $work/log. Sets $status.
limited() {
  local seconds=$((TOTAL_SECONDS - SECONDS))
  [ "$seconds" -gt 0 ] || fail "the ${TOTAL_SECONDS} s limit for all models was reached"
  [ "$seconds" -le "$RUN_SECONDS" ] || seconds=$RUN_SECONDS
  status=0
  (cd "$work" && systemd-run --user --scope -q \
    -p MemoryMax=2G -p MemorySwapMax=0 -p CPUQuota=100% -p RuntimeMaxSec=$((seconds + 10)) \
    nice -n 15 timeout -k 5 "$seconds" "$QUINT" "$@") >"$work/log" 2>&1 </dev/null || status=$?
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    tail -20 "$work/log" >&2
    fail "quint $1 was stopped by the time (${seconds} s) or memory (2 GB) limit. Make the model smaller"
  fi
}

broken() {
  tail -60 "$work/log" >&2
  fail "$*"
}

for spec in "${affected[@]}"; do
  file=$PWD/$spec
  checks=$(declared "$spec" check)

  limited typecheck "$file"
  [ "$status" -eq 0 ] || broken "$spec: typecheck"

  while read -r module; do
    limited test "$file" --main="$module"
    [ "$status" -eq 0 ] || broken "$spec: quint test $module"
    echo "formal: $spec: $module tests pass"
  done < <(cut -d' ' -f1 <<<"$checks" | sort -u)

  while read -r module invariant expected; do
    port=$((port + 1))
    limited verify "$file" --main="$module" --invariant="$invariant" --backend=tlc \
      --server-endpoint="localhost:$port"
    actual=error
    if [ "$status" -eq 0 ] && grep -qF '[ok] No violation found' "$work/log"; then
      actual=pass
    elif [ "$status" -eq 1 ] && grep -qF '[violation] Found an issue' "$work/log" &&
      grep -qE '^Error: Invariant .* is violated' "$work/log"; then
      actual=violation
    fi
    [ "$actual" = "$expected" ] || broken "$spec: $module $invariant: expected $expected, got $actual (exit $status)"
    echo "formal: $spec: $module $invariant: $actual, as expected"
  done <<<"$checks"
done

echo "FORMAL OK (${SECONDS} s)"
