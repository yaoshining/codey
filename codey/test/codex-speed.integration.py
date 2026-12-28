"""Drive ordinary Codey RPC and the real macOS host entry using a mock fetch and fake OAuth."""
import base64
import json
import os
from pathlib import Path
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

repo = Path(__file__).resolve().parents[2]
fixture = Path(__file__).with_name("codex-speed-transport.mjs")
Rpc = runpy.run_path(str(repo / "codey/sandbox/macos/rpc.integration.py"))["Rpc"]
codex = "openai-codex"
model = "gpt-6.2-sol"
astra = "gpt-6.3-astra"


def items():
    path = Path(os.environ["CODEY_SPEED_RECORD"])
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def terminal_picker(binary, workspace, env):
    import pexpect

    flags = ["--offline", "--no-mcp", "--no-approve", "--no-session", "--provider", codex,
             "--model", model, "--thinking", "low"]
    before = len(items())
    with pexpect.spawn(binary, flags, cwd=str(workspace), env={**env, "TERM": "xterm-256color"},
                       encoding="utf-8", timeout=24, dimensions=(24, 80)) as tty:
        tty.expect_exact("描述你想完成的任务")
        tty.send("/codey-service-tier ultrafast\r")
        tty.expect_exact("请求 Ultrafast")
        tty.send("/codey-model " + astra + "\r")
        tty.expect_exact("下轮速度")
        tty.send("\x1b")
        tty.expect_exact("描述你想完成的任务")
        tty.send("/codey-model " + model + "\r")
        tty.expect_exact("[Ultrafast]")
        tty.send("\x1b")
        tty.expect_exact("描述你想完成的任务")
        assert len(items()) == before

        tty.send("/codey-model " + astra + "\r")
        tty.expect_exact("下轮速度")
        tty.send("\t\x1b[C\t\x1b[C")
        tty.expect_exact("[Fast]")
        tty.send("\r")
        tty.expect_exact("请求 Fast")
        tty.send("Use the selected tier\r")
        tty.expect_exact("confirmed Fast")
        tty.expect_exact("输入下一条消息")
        assert items()[before:] == [{"model": astra, "tier": "priority", "reasoning": "medium"}]
        tty.send("Next turn\r")
        tty.expect_exact("Synthetic speed response")
        assert items()[before + 1:] == [{"model": astra, "reasoning": "medium"}]
        tty.send("/quit\r")
        tty.expect(pexpect.EOF)
    print("PASS: terminal picker preview, cancellation, OAuth speed, model switch and one-turn reset")


def invoke(binary, args, workspace, env, native=False):
    with Rpc(binary, args, workspace, env) as rpc:
        state = rpc.request("get_state")
        if native:
            assert state["codeyServiceTierVersion"] == 1, state
            rpc.request("set_codey_service_tier", tier="unknown", succeeds=False)
        else:
            commands = rpc.request("get_commands")["commands"]
            assert next(c for c in commands if c["name"] == "codey-service-tier")["sourceInfo"]["path"] == "builtin:codey-codex-speed"
        rpc.request("set_model", provider=codex, modelId=model)
        rpc.request("set_thinking_level", level="high")

        def select(tier):
            if native:
                rpc.request("set_codey_service_tier", tier=tier)
            else:
                result = rpc.request("prompt", message="/codey-service-tier " + tier)
                assert result["disposition"] == "handled", result

        def prompt(tier, message, notice=None):
            old_frames, old_requests = len(rpc.seen), len(items())
            if tier is not None:
                select(tier)
            rpc.request("prompt", message=message)
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            evidence = rpc.seen[old_frames:]
            records = items()
            assert len(records) == old_requests + 1, (records, [f.get("message") for f in evidence if f.get("type") == "message_end" and f.get("message", {}).get("role") == "assistant"])
            prediction = tier if tier in ("priority", "ultrafast") else None
            assert records[-1] == {"model": rpc.request("get_state")["model"]["id"],
                                   "reasoning": "high", **({"tier": prediction} if prediction else {})}, records
            if notice:
                assert any(notice in str(frame.get("message")) for frame in evidence), evidence

        prompt("priority", "Confirm my requested tier", "confirmed Fast")
        prompt("ultrafast", "Please downgrade tier", "reported Standard")
        prompt("ultrafast", "Please confirm Ultrafast", "confirmed Ultrafast")
        prompt("priority", "Please return unknown tier", "did not confirm")
        prompt("priority", "Please reject tier", "HTTP 403")
        prompt("default", "Restore Standard")
        select("ultrafast")
        rpc.request("set_model", provider=codex, modelId="gpt-6-luna")
        rpc.request("set_thinking_level", level="high")
        if native:
            rpc.request("set_codey_service_tier", tier="ultrafast", succeeds=False)
        prompt(None, "Clean speed after model switch")
        rpc.request("set_model", provider=codex, modelId=astra)
        rpc.request("set_thinking_level", level="high")
        if native:
            rpc.request("set_codey_service_tier", tier="ultrafast", succeeds=False)
        prompt("priority", "Confirm Astra Fast", "confirmed Fast")
        prompt("default", "Restore Astra Standard")
        saved = state["sessionFile"]

    with Rpc(binary, [*args, "--session", saved], workspace, env) as rpc:
        assert rpc.request("get_state")["sessionFile"] == saved
        rpc.request("prompt", message="Resume without a speed")
        rpc.until(lambda frame: frame.get("type") == "agent_settled")
        assert "tier" not in items()[-1]


