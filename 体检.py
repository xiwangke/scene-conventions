# -*- coding: utf-8 -*-
"""场景约定体检（v0.9 会话锁模型）：安装门槛 + 结构校验 + 分类质量 + 文件预算。

用法：
    python 体检.py                # 检查当前目录
    python 体检.py D:/workspace   # 检查指定工作区

检查项：
1. 安装门槛：scenes/、AGENTS.md、_候选.md（根 状态.md 已废弃，不再检查）
2. 结构校验：场景四段、级别取值、AGENTS.md 协议片段、场景状态文件声明目标
3. 分类质量：触发段是否为空、触发关键词重叠
4. 文件预算（v0.9）：场景文件 ≤4096 字符、状态文件骨架 ≤10240 字符；
   超限 → ❌ 并写 scenes/_待压缩.md 压缩工单（一行一个文件），全达标则删除工单。
   「会话/」目录缺失仅警告（插件首次注入时创建）。
   超限处理走压缩闭环（只挪不消失），不做截断。

全 ✅ 才算装好；⚠ 是警告不阻塞；出现 ❌ 时退出码非 0。
"""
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

SCENE_BUDGET = 4096
STATE_BUDGET = 10240
TICKET_FILE = "_待压缩.md"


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
agents_p = os.path.join(root, "AGENTS.md")
cand_p = os.path.join(scenes, "_候选.md")
session_dir = os.path.join(root, "会话")

missing_files = []
for label, path in (("scenes/", scenes), ("AGENTS.md", agents_p)):
    if not os.path.exists(path):
        missing_files.append(label)
report("机制文件齐备（scenes/ + AGENTS.md）", not missing_files,
       "缺 " + "、".join(missing_files) if missing_files else "")
if not os.path.exists(cand_p):
    warn("候选清单 _候选.md 不存在", "自动建场景判定「第 2 次出现」要用；首次使用时 AI 会按模板创建")
if not os.path.isdir(session_dir):
    warn("会话锁目录 会话/ 不存在", "插件首次注入时会创建；模型首条判定后把会话文件写在这里")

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
scene_meta = {}
for f in scene_files:
    p = os.path.join(scenes, f)
    text = read(p) or ""
    missing = [seg for seg in required if seg not in text]
    report(f"场景 {f} 四段齐全", not missing,
           "缺 " + "、".join(missing) if missing else "")
    tm = re.search(r"(?m)^##\s*触发\s*([\s\S]*?)(?=\n##\s|\Z)", text)
    trigger = tm.group(1).strip() if tm else ""
    if "## 触发" in text and not trigger:
        warn(f"场景 {f} 触发段为空",
             "模型分类靠触发段判断归属；触发为空时该场景只能靠路径信号命中")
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

# ---------- 2b. 触发关键词重叠 ----------
def keywords_of(trigger):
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

# ---------- 2c. AGENTS.md 协议片段 ----------
atext = read(agents_p)
if atext is None:
    report("AGENTS.md 含协议片段", False, "文件不存在或读不了")
else:
    missing_ag = [seg for seg in ("场景判定协议", "场景状态文件") if seg not in atext]
    report("AGENTS.md 含协议片段", not missing_ag,
           "缺 " + "、".join(missing_ag) if missing_ag else "")

# ---------- 2d. 场景状态文件声明目标 ----------
decl = re.compile(r"(?m)^\s*>\s*状态文件[:：]\s*(\S+)\s*$")
state_targets = []  # (场景文件名, 相对路径)
if os.path.isdir(scenes):
    for f in sorted(os.listdir(scenes)):
        if not f.endswith(".md") or f in ("README.md", "_模板.md"):
            continue
        p = os.path.join(scenes, f)
        text = read(p) or ""
        m = decl.search(text)
        if not m:
            continue
        target = m.group(1)
        if "<" in target:
            continue
        full = os.path.join(root, *target.split("/"))
        if os.path.exists(full):
            report(f"场景 {f} 的状态文件 {target} 存在", True)
            state_targets.append((f, target))
        else:
            warn(f"场景 {f} 的状态文件 {target} 尚未创建",
                 "切换场景时 AI 会按声明自动创建；纯文件层安装（无插件目录）时可忽略")

# ---------- 3. 文件预算（v0.9） ----------
over_lines = []
for f in scene_files:
    p = os.path.join(scenes, f)
    text = read(p)
    if text is None:
        continue
    n = len(text)
    if n > SCENE_BUDGET:
        over_lines.append(
            f"scenes/{f} 超限 {n - SCENE_BUDGET} 字符 → 建议：触发关键词去重合并、回答方式去重、已确认表旧条目挪归档（只挪不消失）")
        report(f"场景文件 {f} 预算 ≤{SCENE_BUDGET}", False, f"{n} 字符，超 {n - SCENE_BUDGET}")
    else:
        report(f"场景文件 {f} 预算 ≤{SCENE_BUDGET}", True, f"{n} 字符")

for sf, target in state_targets:
    p = os.path.join(root, *target.split("/"))
    text = read(p)
    if text is None:
        continue
    # 预算口径 = 骨架（去掉「最近操作对象」流水段——流水由插件按 10 条上限自动挪归档）
    skeleton = re.sub(r"\n##\s*最近操作对象\s*\n[\s\S]*\Z", "", text)
    n = len(skeleton)
    if n > STATE_BUDGET:
        over_lines.append(
            f"{target} 超限 {n - STATE_BUDGET} 字符 → 建议：流水旧条目挪归档、过期交接挪归档、骨架合并同类项（只挪不消失）")
        report(f"状态文件 {target} 骨架预算 ≤{STATE_BUDGET}", False, f"{n} 字符，超 {n - STATE_BUDGET}")
    else:
        report(f"状态文件 {target} 骨架预算 ≤{STATE_BUDGET}", True, f"{n} 字符")

ticket_p = os.path.join(scenes, TICKET_FILE)
if over_lines:
    with open(ticket_p, "w", encoding="utf-8") as fh:
        fh.write("\n".join(over_lines) + "\n")
    warn(f"已写压缩工单 {TICKET_FILE}", f"{len(over_lines)} 个超限文件；下一个新会话插件会强制注入压缩指令")
elif os.path.exists(ticket_p):
    os.remove(ticket_p)
    report("压缩工单已清空", True, "全部文件已达标，删除 _待压缩.md")

print()
print("体检通过 ✅" if ok else "有问题 ❌，按上面逐项修（超限文件走压缩闭环，不截断）")
sys.exit(0 if ok else 1)
