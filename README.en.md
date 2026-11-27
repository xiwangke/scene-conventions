# scene-conventions · scene conventions

> **In one line**: rule files + a plugin, built for managing DSH projects — one default workspace for every project and every question, and the AI picks the right scene conventions for each one.

## Why

Keeping many workspaces organized by hand felt tedious, so everything got asked in a single workspace. While learning Docker, the AI answered with bare ops commands instead of explanations (a global "minimal output" preference), which was confusing. Hence this mechanism: **give different topics their own rules and history, and let the AI pick the right set for every question.**

## What it does

- **One sentence switches conventions**: "I want to cook scrambled eggs with tomatoes" → answered with a cooking scene (grams, heat levels), not "some" and "to taste"
- **Semantic classification** (plugin layer, v0.5): the snapshot carries a trigger index of every scene, so the AI classifies semantically instead of matching keywords
- **Scenes don't bleed into each other**: on a scene switch, progress and handoff are written to **that scene's own state file**
- **Cross-session handoff**: session A works halfway, session B continues — progress is shared, work is not duplicated
- **Enforced loading** (plugin layer): after the AI judges and updates `状态.md`, the host injects the scene conventions at the next step admission — no relying on the AI to remember to read files
- **Zero noise**: an unchanged scene costs no extra tokens; workspaces without the mechanism files are fully silent

## What it is not

It does not bundle your personal preferences. Global conventions (e.g. the ops habits in `~/.dsh/AGENTS.md`) stay on your machine; the package works anywhere without them.

## Quick start (five steps)

1. Copy the `scenes/` directory to your workspace root
2. Append all of `AGENTS片段.md` to the workspace `AGENTS.md` (remove any older rules of this kind first — two competing rule sets conflict)
3. Copy `状态.md` to the workspace root
4. Run `python 体检.py` in the workspace root — all ✅ means installed
5. **Install the plugin (required)**: DSH **Settings → Plugins → add local plugin**, pointing at `dsh-scene-indicator/` in this repository — scene conventions and scene state reach the model only through its enforced injection at every step admission; without it the mechanism mostly won't work (see below)

Resulting layout:

```
workspace/
├── AGENTS.md          ← your content + this package's fragment
├── 状态.md            ← from this package
└── scenes/
    ├── README.md
    ├── _模板.md
    ├── _通用.md
    ├── _候选.md
    ├── scene-conventions.md
    ├── 做饭.md        ← fictional example
    └── 报税.md        ← fictional example
```

**Verify** — ask:

> I want to cook scrambled eggs with tomatoes

Expected first line:

```
▸ 场景：做饭 · 依据：模型分类（场景索引）
```

Then ask about the weather; the answer should fall back to `▸ 场景：_通用` instead of forcing a scene. **No label** → most likely step 2 was skipped, the fragment landed in the wrong place in `AGENTS.md`, or the plugin (step 5) is missing / DSH wasn't restarted after installing it.

### Plugin layer (required, DeepSeek Harness)

The file layer (steps 1–4) works with any AI tooling. On DeepSeek Harness the `dsh-scene-indicator` plugin is **required** — scene conventions and scene state reach the model only through its enforced injection at every step admission; without the plugin the model has to remember to read files itself, and the mechanism mostly won't work:

- A scene badge appears under the composer (default 30-second polling; click opens the settings page)
- Scene conventions, scene index, scene state file, and candidate list are injected at every step admission
- Judgment is still the AI's job (path > model classification > sticky > fallback); the plugin only enforces loading

Install: DSH **Settings → Plugins → add local plugin**, pointing at `dsh-scene-indicator/` in this repository. **Restart DSH after changing plugin source.** Details in `dsh-scene-indicator/docs/DETAIL.md`.

## Architecture

The journey of one message (the correct loop):

```
user says something
   │
   ▼
① model judges (step N)
   ├─ reads the AGENTS.md protocol + scene index
   ├─ model classification (tier 2) → scene X
   ├─ writes 状态.md "current turn: X / basis / time"   ← right after judging
   └─ prints the "▸ 场景：X" label on first hit / switch only
   ▼
② next step admission (step N+1): plugin buildSceneSnapshot
   reads 状态.md + scenes/X.md + scene state file + candidate list
   + buildSceneIndex → snapshot → deep compare → append only if changed
   ▼
③ model answers from the two injected parts:
   scenes/X.md (how to answer) + scene state file (where we left off)
   ▼
④ same turn, right after the reply text: writes the scene state file
   ↓ picked up by ② next round — rolling one step behind
⑤ badge in parallel: polls 状态.md every 30 s → shows "scene: X"
```

