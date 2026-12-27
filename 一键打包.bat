@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在校验并打包 智绘小说阅读器（衣柜分支）...
python build.py
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [失败] 静态检查未通过，请根据上方报错信息修复代码后重试！
    pause
    exit /b %ERRORLEVEL%
)
echo.
echo [成功] 打包完成！可直接将上级目录生成的 .json 文件导入酒馆助手。
pause
