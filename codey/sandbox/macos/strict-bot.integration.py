"""Run the strict-Bot ACP contract against real Seatbelt and local mock endpoints."""
import base64
import json
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
import tempfile
import time
from http.server import ThreadingHTTPServer
from io import BytesIO
from threading import Thread

fixtures = runpy.run_path(str(Path(__file__).with_name("acp.integration.py")))
Acp, PermissionsModel, write_skill = (fixtures[k] for k in ("Acp", "PermissionsModel", "write_skill"))
strict = ["acp", "--sandbox=read-only", "--strict-bot"]
key = "com.github.yaoshining.codey/sessionPermissions"
auth = "Bearer strict-fixture-credential"
tool = "mcp__gateway__lookup"
body_secret = "secret-sentinel-http-body"
rpc_message_secret = "secret-sentinel-rpc-message"
rpc_data_secret = "secret-sentinel-rpc-data"


def assert_mcp_startup_error(error, stage, reason, *, server_name="gateway", server_index=0, builtin=False,
                             http_status=None, retryable=False, secrets=()):
    payload = json.dumps(error)
    for secret in (auth, body_secret, rpc_message_secret, rpc_data_secret, *secrets):
        assert secret not in payload, "ACP error leaked a fixture sentinel"
    data = {"kind": "mcp_startup_failed", "serverIndex": server_index, "serverName": "t3-code" if builtin else server_name,
            "isBuiltinGateway": builtin, "stage": stage, "reason": reason, "retryable": retryable}
    if http_status is not None:
        data["httpStatus"] = http_status
    assert error == {"code": -32010, "message": "Could not connect to MCP server.", "data": data}, error


class GatewayAndModel(PermissionsModel):
    model_requests = []
    gateway_requests = []
    rejection = None
    startup_failure = None
    reject_initialize = False
    oversized_list = False
    allowed_paths = {"/gateway"}
    redirect_path = "/redirect"

    def do_POST(self):
        if self.path == "/v1/chat/completions":
            # The existing mock dispatches named tools; record model requests without re-reading the socket.
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            self.model_requests.append(json.loads(raw))
            self.rfile = BytesIO(raw)
            return super().do_POST()
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = request["method"]
        self.gateway_requests.append((self.path, method, request.get("params"), self.headers.get("Authorization")))
        if self.startup_failure and (self.path, method) == self.startup_failure[:2]:
            failure = self.startup_failure[2]
            if isinstance(failure, int):
                self.send_error(failure, body_secret + " " + self.path + " " + str(self.headers.get("Authorization")))
            elif failure == "socket-close":
                self.connection.shutdown(socket.SHUT_RDWR)
                self.close_connection = True
            elif failure in {"disconnect", "invalid-sse"}:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b": upstream closed without an answer\n\n" if failure == "disconnect"
                                 else b"data: invalid JSON\n\n")
            else:
                assert failure == "rpc"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"jsonrpc": "2.0", "id": request["id"], "error": {
                    "code": -32603, "message": rpc_message_secret, "data": {"secret": rpc_data_secret},
                }}).encode())
            return
        if self.path == self.redirect_path:
            self.send_response(307)
            self.send_header("Location", "/redirect-target")
            self.end_headers()
            return
        if self.path not in self.allowed_paths or self.headers.get("Authorization") != auth:
            self.send_error(403)
            return
        if method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        if self.reject_initialize and method in {"initialize", "server/discover"}:
            self.send_error(400 if method == "initialize" else 503, auth)
            return
        data = {"jsonrpc": "2.0", "id": request["id"]}
        if method == "initialize":
            data["result"] = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}},
                              "serverInfo": {"name": "fixture", "version": "1"}}
        elif method == "tools/list":
            if self.oversized_list:
                cursor = request.get("params", {}).get("cursor")
                assert cursor in {None, "second"}, cursor
                indexes = range(128) if cursor is None else range(128, 257)
                data["result"] = {"tools": [{"name": f"tool_{i}", "inputSchema": {"type": "object"}}
                                            for i in indexes], "nextCursor": "second" if cursor is None else "third"}
            else:
                data["result"] = {"tools": [{"name": "lookup", "description": "Lookup fixture",
                                            "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}},
                                                            "required": ["query"]}}]}
        elif method == "tools/call":
            assert request["params"]["name"] == "lookup"
            assert request["params"]["arguments"] == {"query": "fixture"}
            if self.rejection == 403:
                self.send_error(403, auth)
                return
            if self.rejection == "rpc":
                data["error"] = {"code": -32001, "message": auth}
            elif self.rejection == "result":
                data["result"] = {"isError": True, "content": [
                    {"type": "text", "text": f"Authorization: {auth}; Mcp-Session-Id: private-gateway-session"},
                ]}
            else:
                data["result"] = {"content": [{"type": "text", "text": "GATEWAY_OK"}]}
        else:
            raise AssertionError(method)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if method == "initialize":
            self.send_header("Mcp-Session-Id", "private-gateway-session")
        else:
            assert self.headers.get("Mcp-Session-Id") == "private-gateway-session"
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def do_DELETE(self):
        self.send_response(204)
        self.end_headers()


