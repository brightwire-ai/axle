#!/bin/sh
# Copy the canonical MCP JSON Schema shim into every MCP package.
# Each package image builds from its own directory, so the copy is what ships.
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
src="$root/compat-json-schema.ts"
for dest in "$root"/*/src/compat-json-schema.ts; do
  cp "$src" "$dest"
done
