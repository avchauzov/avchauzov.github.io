---
title: "Feature store as a consistency boundary"
description: "A feature store makes the features it manages consistent, but not the full model input. Where training-serving consistency breaks, and how backfill and log-at-serving handle it."
date: 2026-10-20 00:00:00 +0000
mermaid:
  enabled: true
---

The standard pitch for a feature store is eliminating training-serving skew: define a feature once, compute it for both training and serving, and the two worlds stay aligned. Uber had a feature store and still found mismatch rates **above 10%** on key features of its Uber Eats recommendation models — it drove them to **0%** only after changing where training data comes from, not how features are computed.

This does not mean the feature store failed. It shows what a feature store actually is: not a guarantee of consistency, but a **boundary** inside which consistency can be defined and enforced. Everything that crosses into the model without passing through that boundary needs its own guarantees.

## A boundary, not a database

A feature store is usually described by its components: a registry, an offline store, an online store, a materialization step, and a retrieval API. That description is correct, but it hides the more useful question: which consistency properties does each component actually enforce, and for which data?

"Consistent" is not one property. It decomposes into at least four related but distinct axes, and a typical feature store covers them unevenly:

---

| Axis           | What must match between training and serving             | Typically enforced by the feature store?                           |
| -------------- | -------------------------------------------------------- | ------------------------------------------------------------------ |
| Definition     | The transformation logic that produces a value           | Usually — but online and offline engines can still differ          |
| Temporal       | The value as it was available at prediction time         | Partially — depends on which timestamp the join uses               |
| Freshness      | How stale the online value was when the model used it    | Partially — freshness SLAs exist; past online state is rarely kept |
| Representation | The encoding of the value itself (formats, vocabularies) | Rarely — type checks pass, value contracts don't                   |

---

The diagram shows that boundary. Features computed from registered definitions flow through both stores. Request context — session metadata, app logs, client-side fields — often reaches the model and the training pipeline through separate paths that never touch the registry.

```mermaid
flowchart TD
    SRC(["Raw events<br/>/ CDC"]) --> OFF
    SRC --> ON
    subgraph B["Consistency boundary"]
        R["Registry<br/>definitions"] -.-> OFF[("Offline store<br/>event history")]
        R -.-> ON[("Online store<br/>latest state")]
    end
    ON --> M["Model<br/>/ LLM"]
    OFF --> T["Training set<br/>assembly"]
    APP(["Request<br/>context"]) --> M
    APP --> T
    SRC ~~~ R
    APP ~~~ R
```

Uber's skew sat exactly on the request-context path. Online, the serving layer received language codes like `en` while the model had learned `en-US`. Offline, training data was assembled from app logs, Hive tables, and click logs, and one pipeline started emitting `jp_JA` where serving saw `jp-JA`. The mismatch did not require a broken feature definition — only inputs that reached training and serving through different paths.

## Four ways consistency leaks across the boundary

### 1. Definition: two pipelines, one name

This is the failure mode feature stores were built for. When training data comes from a batch pipeline in SQL or PySpark and the same feature is reimplemented in a streaming job or service code for serving, the two implementations drift apart with every change that lands in only one of them.

Airbnb built Chronon, its open-source feature engineering framework, after running into this cycle repeatedly: teams that transformed warehouse data with ETL for training then had to rewrite the logic as streaming jobs for serving, and could not guarantee the serving distribution matched what the model had learned. Its answer is a single declarative definition compiled into both a batch backfill and a real-time pipeline. One detail is easy to miss: its `accuracy` setting (real-time vs daily snapshot) applies to online serving and to offline backfills alike. A definition is not only the transformation — it includes the update semantics, and those must be identical on both sides too.

Shared definitions remove duplicated logic, but runtime parity between engines still has to be verified — and the other three axes stay open.

### 2. Temporal: point-in-time joins on the wrong clock

Point-in-time (as-of) joins are meant to prevent leakage: each training row receives the latest feature value that existed at or before the prediction timestamp. The subtle question is which clock counts the value as already existing.

Many implementations join on `event_timestamp` — when the event happened in the real world. But at serving time, a value is only usable once it has been ingested and materialized.

If a transaction occurred at 10:00, was ingested at 10:03, became readable by the serving path at 10:07, and the model scored a request at 10:05, the online model never saw it. A join on `event_timestamp` hands that value to the training row anyway — and so would a join on ingestion time. The offline dataset is quietly better-informed than production ever was.

Even minimal reference implementations make this choice by default: a recent from-scratch feature store tutorial implements the point-in-time join as a DuckDB `ASOF JOIN` on `event_timestamp` alone. That is correct as a teaching example and exactly the gap that production systems inherit. A strict as-of join needs to know when each value became visible to inference — through bitemporal history or a log of what serving actually read.

Two related cases fall on the same axis:

- **Late-arriving data**: streaming jobs that retroactively correct aggregates by event time produce an offline history that is more complete than any online snapshot ever was
- **TTL mismatch**: an offline join without an explicit lookback bound can attach a two-year-old value that the online store has long since expired and would have served as `null`

Chronon makes the dependency explicit for entity data: daily table snapshots support only snapshot-accurate computation; point-in-time accuracy requires a captured stream of mutations. If the change history was never recorded, no join can reconstruct it.

### 3. Freshness: serving lags behind what training assumes

The online store serves a materialized value that trails the source by however long ingestion takes; the offline store keeps history. If training joins on visibility time, the model learns with the same lag it will see online. If not, it trains on fresher values than serving ever delivers — and when a stream stalls, the gap widens without any error.

