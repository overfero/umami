#!/bin/sh
# Optional operator wrapper. Only uses a NEW transient user scope; never edits shared policy.
# Receiver gets UMAMI_LANDLOCK_CGROUP, or both sets of fixture/server vars if requested explicitly.
set -eu
if [ "$#" -lt 2 ]; then
  echo 'usage: sh landlock-scope.sh proof|fixture|server /absolute/command [args...]' >&2
  exit 2
fi
case "$1" in proof|fixture|server) ;; *) exit 2 ;; esac
case "$2" in /*) ;; *) exit 2 ;; esac
exec /usr/bin/systemd-run --user --scope --collect --quiet --expand-environment=no \
  -p 'Delegate=cpu memory pids' -p 'KillMode=control-group' -- /bin/sh -ec '
    rel=$(cut -d: -f3 /proc/self/cgroup)
    case "$rel" in /user.slice/*/run-*.scope) ;; *) exit 1 ;; esac
    base=/sys/fs/cgroup$rel
    mkdir "$base/runner"
    printf "%s\n" "$$" > "$base/runner/cgroup.procs"
    printf "+cpu +memory +pids\n" > "$base/cgroup.subtree_control"
    mode=$1
    shift
    export UMAMI_LANDLOCK_CGROUP="$base"
    case "$mode" in
      fixture) export ANALYST_FIXTURE_LANDLOCK_CGROUP="$base" ;;
      server) export AI_ANALYST_VERIFIER_CGROUP="$base" ;;
    esac
    exec "$@"
  ' landlock-scope "$@"