with tempfile.TemporaryDirectory(prefix="codey-speed-") as temp:
    root = Path(temp).resolve()
    home, workspace = root / "home", root / "workspace"
    agent = home / ".codey/agent"
    agent.mkdir(parents=True, mode=0o700)
    workspace.mkdir()
    claim = {"https://api.openai.com/auth": {"chatgpt_account_id": "synthetic-account"}}
    token = "e30." + base64.urlsafe_b64encode(json.dumps(claim).encode()).decode().rstrip("=") + ".fixture"
    auth = agent / "auth.json"
    auth.write_text(json.dumps({codex: {"type": "oauth", "access": token, "refresh": "synthetic-refresh",
                                        "expires": int(time.time() * 1000) + 3_600_000}}))
    agent.joinpath("settings.json").write_text(json.dumps({"transport": "sse", "cacheWarming": "off",
                       "defaultProvider": codex, "defaultModel": model, "retry": {"enabled": False}}))
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "CODEY_SPEED_RECORD": str(root / "requests")}
    os.environ["CODEY_SPEED_RECORD"] = env["CODEY_SPEED_RECORD"]
    binary = sys.argv[1] if len(sys.argv) > 1 else str(repo / "codey/bin/codey")
    passive = ["--codex-speed-capabilities", "--mode", "rpc", "--no-session", "--no-extensions",
               "--no-tools", "--no-mcp", "--no-approve", "--offline"]
    catalog = subprocess.check_output([binary, *passive], cwd=workspace, env=env)
    tiers = json.loads(catalog)["models"]
    assert tiers[model] == ["priority", "ultrafast"]
    assert tiers.get(astra) == ["priority"], tiers
    assert token not in catalog.decode()
    original = auth.read_text()
    auth.write_text(json.dumps({codex: {"type": "api_key", "key": "synthetic-api-key"}}))
    assert json.loads(subprocess.check_output([binary, "--codex-speed-capabilities"], cwd=workspace, env=env))["models"] == {}
    rpc_args = ["--mode", "rpc", "--offline", "--no-approve", "--no-mcp"]
    fixture_env = {**env, "NODE_OPTIONS": "--import=" + fixture.as_uri()}
    with Rpc(binary, [*rpc_args, "--no-session"], workspace, fixture_env) as rpc:
        rpc.request("set_model", provider=codex, modelId=model, succeeds=False)
        assert items() == []
    auth.write_text(original)
    invoke(binary, rpc_args, workspace, fixture_env)
    if "--terminal" in sys.argv[2:]:
        terminal_picker(binary, workspace, fixture_env)
    if sys.platform == "darwin":
        # The shipping launcher intentionally strips NODE_OPTIONS. Invoke its exact host module
        # with an out-of-band test preload, and still use a real Apple Seatbelt worker.
        wrapper = root / "native-test-launcher"
        installed = Path(binary).resolve().parents[2]
        resolver = installed / "packages/coding-agent/src/experimental/source-resolver.ts"
        terminal = installed / "codey/sandbox/macos/terminal.mjs"
        wrapper.write_text("#!/bin/sh\nexec " + shlex.join([shutil.which("node"), "--import", fixture.as_uri(),
                           "--import", resolver.as_uri(), str(terminal)]) + ' "$@"\n')
        wrapper.chmod(0o700)
        invoke(str(wrapper), ["--mode", "rpc", "--sandbox=workspace-write", "--native-auto"],
               workspace, env, native=True)
    print("PASS: synthetic OAuth catalog, wire tiers, backend confirmation/rejection, model and session reset")
