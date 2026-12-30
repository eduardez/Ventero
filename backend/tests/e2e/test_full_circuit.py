"""E2E: full admin circuit in simulation (addendum §20).

login -> test connection -> inventory -> create job -> validate -> simulate
scheduling -> dispatch -> progress/logs -> artifacts -> audit -> playground.
"""

from __future__ import annotations

import time

from fastapi.testclient import TestClient


def test_full_circuit(client: TestClient) -> None:
    # 1. login (simulated admin)
    r = client.get("/api/v1/auth/dev-login", params={"role": "admin"})
    assert r.status_code == 200
    who = client.get("/api/v1/auth/whoami").json()
    assert who["user_id"] == "dev:admin"

    # 2. ClearML test connection (simulated backend; non-destructive)
    tc = client.post("/api/v1/integrations/test-connection").json()
    assert tc["ok"] is True and tc["destructive"] is False

    # 3. GPU inventory
    workers = client.get("/api/v1/workers").json()["workers"]
    assert any(w["name"] == "israfel" for w in workers)
    israfel = next(w for w in workers if w["name"] == "israfel")
    assert israfel["supports_bf16"] is False
    assert israfel["trust_profile"] == "TRUSTED_SMOKE"

    # 4. create job
    r = client.post(
        "/api/v1/jobs", json={"repo": "cervanteslabs/parametro-golfo", "ref": "main"}
    )
    assert r.status_code == 201, r.text
    job = r.json()
    job_id = job["job_id"]
    assert job["display_id"].startswith("CL-")

    # 5. dry-run validation
    dr = client.post(
        "/api/v1/jobs",
        json={"repo": "cervanteslabs/parametro-golfo", "ref": "main", "dry_run": True},
    ).json()
    assert dr["valid"] is True and dr["issues"] == []

    # 6. review approve
    r = client.post(f"/api/v1/reviews/{job_id}", json={"decision": "approved"})
    assert r.status_code == 200, r.text

    # 7. scheduling simulation (same policy, no reservation)
    sim = client.post(
        "/api/v1/scheduling/simulate",
        json={"needs_bf16": False, "vram_gb_required": 4, "trust_profile": "TRUSTED_SMOKE"},
    ).json()
    assert sim["selected_worker"] == "israfel"

    # 8. dispatch
    run = client.post("/api/v1/scheduling/run").json()
    detail = client.get(f"/api/v1/jobs/{job_id}").json()
    assert detail["job"]["state"] in ("QUEUED", "RUNNING", "COMPLETED")

    # 9. logs exist
    logs = client.get(f"/api/v1/jobs/{job_id}/logs").json()
    assert isinstance(logs["lines"], list)

    # 10. wait for simulated completion, reconcile, check artifacts
    time.sleep(6)
    client.post("/api/v1/scheduling/run")
    detail = client.get(f"/api/v1/jobs/{job_id}").json()
    assert detail["job"]["state"] == "COMPLETED", detail["job"]["state"]
    arts = client.get(f"/api/v1/jobs/{job_id}/artifacts").json()["artifacts"]
    assert any(a["name"] == "result.json" for a in arts)
    assert any(a["kind"] == "metric" for a in arts)

    # 11. cancel path on a second job
    j2 = client.post(
        "/api/v1/jobs", json={"repo": "cervanteslabs/parametro-golfo", "ref": "main"}
    ).json()
    r = client.post(f"/api/v1/jobs/{j2['job_id']}/cancel")
    assert r.status_code == 200

    # 12. audit view works
    audit = client.get("/api/v1/audit").json()["events"]
    assert isinstance(audit, list)

    # 13. playground request (authorized, non-destructive)
    ops = client.get("/api/v1/playground/operations").json()["operations"]
    get_op = next(o for o in ops if not o["destructive"])
    r = client.post(
        "/api/v1/playground/execute",
        json={"operation_id": get_op["operation_id"], "params_json": "{}"},
    )
    assert r.status_code == 200
    assert r.json()["request_id"]

    # 14. config versioning round trip
    put = client.put("/api/v1/config", json={"config": {"k": "v"}, "diff_note": "e2e"})
    assert put.status_code == 200
    rev = put.json()["revision"]
    rb = client.post(f"/api/v1/config/rollback/{rev}")
    assert rb.status_code == 200
