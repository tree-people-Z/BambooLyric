/* =====================================================================
 * parser.test.js — 解析核心单元测试（Node.js 运行，不需要 AE）
 * 原理：从 BambooLyric.jsx 中提取 PARSER-BEGIN / PARSER-END 标记之间的
 *       纯函数代码，在隔离沙箱中求值后逐项断言。
 * 运行：node tests/parser.test.js
 * ===================================================================== */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const jsxPath = path.join(__dirname, "..", "BambooLyric.jsx");
const src = fs.readFileSync(jsxPath, "utf8");
const m = src.match(/\/\* =+ PARSER-BEGIN =+ \*\/([\s\S]*?)\/\* =+ PARSER-END =+ \*\//);
if (!m) {
    console.error("错误：未在 BambooLyric.jsx 中找到 PARSER-BEGIN/PARSER-END 标记");
    process.exit(1);
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(
    m[1] + "\n;this.__api = { trimStr, detectFormat, parseLyrics, parseLRC, parseSRT, parseASS, " +
    "parseTTML, parseSAMI, sortEntries, mergeSameTime, pairBilingual, fillLCREnds, buildEntries, " +
    "fmtTime, lrcStamp, srtTime, toSRT, toLRCBlock, bakeOffset, timeOverlapRatio, alignTimes };",
    sandbox
);
const api = sandbox.__api;

let pass = 0;
let fail = 0;
const groups = [];

function ok(cond, name, extra) {
    if (cond) { pass++; console.log("  \u2713 " + name); }
    else {
        fail++;
        console.log("  \u2717 " + name + (extra !== undefined ? "   -> " + JSON.stringify(extra) : ""));
    }
}
function eq(a, b, name) { ok(a === b, name, { got: a, want: b }); }
function approx(a, b, name, tol) { ok(Math.abs(a - b) <= (tol || 1e-6), name, { got: a, want: b }); }
function group(name, fn) {
    console.log("\n[" + name + "]");
    groups.push(name);
    fn();
}

/* ---------------- LRC ---------------- */
const LRC1 = [
    "[ti:示例歌词]",
    "[ar:测试]",
    "[offset:500]",
    "[00:01.00]Hello darkness my old friend",
    "[00:01.00]你好 黑暗 我的老朋友",
    "[00:05.50]I've come to talk with you again",
    "[00:10.00]",
    "[00:12.30]<00:12.30>Because <00:13.00>a <00:14.00>vision <00:15.00>softly creeping",
    "[00:12.30]因为一个幻影缓缓浮现",
    "[00:30.20][01:00.00]重复段",
    "just some plain text without tags"
].join("\n");

group("LRC 解析", () => {
    const res = api.parseLyrics(LRC1);
    eq(res.format, "LRC", "格式识别为 LRC");
    eq(res.entries.length, 7, "7 条（元信息/空行/无标签文本被跳过，多时间戳拆分）");

    // LRC 规范：offset 正值 = 歌词提前出现（时间减 500ms）
    approx(res.entries[0].start, 0.5, "offset:+500 提前 0.5s（1.00 − 0.5s）");
    eq(res.entries[0].text, "Hello darkness my old friend", "第一句文本");
    eq(res.entries[1].text, "你好 黑暗 我的老朋友", "第二句文本");
    approx(res.entries[2].start, 5.0, "第三句 5.50 − 0.5");

    const rep = res.entries.filter(e => e.text === "重复段");
    eq(rep.length, 2, "多时间戳 [00:30.20][01:00.00] 拆成两条");
    approx(rep[0].start, 29.7, "重复段 #1 时间");
    approx(rep[1].start, 59.5, "重复段 #2 时间");

    const because = res.entries.filter(e => e.text.indexOf("Because") >= 0);
    eq(because.length, 1, "增强型逐字行");
    eq(because[0].text, "Because a vision softly creeping", "逐字 <mm:ss.xx> 标签已剥离、多余空格折叠");
    ok(!res.entries.some(e => e.text === ""), "空时间戳行 [00:10.00] 被跳过");

    ok(res.entries.every(e => e.end === null), "LRC 原始解析无出点");
});

group("任意格式粘贴：YRC/QRC、TTML、SAMI、单行一团、混排", () => {
    // 网易云 YRC / QQ 音乐 QRC：行首时间 + (起点,时长[,0]) 逐字
    const yrc = api.buildEntries("[1000,2000](1000,200,0)你(1200,200,0)好(1400,200,0)世界", {});
    eq(yrc.entries.length, 1, "YRC 行可解析");
    eq(yrc.entries[0].text, "你好世界", "YRC 逐字标签已剥离");
    approx(yrc.entries[0].start, 1, "YRC 起始时间");
    approx(yrc.entries[0].end, 3, "YRC 自带时长");

    const qrc = api.buildEntries("[3000,2000](3000,200)第(3200,200)二句", {});
    eq(qrc.entries[0].text, "第二句", "QRC 两段式逐字标签已剥离");

    // 括号数字出现在歌词正文里时不能被当成逐字标签抹掉
    const bracket = api.buildEntries("[00:01.00](1984,2001) 是年份", {});
    eq(bracket.entries[0].text, "(1984,2001) 是年份", "正文括号数字不被误剥");
    const twoYears = api.buildEntries("[00:01.00](1984,2001)(2001,2005) 两个年份", {});
    eq(twoYears.entries[0].text, "(1984,2001)(2001,2005) 两个年份", "正文多个括号数字（后面有空格）不被误剥");
    const inSentence = api.buildEntries("[00:01.00]Call me (123,456) now", {});
    eq(inSentence.entries[0].text, "Call me (123,456) now", "句中括号数字不被误剥");
    const noSpace = api.buildEntries("[00:01.00](1984,2001)年发行", {});
    eq(noSpace.entries[0].text, "(1984,2001)年发行", "无空格紧贴汉字时也不误剥（普通 LRC）");
    const noSpaceTwo = api.buildEntries("[00:01.00](1984,2001)(2001,2005)年发行", {});
    eq(noSpaceTwo.entries[0].text, "(1984,2001)(2001,2005)年发行", "普通 LRC 多个括号数字紧贴汉字也不误剥");

    // Apple Music TTML
    const ttml = [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<tt xmlns=\"http://www.w3.org/ns/ttml\"><body><div>",
        "<p begin=\"00:00:01.000\" end=\"00:00:03.000\">Hello</p>",
        "<p begin=\"00:00:04.000\" end=\"00:00:06.500\">你好<br/>第二行</p>",
        "<p begin=\"12.5s\" end=\"15s\">按秒计时</p>",
        "</div></body></tt>"
    ].join("\n");
    eq(api.detectFormat(ttml), "TTML", "TTML 识别");
    const tr = api.buildEntries(ttml, {});
    eq(tr.entries.length, 3, "TTML 三个段落");
    eq(tr.entries[0].text, "Hello", "TTML 正文");
    eq(tr.entries[1].text, "你好\r第二行", "TTML <br/> 转换行");
    approx(tr.entries[1].start, 4, "TTML 起始时间");
    approx(tr.entries[1].end, 6.5, "TTML 结束时间");
    approx(tr.entries[2].start, 12.5, "TTML 秒为单位的时间");

    // Windows Media SAMI
    const sami = [
        "<SAMI><HEAD><TITLE>歌词</TITLE></HEAD><BODY>",
        "<SYNC Start=1000><P Class=KRCC>Hello &amp; goodbye",
        "<SYNC Start=4000><P Class=KRCC>你好",
        "<SYNC Start=7000><P Class=KRCC>&nbsp;",
        "</BODY></SAMI>"
    ].join("\r\n");
    eq(api.detectFormat(sami), "SAMI", "SAMI 识别");
    const sr = api.buildEntries(sami, {});
    eq(sr.entries.length, 2, "SAMI 两个句子（空白 SYNC 只负责结束）");
    eq(sr.entries[0].text, "Hello & goodbye", "SAMI 实体解码");
    approx(sr.entries[0].end, 4, "SAMI 出点=下一个 SYNC");

    // 复制丢换行：整段 SRT 挤成一行
    const blob = "1 00:00:01,000 --> 00:00:03,000 Hello 2 00:00:04,000 --> 00:00:06,000 World";
    const br = api.buildEntries(blob, {});
    eq(br.entries.length, 2, "单行 SRT 整段可切开");
    eq(br.entries[0].text, "Hello", "单行 SRT 第一条正文");
    eq(br.entries[1].text, "World", "单行 SRT 第二条正文");

    // 末条正文以数字结尾时（年份/数字歌词）不能被当成下一条序号剥掉
    const numTail = api.buildEntries(
        "1 00:00:01,000 --> 00:00:03,000 Hello 2024 2 00:00:04,000 --> 00:00:06,000 World 1999", {});
    eq(numTail.entries[0].text, "Hello 2024", "单行 SRT 中间条结尾数字保留");
    eq(numTail.entries[1].text, "World 1999", "单行 SRT 末条结尾数字保留");

    // VTT 被压成一行时同样能切开
    const vttBlob = api.buildEntries("WEBVTT 00:01.000 --> 00:03.000 Hello 00:04.000 --> 00:06.000 World", {});
    eq(vttBlob.entries.length, 2, "单行 VTT 整段可切开");
    eq(vttBlob.entries[1].text, "World", "单行 VTT 第二条正文");

    // 同一次粘贴里 LRC 与 SRT 混用（双语文件格式不一致）
    const mixed = "[00:01.00]Hello\n[00:05.00]Again\n\n" +
        "1\n00:00:01,000 --> 00:00:03,000\n你好\n\n" +
        "2\n00:00:05,000 --> 00:00:07,000\n再来";
    const mx = api.buildEntries(mixed, { mergeSameTime: true });
    eq(mx.entries.length, 2, "LRC + SRT 混排不丢行");
    eq(mx.entries[0].text, "Hello\r你好", "混排同刻合并为双语");

    // LRC + ASS：双语两个版本格式不同（网易云 LRC + 字幕组 ASS）
    const assMix = "[00:01.00]Hello\n\n[Events]\n" +
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
        "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好";
    const am = api.buildEntries(assMix, { mergeSameTime: true });
    eq(am.entries.length, 1, "LRC + ASS 混排不丢行");
    eq(am.entries[0].text, "Hello\r你好", "LRC + ASS 同刻合并");

    // 顺序反过来，合并层行序应跟随粘贴顺序
    const assFirst = "[Events]\n" +
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
        "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好\n\n[00:01.00]Hello";
    eq(api.buildEntries(assFirst, { mergeSameTime: true }).entries[0].text, "你好\rHello",
        "ASS 在前时双语行序跟随粘贴顺序");
    eq(api.buildEntries(assFirst, { mergeSameTime: true }).skipped, 0,
        "混排时另一种格式的行不计入跳过诊断");

    // SRT 在前、LRC 在后：LRC 行不能被当成 SRT 正文（会重复或串行）
    const srtThenLrc = "1\n00:00:01,000 --> 00:00:03,000\nHello\n\n" +
        "2\n00:00:05,000 --> 00:00:07,000\nWorld\n\n[00:01.00]你好\n[00:05.00]世界";
    const sl = api.buildEntries(srtThenLrc, { mergeSameTime: true });
    eq(sl.entries.length, 2, "SRT + LRC 混排不重复不串行");
    eq(sl.entries[0].text, "Hello\r你好", "SRT + LRC 同刻合并");

    // SRT/VTT 的样式标签与实体
    const styled = "WEBVTT\n\n00:01.000 --> 00:03.000\n<v 旁白>Tom &amp; Jerry</v>\n{\\an8}<i>第二行</i>";
    eq(api.buildEntries(styled, {}).entries[0].text, "Tom & Jerry\r第二行", "VTT 标签/实体/覆盖标签清理");
});

group("LRC 出点补全 + 双语合并", () => {
    const res = api.buildEntries(LRC1, { mergeSameTime: true, lastDur: 3 });
    eq(res.entries.length, 5, "双语对合并后剩 5 句");
    eq(res.entries[0].text.split("\r").length, 2, "第一句为双语两层文本");
    ok(res.entries[0].text.indexOf("你好 黑暗") >= 0, "合并文本包含翻译");
    const starts = res.entries.map(e => e.start);
    const ends = res.entries.map(e => e.end);
    approx(starts[0], 0.5, "排序后首句开始 0.5（offset +500 提前）");
    approx(ends[0], 5.0, "LRC 出点 = 下一句入点");
    approx(ends[1], 11.8, "出点顺延");
    approx(ends[4], 62.5, "最后一句出点 = 入点 + 末句时长 3s");
    ok(ends.every((e, i) => e > starts[i]), "所有出点 > 入点");
});

group("LRC BOM / 边界", () => {
    const res = api.parseLyrics("\uFEFF[00:02.00]带BOM的行");
    eq(res.entries.length, 1, "行首 BOM 不影响解析");
    eq(res.entries[0].text, "带BOM的行", "BOM 已剥离");
    approx(res.entries[0].start, 2.0, "时间正确");

    const noFrac = api.parseLyrics("[00:12]无小数秒");
    approx(noFrac.entries[0].start, 12.0, "[mm:ss] 无小数位可用");
    const oneFrac = api.parseLyrics("[00:12.5]一位小数");
    approx(oneFrac.entries[0].start, 12.5, "[mm:ss.5] 按 500ms 理解");
    const twoFrac = api.parseLyrics("[00:12.04]百分秒");
    approx(twoFrac.entries[0].start, 12.04, "[mm:ss.04] 按 40ms 理解");

    eq(api.parseLyrics("[00:10.00][00:20.00]").entries.length, 0, "只有时间没有文本 -> 跳过");
});

/* ---------------- LRC 整段无换行（粘贴丢换行） ---------------- */
const LRC_BLOB =
    "[00:01.067]二人の間 通り過ぎた風は [00:06.801]どこから寂しさを運んできたの " +
    "[00:12.512]泣いたりしたそのあとの空は [00:18.305]やけに透き通っていたりしたんだ " +
    "[00:35.380]いつもは尖ってた父の言葉が [00:41.062]今日は暖かく感じました " +
    "[00:46.703]優しさも笑顔も夢の語り方も [00:52.427]知らなくて全部 君を真似たよ";

group("LRC 一整行粘贴（无换行）", () => {
    const res = api.parseLyrics(LRC_BLOB);
    eq(res.format, "LRC", "格式识别为 LRC");
    eq(res.entries.length, 8, "8 句按时间标签切开");
    approx(res.entries[0].start, 1.067, "毫秒 3 位精度 1.067");
    eq(res.entries[0].text, "二人の間 通り過ぎた風は", "句内空格保留");
    approx(res.entries[1].start, 6.801, "6.801");
    eq(res.entries[7].text, "知らなくて全部 君を真似たよ", "最后一句文本");
    approx(res.entries[7].start, 52.427, "最后一句时间");

    const built = api.buildEntries(LRC_BLOB, { mergeSameTime: true, lastDur: 3 });
    approx(built.entries[0].end, 6.801, "出点 = 下一句入点");
    approx(built.entries[7].end, 55.427, "末句出点 = 入点 + 3s");

    const tight = api.parseLyrics("[00:01.00]A[00:02.00]B[00:03.00]C");
    eq(tight.entries.length, 3, "无分隔符紧贴标签也切开");
    eq(tight.entries[1].text, "B", "无分隔符文本正确");

    const prefixed = api.parseLyrics("歌词如下：[00:01.00]A [00:02.00]B");
    eq(prefixed.entries.length, 2, "开头夹带说明文字被忽略");
    eq(prefixed.entries[0].text, "A", "首句文本正确");

    const multiline = api.parseLyrics("[00:01.00]一行\n[00:02.00]二行 [00:03.00]三行");
    eq(multiline.entries.length, 3, "混合：正常行 + 行内多标签");
    approx(multiline.entries[2].start, 3.0, "行内第二标签时间");
});
/* ---------------- SRT ---------------- */
const SRT1 = "\uFEFF1\r\n00:00:01,500 --> 00:00:04,000\r\nHello world\r\nsecond line\r\n\r\n2\r\n00:00:05,040 --> 00:00:07,000\r\nBye\r\n";

group("SRT 解析", () => {
    const res = api.parseLyrics(SRT1);
    eq(res.format, "SRT", "格式识别为 SRT");
    eq(res.entries.length, 2, "2 条字幕");
    approx(res.entries[0].start, 1.5, "开始 1.5s");
    approx(res.entries[0].end, 4.0, "结束 4.0s");
    eq(res.entries[0].text, "Hello world\rsecond line", "多行文本用 \\r 连接");
    approx(res.entries[1].start, 5.04, "毫秒 ,040 -> 0.04s");
    eq(res.entries[1].text, "Bye", "第二条文本");

    const built = api.buildEntries(SRT1, { mergeSameTime: true, lastDur: 3 });
    eq(built.entries.length, 2, "普通 SRT 不受双语合并影响");
});

/* ---------------- WebVTT ---------------- */
const VTT1 = "WEBVTT\n\nNOTE this is a note\n\nintro\n00:01.000 --> 00:03.500 line:90%\n<v Speaker>Hello\nline with <c.bold>tags</c>\n";

group("WebVTT 解析", () => {
    const res = api.parseLyrics(VTT1);
    eq(res.format, "VTT", "格式识别为 VTT");
    eq(res.entries.length, 1, "NOTE 块与 cue id 被跳过");
    approx(res.entries[0].start, 1.0, "无小时位时间 00:01.000");
    approx(res.entries[0].end, 3.5, "结束 3.5s");
    eq(res.entries[0].text, "Hello\rline with tags", "行内 <v>/<c> 标签剥离、多行连接");
});

/* ---------------- ASS ---------------- */
const ASS1 = [
    "[Script Info]",
    "Title: test",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,微软雅黑,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,注释行",
    "Dialogue: 0,0:00:05.20,0:00:08.00,Default,,0,0,0,,{\\fn微软雅黑\\fs60}第一行\\N第二行\\h!",
    "Dialogue: 0,0:00:10.00,0:00:12.50,Default,,0,0,0,,标签在中间{\\i1}也有效果{\\i0}"
].join("\n");

group("ASS/SSA 解析", () => {
    const res = api.parseLyrics(ASS1);
    eq(res.format, "ASS", "格式识别为 ASS");
    eq(res.entries.length, 2, "Comment 行被跳过，仅 Dialogue");
    approx(res.entries[0].start, 5.2, "百分秒 .20 -> 0.2s");
    approx(res.entries[0].end, 8.0, "结束 8.0s");
    eq(res.entries[0].text, "第一行\r第二行 !", "{} 标签剥离、\\N 换行、\\h 空格");
    eq(res.entries[1].text, "标签在中间也有效果", "句中覆盖标签剥离");
});

group("双语 SRT 合并", () => {
    const bi = [
        "1",
        "00:00:01,000 --> 00:00:03,000",
        "Hello",
        "",
        "2",
        "00:00:01,000 --> 00:00:03,000",
        "你好",
        "",
        "3",
        "00:00:05,000 --> 00:00:07,000",
        "Next"
    ].join("\n");
    const built = api.buildEntries(bi, { mergeSameTime: true, lastDur: 3 });
    eq(built.entries.length, 2, "时间轴完全相同的两句合并");
    eq(built.entries[0].text, "Hello\r你好", "合并为两层文本");
    approx(built.entries[0].end, 3.0, "保留原出点");
});

/* ---------------- 识别与工具 ---------------- */
group("格式识别 / 工具函数", () => {
    eq(api.detectFormat("随便一段话"), "UNKNOWN", "无时间轴 -> UNKNOWN");
    eq(api.buildEntries("随便一段话", {}).entries.length, 0, "UNKNOWN 解析为空");
    eq(api.detectFormat("1\n00:00:01,000 --> 00:00:02,000\nx"), "SRT", "SRT");
    eq(api.detectFormat("WEBVTT\n\n00:01.000 --> 00:02.000\nx"), "VTT", "VTT");
    eq(api.detectFormat("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,x"), "ASS", "ASS");
    eq(api.detectFormat("[00:01.00]x"), "LRC", "LRC");

    eq(api.fmtTime(75.5), "01:15.50", "fmtTime 75.5");
    eq(api.fmtTime(0), "00:00.00", "fmtTime 0");
    eq(api.fmtTime(3723.25), "62:03.25", "fmtTime 超过99分钟");
    eq(api.fmtTime(-5), "00:00.00", "fmtTime 负数钳制");

    const unsorted = [
        { start: 3, end: 4, text: "b", idx: 0 },
        { start: 1, end: 2, text: "a", idx: 1 },
        { start: 3, end: 5, text: "c", idx: 2 }
    ];
    api.sortEntries(unsorted);
    eq(unsorted.map(e => e.text).join(","), "a,b,c", "稳定排序：同时刻按粘贴顺序");
});

/* ---------------- 精度：整数毫秒与回写保真 ---------------- */
group("精度与回写保真", () => {
    const r = api.parseLyrics("[00:01.067]精度测试");
    approx(r.entries[0].start, 1.067, "3位小数解析为 1.067s");
    eq(api.lrcStamp(r.entries[0]), "00:01.067", "回写保留3位小数");

    const r2 = api.parseLyrics("[00:12.04]两位小数");
    approx(r2.entries[0].start, 12.04, "2位小数 12.04");
    eq(api.lrcStamp(r2.entries[0]), "00:12.04", "回写保留2位小数");

    const r3 = api.parseLyrics("[01:02:03.50]小时位");
    approx(r3.entries[0].start, 3723.5, "小时位 1:02:03.50 = 3723.5s");
    eq(api.lrcStamp(r3.entries[0]), "62:03.50", "回写规范化为分:秒（毫秒值不变）");

    const r4 = api.parseLyrics("[00:12]无小数");
    eq(api.lrcStamp(r4.entries[0]), "00:12", "无小数回写无小数点");

    const r5 = api.parseLyrics("[00:01,067]逗号小数");
    approx(r5.entries[0].start, 1.067, "逗号小数 1.067");
    eq(r5.entries[0].fracStr, "067", "逗号小数按3位回写");

    const blobRound = api.buildEntries(
        "[00:01.067]二人の間 [00:06.801]どこから",
        { mergeSameTime: false, lastDur: 3, capSeconds: 8 }
    );
    eq(api.lrcStamp(blobRound.entries[0]), "00:01.067", "整团解析后回写仍3位");
});

/* ---------------- LRC 变体兼容 ---------------- */
group("LRC 变体兼容", () => {
    const krc = api.parseLyrics("[00:05.000,2000]带出点");
    eq(krc.entries.length, 1, "KRC 风格 [mm:ss.xxx,时长] 识别");
    approx(krc.entries[0].end, 7.0, "自带出点 5s+2000ms");
    const kbuilt = api.buildEntries("[00:05.000,2000]带出点", { capSeconds: 1 });
    approx(kbuilt.entries[0].end, 7.0, "自带出点不受上限影响");

    const lrcx = api.parseLyrics("[1067,3200]LRCX毫秒");
    eq(lrcx.entries.length, 1, "LRCX 风格 [毫秒,时长] 识别");
    approx(lrcx.entries[0].start, 1.067, "LRCX 开始 1067ms");
    approx(lrcx.entries[0].end, 4.267, "LRCX 出点 1067+3200ms");
    eq(lrcx.entries[0].fracStr, "067", "LRCX 回写为3位小数");

    const wt = api.parseLyrics("<00:12.30>Because a vision");
    eq(wt.entries.length, 1, "无行首时间的逐字行");
    approx(wt.entries[0].start, 12.3, "用第一个逐字标签兜底");
    eq(wt.entries[0].text, "Because a vision", "逐字标签已剥离");

    const cluster = api.parseLyrics("[00:01.00]A[00:02.00][00:03.00]B");
    eq(cluster.entries.length, 3, "连续标签簇共享后续文本");
    approx(cluster.entries[1].start, 2.0, "簇中间标签时间");
    eq(cluster.entries[1].text, "B", "空跨度继承下一句");
    eq(cluster.entries[2].text, "B", "末标签文本");

    const meta = api.parseLyrics("[length:03:45]\n[00:01.00]作品");
    eq(meta.entries.length, 1, "元信息行不影响正常行");
    eq(meta.entries[0].text, "作品", "正常歌词正确解析");
    eq(meta.skipped, 0, "带括号结构的行不算可疑行");
});

/* ---------------- 出点封顶 ---------------- */
group("出点封顶（间奏不再拖堂）", () => {
    const gap = "[00:01.00]前一句\n[00:31.00]后一句"; // 30 秒间奏
    const b8 = api.buildEntries(gap, { capSeconds: 8, lastDur: 3 });
    approx(b8.entries[0].end, 9.0, "上限8s：出点=1+8");
    const b30 = api.buildEntries(gap, { capSeconds: 100, lastDur: 3 });
    approx(b30.entries[0].end, 31.0, "上限够大时=下一句入点");
    const bmin = api.buildEntries(gap, { capSeconds: 0.5, lastDur: 3 });
    approx(bmin.entries[0].end, 1.5, "极小上限也有最短显示");
    const bDef = api.buildEntries(gap, {});
    approx(bDef.entries[0].end, 9.0, "缺省上限=8s");
});

/* ---------------- 解析诊断 ---------------- */
group("解析诊断", () => {
    const dirty = api.parseLyrics("[00:01.00]好行\n垃圾行\n[ti:元信息]\n[00:02.00]另一行");
    eq(dirty.entries.length, 2, "正常行不受影响");
    eq(dirty.skipped, 1, "无法识别行被计数");
    eq(api.parseLyrics("[00:01.00]A\n[00:02.00]B").skipped, 0, "干净文件0跳过");
    eq(api.parseLyrics("[00:10.00]").skipped, 0, "空时间戳（间奏）不算跳过");
    const built = api.buildEntries("[00:01.00]好\n坏行", { capSeconds: 8 });
    eq(built.skipped, 1, "buildEntries 透传 skipped");
});

/* ---------------- 双语分离（不勾"合并双语"） ---------------- */
group("双语分离（不勾合并）", () => {
    // 模拟三语 LRC（日文/中文/罗马音，同刻多行），来自真实网易云导出文件
    const tri = "[00:01.000]原唱一\n[00:01.000]翻译一\n[00:01.000]romaji\n[00:06.000]原唱二\n[00:06.000]翻译二";
    const sep = api.buildEntries(tri, { mergeSameTime: false, capSeconds: 8, lastDur: 3 });
    eq(sep.entries.length, 5, "5 条独立条目");
    approx(sep.entries[0].start, 1.0, "主句开始 1.0");
    approx(sep.entries[1].start, 1.0, "翻译开始对齐主句");
    approx(sep.entries[2].start, 1.0, "第三语言开始对齐");
    eq(sep.entries[0].subIndex, 0, "主句 subIndex=0");
    eq(sep.entries[1].subIndex, 1, "翻译 subIndex=1");
    eq(sep.entries[2].subIndex, 2, "第三语言 subIndex=2");
    approx(sep.entries[0].end, 6.0, "主句出点=下一句入点（不再回退3秒）");
    approx(sep.entries[1].end, 6.0, "翻译出点与主句一致");
    approx(sep.entries[2].end, 6.0, "第三语言出点一致");
    approx(sep.entries[3].start, 6.0, "第二组主句");
    eq(sep.entries[4].subIndex, 1, "第二组翻译 subIndex");
    approx(sep.entries[3].end, 9.0, "末句组=入点+末句时长");

    const merged = api.buildEntries(tri, { mergeSameTime: true, capSeconds: 8, lastDur: 3 });
    eq(merged.entries.length, 2, "合并模式：三语并成一层");
    eq(merged.entries[0].text.split("\r").length, 3, "合并层为三行文本");

    const srtPair = api.buildEntries(
        "1\n00:00:01,000 --> 00:00:03,000\nA\n\n2\n00:00:01,000 --> 00:00:03,000\nA译\n",
        { mergeSameTime: false, capSeconds: 8 }
    );
    eq(srtPair.entries.length, 2, "SRT 分离：2 条");
    approx(srtPair.entries[1].start, 1.0, "SRT 翻译开始对齐");
    eq(srtPair.entries[1].subIndex, 1, "SRT 翻译 subIndex=1");
    approx(srtPair.entries[1].end, 3.0, "SRT 出点一致");

    const ph = api.parseLyrics("[00:00.000]//\n[00:00.534]//\n[00:01.000]正文");
    eq(ph.entries.length, 1, "网易云 // 占位行被过滤");
    eq(ph.skipped, 0, "占位行不算可疑行");
    eq(ph.entries[0].text, "正文", "正文保留");
});

/* ---------------- 同刻同文本去重 ---------------- */
group("同刻同文本去重", () => {
    const dupLine = "[00:01.00]A\n[00:01.00]A\n[00:05.00]B";
    const mg = api.buildEntries(dupLine, { mergeSameTime: true, capSeconds: 8, lastDur: 3 });
    eq(mg.entries.length, 2, "合并模式：重复同文本不产生 A\\rA");
    eq(mg.entries[0].text, "A", "文本保持单行");
    const sp = api.buildEntries(dupLine, { mergeSameTime: false, capSeconds: 8, lastDur: 3 });
    eq(sp.entries.length, 2, "分离模式：重复同文本不生成重叠图层");
    eq(sp.entries[0].subIndex, undefined, "去重后不再标记副语");

    // 不同文本不受影响
    const bi = api.buildEntries("[00:01.00]A\n[00:01.00]A译\n[00:05.00]B", { mergeSameTime: true, capSeconds: 8 });
    eq(bi.entries.length, 2, "不同文本的双语合并不受去重影响");
    eq(bi.entries[0].text, "A\rA译", "正常双语合并保留");
});

/* ---------------- SRT 导出格式 ---------------- */
group("SRT 导出格式", () => {
    const built = api.buildEntries(
        "[00:01.067]日文\n[00:01.067]中文\n[00:06.801]第二句",
        { mergeSameTime: true, capSeconds: 8, lastDur: 3 }
    );
    const srt = api.toSRT(built.entries);
    ok(srt.indexOf("00:00:01,067 --> 00:00:06,801") >= 0, "时间格式（逗号毫秒）与出点");
    ok(srt.indexOf("日文\r\n中文") >= 0, "同刻双语合并为一条两行");
    ok(srt.indexOf("2\r\n00:00:06,801 --> 00:00:09,801\r\n第二句") >= 0, "第二块序号与末句时长出点");
    ok(srt.lastIndexOf("\r\n") === srt.length - 2, "文件以换行结尾");
    eq(srt.split("\r\n\r\n").length - 1, 1, "块间以空行分隔");

    eq(api.srtTime(3723.5 * 1000), "01:02:03,500", "srtTime 小时位");
    eq(api.srtTime(0), "00:00:00,000", "srtTime 零值");
    const single = api.toSRT([{ start: 3723.5, end: 3725.0, text: "小时位" }]);
    ok(single.indexOf("01:02:03,500 --> 01:02:05,000") >= 0, "跨小时条目格式");
    eq(api.toSRT([]), "", "空条目导出为空文本");
});

/* ---------------- v1.9.6 回归：回写往返 ---------------- */
group("v1.9.6 回写往返（解析后再创建）", () => {
    // 面板点「解析」会把一团文本整理回一行一句；再点「创建」会重新解析这段文本。
    // 旧版用空格拼接多行文本，双语会被压平，创建出来只剩单语。
    const blob = "[ti:x][00:01.00]Hello[00:01.00]你好[00:05.50]Come[00:05.50]我来";
    const r1 = api.buildEntries(blob, { mergeSameTime: true, capSeconds: 8, lastDur: 3 });
    eq(r1.entries.length, 2, "首次解析：2 句");
    eq(r1.entries[0].text, "Hello\r你好", "首次解析：双语成层");

    const rewritten = api.toLRCBlock(r1.entries);
    eq(rewritten.split("\r").length, 4, "改写后双语各占一行");
    ok(rewritten.indexOf("[00:01.00]Hello") === 0, "回写保留时间戳与原小数位");

    const r2 = api.buildEntries(rewritten, { mergeSameTime: true, capSeconds: 8, lastDur: 3 });
    eq(r2.entries.length, 2, "二次解析：句数不变");
    eq(r2.entries[0].text, "Hello\r你好", "二次解析：双语仍是两层（不被压平）");
    eq(r2.entries[0].start, r1.entries[0].start, "二次解析：入点不变");
    eq(r2.entries[0].end, r1.entries[0].end, "二次解析：出点不变");

    const tri = "[00:01.00]A\n[00:01.00]B\n[00:01.00]C\n[00:04.00]D";
    const t1 = api.buildEntries(tri, { mergeSameTime: true });
    const t2 = api.buildEntries(api.toLRCBlock(t1.entries), { mergeSameTime: true });
    eq(t2.entries.length, 2, "三语往返：句数不变");
    eq(t2.entries[0].text.split("\r").length, 3, "三语往返：仍为三行");

    // 自带出点必须保留，否则 KRC 往返会从 2.5s 变成末句默认 3s
    const krc = api.buildEntries("[00:01.00,2500]出点句\n[00:05.00]下一句", {});
    approx(krc.entries[0].end, 3.5, "KRC 出点 2.5s");
    const krc2 = api.buildEntries(api.toLRCBlock(krc.entries), {});
    approx(krc2.entries[0].end, 3.5, "KRC 往返出点不丢");
    ok(api.toLRCBlock(krc.entries).indexOf("[00:01.00,2500]") === 0, "回写带 [,时长]");

    // 普通 LRC 不写死出点，否则改文本后时间不跟着走
    const plain = api.buildEntries("[00:01.00]A\n[00:05.00]B", {});
    ok(api.toLRCBlock(plain.entries).indexOf(",") < 0, "普通 LRC 回写不带时长");

    const prec = api.buildEntries("[00:01.067]A\n[00:02.5]B", {});
    ok(api.toLRCBlock(prec.entries).indexOf("[00:01.067]") === 0, "回写保留 3 位小数");
});

/* ---------------- v1.9.6 回归：同刻判定 ---------------- */
group("v1.9.6 同刻判定（不再误并快歌）", () => {
    const fast = "[00:01.00]one\n[00:01.40]two\n[00:01.80]three";
    const mg = api.buildEntries(fast, { mergeSameTime: true });
    eq(mg.entries.length, 3, "相隔 0.4s 的三句不被合并");
    eq(mg.entries[0].text, "one", "第一句仍是单行");
    const sp = api.buildEntries(fast, { mergeSameTime: false });
    eq(sp.entries.length, 3, "分离模式也不误配");
    eq(sp.entries[1].subIndex, undefined, "0.4s 后的句子不算副语");

    const krcBi = api.buildEntries("[00:01.00,2000]EN\n[00:01.00,2500]中文\n[00:06.00]x", { mergeSameTime: true });
    eq(krcBi.entries.length, 2, "KRC 双语出点不同仍合并");
    eq(krcBi.entries[0].text, "EN\r中文", "KRC 双语成层");
    approx(krcBi.entries[0].end, 3.5, "合并取较晚出点");

    const srtBi = api.buildEntries(
        "1\n00:00:01,000 --> 00:00:04,000\nEN\n\n2\n00:00:01,000 --> 00:00:05,000\n中文\n",
        { mergeSameTime: true }
    );
    eq(srtBi.entries.length, 1, "SRT 同刻不同出点合并");
    approx(srtBi.entries[0].end, 5.0, "SRT 合并取较晚出点");

    const srtSep = api.buildEntries(
        "1\n00:00:01,000 --> 00:00:03,000\nEN\n\n2\n00:00:01,000 --> 00:00:05,000\n中文\n",
        { mergeSameTime: false }
    );
    eq(srtSep.entries[1].subIndex, 1, "SRT 分离副语标记");
    approx(srtSep.entries[0].end, 5.0, "分离时主句也统一到较晚出点");
    approx(srtSep.entries[1].end, 5.0, "分离时副语出点一致");
});

/* ---------------- v1.9.6 回归：负偏移与 0 时长 ---------------- */
group("v1.9.6 负偏移 / 0 时长", () => {
    // 负 offset = 整体延后（规范：正提前、负延后）
    const neg = api.buildEntries("[offset:-2000]\n[00:01.00]early\n[00:04.00]late", {});
    approx(neg.entries[0].start, 3, "负 offset：整体延后 2s");
    approx(neg.entries[1].start, 6, "负 offset：后续时间同步平移");
    ok(neg.entries[0].end > neg.entries[0].start, "负 offset：出点仍大于入点");

    // 正 offset 很大时会把入点推到 0 之前，必须钳到 0 且不出负时间
    const clamped = api.buildEntries("[offset:5000]\n[00:01.00]early\n[00:04.00]late", {});
    approx(clamped.entries[0].start, 0, "大正 offset：入点钳制到 0");
    eq(clamped.entries.length, 2, "大正 offset：两句不会被当成双语合并");
    ok(clamped.entries[0].end > clamped.entries[0].start, "钳制后出点仍大于入点");

    const zero = api.buildEntries("[00:01.00,0]零时长\n[00:02.00]下一句", {});
    ok(zero.entries[0].end > zero.entries[0].start, "0 时长条目被补出点");
    ok(api.toSRT(zero.entries).indexOf("00:00:01,000 --> 00:00:01,000") < 0, "不导出 0 长字幕");

    eq(api.parseLyrics("[00:01.00,0]A").entries[0].end, null, "0 时长视为无出点");
});

/* ---------------- ExtendScript (ES3) 语法卫生 ---------------- */
/* Node --check 按 ES2015+ 解析，查不出 ES3 保留字与新语法问题；
 * 这类错误只在 AE 里爆发（如“非法使用保留字”），所以在这里做静态扫描。 */
group("ExtendScript (ES3) 语法卫生", () => {
    const RESERVED = ["abstract", "boolean", "byte", "char", "class", "debugger",
        "double", "enum", "export", "extends", "final", "float", "goto", "implements",
        "import", "int", "interface", "long", "native", "package", "private",
        "protected", "public", "short", "static", "super", "synchronized", "throws",
        "transient", "volatile"];
    const memberHits = src.match(new RegExp("\\.\\s*(" + RESERVED.join("|") + ")\\b", "g")) || [];
    eq(memberHits.length, 0, "无保留字成员访问（.xxx）", memberHits);
    const keyHits = src.match(new RegExp("\\b(" + RESERVED.join("|") + ")\\s*:", "g")) || [];
    eq(keyHits.length, 0, "无保留字对象键（xxx:）", keyHits);
    eq((src.match(/=>/g) || []).length, 0, "无箭头函数");
    eq((src.match(/`/g) || []).length, 0, "无模板字符串");
    ok(!/\blet\s/.test(src), "无 let");
    ok(!/\bconst\b/.test(src), "无 const");
    const es5 = src.match(/\.\s*(startsWith|endsWith|includes|trim|forEach|map|filter|reduce|some|every|find|findIndex|padStart|padEnd|assign|keys|values|entries|repeat)\s*\(/g) || [];
    eq(es5.length, 0, "无 ES5+ 数组/字符串/Object 方法", es5);
    ok(!/\bJSON\b/.test(src), "无 JSON（ExtendScript 无可靠内置 JSON）");
    // 数组的 indexOf/filter 等是 ES5，字符串的 indexOf 是 ES3：检查数组变量上的 indexOf 难以静态判断，
    // 这里只标记裸 Array.prototype 方法调用（点号前的字母后跟 .indexOf( 常见于字符串，放行）。
});

/* ---------------- AE 层行为（mock，无需 AE） ---------------- */
group("AE 时间轴行为（mock AE）", () => {
    function makeAE() {
        const layers = [];
        function doc(t) {
            return { text: t, fontSize: 60, applyFill: true, fillColor: [1, 1, 1], applyStroke: false, justification: 0 };
        }
        function layer(td) {
            const L = {
                name: "", startTime: 0, inPoint: 0, outPoint: 0, selected: false,
                keys: [], pos: null, doc: td,
                property(n) {
                    if (n === "ADBE Text Document") {
                        return {
                            get value() { return L.doc; },
                            setValue(v) { L.doc = v; },
                            setValueAtTime(t, v) { L.keys.push({ t: t, text: v.text }); L.doc = v; }
                        };
                    }
                    if (n === "ADBE Position") return { setValue(v) { L.pos = v; } };
                    return null;
                }
            };
            return L;
        }
        const comp = {
            name: "mockComp", frameRate: 30, width: 1920, height: 1080,
            layers: { addText(td) { const L = layer(td); layers.push(L); return L; } }
        };
        const sb = {
            app: {
                project: { activeItem: comp, items: { addComp() { return comp; } } },
                beginUndoGroup() {}, endUndoGroup() {}
            },
            CompItem: function () {}, Panel: function () {},
            Window: function () {
                return {
                    orientation: "", alignChildren: [], spacing: 0, margins: 0,
                    layout: { layout() {}, resize() {} },
                    add() {
                        return {
                            preferredSize: [0, 0], text: "", value: false, helpTip: "", onClick: null,
                            graphics: { newPen() { return {}; }, PenType: { SOLID_COLOR: 0 } },
                            notify() {},
                            add() { return { preferredSize: [0, 0], text: "", value: false }; }
                        };
                    },
                    center() {}, show() {}
                };
            },
            TextDocument: function (t) { return doc(t); },
            ParagraphJustification: { CENTER_JUSTIFY: 0, LEFT_JUSTIFY: 1, RIGHT_JUSTIFY: 2 },
            File: {}, $: { os: "Macintosh OS 10.15" },
            system: { callSystem() {} }, alert() {}, confirm() { return true; }
        };
        sb.__layers = layers;
        return sb;
    }

    function run(text, perLine, extra) {
        const sb = makeAE();
        vm.createContext(sb);
        vm.runInContext(src, sb); // 整个脚本（含 UI 与 AE 层）
        sb.BambooLyric.applyToAE(Object.assign({
            text: text, mergeSameTime: true, lastDur: 3, perLine: perLine,
            size: 60, color: [1, 1, 1], just: 0, x: 960, y: 940, offset: 0,
            useActive: false, fps: 30, compW: 1920, compH: 1080,
            compName: "mockComp", nameFromText: true
        }, extra || {}));
        return sb.__layers;
    }

    const keys = run("[00:01.00]前\n[00:31.00]后", false)[0].keys;
    eq(keys.length, 4, "单层模式：2 句 + 2 个清空帧");
    eq(keys[0].text, "前", "单层模式：第一句");
    approx(keys[1].t, 9, "单层模式：间奏开始清空（出点封顶 8s）");
    eq(keys[1].text, "", "单层模式：清空帧文本为空");
    eq(keys[2].text, "后", "单层模式：第二句");
    eq(keys[3].text, "", "单层模式：末句后清空");

    const tight = run("[00:01.00]A\n[00:05.00]B", false)[0].keys;
    eq(tight.length, 3, "单层模式：无间奏不插多余清空帧（同一时刻不双打点）");

    const srt = "1\n00:00:01,000 --> 00:00:20,000\n长句\n\n2\n00:00:05,000 --> 00:00:06,000\n短句\n\n3\n00:00:07,000 --> 00:00:08,000\n末句";
    const ls = run(srt, true);
    approx(ls[0].outPoint, 5, "每句一层：重叠长句被收短到下一句出现");
    approx(ls[1].inPoint, 5, "每句一层：后一句保留原入点");
    ok(ls.every(L => L.outPoint > L.inPoint), "每句一层：没有 0 长度图层");

group("代码审查修复：双语修剪 / 压帧 / 单层关键帧", () => {
    const srt = [
        "1", "00:00:01,000 --> 00:00:03,000", "Hello", "",
        "2", "00:00:01,000 --> 00:00:06,000", "你好（更长）", "",
        "3", "00:00:04,000 --> 00:00:05,000", "Next"
    ].join("\n");
    const ls = run(srt, true, { mergeSameTime: false });
    approx(ls[0].outPoint, 4, "主句被收到下一句入点");
    approx(ls[1].outPoint, 4, "副语跟随主句一起收短（不遮挡 Next）");
    approx(ls[1].inPoint, ls[0].inPoint, "副语与主句同入点");
    approx(ls[2].inPoint, 4, "下一句不受影响");
    const sh = run("[00:01.00]第一句\n[00:02.00]第二句\n[00:04.00]第三句", true, { offset: -2 });
    ok(sh[0].inPoint !== sh[1].inPoint, "前两句不再落在同一帧");
    ok(sh[1].inPoint > sh[0].inPoint, "顺序保持：第二句在第一句之后");
    ok(sh.every(L => L.outPoint > L.inPoint), "没有 0 长度图层");
    ok(sh[1].inPoint >= sh[0].outPoint - 1e-6, "顺延后前一句已收短，不叠帧");

    const mg = api.buildEntries("[offset:-2000]\n[00:01.00]第一句\n[00:02.00]第二句\n[00:04.00]第三句",
        { mergeSameTime: true });
    eq(mg.entries.length, 3, "负 offset 是延后，不会把两句并成双语");

    const huge = api.buildEntries("[offset:99999]\n[00:01.00]甲\n[00:05.00]乙", { mergeSameTime: true });
    eq(huge.entries.length, 2, "极端 offset 把两句都钳到 0 时也不当作双语合并");
    const srtWrap = "1\n00:00:01,000 --> 00:00:05,000\nA\n\n2\n00:00:02,000 --> 00:00:03,000\nB";
    const L = run(srtWrap, false)[0];
    approx(L.outPoint, 5, "整层出点取最大出点（5s），不是最后一条的 3s");
    var sorted = true;
    for (var i = 1; i < L.keys.length; i++) if (L.keys[i].t < L.keys[i - 1].t) sorted = false;
    ok(sorted, "关键帧按时间递增写入（AE 不接受乱序打点）");
    var five = L.keys.filter(k => Math.abs(k.t - 5) < 1e-6);
    ok(five.length > 0, "5s 处有清空帧，长句按自己的出点结束");

    // 长句包短句：短句结束后长句要重新贴回来，不能空到长句出点
    const wrap = "1\n00:00:01,000 --> 00:00:10,000\n长句\n\n2\n00:00:02,000 --> 00:00:03,000\n短句\n\n" +
        "3\n00:00:04,000 --> 00:00:05,000\n末句";
    const W = run(wrap, false)[0];
    const at3 = W.keys.filter(k => Math.abs(k.t - 3) < 1e-6);
    ok(at3.length > 0 && at3[at3.length - 1].text === "长句", "短句结束后长句重新显示");
});

group("回写往返：hasDur / 显式时长 / 大分钟数", () => {
    const t1 = "[00:01.000]EN\n[00:01.000,5000]中文";
    const first = api.buildEntries(t1, { mergeSameTime: true });
    approx(first.entries[0].end, 6, "合并后出点 6s");
    const second = api.buildEntries(api.toLRCBlock(first.entries), { mergeSameTime: true });
    approx(second.entries[0].end, 6, "往返后出点仍是 6s（hasDur 不再丢失）");

    const sep = api.buildEntries(t1, { mergeSameTime: false });
    approx(sep.entries[0].end, 6, "分离模式：主句无出点时采用副语的显式时长");
    approx(sep.entries[1].end, 6, "分离模式：副语保留显式时长");

    const hh = api.buildEntries("[01:40:00.00]一百分钟", {});
    approx(hh.entries[0].start, 6000, "小时位可解析");
    const hhBack = api.toLRCBlock(hh.entries);
    eq(api.buildEntries(hhBack, {}).entries.length, 1, ">99 分钟回写后仍可解析（不再丢行）");

    const big = api.parseLyrics("[100:30.00]百分钟");
    eq(big.entries.length, 1, "[100:30.00] 被识别为 mm:ss 而不是元信息");
    approx(big.entries[0].start, 6030, "100:30 = 6030s");
});

group("offset 语义与小数位保真", () => {
    // 规范：正 offset = 歌词提前
    approx(api.buildEntries("[offset:1000]\n[00:05.00]X", {}).entries[0].start, 4, "[offset:+1000] 提前到 4s");
    approx(api.buildEntries("[offset:-1000]\n[00:05.00]X", {}).entries[0].start, 6, "[offset:-1000] 延后到 6s");

    const r = api.buildEntries("[offset:500]\n[00:01.00]A", {});
    const back = api.toLRCBlock(r.entries);
    approx(api.buildEntries(back, {}).entries[0].start, r.entries[0].start, "offset 后的毫秒不被源小数位覆盖");
    eq(back, "[00:00.50]A", "回写按实际时间生成小数位");
});

group("格式变体：KRC / SRT 缺空行 / ASS 负时间", () => {
    eq(api.buildEntries("[1000,2000]<0,500,0>Hello <500,500,0>world", {}).entries[0].text,
        "Hello world", "KRC 逐字标签已剥离");

    const srt = api.buildEntries("1\n00:00:01,000 --> 00:00:02,000\n1984\n2\n00:00:03,000 --> 00:00:04,000\n第二句", {});
    eq(srt.entries[0].text, "1984", "缺空行时序号不再并入正文");
    eq(srt.entries.length, 2, "缺空行仍能切成两条");

    const ass = api.parseASS("[Events]\nFormat: Layer, Start, End, Style, Text\n" +
        "Dialogue: 0,-0:00:01.00,0:00:02.00,D,前奏字");
    approx(ass.entries[0].startMs, 0, "ASS 负时间钳到 0（不再变成 +1s）");
    approx(ass.entries[0].endMs, 2000, "ASS 出点不变");

    const midText = api.parseASS("[Events]\nFormat: Layer, Start, End, Text, Style\n" +
        "Dialogue: 0,0:00:01.00,0:00:02.00,你好,默认");
    eq(midText.entries[0].text, "你好", "ASS Text 不在末列时不吞掉后续字段");

    // 从字幕软件里只复制了 Dialogue 行、没有 Format：末字段当正文，别整行丢掉
    const bare = api.parseASS("Dialogue: 0,0:00:01.00,0:00:03.00,你好");
    eq(bare.entries.length, 1, "无 Format 的四段 Dialogue 行可解析");
    eq(bare.entries[0].text, "你好", "无 Format 时末字段作为正文");

    // ASS 矢量绘图 {\p1}...{\p0} 是图形指令，不是字幕
    const draw = api.parseASS("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
        "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0{\\p0}");
    eq(draw.entries.length, 0, "纯矢量绘图行不产生字幕");
    const drawText = api.parseASS("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
        "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\p1}m 0 0{\\p0}正文");
    eq(drawText.entries[0].text, "正文", "矢量绘图后面的文字保留");

    // 反向时间轴（出点早于入点）不能产生 0 长图层
    const reversed = api.buildEntries("1\n00:00:05,000 --> 00:00:03,000\n倒序", {});
    ok(reversed.entries[0].end > reversed.entries[0].start, "反向 SRT 出点被补正");
});

group("多文件导入：多语言对轴（保持各自时间码）", () => {
    // 同一首歌的中英两版：时间码相同 → 合并成双语，不做任何平移
    const en = "[00:01.00]Hello\n[00:05.00]Again";
    const zh = "[00:01.00]你好\n[00:05.00]再来";
    const merged = api.buildEntries(en + "\n" + zh, { mergeSameTime: true });
    eq(merged.entries.length, 2, "同刻两语言合并为 2 句");
    eq(merged.entries[0].text, "Hello\r你好", "第一句双语成层");
    approx(merged.entries[0].start, 1, "时间码未被平移");

    // 两个文件都带同样的 offset 时，烘焙后仍应保持同刻并合并
    const enOffset = "[offset:1000]\n[00:02.00]Hello\n[00:06.00]Again";
    const zhOffset = "[offset:1000]\n[00:02.00]你好\n[00:06.00]再来";
    const bakedEn = api.bakeOffset(enOffset);
    const bakedZh = api.bakeOffset(zhOffset);
    ok(bakedEn.indexOf("offset") < 0 && bakedZh.indexOf("offset") < 0, "烘焙后不再保留 offset 行");
    const paired = api.buildEntries(bakedEn + "\n" + bakedZh, { mergeSameTime: true });
    eq(paired.entries.length, 2, "两侧同 offset 时仍能合并");
    eq(paired.entries[0].text, "Hello\r你好", "双语成层");
    approx(paired.entries[0].start, 1, "offset:1000 使 2.00 提前到 1.00");

    // 没有 offset 的文件原样返回（换行符都不动）
    eq(api.bakeOffset(en), en, "无 offset 的 LRC 原样返回");

    // 混排文件（LRC 带 offset + SRT/ASS 另一种语言）：bakeOffset 也要保留两边的行
    const mixedFile = "[offset:1000]\r\n[00:02.00]Hello\r\n\r\n" +
        "1\r\n00:00:01,000 --> 00:00:03,000\r\n你好";
    const mixedBaked = api.bakeOffset(mixedFile);
    ok(mixedBaked.indexOf("offset") < 0, "混排文件的 offset 也被烘焙");
    const mixedOut = api.buildEntries(mixedBaked, { mergeSameTime: true });
    eq(mixedOut.entries.length, 1, "混排文件烘焙后两种语言都在");
    eq(mixedOut.entries[0].text, "Hello\r你好", "混排文件烘焙后合并成双语");

    // 文件导入前换行被统一成 \r：offset 不在首行时也必须能烘焙
    const crOnly = "[ti:歌名]\r[offset:1000]\r[00:02.00]Hello";
    ok(api.bakeOffset(crOnly).indexOf("offset") < 0, "\\r 换行时 offset 也能烘焙");
    approx(api.buildEntries(api.bakeOffset(crOnly)).entries[0].start, 1, "\\r 换行烘焙后时间正确");
    const crlf = "[ti:歌名]\r\n[offset:1000]\r\n[00:02.00]Hello";
    ok(api.bakeOffset(crlf).indexOf("offset") < 0, "CRLF 换行时 offset 也能烘焙");

    // 两份文件 offset 不同：各自烘焙后仍应对齐在同一首歌的时间码上
    const left = api.bakeOffset("[offset:1000]\n[00:02.00]Hello");
    const right = api.bakeOffset("[00:01.00]你好");
    const aligned = api.buildEntries(left + "\n" + right, { mergeSameTime: true });
    eq(aligned.entries.length, 1, "不同 offset 的两份文件对齐后合并");
    eq(aligned.entries[0].text, "Hello\r你好", "不同 offset 对齐后的双语层");

    // 时间轴重合率用于 UI 提示"可能不是同一首歌"
    ok(api.timeOverlapRatio("[00:01.00]A\n[00:05.00]B", "[00:01.00]甲\n[00:05.00]乙") >= 0.99,
        "同曲时间戳重合率为 1");
    ok(api.timeOverlapRatio("[00:01.00]A\n[00:05.00]B", "[00:11.00]甲\n[00:25.00]乙") < 0.5,
        "异曲时间戳重合率 < 0.5");

    // 同一首歌两份版本差 80ms：既能通过"同一首"判定，也能吸附后合并
    const jitter = "[00:01.080]Hello\n[00:05.080]Again";
    ok(api.timeOverlapRatio(jitter, "[00:01.00]你好\n[00:05.00]再来") >= 0.99,
        "80ms 漂移仍判为同一首歌");
    eq(api.buildEntries(api.alignTimes(jitter, "[00:01.00]你好\n[00:05.00]再来") +
        "\n[00:01.00]你好\n[00:05.00]再来", { mergeSameTime: true }).entries.length, 2,
        "80ms 漂移吸附后合并");

    // 两个站点导出的同曲版本差几十毫秒：多文件导入时吸附后仍能合并
    const drift = api.alignTimes("[00:01.040]Hello\n[00:05.060]Again", "[00:01.00]你好\n[00:05.00]再来");
    const drifted = api.buildEntries(drift + "\n[00:01.00]你好\n[00:05.00]再来", { mergeSameTime: true });
    eq(drifted.entries.length, 2, "几十毫秒漂移吸附后合并成 2 句");
    eq(drifted.entries[0].text, "Hello\r你好", "漂移吸附后第一句成双语");
    approx(drifted.entries[0].start, 1, "吸附到基准文件时间");

    // 偏离太远的句子不吸附（避免把不同歌硬对齐）
    const far = api.alignTimes("[00:20.00]X", "[00:01.00]Y", 50);
    approx(api.buildEntries(far).entries[0].start, 20, "超过容差不吸附");
    eq(api.alignTimes("[00:01.00]A", "[00:01.00]B"), "[00:01.00]A", "已对齐时原样返回");

    // SRT 两个版本差 50ms：吸附后保留原出点，仍能合并成双语
    const srtEn = "1\n00:00:01,050 --> 00:00:03,000\nHello\n\n2\n00:00:05,080 --> 00:00:07,000\nAgain";
    const srtZh = "1\n00:00:01,000 --> 00:00:03,000\n你好\n\n2\n00:00:05,000 --> 00:00:07,000\n再来";
    const srtAligned = api.buildEntries(api.alignTimes(srtEn, srtZh) + "\n" + srtZh, { mergeSameTime: true });
    eq(srtAligned.entries.length, 2, "SRT 漂移吸附后仍为 2 句");
    eq(srtAligned.entries[0].text, "Hello\r你好", "SRT 漂移吸附后成双语");
    approx(srtAligned.entries[0].end, 3, "SRT 吸附后保留原出点");

    // ASS/SAMI 等自带出点的格式，吸附后出点也不能丢
    const assDrift = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
        "Dialogue: 0,0:00:01.08,0:00:03.00,Default,,0,0,0,,你好";
    const assAligned = api.buildEntries(api.alignTimes(assDrift, "[00:01.00]Hello"), {});
    approx(assAligned.entries[0].start, 1, "ASS 吸附后入点对齐");
    approx(assAligned.entries[0].end, 3, "ASS 吸附后出点保留");
});
});

/* ---------------- 汇总 ---------------- */
console.log("\n========================================");
console.log("通过 " + pass + " 项，失败 " + fail + " 项");
process.exit(fail ? 1 : 0);
