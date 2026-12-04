"""Exercise Codey's installed RPC startup gate with synthetic Git worktrees."""
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
from threading import Thread

PROBE = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools",
         "--no-mcp", "--no-approve", "--offline"]


def git(path, *args):
    return subprocess.check_output(["git", "-C", path, "-c", "user.name=Fixture",
                                    "-c", "user.email=fixture@example.invalid", *args], text=True)


def main(binary):
    with tempfile.TemporaryDirectory(prefix="codey-worktree-trust-") as tmp:
        root = Path(tmp).resolve()
        home, agent = root / "home", root / "agent"
        home.mkdir()
        agent.mkdir()
        env = {"HOME": str(home), "PATH": os.environ["PATH"], "CODEY_CODING_AGENT_DIR": str(agent)}
        source, checkout = root / "source", root / "checkout 测试"
        source.mkdir()
        git(source, "init", "-q")
        git(source, "commit", "-q", "--allow-empty", "-m", "Fixture")
        git(source, "worktree", "add", "-qb", "linked", checkout)
        resource = checkout / ".pi" / "extensions"
        resource.mkdir(parents=True)
        marker = checkout / "project-extension-loaded"
        (resource / "fixture.ts").write_text(
            f'import {{ writeFileSync }} from "node:fs"; writeFileSync({json.dumps(str(marker))}, "fixture"); '
            'export default (pi) => pi.registerCommand("fixture-resource", { handler: async () => {} });'
        )
        trust_path = agent / "trust.json"
        settings_path = agent / "settings.json"
        assert json.loads(subprocess.check_output(
            [binary, "--codey-worktree-trust-capabilities", *PROBE], cwd=checkout, env=env,
        )) == {"codeyWorktreeTrust": 1}
        assert not marker.exists()

        def run(label, entries, *, response=None, expected=False, inherit=True,
                flags=(), settings=None, retarget=False, global_hook=False, ordinary=False,
                recorded_source=None):
            marker.unlink(missing_ok=True)
            trust = json.dumps(entries)
            trust_path.write_text(trust)
            settings_path.write_text(json.dumps(settings or {}))
            extensions = agent / "extensions"
            extensions.mkdir(exist_ok=True)
            hook = extensions / "independent.ts"
            hook.unlink(missing_ok=True)
            if global_hook:
                hook.write_text('export default (pi) => pi.on("project_trust", () => ({ trusted: "no" }));')
            args = ["--mode", "rpc", "--no-session", "--no-mcp", "--offline", *flags]
            if not ordinary:
                args = ["--codey-worktree-trust", str(recorded_source or source) if inherit else "", *args]
            with subprocess.Popen([binary, *args], cwd=checkout, env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as proc:
                frames = Queue()
                def read():
                    for line in proc.stdout:
                        frames.put(json.loads(line))
                    frames.put(None)
                Thread(target=read, daemon=True).start()

                def next_frame(kind, timeout=20):
                    while True:
                        frame = frames.get(timeout=timeout)
                        assert frame is not None, f"{label}: process exited early ({proc.poll()})"
                        if frame["type"] == kind:
                            return frame

                def send(frame):
                    proc.stdin.write(json.dumps(frame) + "\n")
                    proc.stdin.flush()

                try:
                    if response is not None:
                        request = next_frame("codey_worktree_trust_request")
                        assert request["cwd"] == str(checkout) and not marker.exists(), label
                        if retarget:
                            trust = json.dumps({str(checkout): False})
                            trust_path.write_text(trust)
                        if response != "timeout":
                            send({"type": "codey_worktree_trust_response", "version": 1,
                                  "id": request["id"] if response != "stale" else "stale",
                                  "cwd": request["cwd"] if response != "wrong-cwd" else str(source),
                                  "allow": response != "decline"})
                    ready = None if ordinary else next_frame(
                        "codey_worktree_trust_ready", timeout=70 if response == "timeout" else 20,
                    )
                    send({"id": "commands", "type": "get_commands"})
                    native = next_frame("response")
                    assert native["id"] == "commands", (label, native)
                    commands = {cmd["name"] for cmd in native["data"]["commands"]}
                    assert ("fixture-resource" in commands) == marker.exists() == expected, (label, ready, marker.exists(), commands)
                    assert trust_path.read_text() == trust, label
                    print(f"PASS {label}", flush=True)
                finally:
                    proc.terminate()
                    try:
                        proc.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        proc.kill()

        run("older host uses ordinary RPC defaults", {}, ordinary=True)
        run("unknown accepts once", {}, response="accept", expected=True)
        run("decline", {}, response="decline")
        run("wrong request", {}, response="stale")
        run("wrong cwd", {}, response="wrong-cwd")
        run("known target", {str(checkout): True}, expected=True)
        run("verified source", {str(source): True}, expected=True)
        run("source absent from host record", {str(source): True}, inherit=False, response="decline")
        run("target refusal beats inherited trust", {str(source): True, str(checkout): False})
        run("source refusal", {str(source): False})
        run("refusal written while approval was pending", {}, response="accept", retarget=True)
        run("explicit no-approve", {str(source): True}, flags=["--no-approve"])
        run("never policy", {str(source): True}, settings={"defaultProjectTrust": "never"})
        run("independent extension veto", {}, response="accept", global_hook=True)
        if "--timeout" in sys.argv[2:]:
            run("timeout", {}, response="timeout")
        old_source = source
        source = root / "relocated"
        old_source.rename(source)
        git(source, "worktree", "repair", checkout)
        run("stale source requests a new decision", {str(old_source): True},
            recorded_source=old_source, response="decline")
        run("stale source may be explicitly accepted", {str(old_source): True},
            recorded_source=old_source, response="accept", expected=True)
        run("missing source record does not inherit relocated trust", {str(source): True},
            recorded_source=old_source, response="decline")
        old_source.mkdir()
        git(old_source, "init", "-q")
        git(old_source, "commit", "-q", "--allow-empty", "-m", "Different repository")
        run("replacement repository does not inherit old path trust", {str(old_source): True},
            recorded_source=old_source, response="decline")
        run("updated source record inherits the current decision", {str(source): True}, expected=True)
        registration = git(checkout, "rev-parse", "--absolute-git-dir").strip()
        (Path(registration) / "gitdir").write_text(str(source / ".git") + "\n")
        run("checkout registration mismatch", {str(source): True})


if __name__ == "__main__":
    main(str(Path(sys.argv[1]).resolve()))
