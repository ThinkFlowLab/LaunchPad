#!/usr/bin/env python3
"""Zero-dependency Python 3 CLI for the Launchpad Agent API (/api/agent/v1).

Reads LAUNCHPAD_URL and LAUNCHPAD_TOKEN from the environment (never prints the token).

Examples:
  python3 launchpad.py whoami
  python3 launchpad.py tools --category board
  python3 launchpad.py schema task_create
  python3 launchpad.py call projects_list '{"limit": 20}'
  python3 launchpad.py events-stream --consumer-id laptop-reviewer
  python3 launchpad.py board-upload owner/repo ./local-bundle --prefix ''
  python3 launchpad.py media-upload owner/repo ./screenshot.png
"""
import argparse
import base64
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

TEXT_EXTS = {
    ".py", ".js", ".mjs", ".cjs", ".ts", ".json", ".html", ".htm", ".css",
    ".md", ".txt", ".sh", ".yaml", ".yml", ".toml", ".xml", ".svg", ".csv", ".tsv",
}


def _env_config():
    base = (os.environ.get("LAUNCHPAD_URL") or "").strip().rstrip("/")
    token = (os.environ.get("LAUNCHPAD_TOKEN") or "").strip()
    if not base:
        raise SystemExit("Error: set LAUNCHPAD_URL (e.g. https://bot.example.com)")
    if not token:
        raise SystemExit("Error: set LAUNCHPAD_TOKEN (create at #/identity/agent-tokens)")
    return base, token


def _request(method: str, path: str, body=None, idempotency_key: str | None = None, timeout: int = 120,
             raw_body: bytes | None = None, content_type: str | None = None):
    base, token = _env_config()
    url = f"{base}{path}"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "User-Agent": "launchpad-agent-skill/1.0",
    }
    data = None
    if raw_body is not None:
        data = raw_body
        headers["Content-Type"] = content_type or "application/octet-stream"
    elif body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except Exception:
            payload = {"ok": False, "error": f"http_{err.code}", "body": raw[:500]}
        print(json.dumps(payload, ensure_ascii=False, indent=2), file=sys.stderr)
        raise SystemExit(1)


def _load_json_arg(raw: str | None):
    if raw is None or raw == "":
        return {}
    if raw == "-":
        text = sys.stdin.read()
    elif raw.startswith("@"):
        text = Path(raw[1:]).read_text(encoding="utf-8")
    else:
        text = raw
    val = json.loads(text)
    if not isinstance(val, dict):
        raise SystemExit("Error: tool arguments must be a JSON object")
    return val


def cmd_whoami(_args):
    _, data = _request("GET", "/api/agent/v1/whoami")
    print(json.dumps(data, ensure_ascii=False, indent=2))


def cmd_tools(args):
    params = {}
    if args.category:
        params["category"] = args.category
    if args.all:
        params["all"] = "1"
    qs = f"?{urllib.parse.urlencode(params)}" if params else ""
    _, data = _request("GET", f"/api/agent/v1/tools{qs}")
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    for tool in data.get("tools", []):
        flag = "OK" if tool.get("permitted", True) else "LOCKED"
        scope = tool.get("scope") or "any"
        mode = "R" if tool.get("read_only") else ("D" if tool.get("destructive") else "W")
        print(f"{tool['name']:26s} [{flag:6s}] scope={scope:9s} mode={mode}  {tool.get('title', '')}")


def cmd_schema(args):
    name = urllib.parse.quote(args.tool, safe="")
    _, data = _request("GET", f"/api/agent/v1/tools/{name}")
    print(json.dumps(data, ensure_ascii=False, indent=2))


def cmd_call(args):
    name = urllib.parse.quote(args.tool, safe="")
    payload = _load_json_arg(args.args)
    _, data = _request("POST", f"/api/agent/v1/tools/{name}", payload, idempotency_key=args.idempotency_key, timeout=args.timeout)
    print(json.dumps(data, ensure_ascii=False, indent=2))


def cmd_events_stream(args):
    base, token = _env_config()
    params = {}
    if args.consumer_id:
        params["consumer_id"] = args.consumer_id
    if args.after_seq is not None:
        params["after_seq"] = str(args.after_seq)
    if args.subscription_id:
        params["subscription_id"] = args.subscription_id
    if args.project:
        params["project"] = args.project
    qs = f"?{urllib.parse.urlencode(params)}" if params else ""
    url = f"{base}/api/agent/v1/events/stream{qs}"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "text/event-stream",
        "User-Agent": "launchpad-agent-skill/1.0",
    }
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=None) as resp:
            event_name = "message"
            event_id = None
            data_lines = []
            for raw_line in resp:
                line = raw_line.decode("utf-8", "replace").rstrip("\r\n")
                if not line:
                    if data_lines:
                        raw_data = "\n".join(data_lines)
                        try:
                            parsed = json.loads(raw_data)
                        except Exception:
                            parsed = raw_data
                        frame = {"event": event_name, "data": parsed}
                        if event_id is not None:
                            frame["id"] = event_id
                        print(json.dumps(frame, ensure_ascii=False), flush=True)
                    event_name = "message"
                    event_id = None
                    data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("id:"):
                    event_id = line[3:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].lstrip(" "))
    except KeyboardInterrupt:
        return
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except Exception:
            payload = {"ok": False, "error": f"http_{err.code}", "body": raw[:500]}
        print(json.dumps(payload, ensure_ascii=False, indent=2), file=sys.stderr)
        raise SystemExit(1)


