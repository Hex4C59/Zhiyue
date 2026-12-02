# Zhiyue 文献工具

从项目根目录运行 [download.ps1](../../scripts/download.ps1)，常用命令见下表。旧库升级和离线恢复见 [SQLite 迁移说明](SQLite迁移.md)，桌面中提交批次和查看结果见 [桌面界面与本地服务](../web/README.md)。

## 快速入口

在项目根目录的 PowerShell 中运行：

```powershell
.\scripts\download.ps1 --help
.\scripts\download.ps1 doctor
.\scripts\download.ps1 status
```

Python入口为`run.py`，默认以本工具所在项目为根目录，和当前终端工作目录无关。可通过全局参数`--root`指定另一份文献库；该目录须有README文献索引表。配置文件为[config.json](config.json)，只放选项和环境变量名称。

## 命令

| 命令 | 用途 |
| --- | --- |
| doctor [--network] | 检查Python、pypdf、curl、Poppler、InstSci入口及凭据是否已配置；可选一次Crossref只读请求 |
| catalog | 读取 README 和来源侧车，重建每库 SQLite 的书目、版本和待核实项，并导出 `.zhiyue/catalog/文献总目录.csv` |
| migrate | 将既有第01至06组关联到统一批次；已存在的新台账保留，不重新覆盖 |
| import INPUT --batch NAME | 导入新清单，可指定--category；目录须已存在，保留输入文件和组内原序号 |
| status [--batch NAME] | 查看全部或单批任务状态 |
| download --batch NAME | 查重、补充元数据并尝试下载；支持--item、--limit、--dry-run、--channel及--retry |
| set --batch NAME --item ID | 补充准确DOI、题名、作者、版本、资料类型、候选链接或已有文献编号 |
| attach --batch NAME --item ID --file PDF | 明确导入一个手动取得的文件，复制到暂存后统一核验 |
| collect --batch NAME --directory DIR | 根据首页DOI/题名批量匹配浏览器/InstSci下载结果，保留歧义项 |
| verify --batch NAME [--item ID] | 重新核验身份、全部页解析和首页末页渲染 |
| review --batch NAME --item ID --note TEXT | 完成人工查看后记录核对；可指定--accept-identity、--visual-reviewed、--type、--version |
| archive --batch NAME [--category DIR] | 归档已核验项，分配或复用L编号，保留版本及更新README/catalog；分类目录须已存在，指定的DIR会写回台账 |
| rename-category --category NAME [--subcategory NAME] --name NEW | 在库写锁下移动分类目录，同步README、来源记录、文本引用、批次台账和catalog |
| delete-category --category NAME [--subcategory NAME] | 无文献的分类连同说明和历史下载资料一起移到回收站，保留文件、索引和批次引用检查 |
| move-paper --literature-id L --category DIR | 在库写锁下把一篇文献及其来源记录移到现有分类，同步README链接、笔记与成果引用、批次台账条目、归档事务和catalog；目标同名文件时报错且不改动 |
| move-papers INPUT.json | 单次取库写锁，按指定目标分类批量移动最多 1000 篇，返回逐项结果和需要时的修复记录 |
| repair | 恢复未完成的分类改名、文献移动和归档事务，报告冲突 |
| ieee --batch NAME [--submit] | 生成IEEE串行队列；明确--submit后使用现有可见InstSci机构会话 |
| pack --batch NAME | 普通分组文件夹ZIP；重复--batch可合包；--mode nested先打各组ZIP再生成外层ZIP |

每个子命令支持`--help`。`--item`接受I0001这样的条目ID或组内原序号。批量命令可用逗号列出多个条目；attach/review/set要求一次只选一个。

## 分类改名、锁与修复

分类改名由 `library/categories.py` 在库写锁 `.zhiyue/library.write.lock` 下执行。归档、catalog 和改名共用该锁；批次命令先取批次锁，再取库写锁。改名取锁最多等待 5 秒，归档取锁最多等待 20 秒；取不到锁返回“其他任务正在写入”。改名本身按文件量耗时，大库的顶层改名可能持续十余秒。锁文件已从旧的 `.zhiyue/catalog/.write.lock` 迁移；升级后请重启正在运行的桌面端和 CLI，避免新旧进程使用不同锁同时写入。

