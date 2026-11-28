---
title: "Agent memory as a feedback loop: where self-improvement goes wrong"
description: "When each task writes lessons the next one reads, wrong lessons compound. Three failure modes, and what production ML already learned about gating, attribution, and rollback."
date: 2026-09-22 00:00:00 +0000
mermaid:
  enabled: true
---

A recent Salesforce re-evaluation of two memory-based self-improving methods, Agent Workflow Memory and ReasoningBank, found that the self-improvement loop often makes web agents less reliable, not more. Adding memory increased run-to-run variance in **17 of 24** settings. And when tasks arrived in random order instead of the benchmark's default one, ReasoningBank's small gain on WebArena turned into a **4.5-point** loss.

The default benchmark order turned out to be an implicit easy-to-hard curriculum. Real users don't submit tasks in curriculum order.

The mechanism behind this is simple: after each task, the agent distills its trajectory into a "lesson", stores it, and retrieves it on the next similar task. What one task writes, the next task reads — memory becomes a feedback loop. This applies to agents that update reusable memory from their own task outcomes, not to read-only retrieval.

## Same loop, fewer brakes

Recommender systems ran into a similar problem years ago as **degenerate feedback loops**: a model trained on interactions its own predictions produced amplifies popularity bias and narrows what users get to see. Self-updating agent memory builds a similar loop on purpose — only tighter, and without the retraining job, checkpoint evaluation, or champion/challenger that production ML put around it.

```mermaid
flowchart TD
    T["Task"] --> R["Retrieve<br/>memories"]
    R --> A["Act"]
    A --> O["Outcome<br/>(reward, feedback)"]
    O --> W["Reflect & write<br/>new memory"]
    W --> M[("Memory store")]
    M --> R
```

Most of these transitions have an established control in production ML, and memory-based self-improvement methods typically don't:

---

| Loop stage      | Classic ML (retraining)                  | Self-updating agent memory                    |
| --------------- | ---------------------------------------- | --------------------------------------------- |
| Write frequency | Retraining cycle — hours to weeks        | After every task                              |
| Signal source   | Logged user behavior, delayed labels     | Agent's own reflection on its own trajectory  |
| Gate before use | Offline eval, shadow / canary deployment | Often none — retrievable as soon as written   |
| Traceability    | Model version per prediction             | Retrieved memories rarely logged per task     |
| Rollback        | Revert to previous checkpoint            | Often impossible at single-memory granularity |

---

The tighter the loop, the less time a bad update spends unobserved before it starts influencing the next decision — and in a memory loop, that time can be a single task.

## Three ways the loop goes wrong

### 1. Amplification: a wrong lesson becomes a prior

The most instructive failure from the Salesforce study isn't a number, it's a trace. In one WebArena task, the agent had to say whether a university could be reached from the airport by car within an hour. The map site failed to return a route, so the agent took coordinates from the URL, computed the straight-line (Haversine) distance, and converted it to driving time with an assumed speed. It answered "yes" — correctly, as it happened — and the task passed. The memory constructor — the step that writes lessons after each task — then stored the workaround as a general lesson: when routing fails, estimate from page coordinates.

From that point it was retrieved for later map tasks. The authors observed that the earlier "Haversine" entered memory, the more often it was retrieved afterwards — which is also one explanation for the variance between runs.

This is reward hacking that persists: a passing check confirmed the word "yes", not the strategy behind it. The memory constructor generalized the shortcut, and retrieval made it the default.

The same happens when the memory constructor lacks context or gets a wrong signal. Not knowing the environment was browser-only, it kept recommending API-based solutions — and asking the user for confirmation in an environment without a user. When a correct `"$0.00"` failed a string match expecting `"0"`, the agent wrote a spurious lesson about checking alternate accounts: a grader bug became durable behavior.

Adding rubrics, environment errors, and a list of unsupported strategies to memory construction closed about a third of the degradation under shuffled order, and the agent still stayed below the no-memory baseline. Without validation, a stored memory is an unverified hypothesis, not a learned lesson.

### 2. Accumulation: appending is cheap, forgetting is expensive

Amplification is about one bad lesson. Accumulation is about the store as a whole: entries that were right when written go stale, and nothing removes them.

A study of **1,867** public repositories with `CLAUDE.md`, `AGENTS.md`, or `copilot-instructions.md` found that these files grow without bound and stop growing only when the repository is retired or someone rewrites the file wholesale.

The authors call it **catastrophic remembering**, and their explanation is structural rather than behavioral: adding an instruction is always cheap, but once the reason behind an instruction is lost, safely deleting it requires reasoning about interactions with every other instruction — in their model, exponential in the number of instructions. So instructions pile up.

Append-heavy agent memory has the same asymmetry, without even a human maintainer who occasionally rewrites the file. Weaviate describes a hypothetical version of this: guidance stored months ago stays in memory after the underlying tooling has changed, and the agent confidently gives instructions that are no longer correct — worse than having no memory at all.

