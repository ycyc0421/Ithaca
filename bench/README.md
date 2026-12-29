# Ithaca on Harbor 0.32.0

Run from the repository root with Docker, Python 3.12+, uv, pnpm and Node 24+ on PATH.

```sh
pnpm install --frozen-lockfile
uv venv --python 3.13 bench/.venv
uv pip install --python bench/.venv/bin/python 'harbor==0.32.0'
source bench/.venv/bin/activate
```

Set the model provider's `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. The default model is `openai/gpt-6-astra`. Run a smoke task, then sample five tasks from either benchmark.

```sh
python bench/run_rolling.py --dataset hello --limit 1
python bench/run_rolling.py --dataset tb4 --limit 5 --prune-images
python bench/run_rolling.py --dataset tb-science --limit 5 --prune-images
```

The runner also accepts `automation` and full Harbor dataset names with optional `@ref`. Use `--tasks name1,name2` to select specific tasks. For an A/B run, repeat the same selection with `--work-mode worktree_copy` and `--work-mode direct`. The former merges clean patches after worker completion. Direct workers write to the task directory immediately.

For a keyless Magpie gateway, bind the host proxy to an interface reachable from Docker. The adapter tries container loopback, then the Linux default gateway and `host.docker.internal`. Set `OPENAI_BASE_URL` or pass the endpoint explicitly.

```sh
python bench/run_rolling.py --dataset hello --limit 1 \
  --base-url http://127.0.0.1:3425/v1 --model-api openai-responses --allow-keyless
```

Use Harbor directly for additional agent options. Each task defaults to a 2,000,000-token budget and 200 turns.

```sh
PYTHONPATH=. harbor run -d harbor/hello-world --n-tasks 1 --jobs-dir bench/jobs \
  --agent-import-path bench.ithaca_agent:IthacaAgent --model openai/gpt-6-astra \
  --ak work_mode=worktree_copy --ak foreground_write=fork_only --ak join_mode=auto_clean \
  --ak max_tokens_budget=2000000 --ak max_turns_budget=200
```

## Runtime and results

The adapter caches the local sources and installed dependencies in `bench/.cache/`. It uses the container's Node 24+ or uploads the Linux x64 host binary to a compatible glibc image. The nvm fallback requires network access. Each container gets an isolated Ithaca home and a UTF-8 task file under `/tmp/harbor-ithaca/`.

Defaults are `--batch-size 2 --n-concurrent 1`. With `--prune-images`, the runner snapshots Docker image IDs before each batch and removes only new IDs matching that batch's declared task images or Harbor build tags. It preserves pre-existing images and volumes.

Harbor logs and per-trial `ithaca-result.json` files go under `bench/jobs/`. The runner updates `bench/runs/<timestamp>/summary.json` after each batch and prints a Markdown table. Input totals include cache reads and writes. Cache hit rate is cache reads divided by total input. Cost uses the model's reported USD total. Custom providers with zero configured prices report zero.
