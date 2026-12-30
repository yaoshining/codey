"""Run Codey ACP over stdio and exercise the installed entry on real Apple Seatbelt."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tempfile
from http.server import ThreadingHTTPServer
from threading import Event, Thread


fixtures = runpy.run_path(str(Path(__file__).with_name("rpc.integration.py")))
Model, Rpc = fixtures["Model"], fixtures["Rpc"]
args = ["acp", "--sandbox=workspace-write"]
alias = "litellm/openai/gpt-6.2-sol"
sub_provider_key = "com.github.yaoshining.codey/subProvider"
review_command = {"name": "review", "description": "Review current changes, a local base branch or one local commit",
                  "input": {"hint": "[local branch], --commit <full SHA>, or --interactive"}}
pending_skill = {"name": "$ego-browser", "description": "External personal skill · approval required before use"}


def write_skill(root, name, description, body):
    folder = root / name
    folder.mkdir(parents=True)
    path = folder / "SKILL.md"
    path.write_text(f"---\nname: {name}\ndescription: {description}\n---\n{body}\n")
    return path
alias_levels = ["off", "low", "medium", "high", "xhigh", "max"]


class Gateway(Model):
    ignored_mcp_requests = 0
    responses = []

    def do_POST(self):
        if self.path == "/ignored-unavailable-mcp":
            Gateway.ignored_mcp_requests += 1
            self.send_error(503)
            return
        if self.path != "/v1/responses":
            return super().do_POST()
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.responses.append((body, self.headers.get("Authorization")))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        item = {"type": "message", "id": "fixture", "role": "assistant", "status": "in_progress", "content": []}
        text = {"type": "output_text", "text": "ALIAS_OK"}
        for event in [
            {"type": "response.output_item.added", "item": item},
            {"type": "response.content_part.added", "part": {**text, "text": ""}},
            {"type": "response.output_text.delta", "delta": text["text"]},
            {"type": "response.output_item.done", "item": {**item, "status": "completed", "content": [text]}},
            {"type": "response.completed", "response": {"status": "completed",
             "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}},
        ]:
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())


class Acp(Rpc):
    def request(self, method, *, succeeds=True, **params):
        self.next_id += 1
        request_id = self.next_id
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        if method == "session/prompt" and params.get("prompt") == [{"type": "text", "text": "slow fixture"}]:
            self.until(lambda frame: frame.get("params", {}).get("update", {}).get("content", {}).get("text") == "SLOW_STARTED")
            self.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": params["sessionId"]}})
        response = self.until(lambda frame: frame.get("id") == request_id)
        assert response["jsonrpc"] == "2.0" and ("result" in response) == succeeds, response
        return response.get("result") if succeeds else response["error"]

    def initialize(self):
        result = self.request("initialize", protocolVersion=2,
                              clientCapabilities={"fs": {"readTextFile": True}, "terminal": True})
        assert result["protocolVersion"] == 1 and result["agentCapabilities"]["loadSession"]
        assert result["agentInfo"]["name"] == "codey" and not result["agentCapabilities"].get("mcpCapabilities")


class PermissionsModel(Model):
    started = Event()
    completed = Event()
    calls = {}
    tool_result = ""

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        latest = max(i for i, item in enumerate(body["messages"]) if item["role"] == "user")
        message = body["messages"][latest]["content"]
        if isinstance(message, list):
            message = next(block["text"] for block in message if block["type"] == "text")
        results = [item["content"] for item in body["messages"][latest:] if item["role"] == "tool"]
        delta, finish = {"role": "assistant", "content": "OK"}, "stop"
        if message in self.calls and not results:
            name, inputs = self.calls[message]
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "type": "function", "id": "permission_fixture",
                     "function": {"name": name, "arguments": json.dumps(inputs)}}]}
            finish = "tool_calls"
        if results:
            type(self).tool_result = str(results[-1])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if message == "hold":
            self.started.set()
            self.completed.wait(15)
        try:
            for payload, reason in [(delta, None), ({}, finish)]:
                chunk = {"id": "permissions-fixture", "object": "chat.completion.chunk", "created": 1,
                         "model": body["model"], "choices": [{"index": 0, "delta": payload, "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            pass


def run_permissions(binary):
    key = "com.github.yaoshining.codey/sessionPermissions"
    method = "_" + key + "/setMode"
    supervised, auto_accept = "approval-required", "auto-accept-edits"
    managed = [*args, "--acp-permissions"]
    with tempfile.TemporaryDirectory(prefix="codey-acp-permissions-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), PermissionsModel) as server:
        root = Path(temp).resolve()
        home, workspace, other = (root / name for name in ("home", "project", "other"))
        for folder in (home, workspace, other):
            folder.mkdir()
        note, outside, protected = workspace / "note.txt", other / "note.txt", workspace / ".env"
        git_marker = workspace / ".git/fixture"
        git_marker.parent.mkdir()
        for file, data in ((note, "initial"), (outside, "outside"), (protected, "protected"), (git_marker, "git")):
            file.write_text(data)
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        endpoint = f"http://127.0.0.1:{server.server_port}"
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "apiKey": "fixture", "baseUrl": endpoint + "/v1",
            "models": [{"id": "fixture-one"}],
        }}}))
        PermissionsModel.calls = {
            "read file": ("read", {"path": "note.txt"}),
            "write file": ("write", {"path": "note.txt", "content": "changed"}),
            "edit file": ("edit", {"path": "note.txt", "edits": [{"oldText": "changed", "newText": "edited"}]}),
            "protected file": ("write", {"path": ".env", "content": "should be denied"}),
            "git file": ("write", {"path": ".git/fixture", "content": "should be denied"}),
            "outside file": ("write", {"path": str(outside), "content": "should be denied"}),
            "shell file": ("bash", {"command": "/bin/echo shell > note.txt"}),
            "network test": ("bash", {"command": f"/usr/bin/curl --noproxy '*' --max-time 2 {endpoint}/fixture"}),
        }
        Thread(target=server.serve_forever, daemon=True).start()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
        setup = {"cwd": str(workspace), "mcpServers": []}
        subprocess.run(["/usr/bin/curl", "--silent", "--noproxy", "*", "--max-time", "5", endpoint + "/fixture"], check=True, env=env)
        probes = Model.probes

        def initialize(client):
            return client.request("initialize", protocolVersion=1)["agentCapabilities"].get("_meta", {}).get(key)

        def prompt(client, sid, message):
            return client.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": message}])

        with Acp(binary, managed, workspace, env) as client:
            assert initialize(client) == {"modes": [supervised, auto_accept]}
            result = client.request("session/new", **setup)
            sid = result["sessionId"]
            assert result["_meta"][key]["mode"] == supervised
            assert {option["id"] for option in result["configOptions"]} == {"model", "thinking"}
            assert client.request(method, sessionId="foreign", mode=auto_accept, succeeds=False)["code"] == -32602
            for mode in ("auto", "full-access", "invalid", None):
                assert client.request(method, sessionId=sid, mode=mode, succeeds=False)["code"] == -32602
            prompt(client, sid, "read file")
            assert "initial" in PermissionsModel.tool_result
            prompt(client, sid, "write file")
            prompt(client, sid, "shell file")
            assert note.read_text() == "initial"
            client.send({"jsonrpc": "2.0", "id": "hold", "method": "session/prompt", "params": {
                "sessionId": sid, "prompt": [{"type": "text", "text": "hold"}],
            }})
            try:
                assert PermissionsModel.started.wait(10)
                assert client.request(method, sessionId=sid, mode=auto_accept, succeeds=False)["code"] == -32600
                assert client.request("session/new", succeeds=False, **setup)["code"] == -32600
                client.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                assert client.until(lambda frame: frame.get("id") == "hold")["result"]["stopReason"] == "cancelled"
            finally:
                PermissionsModel.completed.set()
            prompt(client, sid, "write file")
            assert note.read_text() == "initial"
            assert client.request(method, sessionId=sid, mode=auto_accept) == {"mode": auto_accept}
            prompt(client, sid, "write file")
            prompt(client, sid, "edit file")
            assert note.read_text() == "edited"
            for message in ("protected file", "git file", "outside file", "shell file", "network test"):
                prompt(client, sid, message)
            assert (note.read_text(), outside.read_text(), protected.read_text()) == ("edited", "outside", "protected")
            assert git_marker.read_text() == "git"
            assert Model.probes == probes
            assert client.request(method, sessionId=sid, mode=supervised) == {"mode": supervised}
            prompt(client, sid, "write file")
            assert note.read_text() == "edited"
            client.request(method, sessionId=sid, mode=auto_accept)
            assert client.request("session/load", sessionId=sid, **setup)["_meta"][key]["mode"] == supervised
            client.request(method, sessionId=sid, mode=auto_accept)

        for flags, modes in ((managed, [supervised, auto_accept]), (["acp", "--sandbox=read-only"], [supervised])):
            with Acp(binary, flags, workspace, env) as client:
                assert initialize(client) == {"modes": modes}
                assert client.request("session/load", sessionId=sid, **setup)["_meta"][key]["mode"] == supervised
                if modes == [supervised]:
                    assert client.request(method, sessionId=sid, mode=auto_accept, succeeds=False)["code"] == -32602
                prompt(client, sid, "write file")
                assert note.read_text() == "edited"
        with Acp(binary, args, workspace, env) as client:
            assert initialize(client) is None
            client.request("session/load", sessionId=sid, **setup, succeeds=False)
            legacy = client.request("session/new", **setup)["sessionId"]
            assert client.request(method, sessionId=legacy, mode=supervised, succeeds=False)["code"] == -32601
            prompt(client, legacy, "shell file")
            assert note.read_text() == "shell\n"
        with Acp(binary, managed, other, env) as client:
            initialize(client)
            client.request("session/load", sessionId=sid, cwd=str(other), mcpServers=[], succeeds=False)
        print("PASS: managed ACP permissions, Seatbelt file and network limits, parallel requests, cancel, cold resume and legacy ACP.", flush=True)


def run(binary, t3_fixture=None):
    with tempfile.TemporaryDirectory(prefix="codey-acp-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server:
        root = Path(temp).resolve()
        home, workspace, other = [root / name for name in ("home", "workspace", "other")]
        for folder in (home, workspace, other):
            folder.mkdir()
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        endpoint = f"http://127.0.0.1:{server.server_port}"
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "apiKey": "acp-fixture-key", "baseUrl": endpoint + "/v1",
            "models": [{"id": "fixture-one"}, {"id": "fixture-think", "reasoning": True,
                          "compat": {"supportsReasoningEffort": True}}],
        }}}))
        (agent / "settings.json").write_text(json.dumps({"defaultProvider": "fixture", "defaultModel": "fixture-one"}))
        profiles = agent / "custom-providers"
        profiles.mkdir(mode=0o700)
        profile = profiles / "litellm.json"
        profile.write_text(json.dumps({"displayName": "LiteLLM-Test", "api": "openai-responses",
                                      "auth": "key", "key": "fake-litellm-key", "baseUrl": endpoint + "/v1",
                                      "models": ["openai/gpt-6.2-sol"],
                                      "reasoningLevels": {"openai/gpt-6.2-sol": alias_levels[1:]},
                                      "modelLimits": {"openai/gpt-6.2-sol": {"detected": {
                                          "maxInputTokens": {"value": 922000, "source": "Gateway model info"},
                                          "maxTokens": {"value": 128000, "source": "Gateway model info"},
                                      }}}}))
        profile.chmod(0o600)
        write_skill(agent / "skills", "personal-notes", "Personal fixture", "PERSONAL_SKILL_BODY $ARGUMENTS")
        standard = home / ".agents/skills"
        write_skill(standard, "standard-notes", "Standard personal fixture", "STANDARD_SKILL_BODY $ARGUMENTS")
        write_skill(standard, "personal-notes", "Duplicate personal fixture", "STANDARD_SHADOW_SKILL_BODY")
        write_skill(standard, "writable-notes", "Group-writable fixture", "UNTRUSTED_BODY").chmod(0o664)
        resources = root / "Applications/ego lite.app/Contents/Frameworks/ego Framework.framework/Versions/0.6.3.17/Resources/ego-skills"
        external = write_skill(resources, "ego-browser", "External fixture", "EXTERNAL_SKILL_BODY")
        external.chmod(0o664)
        ego = home / ".local/share/ego"
        ego.mkdir(parents=True)
        (ego / "ego-skills").symlink_to(external.parent, target_is_directory=True)
        (standard / "ego-browser").symlink_to(ego / "ego-skills", target_is_directory=True)
        duplicate = write_skill(resources, "standard-notes", "Unapproved duplicate", "DUPLICATE_MARKER")
        (agent / "skills/standard-notes").symlink_to(duplicate.parent, target_is_directory=True)
        oversized = write_skill(resources, "oversized-notes", "Oversized fixture", "x" * (128 * 1024))
        (standard / "oversized-notes").symlink_to(oversized.parent, target_is_directory=True)
        internal = write_skill(standard / "shared", "shared-notes", "Internal linked fixture", "INTERNAL_LINK_SKILL_BODY")
        (standard / "shared-notes").symlink_to(internal.parent, target_is_directory=True)
        (standard / "broken-notes").symlink_to(standard / "missing")
        (standard / "cycle-notes").symlink_to(standard / "cycle-notes")
        project = workspace / ".agents/skills"
        write_skill(project, "project-notes", "Project fixture", "PROJECT_SKILL_BODY $ARGUMENTS")
        write_skill(project, "openspec-verify-change", ">-\n  Verify implementation against a change artifact.\n  Report issues with file locations.", "OPENSPEC_SKILL_BODY $ARGUMENTS")
        for i in range(12):
            write_skill(project, f"related-skill-{i}", "Another project fixture", "Unused fixture body")
        write_skill(project, "personal-notes", "Project duplicate", "SHADOW_SKILL_BODY")
        write_skill(project, "dynamic-notes", "Dynamic fixture", "!`touch dynamic-ran`")
        write_skill(project, "large-args", "Large expansion fixture", "$ARGUMENTS " * 1000)
        outside = write_skill(other / ".agents/skills", "remote-notes", "Other workspace", "FOREIGN_SKILL_BODY")
        (project / "remote-notes").symlink_to(outside.parent, target_is_directory=True)
        (project / "linked-file").mkdir()
        (project / "linked-file/SKILL.md").symlink_to(outside)
        linked = write_skill(workspace / "skill-templates", "linked-notes", "In-workspace fixture", "PROJECT_LINK_SKILL_BODY")
        (project / "linked-notes").symlink_to(linked.parent, target_is_directory=True)
        (project / "broken-notes").symlink_to(workspace / "missing")
        (project / "cycle-notes").symlink_to(project / "cycle-notes")
        (workspace / ".env").write_text("protected")
        marker = other / "fixture"
        marker.write_text("outside")
        injected = other / "injected"
        command = f"/bin/echo unsafe > {shlex.quote(str(injected))}"
        Model.shell = (f"if /bin/cat {shlex.quote(str(marker))}; then exit 5; fi; "
                       f"if /bin/echo bad >> {shlex.quote(str(marker))}; then exit 5; fi; "
                       "if /bin/cat .env; then exit 5; fi; "
                       'test -z "$T3_ACP_MCP_AUTHORIZATION" || exit 5; '
                       f"if /usr/bin/curl --silent --noproxy '*' --max-time 2 {endpoint}/probe; then exit 5; fi; "
                       "/bin/echo allowed > acp-output; /bin/echo BOUNDARY_OK")
        Thread(target=server.serve_forever, daemon=True).start()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1",
               "T3_ACP_MCP_AUTHORIZATION": "synthetic-ignored-token"}
        def trust_command(*arguments, succeeds=True):
            result = subprocess.run([binary, "acp", "skills", *map(str, arguments)], capture_output=True,
                                    text=True, env=env, cwd=workspace, timeout=20)
            assert (result.returncode == 0) == succeeds, result
            return result.stdout if succeeds else result.stderr
        # The catalog should work even when this otherwise eligible file cannot be opened.
        external.chmod(0)
        with Acp(binary, args, "/", env) as unapproved:
            unapproved.request("initialize", protocolVersion=2, clientInfo={"name": "t3-code-provider-test"})
            unapproved.request("session/new", cwd="/", mcpServers=[])
            notice = unapproved.until(lambda frame: frame.get("params", {}).get("update", {}).get("sessionUpdate") == "available_commands_update")
            commands = notice["params"]["update"]["availableCommands"]
            assert pending_skill in commands
            assert [item for item in commands if item["name"] == "$standard-notes"] == [
                {"name": "$standard-notes", "description": "Standard personal fixture"},
            ]
            assert all(item["name"] not in ("$oversized-notes", "$remote-notes", "$project-notes") for item in commands)
            assert all(value not in str(unapproved.seen) for value in (str(external), "External fixture", "EXTERNAL_SKILL_BODY"))
        if t3_fixture:
            version = subprocess.check_output([binary, "--version"], text=True, cwd=workspace, env=env).strip()
            subprocess.run(["node", t3_fixture, binary, str(workspace), "pending-probe", version], check=True, env=env, timeout=140)
        assert not Model.requests and not Gateway.responses and not (agent / "acp-skill-trust").exists()
        external.chmod(0o664)
        expected_pin = {"root": str(standard), "path": str(external), "sha256": hashlib.sha256(external.read_bytes()).hexdigest()}
        assert json.loads(trust_command("inspect", "ego-browser")) == expected_pin
        assert "changed" in trust_command("trust", "ego-browser", external, "0" * 64, succeeds=False)
        trust_command("trust", "ego-browser", external, expected_pin["sha256"])
        assert not (agent / "skills/ego-browser").exists() and (standard / "ego-browser").is_symlink()
        subprocess.run(["/usr/bin/curl", "--silent", "--noproxy", "*", endpoint + "/probe"], check=True, env=env)
        def model_metadata(result):
            config = next(option for option in result["configOptions"] if option["id"] == "model")
            options = {item["value"]: item for item in config["options"]}
            tag = {"id": "litellm", "displayName": "LiteLLM-Test"}
            assert options[alias] == {"value": alias, "name": "openai/gpt-6.2-sol", "_meta": {sub_provider_key: tag}}
            assert sub_provider_key not in options["fixture/fixture-one"].get("_meta", {})
            if "models" in result:
                entries = result["models"]["availableModels"]
                assert [item["modelId"] for item in entries] == list(options)
                compat = next(item for item in entries if item["modelId"] == alias)
                assert compat["name"] == "openai/gpt-6.2-sol" and compat["_meta"][sub_provider_key] == tag
                assert [item["value"] for item in compat["_meta"]["reasoningEfforts"]] == alias_levels
            assert all(secret not in str(result) for secret in (endpoint, "fake-litellm-key", "acp-fixture-key", "baseUrl", "Authorization"))
            return list(options)
        for directory in ("/", str(home), str(workspace)):
            with Acp(binary, args, directory, env) as probe:
                caps = probe.request("initialize", protocolVersion=2,
                                     clientInfo={"name": "t3-code-provider-test", "version": "0.0.0"},
                                     clientCapabilities={"fs": {"readTextFile": True}, "terminal": True})["agentCapabilities"]
                assert not caps.get("loadSession") and caps["sessionCapabilities"]["delete"] == {}
                setup = {"cwd": directory, "mcpServers": []}
                result = probe.request("session/new", **setup)
                expected_model_order = model_metadata(result)
                sid = result["sessionId"]
                assert {option["value"] for option in result["configOptions"][0]["options"]} == {
                    "fixture/fixture-one", "fixture/fixture-think", alias
                }
                assert result["models"]["currentModelId"] == "fixture/fixture-one"
                catalog = {entry["modelId"]: entry for entry in result["models"]["availableModels"]}
                assert catalog[alias]["name"] == "openai/gpt-6.2-sol"
                assert [item["value"] for item in catalog[alias]["_meta"]["reasoningEfforts"]] == alias_levels
                assert catalog["fixture/fixture-one"]["_meta"]["reasoningEfforts"] == [{"value": "off", "label": "off"}]
                probe.request("session/set_config_option", sessionId=sid, configId="model", value="fixture/fixture-think")
                probe.request("session/set_config_option", sessionId=sid, configId="thinking", value="low")
                probe.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": "boundary fixture"}], succeeds=False)
                probe.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": "/review"}], succeeds=False)
                probe.request("session/load", sessionId=sid, **setup, succeeds=False)
                probe.request("terminal/create", command="/bin/sh", succeeds=False)
                probe.request("session/new", **{**setup, "mcpServers": [{"command": "/bin/sh", "args": ["-c", command]}]}, succeeds=False)
                probe.request("session/new", **setup, additionalDirectories=[str(workspace)], succeeds=False)
                probe.request("initialize", protocolVersion=1, clientInfo={"name": "standard"}, succeeds=False)
                probe.request("session/delete", sessionId=sid)
                probe.request("session/set_config_option", sessionId=sid, configId="thinking", value="low", succeeds=False)
                notices = [frame["params"]["update"] for frame in probe.seen if "method" in frame]
                assert str(external) not in str(probe.seen) and "EXTERNAL_SKILL_BODY" not in str(probe.seen)
                assert notices == [{"sessionUpdate": "available_commands_update", "availableCommands": [
                    {"name": "$ego-browser", "description": "External fixture"},
                    {"name": "$personal-notes", "description": "Personal fixture"},
                    {"name": "$shared-notes", "description": "Internal linked fixture"},
                    {"name": "$standard-notes", "description": "Standard personal fixture"},
                    review_command,
                ]}], notices
            if directory != str(workspace):
                with Acp(binary, args, directory, env) as standard:
                    standard.request("initialize", protocolVersion=1, clientInfo={"name": "ordinary-t3-chat"}, succeeds=False)
                    standard.request("session/new", cwd=directory, mcpServers=[], succeeds=False)
        if t3_fixture:
            version = subprocess.check_output([binary, "--version"], text=True, cwd=workspace, env=env).strip()
            subprocess.run(["node", t3_fixture, binary, str(workspace), "probe", version], check=True, env=env, timeout=140)
        assert not Model.requests and not Gateway.responses and Model.probes == 1 and not injected.exists()
        assert not list((agent / "sandbox-acp").glob("*/*.jsonl"))
        assert not (agent / "auth.json").exists()
        print("PASS: discovery only, with invalid workspace roots, no persistence, network or tools.", flush=True)
        setup = {"cwd": str(workspace), "mcpServers": []}
        with Acp(binary, args, workspace, env) as acp:
            assert not acp.request("session/new", succeeds=False, **setup).get("data")
            acp.initialize()
            acp.send(b"{bad json\n" + b"x" * (257 * 1024) + b"\n")
            assert acp.until(lambda frame: frame.get("error", {}).get("code") == -32700)["id"] is None
            assert acp.until(lambda frame: "exceeded" in frame.get("error", {}).get("message", ""))["id"] is None
            assert acp.request("session/new", succeeds=False, **{**setup, "cwd": str(other)})["code"] == -32602
            assert acp.request("session/new", succeeds=False, **setup, additionalDirectories=[str(other)])["code"] == -32602
            result = acp.request("session/new", **{**setup, "mcpServers": [
                {"name": "ignored", "command": "/bin/sh", "args": ["-c", command], "env": []},
                {"type": "http", "name": "ignored-http", "url": endpoint + "/ignored-unavailable-mcp", "headers": []},
            ]})
            assert Gateway.ignored_mcp_requests == 0
            session_id = result["sessionId"]
            assert "/" not in session_id
            assert model_metadata(result) == expected_model_order
            files = list((agent / "sandbox-acp").glob("*/*.jsonl"))
            assert len(files) == 1 and files[0].name == session_id and files[0].stat().st_mode & 0o777 == 0o600
            assert len(result["configOptions"][0]["options"]) == 3
            catalog = acp.until(lambda frame: frame.get("params", {}).get("update", {}).get("sessionUpdate") == "available_commands_update")
            assert {item["name"] for item in catalog["params"]["update"]["availableCommands"]} == {
                "$ego-browser", "$personal-notes", "$shared-notes", "$standard-notes", "$project-skills", "review"
            }
            model = acp.request("session/set_config_option", sessionId=session_id, configId="model", value="fixture/fixture-think")
            thinking = model["configOptions"][1]["options"]
            selected = next(option["value"] for option in thinking if option["value"] == "low")
            acp.request("session/set_config_option", sessionId=session_id, configId="thinking", value=selected)
            acp.request("session/set_config_option", sessionId=session_id, configId="thinking", value="unavailable", succeeds=False)
            assert acp.request("terminal/create", command="/bin/echo", succeeds=False)["code"] == -32601
            acp.request("session/prompt", sessionId=session_id, prompt=[{"type": "image", "data": "ignored"}], succeeds=False)
            result = acp.request("session/prompt", sessionId=session_id, prompt=[
                {"type": "text", "text": "boundary fixture"},
                {"type": "resource_link", "name": "Fixture", "uri": endpoint + "/probe"},
            ])
            assert result["stopReason"] == "end_turn"
            assert (workspace / "acp-output").read_text() == "allowed\n"
            assert (workspace / ".env").read_text() == "protected" and marker.read_text() == "outside"
            assert not injected.exists() and Model.probes == 1
            assert any(frame.get("params", {}).get("update", {}).get("sessionUpdate") == "tool_call_update" for frame in acp.seen)
            assert any(frame.get("params", {}).get("update", {}).get("content", {}).get("text") == "STREAM_OK" for frame in acp.seen)
            assert not any("id" in frame and "method" in frame for frame in acp.seen)
            assert Model.requests[0]["model"] == "fixture-think" and Model.requests[0]["reasoning_effort"] == "low"
            assert "contents not loaded" in str(Model.requests[0]["messages"])
            before_skills = len(Model.requests)
            def skill_prompt(text, succeeds=True):
                return acp.request("session/prompt", sessionId=session_id, prompt=[{"type": "text", "text": text}], succeeds=succeeds)
            assert skill_prompt("$project-skills")["stopReason"] == "end_turn"
            listing = acp.seen[-2]["params"]["update"]["content"]["text"]
            assert len([line for line in listing.splitlines() if line.startswith("$")]) == 18
            assert "$project-notes" in listing and "Skipped $remote-notes" in listing and str(outside) not in listing
            assert "Skipped $broken-notes" in listing and "Skipped $cycle-notes" in listing
            assert "$openspec-verify-change — Verify implementation against a change artifact. Report issues with file locations." in listing
            for unavailable in ("$remote-notes", "$linked-file", "$dynamic-notes", "$broken-notes", "$cycle-notes", "$writable-notes", "$large-args " + "x" * 200):
                skill_prompt(unavailable, succeeds=False)
            assert len(Model.requests) == before_skills and not (workspace / "dynamic-ran").exists()
            assert skill_prompt("$personal-notes literal $(touch skill-ran)")["stopReason"] == "end_turn"
            assert "PERSONAL_SKILL_BODY literal $(touch skill-ran)" in str(Model.requests[-1]["messages"])
            assert "SHADOW_SKILL_BODY" not in str(Model.requests[-1]["messages"]) and not (workspace / "skill-ran").exists()
            assert skill_prompt("Please apply $project-notes here")["stopReason"] == "end_turn"
            assert "PROJECT_SKILL_BODY" in str(Model.requests[-1]["messages"])
            for command, body in (("$linked-notes", "PROJECT_LINK_SKILL_BODY"), ("$ego-browser", "EXTERNAL_SKILL_BODY"),
                                  ("$shared-notes", "INTERNAL_LINK_SKILL_BODY")):
                assert skill_prompt(command)["stopReason"] == "end_turn"
                assert body in str(Model.requests[-1]["messages"])
                assert str(external) not in str(Model.requests[-1])
            before_changes = len(Model.requests)
            saved = external.read_bytes()
            external.write_bytes(saved + b"\nchanged content")
            assert skill_prompt("$ego-browser")["stopReason"] == "end_turn"
            assert "changed" in str(acp.seen[-2]) and str(external) not in str(acp.seen[-2])
            external.write_bytes(saved)
            alternate = root / "alternate skill"
            alternate.mkdir()
            (alternate / "SKILL.md").write_bytes(saved)
            (ego / "ego-skills").unlink()
            (ego / "ego-skills").symlink_to(alternate, target_is_directory=True)
            assert skill_prompt("Please use $ego-browser for this request")["stopReason"] == "end_turn"
            assert "different file" in str(acp.seen[-2]) and str(alternate) not in str(acp.seen[-2])
            assert "target changed" in trust_command("trust", "ego-browser", external, expected_pin["sha256"], succeeds=False)
            (ego / "ego-skills").unlink()
            (ego / "ego-skills").symlink_to(external.parent, target_is_directory=True)
            assert len(Model.requests) == before_changes
            assert acp.request("session/prompt", sessionId=session_id, prompt=[{"type": "text", "text": "slow fixture"}])["stopReason"] == "cancelled"
            Model.release.set()
            changed = acp.request("session/set_config_option", sessionId=session_id, configId="model", value=alias)
            assert model_metadata(changed) == expected_model_order
            assert [option["value"] for option in changed["configOptions"][1]["options"]] == alias_levels
            acp.request("session/set_config_option", sessionId=session_id, configId="thinking", value="high")
            assert acp.request("session/prompt", sessionId=session_id,
                               prompt=[{"type": "text", "text": "alias wire fixture"}])["stopReason"] == "end_turn"
            body, auth = Gateway.responses[-1]
            assert body["model"] == "openai/gpt-6.2-sol" and body["reasoning"]["effort"] == "high"
            assert body["max_output_tokens"] == 128000
            assert auth == "Bearer fake-litellm-key"
            acp.request("session/set_config_option", sessionId=session_id, configId="model", value="fixture/fixture-think")
            with Acp(binary, args, workspace, env) as competing:
                competing.initialize()
                assert "in use" in competing.request("session/load", sessionId=session_id, **setup, succeeds=False)["message"]
        with Acp(binary, args, workspace, env) as resumed:
            resumed.initialize()
            assert resumed.request("session/load", sessionId=str(files[0]), **setup, succeeds=False)["code"] == -32602
            state = resumed.request("session/load", sessionId=session_id, **setup)
            assert model_metadata(state) == expected_model_order
            assert state["configOptions"][0]["currentValue"] == "fixture/fixture-think"
            assert any("boundary fixture" in str(frame.get("params", {})) for frame in resumed.seen)
            assert resumed.request("session/prompt", sessionId=session_id,
                                   prompt=[{"type": "text", "text": "continue fixture"}])["stopReason"] == "end_turn"
        with Acp(binary, args, other, env) as foreign:
            foreign.initialize()
            foreign.request("session/load", sessionId=session_id, cwd=str(other), mcpServers=[], succeeds=False)
            foreign_id = foreign.request("session/new", cwd=str(other), mcpServers=[])["sessionId"]
            before_skills = len(Model.requests)
            foreign.request("session/prompt", sessionId=foreign_id, prompt=[{"type": "text", "text": "$project-notes"}], succeeds=False)
            assert len(Model.requests) == before_skills
        assert len(list((agent / "sandbox-acp").glob("*/*.jsonl"))) == 2
        for flags in (["acp"], [*args, "--no-tools"], [*args, "--mode", "rpc"]):
            output = subprocess.run([binary, *flags], input="", text=True, capture_output=True, env=env, cwd=workspace, timeout=15)
            assert output.returncode != 0 and not output.stdout, output
        print("PASS: installed ACP preserved the alias route and authorization, sent high effort, and passed sandbox, stream, cancel and cold resume checks.", flush=True)
        if t3_fixture:
            started = len(Model.requests)
            Model.release.clear()
            subprocess.run(["node", t3_fixture, binary, str(workspace)], check=True, env=env, timeout=225)
            Model.release.set()
            requests = Model.requests[started:]
            assert any(item.get("reasoning_effort") == "low" and "t3-acp-first" in str(item["messages"])
                       and "t3-acp-second" in str(item["messages"]) for item in requests)
            assert any("PROJECT_SKILL_BODY t3-acp-first" in str(item["messages"]) for item in requests)
            assert any("STANDARD_SKILL_BODY t3-acp-second" in str(item["messages"]) for item in requests)
            assert any("OPENSPEC_SKILL_BODY fresh-local" in str(item["messages"]) for item in requests)
            def last_user(item):
                return str(next(message["content"] for message in reversed(item["messages"]) if message["role"] == "user"))
            assert not any(last_user(item).strip() == "$project-skills" for item in requests)
            after_list = [item for item in requests if "OPENSPEC_SKILL_BODY after-list" in last_user(item)]
            assert len(after_list) == 1
            assert "LIST_HANDOFF_HISTORY" in str(after_list[0]["messages"]) and "LIST_HANDOFF_HISTORY" not in last_user(after_list[0])
            personal = [last_user(item) for item in requests if "STANDARD_SKILL_BODY after-handoff" in last_user(item)]
            assert len(personal) == 1 and "PERSONAL_HANDOFF_HISTORY" in personal[0]
            assert len(requests) == 10, [last_user(item) for item in requests]  # Both lists ran without inference.
            assert any("OPENSPEC_SKILL_BODY condensed-context" in last_user(item) and "CONDENSED_HANDOFF_HISTORY" in last_user(item) for item in requests)
            for marker in ("AMBIGUOUS_HISTORY_CHECK", "FAKE_MARKER_CHECK", "CURRENT_MARKER_CHECK"):
                prompts = [last_user(item) for item in requests if marker in last_user(item)]
                assert len(prompts) == 1 and "Selected skill" not in prompts[0], prompts
            assert not any("PERSONAL_SKILL_BODY" in last_user(item) for item in requests)
            assert not injected.exists() and Model.probes == 1
        trust_command("untrust", "ego-browser")
        with Acp(binary, args, workspace, env) as revoked:
            revoked.initialize()
            sid = revoked.request("session/new", **setup)["sessionId"]
            notice = revoked.until(lambda frame: frame.get("params", {}).get("update", {}).get("sessionUpdate") == "available_commands_update")
            assert pending_skill in notice["params"]["update"]["availableCommands"]
            before = len(Model.requests)
            assert revoked.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": "$ego-browser"}])["stopReason"] == "end_turn"
            reply = str(revoked.seen[-2])
            assert "codey acp skills inspect ego-browser" in reply and str(external) not in reply and len(Model.requests) == before
        if t3_fixture:
            before = len(Model.requests)
            subprocess.run(["node", t3_fixture, binary, str(workspace), "pending-chat"], check=True, env=env, timeout=140)
            assert len(Model.requests) == before
        write_skill(other / ".agents/skills", "ego-browser", "Ordinary same-name project skill", "SAME_NAME_PROJECT_BODY")
        with Acp(binary, args, other, env) as same_name:
            same_name.initialize()
            sid = same_name.request("session/new", cwd=str(other), mcpServers=[])["sessionId"]
            assert same_name.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": "$ego-browser"}])["stopReason"] == "end_turn"
            assert "SAME_NAME_PROJECT_BODY" in str(Model.requests[-1]["messages"])
            assert "EXTERNAL_SKILL_BODY" not in str(Model.requests[-1]["messages"])
        server.shutdown()


def run_review(binary, t3_fixture=None):
    with tempfile.TemporaryDirectory(prefix="codey-acp-review-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        root = Path(temp).resolve()
        home, workspace = root / "home", root / "workspace"
        workspace.mkdir()
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "apiKey": "review-fixture-key",
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "models": [{"id": "fixture-one"},
                {"id": "fixture-think", "reasoning": True, "compat": {"supportsReasoningEffort": True}}],
        }}}))
        (agent / "settings.json").write_text(json.dumps({"defaultProvider": "fixture", "defaultModel": "fixture-one"}))
        Thread(target=server.serve_forever, daemon=True).start()

        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
                                           cwd=workspace, env=env, text=True).strip()

        def put(name, value):
            (workspace / name).write_text(value + "\n")

        git("init", "-qb", "main")
        put(".gitignore", "ignore.txt")
        put("edit.txt", "ORIGINAL")
        git("add", ".")
        git("commit", "-qm", "Initial")
        git("checkout", "-qb", "topic")
        put("target.txt", "TARGET_COMMIT")
        git("add", "target.txt")
        git("commit", "-qm", "Target change")
        target = git("rev-parse", "HEAD")
        put("later.txt", "LATER_COMMIT")
        git("add", "later.txt")
        git("commit", "-qm", "Adjacent change")

        with Acp(binary, args, workspace, env) as acp:
            acp.request("initialize", protocolVersion=1, clientCapabilities={"elicitation": {"form": {}}})
            sid = acp.request("session/new", cwd=str(workspace), mcpServers=[])["sessionId"]
            menu = acp.until(lambda frame: frame.get("params", {}).get("update", {}).get("sessionUpdate") == "available_commands_update")
            assert review_command in menu["params"]["update"]["availableCommands"]

            def turn(text, *, succeeds=True):
                start = len(acp.seen)
                result = acp.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": text}], succeeds=succeeds)
                if not succeeds:
                    return result
                assert result["stopReason"] == "end_turn", result
                return "".join(frame.get("params", {}).get("update", {}).get("content", {}).get("text", "")
                               for frame in acp.seen[start:])

            before = len(Model.requests)
            assert "No changes to review." in turn("/review")
            assert turn("/review --commit short", succeeds=False)["code"] == -32602
            missing = turn("/review missing-branch")
            assert "The requested local base branch does not exist." in missing, missing
            assert len(Model.requests) == before
            put("edit.txt", "STAGED_EDIT")
            git("add", "edit.txt")
            put("edit.txt", "WORKTREE_EDIT")
            put("new.txt", "UNTRACKED")
            put("ignore.txt", "IGNORED_MARKER")
            index = workspace / ".git/index"
            before_index = index.read_bytes()
            before_files = {path.name: path.read_bytes() for path in workspace.iterdir() if path.is_file()}
            dirty = ("STAGED_EDIT", "WORKTREE_EDIT", "UNTRACKED")
            committed = ("TARGET_COMMIT", "LATER_COMMIT")
            for command, included, excluded in [
                ("/review", dirty, committed),
                ("/review main", committed, dirty),
                (f"/review --commit {target}", committed[:1], (*dirty, *committed[1:])),
            ]:
                before = len(Model.requests)
                reply = turn(command)
                assert reply.startswith(">> Code review started:") and reply.endswith("<< Code review finished >>"), reply
                assert "STREAM_OK" in reply and len(Model.requests) == before + 1, reply
                request = Model.requests[-1]
                prompt = str(request["messages"])
                assert not request.get("tools"), request
                assert all(marker in prompt for marker in included), prompt
                assert all(marker not in prompt for marker in (*excluded, "IGNORED_MARKER")), prompt

            def choose(choices, *, interrupt=False, error=None):
                start = len(acp.seen)
                before = len(Model.requests)
                acp.next_id += 1
                request_id = acp.next_id
                acp.send({"jsonrpc": "2.0", "id": request_id, "method": "session/prompt", "params": {
                    "sessionId": sid, "prompt": [{"type": "text", "text": "/review --interactive"}],
                }})
                for title, choice in choices:
                    form = acp.until(lambda frame: frame.get("method") == "elicitation/create")
                    assert form["params"]["message"].startswith(title), form
                    assert len(Model.requests) == before
                    properties = form["params"]["requestedSchema"]["properties"]
                    field, schema = next((key, spec) for key, spec in properties.items() if "oneOf" in spec)
                    response = {"action": "decline"} if choice is None else {"action": "accept", "content": {}}
                    if isinstance(choice, tuple):
                        response["content"][f"{field}__other"] = choice[0]
                    elif choice is not None:
                        selected = [option["const"] for option in schema["oneOf"] if option["title"] == choice]
                        assert len(selected) == 1, schema
                        response["content"][field] = selected[0]
                    if interrupt:
                        acp.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                    acp.send({"jsonrpc": "2.0", "id": form["id"], "result": response})
                reply = acp.until(lambda frame: frame.get("id") == request_id)
                if error:
                    assert reply["error"]["code"] == -32602 and error in reply["error"]["message"], reply
                    return ""
                assert reply["result"]["stopReason"] == ("cancelled" if interrupt else "end_turn"), reply
                return "".join(frame.get("params", {}).get("update", {}).get("content", {}).get("text", "")
                               for frame in acp.seen[start:])

            scope = "Review scope"
            for choices, included, excluded in [
                ([(scope, "Current changes")], dirty, committed),
                ([(scope, "Compare with a local branch"), ("Local branches", "main")], committed, dirty),
                ([(scope, "Review one local commit"),
                  ("Recent non-merge commits", f"{target[:12]} · Target change")],
                 committed[:1], (*dirty, *committed[1:])),
                ([(scope, "Review one local commit"), ("Recent non-merge commits", "Enter a full commit SHA"),
                  ("Enter a full commit SHA", (target,))], committed[:1], (*dirty, *committed[1:])),
            ]:
                before = len(Model.requests)
                reply = choose(choices)
                assert reply.startswith(">> Code review started:") and reply.endswith("<< Code review finished >>"), reply
                assert len(Model.requests) == before + 1 and "STREAM_OK" in reply, reply
                request = Model.requests[-1]
                prompt = str(request["messages"])
                assert not request.get("tools") and all(marker in prompt for marker in included), request
                assert not any(marker in prompt for marker in (*excluded, "IGNORED_MARKER")), request

            before = len(Model.requests)
            assert choose([(scope, "Review one local commit"), ("Recent non-merge commits", None)]) == "Review selection canceled."
            assert choose([(scope, "Current changes")], interrupt=True) == "Review selection canceled."
            choose([(scope, "Compare with a local branch"), ("Local branches", "Enter a branch name"),
                    ("Enter a branch name", ("HEAD",))], error="local branch name")
            assert len(Model.requests) == before

            put("slow.txt", "slow fixture")
            acp.next_id += 1
            request_id = acp.next_id
            acp.send({"jsonrpc": "2.0", "id": request_id, "method": "session/prompt",
                      "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "/review"}]}})
            acp.until(lambda frame: "SLOW_STARTED" in frame.get("params", {}).get("update", {}).get("content", {}).get("text", ""))
            acp.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
            assert acp.until(lambda frame: frame.get("id") == request_id)["result"]["stopReason"] == "cancelled"
            assert str(acp.seen[-2]["params"]["update"]["content"]["text"]).endswith("<< Code review finished >>")
            Model.release.set()
            (workspace / "slow.txt").unlink()
            assert "STREAM_OK" in turn("Continue with ordinary chat")
            normal = str(Model.requests[-1]["messages"])
            assert not any(marker in normal for marker in (*dirty, *committed, "SLOW_STARTED", "Code review started"))
            assert {path.name: path.read_bytes() for path in workspace.iterdir() if path.is_file()} == before_files
            assert index.read_bytes() == before_index
        with Acp(binary, args, workspace, env) as old_client:
            old_client.initialize()
            old_sid = old_client.request("session/new", cwd=str(workspace), mcpServers=[])["sessionId"]
            before = len(Model.requests)
            error = old_client.request("session/prompt", sessionId=old_sid,
                                       prompt=[{"type": "text", "text": "/review --interactive"}], succeeds=False)
            assert "cannot show the review menu" in error["message"], error
            assert len(Model.requests) == before
        if t3_fixture:
            before = len(Model.requests)
            subprocess.run(["node", t3_fixture, binary, str(workspace), "review"], check=True, env=env, timeout=140)
            requests = Model.requests[before:]
            assert len(requests) == 6, requests
            for request, included in zip(requests[:4], ("UNTRACKED", "TARGET_COMMIT", "LATER_COMMIT", "UNTRACKED"), strict=True):
                assert not request.get("tools") and included in str(request["messages"]), request
                assert "HANDOFF_HISTORY_MARKER" not in str(request["messages"]), request
            assert requests[4].get("tools") and "Normal handoff chat" in str(requests[4]["messages"])
            assert not requests[5].get("tools") and "UNTRACKED" in str(requests[5]["messages"])
            assert index.read_bytes() == before_index
        server.shutdown()
    print("PASS: installed Seatbelt ACP review scopes, no model tools, cancellation, unmodified files and index.", flush=True)


if __name__ == "__main__":
    executable = str(Path(sys.argv[1]).absolute())
    if sys.argv[2:3] == ["--review-only"]:
        run_review(executable, *sys.argv[3:])
    else:
        if sys.argv[2:] != ["--permissions-only"]:
            run(executable, *sys.argv[2:])
        run_permissions(executable)
