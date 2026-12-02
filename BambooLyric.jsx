/* =====================================================================
 * BambooLyric · 歌词/字幕转 AE 文本图层 v1.9.7
 * 作者：Tree-people   https://space.bilibili.com/1308214993
 * ---------------------------------------------------------------------
 * 思路：LRC / SRT / VTT / ASS / TTML / SAMI 本身就带时间轴，把带轴的歌词
 *       直接粘贴进本面板，即可一键生成 After Effects 文本图层。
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
 * v1.9.7（代码审查修复）：
 *   - 修复：分离双语副语不跟随主句收短，长翻译盖住下一句
 *   - 修复：负偏移压到 0 秒后多条叠成一帧；[offset:] 改为规范语义（正数提前）
 *   - 修复：单层关键帧长句被短句顶掉；关键帧按时间递增写入，整层出点取最大出点
 *   - 修复：合并双语丢 hasDur / 分离双语丢显式时长（[,时长] 往返不丢）
 *   - 修复：[offset:] 的毫秒被源小数位覆盖；回写按实际时间生成小数位
 *   - 修复：KRC 逐字标签、SRT 缺空行序号、ASS 负时间、ASS Text 非末列
 *   - 修复：前导文本静默丢失（计入诊断）、>99 分钟时间戳整行丢失
 *   - 多文件导入 = 同一首歌的多语言版本：各自烘焙 [offset:] 后保持原时间码对轴
 *   - 任意格式粘贴：新增 YRC/QRC 逐字、(LRC/SRT/ASS 混排)、TTML(Apple Music)、
 *     SAMI(Windows Media)、SRT 整段无换行；SRT/VTT 清理 HTML 实体与样式标签
 *
 * v1.9.6（Windows / macOS 双平台）：
 *   - 修复：点「解析」再点「创建」会把双语压成单语（回写改为逐行带时间戳）
 *   - 修复：自带出点（KRC/LRCX）在回写后被丢弃，往返出点会变
 *   - 修复：单层关键帧模式在句末不清空，间奏处上一句一直挂着
 *   - 修复：同刻不同出点的双语（KRC 2.0s vs 2.5s）不合并，两个图层叠在一起
 *   - 修复：0.5s 容差误把快歌里相隔 0.3~0.4s 的连续两句并成双语
 *   - 修复：负 offset / 0 时长可能产生 0 长或越界到负时间的条目与字幕
 *   - mac：导入文件按 UTF-8 → GBK → Big5 → 系统编码依次回退，支持多选合并
 *   - mac：面板加宽、导出对话框不带扩展名时的处理、覆盖确认
 *
 * 安装：把本文件复制到（Windows）
 *   <AE安装目录>\Support Files\Scripts\ScriptUI Panels\
 *   （macOS） /Applications/Adobe After Effects <版本>/Scripts/ScriptUI Panels/
 * 重启 AE，在「窗口」菜单底部打开面板；
 * 也可通过 文件 > 脚本 > 运行脚本文件 直接运行。
 * ===================================================================== */

