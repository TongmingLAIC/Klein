"""Stand-in for an application's seeding script (only read, never executed)."""

import os
import requests

BASE = os.environ.get("APP_BASE", "http://127.0.0.1:18000")


def seed_project(name: str) -> str:
    resp = requests.post(f"{BASE}/api/projects", json={"name": name, "visibility": "private"})
    resp.raise_for_status()
    return resp.json()["id"]


def clear_tasks(project_id: str) -> None:
    requests.delete(f"{BASE}/api/projects/{project_id}/tasks")


def list_projects() -> list:
    resp = requests.get("/api/projects", params={"page": 1, "size": 20})
    return resp.json()