Dropbox's feature store for Dash shows how much engineering this axis absorbs. Ranking has a sub-100ms budget, and a user action should influence the next search within seconds. Batch ingestion originally rewrote features wholesale, taking over an hour per cycle. After observing that only **1–5%** of feature values change in a typical 15-minute window, the team added change detection: writes dropped from hundreds of millions to under one million records per run, and update time fell to under five minutes.

That fixes freshness of the online store, not reproducibility of the values serving used — and Dash also writes some features directly to the online store, for example relevance scores from a separate LLM evaluation pipeline. Direct online writes add another consistency risk: unless these updates are also recorded for offline use, historical training data cannot reproduce what the model saw.

Freshness metrics can show how far serving lags behind source updates. They do not show which feature version a particular prediction consumed — that requires a record of what serving read.

### 4. Representation: types match, values don't

A registry can check that `language` is a string, but `en`, `en-US`, and `jp_JA` all pass that check equally. Type checks catch structural changes, such as a column switching from `int` to `string`; a vocabulary that moves from hyphens to underscores, a price that switches currency, or a timestamp that changes time zone needs value-level validation.

This is where Uber's skew sat, and it is hard to see because nothing fails: the model receives categories it never saw during training, and the degradation looks like ordinary distribution drift rather than a bug.

## Two ways to enforce the boundary

There are two architectural strategies for making serving and training agree, and they place the boundary in different locations.

**Backfill and reconcile**: training data is reconstructed offline from stored feature history, separately from what serving read, and the two are compared after the fact. Snap's platform — **10 trillion** events per day, **800TB** in the online store, **1TB/s** of reads — writes aggregated features to both an offline Iceberg store and an online key-value store, and monitors discrepancies between online and offline features and predictions.

**Log at serving time**: the service logs the exact feature vector the model consumed, and that log becomes the training source. Consistency holds by construction for every value that was logged — the training row is the serving input. This guarantees the captured values, but not logging coverage, sampling representativeness, or what training preprocessing does afterwards. Uber's framework logs features at the inference endpoint, joins them with client impressions in Flink, and writes complete records to offline storage, removing the offline feature join altogether.

---

| Dimension              | Backfill + reconcile                               | Log at serving time                             |
| ---------------------- | -------------------------------------------------- | ----------------------------------------------- |
| Consistency            | Verified (sampling, recomputation)                 | By construction for logged features             |
| New feature iteration  | Fast — backfill history and train immediately      | Slow — deploy, then wait for logs to accumulate |
| Backfill               | Native, if raw history and availability time exist | None for features that were never logged        |
| Dominant cost          | Backfill compute, reconciliation jobs              | Log volume, bandwidth, streaming joins          |
| Covers request context | Only if registered                                 | Only what the logger captures                   |

---

The costs on the right side are not abstract. Uber's recommendation traffic runs at **8 million** QPS; logging every prediction naively would mean around **1.7PB** per day. Making it viable took an allow list of the features each model actually uses (**4–5×** smaller payloads), integer IDs instead of long feature names, and logging only predictions that became impressions — about **5%** of ranked candidates.

The iteration cost is equally concrete. Airbnb notes that log-and-wait can mean waiting **more than a year** before a model can learn seasonality from a new feature. This is why backfill-based platforms keep investing in backfill speed: Pinterest reports up to **90×** lower cost and iteration time for training-data backfills through several iterations of its backfill pipeline.

In practice, mature platforms combine both. Chronon, for example, logs the values fetched online and compares them with backfilled values for the same keys and timestamps. Log-at-serving is the source of truth for what the model saw; backfill is how new hypotheses get tested before anything has been logged.

## The LLM version of the same problem

Feature stores can also supply structured context to LLM applications — subscription tier, recent activity, account state — alongside retrieved documents, tool responses, and conversation state.

The consistency problem moves with it. A common simplification is that point-in-time joins only matter for models we train, and a pure inference-time LLM application never needs them. That holds only until someone evaluates it.

Historical replay — measuring what the system did — must reconstruct the context available at call time: feature values, retrieved documents, prompt template, and model version. Assembling prompts from current store state is a different experiment, and treating one as the other is temporal leakage applied to prompts instead of training rows.

Freshness and representation translate directly. A stale tier or an expired session flag can produce a confidently wrong answer, not a slightly worse ranking, and context serialized into text picks up formatting differences no schema validates.

This is the same structural gap I described in [Why agent memory degrades in production](/blog/2026/agent-memory-write-path/): systems invest in the read path and leave the write path undesigned. Feature stores have the more mature read path. For LLM context, the discipline worth borrowing is the boundary itself — what is served must be reproducible from what is recorded.

## What to check before trusting the boundary

Treat the feature store as a contract surface and audit what crosses it:

- **Does every value the model consumes pass through registered definitions** — including request context and client-side fields? Anything that bypasses the registry needs its own consistency guarantees.
- **Which clock do point-in-time joins use**? If availability time is not recorded, offline datasets are systematically more informed than production.
- **Can every online write be reproduced offline**? Direct writes and out-of-band updates create values that no backfill can recover.
- **Would a semantic change upstream be caught**? A source that switches currency or time zone produces consistent, wrong features — the store computes them faithfully.
- **Is the online-offline gap observable**? A stalled stream leaves the online store serving stale values with no error. Track ingestion lag, per-feature mismatch rates from logged samples, and value-level checks on categorical vocabularies — not only types.

---

<p align="center">
<i>A feature store can make the features it manages consistent, but whatever reaches the model by another path still needs guarantees of its own.</i>
</p>
