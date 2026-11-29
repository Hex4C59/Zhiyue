# 文献库 SQLite 迁移

每库的 `.zhiyue/data/library.sqlite` 保存下载和翻译任务、批次及成员、上传登记、阅读标记、收藏与书目查询表。查询表由 README 和来源侧车重建。批次的输入、Markdown 结果及 CSV 清单保留在批次目录，书目 CSV 在 `.zhiyue/catalog/`。聊天正文、原文、技能、译文和附件仍可按原路径读取。

在旧版桌面和独立命令行操作结束后转换。先用旧版 `repair` 处理未完成的分类、移动或归档事务。保留迁移前使用的程序版本和文献库文件。以项目根为工作目录，可执行以下命令。将备份路径和演练目录换成当前机器上的新目录。

```powershell
$python = 'app/downloader/.venv/Scripts/python.exe'
$script = 'app/downloader/migrate_library.py'
& $python $script inventory --root library
& $python $script backup --root library --backup E:/Zhiyue-backups/before-sqlite
& $python $script rehearse --root E:/Zhiyue-backups/rehearsal --backup E:/Zhiyue-backups/before-sqlite
& $python $script verify --root E:/Zhiyue-backups/rehearsal
& $python $script convert --root library --backup E:/Zhiyue-backups/before-sqlite
& $python $script verify --root library
```

Windows 安装版可在新版安装目录中打开 PowerShell，将 `$python` 设为 `.\resources\runtime\python\python.exe`，`$script` 设为 `.\resources\runtime\app\downloader\migrate_library.py`。把命令中的 `--root library` 换成实际文献库的绝对路径，再依次运行盘点、备份、演练和转换命令。

`backup` 保存旧活动来源，SQLite 文件通过 backup API 复制。`manifest.json` 包含来源哈希、数量和原始编号顺序。`convert` 在库写锁内复核来源，在一个事务内逐项比对内容并写入完成标记。提交后逐文件清理活动来源。中断后使用同一备份重新执行 `convert`。来源变化时保留现场，核对后从新的备份重新演练。

恢复迁移前状态时，先结束桌面及 CLI，另存当前整个文献库。按备份中的 `恢复说明.md` 还原原数据文件和配套运行时，再启动旧版。日常备份应包含整个文献库。离线复制数据库，或使用 SQLite backup API 获取一致快照。
