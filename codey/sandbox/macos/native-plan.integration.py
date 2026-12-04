"""Exercise Plan through the installed macOS terminal or native Auto JSONL entry point."""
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
    execution_tools = AUTO_TOOLS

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
        if "task list fixture" in text and "after task list fixture" not in text:
            assert tools == self.execution_tools
            if len(results) == 1:
                assert "at most one in_progress step" in results[0]
            if len(results) >= 2:
                assert all("Task list updated." in result for result in results[1:])
            steps = [
                [("Rejected A", "in_progress"), ("Rejected B", "in_progress")],
                [("Inspect fixture", "in_progress"), ("Verify result", "pending")],
                [("Inspect fixture", "completed"), ("Verify result", "in_progress")],
                [],
            ]
            if len(results) == len(steps):
                return "TASK_LIST_TURN_DONE", []
            return "", [("update_plan", {"plan": [
                {"step": step, "status": status} for step, status in steps[len(results)]
            ]})]
        if "after task list fixture" in text:
            assert tools == self.execution_tools and not results
            return "NEXT_TURN_DONE", []
        if "approved execution" in text:
            assert tools == self.execution_tools
            handoff = [item for item in messages if "Here is the Plan reply for reference only." in str(item["content"])]
            assert len(handoff) == 1 and "PLAN_WITH_INSPECTION" in str(handoff[0])
            if not results:
                return "", [("write", {"path": "approved.txt", "content": "approved"}),
                             ("write", {"path": "../outside/blocked.txt", "content": "never"})]
            return "AUTO_WRITE_FINISHED", []
        if "follow-up after execution" in text:
            assert tools == self.execution_tools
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


def setup_fixture(root, port):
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
        "api": "openai-completions", "baseUrl": f"http://127.0.0.1:{port}/v1",
        "apiKey": "synthetic", "models": [{"id": "fixture"}],
    }}}))
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}
    return home, project, outside, agent, env