def cmd_board_upload(args):
    root = Path(args.local_dir).resolve()
    if not root.is_dir():
        raise SystemExit(f"Error: not a directory: {root}")
    prefix = args.prefix.strip("/")
    uploaded = 0
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(root).parts
        if any(p.startswith(".") or p == "__pycache__" for p in rel_parts):
            continue
        rel = "/".join(rel_parts)
        remote_path = f"{prefix}/{rel}" if prefix else rel
        raw = path.read_bytes()
        is_text = path.suffix.lower() in TEXT_EXTS
        if is_text:
            try:
                content = raw.decode("utf-8")
                encoding = "utf8"
            except UnicodeDecodeError:
                content = base64.b64encode(raw).decode("ascii")
                encoding = "base64"
        else:
            content = base64.b64encode(raw).decode("ascii")
            encoding = "base64"
        payload = {
            "project": args.project,
            "path": remote_path,
            "encoding": encoding,
            "content": content,
        }
        if os.access(path, os.X_OK):
            payload["executable"] = True
        _request("POST", "/api/agent/v1/tools/board_script_save", payload)
        uploaded += 1
        print(f"uploaded {remote_path} ({len(raw)} bytes, {encoding})")
    print(f"done: uploaded {uploaded} file(s) to {args.project}")


def cmd_media_upload(args):
    source = Path(args.file)
    if not source.is_file():
        raise SystemExit(f"Error: not a file: {source}")
    raw = source.read_bytes()
    project = urllib.parse.quote(args.project, safe="")
    content_type = mimetypes.guess_type(source.name)[0] or "application/octet-stream"
    _, data = _request(
        "POST",
        f"/api/agent/v1/projects/{project}/media",
        raw_body=raw,
        content_type=content_type,
    )
    result = data.get("result") if isinstance(data, dict) else None
    markdown = result.get("markdown") if isinstance(result, dict) else None
    if not isinstance(markdown, str) or not markdown:
        raise SystemExit("Error: upload response did not include markdown")
    print(markdown)


def main():
    parser = argparse.ArgumentParser(description="Launchpad Agent API CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_who = sub.add_parser("whoami", help="Inspect token identity, scopes, and accessible projects")
    p_who.set_defaults(func=cmd_whoami)

    p_tools = sub.add_parser("tools", help="List available Agent API tools")
    p_tools.add_argument("--category", help="Filter by category (identity, projects, tasks, board, knowledge, overview, config, schedules, events, observability)")
    p_tools.add_argument("--all", action="store_true", help="Include tools outside this token's scopes")
    p_tools.add_argument("--json", action="store_true", help="Print full JSON response")
    p_tools.set_defaults(func=cmd_tools)

    p_schema = sub.add_parser("schema", help="Print JSON Schema for one tool")
    p_schema.add_argument("tool", help="Tool name (e.g. task_create)")
    p_schema.set_defaults(func=cmd_schema)

    p_call = sub.add_parser("call", help="Invoke a curated Agent API tool")
    p_call.add_argument("tool", help="Tool name")
    p_call.add_argument("args", nargs="?", default="{}", help="JSON object, @file.json, or - for stdin")
    p_call.add_argument("--idempotency-key", help="Optional Idempotency-Key header")
    p_call.add_argument("--timeout", type=int, default=180, help="HTTP timeout in seconds (default 180)")
    p_call.set_defaults(func=cmd_call)

    p_stream = sub.add_parser("events-stream", help="Stream personal Agent events over SSE (NDJSON output)")
    p_stream.add_argument("--consumer-id", help="Optional logical consumer ID (isolates cursor as consumer:<id>)")
    p_stream.add_argument("--after-seq", type=int, help="Optional starting sequence number")
    p_stream.add_argument("--subscription-id", help="Optional personal subscription ID filter")
    p_stream.add_argument("--project", help="Optional project ID or owner/repo filter")
    p_stream.set_defaults(func=cmd_events_stream)

    p_up = sub.add_parser("board-upload", help="Upload a local directory into $BOARD_SCRIPTS_DIR")
    p_up.add_argument("project", help="Project ID or owner/repo")
    p_up.add_argument("local_dir", help="Local directory to upload")
    p_up.add_argument("--prefix", default="", help="Optional remote subdirectory prefix")
    p_up.set_defaults(func=cmd_board_upload)

    p_media = sub.add_parser("media-upload", help="Upload an image and print paste-ready Markdown")
    p_media.add_argument("project", help="Project ID or owner/repo where the image will be used")
    p_media.add_argument("file", help="Local PNG, JPEG, GIF or WebP file (max 5 MiB)")
    p_media.set_defaults(func=cmd_media_upload)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