改名顺序为“移动目录 → 重写 README → 重写 `papers/`、`notes/`、`synthesis/`、`outputs/` 的路径 → 更新批次台账和归档事务 → 重建索引”。开始时写 `.zhiyue/data/repairs/rename/*.json`，成功后删除。中断后运行：

```powershell
.\scripts\download.ps1 repair
```

改名不会等待尚未开始的批次队列；排队任务开始后若分类已改名会失败，需要重新提交。`repair` 只续做已经移动的目录；只有旧目录时判定未移动，新旧都在时报告冲突。归档的 `prepared` 事务会重新执行归档，目标 PDF 已存在且哈希一致时继续提交，不会重复复制；`repair` 结束前会在库写锁内重建一次派生索引。

`move-paper --include-related-versions` 会将其他分类中来源记录确认的同编号版本一起归入指定目录。`move-papers` 的每项请求可传 `includeRelatedVersions: true`。目标可用完整子目录路径。已到位的文件就地保留，同名冲突阻止该编号整项移动。Markdown 相对链接按引用文件所在目录更新。

`move-paper` 只处理已经归档的 `L` 编号，目标分类必须已存在；同目录内的主文件、其他版本与 `.来源.json` 一起搬，其他目录的同编号版本留在原处并在 `other_locations` 里报告。搬完文件后改写 README 链接、`notes/`/`synthesis/`/`outputs/` 中的路径、来源记录的 `当前路径`、批次台账条目的 `file`/`source_record`、归档事务记录，并重建 catalog；批次级 `category` 不变。引用改写失败时保留 `.zhiyue/tmp/paper_moves/` 事务记录，`repair` 可续做。

`move-papers INPUT.json` 接受 `[{"paperId":"L001","category":"papers/01_分类"}]` 格式的数组。同一编号指定不同目标时拒绝整组。其他预检问题逐项报告，有效项共用一份事务记录，批次级 `category` 保留，索引统一重建。中断后运行 `repair`，它会核对整组文件状态与哈希，能安全续做时完成移动和引用同步。存在冲突时保留修复记录。普通 `move-paper` 和 `move-papers` 都在库写锁内先检查请求文献涉及的未完成事务；存在记录时先返回待修复原因，不执行新移动，也不把“文件已在目标”报告为完成。批量请求返回 `repair` 和逐项失败/阻止状态，显式修复完成后才可正常重试。

`delete-category` 在同一库写锁内核对持久化索引和当前索引中的文献主版本、其他版本和来源记录引用，再递归检查实际目录。
没有文献且只剩 Markdown、TXT、CSV、TSV、JSON，或普通文件名以 `.API.xml` 结尾（不区分大小写）的历史 API 下载响应时，
说明和历史下载资料一起移到回收站：整个目录连同内部空目录通过 `rename` 原样移入 `.zhiyue/trash/categories/`。
历史 API XML 可能包含全文；删除操作不解析、改写或清理内容，也不清空或覆盖其中的文件。
其他 XML、未入索引的 PDF、来源侧车、未知文件、符号链接、目录联接以及仍被批次引用的目录会阻止删除，并给出具体原因。
侧栏的 0 篇只表示没有主版本，不代表磁盘上没有其他文件。

`archive` 在批次结束时发布索引。`.zhiyue/catalog/archive-digests.json` 保存已核验主文件的摘要，归档时可复用路径、文件标识、大小和高精度时间均匹配的记录。清除缓存后，下次归档会重新读取对应主文件。候选文件、将要复用的主文件和复制结果均重新计算 SHA-256。要从实际字节核对整个库，运行 `catalog` 并核对返回的 `issues` 及数据库中的 `catalog_issues`。

