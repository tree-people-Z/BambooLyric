/* =====================================================================
 * BambooLyric · 歌词/字幕转 AE 文本图层 v1.9.5
 * 作者：Tree-people   https://space.bilibili.com/1308214993
 * ---------------------------------------------------------------------
 * 思路：LRC / SRT / VTT / ASS 本身就带时间轴，把带轴的歌词直接
 *       粘贴进本面板，即可一键生成 After Effects 文本图层。
 *
 * v1.8 解析核心（兼容性/精度升级，整数毫秒架构）：
 *   - 内部一律整数毫秒，只在交给 AE 时换算成秒，精度保持到毫秒
 *   - 通用"时间令牌"分词：时间戳可出现在任意位置（整段粘贴成一团也能切开）
 *   - LRC 变体：小时位 [hh:mm:ss.xx]、逗号小数 [00:01,067]、1-3 位小数
 *   - 自带出点的变体：[mm:ss.xxx,时长ms]（KRC 风格）、[毫秒,时长ms]（LRCX 风格）
 *   - 增强 LRC 逐字标签 <mm:ss.xx>：默认剥离；行首无时间时用第一个逐字标签兜底
 *   - LRC 出点 = min(下一句入点, 入点+出点上限)，间奏不再拖堂
 *   - 回写保真：整理分行时按源文件原小数位回写（3 位仍是 3 位）
 *   - 解析诊断：预览时报告跳过的无法识别行数
 *
 * 安装：把本文件复制到
 *   <AE安装目录>\Support Files\Scripts\ScriptUI Panels\
 * 重启 AE，在「窗口」菜单底部打开面板；
 * 也可通过 文件 > 脚本 > 运行脚本文件 直接运行。
 * ===================================================================== */

