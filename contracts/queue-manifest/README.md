# Queue manifest contract — `.ventero/queue.yaml` v1

Status: **canonical contract**. Ventero reads this manifest at the exact PR
head SHA (`GET /repos/{repo}/contents/.ventero/queue.yaml?ref={head_sha}`) and
uses it only for researcher-declarative queue selection plus runtime cap.

## Location and rationale

The manifest lives in the pull request repository at `.ventero/queue.yaml`.
It is versioned with the code, reviewed in the PR diff, and fetched at the
exact head SHA — never from a branch name or external config service.

## Schema (strict flat YAML mapping, 5 keys)

```yaml
version: 1
queue: vram-24gb
image: pytorch-2-7-cuda12
entrypoint: eval.py
max_runtime_minutes: 90
```

| key | type | rules |
|---|---|---|
| `version` | integer | must be `1` |
| `queue` | string | exact ClearML queue name (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`) |
| `image` | string | approved runtime alias; must match the approved profile image digest |
| `entrypoint` | string | relative, traversal-free path; must equal the profile entrypoint |
| `max_runtime_minutes` | integer | `1..240` |

Parser: flat `key: value` lines only, `#` comments, single/double quotes,
integer/string/boolean scalars. Nested mappings, lists, anchors, tabs, unknown
keys and files > 4 KiB are rejected fail-closed.

## Admission behavior

1. PR policy (open, non-draft, same repo, approved profile, approved artifact
   for exact head SHA/digest/entrypoint) is evaluated first and independently
   of the queue. A manifest never bypasses image/SHA validation.
2. If `.ventero/queue.yaml` is absent (GitHub 404) behavior is unchanged: the
   approved profile `clearMlQueue` and `min(profile.maxRuntimeMinutes,
   binding.budgetMinutes)` apply.
3. If present and valid, `queue` must match a `queue_policies` row that is:
   - present in the ClearML catalog (not STALE),
   - enabled,
   - bound to the run project with a requester role in the binding's `roles`.
   Otherwise admission is blocked naming the exact requested queue. Ventero
   never substitutes another queue and never creates one in ClearML.
4. Effective queue = manifest `queue` when present, else profile queue.
   Effective runtime cap = manifest `max_runtime_minutes` when present, else
   profile/budget cap. Both are persisted on `runs` (`requested_queue`,
   `max_runtime_minutes`).
5. Manifest `image`/`entrypoint` are declarative only and must resolve to the
   same approved profile digest/entrypoint; mismatches block admission.
6. Dispatch resolves the requested queue by exact name from ClearML and
   enqueues into it; no fallback.

## Runtime cap limitation

ClearML `tasks.create` / `tasks.enqueue` as used by Ventero does not carry a
runtime limit field. The cap is enforced by Ventero reconciliation: open
ClearML runs whose `max_runtime_minutes` elapsed relative to the job expiry are
stopped via `tasks.stop` and finalized `TIMED_OUT` with an explicit reason.

## Non-goals

No queue auto-creation, no queue substitution, no node selection by the
researcher, no scheduling policy or placement overrides. ClearML remains the
only scheduler and queue catalog source of truth.
