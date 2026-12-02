"""Verify linked-checkout review through the terminal and native Auto JSONL."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from http.server import ThreadingHTTPServer
from threading import Event, Thread

import pexpect


here = Path(__file__).resolve().parent
Rpc = runpy.run_path(str(here / "rpc.integration.py"))["Rpc"]
FakeModel = runpy.run_path(str(here / "integration.py"))["FakeModel"]
start = ">> Code review started: current changes <<"
finish = "<< Code review finished >>"
prompt = "codey-sandbox> "


class Model(FakeModel):
    started = Event()

    def send_response(self, code, message=None):
        if self.command == "POST":
            self.started.set()
        super().send_response(code, message)


def run(binary):
    assert sys.platform == "darwin", "This fixture requires real Apple Seatbelt."
    with tempfile.TemporaryDirectory(prefix="codey-linked-review-") as tmp, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        root = Path(tmp).resolve()
        source, home = root / "main checkout", root / "fixture home"
        linked = home / ".codey/worktrees/task-Ab0123/linked checkout"
        linked.parent.mkdir(parents=True)
        source.mkdir()
        agent = home / ".codey/agent"
        agent.mkdir(parents=True)
        env = {"PATH": os.environ["PATH"], "HOME": str(home), "TERM": "xterm-256color",
               "PI_SKIP_VERSION_CHECK": "1", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "apiKey": "synthetic",
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "models": [{"id": "fixture"}],
        }}}))

        def git(*args, cwd=source):
            return subprocess.check_output(["/usr/bin/git", *args], cwd=cwd, env=env, text=True).strip()

        def snapshot():
            return {path: path.read_bytes() for folder in (source, linked)
                    for path in folder.rglob("*") if path.is_file()}

        def inspect_request():
            request = Model.requests[-1]
            evidence = json.dumps(request["messages"])
            assert not request.get("tools"), request
            for marker in ("Staged changes", "Unstaged changes", "Untracked file",
                           "linked-HEAD", "linked-STAGED", "linked-UNSTAGED", "linked-NEW"):
                assert marker in evidence, marker
            for marker in ("base-HEAD", "base-STAGED", "base-UNSTAGED", "base-NEW",
                           "ignore-canary", "secret-canary", str(root)):
                assert marker not in evidence, marker

        def check_committed(expected, other_branch):
            request = Model.requests[-1]
            evidence = json.dumps(request["messages"])
            assert not request.get("tools"), request
            assert "Committed changes since merge base" in evidence and expected in evidence
            for marker in (other_branch, "-STAGED", "-UNSTAGED", "-NEW",
                           "ignore-canary", "secret-canary", str(root)):
                assert marker not in evidence, marker

        git("init", "-qb", "main")
        git("config", "user.name", "Fixture")
        git("config", "user.email", "fixture@example.invalid")
        (source / "tracked.txt").write_text("base-HEAD\n")
        (source / ".gitignore").write_text("ignored.txt\n")
        git("add", ".")
        git("commit", "-qm", "initial")
        initial = git("rev-parse", "HEAD")
        git("worktree", "add", "-qb", "task", str(linked))
        (linked / "tracked.txt").write_text("linked-HEAD\n")
        git("commit", "-qam", "linked branch", cwd=linked)
        selected_commit = git("rev-parse", "HEAD", cwd=linked)
        (source / "base-commit.txt").write_text("base-COMMITTED\n")
        git("add", "base-commit.txt")
        git("commit", "-qm", "diverge from task")
        merge = git("commit-tree", "HEAD^{tree}", "-p", selected_commit, "-p", "HEAD", "-m", "merge")
        git("pack-refs", "--all")
        (source / "tracked.txt").write_text("base-STAGED\n")
        git("add", "tracked.txt")
        (source / "tracked.txt").write_text("base-UNSTAGED\n")
        (source / "only-in-main.txt").write_text("base-NEW\n")
        (source / ".git/info/exclude").write_text(".env\n")
        git("config", "diff.external", "/usr/bin/false")
        (linked / ".env").write_text("secret-canary\n")
        (linked / "ignored.txt").write_text("ignore-canary\n")
        Thread(target=server.serve_forever, daemon=True).start()
        args = ["--sandbox=workspace-write", "--provider", "fixture", "--model", "fixture"]

        def dirty():
            (linked / "tracked.txt").write_text("linked-STAGED\n")
            git("add", "tracked.txt", cwd=linked)
            (linked / "tracked.txt").write_text("linked-UNSTAGED\n")
            (linked / "new.txt").write_text("linked-NEW\n")

        def reset():
            (linked / "new.txt").unlink()
            git("reset", "--hard", "-q", "HEAD", cwd=linked)

        clean = snapshot()
        with pexpect.spawn(binary, args, cwd=str(linked), env=env, encoding="utf-8", timeout=30) as tty:
            tty.expect_exact(prompt)

            def begin(branch=None):
                tty.send(f"/review {branch}\r" if branch else "/review\r")
                tty.expect_exact(f">> Code review started: commits since merge base with {branch} <<" if branch else start)

            def end():
                tty.expect_exact(finish)
                tty.expect_exact(prompt)

            begin()
            tty.expect_exact("No changes to review.")
            end()
            assert not Model.requests and snapshot() == clean
            dirty()
            before = snapshot()
            Model.review_gate.set()
            begin()
            tty.expect_exact("STREAMED_REVIEW_LAST")
            end()
            inspect_request()
            assert len(Model.requests) == 1 and snapshot() == before
            begin("main")
            tty.expect_exact("STREAMED_REVIEW_LAST")
            end()
            check_committed("linked-HEAD", "base-COMMITTED")
            assert len(Model.requests) == 2 and snapshot() == before
            Model.review_gate.clear()
            begin("main")
            tty.expect_exact("STREAMED_REVIEW_FIRST")
            tty.sendcontrol("c")
            tty.expect_exact("Code review canceled.")
            end()
            assert len(Model.requests) == 3 and snapshot() == before
            Model.review_gate.set()
            tty.send("/quit\r")
            tty.expect(pexpect.EOF)
        print("PASS: terminal reviews only the linked checkout and recovers from Ctrl+C.", flush=True)

        reset()
        clean = snapshot()
        with Rpc(binary, [*args, "--mode", "rpc", "--native-auto"], linked, env) as rpc:
            state = rpc.request("get_state")
            assert state["codeyCurrentReviewVersion"] == state["codeyBaseReviewVersion"] == state["codeyCommitReviewVersion"] == 1
            for target in ("--all", "HEAD", "main task", "missing"):
                rpc.request("prompt", message=f"/review {target}", succeeds=False)
            rpc.request("prompt", message="/review task")
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            assert rpc.request("prompt", message="/review") == {"disposition": "handled"}
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            assert any(frame.get("message") == "No changes to review." for frame in rpc.seen)
            assert len(Model.requests) == 3 and snapshot() == clean

            dirty()
            before = snapshot()
            mark = len(rpc.seen)
            assert rpc.request("prompt", message="/review") == {"disposition": "handled"}
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            assert any("STREAMED_REVIEW_LAST" in str(frame) for frame in rpc.seen[mark:]
                       if frame.get("type") == "message_end")
            inspect_request()
            assert len(Model.requests) == 4 and snapshot() == before
            assert rpc.request("prompt", message="/review main") == {"disposition": "handled"}
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            check_committed("linked-HEAD", "base-COMMITTED")
            assert len(Model.requests) == 5 and snapshot() == before
            Model.review_gate.clear()
            Model.started.clear()
            mark = len(rpc.seen)
            rpc.send({"type": "prompt", "id": "review-to-cancel", "message": "/review main"})
            rpc.until(lambda frame: frame.get("message") == ">> Code review started: commits since merge base with main <<")
            assert Model.started.wait(12), "The loopback model did not receive the review request."
            rpc.request("abort")
            settled = next((frame for frame in rpc.seen[mark:] if frame.get("type") == "agent_settled"), None)
            if settled is None:
                settled = rpc.until(lambda frame: frame.get("type") == "agent_settled")
            assert settled.get("aborted") is True
            assert any(frame.get("message") == "Code review canceled." for frame in rpc.seen[mark:])
            assert not rpc.request("get_state")["isStreaming"]
            assert snapshot() == before
            Model.review_gate.set()

            for sha, marker in ((selected_commit, "linked-HEAD"), (initial, "base-HEAD")):
                mark = len(rpc.seen)
                assert rpc.request("prompt", message=f"/review --commit {sha}") == {"disposition": "handled"}
                rpc.until(lambda frame: frame.get("type") == "agent_settled")
                assert any(frame.get("message") == f">> Code review started: commit {sha} <<" for frame in rpc.seen[mark:])
                patch = json.dumps(Model.requests[-1]["messages"])
                assert "Changes introduced by commit" in patch and marker in patch
                assert not Model.requests[-1].get("tools")
                for unrelated in ("base-COMMITTED", "-STAGED", "-UNSTAGED", "-NEW", "secret-canary"):
                    assert unrelated not in patch
                assert snapshot() == before
            count = len(Model.requests)
            assert "full 40-character" in rpc.request("prompt", message=f"/review --commit {selected_commit[:12]}", succeeds=False)
            for sha, reason in ((merge, "merge commit is not supported"), ("f" * 40, "not a local Git commit")):
                error = rpc.request("prompt", message=f"/review --commit {sha}", succeeds=False)
                rpc.until(lambda frame: frame.get("type") == "agent_settled")
                assert reason in error, error
            assert len(Model.requests) == count and snapshot() == before
        print("PASS: native Auto reviews current, base-branch and single-commit changes, rejects invalid targets, and cancels safely.", flush=True)

        with Rpc(binary, [*args, "--mode", "rpc", "--native-auto"], source, env) as rpc:
            before = snapshot()
            assert rpc.request("prompt", message="/review task") == {"disposition": "handled"}
            rpc.until(lambda frame: frame.get("type") == "agent_settled")
            check_committed("base-COMMITTED", "linked-HEAD")
            assert snapshot() == before
        print("PASS: the same read-only base review works from the primary checkout.", flush=True)


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).resolve()))
