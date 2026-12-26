#!/bin/sh
# Package an already-built native executable, the existing browser UI,
# matching project sources and distribution notices.
set -eu
cd "$(dirname "$0")/.."
name=${1:-zoaholic}
case "$name" in
  ""|.*|*[!A-Za-z0-9_.-]*) echo "Invalid archive name" >&2; exit 2 ;;
esac
test -x target/zoaholic
test -s static/index.html
test -s target/console-notices.txt
toolchain=${BLOOD_ROOT:-}
if [ -z "$toolchain" ]; then
    for candidate in target/blood-0.0.23-*; do
        if [ -x "$candidate/blood" ]; then toolchain=$candidate; break; fi
    done
fi
if [ -z "$toolchain" ] || [ ! -s "$toolchain/LICENSE" ]; then
    echo "Set BLOOD_ROOT to the verified Blood 0.0.23 release directory." >&2
    exit 2
fi
stage=$(mktemp -d "$PWD/target/.package.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
dest="$stage/$name"
mkdir -p "$dest/licenses/Blood"
cp target/zoaholic LICENSE "$dest/"
cp -R static "$dest/"
cp "$toolchain/LICENSE" "$toolchain/THIRD-PARTY-NOTICES.md" "$toolchain/UNICODE-LICENSE.txt" "$dest/licenses/Blood/"
mkdir -p "$dest/docs"
cp docs/blood.md "$dest/docs/"
cp target/console-notices.txt "$dest/licenses/"
for file in README.md README_EN.md; do
    sed 's|frontend/public/zoaholic.png|static/zoaholic.png|g' "$file" > "$dest/$file"
done
git archive --format=tar.gz --prefix=source/ -o "$dest/source.tar.gz" HEAD
if [ "$(uname -s)" = Darwin ]; then
    COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname root -czf "target/$name.tar.gz" -C "$stage" "$name"
else
    tar --owner=0 --group=0 --numeric-owner -czf "target/$name.tar.gz" -C "$stage" "$name"
fi
printf '%s\n' "target/$name.tar.gz"
