# BambooLyric
One-click LRC/SRT/VTT/ASS lyrics to After Effects text layers.
BambooLyric 是一个 After Effects 脚本面板。不用先找 .lrc 文件再手动对时间——播放器里复制的歌词、网易云/QQ音乐导出的 LRC、字幕组的 SRT/ASS，随便从哪复制，**粘贴进来点一下**，文本图层就带着精确的时间轴排在时间线上了。
<img width="431" height="444" alt="image" src="https://github.com/user-attachments/assets/78b63401-4a45-4ac1-9279-bf7f0eccd625" />

## 特性

- **粘贴即用**：LRC / SRT / WebVTT / ASS 自动识别格式；整段粘贴成一团（丢失换行）也能按时间戳自动切开
- **双语/多语支持**：同刻多语言可合并为一层多行文本；也可分离成独立图层——翻译自动排在原句下方（不重合、时长一致），方便单独做动画
- **毫秒级精度**：解析器内部整数毫秒运算；整理回分行显示时保留源文件的原始小数位（3 位仍是 3 位），往返零漂移
- **自带出点优先**：KRC 风格 `[mm:ss.xxx,时长]`、LRCX 风格 `[毫秒,时长]`、SRT/ASS 的出点直接采用，不靠猜
- **两种创建方式**：每句一层（方便逐句做动画）/ 单图层 SourceText 关键帧（时间线干净）
- **创建后图层自动全选**：直接在时间轴上整体调缩放与位置
- **健壮性**：LRC 变体兼容（小时位/逗号小数/1–3 位小数/多时间戳/offset）、增强 LRC 逐字标签兜底、出点上限防间奏拖堂、解析诊断（报告跳过的行数）、`//` 占位行过滤、UTF-8/GBK 自动回退
- **零依赖**：单文件，无需任何权限设置，不联网

## 支持格式

| 格式  | 识别方式 | 时间处理 |
| --- | --- | --- |
| LRC | `[mm:ss.xx]` | 出点 = min(下一句入点, 入点+上限)；末句 = 入点+末句时长 |
| LRC 变体 | `[hh:mm:ss.xx]` / `[00:01,067]` / `[mm:ss.xxx,时长]` / `[毫秒,时长]` | 自带时长优先用作出点 |
| 增强 LRC | 含 `<mm:ss.xx>` 逐字标签 | 标签剥离；行首无时间时用第一个逐字标签兜底 |
| SRT / WebVTT | `-->` 时间轴行 | 使用自带出点；多行文本、行内标签均支持 |
| ASS / SSA | `Dialogue:` 行 | 自适应 `Format:` 字段顺序；`{...}` 标签剥离、`\N`→换行、`Comment:` 跳过 |

## 快速开始

1. 把 `BambooLyric.jsx` 复制到 AE 的 `Scripts/ScriptUI Panels/` 目录（需管理员权限），重启 AE，从「窗口」菜单打开——详细步骤和 FAQ 见 **[INSTALL.md](INSTALL.md)**；
2. 复制一段带时间轴的歌词粘贴进文本框（或点「导入文件…」/「示例」）；
3. 点「解析」确认句数，选好位置和创建方式；
4. 点「创建 AE 文本图层」完成。所有操作在一个撤销组里，`Ctrl+Z` 一步撤销。

## 工程结构

```
BambooLyric/
├── BambooLyric.jsx      主插件（单文件，AE 就用这一个）
├── INSTALL.md          安装文档（含 FAQ）
├── README.md           本文件
└── tests/
    ├── parser.test.js  解析核心单元测试（Node.js 运行，无需 AE）
    └── e2e_ae.jsx      AE 真机冒烟测试
```

## 测试

解析核心是纯函数（不依赖 AE 对象），可在 Node 里独立验证：

```bash
node tests/parser.test.js
```

148 项断言：LRC 全部变体、SRT/VTT/ASS、双语合并与分离、同刻同文本去重、出点封顶、毫秒精度与回写保真、解析诊断、格式识别，以及 **ExtendScript(ES3) 语法卫生静态检查**——保留字、箭头函数、let/const、ES5+ 方法等只有 AE 才会报错的写法，在进 AE 之前就拦截。

AE 真机冒烟测试：AE 中运行「文件 > 脚本 > 运行脚本文件…」选择 `tests/e2e_ae.jsx`，自动新建测试合成并报告结果。

## 二次开发

- 主插件为 **ExtendScript（ES3）**：不要用 let/const、箭头函数、模板字符串、ES5+ 数组方法、JSON
- 解析核心位于 `BambooLyric.jsx` 的 `PARSER-BEGIN` / `PARSER-END` 标记之间，改完跑 `node tests/parser.test.js` 即可回归
- AE 属性请使用 matchName（如 `"ADBE Text Document"`），中文版 AE 的 displayName 是中文，不能用英文名取
- 面板对外暴露 `BambooLyric` 全局对象（`parseLyrics` / `buildEntries` / `lrcStamp` / `applyToAE`），可被其他脚本调用

## 已知边界

- 增强 LRC 的逐字时间只做剥离，不做逐字卡拉OK动画（可作为后续方向）
- ASS 只取时间轴与文字，原文件样式不解析（统一用 AE 默认字体）
- SRT / ASS 粘贴时必须保留换行（LRC 支持整段一团）

## 更新记录
