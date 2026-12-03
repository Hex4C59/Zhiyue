# Tauri 桌面外壳

| 文件或目录 | 职责 |
| --- | --- |
| [Cargo.toml](Cargo.toml) | 定义 Rust 包及依赖。 |
| [tauri.conf.json](tauri.conf.json) | 配置窗口、更新源和 Windows 安装包。 |
| [src/](src/README.md) | 管理窗口、服务进程和更新流程。 |
| [capabilities/](capabilities/) | 定义窗口可调用的 Tauri 权限。 |
| [icons/](icons/) | 提供桌面应用与安装包图标。 |
| [nsis/](nsis/) | 提供 Windows 安装器钩子，处理普通卸载后的安装目录记录。 |
| `resources/` | 接收打包脚本准备的运行资源。 |