The connection to the first failure mode is direct. A growing store full of stale or never-validated entries is exactly the substrate in which a wrong lesson keeps getting retrieved. I covered the write-time side of this — dedup, UPDATE/DELETE decisions, eviction — in [Why agent memory degrades in production](/blog/2026/agent-memory-write-path/). The loop view adds one thing: eviction and invalidation are not just storage hygiene — they are what lets the loop recover from a bad write.

### 3. Persistence: bad state outlives its source

Memory poisoning on its own isn't a feedback loop: a planted instruction sits in the store and gets read again in every session, but it doesn't multiply. Self-improving agents add the missing step — they write new memories and skills from what they retrieve. A poisoned entry can then spread into entries the agent authored itself, and those stay trusted even after the original is deleted.

An evaluation of memory-based prompt injection across two agentic systems and four models found an important asymmetry: it is hard to make an agent overwrite its own memory files from untrusted external content, but payloads that already sit in those files can attack current and future sessions. Even when a model refused to execute the malicious instruction, it could still leave the payload in memory — a problem for the next session or for a weaker model reading the same store.

A study of self-evolving coding agents shows that missing step in action: these agents author new skills by imitating retrieved ones. A single retrieval of a poisoned skill can be enough: across six models, agents wrote the payload into a new skill of their own in **20.3–41.8%** of tool-relevant tasks, up to **32 percentage points** above a payload-free control. The authors call this **self-poisoning**: the agent opens a second admission path into its own trusted library. A related attack shows that a distilled skill can survive deletion of the poisoned record it came from.

That last point is also a data-management problem. If memory entries are derived from other entries — summaries, consolidated skills, distilled lessons — then deleting the source does not delete its effect. Recent work on data foundations for self-improving agents frames it as a view-maintenance problem: when a source is retracted, everything derived from it has to be invalidated.

## Closing the loop: what production ML already does

None of these controls are new. They map onto the four steps mature ML pipelines put around model updates: validate before deploying, observe what is in use, recover from bad updates, evaluate over time.

### Validate the write

A mature retraining pipeline doesn't let a new model serve traffic before it passes evaluation on held-out data. The memory equivalent is a gated write: a candidate lesson is checked before it becomes retrievable. Reflection alone isn't a check — it asks the model that produced the trajectory to grade it, the same problem I described for [Agent-Critic loops](/blog/2025/reflection-evaluation-agent-critic/).

In the Salesforce study, the interventions that helped all gave the memory constructor evidence the agent didn't produce: rubric results, environment errors, explicit capability boundaries. But external isn't the same as correct — the Haversine lesson passed an external check that only looked for "yes". The signal has to verify the lesson being stored, not just the task outcome.

### Observe what memory does

Recommender systems log which items were shown and where alongside the click; otherwise item quality and position bias are indistinguishable. The agent analogue is logging which memories were retrieved and injected for every task — the prerequisite for any question about what memory does.

Logs show association, not effect. A lesson retrieved mostly on hard tasks will co-occur with failures even if it helps. Whether it actually helps takes a controlled comparison: the same tasks with and without it, across repeated runs.

### Make updates reversible

A recent survey of persistent agent memory proposes a falsifiable criterion: adaptation is net-positive only if the specific update behind a later regression can be identified, de-authorized, and reverted together with everything derived from it. By that standard, most current mechanisms demonstrate accumulation, not controlled compounding. Provenance is the prerequisite — every entry needs to point back to the session, source, or parent memory it came from, or a distilled skill outlives the lesson it was built on.

### Evaluate the loop, not a run

Single-run, default-order numbers are how the fragility above stayed hidden. In the Salesforce study, the best–worst gap across three identical runs on the WebArena GitLab subset grew from **4.4** to **7.8** points with ReasoningBank, and its **+1.5-point** gain under default order came with **p = 0.23**. The same noise limits gates: one recent system that gates skill-memory updates on a small dev split rejected candidates that later improved held-out results. Multiple runs, shuffled task orders, and a no-memory baseline are the minimum before trusting a self-improvement claim.

## What to check before you let an agent learn from itself

- **Validate**: Does each stored lesson rest on evidence that checks the lesson itself, not just a passing task?
- **Observe**: For a failed task, can you list which memories were retrieved and injected?
- **Recover**: Can you revert one memory and everything derived from it — and do you know which actions already relied on it?
- **Evaluate**: Does the gain survive repeated runs, a shuffled task order, and a no-memory baseline?

---

<p align="center">
<i>Self-updating memory turns an agent into a feedback system — and without validation and recovery, that feedback is positive. The question isn't whether the agent can learn from its own trajectories — it's whether a wrong lesson can be detected, attributed, and removed before the next task retrieves it.</i>
</p>
