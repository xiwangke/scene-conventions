# scene-conventions · scene conventions

> **In one line**: rule files + a plugin, built for managing DSH projects — one default workspace for every project and every question, and the AI picks the right scene conventions for each one.

## Why

Keeping many workspaces organized by hand felt tedious, so everything got asked in a single workspace. While learning Docker, the AI answered with bare ops commands instead of explanations (a global "minimal output" preference), which was confusing. Hence this mechanism: **give different topics their own rules and history, and let the AI pick the right set for every question.**

## What it does

- **One sentence switches conventions**: "I want to cook scrambled eggs with tomatoes" → answered with a cooking scene (grams, heat levels), not "some" and "to taste"
- **Semantic classification** (v0.5): the snapshot carries a trigger index of every scene, so the AI classifies semantically instead of matching keywords
- **One session, one scene** (v0.9): each session's first message locks a scene (`会话/<sessionId>.md` in the workspace); parallel sessions no longer interfere; **one-way locking** (v0.10): a `_通用` lock is undecided and can upgrade to a concrete scene mid-session, a concrete lock is final and off-topic prompts just suggest a new session
- **Scenes don't bleed into each other**: progress and handoff live in **that scene's own state file**; entries past 10 are auto-moved to an archive by the plugin
- **Cross-session handoff**: session A works halfway, session B continues — progress is shared, work is not duplicated
- **Enforced loading** (plugin layer): the first message of a session injects the judge note, scene index, scene conventions, scene state file, and candidate list — no relying on the AI to remember to read files; injected once per session, zero tokens afterwards
- **Self-evolution**: trigger keywords and "confirmed" rows land automatically; "answering style / boundaries" changes are proposals the user approves in one sentence; dead rules are struck through, never deleted
- **QA trail**: the plugin writes `~/.dsh/scene-qa.jsonl` every turn (question/answer digest) for resolving vague references
- **Budgets and a compression loop**: scene files ≤ 4K, state skeletons ≤ 10K chars; the health check writes a ticket, the plugin injects a strong instruction, and the model compresses by *moving, never deleting*
- **Zero noise**: workspaces without the mechanism files are fully silent

## What it is not

It does not bundle your personal preferences. Global conventions (e.g. the habits in `~/.dsh/AGENTS.md`) stay on your machine; the package works anywhere without them.

## Quick start (four steps)

1. Copy the `scenes/` directory to your workspace root
2. Append all of `AGENTS片段.md` to the workspace `AGENTS.md` (remove any older rules of this kind first — two competing rule sets conflict)
3. Run `python 体检.py` in the workspace root — all ✅ means installed (a missing `会话/` directory is only a warning; the plugin creates it on first injection)
4. **Install the plugin (required)**: DSH **Settings → Plugins → add local plugin**, pointing at `dsh-scene-indicator/` in this repository — scene conventions and scene state reach the model only through its enforced injection at the first message of each session; without it the mechanism mostly won't work (see below)

Resulting layout:

```
workspace/
├── AGENTS.md          ← your content + this package's fragment
├── scenes/
│   ├── README.md
│   ├── _模板.md
│   ├── _通用.md
│   ├── _候选.md
│   ├── scene-conventions.md
│   ├── 做饭.md        ← fictional example
│   └── 报税.md        ← fictional example
└── 会话/              ← created by the plugin on first injection (session lock files)
```

**Verify** — ask:

> I want to cook scrambled eggs with tomatoes

Expected first line:

```
▸ 场景：做饭 · 依据：模型分类（场景索引）
```

Then ask about the weather; the answer should fall back to `▸ 场景：_通用` instead of forcing a scene. **No label** → most likely step 2 was skipped, the fragment landed in the wrong place in `AGENTS.md`, or the plugin (step 4) is missing / DSH wasn't restarted after installing it.

### Plugin layer (required, DeepSeek Harness)

The file layer (steps 1–3) works with any AI tooling. On DeepSeek Harness the `dsh-scene-indicator` plugin is **required**:

- A scene badge appears under the composer, **per session** (the locked scene of this session; nothing shows before judgment; 30-second polling by default, click opens the settings page)
- The first message of each session injects: judge note + scene index + scene conventions + scene state file + candidate list (not repeated within a session — zero tokens thereafter)
- Judgment is still the AI's job (path > model classification > fallback); the plugin only enforces loading; additions/removals under `scenes/` get a one-line notice on the next message; turns 20/30 prompt starting a new session

Install: DSH **Settings → Plugins → add local plugin**, pointing at `dsh-scene-indicator/` in this repository. **Restart DSH after changing plugin source.** Details in `dsh-scene-indicator/docs/DETAIL.md`.

## Architecture

The journey of one message (v0.10):

