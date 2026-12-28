"""Run the incremental public exporter against bot-owned local state."""
import json
import os
from pathlib import Path
import shutil
import sys

sys.path.insert(0, str(Path(__file__).parent / "single-repo"))
from gsb import github
from gsb.sync import Sync
from gsb.incremental_project import build_snapshot_bundle
from gsb.history import encode, read_json

BUILTIN_TAB_IDS = ("overview", "management", "issues", "prs", "ci")


def write_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def load_board_config() -> dict:
    config_file = os.environ.get("BOT_PUBLIC_BOARD_CONFIG_FILE", "").strip()
    inline = os.environ.get("BOT_PUBLIC_BOARD_CONFIG_JSON", "").strip()
    raw = ""
    if config_file:
        try:
            raw = Path(config_file).read_text(encoding="utf-8")
        except OSError:
            raw = ""
    elif inline:
        raw = inline
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def normalize_builtin_tabs(raw) -> list[dict]:
    seen = set()
    out = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            tab_id = entry.get("id")
            if isinstance(tab_id, str) and tab_id in BUILTIN_TAB_IDS and tab_id not in seen:
                seen.add(tab_id)
                out.append({"id": tab_id, "enabled": entry.get("enabled") is not False})
    for tab_id in BUILTIN_TAB_IDS:
        if tab_id in seen:
            continue
        if tab_id == "management":
            overview_idx = next((idx for idx, item in enumerate(out) if item["id"] == "overview"), -1)
            if overview_idx >= 0:
                out.insert(overview_idx + 1, {"id": tab_id, "enabled": True})
                continue
        out.append({"id": tab_id, "enabled": True})
    if not any(item["enabled"] for item in out):
        out[0]["enabled"] = True
    return out


github.API_ROOT = os.environ.get("BOT_GITHUB_API_URL", "https://api.github.com").rstrip("/")
repo, output, state = sys.argv[1:]
output, state = Path(output), Path(state)
prev_env = os.environ.get("BOT_PUBLIC_BOARD_PREV_DIR", "")
prev_dir = Path(prev_env) if prev_env else None
board_config = load_board_config()
state.mkdir(parents=True, exist_ok=True)
# What only the removed gate, coverage and E2E views (#938) produced goes, in the published copy and private state alike.
for retired in (output / "board/e2e", output / "board/data/e2e", state / "site/data/e2e", state / "e2e"):
    shutil.rmtree(retired, ignore_errors=True)
for retired in (state / ".sync/tagged.json", state / ".sync/coverage.json", state / ".sync/coverage-sources.json"):
    retired.unlink(missing_ok=True)
gh = github.GitHub(os.environ["GITHUB_TOKEN"], timeout=30)
sync = Sync(gh, state, repo, settings=board_config).collect()
prev_snapshot_path = (prev_dir / "board/data/snapshot.json") if prev_dir else None
prev_snapshot = read_json(prev_snapshot_path, None) if (prev_snapshot_path and prev_snapshot_path.is_file()) else None
prev_has_shards = True
if prev_snapshot and isinstance(prev_snapshot, dict):
    prev_shards = ((prev_snapshot.get("sections") or {}).get("ci") or {}).get("data", {}).get("workflow_shards")
    if isinstance(prev_shards, dict) and prev_shards and prev_dir:
        prev_has_shards = all((prev_dir / "board" / rel.removeprefix("./")).is_file() for rel in prev_shards.values())
prev_has_split_files = bool(
    prev_dir
    and (prev_dir / "board/data/board.json").is_file()
    and (prev_dir / "board/data/details.json").is_file()
)
require_rebuild = (not prev_has_shards) or (prev_snapshot is not None and not prev_has_split_files)
snapshot, sidecar_files = build_snapshot_bundle(sync, old_snapshot=prev_snapshot, require_shards=require_rebuild)
# When the snapshot is unchanged and already present in the previous published generation, let the staging
# finalizer hard-link it directly instead of rewriting and re-redacting several megabytes of JSON.
if not (prev_snapshot is not None and snapshot is prev_snapshot):
    write_atomic(output / "board/data/snapshot.json", encode(snapshot))
if isinstance(sidecar_files, dict):
    for rel_path, sidecar_doc in sidecar_files.items():
        if rel_path == "data/board.json":
            ignore_keys = ("snapshot_generated_at", "updated_at", "history")
        elif rel_path == "data/details.json":
            ignore_keys = ()
        else:
            ignore_keys = ("generated_at",)
        prev_sidecar_path = (prev_dir / "board" / rel_path) if prev_dir else None
        if prev_sidecar_path and prev_sidecar_path.is_file():
            try:
                prev_sidecar = json.loads(prev_sidecar_path.read_text(encoding="utf-8"))
                if (isinstance(prev_sidecar, dict)
                        and {k: v for k, v in prev_sidecar.items() if k not in ignore_keys}
                        == {k: v for k, v in sidecar_doc.items() if k not in ignore_keys}):
                    # Unchanged sidecar/shard: let the staging finalizer hard-link it untouched.
                    continue
            except (OSError, ValueError):
                pass
        write_atomic(output / "board" / rel_path, encode(sidecar_doc))
raw_title = board_config.get("title_label")
title_label = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else None
raw_rev = board_config.get("revision")
revision = raw_rev if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) and raw_rev >= 1 else 1
manifest = {
    "schema": "launchpad.board-manifest/v1",
    "repository": repo,
    "title_label": title_label,
    "revision": revision,
    "generated_at": snapshot.get("generated_at"),
    "builtin_tabs": normalize_builtin_tabs(board_config.get("builtin_tabs")),
    "extensions": [],
}
write_atomic(output / "board/data/manifest.json", encode(manifest))
# If there is no previous published history tree to inherit from (e.g. retrying after an interrupted initial run),
# seed exported history shards from private state before applying this run's changed files.
if not (prev_dir and (prev_dir / "board/data/history/manifest.json").is_file()):
    state_history = state / "site/data/history"
    if state_history.is_dir():
        for src in state_history.rglob("*"):
            if src.is_file():
                rel = src.relative_to(state / "site")
                dst = output / "board" / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
# Persist both checkpoints and public history, as the previous branch-based exporter did.
# Only site/data is copied into the HTTP export; .sync and other internal state stay private.
for name, content in sync.files().items():
    targets = [state / name]
    if name.startswith("site/data/"):
        targets.append(output / "board" / name.removeprefix("site/"))
    for path in targets:
        if content is None:
            path.unlink(missing_ok=True)
        else:
            write_atomic(path, content)
