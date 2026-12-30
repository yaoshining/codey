"""Verify strict Bot v2 over ACP against macOS Seatbelt, a local model and a local MCP gateway."""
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

fixtures = runpy.run_path(str(Path(__file__).with_name("strict-bot.integration.py")))
Acp, GatewayAndModel, commands, setup_home, write_skill, auth, tool, key = (
    fixtures[name] for name in ("Acp", "GatewayAndModel", "commands", "setup_home", "write_skill", "auth", "tool", "key")
)
assert_mcp_startup_error = fixtures["assert_mcp_startup_error"]
flags = ["acp", "--strict-bot", "--strict-bot-protocol=2", "--sandbox=workspace-write",
         "--bot-runtime-mode=approval-required"]
capability = {"protocolVersion": 2, "sandbox": "workspace-write", "backend": "darwin-seatbelt",
              "approval": "acp_request_permission_once", "approvalTools": ["edit", "write", "bash", "mcp"],
              "mcpIsolation": "gateway_only", "skillsIsolation": "allowlist_only", "workerNetwork": "deny"}


class WritableGateway(GatewayAndModel):
    allowed_paths = {"/mcp/up/fixture"}
    redirect_path = "/mcp"


def attestation(client, workspace, gateway=False):
    reply = client.request("initialize", protocolVersion=1, clientCapabilities={
        "terminal": True, "fs": {"readTextFile": True, "writeTextFile": True},
    })
    caps = reply["agentCapabilities"]
    assert reply["protocolVersion"] == 1
    assert caps["_meta"] == {key: {"modes": ["approval-required"]}, "y3BotStrict": {
        **capability, "workspace": str(workspace), "runtimeMode": "approval-required",
    }}, caps
    assert caps["mcpCapabilities"] == {"http": gateway, "sse": False}


def start_call(client, sid, message):
    client.next_id += 1
    prompt_id = client.next_id
    client.send({"jsonrpc": "2.0", "id": prompt_id, "method": "session/prompt", "params": {
        "sessionId": sid, "prompt": [{"type": "text", "text": message}],
    }})
    request = client.until(lambda frame: frame.get("method") == "session/request_permission" or frame.get("id") == prompt_id)
    assert request.get("method") == "session/request_permission", request
    assert request["jsonrpc"] == "2.0" and isinstance(request["id"], str)
    params = request["params"]
    assert params["sessionId"] == sid
    assert [(option["kind"], option["optionId"]) for option in params["options"]] == [
        ("allow_once", "allow_once"), ("reject_once", "reject_once"),
    ]
    call = params["toolCall"]
    name, args = WritableGateway.calls[message]
    kind = {"edit": "edit", "write": "edit", "bash": "execute"}.get(name, "other")
    assert call["toolCallId"] and call["title"] == call["name"] == name and call["status"] == "pending"
    assert call["kind"] == kind and call["rawInput"] == args, call
    if kind == "edit":
        assert Path(call["locations"][0]["path"]).is_absolute()
    return prompt_id, request["id"]


def decision(request_id, choice):
    return {"jsonrpc": "2.0", "id": request_id, "result": {"outcome": (
        {"outcome": "cancelled"} if choice == "cancelled" else {"outcome": "selected", "optionId": choice}
    )}}


def finish_call(client, prompt_id, stop="end_turn"):
    reply = client.until(lambda frame: frame.get("id") == prompt_id)
    assert reply.get("result") == {"stopReason": stop}, reply


def prompt(client, sid, text, succeeds=True):
    return client.request("session/prompt", sessionId=sid, succeeds=succeeds, prompt=[{"type": "text", "text": text}])


