#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
智绘小说阅读器（衣柜分支）模块化构建与静态校验工具
用法：
  python build.py           # 执行全部静态检查并编译输出酒馆助手 JSON（同时输出可读预览 dist/preview.html）
  python build.py --check   # 仅运行静态语法与架构不变量校验，不写最终 JSON
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile


PROJ_DIR = os.path.dirname(os.path.abspath(__file__))
SRC_DIR = os.path.join(PROJ_DIR, 'src')
JS_DIR = os.path.join(SRC_DIR, 'js')
DIST_DIR = os.path.join(PROJ_DIR, 'dist')
RELEASE_DIR = os.path.join(PROJ_DIR, 'release')


def run_node_syntax_check(label: str, js_code: str) -> list[str]:
    errors = []
    fd, tmp_path = tempfile.mkstemp(suffix='.js', prefix='nr_chk_')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(js_code)
        res = subprocess.run(['node', '--check', tmp_path], capture_output=True, text=True)
        if res.returncode != 0:
            errors.append(f"[JS 语法错误] {label}:\n{res.stderr.strip()}")
    except FileNotFoundError:
        print("  [警告] 未检测到 node 命令，跳过 node --check 语法检查")
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
    return errors


def validate_project(styles_css: str, template_before_script: str, js_files: list[tuple[str, str]], combined_js: str, final_host_js: str) -> list[str]:
    errors = []

    # 1. 每个独立 JS 模块语法检查（防止跨文件未闭合花括号）
    for fname, code in js_files:
        errors.extend(run_node_syntax_check(f"src/js/{fname}", code))
    errors.extend(run_node_syntax_check("内嵌合并脚本 (combined_js)", combined_js))
    errors.extend(run_node_syntax_check("外层宿主脚本 (src/host.js)", final_host_js))

    # 2. DOM ID 交叉完整性检查（杜绝 #reader-view 等拼写错误）
    static_ids = set(re.findall(r'\bid=["\']([^"\']+)["\']', template_before_script))
    dynamic_ids = set(re.findall(r'\bid=["\']([^"\'+]+)["\']', combined_js))
    all_ids = static_ids | dynamic_ids

    for idx, line in enumerate(template_before_script.splitlines(), 1):
        for m in re.finditer(r"""data-close=['"]([A-Za-z0-9_-]+)['"]""", line):
            qid = m.group(1)
            if qid not in all_ids:
                errors.append(f"[DOM ID 缺失] template.html L{idx}: data-close=\"{qid}\" 在 HTML 中不存在对应 id")

    for fname, code in js_files:
        for idx, line in enumerate(code.splitlines(), 1):
            for pat in (r"""\$\(['"]#([A-Za-z0-9_-]+)['"]\)""", r"""getElementById\(['"]([A-Za-z0-9_-]+)['"]\)"""):
                for m in re.finditer(pat, line):
                    qid = m.group(1)
                    if qid not in all_ids:
                        errors.append(f"[DOM ID 缺失] src/js/{fname} L{idx}: #{qid} 在 template.html 中不存在！ -> {line.strip()[:90]}")

    # 3. .view 显隐类名不变量检查（.view 只能用 .active 控制显隐，严禁判断 .hidden）
    for fname, code in js_files:
        for idx, line in enumerate(code.splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith('//') or stripped.startswith('*') or stripped.startswith('/*'):
                continue
            if ('#view-reader' in line or '#view-shelf' in line) and "contains('hidden')" in line:
                errors.append(
                    f"[视图显隐 Bug] src/js/{fname} L{idx}: .view 容器使用 .active 切换显隐，严禁检查 classList.contains('hidden')！ -> {stripped}"
                )

    # 4. 段落属性名一致性检查（禁止出现旧版拼写 data-pidx）
    for fname, code in js_files:
        for idx, line in enumerate(code.splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith('//') or stripped.startswith('*') or stripped.startswith('/*'):
                continue
            if 'data-pidx' in line:
                errors.append(
                    f"[属性名拼写 Bug] src/js/{fname} L{idx}: 段落索引属性应为 data-para-idx，发现错误拼写 data-pidx -> {stripped}"
                )

    # 5. Toast 与弹窗 z-index 层级检查（确保 Toast 永远不会被弹窗遮罩挡住）
    toast_m = re.search(r'\.toast\s*\{[^}]*?\bz-index\s*:\s*(\d+)', styles_css, re.S)
    toast_z = int(toast_m.group(1)) if toast_m else 0
    modal_zs = [int(z) for z in re.findall(r'z-index\s*:\s*(\d+)', template_before_script)]
    max_modal_z = max(modal_zs) if modal_zs else 60
    if toast_z <= max_modal_z:
        errors.append(
            f"[CSS 层级遮挡] styles.css 中 .toast 的 z-index ({toast_z}) <= 弹窗最大 z-index ({max_modal_z})，弹窗内的提示将被遮挡！"
        )

    # 6. 构建占位符残留检查
    for placeholder in ('{{INLINE_STYLES}}', '{{INLINE_SCRIPTS}}', '{{HTML_B64}}', '{{APP_VERSION}}', '{{HOST_VERSION}}', '{{OTA_REPO}}', '{{OTA_BRANCH}}'):
        if placeholder in final_host_js or placeholder in combined_js or placeholder in template_before_script:
            errors.append(f"[构建占位符残留] 发现未替换的构建宏: {placeholder}")

    return errors


def build(check_only: bool = False, custom_out: str | None = None) -> int:
    with open(os.path.join(PROJ_DIR, 'manifest.json'), 'r', encoding='utf-8') as f:
        manifest = json.load(f)

    app_ver = str(manifest['version']).strip()
    host_ver = str(manifest.get('hostScriptVersion', '1.6')).strip()

    with open(os.path.join(SRC_DIR, 'styles.css'), 'r', encoding='utf-8') as f:
        styles_css = f.read()

    with open(os.path.join(SRC_DIR, 'template.html'), 'r', encoding='utf-8') as f:
        template_html = f.read().replace('{{APP_VERSION}}', app_ver)

    js_filenames = sorted(fn for fn in os.listdir(JS_DIR) if fn.endswith('.js'))
    if not js_filenames:
        print("[错误] src/js/ 目录下没有找到任何 .js 模块文件！", file=sys.stderr)
        return 1

    js_files = []
    for fn in js_filenames:
        with open(os.path.join(JS_DIR, fn), 'r', encoding='utf-8') as f:
            code = f.read().replace('{{APP_VERSION}}', app_ver)
            js_files.append((fn, code))

    combined_js = '\n\n'.join(f"/* ==================== [MODULE: {fn}] ==================== */\n{code}" for fn, code in js_files)

    # 组装完整内嵌 HTML
    inner_html = (
        template_html
        .replace('{{INLINE_STYLES}}', styles_css.rstrip())
        .replace('{{INLINE_SCRIPTS}}', combined_js.rstrip())
    )

    html_b64 = base64.b64encode(inner_html.encode('utf-8')).decode('ascii')

    with open(os.path.join(SRC_DIR, 'host.js'), 'r', encoding='utf-8') as f:
        host_tpl = f.read()

    ota_cfg = manifest.get('ota') or {}
    ota_repo = str(ota_cfg.get('repo', '')).strip()
    ota_branch = str(ota_cfg.get('branch', 'main')).strip() or 'main'
    ota_changelog = str(ota_cfg.get('changelog', '')).strip()

    final_host_js = (
        host_tpl
        .replace('{{APP_VERSION}}', app_ver)
        .replace('{{HOST_VERSION}}', host_ver)
        .replace('{{OTA_REPO}}', ota_repo)
        .replace('{{OTA_BRANCH}}', ota_branch)
        .replace('{{HTML_B64}}', html_b64)
    )
    shell_host_js = (
        host_tpl
        .replace('{{APP_VERSION}}', app_ver)
        .replace('{{HOST_VERSION}}', host_ver)
        .replace('{{OTA_REPO}}', ota_repo)
        .replace('{{OTA_BRANCH}}', ota_branch)
        .replace('{{HTML_B64}}', '')
    )

    template_without_placeholders = template_html.replace('{{INLINE_STYLES}}', '').replace('{{INLINE_SCRIPTS}}', '')
    errors = validate_project(styles_css, template_without_placeholders, js_files, combined_js, final_host_js)

    print(f"=== 智绘小说阅读器（衣柜分支）v{app_ver} 构建诊断 ===")
    print(f"  JS 模块数  : {len(js_files)} ({', '.join(js_filenames)})")
    print(f"  内嵌 HTML  : {len(inner_html.splitlines())} 行 / {len(inner_html):,} 字节")
    print(f"  Base64 载荷: {len(html_b64):,} 字节")
    print(f"  外层宿主 JS: {len(final_host_js.splitlines())} 行")

    if errors:
        print(f"\n❌ 检测到 {len(errors)} 项静态校验未通过：", file=sys.stderr)
        for i, err in enumerate(errors, 1):
            print(f"  {i}. {err}", file=sys.stderr)
        return 1

    print("✅ 全部 6 项静态语法、DOM 选择器、视图类名与层级校验通过！")
    if check_only:
        return 0

    os.makedirs(DIST_DIR, exist_ok=True)
    preview_path = os.path.join(DIST_DIR, 'preview_inner.html')
    with open(preview_path, 'w', encoding='utf-8') as f:
        f.write(inner_html)

    meta = json.loads(json.dumps(manifest['scriptMeta']))
    meta['info'] = str(meta.get('info', '')).replace('{{APP_VERSION}}', app_ver)
    meta['content'] = final_host_js

    out_rel = custom_out or str(manifest.get('outputJson', f'../智绘小说阅读器_衣柜分支_v{app_ver}.json')).replace('{{APP_VERSION}}', app_ver)
    out_path = os.path.normpath(os.path.join(PROJ_DIR, out_rel))
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    print(f"📦 已输出酒馆助手完整包(含离线兜底+自动更新): {out_path} ({os.path.getsize(out_path):,} 字节)")
    print(f"🔍 已输出内嵌 HTML 预览: {preview_path}")

    if ota_repo:
        os.makedirs(RELEASE_DIR, exist_ok=True)
        rel_html_name = f'app-v{app_ver}.html'
        rel_html_path = os.path.join(RELEASE_DIR, rel_html_name)
        inner_bytes = inner_html.encode('utf-8')
        with open(rel_html_path, 'wb') as f:
            f.write(inner_bytes)
        sha256_hex = hashlib.sha256(inner_bytes).hexdigest()
        ver_meta = {
            'version': app_ver,
            'file': rel_html_name,
            'sha256': sha256_hex,
            'size': len(inner_bytes),
            'updatedAt': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'changelog': ota_changelog,
        }
        ver_json_path = os.path.join(RELEASE_DIR, 'version.json')
        with open(ver_json_path, 'w', encoding='utf-8') as f:
            json.dump(ver_meta, f, ensure_ascii=False, indent=2)

        shell_meta = json.loads(json.dumps(manifest['scriptMeta']))
        shell_meta['info'] = str(shell_meta.get('info', '')).replace('{{APP_VERSION}}', app_ver) + '\n\n- 云端自动更新薄壳：打开酒馆自动静默检查并拉取最新版本。'
        shell_meta['content'] = shell_host_js
        shell_rel = str(manifest.get('shellOutputJson', '../智绘小说阅读器_衣柜分支_云端自动更新壳.json'))
        shell_path = os.path.normpath(os.path.join(PROJ_DIR, shell_rel))
        with open(shell_path, 'w', encoding='utf-8') as f:
            json.dump(shell_meta, f, ensure_ascii=False, indent=2)
        print(f"☁️ 已输出云端热更包: {rel_html_path} (SHA-256: {sha256_hex[:12]}...)")
        print(f"☁️ 已输出版本清单: {ver_json_path}")
        print(f"🪶 已输出轻量云端薄壳: {shell_path} ({os.path.getsize(shell_path):,} 字节)")
    return 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='智绘小说阅读器模块化打包与静态校验器')
    parser.add_argument('--check', action='store_true', help='仅执行静态检查，不生成输出文件')
    parser.add_argument('--out', type=str, default=None, help='自定义输出 JSON 路径')
    args = parser.parse_args()
    sys.exit(build(check_only=args.check, custom_out=args.out))
