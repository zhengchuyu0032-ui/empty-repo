#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
python3 build.py --check
python3 build.py
VER=$(python3 -c "import json; print(json.load(open('manifest.json', encoding='utf-8'))['version'])")
REPO=$(python3 -c "import json; print((json.load(open('manifest.json', encoding='utf-8')).get('ota') or {}).get('repo', ''))")
BRANCH=$(python3 -c "import json; print((json.load(open('manifest.json', encoding='utf-8')).get('ota') or {}).get('branch', 'main'))")
git add -A
if ! git diff --cached --quiet; then
  git commit -m "release: v${VER}"
fi
git push -u origin "${BRANCH}"
if [ -n "${REPO}" ]; then
  echo "🔄 正在刷新 jsDelivr CDN 缓存..."
  curl -fsSL --max-time 10 "https://purge.jsdelivr.net/gh/${REPO}@${BRANCH}/release/version.json" || true
  echo ""
fi
echo "✅ v${VER} 已推送到 GitHub 并刷新 CDN，打开酒馆即可自动静默更新！"
