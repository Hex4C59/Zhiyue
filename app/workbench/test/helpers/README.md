# 工作台测试夹具

| 文件 | 职责 |
| --- | --- |
| [frontendFixture.ts](frontendFixture.ts) | 在 jsdom 中加载构建后的界面，并准备交互测试数据。 |
| [sqliteFixture.ts](sqliteFixture.ts) | 为 TypeScript 测试提供创建 SQLite 夹具的入口。 |
| [sqlite_fixture.py](sqlite_fixture.py) | 写入测试所需的 SQLite 记录。 |
