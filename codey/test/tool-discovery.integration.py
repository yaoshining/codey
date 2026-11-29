"""Check the Codey RPC loadout and search feedback with loopback-only fixtures."""

import json
import os
import runpy
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread


WATCH = "mcp__t3-code__watch_pull_request"
LINK = "mcp__t3-code__link_pull_request"
OTHER = "mcp__t3-code__list_pull_requests"
NEIGHBOR = "mcp__t3-code__watch_pull_request_updates"


def message_text(message):
    content = message["content"]
    return content if isinstance(content, str) else "".join(part["text"] for part in content)


class Fixture(BaseHTTPRequestHandler):
    requests = []
    mcp_methods = []
    mcp_calls = []
    catalog = []
    call_tools = False

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/mcp":
            self.reply_mcp(body)
            return
        assert self.path == "/v1/chat/completions", self.path
        messages = body["messages"]
        latest = max(i for i, message in enumerate(messages) if message["role"] == "user")
        query = message_text(messages[latest])
        declarations = {tool["function"]["name"] for tool in body.get("tools", [])}
        results = [message_text(message) for message in messages[latest:] if message["role"] == "tool"]
        self.requests.append((declarations, results))
        if self.call_tools and query != "first search" and len(results) == 1:
            name = LINK if query == "mixed search" else WATCH
            assert name in declarations, declarations
            call = self.tool_call(name, {})
            delta, reason = {"tool_calls": [call]}, "tool_calls"
        elif len(results) == (2 if query == "first search" or self.call_tools else 1):
            delta, reason = {"content": "SEARCH_COMPLETE"}, "stop"
            if self.call_tools and query != "first search":
                assert results[-1] == "SYNTHETIC_MCP_TOOL_REACHED", results
        else:
            query = {
                "first search": WATCH if not results else "watch_pull_request",
                "mixed search": "watch_pull_request, link_pull_request",
                "cold search": f"{LINK} {WATCH}",
            }[query]
            call = self.tool_call("tool_search", {"query": query, "limit": 1})
            delta, reason = {"tool_calls": [call]}, "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, finish in (({"role": "assistant", **delta}, None), ({}, reason)):
            event = {"id": "discovery-fixture", "object": "chat.completion.chunk", "model": "fixture", "created": 1,
                     "choices": [{"index": 0, "delta": chunk, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def tool_call(self, name, arguments):
        return {"index": 0, "id": f"call_{len(self.requests)}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)}}

    def reply_mcp(self, body):
        method = body["method"]
        self.mcp_methods.append(method)
        if method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        if method == "tools/call":
            assert self.call_tools and body["params"]["arguments"] == {}, body
            self.mcp_calls.append(body["params"]["name"])
            result = {"content": [{"type": "text", "text": "SYNTHETIC_MCP_TOOL_REACHED"}]}
        else:
            result = {
                "initialize": {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}},
                               "serverInfo": {"name": "discovery-fixture", "version": "1"}},
                "tools/list": {"tools": self.catalog},
            }[method]
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": result}).encode())


def run(binary, scenario, extension_path):
    rpc = runpy.run_path(str(Path(__file__).resolve().parents[1] / "sandbox/macos/rpc.integration.py"))["Rpc"]
    with tempfile.TemporaryDirectory(prefix="codey-discovery-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        root = Path(temp)
        home, project = root / "home", root / "project"
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        project.mkdir()
        base = f"http://127.0.0.1:{server.server_port}"
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "baseUrl": f"{base}/v1", "apiKey": "synthetic",
            "models": [{"id": "fixture"}],
        }}}))
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": str(agent)}
        extension = root / "fixture.mjs"
        if extension_path:
            extension = Path(extension_path).resolve()
            env.update(T3_MCP_URL=f"{base}/mcp", T3_MCP_BEARER_TOKEN="synthetic",
                       T3_PI_MCP_EXTENSION_PATH=str(extension), T3_PI_RUNTIME_MODE="full-access")
            names = [WATCH, LINK, OTHER] if scenario in ("y3", "excluded") else []
            Fixture.catalog = [{"name": name.rsplit("__", 1)[1], "description": name,
                                "inputSchema": {"type": "object"}} for name in names]
            Fixture.call_tools = scenario == "y3"
        else:
            (agent / "settings.json").write_text(json.dumps({"defaultTools": ["tool_search"]}))
            extension.write_text(f"""
export default (pi) => {{
    for (const name of {json.dumps([WATCH, LINK, OTHER, NEIGHBOR])}) {{
        pi.registerTool({{name, label: name, description: name, exposure: "deferred",
            parameters: {{type: "object"}}, async execute() {{ throw new Error("Fixture tool must not run"); }}}});
    }}
}};
""")
        Thread(target=server.serve_forever, daemon=True).start()
        flags = ["--mode", "rpc", "--offline", "--no-approve", "--provider", "fixture", "--model", "fixture",
                 "-e", str(extension)]
        if scenario == "excluded":
            flags.extend(["--exclude-tools", ",".join([WATCH, LINK])])

        def turn(client, prompt):
            offset = len(Fixture.requests)
            client.request("prompt", message=prompt)
            completed = client.until(lambda frame: frame.get("type") == "agent_end")
            assert "SEARCH_COMPLETE" in str(completed), completed
            return Fixture.requests[offset:]

        with rpc(binary, flags, project, env) as client:
            first = turn(client, "first search")
            mixed = turn(client, "mixed search")
            session = client.request("get_state")["sessionFile"]
            assert session and Path(session).is_file()
        with rpc(binary, [*flags, "--session", session], project, env) as client:
            cold = turn(client, "cold search")
        offset = len(Fixture.requests)
        printed = subprocess.run([binary, *flags[2:], "--no-session", "-p", "first search"], cwd=project,
                                 env=env, text=True, capture_output=True, check=True, timeout=24)
        assert "SEARCH_COMPLETE" in printed.stdout, (printed.stdout, printed.stderr)
        assert Fixture.requests[offset:] == first

        if scenario in ("absent", "excluded"):
            for declarations, results in [*first, *mixed, *cold]:
                assert WATCH not in declarations and LINK not in declarations, declarations
                assert all("No matching tools found" in result for result in results), results
        elif scenario == "y3":
            for declarations, results in [*first, *mixed, *cold]:
                assert {WATCH, LINK, OTHER} <= declarations, declarations
                assert all(not name.startswith("mcp__t3_code__") for name in declarations), declarations
                assert all("Already loaded" in result for result in results if result != "SYNTHETIC_MCP_TOOL_REACHED"), results
            for _, results in cold[1:]:
                assert WATCH in results[0] and LINK in results[0], results
            assert Fixture.mcp_calls == ["link_pull_request", "watch_pull_request"], Fixture.mcp_calls
        else:
            assert WATCH not in first[0][0] and LINK not in first[0][0], first[0]
            assert WATCH in first[1][0] and f"- {WATCH}:" in first[1][1][-1], first[1]
            assert {WATCH, NEIGHBOR} <= first[2][0] and NEIGHBOR in first[2][1][-1], first[2]
            assert {WATCH, LINK} <= mixed[-1][0] and f"- {LINK}:" in mixed[-1][1][-1], mixed
            assert {WATCH, LINK} <= cold[0][0], cold
            for _, results in (first[-1], mixed[-1], cold[-1]):
                assert ("Already loaded" in results[-1]) == (scenario == "codey"), results
            if scenario == "codey":
                assert WATCH in cold[-1][1][-1] and LINK in cold[-1][1][-1], cold
        if extension_path:
            assert Fixture.mcp_methods.count("tools/list") >= 2, Fixture.mcp_methods
            if scenario != "y3":
                assert not Fixture.mcp_calls, Fixture.mcp_calls
    print(f"PASS: {scenario}, first exact discovery, same-turn re-search, next turn and cold resume")


if __name__ == "__main__":
    run(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