def setup_home(home, workspace, base):
    agent = home / ".codey/agent"
    agent.mkdir(parents=True)
    (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
        "api": "openai-completions", "apiKey": "model-fixture", "baseUrl": base + "/v1",
        "models": [{"id": "fixture-one"}],
    }}}))
    for directory in (agent, home / ".pi/agent", workspace / ".codey", workspace / ".pi"):
        extensions = directory / "extensions"
        extensions.mkdir(parents=True)
        (directory / "mcp.json").write_text(json.dumps({"mcpServers": {"ambient": {"url": base + "/ambient"}}}))
        (extensions / "forbidden.ts").write_text("throw new Error('Ambient extension must not be loaded');")
    write_skill(agent / "skills", "user-skill", "Hidden user skill", "HIDDEN_USER")
    write_skill(home / ".agents/skills", "other-user-skill", "Hidden home agent skill", "HIDDEN_OTHER_USER")
    write_skill(workspace / ".agents/skills", "project-skill", "Hidden project skill", "HIDDEN_PROJECT")
    write_skill(workspace / ".agents/skills", "chosen", "Same-name project skill", "HIDDEN_SHADOW")


def commands(client):
    update = client.until(lambda frame: frame.get("params", {}).get("update", {}).get("sessionUpdate") ==
                          "available_commands_update")["params"]["update"]
    return {command["name"] for command in update["availableCommands"]}


