# aulve-engine

The Python analysis engine of [Aulve](../README.md). The desktop app starts it as a child process and talks to it with JSON-RPC 2.0 over stdio (one JSON object per line). It also works on its own from the command line:

```sh
uv run --project engine aulve-engine health
uv run --project engine aulve-engine resolve "07s30f" --fps 30000/1001 --frames 1200
uv run --project engine pytest
```

Output on stdout is always JSON; logs go to stderr.
