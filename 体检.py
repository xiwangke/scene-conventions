# -*- coding: utf-8 -*-
"""场景约定体检：安装门槛 + 静默失效排障 + 分类质量检查。

用法：
    python 体检.py                # 检查当前目录
    python 体检.py D:/workspace   # 检查指定工作区

三层检查：
1. 安装门槛：机制文件在不在（scenes/、状态.md、AGENTS.md、_候选.md）
2. 结构校验：场景四段、级别取值、状态.md 三行格式（按插件 parseStatus 的解析口径）、
   AGENTS.md 协议片段、场景状态文件声明目标
3. 分类质量（v0.5.0 模型分类的输入）：触发段是否为空、触发关键词重叠

全 ✅ 才算装好；⚠ 是警告不阻塞；出现 ❌ 时退出码非 0。
"""
import datetime
import os
import re
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

root = sys.argv[1] if len(sys.argv) > 1 else "."
root = os.path.abspath(root)
ok = True


def report(name, good, detail=""):
    global ok
    if not good:
        ok = False
    line = ("✅ " if good else "❌ ") + name
    if detail:
        line += "：" + detail
    print(line)


def warn(name, detail=""):
    print("⚠ " + name + (("：" + detail) if detail else ""))


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


print(f"工作区：{root}\n")

# ---------- 1. 安装门槛 ----------
scenes = os.path.join(root, "scenes")
status_p = os.path.join(root, "状态.md")
agents_p = os.path.join(root, "AGENTS.md")
cand_p = os.path.join(scenes, "_候选.md")

missing_files = []
for label, path in (("scenes/", scenes), ("状态.md", status_p), ("AGENTS.md", agents_p)):
    if not os.path.exists(path):
        missing_files.append(label)
report("机制文件齐备（scenes/ + 状态.md + AGENTS.md）", not missing_files,
       "缺 " + "、".join(missing_files) if missing_files else "")
if not os.path.exists(cand_p):
    warn("候选清单 _候选.md 不存在", "自动建场景判定「第 2 次出现」要用；首次使用时 AI 会按模板创建")

# ---------- 2a. 场景文件结构 ----------
scene_files = []
if os.path.isdir(scenes):
    scene_files = sorted(
        f for f in os.listdir(scenes)
        if f.endswith(".md") and not f.startswith("_") and f != "README.md"
    )
report("有可判定的场景", len(scene_files) > 0,
       f"{len(scene_files)} 个：{'、'.join(scene_files)}" if scene_files else "没有")

required = ["## 触发", "## 回答方式", "## 材料", "## 边界"]
scene_meta = {}  # 文件名 -> (级别, 触发段文本)
for f in scene_files:
    p = os.path.join(scenes, f)
    text = read(p) or ""
    missing = [seg for seg in required if seg not in text]
    report(f"场景 {f} 四段齐全", not missing,
           "缺 " + "、".join(missing) if missing else "")
    # 触发段：标题必须独占行首，与插件 buildSceneIndex 的口径一致
    tm = re.search(r"(?m)^##\s*触发\s*([\s\S]*?)(?=\n##\s|\Z)", text)
    trigger = tm.group(1).strip() if tm else ""
    if "## 触发" in text and not trigger:
        warn(f"场景 {f} 触发段为空",
             "模型分类靠触发段判断归属；触发为空时该场景只能靠路径与粘性命中")
    lm = re.search(r"(?m)^\s*>\s*级别[:：]\s*(\S+)\s*$", text)
    level = lm.group(1) if lm else "常用"
    if lm and level not in ("常用", "冷门", "休眠"):
        report(f"场景 {f} 级别取值合法", False, f"「{level}」不是 常用/冷门/休眠")
        level = "常用"
    scene_meta[f] = (level, trigger)

if scene_meta:
    levels = [v[0] for v in scene_meta.values()]
    report("场景级别分布", True,
           f"常用 {levels.count('常用')} · 冷门 {levels.count('冷门')} · 休眠 {levels.count('休眠')}")
    if len(scene_files) > 10:
        cold = levels.count("冷门") + levels.count("休眠")
        warn("场景超过 10 个，建议分级",
             f"当前 {len(scene_files)} 个，已分冷门/休眠 {cold} 个")