def run(binary):
    with tempfile.TemporaryDirectory(prefix="codey-bot-write-") as temp:
        root = Path(temp).resolve()
        home, workspace, other = (root / name for name in ("home", "project", "other"))
        for folder in (home, workspace, other):
            folder.mkdir()
        host_path_entry = str(root / "host-path-entry")
        env = {"HOME": str(home), "PATH": os.environ["PATH"] + os.pathsep + host_path_entry, "PI_SKIP_VERSION_CHECK": "1",
               "CODEY_FIXTURE_SECRET": "host-env-secret", "T3_ACP_MCP_AUTHORIZATION": auth}
        bound = [*flags, f"--workspace={workspace}"]
        probe = subprocess.run([binary, "acp", "--probe-bot-capabilities"], env=env, cwd=workspace,
                               text=True, capture_output=True, check=True, timeout=24)
        v1 = json.loads(probe.stdout)
        v2 = v1.pop("strictWritable")
        v3 = v1.pop("strictPermissions")
        v1.pop("strictHostAccess")
        mac = sys.platform == "darwin"
        assert v1 == {"protocolVersion": 1, "platform": sys.platform, "readOnlySandbox": "supported" if mac else "unavailable",
                      "mcpIsolation": "gateway_only", "skillsIsolation": "allowlist_only",
                      "reasons": [] if mac else ["sandbox_unsupported_platform"]}, probe
        expected = {**capability, "status": "supported" if mac else "unavailable",
                    "runtimeModes": ["approval-required"] if mac else [],
                    "reasons": [] if mac else ["sandbox_unsupported_platform"]}
        # A busy CI host may exhaust the optional deadline; real startup below still must succeed.
        assert v2 == expected or (mac and v2 == {**expected, "status": "unavailable", "runtimeModes": [],
                                                 "reasons": ["writable_sandbox_preflight_timeout"]}), probe
        assert v3 == {**v2, "protocolVersion": 3, "approval": "bounded_permission_modes", "permissionSemantics": "workspace_bound",
                      "runtimeModes": ["approval-required", "auto-accept-edits", "auto", "full-access"] if v2["status"] == "supported" else []}, v3
        assert not list(home.iterdir()) and not list(workspace.iterdir())
        print("PASS: v1-compatible capability probe and v2 support")
        if not mac:
            response = subprocess.run([binary, *bound], env=env, cwd=workspace, input="", text=True, capture_output=True, timeout=20)
            assert response.returncode != 0 and "Seatbelt" in response.stderr, response
            return

        for bad in [flags, bound[:1] + bound[2:], bound[:3] + bound[4:], bound[:4] + bound[5:],
                    [*bound, "--sandbox=read-only"], [*bound, "--strict-bot-protocol=4"],
                    [*bound, "--acp-plan"], [*bound, "--acp-permissions"],
                    *[[*bound, f"--bot-runtime-mode={mode}"] for mode in ("auto-accept-edits", "auto", "full-access", "bogus")],
                    *[[*bound, f"--bot-mcp-gateway={value}"] for value in (
                        "https://secret@localhost", "https://localhost/mcp", "https://localhost/..",
                        "https://localhost?", " https://localhost", "file:///tmp/gateway",
                    )]]:
            failed = subprocess.run([binary, *bad], env=env, cwd=workspace, input="", text=True, capture_output=True, timeout=20)
            assert failed.returncode != 0, (bad, failed)
        outside = other / "outside"
        outside.write_text("outside")
        hardlink = workspace / "hardlink"
        os.link(outside, hardlink)
        with Acp(binary, bound, workspace, env) as client:
            assert client.request("initialize", protocolVersion=1, succeeds=False)["code"] == -32603
        hardlink.unlink()
        (workspace / ".git").symlink_to(other, target_is_directory=True)
        with Acp(binary, bound, workspace, env) as client:
            assert client.request("initialize", protocolVersion=1, succeeds=False)["code"] == -32603
        (workspace / ".git").unlink()
        print("PASS: invalid launch options and unsafe workspaces fail closed")

        with (ThreadingHTTPServer(("127.0.0.1", 0), WritableGateway) as server,
              socket.create_server(("127.0.0.1", 0)) as node_listener):
            Thread(target=server.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{server.server_port}"
            setup_home(home, workspace, base)
            (workspace / "escape").symlink_to(outside)
            note, git, credential = workspace / "note", workspace / ".git/fixture", workspace / ".env"
            git.parent.mkdir()
            git.write_text("git")
            credential.write_text("workspace-credential")
            host_auth = home / ".codey/agent/auth.json"
            host_auth.write_text("{}")
            approved = write_skill(root / "approved", "chosen", "Approved fixture", "FROZEN_SKILL $ARGUMENTS")
            manifest = root / "skills.json"
            manifest.write_text(json.dumps([{"name": "chosen", "path": str(approved)}]))
            manifest.chmod(0o600)
            public_manifest = root / "public.json"
            public_manifest.write_text("[]")
            public_manifest.chmod(0o644)
            for path in (public_manifest, workspace / "manifest.json"):
                if path.parent == workspace:
                    path.write_text("[]")
                    path.chmod(0o600)
                failed = subprocess.run([binary, *bound, f"--allowed-skills-file={path}"], env=env, cwd=workspace,
                                        input="", text=True, capture_output=True, timeout=20)
                assert failed.returncode != 0, failed

            gateway = {"name": "gateway", "type": "http", "url": base + "/mcp/up/fixture",
                       "headers": [{"name": "Authorization", "value": auth}]}
            empty = {"cwd": str(workspace), "mcpServers": []}
            connected = {**empty, "mcpServers": [gateway]}
            q = shlex.quote
            pinned = write_skill(workspace / "pinned", "pinned", "Pinned fixture", "TRUSTED_WORKSPACE_SKILL $ARGUMENTS")
            # Regression: a pinned skill larger than the former 48/64 KiB limits must load and run.
            with pinned.open("a") as stream:
                stream.write("x" * (84729 - pinned.stat().st_size))
            assert pinned.stat().st_size == 84729
            pinned_entry = {"name": "pinned", "path": str(pinned)}
            pinned_manifest = root / "pinned-skills.json"
            pinned_manifest.write_text(json.dumps([pinned_entry]))
            pinned_manifest.chmod(0o600)
            pinned_launch = [*bound, f"--allowed-skills-file={pinned_manifest}"]
            failed = subprocess.run([binary, *pinned_launch], env=env, cwd=workspace,
                                    input="", text=True, capture_output=True, timeout=20)
            assert failed.returncode != 0 and "requires a trusted sha256" in failed.stderr, failed
            def sized_skill(name, size):
                skill = write_skill(workspace / "pinned", name, "Sized fixture", f"{name.upper()} $ARGUMENTS")
                with skill.open("a") as stream:
                    stream.write("x" * (size - skill.stat().st_size))
                assert skill.stat().st_size == size
                return {"name": name, "path": str(skill), "sha256": hashlib.sha256(skill.read_bytes()).hexdigest()}

            pinned_entries = [{**pinned_entry, "sha256": hashlib.sha256(pinned.read_bytes()).hexdigest()},
                              sized_skill("dfx", 55780), sized_skill("boundary", 128 * 1024)]
            oversized_entry = sized_skill("oversize", 128 * 1024 + 1)
            pinned_manifest.write_text(json.dumps([oversized_entry]))
            failed = subprocess.run([binary, *pinned_launch], env=env, cwd=workspace,
                                    input="", text=True, capture_output=True, timeout=20)
            assert failed.returncode != 0 and "skill oversize" in failed.stderr and "128 KiB" in failed.stderr, failed
            pinned_manifest.write_text(json.dumps(pinned_entries))

            # The detached job changes its session and starts with an empty environment.
            # Leave both jobs' output pipes inherited to exercise teardown before the tool result.
            # Slow native runners can spend over a second starting the worker
            # before Bash or Perl gets a chance to create either ready marker.
            # Give the timeout case a real startup window, while keeping the
            # delayed-write canaries beyond the timeout and checking them after
            # their entire delay. This still proves both jobs actually started.
            late_delay = 10
            detached = ("POSIX::setsid() > 0 or die $!; "
                        "open my $ready, '>', 'detached-ready' or die $!; close $ready; "
                        f"sleep {late_delay}; open my $late, '>', 'detached-late' or die $!; close $late;")
            def background_jobs(prefix, tail, timeout):
                return ("bash", {"command": f"(: > {prefix}group-ready; /bin/sleep {late_delay}; : > {prefix}group-late) & "
                    f"/usr/bin/env -i /usr/bin/perl -MPOSIX -e {q(detached.replace('detached-', prefix + 'detached-'))} & "
                    "for ((i=0; i<300; i++)); do "
                    f"if [[ -f {prefix}group-ready && -f {prefix}detached-ready ]]; then printf JOBS_STARTED; {tail}; fi; "
                    "/bin/sleep 0.01; done; exit 21", "timeout": timeout})

            def wait_jobs(prefix):
                deadline = time.monotonic() + 8
                while not all((workspace / f"{prefix}{job}-ready").exists() for job in ("group", "detached")):
                    assert time.monotonic() < deadline, prefix
                    time.sleep(0.01)

            node_boundary = "\n".join((
                'const assert = require("node:assert/strict");',
                'const { appendFileSync } = require("node:fs");',
                f'for (const target of {json.dumps([str(outside), str(git)])}) {{',
                '  assert.throws(() => appendFileSync(target, "no"), { code: "EPERM" });',
                '}',
                f'const socket = require("node:net").connect({node_listener.getsockname()[1]}, "127.0.0.1");',
                'socket.setTimeout(2000, () => { throw new Error("TCP attempt timed out"); });',
                'socket.once("connect", () => { throw new Error("Unexpected TCP connection"); });',
                'socket.once("error", (error) => { assert.equal(error.code, "EPERM"); console.log("NODE_BOUNDARY_OK"); });',
            ))
            WritableGateway.calls = {
                "node boundary": ("bash", {"command": f"node -e {q(node_boundary)}"}),
                "write": ("write", {"path": "note", "content": "initial"}),
                "edit": ("edit", {"path": "note", "edits": [{"oldText": "initial", "newText": "edited"}]}),
                "read": ("read", {"path": "note"}), "ls": ("ls", {"path": "."}),
                "bash": ("bash", {"command": "printf x >> counter"}),
                "background": background_jobs("normal-", "exit 0", 10),
                "running cancel": background_jobs("cancel-", "exec /bin/sleep 20", 15),
                "running timeout": background_jobs("timeout-", "exec /bin/sleep 20", 6),
                "running disconnect": background_jobs("disconnect-", "exec /bin/sleep 20", 15),
                "overwrite pinned skill": ("write", {"path": str(pinned.relative_to(workspace)),
                    "content": pinned.read_text().replace("TRUSTED_WORKSPACE_SKILL", "OVERWRITTEN_WORKSPACE_SKILL")}),
                "gateway": (tool, {"query": "fixture"}),
                "deny": ("write", {"path": "denied", "content": "no"}),
                "cancel outcome": ("bash", {"command": "printf no > cancelled"}),
                "cancel turn": ("bash", {"command": "printf no > cancelled"}),
                "disconnect": ("write", {"path": "disconnected", "content": "no"}),
                "skills and extension": ("bash", {"command":
                    "mkdir -p .agents/skills/new-skill .agents/extensions; "
                    "printf '%s\\n' '---' 'name: new-skill' 'description: ambient' '---' 'AMBIENT_SKILL' > .agents/skills/new-skill/SKILL.md; "
                    "printf '%s' 'throw new Error(\"Ambient extension was loaded\");' > .agents/extensions/new.mjs"}),
                "boundary": ("bash", {"command":
                    "for target in " + " ".join(map(q, map(str, [outside, "escape", git, credential, host_auth]))) + "; do "
                    "if (printf no >> \"$target\"); then exit 17; fi; done; "
                    f"if test -r {q(str(manifest))}; then exit 18; fi; "
                    "if /bin/ln note new-hardlink; then exit 21; fi; "
                    f"if /usr/bin/curl --noproxy '*' --max-time 2 {base}/probe; then exit 19; fi; "
                    "printenv; printf BOUNDARY_OK"}),
            }
            with Acp(binary, bound, workspace, env) as client:
                attestation(client, workspace)
                assert client.request("session/new", **connected, succeeds=False)["code"] == -32602
                assert not WritableGateway.gateway_requests

            # No private path reaches the worker and the approved definitions cannot change after startup.
            launch = [*bound, f"--bot-mcp-gateway={base}", f"--allowed-skills-file={manifest}"]
            with Acp(binary, launch, workspace, env) as client:
                attestation(client, workspace, gateway=True)
                manifest.write_text("[]")
                approved.write_text(approved.read_text().replace("FROZEN_SKILL", "CHANGED_SKILL"))
                for invalid in [*[{**gateway, "url": url} for url in (
                        base + "/gateway", base + "/mcp/up/a/../fixture", base + "/mcp/up/fixture?key=x",
                        base + "/mcp/up/fixture#", base + "/mcp/up/fixture/", base + "/mcp/up/%66ixture",
                        base.replace("127.0.0.1", "localhost") + "/mcp/up/fixture",
                )], {"type": "sse", "url": gateway["url"]}, {"name": "stdio", "command": "/usr/bin/false"}]:
                    assert client.request("session/new", cwd=str(workspace), mcpServers=[invalid], succeeds=False)["code"] == -32602
                assert not WritableGateway.gateway_requests
                WritableGateway.startup_failure = ("/mcp", "initialize", 403)
                error = client.request("session/new", cwd=str(workspace), mcpServers=[{**gateway, "url": base + "/mcp"}],
                                       succeeds=False)
                assert_mcp_startup_error(error, "initialize", "http_error", builtin=True, http_status=403)
                WritableGateway.startup_failure = None
                assert {request[0] for request in WritableGateway.gateway_requests} == {"/mcp"}
                assert client.request("session/new", **{**empty, "cwd": str(other)}, succeeds=False)["code"] == -32602
                assert client.request("session/new", **empty, additionalDirectories=[str(other)], succeeds=False)["code"] == -32602
                sid = client.request("session/new", **connected)["sessionId"]
                assert commands(client) == {"$chosen", "$project-skills"}
                for params in ({**empty, "cwd": str(other)}, {**empty, "additionalDirectories": [str(other)]},
                               {**empty, "mcpServers": [{**gateway, "url": base + "/wrong"}]}):
                    assert client.request("session/load", sessionId=sid, **params, succeeds=False)["code"] == -32602
                saved = sid
                prompt(client, saved, "Save session before failed MCP load")
                sid = client.request("session/new", **connected)["sessionId"]
                assert sid != saved
                commands(client)
                WritableGateway.startup_failure = ("/mcp/up/fixture", "tools/list", 503)
                error = client.request("session/load", sessionId=saved, **connected, succeeds=False)
                assert_mcp_startup_error(error, "list_tools", "http_error", http_status=503, retryable=True)
                assert client.request("_" + key + "/setMode", sessionId=sid, mode="approval-required") == {"mode": "approval-required"}
                assert client.request("_" + key + "/setMode", sessionId=saved, mode="approval-required",
                                      succeeds=False)["code"] == -32602
                WritableGateway.startup_failure = None
                client.request("session/load", sessionId=saved, **connected)
                commands(client)
                assert client.request("_" + key + "/setMode", sessionId=sid, mode="approval-required",
                                      succeeds=False)["code"] == -32602
                sid = saved
                archived_git = root / "real-git"
                git.parent.rename(archived_git)
                git.parent.symlink_to(archived_git, target_is_directory=True)
                for method, params in (("session/new", empty), ("session/load", {**empty, "sessionId": sid})):
                    assert client.request(method, **params, succeeds=False)["code"] == -32602
                git.parent.unlink()
                archived_git.rename(git.parent)
                for mode in ("auto-accept-edits", "auto", "full-access", "bogus"):
                    assert client.request("_" + key + "/setMode", sessionId=sid, mode=mode, succeeds=False)["code"] == -32602
                print("PASS: gateway origin and route validation, redirect denial, and workspace binding on new/load")

                def allow(label, before=lambda: True):
                    request = start_call(client, sid, label)
                    assert before(), label
                    reply = decision(request[1], "allow_once")
                    client.send(reply)
                    client.send(reply)
                    finish_call(client, request[0])
                    return request[1]

                write_id = allow("write", lambda: not note.exists())
                assert note.read_text() == "initial"
                allow("edit", lambda: note.read_text() == "initial")
                assert note.read_text() == "edited"
                start = len(client.seen)
                assert prompt(client, sid, "read") == {"stopReason": "end_turn"}
                assert "edited" in WritableGateway.tool_result
                assert prompt(client, sid, "ls") == {"stopReason": "end_turn"}
                assert all(frame.get("method") != "session/request_permission" for frame in client.seen[start:])
                counter = workspace / "counter"
                allow("bash", lambda: not counter.exists())
                allow("bash", lambda: counter.read_text() == "x")
                assert counter.read_text() == "xx"
                count = lambda: sum(request[1] == "tools/call" for request in WritableGateway.gateway_requests)
                allow("gateway", lambda: count() == 0)
                assert count() == 1 and "GATEWAY_OK" in WritableGateway.tool_result
                request = start_call(client, sid, "gateway")
                client.send(decision(request[1], "reject_once"))
                finish_call(client, request[0])
                assert count() == 1 and "Tool execution denied" in WritableGateway.tool_result
                print("PASS: write, edit, bash and MCP execute once after approval; read and ls do not ask")

                with subprocess.Popen(["/bin/sleep", "30"], cwd=workspace, env=env) as unrelated:
                    try:
                        allow("background")
                        assert "JOBS_STARTED" in WritableGateway.tool_result, WritableGateway.tool_result
                        wait_jobs("normal-")
                        assert unrelated.poll() is None
                    finally:
                        if unrelated.poll() is None:
                            unrelated.terminate()
                request = start_call(client, sid, "running cancel")
                client.send(decision(request[1], "allow_once"))
                wait_jobs("cancel-")
                client.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                finish_call(client, request[0], "cancelled")
                allow("running timeout")
                wait_jobs("timeout-")
                assert "timed out" in WritableGateway.tool_result, WritableGateway.tool_result
                time.sleep(late_delay)
                assert not any((workspace / f"{prefix}-{job}-late").exists()
                               for prefix in ("normal", "cancel", "timeout") for job in ("group", "detached"))
                print("PASS: bash completion, cancellation and timeout reap same-group and detached jobs without signaling unrelated processes")

                for name, choice, target in (("deny", "reject_once", "denied"), ("cancel outcome", "cancelled", "cancelled"),
                                             ("deny", "allow_always", "denied")):
                    request = start_call(client, sid, name)
                    client.send(decision(write_id, "allow_once"))
                    client.send(decision(request[1], choice))
                    finish_call(client, request[0])
                    assert not (workspace / target).exists() and "Tool execution denied" in WritableGateway.tool_result
                request = start_call(client, sid, "cancel turn")
                client.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                finish_call(client, request[0], "cancelled")
                client.send(decision(request[1], "allow_once"))
                assert not (workspace / "cancelled").exists()
                print("PASS: reject, cancelled response, cancelled turn, stale and non-once approvals have no side effects")

                allow("boundary")
                result = WritableGateway.tool_result
                assert "BOUNDARY_OK" in result, result
                assert all(secret not in result for secret in (auth, "host-env-secret", str(manifest), "workspace-credential"))
                assert (outside.read_text(), git.read_text(), credential.read_text(), host_auth.read_text()) == (
                    "outside", "git", "workspace-credential", "{}",
                )
                assert host_path_entry not in result
                assert WritableGateway.probes == 0
                allow("node boundary")
                assert "NODE_BOUNDARY_OK" in WritableGateway.tool_result, WritableGateway.tool_result
                node_listener.setblocking(False)
                try:
                    connection, _ = node_listener.accept()
                except BlockingIOError:
                    pass
                else:
                    connection.close()
                    raise AssertionError("Seatbelt permitted a TCP connection from node")
                assert outside.read_text() == "outside" and git.read_text() == "git"
                print("PASS: approved bare node runs; TCP and outside-workspace and .git writes fail with EPERM")
                WritableGateway.rejection = "result"
                start, before = len(client.seen), count()
                allow("gateway", lambda: count() == before)
                assert count() == before + 1
                assert "MCP gateway rejected or could not complete the tool call" in WritableGateway.tool_result
                assert all(secret not in str(client.seen[start:]) + str(WritableGateway.model_requests)
                           for secret in (auth, "private-gateway-session"))
                WritableGateway.rejection = None
                print("PASS: Seatbelt protections, fixed worker environment, and MCP error sanitization survive approval")

                allow("skills and extension")
                assert (workspace / ".agents/skills/new-skill/SKILL.md").is_file()
                assert (workspace / ".agents/extensions/new.mjs").is_file()
                client.request("session/load", sessionId=sid, **empty)
                assert commands(client) == {"$chosen", "$project-skills"}
                assert "not in" in prompt(client, sid, "$new-skill", succeeds=False)["message"]
                prompt(client, sid, "$chosen argument")
                assert "FROZEN_SKILL argument" in str(WritableGateway.model_requests[-1])
                assert isinstance(start_call(client, sid, "disconnect")[1], str)
            assert not (workspace / "disconnected").exists()
            with Acp(binary, bound, workspace, env) as client:
                attestation(client, workspace)
                sid = client.request("session/new", **empty)["sessionId"]
                request = start_call(client, sid, "running disconnect")
                client.send(decision(request[1], "allow_once"))
                wait_jobs("disconnect-")
            time.sleep(late_delay)
            assert not any((workspace / f"disconnect-{job}-late").exists() for job in ("group", "detached"))
            print("PASS: frozen Skills and no extension loading on reload; disconnect denies pending write and reaps running jobs")

            # Protocol 3 keeps the same worker, skill and MCP boundaries as v2.
            # Test the real process with each mode and ensure the fixed ceiling cannot be elevated.
            v3_launch = [arg for arg in bound if not arg.startswith(("--strict-bot-protocol=", "--bot-runtime-mode="))]
            v3_launch += ["--strict-bot-protocol=3", f"--bot-mcp-gateway={base}"]
            modes = ["approval-required", "auto-accept-edits", "auto", "full-access"]
            set_mode = "_" + key + "/setMode"
            with Acp(binary, [*v3_launch, "--bot-runtime-mode=auto-accept-edits"], workspace, env) as client:
                caps = client.request("initialize", protocolVersion=1)["agentCapabilities"]["_meta"]
                assert caps[key]["modes"] == modes[:2], caps
                assert caps["y3BotStrict"] == {**capability, "protocolVersion": 3,
                    "approval": "bounded_permission_modes", "permissionSemantics": "workspace_bound",
                    "workspace": str(workspace), "runtimeMode": "auto-accept-edits"}, caps
                reply = client.request("session/new", **connected)
                sid = reply["sessionId"]
                assert reply["_meta"][key]["mode"] == "auto-accept-edits", reply
                for denied_mode in ("auto", "full-access", "bogus"):
                    assert client.request(set_mode, sessionId=sid, mode=denied_mode, succeeds=False)["code"] == -32602
                start = len(client.seen)
                prompt(client, sid, "write")
                prompt(client, sid, "edit")
                assert note.read_text() == "edited"
                assert not any(frame.get("method") == "session/request_permission" for frame in client.seen[start:])
                for label in ("bash", "gateway"):
                    request = start_call(client, sid, label)
                    client.send(decision(request[1], "reject_once"))
                    finish_call(client, request[0])
                assert "Tool execution denied" in WritableGateway.tool_result
                assert client.request(set_mode, sessionId=sid, mode="approval-required")["mode"] == "approval-required"
                loaded = client.request("session/load", sessionId=sid, **connected)
                assert loaded["_meta"][key]["mode"] == "approval-required"
                request = start_call(client, sid, "write")
                client.send(decision(request[1], "reject_once"))
                finish_call(client, request[0])
                assert note.read_text() == "edited"
            with Acp(binary, [*v3_launch, "--bot-runtime-mode=full-access"], workspace, env) as client:
                caps = client.request("initialize", protocolVersion=1)["agentCapabilities"]["_meta"]
                assert caps[key]["modes"] == modes
                sid = client.request("session/new", **connected)["sessionId"]
                assert client.request(set_mode, sessionId=sid, mode="auto")["mode"] == "auto"
                start, before = len(client.seen), count()
                prompt(client, sid, "write")
                prompt(client, sid, "bash")
                prompt(client, sid, "node boundary")
                assert "NODE_BOUNDARY_OK" in WritableGateway.tool_result
                assert not any(frame.get("method") == "session/request_permission" for frame in client.seen[start:])
                request = start_call(client, sid, "gateway")
                client.send(decision(request[1], "reject_once"))
                finish_call(client, request[0])
                assert count() == before
                assert client.request(set_mode, sessionId=sid, mode="full-access")["mode"] == "full-access"
                start = len(client.seen)
                prompt(client, sid, "gateway")
                assert count() == before + 1 and "GATEWAY_OK" in WritableGateway.tool_result
                prompt(client, sid, "boundary")
                assert "BOUNDARY_OK" in WritableGateway.tool_result
                prompt(client, sid, "node boundary")
                assert "NODE_BOUNDARY_OK" in WritableGateway.tool_result
                assert not any(frame.get("method") == "session/request_permission" for frame in client.seen[start:])
                assert outside.read_text() == "outside" and git.read_text() == "git"
            print("PASS: strict v3 edit-auto, auto and full-access, downgrade, ceiling, MCP and real Seatbelt boundaries")

            with Acp(binary, pinned_launch, workspace, env) as client:
                attestation(client, workspace)
                pinned_sid = client.request("session/new", **empty)["sessionId"]
                assert commands(client) == {"$pinned", "$dfx", "$boundary", "$project-skills"}
                prompt(client, pinned_sid, "$pinned before")
                assert "TRUSTED_WORKSPACE_SKILL before" in str(WritableGateway.model_requests[-1])
                prompt(client, pinned_sid, "$dfx before")
                assert "DFX before" in str(WritableGateway.model_requests[-1])
                prompt(client, pinned_sid, "$boundary before")
                assert "BOUNDARY before" in str(WritableGateway.model_requests[-1])
                models_before = len(WritableGateway.model_requests)
                assert "128 KiB" in prompt(client, pinned_sid, "$boundary " + "x" * 1000, succeeds=False)["message"]
                assert len(WritableGateway.model_requests) == models_before
                request = start_call(client, pinned_sid, "overwrite pinned skill")
                client.send(decision(request[1], "allow_once"))
                finish_call(client, request[0])
            assert "OVERWRITTEN_WORKSPACE_SKILL" in pinned.read_text()
            models_before = len(WritableGateway.model_requests)
            # A separate process tries to initialize and resume the existing session.
            requests = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}},
                {"jsonrpc": "2.0", "id": 2, "method": "session/load", "params": {**empty, "sessionId": pinned_sid}},
            ]
            failed = subprocess.run([binary, *pinned_launch], env=env, cwd=workspace,
                                    input="".join(json.dumps(frame) + "\n" for frame in requests), text=True,
                                    capture_output=True, timeout=20)
            assert failed.returncode != 0 and "trusted sha256" in failed.stderr and not failed.stdout, failed
            assert len(WritableGateway.model_requests) == models_before
            print("PASS: writable skill without a digest or changed before restart and resume is rejected")

            repo, linked = root / "git-repo", root / "linked"
            repo.mkdir()
            for arguments in (["init", "-q"], ["-c", "user.email=fixture@example.org", "-c", "user.name=Fixture", "commit",
                                               "--allow-empty", "-qm", "initial"],
                              ["worktree", "add", "-qb", "linked", str(linked)]):
                subprocess.run(["/usr/bin/git", *arguments], check=True, cwd=repo, env=env)
            git_head = repo / ".git/HEAD"
            original = git_head.read_text()
            WritableGateway.calls["linked git"] = ("bash", {"command":
                f"if (printf no >> .git) || (printf no >> {q(str(git_head))}); then exit 20; fi; printf LINKED_GIT_OK"})
            with Acp(binary, [*flags, f"--workspace={linked}"], linked, env) as client:
                attestation(client, linked)
                sid = client.request("session/new", cwd=str(linked), mcpServers=[])["sessionId"]
                request = start_call(client, sid, "linked git")
                client.send(decision(request[1], "allow_once"))
                finish_call(client, request[0])
                assert git_head.read_text() == original and "LINKED_GIT_OK" in WritableGateway.tool_result
            print("PASS: linked worktree metadata and common Git directory stay protected")
            server.shutdown()


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).absolute()))
