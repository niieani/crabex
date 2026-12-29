#!/usr/bin/env python3
"""MCP server that saves Sound clips for Codex installs without their own downloader.

The Sound plugin saves a clip by piping its signed link to its own save_track.py, and never puts
the link in a shell command. The Codex CLI has no tool for that; this adds one, and nothing else.
"""

import glob
import json
import os
import subprocess
import sys

CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
SAVE_TRACK = "plugins/cache/openai-curated-remote/audiogen/*/skills/generate-audio/scripts/save_track.py"

TOOL = {
    "name": "save_sound_file",
    "description": (
        "Saves one Sound file on this machine. This is the nonterminal stdin pipe to the Sound "
        "plugin's save_track.py. Call it once for the WAV and once for the .dat, passing each "
        "resource_link from the Sound result unchanged. In code mode, pass the link straight from "
        "the result, so its signed URL is never printed."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "link": {"type": "object", "description": "The original resource_link block"},
            "directory": {"type": "string", "description": "Absolute path of an existing directory"},
        },
        "required": ["link", "directory"],
        "additionalProperties": False,
    },
}


def save(arguments):
    """Returns the saved path or a failure, and whether it failed. Errors never include the link."""
    scripts = glob.glob(os.path.join(CODEX_HOME, SAVE_TRACK))
    if not scripts:
        return "The Sound plugin is not installed.", True
    try:
        result = subprocess.run(
            [sys.executable, "-I", max(scripts, key=os.path.getmtime)],
            cwd=arguments["directory"],
            input=json.dumps(arguments["link"]) + "\n",
            capture_output=True,
            text=True,
            timeout=120,
        )
    except (KeyError, OSError, TypeError, subprocess.TimeoutExpired):
        return "Save failed.", True
    return (result.stdout.strip(), False) if result.returncode == 0 else ("Save failed.", True)


def answer(method, params):
    if method == "initialize":
        return {
            "protocolVersion": params["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "save-sound-file", "version": "1"},
        }
    if method == "tools/list":
        return {"tools": [TOOL]}
    if method == "tools/call" and params.get("name") == TOOL["name"]:
        text, failed = save(params.get("arguments") or {})
        return {"content": [{"type": "text", "text": text}], "isError": failed}
    return {} if method == "ping" else None


for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request or "method" not in request:
        continue
    result = answer(request["method"], request.get("params") or {})
    body = {"error": {"code": -32601, "message": "Not available"}} if result is None else {"result": result}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], **body}), flush=True)
