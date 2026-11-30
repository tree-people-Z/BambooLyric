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
    m[1] + "\n;this.__api = { trimStr, detectFormat, parseLyrics, parseLRC, parseSRT, parseASS, sortEntries, mergeSameTime, pairBilingual, fillLCREnds, buildEntries, fmtTime, lrcStamp, srtTime, toSRT, toLRCBlock };",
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

    approx(res.entries[0].start, 1.5, "offset:+500 生效（1.00 + 0.5s）");
    eq(res.entries[0].text, "Hello darkness my old friend", "第一句文本");
    eq(res.entries[1].text, "你好 黑暗 我的老朋友", "第二句文本");
    approx(res.entries[2].start, 6.0, "第三句 5.50 + 0.5");

    const rep = res.entries.filter(e => e.text === "重复段");
    eq(rep.length, 2, "多时间戳 [00:30.20][01:00.00] 拆成两条");
    approx(rep[0].start, 30.7, "重复段 #1 时间");
    approx(rep[1].start, 60.5, "重复段 #2 时间");

    const because = res.entries.filter(e => e.text.indexOf("Because") >= 0);
    eq(because.length, 1, "增强型逐字行");
    eq(because[0].text, "Because a vision softly creeping", "逐字 <mm:ss.xx> 标签已剥离、多余空格折叠");
    ok(!res.entries.some(e => e.text === ""), "空时间戳行 [00:10.00] 被跳过");

    ok(res.entries.every(e => e.end === null), "LRC 原始解析无出点");
});

group("LRC 出点补全 + 双语合并", () => {
    const res = api.buildEntries(LRC1, { mergeSameTime: true, lastDur: 3 });
    eq(res.entries.length, 5, "双语对合并后剩 5 句");
    eq(res.entries[0].text.split("\r").length, 2, "第一句为双语两层文本");
    ok(res.entries[0].text.indexOf("你好 黑暗") >= 0, "合并文本包含翻译");
    const starts = res.entries.map(e => e.start);
    const ends = res.entries.map(e => e.end);
    approx(starts[0], 1.5, "排序后首句开始 1.5");
    approx(ends[0], 6.0, "LRC 出点 = 下一句入点");
    approx(ends[1], 12.8, "出点顺延");
    approx(ends[4], 63.5, "最后一句出点 = 入点 + 末句时长 3s");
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
    const neg = api.buildEntries("[offset:-2000]\n[00:01.00]early\n[00:04.00]late", {});
    approx(neg.entries[0].start, 0, "负 offset：入点钳制到 0");
    approx(neg.entries[1].start, 2, "负 offset：后续时间正常平移");
    ok(neg.entries[0].end > neg.entries[0].start, "负 offset：出点仍大于入点");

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

    function run(text, perLine) {
        const sb = makeAE();
        vm.createContext(sb);
        vm.runInContext(src, sb); // 整个脚本（含 UI 与 AE 层）
        sb.BambooLyric.applyToAE({
            text: text, mergeSameTime: true, lastDur: 3, perLine: perLine,
            size: 60, color: [1, 1, 1], just: 0, x: 960, y: 940, offset: 0,
            useActive: false, fps: 30, compW: 1920, compH: 1080,
            compName: "mockComp", nameFromText: true
        });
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
});

/* ---------------- 汇总 ---------------- */
console.log("\n========================================");
console.log("通过 " + pass + " 项，失败 " + fail + " 项");
process.exit(fail ? 1 : 0);