Key timing: judging happens in the model (step N), loading in the plugin (step N+1 admission), storage in three files; the root state is written after judging and before injection, the scene state after the reply and before the turn ends — injection always trails the model by one step.

## Cost (per-turn overhead)

Almost all of the mechanism's cost sits on the **input** side (the cheap one); the **output** side is a few hundred characters of bookkeeping (label + three turn lines + state-file write). On mainstream API pricing, output costs roughly 3–5× input per token — and output is exactly where this mechanism adds the least.

| Side | What | Scale | Note |
|---|---|---|---|
| Input | Protocol fragment appended to `AGENTS.md` | ~3.5K chars | Fixed; grows only when the protocol does |
| Input | Injected snapshot: judge note + scene file + scene state file + candidate list + scene index | light scene ~3K, heavy scene ~30K chars | **The scene state file dominates**, and it grows with use |
| Output | Label + three turn lines + state-file write | ~0.25K chars (~160 tokens) | Fixed; independent of state-file size |

Measured 2026-11-27 on a 10-scene workspace: ~22K chars ≈ 14K input tokens per round for the mechanism scene; the heaviest scene (24K-char state file) runs ~32K chars ≈ 21K tokens. Conversion: ~0.65 token per Chinese character.

For comparison, one normal answer costs 0.3–2K output tokens; the mechanism adds ~0.16K output tokens — **it does not make the expensive side more expensive**.

Keep the scene state file lean (move running history into per-day archives, keep only recent conclusions) to cap the dominant input term.

## How it works

- **Judgment order (first hit wins)**: path signal > model classification (scene index) > sticky scene in `状态.md` (7 days) > `_通用` fallback
- Scene = `scenes/<name>.md` (trigger / answering style / materials / boundaries)
- Shared state = root `状态.md` (current turn, sticky scene, recent-switch table); the candidate-topic list lives in `scenes/_候选.md`
- Scene state = a path declared in the scene file header (`> 状态文件：<path>`); that scene's progress/handoff/last-touched object live there only
- Badge shows the "current turn" (marked "N d ago" after 24 h; falls back to the sticky scene only when the turn is absent, labeled "sticky"); injection prefers the turn within 24 h, else the sticky scene
- **When unsure, don't pick** — a wrong scene is worse than none: it answers confidently with the wrong domain facts; fall back to `_通用`

## Why the examples are 做饭 / 报税

Deliberately unrelated to real projects: testing never drags business content into a new workspace, the example files carry no real information, and judgment correctness is obvious at a glance. Replace them with real scenes by copying your scene files into `scenes/` and deleting the two examples.

## Repository layout

| File | Role |
|---|---|
| `AGENTS片段.md` | Protocol fragment to append to the workspace `AGENTS.md` |
| `状态.md` | Blank shared-state template |
| `体检.py` | One-command health check: install gate / structure / classification quality |
| `scenes/` | Scene definitions (README, _模板, _通用, _候选 + fictional 做饭/报税 examples) |
| `dsh-scene-indicator/` | DSH plugin (badge + enforced injection + scene index), with tests and a settings page |
| `docs/ISSUES.md` | Known limitations and drafted directions |
| `CHANGELOG.md` | Per-version change log |

## Known limitations

| Limitation | Current behavior | Direction |
|---|---|---|
| Concurrent sessions share "current turn" | Two sessions in one workspace asking different scenes simultaneously: the badge/injection may follow the last writer for one step; per-turn judgment self-corrects | Session-scoped turn state, docs/ISSUES.md #1 |
| Weak semantic judgment | Model classification (scene index) + sticky; fuzzy references are answered with explicit candidates | Trigger-overlap check (landed), docs/ISSUES.md #2 |
| Coarse granularity | In-scene task switches only update the scene state file | Task-level sub-scenes, docs/ISSUES.md #3 |

## Development

```bash
python 体检.py <workspace>                      # file-layer health check (run against a real workspace; the repo itself has no AGENTS.md by design)
ELECTRON_RUN_AS_NODE=1 "<DSH executable>" dsh-scene-indicator/test/snapshot.test.mjs
ELECTRON_RUN_AS_NODE=1 "<DSH executable>" dsh-scene-indicator/test/settings.test.mjs
ELECTRON_RUN_AS_NODE=1 "<DSH executable>" dsh-scene-indicator/test/wire.test.mjs
ELECTRON_RUN_AS_NODE=1 "<DSH executable>" dsh-scene-indicator/test/routes.test.mjs
```

The wire test needs the host's install directory: it prefers the `DSH_SCENE_ASAR` environment variable (pointing at `<DSH install>/node_modules/@deepseek-ai`), else derives it from `DSH_INSTALL_DIR`, which DSH sessions export. See the test file header.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).
