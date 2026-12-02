/* =====================================================================
 * e2e_ae.jsx — AE 真机冒烟测试
 * 在 AE 中运行（文件 > 脚本 > 运行脚本文件，选择本文件）：
 *   1. 载入主插件（会顺带弹出「歌词转AE文本」面板）
 *   2. 用内置示例 LRC 新建一个合成并生成文本图层
 *   3. 弹窗报告结果
 * 不触碰你当前打开的任何工程内容；测试合成不满意可直接 Ctrl+Z 撤销。
 * ===================================================================== */
#include "../BambooLyric.jsx"

(function () {
    var sample = [
        "[ti:冒烟测试]",
        "[00:01.00]Hello darkness my old friend",
        "[00:01.00]你好 黑暗 我的老朋友",
        "[00:05.50]I've come to talk with you again",
        "[00:05.50]我又来找你谈谈了",
        "[00:09.00](1000,200,0)逐(1200,200,0)字(1400,200,0)标签",
        "[00:09.00]If you see clean text (no brackets), everything works."
    ].join("\n");

    var o = {
        text: sample,
        mergeSameTime: true,
        lastDur: 3,
        perLine: true,
        size: 60,
        color: [1, 1, 1],
        just: 0,
        x: 960,
        y: 940,
        offset: 0,
        useActive: false,
        fps: 30,
        compW: 1920,
        compH: 1080,
        compName: "歌词转AE_冒烟测试",
        nameFromText: true
    };

    var msg;
    try {
        msg = BambooLyric.applyToAE(o);
    } catch (e) {
        msg = "测试失败：" + e.toString() + "（第 " + e.line + " 行）";
    }

    // 解析层自检：双语合并、逐字标签剥离、[offset:] 语义
    var checks = [];
    var en = BambooLyric.buildEntries("[00:01.00]EN\n[00:01.00]中文", { mergeSameTime: true });
    checks.push("双语合并：" + (en.entries.length === 1 && en.entries[0].text === "EN\r中文" ? "OK" : "FAIL"));
    var yrc = BambooLyric.buildEntries("[1000,2000](1000,200)你(1200,200)好", {});
    checks.push("YRC 标签剥离：" + (yrc.entries[0].text === "你好" ? "OK" : "FAIL"));
    var off = BambooLyric.buildEntries("[offset:1000]\n[00:02.00]X", {});
    checks.push("offset 正数提前：" + (Math.abs(off.entries[0].start - 1) < 1e-6 ? "OK" : "FAIL"));

    alert(String(msg) + "\n\n解析自检：\n" + checks.join("\n") +
          "\n\n（冒烟测试：请检查新合成里的图层与文字样式）");
})();
