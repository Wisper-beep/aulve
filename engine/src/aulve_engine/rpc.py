"""JSON-RPC 2.0 over stdio, one JSON object per line (UTF-8).

The desktop app (apps/desktop/src/main/engine) is the client. On start the
server sends an ``engine.ready`` notification; stdout carries protocol
messages only, logs go to stderr.
"""

from __future__ import annotations

import json
import sys
import threading
import traceback
from collections.abc import Callable, Mapping
from typing import Any, BinaryIO

from . import PROTOCOL_VERSION, __version__, analyses  # noqa: F401 - analyses registers the task kinds
from .errors import AulveError
from .frameaddr import MediaContext, create_timeline, resolve_address
from .health import health
from .media import analyze_basic, analyze_peaks
from .tasks import TaskRunner

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
APP_ERROR = -32000  # data carries the Aulve {code, message, hint}

Handler = Callable[[Mapping[str, Any]], Any]


class _Shutdown(Exception):
    pass


class RpcServer:
    def __init__(self, stdin: BinaryIO | None = None, stdout: BinaryIO | None = None) -> None:
        self._in = stdin if stdin is not None else sys.stdin.buffer
        self._out = stdout if stdout is not None else sys.stdout.buffer
        self._lock = threading.Lock()
        self.tasks = TaskRunner(lambda snapshot: self.notify("task.update", snapshot))
        self._methods: dict[str, Handler] = {
            "engine.health": lambda _params: health(),
            "engine.shutdown": self._shutdown,
            "frame_address.resolve": _frame_address_resolve,
            "media.analyze_basic": lambda params: analyze_basic(
                _str_param(params, "path"), _str_param(params, "outDir")
            ),
            "media.analyze_peaks": lambda params: analyze_peaks(
                _str_param(params, "path"), _str_param(params, "outDir")
            ),
            # Long analyses: start returns at once; progress and the result arrive as task.update.
            "task.start": lambda params: self.tasks.start(
                _str_param(params, "kind"),
                _str_param(params, "path"),
                _str_param(params, "outDir"),
                _dict_param(params, "params"),
                _dict_param(params, "meta"),
            ),
            "task.status": lambda params: self.tasks.status(_str_param(params, "taskId")),
            "task.cancel": lambda params: self.tasks.cancel(_str_param(params, "taskId")),
            "task.list": lambda _params: self.tasks.list(),
        }

    def register(self, name: str, handler: Handler) -> None:
        self._methods[name] = handler

    def _send(self, message: Mapping[str, Any]) -> None:
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        with self._lock:
            self._out.write(data)
            self._out.flush()

    def notify(self, method: str, params: Mapping[str, Any]) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _shutdown(self, _params: Mapping[str, Any]) -> dict[str, bool]:
        self.tasks.shutdown()
        return {"ok": True}

    def _error(self, req_id: Any, code: int, message: str, data: Any = None) -> None:
        err: dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        self._send({"jsonrpc": "2.0", "id": req_id, "error": err})

    def handle_line(self, line: bytes) -> None:
        """Handle one request line. Raises _Shutdown after answering engine.shutdown."""
        try:
            msg = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            self._error(None, PARSE_ERROR, f"Parse error: {e}")
            return
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
            self._error(msg.get("id") if isinstance(msg, dict) else None, INVALID_REQUEST, "Invalid request")
            return

        req_id = msg.get("id")
        is_notification = "id" not in msg
        method = msg["method"]
        params = msg.get("params", {})
        if not isinstance(params, dict):
            if not is_notification:
                self._error(req_id, INVALID_PARAMS, "params must be an object")
            return
        handler = self._methods.get(method)
        if handler is None:
            if not is_notification:
                self._error(req_id, METHOD_NOT_FOUND, f"Method not found: {method}")
            return

        try:
            result = handler(params)
        except AulveError as e:
            if not is_notification:
                self._error(req_id, APP_ERROR, e.message, e.to_json())
            return
        except (KeyError, TypeError, ValueError) as e:
            if not is_notification:
                self._error(req_id, INVALID_PARAMS, f"Invalid params: {e!r}")
            return
        except Exception as e:  # noqa: BLE001 - report every failure to the client
            traceback.print_exc(file=sys.stderr)
            if not is_notification:
                self._error(req_id, INTERNAL_ERROR, f"Internal error: {e!r}")
            return

        if not is_notification:
            self._send({"jsonrpc": "2.0", "id": req_id, "result": result})
        if method == "engine.shutdown":
            raise _Shutdown

    def serve(self) -> int:
        self.notify("engine.ready", {"version": __version__, "protocol": PROTOCOL_VERSION})
        try:
            for line in self._in:
                if line.strip():
                    self.handle_line(line)
        except _Shutdown:
            pass
        except KeyboardInterrupt:
            return 130
        finally:
            self.tasks.shutdown()
        return 0


def _str_param(params: Mapping[str, Any], name: str) -> str:
    value = params[name]
    if not isinstance(value, str) or not value:
        raise TypeError(f"{name} must be a non-empty string")
    return value


def _dict_param(params: Mapping[str, Any], name: str) -> dict[str, Any]:
    value = params.get(name)
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise TypeError(f"{name} must be an object")
    return value


def _media_context(spec: Mapping[str, Any]) -> MediaContext:
    return MediaContext(create_timeline(spec["timeline"]), spec.get("markers"))


def _frame_address_resolve(params: Mapping[str, Any]) -> dict[str, Any]:
    address = params["address"]
    if not isinstance(address, str):
        raise TypeError("address must be a string")
    media = _media_context(params) if "timeline" in params else None
    by_id = {k: _media_context(v) for k, v in params.get("media", {}).items()}
    return resolve_address(address, media, by_id).to_json()