(function (thisObj) {

    var SCRIPT_TITLE = "BambooLyric v1.9.5";
    var PREF_KEY = "BambooLyricText";

    /* ========== PARSER-BEGIN ========== */
    /* 纯函数解析核心：不依赖 AE 任何对象，可在 Node.js 中独立单元测试。
     * 内部时间一律整数毫秒(ms)；对外(parseLyrics/buildEntries)输出秒(float)。 */

    var DEFAULT_LAST_DUR = 3;  // LRC 末句默认显示时长(秒)
    var DEFAULT_CAP_SEC = 8;   // 无出点句子的默认最长显示时长(秒)
    var MERGE_TOL_MS = 500;    // 双语合并阈值(毫秒)
    var MIN_DUR_SEC = 0.05;         // 无出点句子的最短显示时长(秒)
    var MAX_TOKENS_PER_LINE = 2000; // 单行时间令牌上限（防异常输入）

    function trimStr(s) {
        return String(s).replace(/^[\s\uFEFF\xA0]+/, "").replace(/[\s\uFEFF\xA0]+$/, "");
    }

    function padRight3(s) { // "5"->"500" "04"->"040"：小数位按右补零理解
        s = String(s);
        while (s.length < 3) s += "0";
        return s;
    }
    function padLeft2(n) { n = String(n); return n.length < 2 ? "0" + n : n; }
    function padLeft3(n) { n = String(n); while (n.length < 3) n = "0" + n; return n; }

    function fracToMs(frac) { return frac ? parseInt(padRight3(frac), 10) : 0; }

    function fmtTime(sec) { // 75.5 -> "01:15.50"（预览显示用，厘秒）
        if (isNaN(sec) || sec < 0) sec = 0;
        var cs = Math.round(sec * 100);
        return padLeft2(Math.floor(cs / 6000)) + ":" + padLeft2(Math.floor((cs % 6000) / 100)) + "." + padLeft2(cs % 100);
    }

    function lrcStamp(e) { // 条目 -> "mm:ss.frac"，小数位按源文件原样回写（保精度往返）
        var ms = Math.round(e.start * 1000);
        var frac = e.fracStr;
        if (frac === undefined || frac === null) { // 字幕来源未记录原小数位：按厘秒，0 则省略
            var c = Math.floor((ms % 1000) / 10);
            frac = (c === 0) ? "" : padLeft2(c);
        }
        return padLeft2(Math.floor(ms / 60000)) + ":" + padLeft2(Math.floor(ms / 1000) % 60) + (frac ? "." + frac : "");
    }

    /* ---------- SRT 导出 ---------- */
    function srtTime(ms) { // 整数毫秒 -> "hh:mm:ss,mmm"（SRT 标准为逗号毫秒）
        if (isNaN(ms) || ms < 0) ms = 0;
        ms = Math.round(ms);
        return padLeft2(Math.floor(ms / 3600000)) + ":" + padLeft2(Math.floor(ms / 60000) % 60) + ":" +
               padLeft2(Math.floor(ms / 1000) % 60) + "," + padLeft3(ms % 1000);
    }

    function toSRT(entries) { // 条目(秒) -> 标准 SRT 文本（CRLF、块间空行、单换行结尾；BOM 由调用方写入）
        var out = [];
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            out.push((i + 1) + "\r\n" +
                     srtTime(e.start * 1000) + " --> " + srtTime(e.end * 1000) + "\r\n" +
                     e.text.split("\r").join("\r\n") + "\r\n");
        }
        return out.join("\r\n"); // 每块自带结尾换行，join 的换行构成块间空行
    }

    function cleanLyricText(s) { // 增强型LRC逐字标签剥离 + 空白整理
        s = s.replace(/<\d{1,3}:\d{1,2}(?:[.,:]\d{1,3})?>/g, "");
        s = s.replace(/ {2,}/g, " ");
        return trimStr(s);
    }

    /* ---------- 时间令牌 ----------
     * 匹配：[hh:mm:ss.frac] | [mm:ss.frac] | [mm:ss.frac,时长ms] | [毫秒,时长ms]
     * 小数点支持 . , : 三种写法；时长仅对"毫秒,时长"形式必填，其余可选（KRC风格）。 */
    var LRC_TOKEN_RE = new RegExp(
        "\\[(?:" +
        "(\\d{1,3}):(\\d{1,2}):(\\d{1,2})(?:[.,:](\\d{1,3}))?" + // 1=h 2=m 3=s 4=frac
        "|(\\d{1,2}):(\\d{1,2})(?:[.,:](\\d{1,3}))?" +           // 5=m 6=s 7=frac
        "|(\\d{1,10}),(\\d{1,10})" +                              // 8=ms 9=时长ms（LRCX）
        ")(?:,(\\d{1,10}))?" +                                    // 10=时长ms（KRC）
        "\\]", "g");
    var LRC_WORD_RE = /<(\d{1,3}):(\d{1,2})(?:[.,:](\d{1,3}))?>/;
    var LRC_WORD_ANY_RE = /<\d{1,3}:\d{1,2}(?:[.,:]\d{1,3})?>/; // 识别用：增强LRC逐字标签
    var LRC_WORD_STRIP_RE = /<\d{1,3}:\d{1,2}(?:[.,:]\d{1,3})?>/g;
    var LRC_META_RE = /^\[[^\[\]:]+:.*\]$/;   // [ti:..] [ar:..] [length:..] 等元信息（键非数字）
    var LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

    function tokenInfo(m) { // 正则匹配结果 -> { ms, durMs, fracStr }
        if (m[8] !== undefined) { // [毫秒,时长]（LRCX）
            var ms0 = parseInt(m[8], 10);
            return {
                ms: ms0,
                durMs: (m[9] !== undefined) ? parseInt(m[9], 10) : null,
                fracStr: padLeft3(ms0 % 1000)
            };
        }
        var ms1, fracStr;
        if (m[1] !== undefined) { // [hh:mm:ss.frac]
            ms1 = parseInt(m[1], 10) * 3600000 + parseInt(m[2], 10) * 60000 +
                  parseInt(m[3], 10) * 1000 + fracToMs(m[4]);
            fracStr = (m[4] !== undefined) ? m[4] : "";
        } else {                  // [mm:ss.frac]
            ms1 = parseInt(m[5], 10) * 60000 + parseInt(m[6], 10) * 1000 + fracToMs(m[7]);
            fracStr = (m[7] !== undefined) ? m[7] : "";
        }
        return { ms: ms1, durMs: (m[10] !== undefined) ? parseInt(m[10], 10) : null, fracStr: fracStr };
    }

    /* ---------- LRC 及一切"时间戳+文本"变体 ---------- */
    function parseLRC(text) { // 返回 { entries: 毫秒条目, skipped: 无法识别行数 }
        var lines = text.split(/\r\n|\r|\n/);
        var out = [];
        var skipped = 0;
        var fileOffsetMs = 0; // [offset:毫秒] 正数 = 整体延后
        for (var i = 0; i < lines.length; i++) {
            var line = trimStr(lines[i]);
            if (!line) continue;
            var om = line.match(LRC_OFFSET_RE);
            if (om) { fileOffsetMs = parseInt(om[1], 10); continue; }

            LRC_TOKEN_RE.lastIndex = 0;
            var tokens = [];
            var m;
            while ((m = LRC_TOKEN_RE.exec(line)) !== null) {
                if (tokens.length > MAX_TOKENS_PER_LINE) break; // 防异常输入
                var info = tokenInfo(m);
                info.at = m.index;
                info.after = LRC_TOKEN_RE.lastIndex;
                tokens.push(info);
            }

            if (!tokens.length) {
                var wm = line.match(LRC_WORD_RE); // 无行首时间但有逐字标签：用第一个逐字时间兜底
                if (wm) {
                    var wMs = parseInt(wm[1], 10) * 60000 + parseInt(wm[2], 10) * 1000 + fracToMs(wm[3]);
                    var wTxt = cleanLyricText(line.replace(LRC_WORD_STRIP_RE, ""));
                    if (wTxt && wTxt !== "//") { // "//" 为网易云等占位行，过滤
                        out.push({ startMs: wMs + fileOffsetMs, endMs: null, text: wTxt,
                                   fracStr: (wm[3] !== undefined ? wm[3] : ""), idx: out.length });
                    }
                    continue;
                }
                if (LRC_META_RE.test(line)) continue; // 元信息行
                if (/\[[^\[\]]+\]/.test(line)) continue; // 其他带括号结构的内容（如 [length:..]）静默跳过
                skipped++; // 纯文本且无时间戳（诊断用）
                continue;
            }

            // 令牌之间的文本归属前一个令牌（时间戳可在任意位置，兼容整段一团）
            for (var t = 0; t < tokens.length; t++) {
                var spanEnd = (t + 1 < tokens.length) ? tokens[t + 1].at : line.length;
                tokens[t].span = trimStr(line.substring(tokens[t].after, spanEnd));
            }
            // 空跨度令牌向后继承最近一个非空跨度（多时间戳共享同一句）
            var nextSpan = null;
            for (var b = tokens.length - 1; b >= 0; b--) {
                if (tokens[b].span !== "") { nextSpan = tokens[b].span; }
                else if (nextSpan !== null) { tokens[b].span = nextSpan; }
            }
            for (var p = 0; p < tokens.length; p++) {
                if (!tokens[p].span) continue; // 纯时间无文本（间奏标记）
                var spanText = cleanLyricText(tokens[p].span);
                if (spanText === "//") continue; // 网易云等歌词文件的占位行
                out.push({
                    startMs: tokens[p].ms + fileOffsetMs,
                    endMs: (tokens[p].durMs !== null) ? tokens[p].ms + fileOffsetMs + tokens[p].durMs : null,
                    text: spanText,
                    fracStr: tokens[p].fracStr,
                    idx: out.length
                });
            }
        }
        return { entries: out, skipped: skipped };
    }

    /* ---------- SRT / WebVTT ---------- */
    var TIME_LINE_RE = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;

    function hmsToMs(h, m, s, frac) {
        return (h ? parseInt(h, 10) * 3600000 : 0) + parseInt(m, 10) * 60000 +
               parseInt(s, 10) * 1000 + fracToMs(frac);
    }

    function parseSRT(text) { // 返回 { entries: 毫秒条目, skipped }
        var lines = text.split(/\r\n|\r|\n/);
        var entries = [];
        var cur = null;
        var skipped = 0;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var m = line.match(TIME_LINE_RE);
            if (m) {
                cur = {
                    startMs: hmsToMs(m[1], m[2], m[3], m[4]),
                    endMs: hmsToMs(m[5], m[6], m[7], m[8]),
                    text: "",
                    fracStr: null,
                    idx: entries.length
                };
                entries.push(cur);
                continue;
            }
            if (!cur) continue; // 序号 / WEBVTT头 / NOTE块
            var t = trimStr(line.replace(/<[^>]*>/g, "")); // VTT 行内标签
            if (t === "") { cur = null; continue; }
            cur.text += (cur.text ? "\r" : "") + t;
        }
        var out = [];
        for (var k = 0; k < entries.length; k++) {
            if (entries[k].text) out.push(entries[k]);
            else skipped++;
        }
        return { entries: out, skipped: skipped };
    }

    /* ---------- ASS / SSA ---------- */
    function assTimeToMs(s) {
        var m = trimStr(s).match(/^(-?\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/);
        if (!m) return null;
        return parseInt(m[1], 10) * 3600000 + parseInt(m[2], 10) * 60000 +
               parseInt(m[3], 10) * 1000 + fracToMs(m[4]);
    }

    function parseASS(text) {
        var lines = text.split(/\r\n|\r|\n/);
        var entries = [];
        var startIdx = 1, endIdx = 2, textIdx = 9; // 默认字段顺序
        for (var i = 0; i < lines.length; i++) {
            var line = trimStr(lines[i]);
            if (/^format:/i.test(line)) {
                var fields = line.substring(7).split(",");
                for (var f = 0; f < fields.length; f++) {
                    var fname = trimStr(fields[f]).toLowerCase();
                    if (fname === "start") startIdx = f;
                    else if (fname === "end") endIdx = f;
                    else if (fname === "text") textIdx = f;
                }
                continue;
            }
            if (!/^dialogue:/i.test(line)) continue; // Comment: 等跳过
            var parts = line.substring(9).split(",");
            if (parts.length <= textIdx) continue;
            var txt = parts.slice(textIdx).join(",");
            txt = txt.replace(/\{[^}]*\}/g, "");   // {\fn...} 覆盖标签
            txt = txt.replace(/\\N|\\n/g, "\r");
            txt = txt.replace(/\\h/g, " ");
            txt = trimStr(txt);
            if (!txt) continue;
            var stMs = assTimeToMs(parts[startIdx]);
            var enMs = assTimeToMs(parts[endIdx]);
            if (stMs === null || enMs === null) continue;
            entries.push({ startMs: stMs, endMs: Math.max(stMs, enMs), text: txt, fracStr: null, idx: entries.length });
        }
        return { entries: entries, skipped: 0 };
    }

    /* ---------- 汇总 ---------- */
    function detectFormat(text) {
        if (TIME_LINE_RE.test(text)) {
            return /^\s*WEBVTT/m.test(text) ? "VTT" : "SRT";
        }
        if (/^\s*Dialogue:/m.test(text) || /^\s*\[Script Info\]/im.test(text)) return "ASS";
        LRC_TOKEN_RE.lastIndex = 0; // 复用完整令牌正则做识别（含小时位/KRC/LRCX 形式）
        var hit = LRC_TOKEN_RE.test(text);
        LRC_TOKEN_RE.lastIndex = 0;
        if (hit || LRC_WORD_ANY_RE.test(text)) return "LRC";
        return "UNKNOWN";
    }

    function toSecEntries(msEntries) { // 毫秒 -> 秒（只在此处做一次除法，保精度）
        var out = [];
        for (var i = 0; i < msEntries.length; i++) {
            var e = msEntries[i];
            out.push({
                start: e.startMs / 1000,
                end: (e.endMs === null) ? null : e.endMs / 1000,
                text: e.text,
                fracStr: e.fracStr,
                idx: i
            });
        }
        return out;
    }

    function parseLyrics(text) {
        var fmt = detectFormat(text);
        var r;
        if (fmt === "SRT" || fmt === "VTT") r = parseSRT(text);
        else if (fmt === "ASS") r = parseASS(text);
        else if (fmt === "LRC") r = parseLRC(text);
        else return { format: fmt, entries: [], skipped: 0 };
        return { format: fmt, entries: toSecEntries(r.entries), skipped: r.skipped };
    }

    function sortEntries(entries) { // 按开始时间排序；同时刻保持粘贴顺序（稳定排序）
        entries.sort(function (a, b) { return a.start - b.start || a.idx - b.idx; });
        return entries;
    }

    function isBilingualPair(prev, e) { // 同刻多语言判定：LRC(无出点)开始差<阈值；带出点者开始+出点完全相同
        if (!prev) return false;
        var isLrcPair = e.end === null && prev.end === null &&
                        Math.abs(e.start - prev.start) * 1000 < MERGE_TOL_MS;
        var isSubPair = prev.end !== null && e.end !== null &&
                        prev.start === e.start && prev.end === e.end;
        return isLrcPair || isSubPair;
    }

    function mergeSameTime(entries) {
        var out = [];
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var prev = out.length ? out[out.length - 1] : null;
            if (isBilingualPair(prev, e)) {
                if (prev.text === e.text) continue; // 同刻同文本的重复条目去重
                if (e.fracStr && e.fracStr.length > (prev.fracStr || "").length) prev.fracStr = e.fracStr;
                prev.text += "\r" + e.text;
                continue;
            }
            out.push(e);
        }
        return out;
    }

    function pairBilingual(entries) { // 不合并时：同刻多语言配对——时间轴统一（时长一致），
        // 第一句为主句，其后每种语言标 subIndex（创建时在 AE 里自动下移，避免重合）
        var out = [];
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var prev = out.length ? out[out.length - 1] : null;
            if (isBilingualPair(prev, e)) {
                if (prev.text === e.text) continue; // 同刻同文本的重复条目去重
                if (prev.subIndex === undefined) prev.subIndex = 0; // 主句
                var copy = {};
                for (var k in e) { if (e.hasOwnProperty(k)) copy[k] = e[k]; }
                copy.start = prev.start;
                copy.end = prev.end;
                copy.subIndex = prev.subIndex + 1;
                out.push(copy);
                continue;
            }
            out.push(e);
        }
        return out;
    }

    function fillLCREnds(entries, lastDur, capSec) { // 无出点者：出点=min(下一个不同入点, 入点+上限)
        if (lastDur === undefined || lastDur === null) lastDur = DEFAULT_LAST_DUR;
        if (capSec === undefined || capSec === null) capSec = DEFAULT_CAP_SEC;
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            if (e.end !== null) continue;
            var j = i + 1;
            while (j < entries.length && entries[j].start <= e.start) j++; // 跳过同刻的多语言句
            var next = (j < entries.length) ? entries[j].start : (e.start + lastDur);
            if (next <= e.start) next = e.start + lastDur;
            e.end = Math.max(e.start + MIN_DUR_SEC, Math.min(next, e.start + capSec));
        }
        return entries;
    }

    function buildEntries(rawText, o) {
        o = o || {};
        var res = parseLyrics(rawText);
        if (!res.entries.length) return { format: res.format, entries: [], skipped: res.skipped };
        var entries = sortEntries(res.entries);
        if (o.mergeSameTime) entries = mergeSameTime(entries);
        else entries = pairBilingual(entries); // 不合并 → 分离双语：独立图层但不重合、时长一致
        entries = fillLCREnds(entries, o.lastDur, o.capSeconds);
        return { format: res.format, entries: entries, skipped: res.skipped };
    }

    /* ========== PARSER-END ========== */

    /* ==================== AE 辅助 ==================== */

    var SUB_LINE_GAP = 1.35;   // 分离双语：副语行距 = 字号 × 该值
    var NAME_MAX_CHARS = 24;   // 图层名取首行时的截断长度
    var COMP_TAIL_SEC = 2;     // 新建合成：末句之后的余量(秒)
    var AUTHOR_NAME = "Tree-people";
    var AUTHOR_URL = "https://space.bilibili.com/1308214993";
    var AUTHOR_COLOR = [0.2, 0.5, 1]; // 署名按钮文字颜色（蓝色，链接感）

    function styleTD(td, o) { // 不指定字体，使用 AE 默认字体；只设字号/颜色/对齐
        try {
            td.fontSize = o.size;
            td.applyFill = true;
            td.fillColor = o.color;
            td.applyStroke = false;
            td.justification = o.just;
        } catch (e2) {}
        return td;
    }

    function styleApplied(td, o) { // 体检：addText(TextDocument) 的样式是否真的生效（部分AE版本只认 text 字段）
        try {
            return Math.round(td.fontSize) === Math.round(o.size) && td.justification === o.just;
        } catch (e) {
            return false; // 读不到就当没生效，走补写
        }
    }

    function snapToFrames(t, fps) {
        return Math.round(t * fps) / fps;
    }

    function firstLineOf(text) {
        var t = String(text).split("\r")[0];
        if (t.length > NAME_MAX_CHARS) t = t.substring(0, NAME_MAX_CHARS) + "…";
        return t;
    }

    function layerName(it, o, i) {
        if (!o.nameFromText) return "歌词 " + ("0" + (i + 1)).slice(-3);
        return firstLineOf(it.text);
    }

    function getSourceTextProp(L) { // 部分AE版本取 Source Text 会返回 null，多路回退
        var p = null;
        try { p = L.property("ADBE Text Document"); } catch (e1) { p = null; }
        if (!p) {
            try {
                var grp = L.property("ADBE Text Properties");
                if (grp) p = grp.property("ADBE Text Document");
            } catch (e2) { p = null; }
        }
        return p;
    }

    function setLayerPosition(L, x, y) {
        var p = null;
        try { p = L.property("ADBE Position"); } catch (e1) { p = null; }
        if (!p) {
            try {
                var grp = L.property("ADBE Transform Group");
                if (grp) p = grp.property("ADBE Position");
            } catch (e2) { p = null; }
        }
        if (p) p.setValue([x, y]);
    }

    function createPerLine(comp, list, o) {
        var made = 0;
        var failed = 0;
        var newLayers = [];
        var dy = Math.round(o.size * SUB_LINE_GAP); // 副语言行距：按字号下移，避免与原句重合
        for (var i = 0; i < list.length; i++) {
            var it = list[i];
            try {
                var td = new TextDocument(it.text);
                styleTD(td, o);
                var L = comp.layers.addText(td); // 带样式直接创建，不再依赖 Source Text 属性
                if (!L) { failed++; continue; }
                var p = getSourceTextProp(L); // 体检式补写：样式已生效则跳过写入（多数版本走此快路径，约省一半逐层开销）
                if (p) {
                    try {
                        var td2 = p.value;
                        if (!styleApplied(td2, o)) {
                            td2.text = it.text;
                            styleTD(td2, o);
                            p.setValue(td2);
                        }
                    } catch (eRe) {}
                }
                var yy = o.y + (it.subIndex ? dy * it.subIndex : 0);
                setLayerPosition(L, o.x, yy);
                L.startTime = it.s;
                L.inPoint = it.s;
                L.outPoint = it.e;
                L.name = layerName(it, o, i);
                newLayers.push(L);
                made++;
            } catch (eLayer) {
                failed++; // 单句失败不中断整批
            }
        }
        // AE 每新建一个图层会顶掉先前图层的选中态，创建完后统一再选，
        // 让全部歌词图层保持选中，方便在时间轴上整体调缩放与位置
        for (var s = 0; s < newLayers.length; s++) {
            try { newLayers[s].selected = true; } catch (eSel) {}
        }
        return { made: made, failed: failed };
    }

    function createKeyframed(comp, list, o) {
        var td0 = new TextDocument(list[0].text);
        styleTD(td0, o);
        var L = comp.layers.addText(td0);
        var stProp = L ? getSourceTextProp(L) : null;
        if (!L || !stProp) {
            throw new Error("无法创建文本图层或定位 Source Text 属性（AE 返回 null）");
        }
        setLayerPosition(L, o.x, o.y);
        L.name = o.nameFromText ? firstLineOf(list[0].text) : "歌词 (单层关键帧)";
        L.startTime = list[0].s;
        // 注意：部分 AE 版本 setValueAtTime 对 new TextDocument() 只认 text、忽略字号等样式，
        // 必须用带样式的文档打点。此处从属性读出一次作为"样式模板"后逐句复用——
        // setValueAtTime 为拷贝语义，模板复用安全；属性读取从 N 次降为 1 次（性能优化）
        var td = null;
        try { td = stProp.value; } catch (eRead) { td = null; }
        if (!td) td = new TextDocument(list[0].text);
        styleTD(td, o); // 模板确保带样式（多套一遍的代价仅此一次）
        for (var i = 0; i < list.length; i++) {
            td.text = list[i].text;
            stProp.setValueAtTime(list[i].s, td);
        }
        L.outPoint = list[list.length - 1].e;
        L.inPoint = L.startTime;
        L.selected = true;
        return { made: 1, failed: 0 };
    }

    function applyToAE(o, pre) { // pre: 可选的已解析结果（buildEntries 返回值），避免重复解析
        // 单层关键帧模式只有一层文本，双语必须并层；分离双语仅对"每句一层"有意义
        var res = pre || buildEntries(o.text, {
            mergeSameTime: o.perLine ? o.mergeSameTime : true,
            lastDur: o.lastDur, capSeconds: o.capSeconds
        });
        if (!res.entries.length) {
            return "没有解析到任何带时间轴的歌词行。\n支持 LRC / SRT / VTT / ASS，请检查粘贴内容（可点面板上的「示例」对照格式）。";
        }
        var comp = null;
        if (o.useActive) { // 目标合成校验放在撤销组之前，避免留下空撤销组
            comp = app.project.activeItem;
            if (!(comp && comp instanceof CompItem)) {
                return "请先在项目面板点选一个合成（或在合成视口内点击），再执行；也可以改用「新建合成」。";
            }
        }
        app.beginUndoGroup("BambooLyric 歌词转文本");
        try {
            if (!comp) {
                var total = res.entries[res.entries.length - 1].end + o.offset + COMP_TAIL_SEC;
                comp = app.project.items.addComp(o.compName, o.compW, o.compH, 1, Math.max(5, total), o.fps);
                try { comp.openInViewer(); } catch (eOpen) {}
            }
            var fps = comp.frameRate;
            var list = [];
            for (var i = 0; i < res.entries.length; i++) {
                var e = res.entries[i];
                var s = Math.max(0, snapToFrames(e.start + o.offset, fps));
                var en = Math.max(s + 1 / fps, snapToFrames(e.end + o.offset, fps));
                list.push({ s: s, e: en, text: e.text, subIndex: e.subIndex });
            }
            var justMap = [
                ParagraphJustification.CENTER_JUSTIFY,
                ParagraphJustification.LEFT_JUSTIFY,
                ParagraphJustification.RIGHT_JUSTIFY
            ];
            var so = {
                size: o.size, color: o.color,
                just: justMap[o.just], nameFromText: o.nameFromText, x: o.x, y: o.y
            };
            var tCreate = new Date().getTime();
            var r = o.perLine ? createPerLine(comp, list, so) : createKeyframed(comp, list, so);
            var createMs = new Date().getTime() - tCreate;
            var done = "完成：" + res.format + " 共 " + res.entries.length + " 句，已在合成「" +
                       comp.name + "」创建 " + r.made + " 个文本图层。";
            done += "\n耗时：创建 " + createMs + " ms（每层约 " + Math.round(createMs / Math.max(1, r.made)) + " ms）";
            if (res.skipped) done += "\n（跳过了 " + res.skipped + " 行无法识别的内容）";
            if (r.failed) done += "\n注意：有 " + r.failed + " 句创建失败被跳过。";
            return done;
        } finally {
            app.endUndoGroup();
        }
    }

    function readTextSmart(f) { // 优先按 UTF-8 读，出现乱码回退 GBK（常见于老LRC）
        try {
            f.encoding = "UTF8";
            if (!f.open("r")) return null;
            var t = f.read();
            f.close();
            if (t.indexOf("\uFFFD") >= 0) {
                try {
                    f.encoding = "GBK";
                    if (f.open("r")) {
                        var t2 = f.read();
                        f.close();
                        if (t2.indexOf("\uFFFD") < 0) t = t2;
                    }
                } catch (e2) {}
            }
            return t;
        } catch (e) {
            try { f.close(); } catch (e2) {}
            return null;
        }
    }

    /* ---------- 首选项 ---------- */
    function savePref(k, v) { try { app.settings.saveSetting(PREF_KEY, k, String(v)); } catch (e) {} }
    function loadPref(k, def) {
        try {
            if (app.settings.haveSetting(PREF_KEY, k)) return app.settings.getSetting(PREF_KEY, k);
        } catch (e) {}
        return def;
    }

    /* ==================== 界面 ==================== */

    var SAMPLE_LRC = [
        "[ti:示例歌词]",
        "[offset:0]",
        "[00:01.000]Hello darkness my old friend",
        "[00:01.000]你好 黑暗 我的老朋友",
        "[00:05.500]I've come to talk with you again",
        "[00:05.500]我又来找你谈谈了",
        "[00:10.000]",
        "[00:12.300]<00:12.300>Because <00:13.000>a <00:14.000>vision <00:15.000>softly creeping",
        "[00:12.300]因为一个幻影缓缓浮现",
        "[00:16.000,2500]这句自带出点（显示2.5秒）"
    ].join("\r"); // 文本框用 \r 换行

    function buildUI(thisObj) {
        var pal = (thisObj instanceof Panel)
            ? thisObj
            : new Window("palette", SCRIPT_TITLE, undefined, { resizeable: true });
        pal.orientation = "column";
        pal.alignChildren = ["fill", "top"];
        pal.spacing = 6;
        pal.margins = 10;

        function row(parent) {
            var g = parent.add("group");
            g.orientation = "row";
            g.spacing = 5;
            g.margins = 0;
            g.alignChildren = ["left", "center"];
            return g;
        }
        function lab(g, s) { var t = g.add("statictext", undefined, s); return t; }
        function fld(g, w, v) {
            var e = g.add("edittext", undefined, v);
            e.preferredSize = [w, 22];
            return e;
        }
        function num(el, def) {
            var v = parseFloat(el.text);
            return isNaN(v) ? def : v;
        }

        /* 输入区 */
        var input = pal.add("edittext", undefined, "", { multiline: true, scrolling: true });
        input.preferredSize = [390, 130];
        input.helpTip = "粘贴 LRC / SRT / VTT / ASS 歌词或字幕";

        var preview = pal.add("statictext", undefined, "支持 LRC / SRT / VTT / ASS，粘贴后点「解析」预览");
        preview.preferredSize = [390, 16];

        var rBtns = row(pal);
        var btnParse = rBtns.add("button", undefined, "解析");
        var btnFile = rBtns.add("button", undefined, "导入文件…");
        var btnSample = rBtns.add("button", undefined, "示例");
        var btnClear = rBtns.add("button", undefined, "清空");
        var btnExport = rBtns.add("button", undefined, "导出SRT…");
        btnExport.helpTip = "把解析结果写成标准 SRT 文件：Premiere 2021+ 直接拖入即得字幕轨。同刻多语言自动合并为单条多行字幕";

        /* 创建方式 */
        var rMode = row(pal);
        lab(rMode, "创建方式");
        var rbPerLine = rMode.add("radiobutton", undefined, "每句一层");
        var rbKey = rMode.add("radiobutton", undefined, "单层关键帧");
        rbPerLine.helpTip = "每句歌词一个文本图层，方便逐句加动画";
        rbKey.helpTip = "整个歌词一个图层，通过 SourceText 关键帧切换，时间线清爽";
        var chkName = rMode.add("checkbox", undefined, "图层名=内容");
        chkName.value = true;

        /* 样式 */
        var rStyle = row(pal);
        lab(rStyle, "字号");
        var sizeField = fld(rStyle, 42, "60");
        lab(rStyle, "对齐");
        var alignDrop = rStyle.add("dropdownlist", undefined, ["居中", "左对齐", "右对齐"]);
        alignDrop.preferredSize = [70, 22];

        /* 位置 / 偏移 */
        var rPos = row(pal);
        lab(rPos, "X");
        var xField = fld(rPos, 52, "960");
        lab(rPos, "Y");
        var yField = fld(rPos, 52, "940");
        var btnCenter = rPos.add("button", undefined, "合成中心");
        lab(rPos, "偏移(秒)");
        var offField = fld(rPos, 46, "0");
        offField.helpTip = "整体平移时间轴：正数延后，负数提前";
        btnCenter.helpTip = "按当前选中合成的尺寸把 X/Y 设为中心";

        /* LRC / 杂项 */
        var rMisc = row(pal);
        lab(rMisc, "末句时长(秒)");
        var lastDurField = fld(rMisc, 42, "3");
        lastDurField.helpTip = "LRC 没有出点：最后一句显示该时长";
        lab(rMisc, "上限(秒)");
        var capField = fld(rMisc, 42, "8");
        capField.helpTip = "无出点的句子最多显示这么久（防止间奏处一句词拖堂很久）";
        var chkMerge = rMisc.add("checkbox", undefined, "合并双语 (差<0.5s)");
        chkMerge.value = true;
        chkMerge.helpTip = "勾选：同刻多语言并成一个图层多行显示；不勾：每种语言独立图层，翻译自动排在下方（不重合、时长一致），可单独做动画";

        /* 目标合成 */
        var rTgt = row(pal);
        lab(rTgt, "目标");
        var rbActive = rTgt.add("radiobutton", undefined, "当前合成");
        var rbNew = rTgt.add("radiobutton", undefined, "新建合成");
        lab(rTgt, "FPS");
        var fpsField = fld(rTgt, 40, "30");
        lab(rTgt, "宽");
        var wField = fld(rTgt, 52, "1920");
        lab(rTgt, "高");
        var hField = fld(rTgt, 52, "1080");

        var btnGo = pal.add("button", undefined, "创建 AE 文本图层");
        btnGo.preferredSize = [390, 34];

        /* 作者 */
        var rAuthor = row(pal);
        rAuthor.alignment = "right";
        rAuthor.add("statictext", undefined, "by");
        var btnAuthor = rAuthor.add("button", undefined, AUTHOR_NAME);
        btnAuthor.preferredSize = [96, 20];
        btnAuthor.helpTip = "点击访问作者 B 站主页";
        try { // 名字显示为蓝色（个别系统主题不生效时自动忽略，不影响点击跳转）
            btnAuthor.graphics.foregroundColor = btnAuthor.graphics.newPen(
                btnAuthor.graphics.PenType.SOLID_COLOR, AUTHOR_COLOR, 1);
        } catch (eCol) {}
        btnAuthor.onClick = function () {
            try {
                if ($.os.indexOf("Windows") >= 0) {
                    system.callSystem("cmd.exe /c start \"\" \"" + AUTHOR_URL + "\"");
                } else {
                    system.callSystem("open \"" + AUTHOR_URL + "\"");
                }
            } catch (eUrl) {
                alert("无法打开浏览器，请手动访问：" + AUTHOR_URL);
            }
        };

        /* ---- 状态 ---- */
        var curColor = [1, 1, 1]; // 文字颜色固定白色

        /* ---- 载入首选项 ---- */
        sizeField.text = loadPref("size", "60");
        xField.text = loadPref("x", "960");
        yField.text = loadPref("y", "940");
        offField.text = loadPref("offset", "0");
        lastDurField.text = loadPref("lastDur", "3");
        capField.text = loadPref("cap", "8");
        fpsField.text = loadPref("fps", "30");
        wField.text = loadPref("w", "1920");
        hField.text = loadPref("h", "1080");
        chkMerge.value = loadPref("merge", "1") === "1";
        chkName.value = loadPref("name", "1") === "1";
        alignDrop.selection = Math.max(0, Math.min(2, parseInt(loadPref("align", "0"), 10) || 0));
        if (loadPref("mode", "perline") === "key") rbKey.value = true; else rbPerLine.value = true;
        if (loadPref("target", "active") === "new") rbNew.value = true; else rbActive.value = true;

        function readOpts() {
            return {
                text: input.text,
                mergeSameTime: chkMerge.value,
                lastDur: Math.max(0.5, num(lastDurField, 3)),
                capSeconds: Math.max(0.5, num(capField, 8)),
                perLine: rbPerLine.value,
                size: Math.max(4, num(sizeField, 60)),
                color: curColor,
                just: alignDrop.selection ? alignDrop.selection.index : 0,
                x: num(xField, 960),
                y: num(yField, 940),
                offset: num(offField, 0),
                useActive: rbActive.value,
                fps: Math.max(1, Math.min(120, num(fpsField, 30))),
                compW: Math.max(16, num(wField, 1920)),
                compH: Math.max(16, num(hField, 1080)),
                compName: "歌词合成",
                nameFromText: chkName.value
            };
        }

        function savePrefs() {
            var o = readOpts();
            savePref("size", o.size);
            savePref("x", o.x); savePref("y", o.y); savePref("offset", o.offset);
            savePref("lastDur", o.lastDur); savePref("cap", o.capSeconds);
            savePref("fps", o.fps);
            savePref("w", o.compW); savePref("h", o.compH);
            savePref("merge", o.mergeSameTime ? "1" : "0");
            savePref("name", o.nameFromText ? "1" : "0");
            savePref("align", o.just);
            savePref("mode", o.perLine ? "perline" : "key");
            savePref("target", o.useActive ? "active" : "new");
        }

        /* ---- 事件 ---- */
        function normalizeEntries(entries) { // 整段一行 → 一行一句（按LRC格式、原小数位回填到文本框）
            var out = [];
            for (var n = 0; n < entries.length; n++) {
                out.push("[" + lrcStamp(entries[n]) + "]" +
                         entries[n].text.split("\r").join(" "));
            }
            return out.join("\r"); // ScriptUI 多行文本框必须用 \r 才显示为换行
        }
        function isBlob(s) { return s.indexOf("\n") < 0 && s.indexOf("\r") < 0; }

        btnParse.onClick = function () {
            var o = readOpts();
            var raw = input.text;
            var res = buildEntries(raw, { mergeSameTime: o.mergeSameTime, lastDur: o.lastDur, capSeconds: o.capSeconds });
            if (!res.entries.length) {
                preview.text = "⚠ 未识别到时间轴（支持 LRC / SRT / VTT / ASS）";
                return;
            }
            if (isBlob(raw) && res.entries.length > 1) input.text = normalizeEntries(res.entries);
            preview.text = res.format + " · " + res.entries.length + " 句 · " +
                fmtTime(res.entries[0].start) + " → " + fmtTime(res.entries[res.entries.length - 1].end) +
                (res.skipped ? " · 跳过 " + res.skipped + " 行" : "");
        };

        btnSample.onClick = function () { input.text = SAMPLE_LRC; };

        btnClear.onClick = function () {
            input.text = "";
            preview.text = "支持 LRC / SRT / VTT / ASS，粘贴后点「解析」预览";
        };

        btnFile.onClick = function () {
            var f = File.openDialog("选择歌词/字幕文件", "*.lrc;*.srt;*.vtt;*.ass;*.ssa;*.txt");
            if (!f) return;
            var t = readTextSmart(f);
            if (t === null) { alert("无法读取该文件。"); return; }
            input.text = t;
            btnParse.notify("onClick"); // 顺带解析预览（内容为一团时会自动整理分行）
        };

        btnExport.onClick = function () {
            var o = readOpts();
            if (!trimStr(o.text)) {
                alert("请先粘贴带时间轴的歌词，或点「示例」体验。");
                return;
            }
            // SRT 输出统一并层：同刻字幕若拆成两条会互相重叠
            var res = buildEntries(o.text, { mergeSameTime: true, lastDur: o.lastDur, capSeconds: o.capSeconds });
            if (!res.entries.length) {
                alert("没有解析到可导出的歌词（支持 LRC / SRT / VTT / ASS）。");
                return;
            }
            var f = File.saveDialog("导出 SRT 到…", "*.srt");
            if (!f) return;
            if (!/\.srt$/i.test(f.fsName)) f = new File(f.fsName + ".srt");
            var lines = [];
            for (var i = 0; i < res.entries.length; i++) {
                lines.push({
                    start: res.entries[i].start + o.offset, // 尊重面板上的时间偏移
                    end: res.entries[i].end + o.offset,
                    text: res.entries[i].text
                });
            }
            var ok = false;
            var errMsg = "";
            try {
                f.encoding = "UTF8";
                if (f.open("w")) {
                    f.write("\uFEFF"); // BOM：兼容老版本 PR/播放器
                    f.write(toSRT(lines));
                    f.close();
                    ok = true;
                } else {
                    errMsg = "无法打开文件进行写入";
                }
            } catch (eWrite) {
                errMsg = eWrite.toString();
                try { f.close(); } catch (eClose) {}
            }
            if (ok) {
                alert("已导出 " + res.entries.length + " 条字幕：\n" + f.fsName +
                      "\n\nPremiere：直接拖入项目即生成字幕轨（2021 及以上版本）。\n同刻多语言已合并为单条多行字幕。");
            } else {
                alert("导出失败：" + errMsg +
                      "\n\n若为权限问题，请在 AE 中开启：\n编辑 > 首选项 > 脚本与表达式 > 允许脚本写入文件和访问网络");
            }
        };

        btnCenter.onClick = function () {
            var comp = app.project.activeItem;
            if (comp && comp instanceof CompItem) {
                xField.text = Math.round(comp.width / 2);
                yField.text = Math.round(comp.height / 2);
            } else {
                alert("请先在项目面板点选一个合成，以便读取其尺寸。");
            }
        };

        btnGo.onClick = function () {
            var o = readOpts();
            if (!trimStr(o.text)) {
                alert("请先粘贴带时间轴的歌词（LRC / SRT / VTT / ASS），或点「示例」体验。");
                return;
            }
            // 只解析一次：整理显示与创建共用同一结果（参数与 applyToAE 完全一致）
            var res;
            var tParse = new Date().getTime();
            try {
                res = buildEntries(o.text, {
                    mergeSameTime: o.perLine ? o.mergeSameTime : true,
                    lastDur: o.lastDur, capSeconds: o.capSeconds
                });
            } catch (eParse) {
                alert("解析失败：" + eParse.toString());
                return;
            }
            var parseMs = new Date().getTime() - tParse;
            if (isBlob(o.text) && res.entries.length > 1) {
                input.text = normalizeEntries(res.entries);
            }
            var msg;
            try {
                msg = applyToAE(o, res);
            } catch (e) {
                msg = "创建失败：" + e.toString() + "（第 " + e.line + " 行）";
            }
            savePrefs();
            alert(msg + "\n耗时：解析 " + parseMs + " ms");
        };

        pal.layout.layout(true);
        pal.layout.resize();
        pal.onResizing = pal.onResize = function () { this.layout.resize(); };
        if (pal instanceof Window) { pal.center(); pal.show(); }
        return pal;
    }

    /* 对外暴露（供 tests/e2e_ae.jsx 等脚本调用） */
    this.BambooLyric = {
        parseLyrics: parseLyrics,
        buildEntries: buildEntries,
        fmtTime: fmtTime,
        lrcStamp: lrcStamp,
        srtTime: srtTime,
        toSRT: toSRT,
        applyToAE: applyToAE
    };

    buildUI(thisObj);

})(this);
