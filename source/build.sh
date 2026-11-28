#!/usr/bin/env bash
# Builds the finished site into dist/ (upload that folder).
set -euo pipefail
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist/katex
cp public/* dist/
cp node_modules/katex/dist/katex.min.css dist/katex/
cp -r node_modules/katex/dist/fonts dist/katex/
python3 scripts/icon.py dist
npx esbuild src/app.js --bundle --minify --format=iife --target=safari15 --outfile=dist/app.js
