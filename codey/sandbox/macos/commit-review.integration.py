"""Exercise single-commit review through the installed terminal and a local fake model."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from http.server import ThreadingHTTPServer
from threading import Thread

import pexpect

sys.dont_write_bytecode = True
from integration import FakeModel


def run(binary, root, model_url, sandbox):
    source, linked, home = (root / name for name in ("primary", "linked", "home"))
    source.mkdir(parents=True)
    agent = home / ".codey/agent"
    agent.mkdir(parents=True)
    (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
        "api": "openai-completions", "apiKey": "fixture", "baseUrl": model_url,
        "models": [{"id": "fixture", "contextWindow": 32000, "maxTokens": 4096}],
    }}}))
    tools = root / "tools"
    tools.mkdir()
    # Slash command tests do not use these binaries. Keep terminal startup offline.
    for name in ("fd", "rg"):
        stub = tools / name
        stub.write_text("#!/bin/sh\nexit 0\n")
        stub.chmod(0o700)
    env = {"HOME": str(home), "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}", "TERM": "xterm-256color",
           "NO_COLOR": "1", "PI_SKIP_VERSION_CHECK": "1", "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null"}

    def git(*args, cwd=source):
        return subprocess.check_output(["git", *args], cwd=cwd, env=env, text=True).strip()

    def commit(name, marker):
        (source / name).write_text(marker + "\n")
        git("add", "--", name)
        git("commit", "-qm", name)
        return git("rev-parse", "HEAD")

    git("init", "-qb", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    initial = commit("initial", "root-commit-marker")
    previous = commit("previous", "prior-commit-marker")
    target = commit("selected", "selected-commit-marker")
    later = commit("later", "later-commit-marker")
    merge = git("commit-tree", "HEAD^{tree}", "-p", target, "-p", later, "-m", "merge")
    git("tag", "-am", "annotated tag", "fixture-tag", target)
    tag = git("rev-parse", "refs/tags/fixture-tag")
    git("worktree", "add", "-qb", "linked", str(linked))
    git("branch", "base", initial)
    git("pack-refs", "--all")
    git("config", "diff.external", "/usr/bin/false")
    for workspace in (source, linked):
        (workspace / "selected").write_text("staged-marker\n")
        git("add", "selected", cwd=workspace)
        (workspace / "selected").write_text("unstaged-marker\n")
        (workspace / "untracked").write_text("untracked-marker\n")

        index = Path(git("rev-parse", "--path-format=absolute", "--git-path", "index", cwd=workspace))

        def snapshot():
            return index.read_bytes(), {p.name: p.read_bytes() for p in workspace.iterdir() if p.is_file()}

        before = snapshot()
        args = (["--sandbox", "workspace-write"] if sandbox else ["--no-mcp", "--no-approve"])
        args += ["--provider", "fixture", "--model", "fixture"]
        if not sandbox:
            args.append("--no-session")
        with pexpect.spawn(str(binary), args, cwd=workspace, env=env, encoding="utf-8",
                           dimensions=(44, 160), timeout=30) as cli:
            cli.delaybeforesend = 0.03
            if sandbox:
                cli.expect_exact("codey-sandbox> ")
            else:
                cli.expect_exact("描述你想完成的任务")

            def menu():
                cli.send("/review --interactive\r")
                cli.expect_exact("Review scope")
                cli.expect_exact("Review one local commit")

            def choose(number):
                if sandbox:
                    cli.expect_exact("Choose a number, or press Enter to cancel: ")
                    cli.send(f"{number}\r")
                else:
                    for _ in range(number - 1):
                        cli.send("\x1b[B")
                    cli.send("\r")

            def check_picker(scope, markers, excluded):
                cli.expect_exact(f">> Code review started: {scope} <<")
                cli.expect_exact("STREAMED_REVIEW_LAST")
                cli.expect_exact("<< Code review finished >>")
                request = FakeModel.requests[-1]
                patch = json.dumps(request["messages"])
                assert not request.get("tools")
                assert all(marker in patch for marker in markers), patch
                assert all(marker not in patch for marker in excluded), patch
                assert snapshot() == before

            count = len(FakeModel.requests)
            menu()
            if sandbox:
                cli.expect_exact("Choose a number, or press Enter to cancel: ")
                cli.send("\r")
            else:
                cli.send("\x1b")
                cli.expect_exact("描述你想完成的任务")
            menu()
            choose(1)
            check_picker("current changes", ["staged-marker", "unstaged-marker", "untracked-marker"], ["later-commit-marker"])
            menu()
            choose(2)
            cli.expect_exact("Local branches")
            cli.expect_exact("base")
            choose(2)
            check_picker("commits since merge base with base", ["selected-commit-marker", "later-commit-marker"], ["unstaged-marker", "untracked-marker"])
            menu()
            choose(3)
            cli.expect_exact("Recent non-merge commits from HEAD")
            cli.expect_exact(later[:12])
            choose(2)
            check_picker(f"commit {later}", ["later-commit-marker"], ["selected-commit-marker", "unstaged-marker"])
            menu()
            choose(3)
            cli.expect_exact("Enter a full commit SHA")
            choose(1)
            cli.expect_exact("Enter a full commit SHA")
            cli.send(previous + "\r")
            check_picker(f"commit {previous}", ["prior-commit-marker"], ["root-commit-marker", "unstaged-marker"])
            assert len(FakeModel.requests) == count + 4

            count = len(FakeModel.requests)
            for sha, expected_marker in ((target, "selected-commit-marker"), (initial, "root-commit-marker")):
                cli.send(f"/review --commit {sha}\r")
                cli.expect_exact(f">> Code review started: commit {sha} <<")
                cli.expect_exact("STREAMED_REVIEW_LAST")
                cli.expect_exact("<< Code review finished >>")
                count += 1
                assert len(FakeModel.requests) == count
                request = FakeModel.requests[-1]
                assert not request.get("tools")
                patch = json.dumps(request["messages"])
                assert expected_marker in patch
                for marker in ("staged-marker", "unstaged-marker", "untracked-marker", "prior-commit-marker", "later-commit-marker"):
                    assert marker not in patch, patch
                assert ("root-commit-marker" in patch) == (sha == initial)

            for invalid, message in ((target[:12], "full 40-character Git commit SHA"),
                                     (merge, "Reviewing a merge commit is not supported"),
                                     (tag, "not a local Git commit"),
                                     ("f" * 40, "not a local Git commit")):
                cli.send(f"/review --commit {invalid}\r")
                cli.expect_exact(message)
                if sandbox and len(invalid) == 40:
                    cli.expect_exact("<< Code review finished >>")
                assert len(FakeModel.requests) == count
            if workspace == source:
                large = workspace / "large.txt"
                large.write_text("START_LARGE\n" + "order_total = 123\n" * 5200 + "END_LARGE\n")
                large_before = snapshot()
                cli.send("/review\r")
                cli.expect(r"Review split into (\d+) batches")
                batches = int(cli.match[1])
                assert 1 < batches <= 16
                cli.expect_exact(f"Review batch {batches}/{batches}")
                cli.expect_exact(f"Summarizing {batches} review batches")
                cli.expect_exact("MERGED_REVIEW_RESULT")
                assert "STREAMED_REVIEW_FIRST" not in cli.before
                cli.expect_exact("<< Code review finished >>")
                requests = FakeModel.requests[count:]
                assert len(requests) == batches + 1
                assert all(not r.get("tools") and len(r["messages"]) == 2 for r in requests)
                content = "".join(r["messages"][-1]["content"] for r in requests[:-1])
                assert content.count("order_total = 123") == 5200
                assert "START_LARGE" in content and "END_LARGE" in content
                summary = requests[-1]["messages"][-1]["content"]
                assert summary.count("STREAMED_REVIEW_FIRST") == batches
                assert "order_total" not in summary and "forbidden_write" not in summary
                assert snapshot() == large_before
                large.unlink()
            cli.send("/exit\r" if workspace == source else "/quit\r")
            cli.expect(pexpect.EOF)
            cli.close()
            assert cli.exitstatus == 0
        assert snapshot() == before


def main():
    binary = Path(sys.argv[1]).absolute()
    with tempfile.TemporaryDirectory(prefix="codey-commit-review-") as temp, \
         ThreadingHTTPServer(("127.0.0.1", 0), FakeModel) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/v1"
        FakeModel.review_gate.set()
        run(binary, Path(temp).resolve() / "ordinary", url, False)
        print("PASS: installed ordinary terminal review picker and single-commit review in primary and linked checkouts", flush=True)
        if sys.platform == "darwin":
            run(binary, Path(temp).resolve() / "seatbelt", url, True)
            print("PASS: installed Seatbelt terminal review picker and single-commit review in primary and linked checkouts", flush=True)
        server.shutdown()


if __name__ == "__main__":
    main()
