"""Verify strict ACP v4 with real macOS processes and local model/gateway fixtures."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shlex
import socket
import subprocess
import sys
import tempfile
import time
from http.server import ThreadingHTTPServer
from threading import Thread

fixtures = runpy.run_path(str(Path(__file__).with_name("strict-bot-writable.integration.py")))
Acp, Gateway, commands, setup_home, write_skill, auth, tool, key, prompt = (
    fixtures[name] for name in ("Acp", "WritableGateway", "commands", "setup_home", "write_skill", "auth", "tool", "key", "prompt")
)
assert_mcp_startup_error = fixtures["assert_mcp_startup_error"]
capability = {"protocolVersion": 4, "backend": "darwin-host-managed", "accessScope": "host",
              "permissionSemantics": "host_full_access", "mcpIsolation": "gateway_only", "skillsIsolation": "allowlist_only",
              "hostNetwork": "allow", "localDevices": "allow"}
flags = ["acp", "--strict-bot", "--strict-bot-protocol=4", "--bot-access-scope=host", "--bot-runtime-mode=full-access"]
q = shlex.quote


def start_prompt(client, sid, label):
    client.next_id += 1
    request_id = client.next_id
    client.send({"jsonrpc": "2.0", "id": request_id, "method": "session/prompt", "params": {
        "sessionId": sid, "prompt": [{"type": "text", "text": label}],
    }})
    return request_id


def wait_until(predicate):
    deadline = time.monotonic() + 8
    while not predicate():
        assert time.monotonic() < deadline, "Timed out waiting for process state"
        time.sleep(0.02)


def run(binary, adb=None):
    with tempfile.TemporaryDirectory(prefix="codey-bot-host-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server:
        root = Path(temp).resolve()
        home, workspace = root / "home", root / "repo"
        home.mkdir()
        workspace.mkdir()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
        probe = subprocess.run([binary, "acp", "--probe-bot-capabilities"], env=env, cwd=workspace,
                               text=True, capture_output=True, check=True, timeout=5)
        mac = sys.platform == "darwin"
        actual = json.loads(probe.stdout)["strictHostAccess"]
        expected = {**capability, "platform": sys.platform, "status": "supported" if mac else "unsupported",
                    "runtimeModes": ["full-access"] if mac else [],
                    "reasons": [] if mac else ["sandbox_unsupported_platform"]}
        if mac and os.environ.get("CI") == "true" and actual == {
            **expected, "status": "unsupported", "runtimeModes": [], "reasons": ["host_managed_preflight_timeout"]
        }:
            # A busy source-checkout macOS runner may exhaust the public
            # probe's 2s budget while compiling its native helper. The timeout
            # must fail closed; require the real full-budget preflight before
            # continuing every v4 assertion. Never accept a backend failure.
            entry = Path(__file__).resolve().parents[1] / "bot-probe-entry.mjs"
            preflight = subprocess.run(["node", str(entry), "--host-managed-preflight"], env=env,
                                       cwd=workspace, text=True, capture_output=True, timeout=60)
            assert preflight.returncode == 0, preflight.stderr
            print("PASS: timed-out public host probe failed closed; full-budget real cleanup preflight passed")
        else:
            assert actual == expected, actual
        assert not list(home.iterdir()) and not list(workspace.iterdir())
        print("PASS: v4 capability, no discovery or session side effects")
        base = f"http://127.0.0.1:{server.server_port}"
        manifest = root / "allowed.json"
        manifest.write_text("[]")
        manifest.chmod(0o600)
        complete = [*flags, f"--workspace={workspace}", f"--allowed-skills-file={manifest}", f"--bot-mcp-gateway={base}"]

        def reject(args, reason):
            proc = subprocess.run([binary, *args], env=env, cwd=workspace, input="", text=True, capture_output=True, timeout=15)
            assert proc.returncode != 0 and reason in proc.stderr and not proc.stdout, (args, proc)

        if not mac:
            reject(complete, "requires macOS")
            return
        for index in range(len(complete)):
            reject(complete[:index] + complete[index + 1:], "Strict Bot host access requires")
        for mode in ("read-only", "approval-required", "auto-accept-edits", "auto", "unknown"):
            reject([*complete[:4], f"--bot-runtime-mode={mode}", *complete[5:]], "Strict Bot host access requires")
        for protocol in (1, 2, 3):
            reject([*complete[:2], f"--strict-bot-protocol={protocol}", *complete[3:]], "Strict Bot host access requires")
        for arg in ("--sandbox=read-only", "--sandbox=workspace-write", "--acp-plan", "--acp-permissions", "--strict-bot-protocol=3"):
            reject([*complete, arg], "Strict Bot host access requires")
        reject([*complete[:3], "--bot-access-scope=workspace", *complete[4:]], "Strict Bot host access requires")
        reject([*complete[:-1], f"--bot-mcp-gateway={base}/mcp"], "must be an HTTP(S) origin")
        reject([*complete[:5], "--workspace=.", *complete[6:]], "canonical --workspace")
        alias = root / "alias"
        alias.symlink_to(workspace, target_is_directory=True)
        reject([*complete[:5], f"--workspace={alias}", *complete[6:]], "canonical --workspace")
        print("PASS: v4 requires explicit ACP, protocol, host scope, full-access, canonical workspace, private manifest and gateway")

        setup_home(home, workspace, base)
        Thread(target=server.serve_forever, daemon=True).start()
        skill = write_skill(root / "external", "chosen", "Approved fixture", "PINNED_HOST_SKILL $ARGUMENTS")
        large = write_skill(root / "external", "large", "Expansion fixture", "$ARGUMENTS " * 600)

        def pinned(name, path):
            return {"name": name, "path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}

        chosen = pinned("chosen", skill)
        manifest.write_text(json.dumps([{key: value for key, value in chosen.items() if key != "sha256"}]))
        reject(complete, "every host-access skill requires a trusted sha256 digest")
        manifest.write_text(json.dumps([{**chosen, "sha256": "0" * 64}]))
        reject(complete, "with its trusted sha256 digest")
        with large.open("a") as stream:
            stream.write("x" * (128 * 1024 + 1 - large.stat().st_size))
        manifest.write_text(json.dumps([pinned("large", large)]))
        reject(complete, "at most 128 KiB")
        with large.open("r+b") as stream:
            stream.truncate(128 * 1024)
        manifest.write_text(json.dumps([chosen, pinned("large", large)]))
        manifest.chmod(0o644)
        reject(complete, "Invalid --allowed-skills-file")
        manifest.chmod(0o600)
        in_workspace = workspace / "allowed.json"
        in_workspace.write_text("[]")
        in_workspace.chmod(0o600)
        reject([*complete[:6], f"--allowed-skills-file={in_workspace}", complete[-1]], "must be outside writable roots")
        print("PASS: all allowlisted Skills, including external paths, are private and require matching SHA-256 and the 128 KiB file limit")

        gateway = {"type": "http", "name": "gateway", "url": base + "/mcp/up/fixture",
                   "headers": [{"name": "Authorization", "value": auth}]}
        connected = {"cwd": str(workspace), "mcpServers": [gateway]}
        outside = root / "outside"
        outside.write_text("original")
        node = "\n".join([
            'const assert = require("node:assert/strict");',
            'const { appendFileSync } = require("node:fs");',
            f'assert.throws(() => appendFileSync({json.dumps(str(outside))}, "no"), {{ code: "EPERM" }});',
            f'const conn = require("node:net").connect({server.server_port}, "127.0.0.1");',
            'conn.once("connect", () => { throw new Error("Unexpected TCP connection"); });',
            'conn.once("error", (error) => { assert.equal(error.code, "EPERM"); console.log("outside write: EPERM; TCP: EPERM"); });',
        ])
        Gateway.calls = {
            "network and cwd": ("bash", {"command": f'test "$(/usr/bin/id -u)" = {os.getuid()} && '
                f'test "$(/bin/pwd -P)" = {q(str(workspace))} && test "$HOME" = {q(str(home))} && '
                f"/usr/bin/curl --fail --silent --noproxy '*' --max-time 2 {base}/probe && echo HOST_OK"}),
            "write outside": ("write", {"path": str(outside), "content": "host write"}),
            "gateway": (tool, {"query": "fixture"}),
            "seatbelt boundary": ("bash", {"command": f"node -e {q(node)}"}),
        }
        if adb:
            Gateway.calls["device listing"] = ("bash", {"command": f"{q(adb)} devices -l"})
        for label, tail in {"completion": "exit 0", "cancel": "exec /bin/sleep 30", "close": "exec /bin/sleep 30",
                            "sigterm": "exec /bin/sleep 30"}.items():
            detach = f"POSIX::setsid() > 0 or die $!; open my $pid, '>', '{label}-detached' or die $!; print $pid $$; close $pid; sleep 30"
            Gateway.calls[label] = ("bash", {"command": f"/bin/sleep 30 & printf '%s' \"$!\" > {label}-group; "
                f"/usr/bin/env -i /usr/bin/perl -MPOSIX -e {q(detach)} & "
                f"while [[ ! -s {label}-detached ]]; do /bin/sleep 0.02; done; {tail}"})

        def job_pids(label):
            paths = [workspace / f"{label}-{suffix}" for suffix in ("group", "detached")]
            wait_until(lambda: all(path.exists() and path.stat().st_size > 0 for path in paths))
            return [int(path.read_text()) for path in paths]

        def reaped(pids):
            result = subprocess.run(["/bin/ps", "-o", "state=", "-p", ",".join(map(str, pids))], text=True, capture_output=True)
            assert not result.stderr, result.stderr
            return all(state.startswith(("Z", "X")) for state in result.stdout.split())

        def initialize(client):
            reply = client.request("initialize", protocolVersion=1, clientInfo={"name": "t3-code-provider-test"})
            assert reply["protocolVersion"] == 1
            caps = reply["agentCapabilities"]
            assert caps["mcpCapabilities"] == {"http": True, "sse": False}
            assert caps["_meta"] == {key: {"modes": ["full-access"]}, "y3BotStrict": {
                **capability, "runtimeMode": "full-access", "workspace": str(workspace), "workerNetwork": "deny", "httpMcp": True,
            }}, caps
            return caps["_meta"]["y3BotStrict"]

        with Acp(binary, complete, workspace, env) as client:
            print("ATTESTATION: " + json.dumps(initialize(client), separators=(",", ":")))
            for route in ([], [{**gateway, "type": "stdio", "command": "/usr/bin/false"}],
                          *[[{**gateway, "url": url}] for url in (base + "/ambient", base + "/mcp/up/x/../fixture",
                            base + "/mcp/up/fixture?query=wrong", "http://localhost/mcp")]):
                assert client.request("session/new", cwd=str(workspace), mcpServers=route, succeeds=False)["code"] == -32602
            assert not Gateway.gateway_requests
            for path, builtin in (("/mcp", True), ("/mcp/up/fixture", False)):
                start = len(client.seen)
                Gateway.startup_failure = (path, "initialize", 503)
                error = client.request("session/new", **{**connected, "mcpServers": [{**gateway, "url": base + path}]}, succeeds=False)
                assert_mcp_startup_error(error, "initialize", "http_error", builtin=builtin, http_status=503, retryable=True)
                assert not any(frame.get("method") == "session/update" for frame in client.seen[start:])
            assert not Gateway.model_requests
            Gateway.startup_failure = None
            client.request("session/new", **{**connected, "cwd": str(root)}, succeeds=False)
            sid = client.request("session/new", **connected)["sessionId"]
            assert commands(client) == {"$chosen", "$large", "$project-skills"}
            client.request("session/load", sessionId=sid, cwd=str(workspace), mcpServers=[], succeeds=False)
            client.request("_" + key + "/setMode", sessionId=sid, mode="approval-required", succeeds=False)
            assert "not in" in prompt(client, sid, "$project-skill", succeeds=False)["message"]
            assert "128 KiB" in prompt(client, sid, "$large " + ("x" * 250), succeeds=False)["message"]
            skill.write_text(skill.read_text().replace("PINNED_HOST_SKILL", "REPLACEMENT"))
            prompt(client, sid, "$chosen fixture")
            assert "PINNED_HOST_SKILL fixture" in str(Gateway.model_requests[-1])
            assert "REPLACEMENT" not in str(Gateway.model_requests[-1])
            prompt(client, sid, "gateway")
            assert "GATEWAY_OK" in Gateway.tool_result
            assert all(path in {"/mcp", gateway["url"].removeprefix(base)} for path, *_ in Gateway.gateway_requests)
            assert auth not in str(Gateway.model_requests)
            assert not any(frame.get("method") == "session/request_permission" for frame in client.seen)
            print("PASS: exact attestation, gateway-only MCP (new and load), no ambient discovery, frozen Skill bytes and 128 KiB expansion cap")

            prompt(client, sid, "network and cwd")
            assert "HOST_OK" in Gateway.tool_result, Gateway.tool_result
            prompt(client, sid, "write outside")
            assert outside.read_text() == "host write"
            print("PASS: host UID, HOME, cwd, network and out-of-workspace file tools")
            if adb:
                prompt(client, sid, "device listing")
                assert "List of devices attached" in Gateway.tool_result and "Command exited with code" not in Gateway.tool_result, Gateway.tool_result
                print("ADB devices -l (v4): " + Gateway.tool_result)

            with subprocess.Popen(["/bin/sleep", "30"], cwd=workspace, env=env) as unrelated:
                try:
                    prompt(client, sid, "completion")
                    assert reaped(job_pids("completion"))
                    request_id = start_prompt(client, sid, "cancel")
                    pids = job_pids("cancel")
                    client.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                    assert client.until(lambda frame: frame.get("id") == request_id)["result"] == {"stopReason": "cancelled"}
                    assert reaped(pids)
                    start_prompt(client, sid, "close")
                    pids = job_pids("close")
                    assert client.request("session/close", sessionId=sid) == {}
                    assert reaped(pids)
                    assert "No active strict host grant" in client.request("session/new", **connected, succeeds=False)["message"]
                    assert unrelated.poll() is None
                finally:
                    if unrelated.poll() is None:
                        unrelated.terminate()
        skill.write_text(skill.read_text().replace("REPLACEMENT", "PINNED_HOST_SKILL"))
        with Acp(binary, complete, workspace, env) as client:
            initialize(client)
            sid = client.request("session/new", **connected)["sessionId"]
            start_prompt(client, sid, "sigterm")
            pids = job_pids("sigterm")
            client.process.terminate()
        assert reaped(pids)
        print("PASS: completion, cancel, session close and SIGTERM reap both groups and setsid descendants; unrelated process survives")

        v3 = [*complete[:2], "--strict-bot-protocol=3", "--sandbox=workspace-write", *complete[4:6], complete[-1]]
        with Acp(binary, v3, workspace, env) as client:
            attestation = client.request("initialize", protocolVersion=1)["agentCapabilities"]["_meta"]["y3BotStrict"]
            assert (attestation["protocolVersion"], attestation["runtimeMode"], attestation["permissionSemantics"]) == (
                3, "full-access", "workspace_bound")
            assert "accessScope" not in attestation
            sid = client.request("session/new", **connected)["sessionId"]
            prompt(client, sid, "seatbelt boundary")
            assert "outside write: EPERM; TCP: EPERM" in Gateway.tool_result, Gateway.tool_result
            assert outside.read_text() == "host write"
        print("PASS: v3 full-access workspace-bound Seatbelt — outside write: EPERM; TCP: EPERM")


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).resolve()), sys.argv[2] if len(sys.argv) > 2 else None)
