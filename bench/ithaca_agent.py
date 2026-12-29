"""Run the local Ithaca checkout in a Harbor 0.32 installed-agent environment."""

import asyncio
import gzip
import hashlib
import json
import platform
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from harbor.agents.agent_auth_resolution import ModelConnectionSpec
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from pydantic import PositiveInt

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "bench/.cache"
REMOTE = "/tmp/harbor-ithaca"
HOME_DIR = f"{REMOTE}/home"
RESULT = "ithaca-result.json"
NODE_CHECK = """node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'"""
NODE_PATH = f'export PATH="{REMOTE}:$PATH"'

ModelApi = Literal[
    "openai-responses", "openai-completions", "anthropic-messages", "google-generative-ai"
]


class IthacaAgentOptions(InstalledAgentOptions):
    work_mode: Literal["worktree_copy", "virtual_overlay", "direct"] = "worktree_copy"
    foreground_write: Literal["fork_only", "auto_fold"] = "fork_only"
    join_mode: Literal["auto_clean", "review"] = "auto_clean"
    model_api: ModelApi | None = None
    api_key_env: str | None = None
    allow_keyless: bool = False
    max_tokens_budget: PositiveInt = 2_000_000
    max_turns_budget: PositiveInt = 200


def _normalize(info: tarfile.TarInfo) -> tarfile.TarInfo:
    info.uid = info.gid = info.mtime = 0
    info.uname = info.gname = ""
    return info


def runtime_archive() -> Path:
    """Preserve pnpm's relative symlinks. Publish only complete archives."""
    if not (ROOT / "node_modules/@earendil-works/pi-ai").is_dir():
        raise RuntimeError("Run pnpm install --frozen-lockfile in the Ithaca checkout")
    CACHE.mkdir(exist_ok=True)
    archive = CACHE / "ithaca-runtime.tar.gz"
    stamp = CACHE / "ithaca-runtime.sha256"
    files = [ROOT / "package.json", ROOT / "tsconfig.json"]
    for folder in ("src", "node_modules"):
        files.extend(sorted((ROOT / folder).rglob("*")))
    digest = hashlib.sha256()
    for path in files:
        stat = path.lstat()
        digest.update(f"{path.relative_to(ROOT)}:{stat.st_mode}:{stat.st_size}:{stat.st_mtime_ns}\n".encode())
    signature = digest.hexdigest()
    if archive.is_file() and stamp.is_file() and stamp.read_text() == signature:
        return archive

    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        staged = Path(tmp) / archive.name
        with staged.open("wb") as raw, gzip.GzipFile(
            filename="", fileobj=raw, mode="wb", mtime=0, compresslevel=1
        ) as stream, tarfile.open(fileobj=stream, mode="w|") as tar:
            for path in files:
                tar.add(path, arcname=path.relative_to(ROOT), recursive=False, filter=_normalize)
        staged.replace(archive)
        (Path(tmp) / stamp.name).write_text(signature)
        (Path(tmp) / stamp.name).replace(stamp)
    return archive


def host_node() -> Path | None:
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        return None
    node = shutil.which("node")
    if not node:
        return None
    version = subprocess.check_output([node, "-p", "process.versions.node"], text=True)
    return Path(node).resolve() if int(version.split(".")[0]) >= 24 else None


# Minimal task images often omit iproute2. /proc/net/route encodes IPv4
# gateways in little-endian order on Linux x86_64.
PROBE = r"""
const net = require("node:net");
const fs = require("node:fs");
const port = Number(process.argv[1]);
async function reachable(host) {
  return new Promise(resolve => {
    const socket = net.createConnection({host, port});
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1200, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("connect", () => finish(true));
  });
}
(async () => {
  if (await reachable("127.0.0.1")) return console.log("127.0.0.1");
  if (fs.existsSync("/proc/net/route")) {
    for (const line of fs.readFileSync("/proc/net/route", "utf8").split("\n")) {
      const [, destination, gateway] = line.split(/\s+/);
      if (destination !== "00000000" || !gateway || gateway === "00000000") continue;
      const ip = [...Buffer.from(gateway, "hex").reverse()].join(".");
      if (await reachable(ip)) return console.log(ip);
    }
  }
  if (await reachable("host.docker.internal")) return console.log("host.docker.internal");
  throw new Error("Gateway unreachable. Bind the proxy to a Docker-accessible interface.");
})();
"""


class IthacaAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = ModelConnectionSpec(base_url_destination_names={"default": None})
    options_model = IthacaAgentOptions
    options: IthacaAgentOptions

    @staticmethod
    def name() -> str:
        return "ithaca"

    async def install(self, environment: BaseEnvironment) -> None:
        archive = await asyncio.to_thread(runtime_archive)
        await self.exec_as_agent(environment, f"mkdir -p {REMOTE}/app {HOME_DIR}")
        await self._upload_agent_owned_file(environment, archive, f"{REMOTE}/{archive.name}")
        await self.exec_as_agent(
            environment,
            f"tar -xzf {REMOTE}/{archive.name} -C {REMOTE}/app && rm {REMOTE}/{archive.name}",
        )
        if (await environment.exec(command=NODE_CHECK)).return_code:
            node = host_node()
            compatible = 'test "$(uname -m)" = x86_64 && getconf GNU_LIBC_VERSION'
            if node and (await environment.exec(command=compatible)).return_code == 0:
                await self._upload_agent_owned_file(environment, node, f"{REMOTE}/node")
                await self.exec_as_agent(environment, f"chmod 755 {REMOTE}/node")
            if (await environment.exec(command=f"{NODE_PATH}; {NODE_CHECK}")).return_code:
                await self.ensure_system_dependencies(environment, ("curl",))
                await self.exec_as_agent(
                    environment,
                    f'{nvm_node_install_snippet(24)} && ln -sf "$(command -v node)" {REMOTE}/node',
                )
        await self.exec_as_agent(environment, f"{NODE_PATH}; {NODE_CHECK} && node -v")

    async def _endpoint(self, environment: BaseEnvironment, url: str) -> str:
        parsed = urlsplit(url)
        if parsed.hostname not in ("127.0.0.1", "localhost"):
            return url
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        result = await self.exec_as_agent(
            environment, f"{NODE_PATH}; node -e {shlex.quote(PROBE)} {port}"
        )
        return parsed._replace(netloc=f"{result.stdout.strip()}:{port}").geturl()

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        provider, _, model_id = (self.model_name or "").partition("/")
        if not provider or not model_id:
            raise ValueError("Expected provider/model-id")
        opts = self.options
        access = self.model_connection
        defaults = {
            "openai": ("openai-responses", "OPENAI_API_KEY", "https://api.openai.com/v1"),
            "anthropic": ("anthropic-messages", "ANTHROPIC_API_KEY", "https://api.anthropic.com"),
            "google": ("google-generative-ai", "GEMINI_API_KEY", "https://generativelanguage.googleapis.com/v1beta"),
        }
        if provider == "gemini":
            provider = "google"
        api, key_name, default_url = defaults.get(provider, ("openai-completions", "OPENAI_API_KEY", None))
        endpoint = opts.base_url or access.execution_base_url
        if provider == "openai":
            endpoint = endpoint or self._get_env("OPENAI_BASE_URL")
        key = None
        if opts.api_key_env:
            key = self._get_env(opts.api_key_env)
        elif not opts.allow_keyless:
            key = access.api_key or self._get_env(key_name)
        if not key and not opts.allow_keyless:
            raise ValueError(f"Missing {opts.api_key_env or key_name} for {provider}")
        env = {"ITHACA_HOME": HOME_DIR}
        if key:
            env[key_name] = key
        config: dict[str, object] = {
            "budgetLimit": {"maxTokens": opts.max_tokens_budget, "maxTurns": opts.max_turns_budget},
        }
        if endpoint or opts.model_api or opts.allow_keyless:
            if not endpoint and not default_url:
                raise ValueError("A custom provider requires base_url")
            config["providers"] = {
                provider: {
                    "baseUrl": await self._endpoint(environment, endpoint or default_url),
                    "api": opts.model_api or api,
                    "apiKeyEnv": key_name,
                    "allowKeyless": opts.allow_keyless,
                    "models": [model_id],
                }
            }
        await self._upload_config_text(
            environment, content=json.dumps(config), remote_path=f"{HOME_DIR}/config.json", filename="config.json"
        )
        await self._upload_config_text(
            environment, content=instruction, remote_path=f"{REMOTE}/task.md", filename="task.md"
        )
        args = shlex.join([
            "--model", f"{provider}/{model_id}", "--work-mode", opts.work_mode,
            "--foreground-write", opts.foreground_write, "--join-mode", opts.join_mode,
            "--task-file", f"{REMOTE}/task.md", "--result-json", str(self.environment_logs_dir / RESULT),
        ])
        await self.exec_as_agent(
            environment,
            f'{NODE_PATH}; node {REMOTE}/app/src/cli/main.ts --home {HOME_DIR} --workspace "$(pwd)" {args}',
            env=env,
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        path = self.logs_dir / RESULT
        if not path.is_file():
            return
        result = json.loads(path.read_text())
        usage = result["usage"]
        context.n_input_tokens = usage["totalInputTokens"]
        context.n_cache_tokens = usage["cacheReadTokens"]
        context.n_output_tokens = usage["outputTokens"]
        context.cost_usd = usage["costUsd"]
        context.metadata = result
