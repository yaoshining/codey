"""Exercise the installed codey.cmd under native Windows ConPTY with a loopback model."""

import json
import os
import re
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
from time import monotonic, sleep

from winpty import Backend, PtyProcess


VT = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


class Terminal:
    def __init__(self, process):
        self.process = process
        self.output = Queue()
        self.buffer = ""
        Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            while True:
                self.output.put(self.process.read())
        except (EOFError, OSError):
            self.output.put(None)

    def expect(self, marker):
        deadline = monotonic() + 25
        while True:
            visible = VT.sub("", self.buffer)
            count = visible.find(marker)
            if count != -1:
                self.buffer = visible[count + len(marker):]
                return
            try:
                chunk = self.output.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                raise AssertionError(f"Waiting for {marker!r}. Terminal tail: {visible[-2500:]!r}") from None
            assert chunk is not None, f"Terminal exited while waiting for {marker!r}: {visible[-2500:]!r}"
            self.buffer += chunk

    def send(self, text):
        self.process.write(text + "\r")

    def choose(self, index):
        for _ in range(index):
            self.process.write("\x1b[B")
        self.send("")

    def quit(self):
        self.send("/quit")
        deadline = monotonic() + 10
        while self.process.isalive() and monotonic() < deadline:
            sleep(0.05)
        assert not self.process.isalive(), "Codey did not quit"
        assert self.process.exitstatus == 0, self.process.exitstatus


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.path, body))
        text, call = self.server.replies.get(timeout=3)
        delta = {"role": "assistant", "content": text}
        reason = "stop"
        if call:
            name, arguments = call
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": f"fixture-{len(self.server.requests)}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)},
            }]}
            reason = "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for data, finish in ((delta, None), ({}, reason)):
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "model": "fixture", "created": 1,
                     "choices": [{"index": 0, "delta": data, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


@contextmanager
def terminal(entry, project, root, env):
    # Pass the installer-managed cmd path through an environment variable so
    # cmd.exe can quote it once, including the install fixture's spaces.
    launcher = root / "launch.cmd"
    launcher.write_text(
        '@echo off\n"%CODEY_FIXTURE_ENTRY%" --provider fixture --model fixture '
        '--no-mcp --no-approve --no-session --tools read,write,edit,bash\n',
        encoding="ascii",
    )
    env = {**env, "CODEY_FIXTURE_ENTRY": str(entry)}
    process = PtyProcess.spawn([env["ComSpec"], "/d", "/c", r"..\launch.cmd"],
                               cwd=str(project), env=env, dimensions=(38, 130), backend=Backend.ConPTY)
    try:
        yield Terminal(process)
    finally:
        process.close(force=True)


def run(entry, root, server):
    home, project = root / "home", root / "project"
    project.mkdir()
    agent = home / ".codey" / "agent"
    (agent / "bin").mkdir(parents=True)
    # The scenario does not use managed shell tools. Keep startup from fetching them.
    for name in ("fd.exe", "rg.exe"):
        (agent / "bin" / name).touch()
    (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
        "api": "openai-completions", "apiKey": "fixture", "models": [{"id": "fixture"}],
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
    }}}), encoding="utf-8")
    env = {name: os.environ[name] for name in ("PATH", "SystemRoot", "ComSpec", "PATHEXT")}
    env.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home), APPDATA=str(home),
               TEMP=str(root), TMP=str(root), TERM="xterm-256color", NO_COLOR="1", PI_SKIP_VERSION_CHECK="1",
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=str(root / "gitconfig"), GIT_TERMINAL_PROMPT="0")

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=project, env=env, text=True, timeout=10).strip()

    def write(name, text):
        (project / name).write_text(text + "\n", encoding="utf-8", newline="\n")

    def commit(name, text):
        write(name, text)
        git("add", "--", name)
        git("commit", "-qm", name)
        return git("rev-parse", "HEAD")

    git("init", "-qb", "task")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "core.autocrlf", "false")
    write(".gitignore", "ignored.txt")
    git("add", ".gitignore")
    commit("note.txt", "ORIGINAL_NOTE")
    git("switch", "-qc", "base")
    commit("base-only.txt", "BASE_ONLY_MARKER")
    git("switch", "-q", "task")
    selected = commit("selected.txt", "SELECTED_COMMIT_MARKER")
    later = commit("later.txt", "LATER_COMMIT_MARKER")
    write("staged.txt", "STAGED_MARKER")
    git("add", "staged.txt")
    write("note.txt", "UNSTAGED_MARKER")
    write("untracked.txt", "UNTRACKED_MARKER")
    write("ignored.txt", "IGNORED_MARKER")
    index_path = project / ".git" / "index"

    def snapshot():
        return index_path.read_bytes(), {file.name: file.read_bytes() for file in project.iterdir() if file.is_file()}

    before = snapshot()
    dirty = {"STAGED_MARKER", "UNSTAGED_MARKER", "UNTRACKED_MARKER"}
    committed = {"SELECTED_COMMIT_MARKER", "LATER_COMMIT_MARKER"}
    with terminal(entry, project, root, env) as cli:
        cli.expect("Codey can help with your codebase.")

        def menu():
            cli.send("/review --interactive")
            cli.expect("Review scope")
            cli.expect("Review one local commit")

        def expect_review(scope, expected, count):
            server.replies.put(("FIXTURE_REVIEW_REPORT", None))
            cli.expect(f">> Code review started: {scope} <<")
            cli.expect("FIXTURE_REVIEW_REPORT")
            cli.expect("<< Code review finished >>")
            assert len(server.requests) == count + 1
            path, request = server.requests[-1]
            assert path == "/v1/chat/completions" and not request.get("tools")
            patch = json.dumps(request["messages"])
            assert all(marker in patch for marker in expected), patch
            excluded = (dirty | committed | {"BASE_ONLY_MARKER", "IGNORED_MARKER"}) - expected
            assert all(marker not in patch for marker in excluded), patch
            assert snapshot() == before

        menu()
        cli.process.write("\x1b")
        # Let the TUI consume Escape before sending the next slash command.
        sleep(0.05)
        assert not server.requests and snapshot() == before

        for request_count, (command, scope, expected) in enumerate((
            ("/review", "current changes", dirty),
            ("/review base", "commits since merge base with base", committed),
            (f"/review --commit {selected}", f"commit {selected}", {"SELECTED_COMMIT_MARKER"}),
        )):
            cli.send(command)
            expect_review(scope, expected, request_count)
        cli.send(f"/review --commit {selected[:12]}")
        cli.expect("full 40-character Git commit SHA")
        assert len(server.requests) == 3
        print("PASS native Windows: current, local branch and full SHA review with unchanged files and index", flush=True)

        menu()
        cli.choose(0)
        expect_review("current changes", dirty, 3)

        menu()
        cli.choose(1)
        cli.expect("Local branches")
        cli.expect("base")
        cli.choose(1)  # Manual entry is first, followed by the local branch "base".
        expect_review("commits since merge base with base", committed, 4)

        menu()
        cli.choose(2)
        cli.expect("Recent non-merge commits from HEAD")
        cli.expect(later[:12])
        cli.choose(1)
        expect_review(f"commit {later}", {"LATER_COMMIT_MARKER"}, 5)

        menu()
        cli.choose(2)
        cli.expect("Enter a full commit SHA")
        cli.choose(0)
        cli.expect("Enter a full commit SHA")
        cli.send(selected)
        expect_review(f"commit {selected}", {"SELECTED_COMMIT_MARKER"}, 6)
        assert len(server.requests) == 7
        print("PASS native Windows: review picker cancellation, all three scopes and manual SHA entry", flush=True)

        plan_start = len(server.requests)
        cli.send("/plan")
        cli.expect("Describe the task or ask a question.")
        server.replies.put(("", ("plan_read", {"path": "note.txt"})))
        server.replies.put(("", ("write", {"path": "note.txt", "content": "UNAPPROVED"})))
        server.replies.put(("FIXTURE_PLAN_DISCARDED", None))
        cli.send("Inspect the note and propose changes.")
        cli.expect("FIXTURE_PLAN_DISCARDED")
        assert len(server.requests) == plan_start + 3
        first, second, fallback = (body for _, body in server.requests[plan_start:])
        for body in (first, second):
            tools = {item["function"]["name"] for item in body["tools"]}
            assert {"plan_read", "plan_list"} <= tools <= {"plan_read", "plan_list", "ask_user"}, tools
        assert any(msg["role"] == "tool" and "UNSTAGED_MARKER" in msg["content"] for msg in second["messages"])
        assert not fallback.get("tools") and "UNSTAGED_MARKER" in json.dumps(fallback["messages"])
        assert snapshot() == before
        cli.send("!echo UNAPPROVED > note.txt")
        cli.expect("Shell is unavailable in Plan mode.")
        cli.send("/plan cancel")
        cli.expect("Plan discarded. Plan mode remains active.")
        assert snapshot() == before and len(server.requests) == plan_start + 3

        server.replies.put(("FIXTURE_PLAN_TO_KEEP", None))
        cli.send("Propose another plan.")
        cli.expect("FIXTURE_PLAN_TO_KEEP")
        assert "FIXTURE_PLAN_DISCARDED" not in json.dumps(server.requests[-1][1]["messages"])
        cli.send("/plan execute")
        cli.expect("Stay in Plan")
        cli.send("")
        cli.send("/plan execute")
        cli.expect("Stay in Plan")
        assert snapshot() == before and len(server.requests) == plan_start + 4
        # Move to the affirmative option, then submit.
        cli.send("\x1b[B")
        cli.expect("Send a new message to continue.")
        assert snapshot() == before and len(server.requests) == plan_start + 4

        server.replies.put(("", ("write", {"path": "note.txt", "content": "FIXTURE_EXECUTED"})))
        server.replies.put(("FIXTURE_EXECUTION_FINISHED", None))
        cli.send("Now execute the confirmed plan.")
        cli.expect("FIXTURE_EXECUTION_FINISHED")
        assert len(server.requests) == plan_start + 6
        execution = server.requests[-2][1]
        assert "write" in {item["function"]["name"] for item in execution["tools"]}
        assert "FIXTURE_PLAN_TO_KEEP" in json.dumps(execution["messages"])
        assert (project / "note.txt").read_text(encoding="utf-8") == "FIXTURE_EXECUTED"
        assert not (project / "UNAPPROVED").exists() and index_path.read_bytes() == before[0]
        print("PASS native Windows: Plan read-only, discard, confirmation cancel and explicit execution", flush=True)

        # A command longer than 8 KiB must reach Git Bash in full, including its last line.
        command = (
            "printf 'FIXTURE_GIT_BASH_%s\\n' \"$MSYSTEM\"\n"
            + "# " + "x" * 9000
            + "\nprintf 'FIXTURE_GIT_BASH_END\\n'"
        )
        server.replies.put(("", ("bash", {"command": command})))
        server.replies.put(("FIXTURE_GIT_BASH_DONE", None))
        cli.send("Run the Git Bash fixture.")
        cli.expect("FIXTURE_GIT_BASH_DONE")
        bash_result = next(
            msg["content"] for msg in reversed(server.requests[-1][1]["messages"]) if msg["role"] == "tool"
        )
        assert re.search(r"FIXTURE_GIT_BASH_(?:MINGW64|UCRT64|CLANG64)", bash_result), bash_result
        assert "FIXTURE_GIT_BASH_END" in bash_result, bash_result
        cli.quit()
        print("PASS native Windows: installed Codey sent a complete long command to Git Bash", flush=True)


if __name__ == "__main__":
    assert sys.platform == "win32", "This fixture requires native Windows"
    with tempfile.TemporaryDirectory(prefix="codey-win-terminal-") as temp, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.requests = []
        server.replies = Queue()
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(sys.argv[1]).resolve(strict=True), Path(temp), server)
        finally:
            server.shutdown()
