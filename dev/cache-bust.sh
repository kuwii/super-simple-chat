#!/usr/bin/env bash
# 对 app 目录做 cache-bust：逐文件计算 sha256 哈希并替换 HTML 中的版本号占位符，
# 同时替换代码仓库链接占位符。
# 该脚本为 .github/workflows/deploy.yml 与 nix 构建（package.nix）共用，
# 调整替换逻辑时必须两处行为保持一致（单一事实来源即本脚本）。
#
# 用法: cache-bust.sh <app-dir> <repo-link>
#   app-dir    存放 *.html / styles/ / scripts/ 的目录（即仓库中的 app/）
#   repo-link  代码仓库链接，替换 __CODE_REPO_LINK_PLACEHOLDER__
#
# 行为：
#   1. 对 <app-dir>/styles/*.css 与 <app-dir>/scripts/*.js 逐文件取 sha256 前 12 位，
#      把 <app-dir>/*.html 中 "<文件名>?v=__CACHE_BUST__" 替换为 "<文件名>?v=<hash>"；
#      只改一个文件时，只有该文件的版本号会变。
#   2. 把 <app-dir>/*.html 中的 __CODE_REPO_LINK_PLACEHOLDER__ 替换为 repo-link。
#   3. 校验：任一占位符残留则退出码 1（防止部署/打包出未替换的引用）。

set -euo pipefail

if [ $# -ne 2 ]; then
    echo "Usage: $(basename "$0") <app-dir> <repo-link>" >&2
    exit 1
fi
APP_DIR="$1"
REPO_LINK="$2"

[ -d "$APP_DIR" ] || { echo "Error: app dir not found: $APP_DIR" >&2; exit 1; }
ls "$APP_DIR"/*.html >/dev/null 2>&1 || { echo "Error: no *.html in $APP_DIR" >&2; exit 1; }

# 取文件 sha256 前 12 位；兼容 Linux (sha256sum) 与 macOS (shasum -a 256)
sha256_first12() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -c1-12
    else
        shasum -a 256 "$1" | cut -c1-12
    fi
}

# sed 原地修改的跨平台封装：GNU sed 用 `sed -i`，BSD sed（macOS）需要 `sed -i ''`
sed_inplace() {
    local expr="$1"
    shift
    if sed --version >/dev/null 2>&1; then
        sed -i "$expr" "$@"
    else
        sed -i '' "$expr" "$@"
    fi
}

# 逐文件计算哈希：只改一个文件时，只有该文件的版本号会变
for f in "$APP_DIR"/styles/*.css "$APP_DIR"/scripts/*.js; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    hash=$(sha256_first12 "$f")
    sed_inplace "s|${base}?v=__CACHE_BUST__|${base}?v=${hash}|g" "$APP_DIR"/*.html
done

# 设置代码仓库链接
sed_inplace "s|__CODE_REPO_LINK_PLACEHOLDER__|${REPO_LINK}|g" "$APP_DIR"/*.html

# 校验替换完整性：有占位符残留则失败，防止部署/打包出未替换的引用
if grep -q "__CACHE_BUST__\|__CODE_REPO_LINK_PLACEHOLDER__" "$APP_DIR"/*.html; then
    echo "Error: unresolved placeholders remain in $APP_DIR/*.html" >&2
    exit 1
fi
