"""Run disjoint Harbor batches, checkpointing results after every job."""

import argparse
import asyncio
import json
import os
import subprocess
import sys
import tomllib
from datetime import datetime, timezone
from itertools import batched
from pathlib import Path
from typing import get_args

from harbor.environments.definition import environment_content_hash
from harbor.models.job.config import DatasetConfig
from harbor.models.trial.config import TaskConfig

if __package__:
    from .ithaca_agent import ModelApi
else:
    from ithaca_agent import ModelApi

BENCH = Path(__file__).resolve().parent
DATASETS = {
    "hello": "harbor/hello-world",
    "tb4": "terminal-bench/terminal-bench-cpu-only",
    "tb-science": "terminal-bench-science/terminal-bench-science",
    "automation": "servicenow-ai-org/enterpriseops-automationbench",
}


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", default="hello", help="Dataset name or " + ", ".join(DATASETS))
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--tasks", help="Comma-separated task names")
    selection.add_argument("--limit", type=positive)
    parser.add_argument("--n-concurrent", type=positive, default=1)
    parser.add_argument("--batch-size", type=positive, default=2)
    parser.add_argument("--model", default="openai/gpt-6-astra")
    parser.add_argument("--base-url")
    parser.add_argument("--model-api", choices=get_args(ModelApi))
    parser.add_argument("--allow-keyless", action="store_true")
    parser.add_argument("--work-mode", choices=["worktree_copy", "direct", "virtual_overlay"], default="worktree_copy")
    parser.add_argument("--prune-images", action="store_true")
    return parser.parse_args()


async def resolve_tasks(args: argparse.Namespace) -> tuple[str, list[TaskConfig]]:
    name, _, ref = DATASETS.get(args.dataset, args.dataset).partition("@")
    dataset = DatasetConfig(
        name=name, ref=ref or None if "/" in name else None,
        version=ref or None if "/" not in name else None, n_tasks=args.limit,
    )
    tasks = await dataset.get_task_configs()
    if args.tasks is not None:
        selected = []
        for requested in dict.fromkeys(item.strip() for item in args.tasks.split(",")):
            matches = []
            for task in tasks:
                full_name = task.get_task_id().get_name()
                if requested in (full_name, full_name.rsplit("/", 1)[-1]):
                    matches.append(task)
            if len(matches) != 1:
                raise ValueError(f"Expected one match for {requested!r}, found {len(matches)}")
            if matches[0] not in selected:
                selected.append(matches[0])
        tasks = selected
    if not tasks:
        raise ValueError(f"No tasks found in {name}")
    # Package resolution pins the digest, keeping every batch on the same revision.
    version = dataset.ref or dataset.version
    return (f"{name}@{version}" if version else name), tasks


def image_ids() -> set[str]:
    return set(subprocess.check_output(
        ["docker", "image", "ls", "--all", "--no-trunc", "--quiet"], text=True
    ).splitlines())


def prune_task_images(batch: tuple[TaskConfig, ...], before: set[str]) -> None:
    # Restrict the ID delta to the resolved tasks' exact Harbor build tags
    # and declared prebuilt images. Concurrent, unrelated pulls are out of scope.
    new_ids = image_ids() - before
    refs = set()
    for task in batch:
        try:
            root = task.get_local_path()
        except ValueError:
            continue  # Harbor could not pin the task to a local cache entry.
        manifest = root / "task.toml"
        if not manifest.is_file():
            continue
        image = tomllib.loads(manifest.read_text()).get("environment", {}).get("docker_image")
        if image:
            refs.add(image)
        digest = environment_content_hash(root / "environment", docker_image=image)
        refs.add(f"hb__{digest}")
    for ref in sorted(refs):
        result = subprocess.run(
            ["docker", "image", "inspect", "--format", "{{.Id}}", "--", ref],
            capture_output=True, text=True,
        )
        image_id = result.stdout.strip()
        if result.returncode == 0 and image_id in new_ids:
            removed = subprocess.run(["docker", "image", "rm", "--no-prune", ref])
            if removed.returncode == 0:
                still = subprocess.run(
                    ["docker", "image", "inspect", "--format", "{{.Id}}", "--", image_id],
                    capture_output=True, text=True,
                )
                if still.returncode != 0:
                    new_ids.discard(image_id)


