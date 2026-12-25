import json
import os
import shlex
from pathlib import Path
from typing import ClassVar, override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

import features
from manifest import CONTEXT_FIELDS, ROOT, SOURCES

REMOTE_DIR = "/tmp/keel"
REMOTE_AGENT_PATH = f"{REMOTE_DIR}/agent.ts"
REMOTE_PROFILE = f"{REMOTE_DIR}/profile.json"
DEFAULT_BASE_URL = "http://host.docker.internal:11434/v1"
LOAD_NVM = '. "$HOME/.nvm/nvm.sh"'
USAGE_FILE = "usage.json"


def _skills_enabled() -> bool:
    """Return True when KEEL_FEATURES contains +skills_support or the all token."""
    import re
    tokens = {t for t in re.split(r"[\s,]+", os.environ.get("KEEL_FEATURES", "")) if t}
    return "+skills_support" in tokens or "skills_support" in tokens or "all" in tokens


class KeelAgent(BaseInstalledAgent):
    # Default capabilities: skills off so Harbor marks skill-requiring tasks as unsupported.
    # When KEEL_FEATURES=+skills_support is set, the instance overrides this to skills=True.
    capabilities: ClassVar[AgentCapabilities] = AgentCapabilities(base_url=True)

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)
        # Override per-instance so Harbor's self.agent.capabilities check is dynamic.
        object.__setattr__(
            self,
            "capabilities",
            AgentCapabilities(base_url=True, skills=_skills_enabled()),
        )

    @staticmethod
    @override
    def name() -> str:
        return "keel"

    @override
    def get_version_command(self) -> str | None:
        return f"{LOAD_NVM}; node --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl",))
        await self.exec_as_agent(environment, command=f"set -euo pipefail; {nvm_node_install_snippet()}")

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        features.profile()
        await self.exec_as_root(environment, command="mkdir -p /tmp/keel/features /tmp/keel/protocols && chmod -R 777 /tmp/keel")
        for path in SOURCES:
            await environment.upload_file(path, f"{REMOTE_DIR}/{path.relative_to(ROOT)}")
        if features.profile_path():
            await environment.upload_file(features.profile_path(), REMOTE_PROFILE)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            usage = json.loads((self.logs_dir / USAGE_FILE).read_text())
        except (OSError, ValueError):
            return
        context.n_input_tokens = usage.get("input_tokens")
        context.n_cache_tokens = usage.get("cache_read_tokens")
        context.n_output_tokens = usage.get("output_tokens")
        context.metadata = {"steps": usage.get("steps"), "cache_write_tokens": usage.get("cache_write_tokens")}
        context.metadata.update({key: usage[key] for key in CONTEXT_FIELDS if key in usage})

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        if not self.model_name:
            raise ValueError("pass a model, e.g. -m ollama/qwen3-coder:30b")
        settings = features.profile()
        url = features.base_url(settings, DEFAULT_BASE_URL)
        config = f"--config {REMOTE_PROFILE} -- " if settings else ""
        env = {
            **({"BASE_URL": url} if url else {}),
            "MODEL": self.model_name.split("/", 1)[-1],
            "FEATURES": os.environ.get("KEEL_FEATURES", ""),
            "TRACE_DIR": "/logs/agent/traces",
            "EXPERIMENT_ID": os.environ.get("TRIAL", "harbor"),
            "TRACE_PROVIDER": self.model_name.split("/", 1)[0],
            "USAGE_FILE": f"/logs/agent/{USAGE_FILE}",
            **features.overrides(settings),
        }
        if os.environ.get("KEEL_API_KEY"):
            env["API_KEY"] = os.environ["KEEL_API_KEY"]
        if getattr(self, "skills_dir", None):
            env["SKILLS_DIR"] = self.skills_dir
        await self.exec_as_agent(
            environment,
            command=(
                f"{LOAD_NVM}; "
                f"node {REMOTE_AGENT_PATH} {config}{shlex.quote(instruction)} "
                "2>&1 | tee /logs/agent/keel.txt"
            ),
            env=env,
        )