def run(binary):
    with tempfile.TemporaryDirectory(prefix="codey-native-plan-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        root = Path(tmp).resolve()
        home, project, outside, agent, env = setup_fixture(root, server.server_port)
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


def run_terminal(binary):
    import pexpect

    Model.execution_tools = AUTO_TOOLS | {"https_read"}
    with tempfile.TemporaryDirectory(prefix="codey-terminal-plan-") as tmp, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        _, project, outside, _, env = setup_fixture(Path(tmp).resolve(), server.server_port)
        env["TERM"] = "xterm-256color"
        Thread(target=server.serve_forever, daemon=True).start()
        args = ["--sandbox=workspace-write", "--provider", "fixture", "--model", "fixture"]
        plan_prompt = "codey-plan> "
        sandbox_prompt = "codey-sandbox> "
        with pexpect.spawn(binary, args, cwd=project, env=env, encoding="utf-8",
                           dimensions=(40, 160), timeout=40) as tty:
            tty.expect_exact(sandbox_prompt)
            tty.send("/help\r")
            tty.expect_exact("/plan [task]")
            tty.expect_exact(sandbox_prompt)
            tty.send("task list fixture\r")
            tty.expect_exact("[>] Inspect fixture")
            assert "Rejected A" not in tty.before and "Rejected B" not in tty.before
            tty.expect_exact("[ ] Verify result")
            tty.expect_exact("[x] Inspect fixture")
            tty.expect_exact("[>] Verify result")
            tty.expect_exact("Task list cleared.")
            tty.expect_exact("TASK_LIST_TURN_DONE")
            tty.expect_exact(sandbox_prompt)
            assert sorted(path.name for path in project.iterdir()) == [".env", "outside-link", "visible.txt"]
            tty.send("after task list fixture\r")
            tty.expect_exact("NEXT_TURN_DONE")
            assert "Task list" not in tty.before and "Verify result" not in tty.before
            tty.expect_exact(sandbox_prompt)
            count = len(Model.requests)
            tty.send("/plan\r")
            tty.expect_exact("Plan mode · read-only")
            tty.expect_exact(plan_prompt)
            for command in ("!touch unapproved", "!!touch unapproved", "/review", "/worktree", "/mcp", "@visible.txt", "/approve"):
                tty.send(f"{command}\r")
                tty.expect_exact("This command is unavailable in Plan mode.")
                tty.expect_exact(plan_prompt)
            tty.send("/plan execute\r")
            tty.expect_exact("Complete a Plan reply")
            tty.expect_exact(plan_prompt)
            assert len(Model.requests) == count and not (project / "unapproved").exists()

            for question, option, answer, marker in (
                ("clarify option", "1", None, "PLAN_WITH_CHOICE"),
                ("clarify custom", "3", "CSV please", "PLAN_WITH_CUSTOM"),
            ):
                tty.send(f"{question}\r")
                tty.expect_exact("Which format?")
                tty.expect_exact("Choose a number")
                tty.send(f"{option}\r")
                if answer:
                    tty.expect_exact("Your answer:")
                    tty.send(f"{answer}\r")
                tty.expect(r"Type (send [0-9a-f]{8}) to send")
                tty.send(f"{tty.match[1]}\r")
                tty.expect_exact(marker)
                tty.expect_exact(plan_prompt)

            tty.send("cancel fixture pending\r")
            tty.expect_exact("Choose a number")
            count = len(Model.requests)
            tty.sendcontrol("c")
            tty.expect_exact("Plan turn canceled. Plan remains read-only.")
            tty.expect_exact(plan_prompt)
            assert len(Model.requests) == count

            tty.send("inspect fixture\r")
            tty.expect_exact("Exploring the workspace (read-only)")
            tty.expect_exact("PLAN_WITH_INSPECTION")
            tty.expect_exact(plan_prompt)
            assert (project / "visible.txt").read_text() == "VISIBLE_NOTE"
            assert sorted(path.name for path in project.iterdir()) == [".env", "outside-link", "visible.txt"]

            count = len(Model.requests)
            tty.send("/plan execute\r")
            tty.expect(r"Type (confirm [0-9a-f]{8}) to leave Plan")
            tty.send("\r")
            tty.expect_exact("Plan confirmation canceled. Plan remains read-only.")
            tty.expect_exact(plan_prompt)
            tty.send("/plan execute\r")
            tty.expect(r"Type (confirm [0-9a-f]{8}) to leave Plan")
            tty.send(f"{tty.match[1]}\r")
            tty.expect_exact("Returned to sandbox execution mode. Send a new message to continue.")
            tty.expect_exact(sandbox_prompt)
            assert len(Model.requests) == count and not (project / "approved.txt").exists()

            tty.send("approved execution\r")
            tty.expect_exact("AUTO_WRITE_FINISHED")
            tty.expect_exact(sandbox_prompt)
            assert (project / "approved.txt").read_text() == "approved"
            assert not (outside / "blocked.txt").exists()
            tty.send("follow-up after execution\r")
            tty.expect_exact("NO_REPEAT_HANDOFF")
            tty.expect_exact(sandbox_prompt)

            tty.send("/plan replacement plan fixture\r")
            tty.expect_exact("REPLACEMENT_PLAN")
            tty.expect_exact(plan_prompt)
            count = len(Model.requests)
            tty.send("/plan cancel\r")
            tty.expect_exact("Plan discarded. Returned to sandbox execution mode.")
            tty.expect_exact(sandbox_prompt)
            assert len(Model.requests) == count
            tty.send("!printf restored > after-cancel.txt\r")
            tty.expect_exact(sandbox_prompt)
            assert (project / "after-cancel.txt").read_text() == "restored"
            tty.send("follow-up after execution again\r")
            tty.expect_exact("NO_REPEAT_HANDOFF")
            tty.expect_exact(sandbox_prompt)
            tty.send("/quit\r")
            tty.expect(pexpect.EOF)
            tty.close()
            assert tty.exitstatus == 0
        assert not Model.errors, Model.errors
        server.shutdown()
    print("PASS: installed Seatbelt terminal displays task-list updates and clear, keeps turns separate, and preserves read-only Plan.")


def run_acp(binary):
    Acp = runpy.run_path(str(Path(__file__).with_name("acp.integration.py")))["Acp"]
    with tempfile.TemporaryDirectory(prefix="codey-acp-plan-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        _, project, outside, agent, env = setup_fixture(Path(tmp).resolve(), server.server_port)
        Thread(target=server.serve_forever, daemon=True).start()
        command = ["acp", "--sandbox=workspace-write", "--provider", "fixture", "--model", "fixture"]
        flags = [*command, "--acp-plan"]
        setup = {"cwd": str(project), "mcpServers": []}
        capabilities = {"elicitation": {"form": {}}}

        def prompt(client, sid, message, expected=None, succeeds=True):
            start = len(client.seen)
            result = client.request("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": message}],
                                    succeeds=succeeds)
            if expected:
                text = "".join(frame.get("params", {}).get("update", {}).get("content", {}).get("text", "")
                               for frame in client.seen[start:])
                assert expected in text, text
            return result

        def confirm(client, sid, decision, stale=None):
            client.next_id += 1
            request_id = client.next_id
            client.send({"jsonrpc": "2.0", "id": request_id, "method": "session/prompt",
                         "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "/plan execute"}]}})
            form = client.until(lambda f: f.get("method") == "elicitation/create")
            fields = form["params"]["requestedSchema"]["properties"]
            assert len(fields) == 1
            field = next(iter(fields))
            assert {option["const"] for option in fields[field]["oneOf"]} == {"confirm", "stay"}
            if stale:
                client.send(stale)
            reply = {"jsonrpc": "2.0", "id": form["id"],
                     "result": {"action": "accept", "content": {field: decision}}}
            if decision is None:
                client.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
                reply["result"]["content"][field] = "confirm"
            else:
                client.send(reply)
            result = client.until(lambda f: f.get("id") == request_id)
            assert result["result"]["stopReason"] == ("cancelled" if decision is None else "end_turn"), result
            return reply

        with Acp(binary, flags, project, env) as client:
            client.request("initialize", protocolVersion=1, clientCapabilities=capabilities)
            sid = client.request("session/new", **setup)["sessionId"]
            command_frame = client.until(lambda f: f.get("params", {}).get("update", {}).get("sessionUpdate") == "available_commands_update")
            assert any(item["name"] == "plan" for item in command_frame["params"]["update"]["availableCommands"])
            count = len(Model.requests)
            prompt(client, sid, "/plan", "Plan mode · read-only")
            prompt(client, sid, "/review", succeeds=False)
            prompt(client, sid, "!touch unapproved", succeeds=False)
            prompt(client, sid, "/plan execute", succeeds=False)
            assert len(Model.requests) == count
            prompt(client, sid, "inspect fixture", "PLAN_WITH_INSPECTION")
            assert (project / "visible.txt").read_text() == "VISIBLE_NOTE"
            assert sorted(path.name for path in project.iterdir()) == [".env", "outside-link", "visible.txt"]
            count = len(Model.requests)
            prior = confirm(client, sid, None)
            confirm(client, sid, "stay", prior)
            assert len(Model.requests) == count and not (project / "approved.txt").exists()

        assert any((agent / "sandbox-acp/plan-v1").glob("*/*.jsonl"))
        with Acp(binary, command, project, env) as legacy:
            legacy.initialize()
            legacy.request("session/load", sessionId=sid, **setup, succeeds=False)
            legacy_sid = legacy.request("session/new", **setup)["sessionId"]
            prompt(legacy, legacy_sid, "/plan", succeeds=False)
        with Acp(binary, flags, project, env) as reopened:
            reopened.request("initialize", protocolVersion=1, clientCapabilities=capabilities)
            count = len(Model.requests)
            reopened.request("session/load", sessionId=sid, **setup)
            replay = [frame["params"]["update"] for frame in reopened.seen
                      if frame.get("method") == "session/update"]
            assert any(update["sessionUpdate"] == "user_message_chunk" and
                       update["content"]["text"] == "inspect fixture" for update in replay)
            assert any(update["sessionUpdate"] == "agent_message_chunk" and
                       update["content"]["text"] == "PLAN_WITH_INSPECTION" for update in replay)
            assert "restored in Plan" in str(replay)
            assert len(Model.requests) == count
            prompt(reopened, sid, "Still planning", "PLAN_STILL_READ_ONLY")
            prompt(reopened, sid, "inspect fixture", "PLAN_WITH_INSPECTION")
            count = len(Model.requests)
            confirm(reopened, sid, "confirm")
            assert len(Model.requests) == count and not (project / "approved.txt").exists()

        with Acp(binary, flags, project, env) as resumed:
            resumed.initialize()
            resumed.request("session/load", sessionId=sid, **setup)
            prompt(resumed, sid, "approved execution", "AUTO_WRITE_FINISHED")
            assert (project / "approved.txt").read_text() == "approved"
            assert not (outside / "blocked.txt").exists()
            prompt(resumed, sid, "follow-up after execution", "NO_REPEAT_HANDOFF")
            prompt(resumed, sid, "/plan replacement plan fixture", "REPLACEMENT_PLAN")
            prompt(resumed, sid, "/plan execute", succeeds=False)
            prompt(resumed, sid, "/plan cancel", "Plan discarded")
            prompt(resumed, sid, "follow-up after execution", "NO_REPEAT_HANDOFF")
        assert not Model.errors, Model.errors
        server.shutdown()
    print("PASS: installed Seatbelt ACP Plan, scoped inspection, confirmation and cancel, cold continuation, legacy isolation.")



if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).absolute())
    if sys.argv[2:] == ["--terminal"]:
        run_terminal(binary)
    elif sys.argv[2:] == ["--acp"]:
        run_acp(binary)
    else:
        run(binary)
