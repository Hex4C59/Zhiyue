# 工作台测试

| 文件或目录 | 职责 |
| --- | --- |
| `frontend-*.test.ts` | 验证组件交互。 |
| [server.test.ts](server.test.ts) | 验证 HTTP 接口。 |
| [helpers/](helpers/README.md) | 提供界面与数据库测试夹具。 |

从仓库根目录运行 `npm test`，构建工作台后执行本地服务和界面测试。其他测试按业务模块命名。
