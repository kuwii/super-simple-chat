#!/usr/bin/env bash
# Cache-bust the app directory: compute a sha256 hash per file and replace the version placeholders in the HTML,
# and replace the code repository link placeholder as well.
# This script is shared by .github/workflows/deploy.yml and the nix build (package.nix),
# so both must keep the same replacement behavior when the logic changes (this script is the single source of truth).
#
# Usage: cache-bust.sh <app-dir> <repo-link>
#   app-dir    directory holding *.html / styles/ / scripts/ (i.e. app/ in the repository)
#   repo-link  code repository link that replaces __CODE_REPO_LINK_PLACEHOLDER__
#
# Behavior:
#   1. For every file in <app-dir>/styles/*.css and <app-dir>/scripts/*.js take the first 12 characters of its sha256,
#      and replace "<file name>?v=__CACHE_BUST__" with "<file name>?v=<hash>" in <app-dir>/*.html;
#      when only one file changes, only that file's version number changes.
#   2. Replace __CODE_REPO_LINK_PLACEHOLDER__ in <app-dir>/*.html with repo-link.
#   3. Verify: exit with code 1 if any placeholder remains (prevents deploying/packaging unresolved references).

set -euo pipefail

if [ $# -ne 2 ]; then
    echo "Usage: $(basename "$0") <app-dir> <repo-link>" >&2
    exit 1
fi
APP_DIR="$1"
REPO_LINK="$2"

[ -d "$APP_DIR" ] || { echo "Error: app dir not found: $APP_DIR" >&2; exit 1; }
ls "$APP_DIR"/*.html >/dev/null 2>&1 || { echo "Error: no *.html in $APP_DIR" >&2; exit 1; }

# First 12 characters of a file's sha256; works on Linux (sha256sum) and macOS (shasum -a 256)
sha256_first12() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -c1-12
    else
        shasum -a 256 "$1" | cut -c1-12
    fi
}

# Cross-platform in-place sed wrapper: GNU sed uses `sed -i`, BSD sed (macOS) needs `sed -i ''`
sed_inplace() {
    local expr="$1"
    shift
    if sed --version >/dev/null 2>&1; then
        sed -i "$expr" "$@"
    else
        sed -i '' "$expr" "$@"
    fi
}

# Hash file by file: when only one file changes, only that file's version number changes
for f in "$APP_DIR"/styles/*.css "$APP_DIR"/scripts/*.js; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    hash=$(sha256_first12 "$f")
    sed_inplace "s|${base}?v=__CACHE_BUST__|${base}?v=${hash}|g" "$APP_DIR"/*.html
done

# Set the code repository link
sed_inplace "s|__CODE_REPO_LINK_PLACEHOLDER__|${REPO_LINK}|g" "$APP_DIR"/*.html

# Verify replacement completeness: fail when a placeholder remains, preventing unresolved references from being deployed/packaged
if grep -q "__CACHE_BUST__\|__CODE_REPO_LINK_PLACEHOLDER__" "$APP_DIR"/*.html; then
    echo "Error: unresolved placeholders remain in $APP_DIR/*.html" >&2
    exit 1
fi