`archive` 不再为缺失的分类目录执行 `mkdir`。导入前由网站按编号规则创建分类；直接调用 CLI 时需先创建目录，否则 `import` 返回“分类目录不存在”。已有批次可用 `archive --category papers/现有目录` 把台账分类改到现有目录，后续续跑沿用新分类。

## 依赖和启动器

本机验证环境：Python 3.12.14、pypdf 6.10.0、系统curl、已有Poppler及InstSci独立环境。启动器先使用本目录`.venv`，再使用PATH中的Python；`LITERATURE_PYTHON`可显式指定解释器。没有修改用户现有Python环境。

桌面安装包内置便携 Python 和[requirements.txt](requirements.txt)的依赖；独立命令行部署时，可自行创建本目录`.venv`后按[requirements.txt](requirements.txt)安装依赖。curl和Poppler为外部可执行程序；`PDFTOPPM`环境变量可以指定`pdftoppm.exe`，项目内`tools/poppler/Library/bin/pdftoppm.exe`会作为回退路径被自动使用。`doctor`会列出实际找到的路径。仅关闭渲染不能让文件通过archive的渲染要求。

## 认证配置

凭据只从当前进程环境变量读取，不扫描聊天存档，不读取浏览器Cookie，不写入来源记录、CSV或分享包。

- `ELSEVIER_API_KEY`：Elsevier调用方Key。
- `ELSEVIER_INSTTOKEN`：仅在机构明确提供时设置；不能自行生成。
- `UNPAYWALL_EMAIL`：Unpaywall要求的实际联系邮箱。
- `CROSSREF_EMAIL`：可选的Crossref联系邮箱。

当前终端隐藏输入Key的示例：

```powershell
$downloadKey = Read-Host '输入Elsevier API Key' -AsSecureString
$env:ELSEVIER_API_KEY = [System.Net.NetworkCredential]::new('', $downloadKey).Password
.\scripts\download.ps1 doctor
```

安装版可将用户环境变量 `LITERATURE_INSTSCI` 设置为本机 InstSci 启动脚本的绝对 `.ps1` 路径。`doctor` 和 `ieee --submit` 使用同一入口。队列提交成功后，批次的 `ieee/` 目录保存带受理编号和队列 SHA-256 的 JSON 回执。下载完成后运行 `collect` 核对文件身份，再用 `archive` 归档已核验条目。

上例的 Key 只对当前终端及其子进程生效。`doctor` 报告凭据是否配置。不要把真实值填进 `config.json` 或清单。需要订阅访问的IEEE会话仍由现有InstSci维护，参见[本机说明](../../tools/docs/InstSci_本机使用说明.md)。

## 维护代码

[run.py](run.py) 负责解析命令和派发操作，[migrate_library.py](migrate_library.py) 提供 SQLite 迁移命令。两个入口都以 `app/downloader` 为 Python 模块根目录。

| 功能包 | 职责与主要文件 |
| --- | --- |
| [acquisition/](acquisition/) | `batches.py` 管理清单和批次，`workflow.py` 编排查重、续跑和收集，`validation.py` 核验 PDF。`transport.py` 处理请求，具体渠道放在 `providers/`。 |
| [library/](library/) | `catalog.py` 建立全库索引，`metadata.py` 处理 arXiv 身份和 Crossref 出版信息。`archiving.py` 分配编号并归档，`categories.py` 和 `moves.py` 管理分类及文献移动，`skills.py` 管理库内技能，`sharing.py` 生成分享包。 |
| [storage/](storage/) | `database.py` 管理 SQLite 连接、表结构及事务，`records.py` 读写业务记录，`locking.py` 提供库写锁，`migration.py` 执行离线迁移。 |

跨包共用的路径校验、原子写入、文件锁和字段归一化位于 [common.py](common.py)。

```powershell
npm run test:downloads
```

测试使用隔离目录和明确标记的合成PDF，涵盖错误页、截断文件、参考文献误匹配、摘要页、版本保留、查重、凭据重定向范围和ZIP成员完整性，也覆盖分类改名的引用/台账同步、锁等待、归档恢复和目录缺失时不重建，不产生正式论文编号。
