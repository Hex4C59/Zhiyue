# 文献获取与核验

| 文件或目录 | 职责 |
| --- | --- |
| [batches.py](batches.py) | 管理批次清单。 |
| [workflow.py](workflow.py) | 编排查重、下载和续跑。 |
| [transport.py](transport.py) | 负责网络请求。 |
| [validation.py](validation.py) | 判断候选文件是否为目标论文。 |
| [providers/](providers/README.md) | 实现各来源的文献获取逻辑。 |
