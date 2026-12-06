"""The stdio JSON-RPC server, in process and as a real child process."""

from __future__ import annotations

import io
import json
import subprocess
import sys
from typing import Any

from aulve_engine.rpc import APP_ERROR, METHOD_NOT_FOUND, PARSE_ERROR, RpcServer


def _run(lines: list[Any]) -> list[dict[str, Any]]:
    raw = b"".join((line if isinstance(line, bytes) else json.dumps(line).encode("utf-8")) + b"\n" for line in lines)
    out = io.BytesIO()
    RpcServer(io.BytesIO(raw), out).serve()
    return [json.loads(x) for x in out.getvalue().decode("utf-8").splitlines()]


def test_ready_health_and_shutdown() -> None:
    msgs = _run(
        [
            {"jsonrpc": "2.0", "id": 1, "method": "engine.health"},
            {"jsonrpc": "2.0", "id": 2, "method": "engine.shutdown"},
            {"jsonrpc": "2.0", "id": 3, "method": "engine.health"},  # after shutdown: not answered
        ]
    )
    assert msgs[0]["method"] == "engine.ready"
    assert msgs[1]["id"] == 1 and msgs[1]["result"]["ok"] is True
    assert msgs[2] == {"jsonrpc": "2.0", "id": 2, "result": {"ok": True}}
    assert len(msgs) == 3


def test_errors() -> None:
    msgs = _run(
        [
            b"{not json",
            {"jsonrpc": "2.0", "id": 1, "method": "nope"},
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "frame_address.resolve",
                "params": {"address": "#999", "timeline": {"kind": "cfr", "fps": [30, 1], "frameCount": 300}},
            },
            {"jsonrpc": "2.0", "method": "nope"},  # notification: no answer
        ]
    )
    assert msgs[1]["error"]["code"] == PARSE_ERROR
    assert msgs[2]["error"]["code"] == METHOD_NOT_FOUND
    assert msgs[3]["error"]["code"] == APP_ERROR
    assert msgs[3]["error"]["data"]["code"] == "E_OUT_OF_RANGE"
    assert "09s29f" in msgs[3]["error"]["data"]["hint"]
    assert len(msgs) == 4


def test_frame_address_resolve() -> None:
    msgs = _run(
        [
            {
                "jsonrpc": "2.0",
                "id": "a",
                "method": "frame_address.resolve",
                "params": {"address": "07s30f", "timeline": {"kind": "cfr", "fps": [30000, 1001], "frameCount": 600}},
            }
        ]
    )
    assert msgs[1]["result"] == {"kind": "point", "start": 240, "end": 240, "canonical": "08s00f"}


def test_child_process_round_trip() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "aulve_engine", "serve"],
        input=b'{"jsonrpc":"2.0","id":1,"method":"engine.health"}\n{"jsonrpc":"2.0","id":2,"method":"engine.shutdown"}\n',
        capture_output=True,
        timeout=60,
        check=True,
    )
    msgs = [json.loads(x) for x in proc.stdout.decode("utf-8").splitlines()]
    assert [m.get("method") or m.get("id") for m in msgs] == ["engine.ready", 1, 2]
    assert msgs[1]["result"]["engine"] == "aulve-engine"


def test_cli_health_and_resolve() -> None:
    health = subprocess.run([sys.executable, "-m", "aulve_engine", "health"], capture_output=True, check=True)
    assert json.loads(health.stdout)["ok"] is True
    bad = subprocess.run(
        [sys.executable, "-m", "aulve_engine", "resolve", "1.5m", "--fps", "30", "--frames", "10"], capture_output=True
    )
    assert bad.returncode == 2
    assert json.loads(bad.stdout)["error"]["code"] == "E_SYNTAX"


def test_every_media_method_is_registered() -> None:
    server = RpcServer(io.BytesIO(b""), io.BytesIO())
    for name in [
        "engine.health",
        "engine.shutdown",
        "frame_address.resolve",
        "media.analyze_basic",
        "media.analyze_peaks",
    ]:
        assert name in server._methods, name