(function (thisObj) {

    var SCRIPT_TITLE = "BambooLyric v1.9.7";
    var PREF_KEY = "BambooLyricText";

    /* ========== PARSER-BEGIN ========== */
    /* 纯函数解析核心：不依赖 AE 任何对象，可在 Node.js 中独立单元测试。
     * 内部时间一律整数毫秒(ms)；对外(parseLyrics/buildEntries)输出秒(float)。 */

    var DEFAULT_LAST_DUR = 3;  // LRC 末句默认显示时长(秒)
    var DEFAULT_CAP_SEC = 8;   // 无出点句子的默认最长显示时长(秒)
    var MIN_DUR_SEC = 0.05;         // 无出点句子的最短显示时长(秒)
    var MAX_TOKENS_PER_LINE = 20000; // 单行时间令牌上限（防异常输入）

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

    function fracToMs(frac) { // "5"->500 "04"->040 "1234"->123（超过 3 位按毫秒截断）
        if (!frac) return 0;
        return parseInt(padRight3(frac).substring(0, 3), 10);
    }

    function fmtTime(sec) { // 75.5 -> "01:15.50"（预览显示用，厘秒）
        if (isNaN(sec) || sec < 0) sec = 0;
        var cs = Math.round(sec * 100);
        return padLeft2(Math.floor(cs / 6000)) + ":" + padLeft2(Math.floor((cs % 6000) / 100)) + "." + padLeft2(cs % 100);
    }

    function lrcStamp(e) { // 条目 -> "mm:ss.frac"，小数位按源文件原样回写（保精度往返）
        var ms = Math.round(e.start * 1000);
        var frac = e.fracStr;
        // 源小数位只在「与当前毫秒一致」时复用：offset 或面板偏移挪过时间后，源小数位已经过期
        if (frac !== undefined && frac !== null && frac !== "" &&
            fracToMs(frac) !== (ms % 1000 + 1000) % 1000) {
            frac = null;
        }
        if (frac === undefined || frac === null) { // 字幕来源未记录原小数位：按厘秒，0 则省略
            var c = Math.floor((ms % 1000) / 10);
            frac = (c === 0) ? "" : padLeft2(c);
        }
        var mm = Math.floor(ms / 60000);
        // 超过 99 分钟写回 hh:mm:ss，否则再解析时会被当成元信息整行丢掉
        if (mm > 99) {
            return padLeft2(Math.floor(mm / 60)) + ":" + padLeft2(mm % 60) + ":" +
                   padLeft2(Math.floor(ms / 1000) % 60) + (frac ? "." + frac : "");
        }
        return padLeft2(mm) + ":" + padLeft2(Math.floor(ms / 1000) % 60) + (frac ? "." + frac : "");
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

    function cleanLyricText(s, yrcHint) { // 增强型LRC / KRC / YRC 逐字标签剥离 + 空白整理
        s = s.replace(KRC_WORD_STRIP_RE, "");
        s = s.replace(LRC_WORD_STRIP_RE, "");
        // YRC/QRC 的 (起点,时长[,0]) 只在"这行本来就是逐字流"时剥离：
        // 否则会把歌词正文里的括号数字（如 "(1984,2001)"）误删
        if (looksYRC(s, yrcHint)) s = s.replace(YRC_WORD_STRIP_RE, "");
        s = s.replace(/ {2,}/g, " ");
        return trimStr(s);
    }

    /* 判断一行是不是 YRC/QRC 逐字流：标签必须"紧贴正文"（标签后紧跟字符、不是空格）。
     * YRC/QRC 是 "(1000,200)你(1200,200)好" 这种形态；
     * 而 "(1984,2001) 是年份" 这类歌词正文里括号数字后面通常有空格，不能剥。 */
    var YRC_ATTACHED_RE = /\(\d{1,7},\d{1,6}(?:,\d{1,6})?\)(?=[^\s(])/g;

    function looksYRC(s, hint) {
        var t = trimStr(s);
        var all = t.match(YRC_WORD_STRIP_RE), attached = t.match(YRC_ATTACHED_RE);
        if (!all || !attached) return false;
        if (attached.length >= 2) return true;
        // 只有一个标签：要求本行确实带 [毫秒,时长] 头（YRC/QRC 的固定形态），
        // 否则 "(1984,2001)年" 这种中文正文会被误删
        return !!hint && attached.length === all.length;
    }

    /* ---------- 时间令牌 ----------
     * 匹配：[hh:mm:ss.frac] | [mm:ss.frac] | [mm:ss.frac,时长ms] | [毫秒,时长ms]
     * 小数点支持 . , : 三种写法；时长仅对"毫秒,时长"形式必填，其余可选（KRC风格）。 */
    var LRC_TOKEN_RE = new RegExp(
        "\\[(?:" +
        "(\\d{1,3}):(\\d{1,2}):(\\d{1,2})(?:[.,:](\\d{1,3}))?" + // 1=h 2=m 3=s 4=frac
        "|(\\d{1,3}):(\\d{1,2})(?:[.,:](\\d{1,4}))?" +           // 5=m 6=s 7=frac（分钟可到 999）
        "|(\\d{1,10}),(\\d{1,10})" +                              // 8=ms 9=时长ms（LRCX）
        ")(?:,(\\d{1,10}))?" +                                    // 10=时长ms（KRC）
        "\\]", "g");
    var LRC_WORD_RE = /<(\d{1,3}):(\d{1,2})(?:[.,:](\d{1,4}))?>/;
    var LRC_WORD_ANY_RE = /<\d{1,3}:\d{1,2}(?:[.,:]\d{1,4})?>/; // 识别用：增强LRC逐字标签
    var LRC_WORD_STRIP_RE = /<\d{1,3}:\d{1,2}(?:[.,:]\d{1,4})?>/g;
    var KRC_WORD_STRIP_RE = /<\d{1,7}(?:,\d{1,6}){1,2}>/g;   // KRC 逐字：<起点ms,时长ms,0>
    var KRC_WORD_ANY_RE = /<\d{1,7},\d{1,6}(?:,\d{1,6})?>/;  // 识别用
    // YRC/QRC 逐字标签：(起点ms,时长ms[,0])。是否剥离见 looksYRC()
    var YRC_WORD_STRIP_RE = /\(\d{1,7},\d{1,6}(?:,\d{1,6})?\)/g;
    var LRC_META_RE = /^\[[A-Za-z#][^\[\]:]*:.*\]$/; // [ti:..] [ar:..] [length:..]（键须以字母/# 开头，排除 [100:00.00]）
    var LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

    function tokenInfo(m) { // 正则匹配结果 -> { ms, durMs, fracStr, isMsToken }
        if (m[8] !== undefined) { // [毫秒,时长]（LRCX）
            var ms0 = parseInt(m[8], 10);
            return {
                ms: ms0,
                durMs: (m[9] !== undefined) ? parseInt(m[9], 10) : null,
                fracStr: padLeft3(ms0 % 1000),
                isMsToken: true // 毫秒形式：正文里的 (起点,时长) 八成是 YRC/QRC 逐字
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
        return { ms: ms1, durMs: (m[10] !== undefined) ? parseInt(m[10], 10) : null,
                 fracStr: fracStr, isMsToken: false };
    }

    /* ---------- LRC 及一切"时间戳+文本"变体 ---------- */
    function nonNegativeMs(ms) { return ms < 0 ? 0 : ms; } // 负 offset 可能把入点推到 0 之前

    /* 解析单行 LRC：[mm:ss.xx]...(可含多个时间戳)，返回毫秒条目数组（无则 null）。
     * 返回值上带 firstAt：行首时间戳的位置，供诊断判断前面是否有说明文字。 */
    function lrcLineEntries(line) {
        LRC_TOKEN_RE.lastIndex = 0;
        var tokens = [];
        var m, cutOff = false;
        while ((m = LRC_TOKEN_RE.exec(line)) !== null) {
            if (tokens.length >= MAX_TOKENS_PER_LINE) { cutOff = true; break; } // 防异常输入（超出部分会在诊断里报告）
            var info = tokenInfo(m);
            info.at = m.index;
            info.after = LRC_TOKEN_RE.lastIndex;
            tokens.push(info);
        }
        if (!tokens.length) {
            var wm = line.match(LRC_WORD_RE); // 无行首时间但有逐字标签：用第一个逐字时间兜底
            if (wm) {
                var wMs = parseInt(wm[1], 10) * 60000 + parseInt(wm[2], 10) * 1000 + fracToMs(wm[3]);
                // 逐字标签本身可能在本行中间，前面还有整句起始时间（如 KRC 的 [1000,2000]<0,500,0>）
                var wTxt = cleanLyricText(line.replace(LRC_WORD_STRIP_RE, "").replace(KRC_WORD_STRIP_RE, ""), true);
                if (!wTxt || wTxt === "//") return [];
                var one = [{ startMs: wMs, endMs: null, text: wTxt,
                             fracStr: (wm[3] !== undefined ? wm[3] : ""), idx: 0 }];
                one.firstAt = 0;
                return one;
            }
            return null;
        }
        var out = [];
        out.firstAt = tokens[0].at;
        out.truncated = cutOff; // 单行时间戳过多，后面确实还有没切完的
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
                // 本行带 [毫秒,时长] 头（LRCX/YRC/QRC）时，括号里的 (起点,时长) 才是逐字标签
                var spanText = cleanLyricText(tokens[p].span, tokens[p].isMsToken);
            if (spanText === "//") continue; // 网易云等歌词文件的占位行
            var stMs = tokens[p].ms;
            // 0/负时长视为"未给出点"，交给 fillLCREnds 补，避免导出 1.000 --> 1.000 的空字幕
            var enMs = (tokens[p].durMs !== null && tokens[p].durMs > 0) ?
                       stMs + tokens[p].durMs : null;
            out.push({
                startMs: stMs,
                endMs: enMs,
                text: spanText,
                fracStr: tokens[p].fracStr,
                hasDur: enMs !== null, // 源文件自带出点：回写时保留，避免往返丢时长
                idx: out.length
            });
        }
        return out;
    }

    function parseLRC(text) { // 返回 { entries: 毫秒条目, skipped: 无法识别行数 }
        var lines = text.split(/\r\n|\r|\n/);
        var out = [];
        var skipped = 0;
        var fileOffsetMs = 0; // [offset:毫秒] 单独取值，全部行解析完再统一应用（见 buildEntries）
        for (var i = 0; i < lines.length; i++) {
            var line = trimStr(lines[i]);
            if (!line) continue;
            var om = line.match(LRC_OFFSET_RE);
            if (om) {
                fileOffsetMs = parseInt(om[1], 10);
                continue;
            }
            var es = lrcLineEntries(line);
            if (es === null) { // 无时间令牌：元信息 / 其他括号内容 / 纯文本
                if (LRC_META_RE.test(line)) continue; // 元信息行
                if (/\[[^\[\]]+\]/.test(line)) continue; // 其他带括号结构的内容（如 [length:..]）静默跳过
                if (otherFormatLine(line)) continue; // 混排时另一种格式的行不算"无法识别"
                skipped++; // 纯文本且无时间戳（诊断用）
                continue;
            }
            // 行首说明文字（作词：xxx / 前言）按原设计忽略，但要计入诊断，不能静默吞掉
            var lead = trimStr(line.substring(0, es.firstAt));
            if (lead && !LRC_META_RE.test(lead)) skipped++;
            if (es.truncated) { // 超出单行上限：让面板提示，而不是静默少几句
                skipped += 1;
                out.truncated = true;
            }
            for (var q = 0; q < es.length; q++) { es[q].idx = out.length; out.push(es[q]); }
        }
        return { entries: out, skipped: skipped, offsetMs: fileOffsetMs, truncated: !!out.truncated };
    }

    /* ---------- SRT / WebVTT ---------- */
    var TIME_LINE_RE = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
    var TIME_LINE_ALL_RE = new RegExp(TIME_LINE_RE.source, "g"); // 单行一整团时逐个切开

    var HTML_ENTITIES = {
        amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
        hellip: "…", mdash: "—", ndash: "–", middot: "·", ldquo: "“", rdquo: "”",
        lsquo: "‘", rsquo: "’", copy: "©", reg: "®", trade: "™"
    };

    function decodeEntities(s) { // SRT/VTT/ASS 粘贴里常见的 HTML 实体
        return s.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, function (all, body) {
            if (body.charAt(0) === "#") {
                var code = (body.charAt(1) === "x" || body.charAt(1) === "X") ?
                           parseInt(body.substring(2), 16) : parseInt(body.substring(1), 10);
                if (isNaN(code) || code <= 0 || code > 65535) return all;
                return String.fromCharCode(code);
            }
            var v = HTML_ENTITIES[body.toLowerCase()];
            return (v === undefined) ? all : v;
        });
    }

    function hmsToMs(h, m, s, frac) {
        return (h ? parseInt(h, 10) * 3600000 : 0) + parseInt(m, 10) * 60000 +
               parseInt(s, 10) * 1000 + fracToMs(frac);
    }

    /* 单行一团（复制时丢了换行）：按 --> 时间轴切成"序号\n时间\n正文"的多行，
     * 正文归属到本时间轴之后、下一条时间轴之前。 */
    function splitBlobSRT(text) {
        var cuts = [], m;
        TIME_LINE_ALL_RE.lastIndex = 0;
        while ((m = TIME_LINE_ALL_RE.exec(text)) !== null) {
            cuts.push({ start: m.index, end: TIME_LINE_ALL_RE.lastIndex });
        }
        if (cuts.length < 2) {
            // 只有一条时间轴也要把正文从时间行里剥出来
            if (cuts.length === 1) {
                return trimStr(text.substring(0, cuts[0].start)) + "\n" +
                       text.substring(cuts[0].start, cuts[0].end) + "\n" +
                       trimStr(text.substring(cuts[0].end));
            }
            return text;
        }
        var out = [];
        for (var i = 0; i < cuts.length; i++) {
            var bodyEnd = (i + 1 < cuts.length) ? cuts[i + 1].start : text.length;
            var body = trimStr(text.substring(cuts[i].end, bodyEnd));
            // 正文末尾若粘着下一条的序号（"1 Hello 2 00:00:04..."），去掉纯数字尾巴；
            // 最后一条后面没有下一条，结尾的数字属于歌词正文，不能剥
            if (i + 1 < cuts.length) body = body.replace(/\s+\d{1,6}$/, "");
            out.push(text.substring(cuts[i].start, cuts[i].end) + "\n" + body);
        }
        return out.join("\n\n");
    }

    function parseSRT(text) { // 返回 { entries: 毫秒条目, skipped }
        if (text.indexOf("\n") < 0 && text.indexOf("\r") < 0) text = splitBlobSRT(text);
        var lines = text.split(/\r\n|\r|\n/);
        var entries = [];
        var cur = null;
        var skipped = 0;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            // 混排粘贴：LRC / ASS / TTML / SAMI 的行由各自的解析器处理，
            // 不能让它们被当成当前字幕的正文（否则会出现重复或串行）。
            if (otherFormatLine(line)) { cur = null; continue; }
            var m = line.match(TIME_LINE_RE);
            if (m) {
                // 缺空行的 SRT：上一条末尾的纯数字是下一条的序号，别吞进正文
                if (cur && /^\d+$/.test(trimStr(cur.text.substring(cur.text.lastIndexOf("\r") + 1)))) {
                    var cut = cur.text.lastIndexOf("\r");
                    cur.text = (cut < 0) ? "" : cur.text.substring(0, cut);
                }
                cur = {
                    startMs: hmsToMs(m[1], m[2], m[3], m[4]),
                    endMs: hmsToMs(m[5], m[6], m[7], m[8]),
                    text: "",
                    fracStr: padLeft3(hmsToMs(m[1], m[2], m[3], m[4]) % 1000), // 回写保毫秒
                    hasDur: true,
                    idx: entries.length
                };
                entries.push(cur);
                continue;
            }
            if (!cur) continue; // 序号 / WEBVTT头 / NOTE块
            // 常见脏数据：{...} 覆盖标签、<font>/<v>/<c>/<br>、HTML 实体、\N 换行
            var raw = line.replace(/\{[^}]*\}/g, "").replace(/<br\s*\/?>/gi, "\r");
            var t = decodeEntities(raw.replace(/<[^>]*>/g, "")).replace(/\\N|\\n/g, "\r");
            t = trimStr(t);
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

    /* 这一行是否属于另一种格式的语法。SRT 解析器遇到时要立即结束当前字幕块。 */
    function otherFormatLine(line) {
        var t = trimStr(line);
        if (!t) return false;
        if (/^\[\d{1,3}:\d{1,2}(?:[.,:]\d{1,4})?(?:,\d{1,10})?\]/.test(t)) return true; // LRC 时间行
        if (/^\[(?:Script Info|V4\+? Styles|Events|Fonts)\]$/i.test(t)) return true;   // ASS 段落
        if (/^(?:Format|Style|Dialogue|Comment|PlayResX|PlayResY|ScriptType|WrapStyle|ScaledBorderAndShadow)\s*:/i.test(t)) return true;
        if (/^<\?xml/i.test(t) || /^<\/?(?:tt|body|div|head|metadata|p)\b/i.test(t)) return true; // TTML
        if (/^<sync\b/i.test(t) || /^<\/?sami\b/i.test(t)) return true; // SAMI
        return false;
    }

    /* ---------- ASS / SSA ---------- */
    function assTimeToMs(s) {
        var m = trimStr(s).match(/^(-?\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/);
        if (!m) return null;
        // "-0:00:01.00" 的小时位是 -0：按整体符号再取绝对值，否则会被读成 +1s
        var neg = (String(m[1]).charAt(0) === "-");
        var abs = Math.abs(parseInt(m[1], 10)) * 3600000 + parseInt(m[2], 10) * 60000 +
                  parseInt(m[3], 10) * 1000 + fracToMs(m[4]);
        return neg ? -abs : abs;
    }


    function parseASS(text) {
        var lines = text.split(/\r\n|\r|\n/);
        var entries = [];
        var startIdx = 1, endIdx = 2, textIdx = 9; // 默认字段顺序
        var fieldCount = 10; // 最近一个 Format: 的字段数
        var textFixed = false; // Format: 里是否明确写了 Text 字段
        for (var i = 0; i < lines.length; i++) {
            var line = trimStr(lines[i]);
            // 进入新段落先回到默认字段顺序：Styles 的 Format（23 列）不能套到 Events 的
            // Dialogue 行上，否则 Text 会被截断在第一个逗号处。
            if (/^\[[^\]]+\]$/.test(line)) {
                startIdx = 1; endIdx = 2; textIdx = 9; fieldCount = 10;
                textFixed = false;
                continue;
            }
            if (/^format:/i.test(line)) {
                var fields = line.substring(7).split(",");
                fieldCount = fields.length;
                for (var f = 0; f < fields.length; f++) {
                    var fname = trimStr(fields[f]).toLowerCase();
                    if (fname === "start") startIdx = f;
                    else if (fname === "end") endIdx = f;
                    else if (fname === "text") { textIdx = f; textFixed = true; }
                }
                continue;
            }
            if (!/^dialogue:/i.test(line)) continue; // Comment: 等跳过
            var body = line.substring(9);
            var parts = body.split(",");
            if (parts.length <= textIdx) {
                // 没有可用 Format 的短行（"Dialogue: 0,0:01.00,0:03.00,你好"）：
                // 末字段当正文，别整行丢掉
                if (textFixed) continue;
                textIdx = Math.max(3, parts.length - 1);
                if (parts.length <= textIdx) continue;
            }
            // Text 是唯一允许含逗号的字段：从右往左保留"Text 之后"的字段数，
            // 中间全部归 Text。这样 Text 不在末列时也不会把后面的 Style 等字段吞掉。
            var tail = 0;
            for (var tf = 0; tf < fieldCount; tf++) if (tf > textIdx) tail++;
            var cut = Math.max(textIdx + 1, parts.length - tail);
            var txt = parts.slice(textIdx, cut).join(",");
            // 矢量绘图：{\p1}...{\p0} 之间是绘图指令，不是字幕文字
            txt = txt.replace(/\{[^}]*\\p\d+[^}]*\}[\s\S]*?\{[^}]*\\p0[^}]*\}/g, "");
            txt = txt.replace(/\{[^}]*\}/g, "");   // {\fn...} 覆盖标签
            txt = txt.replace(/\\N|\\n/g, "\r");
            txt = txt.replace(/\\h/g, " ");
            txt = trimStr(txt);
            if (!txt) continue;
            var stMs = assTimeToMs(parts[startIdx]);
            var enMs = assTimeToMs(parts[endIdx]);
            if (stMs === null || enMs === null) continue;
            // 负时间（前奏淡入）钳到 0；出点也一起钳，避免 start>end
            stMs = nonNegativeMs(stMs);
            enMs = nonNegativeMs(enMs);
            entries.push({ startMs: stMs, endMs: Math.max(stMs, enMs), text: txt, fracStr: null, idx: entries.length });
        }
        return { entries: entries, skipped: 0 };
    }

    /* ---------- TTML（Apple Music / 部分流媒体导出的歌词） ---------- */
    function ttmlTimeToMs(s) {
        s = trimStr(s);
        if (!s) return null;
        var m = s.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/); // hh:mm:ss.mmm
        if (m) return hmsToMs(m[1], m[2], m[3], m[4]);
        m = s.match(/^(\d{1,3}):(\d{1,2})(?:[.,](\d{1,3}))?$/); // mm:ss.mmm
        if (m) return hmsToMs(null, m[1], m[2], m[3]);
        m = s.match(/^(\d+(?:\.\d+)?)s$/); // 12.5s
        if (m) return Math.round(parseFloat(m[1]) * 1000);
        m = s.match(/^(\d+(?:\.\d+)?)$/); // 纯秒数
        if (m) return Math.round(parseFloat(m[1]) * 1000);
        return null;
    }

    function ttmlAttr(tag, name) {
        var m = tag.match(new RegExp("\\b" + name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", "i"));
        if (!m) return "";
        return (m[2] !== undefined) ? m[2] : m[3];
    }

    function parseTTML(text) {
        var entries = [];
        var re = /<p\b([^>]*)>([\s\S]*?)<\/p\s*>/gi;
        var m;
        while ((m = re.exec(text)) !== null) {
            var begin = ttmlTimeToMs(ttmlAttr(m[1], "begin"));
            var end = ttmlTimeToMs(ttmlAttr(m[1], "end"));
            if (begin === null) continue;
            // 正文：<br/> 转换行，其余标签剥离（<span tts:...> 等）
            var body = m[2].replace(/<br\s*\/?>/gi, "\r");
            body = decodeEntities(body.replace(/<[^>]*>/g, ""));
            body = trimStr(body.replace(/[ \t]*\r[ \t]*/g, "\r"));
            if (!body) continue;
            entries.push({
                startMs: nonNegativeMs(begin),
                endMs: (end === null) ? null : Math.max(nonNegativeMs(begin), nonNegativeMs(end)),
                text: body, fracStr: null, hasDur: end !== null, idx: entries.length
            });
        }
        return { entries: entries, skipped: 0 };
    }

    /* ---------- SAMI / SMI（Windows Media 歌词） ---------- */
    var SAMI_SYNC_RE = /<sync\b[^>]*\bstart\s*=\s*["']?\s*(\d+)[^>]*>/gi;

    function parseSAMI(text) {
        var marks = [], m;
        SAMI_SYNC_RE.lastIndex = 0;
        while ((m = SAMI_SYNC_RE.exec(text)) !== null) marks.push({ at: m.index, end: SAMI_SYNC_RE.lastIndex, ms: parseInt(m[1], 10) });
        var entries = [];
        for (var i = 0; i < marks.length; i++) {
            var chunkEnd = (i + 1 < marks.length) ? marks[i + 1].at : text.length;
            var raw = text.substring(marks[i].end, chunkEnd);
            raw = raw.replace(/<br\s*\/?>/gi, "\r")
                     .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
                     .replace(/<[^>]*>/g, "");
            var t = trimStr(decodeEntities(raw).replace(/[ \t]*\r[ \t]*/g, "\r").replace(/[ \t]{2,}/g, " "));
            if (!t) continue; // 空白 SYNC 只用来结束上一句
            // 出点 = 下一个 SYNC（通常是空白标记），没有就用默认末句时长
            var next = (i + 1 < marks.length) ? marks[i + 1].ms : null;
            var st = nonNegativeMs(marks[i].ms);
            entries.push({
                startMs: st,
                endMs: (next === null) ? null : Math.max(st, nonNegativeMs(next)),
                text: t, fracStr: null, hasDur: next !== null, idx: entries.length
            });
        }
        return { entries: entries, skipped: 0 };
    }

    /* ---------- 汇总 ---------- */
    function detectFormat(text) {
        if (/<sync\b[^>]*\bstart\s*=/i.test(text) && /<sami\b/i.test(text)) return "SAMI";
        if (/<tt\b/i.test(text) && /<p\b[^>]*\bbegin\s*=/i.test(text)) return "TTML";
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

    function toSecEntries(msEntries, fileOffsetMs) { // 毫秒 -> 秒（只在此处做一次除法，保精度）
        var out = [];
        var off = fileOffsetMs || 0; // 按 LRC 规范：正值让歌词提前（时间减 ms）
        for (var i = 0; i < msEntries.length; i++) {
            var e = msEntries[i];
            var rawSt = e.startMs - off;
            // 记录是否被钳到 0：多条同时被钳时不能当作“同刻双语”合并（见 buildEntries）
            var clamped = rawSt < 0;
            var st = nonNegativeMs(rawSt);
            var en = (e.endMs === null) ? null : Math.max(st, nonNegativeMs(e.endMs - off));
            out.push({
                start: st / 1000,
                end: (en === null) ? null : en / 1000,
                text: e.text,
                fracStr: e.fracStr,
                hasDur: !!e.hasDur,
                idx: i
            });
            if (clamped) out[out.length - 1].clamped = true; // 仅内部标记：不参与回写/UI
        }
        return out;
    }

    function parseLyrics(text) {
        var fmt = detectFormat(text);
        // 同一段粘贴里可能混着另一种格式（同一首歌不同语言版本，格式不一致）：
        // 各格式分别解析，按"在文本里首次出现的位置"排序后合并，
        // 这样同刻多语言的行序与粘贴顺序一致；各格式套用自己的 [offset:]。
        var runs = mixedRuns(fmt, text);
        var out = [], skipped = 0, cut = false, i, mainSeen = false;
        for (i = 0; i < runs.length; i++) {
            var r = parseOneFormat(runs[i].fmt, text);
            if (!r) continue;
            if (r.entries.length) appendRun(out, r);
            if (r.truncated) cut = true;
            // 诊断只统计主格式（避免把另一种格式的行重复算成"跳过"）；
            // 主格式不在 runs 里时（罕见）退化为取第一个能解析的格式
            if (runs[i].fmt === fmt) { skipped = r.skipped || 0; mainSeen = true; }
            else if (!mainSeen && i === 0) skipped = r.skipped || 0;
        }
        if (!runs.length) return { format: fmt, entries: [], skipped: 0 };
        return { format: fmt, entries: out, skipped: skipped, truncated: cut };
    }

    function appendRun(out, r) { // 毫秒条目 -> 秒条目，并重新编号保证稳定排序
        var es = toSecEntries(r.entries, r.offsetMs);
        for (var i = 0; i < es.length; i++) {
            // 反向/零长时间轴（SRT 写出 05 --> 03）不可显示：按最短时长补正，避免 0 长图层
            if (es[i].end !== null && es[i].end <= es[i].start) {
                es[i].end = es[i].start + MIN_DUR_SEC;
            }
            es[i].idx = out.length;
            out.push(es[i]);
        }
    }

    function parseOneFormat(fmt, text) {
        if (fmt === "SRT" || fmt === "VTT") return parseSRT(text);
        if (fmt === "ASS") return parseASS(text);
        if (fmt === "TTML") return parseTTML(text);
        if (fmt === "SAMI") return parseSAMI(text);
        if (fmt === "LRC") return parseLRC(text);
        return null;
    }

    /* 主格式 + 文本里出现的其他格式特征，按首次出现位置排序。
     * 只在确实有该格式特征时才追加解析，避免把正文误当另一种格式。 */
    var MIXED_FORMAT_RES = {
        LRC: /(^|[\r\n])[ \t]*\[\d{1,3}:\d{1,2}(?:[.,:]\d{1,4})?(?:,\d{1,10})?\]/,
        ASS: /^[ \t]*Dialogue[ \t]*:/im,
        SRT: /(?:^|[\r\n])[ \t]*(?:\d{1,3}:)?\d{1,2}:\d{2}[,.]\d{1,3}\s*-->/,
        TTML: /<tt\b/i,
        SAMI: /<sync\b[^>]*\bstart\s*=/i
    };

    function mixedRuns(main, text) {
        var order = ["LRC", "SRT", "ASS", "TTML", "SAMI"], runs = [];
        var isVTT = /^\s*WEBVTT/m.test(text);
        for (var i = 0; i < order.length; i++) {
            var fmt = order[i];
            var at = text.search(MIXED_FORMAT_RES[fmt]);
            if (at < 0) continue;
            if (fmt === "SRT" && isVTT) fmt = "VTT";
            runs.push({ fmt: fmt, at: at, rank: i });
        }
        if (!runs.length && main !== "UNKNOWN") runs.push({ fmt: main, at: 0, rank: 99 });
        runs.sort(function (a, b) { return (a.at - b.at) || (a.rank - b.rank); });
        return runs;
    }

    function sortEntries(entries) { // 按开始时间排序；同时刻保持粘贴顺序（稳定排序）
        entries.sort(function (a, b) { return a.start - b.start || a.idx - b.idx; });
        return entries;
    }

    /* 同刻多语言判定：入点必须完全相同（整数毫秒来源，天然相等）。
     * 不再用"差 < 0.5s"的容差——那会把快歌里 0.3~0.4s 的连续两句误并成双语。
     * 出点允许不同：KRC/LRCX 双语时长常见 2.0s/2.5s，翻译字幕也常比原句短，
     * 只要入点一致就视为同一句的多种语言，按组统一出点，不再叠在一起。 */
    function sameStart(prev, e) {
        return !!prev && Math.abs(e.start - prev.start) < 0.0005;
    }

    function asGroupFirst(prev, e) {
        if (!sameStart(prev, e)) return false;
        // 被 offset 钳到 0 的条目只是“前面的部分被截掉”，并不代表同一句的多语言
        if (prev.clamped || e.clamped) return false;
        return e.text !== prev.text; // 同刻同文本视作重复，另行去重
    }

    function mergeSameTime(entries) {
        var out = [], last = null;
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            if (sameStart(last, e) && !(last.clamped || e.clamped)) {
                if (last.text === e.text) continue; // 同刻同文本的重复条目去重
                if (e.fracStr && e.fracStr.length > (last.fracStr || "").length) last.fracStr = e.fracStr;
                last.text += "\r" + e.text;
                if (e.end !== null && (last.end === null || e.end > last.end)) last.end = e.end; // 组取最晚出点
                if (e.hasDur) last.hasDur = true; // 组内任一语言自带出点 → 整组保留，否则回写丢时长
                continue;
            }
            var copy = {};
            for (var ck in e) { if (e.hasOwnProperty(ck)) copy[ck] = e[ck]; }
            out.push(copy);
            last = copy; // 拷贝后再挂行，避免改动调用方传入的原始条目
        }
        return out;
    }

    function pairBilingual(entries) { // 不合并时：同刻多语言配对——时间轴统一（时长一致），
        // 第一句为主句，其后每种语言标 subIndex（创建时在 AE 里自动下移，避免重合）
        var out = [], host = null, groupSeq = 0;
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            if (asGroupFirst(host, e)) {
                if (host.subIndex === undefined) {
                    host.subIndex = 0; // 主句
                    groupSeq = 0;
                    var head = {};
                    for (var hk in host) { if (host.hasOwnProperty(hk)) head[hk] = host[hk]; }
                    out[out.length - 1] = head; // 主句复制后再挂副语标记（不改动调用方数组）
                    host = head;
                }
                // 组统一取最晚出点：主句按"下一句/上限"推算出的出点不应压过副语自带的显式时长
                if (e.end !== null && (host.end === null || e.end > host.end)) host.end = e.end;
                if (e.hasDur) host.hasDur = true;
                var copy = {};
                for (var k in e) { if (e.hasOwnProperty(k)) copy[k] = e[k]; }
                copy.start = host.start;
                copy.end = host.end;
                copy.hasDur = host.hasDur;
                groupSeq++;
                copy.subIndex = groupSeq;
                out.push(copy);
                continue;
            }
            // 同刻同文本的重复条目去重；被 offset 钳到 0 的不同句不算重复
            if (sameStart(host, e) && !(host.clamped || e.clamped)) continue;
            var first = {};
            for (var fk in e) { if (e.hasOwnProperty(fk)) first[fk] = e[fk]; }
            out.push(first);
            host = first;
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
            while (j < entries.length && Math.abs(entries[j].start - e.start) < 0.0005) j++; // 跳过同刻的多语言句
            var next = (j < entries.length) ? entries[j].start : (e.start + lastDur);
            if (next <= e.start) next = e.start + lastDur;
            e.end = Math.max(e.start + MIN_DUR_SEC, Math.min(next, e.start + capSec));
        }
        return entries;
    }

    function buildEntries(rawText, o) {
        o = o || {};
        var res = parseLyrics(rawText);
        if (!res.entries.length) {
            return { format: res.format, entries: [], skipped: res.skipped, truncated: res.truncated };
        }
        var entries = sortEntries(res.entries);
        if (o.mergeSameTime) entries = mergeSameTime(entries);
        else entries = pairBilingual(entries); // 不合并 → 分离双语：独立图层但不重合、时长一致
        entries = fillLCREnds(entries, o.lastDur, o.capSeconds);
        return { format: res.format, entries: entries, skipped: res.skipped, truncated: res.truncated };
    }

    /* ---------- 无损回写 ----------
     * 把解析结果整理成"一行一句"的文本，供面板在整段一团粘贴后回填。
     * 双语层的每一行单独带时间戳（同刻两行），而不是压成一行空格——
     * 否则用户先点「解析」再点「创建」时，读回的是被压平的单语文本。
     * 自带出点（KRC/LRCX）用 [mm:ss.xxx,时长ms] 写回，往返不丢出点。 */
    function linesOfEntry(e) {
        return String(e.text).split("\r");
    }

    function toLRCBlock(entries, lineBreak) {
        var nl = lineBreak || "\r"; // ScriptUI 多行文本框默认用 \r 才换行
        var out = [];
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var ms = Math.round(e.start * 1000);
            var stamp = (e.fracStr === undefined || e.fracStr === null) ?
                        lrcStamp({ start: e.start }) : lrcStamp(e);
            // 只有源文件本来就有出点时，才写 [时间,时长]；普通 LRC 仍由下一句推算，
            // 这样用户改文本/挪时间后出点会跟着走，不会被冻成固定时长。
            var durMs = e.hasDur ? Math.round(e.end * 1000) - ms : null;
            if (durMs !== null && durMs <= 0) durMs = null; // 交错的时间轴，宁可不锁时长
            var tagged = (durMs !== null) ? "[" + stamp + "," + durMs + "]" : "[" + stamp + "]";
            var sub = linesOfEntry(e);
            for (var k = 0; k < sub.length; k++) out.push(tagged + sub[k]);
        }
        return out.join(nl);
    }

    /* 把一个文本里的 [offset:] 烘焙进每行时间码，再输出成无 offset 的等价文本。
     * 多文件合并（多语言对轴）时必须逐个文件烘焙：否则拼接后只有最后一个 offset 生效，
     * 另一种语言会整体错位。时间码本身保持源文件的绝对时间，不做任何额外平移。 */
    function bakeOffset(text) {
        if (!/(^|[\r\n])\s*\[offset:/i.test(text)) return text; // 没有 offset 就原样返回，连换行都不动
        // parseLyrics 会分别处理混排里的 LRC / SRT / ASS，[offset:] 只作用于 LRC 条目
        var r = parseLyrics(text);
        if (!r.entries.length) return text;
        return toLRCBlock(r.entries, "\r");
    }

    // 多文件对轴的吸附容差：不同站点导出的同曲版本常见差几十毫秒
    var ALIGN_TOL_MS = 100;

    /* 多文件只用于「同一首歌的多语言版本」。这里判断两份内容是不是同一首：
     * 同一首歌的多语言，时间戳集合高度重合；不同歌曲即使都从 0 开始，句子时间也基本对不上。
     * 返回重合率（0~1），供 UI 给出提示（不阻止，用户仍可坚持导入）。 */
    function timeOverlapRatio(a, b) {
        var ea = parseLyrics(a).entries, eb = parseLyrics(b).entries;
        if (!ea.length || !eb.length) return 1; // 解析不出东西就不拦
        var used = [], hit = 0, i, j;
        for (i = 0; i < eb.length; i++) used.push(false);
        for (i = 0; i < ea.length; i++) {
            for (j = 0; j < eb.length; j++) {
                // 容差略大于吸附容差：能吸附的差异就不该被当成"不是同一首歌"
                if (!used[j] && Math.abs(ea[i].start - eb[j].start) * 1000 <= ALIGN_TOL_MS * 1.5) {
                    used[j] = true;
                    hit++;
                    break;
                }
            }
        }
        var base = Math.min(ea.length, eb.length);
        return hit / base;
    }

    /* 多文件对轴：同一首歌的两个版本来自不同站点时，时间码常差几十毫秒。
     * 把第二个文件每条时间吸附到第一个文件最近的同刻行（≤tolMs），
     * 这样 exact 同刻判定才能合并成双语——只用于多文件导入，不影响单次粘贴。
     * 返回改写后的 LRC 文本（毫秒精度保留），没有需要吸附的就原样返回。 */
    function alignTimes(text, baseText, tolMs) {
        if (!tolMs) tolMs = ALIGN_TOL_MS;
        var base = parseLyrics(baseText).entries, mine = parseLyrics(text).entries;
        if (!base.length || !mine.length) return text;
        var bs = [], i, j;
        for (i = 0; i < base.length; i++) bs.push(Math.round(base[i].start * 1000));
        bs.sort(function (a, b) { return a - b; });
        var out = [], changed = false;
        for (i = 0; i < mine.length; i++) {
            var e = mine[i];
            var ms = Math.round(e.start * 1000);
            var best = -1, bestD = tolMs + 1, secondD = Infinity;
            for (j = 0; j < bs.length; j++) {
                var d = Math.abs(bs[j] - ms);
                if (d < bestD) { secondD = bestD; bestD = d; best = bs[j]; }
                else if (d < secondD) secondD = d;
                if (bs[j] > ms + tolMs) break; // 已按时间排序，后面只会更远
            }
            // 两条基准都在容差内时视为歧义（快歌连句），不吸附
            var ambiguous = (secondD <= tolMs);
            var snapped = (best >= 0 && bestD <= tolMs && !ambiguous) ? best : ms;
            if (snapped !== ms) changed = true;
            out.push({
                start: snapped / 1000,
                end: e.end,
                text: e.text,
                // 有出点就必须标记 hasDur，否则 toLRCBlock 不写 [,时长]，吸附后出点会丢
                hasDur: !!e.hasDur || e.end !== null,
                fracStr: padLeft3(snapped % 1000) // 保毫秒，回写后仍能 exact 对上
            });
        }
        return changed ? toLRCBlock(out) : text;
    }

    /* ========== PARSER-END ========== */

    /* ==================== AE 辅助 ==================== */

    var SUB_LINE_GAP = 1.35;   // 分离双语：副语行距 = 字号 × 该值
    var NAME_MAX_CHARS = 24;   // 图层名取首行时的截断长度
    var COMP_TAIL_SEC = 2;     // 新建合成：末句之后的余量(秒)
    var NEWLINE = "\r";        // ScriptUI 多行文本框用 \r 才会显示为换行（Win/mac 一致）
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
                    var td2 = null;
                    try { td2 = p.value; } catch (eRead) { td2 = null; }
                    if (!td2 || !styleApplied(td2, o)) { // 读不到属性也算没生效：mac 上个别版本返回 null
                        try {
                            if (!td2) td2 = new TextDocument(it.text);
                            td2.text = it.text;
                            styleTD(td2, o);
                            p.setValue(td2);
                        } catch (eRe) {}
                    }
                }
                var yy = o.y + (it.subIndex ? dy * it.subIndex : 0);
                setLayerPosition(L, o.x, yy);
                L.startTime = it.s;
                L.inPoint = it.s;
                L.outPoint = it.e;
                // 先设 inPoint 再设 outPoint 在部分 AE 版本里会被钳制；统一按当前合成帧率兜底
                if (L.outPoint <= L.inPoint) L.outPoint = L.inPoint + 1 / comp.frameRate;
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
        var made = 0;
        var lastOut = 0; // 整层出点取所有条目最大出点，而不是"最后一条"的出点
        // 关键帧必须按时间递增写入（AE 不接受乱序打点）。先把每条展开成
        // 「入点写文本」+「出点清空」两类事件，排序后统一写。
        var events = [];
        for (var i = 0; i < list.length; i++) {
            events.push({ t: list[i].s, k: 0, text: list[i].text, i: i }); // k=0 文本，k=1 清空
            // 句末清空：否则上一句会一直挂到下一句出现，间奏处不消失。
            // 下一句紧接同一时刻开始时不清空——否则同一时间会有"空/新句"两个关键帧，
            // 谁生效取决于 AE 的求值顺序，可能闪一帧空白。
            // 注意：不能用"下一条出点"判断间奏——SRT 的长句可能包住后面的短句，
            // 那样长句会被短句"顶掉"，所以清空点取本条自己的出点。
            var nextS = (i + 1 < list.length) ? list[i + 1].s : null;
            var hasGap = (nextS === null) || Math.abs(list[i].e - nextS) >= 0.0005;
            if (hasGap && list[i].e > list[i].s) {
                events.push({ t: list[i].e, k: 1, text: "", i: i });
            }
            // 长句仍包着后面的短句时，短句结束后必须把长句重新贴回去，否则屏幕一直空到长句出点
            for (var nx = i + 1; nx < list.length; nx++) {
                if (list[nx].s >= list[i].e) break;
                if (list[nx].e < list[i].e) {
                    events.push({ t: list[nx].e, k: 0, text: list[i].text, i: i });
                }
            }
            if (list[i].e > lastOut) lastOut = list[i].e;
        }
        // 同一时刻先写文本、再写清空（否则清空会盖掉同刻的新句）
        events.sort(function (a, b) { return (a.t - b.t) || (a.k - b.k) || (a.i - b.i); });
        // 同一时刻既有"清空"又有"贴回长句/新句"时，以文本为准（清空会把同刻文本抹掉）
        var keep = [];
        for (var ke = 0; ke < events.length; ke++) {
            if (events[ke].k === 1) {
                var clash = false;
                for (var kc = 0; kc < events.length; kc++) {
                    if (events[kc].k === 0 && events[kc].text &&
                        Math.abs(events[kc].t - events[ke].t) < 0.0005) { clash = true; break; }
                }
                if (clash) continue;
            }
            keep.push(events[ke]);
        }
        for (var ev = 0; ev < keep.length; ev++) {
            try {
                var e2 = keep[ev];
                td.text = e2.text;
                stProp.setValueAtTime(e2.t, td);
                made++;
            } catch (eKey) {
                // 单句关键帧失败不中断整批
            }
        }
        L.outPoint = Math.max(lastOut, list[list.length - 1].s + 1 / comp.frameRate);
        L.inPoint = L.startTime;
        L.selected = true;
        return { made: 1, failed: list.length - made };
    }

    function applyToAE(o, pre) { // pre: 可选的已解析结果（buildEntries 返回值），避免重复解析
        // 单层关键帧模式只有一层文本，双语必须并层；分离双语仅对"每句一层"有意义
        var res = pre || buildEntries(o.text, {
            mergeSameTime: o.perLine ? o.mergeSameTime : true,
            lastDur: o.lastDur, capSeconds: o.capSeconds
        });
        if (!res.entries.length) {
            return "没有解析到任何带时间轴的歌词行。\n" +
                   "支持 LRC / SRT / VTT / ASS / TTML / SAMI，请检查粘贴内容（可点面板上的「示例」对照格式）。";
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
                // 负偏移可能让末句出点早于 0：合成时长必须为正。取"最晚出点"而非"最后一条"，
                // 因为早句的自带时长可能比末句更晚结束。
                var latest = 0;
                for (var q = 0; q < res.entries.length; q++) {
                    var qe = res.entries[q].end;
                    if (qe === null || qe === undefined) continue;
                    if (qe + o.offset > latest) latest = qe + o.offset;
                }
                var total = Math.max(0, latest) + COMP_TAIL_SEC;
                comp = app.project.items.addComp(o.compName, o.compW, o.compH, 1, Math.max(5, total), o.fps);
                try { comp.openInViewer(); } catch (eOpen) {}
            }
            var fps = comp.frameRate;
            var list = [];
            var overlapTrimmed = 0;
            var lastHost = null; // 上一句主句（副语与主句同时段，不参与重叠判定）
            var lastSlot = -1;   // 上一组主句的起始帧（副语不参与，避免同刻双语被误顺延）
            var groupFirst = -1; // 当前组（主句 + 同刻副语）在 list 里的起始下标
            var groupHost = -1;  // 当前组主句下标
            var syncGroup = function () { // 副语跟随主句最终（修剪后）的入点/出点
                if (groupFirst < 0 || groupHost < 0) return;
                var hostItem = list[groupHost];
                for (var g = groupFirst; g < list.length; g++) {
                    if (g === groupHost) continue;
                    list[g].s = hostItem.s;
                    list[g].e = hostItem.e; // 同组共用主句（可能已被修剪）的出点
                    if (list[g].e <= list[g].s) list[g].e = list[g].s + 1 / fps;
                }
                groupFirst = -1;
                groupHost = -1;
            };
            for (var i = 0; i < res.entries.length; i++) {
                var e = res.entries[i];
                var isHost = (e.subIndex === undefined || e.subIndex === 0);
                var s = Math.max(0, snapToFrames(e.start + o.offset, fps));
                var endSec = (e.end === null || e.end === undefined) ? e.start + 1 : e.end; // 兜底：不许出现 NaN
                var en = Math.max(s + 1 / fps, snapToFrames(endSec + o.offset, fps));
                // 负偏移把多条压到同一帧时，后面的条目依次顺延，避免整叠重叠只剩一句。
                // 先顺延再修剪：否则前一句的出点还停在原位置，顺延后仍会叠一帧。
                var slot = Math.max(0, Math.round(s * fps));
                if (isHost && slot <= lastSlot) { // 只顺延主句；副语跟随主句
                    slot = lastSlot + 1;
                    s = slot / fps;
                    en = Math.max(en, s + 1 / fps);
                }
                // 时间重叠的歌词（SRT 长句跨过后续多句）在"每句一层"下会同时显示、
                // 同一位置互相糊住：把前一句收短到后一句出现时，后一句照常显示。
                if (o.perLine && isHost && lastHost && s < lastHost.e - 1 / (fps * 2)) {
                    if (s > lastHost.s) { lastHost.e = s; overlapTrimmed++; }
                    else { // 被完全包含：前一句不动，这一句给一帧，别让它 0 长消失
                        en = s + 1 / fps;
                        overlapTrimmed++;
                    }
                }
                // 上一组到此结束：先让副语跟随主句【修剪后】的出点，再开始本组
                if (isHost) syncGroup();
                var item = { s: s, e: en, text: e.text, subIndex: e.subIndex };
                list.push(item);
                if (isHost) {
                    lastHost = item;
                    lastSlot = slot;
                    groupFirst = list.length - 1;
                    groupHost = list.length - 1;
                } else {
                    if (groupFirst < 0) groupFirst = list.length - 1; // 无主句的孤立副语：自成一组
                }
            }
            syncGroup(); // 收尾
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
            if (res.truncated) done += "\n注意：有一行的时间戳数量超过单行上限，后面的句子未导入，请把该行拆成多行。";
            if (overlapTrimmed) done += "\n（有 " + overlapTrimmed + " 句与上一句时间重叠，已收短到不遮挡）";
            if (r.failed) done += "\n注意：有 " + r.failed + " 句创建失败被跳过。";
            return done;
        } finally {
            app.endUndoGroup();
        }
    }

    function readWithEncoding(f, enc) { // 用指定编码整读一个文件；失败返回 null
        try {
            f.encoding = enc;
            if (!f.open("r")) return null;
            var t = f.read();
            f.close();
            return (t === undefined || t === null) ? null : String(t);
        } catch (e) {
            try { f.close(); } catch (e2) {}
            return null;
        }
    }

    function looksGarbled(t) { // U+FFFD 或成片控制字符，视为编码猜错
        if (!t) return true;
        if (t.indexOf("\uFFFD") >= 0) return true;
        var ctrl = t.match(/[\u0000-\u0008\u000E-\u001F]/g);
        return !!(ctrl && ctrl.length > t.length / 40); // 少量控制字符可能来自歌词时间轴，不算乱码
    }

    function readTextSmart(f) { // 依次尝试 UTF-8 / GBK / Big5 / System：
        // 老 LRC 多为 GBK（Windows 中文站导出）；mac 上 GBK 支持不稳定，故备 Big5 与系统默认，
        // 不能像旧版那样在 mac 上直接宣告"无法读取"。
        var encs = ["UTF8", "GBK", "Big5", "System"];
        var best = null;
        for (var i = 0; i < encs.length; i++) {
            var t = readWithEncoding(f, encs[i]);
            if (t === null) continue;
            if (!looksGarbled(t)) return t;
            if (best === null) best = t;
        }
        return best;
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

        /* 面板宽度：Windows 上 390 刚好；Mac 上 ScriptUI 控件内边距更大、
         * 且「导入文件…」等按钮文字更宽，390 会挤成两三行，故加宽。 */
        var isMac = ($.os.indexOf("Mac") >= 0);
        var PANEL_W = isMac ? 460 : 390;

        /* 输入区 */
        var input = pal.add("edittext", undefined, "", { multiline: true, scrolling: true });
        input.preferredSize = [PANEL_W, 130];
        input.helpTip = "粘贴 LRC / SRT / VTT / ASS / TTML / SAMI 歌词或字幕（记事本里复制即可）";

        var preview = pal.add("statictext", undefined, "支持 LRC / SRT / VTT / ASS / TTML / SAMI，粘贴后点「解析」预览");
        preview.preferredSize = [PANEL_W, 16];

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
        var chkMerge = rMisc.add("checkbox", undefined, "合并双语 (同刻)");
        chkMerge.value = true;
        chkMerge.helpTip = "勾选：同刻(时间戳相同)的多语言并成一个图层多行显示；不勾：每种语言独立图层，翻译自动排在下方（不重合、时长一致），可单独做动画";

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
        btnGo.preferredSize = [PANEL_W, 34];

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
        function isBlob(s) { return s.indexOf("\n") < 0 && s.indexOf("\r") < 0; }

        btnParse.onClick = function () {
            var o = readOpts();
            var raw = input.text;
            var res = buildEntries(raw, { mergeSameTime: o.mergeSameTime, lastDur: o.lastDur, capSeconds: o.capSeconds });
            if (!res.entries.length) {
                preview.text = "⚠ 未识别到时间轴（支持 LRC / SRT / VTT / ASS / TTML / SAMI）";
                return;
            }
            if (isBlob(raw) && res.entries.length > 1) input.text = toLRCBlock(res.entries, NEWLINE);
            preview.text = res.format + " · " + res.entries.length + " 句 · " +
                fmtTime(res.entries[0].start) + " → " + fmtTime(res.entries[res.entries.length - 1].end) +
                (res.skipped ? " · 跳过 " + res.skipped + " 行" : "") +
                (res.truncated ? " · 单行过长，已截断" : "");
        };

        btnSample.onClick = function () { input.text = SAMPLE_LRC.split("\n").join(NEWLINE); };

        btnClear.onClick = function () {
            input.text = "";
            preview.text = "支持 LRC / SRT / VTT / ASS / TTML / SAMI，粘贴后点「解析」预览";
        };

        btnFile.onClick = function () {
            // 多选：mac 上常一次挑整张专辑的字幕；单选时行为不变
            var fs = File.openDialog("选择歌词/字幕文件（可多选）",
                "*.lrc;*.srt;*.vtt;*.ass;*.ssa;*.ttml;*.xml;*.smi;*.sami;*.yrc;*.qrc;*.txt", true);
            if (!fs) return;
            if (!(fs instanceof Array)) fs = [fs];
            var texts = [], failed = [];
            for (var fi = 0; fi < fs.length; fi++) {
                var t = readTextSmart(fs[fi]);
                if (t === null) { failed.push(fs[fi].name); continue; }
                t = t.replace(/\r\n|\r|\n/g, NEWLINE); // ScriptUI 文本框在 Win/mac 都认 \r
                // 多选 = 同一首歌的多语言版本：保持各自时间码，只把各自的 [offset:] 先烘焙掉，
                // 这样拼接后两种语言仍按源文件时间轴对齐，同刻行才好合并成双语。
                t = bakeOffset(t);
                if (texts.length) texts.push(""); // 多文件之间留空行，避免末句与下一文件首句粘连
                texts.push(t);
            }
            if (!texts.length) {
                alert("无法读取所选文件" + (failed.length ? "：" + failed.join("、") : "。"));
                return;
            }
            if (texts.length > 1) {
                // 默认只处理一首歌：多选只应挑同一首的多语言版本。时间戳对不上的话提醒一下。
                var base = null;
                for (var ti = 0; ti < texts.length; ti++) {
                    if (!trimStr(texts[ti])) continue;
                    if (base === null) { base = texts[ti]; continue; }
                    if (timeOverlapRatio(base, texts[ti]) < 0.5) {
                        if (!confirm("这些文件的时间戳对不上，可能不是同一首歌。\n\n" +
                                     "多选只适合同一首歌的不同语言版本（时间码相同才会合并成双语）。\n" +
                                     "如果是不同的歌，建议分开导入。\n\n仍然继续导入吗？")) return;
                        break; // 用户坚持导入就不再逐个追问
                    }
                }
                // 同一首歌不同站点导出的版本可能差几十毫秒：只在多文件导入时吸附到基准文件，
                // 否则 exact 同刻判定会让它们各占一层，看起来像"没合并"。
                if (base !== null) {
                    for (var ai = 0; ai < texts.length; ai++) {
                        if (trimStr(texts[ai]) && texts[ai] !== base) {
                            texts[ai] = alignTimes(texts[ai], base);
                        }
                    }
                }
            }
            input.text = texts.join(NEWLINE);
            btnParse.notify("onClick"); // 顺带解析预览（内容为一团时会自动整理分行）
            if (failed.length) alert("以下文件读取失败已跳过：\n" + failed.join("\n"));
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
                alert("没有解析到可导出的歌词（支持 LRC / SRT / VTT / ASS / TTML / SAMI）。");
                return;
            }
            var f = File.saveDialog("导出 SRT 到…", "*.srt");
            if (!f) return;
            // mac 的保存对话框能不带扩展名；重建时一律用 fsName（.path 在 mac 上是 POSIX 路径）
            if (!/\.srt$/i.test(f.fsName)) f = new File(f.fsName + ".srt");
            if (f.exists) {
                if (!confirm("该文件已存在，是否覆盖？\n" + f.fsName)) return;
            }
            var lines = [];
            for (var i = 0; i < res.entries.length; i++) {
                lines.push({
                    start: Math.max(0, res.entries[i].start + o.offset), // 尊重面板上的时间偏移
                    end: Math.max(0, res.entries[i].end + o.offset),
                    text: res.entries[i].text
                });
            }
            // 截到 0 秒后可能变成 0 长（或反向）条目：给个最短时长，避免 PR 拒收
            for (var li = 0; li < lines.length; li++) {
                if (lines[li].end <= lines[li].start) lines[li].end = lines[li].start + MIN_DUR_SEC;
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
                alert("请先粘贴带时间轴的歌词（LRC / SRT / VTT / ASS / TTML / SAMI），或点「示例」体验。");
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
                input.text = toLRCBlock(res.entries, NEWLINE);
            }
            var msg;
            try {
                msg = applyToAE(o, res);
            } catch (e) {
                msg = "创建失败：" + e.toString() + (e.line ? "（第 " + e.line + " 行）" : "");
            }
            savePrefs();
            // 只在真的创建了东西时才报耗时，避免失败弹窗里出现无意义的"耗时"
            if (msg.indexOf("完成") === 0) alert(msg + "\n耗时：解析 " + parseMs + " ms");
            else alert(msg);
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
        bakeOffset: bakeOffset,
        timeOverlapRatio: timeOverlapRatio,
        alignTimes: alignTimes,
        applyToAE: applyToAE
    };

    buildUI(thisObj);

})(this);
