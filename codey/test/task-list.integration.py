"""Exercise progress snapshots through installed Codey RPC and Local ACP."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread


def item(step, status="pending"):
    return {"step": step, "status": status}


PLAN = [
    {"plan": [item("Inspect inputs", "in_progress"), item("Implement"), item("Verify")]},
    {"explanation": "Inspection complete", "plan": [
        item("Inspect inputs", "completed"), item("Implement", "in_progress"), item("Verify"),
    ]},
    {"plan": [item(step, "completed") for step in ("Inspect inputs", "Implement", "Verify")]},
]
INVALID = [
    {"plan": [item("Bad status", "unknown")]},
    {"plan": [item("One", "in_progress"), item("Two", "in_progress")]},
    {"plan": [item("Line\nbreak")]},
    {"plan": [item("   ")]},
    {"plan": [item("x" * 161)]},
    {"plan": [item(str(i)) for i in range(17)]},
    {"plan": [], "explanation": "\x1b[31mUnsafe"},
    {"plan": [], "version": 2},
]
NEXT = [{"plan": [item("New task", "in_progress")]}, {"plan": []}]


class Model(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions", self.path
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        latest = max(i for i, message in enumerate(messages) if message["role"] == "user")
        prompt = messages[latest]["content"]
        if isinstance(prompt, list):
            prompt = "".join(part["text"] for part in prompt)
        tools = {tool["function"]["name"] for tool in request.get("tools", [])}
        self.requests.append(tools)
        if prompt == "tools disabled":
            assert "update_plan" not in tools, tools
        else:
            assert "update_plan" in tools, tools
        outcomes = [message for message in messages[latest:] if message["role"] == "tool"]
        cases = {"first fixture": PLAN, "invalid fixture": INVALID, "new fixture": NEXT, "tools disabled": [],
                 "CODEY_ACP_FIRST": PLAN, "CODEY_ACP_INVALID": INVALID, "CODEY_ACP_NEW": NEXT,
                 "CODEY_ACP_FOLLOWUP": []}
        command = next(line for line in prompt.splitlines() if line in cases)
        plan = cases[command]
        if len(outcomes) < len(plan):
            call = {"index": 0, "id": f"plan_{len(self.requests)}", "type": "function",
                    "function": {"name": "update_plan", "arguments": json.dumps(plan[len(outcomes)])}}
            delta, finish = {"tool_calls": [call]}, "tool_calls"
        else:
            delta, finish = {"content": "FIXTURE_FINISHED"}, "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, reason in (({"role": "assistant", **delta}, None), ({}, finish)):
            event = {"id": "task-list-fixture", "object": "chat.completion.chunk", "model": "fixture", "created": 1,
                     "choices": [{"index": 0, "delta": chunk, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def run(binary, native, terminal, acp=False, adapter=None):
    rpc = runpy.run_path(str(Path(__file__).resolve().parents[1] / "sandbox/macos/rpc.integration.py"))["Rpc"]
    with tempfile.TemporaryDirectory(prefix="codey-task-list-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        root = Path(tmp).resolve()
        home, project = root / "home", root / "project"
        project.mkdir()
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "apiKey": "synthetic-key", "models": [{"id": "fixture"},
                *([{"id": "fixture-think", "reasoning": True, "compat": {"supportsReasoningEffort": True}}] if acp else [])],
        }}}))
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        env = {"HOME": str(home), "PATH": os.environ["PATH"]}
        if acp:
            acp_fixture = Path(__file__).resolve().parents[1] / "sandbox/macos/acp.integration.py"
            with runpy.run_path(str(acp_fixture))["Acp"](binary, ["acp", "--sandbox=read-only"], project, env) as client:
                client.initialize()
                setup = {"cwd": str(project), "mcpServers": []}
                sid = client.request("session/new", **setup)["sessionId"]
                for prompt, snapshots in (("CODEY_ACP_FIRST", PLAN), ("CODEY_ACP_INVALID", []),
                                          ("CODEY_ACP_NEW", NEXT), ("CODEY_ACP_FOLLOWUP", [])):
                    start = len(client.seen)
                    result = client.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": prompt}])
                    updates = [frame["params"]["update"] for frame in client.seen[start:] if frame.get("method") == "session/update"]
                    assert result["stopReason"] == "end_turn"
                    assert any(item.get("content", {}).get("text") == "FIXTURE_FINISHED" for item in updates)
                    plans = [item["entries"] for item in updates if item["sessionUpdate"] == "plan"]
                    assert plans == [[{"content": step["step"], "status": step["status"], "priority": "medium"}
                                      for step in entry["plan"]] for entry in snapshots], plans
                    assert not any(item["sessionUpdate"].startswith("tool_call") for item in updates), updates
                start = len(client.seen)
                client.request("session/load", sessionId=sid, **setup)
                assert not any(item.get("params", {}).get("update", {}).get("sessionUpdate") == "plan"
                               for item in client.seen[start:])
            if adapter:
                subprocess.run(["node", adapter, binary, str(project), "task-list"], check=True, env=env, timeout=150)
            assert not list(project.iterdir()), list(project.iterdir())
            server.shutdown()
            print("PASS: installed ACP publishes task snapshots, ignores invalid input and does not replay on turn or session load.")
            return
        flags = ["--mode", "rpc", "--offline", "--no-approve", "--no-session",
                 "--provider", "fixture", "--model", "fixture"]
        if native:
            flags.extend(["--sandbox=workspace-write", "--native-auto"])
        else:
            flags.append("--no-mcp")

        def turn(client, message):
            start = len(client.seen)
            client.request("prompt", message=message)
            client.until(lambda frame: frame.get("type") == "agent_settled")
            frames = client.seen[start:]
            assert any(frame.get("type") == "message_end" and "FIXTURE_FINISHED" in str(frame) for frame in frames), frames
            assert not any(frame.get("type") == "extension_ui_request" for frame in frames), frames
            assert not list(project.iterdir()), list(project.iterdir())
            return [frame for frame in frames if frame.get("type") == "tool_execution_end"]

        with rpc(binary, flags, project, env) as client:
            state = client.request("get_state")
            if native:
                assert state["codeyNativeAuto"]["backend"] == "seatbelt", state
                assert state["codeyNativeAuto"]["toolsEnabled"], state
            for message, expected in (("first fixture", PLAN), ("invalid fixture", INVALID), ("new fixture", NEXT)):
                events = turn(client, message)
                assert len(events) == len(expected), events
                assert all(event["toolName"] == "update_plan" and "parentToolCallId" not in event for event in events), events
                snapshots = [event["result"].get("details", {}).get("codeyTaskList") for event in events]
                if message == "invalid fixture":
                    assert snapshots == [None] * len(expected) and all(event["isError"] for event in events), events
                else:
                    assert snapshots == [{"version": 1, **snapshot} for snapshot in expected], snapshots
                    assert not any(event["isError"] for event in events), events
            assert len({frame["toolCallId"] for frame in client.seen if frame.get("type") == "tool_execution_end"}) == len(PLAN + INVALID + NEXT)
        with rpc(binary, [*flags, "--no-tools"], project, env) as client:
            assert turn(client, "tools disabled") == []
        if terminal:
            import pexpect

            with pexpect.spawn(binary, flags[2:], cwd=str(project), env={**env, "TERM": "xterm-256color"},
                               encoding="utf-8", timeout=24, dimensions=(38, 136)) as tty:
                tty.expect_exact("描述你想完成的任务")
                tty.send("first fixture\r")
                tty.expect_exact("[>] Inspect inputs")
                tty.expect_exact("[>] Implement")
                tty.expect_exact("[x] Verify")
                tty.expect_exact("FIXTURE_FINISHED")
                tty.send("/tasks\r")
                tty.expect_exact("任务进度")
                tty.expect_exact("[x] Verify")
                tty.send("\x1b")
                tty.expect_exact("输入下一条消息")
                tty.send("/quit\r")
                tty.expect(pexpect.EOF)
        server.shutdown()
    print(f"PASS: {'native Auto' if native else 'ordinary'} RPC task-list snapshots, invalid inputs, turn isolation, clearing, and --no-tools")


if __name__ == "__main__":
    if sys.argv[2:3] == ["--acp"]:
        run(sys.argv[1], False, False, acp=True, adapter=sys.argv[3] if len(sys.argv) > 3 else None)
    else:
        run(sys.argv[1], "--native-auto" in sys.argv[2:], "--terminal" in sys.argv[2:])
