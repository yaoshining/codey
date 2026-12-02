"""Verify the native Auto launcher over actual Codey JSONL with synthetic data."""
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tempfile
from http.server import ThreadingHTTPServer
from threading import Thread
from time import monotonic, sleep


fixtures = runpy.run_path(str(Path(__file__).with_name("rpc.integration.py")))
Model, Rpc = fixtures["Model"], fixtures["Rpc"]
ordinary = ["--sandbox=workspace-write", "--mode", "rpc"]
native = [*ordinary, "--native-auto"]


def run(binary):
    with tempfile.TemporaryDirectory(prefix="codey-native-auto-") as tmp:
        root = Path(tmp).resolve()
        home, project, outside = (root / name for name in ("home", "project", "outside"))
        for path in (home, project, outside):
            path.mkdir()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "PI_SKIP_VERSION_CHECK": "1"}

        def invoke(flags, message=""):
            return subprocess.run([binary, *flags], cwd=project, env=env, input=message,
                                  text=True, capture_output=True, timeout=30)

        for args in [["--native-auto"], ["--native-auto-plan"], [*ordinary, "--native-auto-plan"], ["--sandbox=workspace-write", "--native-auto"],
                     ["acp", "--sandbox=workspace-write", "--native-auto"],
                     [*native, "--extension", str(outside / "untrusted.ts")],
                     [*native, "--workspace", str(root)],
                     [*native, "--workspace", str(root / "missing")]]:
            result = invoke(args)
            assert result.returncode == 1 and not result.stdout, (args, result)
        if sys.platform != "darwin":
            prompt = json.dumps({"type": "prompt", "id": "must-not-run", "message": "ignore startup"}) + "\n"
            result = invoke(native, prompt)
            assert result.returncode == 78 and "No prompt or tool was run." in result.stderr, result
            assert json.loads(result.stdout) == {"type": "codey_native_auto_unavailable", "version": 1,
                                                 "reason": "seatbelt_unavailable"}
            for args in [ordinary, [*native, "--native-auto-plan"], [*native, "--session", str(outside / "old.jsonl")]]:
                result = invoke(args, prompt)
                assert result.returncode == 1 and not result.stdout, result
            assert not (home / ".codey").exists() and not list(project.iterdir())
            with Rpc(binary, ["--mode", "rpc", "--offline", "--no-session", "--no-tools",
                              "--no-extensions", "--no-mcp", "--no-approve"], project, env) as plain:
                assert "codeyNativeAuto" not in plain.request("get_state")
            print("PASS: non-macOS startup signals only a fresh native Auto refusal, with no model or session startup.")
            return

        with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
            endpoint = f"http://127.0.0.1:{server.server_port}"
            Thread(target=server.serve_forever, daemon=True).start()
            agent = home / ".codey/agent"
            agent.mkdir(parents=True)
            (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
                "api": "openai-completions", "apiKey": "synthetic-key", "baseUrl": endpoint + "/v1",
                "models": [{"id": "fixture"}],
            }}}))
            protected = project / ".env"
            protected.write_text("fixture")
            marker = outside / "marker"
            marker.write_text("outside fixture")
            subprocess.run(["/usr/bin/curl", "--silent", "--noproxy", "*", endpoint + "/probe"], check=True, env=env)
            assert Model.probes == 1
            dest = shlex.quote(str(marker))
            Model.shell = (
                f"if /bin/echo bad >> {dest}; then exit 2; fi; "
                "if /bin/echo bad >> .env; then exit 3; fi; "
                f"if /usr/bin/curl --silent --noproxy '*' --max-time 2 {endpoint}/probe; then exit 4; fi; "
                "/bin/echo allowed > sandbox-output; /bin/echo BOUNDARY_OK"
            )

            with Rpc(binary, [*native, "--no-tools", "--no-session"], project, env) as discovery:
                state = discovery.request("get_state")
                assert state["codeyNativeAuto"]["toolsEnabled"] is False and "sessionFile" not in state
                assert "codeyCurrentReviewVersion" not in state
                assert "codeyBaseReviewVersion" not in state
                assert "codeyCommitReviewVersion" not in state
                assert discovery.request("get_commands") == {"commands": []}
                discovery.request("prompt", message="/review", succeeds=False)
                assert discovery.request("get_available_models")["models"][0]["id"] == "fixture"
            with Rpc(binary, ordinary, project, env) as regular:
                state = regular.request("get_state")
                assert "codeyNativeAuto" not in state
                old = state["sessionFile"]

            with Rpc(binary, native, project, env) as auto:
                state = auto.request("get_state")
                assert state["codeyNativeAuto"] == {
                    "version": 1, "backend": "seatbelt", "policy": "workspace-write",
                    "workspace": str(project), "toolsEnabled": True,
                }
                saved = Path(state["sessionFile"])
                # Y3 validates equality of the parent directory, not just the store prefix.
                expected = agent / "sandbox-rpc-auto" / sha256(str(project).encode()).hexdigest()
                assert saved.parent == expected and saved.is_file()
                assert "codeyPlanVersion" not in state and "codeyPlanActive" not in state
                assert "--native-auto-plan" in auto.request("prompt", message="/plan", succeeds=False)
                auto.request("new_session")
                fresh = Path(auto.request("get_state")["sessionFile"])
                assert fresh.parent == expected and fresh != saved and fresh.is_file()
                auto.request("switch_session", sessionPath=str(saved))
                assert auto.request("get_state")["sessionFile"] == str(saved)
                auto.request("switch_session", sessionPath=old, succeeds=False)
                auto.request("extension_ui_response", succeeds=False)
                auto.request("bash", command="echo unavailable", succeeds=False)
                assert state["codeyCurrentReviewVersion"] == 1
                assert [item["name"] for item in auto.request("get_commands")["commands"]] == ["review"]
                for message in ("/review --bad", "/worktree", "!echo bad", "@secret"):
                    auto.request("prompt", message=message, succeeds=False)
                auto.request("prompt", message="/review", images=[], succeeds=False)
                assert not Model.requests
                for args in (["init", "-q"], ["config", "user.name", "Fixture"],
                             ["config", "user.email", "fixture@example.invalid"]):
                    subprocess.run(["git", *args], cwd=project, env=env, check=True)
                tracked = project / "review-fixture.txt"
                tracked.write_text("before review\n")
                subprocess.run(["git", "add", tracked.name], cwd=project, env=env, check=True)
                subprocess.run(["git", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"],
                               cwd=project, env=env, check=True)
                # The boundary fixture's .env must not be included as an untracked review candidate.
                (project / ".git" / "info" / "exclude").write_text(".env\n")
                index = (project / ".git" / "index").read_bytes()
                mark = len(auto.seen)
                assert auto.request("prompt", message="/review") == {"disposition": "handled"}
                auto.until(lambda frame: frame.get("type") == "agent_settled")
                assert not Model.requests
                assert any(item.get("message") == "No changes to review." for item in auto.seen[mark:])
                tracked.write_text("after review\n")
                mark = len(auto.seen)
                assert auto.request("prompt", message="/review") == {"disposition": "handled"}
                auto.until(lambda frame: frame.get("type") == "agent_settled")
                notices = [item["message"] for item in auto.seen[mark:] if item.get("method") == "notify"]
                assert notices == [">> Code review started: current changes <<",
                                   "<< Code review finished >>"], notices
                assert any(item.get("assistantMessageEvent", {}).get("content") == "STREAM_OK"
                           for item in auto.seen[mark:])
                assert len(Model.requests) == 1 and not Model.requests[0].get("tools")
                review_input = json.dumps(Model.requests[0]["messages"][-1])
                assert "after review" in review_input and protected.name not in review_input
                assert (project / ".git" / "index").read_bytes() == index
                assert tracked.read_text() == "after review\n"
                assert not auto.request("get_state")["isStreaming"]
                tracked.write_text("slow fixture\n")
                mark = len(auto.seen)
                auto.send({"type": "prompt", "id": "cancel-review", "message": "/review"})
                auto.until(lambda frame: frame.get("message") == ">> Code review started: current changes <<")
                end = monotonic() + 12
                while len(Model.requests) < 2 and monotonic() < end:
                    sleep(0.02)
                assert len(Model.requests) == 2
                auto.request("abort")
                settled = next((item for item in auto.seen[mark:] if item.get("type") == "agent_settled"), None)
                if settled is None:
                    settled = auto.until(lambda frame: frame.get("type") == "agent_settled")
                assert settled.get("aborted") is True
                assert any(item.get("message") == "Code review canceled." for item in auto.seen[mark:])
                assert not any(item.get("type") == "message_update" for item in auto.seen[mark:])
                assert not auto.request("get_state")["isStreaming"]
                Model.release.set()
                Model.requests.clear()
                auto.seen.clear()
                auto.request("prompt", message="boundary fixture")
                auto.until(lambda frame: frame.get("type") == "agent_settled")
                assert (project / "sandbox-output").read_text() == "allowed\n"
                assert marker.read_text() == "outside fixture" and protected.read_text() == "fixture" and Model.probes == 1
                names = {tool["function"]["name"] for tool in Model.requests[0]["tools"]}
                assert names == {"read", "write", "edit", "ls", "bash", "ask_user", "update_plan"}
                assert not any(frame.get("type") == "extension_ui_request" for frame in auto.seen)

                Model.shell = "/bin/echo ready > tool-started; /bin/sleep 8; /bin/echo late > tool-finished"
                auto.request("prompt", message="boundary fixture cancel worker")
                auto.until(lambda frame: frame.get("type") == "tool_execution_start")
                end = monotonic() + 12
                while not (project / "tool-started").exists() and monotonic() < end:
                    sleep(0.02)
                assert (project / "tool-started").is_file()
                mark = len(auto.seen)
                auto.request("abort")
                assert any(frame.get("type") == "agent_settled" and frame.get("aborted") for frame in auto.seen[mark:])
                assert not auto.request("get_state")["isStreaming"]
                assert not (project / "tool-finished").exists()
                auto.request("extension_ui_response", succeeds=False)
                auto.request("prompt", message="after abort")
                auto.until(lambda frame: frame.get("type") == "agent_settled")
            with Rpc(binary, [*native, "--session", str(saved)], project, env) as reopened:
                assert reopened.request("get_state")["sessionFile"] == str(saved)
            with Rpc(binary, ordinary, project, env) as regular:
                regular.request("switch_session", sessionPath=str(saved), succeeds=False)
            result = invoke([*native, "--session", old])
            assert result.returncode == 1 and not result.stdout, result
            assert not (project / "tool-finished").exists()
            server.shutdown()
    print("PASS: installed native Auto handshake, Seatbelt canaries, live tool abort, resume and legacy RPC separation.", flush=True)


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).absolute()))
