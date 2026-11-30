#!/bin/sh
# Convert's system graph: its locked production dependencies, installed into the package store mounted at /packages as
# `system/convert/<digest>`, hard-linked from bun's cache on the same mount (`registry-v1/data/store`), instead of baked
# into the image. The image carries the inputs (/opt/system/convert, their digest in `.digest`, this script among what
# it digests) and links `/app/node_modules` to its own digest's graph, so an older image still finds its graph. The
# compose's one-shot `graph` service runs it before Convert starts, as the store's owner (uid 1000). Other graphs
# installed from the same cache share every file with this one.
set -eu
umask 022
inputs=/opt/system/convert system=/packages/system/convert
graph=$system/$(cat "$inputs/.digest") stage=$system/.incoming
mkdir -p "$system"
exec 9>>"$system/.lock"
flock -x 9
if [ ! -d "$graph" ]; then
	rm -rf "$stage"
	trap 'rm -rf "$stage"' EXIT
	cp -R "$inputs" "$stage"
	cd "$stage"
	# on the machine Convert runs on, so bun keeps that platform's native packages (calamine-node's binding)
	bun install --frozen-lockfile --ignore-scripts --production --backend=hardlink --no-progress \
		--cache-dir=/packages/registry-v1/data/store
	node --input-type=module --eval "await import('calamine-node')"
	cd /
	# whole or not at all
	mv "$stage" "$graph"
fi
touch "$graph"
# the five newest stay: a rollback's image still finds its graph
ls -t "$system" | tail -n +6 | while read -r old; do rm -rf "${system:?}/$old"; done
