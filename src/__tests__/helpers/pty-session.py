"""Run a command in a pseudo-terminal of its own and answer its questions (#1533).

A prompt behaves otherwise without a terminal: Ctrl-C reaches it as a key it reads in raw mode, not as a signal. Usage:

    pty-session.py '[["text to wait for", "keys to send"], ...]' command [argument...]

`file:<path>` as the text waits for that file instead, for a moment the command shows nothing of (#1654).
`SIGINT` or `SIGTERM` as the keys sends the signal to the command instead. What the command prints goes to stdout as it is. The last line says how it ended:
`exit <code>`, `signal <number>`, or `timeout <text>` when a text did not come or the command did not end in time.
"""
import json
import os
import pty
import select
import signal
import sys
import time

STEP_SECONDS = 45

steps = json.loads(sys.argv[1])
pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])

seen = b""


def read_until(done):
    """Read until `done()`, the end of the command (False) or the deadline (None)."""
    global seen
    deadline = time.time() + STEP_SECONDS
    while not done():
        if time.time() > deadline:
            return None
        if not select.select([terminal], [], [], 0.2)[0]:
            continue
        try:
            chunk = os.read(terminal, 65536)
        except OSError:  # Linux: the other side is closed
            return False
        if not chunk:  # macOS: the same
            return False
        seen += chunk
    return True


def finish(verdict):
    sys.stdout.buffer.write(seen + b"\n" + verdict.encode() + b"\n")
    sys.exit(0)


def give_up(text):
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    finish("timeout " + text)


def reached(text, start):
    if text.startswith("file:"):
        return os.path.exists(text[len("file:"):])
    return text.encode() in seen[start:]


for text, keys in steps:
    start = len(seen)
    found = read_until(lambda: reached(text, start))
    if found is None:
        give_up(text)
    if not found:
        break
    if keys in ("SIGINT", "SIGTERM"):
        os.kill(pid, getattr(signal, keys))
    else:
        os.write(terminal, keys.encode())

if read_until(lambda: False) is None:
    give_up("the end of the command")
status = os.waitpid(pid, 0)[1]
finish("signal %d" % os.WTERMSIG(status) if os.WIFSIGNALED(status) else "exit %d" % os.WEXITSTATUS(status))
