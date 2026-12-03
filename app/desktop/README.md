# Zhiyue 桌面外壳

桌面外壳启动本地服务，创建工作台窗口，并处理系统托盘和应用更新。

| 子目录 | 职责 |
| --- | --- |
| [shell-pages/](shell-pages/README.md) | 启动时显示服务状态，更新时显示下载进度。 |
| [src-tauri/](src-tauri/README.md) | Rust 桌面程序、图标、运行资源和 Windows 安装包配置。 |
| [test/](test/README.md) | 测试安装布局下的首次建库和离线导入。 |

实际窗口和进程行为的验收步骤见[桌面进程验收清单](../../docs/桌面进程验收.md)。