```
user says something (first message of the session)
   │
   ▼
① model judges (three tiers, first hit wins)
   ├─ path signal / model classification (scene index) / _通用 fallback
   ├─ right after judging, writes 会话/<sessionId>.md three lines
   │  (scene / basis / time)
   └─ prints the label once: "▸ 场景：X · 依据：…"
   ▼
② next step admission: the plugin reads the session lock → builds the
   snapshot (judge note + scene index + scenes/X.md + scene state file
   + candidate list) → deep compare → injects only at the session's
   first message (zero tokens on later turns)
   ▼
③ model answers from the scene conventions + the scene state file
   ▼
④ same turn, right after the reply: writes "recent objects" in the
   scene state file; rewrites the session file with the same content
   (refreshes mtime; the plugin cleans locks untouched for 15 days)
   ▼
⑤ badge in parallel: lock rewrite → projection push / 30-second poll
   → shows "scene: X"
```

Key timing: judging happens in the model (first message), loading in the plugin (next-step admission), the lock lives in `会话/<id>.md`, and progress in the scene state file. A `_通用` lock is undecided: a three-signal hit upgrades it mid-session and the plugin re-injects once.

## Cost (overhead)

Almost all of the mechanism's cost sits on the **input** side (the cheap one); the **output** side is a few hundred characters of bookkeeping (label + three lock lines + one state line + one QA line). On mainstream API pricing, output costs roughly 3–5× input per token — and output is exactly where this mechanism adds the least.

| Side | What | Scale | Note |
|---|---|---|---|
| Input | Protocol fragment appended to `AGENTS.md` | ~3.5K chars | Fixed; grows only when the protocol does |
| Input | First-message snapshot: judge note + index + scene file + state file + candidate list | light scene ~3K, heavy scene ~20K chars | Counted once per session; zero tokens afterwards |
| Output | Label + lock lines + state write + QA line | ~0.3K chars | Fixed; independent of state-file size |

Measured (v0.9, 2026-12-02): the mechanism scene's first-message snapshot runs ~9K chars ≈ 6K tokens, then zero additions. Conversion: ~0.65 token per Chinese character.

Keep the scene state file lean (move running history into archives, keep the skeleton and recent conclusions) to cap the dominant input term; if you want the state refreshed every turn instead, turn off "once per session" in the plugin settings page.

## How it works

- **Three judgment tiers (first hit wins)**: path signal > model classification (scene index) > `_通用` fallback
- **One session, one scene**: the session lock is `会话/<sessionId>.md` in the workspace; a `_通用` lock is undecided and can upgrade, a concrete lock is final (one-way locking)
- Scene = `scenes/<name>.md` (trigger / answering style / materials / boundaries)
- Scene state = the file declared in the scene header (`> 状态文件：<path>`): skeleton kept + 10 running-log entries + archives
- Candidate topics = `scenes/_候选.md` (the basis for "same topic, second occurrence")
- Badge = this session's lock (per session; nothing before judgment); injection = once per session
- **When unsure, don't pick** — a wrong scene is worse than none: it answers confidently with the wrong domain facts; fall back to `_通用`

## Why the examples are 做饭 / 报税

Deliberately unrelated to real projects: testing never drags business content into a new workspace, the example files carry no real information, and judgment correctness is obvious at a glance. Replace them with real scenes by copying your scene files into `scenes/` and deleting the two examples.

## Repository layout

| File | Role |
|---|---|
| `AGENTS片段.md` | Protocol fragment to append to the workspace `AGENTS.md` |
| `体检.py` | One-command health check: install gate / structure / classification quality / file budgets (writes the compress ticket) |
| `scenes/` | Scene definitions (README, _模板, _通用, _候选 + fictional 做饭/报税 examples) |
| `dsh-scene-indicator/` | DSH plugin (badge + enforced injection + session lock + QA trail), with tests and a settings page |
| `docs/ISSUES.md` | Known limitations and directions |
| `CHANGELOG.md` | Per-version change log |

## Known limitations

| Limitation | Current behavior | Direction |
|---|---|---|
| No re-injection on mid-session scene switch | The snapshot keeps the session's first-message scene (the token-saving trade-off); the AI reads the new scene file and state file per protocol | Turn off "once per session" in the settings page if needed |
| Weak semantic judgment | Model classification (scene index) + conservative drift-word interception; fuzzy references are answered with explicit candidates | Trigger-overlap check landed; 20/30-turn prompts landed |
| Coarse granularity | In-scene task switches only update the scene state file | Task-level sub-scenes, docs/ISSUES.md #1 |
| Trigger-driven features await day-to-day verification | 20/30-turn prompts, the compression loop, and self-evolution only appear when triggered | Verified naturally in daily use |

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

## Acknowledgements

Design ideas borrow from several mechanisms of [Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research (MIT License); no code was copied:

- "SKILL.md body + references shards" file layout → the state file's "skeleton + running log + archive" three-layer structure
- MEMORY hard character cap with overflow error → state/scene file budgets and the health-check compress ticket
- Skill index holding a single-line description → scene index summaries
- Notification on newly installed skill mid-session → the scene:changes change notice
- Curator usage stats → the hit log + health-check statistics advice
- MEMORY / USER two memory tiers → the `scenes/_画像.md` direction

## License

MIT — see [LICENSE](LICENSE).
