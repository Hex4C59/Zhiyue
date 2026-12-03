# 桌面安装布局测试

| 文件或目录 | 职责 |
| --- | --- |
| [first-run-import.test.ts](first-run-import.test.ts) | 将安装布局复制到临时目录，用随包 Node 启动服务，验证首次建库、离线导入和重启后读取。 |
| [fixtures/](fixtures/) | 提供生成合成 PDF 的脚本。 |

在仓库根目录运行 `npm run desktop:build` 准备产物，然后运行 `npm run test:desktop`。
