#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
program=${OSU_SCANS_PROGRAM:-$here/../../lost-scores}
if [ -n "$(git -C "$program" status --porcelain --untracked-files=no)" ]; then
  echo "the program has uncommitted changes; commit them first" >&2
  exit 1
fi
(cd "$program" && cargo build --release --locked -p osu-scans-cli -p osu-scans-gui)
mkdir -p "$here/box/bin"
install -m 755 "$program/target/release/osu-scans" "$program/target/release/osu-scans-gui" "$here/box/bin/"
git -C "$program" rev-parse --short HEAD > "$here/box/bin/commit"
grep -oE "TERMS_VERSION: &str = \"[0-9-]+\"" "$program/crates/osu-scans-app/src/setup.rs" | grep -oE "[0-9]{4}-[0-9]{2}-[0-9]{2}" > "$here/box/bin/terms"
echo "box binaries from $(cat "$here/box/bin/commit")"
