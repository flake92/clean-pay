#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == --verify ]]; then
  source_file=${2:?Dockerfile path required}
  submitted=${3:?CI recipe path required}
  [[ -f $submitted && ! -L $submitted && -s $submitted ]]
  trusted=$(umask 077; mktemp)
  trap 'rm -f -- "$trusted"' EXIT
  bash "$0" "$source_file" > "$trusted"
  [[ -s $trusted ]]
  cmp -s -- "$submitted" "$trusted"
  exit
fi
source_file=${1:?Dockerfile path required}
IFS= read -r first < "$source_file"
case "$first" in
  'FROM node:24.22.0-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies')
    replacement='FROM public.ecr.aws/docker/library/node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies' ;;
  'FROM node:24.18.0-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS dependencies')
    replacement='FROM public.ecr.aws/docker/library/node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS dependencies' ;;
  *) printf '%s\n' 'Unreviewed CI Dockerfile base; not rewriting.' >&2; exit 1 ;;
esac
printf '%s\n' "$replacement"
tail -n +2 -- "$source_file"