def run_batch(args: argparse.Namespace, dataset: str, batch: tuple[TaskConfig, ...], job: Path) -> int:
    command = [
        str(Path(sys.executable).with_name("harbor")), "run",
        "--dataset", dataset, "--agent", "bench.ithaca_agent:IthacaAgent",
        "--model", args.model, "--ak", f"work_mode={args.work_mode}",
        "--jobs-dir", str(job.parent), "--job-name", job.name,
        "--n-concurrent", str(args.n_concurrent),
    ]
    for task in batch:
        command.extend(["--include-task-name", task.get_task_id().get_name()])
    if args.base_url:
        command.extend(["--base-url", args.base_url])
    if args.model_api:
        command.extend(["--ak", f"model_api={args.model_api}"])
    if args.allow_keyless:
        command.extend(["--ak", "allow_keyless=true"])
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(BENCH.parent), env.get("PYTHONPATH"))))
    return subprocess.run(command, cwd=BENCH.parent, env=env).returncode


def read_trials(job: Path) -> list[dict]:
    rows = []
    for path in sorted(job.glob("*/result.json")):
        trial = json.loads(path.read_text())
        agent = trial.get("agent_result") or {}
        result = agent.get("metadata") or {}
        rewards = (trial.get("verifier_result") or {}).get("rewards") or {}
        rows.append({
            "task": trial["task_name"], "trial": trial["trial_name"], "rewards": rewards,
            "error": (trial.get("exception_info") or {}).get("exception_type"),
            "usage": result.get("usage", {}), "activity": result.get("activity", {}),
            "durationMs": result.get("durationMs"),
        })
    return rows


def print_table(rows: list[dict]) -> None:
    print("| Task | Reward/Pass | Input Tok | Cache Hit % | Output Tok | Cost $ | Forks | Compactions | Duration |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for row in rows:
        usage, activity = row["usage"], row["activity"]
        inputs = usage.get("totalInputTokens")
        hit = f"{100 * usage['cacheReadTokens'] / inputs:.1f}%" if inputs else "—"
        cost = usage.get("costUsd")
        duration = row["durationMs"]
        rewards = row["rewards"]
        score = row["error"] or rewards.get("reward", rewards.get("pass", rewards or "—"))
        cells = [
            row["task"], score, inputs, hit, usage.get("outputTokens"),
            f"{cost:.4f}" if cost is not None else None,
            activity.get("forks"), activity.get("compactions"),
            f"{duration / 1000:.1f}s" if duration is not None else None,
        ]
        print("| " + " | ".join("—" if cell is None else str(cell) for cell in cells) + " |")


def main() -> int:
    args = parse_args()
    dataset, tasks = asyncio.run(resolve_tasks(args))
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    output = BENCH / "runs" / stamp
    output.mkdir(parents=True)
    rows = []
    summary = {"dataset": dataset, "model": args.model, "workMode": args.work_mode, "trials": rows}
    for index, batch in enumerate(batched(tasks, args.batch_size), 1):
        job = BENCH / "jobs" / stamp / f"batch-{index:03d}"
        before = image_ids() if args.prune_images else None
        try:
            status = run_batch(args, dataset, batch, job)
        finally:
            if before is not None:
                prune_task_images(batch, before)
        trials = read_trials(job)
        rows.extend(trials)
        temporary = output / "summary.tmp"
        temporary.write_text(json.dumps(summary, indent=2) + "\n")
        temporary.replace(output / "summary.json")
        if status or len(trials) != len(batch):
            print(f"Incomplete batch, see {job}", file=sys.stderr)
            print_table(rows)
            return status or 1
    print_table(rows)
    print(output / "summary.json")
    return int(any(row["error"] for row in rows))


if __name__ == "__main__":
    sys.exit(main())