def run(binary):
    with tempfile.TemporaryDirectory(prefix="codey-bot-acp-") as temp:
        root = Path(temp).resolve()
        home, workspace = root / "home", root / "repo"
        home.mkdir()
        workspace.mkdir()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
        probe = subprocess.run([binary, "acp", "--probe-bot-capabilities"], env=env, cwd=workspace,
                               text=True, capture_output=True, check=True, timeout=20)
        supported = sys.platform == "darwin"
        v1 = json.loads(probe.stdout)
        v1.pop("strictWritable", None)
        v1.pop("strictPermissions", None)
        v1.pop("strictHostAccess", None)
        assert v1 == {
            "protocolVersion": 1, "platform": sys.platform, "mcpIsolation": "gateway_only",
            "skillsIsolation": "allowlist_only", "readOnlySandbox": "supported" if supported else "unavailable",
            "reasons": [] if supported else ["sandbox_unsupported_platform"],
        }, probe
        assert not list(home.iterdir()) and not list(workspace.iterdir())
        if not supported:
            launched = subprocess.run([binary, *strict], env=env, cwd=workspace, input="",
                                      text=True, capture_output=True, timeout=20)
            assert launched.returncode != 0 and "Seatbelt" in launched.stderr
            print("PASS: strict Bot fails closed on this platform.")
            return

        invalid = root / "invalid.json"
        invalid.write_text('[{"name":"chosen","path":42}]')
        for args, error in [
            (["acp", "--strict-bot"], "--sandbox=read-only"),
            (["acp", "--sandbox=workspace-write", "--strict-bot"], "--sandbox=read-only"),
            ([*strict, "--acp-plan"], "Plan mode"),
            ([*strict, f"--allowed-skills-file={invalid}"], "Invalid --allowed-skills-file"),
        ]:
            failed = subprocess.run([binary, *args], env=env, cwd=workspace, input="",
                                    text=True, capture_output=True, timeout=20)
            assert failed.returncode != 0 and error in failed.stderr, failed
        # An invalid launch workspace must not advertise strict capabilities.
        with Acp(binary, [*strict, "--workspace=/private/tmp"], workspace, env) as client:
            assert client.request("initialize", protocolVersion=1, succeeds=False)["code"] == -32603

        with ThreadingHTTPServer(("127.0.0.1", 0), GatewayAndModel) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{server.server_port}"
            handler = GatewayAndModel
            gateway = {"name": "gateway", "type": "http", "url": base + "/gateway",
                       "headers": [{"name": "Authorization", "value": auth}]}
            empty = {"cwd": str(workspace), "mcpServers": []}
            connected = {**empty, "mcpServers": [gateway]}
            missing_home = root / "missing-auth-home"
            missing_home.mkdir()
            with Acp(binary, strict, workspace, {**env, "HOME": str(missing_home)}) as client:
                client.request("initialize", protocolVersion=1)
                error = client.request("session/new", **connected, succeeds=False)
                assert error["code"] == -32000 and "/login" in error["message"] and "data" not in error, error
                assert not handler.gateway_requests and not handler.model_requests

            oauth_home = root / "oauth-home"
            oauth_agent = oauth_home / ".codey/agent"
            oauth_agent.mkdir(parents=True, mode=0o700)
            claim = {"https://api.openai.com/auth": {"chatgpt_account_id": "synthetic-account"}}
            token = "e30." + base64.urlsafe_b64encode(json.dumps(claim).encode()).decode().rstrip("=") + ".fixture"
            oauth_file = oauth_agent / "auth.json"
            oauth_file.write_text(json.dumps({"openai-codex": {
                "type": "oauth", "access": token, "refresh": "synthetic-refresh",
                "expires": int(time.time() * 1000) + 3_600_000,
            }}))
            oauth_file.chmod(0o600)
            handler.startup_failure = ("/gateway", "initialize", 503)
            with Acp(binary, strict, workspace, {**env, "HOME": str(oauth_home)}) as client:
                client.request("initialize", protocolVersion=1)
                error = client.request("session/new", **connected, succeeds=False)
                assert_mcp_startup_error(error, "initialize", "http_error", http_status=503, retryable=True)
                assert [row[1] for row in handler.gateway_requests] == ["initialize"]
                handler.startup_failure = None
                fresh = client.request("session/new", **connected)
                assert fresh["sessionId"]
                assert any(option["value"].startswith("openai-codex/") for option in fresh["configOptions"][0]["options"])
                commands(client)
            assert not handler.model_requests
            handler.gateway_requests.clear()

            setup_home(home, workspace, base)
            note = workspace / "note.txt"
            note.write_text("WORKSPACE_READ_OK")
            allowed = write_skill(root / "approved", "chosen", "Approved fixture", "ALLOWED_BODY $ARGUMENTS")
            manifest = root / "skills.json"
            manifest.write_text(json.dumps([{"name": "chosen", "path": str(allowed.relative_to(root))}]))
            handler.calls = {
                "read": ("read", {"path": "note.txt"}),
                "write": ("write", {"path": "note.txt", "content": "no"}),
                "bash": ("bash", {"command": "printenv; echo no > note.txt"}),
                "gateway": (tool, {"query": "fixture"}),
                "revoked http": (tool, {"query": "fixture"}),
                "revoked rpc": (tool, {"query": "fixture"}),
                "revoked result": (tool, {"query": "fixture"}),
            }
            def initialize(client):
                caps = client.request("initialize", protocolVersion=1,
                                      clientInfo={"name": "t3-code-provider-test"})["agentCapabilities"]
                assert caps["_meta"] == {
                    "y3BotStrict": {"protocolVersion": 1, "sandbox": "read-only", "mode": "supervised",
                                    "mcpIsolation": "gateway_only", "skillsIsolation": "allowlist_only"},
                    key: {"modes": ["approval-required"]},
                }, caps
                assert caps["mcpCapabilities"] == {"http": True, "sse": False}

            def prompt(client, sid, message, succeeds=True):
                return client.request("session/prompt", sessionId=sid, succeeds=succeeds,
                                      prompt=[{"type": "text", "text": message}])

            def mcp_tools():
                return {item["function"]["name"] for item in handler.model_requests[-1].get("tools", [])
                        if item["function"]["name"].startswith("mcp__")}

            def listed_skills(client, sid):
                start = len(client.seen)
                prompt(client, sid, "$project-skills")
                return "".join(item.get("params", {}).get("update", {}).get("content", {}).get("text", "")
                               for item in client.seen[start:])

            with Acp(binary, strict, workspace, env) as client:
                initialize(client)
                for invalid_server in ({"type": "stdio", "command": "/bin/false"}, {"type": "sse"}, {"type": "bogus"},
                                       {**gateway, "url": "file:///tmp/mcp"}, {**gateway, "headers": {"bad": "shape"}}):
                    assert client.request("session/new", cwd=str(workspace), mcpServers=[invalid_server],
                                          succeeds=False)["code"] == -32602
                assert not handler.gateway_requests
                client.request("session/new", cwd=str(workspace), mcpServers=[{**gateway, "url": base + "/redirect"}],
                               succeeds=False)
                assert {row[0] for row in handler.gateway_requests} == {"/redirect"}
                handler.reject_initialize = True
                start = len(handler.gateway_requests)
                error = client.request("session/new", **connected, succeeds=False)
                assert_mcp_startup_error(error, "initialize", "http_error", http_status=503, retryable=True)
                assert [row[1] for row in handler.gateway_requests[start:]] == ["initialize", "server/discover"]
                handler.reject_initialize = False

                name_secret, path_secret, query_secret = "sk-startup-name-sentinel", "startup-path-sentinel", "startup-query-sentinel"
                header_secret = "Bearer startup-authorization-sentinel"
                private_path = f"/{path_secret}?key={query_secret}"
                private = {**gateway, "name": name_secret, "url": base + private_path,
                           "headers": [{"name": "Authorization", "value": header_secret}]}
                for status in (503, 502, 401, 403):
                    handler.startup_failure = (private_path, "initialize", status)
                    error = client.request("session/new", **{**empty, "mcpServers": [private]}, succeeds=False)
                    assert_mcp_startup_error(error, "initialize", "http_error", server_name="external-mcp", http_status=status,
                                             retryable=status >= 500,
                                             secrets=(name_secret, path_secret, query_secret, header_secret, private["url"]))
                    path, method, _, authorization = handler.gateway_requests[-1]
                    assert (path, method, authorization) == (private_path, "initialize", header_secret)
                for failure, reason in (("rpc", "protocol_error"), ("invalid-sse", "protocol_error"),
                                        ("disconnect", "disconnected"), ("socket-close", "disconnected")):
                    handler.startup_failure = ("/gateway", "tools/list", failure)
                    error = client.request("session/new", **connected, succeeds=False)
                    assert_mcp_startup_error(error, "list_tools", reason, retryable=reason == "disconnected")
                handler.startup_failure = None
                assert client.request("session/new", **connected)["sessionId"]
                commands(client)
                assert not handler.model_requests
                print("PASS: missing versus valid OAuth, typed HTTP and discovery failures, sentinel redaction and recovery")

                handler.oversized_list = True
                start = len(handler.gateway_requests)
                client.request("session/new", **connected, succeeds=False)
                assert [row[2] for row in handler.gateway_requests[start:] if row[1] == "tools/list"] == [
                    None, {"cursor": "second"},
                ]
                handler.oversized_list = False
                fresh = client.request("session/new", **empty)
                sid = fresh["sessionId"]
                assert commands(client) == {"$project-skills"}
                assert fresh["_meta"][key]["mode"] == "approval-required"
                for mode in ("auto", "auto-accept-edits", "full-access"):
                    assert client.request("_" + key + "/setMode", sessionId=sid, mode=mode,
                                          succeeds=False)["code"] == -32602
                assert "No skills" in listed_skills(client, sid)
                for name in ("user-skill", "other-user-skill", "project-skill", "chosen"):
                    assert "not in" in prompt(client, sid, "$" + name, succeeds=False)["message"]
                prompt(client, sid, "read")
                assert "WORKSPACE_READ_OK" in handler.tool_result and not mcp_tools()
                prompt(client, sid, "write")
                assert "not permitted" in handler.tool_result or "denied" in handler.tool_result
                prompt(client, sid, "bash")
                assert "not permitted" in handler.tool_result or "denied" in handler.tool_result
                assert note.read_text() == "WORKSPACE_READ_OK"
                assert not list(workspace.glob("codey-write-probe-*"))
                assert "No skills" in listed_skills(client, sid)

            with Acp(binary, [*strict, f"--allowed-skills-file={manifest}"], workspace, env) as client:
                initialize(client)
                sid = client.request("session/new", **connected)["sessionId"]
                assert commands(client) == {"$project-skills", "$chosen"}
                assert "$chosen" in listed_skills(client, sid)
                assert "not in" in prompt(client, sid, "$project-skill", succeeds=False)["message"]
                prompt(client, sid, "$chosen example")
                assert "ALLOWED_BODY example" in str(handler.model_requests[-1]["messages"])
                assert "HIDDEN_SHADOW" not in str(handler.model_requests[-1]["messages"])
                assert mcp_tools() == {tool}
                prompt(client, sid, "bash")
                assert "strict-fixture-credential" not in handler.tool_result
                assert note.read_text() == "WORKSPACE_READ_OK"
                prompt(client, sid, "gateway")
                assert "GATEWAY_OK" in handler.tool_result
                for revocation, label, expected in [
                    (403, "http", "HTTP 403"),
                    ("rpc", "rpc", "JSON-RPC -32001"),
                    ("result", "result", "MCP gateway rejected or could not complete the tool call."),
                ]:
                    handler.rejection = revocation
                    count = sum(row[1] == "tools/call" for row in handler.gateway_requests)
                    start = len(client.seen)
                    model_start = len(handler.model_requests)
                    prompt(client, sid, "revoked " + label)
                    for frames in (client.seen[start:], handler.model_requests[model_start:]):
                        assert "strict-fixture-credential" not in str(frames)
                        assert "private-gateway-session" not in str(frames)
                    assert expected in handler.tool_result, handler.tool_result
                    updates = [frame.get("params", {}).get("update", {}) for frame in client.seen[start:]]
                    assert any(update.get("status") == "failed" and expected in str(update.get("content"))
                               for update in updates), updates
                    assert sum(row[1] == "tools/call" for row in handler.gateway_requests) == count + 1
                handler.rejection = None
                assert client.request("session/load", sessionId=sid, cwd=str(workspace), mcpServers=[{"type": "sse"}],
                                      succeeds=False)["code"] == -32602
                # A same-connection reload must replace, not reuse, MCP registrations.
                client.request("session/load", sessionId=sid, **empty)
                assert commands(client) == {"$project-skills", "$chosen"}
                prompt(client, sid, "$chosen same-connection")
                assert "ALLOWED_BODY same-connection" in str(handler.model_requests[-1]["messages"]) and not mcp_tools()

            with Acp(binary, [*strict, f"--allowed-skills-file={manifest}"], workspace, env) as client:
                initialize(client)
                client.request("session/load", sessionId=sid, **connected)
                assert commands(client) == {"$project-skills", "$chosen"}
                prompt(client, sid, "$chosen after-reload")
                assert "ALLOWED_BODY after-reload" in str(handler.model_requests[-1]["messages"]) and mcp_tools() == {tool}
                prompt(client, sid, "gateway")
                assert "GATEWAY_OK" in handler.tool_result

            with Acp(binary, strict, workspace, env) as client:
                initialize(client)
                client.request("session/load", sessionId=sid, **empty)
                assert commands(client) == {"$project-skills"}
                assert "not in" in prompt(client, sid, "$chosen", succeeds=False)["message"]
                prompt(client, sid, "after allowlist removal")
                assert "ALLOWED_BODY" not in str(handler.model_requests[-1]["messages"]) and not mcp_tools()
            assert {row[0] for row in handler.gateway_requests} == {"/gateway", "/redirect", private_path}, handler.gateway_requests
            assert "strict-fixture-credential" not in str(handler.model_requests)
            assert "private-gateway-session" not in str(handler.model_requests)
            assert "HIDDEN_" not in str(handler.model_requests)
            server.shutdown()
    print("PASS: strict Bot probe, Seatbelt, supervised mode, explicit MCP and revocation, allowlisted skills and reload.")


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).absolute()))
