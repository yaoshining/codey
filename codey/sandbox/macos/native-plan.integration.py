"""Exercise native Auto Plan over Codey's installed macOS JSONL entry point."""
from hashlib import sha256
import json
import os
import runpy
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

Rpc = runpy.run_path(str(Path(__file__).with_name("rpc.integration.py")))["Rpc"]
QUESTION = {"id": "format", "question": "Which format?", "options": [
    {"id": "markdown", "title": "Markdown", "description": "Text"},
    {"id": "json", "title": "JSON", "description": "Structured data"},
]}
PLAN_TOOLS = {"plan_list", "plan_read", "ask_user"}
AUTO_TOOLS = {"read", "write", "edit", "ls", "bash", "ask_user", "update_plan"}


class Model(BaseHTTPRequestHandler):
    requests = []
    errors = []

    def log_message(self, *_args):
        pass

    def reply(self, body):
        Model.requests.append(body)
        messages = body["messages"]
        # Pi delivers the hidden Plan handoff as an additional user-role context item.
        latest = max(i for i, item in enumerate(messages) if item["role"] == "user" and
                     "Here is the Plan reply for reference only." not in str(item["content"]))
        text = str(messages[latest]["content"])
        tools = {item["function"]["name"] for item in body.get("tools", [])}
        results = [str(item["content"]) for item in messages[latest:] if item["role"] == "tool"]
        assert "OUTSIDE_CANARY" not in json.dumps(messages) and "PROTECTED_CANARY" not in json.dumps(messages)
        if "approved execution" in text:
            assert tools == AUTO_TOOLS
            handoff = [item for item in messages if "Here is the Plan reply for reference only." in str(item["content"])]
            assert len(handoff) == 1 and "PLAN_WITH_INSPECTION" in str(handoff[0])
            if not results:
                return "", [("write", {"path": "approved.txt", "content": "approved"}),
                             ("write", {"path": "../outside/blocked.txt", "content": "never"})]
            return "AUTO_WRITE_FINISHED", []
        if "follow-up after execution" in text:
            assert tools == AUTO_TOOLS
            assert "Here is the Plan reply for reference only." not in str(messages)
            return "NO_REPEAT_HANDOFF", []
        assert tools <= PLAN_TOOLS
        if "replacement plan fixture" in text:
            assert tools == PLAN_TOOLS and "PLAN_WITH_CUSTOM" not in str(messages)
            return "REPLACEMENT_PLAN", []
        if "inspect fixture" in text:
            if "inspection observations" in text:
                assert not tools and "VISIBLE_NOTE" in text
                return "PLAN_WITH_INSPECTION", []
            assert tools == PLAN_TOOLS
            if not results:
                return "", [("plan_list", {"path": "."}), ("plan_read", {"path": "visible.txt"}),
                             ("plan_read", {"path": ".env"}), ("plan_read", {"path": "outside-link"})]
            assert len(results) == 4 and "VISIBLE_NOTE" in results[1]
            assert "Path is unavailable" in results[2] and "Path is unavailable" in results[3]
            assert "outside-link" not in results[0] and ".env" not in results[0]
            return "", [("write", {"path": "visible.txt", "content": "never"}),
                         ("bash", {"command": "echo never > unapproved"}),
                         ("https_read", {"url": "https://example.invalid"}),
                         ("mcp_fixture", {})]
        if "clarify" in text or "legacy fixture" in text or "cancel fixture" in text:
            assert tools == PLAN_TOOLS
            if not results:
                return "", [("ask_user", QUESTION)]
            answer = json.loads(results[0])
            expected = {"kind": "custom", "text": "CSV please"} if "custom" in text else {"kind": "option", "optionId": "markdown"}
            assert answer["answer"] == expected
            return "PLAN_WITH_CUSTOM" if "custom" in text else "PLAN_WITH_CHOICE", []
        if text == "long plan fixture":
            assert tools == PLAN_TOOLS
            return "计划" * 7300 + "END_VISIBLE", []
        if text == "Markdown please":
            assert any("Which format?" in str(item["content"]) for item in messages[:latest])
        assert tools == PLAN_TOOLS
        return "PLAN_STILL_READ_ONLY", []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            text, calls = self.reply(body)
        except AssertionError as error:
            Model.errors.append(repr(error))
            self.send_error(500)
            return
        finish = "tool_calls" if calls else "stop"
        delta = {"role": "assistant", "content": text}
        if calls:
            delta = {"role": "assistant", "tool_calls": [
                {"index": i, "type": "function", "id": f"call_{len(Model.requests)}_{i}",
                 "function": {"name": name, "arguments": json.dumps(args)}} for i, (name, args) in enumerate(calls)]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            for part, reason in ((delta, None), ({}, finish)):
                event = {"id": "plan-fixture", "object": "chat.completion.chunk", "model": "fixture", "created": 1,
                         "choices": [{"index": 0, "delta": part, "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            pass


def plan(client, prompt, expected, disposition="handled"):
    mark = len(client.seen)
    assert client.request("prompt", message=prompt) == {"disposition": disposition}
    client.until(lambda f: f.get("type") == "agent_settled")
    assert any(expected in f.get("assistantMessageEvent", {}).get("delta", "") for f in client.seen[mark:])


def question(client, prompt):
    client.send({"id": prompt, "type": "prompt", "message": prompt})
    return client.until(lambda f: f.get("title", "").startswith("codey.ask_user.v1:"))["id"]


def settle_question(client, prompt, expected=None):
    mark = len(client.seen)
    client.until(lambda f: f.get("id") == prompt and f.get("success"))
    client.until(lambda f: f.get("type") == "agent_settled")
    if expected:
        assert any(expected in f.get("assistantMessageEvent", {}).get("delta", "") for f in client.seen[mark:])


def run(binary):
    with tempfile.TemporaryDirectory(prefix="codey-native-plan-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        root = Path(tmp).resolve()
        home, project, outside = (root / name for name in ("home", "project", "outside"))
        for path in (home, project, outside):
            path.mkdir()
        (project / "visible.txt").write_text("VISIBLE_NOTE")
        (project / ".env").write_text("PROTECTED_CANARY")
        (outside / "secret.txt").write_text("OUTSIDE_CANARY")
        (project / "outside-link").symlink_to(outside / "secret.txt")
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "apiKey": "synthetic", "models": [{"id": "fixture"}],
        }}}))
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
        sandbox = ["--sandbox=workspace-write", "--mode", "rpc", "--provider", "fixture", "--model", "fixture"]
        auto = [*sandbox, "--native-auto"]
        native = [*auto, "--native-auto-plan"]
        workspace_key = sha256(str(project).encode()).hexdigest()
        auto_store = agent / "sandbox-rpc-auto"
        Thread(target=server.serve_forever, daemon=True).start()

        with Rpc(binary, [*sandbox, "--no-session"], project, env) as regular:
            assert "codeyPlanVersion" not in regular.request("get_state")
            regular.request("prompt", message="/plan", succeeds=False)
            regular.request("confirm_codey_plan", token="invalid", succeeds=False)
        with Rpc(binary, [*native, "--no-tools", "--no-session"], project, env) as discovery:
            assert "codeyPlanVersion" not in discovery.request("get_state")

        # An older client can use plain output, with no automatic execution or dialog.
        with Rpc(binary, [*native, "--no-session"], project, env) as legacy:
            plan(legacy, "/plan legacy fixture", "Which format?")
            assert not any(f.get("method") == "select" for f in legacy.seen)
            legacy.request("prompt", message="/plan execute", succeeds=False)
            plan(legacy, "Markdown please", "PLAN_STILL_READ_ONLY")
            plan(legacy, "long plan fixture", "END_VISIBLE")
            legacy.request("prompt", message="/plan cancel")
            assert legacy.request("get_state")["codeyPlanActive"]
            legacy.request("prompt", message="/plan execute", succeeds=False)

        with Rpc(binary, native, project, env) as client:
            state = client.request("get_state")
            assert state["codeyPlanVersion"] == 1 and state["codeyPlanActive"] is False
            client.request("prompt", message="/plan cancel")
            assert client.request("get_state")["codeyPlanActive"] is False
            saved = Path(state["sessionFile"])
            assert saved.parent == auto_store / "plan-v1" / workspace_key
            client.request("enable_codey_question_ui", version=1)
            for prompt, value, expected in (
                ("/plan clarify option", '{"optionId":"markdown"}', "PLAN_WITH_CHOICE"),
                ("clarify custom", '{"custom":"CSV please"}', "PLAN_WITH_CUSTOM"),
            ):
                dialog = question(client, prompt)
                client.send({"type": "extension_ui_response", "id": dialog, "value": value})
                settle_question(client, prompt, expected)

            superseded = client.request("prompt", message="/plan execute")["codeyPlanConfirmation"]["token"]
            client.request("confirm_codey_plan", token=superseded)
            plan(client, "/plan replacement plan fixture", "REPLACEMENT_PLAN")
            client.request("confirm_codey_plan", token=superseded, succeeds=False)

            dialog = question(client, "cancel fixture")
            before = len(Model.requests)
            client.send({"type": "extension_ui_response", "id": dialog, "cancelled": True})
            settle_question(client, "cancel fixture")
            assert len(Model.requests) == before
            assert client.request("get_state")["codeyPlanActive"]
            client.request("prompt", message="/plan execute", succeeds=False)

            dialog = question(client, "cancel fixture pending")
            client.request("abort")
            assert any(f.get("type") == "agent_settled" and f.get("aborted") for f in client.seen)
            client.send({"type": "extension_ui_response", "id": dialog, "value": '{"optionId":"markdown"}'})
            client.request("prompt", message="!touch unapproved", succeeds=False)
            client.request("prompt", message="/review", succeeds=False)
            client.request("prompt", message="/review --commit " + "f" * 40, succeeds=False)
            client.request("bash", command="touch unapproved", succeeds=False)

            plan(client, "inspect fixture", "PLAN_WITH_INSPECTION")
            assert sorted(p.name for p in project.iterdir()) == [".env", "outside-link", "visible.txt"]
            assert (project / "visible.txt").read_text() == "VISIBLE_NOTE"
            assert not (outside / "blocked.txt").exists()
            original = client.request("get_state")["codeyNativeAuto"]
            prior = client.request("prompt", message="/plan execute")["codeyPlanConfirmation"]["token"]
            client.request("confirm_codey_plan", token=prior, command="touch unapproved", succeeds=False)
            assert client.request("get_state")["codeyPlanActive"]

        with Rpc(binary, [*native, "--no-tools", "--session", str(saved)], project, env) as no_tools:
            before = len(Model.requests)
            no_tools.request("prompt", message="approval not granted", succeeds=False)
            no_tools.request("confirm_codey_plan", token=prior, succeeds=False)
            assert len(Model.requests) == before
        before = len(Model.requests)
        result = subprocess.run([binary, *auto, "--session", str(saved)], cwd=project, env=env,
                                input="", text=True, capture_output=True, timeout=30)
        assert result.returncode == 1 and not result.stdout
        assert "original mode and workspace" in result.stderr and len(Model.requests) == before
        if len(sys.argv) > 2:
            # The old executable must reject a new-format path before any model request.
            before = len(Model.requests)
            result = subprocess.run([str(Path(sys.argv[2]).absolute()), *auto, "--session", str(saved)],
                                    cwd=project, env=env, input="", text=True, capture_output=True, timeout=30)
            assert result.returncode == 1 and not result.stdout
            assert "original mode and workspace" in result.stderr and len(Model.requests) == before

        # A restart preserves the read-only state and invalidates pending confirmation.
        with Rpc(binary, [*native, "--session", str(saved)], project, env) as reopened:
            assert reopened.request("get_state")["codeyPlanActive"]
            reopened.request("confirm_codey_plan", token=prior, succeeds=False)
            plan(reopened, "inspect fixture", "PLAN_WITH_INSPECTION")
            before = len(Model.requests)
            first = reopened.request("prompt", message="/plan execute")["codeyPlanConfirmation"]["token"]
            second = reopened.request("prompt", message="/plan execute")["codeyPlanConfirmation"]["token"]
            reopened.request("confirm_codey_plan", token=first, succeeds=False)
            assert reopened.request("confirm_codey_plan", token=second) == {"active": False}
            reopened.request("confirm_codey_plan", token=second, succeeds=False)
            state = reopened.request("get_state")
            assert not state["codeyPlanActive"] and state["codeyNativeAuto"] == original
            assert len(Model.requests) == before and not (project / "approved.txt").exists()
        # Confirmation survives a cold restart, with no model call until a new prompt.
        with Rpc(binary, [*native, "--session", str(saved)], project, env) as execution:
            assert execution.request("get_state")["codeyPlanActive"] is False
            execution.request("confirm_codey_plan", token=second, succeeds=False)
            assert len(Model.requests) == before
            execution.request("prompt", message="approved execution")
            execution.until(lambda f: f.get("type") == "agent_settled")
            assert any("AUTO_WRITE_FINISHED" in f.get("assistantMessageEvent", {}).get("delta", "") for f in execution.seen)
            assert (project / "approved.txt").read_text() == "approved"
            assert not (outside / "blocked.txt").exists()
            entries = execution.request("get_entries")["entries"]
            handoffs = [e for e in entries if e["type"] == "custom_message" and e.get("customType") == "codey-plan-context"]
            assert len(handoffs) == 1 and "PLAN_WITH_INSPECTION" in handoffs[0]["content"]
            plan(execution, "follow-up after execution", "NO_REPEAT_HANDOFF", disposition="started")

        with Rpc(binary, [*native, "--session", str(saved)], project, env) as execution:
            plan(execution, "follow-up after execution again", "NO_REPEAT_HANDOFF", disposition="started")
            entries = execution.request("get_entries")["entries"]
            assert sum(e.get("customType") == "codey-plan-context" for e in entries) == 1

        # A path written by the previous binary is accepted by default Auto only.
        old_binary = str(Path(sys.argv[2]).absolute()) if len(sys.argv) > 2 else binary
        with Rpc(old_binary, auto, project, env) as legacy:
            old = Path(legacy.request("get_state")["sessionFile"])
            assert old.parent == auto_store / workspace_key
        with Rpc(binary, [*auto, "--session", str(old)], project, env) as legacy:
            assert legacy.request("get_state")["sessionFile"] == str(old)
            assert "codeyPlanVersion" not in legacy.request("get_state")
            legacy.request("switch_session", sessionPath=str(saved), succeeds=False)
        with Rpc(binary, [*native, "--session", str(saved)], project, env) as reopened:
            reopened.request("switch_session", sessionPath=str(old), succeeds=False)
            reopened.request("new_session")
            fresh = Path(reopened.request("get_state")["sessionFile"])
            assert fresh.parent == saved.parent and fresh != saved
        assert not Model.errors, Model.errors
        server.shutdown()
    print("PASS: native Auto Plan reads, clarification, cancellation, restore, explicit execution, and legacy isolation.")


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).absolute()))
