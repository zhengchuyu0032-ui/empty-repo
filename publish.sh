#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
python3 build.py --check
python3 build.py
VER=$(python3 -c "import json; print(json.load(open('manifest.json', encoding='utf-8'))['version'])")
git add -A
if ! git diff --cached --quiet; then
  git commit -m "release: v${VER}"
fi
git push -u origin main
echo "✅ v${VER} 已推送到 GitHub，打开酒馆即可自动静默更新！"