# ---------- 2b. 触发关键词重叠（v0.5.0 模型分类的输入质量） ----------
def keywords_of(trigger):
    """只取「关键词」行的值拆词；关键词行写错格式就取不到，静默跳过。"""
    toks = set()
    for line in trigger.split("\n"):
        ls = re.sub(r"^\s*[-*]\s+", "", line).strip()
        parts = re.split(r"[：:]", ls, 1)
        if len(parts) < 2 or "关键词" not in parts[0]:
            continue
        for piece in re.split(r"[、，,；;／/\s|+]+", parts[1]):
            t = piece.strip().strip("*`（（）()").lower()
            if len(t) >= 2:
                toks.add(t)
    return toks

names = sorted(scene_meta)
for i in range(len(names)):
    for j in range(i + 1, len(names)):
        a, b = names[i], names[j]
        ka = keywords_of(scene_meta[a][1])
        kb = keywords_of(scene_meta[b][1])
        shared = ka & kb
        if len(shared) >= 2:
            warn(f"场景 {a} 与 {b} 触发关键词重叠",
                 "共享：" + "、".join(sorted(shared)) + "；模型分类可能在这两个场景间摇摆，建议删掉一侧的通用词")

# ---------- 2c. 状态.md 三行结构（插件 parseStatus 的口径） ----------
stext = read(status_p)
if stext is None:
    report("状态.md 三行结构", False, "文件不存在或读不了")
else:
    LIST = r"(?:[-*][ \t]*)?"
    sticky = re.search(r"(?m)^" + LIST + r"当前场景[:：]\s*(\S+)", stext)
    turn = re.search(r"(?m)^" + LIST + r"本轮场景[:：]\s*(\S+)", stext)
    ttime = re.search(r"(?m)^" + LIST + r"本轮时间[:：]\s*(.+)", stext)
    if not sticky:
        report("状态.md 三行结构", False,
               "缺「当前场景」行——插件解析不到场景，徽章与注入会静默失效")
    else:
        detail = f"当前场景={sticky.group(1)}" + (f"，本轮={turn.group(1)}" if turn else "（无本轮，纯粘性模式）")
        report("状态.md 三行结构", True, detail)
        if turn and not ttime:
            warn("本轮场景没有配套的「本轮时间」",
                 "插件会忽略本轮、注入回落粘性场景；徽章仍显示本轮但标「N 天前」")
        if ttime:
            t = ttime.group(1).strip()
            if "后填写" not in t:  # 模板占位符不算错
                try:
                    datetime.datetime.strptime(t.replace(" ", "T")[:16], "%Y-%m-%dT%H:%M")
                except ValueError:
                    warn("本轮时间格式不可解析",
                         f"「{t}」——插件 Date.parse 失败，注入回落粘性（徽章标「N 天前」）；应写成 YYYY-MM-DD HH:MM")
        if "最近切换" not in stext:
            warn("缺「最近切换」表", "AI 处理模糊指代时用它找最近一个有状态文件的场景")

# ---------- 2d. AGENTS.md 协议片段 ----------
atext = read(agents_p)
if atext is None:
    report("AGENTS.md 含协议片段", False, "文件不存在或读不了")
else:
    missing_ag = [seg for seg in ("场景判定协议", "场景状态文件") if seg not in atext]
    report("AGENTS.md 含协议片段", not missing_ag,
           "缺 " + "、".join(missing_ag) if missing_ag else "")

# ---------- 2e. 场景状态文件声明目标 ----------
if os.path.isdir(scenes):
    decl = re.compile(r"(?m)^\s*>\s*状态文件[:：]\s*(\S+)\s*$")
    for f in sorted(os.listdir(scenes)):
        if not f.endswith(".md") or f in ("README.md", "_模板.md"):
            continue
        p = os.path.join(scenes, f)
        text = read(p) or ""
        m = decl.search(text)
        if not m:
            continue
        target = m.group(1)
        if "<" in target:  # 模板占位符
            continue
        full = os.path.join(root, *target.split("/"))
        if os.path.exists(full):
            report(f"场景 {f} 的状态文件 {target} 存在", True)
        else:
            warn(f"场景 {f} 的状态文件 {target} 尚未创建",
                 "切换场景时 AI 会按声明自动创建；纯文件层安装（无插件目录）时可忽略")

print()
print("体检通过 ✅" if ok else "有问题 ❌，按上面逐项修")
sys.exit(0 if ok else 1)
